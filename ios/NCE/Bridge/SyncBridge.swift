import UIKit

/// sync.* 原生桥：局域网同步的网络通道。
///
/// 网页层的 http(s) 请求全部被 WKContentRuleList 拦截，和电脑同步学习记录只能走这里；这也是 App 唯一会发网络请求的地方，
/// 而且只在页面调用 sync.request 时才发。目标限定在局域网，页面脚本出问题也不能把学习数据发到公网。
///
/// - 日志只记方法、主机、路径、状态码和字节数，不记请求体、响应体、请求头（含 Authorization）和 URL 查询串。
/// - 错误码：参数或目标不合法 E_BAD_ARGS，连不上 E_OFFLINE，超时 E_TIMEOUT，没有本地网络权限 E_DENIED，
///   响应超限、不是文本等 E_IO。非 2xx 不算失败，原样返回 status。
final class SyncBridge: BridgeModule {
  struct Limits {
    var requestBytes = 10 * 1024 * 1024
    var responseBytes = 20 * 1024 * 1024
  }

  static let defaultTimeout: TimeInterval = 15
  static let maxTimeout: TimeInterval = 60
  private static let logCategory = "sync"

  let namespaces = ["sync"]
  let ops: Set<String> = ["sync.request", "sync.info"]
  private let limits: Limits
  private let defaultHost: String
  /// 代理回调和总时限计时器都在这个串行队列上，SyncExchange 的状态不需要加锁
  private let queue = DispatchQueue(label: "nce.sync-bridge", qos: .userInitiated)
  private let session: URLSession

  /// `defaultHost` 默认取构建时写进 Info.plist 的 NCESyncHost
  init(
    limits: Limits = Limits(),
    defaultHost: String = Bundle.main.object(forInfoDictionaryKey: "NCESyncHost") as? String ?? ""
  ) {
    self.limits = limits
    self.defaultHost = defaultHost.trimmingCharacters(in: .whitespacesAndNewlines)
    let delegateQueue = OperationQueue()
    delegateQueue.maxConcurrentOperationCount = 1
    delegateQueue.underlyingQueue = queue
    session = URLSession(
      configuration: Self.sessionConfiguration(), delegate: nil, delegateQueue: delegateQueue)
  }

  deinit {
    session.invalidateAndCancel()
  }

  /// 不落盘、不缓存、不带 cookie 和凭据，也不走系统代理（局域网请求不该把令牌交给代理）
  static func sessionConfiguration() -> URLSessionConfiguration {
    let config = URLSessionConfiguration.ephemeral
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    config.urlCredentialStorage = nil
    config.connectionProxyDictionary = [:]
    config.waitsForConnectivity = false  // 连不上就立刻报 E_OFFLINE，由页面决定何时再试
    return config
  }

  /// 看门狗拿不到单次请求的 timeoutMs，按上限再留 5 秒；请求自己的时限由 SyncExchange 保证
  func replyTimeout(for op: String) -> TimeInterval? {
    op == "sync.request" ? Self.maxTimeout + 5 : BridgeRouter.defaultReplyTimeout
  }

  func handle(_ call: BridgeCall, reply: @escaping (BridgeResult) -> Void) {
    switch call.op {
    case "sync.info":
      reply(.success(["deviceName": UIDevice.current.name, "defaultHost": defaultHost]))
    case "sync.request":
      do {
        start(try Self.makeRequest(call.args, limits: limits), reply: reply)
      } catch let error as BridgeError {
        reply(.failure(error))
      } catch {
        reply(.failure(.badArgs(error.localizedDescription)))
      }
    default:
      reply(.failure(BridgeError(code: BridgeErrorCode.unknownOp, message: "不支持的操作 \(call.op)")))
    }
  }

  private func start(_ request: URLRequest, reply: @escaping (BridgeResult) -> Void) {
    let target = Self.logTarget(request)
    let task = session.dataTask(with: request)
    let exchange = SyncExchange(maxResponseBytes: limits.responseBytes) { result in
      // 失败由路由统一记日志（BridgeRouter.dispatch），这里只补上请求的目标
      switch result {
      case .success(let response):
        AppLog.shared.info(
          Self.logCategory, target, ctx: ["status": response.status, "bytes": response.bytes])
        reply(.success(["status": response.status, "body": response.body]))
      case .failure(let error):
        AppLog.shared.info(Self.logCategory, "\(target) 未完成", ctx: ["code": error.code])
        reply(.failure(error))
      }
    }
    task.delegate = exchange
    // timeoutInterval 只管「多久没有数据」，慢慢滴数据的响应不会触发，所以另设总时限
    queue.asyncAfter(deadline: .now() + request.timeoutInterval) { [weak exchange, weak task] in
      guard let exchange, let task else { return }
      exchange.abort(task, with: SyncExchange.timeoutError)
    }
    task.resume()
  }

  private static func logTarget(_ request: URLRequest) -> String {
    "\(request.httpMethod ?? "GET") \(request.url?.host ?? "?")\(request.url?.path ?? "")"
  }

  // MARK: - 参数校验

  static func makeRequest(_ args: [String: Any], limits: Limits = Limits()) throws -> URLRequest {
    let url = try validatedURL(try BridgeArgs.string(args, "url", maxLength: 2048) ?? "")
    let method = try BridgeArgs.string(args, "method", maxLength: 8) ?? ""
    guard method == "GET" || method == "POST" else {
      throw BridgeError.badArgs("method 只能是 GET 或 POST")
    }
    var request = URLRequest(
      url: url, cachePolicy: .reloadIgnoringLocalCacheData,
      timeoutInterval: try timeout(args["timeoutMs"]))
    request.httpMethod = method
    request.httpShouldHandleCookies = false

    if let body = try BridgeArgs.string(args, "body", required: false, maxLength: .max) {
      guard method == "POST" else { throw BridgeError.badArgs("GET 请求不能带 body") }
      guard body.utf8.count <= limits.requestBytes else {
        throw BridgeError.badArgs("请求内容过大：\(body.utf8.count) 字节，上限 \(limits.requestBytes)")
      }
      request.httpBody = Data(body.utf8)
      // 不设的话 URLSession 会当成表单；同步接口都是 JSON，调用方可以用 headers 覆盖
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    for (name, value) in try BridgeArgs.dictionary(args, "headers", required: false) ?? [:] {
      request.setValue(try validatedHeader(name, value), forHTTPHeaderField: name)
    }
    return request
  }

  /// 毫秒 → 秒；缺省 15 秒，超过上限按 60 秒算
  private static func timeout(_ raw: Any?) throws -> TimeInterval {
    guard let raw, !(raw is NSNull) else { return defaultTimeout }
    // JS 的 true 也会桥接成 NSNumber，要排除
    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
      number.doubleValue.isFinite, number.doubleValue > 0
    else { throw BridgeError.badArgs("timeoutMs 必须是正数") }
    return min(number.doubleValue / 1000, maxTimeout)
  }

  /// 由 URLSession 管理的头、以及约定不带的 cookie，不允许页面指定
  private static let reservedHeaders: Set<String> = [
    "host", "content-length", "connection", "transfer-encoding", "cookie", "proxy-authorization",
  ]
  private static let headerNamePattern = try! NSRegularExpression(
    pattern: "\\A[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}\\z")

  private static func validatedHeader(_ name: String, _ raw: Any) throws -> String {
    guard matches(headerNamePattern, name) else { throw BridgeError.badArgs("请求头名称不合法") }
    guard !reservedHeaders.contains(name.lowercased()) else {
      throw BridgeError.badArgs("不允许设置请求头 \(name)")
    }
    // 报错只提名称不提值：值里可能有登录令牌，错误文字会进日志
    guard let value = raw as? String, value.utf8.count <= 4096,
      !value.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F })
    else { throw BridgeError.badArgs("请求头 \(name) 的值不合法") }
    return value
  }

  static func validatedURL(_ text: String) throws -> URL {
    guard let components = URLComponents(string: text), let url = components.url else {
      throw BridgeError.badArgs("地址格式不正确")
    }
    try validateTarget(url)
    return url
  }

  /// 请求和重定向共用的目标检查：http、不带用户名密码、主机在局域网范围内
  static func validateTarget(_ url: URL) throws {
    guard let components = URLComponents(url: url, resolvingAgainstBaseURL: true),
      components.scheme?.lowercased() == "http"
    else { throw BridgeError.badArgs("同步地址只支持 http://") }
    guard components.user == nil, components.password == nil else {
      throw BridgeError.badArgs("同步地址不能带用户名或密码")
    }
    guard let host = components.percentEncodedHost, isAllowedHost(host) else {
      throw BridgeError.badArgs("只能同步到同一局域网里的电脑（xxx.local 或内网 IP）")
    }
  }

  private static let localNamePattern = try! NSRegularExpression(
    pattern: "\\A([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+local\\z", options: .caseInsensitive)

  /// 主机白名单：localhost、*.local、内网 IPv4
  static func isAllowedHost(_ host: String) -> Bool {
    if host.lowercased() == "localhost" || matches(localNamePattern, host) { return true }
    guard let ip = ipv4Octets(host) else { return false }
    switch (ip[0], ip[1]) {
    case (10, _), (127, _), (192, 168), (169, 254), (172, 16...31), (100, 64...127): return true
    default: return false
    }
  }

  /// 只认标准的四段十进制。十六进制、省略段、前导 0（会被当成八进制）的写法各处解析不一致，一律拒绝
  private static func ipv4Octets(_ host: String) -> [Int]? {
    let parts = host.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 4 else { return nil }
    let octets = parts.compactMap { part -> Int? in
      guard (1...3).contains(part.count), part.allSatisfy({ $0.isASCII && $0.isNumber }),
        part.count == 1 || part.first != "0", let value = Int(part), value <= 255
      else { return nil }
      return value
    }
    return octets.count == 4 ? octets : nil
  }

  private static func matches(_ pattern: NSRegularExpression, _ text: String) -> Bool {
    pattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
  }
}

/// 一次请求的收发过程：累计响应并限制大小，检查重定向，把系统错误翻译成桥错误码。
/// 所有方法都在 SyncBridge 的串行队列上执行；`finish` 恰好调用一次
final class SyncExchange: NSObject, URLSessionDataDelegate {
  struct Response {
    let status: Int
    let body: String
    let bytes: Int
  }

  static let timeoutError = BridgeError(
    code: BridgeErrorCode.timeout, message: "电脑没有响应。可能是地址不对，也可能是电脑睡眠了，或和手机不在同一个 Wi-Fi")
  private static let deniedError = BridgeError(
    code: BridgeErrorCode.denied,
    message: "没有本地网络权限：刚弹出询问的话，点「允许」后重试；否则到 设置 → 隐私与安全性 → 本地网络 里打开本 App")

  private let maxResponseBytes: Int
  private var finish: ((Result<Response, BridgeError>) -> Void)?
  private var body = Data()
  /// 主动取消的原因；取消后 URLSession 只会报 cancelled
  private var abortReason: BridgeError?

  init(maxResponseBytes: Int, finish: @escaping (Result<Response, BridgeError>) -> Void) {
    self.maxResponseBytes = maxResponseBytes
    self.finish = finish
  }

  func abort(_ task: URLSessionTask, with reason: BridgeError) {
    guard finish != nil, abortReason == nil else { return }
    abortReason = reason
    task.cancel()
  }

  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    do {
      guard let url = request.url else { throw BridgeError.badArgs("重定向地址不正确") }
      try SyncBridge.validateTarget(url)
      var next = request
      // 换了主机或端口就不再带登录令牌
      if url.host != response.url?.host || url.port != response.url?.port {
        next.setValue(nil, forHTTPHeaderField: "Authorization")
      }
      completionHandler(next)
    } catch {
      completionHandler(nil)
      abort(task, with: .badArgs("电脑返回的重定向指向局域网之外的地址，已拒绝"))
    }
  }

  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    if response.expectedContentLength > Int64(maxResponseBytes) {
      abort(dataTask, with: tooLargeError)
      completionHandler(.cancel)
    } else {
      completionHandler(.allow)
    }
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard abortReason == nil else { return }
    // 没有 Content-Length 或响应经过压缩时，只能边收边数
    guard body.count + data.count <= maxResponseBytes else {
      body = Data()
      abort(dataTask, with: tooLargeError)
      return
    }
    body.append(data)
  }

  func urlSession(
    _ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?
  ) {
    guard let finish else { return }
    self.finish = nil
    finish(outcome(task, error))
  }

  private var tooLargeError: BridgeError {
    .io("电脑返回的数据过大，上限 \(maxResponseBytes) 字节")
  }

  private func outcome(_ task: URLSessionTask, _ error: Error?) -> Result<Response, BridgeError> {
    if let abortReason { return .failure(abortReason) }
    if let error { return .failure(Self.bridgeError(from: error)) }
    guard let status = (task.response as? HTTPURLResponse)?.statusCode else {
      return .failure(.io("电脑返回的不是 HTTP 响应"))
    }
    guard let text = String(data: body, encoding: .utf8) else {
      return .failure(.io("电脑返回的内容不是 UTF-8 文本"))
    }
    return .success(Response(status: status, body: text, bytes: body.count))
  }

  static func bridgeError(from error: Error) -> BridgeError {
    let error = error as NSError
    if isLocalNetworkDenied(error) { return deniedError }
    guard error.domain == NSURLErrorDomain else {
      return .io("同步请求失败（\(error.domain) \(error.code)）")
    }
    switch error.code {
    case NSURLErrorTimedOut:
      return timeoutError
    case NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed, NSURLErrorCannotConnectToHost,
      NSURLErrorNetworkConnectionLost, NSURLErrorNotConnectedToInternet,
      NSURLErrorInternationalRoamingOff, NSURLErrorDataNotAllowed, NSURLErrorCallIsActive:
      return BridgeError(
        code: BridgeErrorCode.offline,
        message: "连不上电脑，请确认电脑上的学习库已启动、和手机在同一 Wi-Fi（\(error.code)）")
    default:
      return .io("同步请求失败（\(error.code)）")
    }
  }

  /// 用户拒绝本地网络权限时没有专门的错误码，只能从附带信息里认：
  /// - 按 IP 访问：-1009，附带的网络路径描述里有 “Local network prohibited”；
  /// - 按 .local 名字访问：域名解析返回 kDNSServiceErr_PolicyDenied（-65570）。
  /// 认不出来时按连不上处理
  private static func isLocalNetworkDenied(_ error: NSError) -> Bool {
    if (error.userInfo["_kCFStreamErrorCodeKey"] as? NSNumber)?.intValue == -65570 { return true }
    if let path = error.userInfo["_NSURLErrorNWPathKey"],
      String(describing: path).localizedCaseInsensitiveContains("local network prohibited")
    {
      return true
    }
    guard let underlying = error.userInfo[NSUnderlyingErrorKey] as? NSError else { return false }
    return isLocalNetworkDenied(underlying)
  }
}
