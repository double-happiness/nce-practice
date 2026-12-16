import UIKit
import WebKit

/// 单个全屏 WKWebView，加载 app://localhost/index.html
final class WebViewController: UIViewController, WKScriptMessageHandler,
  WKScriptMessageHandlerWithReply,
  WKUIDelegate, WKNavigationDelegate, WKDownloadDelegate
{
  private var webView: WKWebView!
  private lazy var schemeHandler: AppSchemeHandler = {
    // -real：加载项目真实前端（www-real，public/ 的拷贝），/api/* 一律回 501，用于冒烟看启动依赖
    let folder = isRealFrontend ? "www-real" : "www"
    guard let root = Bundle.main.url(forResource: folder, withExtension: nil) else {
      fatalError("\(folder) folder missing from bundle")
    }
    let handler = AppSchemeHandler(rootURL: root)
    handler.apiNotImplemented = isRealFrontend
    return handler
  }()

  private var isRealFrontend: Bool { ProcessInfo.processInfo.arguments.contains("-real") }

  /// 把页面的 JS 错误、未处理 rejection、console.error/warn 转发给原生日志
  private static let errorCaptureScript = """
    (function () {
      function post(type, message) {
        try { window.webkit.messageHandlers.spike.postMessage({ type: type, message: String(message).slice(0, 600) }); } catch (e) {}
      }
      window.addEventListener('error', function (e) {
        post('jserror', e.message + ' @' + (e.filename || '') + ':' + e.lineno);
      });
      window.addEventListener('unhandledrejection', function (e) {
        var r = e.reason; post('jsrejection', (r && (r.stack || r.message)) || r);
      });
      ['error', 'warn'].forEach(function (level) {
        var original = console[level];
        console[level] = function () {
          post('console.' + level, Array.prototype.map.call(arguments, function (a) {
            try { return typeof a === 'string' ? a : (a && a.stack) || JSON.stringify(a); } catch (e) { return String(a); }
          }).join(' '));
          return original.apply(console, arguments);
        };
      });
    })();
    """

  /// 启动参数 -noBlock 关闭 http(s) 拦截；默认开启，模拟「网页层断网」
  private var blockNetwork: Bool { !ProcessInfo.processInfo.arguments.contains("-noBlock") }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground

    let config = WKWebViewConfiguration()
    config.setURLSchemeHandler(schemeHandler, forURLScheme: AppSchemeHandler.scheme)
    config.allowsInlineMediaPlayback = true
    config.mediaTypesRequiringUserActionForPlayback = []  // 允许无手势播放，便于自动化探测
    config.websiteDataStore = .default()  // 持久化数据存储（localStorage / IndexedDB）

    let contentController = config.userContentController
    contentController.add(self, name: "spike")
    contentController.addScriptMessageHandler(self, contentWorld: .page, name: "spikeReply")
    let nativeInfo: [String: Any] = [
      "launchCount": SpikeLog.shared.launchCount,
      "blockNetwork": blockNetwork,
      "iosVersion": UIDevice.current.systemVersion,
      "model": UIDevice.current.model,
    ]
    if let data = try? JSONSerialization.data(withJSONObject: nativeInfo),
      let json = String(data: data, encoding: .utf8)
    {
      contentController.addUserScript(
        WKUserScript(
          source: "window.__NATIVE__ = \(json);", injectionTime: .atDocumentStart,
          forMainFrameOnly: true))
    }

    contentController.addUserScript(
      WKUserScript(source: Self.errorCaptureScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))

    webView = WKWebView(frame: view.bounds, configuration: config)
    webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    webView.uiDelegate = self
    webView.navigationDelegate = self
    if #available(iOS 16.4, *) { webView.isInspectable = true }  // Safari 开发菜单可调试
    view.addSubview(webView)

    if blockNetwork {
      installNetworkBlockerThenLoad()
    } else {
      load()
    }
  }

  /// WKContentRuleList 拦截网页发起的所有 http/https 请求（只影响 WebContent，不影响系统语音等原生服务）
  private func installNetworkBlockerThenLoad() {
    let rules = #"[{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}}]"#
    WKContentRuleListStore.default().compileContentRuleList(
      forIdentifier: "block-http", encodedContentRuleList: rules
    ) {
      [weak self] list, error in
      guard let self else { return }
      if let list {
        self.webView.configuration.userContentController.add(list)
        SpikeLog.shared.write("content rule list installed: block ^https?://")
      } else {
        SpikeLog.shared.write("content rule list compile failed: \(String(describing: error))")
      }
      self.load()
    }
  }

  private func load() {
    guard let url = URL(string: "app://localhost/index.html") else { return }
    webView.load(URLRequest(url: url))
  }

  // MARK: - JS → 原生

  func userContentController(
    _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
  ) {
    guard let body = message.body as? [String: Any], let type = body["type"] as? String else {
      SpikeLog.shared.write("js message (raw): \(message.body)")
      return
    }
    let run = SpikeLog.shared.launchCount
    switch type {
    case "result":
      let id = body["id"] as? String ?? "?"
      let status = body["status"] as? String ?? "?"
      let detail = body["detail"] as? String ?? ""
      SpikeLog.shared.write("RESULT \(status.uppercased()) \(id): \(detail)")
    case "done":
      SpikeLog.shared.writeJSON(body, to: "results-run\(run).json")
      SpikeLog.shared.writeJSON(body, to: "results-latest.json")
      SpikeLog.shared.writeJSON(schemeHandler.requestLog, to: "handler-log-run\(run).json")
      SpikeLog.shared.write("ALL DONE run\(run)")
    default:
      SpikeLog.shared.write("js \(type): \(body["message"] ?? body)")
    }
  }

  func userContentController(
    _ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
    replyHandler: @escaping (Any?, String?) -> Void
  ) {
    let command = (message.body as? [String: Any])?["cmd"] as? String
    switch command {
    case "handlerLog":
      replyHandler(schemeHandler.requestLog, nil)
    default:
      replyHandler(nil, "unknown cmd \(command ?? "nil")")
    }
  }

  // MARK: - 权限：麦克风（iOS 15+）

  func webView(
    _ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
    decisionHandler: @escaping (WKPermissionDecision) -> Void
  ) {
    SpikeLog.shared.write(
      "requestMediaCapturePermission origin=\(origin.protocol)://\(origin.host) type=\(type.rawValue) → grant"
    )
    decisionHandler(.grant)
  }

  // MARK: - 导航 / 下载（<a download> 导出备份）

  func webView(
    _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    if navigationAction.shouldPerformDownload {
      SpikeLog.shared.write(
        "navigation shouldPerformDownload url=\(navigationAction.request.url?.absoluteString ?? "")"
      )
      decisionHandler(.download)
      return
    }
    decisionHandler(.allow)
  }

  func webView(
    _ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload
  ) {
    download.delegate = self
  }

  func webView(
    _ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload
  ) {
    download.delegate = self
  }

  func download(
    _ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
    completionHandler: @escaping (URL?) -> Void
  ) {
    let directory = SpikeLog.shared.documentsURL.appendingPathComponent(
      "downloads", isDirectory: true)
    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let destination = directory.appendingPathComponent(suggestedFilename)
    try? FileManager.default.removeItem(at: destination)
    SpikeLog.shared.write("download → \(destination.lastPathComponent)")
    completionHandler(destination)
  }

  func downloadDidFinish(_ download: WKDownload) {
    let fileName = download.originalRequest?.url?.absoluteString ?? ""
    SpikeLog.shared.write("download finished: \(fileName)")
    notifyPage(event: "download", payload: ["ok": true, "url": fileName])
  }

  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    SpikeLog.shared.write("download failed: \(error)")
    notifyPage(event: "download", payload: ["ok": false, "error": String(describing: error)])
  }

  private func notifyPage(event: String, payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
      let json = String(data: data, encoding: .utf8)
    else { return }
    webView.evaluateJavaScript("window.__onNative && window.__onNative('\(event)', \(json));")
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    SpikeLog.shared.write("navigation failed: \(error)")
  }

  func webView(
    _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
    withError error: Error
  ) {
    SpikeLog.shared.write("provisional navigation failed: \(error)")
  }

  /// WebContent 进程被系统回收（内存压力）时页面会白屏，必须重新加载
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    SpikeLog.shared.write("WebContent process terminated → reload")
    webView.reload()
  }
}
