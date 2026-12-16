import Foundation

// App 用的存储单例：接到沙盒目录（AppPaths）和 App 日志（AppLog）。
// 存储核心（OverlayStore / SnapshotManager / PackWriter / StorageSupport）只依赖 Foundation，接线集中在这里。

extension OverlayStore {
  /// Application Support/NCE/overlay；completion 在主队列回调
  static let shared = OverlayStore(rootURL: AppPaths.overlay, log: StorageAppLog.write)
}

extension SnapshotManager {
  /// Documents/Snapshots；和 OverlayStore.shared 共用一个串行队列
  static let shared = SnapshotManager(store: .shared, snapshotsRoot: AppPaths.snapshots)
}

enum StorageAppLog {
  static let category = "storage"

  static func write(_ level: StorageLogLevel, _ message: String) {
    switch level {
    case .info: AppLog.shared.info(category, message)
    case .warn: AppLog.shared.warn(category, message)
    case .error: AppLog.shared.error(category, message)
    }
  }
}
