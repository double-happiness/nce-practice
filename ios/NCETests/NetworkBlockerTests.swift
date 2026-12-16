import WebKit
import XCTest

@testable import NCE

/// 网络拦截规则：覆盖 http(s) 与 ws(s)、能编译；编译失败重试一次后报失败
final class NetworkBlockerTests: XCTestCase {
  private func temporaryStore() throws -> WKContentRuleListStore {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("nce-rules-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
    return try XCTUnwrap(WKContentRuleListStore(url: directory))
  }

  func testRulesBlockHTTPAndWebSocket() throws {
    let data = Data(WebViewController.blockNetworkRules.utf8)
    let rules = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
    let filters = rules.compactMap { ($0["trigger"] as? [String: Any])?["url-filter"] as? String }
    XCTAssertEqual(Set(filters), ["^https?://", "^wss?://"])
    for rule in rules {
      XCTAssertEqual((rule["action"] as? [String: Any])?["type"] as? String, "block")
    }
  }

  func testRulesCompile() throws {
    let store = try temporaryStore()
    let done = expectation(description: "compile")
    var outcome: Result<WKContentRuleList, Error>?
    WebViewController.compileNetworkBlocker(store: store) { result in
      outcome = result
      done.fulfill()
    }
    wait(for: [done], timeout: 10)
    if case .failure(let error) = outcome { XCTFail("规则编译失败：\(error)") }
  }

  func testInvalidRulesFailAfterRetry() throws {
    let store = try temporaryStore()
    let done = expectation(description: "compile")
    var outcome: Result<WKContentRuleList, Error>?
    WebViewController.compileNetworkBlocker(store: store, rules: "not json") { result in
      outcome = result
      done.fulfill()
    }
    wait(for: [done], timeout: 10)
    guard case .failure = outcome else { return XCTFail("非法规则应编译失败") }
  }

  private struct Failure: Error {}

  func testRetryingRunsOnceMoreAfterFailure() {
    var calls = 0
    var failures: [Int] = []
    let done = expectation(description: "done")
    WebViewController.retrying(
      attempts: 2,
      operation: { (finish: @escaping (Result<Int, Error>) -> Void) in
        calls += 1
        finish(calls == 1 ? .failure(Failure()) : .success(42))
      },
      onFailure: { attempt, _ in failures.append(attempt) },
      completion: { result in
        XCTAssertEqual(try? result.get(), 42)
        done.fulfill()
      })
    wait(for: [done], timeout: 2)
    XCTAssertEqual(calls, 2)
    XCTAssertEqual(failures, [1])
  }

  func testRetryingGivesUpAfterAttempts() {
    var calls = 0
    let done = expectation(description: "done")
    WebViewController.retrying(
      attempts: 2,
      operation: { (finish: @escaping (Result<Int, Error>) -> Void) in
        calls += 1
        DispatchQueue.global().async { finish(.failure(Failure())) }
      },
      completion: { result in
        XCTAssertTrue(Thread.isMainThread)
        if case .success = result { XCTFail("应失败") }
        done.fulfill()
      })
    wait(for: [done], timeout: 2)
    XCTAssertEqual(calls, 2)
  }
}
