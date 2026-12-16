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
