import UIKit
import WebKit
import XCTest

@testable import NCE

/// 底部 Home 指示条：抵消视口影响、把高度写进页面的 CSS 变量
final class BottomSafeAreaTests: XCTestCase {
  func testCompensatedOnlyChangesBottom() {
    let original = UIEdgeInsets(top: 3, left: 4, bottom: 0, right: 5)
    XCTAssertEqual(
      BottomSafeArea.compensated(original, windowBottom: 34),
      UIEdgeInsets(top: 3, left: 4, bottom: -34, right: 5))
    // 再算一次结果不变，不会越减越多
    let once = BottomSafeArea.compensated(original, windowBottom: 34)
    XCTAssertEqual(BottomSafeArea.compensated(once, windowBottom: 34), once)
  }

  func testNoHomeIndicatorMeansZero() {
    XCTAssertEqual(BottomSafeArea.compensated(.zero, windowBottom: 0).bottom, 0)
    XCTAssertEqual(BottomSafeArea.compensated(.zero, windowBottom: -5).bottom, 0)
    XCTAssertTrue(BottomSafeArea.script(windowBottom: -5).contains("'0px'"))
  }

  func testScriptWritesCSSVariable() {
    let webView = WKWebView(frame: .zero)
    let done = expectation(description: "读回 CSS 变量")
    webView.evaluateJavaScript(BottomSafeArea.script(windowBottom: 33.5)) { _, error in
      XCTAssertNil(error)
      let read =
        "getComputedStyle(document.documentElement).getPropertyValue('\(BottomSafeArea.cssVariable)').trim()"
      webView.evaluateJavaScript(read) { value, error in
        XCTAssertNil(error)
        XCTAssertEqual(value as? String, "34px", "小数向上取整")
        done.fulfill()
      }
    }
    wait(for: [done], timeout: 10)
  }

  /// 宿主 App 的网页控制器：自己的安全区域不含底部，窗口的真实高度不变
  func testHostControllerCancelsBottomInset() throws {
    let windows = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
    let window = try XCTUnwrap(windows.first { $0.rootViewController is WebViewController })
    let controller = try XCTUnwrap(window.rootViewController)
    window.layoutIfNeeded()
    XCTAssertEqual(controller.additionalSafeAreaInsets.bottom, -window.safeAreaInsets.bottom)
    XCTAssertEqual(controller.view.safeAreaInsets.bottom, 0)
    XCTAssertEqual(controller.view.safeAreaInsets.top, window.safeAreaInsets.top)
  }
}
