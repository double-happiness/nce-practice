import AVFoundation
import XCTest

@testable import NCE

/// 音频会话：启动时只设类别（.playback/.spokenAudio），打断通知转成日志
final class AudioSessionTests: XCTestCase {
  func testCategoryIsConfiguredAtLaunch() {
    // 测试宿主就是 App 本身，didFinishLaunching 已经跑过
    let session = AVAudioSession.sharedInstance()
    XCTAssertEqual(session.category, .playback)
    XCTAssertEqual(session.mode, .spokenAudio)
  }

  /// 用真实的 AVAudioSession 走一遍识别的切换：从启动时的状态（只设了类别、App 没主动激活）切到 playAndRecord
  /// 并激活，结束后恢复成 playback/spokenAudio 并停用。什么时候恢复、停用见 RecordingAudioSessionTests
  func testRecordingSwitchAndRestoreFromLaunchState() throws {
    final class QuietPage: BridgeHost {
      var presenter: UIViewController?
      func emit(channel: String, payload: [String: Any]) {}
      func reloadWebView() {}
      func queryPagePlayback(_ completion: @escaping (PagePlayback) -> Void) { completion(.quiet) }
    }
    let session = AVAudioSession.sharedInstance()
    XCTAssertEqual(session.category, .playback)
    var checks: [DispatchWorkItem] = []
    let page = QuietPage()
    let recording = RecordingAudioSession(session: session, schedule: { checks.append($1) })
    recording.host = page
    try recording.enterRecording()
    XCTAssertEqual(session.category, .playAndRecord)
    recording.scheduleRestore(after: 0)
    while !checks.isEmpty { checks.removeFirst().perform() }
    XCTAssertEqual(session.category, .playback)
    XCTAssertEqual(session.mode, .spokenAudio)
  }

  func testDescribeInterruptionBegan() {
    let entry = AppDelegate.describeInterruption([
      AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue,
      AVAudioSessionInterruptionReasonKey: UInt(0),
    ])
    XCTAssertEqual(entry.message, "音频会话被打断")
    XCTAssertEqual(entry.ctx["reason"] as? UInt, 0)
  }

  func testDescribeInterruptionEnded() {
    let entry = AppDelegate.describeInterruption([
      AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
      AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue,
    ])
    XCTAssertEqual(entry.message, "音频会话打断结束")
    XCTAssertEqual(entry.ctx["shouldResume"] as? Bool, true)
  }

  func testDescribeInterruptionMalformed() {
    XCTAssertEqual(AppDelegate.describeInterruption(nil).message, "音频会话打断通知缺少类型")
    XCTAssertEqual(
      AppDelegate.describeInterruption([AVAudioSessionInterruptionTypeKey: UInt(99)]).message,
      "音频会话打断（未知类型 99）")
  }
}
