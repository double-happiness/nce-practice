import AVFoundation
import UIKit
import UserNotifications

/// 启动计数（env.info.launchCount），用来区分首次启动与重启
enum AppLaunch {
  private(set) static var count = 0

  static func record() {
    let defaults = UserDefaults.standard
    count = defaults.integer(forKey: "launchCount") + 1
    defaults.set(count, forKey: "launchCount")
  }
}

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    AppLaunch.record()
    AppLog.shared.purgeOldFiles()
    let info = Bundle.main.infoDictionary ?? [:]
    AppLog.shared.info(
      "app", "App 启动",
      ctx: [
        "launchCount": AppLaunch.count,
        "version":
          "\(info["CFBundleShortVersionString"] ?? "?") (\(info["CFBundleVersion"] ?? "?"))",
        "ios": UIDevice.current.systemVersion,
        "args": Array(ProcessInfo.processInfo.arguments.dropFirst()),
      ])

    configureAudioSession()
    UNUserNotificationCenter.current().delegate = ReminderTapHandler.shared  // 点提醒打开 App（L3）

    // 每日快照（§3.5、§5.5）：在加载 WebView 之前做；T6 实现 SnapshotManager 后这里自动生效
    do {
      try SnapshotManager.shared.ensureDailySnapshot()
    } catch let error as TodoError {
      AppLog.shared.info("app", "跳过每日快照：\(error)")
    } catch {
      AppLog.shared.error("app", "每日快照失败：\(String(describing: error))")
    }
    return true
  }

  /// 音频会话类别设为 playback：静音开关打开时 <audio> 和 TTS 仍出声（spike 做法）。
  /// 启动时只设类别、不激活：WebKit 播放时会自行激活；启动就激活会无故打断其他 App 正在放的音乐。
  /// T7 识别时会临时切到 playAndRecord，结束后切回这个类别。
  private func configureAudioSession() {
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(.playback, mode: .spokenAudio)
    } catch {
      AppLog.shared.error("app", "音频会话设置失败：\(String(describing: error))")
    }
    NotificationCenter.default.addObserver(
      self, selector: #selector(audioSessionInterrupted(_:)),
      name: AVAudioSession.interruptionNotification, object: session)
  }

  /// 来电、闹钟、其他 App 抢占音频等打断：只记日志（恢复播放由页面和 WebKit 自己处理）
  @objc private func audioSessionInterrupted(_ notification: Notification) {
    let entry = Self.describeInterruption(notification.userInfo)
    AppLog.shared.info("audio", entry.message, ctx: entry.ctx)
  }

  /// 把 AVAudioSession 打断通知的 userInfo 转成日志内容
  static func describeInterruption(_ userInfo: [AnyHashable: Any]?) -> (
    message: String, ctx: [String: Any]
  ) {
    guard let rawType = userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt else {
      return ("音频会话打断通知缺少类型", [:])
    }
    var ctx: [String: Any] = [:]
    if let reason = userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt {
      ctx["reason"] = reason
    }
    switch AVAudioSession.InterruptionType(rawValue: rawType) {
    case .began:
      return ("音频会话被打断", ctx)
    case .ended:
      if let rawOptions = userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt {
        ctx["shouldResume"] = AVAudioSession.InterruptionOptions(rawValue: rawOptions)
          .contains(.shouldResume)
      }
      return ("音频会话打断结束", ctx)
    default:
      return ("音频会话打断（未知类型 \(rawType)）", ctx)
    }
  }

  func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
  }
}
