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
