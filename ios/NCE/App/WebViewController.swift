import UIKit
import WebKit

/// 单个全屏 WKWebView，加载 app://localhost/index.html（§3.1、§3.5）
final class WebViewController: UIViewController, WKUIDelegate, WKNavigationDelegate {
  private static let logCategory = "web"
  /// 拦截网页层发起的所有 http(s)、ws(s) 请求（§12.1）；只影响 WebContent，不影响系统语音等原生服务。
  /// WebKit 的 url-filter 不支持 `|`，所以拆成两条规则
  static let blockNetworkRules =
    #"[{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}},"#
    + #"{"trigger":{"url-filter":"^wss?://"},"action":{"type":"block"}}]"#
  /// 沿用 T0 的标识符：重新编译时覆盖规则库里的旧版本
  private static let blockNetworkRuleListID = "nce-block-http"

  private var webView: WKWebView!
  private var schemeHandler: AppSchemeHandler?
  private let router = BridgeRouter()
  private let downloads = DownloadCoordinator()
  /// 内容进程终止后的自动恢复：60 s 内最多 3 次，超过就停下提示，避免无限重载
  private var contentProcessRestarts = RestartLimiter(maxCount: 3, window: 60)
  private var fatalLabel: UILabel?
  /// 状态栏后面的背景条，颜色和状态栏文字深浅跟页面顶栏走（见 StatusBarBackdrop）
  private let statusBarBackdrop = StatusBarBackdrop()

  override var preferredStatusBarStyle: UIStatusBarStyle { statusBarBackdrop.statusBarStyle }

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

    // 桥模块：CoreBridge、SelftestBridge（T0）、StorageBridge（T6）、SpeechBridge（T7）。
    // SelftestBridge 只在 -selftest / -smokeProbe 启动时注册
    router.register(CoreBridge())
    if SelftestBridge.shouldRegister() { router.register(SelftestBridge()) }
    router.register(StorageBridge())
    router.register(SpeechBridge())
    router.register(NotifyBridge())  // 每日学习提醒（L3）
    router.register(AudioEventsBridge())  // 打断、拔耳机 → 页面（L7 锁屏播放）
    router.register(SyncBridge())  // 局域网同步；页面调用 sync.request 时才联网
    router.registerNativeRoutes(on: schemeHandler)

    let config = WKWebViewConfiguration()
    config.setURLSchemeHandler(schemeHandler, forURLScheme: AppConfig.scheme)
    config.allowsInlineMediaPlayback = true
    config.mediaTypesRequiringUserActionForPlayback = []  // 原声、发音、TTS 不需要手势就能播放
    config.websiteDataStore = .default()  // 持久化 localStorage / IndexedDB

    let contentController = config.userContentController
    contentController.addScriptMessageHandler(
      router, contentWorld: .page, name: BridgeRouter.handlerName)
    let scripts = UserScriptLoader.install(
      into: contentController, appRoot: AppPaths.bundleApp, includeSelftest: AppConfig.isSelftest)
    if let reason = scripts.fatalReason, !continueWithoutRuntime(reason) { return }
    if AppConfig.isSmokeProbe { installSmokeProbe(into: contentController) }

    webView = WKWebView(frame: view.bounds, configuration: config)
    webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    webView.uiDelegate = self
    webView.navigationDelegate = self
    webView.allowsBackForwardNavigationGestures = true  // hash 路由可以左滑返回
    webView.allowsLinkPreview = false
    // 安全区域：页面没有 viewport-fit=cover，WebKit 把布局视口排在状态栏之下，这里保持默认的自动内边距；
    // 滚动内容仍会滑进状态栏后面，由下面的 statusBarBackdrop 盖住；底部 Home 指示条见 applyBottomSafeArea
    webView.scrollView.contentInsetAdjustmentBehavior = .automatic
    #if DEBUG
      webView.isInspectable = true  // Mac 的 Safari「开发」菜单可以调试
    #endif
    view.addSubview(webView)
    statusBarBackdrop.onStyleChange = { [weak self] in self?.setNeedsStatusBarAppearanceUpdate() }
    statusBarBackdrop.install(in: view, above: webView)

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

  override func viewSafeAreaInsetsDidChange() {
    super.viewSafeAreaInsetsDidChange()
    applyBottomSafeArea()
  }

  /// 抵消底部安全区域对网页视口的影响，并把高度告诉页面（见 BottomSafeArea）。
  /// 读窗口的安全区域：控制器自己的 safeAreaInsets 已经包含 additionalSafeAreaInsets
  private func applyBottomSafeArea() {
    guard let window = view.window else { return }
    let bottom = window.safeAreaInsets.bottom
    let insets = BottomSafeArea.compensated(additionalSafeAreaInsets, windowBottom: bottom)
    if insets != additionalSafeAreaInsets { additionalSafeAreaInsets = insets }
    webView?.evaluateJavaScript(BottomSafeArea.script(windowBottom: bottom)) { _, error in
      guard let error else { return }
      AppLog.shared.warn(
        Self.logCategory, "写入底部安全区域高度失败：\(String(describing: error))")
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

  /// 编译并启用网络拦截规则，成功后才加载页面；失败重试一次，仍失败就停在错误提示，
  /// 不放行加载（拦截失效时页面可以连外网，不能照常运行）
  private func installNetworkBlocker(
    into contentController: WKUserContentController, then load: @escaping () -> Void
  ) {
    Self.compileNetworkBlocker(store: .default()) { [weak self] result in
      switch result {
      case .success(let list):
        contentController.add(list)
        AppLog.shared.info(Self.logCategory, "已启用拦截规则：网页层禁止 http(s)、ws(s) 请求")
        load()
      case .failure(let error):
        AppLog.shared.error(
          Self.logCategory, "拦截规则重试后仍编译失败，停止加载页面：\(String(describing: error))")
        self?.showFatal("App 无法启用网络拦截规则，为安全起见已停止加载。请从后台退出 App 后重新打开，仍不行请重新安装。")
      }
    }
  }

  /// 编译网络拦截规则，失败时重试，共 attempts 次；结果在主线程回调
  static func compileNetworkBlocker(
    store: WKContentRuleListStore, rules: String = blockNetworkRules, attempts: Int = 2,
    completion: @escaping (Result<WKContentRuleList, Error>) -> Void
  ) {
    retrying(
      attempts: attempts,
      operation: { done in
        store.compileContentRuleList(
          forIdentifier: blockNetworkRuleListID, encodedContentRuleList: rules
        ) { list, error in
          if let list {
            done(.success(list))
          } else {
            done(
              .failure(
                error
                  ?? NSError(
                    domain: "NCE", code: -1,
                    userInfo: [NSLocalizedDescriptionKey: "规则编译没有返回结果"])))
          }
        }
      },
      onFailure: { attempt, error in
        AppLog.shared.error(
          logCategory, "拦截规则编译失败（第 \(attempt)/\(attempts) 次）：\(String(describing: error))")
      },
      completion: completion)
  }

  /// 异步操作失败时重试，最多执行 attempts 次；每次失败调用 onFailure(第几次, 错误)；结果在主线程回调
  static func retrying<T>(
    attempts: Int,
    operation: @escaping (@escaping (Result<T, Error>) -> Void) -> Void,
    onFailure: @escaping (Int, Error) -> Void = { _, _ in },
    completion: @escaping (Result<T, Error>) -> Void,
    attempt: Int = 1
  ) {
    operation { result in
      DispatchQueue.main.async {
        switch result {
        case .success:
          completion(result)
        case .failure(let error):
          onFailure(attempt, error)
          if attempt < attempts {
            retrying(
              attempts: attempts, operation: operation, onFailure: onFailure,
              completion: completion, attempt: attempt + 1)
          } else {
            completion(result)
          }
        }
      }
    }
  }

  /// 运行时脚本不可用（userscripts.json 缺失或损坏、一个脚本都没注入）时是否继续加载：
  /// Release 停在错误提示（没有运行时 App 用不了，还会让页面去请求不存在的 /api）；
  /// Debug 记错误后继续，方便只调试原生壳
  private func continueWithoutRuntime(_ reason: String) -> Bool {
    #if DEBUG
      AppLog.shared.error(Self.logCategory, "运行时脚本不可用：\(reason)；Debug 构建继续加载")
      return true
    #else
      AppLog.shared.error(Self.logCategory, "运行时脚本不可用：\(reason)；停止加载")
      showFatal("App 运行时文件缺失或损坏（\(reason)），请重新安装。")
      return false
    #endif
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

  /// 隐藏网页、显示一行致命错误提示；重复调用时只更新文字
  private func showFatal(_ message: String) {
    webView?.isHidden = true
    if let fatalLabel {
      fatalLabel.text = message
      return
    }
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
    fatalLabel = label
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
    applyBottomSafeArea()  // 重新加载后根元素是新的，CSS 变量要再写一次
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

  /// WebContent 进程被系统回收（内存压力）时页面会白屏，必须重新加载（R17）。
  /// 进程在首个页面提交前就终止时 webView.url 为 nil，reload() 什么都不做，要重新 load 起始页；
  /// 短时间内反复终止（崩溃循环）时不再重载，改为提示。
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    router.notifyPageDidReset()  // 页面发不出 pagehide，先让桥模块替它收尾（停麦克风等）
    switch Self.recoveryAction(
      currentURL: webView.url, limiter: &contentProcessRestarts, now: Date())
    {
    case .reload:
      AppLog.shared.warn(Self.logCategory, "网页内容进程已终止，重新加载")
      webView.reload()
    case .loadStart:
      AppLog.shared.warn(Self.logCategory, "网页内容进程已终止，页面地址为空，重新加载起始页")
      webView.load(URLRequest(url: AppConfig.startURL))
    case .giveUp:
      AppLog.shared.error(
        Self.logCategory,
        "网页内容进程 \(Int(contentProcessRestarts.window)) 秒内终止超过 \(contentProcessRestarts.maxCount) 次，停止自动重载"
      )
      showFatal("页面反复崩溃，已停止自动重新加载。请从后台退出 App 后重新打开。")
    }
  }

  enum ContentProcessRecovery: Equatable {
    case reload
    case loadStart
    case giveUp
  }

  /// 内容进程终止后怎么恢复：超过重载上限 → giveUp；页面地址为空 → loadStart；否则 reload
  static func recoveryAction(currentURL: URL?, limiter: inout RestartLimiter, now: Date)
    -> ContentProcessRecovery
  {
    guard limiter.record(at: now) else { return .giveUp }
    return currentURL == nil ? .loadStart : .reload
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

/// 滑动窗口计数：window 秒内最多允许 maxCount 次
struct RestartLimiter {
  let maxCount: Int
  let window: TimeInterval
  private(set) var timestamps: [Date] = []

  init(maxCount: Int, window: TimeInterval) {
    self.maxCount = maxCount
    self.window = window
  }

  /// 记一次，返回这次是否仍在上限之内；超限的那次不计入
  mutating func record(at now: Date) -> Bool {
    timestamps.removeAll { now.timeIntervalSince($0) >= window }
    guard timestamps.count < maxCount else { return false }
    timestamps.append(now)
    return true
  }
}
