import AVFoundation
import Foundation
import Speech
import UIKit

/// speech.* 原生桥：SFSpeechRecognizer 本机离线识别（requiresOnDeviceRecognition），采集方案 S1（§7.3.2、§8.4）。
///
/// - 麦克风由 AVAudioEngine 采集，送进 SFSpeechAudioBufferRecognitionRequest。识别期间音频会话切到 playAndRecord，
///   结束后稍等一会儿再恢复成 AppDelegate 设的 playback/spokenAudio（口语页会在 end 之后立刻重启识别，避免来回切），
///   确认页面没在录音、没在出声后再停用会话（见 RecordingAudioSession）。
/// - 同一时刻只有一个识别会话：新的 start 会中止旧会话（旧会话收到 error:aborted + end）；
///   上一个 start 还在等权限时再来 start 回 E_BUSY。
/// - 端点检测看识别结果：1.2 s 没有新的中间结果算一句说完。非连续模式随即定稿并结束；连续模式在内部换一个新请求接着听，
///   页面的结果列表追加一段。开头 8 s 没听到话 → error:no-speech。
/// - 事件经 host.emit(channel: "speech") 发给页面：{ sessionId, type, resultIndex?, results?, error?, message? }，
///   type 是 start / audiostart / speechstart / result / speechend / audioend / error / end；开始过的会话恰好一个 end。
///   result 只带被更新的那一段（resultIndex 是段号）。页面可见的事件顺序由 ios/runtime/speech-polyfill.js 保证。
/// - 原生错误统一映射成 Web Speech 错误码（not-allowed、no-speech、audio-capture、aborted、language-not-supported）。
///   Speech 框架的错误域 / 错误码对照来自公开资料和社区经验，待真机核对（T9）。
final class SpeechBridge: BridgeModule {
  static let channel = "speech"
  static let defaultLang = "en-US"
  /// 与 speech-polyfill.js 的截断上限一致
  static let maxContextualStrings = 100
  static let maxContextualStringLength = 200
  private static let logCategory = "speech"
  private static let sessionIdPattern = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{1,64}$")
  /// BCP 47 的常见形式：en、en-US、zh-Hans-CN（也接受下划线）
  private static let langPattern = try! NSRegularExpression(
    pattern: "^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8}){0,3}$")

  let namespaces = ["speech"]
  let ops: Set<String> = [
    // { lang, requestPermission? } → { status: 'available' | 'unavailable', authorized, reason?, lang, permissions }
    "speech.availability",
    // { sessionId, lang, continuous, interimResults, contextualStrings? } → { started: true }
    // 等权限期间被 stop / abort 取消时回 { started: false }；E_BUSY / E_DENIED / E_UNSUPPORTED / E_IO / E_BAD_ARGS
    "speech.start",
    // { sessionId } → {}：停止采集，已说的部分定稿后 end；会话不存在时什么也不做
    "speech.stop",
    // { sessionId } → {}：立即丢弃，发 end
    "speech.abort",
  ]

  private weak var host: BridgeHost?
  /// 已收到 start、正在等权限的会话（同一时刻最多一个）
  var pendingStart: PendingStart?
  var active: SpeechRecognitionSession?
  private let audioSession = RecordingAudioSession()
  private var observers: [NSObjectProtocol] = []

  deinit {
    observers.forEach { NotificationCenter.default.removeObserver($0) }
  }

  func attach(host: BridgeHost) {
    self.host = host
    audioSession.host = host
    observeSystemEvents()
  }

  /// 看门狗时长（BridgeModule.replyTimeout）：speech.start 和带 requestPermission 的 speech.availability
  /// 要等用户点系统权限框，不设原生超时（speech-polyfill 自己等 120 s，并把 E_TIMEOUT 当作「原生可能还在启动」处理）；
  /// stop / abort 同步回复，用默认值。漏回复仍由 BridgeReply 的 deinit 兜底
  func replyTimeout(for op: String) -> TimeInterval? {
    switch op {
    case "speech.start", "speech.availability": return nil
    default: return BridgeRouter.defaultReplyTimeout
    }
  }

  func handle(_ call: BridgeCall, reply: @escaping (BridgeResult) -> Void) {
    do {
      switch call.op {
      case "speech.availability":
        try availability(call.args, reply: reply)
      case "speech.start":
        try start(call.args, reply: reply)
      case "speech.stop":
        try control(call.args, abort: false)
        reply(.success([String: Any]()))
      case "speech.abort":
        try control(call.args, abort: true)
        reply(.success([String: Any]()))
      default:
        reply(
          .failure(BridgeError(code: BridgeErrorCode.unknownOp, message: "不支持的操作 \(call.op)")))
      }
    } catch let error as BridgeError {
      reply(.failure(error))
    } catch {
      reply(.failure(.badArgs(String(describing: error))))
    }
  }

  // MARK: - speech.availability

  private func availability(_ args: [String: Any], reply: @escaping (BridgeResult) -> Void) throws {
    let lang = try Self.parseLang(args)
    let requestPermission = try Self.bool(args, "requestPermission")
    guard requestPermission, !SpeechPermissions.allDetermined else {
      reply(.success(Self.availabilityReport(lang: lang)))
      return
    }
    // install() 走这里：先弹权限框（已决定的不弹），再报告状态
    SpeechPermissions.request { _ in
      reply(.success(Self.availabilityReport(lang: lang)))
    }
  }

  /// 状态只看本机能否离线识别这种语言；权限单独报告（被拒时 start 回 E_DENIED，页面显示 not-allowed）
  static func availabilityReport(lang: String) -> [String: Any] {
    var report: [String: Any] = [
      "lang": lang,
      "authorized": SpeechPermissions.allGranted,
      "permissions": [
        "speech": SpeechPermissions.speechStatusText,
        "microphone": SpeechPermissions.microphoneStatusText,
      ],
    ]
    switch lookupRecognizer(lang: lang) {
    case .ready:
      report["status"] = "available"
    case .unavailable(let reason, _):
      report["status"] = "unavailable"
      report["reason"] = reason
    }
    return report
  }

  private enum RecognizerLookup {
    case ready(SFSpeechRecognizer)
    /// reason：locale-unsupported（系统不支持这种语言）/ on-device-unsupported（没有离线模型）
    case unavailable(reason: String, message: String)
  }

  private static func lookupRecognizer(lang: String) -> RecognizerLookup {
    guard matches(langPattern, lang),
      let recognizer = SFSpeechRecognizer(locale: Locale(identifier: lang))
    else {
      return .unavailable(reason: "locale-unsupported", message: "系统不支持 \(lang) 的语音识别")
    }
    // 只用本机识别，不允许退回苹果服务器（§7.3.2）
    guard recognizer.supportsOnDeviceRecognition else {
      return .unavailable(
        reason: "on-device-unsupported",
        message: "这台设备还没有 \(lang) 的离线识别模型（可在 设置 → 通用 → 键盘 打开听写后联网下载）")
    }
    return .ready(recognizer)
  }

  // MARK: - speech.start

  private func start(_ args: [String: Any], reply: @escaping (BridgeResult) -> Void) throws {
    let options = try Self.parseStartOptions(args)
    guard pendingStart == nil else {
      throw BridgeError(code: BridgeErrorCode.busy, message: "上一次识别还在等待权限确认")
    }
    guard UIApplication.shared.applicationState != .background else {
      throw BridgeError(code: BridgeErrorCode.busy, message: "App 在后台，不能开始识别")
    }
    if let current = active {
      AppLog.shared.info(
        Self.logCategory, "新的识别开始，中止上一次",
        ctx: ["previous": current.options.sessionId, "next": options.sessionId])
      current.finish(error: SpeechErrorCode.aborted, message: "被新的识别中止", deliverPending: false)
    }
    let recognizer: SFSpeechRecognizer
    switch Self.lookupRecognizer(lang: options.lang) {
    case .ready(let value):
      recognizer = value
    case .unavailable(_, let message):
      throw BridgeError(code: BridgeErrorCode.unsupported, message: message)
    }
    recognizer.queue = OperationQueue.main  // 识别回调都在主线程处理

    let ticket = PendingStart(sessionId: options.sessionId)
    pendingStart = ticket
    SpeechPermissions.request { [weak self] outcome in
      guard let self else {
        reply(.failure(.io("语音识别模块已释放")))
        return
      }
      // 等权限期间被 stop / abort 取消：不开始，告诉页面没有开始
      guard self.pendingStart === ticket else {
        reply(.success(["started": false]))
        return
      }
      self.pendingStart = nil
      switch self.begin(options: options, recognizer: recognizer, permission: outcome) {
      case .success(let session):
        reply(.success(["started": true]))
        session.announceStarted()
      case .failure(let error):
        reply(.failure(error))
      }
    }
  }

  private func begin(
    options: SpeechRecognitionSession.Options, recognizer: SFSpeechRecognizer,
    permission: SpeechPermissions.Outcome
  ) -> Result<SpeechRecognitionSession, BridgeError> {
    if let blocker = Self.startBlocker(
      permission: permission,
      inBackground: UIApplication.shared.applicationState == .background,
      recognizerAvailable: recognizer.isAvailable)
    {
      return .failure(blocker)
    }
    do {
      try audioSession.enterRecording()
    } catch {
      audioSession.scheduleRestore(after: 0)
      return .failure(
        BridgeError(
          code: BridgeErrorCode.busy,
          message: "音频会话被占用（例如正在通话）：\(error.localizedDescription)"))
    }

    let session = makeSession(options: options, recognizer: recognizer)
    do {
      try session.begin()
    } catch {
      audioSession.scheduleRestore(after: 0)
      if let bridgeError = error as? BridgeError { return .failure(bridgeError) }
      return .failure(.io("识别启动失败：\(error.localizedDescription)"))
    }
    active = session
    AppLog.shared.info(
      Self.logCategory, "识别开始",
      ctx: [
        "sessionId": options.sessionId, "lang": options.lang, "continuous": options.continuous,
        "interimResults": options.interimResults, "phrases": options.contextualStrings.count,
      ])
    return .success(session)
  }

  /// 权限问完之后、开麦克风之前的检查：返回不能开始的原因，nil 表示可以开始。
  /// `isAvailable == false` 只表示识别器眼下不能用（系统正忙、模型正在加载等），过一会儿可能就好，所以回可重试的 E_BUSY；
  /// E_UNSUPPORTED 只留给「这台设备不能离线识别这种语言」（lookupRecognizer），页面会据此认为本机识别用不了。
  static func startBlocker(
    permission: SpeechPermissions.Outcome, inBackground: Bool, recognizerAvailable: Bool
  ) -> BridgeError? {
    if case .denied(let message) = permission {
      return BridgeError(code: BridgeErrorCode.denied, message: message)
    }
    if inBackground {
      return BridgeError(code: BridgeErrorCode.busy, message: "App 在后台，不能开始识别")
    }
    if !recognizerAvailable {
      return BridgeError(code: BridgeErrorCode.busy, message: "本机语音识别暂时不可用，请稍后再试")
    }
    return nil
  }

  /// 建一个还没开始采集的会话：事件发给页面，结束时回到 sessionDidFinish
  func makeSession(options: SpeechRecognitionSession.Options, recognizer: SFSpeechRecognizer)
    -> SpeechRecognitionSession
  {
    SpeechRecognitionSession(
      options: options, recognizer: recognizer,
      emit: { [weak self] payload in
        self?.host?.emit(channel: Self.channel, payload: payload)
      },
      onFinish: { [weak self] session in
        self?.sessionDidFinish(session)
      })
  }

  private func sessionDidFinish(_ session: SpeechRecognitionSession) {
    if active === session { active = nil }
    audioSession.scheduleRestore(after: RecordingAudioSession.restoreDelay)
  }

  // MARK: - speech.stop / speech.abort

  private func control(_ args: [String: Any], abort: Bool) throws {
    let sessionId = try Self.parseSessionId(args)
    if let pending = pendingStart, pending.sessionId == sessionId {
      pendingStart = nil  // 权限回来后 start 回复 { started: false }
      return
    }
    guard let session = active, session.options.sessionId == sessionId else { return }
    if abort {
      session.finish(error: nil, message: nil, deliverPending: false)
    } else {
      session.requestStop()
    }
  }

  // MARK: - 页面重置

  /// 网页内容进程被系统终止：旧页面的 pagehide 发不出来，没人会再 stop / abort，
  /// 不管的话麦克风要开到空闲超时，一直有人说话就一直续下去。
  /// 正在等权限的 start 也作废，免得用户点完权限框后替一个已经不存在的页面开始识别。
  func pageDidReset() {
    pendingStart = nil
    guard let session = active else { return }
    AppLog.shared.warn(
      Self.logCategory, "网页内容进程已终止，中止识别", ctx: ["sessionId": session.options.sessionId])
    session.finish(error: nil, message: nil, deliverPending: false)
  }

  // MARK: - 系统事件：来电等打断、媒体服务重置、进入后台

  private func observeSystemEvents() {
    let center = NotificationCenter.default
    observers.append(
      center.addObserver(
        forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
      ) { [weak self] notification in
        self?.handleInterruption(notification)
      })
    observers.append(
      center.addObserver(
        forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.handleMediaServicesReset()
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.handleDidEnterBackground()
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.audioSession.appWillEnterForeground()
      })
  }

  /// 来电、闹钟等打断：中止识别（页面按 aborted 处理：对话页静默收尾，口语页会尝试重启）
  private func handleInterruption(_ notification: Notification) {
    guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
      AVAudioSession.InterruptionType(rawValue: raw) == .began, let session = active
    else { return }
    AppLog.shared.info(
      Self.logCategory, "音频被系统打断，中止识别", ctx: ["sessionId": session.options.sessionId])
    session.finish(
      error: SpeechErrorCode.aborted, message: "录音被系统打断（来电、闹钟等）", deliverPending: false)
  }

  /// 媒体服务重置后引擎和会话配置都失效：结束识别，并把类别恢复成 playback
  private func handleMediaServicesReset() {
    AppLog.shared.warn(Self.logCategory, "媒体服务已重置")
    active?.finish(
      error: SpeechErrorCode.audioCapture, message: "系统音频服务重置，识别已停止", deliverPending: false)
    audioSession.restoreAfterMediaServicesReset()
  }

  /// 进入后台就停掉麦克风，不在后台继续录音识别
  private func handleDidEnterBackground() {
    guard let session = active else { return }
    AppLog.shared.info(
      Self.logCategory, "App 进入后台，中止识别", ctx: ["sessionId": session.options.sessionId])
    session.finish(
      error: SpeechErrorCode.aborted, message: "App 进入后台，识别已停止", deliverPending: false)
  }

  // MARK: - 参数

  static func parseStartOptions(_ args: [String: Any]) throws -> SpeechRecognitionSession.Options {
    let sessionId = try parseSessionId(args)
    let lang = try parseLang(args)
    guard matches(langPattern, lang) else {
      throw BridgeError(code: BridgeErrorCode.unsupported, message: "不支持的识别语言：\(lang)")
    }
    return SpeechRecognitionSession.Options(
      sessionId: sessionId, lang: lang, continuous: try bool(args, "continuous"),
      interimResults: try bool(args, "interimResults"),
      contextualStrings: try contextualStrings(args))
  }

  static func parseSessionId(_ args: [String: Any]) throws -> String {
    let sessionId = try BridgeArgs.string(args, "sessionId", maxLength: 64) ?? ""
    guard matches(sessionIdPattern, sessionId) else {
      throw BridgeError.badArgs("sessionId 只能包含字母、数字、下划线和短横线（1–64 个字符）")
    }
    return sessionId
  }

  /// 缺省或空串时用 en-US（页面没设 lang 时 Chrome 会跟随页面语言，这里固定英语）
  static func parseLang(_ args: [String: Any]) throws -> String {
    let lang =
      try BridgeArgs.string(args, "lang", required: false, maxLength: 35)?
      .trimmingCharacters(in: .whitespaces) ?? ""
    return lang.isEmpty ? defaultLang : lang
  }

  static func bool(_ args: [String: Any], _ key: String) throws -> Bool {
    guard let raw = args[key], !(raw is NSNull) else { return false }
    guard let value = raw as? Bool else { throw BridgeError.badArgs("参数 \(key) 必须是布尔值") }
    return value
  }

  /// phrases 映射来的识别偏置词：字符串数组，去空白、去重；数量和长度超限报 E_BAD_ARGS（polyfill 已按同样的上限截断）
  static func contextualStrings(_ args: [String: Any]) throws -> [String] {
    guard let raw = args["contextualStrings"], !(raw is NSNull) else { return [] }
    guard let list = raw as? [Any] else { throw BridgeError.badArgs("contextualStrings 必须是字符串数组") }
    guard list.count <= maxContextualStrings else {
      throw BridgeError.badArgs("contextualStrings 最多 \(maxContextualStrings) 条")
    }
    var strings: [String] = []
    for item in list {
      guard let text = item as? String else {
        throw BridgeError.badArgs("contextualStrings 必须是字符串数组")
      }
      guard text.count <= maxContextualStringLength else {
        throw BridgeError.badArgs("contextualStrings 每条最长 \(maxContextualStringLength) 个字符")
      }
      let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty, !strings.contains(trimmed) { strings.append(trimmed) }
    }
    return strings
  }

  private static func matches(_ pattern: NSRegularExpression, _ text: String) -> Bool {
    pattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
  }
}

/// 页面能看到的 Web Speech 错误码（与 speech-polyfill.js、Chrome 一致）
enum SpeechErrorCode {
  static let notAllowed = "not-allowed"
  static let noSpeech = "no-speech"
  static let audioCapture = "audio-capture"
  static let aborted = "aborted"
  static let languageNotSupported = "language-not-supported"

  /// 识别任务的错误 → Web Speech 错误码。错误域和错误码没有官方清单，以下来自公开资料和社区经验，待真机核对：
  /// - kAFAssistantErrorDomain 1110（没有检测到语音）、203（没有识别结果）→ no-speech
  /// - kAFAssistantErrorDomain 216、209、301（请求被取消）→ aborted
  /// - kAFAssistantErrorDomain 1700、kLSRErrorDomain（本机模型 / 听写不可用）→ language-not-supported
  /// - 其他 → audio-capture
  static func from(_ error: NSError) -> String {
    switch (error.domain, error.code) {
    case ("kAFAssistantErrorDomain", 1110), ("kAFAssistantErrorDomain", 203):
      return noSpeech
    case ("kAFAssistantErrorDomain", 216), ("kAFAssistantErrorDomain", 209),
      ("kAFAssistantErrorDomain", 301):
      return aborted
    case ("kAFAssistantErrorDomain", 1700), ("kLSRErrorDomain", _):
      return languageNotSupported
    default:
      return audioCapture
    }
  }

  /// 识别任务出错时给用户看的说明（页面会直接显示）；错误域、错误码只进日志
  static func userMessage(for code: String) -> String {
    switch code {
    case noSpeech: return "没有听到说话"
    case aborted: return "识别已取消"
    case languageNotSupported: return "本机语音识别暂时不可用，请稍后再试"
    default: return "识别中断了，请再试一次"
    }
  }
}

/// 等权限的 start（用对象身份判断是否已被取消）
final class PendingStart {
  let sessionId: String

  init(sessionId: String) {
    self.sessionId = sessionId
  }
}

// MARK: - 权限

/// 语音识别 + 麦克风权限（iOS 17 起麦克风权限走 AVAudioApplication）
enum SpeechPermissions {
  enum Outcome {
    case granted
    case denied(String)
  }

  static var speechStatusText: String {
    switch SFSpeechRecognizer.authorizationStatus() {
    case .authorized: return "authorized"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "notDetermined"
    @unknown default: return "unknown"
    }
  }

  static var microphoneStatusText: String {
    switch AVAudioApplication.shared.recordPermission {
    case .granted: return "granted"
    case .denied: return "denied"
    case .undetermined: return "undetermined"
    @unknown default: return "unknown"
    }
  }

  static var allGranted: Bool {
    SFSpeechRecognizer.authorizationStatus() == .authorized
      && AVAudioApplication.shared.recordPermission == .granted
  }

  static var allDetermined: Bool {
    SFSpeechRecognizer.authorizationStatus() != .notDetermined
      && AVAudioApplication.shared.recordPermission != .undetermined
  }

  /// 依次请求语音识别和麦克风权限（已决定的不弹窗），在主线程回调
  static func request(_ completion: @escaping (Outcome) -> Void) {
    requestSpeech { speechGranted in
      guard speechGranted else {
        completion(.denied("没有语音识别权限：请到「设置 → 隐私与安全性 → 语音识别」里允许本 App"))
        return
      }
      requestMicrophone { microphoneGranted in
        completion(
          microphoneGranted ? .granted : .denied("没有麦克风权限：请到「设置 → 隐私与安全性 → 麦克风」里允许本 App"))
      }
    }
  }

  private static func requestSpeech(_ completion: @escaping (Bool) -> Void) {
    switch SFSpeechRecognizer.authorizationStatus() {
    case .authorized:
      completion(true)
    case .notDetermined:
      SFSpeechRecognizer.requestAuthorization { status in
        DispatchQueue.main.async { completion(status == .authorized) }
      }
    default:
      completion(false)
    }
  }

  private static func requestMicrophone(_ completion: @escaping (Bool) -> Void) {
    switch AVAudioApplication.shared.recordPermission {
    case .granted:
      completion(true)
    case .undetermined:
      AVAudioApplication.requestRecordPermission { granted in
        DispatchQueue.main.async { completion(granted) }
      }
    default:
      completion(false)
    }
  }
}

// MARK: - 音频会话

/// RecordingAudioSession 用到的那部分 AVAudioSession；测试换成假会话，记录调用顺序
protocol AudioSessionControlling: AnyObject {
  var category: AVAudioSession.Category { get }
  func setCategory(
    _ category: AVAudioSession.Category, mode: AVAudioSession.Mode,
    options: AVAudioSession.CategoryOptions) throws
  func setActive(_ active: Bool, options: AVAudioSession.SetActiveOptions) throws
}

extension AVAudioSession: AudioSessionControlling {}

/// 识别期间切到 playAndRecord 并激活会话；结束后分两步还回去，期间只要又开始识别就取消。只在主线程使用。
///
/// 1. 恢复类别：切回 playback/spokenAudio（AppDelegate 的默认配置）。进入识别时会话已经是 playAndRecord
///    （例如页面的 getUserMedia 正在录音）就不动它，结束后也不恢复；结束时页面还在录音就等它录完。
/// 2. 释放会话：带 notifyOthersOnDeactivation 停用，被识别打断的其他 App（后台音乐）才会恢复。
///    不停用的话会话一直被占着；恢复类别时也不再主动激活，WebKit 播放时会自己激活（同 AppDelegate）。
///
/// 停用前必须确认页面安静。AVAudioSession.h 对 setActive 的说明：调用前要先停掉所有在跑的 I/O；还有 I/O 在跑时
/// 会话照样会被停用，只是返回 AVAudioSessionErrorCodeIsBusy，从 iOS 26 起连这个错误也不返回。
/// 也就是说「先停用、出错再说」会把正在放的原声或 TTS 掐掉，而且事后无从得知。
///
/// 取舍：
/// - 连续两次（间隔 2 s）都没在录音、没在出声才停用，音乐大约在识别结束 3 s 后恢复。对话练习里识别完马上有朗读，
///   句子之间也有空档，只看一次会让后台音乐断断续续。
/// - 查不到页面状态时按「可能在播」处理，多次查不到就放弃：宁可音乐不恢复，也不掐掉页面的声音。
/// - 识别之后页面放过声音、App 又到了后台（锁屏播放，包括在锁屏上按了暂停）：会话归页面用，不停用；回到前台再看。
final class RecordingAudioSession {
  /// 延迟执行（默认主队列 asyncAfter）；测试换成手动推进
  typealias Scheduler = (_ delay: TimeInterval, _ work: DispatchWorkItem) -> Void

  /// 结束后多久恢复类别：口语页 end 之后会马上重启识别，期间不来回切换
  static let restoreDelay: TimeInterval = 1.0
  /// 之后隔多久再看一次页面的录音和播放状态
  static let recheckInterval: TimeInterval = 2.0
  /// 连续几次看到页面安静才停用会话
  static let quietChecksBeforeRelease = 2
  /// 连续几次查不到页面状态就放弃停用
  static let maxUnknownChecks = 5

  weak var host: BridgeHost?
  private let session: AudioSessionControlling
  private let isInBackground: () -> Bool
  private let schedule: Scheduler
  /// 类别是我们切成 playAndRecord 的，还没有恢复
  private var switched = false
  /// 会话是我们激活的，还没有停用
  private var holding = false
  private var pendingCheck: DispatchWorkItem?
  /// 每次进入识别或重新安排检查都加 1：查询页面状态是异步的，回来时轮次变了就丢弃
  private var round = 0
  private var quietChecks = 0
  private var unknownChecks = 0
  /// 识别结束后页面放过声音
  private var pagePlayed = false
  /// 检查因为 App 在后台而停下，等回到前台
  private var resumeInForeground = false

  init(
    session: AudioSessionControlling = AVAudioSession.sharedInstance(),
    isInBackground: @escaping () -> Bool = {
      UIApplication.shared.applicationState == .background
    },
    schedule: @escaping Scheduler = {
      DispatchQueue.main.asyncAfter(deadline: .now() + $0, execute: $1)
    }
  ) {
    self.session = session
    self.isInBackground = isInBackground
    self.schedule = schedule
  }

  func enterRecording() throws {
    cancelCheck()
    if session.category != .playAndRecord {
      // defaultToSpeaker：识别期间 TTS / 原声仍从扬声器出声，而不是听筒
      try session.setCategory(
        .playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothA2DP])
      switched = true
    }
    try session.setActive(true, options: [])
    holding = true
  }

  /// 识别结束（或没能开始）后调用
  func scheduleRestore(after delay: TimeInterval) {
    guard switched || holding else { return }
    quietChecks = 0
    unknownChecks = 0
    pagePlayed = false
    scheduleCheck(after: delay)
  }

  /// 回到前台：在后台停下来的检查接着做（正在识别或没有要还的就什么也不做）
  func appWillEnterForeground() {
    guard resumeInForeground else { return }
    scheduleRestore(after: Self.restoreDelay)
  }

  /// 媒体服务重置后会话回到系统默认、未激活：没有要停用的，只把类别设回来
  func restoreAfterMediaServicesReset() {
    cancelCheck()
    holding = false
    switched = true
    check()
  }

  private func scheduleCheck(after delay: TimeInterval) {
    cancelCheck()
    let work = DispatchWorkItem { [weak self] in
      self?.check()
    }
    pendingCheck = work
    schedule(delay, work)
  }

  private func cancelCheck() {
    round += 1
    resumeInForeground = false
    pendingCheck?.cancel()
    pendingCheck = nil
  }

  private func check() {
    pendingCheck = nil
    guard switched || holding else { return }
    // 页面还在录音：切走 playAndRecord 或停用会话都会让它录不到声音，等录完再说
    guard !isPageCapturing else {
      quietChecks = 0
      scheduleCheck(after: Self.recheckInterval)
      return
    }
    if switched { restoreCategory() }
    guard holding else { return }
    guard let host else { return }  // 页面都没了，拿不准，只恢复类别
    let round = self.round
    host.queryPagePlayback { [weak self] playback in
      guard let self, self.round == round else { return }
      self.handlePlayback(playback)
    }
  }

  private var isPageCapturing: Bool { host?.isPageCapturingMicrophone == true }

  private func handlePlayback(_ playback: PagePlayback) {
    switch playback {
    case .quiet:
      quietChecks += 1
      unknownChecks = 0
    case .playing:
      pagePlayed = true
      quietChecks = 0
      unknownChecks = 0
    case .unknown:
      quietChecks = 0
      unknownChecks += 1
      if unknownChecks >= Self.maxUnknownChecks {
        AppLog.shared.warn("speech", "查不到页面的播放状态，不停用音频会话")
        return
      }
    }
    // 锁屏播放：会话归页面用，回到前台再看
    if pagePlayed, isInBackground() {
      resumeInForeground = true
      return
    }
    // 查询是异步的，停用前再确认一次页面没有刚开始录音
    if quietChecks >= Self.quietChecksBeforeRelease, !isPageCapturing {
      release()
    } else {
      scheduleCheck(after: Self.recheckInterval)
    }
  }

  private func restoreCategory() {
    do {
      try session.setCategory(.playback, mode: .spokenAudio, options: [])
      switched = false
    } catch {
      // switched 保持 true：下一次检查或下一次识别结束时再试
      AppLog.shared.error("speech", "恢复音频类别（playback）失败：\(String(describing: error))")
    }
  }

  private func release() {
    holding = false
    do {
      try session.setActive(false, options: .notifyOthersOnDeactivation)
      AppLog.shared.info("speech", "识别结束，已释放音频会话")
    } catch {
      // IsBusy 表示会话已停用、但当时还有 I/O 在跑（页面恰好在这一刻开始出声）
      AppLog.shared.error("speech", "释放音频会话出错：\(String(describing: error))")
    }
  }
}

// MARK: - 识别会话

/// 麦克风 tap（音频线程）把缓冲送给当前的识别请求；连续模式换段时在主线程替换请求
private final class AudioBufferFeed: @unchecked Sendable {
  private let lock = NSLock()
  private var request: SFSpeechAudioBufferRecognitionRequest?

  func append(_ buffer: AVAudioPCMBuffer) {
    lock.lock()
    defer { lock.unlock() }
    request?.append(buffer)
  }

  /// 换成新请求（nil 表示不再收音频），返回旧请求
  @discardableResult
  func replace(with newRequest: SFSpeechAudioBufferRecognitionRequest?)
    -> SFSpeechAudioBufferRecognitionRequest?
  {
    lock.lock()
    defer { lock.unlock() }
    let previous = request
    request = newRequest
    return previous
  }
}

/// 一次识别会话（speech.start 到 end）。除 AudioBufferFeed 外只在主线程使用。
/// 一段（segment）= 一个识别请求；非连续模式只有一段，连续模式每说完一句换一段。
final class SpeechRecognitionSession {
  struct Options {
    let sessionId: String
    let lang: String
    let continuous: Bool
    let interimResults: Bool
    let contextualStrings: [String]
  }

  enum Tuning {
    /// 多久没有新的中间结果算一句说完（§7.3.2：约 1.2 s）
    static let endOfUtteranceSilence: TimeInterval = 1.2
    /// 开始后多久还没听到话 → no-speech
    static let noSpeechTimeout: TimeInterval = 8
    /// 连续模式：说过话之后多久没有新结果就结束会话（页面按需重启；也防止页面卸载后麦克风一直开着）
    static let continuousIdleTimeout: TimeInterval = 30
    /// 非连续模式一句话的上限
    static let maxUtteranceDuration: TimeInterval = 60
    /// endAudio 之后等最终结果的上限；超时用最后一次中间结果定稿
    static let finalResultTimeout: TimeInterval = 2.5
  }

  private struct Segment {
    var transcript = ""
    var confidence = 0.0
    var isFinal = false
  }

  let options: Options
  private let recognizer: SFSpeechRecognizer
  private let engine = AVAudioEngine()
  private let feed = AudioBufferFeed()
  private let emitHandler: ([String: Any]) -> Void
  private let onFinish: (SpeechRecognitionSession) -> Void
  private let startedAt = Date()

  private var segments: [Segment] = []
  private var tasks: [Int: SFSpeechRecognitionTask] = [:]
  private var finalTimers: [Int: DispatchWorkItem] = [:]
  private var currentSegment = 0
  private var tapInstalled = false
  private var capturing = false
  /// 不再收新的音频（stop、非连续模式说完、路由变化），等各段定稿后结束
  private var stopping = false
  private(set) var finished = false
  private var emitted: Set<String> = []
  private var silenceTimer: DispatchWorkItem?
  private var noSpeechTimer: DispatchWorkItem?
  /// 非连续模式：一句话的时长上限；连续模式：说话后的空闲上限
  private var limitTimer: DispatchWorkItem?
  private var configurationObserver: NSObjectProtocol?

  init(
    options: Options, recognizer: SFSpeechRecognizer,
    emit: @escaping ([String: Any]) -> Void, onFinish: @escaping (SpeechRecognitionSession) -> Void
  ) {
    self.options = options
    self.recognizer = recognizer
    self.emitHandler = emit
    self.onFinish = onFinish
  }

  deinit {
    if let configurationObserver {
      NotificationCenter.default.removeObserver(configurationObserver)
    }
  }

  /// 装 tap、启动引擎、开第一段。失败时已释放麦克风，抛 BridgeError（E_IO）
  func begin() throws {
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      throw BridgeError(code: BridgeErrorCode.io, message: "拿不到麦克风输入（输入格式无效，可能没有可用的麦克风）")
    }
    startSegment()
    let feed = self.feed
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
      feed.append(buffer)
    }
    tapInstalled = true
    engine.prepare()
    do {
      try engine.start()
    } catch {
      releaseAudio()
      tasks.values.forEach { $0.cancel() }
      tasks.removeAll()
      throw BridgeError(code: BridgeErrorCode.io, message: "麦克风启动失败：\(error.localizedDescription)")
    }
    capturing = true
    // 插拔耳机等路由变化会让引擎停下：把已说的部分定稿后结束
    configurationObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
    ) { [weak self] _ in
      self?.handleConfigurationChange()
    }
    noSpeechTimer = schedule(Tuning.noSpeechTimeout) { [weak self] in
      self?.handleNoSpeechTimeout()
    }
    if !options.continuous {
      limitTimer = schedule(Tuning.maxUtteranceDuration) { [weak self] in
        self?.endUtterance()
      }
    }
  }

  /// start 回复之后由桥调用
  func announceStarted() {
    emitOnce("start")
    emitOnce("audiostart")
  }

  /// speech.stop：停止采集，已说的部分定稿后结束
  func requestStop() {
    endUtterance()
  }

  /// 结束会话：停采集 →（deliverPending 时把没定稿的段按最后一次中间结果定稿）→ [error] → end。只执行一次
  func finish(error: String?, message: String?, deliverPending: Bool) {
    guard !finished else { return }
    cancelListeningTimers()
    finalTimers.values.forEach { $0.cancel() }
    finalTimers.removeAll()
    stopCapture()
    feed.replace(with: nil)?.endAudio()
    if deliverPending {
      for index in segments.indices { markFinal(index) }
    }
    finished = true
    tasks.values.forEach { $0.cancel() }
    tasks.removeAll()
    if let configurationObserver {
      NotificationCenter.default.removeObserver(configurationObserver)
      self.configurationObserver = nil
    }
    if let error {
      emit(["type": "error", "error": error, "message": message ?? ""])
    }
    emit(["type": "end"])
    AppLog.shared.info(
      "speech", "识别结束",
      ctx: [
        "sessionId": options.sessionId, "error": error ?? "", "segments": segments.count,
        "seconds": (Date().timeIntervalSince(startedAt) * 10).rounded() / 10,
      ])
    onFinish(self)
  }

  // MARK: 段

  /// 开新的一段：新请求接上麦克风，返回被替换下来的旧请求
  @discardableResult
  private func startSegment() -> SFSpeechAudioBufferRecognitionRequest? {
    let index = segments.count
    segments.append(Segment())
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.requiresOnDeviceRecognition = true  // 只在本机识别，不退回苹果服务器（§7.3.2）
    request.shouldReportPartialResults = true  // 端点检测靠中间结果；interimResults=false 时只是不发给页面
    request.taskHint = .dictation
    if !options.contextualStrings.isEmpty { request.contextualStrings = options.contextualStrings }
    currentSegment = index
    let previous = feed.replace(with: request)
    tasks[index] = recognizer.recognitionTask(with: request) { [weak self] result, error in
      if Thread.isMainThread {
        self?.handleTaskUpdate(segment: index, result: result, error: error)
      } else {
        DispatchQueue.main.async {
          self?.handleTaskUpdate(segment: index, result: result, error: error)
        }
      }
    }
    return previous
  }

  private func handleTaskUpdate(
    segment index: Int, result: SFSpeechRecognitionResult?, error: Error?
  ) {
    guard !finished, segments.indices.contains(index), !segments[index].isFinal else { return }
    if let result {
      apply(result, to: index)
      if result.isFinal { return }
    }
    if let error { handleTaskError(error as NSError, segment: index) }
  }

  private func apply(_ result: SFSpeechRecognitionResult, to index: Int) {
    let text = result.bestTranscription.formattedString
    let changed = text != segments[index].transcript
    segments[index].transcript = text
    if result.isFinal {
      segments[index].isFinal = true
      segments[index].confidence = Self.averageConfidence(result.bestTranscription)
    }
    if !text.isEmpty { noteSpeech(in: index) }
    if !text.isEmpty, result.isFinal || (changed && options.interimResults) { emitResult(index) }
    if result.isFinal { segmentDidFinalize(index) }
  }

  private func handleTaskError(_ error: NSError, segment index: Int) {
    let code = SpeechErrorCode.from(error)
    // 已经换下来的段（连续模式）出错：按最后一次中间结果定稿，不打断当前的识别
    if index != currentSegment {
      forceFinal(index)
      return
    }
    // stop 之后或已经说过话时的「没有语音」只是这一段没有新内容，正常结束
    if code == SpeechErrorCode.noSpeech,
      stopping || segments.contains(where: { !$0.transcript.isEmpty })
    {
      forceFinal(index)
      return
    }
    AppLog.shared.warn(
      "speech", "识别出错",
      ctx: [
        "sessionId": options.sessionId, "domain": error.domain, "code": error.code, "mapped": code,
        "description": error.localizedDescription,
      ])
    finish(error: code, message: SpeechErrorCode.userMessage(for: code), deliverPending: false)
  }

  private func noteSpeech(in index: Int) {
    noSpeechTimer?.cancel()
    noSpeechTimer = nil
    emitOnce("speechstart")
    guard index == currentSegment, capturing, !stopping else { return }
    silenceTimer?.cancel()
    silenceTimer = schedule(Tuning.endOfUtteranceSilence) { [weak self] in
      self?.handleSilence()
    }
    if options.continuous {
      limitTimer?.cancel()
      limitTimer = schedule(Tuning.continuousIdleTimeout) { [weak self] in
        self?.finish(error: nil, message: nil, deliverPending: true)
      }
    }
  }

  private func handleSilence() {
    silenceTimer = nil
    guard !finished, capturing, !stopping else { return }
    if options.continuous {
      // 换一段接着听：新请求先接上麦克风，再让旧请求出最终结果
      let previousIndex = currentSegment
      startSegment()?.endAudio()
      awaitFinal(previousIndex)
    } else {
      endUtterance()
    }
  }

  /// 不再收新的音频，等当前段（以及还没定稿的旧段）定稿后结束
  private func endUtterance() {
    guard !finished, !stopping else { return }
    stopping = true
    cancelListeningTimers()
    stopCapture()
    feed.replace(with: nil)?.endAudio()
    if segments[currentSegment].isFinal {
      completeIfDone()
    } else {
      awaitFinal(currentSegment)
    }
  }

  private func awaitFinal(_ index: Int) {
    finalTimers[index]?.cancel()
    finalTimers[index] = schedule(Tuning.finalResultTimeout) { [weak self] in
      self?.forceFinal(index)
    }
  }

  /// 等不到最终结果（或这一段出错）：用最后一次中间结果定稿
  private func forceFinal(_ index: Int) {
    guard !finished, segments.indices.contains(index), !segments[index].isFinal else { return }
    tasks[index]?.cancel()
    markFinal(index)
    segmentDidFinalize(index)
  }

  private func markFinal(_ index: Int) {
    guard !segments[index].isFinal else { return }
    segments[index].isFinal = true
    if !segments[index].transcript.isEmpty { emitResult(index) }
  }

  private func segmentDidFinalize(_ index: Int) {
    finalTimers[index]?.cancel()
    finalTimers[index] = nil
    tasks[index] = nil
    completeIfDone()
  }

  /// 非连续模式：唯一的一段定稿就结束；连续模式：不再收音频且各段都定稿后结束
  private func completeIfDone() {
    guard !finished else { return }
    if options.continuous {
      guard stopping, segments.allSatisfy({ $0.isFinal }) else { return }
    }
    finish(error: nil, message: nil, deliverPending: true)
  }

  // MARK: 计时与采集

  private func handleNoSpeechTimeout() {
    noSpeechTimer = nil
    guard !finished, !stopping, !emitted.contains("speechstart") else { return }
    finish(
      error: SpeechErrorCode.noSpeech, message: "\(Int(Tuning.noSpeechTimeout)) 秒内没有听到说话",
      deliverPending: false)
  }

  private func handleConfigurationChange() {
    guard !finished else { return }
    AppLog.shared.info("speech", "音频路由变化，结束本次识别", ctx: ["sessionId": options.sessionId])
    endUtterance()
  }

  private func cancelListeningTimers() {
    silenceTimer?.cancel()
    silenceTimer = nil
    noSpeechTimer?.cancel()
    noSpeechTimer = nil
    limitTimer?.cancel()
    limitTimer = nil
  }

  /// 停引擎、拆 tap；之前在采集时补发 speechend / audioend
  private func stopCapture() {
    let wasCapturing = capturing
    capturing = false
    releaseAudio()
    guard wasCapturing || emitted.contains("audiostart") else { return }
    if emitted.contains("speechstart") { emitOnce("speechend") }
    if emitted.contains("audiostart") { emitOnce("audioend") }
  }

  private func releaseAudio() {
    if engine.isRunning { engine.stop() }
    if tapInstalled {
      engine.inputNode.removeTap(onBus: 0)
      tapInstalled = false
    }
  }

  private func schedule(_ delay: TimeInterval, _ block: @escaping () -> Void) -> DispatchWorkItem {
    let work = DispatchWorkItem(block: block)
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    return work
  }

  // MARK: 事件

  private func emitResult(_ index: Int) {
    let segment = segments[index]
    emit([
      "type": "result", "resultIndex": index,
      "results": [
        [
          "transcript": segment.transcript, "confidence": segment.confidence,
          "isFinal": segment.isFinal,
        ]
      ],
    ])
  }

  private func emitOnce(_ type: String) {
    guard !emitted.contains(type) else { return }
    emitted.insert(type)
    emit(["type": type])
  }

  private func emit(_ payload: [String: Any]) {
    var message = payload
    message["sessionId"] = options.sessionId
    emitHandler(message)
  }

  private static func averageConfidence(_ transcription: SFTranscription) -> Double {
    let parts = transcription.segments
    guard !parts.isEmpty else { return 0 }
    return Double(parts.reduce(Float(0)) { $0 + $1.confidence }) / Double(parts.count)
  }
}
