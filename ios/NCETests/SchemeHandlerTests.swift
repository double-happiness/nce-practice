import WebKit
import XCTest

@testable import NCE

/// AppSchemeHandler 的 Range 解析与路径逃逸检查、注入脚本路径校验、导出文件名清洗
final class SchemeHandlerTests: XCTestCase {
  func testParseRange() {
    let size: Int64 = 1000
    XCTAssertEqual(AppSchemeHandler.parseRange(nil, fileSize: size), .none)
    XCTAssertEqual(
      AppSchemeHandler.parseRange("bytes=0-1", fileSize: size), .satisfiable(start: 0, end: 1))
    XCTAssertEqual(
      AppSchemeHandler.parseRange("bytes=100-", fileSize: size), .satisfiable(start: 100, end: 999))
    XCTAssertEqual(
      AppSchemeHandler.parseRange("bytes=-200", fileSize: size), .satisfiable(start: 800, end: 999))
    XCTAssertEqual(
      AppSchemeHandler.parseRange("bytes=900-5000", fileSize: size),
      .satisfiable(start: 900, end: 999))
    XCTAssertEqual(AppSchemeHandler.parseRange("bytes=1000-", fileSize: size), .unsatisfiable)
    XCTAssertEqual(AppSchemeHandler.parseRange("bytes=-0", fileSize: size), .unsatisfiable)
    // 多段、倒序、不认识的单位：按无 Range 处理
    XCTAssertEqual(AppSchemeHandler.parseRange("bytes=0-1,5-6", fileSize: size), .none)
    XCTAssertEqual(AppSchemeHandler.parseRange("bytes=5-3", fileSize: size), .none)
    XCTAssertEqual(AppSchemeHandler.parseRange("items=0-1", fileSize: size), .none)
    XCTAssertEqual(AppSchemeHandler.parseRange("bytes=0-", fileSize: 0), .unsatisfiable)
  }

  /// RFC 7233：语法非法的 Range 忽略（200 全量），语法合法但越界的才 416
  func testParseRangeSyntaxInvalidIsIgnored() {
    let size: Int64 = 1000
    for header in [
      "bytes=-abc", "bytes=abc-", "bytes=1-abc", "bytes=-", "bytes=", "bytes=5",
      "bytes=+5-10", "bytes=--5", "bytes=0x10-", "bytes=-+5", "bytes=1.5-2", "bytes=２-3",
      "bytes=2000-abc",
    ] {
      XCTAssertEqual(AppSchemeHandler.parseRange(header, fileSize: size), .none, header)
    }
    // 语法合法：越界 → 416；很大的数按越界或取到文件末尾处理
    XCTAssertEqual(AppSchemeHandler.parseRange("bytes=2000-", fileSize: size), .unsatisfiable)
    XCTAssertEqual(AppSchemeHandler.parseRange("bytes=2000-3000", fileSize: size), .unsatisfiable)
    XCTAssertEqual(
      AppSchemeHandler.parseRange("bytes=99999999999999999999-", fileSize: size), .unsatisfiable)
    XCTAssertEqual(
      AppSchemeHandler.parseRange("bytes=0-99999999999999999999", fileSize: size),
      .satisfiable(start: 0, end: 999))
    XCTAssertEqual(
      AppSchemeHandler.parseRange("bytes=-99999999999999999999", fileSize: size),
      .satisfiable(start: 0, end: 999))
    XCTAssertEqual(
      AppSchemeHandler.parseRange("Bytes=007-008", fileSize: size), .satisfiable(start: 7, end: 8))
  }

  /// 端到端：经 AppSchemeHandler 发出的状态码、Content-Range 与响应体
  func testRangeStatusEndToEnd() throws {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("nce-range-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let content = Data((0..<1000).map { UInt8($0 % 256) })
    try content.write(to: root.appendingPathComponent("a.mp3"))
    let handler = AppSchemeHandler(publicRoot: root, appRoot: nil)
    let webView = WKWebView(frame: .zero)

    func request(_ range: String?) -> FakeSchemeTask {
      let task = FakeSchemeTask(path: "/a.mp3", headers: range.map { ["Range": $0] } ?? [:])
      run(task, on: handler, webView: webView)
      XCTAssertEqual(task.finishCount, 1, range ?? "无 Range")
      XCTAssertTrue(task.failures.isEmpty, range ?? "无 Range")
      return task
    }

    for range in [nil, "bytes=-abc", "bytes=abc-", "bytes=5-3"] {
      let task = request(range)
      XCTAssertEqual(task.status, 200, range ?? "无 Range")
      XCTAssertNil(task.header("Content-Range"), range ?? "无 Range")
      XCTAssertEqual(task.body, content, range ?? "无 Range")
    }

    let partial = request("bytes=10-19")
    XCTAssertEqual(partial.status, 206)
    XCTAssertEqual(partial.header("Content-Range"), "bytes 10-19/1000")
    XCTAssertEqual(partial.body, content.subdata(in: 10..<20))

    for range in ["bytes=1000-", "bytes=-0"] {
      let task = request(range)
      XCTAssertEqual(task.status, 416, range)
      XCTAssertEqual(task.header("Content-Range"), "bytes */1000", range)
      XCTAssertTrue(task.body.isEmpty, range)
    }
  }

  func testResolveFileRejectsEscape() throws {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("nce-scheme-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(
      at: root.appendingPathComponent("js"), withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    try Data("<html>".utf8).write(to: root.appendingPathComponent("index.html"))
    try Data("1".utf8).write(to: root.appendingPathComponent("js/a.js"))
    let outside = root.deletingLastPathComponent().appendingPathComponent(
      "nce-outside-\(UUID().uuidString).txt")
    try Data("secret".utf8).write(to: outside)
    defer { try? FileManager.default.removeItem(at: outside) }

    XCTAssertEqual(
      AppSchemeHandler.resolveFile(root: root, relativePath: "/")?.lastPathComponent, "index.html")
    XCTAssertEqual(
      AppSchemeHandler.resolveFile(root: root, relativePath: "/js/a.js")?.lastPathComponent, "a.js")
    XCTAssertNil(AppSchemeHandler.resolveFile(root: root, relativePath: "/missing.js"))
    XCTAssertNil(
      AppSchemeHandler.resolveFile(root: root, relativePath: "/../\(outside.lastPathComponent)"))
    XCTAssertNil(AppSchemeHandler.resolveFile(root: root, relativePath: "/js/../../etc/passwd"))
    XCTAssertNil(AppSchemeHandler.resolveFile(root: root, relativePath: "/a\0.js"))
  }

  func testUserScriptPathValidation() {
    XCTAssertTrue(UserScriptLoader.isSafeRelativePath("runtime/boot.js"))
    XCTAssertFalse(UserScriptLoader.isSafeRelativePath("runtime/../content.pack"))
    XCTAssertFalse(UserScriptLoader.isSafeRelativePath("/runtime/boot.js"))
    XCTAssertFalse(UserScriptLoader.isSafeRelativePath("runtime/boot.json"))
    XCTAssertFalse(UserScriptLoader.isSafeRelativePath("other/boot.js"))
    XCTAssertFalse(UserScriptLoader.isSafeRelativePath("runtime\\boot.js"))
  }

  func testSanitizedDownloadFileName() {
    XCTAssertEqual(
      DownloadCoordinator.sanitizedFileName("nce-backup-20261216.json"), "nce-backup-20261216.json")
    XCTAssertEqual(DownloadCoordinator.sanitizedFileName("../../evil.json"), "evil.json")
    XCTAssertEqual(DownloadCoordinator.sanitizedFileName(".hidden"), "hidden")
    XCTAssertEqual(DownloadCoordinator.sanitizedFileName(""), "download")
    XCTAssertEqual(DownloadCoordinator.sanitizedFileName("a:b.json"), "a_b.json")
  }
}
