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
