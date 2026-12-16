import UIKit

/// fs.* 原生桥与 GET /__native/fs/pack（§8.4）：把桥协议映射到存储核心（OverlayStore、SnapshotManager）。
/// 这里只做参数校验、错误码转换、后台任务和 reload；读写本身都在存储的串行队列上按到达顺序执行。
final class StorageBridge: BridgeModule {
  let namespaces = ["fs"]
  let ops: Set<String> = [
    // { batchId, ops, partial? } → { batchId, bytes, failed? }；E_BAD_ARGS / E_PATH / E_IO / E_NO_SPACE / E_RESTORED
    "fs.commit",
    "fs.snapshot",  // { reason: 'pre-import' | 'manual' } → { id, path }；E_IO
    "fs.snapshots.list",  // → { items: [{ id, kind, createdAt, bytes }] }
    "fs.snapshots.restore",  // { id } → { restored: true }，随后 host.reloadWebView()；E_NOT_FOUND / E_IO
    "fs.stats",  // → { overlayBytes, files, trashBytes, snapshotBytes }
  ]

  static let packRoutePath = "/__native/fs/pack"
  private static let logCategory = "storage"
  /// 一个批次最多的操作数（正常一次请求只有几条；导入多档案备份也就几十条）
  static let maxOperations = 10_000
  static let maxBatchIdLength = 128

  private weak var host: BridgeHost?
  private let store: OverlayStore
  private let snapshots: SnapshotManager

  init(store: OverlayStore = .shared, snapshots: SnapshotManager = .shared) {
    self.store = store
    self.snapshots = snapshots
  }

  func attach(host: BridgeHost) {
    self.host = host
  }

  /// 看门狗时长（BridgeModule.replyTimeout、NativeRoute.timeout）：fs.* 和 overlay pack 都在存储的串行队列上
  /// 按到达顺序执行，可能排在每日快照、导入前快照或恢复之后，默认的 30 s 不够。
  /// fs.commit 整文件覆盖、重放幂等，超时后页面重试也安全；恢复要先做恢复前快照再整体替换，给得最宽
  static let queuedOperationTimeout: TimeInterval = 120
  static let restoreTimeout: TimeInterval = 300

  func replyTimeout(for op: String) -> TimeInterval? {
    op == "fs.snapshots.restore" ? Self.restoreTimeout : Self.queuedOperationTimeout
  }

  func handle(_ call: BridgeCall, reply: @escaping (BridgeResult) -> Void) {
    switch call.op {
    case "fs.commit": commit(call.args, reply: reply)
    case "fs.snapshot": snapshot(call.args, reply: reply)
    case "fs.snapshots.list": listSnapshots(reply: reply)
    case "fs.snapshots.restore": restore(call.args, reply: reply)
    case "fs.stats": stats(reply: reply)
    default:
      reply(.failure(BridgeError(code: BridgeErrorCode.unknownOp, message: "不支持的操作 \(call.op)")))
    }
  }

  // MARK: - fs.commit

  private func commit(_ args: [String: Any], reply: @escaping (BridgeResult) -> Void) {
    let batchId: String
    let operations: [OverlayStore.Operation]
    // 只有页面声明能处理 failed 时才部分提交：旧页面会把带 failed 的成功回复当成全部落盘，丢掉没写成的
    let partial = args["partial"] as? Bool ?? false
    do {
      (batchId, operations) = try Self.parseCommit(args)
    } catch let error as BridgeError {
      reply(.failure(error))
      return
    } catch {
      reply(.failure(.badArgs(String(describing: error))))
      return
    }

    // 写入包在后台任务里：退到后台时系统给时间写完，不会被挂起打断（§5.3-2）
    let application = UIApplication.shared
    var backgroundTask = UIBackgroundTaskIdentifier.invalid
    backgroundTask = application.beginBackgroundTask(withName: "nce.fs.commit") {
      AppLog.shared.warn(Self.logCategory, "fs.commit 后台时间用尽，批次 \(batchId) 可能还在写")
      application.endBackgroundTask(backgroundTask)
      backgroundTask = .invalid
    }
    let started = Date()
    store.commit(batchId: batchId, operations: operations, partial: partial) { result in
      // OverlayStore.shared 在主队列回调，和过期回调同线程
      if backgroundTask != .invalid {
        application.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
      }
      switch result {
      case .success(let outcome):
        AppLog.shared.debug(
          Self.logCategory, "fs.commit \(batchId) 完成",
          ctx: [
            "ops": operations.count, "bytes": outcome.bytes,
            "skippedRenames": outcome.skippedRenames,
            "ms": Int(Date().timeIntervalSince(started) * 1000),
          ])
        var value: [String: Any] = ["batchId": batchId, "bytes": outcome.bytes]
        if let first = outcome.failures.first {
          AppLog.shared.warn(
            Self.logCategory,
            "fs.commit \(batchId) 有 \(outcome.failures.count)/\(operations.count) 条没写成：\(first.error)"
          )
          value["failed"] = outcome.failures.map {
            ["index": $0.index, "code": $0.error.code, "message": $0.error.message] as [String: Any]
          }
        }
        reply(.success(value))
      case .failure(let error):
        reply(.failure(Self.bridgeError(error)))
      }
    }
  }

  /// { batchId, ops: [{op:'write', path, text} | {op:'rename', from, to}] } → 存储操作；
  /// 只校验形状（E_BAD_ARGS），路径规则由 OverlayStore 校验（E_PATH）
  static func parseCommit(_ args: [String: Any]) throws -> (String, [OverlayStore.Operation]) {
    guard let batchId = args["batchId"] as? String, !batchId.isEmpty else {
      throw BridgeError.badArgs("缺少参数 batchId（非空字符串）")
    }
    guard batchId.utf16.count <= maxBatchIdLength else {
      throw BridgeError.badArgs("batchId 过长（上限 \(maxBatchIdLength)）")
    }
    guard let rawOps = args["ops"] as? [Any] else {
      throw BridgeError.badArgs("缺少参数 ops（数组）")
    }
    guard rawOps.count <= maxOperations else {
      throw BridgeError.badArgs("ops 过多（\(rawOps.count) 条，上限 \(maxOperations)）")
    }
    var operations: [OverlayStore.Operation] = []
    operations.reserveCapacity(rawOps.count)
    for (index, raw) in rawOps.enumerated() {
      let label = "ops[\(index)]"
      guard let op = raw as? [String: Any] else { throw BridgeError.badArgs("\(label) 必须是对象") }
      func string(_ key: String) throws -> String {
        guard let value = op[key] as? String else {
          throw BridgeError.badArgs("\(label).\(key) 必须是字符串")
        }
        return value
      }
      switch op["op"] as? String {
      case "write":
        operations.append(.write(path: try string("path"), text: try string("text")))
      case "rename":
        operations.append(.rename(from: try string("from"), to: try string("to")))
      default:
        throw BridgeError.badArgs("\(label).op 只能是 write 或 rename")
      }
    }
    return (batchId, operations)
  }

  // MARK: - 快照

  private func snapshot(_ args: [String: Any], reply: @escaping (BridgeResult) -> Void) {
    guard let reason = args["reason"] as? String, reason == "pre-import" || reason == "manual"
    else {
      reply(.failure(.badArgs("reason 只能是 pre-import 或 manual")))
      return
    }
    snapshots.createSnapshot(reason: reason) { result in
      switch result {
      case .success(let created):
        AppLog.shared.info(Self.logCategory, "已做快照 \(created.id)")
        // path 给「文件」App 里看到的位置（Documents 下的相对路径）
        reply(.success(["id": created.id, "path": "Snapshots/\(created.id)"]))
      case .failure(let error):
        reply(.failure(Self.bridgeError(error)))
      }
    }
  }

  private func listSnapshots(reply: @escaping (BridgeResult) -> Void) {
    snapshots.list { result in
      switch result {
      case .success(let items):
        reply(.success(["items": items.map(Self.snapshotJSON)]))
      case .failure(let error):
        reply(.failure(Self.bridgeError(error)))
      }
    }
  }

  private func restore(_ args: [String: Any], reply: @escaping (BridgeResult) -> Void) {
    guard let id = args["id"] as? String, !id.isEmpty, id.utf16.count <= 128 else {
      reply(.failure(.badArgs("缺少参数 id（快照 id）")))
      return
    }
    snapshots.restore(id: id) { [weak self] result in
      switch result {
      case .success(let outcome):
        AppLog.shared.info(
          Self.logCategory, "已恢复快照 \(outcome.restoredId)，恢复前快照 \(outcome.preRestoreId)，即将重新加载页面")
        reply(.success(["restored": true, "preRestoreId": outcome.preRestoreId]))
        self?.host?.reloadWebView()
      case .failure(let error):
        reply(.failure(Self.bridgeError(error)))
      }
    }
  }

  private func stats(reply: @escaping (BridgeResult) -> Void) {
    store.perform(
      "存储统计",
      { (try self.store.statsOnQueue(), try self.snapshots.totalBytesOnQueue()) }
    ) { result in
      switch result {
      case .success(let (overlay, snapshotBytes)):
        reply(
          .success([
            "overlayBytes": overlay.overlayBytes, "files": overlay.files,
            "trashBytes": overlay.trashBytes, "snapshotBytes": snapshotBytes,
          ]))
      case .failure(let error):
        reply(.failure(Self.bridgeError(error)))
      }
    }
  }

  static func snapshotJSON(_ snapshot: SnapshotManager.Snapshot) -> [String: Any] {
    [
      "id": snapshot.id,
      "kind": snapshot.kind,
      // 毫秒时间戳，和 lib 里 createdAt 的写法一致
      "createdAt": Int64((snapshot.createdAt.timeIntervalSince1970 * 1000).rounded()),
      "bytes": snapshot.bytes,
    ]
  }

  static func bridgeError(_ error: StorageError) -> BridgeError {
    BridgeError(code: error.code, message: error.message)
  }

  // MARK: - GET /__native/fs/pack

  func nativeRoutes() -> [NativeRoute] {
    [
      NativeRoute(path: Self.packRoutePath, timeout: Self.queuedOperationTimeout) {
        [store] request, respond in
        Self.servePack(store: store, request: request, respond: respond)
      }
    ]
  }

  /// 返回 NCEPACK1 格式的 overlay 包（§8.2），响应头 X-NCE-Overlay: fresh | existing（§8.4）。
  /// 读取排在之前所有 commit 之后（§5.3-6）；失败时返回 500 JSON，页面据此进入 fatal（§5.3-7）。
  static func servePack(
    store: OverlayStore, request: NativeRouteRequest,
    respond: @escaping (NativeRouteResponse) -> Void
  ) {
    guard request.method == "GET" else {
      respond(.json(status: 405, ["error": "只支持 GET：\(request.method) \(packRoutePath)"]))
      return
    }
    let started = Date()
    store.loadOverlayPack { result in
      switch result {
      case .success(let pack):
        AppLog.shared.info(
          logCategory, "overlay pack 已生成",
          ctx: [
            "fresh": pack.fresh, "files": pack.files, "bytes": pack.bytes,
            "skipped": pack.skipped.count, "ms": Int(Date().timeIntervalSince(started) * 1000),
          ])
        respond(
          NativeRouteResponse(
            status: 200,
            headers: [
              "Content-Type": "application/octet-stream",
              "Cache-Control": "no-store",
              "X-NCE-Overlay": pack.fresh ? "fresh" : "existing",
            ], body: pack.data))
      case .failure(let error):
        AppLog.shared.error(logCategory, "overlay pack 生成失败：\(error)")
        respond(.json(status: 500, ["error": error.message, "code": error.code]))
      }
    }
  }
}
