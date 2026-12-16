import AVFoundation
import XCTest

@testable import NCE

/// 识别结束后什么时候恢复类别、什么时候停用音频会话（RecordingAudioSession）。用假会话和手动时钟，不碰真实的音频硬件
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
      if active {
        if activationError != nil { throw activationError! }
        log.append("activate")
      } else {
        // 不带这个选项，被打断的其他 App 收不到「可以恢复了」
        log.append(options == .notifyOthersOnDeactivation ? "release" : "deactivate")
      }
    }

    var activationError: Error?
    var released: Bool { log.contains("release") || log.contains("deactivate") }
  }

  private final class FakePage: BridgeHost {
    var presenter: UIViewController?
    var isPageCapturingMicrophone = false
    var playback = PagePlayback.quiet
    /// true：查询不立即回调，攒着等 answer()
    var holdsAnswers = false
    private(set) var held: [(PagePlayback) -> Void] = []

    func emit(channel: String, payload: [String: Any]) {}
    func reloadWebView() {}

    func queryPagePlayback(_ completion: @escaping (PagePlayback) -> Void) {
      if holdsAnswers { held.append(completion) } else { completion(playback) }
    }

    func answer(_ playback: PagePlayback) {
      let waiting = held
      held = []
      waiting.forEach { $0(playback) }
    }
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
  private var inBackground = false
  private lazy var recording: RecordingAudioSession = {
    let recording = RecordingAudioSession(
      session: audio, isInBackground: { [unowned self] in inBackground },
      schedule: { [clock] in clock.schedule($0, $1) })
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

  // MARK: - 停用会话

  /// 页面安静：恢复类别后停用会话并通知其他 App，不再主动激活；之后不再有任何动作
  func testReleasesSessionWhenPageIsQuiet() throws {
    try recording.enterRecording()
    endRecognition()
    XCTAssertEqual(audio.log, ["record", "activate", "playback"], "第一次看到安静先不停用，可能马上有朗读")
    clock.advance(RecordingAudioSession.recheckInterval)
    XCTAssertEqual(audio.log, ["record", "activate", "playback", "release"])
    clock.advance(600)
    XCTAssertEqual(audio.log.count, 4)
    XCTAssertEqual(clock.pending, 0)
  }

  /// 识别结束后马上放原声或朗读：只恢复类别，播放期间绝不停用；放完再停用
  func testNeverReleasesWhilePageIsPlaying() throws {
    try recording.enterRecording()
    page.playback = .playing
    endRecognition()
    XCTAssertEqual(audio.category, .playback)
    clock.advance(600)
    XCTAssertFalse(audio.released, "会话上有正在播放的声音，停用会把它掐掉")
    page.playback = .quiet
    clock.advance(RecordingAudioSession.recheckInterval)
    XCTAssertFalse(audio.released, "句子之间的空档不算放完")
    clock.advance(RecordingAudioSession.recheckInterval)
    XCTAssertTrue(audio.released)
  }

  func testShortGapBetweenSentencesDoesNotRelease() throws {
    try recording.enterRecording()
    endRecognition()  // 第一次：安静
    page.playback = .playing
    clock.advance(RecordingAudioSession.recheckInterval)
    page.playback = .quiet
    clock.advance(RecordingAudioSession.recheckInterval)
    page.playback = .playing
    clock.advance(RecordingAudioSession.recheckInterval)
    XCTAssertFalse(audio.released)
  }

  /// 识别结束 → 放原声 → 锁屏：在后台不停用（包括在锁屏上按了暂停），回到前台、放完之后再停用
  func testLockScreenPlaybackKeepsSession() throws {
    try recording.enterRecording()
    page.playback = .playing
    endRecognition()
    inBackground = true
    clock.advance(RecordingAudioSession.recheckInterval)
    page.playback = .quiet  // 锁屏上按了暂停，还可能再按播放
    clock.advance(600)
    XCTAssertFalse(audio.released)
    XCTAssertEqual(clock.pending, 0, "锁屏播放期间不要一直轮询")

    inBackground = false
    recording.appWillEnterForeground()
    clock.advance(RecordingAudioSession.restoreDelay + RecordingAudioSession.recheckInterval)
    XCTAssertTrue(audio.released)
  }

  /// 识别中直接切到别的 App（页面没放过声音）：在后台也停用，让后台音乐恢复
  func testReleasesInBackgroundWhenPageNeverPlayed() throws {
    try recording.enterRecording()
    inBackground = true
    endRecognition()
    clock.advance(RecordingAudioSession.recheckInterval)
    XCTAssertTrue(audio.released)
  }

  func testDoesNotReleaseWhilePageIsRecording() throws {
    try recording.enterRecording()
    page.isPageCapturingMicrophone = true
    endRecognition()
    clock.advance(600)
    XCTAssertFalse(audio.released)
    page.isPageCapturingMicrophone = false
    clock.advance(RecordingAudioSession.recheckInterval * 2)
    XCTAssertTrue(audio.released)
  }

  /// 先录音、后识别：类别不是我们切的，不恢复；但会话是我们激活的，录完仍要停用
  func testReleasesEvenWhenCategoryWasNotSwitched() throws {
    audio.category = .playAndRecord
    page.isPageCapturingMicrophone = true
    try recording.enterRecording()
    endRecognition()
    page.isPageCapturingMicrophone = false
    clock.advance(RecordingAudioSession.recheckInterval * 2)
    XCTAssertEqual(audio.log, ["activate", "release"])
  }

  /// 查不到页面状态：只恢复类别，不停用，也不会一直查下去
  func testUnknownPageStateNeverReleases() throws {
    try recording.enterRecording()
    page.playback = .unknown
    endRecognition()
    clock.advance(600)
    XCTAssertEqual(audio.category, .playback)
    XCTAssertFalse(audio.released)
    XCTAssertEqual(clock.pending, 0)
  }

  /// 查询还没回来就又开始识别：旧查询的结果作废
  func testStaleAnswerAfterRestartIsIgnored() throws {
    try recording.enterRecording()
    endRecognition()  // 第一次安静
    page.holdsAnswers = true
    clock.advance(RecordingAudioSession.recheckInterval)
    XCTAssertEqual(page.held.count, 1)
    try recording.enterRecording()
    page.answer(.quiet)
    clock.advance(600)
    XCTAssertFalse(audio.released, "新的识别正在用麦克风")
  }

  /// 会话没激活成功（例如正在通话）：只恢复类别，没有可停用的
  func testFailedActivationOnlyRestoresCategory() {
    audio.activationError = NSError(domain: "test", code: 1)
    XCTAssertThrowsError(try recording.enterRecording())
    recording.scheduleRestore(after: 0)
    clock.advance(600)
    XCTAssertEqual(audio.log, ["record", "playback"])
  }

  func testMediaServicesResetOnlyRestoresCategory() throws {
    try recording.enterRecording()
    recording.restoreAfterMediaServicesReset()
    clock.advance(600)
    XCTAssertEqual(audio.log, ["record", "activate", "playback"], "重置后会话本来就没激活")
  }
}
