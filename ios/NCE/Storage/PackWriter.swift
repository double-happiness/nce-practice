import Foundation

/// NCEPACK1 编码（§8.2），必须和 ios/runtime/pack-format.js 字节兼容：
/// "NCEPACK1"（8 字节）+ uint32 大端 manifest 长度 + manifest（UTF-8 JSON）+ 各条目 UTF-8 原文首尾相接。
/// 接口桩（T0）：抛 TodoError。由 T6 实现。
enum PackWriter {
  struct Entry {
    /// overlay 包里是相对 overlay 根的路径，形如 data/profiles/default/progress.json
    let path: String
    /// module | content | data
    let kind: String
    let text: String
  }

  /// kind 为 "app" 或 "overlay"；overlay 包的 fresh 为布尔值，true 表示首次启动
  static func encode(entries: [Entry], kind: String, fresh: Bool?, root: String = "/nce") throws
    -> Data
  {
    throw TodoError(task: "T6", what: "PackWriter.encode")
  }
}
