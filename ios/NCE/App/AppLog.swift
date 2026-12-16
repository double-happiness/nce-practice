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
final class AppLog {
  static let shared = AppLog()

  /// 单条消息上限，防止页面刷屏把日志文件撑大
  private static let maxMessageLength = 4000
  private static let keepDays = 7

  #if DEBUG
    /// Debug 构建把 debug 级（如每个静态资源请求）也写进文件，方便排查
    private let fileMinLevel: LogLevel = .debug
  #else
    private let fileMinLevel: LogLevel = .info
  #endif

  private let subsystem = Bundle.main.bundleIdentifier ?? "nce"
  private let queue = DispatchQueue(label: "nce.applog", qos: .utility)
  private var handle: FileHandle?
  private var handleDay: String?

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

  private init() {}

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
    var text = message
    if text.count > Self.maxMessageLength {
      text = String(text.prefix(Self.maxMessageLength)) + "…（已截断）"
    }
    if let ctx, !ctx.isEmpty {
      text += " " + Self.jsonText(ctx)
    }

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
      let line =
        "\(self.timestampFormatter.string(from: now)) [\(level.rawValue.uppercased())] [\(category)] \(text)\n"
      self.append(line, day: self.dayFormatter.string(from: now))
    }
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
    let names = (try? FileManager.default.contentsOfDirectory(atPath: AppPaths.logs.path)) ?? []
    return names.filter { $0.hasPrefix("app-") && $0.hasSuffix(".log") }.sorted()
      .map { AppPaths.logs.appendingPathComponent($0) }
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
  private func append(_ line: String, day: String) {
    do {
      if handleDay != day || handle == nil {
        try handle?.close()
        handle = nil
        try AppPaths.ensureDirectory(AppPaths.logs)
        let url = AppPaths.logs.appendingPathComponent("app-\(day).log")
        if !FileManager.default.fileExists(atPath: url.path) {
          FileManager.default.createFile(atPath: url.path, contents: nil)
        }
        let newHandle = try FileHandle(forWritingTo: url)
        try newHandle.seekToEnd()
        handle = newHandle
        handleDay = day
      }
      try handle?.write(contentsOf: Data(line.utf8))
    } catch {
      // 文件写失败时只能退回 os_log，不能再递归调用 log
      handle = nil
      Logger(subsystem: subsystem, category: "log").error(
        "写日志文件失败：\(String(describing: error), privacy: .public)")
    }
  }

  static func jsonText(_ object: Any) -> String {
    guard JSONSerialization.isValidJSONObject(object),
      let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
      let text = String(data: data, encoding: .utf8)
    else { return String(describing: object) }
    return text
  }
}
