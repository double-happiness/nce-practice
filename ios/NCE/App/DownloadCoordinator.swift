import UIKit
import WebKit

/// 页面里 `<a download>` 触发的下载（例如 feat-backup 的导出）：
/// WKDownload 写到 Documents/Exports/，完成后弹出系统分享面板（§7.3.5、§9.4）。
final class DownloadCoordinator: NSObject, WKDownloadDelegate {
  private static let logCategory = "download"

  /// 分享面板从这个控制器（及其最上层的 presented 控制器）弹出
  weak var presenter: UIViewController?
  /// 下载 → 目标文件，只在主线程读写
  private var destinations: [ObjectIdentifier: URL] = [:]

  func adopt(_ download: WKDownload) {
    download.delegate = self
  }

  // MARK: - WKDownloadDelegate

  func download(
    _ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
    completionHandler: @escaping (URL?) -> Void
  ) {
    do {
      let directory = try AppPaths.ensureDirectory(AppPaths.exports)
      let destination = Self.uniqueDestination(
        in: directory, fileName: Self.sanitizedFileName(suggestedFilename))
      destinations[ObjectIdentifier(download)] = destination
      AppLog.shared.info(
        Self.logCategory, "开始下载 → Exports/\(destination.lastPathComponent)",
        ctx: ["url": download.originalRequest?.url?.scheme ?? ""])
      completionHandler(destination)
    } catch {
      AppLog.shared.error(Self.logCategory, "创建 Exports 目录失败：\(String(describing: error))")
      completionHandler(nil)
    }
  }

  func downloadDidFinish(_ download: WKDownload) {
    guard let destination = destinations.removeValue(forKey: ObjectIdentifier(download)) else {
      AppLog.shared.error(Self.logCategory, "下载完成但找不到目标文件记录")
      return
    }
    let size = (try? destination.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? -1
    AppLog.shared.info(
      Self.logCategory, "下载完成 Exports/\(destination.lastPathComponent)", ctx: ["bytes": size])
    ShareSheet.present(urls: [destination], from: presenter) { outcome in
      switch outcome {
      case .dismissed(let completed):
        AppLog.shared.info(Self.logCategory, "分享面板关闭", ctx: ["completed": completed])
      case .presentFailed:
        // 文件已经在 Documents/Exports/，用户仍可在「文件」App 里找到
        AppLog.shared.error(
          Self.logCategory, "分享面板弹不出来，文件留在 Exports/\(destination.lastPathComponent)")
      }
    }
  }

  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    let destination = destinations.removeValue(forKey: ObjectIdentifier(download))
    AppLog.shared.error(
      Self.logCategory,
      "下载失败 \(destination?.lastPathComponent ?? "")：\(String(describing: error))")
    if let destination { try? FileManager.default.removeItem(at: destination) }
    let alert = UIAlertController(
      title: "文件保存失败", message: error.localizedDescription, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "好", style: .default))
    ShareSheet.presentSafely(alert, from: presenter) {
      AppLog.shared.error(Self.logCategory, "无法弹出失败提示")
    }
  }

  // MARK: - 文件名

  /// 只保留文件名部分，去掉路径分隔符、控制字符和开头的点；空了就用 download
  static func sanitizedFileName(_ raw: String) -> String {
    let lastComponent =
      raw.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ""
    var name = String(
      lastComponent.unicodeScalars.map { scalar -> Character in
        scalar.value < 0x20 || scalar == ":" ? "_" : Character(scalar)
      })
    while name.hasPrefix(".") { name.removeFirst() }
    if name.count > 120 { name = String(name.suffix(120)) }
    return name.isEmpty ? "download" : name
  }

  /// 同名文件已存在时加 -1、-2…（`nce-backup-YYYYMMDD[-n].json`，§8.1）
  static func uniqueDestination(in directory: URL, fileName: String) -> URL {
    let base = (fileName as NSString).deletingPathExtension
    let ext = (fileName as NSString).pathExtension
    var candidate = directory.appendingPathComponent(fileName)
    var index = 1
    while FileManager.default.fileExists(atPath: candidate.path) {
      let name = ext.isEmpty ? "\(base)-\(index)" : "\(base)-\(index).\(ext)"
      candidate = directory.appendingPathComponent(name)
      index += 1
    }
    return candidate
  }
}

/// 系统分享面板（导出备份、导出日志共用）
enum ShareSheet {
  enum Outcome: Equatable {
    /// 用户关闭了面板；completed 表示是否完成了某个分享动作
    case dismissed(completed: Bool)
    /// 面板弹不出来（界面不在窗口上，或多次重试仍被 UIKit 拒绝）
    case presentFailed
  }

  /// 弹出分享面板，在主线程回调结果：用户关闭面板后是 `.dismissed`，弹不出来是 `.presentFailed`。
  /// 面板被 UIKit 静默丢弃时 completion 不会被调用，随控制器一起释放（桥的 BridgeReply 会兜底回 E_IO）。
  static func present(
    urls: [URL], from presenter: UIViewController?, completion: @escaping (Outcome) -> Void
  ) {
    let controller = UIActivityViewController(activityItems: urls, applicationActivities: nil)
    controller.completionWithItemsHandler = { activity, completed, _, error in
      if let error {
        AppLog.shared.error(
          "download", "分享失败（\(activity?.rawValue ?? "")）：\(String(describing: error))")
      }
      DispatchQueue.main.async { completion(.dismissed(completed: completed)) }
    }
    presentSafely(controller, from: presenter) {
      AppLog.shared.error("download", "没有可用的界面来弹出分享面板")
      completion(.presentFailed)
    }
    AppLog.shared.info("download", "弹出分享面板", ctx: ["files": urls.map(\.lastPathComponent)])
  }

  /// 重试间隔与上限：分享面板的延迟弹出通常在 1 秒内完成
  private static let retryInterval: TimeInterval = 0.2
  private static let maxAttempts = 25
  /// 我们发起、尚未完成的 present（只在主线程读写）。超过 inFlightTimeout 还没完成就不再等它
  private static weak var inFlight: UIViewController?
  private static var inFlightSince = Date.distantPast
  private static let inFlightTimeout: TimeInterval = 5

  /// 从最顶层的控制器弹出 controller，UIKit 不接受时稍后重试，多次失败或界面不在窗口上时调用 onFailure。
  /// 背景：分享面板是「延迟弹出」的，调用 present 后要过一会儿才真正显示，这段时间 presentedViewController
  /// 和 transitionCoordinator 都还是 nil，新的 present 会被 UIKit 静默丢弃（日志 "waiting for a delayed presention"）。
  /// 对 JS 对话框来说这会让 completionHandler 永远不被调用，WebKit 随即抛异常终止 App，所以要排队并确认弹出成功。
  static func presentSafely(
    _ controller: UIViewController, from presenter: UIViewController?, attempt: Int = 1,
    onFailure: @escaping () -> Void
  ) {
    let retry = {
      guard attempt < maxAttempts else {
        AppLog.shared.error("ui", "弹出 \(type(of: controller)) 失败：重试 \(attempt) 次仍被拒绝")
        onFailure()
        return
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + retryInterval) {
        presentSafely(controller, from: presenter, attempt: attempt + 1, onFailure: onFailure)
      }
    }
    guard let host = topmost(from: presenter), host.viewIfLoaded?.window != nil else {
      onFailure()
      return
    }
    let waitingForOther =
      inFlight != nil && inFlight !== controller
      && Date().timeIntervalSince(inFlightSince) < inFlightTimeout
    if waitingForOther || host.transitionCoordinator != nil || host.isBeingPresented {
      retry()
      return
    }
    // iPhone 上不需要；iPad 上分享面板缺 sourceView 会崩溃，这里兜底
    if let popover = controller.popoverPresentationController {
      popover.sourceView = host.view
      popover.sourceRect = CGRect(
        x: host.view.bounds.midX, y: host.view.bounds.midY, width: 0, height: 0)
    }
    inFlight = controller
    inFlightSince = Date()
    host.present(controller, animated: true) { [weak controller] in
      if let controller, inFlight === controller { inFlight = nil }
    }
    // 分享面板延迟弹出：present 之后 presentingViewController 暂时为 nil，不能据此重试（重复 present 会抛异常）
    if controller is UIActivityViewController { return }
    // 其他控制器被接受时 presentingViewController 会同步设上；仍为 nil 说明这次 present 被丢弃了
    if controller.presentingViewController == nil {
      if inFlight === controller { inFlight = nil }
      retry()
    }
  }

  /// presenter 之上最顶层、正在显示的控制器
  static func topmost(from presenter: UIViewController?) -> UIViewController? {
    var current = presenter
    while let presented = current?.presentedViewController, !presented.isBeingDismissed {
      current = presented
    }
    return current
  }
}
