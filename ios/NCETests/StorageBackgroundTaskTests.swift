import UIKit
import XCTest

@testable import NCE

/// 进后台时的存储后台任务（设计 §5.3-9）：等已入队的写入做完才结束，恰好结束一次
final class StorageBackgroundTaskTests: XCTestCase {
  private var sandbox: StorageSandbox!
  private var started = 0
  private var ended: [Int] = []
  private var expire: (() -> Void)?

  override func setUpWithError() throws {
    sandbox = try StorageSandbox()
    started = 0
    ended = []
    expire = nil
  }

  override func tearDown() {
    sandbox.remove()
    sandbox = nil
  }

  private func makeTask(_ store: OverlayStore, grace: TimeInterval = 0.05) -> StorageBackgroundTask
  {
    StorageBackgroundTask(
      store: store, grace: grace,
      begin: { [unowned self] onExpiration in
        started += 1
        expire = onExpiration
        return UIBackgroundTaskIdentifier(rawValue: started)
      }, end: { [unowned self] in ended.append($0.rawValue) })
  }

  private func spin(_ seconds: TimeInterval) {
    RunLoop.main.run(until: Date().addingTimeInterval(seconds))
  }

  func testEndsOnlyAfterQueuedWritesFinish() throws {
    let store = sandbox.makeStore()
    let task = makeTask(store)
    let gate = DispatchSemaphore(value: 0)
    store.perform("gate", { gate.wait() }) { _ in }
    task.start()
    // 进后台之后页面才交过来的写入
    var written = false
    store.commit(batchId: "b", operations: [.write(path: "data/a.json", text: "a")]) { result in
      let ok = (try? result.get()) != nil
      DispatchQueue.main.async { written = ok }
    }
    spin(0.3)
    XCTAssertEqual(ended, [], "写入还没做完，不能结束")
    gate.signal()
    spin(0.3)
    XCTAssertTrue(written)
    XCTAssertEqual(ended, [1])
    task.finish()
    XCTAssertEqual(ended, [1], "不重复结束")
  }

  func testForegroundEndsEarlyAndOldCleanupDoesNotEndTheNextTask() throws {
    let task = makeTask(sandbox.makeStore(), grace: 0.2)
    task.start()
    task.finish()
    XCTAssertEqual(ended, [1])
    spin(0.12)
    task.start()
    spin(0.12)  // 第一次安排的收尾在这期间到点
    XCTAssertEqual(ended, [1])
    spin(0.3)
    XCTAssertEqual(ended, [1, 2])
  }

  func testExpirationEndsTheTaskOnce() throws {
    let store = sandbox.makeStore()
    let task = makeTask(store)
    let gate = DispatchSemaphore(value: 0)
    store.perform("gate", { gate.wait() }) { _ in }
    task.start()
    spin(0.1)
    expire?()
    XCTAssertEqual(ended, [1], "时间用尽必须结束，否则系统会终止 App")
    gate.signal()
    spin(0.2)
    XCTAssertEqual(ended, [1])
  }
}
