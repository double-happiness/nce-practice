import UIKit

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  private var webViewController: WebViewController?
  private let storageTask = StorageBackgroundTask()

  func scene(
    _ scene: UIScene, willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    let controller = WebViewController()
    let window = UIWindow(windowScene: windowScene)
    window.rootViewController = controller
    window.makeKeyAndVisible()
    self.window = window
    webViewController = controller
  }

  // 前后台切换转成页面事件（channel "app"，§8.4）
  func sceneWillEnterForeground(_ scene: UIScene) {
    storageTask.finish()
    webViewController?.notifyLifecycle("foreground")
  }

  func sceneDidEnterBackground(_ scene: UIScene) {
    // 先占住后台时间再通知页面：页面收到后会立即补交没落盘的改动
    storageTask.start()
    webViewController?.notifyLifecycle("background")
  }
}
