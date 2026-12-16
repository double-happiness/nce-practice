import WebKit
import XCTest

@testable import NCE

/// /__native/* 路由：handler 不回复时到点回 504，每个 task 恰好 finish 一次
final class NativeRouteTests: XCTestCase {
  private var handler: AppSchemeHandler!
  private var webView: WKWebView!

  override func setUpWithError() throws {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("nce-native-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: root) }
    handler = AppSchemeHandler(publicRoot: root, appRoot: nil)
    webView = WKWebView(frame: .zero)
  }

  private func settle(_ seconds: TimeInterval = 0.3) {
    RunLoop.main.run(until: Date().addingTimeInterval(seconds))
  }

  func testDefaultTimeout() {
    XCTAssertEqual(NativeRoute.defaultTimeout, 30)
    XCTAssertEqual(NativeRoute(path: "/__native/x") { _, _ in }.timeout, 30)
  }

  func testHandlerThatNeverRespondsGets504() {
    handler.registerNativeRoute(NativeRoute(path: "/__native/hang", timeout: 0.1) { _, _ in })
    let task = FakeSchemeTask(path: "/__native/hang")
    run(task, on: handler, webView: webView)
    settle()
    XCTAssertEqual(task.status, 504)
    XCTAssertEqual(task.finishCount, 1)
    XCTAssertTrue(task.failures.isEmpty)
    XCTAssertEqual(task.header("Content-Type"), "application/json; charset=utf-8")
    XCTAssertTrue((task.jsonBody?["error"] as? String)?.contains("/__native/hang") == true)
  }

  func testLateResponseAfterTimeoutIsIgnored() {
    handler.registerNativeRoute(
      NativeRoute(path: "/__native/slow", timeout: 0.1) { _, respond in
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
          respond(.json(status: 200, ["late": true]))
        }
      })
    let task = FakeSchemeTask(path: "/__native/slow")
    run(task, on: handler, webView: webView)
    settle(0.5)
    XCTAssertEqual(task.status, 504)
    XCTAssertEqual(task.finishCount, 1)
    XCTAssertNil(task.jsonBody?["late"])
  }

  func testDuplicateResponseFinishesOnce() {
    handler.registerNativeRoute(
      NativeRoute(path: "/__native/twice", timeout: 0.2) { _, respond in
        respond(.json(status: 200, ["first": true]))
        DispatchQueue.global().async { respond(.json(status: 500, ["second": true])) }
      })
    let task = FakeSchemeTask(path: "/__native/twice")
    run(task, on: handler, webView: webView)
    settle(0.4)  // 等过超时点，确认看门狗已取消
    XCTAssertEqual(task.status, 200)
    XCTAssertEqual(task.finishCount, 1)
    XCTAssertEqual(task.jsonBody?["first"] as? Bool, true)
  }

  func testStoppedTaskIsNotFinished() {
    handler.registerNativeRoute(NativeRoute(path: "/__native/hang", timeout: 0.1) { _, _ in })
    let task = FakeSchemeTask(path: "/__native/hang")
    handler.webView(webView, start: task)
    handler.webView(webView, stop: task)
    settle()
    XCTAssertEqual(task.finishCount, 0, "页面取消的请求不能再回调（WebKit 会抛异常）")
    XCTAssertNil(task.response)
  }

  func testNormalResponse() {
    handler.registerNativeRoute(
      NativeRoute(path: "/__native/ok") { request, respond in
        respond(.json(status: 200, ["method": request.method, "q": request.query["a"] ?? ""]))
      })
    let task = FakeSchemeTask(path: "/__native/ok?a=1")
    run(task, on: handler, webView: webView)
    XCTAssertEqual(task.status, 200)
    XCTAssertEqual(task.finishCount, 1)
    XCTAssertEqual(task.jsonBody?["q"] as? String, "1")
  }
}
