import UIKit
import WebKit

/// 原生桥路由：在 page world 注册名为 `nce` 的 WKScriptMessageHandlerWithReply，
/// 校验来源 → 解析 { op, args } → 按命名空间分发给 BridgeModule → 按 §8.4 的格式回复。
final class BridgeRouter: NSObject, WKScriptMessageHandlerWithReply, BridgeHost {
  static let handlerName = "nce"
  /// 看门狗默认时长：模块不覆盖 `replyTimeout(for:)` 时，op 超过 30 s 没回复就回 E_TIMEOUT
  static let defaultReplyTimeout: TimeInterval = 30
  fileprivate static let logCategory = "bridge"
  /// op 名只允许小写字母、数字和点，最长 64
  private static let opPattern = try! NSRegularExpression(
    pattern: "^[a-z][a-z0-9]*(\\.[a-z][a-z0-9]*)*$")

  weak var webView: WKWebView?
  weak var presenter: UIViewController?
  private(set) var modules: [BridgeModule] = []
  private var modulesByNamespace: [String: BridgeModule] = [:]

  /// 注册模块；命名空间冲突属于编程错误，直接终止
  func register(_ module: BridgeModule) {
    for namespace in module.namespaces {
      precondition(modulesByNamespace[namespace] == nil, "桥命名空间重复注册：\(namespace)")
      modulesByNamespace[namespace] = module
    }
    for op in module.ops {
      precondition(module.namespaces.contains(Self.namespace(of: op)), "op \(op) 不属于模块的命名空间")
    }
    modules.append(module)
    module.attach(host: self)
  }

  /// 把各模块声明的 /__native/* 路由注册到 scheme handler
  func registerNativeRoutes(on schemeHandler: AppSchemeHandler) {
    for module in modules {
      for route in module.nativeRoutes() { schemeHandler.registerNativeRoute(route) }
    }
  }

  /// 网页内容进程终止时由 WebViewController 在重新加载之前调用，转发给各模块
  func notifyPageDidReset() {
    for module in modules { module.pageDidReset() }
  }

  static func namespace(of op: String) -> String {
    op.split(separator: ".", maxSplits: 1).first.map(String.init) ?? op
  }

  // MARK: - JS → 原生

  func userContentController(
    _ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
    replyHandler: @escaping (Any?, String?) -> Void
  ) {
    // op 还没校验，只取前 64 个字符用于日志
    let rawOp = (message.body as? [String: Any])?["op"] as? String ?? "?"
    let reply = BridgeReply(op: String(rawOp.prefix(64)), replyHandler)

    // 1. 来源：只接受主 frame、app://localhost（§12.1）
    let origin = message.frameInfo.securityOrigin
    guard message.frameInfo.isMainFrame, origin.protocol == AppConfig.scheme,
      origin.host == AppConfig.host
    else {
      AppLog.shared.warn(
        Self.logCategory, "拒绝来源不合法的消息",
        ctx: [
          "origin": "\(origin.protocol)://\(origin.host)",
          "mainFrame": message.frameInfo.isMainFrame,
        ])
      reply.send(
        .failure(
          BridgeError(code: BridgeErrorCode.forbidden, message: "消息来源不是 app://localhost 主页面")))
      return
    }

    // 2. 消息格式
    guard let body = message.body as? [String: Any], let op = body["op"] as? String else {
      reply.send(.failure(.badArgs("消息格式应为 { op, args }")))
      return
    }
    guard op.count <= 64,
      Self.opPattern.firstMatch(in: op, range: NSRange(op.startIndex..., in: op)) != nil
    else {
      reply.send(.failure(.badArgs("op 名不合法")))
      return
    }
    let args: [String: Any]
    switch body["args"] {
    case nil, is NSNull: args = [:]
    case let dictionary as [String: Any]: args = dictionary
    default:
      reply.send(.failure(.badArgs("args 必须是对象")))
      return
    }

    // 3. 白名单分发
    guard let module = modulesByNamespace[Self.namespace(of: op)], module.ops.contains(op) else {
      AppLog.shared.warn(Self.logCategory, "未知 op：\(op)")
      reply.send(.failure(BridgeError(code: BridgeErrorCode.unknownOp, message: "不支持的操作 \(op)")))
      return
    }
    Self.dispatch(BridgeCall(op: op, args: args), to: module, reply: reply)
  }

  /// 把调用交给模块，并按模块为这个 op 声明的时限挂看门狗。主线程调用。
  /// 模块持有的只是下面这个闭包；闭包被丢掉而没调用时，BridgeReply 随之释放并补 E_IO。
  static func dispatch(_ call: BridgeCall, to module: BridgeModule, reply: BridgeReply) {
    if let timeout = module.replyTimeout(for: call.op) { reply.armWatchdog(after: timeout) }
    module.handle(call) { result in
      if case .failure(let error) = result, error.code != BridgeErrorCode.todo {
        AppLog.shared.warn(logCategory, "\(call.op) 失败：\(error.replyText)")
      }
      reply.send(result)
    }
  }

  // MARK: - 原生 → JS（BridgeHost）

  func emit(channel: String, payload: [String: Any]) {
    guard Thread.isMainThread else {
      DispatchQueue.main.async { self.emit(channel: channel, payload: payload) }
      return
    }
    guard let webView else { return }
    // 参数走 arguments 传递，不拼接字符串（§8.4）
    let script = """
      const app = window.__NCE_APP__;
      if (app && app.bridge && typeof app.bridge._emit === 'function') { app.bridge._emit(channel, payload); }
      """
    webView.callAsyncJavaScript(
      script, arguments: ["channel": channel, "payload": payload], in: nil, in: .page
    ) { result in
      if case .failure(let error) = result {
        AppLog.shared.warn(Self.logCategory, "事件 \(channel) 发送失败：\(String(describing: error))")
      }
    }
  }

  func reloadWebView() {
    DispatchQueue.main.async { self.webView?.reload() }
  }

  var isPageCapturingMicrophone: Bool {
    guard let webView else { return false }
    return webView.microphoneCaptureState != .none
  }

  /// 媒体元素问 WebKit；TTS 不是媒体元素，requestMediaPlaybackState 的文档没说包含它，再问页面的 speechSynthesis
  func queryPagePlayback(_ completion: @escaping (PagePlayback) -> Void) {
    guard let webView else {
      completion(.unknown)
      return
    }
    webView.requestMediaPlaybackState { [weak webView] state in
      switch state {
      case .playing:
        completion(.playing)
      case .none, .paused, .suspended:
        guard let webView else {
          completion(.unknown)
          return
        }
        Self.querySpeechSynthesis(in: webView, completion)
      @unknown default:
        completion(.unknown)
      }
    }
  }

  private static func querySpeechSynthesis(
    in webView: WKWebView, _ completion: @escaping (PagePlayback) -> Void
  ) {
    let script = """
      const tts = window.speechSynthesis;
      return !!(tts && (tts.speaking || tts.pending));
      """
    webView.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
      switch result {
      case .success(let value):
        guard let speaking = value as? Bool else {
          completion(.unknown)
          return
        }
        completion(speaking ? .playing : .quiet)
      case .failure(let error):
        AppLog.shared.warn(logCategory, "查询页面朗读状态失败：\(String(describing: error))")
        completion(.unknown)
      }
    }
  }
}

/// 一次 JS → 原生调用的回复：保证 replyHandler 恰好调用一次，并且在主线程调用。
/// 除了防重复回复，还兜底两种漏回复：
/// - 看门狗：`armWatchdog(after:)` 之后到点还没回复，回 `E_TIMEOUT`，之后迟到的回复被忽略；
/// - 释放：最后一个引用消失时还没回复（模块把 reply 闭包丢了），在 deinit 里补 `E_IO`。
final class BridgeReply {
  /// deinit 时补的错误
  static let droppedError = BridgeError.io("内部错误，操作未返回")

  let op: String
  /// 只在主线程读写；deinit 时已经没有别的引用，可以直接读
  private var handler: ((Any?, String?) -> Void)?
  private var timedOut = false
  private var watchdog: DispatchWorkItem?

  init(op: String, _ handler: @escaping (Any?, String?) -> Void) {
    self.op = op
    self.handler = handler
  }

  deinit {
    watchdog?.cancel()
    guard let handler else { return }
    AppLog.shared.error(BridgeRouter.logCategory, "\(op) 没有回复就被释放，已补 E_IO")
    let text = Self.droppedError.replyText
    if Thread.isMainThread {
      handler(nil, text)
    } else {
      DispatchQueue.main.async { handler(nil, text) }
    }
  }

  /// 挂看门狗。主线程调用；只持有自身的弱引用，不影响 deinit 兜底
  func armWatchdog(after seconds: TimeInterval) {
    watchdog?.cancel()
    let item = DispatchWorkItem { [weak self] in self?.fireTimeout(after: seconds) }
    watchdog = item
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: item)
  }

  func send(_ result: BridgeResult) {
    guard Thread.isMainThread else {
      DispatchQueue.main.async { self.send(result) }
      return
    }
    guard let handler else {
      if timedOut {
        AppLog.shared.warn(BridgeRouter.logCategory, "\(op) 超时后才回复，已忽略")
      } else {
        AppLog.shared.error(BridgeRouter.logCategory, "\(op) 重复回复，已忽略")
      }
      return
    }
    deliver(result, via: handler)
  }

  private func fireTimeout(after seconds: TimeInterval) {
    guard let handler else { return }
    timedOut = true
    let limit = String(format: "%g", seconds)
    AppLog.shared.error(BridgeRouter.logCategory, "\(op) 超过 \(limit) 秒没有回复，已回 E_TIMEOUT")
    deliver(
      .failure(
        BridgeError(code: BridgeErrorCode.timeout, message: "操作 \(op) 超时（\(limit) 秒内没有返回）")),
      via: handler)
  }

  private func deliver(_ result: BridgeResult, via handler: (Any?, String?) -> Void) {
    self.handler = nil
    watchdog?.cancel()
    watchdog = nil
    switch result {
    case .success(let value):
      handler(value ?? NSNull(), nil)
    case .failure(let error):
      handler(nil, error.replyText)
    }
  }
}

// MARK: - 内置模块：env.info / log / logs.export（T0）

final class CoreBridge: BridgeModule {
  let namespaces = ["env", "log", "logs"]
  let ops: Set<String> = ["env.info", "log", "logs.export"]
  private weak var host: BridgeHost?

  func attach(host: BridgeHost) {
    self.host = host
  }

  func replyTimeout(for op: String) -> TimeInterval? {
    switch op {
    // log 同步回复，页面也不等；logs.export 要等用户关闭分享面板，不能被看门狗打断
    // （漏回复仍由 BridgeReply 的 deinit 兜底）
    case "log", "logs.export": return nil
    default: return BridgeRouter.defaultReplyTimeout
    }
  }

  func handle(_ call: BridgeCall, reply: @escaping (BridgeResult) -> Void) {
    switch call.op {
    case "env.info":
      reply(.success(Self.envInfo()))
    case "log":
      // 页面不等回复（bridge-client 的 post）；参数不合法也不报错，尽量把内容记下来
      let level = LogLevel(loose: call.args["level"] as? String)
      let message = (call.args["msg"] as? String) ?? String(describing: call.args["msg"] ?? "")
      AppLog.shared.log(level, "web", message, ctx: call.args["ctx"] as? [String: Any])
      reply(.success(nil))
    case "logs.export":
      exportLogs(reply: reply)
    default:
      reply(.failure(BridgeError(code: BridgeErrorCode.unknownOp, message: "不支持的操作 \(call.op)")))
    }
  }

  /// { appVersion, build, iosVersion, model, launchCount, selftest }；selftest 不是自测启动时为 null
  static func envInfo() -> [String: Any] {
    let info = Bundle.main.infoDictionary ?? [:]
    let selftest: Any =
      AppConfig.isSelftest
      ? ["phase": AppConfig.selftestPhase ?? NSNull()] as [String: Any] : NSNull()
    return [
      "appVersion": info["CFBundleShortVersionString"] as? String ?? "",
      "build": info["CFBundleVersion"] as? String ?? "",
      "iosVersion": UIDevice.current.systemVersion,
      "model": modelIdentifier(),
      "launchCount": AppLaunch.count,
      "selftest": selftest,
    ]
  }

  /// 机型标识（如 iPhone15,2）；模拟器上取被模拟的机型并标注
  static func modelIdentifier() -> String {
    if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] {
      return "\(simulated) (Simulator)"
    }
    var systemInfo = utsname()
    uname(&systemInfo)
    return withUnsafePointer(to: &systemInfo.machine) {
      $0.withMemoryRebound(to: CChar.self, capacity: Int(_SYS_NAMELEN)) { String(cString: $0) }
    }
  }

  /// 把 Documents/Logs 下的日志交给分享面板；用户关闭面板后回复 { shared }，弹不出来回 E_IO
  private func exportLogs(reply: @escaping (BridgeResult) -> Void) {
    AppLog.shared.flush { [weak self] in
      let files = AppLog.shared.logFiles()
      guard !files.isEmpty else {
        reply(.failure(.io("还没有日志文件")))
        return
      }
      guard let presenter = self?.host?.presenter else {
        reply(.failure(.io("当前没有可用的界面来弹出分享面板")))
        return
      }
      ShareSheet.present(urls: files, from: presenter) { outcome in
        switch outcome {
        case .dismissed(let completed):
          reply(.success(["shared": completed]))
        case .presentFailed:
          reply(.failure(.io("分享面板弹不出来（界面不在前台或被其他弹窗占用）")))
        }
      }
    }
  }
}
