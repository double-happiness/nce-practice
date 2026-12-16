import AVFoundation
import UIKit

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

  /// 音频会话设为 playback：静音开关打开时 <audio> 和 TTS 仍出声（spike 做法）。
  /// T7 识别时会临时切到 playAndRecord，结束后切回。
  private func configureAudioSession() {
    do {
      try AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio)
      try AVAudioSession.sharedInstance().setActive(true)
    } catch {
      AppLog.shared.error("app", "音频会话设置失败：\(String(describing: error))")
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
