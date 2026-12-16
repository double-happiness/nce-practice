import UIKit
import WebKit

/// 单个全屏 WKWebView，加载 app://localhost/index.html（§3.1、§3.5）
final class WebViewController: UIViewController, WKUIDelegate, WKNavigationDelegate {
  private static let logCategory = "web"
  /// 拦截网页层发起的所有 http(s) 请求（§12.1）；只影响 WebContent，不影响系统语音等原生服务
  private static let blockNetworkRules =
    #"[{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}}]"#

  private var webView: WKWebView!
  private var schemeHandler: AppSchemeHandler?
  private let router = BridgeRouter()
  private let downloads = DownloadCoordinator()

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground

    guard let publicRoot = AppPaths.bundlePublic else {
      AppLog.shared.error(Self.logCategory, "Bundle 里没有 public/，构建配置有误")
      showFatal("App 资源缺失（public/），请重新构建安装。")
      return
    }
    let schemeHandler = AppSchemeHandler(publicRoot: publicRoot, appRoot: AppPaths.bundleApp)
    self.schemeHandler = schemeHandler

    // 桥模块：T0 实现 CoreBridge、SelftestBridge；StorageBridge（T6）、SpeechBridge（T7）当前是接口桩
    router.register(CoreBridge())
    router.register(SelftestBridge())
    router.register(StorageBridge())
    router.register(SpeechBridge())
    router.registerNativeRoutes(on: schemeHandler)

    let config = WKWebViewConfiguration()
    config.setURLSchemeHandler(schemeHandler, forURLScheme: AppConfig.scheme)
    config.allowsInlineMediaPlayback = true
    config.mediaTypesRequiringUserActionForPlayback = []  // 原声、发音、TTS 不需要手势就能播放
    config.websiteDataStore = .default()  // 持久化 localStorage / IndexedDB

    let contentController = config.userContentController
    contentController.addScriptMessageHandler(
      router, contentWorld: .page, name: BridgeRouter.handlerName)
    UserScriptLoader.install(
      into: contentController, appRoot: AppPaths.bundleApp, includeSelftest: AppConfig.isSelftest)
    if AppConfig.isSmokeProbe { installSmokeProbe(into: contentController) }

    webView = WKWebView(frame: view.bounds, configuration: config)
    webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    webView.uiDelegate = self
    webView.navigationDelegate = self
    webView.allowsBackForwardNavigationGestures = true  // hash 路由可以左滑返回
    webView.allowsLinkPreview = false
    // 安全区域：页面没有 viewport-fit=cover，WebKit 自动把内容排在刘海和 Home 条之内，这里保持默认的自动内边距
    webView.scrollView.contentInsetAdjustmentBehavior = .automatic
    #if DEBUG
      webView.isInspectable = true  // Mac 的 Safari「开发」菜单可以调试
    #endif
    view.addSubview(webView)

    router.webView = webView
    router.presenter = self
    downloads.presenter = self

    // 拦截规则编译完成后再加载页面，保证第一个请求起就生效
    installNetworkBlocker(into: contentController) { [weak self] in
      guard let self else { return }
      AppLog.shared.info(Self.logCategory, "加载 \(AppConfig.startURL.absoluteString)")
      self.webView.load(URLRequest(url: AppConfig.startURL))
    }
  }

  override func didReceiveMemoryWarning() {
    super.didReceiveMemoryWarning()
    AppLog.shared.warn(Self.logCategory, "收到内存警告")
    notifyLifecycle("memoryWarning")
  }

  /// 前后台、内存警告 → 页面事件 { type }（channel "app"）
  func notifyLifecycle(_ type: String) {
    router.emit(channel: "app", payload: ["type": type])
  }

  // MARK: - 配置

  private func installNetworkBlocker(
    into contentController: WKUserContentController, then load: @escaping () -> Void
  ) {
    WKContentRuleListStore.default().compileContentRuleList(
      forIdentifier: "nce-block-http", encodedContentRuleList: Self.blockNetworkRules
    ) { list, error in
      DispatchQueue.main.async {
        if let list {
          contentController.add(list)
          AppLog.shared.info(Self.logCategory, "已启用拦截规则：网页层禁止 http(s) 请求")
        } else {
          // 编译失败时仍然加载页面（App 不需要外网），但要留下记录
          AppLog.shared.error(
            Self.logCategory, "拦截规则编译失败：\(String(describing: error))")
        }
        load()
      }
    }
  }

  /// `-smokeProbe` 启动时注入 T0 冒烟探针（在运行时脚本之后，见 ios/README.md）
  private func installSmokeProbe(into contentController: WKUserContentController) {
    guard let url = Bundle.main.url(forResource: "smoke-probe", withExtension: "js") else {
      AppLog.shared.error(Self.logCategory, "Bundle 里没有 smoke-probe.js")
      return
    }
    do {
      // 模式只允许字母，直接拼进脚本也不会引入注入
      let mode = AppConfig.smokeProbeMode.allSatisfy(\.isLetter) ? AppConfig.smokeProbeMode : "full"
      let source =
        "window.__NCE_SMOKE_PROBE_MODE__ = '\(mode)';\n"
        + (try String(contentsOf: url, encoding: .utf8))
      contentController.addUserScript(
        UserScriptLoader.makeScript(
          source: source, sourceURL: "app://localhost/__probe/smoke-probe.js"))
      AppLog.shared.info(Self.logCategory, "已注入冒烟探针 smoke-probe.js（\(mode)）")
    } catch {
      AppLog.shared.error(Self.logCategory, "读取 smoke-probe.js 失败：\(String(describing: error))")
    }
  }

  private func showFatal(_ message: String) {
    let label = UILabel()
    label.text = message
    label.numberOfLines = 0
    label.textAlignment = .center
    label.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(label)
    NSLayoutConstraint.activate([
      label.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      label.centerYAnchor.constraint(equalTo: view.centerYAnchor),
      label.leadingAnchor.constraint(greaterThanOrEqualTo: view.layoutMarginsGuide.leadingAnchor),
      label.trailingAnchor.constraint(lessThanOrEqualTo: view.layoutMarginsGuide.trailingAnchor),
    ])
  }

  // MARK: - 导航策略与下载

  func webView(
    _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    // <a download>（feat-backup 导出等）→ WKDownload；只放行 app:// 和 blob:，其余 scheme 一律取消
    if navigationAction.shouldPerformDownload {
      let url = navigationAction.request.url
      if Self.isDownloadAllowed(url) {
        decisionHandler(.download)
      } else {
        AppLog.shared.warn(
          Self.logCategory, "已取消非 app/blob 的下载：\(String((url?.absoluteString ?? "nil").prefix(200)))")
        decisionHandler(.cancel)
      }
      return
    }
    let url = navigationAction.request.url
    let scheme = url?.scheme?.lowercased()
    if scheme == AppConfig.scheme && url?.host == AppConfig.host {
      decisionHandler(.allow)
      return
    }
    // about:blank / about:srcdoc 不产生请求
    if scheme == "about" {
      decisionHandler(.allow)
      return
    }
    AppLog.shared.warn(
      Self.logCategory, "已取消非 app:// 的导航：\(url?.absoluteString ?? "nil")",
      ctx: ["mainFrame": navigationAction.targetFrame?.isMainFrame ?? false])
    decisionHandler(.cancel)
  }

  /// 允许下载的来源：app://localhost 和 blob:（页面的 `<a download>` 都用 URL.createObjectURL 生成的 blob）
  static func isDownloadAllowed(_ url: URL?) -> Bool {
    guard let url, let scheme = url.scheme?.lowercased() else { return false }
    switch scheme {
    case AppConfig.scheme: return url.host == AppConfig.host
    case "blob": return true
    default: return false
    }
  }

  func webView(
    _ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload
  ) {
    downloads.adopt(download)
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    AppLog.shared.info(Self.logCategory, "页面加载完成 \(webView.url?.absoluteString ?? "")")
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    logNavigationError("页面加载失败", error)
  }

  func webView(
    _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
    withError error: Error
  ) {
    logNavigationError("页面开始加载就失败", error)
  }

  private func logNavigationError(_ prefix: String, _ error: Error) {
    let nsError = error as NSError
    // -999：被新导航打断；102：被导航策略取消或转成下载。都是预期内的
    let expected =
      (nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled)
      || (nsError.domain == "WebKitErrorDomain" && nsError.code == 102)
    AppLog.shared.log(
      expected ? .debug : .error, Self.logCategory,
      "\(prefix)：\(nsError.domain) \(nsError.code) \(nsError.localizedDescription)")
  }

  /// WebContent 进程被系统回收（内存压力）时页面会白屏，必须重新加载（R17）
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    AppLog.shared.warn(Self.logCategory, "网页内容进程已终止，重新加载")
    webView.reload()
  }

  // MARK: - WKUIDelegate：权限、新窗口、JS 对话框

  /// 麦克风：只授权 app://localhost 主页面；摄像头一律拒绝（App 没有用到，也没写用途说明）
  func webView(
    _ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
    decisionHandler: @escaping (WKPermissionDecision) -> Void
  ) {
    let allowed =
      frame.isMainFrame && type == .microphone && origin.protocol == AppConfig.scheme
      && origin.host == AppConfig.host
    AppLog.shared.info(
      Self.logCategory, "媒体采集权限请求 → \(allowed ? "grant" : "deny")",
      ctx: ["origin": "\(origin.protocol)://\(origin.host)", "type": type.rawValue])
    decisionHandler(allowed ? .grant : .deny)
  }

  /// window.open / target=_blank：App 里不开新窗口
  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    AppLog.shared.warn(
      Self.logCategory, "已忽略新窗口请求：\(navigationAction.request.url?.absoluteString ?? "nil")")
    return nil
  }

  // 页面用 alert / confirm / prompt 做导入确认、新建和改名档案等（feat-backup.js、profile.js）。
  // WKWebView 不实现这三个回调时，confirm 直接返回 false、prompt 返回 null，相关功能会失效。

  func webView(
    _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void
  ) {
    let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler() })
    presentPanel(alert, fallback: completionHandler)
  }

  func webView(
    _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void
  ) {
    let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
    alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
    presentPanel(alert) { completionHandler(false) }
  }

  func webView(
    _ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
    defaultText: String?, initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping (String?) -> Void
  ) {
    let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
    alert.addTextField { field in field.text = defaultText }
    alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(nil) })
    alert.addAction(
      UIAlertAction(title: "确定", style: .default) { [weak alert] _ in
        completionHandler(alert?.textFields?.first?.text ?? "")
      })
    presentPanel(alert) { completionHandler(nil) }
  }

  /// 弹出 JS 对话框；当前无法弹出（界面不在窗口上）时立即按「取消」回调，保证 completionHandler 被调用
  private func presentPanel(_ alert: UIAlertController, fallback: @escaping () -> Void) {
    ShareSheet.presentSafely(alert, from: self) {
      AppLog.shared.warn(Self.logCategory, "无法弹出 JS 对话框，按取消处理")
      fallback()
    }
  }
}
