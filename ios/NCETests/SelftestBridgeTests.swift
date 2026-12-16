import XCTest

@testable import NCE

/// selftest.report：只在自测 / 冒烟探针启动时注册；报告大小上限
final class SelftestBridgeTests: XCTestCase {
  private var directory: URL!

  override func setUpWithError() throws {
    directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("nce-selftest-\(UUID().uuidString)", isDirectory: true)
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: directory)
  }

  private func report(_ bridge: SelftestBridge, args: [String: Any]) -> BridgeResult {
    let done = expectation(description: "reply")
    var outcome: BridgeResult?
    bridge.handle(BridgeCall(op: "selftest.report", args: args)) { result in
      outcome = result
      done.fulfill()
    }
    wait(for: [done], timeout: 5)
    return outcome!
  }

  func testRegisteredOnlyForSelftestOrSmokeProbe() {
    XCTAssertFalse(SelftestBridge.shouldRegister(isSelftest: false, isSmokeProbe: false))
    XCTAssertTrue(SelftestBridge.shouldRegister(isSelftest: true, isSmokeProbe: false))
    XCTAssertTrue(SelftestBridge.shouldRegister(isSelftest: false, isSmokeProbe: true))
    XCTAssertTrue(SelftestBridge.shouldRegister(isSelftest: true, isSmokeProbe: true))
  }

  func testWritesReport() throws {
    let bridge = SelftestBridge(directory: directory)
    guard case .success(let value) = report(bridge, args: ["phase": "write", "result": ["ok": true]])
    else { return XCTFail("应成功") }
    let path = try XCTUnwrap((value as? [String: Any])?["path"] as? String)
    XCTAssertEqual(path, directory.appendingPathComponent("write.json").path)
    let written = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path)))
    XCTAssertEqual((written as? [String: Bool])?["ok"], true)
  }

  func testOversizedResultIsRejected() {
    let bridge = SelftestBridge(directory: directory, maxResultBytes: 1024)
    let result = ["blob": String(repeating: "x", count: 2048)]
    guard case .failure(let error) = report(bridge, args: ["phase": "big", "result": result]) else {
      return XCTFail("超出上限应失败")
    }
    XCTAssertEqual(error.code, BridgeErrorCode.badArgs)
    XCTAssertFalse(
      FileManager.default.fileExists(atPath: directory.appendingPathComponent("big.json").path))
  }

  func testDefaultLimitIsTwoMegabytes() {
    XCTAssertEqual(SelftestBridge.defaultMaxResultBytes, 2 * 1024 * 1024)
  }

  func testRejectsBadPhase() {
    let bridge = SelftestBridge(directory: directory)
    guard case .failure(let error) = report(bridge, args: ["phase": "../x", "result": [1]]) else {
      return XCTFail("phase 不合法应失败")
    }
    XCTAssertEqual(error.code, BridgeErrorCode.badArgs)
  }
}
