import XCTest

@testable import NCE

/// 分享面板弹不出来时：ShareSheet 报 presentFailed，logs.export 回 E_IO（不再回 { shared: false }）
final class LogsExportTests: XCTestCase {
  private final class FakeHost: BridgeHost {
    var presenter: UIViewController?
    func emit(channel: String, payload: [String: Any]) {}
    func reloadWebView() {}
  }

  private func temporaryFile() throws -> URL {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("nce-share-\(UUID().uuidString).txt")
    try Data("x".utf8).write(to: url)
    addTeardownBlock { try? FileManager.default.removeItem(at: url) }
    return url
  }

  func testShareSheetWithoutPresenterFails() throws {
    var outcomes: [ShareSheet.Outcome] = []
    ShareSheet.present(urls: [try temporaryFile()], from: nil) { outcomes.append($0) }
    XCTAssertEqual(outcomes, [.presentFailed])
  }

  func testShareSheetFromDetachedControllerFails() throws {
    // 不在窗口上的控制器弹不出任何东西
    let detached = UIViewController()
    _ = detached.view
    var outcomes: [ShareSheet.Outcome] = []
    ShareSheet.present(urls: [try temporaryFile()], from: detached) { outcomes.append($0) }
    XCTAssertEqual(outcomes, [.presentFailed])
  }

  func testLogsExportRepliesIOErrorWhenSheetCannotBePresented() {
    // 确保至少有一个日志文件（测试宿主 App 启动时也会写）
    AppLog.shared.info("test", "logs.export 测试")
    let host = FakeHost()
    host.presenter = UIViewController()  // 不在窗口上
    let core = CoreBridge()
    core.attach(host: host)

    let done = expectation(description: "reply")
    var replyError: String?
    var replyValue: Any?
    let reply = BridgeReply(op: "logs.export") { value, error in
      replyValue = value
      replyError = error
      done.fulfill()
    }
    BridgeRouter.dispatch(BridgeCall(op: "logs.export", args: [:]), to: core, reply: reply)
    wait(for: [done], timeout: 5)
    XCTAssertNil(replyValue)
    XCTAssertTrue(replyError?.hasPrefix("E_IO: ") == true, "实际：\(replyError ?? "nil")")
    XCTAssertNotEqual(replyError, BridgeReply.droppedError.replyText, "应是明确的 E_IO，而不是释放兜底")
  }
}
