import XCTest

@testable import NCE

/// SpeechBridge 里不需要麦克风就能验证的部分：开始前的检查与错误码
final class SpeechBridgeTests: XCTestCase {
  // MARK: - 错误码：暂时不能开始（可重试）和这台设备不支持要分开

  /// 识别器暂时不可用回 E_BUSY（polyfill → audio-capture，可重试），不能回 E_UNSUPPORTED（→ language-not-supported）
  func testTemporarilyUnavailableRecognizerIsRetryable() throws {
    let blocker = try XCTUnwrap(
      SpeechBridge.startBlocker(
        permission: .granted, inBackground: false, recognizerAvailable: false))
    XCTAssertEqual(blocker.code, BridgeErrorCode.busy)
    XCTAssertFalse(blocker.message.isEmpty)
  }

  func testStartBlockerOrderAndCodes() {
    XCTAssertNil(
      SpeechBridge.startBlocker(permission: .granted, inBackground: false, recognizerAvailable: true))
    XCTAssertEqual(
      SpeechBridge.startBlocker(permission: .granted, inBackground: true, recognizerAvailable: true)?
        .code, BridgeErrorCode.busy)
    // 没有权限优先于其他原因：页面要显示去设置里打开权限的指引
    let denied = SpeechBridge.startBlocker(
      permission: .denied("没有麦克风权限"), inBackground: true, recognizerAvailable: false)
    XCTAssertEqual(denied?.code, BridgeErrorCode.denied)
    XCTAssertEqual(denied?.message, "没有麦克风权限")
  }

  /// 真正不支持的语言仍回 E_UNSUPPORTED
  func testUnsupportedLanguageStaysUnsupported() {
    var errors: [BridgeError] = []
    SpeechBridge().handle(
      BridgeCall(op: "speech.start", args: ["sessionId": "s-1", "lang": "xx-XX"])
    ) { result in
      if case .failure(let error) = result { errors.append(error) }
    }
    XCTAssertEqual(errors.map(\.code), [BridgeErrorCode.unsupported])
    XCTAssertEqual(
      SpeechBridge.availabilityReport(lang: "xx-XX")["reason"] as? String, "locale-unsupported")
  }
}
