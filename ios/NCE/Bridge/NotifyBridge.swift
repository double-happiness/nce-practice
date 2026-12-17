import Foundation
import UIKit
import UserNotifications

/// notify.* 原生桥：每日学习提醒的本地通知（设计 §2.3 L3、§7.3.5、§8.4）。
///
/// iOS 本地通知触发时不会运行 App 的代码，没法到点再看是否达标，所以提前排期：从今天起每天一条一次性通知，共
/// `ReminderPlanner.horizonDays` 天；今天已达标（或已过点）就不排今天那条。什么时候重排由 ios/runtime/reminder.js 决定。
///
/// - 通知正文固定写在这里，不接受页面传入：锁屏上不会出现档案名、成绩之类的内容。
/// - 触发条件只给月、日、时、分，不带时区，到了别的时区也按当地时间的设定时刻触发。
/// - 事件经 host.emit(channel: "notify") 发给页面：{ type }，type 是 active（回到前台）、
///   timechange（跨天、改时间、换时区）、fired（App 在前台时到点弹出了）、tapped（点了提醒，页面随后用 notify.tapped 取走）。
final class NotifyBridge: BridgeModule {
  static let channel = "notify"
  private static let logCategory = "notify"

  let namespaces = ["notify"]
  let ops: Set<String> = [
    // → { permission: 'granted' | 'denied' | 'default', banner }；只读，不弹窗
    "notify.status",
    // → 同 notify.status；没问过时弹系统权限框，等用户选完才回复
    "notify.request",
    // { time: 'HH:MM', metDate?: 'YYYY-MM-DD' } → { count, nextDate }；整体替换之前的排期
    // metDate：这一天已达标，不提醒。没有通知权限时 E_DENIED
    "notify.schedule",
    // → {}：撤掉全部提醒
    "notify.cancel",
    // → { opened }：打开系统设置里本 App 的通知页
    "notify.settings",
    // → { tapped }：App 是不是被点提醒打开的；读一次就清掉
    "notify.tapped",
  ]

  private let center: ReminderCenter
  private let taps: ReminderTapHandler
  private weak var host: BridgeHost?
  private var observers: [NSObjectProtocol] = []
  /// 每次 schedule / cancel 加一：读待发列表是异步的，回来时已有更新的调用就放弃旧的那次
  private var generation = 0

  init(center: ReminderCenter = SystemReminderCenter(), taps: ReminderTapHandler = .shared) {
    self.center = center
    self.taps = taps
  }

  deinit {
    observers.forEach { NotificationCenter.default.removeObserver($0) }
  }

  func attach(host: BridgeHost) {
    self.host = host
    taps.onTap = { [weak self] in self?.emit("tapped") }
    taps.onPresent = { [weak self] in self?.emit("fired") }
    observe(UIApplication.didBecomeActiveNotification) { [weak self] in
      // 已经打开 App 了，通知中心里积着的提醒没有用处
      self?.center.removeDelivered()
      self?.emit("active")
    }
    observe(UIApplication.significantTimeChangeNotification) { [weak self] in
      self?.emit("timechange")
    }
  }

  private func observe(_ name: Notification.Name, _ body: @escaping () -> Void) {
    observers.append(
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in body() })
  }

  private func emit(_ type: String) {
    host?.emit(channel: Self.channel, payload: ["type": type])
  }

  /// notify.request 要等用户点系统权限框，不设超时；其余用默认值
  func replyTimeout(for op: String) -> TimeInterval? {
    op == "notify.request" ? nil : BridgeRouter.defaultReplyTimeout
  }

  func handle(_ call: BridgeCall, reply: @escaping (BridgeResult) -> Void) {
    switch call.op {
    case "notify.status":
      center.readPermission { reply(.success($0.payload)) }
    case "notify.request":
      requestPermission(reply: reply)
    case "notify.schedule":
      do {
        schedule(try ReminderSettings(args: call.args), reply: reply)
      } catch let error as BridgeError {
        reply(.failure(error))
      } catch {
        reply(.failure(.badArgs(String(describing: error))))
      }
    case "notify.cancel":
      cancelAll(reply: reply)
    case "notify.settings":
      openSettings(reply: reply)
    case "notify.tapped":
      reply(.success(["tapped": taps.take()]))
    default:
      reply(.failure(BridgeError(code: BridgeErrorCode.unknownOp, message: "不支持的操作 \(call.op)")))
    }
  }

  // MARK: - 权限

  private func requestPermission(reply: @escaping (BridgeResult) -> Void) {
    center.askPermission { [center] error in
      if let error {
        AppLog.shared.error(Self.logCategory, "请求通知权限出错：\(String(describing: error))")
      }
      // 以系统设置里的实际状态为准
      center.readPermission { permission in
        AppLog.shared.info(Self.logCategory, "通知权限：\(permission.access.rawValue)")
        reply(.success(permission.payload))
      }
    }
  }

  private func openSettings(reply: @escaping (BridgeResult) -> Void) {
    guard let url = URL(string: UIApplication.openNotificationSettingsURLString) else {
      reply(.failure(.io("系统没有提供通知设置的地址")))
      return
    }
    UIApplication.shared.open(url) { reply(.success(["opened": $0])) }
  }

  // MARK: - 排期

  private func schedule(_ settings: ReminderSettings, reply: @escaping (BridgeResult) -> Void) {
    generation += 1
    let ticket = generation
    center.readPermission { [weak self] permission in
      guard let self else { return reply(.failure(.io("提醒模块已释放"))) }
      guard permission.access == .granted else {
        return reply(
          .failure(BridgeError(code: BridgeErrorCode.denied, message: "没有通知权限，提醒没有排上")))
      }
      self.center.readPending { pending in
        guard ticket == self.generation else {
          return reply(.failure(BridgeError(code: BridgeErrorCode.busy, message: "有更新的排期，这次作废")))
        }
        let plan = ReminderPlanner.plan(
          now: Date(), hour: settings.hour, minute: settings.minute, metDate: settings.metDate,
          calendar: .current)
        self.apply(plan, over: pending, reply: reply)
      }
    }
  }

  /// 只改有变化的几条：不整批删了重加，中途被系统终止也不会丢掉整份排期
  private func apply(
    _ plan: [ReminderPlanner.Entry], over pending: [UNNotificationRequest],
    reply: @escaping (BridgeResult) -> Void
  ) {
    let change = ReminderPlanner.change(from: pending, to: plan)
    // 先删后加：反过来的话，改时间时新旧两份加起来会超过系统上限，多出来的被系统丢掉
    center.removePending(change.remove)
    let group = DispatchGroup()
    var firstError: Error?
    for entry in change.add {
      group.enter()
      center.add(entry.request) { error in
        if firstError == nil { firstError = error }
        group.leave()
      }
    }
    group.notify(queue: .main) { [center] in
      if let firstError {
        reply(.failure(.io("系统没有接受提醒：\(firstError.localizedDescription)")))
        return
      }
      // 回报系统里实际待发的，不是计划里的
      center.readPending { pending in
        let dates = pending.compactMap { ReminderPlanner.dayKey(of: $0.identifier) }.sorted()
        if !change.isEmpty {
          AppLog.shared.info(
            Self.logCategory, "提醒已重排",
            ctx: [
              "count": dates.count, "next": dates.first ?? "", "added": change.add.count,
              "removed": change.remove.count,
            ])
        }
        reply(.success(["count": dates.count, "nextDate": dates.first ?? NSNull()] as [String: Any]))
      }
    }
  }

  private func cancelAll(reply: @escaping (BridgeResult) -> Void) {
    generation += 1
    let ticket = generation
    center.readPending { [weak self] pending in
      guard let self, ticket == self.generation else { return reply(.success([String: Any]())) }
      let change = ReminderPlanner.change(from: pending, to: [])
      if !change.isEmpty {
        self.center.removePending(change.remove)
        AppLog.shared.info(Self.logCategory, "提醒已全部撤掉", ctx: ["removed": change.remove.count])
      }
      reply(.success([String: Any]()))
    }
  }
}

// MARK: - 参数

/// notify.schedule 的参数
struct ReminderSettings: Equatable {
  let hour: Int
  let minute: Int
  /// 已达标、不用提醒的那一天
  let metDate: String?

  init(args: [String: Any]) throws {
    guard let time = try BridgeArgs.string(args, "time", maxLength: 5),
      time.wholeMatch(of: #/([01][0-9]|2[0-3]):[0-5][0-9]/#) != nil,
      let hour = Int(time.prefix(2)), let minute = Int(time.suffix(2))
    else { throw BridgeError.badArgs("参数 time 必须是 00:00 到 23:59 的 HH:MM") }
    let metDate = try BridgeArgs.string(args, "metDate", required: false, maxLength: 10)
    if let metDate, metDate.wholeMatch(of: #/[0-9]{4}-[0-9]{2}-[0-9]{2}/#) == nil {
      throw BridgeError.badArgs("参数 metDate 必须是 YYYY-MM-DD")
    }
    self.hour = hour
    self.minute = minute
    self.metDate = metDate
  }
}

// MARK: - 排期计算

/// 算出要排哪些通知、和已排的差在哪；不碰系统通知中心
enum ReminderPlanner {
  /// 系统最多保留 64 条待发的本地通知，留一点余量
  static let horizonDays = 60
  static let idPrefix = "nce.reminder."
  // 说「听说读写」而不是「今天的学习」：达标看的是五项是否全绿，和学习计划页按总次数算的「今日已完成」是两回事
  static let title = "今天的听说读写还没完成"
  static let body = "来学一会吧。"
  /// 排期的最后一条：说明之后不再提醒，免得用户以为坏了
  static let lastBody = "你有一段时间没打开 App 了，提醒先停在这里；打开 App 就会继续。"

  struct Entry: Equatable {
    /// YYYY-MM-DD，公历，与页面的日期写法一致
    let dayKey: String
    let month: Int
    let day: Int
    let hour: Int
    let minute: Int
    let isLast: Bool

    var identifier: String {
      idPrefix + dayKey + String(format: ".%02d%02d", hour, minute)
    }
    var body: String { isLast ? ReminderPlanner.lastBody : ReminderPlanner.body }

    var request: UNNotificationRequest {
      let content = UNMutableNotificationContent()
      content.title = ReminderPlanner.title
      content.body = body
      content.sound = .default
      // 不带时区：按触发时所在地的时间算。不带年份：手机用日本历、佛历时年份对不上，月和日是一样的
      let when = DateComponents(month: month, day: day, hour: hour, minute: minute)
      return UNNotificationRequest(
        identifier: identifier, content: content,
        trigger: UNCalendarNotificationTrigger(dateMatching: when, repeats: false))
    }
  }

  struct Change {
    let remove: [String]
    let add: [Entry]
    var isEmpty: Bool { remove.isEmpty && add.isEmpty }
  }

  /// 从今天起 days 天，每天一条；今天已过点或已达标时不排今天。calendar 只取它的时区
  static func plan(
    now: Date, hour: Int, minute: Int, metDate: String?, calendar: Calendar, days: Int = horizonDays
  ) -> [Entry] {
    var gregorian = Calendar(identifier: .gregorian)
    gregorian.timeZone = calendar.timeZone
    let today = gregorian.startOfDay(for: now)
    return (0..<days).compactMap { offset in
      guard let date = gregorian.date(byAdding: .day, value: offset, to: today) else { return nil }
      let parts = gregorian.dateComponents([.year, .month, .day], from: date)
      guard let year = parts.year, let month = parts.month, let day = parts.day else { return nil }
      let entry = Entry(
        dayKey: String(format: "%04d-%02d-%02d", year, month, day), month: month, day: day,
        hour: hour, minute: minute, isLast: offset == days - 1)
      if entry.dayKey == metDate { return nil }
      if offset == 0, hasPassed(hour: hour, minute: minute, on: today, now: now, in: gregorian) {
        return nil
      }
      return entry
    }
  }

  /// 夏令时：设定时刻当天不存在（拨快）时顺延到下一个存在的时刻；出现两次（拨慢）时算第一次
  private static func hasPassed(
    hour: Int, minute: Int, on day: Date, now: Date, in calendar: Calendar
  ) -> Bool {
    guard
      let fire = calendar.date(
        bySettingHour: hour, minute: minute, second: 0, of: day, matchingPolicy: .nextTime,
        repeatedTimePolicy: .first, direction: .forward)
    else { return false }
    return fire <= now
  }

  /// 已排的里面哪些要删、还要加哪些；只看自己的标识符，正文变了也算要换
  static func change(from pending: [UNNotificationRequest], to plan: [Entry]) -> Change {
    let wanted = Dictionary(uniqueKeysWithValues: plan.map { ($0.identifier, $0) })
    let ours = pending.filter { $0.identifier.hasPrefix(idPrefix) }
    let stale = ours.filter {
      guard let entry = wanted[$0.identifier] else { return true }
      return $0.content.body != entry.body || $0.content.title != title
    }
    let kept = Set(ours.map(\.identifier)).subtracting(stale.map(\.identifier))
    return Change(
      remove: stale.map(\.identifier), add: plan.filter { !kept.contains($0.identifier) })
  }

  /// nce.reminder.2026-12-17.2000 → 2026-12-17；不是提醒的返回 nil
  static func dayKey(of identifier: String) -> String? {
    guard identifier.hasPrefix(idPrefix) else { return nil }
    return String(identifier.dropFirst(idPrefix.count).prefix(10))
  }
}

// MARK: - 系统通知中心

struct ReminderPermission: Equatable {
  /// 取值与页面的 Notification.permission 一致
  enum Access: String {
    case granted
    case denied
    case undecided = "default"
  }

  let access: Access
  /// 系统设置里有没有开横幅；关掉时提醒只进通知中心
  let banner: Bool

  var payload: [String: Any] { ["permission": access.rawValue, "banner": banner] }
}

/// UNUserNotificationCenter 里用到的几个操作，测试时换成假的；回调都在主线程
protocol ReminderCenter: AnyObject {
  func readPermission(_ done: @escaping (ReminderPermission) -> Void)
  func askPermission(_ done: @escaping (Error?) -> Void)
  func readPending(_ done: @escaping ([UNNotificationRequest]) -> Void)
  func add(_ request: UNNotificationRequest, _ done: @escaping (Error?) -> Void)
  func removePending(_ identifiers: [String])
  func removeDelivered()
}

final class SystemReminderCenter: ReminderCenter {
  private let center = UNUserNotificationCenter.current()

  func readPermission(_ done: @escaping (ReminderPermission) -> Void) {
    center.getNotificationSettings { settings in
      let access: ReminderPermission.Access
      switch settings.authorizationStatus {
      case .notDetermined: access = .undecided
      case .denied: access = .denied
      default: access = .granted
      }
      let permission = ReminderPermission(access: access, banner: settings.alertStyle != .none)
      DispatchQueue.main.async { done(permission) }
    }
  }

  func askPermission(_ done: @escaping (Error?) -> Void) {
    center.requestAuthorization(options: [.alert, .sound]) { _, error in
      DispatchQueue.main.async { done(error) }
    }
  }

  func readPending(_ done: @escaping ([UNNotificationRequest]) -> Void) {
    center.getPendingNotificationRequests { requests in
      DispatchQueue.main.async { done(requests) }
    }
  }

  func add(_ request: UNNotificationRequest, _ done: @escaping (Error?) -> Void) {
    center.add(request) { error in DispatchQueue.main.async { done(error) } }
  }

  func removePending(_ identifiers: [String]) {
    guard !identifiers.isEmpty else { return }
    center.removePendingNotificationRequests(withIdentifiers: identifiers)
  }

  func removeDelivered() {
    center.removeAllDeliveredNotifications()
  }
}

// MARK: - 点通知、前台展示

/// 必须在 App 启动完成前设为通知中心的 delegate，否则冷启动时的点击会丢；这时页面还没有加载，先记下来等页面来取
final class ReminderTapHandler: NSObject, UNUserNotificationCenterDelegate {
  static let shared = ReminderTapHandler()
  /// 页面已经在运行时，通知它来取
  var onTap: (() -> Void)?
  /// 在前台弹出时通知页面刷新「下次提醒」
  var onPresent: (() -> Void)?
  private var tapped = false

  func take() -> Bool {
    defer { tapped = false }
    return tapped
  }

  func record(identifier: String, action: String) {
    guard identifier.hasPrefix(ReminderPlanner.idPrefix),
      action == UNNotificationDefaultActionIdentifier
    else { return }
    AppLog.shared.info("notify", "点提醒打开 App")
    tapped = true
    onTap?()
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    record(
      identifier: response.notification.request.identifier, action: response.actionIdentifier)
    completionHandler()
  }

  /// App 正在前台：只弹横幅，不出声（可能正在听原声或录音），也不留在通知中心
  func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner])
    onPresent?()
  }
}
