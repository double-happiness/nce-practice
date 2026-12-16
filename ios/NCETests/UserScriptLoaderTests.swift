import WebKit
import XCTest

@testable import NCE

/// UserScriptLoader 的注入报告：userscripts.json 缺失、损坏、一个都没注入时报 fatalReason
final class UserScriptLoaderTests: XCTestCase {
  private var appRoot: URL!

  override func setUpWithError() throws {
    appRoot = FileManager.default.temporaryDirectory
      .appendingPathComponent("nce-app-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(
      at: appRoot.appendingPathComponent("runtime"), withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: appRoot)
  }

  private func writeManifest(_ text: String) throws {
    try Data(text.utf8).write(to: appRoot.appendingPathComponent("userscripts.json"))
  }

  private func writeScript(_ name: String) throws {
    try Data("window.__t = 1;".utf8).write(
      to: appRoot.appendingPathComponent("runtime/\(name)"))
  }

  private func install(appRoot: URL?, selftest: Bool = false) -> (
    UserScriptInstallReport, WKUserContentController
  ) {
    let controller = WKUserContentController()
    let report = UserScriptLoader.install(
      into: controller, appRoot: appRoot, includeSelftest: selftest)
    return (report, controller)
  }

  func testAllScriptsInstalled() throws {
    try writeScript("a.js")
    try writeScript("b.js")
    try writeScript("selftest.js")
    try writeManifest(
      #"{"always":["runtime/a.js","runtime/b.js"],"selftest":["runtime/selftest.js"]}"#)
    let (report, controller) = install(appRoot: appRoot)
    XCTAssertNil(report.fatalReason)
    XCTAssertEqual(report.installed, ["runtime/a.js", "runtime/b.js"])
    XCTAssertEqual(report.expected, 2)
    XCTAssertEqual(controller.userScripts.count, 2)

    let (withSelftest, _) = install(appRoot: appRoot, selftest: true)
    XCTAssertNil(withSelftest.fatalReason)
    XCTAssertEqual(withSelftest.installed.count, 3)
  }

  func testPartialInstallIsNotFatal() throws {
    try writeScript("a.js")
    try writeManifest(#"{"always":["runtime/a.js","runtime/missing.js"]}"#)
    let (report, _) = install(appRoot: appRoot)
    XCTAssertNil(report.fatalReason, "只缺部分脚本时继续，让问题在页面里暴露")
    XCTAssertEqual(report.installed, ["runtime/a.js"])
    XCTAssertEqual(report.expected, 2)
  }

  func testMissingAppRootIsFatal() {
    let (report, controller) = install(appRoot: nil)
    XCTAssertNotNil(report.fatalReason)
    XCTAssertTrue(controller.userScripts.isEmpty)
  }

  func testMissingManifestIsFatal() {
    let (report, _) = install(appRoot: appRoot)
    XCTAssertEqual(report.fatalReason, "app/userscripts.json 不存在")
  }

  func testCorruptManifestIsFatal() throws {
    try writeManifest("{not json")
    XCTAssertEqual(install(appRoot: appRoot).0.fatalReason, "app/userscripts.json 无法解析")
    try writeManifest(#"{"selftest":[]}"#)  // 缺 always
    XCTAssertEqual(install(appRoot: appRoot).0.fatalReason, "app/userscripts.json 无法解析")
  }

  func testNothingInstalledIsFatal() throws {
    try writeManifest(#"{"always":[]}"#)
    XCTAssertNotNil(install(appRoot: appRoot).0.fatalReason)

    // 全部路径不合法或文件不存在
    try writeManifest(#"{"always":["runtime/../x.js","runtime/missing.js"]}"#)
    let (report, controller) = install(appRoot: appRoot)
    XCTAssertNotNil(report.fatalReason)
    XCTAssertEqual(report.expected, 2)
    XCTAssertTrue(controller.userScripts.isEmpty)
  }
}
