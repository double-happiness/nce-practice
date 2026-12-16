import Foundation

/// speech.* 原生桥：SFSpeechRecognizer（requiresOnDeviceRecognition）离线识别（§7.3.2、§8.4）。
/// 接口桩（T0）：所有 op 回复 E_TODO。由 T7 实现；识别事件通过 host.emit(channel: "speech", payload:) 发给页面。
final class SpeechBridge: BridgeModule {
  let namespaces = ["speech"]
  let ops: Set<String> = [
    "speech.availability",  // { lang } → { status: 'available' | 'unavailable', authorized, reason? }
    "speech.start",  // { sessionId, lang, continuous, interimResults, contextualStrings? } → { started: true }；E_BUSY / E_DENIED / E_UNSUPPORTED
    "speech.stop",  // { sessionId } → {}
    "speech.abort",  // { sessionId } → {}
  ]
  private weak var host: BridgeHost?

  func attach(host: BridgeHost) {
    self.host = host
  }

  func handle(_ call: BridgeCall, reply: @escaping (BridgeResult) -> Void) {
    reply(.failure(.todo(task: "T7", what: call.op)))
  }
}
