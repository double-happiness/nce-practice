import Foundation

/// fs.* 原生桥与 GET /__native/fs/pack（§8.4）。
/// 接口桩（T0）：所有 op 回复 E_TODO，/__native/fs/pack 返回 501。由 T6 实现。
final class StorageBridge: BridgeModule {
  let namespaces = ["fs"]
  let ops: Set<String> = [
    "fs.commit",  // { batchId, ops } → { batchId, bytes }；E_BAD_ARGS / E_PATH / E_IO / E_NO_SPACE
    "fs.snapshot",  // { reason: 'pre-import' | 'manual' } → { id, path }；E_IO
    "fs.snapshots.list",  // → { items: [{ id, kind, createdAt, bytes }] }
    "fs.snapshots.restore",  // { id } → { restored: true }，随后 host.reloadWebView()；E_NOT_FOUND / E_IO
    "fs.stats",  // → { overlayBytes, files, trashBytes, snapshotBytes }
  ]
  private weak var host: BridgeHost?

  func attach(host: BridgeHost) {
    self.host = host
  }

  func handle(_ call: BridgeCall, reply: @escaping (BridgeResult) -> Void) {
    reply(.failure(.todo(task: "T6", what: call.op)))
  }

  func nativeRoutes() -> [NativeRoute] {
    // T6：返回 NCEPACK1 格式的 overlay 包（§8.2），响应头 X-NCE-Overlay: fresh | existing
    [
      NativeRoute(path: "/__native/fs/pack") { _, respond in
        respond(.json(status: 501, ["error": "TODO(T6)：/__native/fs/pack 尚未实现"]))
      }
    ]
  }
}
