import UserNotifications
import XCTest

@testable import NCE

/// 每日提醒的排期计算：当天已过点、已达标、时区、夏令时、条数上限
final class ReminderPlannerTests: XCTestCase {
  private func calendar(_ zone: String, _ identifier: Calendar.Identifier = .gregorian) -> Calendar {
    var calendar = Calendar(identifier: identifier)
    calendar.timeZone = TimeZone(identifier: zone)!
    return calendar
  }

  private func date(_ iso: String) -> Date { ISO8601DateFormatter().date(from: iso)! }

  private func plan(
    _ now: String, _ hour: Int, _ minute: Int, met: String? = nil, zone: String = "Asia/Shanghai"
  ) -> [ReminderPlanner.Entry] {
    ReminderPlanner.plan(
      now: date(now), hour: hour, minute: minute, metDate: met, calendar: calendar(zone))
  }

  func testPlansEveryDayStartingToday() {
    let entries = plan("2026-12-16T10:00:00+08:00", 20, 5)
    XCTAssertEqual(entries.count, ReminderPlanner.horizonDays)
    XCTAssertEqual(entries.first?.identifier, "nce.reminder.2026-12-16.2005")
    XCTAssertEqual(entries[16].dayKey, "2027-01-01", "跨年")
    XCTAssertEqual(entries.last?.dayKey, "2027-02-13")
    XCTAssertEqual(Set(entries.map(\.dayKey)).count, entries.count, "每天一条，不重复")
  }

  func testStaysUnderSystemLimit() {
    XCTAssertLessThan(ReminderPlanner.horizonDays, 64, "系统最多保留 64 条待发通知")
  }

  func testSkipsTodayOncePassed() {
    XCTAssertEqual(plan("2026-12-16T19:59:59+08:00", 20, 0).first?.dayKey, "2026-12-16")
    XCTAssertEqual(plan("2026-12-16T20:00:00+08:00", 20, 0).first?.dayKey, "2026-12-17")
    XCTAssertEqual(plan("2026-12-16T00:00:00+08:00", 0, 0).first?.dayKey, "2026-12-17")
    XCTAssertEqual(plan("2026-12-16T23:58:00+08:00", 23, 59).first?.dayKey, "2026-12-16")
  }

  func testSkipsOnlyTheMetDay() {
    let entries = plan("2026-12-16T10:00:00+08:00", 20, 0, met: "2026-12-16")
    XCTAssertEqual(entries.first?.dayKey, "2026-12-17")
    XCTAssertEqual(entries.count, ReminderPlanner.horizonDays - 1)
    // 达标是昨天的（算完进度刚好跨了零点）：今天照常提醒
    XCTAssertEqual(
      plan("2026-12-17T00:00:01+08:00", 20, 0, met: "2026-12-16").first?.dayKey, "2026-12-17")
  }

  /// 同一时刻在不同时区，「今天」和「过没过点」都按当地算
  func testUsesLocalDayOfTimeZone() {
    let now = "2026-12-16T18:30:00Z"
    XCTAssertEqual(plan(now, 20, 0, zone: "Asia/Shanghai").first?.dayKey, "2026-12-17")
    XCTAssertEqual(plan(now, 20, 0, zone: "Asia/Dubai").first?.dayKey, "2026-12-17")
    XCTAssertEqual(plan(now, 20, 0, zone: "America/New_York").first?.dayKey, "2026-12-16")
    XCTAssertEqual(plan(now, 20, 0, zone: "America/New_York").first?.hour, 20)
  }

  /// 夏令时切换前后，设定时刻不变；拨快那天不存在的时刻顺延，拨慢那天重复的时刻只算第一次
  func testDaylightSaving() {
    let ny = "America/New_York"
    let spring = plan("2027-03-13T12:00:00-05:00", 20, 0, zone: ny)
    XCTAssertEqual(spring.prefix(3).map(\.dayKey), ["2027-03-13", "2027-03-14", "2027-03-15"])
    XCTAssertEqual(Set(spring.map(\.hour)), [20])
    // 2027-03-14 02:00 拨到 03:00，02:30 不存在，顺延到 03:00
    XCTAssertEqual(
      plan("2027-03-14T01:59:00-05:00", 2, 30, zone: ny).first?.dayKey, "2027-03-14")
    XCTAssertEqual(
      plan("2027-03-14T03:00:00-04:00", 2, 30, zone: ny).first?.dayKey, "2027-03-15")
    // 2027-11-07 02:00 拨回 01:00，01:30 出现两次；第一次提醒过后，第二次之前不再提醒
    XCTAssertEqual(
      plan("2027-11-07T01:10:00-04:00", 1, 30, zone: ny).first?.dayKey, "2027-11-07")
    XCTAssertEqual(
      plan("2027-11-07T01:10:00-05:00", 1, 30, zone: ny).first?.dayKey, "2027-11-08")
    // 开罗在零点拨快（2027-04-30 00:00 → 01:00）：日期不能跳过或重复
    let cairo = plan("2027-04-29T12:00:00+02:00", 0, 30, zone: "Africa/Cairo")
    XCTAssertEqual(cairo.prefix(2).map(\.dayKey), ["2027-04-30", "2027-05-01"])
  }

  /// 手机用佛历、日本历时，日期键仍是公历（要和页面传来的达标日期对得上）
  func testDayKeyIsGregorian() {
    for identifier in [Calendar.Identifier.buddhist, .japanese] {
      let entries = ReminderPlanner.plan(
        now: date("2026-12-16T10:00:00+08:00"), hour: 20, minute: 0, metDate: "2026-12-16",
        calendar: calendar("Asia/Shanghai", identifier))
      XCTAssertEqual(entries.first?.dayKey, "2026-12-17")
    }
  }

  func testOnlyLastEntrySaysRemindersWillStop() {
    let entries = plan("2026-12-16T10:00:00+08:00", 20, 0)
    XCTAssertEqual(entries.filter { $0.body == ReminderPlanner.lastBody }.map(\.dayKey), ["2027-02-13"])
  }

  /// 触发条件不带时区和年份，所以换时区后仍按当地时刻触发
  func testTriggerFollowsLocalTime() throws {
    let entry = try XCTUnwrap(
      ReminderPlanner.plan(
        now: Date(), hour: 7, minute: 5, metDate: nil, calendar: .current
      ).last)
    let trigger = try XCTUnwrap(entry.request.trigger as? UNCalendarNotificationTrigger)
    XCTAssertFalse(trigger.repeats)
    XCTAssertNil(trigger.dateComponents.timeZone)
    XCTAssertNil(trigger.dateComponents.year)
    let fire = Calendar.current.dateComponents(
      [.month, .day, .hour, .minute, .second], from: try XCTUnwrap(trigger.nextTriggerDate()))
    XCTAssertEqual(
      fire,
      DateComponents(month: entry.month, day: entry.day, hour: 7, minute: 5, second: 0))
  }

  func testChangeKeepsUnchangedAndIgnoresOthers() {
    let old = plan("2026-12-16T10:00:00+08:00", 20, 0)
    let pending =
      old.map(\.request)
      + [UNNotificationRequest(identifier: "other", content: .init(), trigger: nil)]
    XCTAssertTrue(ReminderPlanner.change(from: pending, to: old).isEmpty)

    // 达标：只删今天那条
    let met = ReminderPlanner.change(
      from: pending, to: plan("2026-12-16T11:00:00+08:00", 20, 0, met: "2026-12-16"))
    XCTAssertEqual(met.remove, ["nce.reminder.2026-12-16.2000"])
    XCTAssertTrue(met.add.isEmpty)

    // 第二天再打开：删掉昨天的；原来的最后一条变成普通的，换掉正文，再补一条新的
    let next = ReminderPlanner.change(from: pending, to: plan("2026-12-17T10:00:00+08:00", 20, 0))
    XCTAssertEqual(next.remove, ["nce.reminder.2026-12-16.2000", "nce.reminder.2027-02-13.2000"])
    XCTAssertEqual(next.add.map(\.dayKey), ["2027-02-13", "2027-02-14"])

    // 改时间：全部换掉，别的通知不动
    let moved = ReminderPlanner.change(from: pending, to: plan("2026-12-16T10:00:00+08:00", 21, 0))
    XCTAssertEqual(moved.remove.count, 60)
    XCTAssertEqual(moved.add.count, 60)
    XCTAssertFalse(moved.remove.contains("other"))
  }
}

/// notify.* 的参数校验、权限判断和对系统通知中心的调用
final class NotifyBridgeTests: XCTestCase {
  private final class FakeCenter: ReminderCenter {
    var permission = ReminderPermission(access: .granted, banner: true)
    /// 弹权限框后用户的选择
    var answer = ReminderPermission.Access.granted
    var pending: [UNNotificationRequest] = []
    var addError: Error?
    var asked = 0
    /// 操作顺序，用来断言先删后加
    var log: [String] = []
    var maxPending = 0

    func readPermission(_ done: @escaping (ReminderPermission) -> Void) {
      DispatchQueue.main.async { done(self.permission) }
    }
    func askPermission(_ done: @escaping (Error?) -> Void) {
      asked += 1
      permission = ReminderPermission(access: answer, banner: true)
      DispatchQueue.main.async { done(nil) }
    }
    func readPending(_ done: @escaping ([UNNotificationRequest]) -> Void) {
      DispatchQueue.main.async { done(self.pending) }
    }
    func add(_ request: UNNotificationRequest, _ done: @escaping (Error?) -> Void) {
      if addError == nil { pending.append(request) }
      log.append("add")
      maxPending = max(maxPending, pending.count)
      DispatchQueue.main.async { done(self.addError) }
    }
    func removePending(_ identifiers: [String]) {
      pending.removeAll { identifiers.contains($0.identifier) }
      if !identifiers.isEmpty { log.append("remove") }
    }
    func removeDelivered() {}
  }

  private let center = FakeCenter()
  private let taps = ReminderTapHandler()
  private lazy var bridge = NotifyBridge(center: center, taps: taps)

  @discardableResult
  private func call(_ op: String, _ args: [String: Any] = [:]) -> Result<[String: Any], BridgeError> {
    let done = expectation(description: op)
    var outcome: Result<[String: Any], BridgeError>!
    bridge.handle(BridgeCall(op: op, args: args)) { result in
      switch result {
      case .success(let value): outcome = .success(value as? [String: Any] ?? [:])
      case .failure(let error): outcome = .failure(error)
      }
      done.fulfill()
    }
    wait(for: [done], timeout: 5)
    return outcome
  }

  private func assertError(
    _ code: String, _ result: Result<[String: Any], BridgeError>, _ message: String = "",
    line: UInt = #line
  ) {
    guard case .failure(let error) = result else {
      return XCTFail("应失败：\(message)", line: line)
    }
    XCTAssertEqual(error.code, code, message, line: line)
  }

  func testRejectsBadArguments() {
    let cases: [[String: Any]] = [
      [:], ["time": 2000], ["time": ""], ["time": "24:00"], ["time": "20:60"], ["time": "8:00"],
      ["time": "20:00 "], ["time": "２０:00"], ["time": "20:00", "metDate": "2026/12/16"],
      ["time": "20:00", "metDate": "2026-12-16T"], ["time": "20:00", "metDate": 20_261_216],
    ]
    for args in cases { assertError("E_BAD_ARGS", call("notify.schedule", args), "\(args)") }
    XCTAssertTrue(center.pending.isEmpty)
    assertError("E_UNKNOWN_OP", call("notify.other"))
  }

  func testAcceptsValidArguments() throws {
    let settings = try ReminderSettings(args: ["time": "07:05", "metDate": NSNull()])
    XCTAssertEqual(settings.hour, 7)
    XCTAssertEqual(settings.minute, 5)
    XCTAssertNil(settings.metDate)
    XCTAssertEqual(
      try ReminderSettings(args: ["time": "23:59", "metDate": "2026-12-16"]).metDate, "2026-12-16")
  }

  func testOnlyRequestWaitsForUser() {
    XCTAssertNil(bridge.replyTimeout(for: "notify.request"), "要等用户点权限框")
    for op in bridge.ops.subtracting(["notify.request"]) {
      XCTAssertEqual(bridge.replyTimeout(for: op), BridgeRouter.defaultReplyTimeout, op)
    }
  }

  func testStatusDoesNotAskForPermission() throws {
    center.permission = ReminderPermission(access: .undecided, banner: true)
    XCTAssertEqual(try call("notify.status").get()["permission"] as? String, "default")
    XCTAssertEqual(center.asked, 0)
    center.answer = .denied
    XCTAssertEqual(try call("notify.request").get()["permission"] as? String, "denied")
    XCTAssertEqual(center.asked, 1)
  }

  func testScheduleNeedsPermission() {
    center.permission = ReminderPermission(access: .denied, banner: true)
    assertError("E_DENIED", call("notify.schedule", ["time": "20:00"]))
    XCTAssertTrue(center.pending.isEmpty)
  }

  func testScheduleReplaceAndCancel() throws {
    let other = UNNotificationRequest(identifier: "other", content: .init(), trigger: nil)
    center.pending = [other]
    let reply = try call("notify.schedule", ["time": "23:59"]).get()
    XCTAssertEqual(reply["count"] as? Int, center.pending.count - 1, "回报系统里实际待发的条数")
    XCTAssertEqual(
      reply["nextDate"] as? String,
      center.pending.compactMap { ReminderPlanner.dayKey(of: $0.identifier) }.min())

    center.log = []
    center.maxPending = 0
    try XCTAssertNoThrow(call("notify.schedule", ["time": "00:01"]).get())
    XCTAssertEqual(center.log.first, "remove", "先删后加")
    XCTAssertLessThanOrEqual(center.maxPending, 64, "换时间时新旧不能同时占着名额")

    try XCTAssertNoThrow(call("notify.cancel").get())
    XCTAssertEqual(center.pending.map(\.identifier), ["other"])
  }

  func testNotificationTextIsFixed() throws {
    _ = try call("notify.schedule", ["time": "20:00", "title": "小明", "body": "正确率 12%"]).get()
    for request in center.pending {
      XCTAssertEqual(request.content.title, ReminderPlanner.title)
      XCTAssertTrue([ReminderPlanner.body, ReminderPlanner.lastBody].contains(request.content.body))
    }
  }

  func testAddFailureIsReported() {
    center.addError = NSError(domain: UNErrorDomain, code: 1)
    assertError("E_IO", call("notify.schedule", ["time": "20:00"]))
  }

  /// 旧页面的排期还在等系统回复时来了新的：旧的作废，不会盖掉新的
  func testLaterCallWins() throws {
    let stale = expectation(description: "stale")
    var staleCode: String?
    bridge.handle(BridgeCall(op: "notify.schedule", args: ["time": "20:00"])) { result in
      if case .failure(let error) = result { staleCode = error.code }
      stale.fulfill()
    }
    _ = try call("notify.cancel").get()
    wait(for: [stale], timeout: 5)
    XCTAssertEqual(staleCode, "E_BUSY")
    XCTAssertTrue(center.pending.isEmpty)
  }

  func testTapIsTakenOnce() throws {
    XCTAssertEqual(try call("notify.tapped").get()["tapped"] as? Bool, false)
    var signals = 0
    taps.onTap = { signals += 1 }
    taps.record(identifier: "other", action: UNNotificationDefaultActionIdentifier)
    taps.record(
      identifier: "nce.reminder.2026-12-16.2000", action: UNNotificationDismissActionIdentifier)
    XCTAssertEqual(signals, 0, "别的通知和划掉都不算")
    taps.record(
      identifier: "nce.reminder.2026-12-16.2000", action: UNNotificationDefaultActionIdentifier)
    XCTAssertEqual(signals, 1)
    XCTAssertEqual(try call("notify.tapped").get()["tapped"] as? Bool, true)
    XCTAssertEqual(try call("notify.tapped").get()["tapped"] as? Bool, false, "读一次就清掉")
  }
}
