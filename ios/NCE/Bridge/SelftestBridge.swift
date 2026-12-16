import Foundation

/// selftest.report { phase, result } → 写 Documents/selftest/<phase>.json，回复 { path }（§8.4）。
/// T8 的 selftest.js 和 T0 的冒烟探针都用它把结果交给命令行脚本（simctl get_app_container 读取）。
/// 只在 `-selftest` 或 `-smokeProbe` 启动时注册：普通启动时页面不能往沙盒里写报告（op 回 E_UNKNOWN_OP）。
final class SelftestBridge: BridgeModule {
  let namespaces = ["selftest"]
  let ops: Set<String> = ["selftest.report"]
  /// 报告（格式化后的 JSON）上限，超出回 E_BAD_ARGS
  static let defaultMaxResultBytes = 2 * 1024 * 1024
  /// phase 只允许字母、数字、下划线和短横线，直接用作文件名
  private static let phasePattern = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{1,40}$")
  private let queue = DispatchQueue(label: "nce.selftest-report", qos: .utility)
  private let directory: URL
  private let maxResultBytes: Int

  init(directory: URL = AppPaths.selftest, maxResultBytes: Int = SelftestBridge.defaultMaxResultBytes) {
    self.directory = directory
    self.maxResultBytes = maxResultBytes
  }

  /// 是否注册这个模块：只有自测（T8）和冒烟探针（T0）启动时需要
  static func shouldRegister(
    isSelftest: Bool = AppConfig.isSelftest, isSmokeProbe: Bool = AppConfig.isSmokeProbe
  ) -> Bool {
    isSelftest || isSmokeProbe
  }

  func handle(_ call: BridgeCall, reply: @escaping (BridgeResult) -> Void) {
    let phase: String
    let result: Any
    do {
      phase = try BridgeArgs.string(call.args, "phase", maxLength: 40) ?? ""
      guard
        Self.phasePattern.firstMatch(in: phase, range: NSRange(phase.startIndex..., in: phase))
          != nil
      else { throw BridgeError.badArgs("phase 只能包含字母、数字、下划线和短横线") }
      guard let raw = call.args["result"], JSONSerialization.isValidJSONObject(raw) else {
        throw BridgeError.badArgs("result 必须是能序列化成 JSON 的对象或数组")
      }
      result = raw
    } catch let error as BridgeError {
      reply(.failure(error))
      return
    } catch {
      reply(.failure(.badArgs(String(describing: error))))
      return
    }

    let directory = self.directory
    let maxResultBytes = self.maxResultBytes
    queue.async {
      do {
        let data = try JSONSerialization.data(
          withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
        guard data.count <= maxResultBytes else {
          reply(.failure(.badArgs("result 过大：\(data.count) 字节，上限 \(maxResultBytes)")))
          return
        }
        try AppPaths.ensureDirectory(directory)
        let url = directory.appendingPathComponent("\(phase).json")
        try data.write(to: url, options: .atomic)
        AppLog.shared.info("selftest", "已写自测报告 selftest/\(phase).json", ctx: ["bytes": data.count])
        reply(.success(["path": url.path]))
      } catch {
        reply(.failure(.io("写自测报告失败：\(error.localizedDescription)")))
      }
    }
  }
}
