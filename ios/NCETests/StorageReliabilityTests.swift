import XCTest

@testable import NCE

/// 学习数据读写链路的异常路径：恢复快照中途被杀、回滚失败的残留、批次里有一条写不成。
/// 只依赖存储核心（不碰 UIKit 和桥），每个用例在独立的临时目录里跑。
///
/// 「重启」= 在同一个目录上新建 OverlayStore / SnapshotManager，再按 App 的启动顺序做每日快照、装载 overlay。
final class StorageReliabilityTests: XCTestCase {
  private var sandbox: StorageSandbox!

  override func setUpWithError() throws {
    sandbox = try StorageSandbox()
  }

  override func tearDown() {
    sandbox.remove()
    sandbox = nil
  }

  // MARK: - 恢复快照中途被杀

  /// 旧版 App 的第 3 步分两次改名：data 已挪成 .restore-old-*、新目录还没挪进来时被杀
  func testRestoreKilledWhileDataIsMovedAwayIsNotAFreshStart() throws {
    let fixture = try makeRestoreFixture()
    try moveDataAway(fixture)
    try FileManager.default.createDirectory(
      at: sandbox.overlay.appendingPathComponent(".restore-staging-S"),
      withIntermediateDirectories: true)
    try FileManager.default.copyItem(
      at: fixture.manager.directory(for: fixture.snapshotId).appendingPathComponent("data"),
      to: sandbox.overlay.appendingPathComponent(".restore-staging-S/data"))

    let restarted = try restart()
    XCTAssertFalse(restarted.pack.fresh, "真实数据还在 .restore-old-* 里，不能当成首次启动")
    XCTAssertEqual(try dataTree(sandbox.overlay), fixture.current, "找回恢复前的数据，含回收站")
    XCTAssertEqual(try leftovers(sandbox.overlay), [])
  }

  /// 第 3、4 步之间被杀：data 已经是快照内容，回收站还留在旧目录里
  func testRestoreKilledBeforeTrashIsMovedBackKeepsTrash() throws {
    let fixture = try makeRestoreFixture()
    let preRestore = try makePreRestoreSnapshot(fixture)
    try moveDataAway(fixture)
    try FileManager.default.copyItem(
      at: fixture.manager.directory(for: fixture.snapshotId).appendingPathComponent("data"),
      to: fixture.store.dataURL)

    let restarted = try restart()
    XCTAssertFalse(restarted.pack.fresh)
    XCTAssertEqual(try dataTree(sandbox.overlay), fixture.restored, "快照内容 + 找回的回收站")
    XCTAssertEqual(try leftovers(sandbox.overlay), [], "核对过恢复前快照，旧目录可以删")
    XCTAssertEqual(
      try dataTree(restarted.manager.directory(for: preRestore)), fixture.currentWithoutTrash)
  }

  /// 恢复失败且回滚也失败：同一次运行里页面还会继续提交。必须先把旧数据挪回来再写，
  /// 否则新建的 data 只有刚写的那几个文件，其余真实数据全留在 .restore-old-* 里
  func testCommitAfterFailedRollbackWritesIntoTheRecoveredData() throws {
    let fixture = try makeRestoreFixture()
    try moveDataAway(fixture)
    _ = try commit(
      fixture.store, [.write(path: "data/profiles/default/progress.json", text: "NEW")]
    ).get()
    var expected = fixture.current
    expected["data/profiles/default/progress.json"] = Data("NEW".utf8)
    XCTAssertEqual(try dataTree(sandbox.overlay), expected)
    let restarted = try restart()
    XCTAssertFalse(restarted.pack.fresh)
    XCTAssertEqual(try dataTree(sandbox.overlay), expected)
  }

  /// 同上，但接着做的是快照（导入备份前的自动快照）：快照里必须是真实数据，不能是空的
  func testSnapshotAfterFailedRollbackContainsTheRecoveredData() throws {
    let fixture = try makeRestoreFixture()
    try moveDataAway(fixture)
    let id = try waitFor("pre-import") {
      fixture.manager.createSnapshot(reason: "pre-import", completion: $0)
    }.get().id
    XCTAssertEqual(
      try dataTree(fixture.manager.directory(for: id)), fixture.currentWithoutTrash)
  }

  /// 找不回来（这里是目录没有写权限）就让装载失败、页面进入 fatal，不能返回 fresh
  func testLoadFailsInsteadOfFreshWhenDataCannotBeRecovered() throws {
    let fixture = try makeRestoreFixture()
    try moveDataAway(fixture)
    try setWritable(sandbox.overlay, false)
    defer { try? setWritable(sandbox.overlay, true) }
    let store = sandbox.makeStore()
    assertFailure(
      waitFor("loadOverlayPack") { store.loadOverlayPack(completion: $0) },
      code: StorageErrorCode.io)
    try setWritable(sandbox.overlay, true)
    XCTAssertFalse(try loadPack(store).fresh)
    XCTAssertEqual(try dataTree(sandbox.overlay), fixture.current)
  }

  /// data 只剩空目录（首启写入建了目录、还没写文件就被杀）时同样要找回
  func testEmptyDataDirectoryDoesNotHideTheMovedAwayData() throws {
    let fixture = try makeRestoreFixture()
    try moveDataAway(fixture)
    try FileManager.default.createDirectory(
      at: sandbox.overlay.appendingPathComponent("data/profiles"), withIntermediateDirectories: true
    )
    let restarted = try restart()
    XCTAssertFalse(restarted.pack.fresh)
    XCTAssertEqual(try dataTree(sandbox.overlay), fixture.current)
    XCTAssertEqual(try leftovers(sandbox.overlay), [])
  }

  /// 旧版已经以空数据启动过、又写了新记录：现有 data 不动；旧目录的内容没有任何快照覆盖时，先另存成快照再删
  func testLeftoverWithUniqueDataBecomesASnapshotBeforeDeletion() throws {
    let fixture = try makeRestoreFixture()
    try moveDataAway(fixture)
    let newData = sandbox.overlay.appendingPathComponent("data/profiles", isDirectory: true)
    try FileManager.default.createDirectory(at: newData, withIntermediateDirectories: true)
    try Data("{\"current\":\"default\",\"new\":1}".utf8).write(
      to: newData.appendingPathComponent("profiles.json"))

    let restarted = try restart()
    XCTAssertEqual(
      restarted.files, ["data/profiles/profiles.json": "{\"current\":\"default\",\"new\":1}"],
      "现有数据不被覆盖")
    XCTAssertEqual(
      try dataTree(sandbox.overlay)["data/profiles/.trash/p2-1/srs.json"], Data("A2".utf8))
    let saved = try waitFor("list") { restarted.manager.list(completion: $0) }.get().filter {
      $0.kind == "pre-restore"
    }
    XCTAssertEqual(saved.count, 1, "旧数据要能在 App 信息页里恢复")
    XCTAssertEqual(
      try dataTree(restarted.manager.directory(for: try XCTUnwrap(saved.first).id)),
      fixture.currentWithoutTrash)
    XCTAssertEqual(try leftovers(sandbox.overlay), [])

    // 再启动一次：不重复另存
    let again = try restart()
    XCTAssertEqual(
      try waitFor("list") { again.manager.list(completion: $0) }.get().filter {
        $0.kind == "pre-restore"
      }.count, 1)
  }

  /// 两份旧目录：挪回最后一次恢复挪走的那份；另一份有独有内容，另存成快照
  func testPicksTheMostRecentlyMovedDirectoryAmongSeveral() throws {
    let fixture = try makeRestoreFixture()
    let older = sandbox.overlay.appendingPathComponent(".restore-old-A/profiles", isDirectory: true)
    try FileManager.default.createDirectory(at: older, withIntermediateDirectories: true)
    try Data("OLDER".utf8).write(to: older.appendingPathComponent("profiles.json"))
    // 内容的修改时间不可信（快照是 clone，保留原来的时间），要按挪走的先后选
    try FileManager.default.setAttributes(
      [.modificationDate: Date(timeIntervalSince1970: 0)], ofItemAtPath: fixture.store.dataURL.path)
    try moveDataAway(fixture, name: ".restore-old-0")

    let restarted = try restart()
    XCTAssertEqual(try dataTree(sandbox.overlay), fixture.current)
    XCTAssertEqual(try leftovers(sandbox.overlay), [])
    let saved = try waitFor("list") { restarted.manager.list(completion: $0) }.get().filter {
      $0.kind == "pre-restore"
    }
    XCTAssertEqual(
      try saved.map { try dataTree(restarted.manager.directory(for: $0.id)) },
      [["data/profiles/profiles.json": Data("OLDER".utf8)]])
  }

  /// 旧版中断后又用了一阵、又删过档案：两边的回收站合并，同名的不覆盖
  func testTrashIsMergedWithoutOverwriting() throws {
    let fixture = try makeRestoreFixture()
    _ = try makePreRestoreSnapshot(fixture)
    try moveDataAway(fixture)
    let data = sandbox.overlay.appendingPathComponent("data/profiles", isDirectory: true)
    for (name, text) in [
      ("profiles.json", "{\"current\":\"default\"}"), (".trash/p2-1/srs.json", "OTHER"),
      (".trash/p3-1/srs.json", "P3"),
    ] {
      let url = data.appendingPathComponent(name)
      try FileManager.default.createDirectory(
        at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      try Data(text.utf8).write(to: url)
    }
    _ = try restart()
    XCTAssertEqual(
      try dataTree(sandbox.overlay).filter { $0.key.contains("/.trash/") },
      [
        "data/profiles/.trash/p2-1/srs.json": Data("OTHER".utf8),
        "data/profiles/.trash/p2-1-2/srs.json": Data("A2".utf8),
        "data/profiles/.trash/p3-1/srs.json": Data("P3".utf8),
      ])
    XCTAssertEqual(try leftovers(sandbox.overlay), [])
  }

  /// 恢复流程的每个磁盘步骤之后都「拔电」一次：拷下那一刻的磁盘，在拷贝上重启。
  /// 重启后要么完整是恢复前的数据，要么完整是快照内容；回收站都在；恢复前的数据能从快照里找到。
  /// 找回流程自己的每一步再拔一次电，结果也一样
  func testRestoreSurvivesBeingKilledAfterEveryStep() throws {
    try checkKilledAfterEveryStep(
      swap: true,
      expectedSteps: [
        "restore.beforeReplace", "restore.stagedRenamed", "restore.replaced", "settle.trashMoved",
        "settle.markedDisposable",
      ])
  }

  /// 同上，卷不支持交换、退回分两次改名时
  func testTwoStepRestoreSurvivesBeingKilledAfterEveryStep() throws {
    try checkKilledAfterEveryStep(
      swap: false,
      expectedSteps: [
        "restore.beforeReplace", "restore.dataMovedAway", "restore.replaced", "settle.trashMoved",
        "settle.markedDisposable",
      ])
  }

  private func checkKilledAfterEveryStep(swap: Bool, expectedSteps: [String]) throws {
    let fixture = try makeRestoreFixture()
    let manager = SnapshotManager(
      store: fixture.store, snapshotsRoot: sandbox.snapshots, supportsSwap: { _ in swap })
    var images: [DiskImage] = []
    fixture.store.onStep = { [sandbox] step in images.append(DiskImage(sandbox!, step)) }
    let outcome = try waitFor("restore") {
      manager.restore(id: fixture.snapshotId, completion: $0)
    }.get()
    fixture.store.onStep = nil
    XCTAssertEqual(try dataTree(sandbox.overlay), fixture.restored, "没被打断时")
    XCTAssertEqual(try leftovers(sandbox.overlay), [])
    XCTAssertEqual(images.map(\.step), expectedSteps)

    for image in images {
      XCTAssertNil(image.error, image.step)
      var nested: [DiskImage] = []
      let restarted = try restart(overlay: image.overlay, snapshots: image.snapshots) { step in
        nested.append(DiskImage(image.sandbox, "\(image.step) → \(step)"))
      }
      try check(restarted, image)
      for second in nested {
        try check(try restart(overlay: second.overlay, snapshots: second.snapshots), second)
      }
    }

    func check(_ restarted: Restarted, _ image: DiskImage) throws {
      let replaced = !["restore.beforeReplace", "restore.stagedRenamed", "restore.dataMovedAway"]
        .contains(image.step.components(separatedBy: " → ")[0])
      XCTAssertFalse(restarted.pack.fresh, image.step)
      XCTAssertEqual(
        try dataTree(image.overlay), replaced ? fixture.restored : fixture.current, image.step)
      XCTAssertEqual(
        try dataTree(restarted.manager.directory(for: outcome.preRestoreId)),
        fixture.currentWithoutTrash, image.step)
      XCTAssertEqual(
        try leftovers(image.overlay).filter { $0.hasPrefix(".restore-old-") }, [], image.step)
    }
  }

  /// 真实触发回滚失败（分两次改名之间目录变成不可写）：恢复报错；之后同一次运行里的读写先把数据挪回来
  func testFailedRollbackLeavesDataRecoverable() throws {
    let fixture = try makeRestoreFixture()
    let manager = SnapshotManager(
      store: fixture.store, snapshotsRoot: sandbox.snapshots, supportsSwap: { _ in false })
    let overlay = sandbox.overlay
    defer { try? setWritable(overlay, true) }
    fixture.store.onStep = { [self] step in
      if step == "restore.dataMovedAway" { try? setWritable(overlay, false) }
    }
    assertFailure(
      waitFor("restore") { manager.restore(id: fixture.snapshotId, completion: $0) },
      code: StorageErrorCode.io)
    fixture.store.onStep = nil
    XCTAssertTrue(sandbox.warnings.contains { $0.contains("回滚失败") })
    XCTAssertFalse(FileManager.default.fileExists(atPath: fixture.store.dataURL.path))

    // 目录仍不可写：提交失败（页面留着重试），不会另建一个残缺的 data
    assertFailure(
      commit(fixture.store, [.write(path: "data/profiles/default/progress.json", text: "NEW")]),
      code: StorageErrorCode.io)
    try setWritable(overlay, true)
    _ = try commit(
      fixture.store, [.write(path: "data/profiles/default/progress.json", text: "NEW")]
    ).get()
    var expected = fixture.current
    expected["data/profiles/default/progress.json"] = Data("NEW".utf8)
    XCTAssertEqual(try dataTree(overlay), expected)
    _ = try restart()
    XCTAssertEqual(try dataTree(overlay), expected)
    XCTAssertEqual(try leftovers(overlay), [])
  }

  /// 交换失败时 data 原样不动，也不进入「等页面重新加载」状态
  func testFailedSwapLeavesDataUntouched() throws {
    let fixture = try makeRestoreFixture()
    let overlay = sandbox.overlay
    defer { try? setWritable(overlay, true) }
    fixture.store.onStep = { [self] step in
      if step == "restore.stagedRenamed" { try? setWritable(overlay, false) }
    }
    assertFailure(
      waitFor("restore") { fixture.manager.restore(id: fixture.snapshotId, completion: $0) },
      code: StorageErrorCode.io)
    fixture.store.onStep = nil
    try setWritable(overlay, true)
    XCTAssertEqual(try dataTree(overlay), fixture.current)
    XCTAssertNoThrow(
      try commit(fixture.store, [.write(path: "data/x.json", text: "x")]).get())
    _ = try restart()
    XCTAssertEqual(try leftovers(overlay), [])
  }

  // MARK: - 批次里有一条写不成

  /// 写入目标是个非空目录：rename 替换不了，这一条永远写不成
  private func makeUnwritable(_ path: String) throws {
    let url = sandbox.overlay.appendingPathComponent(path, isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    try Data("k".utf8).write(to: url.appendingPathComponent("keep"))
  }

  private func partialCommit(_ store: OverlayStore, _ operations: [OverlayStore.Operation])
    -> Result<OverlayStore.CommitResult, StorageError>
  {
    waitFor("commit partial") {
      store.commit(batchId: "p", operations: operations, partial: true, completion: $0)
    }
  }

  func testPartialCommitSkipsTheFailingOperationAndWritesTheRest() throws {
    let store = sandbox.makeStore()
    try makeUnwritable("data/bad.json")
    let operations: [OverlayStore.Operation] = [
      .write(path: "data/a.json", text: "a"), .write(path: "data/bad.json", text: "bad"),
      .write(path: "data/b.json", text: "bb"), .write(path: "data/bad.json2", text: "前缀相同但无关"),
    ]
    let result = try partialCommit(store, operations).get()
    XCTAssertEqual(result.failures.map(\.index), [1])
    XCTAssertEqual(result.failures.first?.error.code, StorageErrorCode.io)
    XCTAssertTrue(result.failures.first?.error.message.contains("data/bad.json") ?? false)
    XCTAssertEqual(result.bytes, 3 + "前缀相同但无关".utf8.count)
    let tree = try dataTree(sandbox.overlay)
    XCTAssertEqual(tree["data/b.json"], Data("bb".utf8))
    XCTAssertEqual(tree["data/bad.json/keep"], Data("k".utf8), "失败的那条不留临时文件、不动原有内容")
    XCTAssertEqual(tree.count, 4)

    // 没有声明 partial（旧页面）：行为不变，停在失败的那条，整批报错
    assertFailure(
      commit(
        store,
        [.write(path: "data/bad.json", text: "bad"), .write(path: "data/b.json", text: "新")]),
      code: StorageErrorCode.io)
    XCTAssertEqual(try dataTree(sandbox.overlay)["data/b.json"], Data("bb".utf8))
  }

  func testPartialCommitDefersOperationsThatDependOnTheFailedOne() throws {
    let store = sandbox.makeStore()
    _ = try commit(store, [.write(path: "data/profiles/p2/old.json", text: "old")]).get()
    try makeUnwritable("data/profiles/p2/srs.json")
    let batch: [OverlayStore.Operation] = [
      .write(path: "data/profiles/p2/srs.json", text: "srs"),  // 0 失败
      .rename(from: "data/profiles/p2", to: "data/profiles/.trash/p2-1"),  // 1 要等 0
      .write(path: "data/profiles/p2/new.json", text: "new"),  // 2 要等 1，否则会被一起搬走
      .write(path: "data/profiles/.trash/p2-1/note.json", text: "n"),  // 3 要等 1
      .write(path: "data/profiles/p3/srs.json", text: "p3"),  // 4 无关
      .rename(from: "data/profiles/p3", to: "data/profiles/p4"),  // 5 只依赖 4
    ]
    let result = try partialCommit(store, batch).get()
    XCTAssertEqual(result.failures.map(\.index), [0, 1, 2, 3])
    XCTAssertEqual(Set(result.failures.map(\.error.code)), [StorageErrorCode.io])
    XCTAssertEqual(
      Set(try dataTree(sandbox.overlay).keys),
      [
        "data/profiles/p2/old.json", "data/profiles/p2/srs.json/keep", "data/profiles/p4/srs.json",
      ])

    // 障碍消除后按原来的顺序重发没执行的几条，结果和一次成功的一样
    try FileManager.default.removeItem(
      at: sandbox.overlay.appendingPathComponent("data/profiles/p2/srs.json"))
    XCTAssertEqual(
      try partialCommit(store, result.failures.map { batch[$0.index] }).get().failures.count, 0)
    XCTAssertEqual(
      try dataTree(sandbox.overlay),
      [
        "data/profiles/.trash/p2-1/old.json": Data("old".utf8),
        "data/profiles/.trash/p2-1/srs.json": Data("srs".utf8),
        "data/profiles/.trash/p2-1/note.json": Data("n".utf8),
        "data/profiles/p2/new.json": Data("new".utf8),
        "data/profiles/p4/srs.json": Data("p3".utf8),
      ])
  }

  /// 整批失败的几种情况，partial 时语义也不变
  func testPartialCommitKeepsWholeBatchErrors() throws {
    let store = sandbox.makeStore()
    try makeUnwritable("data/bad.json")
    // 一条都没写成：整批报错，错误码取第一条的
    assertFailure(
      partialCommit(store, [.write(path: "data/bad.json", text: "x")]), code: StorageErrorCode.io)
    // 路径不合法：整批未执行
    assertFailure(
      partialCommit(
        store, [.write(path: "data/ok.json", text: "1"), .write(path: "../evil.json", text: "x")]),
      code: StorageErrorCode.path)
    XCTAssertNil(try dataTree(sandbox.overlay)["data/ok.json"])
    // 空批次不算失败
    XCTAssertEqual(try partialCommit(store, []).get().failures.count, 0)
    // 快照刚恢复：整批拒绝
    waitForQueue(store) { store.blockCommitsUntilReloadOnQueue() }
    assertFailure(
      partialCommit(store, [.write(path: "data/ok.json", text: "1")]),
      code: StorageErrorCode.restored)
  }

  // MARK: - 工具

  private func waitForQueue(_ store: OverlayStore, _ work: @escaping () -> Void) {
    XCTAssertNoThrow(try waitFor("queue") { store.perform("queue", work, completion: $0) }.get())
  }

  private struct RestoreFixture {
    let store: OverlayStore
    let manager: SnapshotManager
    let snapshotId: String
    /// 恢复前的 data（含回收站）
    let current: [String: Data]
    var currentWithoutTrash: [String: Data] { current.filter { !$0.key.contains("/.trash/") } }
    /// 恢复完成后应有的 data：快照内容 + 恢复前的回收站
    let restored: [String: Data]
  }

  /// 状态 A 做成手动快照，再改成状态 B（当前数据），B 里有一份回收站
  private func makeRestoreFixture() throws -> RestoreFixture {
    let store = sandbox.makeStore()
    let manager = SnapshotManager(store: store, snapshotsRoot: sandbox.snapshots)
    _ = try commit(
      store,
      [
        .write(path: "data/profiles/profiles.json", text: "{\"current\":\"default\"}"),
        .write(path: "data/profiles/default/progress.json", text: "A"),
        .write(path: "data/profiles/p2/srs.json", text: "A2"),
      ]
    ).get()
    let snapshotId = try waitFor("manual") {
      manager.createSnapshot(reason: "manual", completion: $0)
    }.get().id
    let snapshot = try dataTree(manager.directory(for: snapshotId))
    _ = try commit(
      store,
      [
        .write(path: "data/profiles/default/progress.json", text: "REAL"),
        .write(path: "data/profiles/default/new.json", text: "new"),
        .rename(from: "data/profiles/p2", to: "data/profiles/.trash/p2-1"),
      ]
    ).get()
    let current = try dataTree(sandbox.overlay)
    let trash = current.filter { $0.key.contains("/.trash/") }
    XCTAssertEqual(trash.count, 1)
    return RestoreFixture(
      store: store, manager: manager, snapshotId: snapshotId, current: current,
      restored: snapshot.merging(trash) { $1 })
  }

  private func moveDataAway(_ fixture: RestoreFixture, name: String = ".restore-old-X") throws {
    try FileManager.default.moveItem(
      at: fixture.store.dataURL, to: sandbox.overlay.appendingPathComponent(name))
  }

  private func makePreRestoreSnapshot(_ fixture: RestoreFixture) throws -> String {
    try waitFor("pre-restore") { done in
      fixture.store.perform(
        "pre-restore", { try fixture.manager.createOnQueue(kind: .preRestore, prune: false) },
        completion: done)
    }.get()
  }

  private struct Restarted {
    let store: OverlayStore
    let manager: SnapshotManager
    let pack: OverlayStore.OverlayPack
    /// overlay 包里的文件
    let files: [String: String]
  }

  private func restart(
    overlay: URL? = nil, snapshots: URL? = nil, onStep: ((String) -> Void)? = nil
  ) throws -> Restarted {
    let store = OverlayStore(
      rootURL: overlay ?? sandbox.overlay, callbackQueue: sandbox.callbackQueue)
    store.onStep = onStep
    let manager = SnapshotManager(store: store, snapshotsRoot: snapshots ?? sandbox.snapshots)
    _ = try waitFor("daily") { manager.ensureDailySnapshot(completion: $0) }.get()
    let pack = try loadPack(store)
    let decoded = try PackTestDecoder.decode(pack.data)
    var files: [String: String] = [:]
    for path in decoded.paths { files[path] = decoded.text(path) }
    return Restarted(store: store, manager: manager, pack: pack, files: files)
  }

  /// root 下 data/ 里的文件（键以 data/ 开头），不含恢复留下的其他目录
  private func dataTree(_ root: URL) throws -> [String: Data] {
    try StorageSandbox.tree(root).filter { $0.key.hasPrefix("data/") }
  }

  /// overlay 根目录下除 data 以外的子项
  private func leftovers(_ overlay: URL) throws -> [String] {
    try FileManager.default.contentsOfDirectory(atPath: overlay.path).filter { $0 != "data" }
  }

  private func setWritable(_ directory: URL, _ writable: Bool) throws {
    try FileManager.default.setAttributes(
      [.posixPermissions: writable ? 0o755 : 0o555], ofItemAtPath: directory.path)
  }
}

/// 某一刻磁盘的拷贝（overlay + Snapshots），用来模拟「恰好此刻被杀」
private final class DiskImage {
  let step: String
  let sandbox: StorageSandbox
  private(set) var error: Error?
  var overlay: URL { sandbox.overlay }
  var snapshots: URL { sandbox.snapshots }

  init(_ source: StorageSandbox, _ step: String) {
    self.step = step
    // 建不出临时目录时测试没有意义，直接崩溃
    sandbox = try! StorageSandbox()
    do {
      try FileManager.default.copyItem(at: source.overlay, to: sandbox.overlay)
      try FileManager.default.copyItem(at: source.snapshots, to: sandbox.snapshots)
    } catch {
      self.error = error
    }
  }

  deinit {
    sandbox.remove()
  }
}
