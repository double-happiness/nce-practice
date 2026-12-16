import Foundation

/// 启动参数与全局常量
enum AppConfig {
  /// 页面 origin；scheme handler、桥的来源校验都以它为准
  static let scheme = "app"
  static let host = "localhost"
  static let startURL = URL(string: "app://localhost/index.html")!

  private static let arguments = ProcessInfo.processInfo.arguments

  /// `-selftest`：额外注入 userscripts.json 的 selftest 组（T8 自测用）
  static let isSelftest = arguments.contains("-selftest")
  /// `-selftestPhase <write|verify>`：自测阶段，原样交给页面（env.info）
  static let selftestPhase: String? = value(after: "-selftestPhase")
  /// `-smokeProbe [logs]`：注入 T0 冒烟探针 smoke-probe.js（见 ios/README.md）；
  /// 跟 `logs` 时只验证 logs.export（会弹分享面板，和导出备份那一步分开跑）
  static let isSmokeProbe = arguments.contains("-smokeProbe")
  static let smokeProbeMode = value(after: "-smokeProbe") ?? "full"

  /// 取 `flag` 后面紧跟的参数值；不存在或后面是另一个 `-xxx` 时返回 nil
  private static func value(after flag: String) -> String? {
    guard let index = arguments.firstIndex(of: flag), index + 1 < arguments.count else {
      return nil
    }
    let value = arguments[index + 1]
    return value.hasPrefix("-") ? nil : value
  }
}
