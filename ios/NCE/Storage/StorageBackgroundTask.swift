import UIKit

/// 进后台时向系统申请一段运行时间（beginBackgroundTask），让学习数据写完再被挂起（§5.3-9）。
///
/// 每个 fs.commit 已经各自包了后台任务（StorageBridge），但那是从消息到达原生才开始的：页面收到 background 之后
/// 才补交的改动，和排在队列里的快照、恢复，都没有保护。这里从进后台那一刻占住：先留 grace 秒等页面把改动交过来，
/// 再排到存储串行队列的末尾，等已入队的操作全部做完就结束。回到前台时提前结束。
///
/// 只在主线程使用。
final class StorageBackgroundTask {
  typealias Begin = (_ onExpiration: @escaping () -> Void) -> UIBackgroundTaskIdentifier
  typealias End = (UIBackgroundTaskIdentifier) -> Void

  private static let logCategory = "storage"

  private let store: OverlayStore
  private let grace: TimeInterval
  private let begin: Begin
  private let end: End
  private var task = UIBackgroundTaskIdentifier.invalid
  /// 每次进后台加 1：上一次进后台安排的收尾不能结束这一次的任务
  private var generation = 0

  /// - Parameters:
  ///   - grace: 等页面把没落盘的改动交过来的时间；系统一共约给 30 s
  ///   - begin、end: 申请和结束后台任务（测试里注入）
  init(
    store: OverlayStore = .shared, grace: TimeInterval = 3,
    begin: @escaping Begin = {
      UIApplication.shared.beginBackgroundTask(
        withName: "nce.storage.background", expirationHandler: $0)
    },
    end: @escaping End = { UIApplication.shared.endBackgroundTask($0) }
  ) {
    self.store = store
    self.grace = grace
    self.begin = begin
    self.end = end
  }

  /// 进后台时、通知页面之前调用
  func start() {
    finish()
    generation += 1
    let current = generation
    task = begin { [weak self] in
      AppLog.shared.warn(Self.logCategory, "进后台后的收尾时间用尽，存储操作可能还没做完")
      self?.finish(current)
    }
    guard task != .invalid else {
      AppLog.shared.warn(Self.logCategory, "系统没有给后台运行时间，没落盘的改动等回到前台再试")
      return
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + grace) { [weak self] in
      guard let self, self.generation == current, self.task != .invalid else { return }
      self.store.perform("进后台后的收尾", {}) { _ in
        DispatchQueue.main.async { self.finish(current) }
      }
    }
  }

  /// 回到前台时调用；没有进行中的任务时什么都不做
  func finish() {
    finish(generation)
  }

  private func finish(_ expected: Int) {
    guard expected == generation, task != .invalid else { return }
    end(task)
    task = .invalid
  }
}
