import Foundation

/// overlay 持久层：Application Support/NCE/overlay，相对路径与仓库 data/ 一致（§5.3、§8.1）。
///
/// - 所有读写（commit、装载 overlay pack、统计，以及 SnapshotManager 的快照与恢复）都在同一个串行队列上
///   按到达顺序（FIFO）执行，所以页面刷新后读 overlay 一定排在之前所有写的后面（§5.3-6）。
/// - 每个写先写同目录临时文件、fsync，再 rename 原子替换；rename 用 POSIX rename，按批次里的顺序执行。
/// - 批次可以重放：write 总是覆盖；rename 的源已不存在时视为已执行（记警告），目标已存在时以源为准替换，
///   结果和 JS 侧 VFS 的内存状态一致（§12.1「重放多少次结果都一样」）。
/// - 只依赖 Foundation；单例和 App 日志的接线在 StorageShared.swift。
final class OverlayStore {
  /// fs.commit 批次里的一个操作（路径相对 overlay 根，形如 data/profiles/default/progress.json）
  enum Operation: Equatable {
    case write(path: String, text: String)
    case rename(from: String, to: String)

    /// 涉及的全部路径
    var paths: [String] {
      switch self {
      case .write(let path, _): return [path]
      case .rename(let from, let to): return [from, to]
      }
    }
  }

  struct CommitResult {
    let batchId: String
    /// 本批写入的 UTF-8 字节数
    let bytes: Int
    /// 源已不存在、按「已执行」跳过的 rename 数（批次重放时出现）
    let skippedRenames: Int
    /// 没有执行的操作（只在 partial 时可能非空），按批次里的顺序
    let failures: [OperationFailure]
  }

  /// partial 批次里没有执行的一条：自己失败，或依赖前面没执行的操作
  struct OperationFailure {
    /// 在批次里的下标
    let index: Int
    let error: StorageError
  }

  /// GET /__native/fs/pack 的内容
  struct OverlayPack {
    /// NCEPACK1，kind=overlay
    let data: Data
    /// overlay 里没有任何可装载的用户文件（目录不存在即首次启动）
    let fresh: Bool
    let files: Int
    let bytes: Int
    /// 因路径不合规、符号链接等原因没有装进包的文件（相对路径），只记日志
    let skipped: [String]
  }

  struct Stats {
    /// 会装进 overlay pack 的文件（不含回收站、临时文件、.corrupt 备份）
    let overlayBytes: Int64
    let files: Int
    let trashBytes: Int64
  }

  /// 路径长度上限（§8.4），按 UTF-16 长度计，与 vfs.js 的 MAX_PERSIST_PATH 一致
  static let maxPathLength = 256
  static let dataPrefix = "data/"
  static let trashName = ".trash"
  /// 原生原子写的临时文件标记；含 `.tmp.`，和 store.js 的临时文件一样不会被装载
  static let nativeTempMarker = ".tmp.native-"
  /// 恢复快照时，被换下来的旧 data 目录放在 overlay 根下的这个前缀里（SnapshotManager 第 3 步）。
  /// 里面可能是唯一一份真实数据：只有核对过内容都在快照里才能删，见 SnapshotManager.settleLeftoversOnQueue
  static let restoreOldPrefix = ".restore-old-"

  let rootURL: URL
  var dataURL: URL { rootURL.appendingPathComponent("data", isDirectory: true) }

  /// 唯一的串行队列：overlay 的所有读写都在这里执行
  let queue: DispatchQueue
  private let callbackQueue: DispatchQueue
  let log: StorageLogger
  /// 只在 queue 上读写。恢复快照之后到页面重新装载 overlay 之前为 true：
  /// 这期间旧页面发来的 commit 带的是恢复前的内容，一律拒绝，避免覆盖刚恢复的数据
  private var awaitingReload = false
  /// 只给测试用：恢复和找回流程每完成一个磁盘步骤就回调一次，测试在这里给磁盘拍照，模拟「恰好此刻被杀」
  var onStep: ((String) -> Void)?

  /// - Parameters:
  ///   - callbackQueue: completion 回调所在的队列，默认主队列
  ///   - log: 警告与错误的出口（核心代码不依赖 AppLog）
  init(
    rootURL: URL, callbackQueue: DispatchQueue = .main,
    log: @escaping StorageLogger = { _, _ in }
  ) {
    self.rootURL = rootURL.standardizedFileURL
    self.callbackQueue = callbackQueue
    self.log = log
    queue = DispatchQueue(label: "nce.storage.overlay", qos: .userInitiated)
  }

  // MARK: - 串行队列

  /// 把一项工作排到串行队列末尾；completion 在 callbackQueue 上回调。
  /// 非 StorageError 的错误统一转成 E_IO，不会被吞掉。
  func perform<T>(
    _ what: String, _ work: @escaping () throws -> T,
    completion: @escaping (Result<T, StorageError>) -> Void
  ) {
    queue.async {
      let result: Result<T, StorageError>
      do {
        result = .success(try work())
      } catch {
        result = .failure(StorageError.wrap(error, what))
      }
      self.callbackQueue.async { completion(result) }
    }
  }

  // MARK: - 对外接口（到达即入队）

  /// 按顺序执行一个批次。先校验全部路径，有一条非法就整批拒绝（E_PATH），不落任何一条；
  /// 执行中途失败时，前面已执行的操作保留（单文件原子，不做多文件事务，§5.3-4）：
  /// - partial 为 false：停在失败的那条，整批报错。
  /// - partial 为 true：跳过失败的那条和依赖它的后续操作，其余照常执行，没执行的列在 failures 里；
  ///   一条都没执行成时仍按整批失败报错（错误码取第一条的）。
  func commit(
    batchId: String, operations: [Operation], partial: Bool = false,
    completion: @escaping (Result<CommitResult, StorageError>) -> Void
  ) {
    perform(
      "提交批次 \(batchId)",
      { try self.commitOnQueue(batchId: batchId, operations: operations, partial: partial) },
      completion: completion)
  }

  /// 生成 overlay 包（NCEPACK1，kind=overlay，§8.2），排在之前所有写之后
  func loadOverlayPack(completion: @escaping (Result<OverlayPack, StorageError>) -> Void) {
    perform("装载 overlay", { try self.buildOverlayPackOnQueue() }, completion: completion)
  }

  func stats(completion: @escaping (Result<Stats, StorageError>) -> Void) {
    perform("统计 overlay", { try self.statsOnQueue() }, completion: completion)
  }

  // MARK: - 路径校验

  /// 路径校验（§8.4）：只允许 data/ 开头的相对路径；禁止 ..、.、空段、绝对路径、反斜杠和控制字符；
  /// 长度不超过 256。失败抛 E_PATH。
  static func validate(path: String) throws {
    func reject(_ reason: String) -> StorageError {
      .path("路径不合法（\(reason)）：\(path.debugDescription)")
    }
    if path.isEmpty { throw reject("为空") }
    if path.utf16.count > maxPathLength { throw reject("超过 \(maxPathLength) 个字符") }
    if path.hasPrefix("/") { throw reject("不能是绝对路径") }
    if path.contains("\\") { throw reject("不能含反斜杠") }
    if path.unicodeScalars.contains(where: { $0.value <= 0x1F || $0.value == 0x7F }) {
      throw reject("不能含控制字符")
    }
    let segments = path.split(separator: "/", omittingEmptySubsequences: false)
    if segments.contains(where: { $0 == ".." }) { throw reject("不能含 ..") }
    if segments.contains(where: { $0.isEmpty || $0 == "." }) { throw reject("不能有空段或 .") }
    if !path.hasPrefix(dataPrefix) || segments.count < 2 { throw reject("必须以 data/ 开头") }
  }

  /// 校验路径并解析成 overlay 根下的 URL；路径上已存在的任何一段是符号链接都拒绝（防逃逸）
  func resolve(_ path: String) throws -> URL {
    try Self.validate(path: path)
    var url = rootURL
    var reachedMissing = false
    for segment in path.split(separator: "/") {
      url.appendPathComponent(String(segment))
      if reachedMissing { continue }
      switch try StorageFiles.itemType(url) {
      case .symlink:
        throw StorageError.path("路径经过符号链接，拒绝访问：\(path)")
      case .missing:
        reachedMissing = true
      case .file, .directory, .other:
        break
      }
    }
    return url
  }

  // MARK: - 队列内实现（只能在 queue 上调用）

  func commitOnQueue(batchId: String, operations: [Operation], partial: Bool = false) throws
    -> CommitResult
  {
    dispatchPrecondition(condition: .onQueue(queue))
    if awaitingReload {
      // 专用错误码：local-api 按码识别，不再依赖消息前缀
      throw StorageError(
        code: StorageErrorCode.restored,
        message: "快照刚恢复，页面重新加载之前不接受写入（批次 \(batchId) 已拒绝）")
    }
    for (index, operation) in operations.enumerated() {
      do {
        switch operation {
        case .write(let path, _):
          try Self.validate(path: path)
        case .rename(let from, let to):
          try Self.validate(path: from)
          try Self.validate(path: to)
        }
      } catch let error as StorageError {
        throw StorageError(
          code: error.code,
          message: "批次 \(batchId) 第 \(index + 1) 条：\(error.message)；整批未执行")
      }
    }

    // 恢复失败且回滚也失败时 data 不在原位：先挪回来再写，否则新建的 data 里只有这一批的几个文件
    try recoverInterruptedRestoreOnQueue()

    var bytes = 0
    var skippedRenames = 0
    var failures: [OperationFailure] = []
    for (index, operation) in operations.enumerated() {
      // 依赖前面没执行的操作：现在执行会乱序（例如先搬走目录，没写成的文件就进不去了），留到它写成之后
      if let blocker = failures.first(where: {
        Self.isDependent(operation, on: operations[$0.index])
      }) {
        failures.append(
          OperationFailure(
            index: index,
            error: StorageError(
              code: blocker.error.code,
              message:
                "批次 \(batchId) 第 \(index + 1)/\(operations.count) 条（\(Self.describe(operation))）依赖第 \(blocker.index + 1) 条，未执行"
            )))
        continue
      }
      do {
        switch operation {
        case .write(let path, let text):
          let data = Data(text.utf8)
          try StorageFiles.writeAtomically(
            data, to: try resolve(path), tempMarker: Self.nativeTempMarker)
          bytes += data.count
        case .rename(let from, let to):
          if try !applyRename(from: from, to: to) { skippedRenames += 1 }
        }
      } catch {
        let cause = StorageError.wrap(error, "执行失败")
        let failure = StorageError(
          code: cause.code,
          message:
            "批次 \(batchId) 第 \(index + 1)/\(operations.count) 条（\(Self.describe(operation))）失败：\(cause.message)"
        )
        guard partial else { throw failure }
        failures.append(OperationFailure(index: index, error: failure))
      }
    }
    if let first = failures.first, failures.count == operations.count { throw first.error }
    return CommitResult(
      batchId: batchId, bytes: bytes, skippedRenames: skippedRenames, failures: failures)
  }

  /// 两个操作涉及的路径有相同的、或一个在另一个的目录里，就不能调换先后
  static func isDependent(_ operation: Operation, on earlier: Operation) -> Bool {
    operation.paths.contains { path in
      earlier.paths.contains { other in
        path == other || path.hasPrefix(other + "/") || other.hasPrefix(path + "/")
      }
    }
  }

  /// 返回 false 表示源已不存在、按「已执行」跳过
  private func applyRename(from: String, to: String) throws -> Bool {
    let fromURL = try resolve(from)
    let toURL = try resolve(to)
    if from == to { return true }
    guard try StorageFiles.exists(fromURL) else {
      log(.warn, "rename 的源已不存在，视为已执行（批次重放）：\(from) → \(to)")
      return false
    }
    try StorageFiles.createDirectory(toURL.deletingLastPathComponent())
    if Darwin.rename(fromURL.path, toURL.path) == 0 { return true }
    let code = errno
    guard [ENOTEMPTY, EEXIST, EISDIR, ENOTDIR].contains(code) else {
      throw StorageError.posix(code, "改名 \(from) → \(to)")
    }
    // 目标是非空目录或类型不同：JS 侧 VFS 不会发出这种 rename（它会先报错），
    // 出现只可能是批次重放或原生残留。按 VFS 的内存状态对齐：用源替换目标
    log(.warn, "rename 的目标已存在（\(String(cString: strerror(code)))），用源替换：\(from) → \(to)")
    try StorageFiles.remove(toURL)
    try StorageFiles.rename(fromURL, to: toURL)
    return true
  }

  func buildOverlayPackOnQueue() throws -> OverlayPack {
    dispatchPrecondition(condition: .onQueue(queue))
    // 必须在判断 fresh 之前：data 可能被上次没做完的恢复挪开了，找不回来就让装载失败（页面进入 fatal）
    try recoverInterruptedRestoreOnQueue()
    var entries: [PackWriter.Entry] = []
    var skipped: [String] = []
    var bytes = 0
    try walkData(includeTrash: false) { item in
      switch item.category {
      case .loadable:
        let data = try StorageFiles.readFile(item.url)
        guard UTF8Validator.isValid(data) else {
          // 不能跳过：跳过后页面会把它当成不存在，下一次保存就覆盖掉原文件
          throw StorageError.io("用户数据文件不是合法的 UTF-8，无法装载：\(item.path)")
        }
        entries.append(PackWriter.Entry(path: item.path, kind: "data", data: data))
        bytes += data.count
      case .nativeTemp:
        // 原子写中途崩溃留下的临时文件；此刻队列里没有进行中的写，可以安全清理
        do {
          try StorageFiles.remove(item.url)
        } catch {
          log(.warn, "清理残留临时文件失败 \(item.path)：\(error)")
        }
      case .skipped(let reason):
        skipped.append(item.path)
        log(.warn, "overlay 文件未装载（\(reason)）：\(item.path)")
      case .trash, .temp, .corrupt:
        break
      }
    }
    // 排序规则同 JS 的默认 sort（按 UTF-16 码元），同样的目录内容得到同样的字节
    entries.sort { $0.path.utf16.lexicographicallyPrecedes($1.path.utf16) }
    let fresh = entries.isEmpty
    let data: Data
    do {
      data = try PackWriter.encode(entries: entries, meta: .overlay(fresh: fresh))
    } catch {
      throw StorageError.io("生成 overlay pack 失败：\(error)")
    }
    awaitingReload = false
    return OverlayPack(
      data: data, fresh: fresh, files: entries.count, bytes: bytes, skipped: skipped)
  }

  func statsOnQueue() throws -> Stats {
    dispatchPrecondition(condition: .onQueue(queue))
    var overlayBytes: Int64 = 0
    var files = 0
    var trashBytes: Int64 = 0
    try walkData(includeTrash: true) { item in
      switch item.category {
      case .loadable:
        overlayBytes += try StorageFiles.fileSize(item.url)
        files += 1
      case .trash:
        trashBytes += try StorageFiles.fileSize(item.url)
      case .nativeTemp, .temp, .corrupt, .skipped:
        break
      }
    }
    return Stats(overlayBytes: overlayBytes, files: files, trashBytes: trashBytes)
  }

  /// 快照恢复成功后由 SnapshotManager 调用：页面重新装载 overlay 之前拒绝 commit
  func blockCommitsUntilReloadOnQueue() {
    dispatchPrecondition(condition: .onQueue(queue))
    awaitingReload = true
  }

  // MARK: - 找回没做完的恢复

  /// 恢复快照中途被杀（旧版 App 分两次改名）或回滚失败，会留下「没有 data，真实数据在 .restore-old-* 里」。
  /// 这里把它挪回 data；data 里已经有文件时什么都不动。挪不回来就抛错：调用方绝不能当成首次启动继续。
  ///
  /// data 只剩空目录和临时文件时同样算「没有」（首启写入建了目录、还没写文件就被杀）。代价：恢复到一份空快照、
  /// 又恰好在清理旧目录之前被杀时，重启后看到的是恢复前的数据，需要再恢复一次——宁可多留，不可丢。
  func recoverInterruptedRestoreOnQueue() throws {
    dispatchPrecondition(condition: .onQueue(queue))
    let names = try StorageFiles.childNames(rootURL).filter { $0.hasPrefix(Self.restoreOldPrefix) }
    if names.isEmpty { return }
    if try hasUserFilesInData() { return }

    // 有多份时取最后被挪走的那份（它就是最后在用的 data）；其余的由 SnapshotManager 另存成快照
    let candidates = try names.map { rootURL.appendingPathComponent($0, isDirectory: true) }
      .filter { try hasLoadableFiles($0) }
      .map { url in
        (
          url: url,
          hasProfiles: try StorageFiles.exists(
            url.appendingPathComponent("profiles/profiles.json")),
          movedAt: try StorageFiles.changeTime(url)
        )
      }
    guard
      let latest = candidates.max(by: {
        $0.hasProfiles != $1.hasProfiles ? $1.hasProfiles : $0.movedAt < $1.movedAt
      })
    else { return }
    if try StorageFiles.exists(dataURL) {
      try StorageFiles.remove(dataURL)
      onStep?("recover.emptyDataRemoved")
    }
    try StorageFiles.rename(latest.url, to: dataURL)
    onStep?("recover.dataMovedBack")
    log(.warn, "上次恢复快照没有做完，已把原来的数据从 \(latest.url.lastPathComponent) 找回")
  }

  /// data 里有没有临时文件以外的任何文件（含回收站、.corrupt 备份、不装载的文件）
  private func hasUserFilesInData() throws -> Bool {
    var found = false
    try walkData(includeTrash: true) { item in
      switch item.category {
      case .nativeTemp, .temp: break
      case .loadable, .trash, .corrupt, .skipped: found = true
      }
    }
    return found
  }

  private func hasLoadableFiles(_ directory: URL) throws -> Bool {
    guard try StorageFiles.itemType(directory) == .directory else { return false }
    var found = false
    try walkDirectory(directory, path: "data", inTrash: false, includeTrash: false) { item in
      if case .loadable = item.category { found = true }
    }
    return found
  }

  // MARK: - 遍历

  struct WalkItem {
    enum Category {
      /// 会装进 overlay pack
      case loadable
      /// 回收站（.trash 目录）里的文件
      case trash
      /// 原生原子写残留的临时文件
      case nativeTemp
      /// 其他 *.tmp.*（不应该出现在磁盘上，按临时文件处理）
      case temp
      /// store.js 的损坏备份 *.corrupt.*：落盘方便排查，不装载（§5.2）
      case corrupt
      case skipped(String)
    }

    let path: String
    let url: URL
    let category: Category
  }

  /// 遍历 overlay/data 下的普通文件并分类；不跟随符号链接。data 目录不存在时什么都不做
  func walkData(includeTrash: Bool, _ visit: (WalkItem) throws -> Void) throws {
    switch try StorageFiles.itemType(dataURL) {
    case .missing: return
    case .directory: break
    case .file, .symlink, .other:
      throw StorageError.io("overlay 的 data 不是普通目录：\(dataURL.path)")
    }
    try walkDirectory(dataURL, path: "data", inTrash: false, includeTrash: includeTrash, visit)
  }

  private func walkDirectory(
    _ directory: URL, path: String, inTrash: Bool, includeTrash: Bool,
    _ visit: (WalkItem) throws -> Void
  ) throws {
    for name in try StorageFiles.childNames(directory) {
      let url = directory.appendingPathComponent(name)
      let childPath = path + "/" + name
      let isTemp = name.contains(".tmp.")
      switch try StorageFiles.itemType(url) {
      case .directory:
        let childInTrash = inTrash || name == Self.trashName
        if childInTrash && !includeTrash { continue }
        if isTemp && !childInTrash { continue }
        try walkDirectory(
          url, path: childPath, inTrash: childInTrash, includeTrash: includeTrash, visit)
      case .file:
        let category: WalkItem.Category
        if inTrash {
          category = .trash
        } else if name.contains(Self.nativeTempMarker) {
          category = .nativeTemp
        } else if isTemp {
          category = .temp
        } else if name.contains(".corrupt.") {
          category = .corrupt
        } else {
          do {
            try Self.validate(path: childPath)
            category = .loadable
          } catch let error as StorageError {
            category = .skipped(error.message)
          }
        }
        try visit(WalkItem(path: childPath, url: url, category: category))
      case .symlink:
        if !inTrash {
          try visit(WalkItem(path: childPath, url: url, category: .skipped("符号链接")))
        }
      case .other:
        if !inTrash {
          try visit(WalkItem(path: childPath, url: url, category: .skipped("不是普通文件")))
        }
      case .missing:
        continue
      }
    }
  }

  private static func describe(_ operation: Operation) -> String {
    switch operation {
    case .write(let path, _): return "write \(path)"
    case .rename(let from, let to): return "rename \(from) → \(to)"
    }
  }
}
