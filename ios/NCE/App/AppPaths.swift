import Foundation

/// 沙盒与 Bundle 里的固定目录（§3.4、§8.1）
enum AppPaths {
  // MARK: - 沙盒

  /// Documents/：「文件」App 可见（快照、导出、日志、自测报告）
  static let documents: URL = FileManager.default.urls(
    for: .documentDirectory, in: .userDomainMask)[0]

  /// Application Support/NCE/：用户不可见
  static let applicationSupport: URL = FileManager.default.urls(
    for: .applicationSupportDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("NCE", isDirectory: true)

  /// Application Support/NCE/overlay/：VFS 持久层，相对路径与仓库 data/ 一致（T6）
  static let overlay = applicationSupport.appendingPathComponent("overlay", isDirectory: true)

  static let snapshots = documents.appendingPathComponent("Snapshots", isDirectory: true)
  static let exports = documents.appendingPathComponent("Exports", isDirectory: true)
  static let logs = documents.appendingPathComponent("Logs", isDirectory: true)
  static let selftest = documents.appendingPathComponent("selftest", isDirectory: true)

  /// 确保目录存在并返回它
  @discardableResult
  static func ensureDirectory(_ url: URL) throws -> URL {
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  // MARK: - Bundle

  /// Bundle/public/：仓库 public/ 的 folder reference
  static let bundlePublic: URL? = Bundle.main.url(forResource: "public", withExtension: nil)
  /// Bundle/app/：ios/build/app 的 folder reference（stage 输出，可能不存在）
  static let bundleApp: URL? = Bundle.main.url(forResource: "app", withExtension: nil)
}
