import XCTest

@testable import NCE

/// WebViewController 的导航与下载策略
final class WebViewPolicyTests: XCTestCase {
  func testDownloadAllowedOnlyForAppAndBlob() {
    let allowed = [
      "app://localhost/exports/nce-backup.json",
      "blob:app://localhost/2f1c7d2e-7a1b-4c55-9a0e-0d1f0d7c9b10",
      "BLOB:app://localhost/abc",
    ]
    for text in allowed {
      XCTAssertTrue(WebViewController.isDownloadAllowed(URL(string: text)), text)
    }
    let denied = [
      "https://example.com/a.json",
      "http://example.com/a.json",
      "data:application/json,%7B%7D",
      "file:///etc/passwd",
      "app://evil.example/a.json",
      "ftp://example.com/a",
    ]
    for text in denied {
      XCTAssertFalse(WebViewController.isDownloadAllowed(URL(string: text)), text)
    }
    XCTAssertFalse(WebViewController.isDownloadAllowed(nil))
  }
}

/// 内容进程终止后的恢复：url 为空时 load 起始页，60 s 内超过 3 次停下
final class ContentProcessRecoveryTests: XCTestCase {
  func testRestartLimiterSlidingWindow() {
    var limiter = RestartLimiter(maxCount: 3, window: 60)
    let start = Date(timeIntervalSince1970: 1_000_000)
    XCTAssertTrue(limiter.record(at: start))
    XCTAssertTrue(limiter.record(at: start.addingTimeInterval(10)))
    XCTAssertTrue(limiter.record(at: start.addingTimeInterval(20)))
    XCTAssertFalse(limiter.record(at: start.addingTimeInterval(30)), "60 s 内第 4 次应被拒绝")
    // 第 1 次滑出窗口后又能重载一次
    XCTAssertTrue(limiter.record(at: start.addingTimeInterval(61)))
    XCTAssertFalse(limiter.record(at: start.addingTimeInterval(62)))
  }

  func testRecoveryAction() {
    var limiter = RestartLimiter(maxCount: 3, window: 60)
    let now = Date()
    let page = URL(string: "app://localhost/index.html#/lesson/1")
    XCTAssertEqual(
      WebViewController.recoveryAction(currentURL: page, limiter: &limiter, now: now), .reload)
    XCTAssertEqual(
      WebViewController.recoveryAction(currentURL: nil, limiter: &limiter, now: now), .loadStart)
    XCTAssertEqual(
      WebViewController.recoveryAction(currentURL: page, limiter: &limiter, now: now), .reload)
    XCTAssertEqual(
      WebViewController.recoveryAction(currentURL: page, limiter: &limiter, now: now), .giveUp)
    XCTAssertEqual(
      WebViewController.recoveryAction(currentURL: nil, limiter: &limiter, now: now), .giveUp)
  }
}
