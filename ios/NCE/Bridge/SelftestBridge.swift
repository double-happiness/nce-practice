import Foundation

/// selftest.report { phase, result } → 写 Documents/selftest/<phase>.json，回复 { path }（§8.4）。
/// T8 的 selftest.js 和 T0 的冒烟探针都用它把结果交给命令行脚本（simctl get_app_container 读取）。
final class SelftestBridge: BridgeModule {
  let namespaces = ["selftest"]
  let ops: Set<String> = ["selftest.report"]
  /// phase 只允许字母、数字、下划线和短横线，直接用作文件名
  private static let phasePattern = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{1,40}$")
  private let queue = DispatchQueue(label: "nce.selftest-report", qos: .utility)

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

    queue.async {
      do {
        let directory = try AppPaths.ensureDirectory(AppPaths.selftest)
        let url = directory.appendingPathComponent("\(phase).json")
        let data = try JSONSerialization.data(
          withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
        try data.write(to: url, options: .atomic)
        AppLog.shared.info("selftest", "已写自测报告 selftest/\(phase).json", ctx: ["bytes": data.count])
        reply(.success(["path": url.path]))
      } catch {
        reply(.failure(.io("写自测报告失败：\(error.localizedDescription)")))
      }
    }
  }
}
