import WebKit
import XCTest

@testable import NCE

/// 页面没了之后原生怎么收尾：内容进程终止靠 pageDidReset 通知，正常 reload 靠页面自己的 pagehide
final class PageResetTests: XCTestCase {
  /// 记录 pageDidReset 和收到的 op
  private final class RecordingModule: BridgeModule {
    let namespaces = ["fake"]
    let ops: Set<String> = ["fake.ready", "fake.hide"]
    var resets = 0
    var received: [String] = []
    var onCall: ((String) -> Void)?

    func handle(_ call: BridgeCall, reply: @escaping (BridgeResult) -> Void) {
      received.append(call.op)
      reply(.success(nil))
      onCall?(call.op)
    }

    func pageDidReset() { resets += 1 }
  }

  /// 对每个请求都返回同一段 HTML
  private final class StaticPage: NSObject, WKURLSchemeHandler {
    let html: String
    init(html: String) { self.html = html }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
      let data = Data(html.utf8)
      task.didReceive(
        URLResponse(
          url: task.request.url!, mimeType: "text/html", expectedContentLength: data.count,
          textEncodingName: "utf-8"))
      task.didReceive(data)
      task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
  }

  func testRouterForwardsPageResetToEveryModule() {
    let router = BridgeRouter()
    let module = RecordingModule()
    router.register(CoreBridge())  // 用默认空实现的模块不受影响
    router.register(module)
    router.notifyPageDidReset()
    XCTAssertEqual(module.resets, 1)
  }

  /// WebViewController 的内容进程终止回调要通知到桥模块
  func testContentProcessTerminationNotifiesModules() throws {
    let controller = WebViewController()
    let router = try XCTUnwrap(
      Mirror(reflecting: controller).descendant("router") as? BridgeRouter)
    let module = RecordingModule()
    router.register(module)
    // 没有地址的 webView → 走 loadStart 分支；没注册 app:// 的 webView 加载失败不影响断言
    controller.webViewWebContentProcessDidTerminate(WKWebView())
    XCTAssertEqual(module.resets, 1)
  }

  /// 正常 reload 时，旧页面在 pagehide 里发的消息能到达原生，并且早于新页面的消息。
  /// 所以 reload 不需要 pageDidReset：speech-polyfill 在 pagehide 里发的 speech.abort 已经够用
  func testMessagesPostedInPagehideArriveBeforeTheReloadedPage() {
    let router = BridgeRouter()
    let module = RecordingModule()
    router.register(module)
    let config = WKWebViewConfiguration()
    let page = StaticPage(
      html: """
        <!doctype html><script>
        const send = (op) => window.webkit.messageHandlers.nce.postMessage({ op, args: {} });
        window.addEventListener('pagehide', () => { send('fake.hide'); });
        send('fake.ready');
        </script>
        """)
    config.setURLSchemeHandler(page, forURLScheme: AppConfig.scheme)
    config.userContentController.addScriptMessageHandler(
      router, contentWorld: .page, name: BridgeRouter.handlerName)
    let webView = WKWebView(frame: .zero, configuration: config)
    router.webView = webView

    let loaded = expectation(description: "第一次加载")
    let reloaded = expectation(description: "reload 之后")
    var readyCount = 0
    module.onCall = { op in
      guard op == "fake.ready" else { return }
      readyCount += 1
      if readyCount == 1 { loaded.fulfill() }
      if readyCount == 2 { reloaded.fulfill() }
    }
    webView.load(URLRequest(url: AppConfig.startURL))
    wait(for: [loaded], timeout: 30)
    webView.reload()
    wait(for: [reloaded], timeout: 30)
    XCTAssertEqual(module.received, ["fake.ready", "fake.hide", "fake.ready"])
    XCTAssertEqual(module.resets, 0)
  }
}
