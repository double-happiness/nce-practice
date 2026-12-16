import Foundation
import UniformTypeIdentifiers
import WebKit

/// app://localhost/<path> → bundle 内 www/<path>
/// - 支持 Range（206 + Content-Range / Accept-Ranges / Content-Length），<audio> 播放与拖动依赖它
/// - /api/* 在原生侧拦截并回显请求（验证以后可在原生实现 API，或交给 JS 层）
/// 线程约定：start/stop 由 WebKit 在主线程调用；文件 I/O 在后台队列；
/// 对 urlSchemeTask 的所有回调都切回主线程，并先检查任务是否已被 stop（已 stop 再回调会抛 ObjC 异常导致崩溃）。
final class AppSchemeHandler: NSObject, WKURLSchemeHandler {
  static let scheme = "app"

  private let rootURL: URL
  private let ioQueue = DispatchQueue(
    label: "app-scheme-io", qos: .userInitiated, attributes: .concurrent)
  private let chunkSize = 256 * 1024
  /// 仅在主线程读写
  private var activeTasks = Set<ObjectIdentifier>()
  /// 请求日志（主线程读写），页面通过 spikeReply 查询
  private(set) var requestLog: [[String: Any]] = []
  /// true 时 /api/* 统一返回 501（冒烟真实前端用）
  var apiNotImplemented = false

  init(rootURL: URL) {
    self.rootURL = rootURL.standardizedFileURL
  }

  // MARK: - WKURLSchemeHandler

  func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
    let taskID = ObjectIdentifier(urlSchemeTask)
    activeTasks.insert(taskID)
    let request = urlSchemeTask.request
    guard let url = request.url else {
      urlSchemeTask.didFailWithError(URLError(.badURL))
      activeTasks.remove(taskID)
      return
    }
    // 注意：Swift URL.path 会去掉结尾的 "/"，且已做百分号解码
    let path = url.path.isEmpty ? "/" : url.path
    if path.hasPrefix("/api/") {
      handleAPI(request: request, url: url, path: path, task: urlSchemeTask, taskID: taskID)
    } else {
      ioQueue.async { [weak self] in
        self?.serveFile(request: request, url: url, path: path, task: urlSchemeTask, taskID: taskID)
      }
    }
  }

  func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
    activeTasks.remove(ObjectIdentifier(urlSchemeTask))
    log(["event": "stop", "url": urlSchemeTask.request.url?.absoluteString ?? ""])
  }

  // MARK: - 静态文件

  private enum RangeResult {
    case none
    case satisfiable(start: Int64, end: Int64)
    case unsatisfiable
  }

  /// 解析单段 Range：bytes=a-b / bytes=a- / bytes=-n；多段或无法解析时按无 Range 处理（返回 200 全量，RFC 允许）
  private static func parseRange(_ header: String?, fileSize: Int64) -> RangeResult {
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
      guard let suffix = Int64(endText), suffix > 0 else { return .unsatisfiable }
      if fileSize == 0 { return .unsatisfiable }
      return .satisfiable(start: max(0, fileSize - suffix), end: fileSize - 1)
    }
    guard let start = Int64(startText), start >= 0 else { return .none }
    if start >= fileSize { return .unsatisfiable }
    var end = fileSize - 1
    if !endText.isEmpty {
      guard let parsedEnd = Int64(endText), parsedEnd >= start else { return .none }
      end = min(parsedEnd, fileSize - 1)
    }
    return .satisfiable(start: start, end: end)
  }

  private static func mimeType(for fileURL: URL) -> String {
    let ext = fileURL.pathExtension.lowercased()
    // 显式表优先：保证 html/js/json/mp3 等关键类型稳定，不依赖系统 UTI 数据库
    let table: [String: String] = [
      "html": "text/html; charset=utf-8", "htm": "text/html; charset=utf-8",
      "js": "text/javascript; charset=utf-8", "mjs": "text/javascript; charset=utf-8",
      "css": "text/css; charset=utf-8", "json": "application/json; charset=utf-8",
      "webmanifest": "application/manifest+json", "svg": "image/svg+xml",
      "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "webp": "image/webp",
      "ico": "image/x-icon", "mp3": "audio/mpeg", "m4a": "audio/mp4", "wav": "audio/wav",
      "txt": "text/plain; charset=utf-8", "wasm": "application/wasm",
      "woff2": "font/woff2", "woff": "font/woff",
    ]
    if let known = table[ext] { return known }
    if let type = UTType(filenameExtension: ext), let mime = type.preferredMIMEType { return mime }
    return "application/octet-stream"
  }

  /// 把 URL 路径映射到 www/ 下的文件，拒绝 .. 逃逸
  private func resolveFile(path: String) -> URL? {
    var relative = path
    if relative.hasSuffix("/") || relative.isEmpty { relative += "index.html" }
    let candidate = rootURL.appendingPathComponent(relative).standardizedFileURL
    guard candidate.path.hasPrefix(rootURL.path + "/") else { return nil }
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

  private func serveFile(
    request: URLRequest, url: URL, path: String, task: WKURLSchemeTask, taskID: ObjectIdentifier
  ) {
    let method = request.httpMethod ?? "GET"
    let rangeHeader = request.value(forHTTPHeaderField: "Range")
    guard let fileURL = resolveFile(path: path) else {
      respondJSON(
        task: task, taskID: taskID, url: url, status: 404,
        object: ["error": "not found", "path": path],
        logInfo: ["method": method, "path": path, "range": rangeHeader ?? ""])
      return
    }
    let fileSize: Int64
    do {
      let attributes = try FileManager.default.attributesOfItem(atPath: fileURL.path)
      fileSize = (attributes[.size] as? NSNumber)?.int64Value ?? 0
    } catch {
      fail(task: task, taskID: taskID, error: error, logInfo: ["method": method, "path": path])
      return
    }

    let mime = Self.mimeType(for: fileURL)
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
      sendResponse(
        task: task, taskID: taskID, url: url, status: 416, headers: headers, body: Data(),
        logInfo: ["method": method, "path": path, "range": rangeHeader ?? "", "status": 416])
      return
    }
    let length = max(0, end - start + 1)
    headers["Content-Length"] = String(length)
    let logInfo: [String: Any] = [
      "method": method, "path": path, "range": rangeHeader ?? "", "status": status,
      "bytes": length, "fileSize": fileSize, "contentType": mime,
    ]

    guard
      let response = HTTPURLResponse(
        url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)
    else {
      fail(task: task, taskID: taskID, error: URLError(.cannotParseResponse), logInfo: logInfo)
      return
    }
    // 先发响应头
    guard onMain(taskID, { task.didReceive(response) }) else { return }
    if method == "HEAD" || length == 0 {
      onMain(taskID, { task.didFinish(); self.activeTasks.remove(taskID) })
      DispatchQueue.main.async { self.log(logInfo) }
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
        guard onMain(taskID, { task.didReceive(chunk) }) else { return }
      }
      onMain(taskID, { task.didFinish(); self.activeTasks.remove(taskID) })
      DispatchQueue.main.async { self.log(logInfo) }
    } catch {
      fail(task: task, taskID: taskID, error: error, logInfo: logInfo)
    }
  }

  // MARK: - /api/* 拦截

  private func handleAPI(
    request: URLRequest, url: URL, path: String, task: WKURLSchemeTask, taskID: ObjectIdentifier
  ) {
    let method = request.httpMethod ?? "GET"
    if apiNotImplemented {
      respondJSON(
        task: task, taskID: taskID, url: url, status: 501,
        object: ["error": "not implemented in spike", "path": path],
        logInfo: ["method": method, "path": path, "api": "501"])
      return
    }
    // 请求体：httpBody 或 httpBodyStream（fetch POST 走哪条取决于 WebKit 版本，两条都试）
    var bodyData = request.httpBody
    var bodySource = bodyData == nil ? "none" : "httpBody"
    if bodyData == nil, let stream = request.httpBodyStream {
      bodyData = Self.readAll(stream)
      bodySource = "httpBodyStream"
    }
    let bodyText = bodyData.flatMap { String(data: $0, encoding: .utf8) } ?? ""
    let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
    var query: [String: String] = [:]
    components?.queryItems?.forEach { query[$0.name] = $0.value ?? "" }
    let object: [String: Any] = [
      "intercepted": true,
      "method": method,
      "path": path,
      "query": query,
      "contentType": request.value(forHTTPHeaderField: "Content-Type") ?? "",
      "bodySource": bodySource,
      "bodyLength": bodyData?.count ?? 0,
      "body": bodyText,
      "allHeaders": request.allHTTPHeaderFields ?? [:],
    ]
    respondJSON(
      task: task, taskID: taskID, url: url, status: 200, object: object,
      logInfo: [
        "method": method, "path": path, "bodySource": bodySource,
        "bodyLength": bodyData?.count ?? 0,
      ])
  }

  private static func readAll(_ stream: InputStream) -> Data {
    var data = Data()
    stream.open()
    defer { stream.close() }
    var buffer = [UInt8](repeating: 0, count: 16 * 1024)
    while stream.hasBytesAvailable {
      let count = stream.read(&buffer, maxLength: buffer.count)
      if count <= 0 { break }
      data.append(buffer, count: count)
    }
    return data
  }

  // MARK: - 回调工具

  private func respondJSON(
    task: WKURLSchemeTask, taskID: ObjectIdentifier, url: URL, status: Int, object: [String: Any],
    logInfo: [String: Any]
  ) {
    let body =
      (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]))
      ?? Data("{}".utf8)
    let headers = [
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(body.count),
      "Cache-Control": "no-store",
    ]
    var info = logInfo
    info["status"] = status
    sendResponse(
      task: task, taskID: taskID, url: url, status: status, headers: headers, body: body,
      logInfo: info)
  }

  private func sendResponse(
    task: WKURLSchemeTask, taskID: ObjectIdentifier, url: URL, status: Int,
    headers: [String: String], body: Data, logInfo: [String: Any]
  ) {
    let work = {
      guard self.activeTasks.contains(taskID) else { return }
      guard
        let response = HTTPURLResponse(
          url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)
      else {
        task.didFailWithError(URLError(.cannotParseResponse))
        self.activeTasks.remove(taskID)
        return
      }
      task.didReceive(response)
      if !body.isEmpty { task.didReceive(body) }
      task.didFinish()
      self.activeTasks.remove(taskID)
      self.log(logInfo)
    }
    if Thread.isMainThread { work() } else { DispatchQueue.main.async(execute: work) }
  }

  private func fail(
    task: WKURLSchemeTask, taskID: ObjectIdentifier, error: Error, logInfo: [String: Any]
  ) {
    DispatchQueue.main.async {
      guard self.activeTasks.contains(taskID) else { return }
      task.didFailWithError(error)
      self.activeTasks.remove(taskID)
      var info = logInfo
      info["error"] = String(describing: error)
      self.log(info)
    }
  }

  /// 在主线程执行对 task 的回调；任务已被 stop 返回 false（调用方应停止发送）
  @discardableResult
  private func onMain(_ taskID: ObjectIdentifier, _ body: @escaping () -> Void) -> Bool {
    var stillActive = false
    DispatchQueue.main.sync {
      stillActive = self.activeTasks.contains(taskID)
      if stillActive { body() }
    }
    return stillActive
  }

  /// 主线程调用
  private func log(_ info: [String: Any]) {
    var entry = info
    entry["t"] = Date().timeIntervalSince1970
    requestLog.append(entry)
    let line =
      (try? JSONSerialization.data(withJSONObject: entry, options: [.sortedKeys]))
      .flatMap { String(data: $0, encoding: .utf8) } ?? "\(entry)"
    SpikeLog.shared.append(line + "\n", to: "handler-log.jsonl")
  }
}
