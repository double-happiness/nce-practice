import XCTest

@testable import NCE

/// BridgeReply 的恰好一次、看门狗（E_TIMEOUT）与释放兜底（E_IO），以及模块按 op 声明的超时
final class BridgeRouterTests: XCTestCase {
  /// 记录 replyHandler 被调用的情况
  private final class ReplyRecorder {
    var calls: [(value: Any?, error: String?)] = []
    var onMainThread: [Bool] = []
    var expectation: XCTestExpectation?

    var handler: (Any?, String?) -> Void {
      { [self] value, error in
        calls.append((value, error))
        onMainThread.append(Thread.isMainThread)
        expectation?.fulfill()
      }
    }
  }

  /// 可配置行为的测试模块
  private final class FakeModule: BridgeModule {
    enum Behavior {
      case replyNow
      case replyFromBackground
      /// 保存闭包、不回复（模拟长操作）
      case hold
      /// 不保存也不回复（模拟漏回复的 bug）
      case drop
    }

    let namespaces = ["fake"]
    let ops: Set<String> = ["fake.op"]
    var behavior: Behavior
    var timeout: TimeInterval?
    var useDefaultTimeout: Bool
    var held: ((BridgeResult) -> Void)?

    init(_ behavior: Behavior, timeout: TimeInterval? = nil, useDefaultTimeout: Bool = false) {
      self.behavior = behavior
      self.timeout = timeout
      self.useDefaultTimeout = useDefaultTimeout
    }

    func replyTimeout(for op: String) -> TimeInterval? {
      useDefaultTimeout ? BridgeRouter.defaultReplyTimeout : timeout
    }

    func handle(_ call: BridgeCall, reply: @escaping (BridgeResult) -> Void) {
      switch behavior {
      case .replyNow: reply(.success(["ok": true]))
      case .replyFromBackground:
        DispatchQueue.global().async { reply(.success(["ok": true])) }
      case .hold: held = reply
      case .drop: break
      }
    }
  }

  /// 只用协议默认实现的模块，验证现有模块不改也能编译、默认 30 s
  private final class DefaultModule: BridgeModule {
    let namespaces = ["plain"]
    let ops: Set<String> = ["plain.op"]
    func handle(_ call: BridgeCall, reply: @escaping (BridgeResult) -> Void) {}
  }

  private let call = BridgeCall(op: "fake.op", args: [:])

  func testDefaultAndPerOpTimeouts() {
    XCTAssertEqual(BridgeRouter.defaultReplyTimeout, 30)
    XCTAssertEqual(DefaultModule().replyTimeout(for: "plain.op"), 30)
    let core = CoreBridge()
    XCTAssertEqual(core.replyTimeout(for: "env.info"), 30)
    XCTAssertNil(core.replyTimeout(for: "log"))
    XCTAssertNil(core.replyTimeout(for: "logs.export"), "logs.export 要等用户关闭分享面板，不能有超时")
  }

  /// T6/T7 的长操作：存储排在快照之后给宽，语音等权限框的不设原生超时
  func testStorageAndSpeechDeclareLongTimeouts() {
    let storage = StorageBridge()
    for op in ["fs.commit", "fs.snapshot", "fs.snapshots.list", "fs.stats"] {
      XCTAssertEqual(storage.replyTimeout(for: op), 120, op)
    }
    XCTAssertEqual(storage.replyTimeout(for: "fs.snapshots.restore"), 300)
    XCTAssertEqual(
      storage.nativeRoutes().first { $0.path == StorageBridge.packRoutePath }?.timeout, 120)

    let speech = SpeechBridge()
    XCTAssertNil(speech.replyTimeout(for: "speech.start"))
    XCTAssertNil(speech.replyTimeout(for: "speech.availability"))
    XCTAssertEqual(speech.replyTimeout(for: "speech.stop"), 30)
    XCTAssertEqual(speech.replyTimeout(for: "speech.abort"), 30)
  }

  func testReplyIsDeliveredExactlyOnce() {
    let recorder = ReplyRecorder()
    let reply = BridgeReply(op: "fake.op", recorder.handler)
    reply.send(.success(["a": 1]))
    reply.send(.failure(.io("第二次")))
    XCTAssertEqual(recorder.calls.count, 1)
    XCTAssertNil(recorder.calls.first?.error)
    XCTAssertEqual((recorder.calls.first?.value as? [String: Int])?["a"], 1)
  }

  func testNilSuccessBecomesNSNull() {
    let recorder = ReplyRecorder()
    BridgeReply(op: "fake.op", recorder.handler).send(.success(nil))
    XCTAssertTrue(recorder.calls.first?.value is NSNull)
  }

  func testReleasedWithoutReplySendsIOError() {
    let recorder = ReplyRecorder()
    do {
      _ = BridgeReply(op: "fake.op", recorder.handler)
    }
    XCTAssertEqual(recorder.calls.count, 1)
    XCTAssertEqual(recorder.calls.first?.error, "E_IO: 内部错误，操作未返回")
  }

  func testModuleDroppingReplyGetsIOError() {
    let recorder = ReplyRecorder()
    recorder.expectation = expectation(description: "E_IO")
    let module = FakeModule(.drop, timeout: 30)
    BridgeRouter.dispatch(call, to: module, reply: BridgeReply(op: call.op, recorder.handler))
    wait(for: [recorder.expectation!], timeout: 2)
    XCTAssertEqual(recorder.calls.count, 1)
    XCTAssertEqual(recorder.calls.first?.error, "E_IO: 内部错误，操作未返回")
  }

  func testWatchdogRepliesTimeoutAndIgnoresLateReply() {
    let recorder = ReplyRecorder()
    recorder.expectation = expectation(description: "E_TIMEOUT")
    let module = FakeModule(.hold, timeout: 0.1)
    BridgeRouter.dispatch(call, to: module, reply: BridgeReply(op: call.op, recorder.handler))
    XCTAssertTrue(recorder.calls.isEmpty, "到点之前不应回复")
    wait(for: [recorder.expectation!], timeout: 2)
    XCTAssertEqual(recorder.calls.count, 1)
    XCTAssertTrue(
      recorder.calls.first?.error?.hasPrefix("E_TIMEOUT: ") == true,
      "实际：\(recorder.calls.first?.error ?? "nil")")
    XCTAssertEqual(recorder.onMainThread, [true])

    // 模块之后才回复：被忽略，不会再调用 replyHandler；释放闭包也不会再补 E_IO
    module.held?(.success(["late": true]))
    module.held = nil
    RunLoop.main.run(until: Date().addingTimeInterval(0.1))
    XCTAssertEqual(recorder.calls.count, 1)
  }

  func testNoTimeoutDeclaredWaitsForReply() {
    let recorder = ReplyRecorder()
    let module = FakeModule(.hold, timeout: nil)
    BridgeRouter.dispatch(call, to: module, reply: BridgeReply(op: call.op, recorder.handler))
    RunLoop.main.run(until: Date().addingTimeInterval(0.3))
    XCTAssertTrue(recorder.calls.isEmpty, "没声明超时的 op 不应被看门狗打断")
    module.held?(.success(["shared": true]))
    XCTAssertEqual(recorder.calls.count, 1)
    XCTAssertNil(recorder.calls.first?.error)
  }

  func testReplyBeforeDeadlineCancelsWatchdog() {
    let recorder = ReplyRecorder()
    let module = FakeModule(.replyNow, timeout: 0.05)
    BridgeRouter.dispatch(call, to: module, reply: BridgeReply(op: call.op, recorder.handler))
    RunLoop.main.run(until: Date().addingTimeInterval(0.2))
    XCTAssertEqual(recorder.calls.count, 1)
    XCTAssertNil(recorder.calls.first?.error)
  }

  func testBackgroundReplyIsDeliveredOnMainThread() {
    let recorder = ReplyRecorder()
    recorder.expectation = expectation(description: "reply")
    let module = FakeModule(.replyFromBackground, useDefaultTimeout: true)
    BridgeRouter.dispatch(call, to: module, reply: BridgeReply(op: call.op, recorder.handler))
    wait(for: [recorder.expectation!], timeout: 2)
    XCTAssertEqual(recorder.onMainThread, [true])
    XCTAssertNil(recorder.calls.first?.error)
  }
}
