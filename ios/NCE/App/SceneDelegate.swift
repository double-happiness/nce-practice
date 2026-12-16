import UIKit

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  private var webViewController: WebViewController?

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
    webViewController?.notifyLifecycle("foreground")
  }

  func sceneDidEnterBackground(_ scene: UIScene) {
    webViewController?.notifyLifecycle("background")
  }
}
