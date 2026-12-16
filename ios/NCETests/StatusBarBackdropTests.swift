import UIKit
import WebKit
import XCTest

@testable import NCE

/// 状态栏背景条：按背景亮度选状态栏文字深浅
final class StatusBarBackdropTests: XCTestCase {
  private func rgb(_ r: Int, _ g: Int, _ b: Int, alpha: CGFloat = 1) -> UIColor {
    UIColor(red: CGFloat(r) / 255, green: CGFloat(g) / 255, blue: CGFloat(b) / 255, alpha: alpha)
  }

  func testLightThemeChromeUsesDarkText() {
    // themes.css：浅色主题的顶栏 = 78% 白叠在 --bg 上
    XCTAssertEqual(StatusBarBackdrop.statusBarStyle(for: rgb(250, 251, 253)), .darkContent)  // aurora
    XCTAssertEqual(StatusBarBackdrop.statusBarStyle(for: rgb(251, 249, 243)), .darkContent)  // paper
    XCTAssertEqual(StatusBarBackdrop.statusBarStyle(for: .white), .darkContent)
  }

  func testMidnightChromeUsesLightText() {
    // 深色玻璃：rgb(13 17 32) 60% 叠在 #080b14 上
    XCTAssertEqual(StatusBarBackdrop.statusBarStyle(for: rgb(11, 15, 27)), .lightContent)
    XCTAssertEqual(StatusBarBackdrop.statusBarStyle(for: .black), .lightContent)
  }

  func testMidGrayFollowsContrast() {
    // 相对亮度分界约 0.179：#707070（约 0.162）用浅色字，#808080（约 0.216）用深色字
    XCTAssertEqual(StatusBarBackdrop.statusBarStyle(for: rgb(0x70, 0x70, 0x70)), .lightContent)
    XCTAssertEqual(StatusBarBackdrop.statusBarStyle(for: rgb(0x80, 0x80, 0x80)), .darkContent)
  }

  func testMostlyTransparentColorKeepsCurrentStyle() {
    XCTAssertNil(StatusBarBackdrop.statusBarStyle(for: .clear))
    XCTAssertNil(StatusBarBackdrop.statusBarStyle(for: rgb(0, 0, 0, alpha: 0.2)))
  }

  func testRelativeLuminanceBounds() throws {
    XCTAssertEqual(try XCTUnwrap(StatusBarBackdrop.relativeLuminance(.white)), 1, accuracy: 0.0001)
    XCTAssertEqual(try XCTUnwrap(StatusBarBackdrop.relativeLuminance(.black)), 0, accuracy: 0.0001)
  }

  func testBackdropCoversStatusBarAndFollowsPageBackground() {
    let container = UIView(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
    let webView = WKWebView(frame: container.bounds, configuration: WKWebViewConfiguration())
    container.addSubview(webView)
    let backdrop = StatusBarBackdrop()
    backdrop.install(in: container, above: webView)
    XCTAssertFalse(backdrop.view.isUserInteractionEnabled, "背景条不能挡住触摸")
    XCTAssertEqual(container.subviews.last, backdrop.view, "背景条要盖在网页上面")

    // underPageBackgroundColor 变了（页面换主题）→ 背景条换色、状态栏改浅色字
    let changed = expectation(description: "状态栏文字改成浅色")
    backdrop.onStyleChange = {
      if backdrop.statusBarStyle == .lightContent { changed.fulfill() }
    }
    webView.underPageBackgroundColor = rgb(11, 15, 27)
    wait(for: [changed], timeout: 5)
    // WebKit 回来的颜色在另一个色彩空间，比较分量
    var red: CGFloat = 0
    var green: CGFloat = 0
    var blue: CGFloat = 0
    var alpha: CGFloat = 0
    XCTAssertTrue(
      backdrop.view.backgroundColor?.getRed(&red, green: &green, blue: &blue, alpha: &alpha)
        ?? false)
    XCTAssertEqual(red * 255, 11, accuracy: 0.5)
    XCTAssertEqual(green * 255, 15, accuracy: 0.5)
    XCTAssertEqual(blue * 255, 27, accuracy: 0.5)
    XCTAssertEqual(alpha, 1, accuracy: 0.001)
  }
}
