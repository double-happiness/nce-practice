import AVFoundation
import XCTest

@testable import NCE

/// 识别结束后什么时候恢复音频会话（RecordingAudioSession）。用假会话和手动时钟，不碰真实的音频硬件
final class RecordingAudioSessionTests: XCTestCase {
  private final class FakeAudioSession: AudioSessionControlling {
    var category: AVAudioSession.Category = .playback
    private(set) var log: [String] = []

    func setCategory(
      _ category: AVAudioSession.Category, mode: AVAudioSession.Mode,
      options: AVAudioSession.CategoryOptions
    ) throws {
      self.category = category
      log.append(category == .playAndRecord ? "record" : "playback")
      if category == .playback { XCTAssertEqual(mode, .spokenAudio) }
    }

    func setActive(_ active: Bool, options: AVAudioSession.SetActiveOptions) throws {
      log.append(active ? "activate" : "deactivate")
    }
  }

  private final class FakePage: BridgeHost {
    var presenter: UIViewController?
    var isPageCapturingMicrophone = false
    func emit(channel: String, payload: [String: Any]) {}
    func reloadWebView() {}
  }

  /// 手动推进的时钟：advance 时依次执行到点且没被取消的任务
  private final class ManualClock {
    private var now: TimeInterval = 0
    private var items: [(due: TimeInterval, work: DispatchWorkItem)] = []

    var pending: Int { items.filter { !$0.work.isCancelled }.count }

    func schedule(_ delay: TimeInterval, _ work: DispatchWorkItem) {
      items.append((now + delay, work))
    }

    func advance(_ seconds: TimeInterval) {
      let target = now + seconds
      while let next = items.filter({ $0.due <= target }).min(by: { $0.due < $1.due }) {
        items.removeAll { $0.work === next.work }
        now = max(now, next.due)
        if !next.work.isCancelled { next.work.perform() }
      }
      now = target
    }
  }

  private let audio = FakeAudioSession()
  private let page = FakePage()
  private let clock = ManualClock()
  private lazy var recording: RecordingAudioSession = {
    let recording = RecordingAudioSession(
      session: audio, schedule: { [clock] in clock.schedule($0, $1) })
    recording.host = page
    return recording
  }()

  /// 识别结束并过了 restoreDelay
  private func endRecognition() {
    recording.scheduleRestore(after: RecordingAudioSession.restoreDelay)
    clock.advance(RecordingAudioSession.restoreDelay)
  }

  // MARK: - 恢复类别

  func testRestoresPlaybackAfterRecognition() throws {
    try recording.enterRecording()
    XCTAssertEqual(audio.category, .playAndRecord)
    recording.scheduleRestore(after: RecordingAudioSession.restoreDelay)
    XCTAssertEqual(audio.category, .playAndRecord, "结束后先等一会儿，口语页会马上重启识别")
    clock.advance(RecordingAudioSession.restoreDelay)
    XCTAssertEqual(audio.category, .playback)
  }

  func testRestartCancelsPendingRestore() throws {
    try recording.enterRecording()
    recording.scheduleRestore(after: RecordingAudioSession.restoreDelay)
    try recording.enterRecording()
    clock.advance(60)
    XCTAssertEqual(audio.category, .playAndRecord, "重启的识别还在进行，不能切走类别")
    endRecognition()
    XCTAssertEqual(audio.category, .playback, "重启后类别仍记得是我们切的")
  }

  /// 先识别、后录音：识别结束时页面还在录，类别不能切走；录完再恢复
  func testDefersRestoreWhilePageIsRecording() throws {
    try recording.enterRecording()
    page.isPageCapturingMicrophone = true
    endRecognition()
    clock.advance(60)
    XCTAssertEqual(audio.category, .playAndRecord, "页面还在录音，切成 playback 会让它录不到声音")
    page.isPageCapturingMicrophone = false
    clock.advance(RecordingAudioSession.recheckInterval)
    XCTAssertEqual(audio.category, .playback)
  }

  /// 先录音、后识别：类别本来就是 playAndRecord，不是我们切的，结束后不动它
  func testLeavesCategoryAloneWhenPageWasRecordingFirst() throws {
    audio.category = .playAndRecord
    page.isPageCapturingMicrophone = true
    try recording.enterRecording()
    endRecognition()
    page.isPageCapturingMicrophone = false
    clock.advance(60)
    XCTAssertEqual(audio.category, .playAndRecord)
    XCTAssertFalse(audio.log.contains("playback"))
  }
}
