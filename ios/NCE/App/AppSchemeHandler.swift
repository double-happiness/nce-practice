import Foundation
import UniformTypeIdentifiers
import WebKit

// MARK: - /__native/* 路由接口（给 StorageBridge 等原生模块注册，§3.4）

struct NativeRouteRequest {
  let method: String
  /// 已做百分号解码的路径，例如 /__native/fs/pack
  let path: String
  let query: [String: String]
  let headers: [String: String]
}

struct NativeRouteResponse {
  var status: Int
  var headers: [String: String]
  var body: Data

  static func json(status: Int, _ object: [String: Any], headers extra: [String: String] = [:])
    -> NativeRouteResponse
  {
    let body =
      (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]))
      ?? Data("{}".utf8)
    var headers = [
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    ]
    headers.merge(extra) { _, new in new }
    return NativeRouteResponse(status: status, headers: headers, body: body)
  }
}

/// 路由处理函数：在主线程被调用；`respond` 可以在任意线程调用，且只调用一次。
/// 超过路由的 timeout 还没 respond 时 scheme handler 回 504，之后的 respond 被忽略
typealias NativeRouteHandler = (
  _ request: NativeRouteRequest, _ respond: @escaping (NativeRouteResponse) -> Void
) -> Void

struct NativeRoute {
  /// handler 默认的回复时限（秒）
  static let defaultTimeout: TimeInterval = 30

  /// 完整路径，必须以 /__native/ 开头，精确匹配
  let path: String
  /// handler 到点还没 respond 时回 504 JSON `{ error }`
  let timeout: TimeInterval
  let handler: NativeRouteHandler

  init(
    path: String, timeout: TimeInterval = NativeRoute.defaultTimeout,
    handler: @escaping NativeRouteHandler
  ) {
    self.path = path
    self.timeout = timeout
    self.handler = handler
  }
}

// MARK: - scheme handler

/// app://localhost 的资源提供者（§3.4 的 URL 映射）：
/// - `/<path>` → Bundle/public/<path>（`/` → index.html）
/// - `/__app/<path>` → Bundle/app/<path>（stage 输出）
/// - `/__native/<path>` → 原生模块注册的路由
/// - `/api/*` → 501 JSON 兜底并记日志（正常情况下 fetch 已在页面里被拦截）
///
/// 静态文件支持单段 Range（206 / 416），按 256 KB 分块读，内存占用不随文件大小增长。
/// 线程约定（移植自 spike）：start/stop 由 WebKit 在主线程调用；文件 I/O 在后台队列；
/// 对 urlSchemeTask 的所有回调都切回主线程，并先检查任务是否已被 stop（已 stop 再回调会抛 ObjC 异常导致崩溃）。
final class AppSchemeHandler: NSObject, WKURLSchemeHandler {
  private static let logCategory = "scheme"

  private let publicRoot: URL
  private let appRoot: URL?
  private let ioQueue = DispatchQueue(
    label: "nce.scheme-io", qos: .userInitiated, attributes: .concurrent)
  private let chunkSize = 256 * 1024
  /// 仅在主线程读写
  private var activeTasks = Set<ObjectIdentifier>()
  /// 仅在主线程读写
  private var nativeRoutes: [String: NativeRoute] = [:]

  init(publicRoot: URL, appRoot: URL?) {
    self.publicRoot = publicRoot.standardizedFileURL
    self.appRoot = appRoot?.standardizedFileURL
  }

  /// 注册 /__native/* 路由；同一路径重复注册时后者覆盖前者并记警告。主线程调用。
  func registerNativeRoute(_ route: NativeRoute) {
    precondition(route.path.hasPrefix("/__native/"), "原生路由必须以 /__native/ 开头：\(route.path)")
    if nativeRoutes[route.path] != nil {
      AppLog.shared.warn(Self.logCategory, "原生路由重复注册，后者覆盖：\(route.path)")
    }
    nativeRoutes[route.path] = route
  }

  // MARK: - WKURLSchemeHandler

  func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
    let taskID = ObjectIdentifier(urlSchemeTask)
    activeTasks.insert(taskID)
    let request = urlSchemeTask.request
    let method = (request.httpMethod ?? "GET").uppercased()
    guard let url = request.url, url.host == AppConfig.host else {
      urlSchemeTask.didFailWithError(URLError(.badURL))
      activeTasks.remove(taskID)
      AppLog.shared.warn(
        Self.logCategory, "拒绝非 localhost 请求：\(request.url?.absoluteString ?? "nil")")
      return
    }
    // 注意：Swift URL.path 会去掉结尾的 "/"，且已做百分号解码
    let path = url.path.isEmpty ? "/" : url.path
    let task = TaskRef(task: urlSchemeTask, id: taskID, url: url, method: method, path: path)

    if path == "/api" || path.hasPrefix("/api/") {
      respondJSON(
        task, status: 501, object: ["error": "App 本地接口未拦截：\(method) \(path)"], level: .error)
      return
    }
    if path.hasPrefix("/__native/") {
      handleNative(task, request: request, url: url)
      return
    }
    guard method == "GET" || method == "HEAD" else {
      respondJSON(task, status: 405, object: ["error": "不支持的请求方法：\(method) \(path)"], level: .warn)
      return
    }

    let root: URL?
    let relativePath: String
    if path == "/__app" || path.hasPrefix("/__app/") {
      root = appRoot
      relativePath = String(path.dropFirst("/__app".count))
    } else {
      root = publicRoot
      relativePath = path
    }
    guard let root else {
      respondJSON(
        task, status: 404, object: ["error": "Bundle 里没有 app/（先运行 npm run ios:stage）：\(path)"],
        level: .warn)
      return
    }
    let rangeHeader = request.value(forHTTPHeaderField: "Range")
    ioQueue.async { [weak self] in
      self?.serveFile(task, root: root, relativePath: relativePath, rangeHeader: rangeHeader)
    }
  }

  func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
    activeTasks.remove(ObjectIdentifier(urlSchemeTask))
    AppLog.shared.debug(
      Self.logCategory, "请求被取消 \(urlSchemeTask.request.url?.path ?? "")")
  }

  // MARK: - 静态文件

  enum RangeResult: Equatable {
    case none
    case satisfiable(start: Int64, end: Int64)
    case unsatisfiable
  }

  /// 解析单段 Range（RFC 7233）：bytes=a-b / bytes=a- / bytes=-n。
  /// - 语法非法（不认识的单位、数字位置不是纯数字、缺数字、last < first）→ `.none`：忽略 Range，返回 200 全量（§2.1、§3.1）
  /// - 多段 → `.none`（RFC 允许服务器忽略 Range）
  /// - 语法合法但无法满足（first ≥ 文件长度、bytes=-0、空文件）→ `.unsatisfiable`：416
  static func parseRange(_ header: String?, fileSize: Int64) -> RangeResult {
    guard let header = header?.trimmingCharacters(in: .whitespaces),
      header.lowercased().hasPrefix("bytes="), !header.contains(",")
    else { return .none }
    let spec = header.dropFirst("bytes=".count)
    let parts = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
    guard parts.count == 2 else { return .none }
    let startText = parts[0].trimmingCharacters(in: .whitespaces)
    let endText = parts[1].trimmingCharacters(in: .whitespaces)
    if startText.isEmpty {
      // 后缀范围：最后 n 字节
      guard let suffix = parseDigits(endText) else { return .none }
      if suffix == 0 || fileSize == 0 { return .unsatisfiable }
      return .satisfiable(start: max(0, fileSize - suffix), end: fileSize - 1)
    }
    guard let start = parseDigits(startText) else { return .none }
    var end = fileSize - 1
    if !endText.isEmpty {
      guard let parsedEnd = parseDigits(endText), parsedEnd >= start else { return .none }
      end = min(parsedEnd, fileSize - 1)
    }
    if start >= fileSize { return .unsatisfiable }
    return .satisfiable(start: start, end: end)
  }

  /// RFC 的 1*DIGIT：只认 ASCII 数字（Int64("+5") 这类写法不算）；超出 Int64 时取 Int64.max（语法仍合法）
  static func parseDigits(_ text: String) -> Int64? {
    guard !text.isEmpty, text.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else { return nil }
    return Int64(text) ?? Int64.max
  }

  static func mimeType(forExtension rawExtension: String) -> String {
    let ext = rawExtension.lowercased()
    // 显式表优先：保证 html/js/json/mp3 等关键类型稳定，不依赖系统 UTI 数据库
    let table: [String: String] = [
      "html": "text/html; charset=utf-8", "htm": "text/html; charset=utf-8",
      "js": "text/javascript; charset=utf-8", "mjs": "text/javascript; charset=utf-8",
      "css": "text/css; charset=utf-8", "json": "application/json; charset=utf-8",
      "webmanifest": "application/manifest+json", "svg": "image/svg+xml",
      "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "webp": "image/webp",
      "ico": "image/x-icon", "mp3": "audio/mpeg", "m4a": "audio/mp4", "wav": "audio/wav",
      "txt": "text/plain; charset=utf-8", "wasm": "application/wasm",
      "woff2": "font/woff2", "woff": "font/woff", "pack": "application/octet-stream",
    ]
    if let known = table[ext] { return known }
    if let type = UTType(filenameExtension: ext), let mime = type.preferredMIMEType { return mime }
    return "application/octet-stream"
  }

  /// 把 URL 路径映射到 root 下的文件；拒绝 `..` 逃逸、NUL 字符，目录取其中的 index.html
  static func resolveFile(root: URL, relativePath: String) -> URL? {
    guard !relativePath.contains("\0") else { return nil }
    var relative = relativePath
    if relative.isEmpty || relative.hasSuffix("/") { relative += "index.html" }
    let candidate = root.appendingPathComponent(relative).standardizedFileURL
    guard candidate.path.hasPrefix(root.path + "/") else { return nil }
    var isDirectory: ObjCBool = false
    guard FileManager.default.fileExists(atPath: candidate.path, isDirectory: &isDirectory) else {
      return nil
    }
    if isDirectory.boolValue {
      let index = candidate.appendingPathComponent("index.html")
      return FileManager.default.fileExists(atPath: index.path) ? index : nil
    }
    return candidate
  }

  /// 在 ioQueue 上执行
  private func serveFile(_ task: TaskRef, root: URL, relativePath: String, rangeHeader: String?) {
    guard let fileURL = Self.resolveFile(root: root, relativePath: relativePath) else {
      respondJSON(task, status: 404, object: ["error": "文件不存在：\(task.path)"], level: .warn)
      return
    }
    let fileSize: Int64
    do {
      let attributes = try FileManager.default.attributesOfItem(atPath: fileURL.path)
      fileSize = (attributes[.size] as? NSNumber)?.int64Value ?? 0
    } catch {
      fail(task, error: error)
      return
    }

    let mime = Self.mimeType(forExtension: fileURL.pathExtension)
    var headers: [String: String] = [
      "Content-Type": mime,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
    ]
    let status: Int
    let start: Int64
    let end: Int64
    switch Self.parseRange(rangeHeader, fileSize: fileSize) {
    case .none:
      status = 200
      start = 0
      end = fileSize - 1
    case .satisfiable(let rangeStart, let rangeEnd):
      status = 206
      start = rangeStart
      end = rangeEnd
      headers["Content-Range"] = "bytes \(rangeStart)-\(rangeEnd)/\(fileSize)"
    case .unsatisfiable:
      headers["Content-Range"] = "bytes */\(fileSize)"
      headers["Content-Length"] = "0"
      send(task, status: 416, headers: headers, body: Data(), level: .warn, note: rangeHeader)
      return
    }
    let length = max(0, end - start + 1)
    headers["Content-Length"] = String(length)
    let note = rangeHeader.map { "\($0) → \(length)B" }

    guard
      let response = HTTPURLResponse(
        url: task.url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)
    else {
      fail(task, error: URLError(.cannotParseResponse))
      return
    }
    // 先发响应头
    guard onMain(task.id, { task.task.didReceive(response) }) else { return }
    if task.method == "HEAD" || length == 0 {
      finish(task, status: status, level: .debug, note: note)
      return
    }

    // 分块读，避免一次把大文件读进内存；每块同步切主线程发送，天然背压
    do {
      let handle = try FileHandle(forReadingFrom: fileURL)
      defer { try? handle.close() }
      try handle.seek(toOffset: UInt64(start))
      var remaining = length
      while remaining > 0 {
        let toRead = Int(min(Int64(chunkSize), remaining))
        guard let chunk = try handle.read(upToCount: toRead), !chunk.isEmpty else { break }
        remaining -= Int64(chunk.count)
        guard onMain(task.id, { task.task.didReceive(chunk) }) else { return }
      }
      if remaining > 0 {
        // 文件在读的过程中变短（理论上 Bundle 不会发生）：按失败处理，避免页面拿到截断的数据
        fail(task, error: URLError(.cannotDecodeContentData))
        return
      }
      finish(task, status: status, level: .debug, note: note)
    } catch {
      fail(task, error: error)
    }
  }

  // MARK: - /__native/*

  /// 交给注册的路由处理，并挂超时：到点还没 respond 回 504。
  /// 每个 task 恰好 finish 一次：responded 标记挡住超时后 / 重复的 respond，send 里的 activeTasks 检查挡住已 stop 的任务
  private func handleNative(_ task: TaskRef, request: URLRequest, url: URL) {
    guard let route = nativeRoutes[task.path] else {
      respondJSON(task, status: 404, object: ["error": "原生路由不存在：\(task.path)"], level: .warn)
      return
    }
    var query: [String: String] = [:]
    URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.forEach {
      query[$0.name] = $0.value ?? ""
    }
    let routeRequest = NativeRouteRequest(
      method: task.method, path: task.path, query: query,
      headers: request.allHTTPHeaderFields ?? [:])
    // 以下两个标记只在主线程读写
    var responded = false
    var timedOut = false
    let limit = String(format: "%g", route.timeout)
    let timeoutWork = DispatchWorkItem { [weak self] in
      guard let self, !responded else { return }
      responded = true
      timedOut = true
      guard self.activeTasks.contains(task.id) else { return }  // 页面已取消请求
      AppLog.shared.error(Self.logCategory, "原生路由 \(limit) 秒没有回复，已回 504：\(task.path)")
      self.respondJSON(
        task, status: 504,
        object: ["error": "原生路由超时：\(task.method) \(task.path) \(limit) 秒内没有返回"], level: .error)
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + route.timeout, execute: timeoutWork)
    route.handler(routeRequest) { [weak self] response in
      DispatchQueue.main.async {
        guard let self else { return }
        if responded {
          if timedOut {
            AppLog.shared.warn(Self.logCategory, "原生路由超时后才回复，已忽略：\(task.path)")
          } else {
            AppLog.shared.error(Self.logCategory, "原生路由重复回复，已忽略：\(task.path)")
          }
          return
        }
        responded = true
        timeoutWork.cancel()
        var headers = response.headers
        headers["Content-Length"] = String(response.body.count)
        let level: LogLevel =
          response.status >= 500 ? .error : (response.status >= 400 ? .warn : .debug)
        self.send(
          task, status: response.status, headers: headers, body: response.body, level: level)
      }
    }
  }

  // MARK: - 回调工具

  /// 一次请求的不可变信息，在线程间传递
  private struct TaskRef {
    let task: WKURLSchemeTask
    let id: ObjectIdentifier
    let url: URL
    let method: String
    let path: String
  }

  private func respondJSON(_ task: TaskRef, status: Int, object: [String: Any], level: LogLevel) {
    let response = NativeRouteResponse.json(status: status, object)
    var headers = response.headers
    headers["Content-Length"] = String(response.body.count)
    send(task, status: status, headers: headers, body: response.body, level: level)
  }

  /// 一次性发出响应头和响应体（JSON、416 等小响应）
  private func send(
    _ task: TaskRef, status: Int, headers: [String: String], body: Data, level: LogLevel,
    note: String? = nil
  ) {
    let work = {
      guard self.activeTasks.contains(task.id) else { return }
      guard
        let response = HTTPURLResponse(
          url: task.url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)
      else {
        task.task.didFailWithError(URLError(.cannotParseResponse))
        self.activeTasks.remove(task.id)
        return
      }
      task.task.didReceive(response)
      if !body.isEmpty && task.method != "HEAD" { task.task.didReceive(body) }
      task.task.didFinish()
      self.activeTasks.remove(task.id)
      self.logRequest(task, status: status, level: level, note: note)
    }
    if Thread.isMainThread { work() } else { DispatchQueue.main.async(execute: work) }
  }

  private func finish(_ task: TaskRef, status: Int, level: LogLevel, note: String?) {
    onMain(task.id) {
      task.task.didFinish()
      self.activeTasks.remove(task.id)
      self.logRequest(task, status: status, level: level, note: note)
    }
  }

  private func fail(_ task: TaskRef, error: Error) {
    DispatchQueue.main.async {
      guard self.activeTasks.contains(task.id) else { return }
      task.task.didFailWithError(error)
      self.activeTasks.remove(task.id)
      AppLog.shared.error(
        Self.logCategory, "\(task.method) \(task.path) 失败：\(String(describing: error))")
    }
  }

  /// 在主线程执行对 task 的回调；任务已被 stop 返回 false（调用方应停止发送）。只能在非主线程调用。
  @discardableResult
  private func onMain(_ taskID: ObjectIdentifier, _ body: @escaping () -> Void) -> Bool {
    var stillActive = false
    DispatchQueue.main.sync {
      stillActive = self.activeTasks.contains(taskID)
      if stillActive { body() }
    }
    return stillActive
  }

  private func logRequest(_ task: TaskRef, status: Int, level: LogLevel, note: String?) {
    var line = "\(task.method) \(task.path) → \(status)"
    if let note { line += "（\(note)）" }
    AppLog.shared.log(level, Self.logCategory, line)
  }
}
