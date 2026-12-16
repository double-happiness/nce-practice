import AVFoundation
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        // 启动计数：用于区分「首次启动」与「杀掉重启」，验证 Web 存储持久化
        let defaults = UserDefaults.standard
        let launchCount = defaults.integer(forKey: "launchCount") + 1
        defaults.set(launchCount, forKey: "launchCount")
        SpikeLog.shared.launchCount = launchCount
        SpikeLog.shared.write("app launched, launchCount=\(launchCount), args=\(ProcessInfo.processInfo.arguments)")

        // 音频会话设为 playback：静音拨片打开时 <audio> 仍出声，锁屏可继续播
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio)
            try AVAudioSession.sharedInstance().setActive(true)
        } catch {
            SpikeLog.shared.write("AVAudioSession setup failed: \(error)")
        }
        return true
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = WebViewController()
        window.makeKeyAndVisible()
        self.window = window
    }
}
