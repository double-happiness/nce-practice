import XCTest

@testable import NCE

/// AppLog 的整行限幅与单日文件上限
final class AppLogTests: XCTestCase {
  private var directory: URL!

  override func setUpWithError() throws {
    directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("nce-logs-\(UUID().uuidString)", isDirectory: true)
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: directory)
  }

  private func flush(_ log: AppLog) {
    let done = expectation(description: "flush")
    log.flush { done.fulfill() }
    wait(for: [done], timeout: 5)
  }

  private func todayFile(_ log: AppLog) throws -> URL {
    try XCTUnwrap(log.logFiles().last)
  }

  private func lines(_ url: URL) throws -> [String] {
    try String(contentsOf: url, encoding: .utf8).split(separator: "\n").map(String.init)
  }

  // MARK: - 整行限幅

  func testShortTextIsUnchanged() {
    XCTAssertEqual(AppLog.composeText("hello", ctx: nil, maxLength: 100), "hello")
    XCTAssertEqual(AppLog.composeText("hi", ctx: ["a": 1], maxLength: 100), #"hi {"a":1}"#)
  }

  func testLongMessageIsTruncated() {
    let text = AppLog.composeText(String(repeating: "a", count: 500), ctx: nil, maxLength: 100)
    XCTAssertTrue(text.hasPrefix(String(repeating: "a", count: 100) + "…（已截断，原长 500 字符）"))
    XCTAssertLessThan(text.count, 130)
  }

  func testLongContextIsTruncatedWithLine() {
    // 原来只截断 message，ctx 追加在后面不受限
    let ctx: [String: Any] = ["payload": String(repeating: "x", count: 10_000)]
    let text = AppLog.composeText("short", ctx: ctx, maxLength: 4000)
    XCTAssertTrue(text.hasPrefix(#"short {"payload":"xxx"#))
    XCTAssertTrue(text.contains("…（已截断"))
    XCTAssertLessThan(text.count, 4100)
  }

  func testFileLineIsLimited() throws {
    let log = AppLog(directory: directory, maxLineLength: 200)
    log.error("test", "m", ctx: ["payload": String(repeating: "y", count: 50_000)])
    flush(log)
    let written = try lines(todayFile(log))
    XCTAssertEqual(written.count, 1)
    XCTAssertLessThan(written[0].count, 350, "整行（含时间戳等前缀）应受限")
  }

  // MARK: - 单日上限

  func testDailyCapWritesNoticeOnceThenStops() throws {
    let log = AppLog(directory: directory, maxFileBytes: 2000)
    for index in 0..<100 { log.error("test", "line \(index) " + String(repeating: "z", count: 40)) }
    flush(log)
    let url = try todayFile(log)
    let size = try XCTUnwrap(
      FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber
    ).intValue
    XCTAssertLessThanOrEqual(size, 2000 + 200, "超出上限的只有最后那行提示")
    var written = try lines(url)
    XCTAssertTrue(written.last?.hasSuffix(AppLog.capNotice) == true)
    XCTAssertEqual(written.filter { $0.contains(AppLog.capNotice) }.count, 1)

    // 写满之后的日志不再进文件
    log.error("test", "after cap")
    flush(log)
    written = try lines(url)
    XCTAssertFalse(written.contains { $0.contains("after cap") })
    XCTAssertEqual(written.filter { $0.contains(AppLog.capNotice) }.count, 1)
  }

  func testCapSurvivesRestart() throws {
    let first = AppLog(directory: directory, maxFileBytes: 2000)
    // 最后一条很长：提示写下后文件比上限小不少，重启后也不能再接着写
    for _ in 0..<15 { first.error("test", String(repeating: "a", count: 60)) }
    first.error("test", String(repeating: "b", count: 1500))
    flush(first)
    let url = try todayFile(first)
    let before = try lines(url)
    XCTAssertTrue(before.last?.hasSuffix(AppLog.capNotice) == true)

    let second = AppLog(directory: directory, maxFileBytes: 2000)
    second.error("test", "after restart")
    flush(second)
    XCTAssertEqual(try lines(url), before, "重启后同一天的文件已写满，不再追加，也不重复写提示")
  }
}
