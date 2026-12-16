import Foundation
import WebKit

/// app/userscripts.json 的结构（§8.2），由 scripts/ios-stage.js 生成
struct UserScriptManifest: Decodable {
  let always: [String]
  let selftest: [String]?
}

/// 一次注入的结果
struct UserScriptInstallReport {
  /// 实际注入的路径，按注入顺序
  var installed: [String] = []
  /// userscripts.json 里本次应注入的数量
  var expected = 0
  /// 致命问题：没有 app/、userscripts.json 缺失或损坏、一个脚本都没注入。
  /// nil 表示可以继续（只缺部分脚本时逐个记 error，让问题在页面里暴露出来）
  var fatalReason: String?
}

/// 按 userscripts.json 的顺序把 App 运行时（ios/runtime/*.js）注入页面：
/// document start、只在主 frame、page world，早于 public/ 里的所有页面脚本。
enum UserScriptLoader {
  private static let logCategory = "userscript"

  /// 注入 always 组；`includeSelftest` 为 true（`-selftest` 启动）时再注入 selftest 组。
  /// 怎么处理 fatalReason 由调用方决定（WebViewController：Release 停在错误提示，Debug 继续）。
  @discardableResult
  static func install(
    into controller: WKUserContentController, appRoot: URL?, includeSelftest: Bool
  ) -> UserScriptInstallReport {
    var report = UserScriptInstallReport()
    guard let appRoot else {
      report.fatalReason = "Bundle 里没有 app/（先运行 npm run ios:stage）"
      AppLog.shared.error(logCategory, report.fatalReason!)
      return report
    }
    let manifestURL = appRoot.appendingPathComponent("userscripts.json")
    let manifest: UserScriptManifest
    do {
      manifest = try JSONDecoder().decode(
        UserScriptManifest.self, from: Data(contentsOf: manifestURL))
    } catch {
      let missing = !FileManager.default.fileExists(atPath: manifestURL.path)
      report.fatalReason = missing ? "app/userscripts.json 不存在" : "app/userscripts.json 无法解析"
      AppLog.shared.error(logCategory, "\(report.fatalReason!)：\(String(describing: error))")
      return report
    }

    var paths = manifest.always
    if includeSelftest { paths += manifest.selftest ?? [] }
    report.expected = paths.count

    var installed: [String] = []
    for path in paths {
      guard isSafeRelativePath(path) else {
        AppLog.shared.error(logCategory, "userscripts.json 里的路径不合法，已跳过：\(path)")
        continue
      }
      let fileURL = appRoot.appendingPathComponent(path).standardizedFileURL
      guard fileURL.path.hasPrefix(appRoot.standardizedFileURL.path + "/") else {
        AppLog.shared.error(logCategory, "脚本路径逃出 app/，已跳过：\(path)")
        continue
      }
      do {
        let source = try String(contentsOf: fileURL, encoding: .utf8)
        controller.addUserScript(
          makeScript(source: source, sourceURL: "app://localhost/__app/\(path)"))
        installed.append(path)
      } catch {
        // 缺一个运行时文件 App 就不完整：记 error，继续注入其余的，让问题在页面里暴露出来
        AppLog.shared.error(logCategory, "读取脚本失败，已跳过：\(path)：\(String(describing: error))")
      }
    }
    report.installed = installed
    if installed.isEmpty {
      report.fatalReason = "运行时脚本一个都没注入（0/\(paths.count)）"
      AppLog.shared.error(logCategory, report.fatalReason!, ctx: ["selftest": includeSelftest])
    } else {
      AppLog.shared.log(
        installed.count == paths.count ? .info : .error, logCategory,
        "已注入 \(installed.count)/\(paths.count) 个运行时脚本", ctx: ["selftest": includeSelftest])
    }
    return report
  }

  /// document start、主 frame、page world；附加 sourceURL，Web Inspector 里显示原文件名
  static func makeScript(source: String, sourceURL: String) -> WKUserScript {
    WKUserScript(
      source: source + "\n//# sourceURL=\(sourceURL)\n", injectionTime: .atDocumentStart,
      forMainFrameOnly: true, in: .page)
  }

  /// 只允许 `runtime/` 下的相对 .js 路径，禁止 `..`、绝对路径、反斜杠和控制字符
  static func isSafeRelativePath(_ path: String) -> Bool {
    guard path.hasPrefix("runtime/"), path.hasSuffix(".js"), path.count <= 256 else { return false }
    if path.contains("\\") || path.unicodeScalars.contains(where: { $0.value < 0x20 }) {
      return false
    }
    return !path.split(separator: "/").contains { $0 == ".." || $0 == "." || $0.isEmpty }
  }
}
