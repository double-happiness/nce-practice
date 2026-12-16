import Foundation

/// 快照：Documents/Snapshots/{daily/YYYY-MM-DD, pre-import-*, pre-restore-*}（§5.5、§8.1）。
/// 每日保留 7 份、导入前 5 份、恢复前 3 份；恢复前自动做 pre-restore 快照。
/// 接口桩（T0）：所有方法抛 TodoError。由 T6 实现。
final class SnapshotManager {
  static let shared = SnapshotManager(
    overlayRoot: AppPaths.overlay, snapshotsRoot: AppPaths.snapshots)

  struct Snapshot {
    let id: String
    /// daily | pre-import | pre-restore | manual
    let kind: String
    let createdAt: Date
    let bytes: Int64
  }

  let overlayRoot: URL
  let snapshotsRoot: URL

  init(overlayRoot: URL, snapshotsRoot: URL) {
    self.overlayRoot = overlayRoot
    self.snapshotsRoot = snapshotsRoot
  }

  /// 启动时、加载 WebView 之前调用：今天还没有每日快照就做一份（AppDelegate 已接好调用点）
  func ensureDailySnapshot() throws {
    throw TodoError(task: "T6", what: "SnapshotManager.ensureDailySnapshot")
  }

  func createSnapshot(reason: String) throws -> (id: String, path: URL) {
    throw TodoError(task: "T6", what: "SnapshotManager.createSnapshot")
  }

  func list() throws -> [Snapshot] {
    throw TodoError(task: "T6", what: "SnapshotManager.list")
  }

  func restore(id: String) throws {
    throw TodoError(task: "T6", what: "SnapshotManager.restore")
  }
}
