import UIKit
import WebKit

/// 状态栏后面的背景条（§3.3 安全区域）。
///
/// 根因：WKWebView 铺满全屏，scrollView 按安全区域自动加上内边距（contentInsetAdjustmentBehavior = .automatic），
/// 页面没有 viewport-fit=cover：布局视口从状态栏下沿开始，吸顶的顶栏停在那里，可滚动的内容却会继续滑进
/// 状态栏后面那一条；页面的 fixed / sticky 元素画不进这一条（模拟器实测），所以状态栏后面透出正文。
///
/// 修法：在 WKWebView 上面盖一条不接收触摸的视图，下沿跟安全区域上沿走（竖屏 47 pt；横屏没有状态栏时高度为 0）。
/// 颜色取 WKWebView.underPageBackgroundColor，即页面根元素的背景色：App 模式下 themes.css 把它设成顶栏在当前主题下
/// 实际呈现的颜色，换主题时由 KVO 通知。状态栏文字按这个颜色的亮度选深色或浅色，
/// 不跟系统深色模式走（页面不随系统切深色，深色玻璃主题在系统浅色模式下也要用浅色文字）。
final class StatusBarBackdrop {
  let view = UIView()
  private(set) var statusBarStyle: UIStatusBarStyle = .darkContent
  /// 状态栏文字深浅变化时回调，宿主在里面调 setNeedsStatusBarAppearanceUpdate()
  var onStyleChange: (() -> Void)?
  private var observation: NSKeyValueObservation?

  /// 加到 container 里、盖在 webView 上面，并开始跟随页面背景色
  func install(in container: UIView, above webView: WKWebView) {
    view.isUserInteractionEnabled = false
    view.translatesAutoresizingMaskIntoConstraints = false
    container.insertSubview(view, aboveSubview: webView)
    NSLayoutConstraint.activate([
      view.topAnchor.constraint(equalTo: container.topAnchor),
      view.leadingAnchor.constraint(equalTo: container.leadingAnchor),
      view.trailingAnchor.constraint(equalTo: container.trailingAnchor),
      view.bottomAnchor.constraint(equalTo: container.safeAreaLayoutGuide.topAnchor),
    ])
    observation = webView.observe(\.underPageBackgroundColor, options: [.initial, .new]) {
      [weak self] webView, _ in
      // KVO 可能在非主线程回调；统一回到主线程改界面
      DispatchQueue.main.async {
        self?.apply(webView.underPageBackgroundColor, traits: webView.traitCollection)
      }
    }
  }

  private func apply(_ color: UIColor?, traits: UITraitCollection) {
    guard let color else { return }
    let resolved = color.resolvedColor(with: traits)
    view.backgroundColor = resolved
    guard let style = Self.statusBarStyle(for: resolved), style != statusBarStyle else { return }
    statusBarStyle = style
    onStyleChange?()
  }

  /// 背景色上该用深色还是浅色的状态栏文字：按 WCAG 相对亮度，取和背景对比度更高的一种（分界约 0.179）。
  /// 取不到颜色分量或背景基本透明时返回 nil（保持原样）
  static func statusBarStyle(for background: UIColor) -> UIStatusBarStyle? {
    guard let luminance = relativeLuminance(background) else { return nil }
    let contrastWithBlack = (luminance + 0.05) / 0.05
    let contrastWithWhite = 1.05 / (luminance + 0.05)
    return contrastWithBlack >= contrastWithWhite ? .darkContent : .lightContent
  }

  /// sRGB 颜色的 WCAG 相对亮度（0 黑 ... 1 白）；alpha < 0.5 或取不到分量时返回 nil
  static func relativeLuminance(_ color: UIColor) -> CGFloat? {
    var red: CGFloat = 0
    var green: CGFloat = 0
    var blue: CGFloat = 0
    var alpha: CGFloat = 0
    guard color.getRed(&red, green: &green, blue: &blue, alpha: &alpha), alpha >= 0.5 else {
      return nil
    }
    func linear(_ channel: CGFloat) -> CGFloat {
      let c = min(max(channel, 0), 1)
      return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
  }
}
