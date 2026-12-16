import Foundation
import XCTest

@testable import NCE

/// 测试用的 NCEPACK1 解码器：校验规则和错误码照 ios/runtime/pack-format.js 的 decode
/// （E_PACK_MAGIC / E_PACK_TRUNCATED / E_PACK_MANIFEST / E_PACK_ENTRY / E_PACK_UTF8），
/// 用来解 T3 的向量、核对 PackWriter 的输出。App 运行时不需要原生解码，所以放在测试目标里。
enum PackTestDecoder {
  struct Decoded {
    let manifest: [String: Any]
    /// 按 manifest 顺序的 (path, 原文字节)
    let entries: [(path: String, data: Data)]
    let payloadOffset: Int

    var paths: [String] { entries.map(\.path) }

    func text(_ path: String) -> String? {
      entries.first { Array($0.path.utf16) == Array(path.utf16) }.map {
        String(decoding: $0.data, as: UTF8.self)
      }
    }
  }

  struct DecodeError: Error, CustomStringConvertible {
    let code: String
    let message: String
    var description: String { "\(code): \(message)" }
  }

  static func decode(_ bytes: Data) throws -> Decoded {
    let bytes = Data(bytes)  // 保证下标从 0 开始
    guard bytes.count >= 12 else { throw DecodeError(code: "E_PACK_TRUNCATED", message: "头不完整") }
    guard bytes.prefix(8) == PackWriter.magic else {
      throw DecodeError(code: "E_PACK_MAGIC", message: "开头不是 NCEPACK1")
    }
    let length = bytes[8..<12].reduce(0) { ($0 << 8) | Int($1) }
    let payloadOffset = 12 + length
    guard payloadOffset <= bytes.count else {
      throw DecodeError(code: "E_PACK_TRUNCATED", message: "manifest 长度超出文件")
    }
    let manifestData = bytes[12..<payloadOffset]
    guard UTF8Validator.isValid(Data(manifestData)),
      let manifest = try? JSONSerialization.jsonObject(with: manifestData) as? [String: Any]
    else { throw DecodeError(code: "E_PACK_MANIFEST", message: "manifest 不是合法的 UTF-8 JSON 对象") }

    func bad(_ message: String) -> DecodeError {
      DecodeError(code: "E_PACK_MANIFEST", message: message)
    }
    guard manifest["format"] as? String == PackWriter.format else { throw bad("format 不对") }
    guard let kindText = manifest["kind"] as? String,
      let kind = PackWriter.PackKind(rawValue: kindText)
    else { throw bad("kind 不对") }
    switch kind {
    case .app:
      guard manifest["fresh"] == nil || manifest["fresh"] is NSNull else {
        throw bad("app 包的 fresh 必须为 null")
      }
      guard let buildId = manifest["buildId"] as? String, !buildId.isEmpty else {
        throw bad("缺少 buildId")
      }
    case .overlay:
      guard isBool(manifest["fresh"]) else { throw bad("overlay 包的 fresh 必须是布尔值") }
    }
    if let root = manifest["root"], !(root is NSNull) {
      guard let text = root as? String, text.hasPrefix("/") else { throw bad("root 不对") }
    }
    guard let rawEntries = manifest["entries"] as? [Any] else { throw bad("缺少 entries") }

    let payloadLength = bytes.count - payloadOffset
    var expected = 0
    var seen = Set<[UInt16]>()
    var entries: [(path: String, data: Data)] = []
    for (index, raw) in rawEntries.enumerated() {
      func badEntry(_ message: String) -> DecodeError {
        DecodeError(code: "E_PACK_ENTRY", message: "entries[\(index)]：\(message)")
      }
      guard let entry = raw as? [String: Any], let path = entry["path"] as? String else {
        throw badEntry("缺少 path")
      }
      if let problem = PackWriter.pathProblem(path, packKind: kind) { throw badEntry(problem) }
      guard seen.insert(Array(path.utf16)).inserted else { throw badEntry("path 重复") }
      guard let entryKind = entry["kind"] as? String, kind.entryKinds.contains(entryKind) else {
        throw badEntry("kind 不对")
      }
      guard let offset = integer(entry["offset"]), let length = integer(entry["length"]),
        offset >= 0,
        length >= 0
      else { throw badEntry("offset/length 必须是非负整数") }
      guard offset == expected else { throw badEntry("offset 应为 \(expected)") }
      expected += length
      guard expected <= payloadLength else {
        throw DecodeError(code: "E_PACK_TRUNCATED", message: "entries[\(index)] 超出 payload")
      }
      let start = payloadOffset + offset
      entries.append((path, bytes[start..<(start + length)]))
    }
    guard expected == payloadLength else {
      throw DecodeError(code: "E_PACK_ENTRY", message: "payload 末尾有多余数据")
    }
    for entry in entries where !UTF8Validator.isValid(Data(entry.data)) {
      throw DecodeError(code: "E_PACK_UTF8", message: "条目 \(entry.path) 不是合法的 UTF-8")
    }
    return Decoded(
      manifest: manifest, entries: entries.map { ($0.path, Data($0.data)) },
      payloadOffset: payloadOffset)
  }

  static func isBool(_ value: Any?) -> Bool {
    guard let number = value as? NSNumber else { return false }
    return CFGetTypeID(number) == CFBooleanGetTypeID()
  }

  static func integer(_ value: Any?) -> Int? {
    guard let number = value as? NSNumber, !isBool(number) else { return nil }
    let double = number.doubleValue
    guard double.rounded() == double else { return nil }
    return number.intValue
  }
}

/// 测试 bundle 里的向量文件（ios/NCETests/Fixtures/ios-pack/，由 scripts/gen-ios-storage-fixtures.js 生成）
enum StorageFixtures {
  private final class BundleToken {}

  static func data(_ name: String, file: StaticString = #filePath, line: UInt = #line) throws
    -> Data
  {
    let bundle = Bundle(for: BundleToken.self)
    let url = try XCTUnwrap(
      bundle.url(forResource: name, withExtension: nil), "测试 bundle 里缺少向量 \(name)", file: file,
      line: line)
    return try Data(contentsOf: url)
  }

  static func json(_ name: String) throws -> [String: Any] {
    try XCTUnwrap(JSONSerialization.jsonObject(with: try data(name)) as? [String: Any])
  }
}

/// 每个测试一份独立的临时目录：root/overlay、root/Snapshots
final class StorageSandbox {
  let root: URL
  var overlay: URL { root.appendingPathComponent("overlay", isDirectory: true) }
  var snapshots: URL { root.appendingPathComponent("Snapshots", isDirectory: true) }
  /// 测试的 completion 回调都在这个串行队列上，顺序可观察
  let callbackQueue = DispatchQueue(label: "nce.tests.storage.callback")
  private(set) var warnings: [String] = []
  private let lock = NSLock()

  init() throws {
    root = FileManager.default.temporaryDirectory
      .appendingPathComponent("nce-storage-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  }

  func makeStore() -> OverlayStore {
    OverlayStore(rootURL: overlay, callbackQueue: callbackQueue) { [weak self] level, message in
      guard let self, level != .info else { return }
      self.lock.lock()
      self.warnings.append(message)
      self.lock.unlock()
    }
  }

  func remove() {
    try? FileManager.default.removeItem(at: root)
  }

  /// overlay 或快照里 data 目录的内容：相对路径 → 字节（只收普通文件）
  static func tree(_ directory: URL, excluding: (String) -> Bool = { _ in false }) throws
    -> [String: Data]
  {
    var result: [String: Data] = [:]
    guard
      let enumerator = FileManager.default.enumerator(
        at: directory, includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey])
    else { return result }
    let base = directory.standardizedFileURL.resolvingSymlinksInPath().path
    for case let url as URL in enumerator {
      let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
      guard values.isRegularFile == true, values.isSymbolicLink != true else { continue }
      let full = url.standardizedFileURL.resolvingSymlinksInPath().path
      let relative = String(full.dropFirst(base.count + 1))
      if excluding(relative) { continue }
      result[relative] = try Data(contentsOf: url)
    }
    return result
  }
}

extension XCTestCase {
  /// 等一个 completion 风格的存储调用返回
  func waitFor<T>(
    _ description: String, timeout: TimeInterval = 10,
    _ start: (@escaping (Result<T, StorageError>) -> Void) -> Void
  ) -> Result<T, StorageError> {
    let expectation = expectation(description: description)
    var outcome: Result<T, StorageError>?
    start { result in
      outcome = result
      expectation.fulfill()
    }
    wait(for: [expectation], timeout: timeout)
    return outcome ?? .failure(.io("\(description) 超时"))
  }

  func commit(
    _ store: OverlayStore, _ operations: [OverlayStore.Operation], batchId: String = "test"
  ) -> Result<OverlayStore.CommitResult, StorageError> {
    waitFor("commit \(batchId)") {
      store.commit(batchId: batchId, operations: operations, completion: $0)
    }
  }

  func loadPack(_ store: OverlayStore) throws -> OverlayStore.OverlayPack {
    try waitFor("loadOverlayPack") { store.loadOverlayPack(completion: $0) }.get()
  }

  func assertFailure<T>(
    _ result: Result<T, StorageError>, code: String, file: StaticString = #filePath,
    line: UInt = #line
  ) {
    switch result {
    case .success: XCTFail("期望失败（\(code)），实际成功", file: file, line: line)
    case .failure(let error):
      XCTAssertEqual(error.code, code, error.message, file: file, line: line)
    }
  }
}
