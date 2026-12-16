import Foundation
import os

enum LogLevel: String {
  case debug, info, warn, error

  var rank: Int {
    switch self {
    case .debug: return 0
    case .info: return 1
    case .warn: return 2
    case .error: return 3
    }
  }

  /// 页面传来的级别字符串；无法识别时按 info 处理
  init(loose text: String?) {
    self = LogLevel(rawValue: (text ?? "").lowercased()) ?? .info
  }
}

/// App 日志：同时写 os_log（`log stream` 可见）和 Documents/Logs/app-YYYYMMDD.log（保留 7 天，§8.1）。
/// 文件写入在专用串行队列上执行，任意线程都可以调用 `log`。
/// 限幅：单条正文（message + ctx）最多 4000 字符；单日文件超过约 5 MB 后写一行「已达上限」，之后只写 os_log。
final class AppLog {
  static let shared = AppLog(directory: AppPaths.logs)

  static let defaultMaxLineLength = 4000
  static let defaultMaxFileBytes = 5 * 1024 * 1024
  /// 单日文件写满时追加的最后一行（也用来识别重启前已写满的文件）
  static let capNotice = "单日日志已达上限，之后的日志只写 os_log（log stream 可见）"
  private static let keepDays = 7

  /// 日志文件目录
  let directory: URL
  /// 单条正文上限（字符），防止页面刷屏把一行撑得很大
  let maxLineLength: Int
  /// 单日文件上限（字节）
  let maxFileBytes: UInt64

  #if DEBUG
    /// Debug 构建把 debug 级（如每个静态资源请求）也写进文件，方便排查
    private let fileMinLevel: LogLevel = .debug
  #else
    private let fileMinLevel: LogLevel = .info
  #endif

  private let subsystem = Bundle.main.bundleIdentifier ?? "nce"
  private let queue = DispatchQueue(label: "nce.applog", qos: .utility)
  // 以下只在 queue 上读写
  private var handle: FileHandle?
  private var handleDay: String?
  /// 当前文件已写的字节数
  private var handleBytes: UInt64 = 0
  /// 已写满的那一天：同一天不再写文件
  private var cappedDay: String?

  private let timestampFormatter: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    formatter.timeZone = .current
    return formatter
  }()

  private let dayFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = .current
    formatter.dateFormat = "yyyyMMdd"
    return formatter
  }()

  init(
    directory: URL, maxLineLength: Int = AppLog.defaultMaxLineLength,
    maxFileBytes: Int = AppLog.defaultMaxFileBytes
  ) {
    self.directory = directory
    self.maxLineLength = maxLineLength
    self.maxFileBytes = UInt64(maxFileBytes)
  }

  // MARK: - 写日志

  func debug(_ category: String, _ message: String, ctx: [String: Any]? = nil) {
    log(.debug, category, message, ctx: ctx)
  }

  func info(_ category: String, _ message: String, ctx: [String: Any]? = nil) {
    log(.info, category, message, ctx: ctx)
  }

  func warn(_ category: String, _ message: String, ctx: [String: Any]? = nil) {
    log(.warn, category, message, ctx: ctx)
  }

  func error(_ category: String, _ message: String, ctx: [String: Any]? = nil) {
    log(.error, category, message, ctx: ctx)
  }

  func log(_ level: LogLevel, _ category: String, _ message: String, ctx: [String: Any]? = nil) {
    let text = Self.composeText(message, ctx: ctx, maxLength: maxLineLength)

    let logger = Logger(subsystem: subsystem, category: category)
    switch level {
    case .debug: logger.debug("\(text, privacy: .public)")
    case .info: logger.info("\(text, privacy: .public)")
    case .warn: logger.warning("\(text, privacy: .public)")
    case .error: logger.error("\(text, privacy: .public)")
    }

    guard level.rank >= fileMinLevel.rank else { return }
    let now = Date()
    queue.async {
      let stamp = self.timestampFormatter.string(from: now)
      let line = "\(stamp) [\(level.rawValue.uppercased())] [\(category)] \(text)\n"
      self.append(line, day: self.dayFormatter.string(from: now), stamp: stamp)
    }
  }

  /// 拼出一条日志的正文（message + 空格 + ctx 的 JSON），整体超过 maxLength 个字符时截断。
  /// message 本身已超长时不再序列化 ctx（反正会被截掉）
  static func composeText(_ message: String, ctx: [String: Any]?, maxLength: Int) -> String {
    var text = message
    if let ctx, !ctx.isEmpty, text.count < maxLength {
      text += " " + jsonText(ctx)
    }
    let length = text.count
    guard length > maxLength else { return text }
    return String(text.prefix(maxLength)) + "…（已截断，原长 \(length) 字符）"
  }

  // MARK: - 文件

  /// 等待已排队的写入完成后在主线程回调（导出日志前调用）
  func flush(_ completion: @escaping () -> Void) {
    queue.async {
      try? self.handle?.synchronize()
      DispatchQueue.main.async(execute: completion)
    }
  }

  /// 现有日志文件，按日期升序
  func logFiles() -> [URL] {
    let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
    return names.filter { $0.hasPrefix("app-") && $0.hasSuffix(".log") }.sorted()
      .map { directory.appendingPathComponent($0) }
  }

  /// 删除 7 天前的日志（启动时调用一次）
  func purgeOldFiles() {
    queue.async {
      let cutoff =
        Calendar.current.date(byAdding: .day, value: -Self.keepDays, to: Date()) ?? Date()
      let cutoffName = "app-\(self.dayFormatter.string(from: cutoff)).log"
      for url in self.logFiles() where url.lastPathComponent < cutoffName {
        do {
          try FileManager.default.removeItem(at: url)
        } catch {
          Logger(subsystem: self.subsystem, category: "log").error(
            "删除旧日志失败 \(url.lastPathComponent, privacy: .public): \(String(describing: error), privacy: .public)"
          )
        }
      }
    }
  }

  /// 只在 queue 上调用
  private func append(_ line: String, day: String, stamp: String) {
    if cappedDay == day { return }
    do {
      if handleDay != day || handle == nil {
        try openFile(day: day)
        if cappedDay == day { return }
      }
      let data = Data(line.utf8)
      if handleBytes + UInt64(data.count) > maxFileBytes {
        // 写满：追加一行提示后停写文件，当天之后的日志只进 os_log
        try handle?.write(contentsOf: Data("\(stamp) [WARN] [log] \(Self.capNotice)\n".utf8))
        try handle?.close()
        handle = nil
        cappedDay = day
        Logger(subsystem: subsystem, category: "log").warning(
          "日志文件 app-\(day, privacy: .public).log 已达上限 \(self.maxFileBytes) 字节，之后只写 os_log")
        return
      }
      try handle?.write(contentsOf: data)
      handleBytes += UInt64(data.count)
    } catch {
      // 文件写失败时只能退回 os_log，不能再递归调用 log
      handle = nil
      Logger(subsystem: subsystem, category: "log").error(
        "写日志文件失败：\(String(describing: error), privacy: .public)")
    }
  }

  /// 打开（必要时创建）当天的日志文件；文件已写满（重启前达到上限）时只标记 cappedDay。只在 queue 上调用
  private func openFile(day: String) throws {
    try handle?.close()
    handle = nil
    handleDay = nil
    try AppPaths.ensureDirectory(directory)
    let url = directory.appendingPathComponent("app-\(day).log")
    if !FileManager.default.fileExists(atPath: url.path) {
      FileManager.default.createFile(atPath: url.path, contents: nil)
    }
    let newHandle = try FileHandle(forWritingTo: url)
    let size = try newHandle.seekToEnd()
    if size >= maxFileBytes || Self.endsWithCapNotice(url, size: size) {
      try newHandle.close()
      cappedDay = day
      return
    }
    handle = newHandle
    handleDay = day
    handleBytes = size
  }

  /// 文件末尾是否已经是「已达上限」那一行（上一次运行写满后，文件可能略小于上限）
  private static func endsWithCapNotice(_ url: URL, size: UInt64) -> Bool {
    guard size > 0, let reader = try? FileHandle(forReadingFrom: url) else { return false }
    defer { try? reader.close() }
    let tailLength: UInt64 = 512
    guard (try? reader.seek(toOffset: size > tailLength ? size - tailLength : 0)) != nil,
      let tail = try? reader.readToEnd()
    else { return false }
    return String(decoding: tail, as: UTF8.self).hasSuffix(capNotice + "\n")
  }

  static func jsonText(_ object: Any) -> String {
    guard JSONSerialization.isValidJSONObject(object),
      let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
      let text = String(data: data, encoding: .utf8)
    else { return String(describing: object) }
    return text
  }
}
