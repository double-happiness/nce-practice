import XCTest

@testable import NCE

/// T6 原生存储与快照（设计 §5、§8.1、§8.2、§8.4，任务卡 T6 验收 1–5）。
/// 每个用例在独立的临时目录里建 OverlayStore / SnapshotManager，不碰 App 自己的沙盒数据。
/// pack 向量在 Fixtures/ios-pack/（scripts/gen-ios-storage-fixtures.js 生成：T3 的向量 + 用 pack-format.js 编的交叉向量）。
final class StorageTests: XCTestCase {
  private typealias Operation = OverlayStore.Operation
  private var sandbox: StorageSandbox!

  override func setUpWithError() throws {
    sandbox = try StorageSandbox()
  }

  override func tearDown() {
    sandbox.remove()
    sandbox = nil
  }

  // MARK: - 验收 1：commit 后内容一致；同一批次里的 rename 按顺序执行

  func testCommitWritesExactBytesAndLeavesNoTempFiles() throws {
    let store = sandbox.makeStore()
    let large = String(repeating: "进度😀abc\n", count: 50_000)
    let files: [String: String] = [
      "data/profiles/default/progress.json": "{\n  \"attempts\": []\n}",
      "data/profiles/default/empty.json": "",
      "data/profiles/default/ielts.json": large,
      "data/lesson-texts.json": "\u{FEFF}{\"中文\":\"😀\"}",
    ]
    let result = try commit(
      store, files.sorted { $0.key < $1.key }.map { .write(path: $0.key, text: $0.value) }
    ).get()
    XCTAssertEqual(result.bytes, files.values.reduce(0) { $0 + $1.utf8.count })
    XCTAssertEqual(try StorageSandbox.tree(sandbox.overlay), files.mapValues { Data($0.utf8) })

    // 覆盖已有文件：内容是新的，目录里没有残留的临时文件
    _ = try commit(store, [.write(path: "data/profiles/default/progress.json", text: "{\"v\":2}")])
      .get()
    let tree = try StorageSandbox.tree(sandbox.overlay)
    XCTAssertEqual(tree["data/profiles/default/progress.json"], Data("{\"v\":2}".utf8))
    XCTAssertEqual(tree.count, files.count)
    XCTAssertFalse(tree.keys.contains { $0.contains(".tmp.") })
  }

  func testRenamesRunInBatchOrder() throws {
    let store = sandbox.makeStore()
    _ = try commit(
      store, [.write(path: "data/x.json", text: "old"), .write(path: "data/y.json", text: "new")]
    ).get()
    let batch: [Operation] = [
      .write(path: "data/profiles/p2/srs.json", text: "v1"),
      .write(path: "data/profiles/p2/words.json", text: "w"),
      // 档案目录移入回收站（profile.js remove），之后同名目录重新出现
      .rename(from: "data/profiles/p2", to: "data/profiles/.trash/p2-1"),
      .write(path: "data/profiles/p2/srs.json", text: "v2"),
      .write(path: "data/a.json", text: "A1"),
      .rename(from: "data/a.json", to: "data/b.json"),
      .write(path: "data/a.json", text: "A2"),
      // 目标的父目录不存在时自动创建
      .rename(from: "data/b.json", to: "data/c/d.json"),
      // 目标文件已存在时被替换（POSIX rename 语义）
      .rename(from: "data/y.json", to: "data/x.json"),
    ]
    _ = try commit(store, batch).get()
    XCTAssertEqual(
      try StorageSandbox.tree(sandbox.overlay),
      [
        "data/profiles/.trash/p2-1/srs.json": Data("v1".utf8),
        "data/profiles/.trash/p2-1/words.json": Data("w".utf8),
        "data/profiles/p2/srs.json": Data("v2".utf8),
        "data/a.json": Data("A2".utf8),
        "data/c/d.json": Data("A1".utf8),
        "data/x.json": Data("new".utf8),
      ])
  }

  func testReplayingABatchGivesTheSameResult() throws {
    let store = sandbox.makeStore()
    let batch: [Operation] = [
      .write(path: "data/profiles/p2/srs.json", text: "v1"),
      .rename(from: "data/profiles/p2", to: "data/profiles/.trash/p2-1"),
      .write(path: "data/profiles/p2/srs.json", text: "v2"),
      .write(path: "data/m.json", text: "m"),
      .rename(from: "data/m.json", to: "data/n.json"),
    ]
    _ = try commit(store, batch, batchId: "b1").get()
    let once = try StorageSandbox.tree(sandbox.overlay)
    // 超时后 JS 重发同一批次：结果必须一样（目标已存在的 rename 以源为准替换）
    _ = try commit(store, batch, batchId: "b1").get()
    XCTAssertEqual(try StorageSandbox.tree(sandbox.overlay), once)

    // 只含 rename 的批次重放：源已不存在，按「已执行」跳过并记警告
    _ = try commit(store, [.rename(from: "data/n.json", to: "data/o.json")], batchId: "b2").get()
    let replay = try commit(store, [.rename(from: "data/n.json", to: "data/o.json")], batchId: "b2")
      .get()
    XCTAssertEqual(replay.skippedRenames, 1)
    XCTAssertTrue(sandbox.warnings.contains { $0.contains("data/n.json") })
    XCTAssertEqual(try StorageSandbox.tree(sandbox.overlay)["data/o.json"], Data("m".utf8))
  }

  // MARK: - 验收 2：拒绝非法路径

  func testPathValidation() {
    let illegal = [
      "", "/data/x.json", "/etc/passwd", "../data/x.json", "data/../x.json", "data/a/../../x.json",
      "data/..", "lib/x.js", "x.json", "data", "data/", "data//x.json", "data/./x.json",
      "data\\x.json", "data/a\u{0}.json", "data/a\nb.json", "data/a\u{7F}.json",
      "data/" + String(repeating: "a", count: 252),
    ]
    for path in illegal {
      XCTAssertThrowsError(try OverlayStore.validate(path: path), path.debugDescription) {
        XCTAssertEqual(($0 as? StorageError)?.code, StorageErrorCode.path, path.debugDescription)
      }
    }
    let legal = [
      "data/x.json", "data/profiles/default/progress.json", "data/profiles/.trash/p1-1/srs.json",
      "data/中文/😀.json", "data/" + String(repeating: "a", count: 251),
    ]
    for path in legal {
      XCTAssertNoThrow(try OverlayStore.validate(path: path), path)
    }
  }

  func testIllegalPathRejectsTheWholeBatch() throws {
    let store = sandbox.makeStore()
    let escape = sandbox.root.appendingPathComponent("evil.json")
    assertFailure(
      commit(
        store, [.write(path: "data/ok.json", text: "1"), .write(path: "../evil.json", text: "x")]),
      code: StorageErrorCode.path)
    assertFailure(
      commit(
        store,
        [.write(path: "data/ok.json", text: "1"), .rename(from: "data/ok.json", to: "/tmp/x")]),
      code: StorageErrorCode.path)
    assertFailure(
      commit(store, [.write(path: "lib/data.js", text: "x")]), code: StorageErrorCode.path)
    // 整批未执行：合法的那条也没有落盘，overlay 外面也没有文件
    XCTAssertFalse(FileManager.default.fileExists(atPath: sandbox.overlay.path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: escape.path))
  }

  func testSymlinkEscapeIsRejected() throws {
    let store = sandbox.makeStore()
    let outside = sandbox.root.appendingPathComponent("outside", isDirectory: true)
    try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
    let secret = outside.appendingPathComponent("secret.json")
    try Data("secret".utf8).write(to: secret)
    _ = try commit(store, [.write(path: "data/real.json", text: "r")]).get()
    let data = sandbox.overlay.appendingPathComponent("data")
    try FileManager.default.createSymbolicLink(
      at: data.appendingPathComponent("link"), withDestinationURL: outside)
    try FileManager.default.createSymbolicLink(
      at: data.appendingPathComponent("file-link.json"), withDestinationURL: secret)

    assertFailure(
      commit(store, [.write(path: "data/link/x.json", text: "x")]), code: StorageErrorCode.path)
    assertFailure(
      commit(store, [.write(path: "data/file-link.json", text: "x")]), code: StorageErrorCode.path)
    assertFailure(
      commit(store, [.rename(from: "data/link", to: "data/moved")]), code: StorageErrorCode.path)
    assertFailure(
      commit(store, [.rename(from: "data/real.json", to: "data/link/y.json")]),
      code: StorageErrorCode.path)
    XCTAssertEqual(
      try FileManager.default.contentsOfDirectory(atPath: outside.path), ["secret.json"])
    XCTAssertEqual(try Data(contentsOf: secret), Data("secret".utf8))

    // 装载 overlay 时不跟随符号链接，只装真实文件
    let pack = try loadPack(store)
    XCTAssertEqual(try PackTestDecoder.decode(pack.data).paths, ["data/real.json"])
    XCTAssertEqual(Set(pack.skipped), ["data/link", "data/file-link.json"])
  }

  func testBridgeMapsArgumentsAndErrorCodes() throws {
    let store = sandbox.makeStore()
    let bridge = StorageBridge(
      store: store, snapshots: SnapshotManager(store: store, snapshotsRoot: sandbox.snapshots))
    func call(_ op: String, _ args: [String: Any]) -> BridgeResult {
      let expectation = expectation(description: op)
      var outcome: BridgeResult?
      bridge.handle(BridgeCall(op: op, args: args)) {
        outcome = $0
        expectation.fulfill()
      }
      wait(for: [expectation], timeout: 10)
      return outcome ?? .failure(.io("超时"))
    }
    func code(_ result: BridgeResult) -> String? {
      if case .failure(let error) = result { return error.code }
      return nil
    }

    XCTAssertEqual(code(call("fs.commit", [:])), BridgeErrorCode.badArgs)
    XCTAssertEqual(code(call("fs.commit", ["batchId": "b", "ops": "x"])), BridgeErrorCode.badArgs)
    XCTAssertEqual(
      code(call("fs.commit", ["batchId": "b", "ops": [["op": "delete", "path": "data/a.json"]]])),
      BridgeErrorCode.badArgs)
    XCTAssertEqual(
      code(call("fs.commit", ["batchId": "b", "ops": [["op": "write", "path": "data/a.json"]]])),
      BridgeErrorCode.badArgs)
    XCTAssertEqual(
      code(
        call(
          "fs.commit", ["batchId": "b", "ops": [["op": "write", "path": "../a.json", "text": ""]]])),
      BridgeErrorCode.path)
    XCTAssertEqual(code(call("fs.snapshot", ["reason": "other"])), BridgeErrorCode.badArgs)
    XCTAssertEqual(
      code(call("fs.snapshots.restore", ["id": "daily/1999-01-01"])), BridgeErrorCode.notFound)

    let ok = call(
      "fs.commit",
      [
        "batchId": "b1",
        "ops": [["op": "write", "path": "data/profiles/default/a.json", "text": "中"]],
      ])
    guard case .success(let value) = ok, let reply = value as? [String: Any] else {
      return XCTFail("fs.commit 应成功：\(ok)")
    }
    XCTAssertEqual(reply["batchId"] as? String, "b1")
    XCTAssertEqual(reply["bytes"] as? Int, 3)
    _ = call(
      "fs.commit",
      [
        "batchId": "b2",
        "ops": [
          ["op": "rename", "from": "data/profiles/default", "to": "data/profiles/.trash/d-1"]
        ],
      ])

    // partial：写不成的那条用 failed 回报，其余照常落盘；没声明 partial 时整批报错（旧页面看不懂 failed）
    let blocked = sandbox.overlay.appendingPathComponent("data/blocked.json", isDirectory: true)
    try FileManager.default.createDirectory(at: blocked, withIntermediateDirectories: true)
    let blocker = blocked.appendingPathComponent(".tmp.keep")
    try Data().write(to: blocker)
    let mixed: [[String: String]] = [
      ["op": "write", "path": "data/blocked.json", "text": "x"],
      ["op": "write", "path": "data/profiles/.trash/d-1/b.json", "text": ""],
    ]
    guard
      case .success(let partialValue) = call(
        "fs.commit", ["batchId": "b3", "ops": mixed, "partial": true]),
      let partialReply = partialValue as? [String: Any],
      let failed = partialReply["failed"] as? [[String: Any]]
    else { return XCTFail("partial 的 fs.commit 应成功并带 failed") }
    XCTAssertEqual(failed.map { $0["index"] as? Int }, [0])
    XCTAssertEqual(failed.first?["code"] as? String, BridgeErrorCode.io)
    XCTAssertNotNil(failed.first?["message"] as? String)
    XCTAssertEqual(code(call("fs.commit", ["batchId": "b4", "ops": mixed])), BridgeErrorCode.io)
    XCTAssertNil(reply["failed"], "全部落盘时没有 failed")
    try FileManager.default.removeItem(at: blocked)

    guard case .success(let statsValue) = call("fs.stats", [:]),
      let stats = statsValue as? [String: Any]
    else { return XCTFail("fs.stats 应成功") }
    XCTAssertEqual(stats["files"] as? Int, 0)
    XCTAssertEqual(stats["trashBytes"] as? Int64, 3)
    XCTAssertEqual(stats["snapshotBytes"] as? Int64, 0)

    guard case .success(let created) = call("fs.snapshot", ["reason": "manual"]),
      let snapshot = created as? [String: Any], let id = snapshot["id"] as? String
    else { return XCTFail("fs.snapshot 应成功") }
    XCTAssertEqual(snapshot["path"] as? String, "Snapshots/\(id)")
    guard case .success(let listValue) = call("fs.snapshots.list", [:]),
      let items = (listValue as? [String: Any])?["items"] as? [[String: Any]]
    else { return XCTFail("fs.snapshots.list 应成功") }
    XCTAssertEqual(items.map { $0["id"] as? String }, [id])
    XCTAssertEqual(items.first?["kind"] as? String, "manual")
    XCTAssertNotNil(items.first?["createdAt"] as? Int64)
  }

  // MARK: - 验收 3：overlay pack（fresh 标记、与 T3 向量互相解码）

  func testFreshPackWhenOverlayDirectoryIsMissing() throws {
    let store = sandbox.makeStore()
    let pack = try loadPack(store)
    XCTAssertTrue(pack.fresh)
    // 与 pack-format.js 编出的 overlay-fresh-empty.pack 逐字节相同
    XCTAssertEqual(pack.data, try StorageFixtures.data("overlay-fresh-empty.pack"))
    XCTAssertTrue(PackTestDecoder.isBool(try PackTestDecoder.decode(pack.data).manifest["fresh"]))
    // 装载不会创建 overlay 目录（首次 commit 才创建）
    XCTAssertFalse(FileManager.default.fileExists(atPath: sandbox.overlay.path))
    try exportForJS("fresh-missing", pack)

    // data 目录存在但没有可装载的文件（例如恢复了一份空快照）：同样是 fresh，允许首启初始化
    try FileManager.default.createDirectory(
      at: sandbox.overlay.appendingPathComponent("data/profiles/.trash/p-1"),
      withIntermediateDirectories: true)
    XCTAssertTrue(try loadPack(store).fresh)
  }

  func testOverlayPackMatchesJSEncodingOfTheSameTree() throws {
    let store = sandbox.makeStore()
    let cross = try StorageFixtures.json("t6-cross.json")
    let tree = try XCTUnwrap(cross["tree"] as? [String: String])
    _ = try commit(store, tree.map { .write(path: $0.key, text: $0.value) }).get()
    // 不该装载的噪声：回收站、损坏备份、store.js 的临时文件、原生原子写的残留临时文件
    _ = try commit(
      store,
      [
        .write(path: "data/profiles/.trash/p9-1/srs.json", text: "[]"),
        .write(path: "data/profiles/default/progress.json.corrupt.1.0", text: "{bad"),
      ]
    ).get()
    let defaultDir = sandbox.overlay.appendingPathComponent("data/profiles/default")
    let jsTemp = defaultDir.appendingPathComponent("ui.json.tmp.123.0")
    let nativeTemp = defaultDir.appendingPathComponent("progress.json.tmp.native-LEFTOVER")
    try Data("tmp".utf8).write(to: jsTemp)
    try Data("tmp".utf8).write(to: nativeTemp)

    let pack = try loadPack(store)
    XCTAssertFalse(pack.fresh)
    XCTAssertEqual(pack.files, tree.count)
    XCTAssertEqual(
      pack.data, try StorageFixtures.data("t6-overlay-store.pack"), "与 pack-format.js 的编码不一致")
    XCTAssertEqual(
      try PackTestDecoder.decode(pack.data).paths,
      tree.keys.sorted { $0.utf16.lexicographicallyPrecedes($1.utf16) })
    XCTAssertFalse(FileManager.default.fileExists(atPath: nativeTemp.path), "原生残留临时文件应被清理")
    XCTAssertTrue(FileManager.default.fileExists(atPath: jsTemp.path), "不是原生的临时文件不动")
    try exportForJS("overlay-store-tree", pack)
  }

  func testOverlayPackRoundTripsUnicodePathsAndContent() throws {
    let store = sandbox.makeStore()
    let files: [(String, String)] = [
      ("data/中文 目录/档案.json", "\u{FEFF}{\"bom\":true}\r\n"),
      ("data/emoji/😀👤.json", "😀\u{0}\t end"),
      ("data/profiles/p\"q/x.json", "\"引号\""),
      ("data/empty.json", ""),
    ]
    _ = try commit(store, files.map { .write(path: $0.0, text: $0.1) }).get()
    let pack = try loadPack(store)
    let decoded = try PackTestDecoder.decode(pack.data)
    let expected = files.sorted { $0.0.utf16.lexicographicallyPrecedes($1.0.utf16) }
    XCTAssertEqual(decoded.paths, expected.map(\.0))
    XCTAssertEqual(decoded.entries.map(\.data), expected.map { Data($0.1.utf8) })
    XCTAssertEqual(decoded.manifest["kind"] as? String, "overlay")
    try exportForJS("unicode", pack)
  }

  func testPackWriterMatchesJSEncoderOnVectors() throws {
    let vectors = try XCTUnwrap(try StorageFixtures.json("vectors.json")["ok"] as? [[String: Any]])
    XCTAssertEqual(vectors.count, 4)
    for vector in vectors {
      let name = try XCTUnwrap(vector["file"] as? String)
      let manifest = try XCTUnwrap(vector["manifest"] as? [String: Any])
      let files = try XCTUnwrap(vector["files"] as? [String: String])
      let entries = try XCTUnwrap(manifest["entries"] as? [[String: Any]]).map {
        PackWriter.Entry(
          path: $0["path"] as? String ?? "", kind: $0["kind"] as? String ?? "",
          text: files[$0["path"] as? String ?? ""] ?? "")
      }
      let encoded = try PackWriter.encode(entries: entries, meta: try meta(manifest))
      let expected = try StorageFixtures.data(name)
      let payloadOffset = try XCTUnwrap(vector["payloadOffset"] as? Int)
      let ownOffset = try PackTestDecoder.decode(encoded).payloadOffset
      // 契约要求 payload 逐字节一致（manifest 只要求语义一致）
      XCTAssertEqual(encoded[ownOffset...], expected[payloadOffset...], name)
      XCTAssertEqual(
        PackWriter.sha1Hex(Data(encoded[ownOffset...])), vector["payloadSha1"] as? String, name)
      if name != "overlay-native-style.pack" {
        // pack-format.js 编出的向量：连 manifest 一起逐字节相同
        XCTAssertEqual(encoded, expected, name)
      }
    }

    // 交叉向量：JSON 转义（引号、反斜杠、控制字符、U+2028）、非 ASCII 与 NFD 路径、BOM/NUL 内容、空文件、给定顺序
    let cross = try XCTUnwrap(
      try StorageFixtures.json("t6-cross.json")["vectors"] as? [[String: Any]])
    XCTAssertEqual(cross.count, 3)
    for vector in cross {
      let name = try XCTUnwrap(vector["file"] as? String)
      // 原文取 base64：JSONSerialization 会吞掉字符串开头的 U+FEFF
      let entries = try XCTUnwrap(vector["entries"] as? [[String: String]]).map {
        PackWriter.Entry(
          path: $0["path"] ?? "", kind: $0["kind"] ?? "",
          data: Data(base64Encoded: $0["base64"] ?? "") ?? Data())
      }
      let encoded = try PackWriter.encode(
        entries: entries, meta: try meta(try XCTUnwrap(vector["meta"] as? [String: Any])))
      XCTAssertEqual(encoded, try StorageFixtures.data(name), name)
    }
  }

  func testDecodesT3Vectors() throws {
    let index = try StorageFixtures.json("vectors.json")
    for vector in try XCTUnwrap(index["ok"] as? [[String: Any]]) {
      let name = try XCTUnwrap(vector["file"] as? String)
      let decoded = try PackTestDecoder.decode(try StorageFixtures.data(name))
      XCTAssertEqual(decoded.manifest as NSDictionary, vector["manifest"] as? NSDictionary, name)
      let files = try XCTUnwrap(vector["files"] as? [String: String])
      XCTAssertEqual(decoded.entries.count, files.count, name)
      for (path, text) in files {
        XCTAssertEqual(decoded.text(path), text, "\(name) \(path)")
      }
    }
    for vector in try XCTUnwrap(index["bad"] as? [[String: Any]]) {
      let name = try XCTUnwrap(vector["file"] as? String)
      XCTAssertThrowsError(try PackTestDecoder.decode(try StorageFixtures.data(name)), name) {
        XCTAssertEqual(
          ($0 as? PackTestDecoder.DecodeError)?.code, vector["expectCode"] as? String, name)
      }
    }
  }

  func testPackWriterRejectsWhatPackFormatRejects() {
    func code(_ entries: [PackWriter.Entry], _ meta: PackWriter.Meta) -> String? {
      do {
        _ = try PackWriter.encode(entries: entries, meta: meta)
        return nil
      } catch {
        return (error as? PackError)?.code
      }
    }
    let overlay = PackWriter.Meta.overlay(fresh: false)
    XCTAssertEqual(code([], PackWriter.Meta(kind: .overlay, fresh: nil)), "E_PACK_INPUT")
    XCTAssertEqual(code([.init(path: "lib/a.js", kind: "data", text: "")], overlay), "E_PACK_INPUT")
    XCTAssertEqual(
      code([.init(path: "data/a.json", kind: "content", text: "")], overlay), "E_PACK_INPUT")
    XCTAssertEqual(
      code(
        [
          .init(path: "data/a.json", kind: "data", text: ""),
          .init(path: "data/a.json", kind: "data", text: ""),
        ], overlay),
      "E_PACK_INPUT")
    XCTAssertEqual(
      code([.init(path: "data/a.json", kind: "data", data: Data([0xC3, 0x28]))], overlay),
      "E_PACK_INPUT")
    XCTAssertEqual(code([], PackWriter.Meta(kind: .app, buildId: nil, fresh: nil)), "E_PACK_INPUT")
    // NFC 与 NFD 是两个不同的路径（JS 按 UTF-16 比较），不算重复
    XCTAssertNil(
      code(
        [
          .init(path: "data/\u{E9}.json", kind: "data", text: ""),
          .init(path: "data/e\u{301}.json", kind: "data", text: ""),
        ], overlay))
  }

  func testInvalidUTF8FileFailsTheWholePack() throws {
    let store = sandbox.makeStore()
    _ = try commit(store, [.write(path: "data/ok.json", text: "{}")]).get()
    try Data([0xC3, 0x28]).write(to: sandbox.overlay.appendingPathComponent("data/bad.json"))
    // 不能跳过：跳过后页面会把它当成不存在并在下次保存时覆盖。失败让页面进入 fatal（§5.3-7）
    assertFailure(
      waitFor("loadOverlayPack") { store.loadOverlayPack(completion: $0) },
      code: StorageErrorCode.io)
  }

  func testPackRouteServesOverlayWithFreshHeader() throws {
    let store = sandbox.makeStore()
    func serve(_ method: String) -> NativeRouteResponse? {
      let expectation = expectation(description: method)
      var response: NativeRouteResponse?
      StorageBridge.servePack(
        store: store,
        request: NativeRouteRequest(
          method: method, path: StorageBridge.packRoutePath, query: [:], headers: [:])
      ) {
        response = $0
        expectation.fulfill()
      }
      wait(for: [expectation], timeout: 10)
      return response
    }
    let fresh = try XCTUnwrap(serve("GET"))
    XCTAssertEqual(fresh.status, 200)
    XCTAssertEqual(fresh.headers["X-NCE-Overlay"], "fresh")
    XCTAssertEqual(fresh.body, try StorageFixtures.data("overlay-fresh-empty.pack"))
    XCTAssertEqual(try XCTUnwrap(serve("POST")).status, 405)

    _ = try commit(
      store, [.write(path: "data/profiles/profiles.json", text: "{\"current\":\"default\"}")]
    ).get()
    let existing = try XCTUnwrap(serve("GET"))
    XCTAssertEqual(existing.headers["X-NCE-Overlay"], "existing")
    XCTAssertEqual(try PackTestDecoder.decode(existing.body).paths, ["data/profiles/profiles.json"])
  }

  // MARK: - 验收 4：并发的写和读严格按 FIFO 执行

  func testInterleavedWritesAndReadsRunInFIFOOrder() throws {
    let store = sandbox.makeStore()
    let rounds = 40
    var seen: [Int: String] = [:]
    var completions: [Int] = []
    let done = expectation(description: "all")
    done.expectedFulfillmentCount = rounds * 2
    // 一口气全部入队、不等回调：每次读都必须正好看到它前面那次写
    for round in 0..<rounds {
      store.commit(
        batchId: "w\(round)", operations: [.write(path: "data/counter.json", text: "\(round)")]
      ) {
        if case .failure(let error) = $0 { XCTFail("\(error)") }
        completions.append(round * 2)
        done.fulfill()
      }
      store.loadOverlayPack { result in
        seen[round] = (try? result.get()).flatMap {
          try? PackTestDecoder.decode($0.data).text("data/counter.json")
        }
        completions.append(round * 2 + 1)
        done.fulfill()
      }
    }
    wait(for: [done], timeout: 30)
    for round in 0..<rounds {
      XCTAssertEqual(seen[round], "\(round)", "第 \(round) 次读")
    }
    XCTAssertEqual(completions, Array(0..<(rounds * 2)))
  }

  func testConcurrentSubmittersAreServedInArrivalOrder() throws {
    let store = sandbox.makeStore()
    let total = 150
    let submitLock = NSLock()
    var nextTicket = 0
    // 回调都在 sandbox 的串行队列上，不用再加锁
    var finished: [Int] = []
    var reads: [Int: (counter: String?, logs: Int)] = [:]
    var isWrite: [Int: Bool] = [:]
    let done = expectation(description: "all")
    done.expectedFulfillmentCount = total

    DispatchQueue.concurrentPerform(iterations: total) { index in
      // 锁内取号并入队：取号顺序就是到达顺序
      submitLock.lock()
      defer { submitLock.unlock() }
      let ticket = nextTicket
      nextTicket += 1
      if index % 3 == 0 {
        isWrite[ticket] = false
        store.loadOverlayPack { result in
          let decoded = (try? result.get()).flatMap { try? PackTestDecoder.decode($0.data) }
          reads[ticket] = (
            decoded?.text("data/counter.json"),
            decoded?.paths.filter { $0.hasPrefix("data/log/") }.count ?? -1
          )
          finished.append(ticket)
          done.fulfill()
        }
      } else {
        isWrite[ticket] = true
        store.commit(
          batchId: "t\(ticket)",
          operations: [
            .write(path: "data/counter.json", text: "\(ticket)"),
            .write(path: "data/log/\(ticket).json", text: "{}"),
          ]
        ) { result in
          if case .failure(let error) = result { XCTFail("\(error)") }
          finished.append(ticket)
          done.fulfill()
        }
      }
    }
    wait(for: [done], timeout: 60)
    XCTAssertEqual(finished, Array(0..<total), "完成顺序必须等于到达顺序")
    for (ticket, read) in reads {
      let earlierWrites = (0..<ticket).filter { isWrite[$0] == true }
      XCTAssertEqual(read.counter, earlierWrites.last.map(String.init), "读 #\(ticket)")
      XCTAssertEqual(read.logs, earlierWrites.count, "读 #\(ticket)")
    }
  }

  func testSnapshotsShareTheFIFOQueueAndDailyDoesNotBlock() throws {
    let store = sandbox.makeStore()
    let manager = SnapshotManager(store: store, snapshotsRoot: sandbox.snapshots)
    _ = try commit(store, [.write(path: "data/v.json", text: "v0")]).get()

    // 先用一个工作项卡住串行队列：ensureDailySnapshot 若是同步的，这里会卡死
    let gate = DispatchSemaphore(value: 0)
    store.perform("gate", { gate.wait() }) { _ in }
    store.commit(batchId: "v1", operations: [.write(path: "data/v.json", text: "v1")]) { _ in }
    var manualId: String?
    let manualDone = expectation(description: "manual")
    manager.createSnapshot(reason: "manual") {
      manualId = try? $0.get().id
      manualDone.fulfill()
    }
    store.commit(batchId: "v2", operations: [.write(path: "data/v.json", text: "v2")]) { _ in }
    let started = Date()
    try manager.ensureDailySnapshot()
    XCTAssertLessThan(Date().timeIntervalSince(started), 0.5, "ensureDailySnapshot 应立即返回")
    gate.signal()

    // 装载排在每日快照之后：此时每日快照一定已经做完
    _ = try loadPack(store)
    wait(for: [manualDone], timeout: 10)
    let manual = try XCTUnwrap(manualId)
    XCTAssertEqual(
      try StorageSandbox.tree(manager.directory(for: manual))["data/v.json"], Data("v1".utf8))
    let daily = try XCTUnwrap(
      try waitFor("list") { manager.list(completion: $0) }.get().first { $0.kind == "daily" })
    XCTAssertEqual(
      try StorageSandbox.tree(manager.directory(for: daily.id))["data/v.json"], Data("v2".utf8))
  }

  // MARK: - 验收 5：每日快照保留 7 份；恢复前自动 pre-restore；恢复后目录一致

  func testDailySnapshotKeepsSevenDays() throws {
    let store = sandbox.makeStore()
    let clock = TestClock(utc(2026, 12, 1))
    let manager = SnapshotManager(
      store: store, snapshotsRoot: sandbox.snapshots, clock: clock.read, timeZone: utcZone)
    _ = try commit(store, [.write(path: "data/x.json", text: "day0")]).get()
    for day in 1...9 {
      clock.set(utc(2026, 12, day, hour: 9))
      _ = try commit(store, [.write(path: "data/x.json", text: "day\(day)")]).get()
      let id = try waitFor("daily \(day)") { manager.ensureDailySnapshot(completion: $0) }.get()
      XCTAssertEqual(id, String(format: "daily/2026-12-%02d", day))
      // 同一天再启动：不再做
      clock.set(utc(2026, 12, day, hour: 21))
      XCTAssertNil(try waitFor("daily again") { manager.ensureDailySnapshot(completion: $0) }.get())
    }
    let daily = try FileManager.default.contentsOfDirectory(
      atPath: sandbox.snapshots.appendingPathComponent("daily").path
    ).sorted()
    XCTAssertEqual(daily, (3...9).map { String(format: "2026-12-%02d", $0) })
    XCTAssertEqual(
      try StorageSandbox.tree(manager.directory(for: "daily/2026-12-09")),
      ["data/x.json": Data("day9".utf8)])
  }

  func testDailySnapshotSkipsWithoutDataAndExcludesTrashAndTemp() throws {
    let store = sandbox.makeStore()
    let manager = SnapshotManager(store: store, snapshotsRoot: sandbox.snapshots)
    XCTAssertNil(try waitFor("daily") { manager.ensureDailySnapshot(completion: $0) }.get())
    XCTAssertFalse(FileManager.default.fileExists(atPath: sandbox.snapshots.path))

    _ = try commit(
      store,
      [
        .write(path: "data/profiles/default/progress.json", text: "p"),
        .write(path: "data/profiles/default/progress.json.corrupt.1.0", text: "bad"),
        .write(path: "data/profiles/.trash/p1-1/srs.json", text: "t"),
      ]
    ).get()
    try Data("tmp".utf8).write(
      to: sandbox.overlay.appendingPathComponent("data/profiles/default/ui.json.tmp.1.0"))
    let id = try XCTUnwrap(
      try waitFor("daily") { manager.ensureDailySnapshot(completion: $0) }.get())
    XCTAssertEqual(
      Set(try StorageSandbox.tree(manager.directory(for: id)).keys),
      ["data/profiles/default/progress.json", "data/profiles/default/progress.json.corrupt.1.0"])
  }

  func testRestoreMakesPreRestoreSnapshotAndMatchesTheSnapshot() throws {
    let store = sandbox.makeStore()
    let clock = TestClock(utc(2026, 12, 16, hour: 10))
    let manager = SnapshotManager(
      store: store, snapshotsRoot: sandbox.snapshots, clock: clock.read, timeZone: utcZone)
    let isTrash: (String) -> Bool = { $0.contains("/.trash/") }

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
    XCTAssertEqual(snapshotId, "manual-20261216-100000")

    clock.set(utc(2026, 12, 16, hour: 11))
    _ = try commit(
      store,
      [
        .write(path: "data/profiles/default/progress.json", text: "B"),
        .write(path: "data/profiles/default/new.json", text: "new"),
        .rename(from: "data/profiles/p2", to: "data/profiles/.trash/p2-1"),
        .write(path: "data/lesson-texts.json", text: "{}"),
      ]
    ).get()
    let stateB = try StorageSandbox.tree(store.dataURL, excluding: isTrash)

    let outcome = try waitFor("restore") { manager.restore(id: snapshotId, completion: $0) }.get()
    XCTAssertEqual(outcome.preRestoreId, "pre-restore-20261216-110000")
    // 恢复后 overlay/data（回收站除外）和快照一致；恢复前的状态在 pre-restore 快照里
    let restored = try StorageSandbox.tree(store.dataURL, excluding: isTrash)
    XCTAssertEqual(
      restored,
      try StorageSandbox.tree(manager.directory(for: snapshotId).appendingPathComponent("data")))
    XCTAssertEqual(restored["profiles/default/progress.json"], Data("A".utf8))
    XCTAssertEqual(
      try StorageSandbox.tree(
        manager.directory(for: outcome.preRestoreId).appendingPathComponent("data")), stateB)
    // 回收站不进快照，恢复时保留
    XCTAssertEqual(
      try StorageSandbox.tree(store.dataURL)["profiles/.trash/p2-1/srs.json"], Data("A2".utf8))
    // 没有残留的临时目录
    XCTAssertEqual(
      try FileManager.default.contentsOfDirectory(atPath: store.rootURL.path), ["data"])
    XCTAssertFalse(
      try FileManager.default.contentsOfDirectory(atPath: sandbox.snapshots.path).contains {
        $0.hasPrefix(".")
      })

    // 页面重新装载 overlay 之前，旧页面的 commit 一律拒绝（专用码 E_RESTORED）；装载后恢复正常
    assertFailure(
      commit(store, [.write(path: "data/profiles/default/progress.json", text: "stale")]),
      code: StorageErrorCode.restored)
    let pack = try PackTestDecoder.decode(try loadPack(store).data)
    XCTAssertEqual(pack.text("data/profiles/default/progress.json"), "A")
    XCTAssertNil(pack.text("data/profiles/default/new.json"))
    XCTAssertNoThrow(
      try commit(store, [.write(path: "data/profiles/default/progress.json", text: "C")]).get())

    let list = try waitFor("list") { manager.list(completion: $0) }.get()
    XCTAssertEqual(Set(list.map(\.id)), [snapshotId, outcome.preRestoreId])
    XCTAssertEqual(Set(list.map(\.kind)), ["manual", "pre-restore"])
    XCTAssertTrue(list.allSatisfy { $0.bytes > 0 })
  }

  func testRestoreRejectsUnknownOrMalformedIds() throws {
    let store = sandbox.makeStore()
    let manager = SnapshotManager(store: store, snapshotsRoot: sandbox.snapshots)
    _ = try commit(store, [.write(path: "data/x.json", text: "x")]).get()
    try FileManager.default.createDirectory(
      at: sandbox.snapshots.appendingPathComponent("manual-20261216-000000"),
      withIntermediateDirectories: true)
    for id in [
      "daily/1999-01-01", "../overlay", "manual-20261216-000000/../../overlay",
      "manual-20261216-000000", "",
    ] {
      assertFailure(
        waitFor(id) { manager.restore(id: id, completion: $0) }, code: StorageErrorCode.notFound)
    }
    assertFailure(
      waitFor("bad reason") { manager.createSnapshot(reason: "pre-restore", completion: $0) },
      code: StorageErrorCode.badArgs)
    XCTAssertEqual(try StorageSandbox.tree(store.dataURL), ["x.json": Data("x".utf8)])
  }

  func testRetentionPerKindAndRestoreTargetIsKept() throws {
    let store = sandbox.makeStore()
    let clock = TestClock(utc(2026, 12, 16, hour: 8))
    let manager = SnapshotManager(
      store: store, snapshotsRoot: sandbox.snapshots, clock: clock.read, timeZone: utcZone)
    _ = try commit(store, [.write(path: "data/x.json", text: "x")]).get()
    func ids(_ kind: String) throws -> [String] {
      try waitFor("list") { manager.list(completion: $0) }.get().filter { $0.kind == kind }.map(
        \.id
      ).sorted()
    }

    // 导入前快照保留 5 份；同一秒内重复时加序号
    for second in 0..<6 {
      clock.set(utc(2026, 12, 16, hour: 8, second: second))
      _ = try waitFor("pre-import") { manager.createSnapshot(reason: "pre-import", completion: $0) }
        .get()
    }
    let sameSecond = try waitFor("pre-import") {
      manager.createSnapshot(reason: "pre-import", completion: $0)
    }.get()
    XCTAssertEqual(sameSecond.id, "pre-import-20261216-080005-2")
    XCTAssertEqual(
      try ids("pre-import"),
      [
        "pre-import-20261216-080002", "pre-import-20261216-080003", "pre-import-20261216-080004",
        "pre-import-20261216-080005", "pre-import-20261216-080005-2",
      ])

    // 恢复前快照保留 3 份；恢复的正是最旧的那份时它不会被清理
    clock.set(utc(2026, 12, 16, hour: 9))
    let base = try waitFor("manual") { manager.createSnapshot(reason: "manual", completion: $0) }
      .get().id
    var preRestore: [String] = []
    for minute in 1...3 {
      clock.set(utc(2026, 12, 16, hour: 9, minute: minute))
      preRestore.append(
        try waitFor("restore") { manager.restore(id: base, completion: $0) }.get().preRestoreId)
      _ = try loadPack(store)
    }
    XCTAssertEqual(try ids("pre-restore"), preRestore)
    clock.set(utc(2026, 12, 16, hour: 9, minute: 4))
    let latest = try waitFor("restore oldest") {
      manager.restore(id: preRestore[0], completion: $0)
    }.get()
    XCTAssertEqual(try ids("pre-restore"), [preRestore[0], preRestore[2], latest.preRestoreId])
  }

  // MARK: - 工具

  private let utcZone = TimeZone(identifier: "UTC")!

  private func utc(
    _ year: Int, _ month: Int, _ day: Int, hour: Int = 10, minute: Int = 0, second: Int = 0
  )
    -> Date
  {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = utcZone
    return calendar.date(
      from: DateComponents(
        year: year, month: month, day: day, hour: hour, minute: minute, second: second))!
  }

  private func meta(_ manifest: [String: Any]) throws -> PackWriter.Meta {
    let kind = try XCTUnwrap(PackWriter.PackKind(rawValue: manifest["kind"] as? String ?? ""))
    return PackWriter.Meta(
      kind: kind, buildId: manifest["buildId"] as? String,
      fresh: PackTestDecoder.isBool(manifest["fresh"]) ? (manifest["fresh"] as? Bool) : nil,
      root: manifest["root"] as? String ?? PackWriter.defaultRoot,
      excluded: manifest["excluded"] as? [String])
  }

  /// 设了环境变量 NCE_STORAGE_EXPORT_DIR（xcodebuild 用 TEST_RUNNER_NCE_STORAGE_EXPORT_DIR 传入）时，
  /// 把原生生成的 overlay 包导出，交给 node scripts/gen-ios-storage-fixtures.js --verify-dir 用 pack-format.js 解码核对
  private func exportForJS(_ name: String, _ pack: OverlayStore.OverlayPack) throws {
    guard let directory = ProcessInfo.processInfo.environment["NCE_STORAGE_EXPORT_DIR"],
      !directory.isEmpty
    else { return }
    let url = URL(fileURLWithPath: directory, isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    let decoded = try PackTestDecoder.decode(pack.data)
    let expect: [String: Any] = [
      "fresh": pack.fresh,
      // 原文用 base64：JSONSerialization 处理字符串开头的 U+FEFF 不可靠
      "files": decoded.entries.map { [$0.path, $0.data.base64EncodedString()] },
    ]
    try pack.data.write(to: url.appendingPathComponent("\(name).pack"))
    try JSONSerialization.data(withJSONObject: expect).write(
      to: url.appendingPathComponent("\(name).expect.json"))
  }
}

/// 可调的时钟（快照名里的日期、时间）
private final class TestClock {
  private let lock = NSLock()
  private var now: Date

  init(_ start: Date) {
    now = start
  }

  func set(_ date: Date) {
    lock.lock()
    now = date
    lock.unlock()
  }

  func read() -> Date {
    lock.lock()
    defer { lock.unlock() }
    return now
  }
}
