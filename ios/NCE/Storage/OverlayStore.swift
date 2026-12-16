import Foundation

/// overlay 持久层：Application Support/NCE/overlay，相对路径与仓库 data/ 一致（§5.3、§8.1）。
/// 所有读写都在同一个串行队列上按 FIFO 执行；写入先写同目录临时文件再原子替换。
/// 接口桩（T0）：所有方法以 TodoError 失败。由 T6 实现。
final class OverlayStore {
  static let shared = OverlayStore(rootURL: AppPaths.overlay)

  /// fs.commit 批次里的一个操作（路径相对 overlay 根，形如 data/profiles/default/progress.json）
  enum Operation {
    case write(path: String, text: String)
    case rename(from: String, to: String)
  }

  struct Stats {
    let overlayBytes: Int64
    let files: Int
    let trashBytes: Int64
  }

  let rootURL: URL

  init(rootURL: URL) {
    self.rootURL = rootURL
  }

  /// 按顺序执行一个批次，成功时返回写入的字节数
  func commit(
    batchId: String, operations: [Operation], completion: @escaping (Result<Int, Error>) -> Void
  ) {
    completion(.failure(TodoError(task: "T6", what: "OverlayStore.commit")))
  }

  /// 生成 overlay 包（NCEPACK1，kind=overlay，§8.2）；fresh 表示 overlay 目录不存在（首次启动）
  func loadOverlayPack(completion: @escaping (Result<(data: Data, fresh: Bool), Error>) -> Void) {
    completion(.failure(TodoError(task: "T6", what: "OverlayStore.loadOverlayPack")))
  }

  func stats(completion: @escaping (Result<Stats, Error>) -> Void) {
    completion(.failure(TodoError(task: "T6", what: "OverlayStore.stats")))
  }

  /// 路径校验（§8.4）：只允许 data/ 开头的相对路径，禁止 ..、绝对路径、反斜杠和控制字符，长度不超过 256
  static func validate(path: String) throws {
    throw TodoError(task: "T6", what: "OverlayStore.validate")
  }
}
