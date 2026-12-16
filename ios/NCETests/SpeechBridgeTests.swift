import Speech
import XCTest

@testable import NCE

/// SpeechBridge 里不需要麦克风就能验证的部分：开始前的检查与错误码、页面重置时的收尾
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
      SpeechBridge.startBlocker(
        permission: .granted, inBackground: false, recognizerAvailable: true))
    XCTAssertEqual(
      SpeechBridge.startBlocker(
        permission: .granted, inBackground: true, recognizerAvailable: true)?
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

  /// 识别任务的错误说明会直接显示给用户：要有内容，不能带错误域和错误码
  func testTaskErrorMessageIsUserFacing() {
    let error = NSError(domain: "kAFAssistantErrorDomain", code: 1101)
    let message = SpeechErrorCode.userMessage(for: SpeechErrorCode.from(error))
    XCTAssertFalse(message.isEmpty)
    XCTAssertFalse(message.contains("kAFAssistantErrorDomain"))
    XCTAssertFalse(message.contains("1101"))
  }

  // MARK: - 网页内容进程终止

  /// 还没开始采集的会话（不碰麦克风），接到 bridge 的回调上
  private func makeIdleSession(_ bridge: SpeechBridge, id: String) throws
    -> SpeechRecognitionSession
  {
    let recognizer = try XCTUnwrap(SFSpeechRecognizer(locale: Locale(identifier: "en-US")))
    let options = try SpeechBridge.parseStartOptions([
      "sessionId": id, "lang": "en-US", "continuous": true,
    ])
    return bridge.makeSession(options: options, recognizer: recognizer)
  }

  func testPageDidResetAbortsActiveSession() throws {
    let bridge = SpeechBridge()
    let session = try makeIdleSession(bridge, id: "old-1")
    bridge.active = session
    bridge.pageDidReset()
    XCTAssertTrue(session.finished, "旧页面没了，识别必须停下，不能等 30 秒空闲超时")
    XCTAssertNil(bridge.active)
  }

  func testPageDidResetDropsPendingStart() {
    let bridge = SpeechBridge()
    bridge.pendingStart = PendingStart(sessionId: "old-1")
    bridge.pageDidReset()
    XCTAssertNil(bridge.pendingStart, "等权限的 start 也要作废，不能替已经不在的页面开始识别")
  }
}
