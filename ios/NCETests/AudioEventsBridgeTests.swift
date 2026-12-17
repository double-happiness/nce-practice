import AVFoundation
import XCTest

@testable import NCE

/// 打断恢复、拔耳机的判断（L7），以及通知 → 页面事件的整条链路
final class AudioEventsBridgeTests: XCTestCase {
  private func interruption(
    _ type: AVAudioSession.InterruptionType, options: AVAudioSession.InterruptionOptions? = nil,
    reason: AVAudioSession.InterruptionReason? = nil
  ) -> [AnyHashable: Any] {
    var info: [AnyHashable: Any] = [AVAudioSessionInterruptionTypeKey: type.rawValue]
    if let options { info[AVAudioSessionInterruptionOptionKey] = options.rawValue }
    if let reason { info[AVAudioSessionInterruptionReasonKey] = reason.rawValue }
    return info
  }

  // MARK: 打断

  func testInterruptionBegan() {
    XCTAssertEqual(AudioEvent.interruption(interruption(.began)), .interruptionBegan)
    XCTAssertEqual(
      AudioEvent.interruption(interruption(.began, reason: .default)), .interruptionBegan)
  }

  func testInterruptionEndedCarriesShouldResume() {
    XCTAssertEqual(
      AudioEvent.interruption(interruption(.ended, options: .shouldResume)),
      .interruptionEnded(shouldResume: true))
    XCTAssertEqual(
      AudioEvent.interruption(interruption(.ended, options: [])),
      .interruptionEnded(shouldResume: false))
  }

  func testInterruptionEndedWithoutOptionsDoesNotResume() {
    XCTAssertEqual(
      AudioEvent.interruption(interruption(.ended)), .interruptionEnded(shouldResume: false))
  }

  /// 耳机断开引起的打断：不能在打断结束后自动外放
  func testRouteDisconnectedInterruptionCountsAsOutputLost() {
    XCTAssertEqual(
      AudioEvent.interruption(interruption(.began, reason: .routeDisconnected)), .outputLost)
  }

  func testMalformedInterruptionIsIgnored() {
    XCTAssertNil(AudioEvent.interruption(nil))
    XCTAssertNil(AudioEvent.interruption([AVAudioSessionInterruptionTypeKey: UInt(99)]))
  }

  // MARK: 拔耳机

  func testLosingExternalOutputPauses() {
    for port in [AVAudioSession.Port.headphones, .bluetoothA2DP, .bluetoothLE, .usbAudio, .carAudio] {
      XCTAssertEqual(
        AudioEvent.routeChange(reason: .oldDeviceUnavailable, previousOutputs: [port]),
        .outputLost, port.rawValue)
    }
  }

  func testLosingBuiltInOutputIsIgnored() {
    XCTAssertNil(
      AudioEvent.routeChange(reason: .oldDeviceUnavailable, previousOutputs: [.builtInSpeaker]))
    XCTAssertNil(
      AudioEvent.routeChange(reason: .oldDeviceUnavailable, previousOutputs: [.builtInReceiver]))
  }

  /// 查不到原来的设备：宁可多停一次，也不突然外放
  func testUnknownPreviousOutputPauses() {
    XCTAssertEqual(
      AudioEvent.routeChange(reason: .oldDeviceUnavailable, previousOutputs: nil), .outputLost)
    XCTAssertEqual(
      AudioEvent.routeChange(reason: .oldDeviceUnavailable, previousOutputs: []), .outputLost)
  }

  /// 插上耳机、语音识别切换类别等都不该暂停
  func testOtherRouteChangesAreIgnored() {
    for reason in [
      AVAudioSession.RouteChangeReason.newDeviceAvailable, .categoryChange, .override,
      .routeConfigurationChange, .wakeFromSleep, .unknown,
    ] {
      XCTAssertNil(AudioEvent.routeChange(reason: reason, previousOutputs: [.headphones]))
    }
    XCTAssertNil(AudioEvent.routeChange(nil))
  }

  // MARK: 通知 → 页面事件

  private final class FakeHost: BridgeHost {
    var presenter: UIViewController?
    private(set) var events: [(channel: String, payload: [String: Any])] = []
    func emit(channel: String, payload: [String: Any]) { events.append((channel, payload)) }
    func reloadWebView() {}
  }

  func testNotificationsReachThePage() {
    let center = NotificationCenter()
    let host = FakeHost()
    let bridge = AudioEventsBridge(center: center)
    bridge.attach(host: host)

    center.post(
      name: AVAudioSession.interruptionNotification, object: nil, userInfo: interruption(.began))
    center.post(
      name: AVAudioSession.interruptionNotification, object: nil,
      userInfo: interruption(.ended, options: .shouldResume))
    center.post(
      name: AVAudioSession.routeChangeNotification, object: nil,
      userInfo: [
        AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.categoryChange.rawValue
      ])
    center.post(
      name: AVAudioSession.routeChangeNotification, object: nil,
      userInfo: [
        AVAudioSessionRouteChangeReasonKey:
          AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue
      ])

    XCTAssertEqual(host.events.map(\.channel), ["audio", "audio", "audio"])
    XCTAssertEqual(
      host.events.map { $0.payload["type"] as? String },
      ["interruption-began", "interruption-ended", "output-lost"])
    XCTAssertEqual(host.events[1].payload["shouldResume"] as? Bool, true)
  }

  func testHasNoOps() {
    XCTAssertTrue(AudioEventsBridge().ops.isEmpty)
  }
}
