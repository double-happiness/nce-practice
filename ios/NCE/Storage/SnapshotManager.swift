import Foundation

/// 快照：Documents/Snapshots/{daily/YYYY-MM-DD, pre-import-*, pre-restore-*, manual-*}/data/…（§5.5、§8.1）。
///
/// - 保留份数：每日 7、导入前 5、恢复前 3、手动 10（手动的份数设计没写，这里取 10）。
/// - 快照复制 overlay/data，排除 .trash 目录和 *.tmp.* 临时文件；先复制到 Snapshots/.staging-*，完成后再改名，
///   中途崩溃不会留下半份快照（残留的 staging 目录下次做快照时清理）。
/// - 所有操作都排在 OverlayStore 的串行队列上，和 commit、装载 overlay 严格按到达顺序执行。
/// - 恢复：先把目标快照复制到 overlay 内的临时目录 → 做一份 pre-restore 快照 → 整体替换 overlay/data
///   （失败回滚）→ 把当前回收站搬进新目录（回收站不进快照，恢复时保留）→ 页面重新装载前拒绝 commit。
final class SnapshotManager {
  enum Kind: String, CaseIterable {
    case daily
    case preImport = "pre-import"
    case preRestore = "pre-restore"
    case manual

    var keep: Int {
      switch self {
      case .daily: return 7
      case .preImport: return 5
      case .preRestore: return 3
      case .manual: return 10
      }
    }
  }

  struct Snapshot {
    /// daily/2026-12-16 或 pre-import-20261216-103000（同一秒重复时加 -2、-3…）
    let id: String
    /// daily | pre-import | pre-restore | manual
    let kind: String
    let createdAt: Date
    let bytes: Int64
  }

  struct RestoreOutcome {
    let restoredId: String
    let preRestoreId: String
  }

  let store: OverlayStore
  var overlayRoot: URL { store.rootURL }
  let snapshotsRoot: URL
  private let clock: () -> Date
  private let dayFormatter: DateFormatter
  private let stampFormatter: DateFormatter

  private static let dailyNamePattern = try! NSRegularExpression(
    pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
  private static let stampedNamePattern = try! NSRegularExpression(
    pattern: "^(pre-import|pre-restore|manual)-([0-9]{8}-[0-9]{6})(-([1-9][0-9]{0,3}))?$")

  /// - Parameters:
  ///   - clock: 当前时间（测试里注入）
  ///   - timeZone: 快照名里的日期、时间按这个时区（默认设备时区）
  init(
    store: OverlayStore, snapshotsRoot: URL, clock: @escaping () -> Date = Date.init,
    timeZone: TimeZone = .current
  ) {
    self.store = store
    self.snapshotsRoot = snapshotsRoot.standardizedFileURL
    self.clock = clock
    dayFormatter = Self.formatter("yyyy-MM-dd", timeZone: timeZone)
    stampFormatter = Self.formatter("yyyyMMdd-HHmmss", timeZone: timeZone)
  }

  private var log: StorageLogger { store.log }

  // MARK: - 对外接口（到达即入队，completion 在 OverlayStore 的 callbackQueue 上回调）

  /// 启动时、加载 WebView 之前调用（AppDelegate 已接好）：今天还没有每日快照就做一份。
  /// 不阻塞调用线程：投递到存储串行队列后立即返回，因此一定排在之后所有 overlay 读写之前；
  /// 结果只记日志。保留 `throws` 是为了不改 AppDelegate 的调用点，实际不会抛出。
  func ensureDailySnapshot() throws {
    let log = self.log
    ensureDailySnapshot { result in
      switch result {
      case .success(let id?): log(.info, "已做每日快照 \(id)")
      case .success(nil): break
      case .failure(let error): log(.error, "每日快照失败：\(error)")
      }
    }
  }

  /// 同上，带结果：做了快照返回 id；今天已经有了、或 overlay 还没有数据时返回 nil
  func ensureDailySnapshot(completion: @escaping (Result<String?, StorageError>) -> Void) {
    store.perform("每日快照", { try self.ensureDailyOnQueue() }, completion: completion)
  }

  /// reason：pre-import | manual（桥只开放这两种）
  func createSnapshot(
    reason: String, completion: @escaping (Result<(id: String, path: URL), StorageError>) -> Void
  ) {
    guard let kind = Kind(rawValue: reason), kind == .preImport || kind == .manual else {
      store.perform(
        "快照", { throw StorageError.badArgs("快照原因只能是 pre-import 或 manual：\(reason)") },
        completion: completion)
      return
    }
    store.perform(
      "做快照（\(reason)）",
      {
        let id = try self.createOnQueue(kind: kind, prune: true)
        return (id, self.directory(for: id))
      }, completion: completion)
  }

  /// 按时间倒序列出全部快照
  func list(completion: @escaping (Result<[Snapshot], StorageError>) -> Void) {
    store.perform("列出快照", { try self.listOnQueue() }, completion: completion)
  }

  /// 恢复成功后调用方应 reload WebView（StorageBridge 已做）
  func restore(id: String, completion: @escaping (Result<RestoreOutcome, StorageError>) -> Void) {
    store.perform("恢复快照 \(id)", { try self.restoreOnQueue(id: id) }, completion: completion)
  }

  // MARK: - 队列内实现（只能在 store.queue 上调用）

  func ensureDailyOnQueue() throws -> String? {
    dispatchPrecondition(condition: .onQueue(store.queue))
    guard try StorageFiles.itemType(store.dataURL) == .directory else {
      log(.info, "overlay 还没有数据，跳过每日快照")
      return nil
    }
    let id = "daily/" + dayFormatter.string(from: clock())
    if try StorageFiles.exists(directory(for: id)) { return nil }
    return try createOnQueue(kind: .daily, prune: true)
  }

  /// 复制当前 overlay/data 做一份快照，返回 id。overlay 还没有数据时做一份空快照
  /// （导入前快照在全新安装时也要成功，否则会挡住第一次导入）。
  func createOnQueue(kind: Kind, prune: Bool, protecting: String? = nil) throws -> String {
    dispatchPrecondition(condition: .onQueue(store.queue))
    try StorageFiles.createDirectory(snapshotsRoot)
    removeLeftovers(in: snapshotsRoot, prefix: ".staging-")
    let id = try newId(kind: kind)
    let finalURL = directory(for: id)
    let staging = snapshotsRoot.appendingPathComponent(".staging-\(UUID().uuidString)")
    do {
      try copyData(from: store.dataURL, to: staging.appendingPathComponent("data"))
      try StorageFiles.createDirectory(finalURL.deletingLastPathComponent())
      try StorageFiles.rename(staging, to: finalURL)
    } catch {
      removeQuietly(staging, what: "快照临时目录")
      throw StorageError.wrap(error, "做快照 \(id)")
    }
    if prune { self.prune(kind: kind, protecting: protecting) }
    return id
  }

  func listOnQueue() throws -> [Snapshot] {
    dispatchPrecondition(condition: .onQueue(store.queue))
    var items: [Snapshot] = []
    for id in try existingIds() {
      let url = directory(for: id)
      items.append(
        Snapshot(
          id: id, kind: Self.kind(of: id)?.rawValue ?? "unknown", createdAt: creationDate(url),
          bytes: try StorageFiles.treeSize(url)))
    }
    return items.sorted {
      $0.createdAt != $1.createdAt ? $0.createdAt > $1.createdAt : $0.id > $1.id
    }
  }

  func restoreOnQueue(id: String) throws -> RestoreOutcome {
    dispatchPrecondition(condition: .onQueue(store.queue))
    // id 只接受固定格式（顺带杜绝 ../ 之类的路径逃逸）
    guard Self.kind(of: id) != nil else { throw StorageError.notFound("快照不存在：\(id)") }
    let source = directory(for: id).appendingPathComponent("data")
    guard try StorageFiles.itemType(source) == .directory else {
      throw StorageError.notFound("快照不存在或缺少 data 目录：\(id)")
    }

    let root = store.rootURL
    let dataURL = store.dataURL
    try StorageFiles.createDirectory(root)
    // 只清理残留的 staging；.restore-old-* 里可能是真实数据（见第 4 步），不自动删
    removeLeftovers(in: root, prefix: ".restore-staging-")
    // 1. 先把目标快照复制到 overlay 同一个卷上（之后的替换只是两次 rename）
    let staging = root.appendingPathComponent(".restore-staging-\(UUID().uuidString)")
    let stagedData = staging.appendingPathComponent("data")
    do {
      try copyData(from: source, to: stagedData)
    } catch {
      removeQuietly(staging, what: "恢复临时目录")
      throw StorageError.wrap(error, "复制快照 \(id)")
    }

    // 2. pre-restore 快照（这里不清理旧快照，免得把要恢复的那份清掉；替换完成后再清理）
    let preRestoreId: String
    do {
      preRestoreId = try createOnQueue(kind: .preRestore, prune: false)
    } catch {
      removeQuietly(staging, what: "恢复临时目录")
      throw StorageError.wrap(error, "恢复前快照")
    }

    // 3. 整体替换 overlay/data：旧目录先挪开，新目录挪进来；第二步失败就挪回去
    let old = root.appendingPathComponent(".restore-old-\(UUID().uuidString)")
    let hadData = try StorageFiles.exists(dataURL)
    do {
      if hadData { try StorageFiles.rename(dataURL, to: old) }
    } catch {
      removeQuietly(staging, what: "恢复临时目录")
      throw StorageError.wrap(error, "挪开当前数据")
    }
    do {
      try StorageFiles.rename(stagedData, to: dataURL)
    } catch {
      if hadData {
        do {
          try StorageFiles.rename(old, to: dataURL)
        } catch let rollbackError {
          log(.error, "恢复失败且回滚失败，原数据在 \(old.path)：\(rollbackError)")
        }
      }
      removeQuietly(staging, what: "恢复临时目录")
      throw StorageError.wrap(error, "替换为快照 \(id)")
    }

    // 4. 回收站不进快照，从旧目录搬到新目录；搬不动就保留旧目录，不丢数据
    var keepOld = false
    let oldTrash = old.appendingPathComponent("profiles/\(OverlayStore.trashName)")
    if hadData, try StorageFiles.itemType(oldTrash) == .directory {
      let newTrash = dataURL.appendingPathComponent("profiles/\(OverlayStore.trashName)")
      do {
        try StorageFiles.createDirectory(newTrash.deletingLastPathComponent())
        try StorageFiles.rename(oldTrash, to: newTrash)
      } catch {
        keepOld = true
        log(.error, "恢复后搬回回收站失败，旧数据保留在 \(old.path)：\(error)")
      }
    }
    if hadData && !keepOld { removeQuietly(old, what: "恢复前的旧数据目录") }
    removeQuietly(staging, what: "恢复临时目录")

    store.blockCommitsUntilReloadOnQueue()
    prune(kind: .preRestore, protecting: id)
    log(.info, "已恢复快照 \(id)，恢复前的数据在 \(preRestoreId)")
    return RestoreOutcome(restoredId: id, preRestoreId: preRestoreId)
  }

  /// 所有快照占用的字节数（fs.stats）
  func totalBytesOnQueue() throws -> Int64 {
    dispatchPrecondition(condition: .onQueue(store.queue))
    return try StorageFiles.treeSize(snapshotsRoot)
  }

  // MARK: - id 与目录

  func directory(for id: String) -> URL {
    snapshotsRoot.appendingPathComponent(id, isDirectory: true)
  }

  /// id 的类型；格式不对返回 nil
  static func kind(of id: String) -> Kind? {
    if id.hasPrefix("daily/") {
      let name = String(id.dropFirst("daily/".count))
      return matches(dailyNamePattern, name) ? .daily : nil
    }
    guard let match = firstMatch(stampedNamePattern, id),
      let range = Range(match.range(at: 1), in: id)
    else { return nil }
    return Kind(rawValue: String(id[range]))
  }

  private func newId(kind: Kind) throws -> String {
    let now = clock()
    if kind == .daily { return "daily/" + dayFormatter.string(from: now) }
    let base = "\(kind.rawValue)-\(stampFormatter.string(from: now))"
    if try !StorageFiles.exists(directory(for: base)) { return base }
    for suffix in 2...9999 {
      let candidate = "\(base)-\(suffix)"
      if try !StorageFiles.exists(directory(for: candidate)) { return candidate }
    }
    throw StorageError.io("同一秒内的快照太多：\(base)")
  }

  /// 磁盘上现有的快照 id（只认固定格式的目录，其他文件忽略）
  private func existingIds() throws -> [String] {
    var ids: [String] = []
    for name in try StorageFiles.childNames(snapshotsRoot.appendingPathComponent("daily"))
    where Self.matches(Self.dailyNamePattern, name) {
      if try StorageFiles.itemType(directory(for: "daily/" + name)) == .directory {
        ids.append("daily/" + name)
      }
    }
    for name in try StorageFiles.childNames(snapshotsRoot)
    where Self.matches(Self.stampedNamePattern, name) {
      if try StorageFiles.itemType(directory(for: name)) == .directory { ids.append(name) }
    }
    return ids
  }

  /// 按时间先后排序的键：daily 的名字本身就是日期；其他按「时间戳 + 同秒序号」
  private static func sortKey(_ id: String) -> (String, Int) {
    guard let match = firstMatch(stampedNamePattern, id),
      let stamp = Range(match.range(at: 2), in: id)
    else { return (id, 0) }
    let suffix = Range(match.range(at: 4), in: id).flatMap { Int(id[$0]) } ?? 1
    return (String(id[stamp]), suffix)
  }

  /// 每类只保留最新的 keep 份；protecting 指定的那份不删（但计入份数）。清理失败只记日志，不影响快照本身
  private func prune(kind: Kind, protecting: String?) {
    do {
      let ids = try existingIds().filter { Self.kind(of: $0) == kind }
        .sorted { Self.sortKey($0) < Self.sortKey($1) }
      let excess = ids.count - kind.keep
      guard excess > 0 else { return }
      for id in ids.filter({ $0 != protecting }).prefix(excess) {
        try StorageFiles.remove(directory(for: id))
        log(.info, "清理旧快照 \(id)")
      }
    } catch {
      log(.error, "清理旧快照（\(kind.rawValue)）失败：\(error)")
    }
  }

  // MARK: - 工具

  /// 复制 overlay 的 data 目录：排除回收站和临时文件；源不存在时建一个空目录
  private func copyData(from source: URL, to destination: URL) throws {
    switch try StorageFiles.itemType(source) {
    case .directory:
      try StorageFiles.copyTree(from: source, to: destination) { name, isDirectory in
        (isDirectory && name == OverlayStore.trashName) || name.contains(".tmp.")
      }
    case .missing:
      try StorageFiles.createDirectory(destination)
    case .file, .symlink, .other:
      throw StorageError.io("\(source.lastPathComponent) 不是普通目录")
    }
  }

  private func creationDate(_ url: URL) -> Date {
    let values = try? url.resourceValues(forKeys: [.creationDateKey, .contentModificationDateKey])
    return values?.creationDate ?? values?.contentModificationDate ?? Date(timeIntervalSince1970: 0)
  }

  /// 清理崩溃残留的临时目录（此刻在串行队列上，不会有进行中的快照或恢复）
  private func removeLeftovers(in directory: URL, prefix: String) {
    do {
      for name in try StorageFiles.childNames(directory) where name.hasPrefix(prefix) {
        try StorageFiles.remove(directory.appendingPathComponent(name))
        log(.warn, "清理残留临时目录 \(name)")
      }
    } catch {
      log(.warn, "清理残留临时目录失败：\(error)")
    }
  }

  private func removeQuietly(_ url: URL, what: String) {
    do {
      if try StorageFiles.exists(url) { try StorageFiles.remove(url) }
    } catch {
      log(.warn, "删除\(what)失败 \(url.lastPathComponent)：\(error)")
    }
  }

  private static func formatter(_ format: String, timeZone: TimeZone) -> DateFormatter {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.timeZone = timeZone
    formatter.dateFormat = format
    return formatter
  }

  private static func firstMatch(_ pattern: NSRegularExpression, _ text: String)
    -> NSTextCheckingResult?
  {
    pattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text))
  }

  private static func matches(_ pattern: NSRegularExpression, _ text: String) -> Bool {
    firstMatch(pattern, text) != nil
  }
}
