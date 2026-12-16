import CryptoKit
import Foundation

/// pack 编码出错（与 pack-format.js 的 error.code 对齐：参数不合法一律 E_PACK_INPUT）
struct PackError: Error, CustomStringConvertible {
  let code: String
  let message: String
  var description: String { "\(code): \(message)" }

  static func input(_ message: String) -> PackError {
    PackError(code: "E_PACK_INPUT", message: "pack 编码参数错误：\(message)")
  }
}

/// NCEPACK1 编码（§8.2），与 ios/runtime/pack-format.js 的 encode 逐字节一致：
///
///     偏移 0      8 字节   ASCII "NCEPACK1"
///     偏移 8      4 字节   uint32 大端：manifest 的字节数 M
///     偏移 12     M 字节   manifest（UTF-8 JSON，无空白，键顺序固定，字符串转义同 JSON.stringify）
///     偏移 12+M   ……      payload：按 entries 顺序把各条目的 UTF-8 原文首尾相接
///
/// manifest 键顺序：format, kind, [buildId], fresh, root, entries, [excluded], stats。
/// 条目键顺序：path, kind, offset, length, [sha1]（只有 app 包写 sha1）。
/// stats：app 包 {modules, contentFiles, bytes}；overlay 包 {files, bytes}。
/// 条目按调用方给的顺序写入；同样的输入得到同样的字节（与 JS 端 encode 的输出逐字节相同，
/// 解码方只要求魔数、长度和 payload 逐字节一致，manifest 语义一致即可）。
enum PackWriter {
  static let magic = Data("NCEPACK1".utf8)
  static let format = "nce-pack/1"
  static let defaultRoot = "/nce"
  static let headerBytes = 12
  /// 与 pack-format.js 的 MAX_PATH_LENGTH 一致（按 UTF-16 长度计）
  static let maxPathLength = 1024
  static let overlayPrefix = "data/"

  enum PackKind: String {
    case app, overlay

    /// 该类包允许的条目 kind
    var entryKinds: [String] {
      switch self {
      case .app: return ["module", "content"]
      case .overlay: return ["data"]
      }
    }
  }

  struct Entry {
    /// app 包是仓库相对路径；overlay 包相对 overlay 根，形如 data/profiles/default/progress.json
    let path: String
    /// app 包：module | content；overlay 包：data
    let kind: String
    /// 条目原文的 UTF-8 字节（原样写入，BOM 也保留）
    let data: Data

    init(path: String, kind: String, data: Data) {
      self.path = path
      self.kind = kind
      self.data = data
    }

    init(path: String, kind: String, text: String) {
      self.init(path: path, kind: kind, data: Data(text.utf8))
    }
  }

  struct Meta {
    var kind: PackKind
    /// app 包必填；overlay 包可省略
    var buildId: String?
    /// app 包必须为 nil；overlay 包必须给出（true 表示首次启动）
    var fresh: Bool?
    var root: String = PackWriter.defaultRoot
    /// app 包缺省写 []；overlay 包只有给出时才写
    var excluded: [String]?

    static func overlay(fresh: Bool) -> Meta {
      Meta(kind: .overlay, buildId: nil, fresh: fresh)
    }
  }

  static func encode(entries: [Entry], meta: Meta) throws -> Data {
    switch meta.kind {
    case .app:
      if meta.fresh != nil { throw PackError.input("app 包的 fresh 必须为 null") }
      guard let buildId = meta.buildId, !buildId.isEmpty else {
        throw PackError.input("app 包必须提供非空的 buildId")
      }
    case .overlay:
      if meta.fresh == nil {
        throw PackError.input("overlay 包的 fresh 必须是布尔值（true 表示首次启动）")
      }
    }
    guard meta.root.hasPrefix("/") else { throw PackError.input("root 必须是以 / 开头的字符串") }

    // 去重按 UTF-16 序列比较（和 JS 的 Set 一致）；Swift 的 String 相等会把 NFC/NFD 视为同一个
    var seen = Set<[UInt16]>()
    var manifestEntries: [PackJSON.Value] = []
    var payloadSize = 0
    var moduleCount = 0
    var contentCount = 0
    for (index, entry) in entries.enumerated() {
      let label = "entries[\(index)]"
      if let problem = pathProblem(entry.path, packKind: meta.kind) {
        throw PackError.input("\(label)：\(problem)（\(entry.path)）")
      }
      guard seen.insert(Array(entry.path.utf16)).inserted else {
        throw PackError.input("\(label)：path 重复（\(entry.path)）")
      }
      guard meta.kind.entryKinds.contains(entry.kind) else {
        throw PackError.input(
          "\(label)：\(meta.kind.rawValue) 包的 kind 只能是 \(meta.kind.entryKinds.joined(separator: " / "))，实际是 \(entry.kind)"
        )
      }
      guard UTF8Validator.isValid(entry.data) else {
        throw PackError.input("\(label)：内容不是合法的 UTF-8（\(entry.path)）")
      }
      var fields: [(String, PackJSON.Value)] = [
        ("path", .string(entry.path)),
        ("kind", .string(entry.kind)),
        ("offset", .int(payloadSize)),
        ("length", .int(entry.data.count)),
      ]
      if meta.kind == .app {
        fields.append(("sha1", .string(sha1Hex(entry.data))))
      }
      manifestEntries.append(.object(fields))
      payloadSize += entry.data.count
      if entry.kind == "module" {
        moduleCount += 1
      } else if entry.kind == "content" {
        contentCount += 1
      }
    }

    var manifest: [(String, PackJSON.Value)] = [
      ("format", .string(format)),
      ("kind", .string(meta.kind.rawValue)),
    ]
    if let buildId = meta.buildId { manifest.append(("buildId", .string(buildId))) }
    manifest.append(("fresh", meta.fresh.map(PackJSON.Value.bool) ?? .null))
    manifest.append(("root", .string(meta.root)))
    manifest.append(("entries", .array(manifestEntries)))
    if let excluded = meta.excluded ?? (meta.kind == .app ? [] : nil) {
      manifest.append(("excluded", .array(excluded.map(PackJSON.Value.string))))
    }
    switch meta.kind {
    case .app:
      manifest.append(
        (
          "stats",
          .object([
            ("modules", .int(moduleCount)),
            ("contentFiles", .int(contentCount)),
            ("bytes", .int(payloadSize)),
          ])
        ))
    case .overlay:
      manifest.append(
        ("stats", .object([("files", .int(entries.count)), ("bytes", .int(payloadSize))])))
    }

    let manifestData = PackJSON.serialize(.object(manifest))
    guard manifestData.count <= Int(UInt32.max) else { throw PackError.input("manifest 超过 4 GB") }

    var out = Data(capacity: headerBytes + manifestData.count + payloadSize)
    out.append(magic)
    let length = UInt32(manifestData.count).bigEndian
    withUnsafeBytes(of: length) { out.append(contentsOf: $0) }
    out.append(manifestData)
    for entry in entries { out.append(entry.data) }
    return out
  }

  /// 路径规则同 pack-format.js 的 pathProblem：返回 nil 表示合法，否则返回原因
  static func pathProblem(_ path: String, packKind: PackKind) -> String? {
    if path.isEmpty { return "path 必须是非空字符串" }
    if path.utf16.count > maxPathLength { return "path 超过 \(maxPathLength) 个字符" }
    if path.hasPrefix("/") { return "path 不能是绝对路径" }
    if path.contains("\\") { return "path 不能含反斜杠" }
    if path.unicodeScalars.contains(where: { $0.value <= 0x1F || $0.value == 0x7F }) {
      return "path 不能含控制字符"
    }
    for segment in path.split(separator: "/", omittingEmptySubsequences: false) {
      if segment.isEmpty || segment == "." || segment == ".." {
        return "path 不能有空段、\".\" 或 \"..\""
      }
    }
    if packKind == .overlay && !path.hasPrefix(overlayPrefix) {
      return "overlay 包的 path 必须以 \(overlayPrefix) 开头"
    }
    return nil
  }

  /// UTF-8 字节的 SHA-1，小写十六进制（只用于内容校验，不是安全用途）
  static func sha1Hex(_ data: Data) -> String {
    Insecure.SHA1.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }
}

/// 严格的 UTF-8 校验（RFC 3629）：拒绝过长编码、代理项和超过 U+10FFFF 的码点，
/// 和 JS 的 TextDecoder('utf-8', { fatal: true }) 判定一致。
enum UTF8Validator {
  static func isValid(_ data: Data) -> Bool {
    data.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) -> Bool in
      let bytes = buffer.bindMemory(to: UInt8.self)
      let count = bytes.count
      var index = 0
      func isContinuation(_ offset: Int) -> Bool {
        index + offset < count && bytes[index + offset] & 0xC0 == 0x80
      }
      while index < count {
        let lead = bytes[index]
        if lead < 0x80 {
          index += 1
          continue
        }
        // 第二个字节的允许范围随首字节变化（排除过长编码、代理项、超范围码点）
        var secondLow: UInt8 = 0x80
        var secondHigh: UInt8 = 0xBF
        let length: Int
        switch lead {
        case 0xC2...0xDF:
          length = 2
        case 0xE0:
          length = 3
          secondLow = 0xA0
        case 0xE1...0xEC, 0xEE...0xEF:
          length = 3
        case 0xED:
          length = 3
          secondHigh = 0x9F
        case 0xF0:
          length = 4
          secondLow = 0x90
        case 0xF1...0xF3:
          length = 4
        case 0xF4:
          length = 4
          secondHigh = 0x8F
        default:
          return false
        }
        guard index + 1 < count, bytes[index + 1] >= secondLow, bytes[index + 1] <= secondHigh
        else { return false }
        for offset in 2..<length where !isContinuation(offset) {
          return false
        }
        index += length
      }
      return true
    }
  }
}

/// 有序 JSON 输出：无空白、键顺序按给定顺序，字符串转义规则同 JSON.stringify
/// （只转义 " \ 和 U+0000–U+001F；\b \t \n \f \r 用短形式，其余用小写 \u00xx；非 ASCII 原样输出）。
enum PackJSON {
  indirect enum Value {
    case string(String)
    case int(Int)
    case bool(Bool)
    case null
    case array([Value])
    case object([(String, Value)])
  }

  static func serialize(_ value: Value) -> Data {
    var out = ""
    write(value, into: &out)
    return Data(out.utf8)
  }

  private static func write(_ value: Value, into out: inout String) {
    switch value {
    case .string(let text):
      writeString(text, into: &out)
    case .int(let number):
      out += String(number)
    case .bool(let flag):
      out += flag ? "true" : "false"
    case .null:
      out += "null"
    case .array(let items):
      out += "["
      for (index, item) in items.enumerated() {
        if index > 0 { out += "," }
        write(item, into: &out)
      }
      out += "]"
    case .object(let fields):
      out += "{"
      for (index, field) in fields.enumerated() {
        if index > 0 { out += "," }
        writeString(field.0, into: &out)
        out += ":"
        write(field.1, into: &out)
      }
      out += "}"
    }
  }

  private static func writeString(_ text: String, into out: inout String) {
    out += "\""
    for scalar in text.unicodeScalars {
      switch scalar.value {
      case 0x22: out += "\\\""
      case 0x5C: out += "\\\\"
      case 0x08: out += "\\b"
      case 0x09: out += "\\t"
      case 0x0A: out += "\\n"
      case 0x0C: out += "\\f"
      case 0x0D: out += "\\r"
      case 0x00...0x1F:
        let hex = String(scalar.value, radix: 16)
        out += "\\u" + String(repeating: "0", count: 4 - hex.count) + hex
      default:
        out.unicodeScalars.append(scalar)
      }
    }
    out += "\""
  }
}
