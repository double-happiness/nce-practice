import UIKit
import WebKit

/// 屏幕底部 Home 指示条那一条（安全区域下沿）的处理（§3.3 安全区域）。
///
/// 根因：页面没有 viewport-fit=cover，env(safe-area-inset-bottom) 恒为 0；WKWebView 又只把安全区域的上、左、右
/// 算进布局视口，下沿只加在 scrollView 的滚动内边距上。模拟器实测（iPhone 14）：
/// - 平时视口高 797 pt，bottom:0 的浮层直接贴到屏幕最下沿，最后一排按钮落在 Home 指示条的手势区里；
/// - 页面滚到最底时视口变成 763 pt，fixed 元素整体上移 34 pt，遮罩和浮层下面露出一条页面背景。
///
/// 修法：
/// - 用负的 additionalSafeAreaInsets 抵消下沿，滚动内边距不再带这 34 pt，视口高度保持不变
///   （页脚自带 36 px 下边距，滚到底时文字不会被指示条挡住）；
/// - 把真实高度写进页面根元素的 CSS 变量 --nce-safe-bottom，贴底的浮层用它留出空位（public/themes.css 的 html.nce-app 规则）。
enum BottomSafeArea {
  static let cssVariable = "--nce-safe-bottom"

  /// 抵消窗口底部安全区域后的 additionalSafeAreaInsets；其他三边保持原值
  static func compensated(_ insets: UIEdgeInsets, windowBottom: CGFloat) -> UIEdgeInsets {
    var result = insets
    result.bottom = -max(0, windowBottom)
    return result
  }

  /// 把底部安全区域高度写进 CSS 变量的脚本；数值由原生算出，不含页面输入
  static func script(windowBottom: CGFloat) -> String {
    let px = Int(max(0, windowBottom).rounded(.up))
    return
      "document.documentElement && document.documentElement.style.setProperty('\(cssVariable)', '\(px)px');"
  }
}
