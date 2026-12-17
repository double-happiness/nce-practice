import AVFoundation

/// 和课文原声有关的系统音频事件，推给页面（channel `audio`，§8.4）。
/// 页面侧 ios/runtime/now-playing.js 据此在打断结束后恢复播放、拔掉耳机时暂停。
enum AudioEvent: Equatable {
  /// 来电、闹钟、Siri、其他 App 抢占
  case interruptionBegan
  /// 打断结束；shouldResume：系统是否提示可以接着放
  case interruptionEnded(shouldResume: Bool)
  /// 正在用的耳机、蓝牙等外接输出没了，接着放就会外放
  case outputLost

  var payload: [String: Any] {
    switch self {
    case .interruptionBegan: return ["type": "interruption-began"]
    case .interruptionEnded(let shouldResume):
      return ["type": "interruption-ended", "shouldResume": shouldResume]
    case .outputLost: return ["type": "output-lost"]
    }
  }

  /// `AVAudioSession.interruptionNotification` 的 userInfo → 事件；缺字段或类型未知时为 nil。
  /// 因输出设备断开而打断的按 outputLost 处理：之后即使打断结束也不该自动外放
  static func interruption(_ userInfo: [AnyHashable: Any]?) -> AudioEvent? {
    guard let rawType = userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
      let type = AVAudioSession.InterruptionType(rawValue: rawType)
    else { return nil }
    switch type {
    case .began:
      let reason = userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt
      return reason == AVAudioSession.InterruptionReason.routeDisconnected.rawValue
        ? .outputLost : .interruptionBegan
    case .ended:
      let options = userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
      return .interruptionEnded(
        shouldResume: AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume))
    @unknown default:
      return nil
    }
  }

  /// `AVAudioSession.routeChangeNotification` 的 userInfo → 事件
  static func routeChange(_ userInfo: [AnyHashable: Any]?) -> AudioEvent? {
    guard let rawReason = userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
      let reason = AVAudioSession.RouteChangeReason(rawValue: rawReason)
    else { return nil }
    let previous =
      userInfo?[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription
    return routeChange(reason: reason, previousOutputs: previous?.outputs.map(\.portType))
  }

  /// 只有「原来的输出设备不可用了」才算；插上耳机、切换类别（语音识别进出录音）等都不算。
  /// 原来就是扬声器或听筒时也不算。查不到原来的设备时按外接处理：多停一次好过突然外放
  static func routeChange(
    reason: AVAudioSession.RouteChangeReason, previousOutputs: [AVAudioSession.Port]?
  ) -> AudioEvent? {
    guard reason == .oldDeviceUnavailable else { return nil }
    let builtIn: Set<AVAudioSession.Port> = [.builtInSpeaker, .builtInReceiver]
    if let previousOutputs, !previousOutputs.isEmpty, builtIn.isSuperset(of: previousOutputs) {
      return nil
    }
    return .outputLost
  }
}

/// 监听系统音频通知，只推事件、没有 op。打断的日志由 AppDelegate 记
final class AudioEventsBridge: BridgeModule {
  static let channel = "audio"
  let namespaces = [AudioEventsBridge.channel]
  let ops: Set<String> = []
  private weak var host: BridgeHost?
  private let center: NotificationCenter

  init(center: NotificationCenter = .default) {
    self.center = center
  }

  func attach(host: BridgeHost) {
    self.host = host
    center.addObserver(
      self, selector: #selector(interrupted(_:)),
      name: AVAudioSession.interruptionNotification, object: nil)
    center.addObserver(
      self, selector: #selector(routeChanged(_:)),
      name: AVAudioSession.routeChangeNotification, object: nil)
  }

  func handle(_ call: BridgeCall, reply: @escaping (BridgeResult) -> Void) {
    reply(.failure(BridgeError(code: BridgeErrorCode.unknownOp, message: "不支持的操作 \(call.op)")))
  }

  @objc private func interrupted(_ notification: Notification) {
    send(AudioEvent.interruption(notification.userInfo))
  }

  /// 路由变化的通知不在主线程发；host.emit 自己会切回主线程
  @objc private func routeChanged(_ notification: Notification) {
    guard let event = AudioEvent.routeChange(notification.userInfo) else { return }
    AppLog.shared.info("audio", "外接音频输出已断开")
    send(event)
  }

  private func send(_ event: AudioEvent?) {
    guard let event else { return }
    host?.emit(channel: Self.channel, payload: event.payload)
  }
}
