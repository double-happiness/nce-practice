import WebKit
import XCTest

@testable import NCE

/// 记录 AppSchemeHandler 回调的假 WKURLSchemeTask，用来端到端测试状态码、响应头和「恰好 finish 一次」
final class FakeSchemeTask: NSObject, WKURLSchemeTask {
  let request: URLRequest
  private(set) var response: HTTPURLResponse?
  private(set) var body = Data()
  private(set) var finishCount = 0
  private(set) var failures: [Error] = []
  /// didFinish 或 didFailWithError 时调用
  var onComplete: (() -> Void)?

  init(_ request: URLRequest) {
    self.request = request
  }

  convenience init(path: String, method: String = "GET", headers: [String: String] = [:]) {
    var request = URLRequest(url: URL(string: "app://localhost\(path)")!)
    request.httpMethod = method
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    self.init(request)
  }

  var status: Int? { response?.statusCode }

  func header(_ name: String) -> String? {
    response?.value(forHTTPHeaderField: name)
  }

  var jsonBody: [String: Any]? {
    try? JSONSerialization.jsonObject(with: body) as? [String: Any]
  }

  func didReceive(_ response: URLResponse) {
    self.response = response as? HTTPURLResponse
  }

  func didReceive(_ data: Data) {
    body.append(data)
  }

  func didFinish() {
    finishCount += 1
    onComplete?()
  }

  func didFailWithError(_ error: Error) {
    failures.append(error)
    onComplete?()
  }
}

extension XCTestCase {
  /// 让 handler 处理一个请求，等到 finish 或 fail
  func run(
    _ task: FakeSchemeTask, on handler: AppSchemeHandler, webView: WKWebView,
    timeout: TimeInterval = 5
  ) {
    let done = expectation(description: "scheme task \(task.request.url?.path ?? "")")
    done.assertForOverFulfill = false
    task.onComplete = { done.fulfill() }
    handler.webView(webView, start: task)
    wait(for: [done], timeout: timeout)
  }
}
