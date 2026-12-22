import Network
import XCTest

@testable import NCE

/// sync.request / sync.info：目标限定在局域网、参数校验，以及对着本机小 HTTP 服务的真实收发
final class SyncBridgeTests: XCTestCase {
  // MARK: - 主机白名单

  func testAllowedHosts() {
    for host in [
      "localhost", "LOCALHOST", "my-mac.local", "My-Mac.LOCAL", "a.b.local",
      "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.254", "192.168.1.5",
      "169.254.10.20", "127.0.0.1", "100.64.0.1", "100.127.255.254",
    ] {
      XCTAssertTrue(SyncBridge.isAllowedHost(host), host)
    }
  }

  func testRejectedHosts() {
    for host in [
      "", "example.com", "local", ".local", "a..local", "-a.local", "mac.local.evil.com",
      "evil-local", "localhost.evil.com", "mac.local\n", "mac.local.",
      "8.8.8.8", "11.0.0.1", "172.15.0.1", "172.32.0.1", "192.169.1.1", "100.63.0.1",
      "100.128.0.1", "0.0.0.0", "10.0.0.256", "10.0.0", "10.0.0.1.2", "10.0.0.1.evil.com",
      "010.0.0.1", "0x0a.0.0.1", "167772161", "１０.0.0.1", "[::1]", "[fe80::1]",
    ] {
      XCTAssertFalse(SyncBridge.isAllowedHost(host), host)
    }
  }

  func testRejectedURLs() {
    for url in [
      "", "192.168.1.5:3737", "https://192.168.1.5/", "ftp://192.168.1.5/", "file:///etc/passwd",
      "app://localhost/index.html", "http://", "http:///api", "http://example.com/",
      "http://user:pw@192.168.1.5/", "http://user@192.168.1.5/", "http://192.168.1.5@example.com/",
      "http://example.com#192.168.1.5", "http://example.com/?h=mac.local", "http://mac%2elocal/",
      "http://[::1]:3737/",
    ] {
      assertBadArgs(["url": url, "method": "GET"], url)
    }
  }

  // MARK: - 参数

  func testRequestDefaultsAndLimits() throws {
    let url = "http://192.168.1.5:3737/api/sync/hello"
    let request = try SyncBridge.makeRequest(["url": url, "method": "GET"])
    XCTAssertEqual(request.url?.absoluteString, url)
    XCTAssertEqual(request.timeoutInterval, 15)
    XCTAssertFalse(request.httpShouldHandleCookies)
    XCTAssertNil(request.httpBody)

    let custom = try SyncBridge.makeRequest([
      "url": url, "method": "POST", "body": "你好", "timeoutMs": 2500,
      "headers": ["Authorization": "Bearer t"],
    ])
    XCTAssertEqual(custom.timeoutInterval, 2.5)
    XCTAssertEqual(custom.httpBody, Data("你好".utf8))
    XCTAssertEqual(custom.value(forHTTPHeaderField: "Authorization"), "Bearer t")
    XCTAssertEqual(custom.value(forHTTPHeaderField: "Content-Type"), "application/json")

    let capped = try SyncBridge.makeRequest(["url": url, "method": "GET", "timeoutMs": 999_999])
    XCTAssertEqual(capped.timeoutInterval, 60)
    let timeout = try XCTUnwrap(SyncBridge().replyTimeout(for: "sync.request"))
    XCTAssertGreaterThan(timeout, SyncBridge.maxTimeout)
  }

  func testRejectedArguments() {
    let base: [String: Any] = ["url": "http://127.0.0.1/", "method": "POST"]
    let cases: [(String, [String: Any])] = [
      ("缺 url", ["url": NSNull()]), ("url 类型", ["url": 1]),
      ("缺 method", ["method": NSNull()]), ("DELETE", ["method": "DELETE"]),
      ("小写 get", ["method": "get"]), ("GET 带 body", ["method": "GET", "body": "x"]),
      ("body 类型", ["body": ["a": 1]]), ("headers 类型", ["headers": "x"]),
      ("头的值类型", ["headers": ["X-A": 1]]), ("头的值换行", ["headers": ["X-A": "a\r\nB: c"]]),
      ("头的名称", ["headers": ["X A": "a"]]), ("Cookie", ["headers": ["cookie": "a=b"]]),
      ("Host", ["headers": ["Host": "example.com"]]),
      ("timeout 0", ["timeoutMs": 0]), ("timeout 负数", ["timeoutMs": -1]),
      ("timeout 布尔", ["timeoutMs": true]), ("timeout 字符串", ["timeoutMs": "100"]),
    ]
    for (name, override) in cases {
      assertBadArgs(base.merging(override) { $1 }, name)
    }
  }

  func testOversizedRequestBodyIsRejected() {
    // 按字节数算：4 个汉字 12 字节
    XCTAssertThrowsError(
      try SyncBridge.makeRequest(
        ["url": "http://127.0.0.1/", "method": "POST", "body": "一二三四"],
        limits: .init(requestBytes: 11))
    ) { XCTAssertEqual(($0 as? BridgeError)?.code, BridgeErrorCode.badArgs) }
    XCTAssertEqual(SyncBridge.Limits().requestBytes, 10 * 1024 * 1024)
    XCTAssertEqual(SyncBridge.Limits().responseBytes, 20 * 1024 * 1024)
  }

  func testHeaderErrorDoesNotLeakValue() {
    XCTAssertThrowsError(
      try SyncBridge.makeRequest([
        "url": "http://127.0.0.1/", "method": "GET", "headers": ["Authorization": "secret\n"],
      ])
    ) { XCTAssertFalse(String(describing: $0).contains("secret")) }
  }

  // MARK: - 真实收发

  func testPostRoundTrip() throws {
    let server = try startServer { _ in TestHTTPServer.response(200, body: "{\"结果\":1}") }
    let value = try success([
      "url": server.url("/api/sync/exchange"), "method": "POST", "body": "{\"数据\":2}",
      "headers": ["Authorization": "Bearer abc"],
    ])
    XCTAssertEqual(value["status"] as? Int, 200)
    XCTAssertEqual(value["body"] as? String, "{\"结果\":1}")
    let received = try XCTUnwrap(server.requests.first)
    XCTAssertTrue(received.hasPrefix("POST /api/sync/exchange HTTP/1.1\r\n"), received)
    XCTAssertTrue(received.contains("Authorization: Bearer abc\r\n"), received)
    XCTAssertTrue(received.hasSuffix("\r\n\r\n{\"数据\":2}"), received)
  }

  func testNon2xxIsNotAFailure() throws {
    let server = try startServer { _ in
      TestHTTPServer.response(401, body: "{\"code\":\"E_LOGIN\"}")
    }
    let value = try success(["url": server.url("/"), "method": "GET"])
    XCTAssertEqual(value["status"] as? Int, 401)
    XCTAssertEqual(value["body"] as? String, "{\"code\":\"E_LOGIN\"}")
  }

  func testCookiesAndCacheAreNotUsed() throws {
    let server = try startServer { _ in
      TestHTTPServer.response(
        200, headers: ["Set-Cookie": "sid=1; Path=/", "Cache-Control": "max-age=600"], body: "ok")
    }
    let bridge = SyncBridge()
    let args: [String: Any] = ["url": server.url("/"), "method": "GET"]
    _ = try success(args, bridge: bridge)
    _ = try success(args, bridge: bridge)
    XCTAssertEqual(server.requests.count, 2, "第二次不能用缓存")
    XCTAssertFalse(server.requests.contains { $0.lowercased().contains("\r\ncookie:") })
  }

  func testOversizedResponseWithContentLength() throws {
    let server = try startServer { _ in
      TestHTTPServer.response(200, body: String(repeating: "x", count: 2048))
    }
    let bridge = SyncBridge(limits: .init(responseBytes: 1024))
    XCTAssertEqual(
      try failure(["url": server.url("/"), "method": "GET"], bridge: bridge).code,
      BridgeErrorCode.io)
  }

  func testOversizedResponseWithoutContentLength() throws {
    let server = try startServer { _ in
      Data(("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n" + String(repeating: "x", count: 2048)).utf8)
    }
    let bridge = SyncBridge(limits: .init(responseBytes: 1024))
    let error = try failure(["url": server.url("/"), "method": "GET"], bridge: bridge)
    XCTAssertEqual(error.code, BridgeErrorCode.io)
    XCTAssertTrue(error.message.contains("过大"), error.message)
  }

  func testNonUTF8ResponseFails() throws {
    let server = try startServer { _ in
      Data("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n".utf8) + Data([0xFF, 0xFE])
    }
    XCTAssertEqual(
      try failure(["url": server.url("/"), "method": "GET"]).code, BridgeErrorCode.io)
  }

  func testConnectionRefusedIsOffline() throws {
    let server = try startServer { _ in Data() }
    let url = server.url("/")
    server.stop()
    XCTAssertEqual(try failure(["url": url, "method": "GET"]).code, BridgeErrorCode.offline)
  }

  func testSilentServerTimesOut() throws {
    let server = try startServer { _ in nil }
    let error = try failure(["url": server.url("/"), "method": "GET", "timeoutMs": 300])
    XCTAssertEqual(error.code, BridgeErrorCode.timeout)
  }

  func testRedirectToPublicHostIsRejected() throws {
    let server = try startServer { _ in
      TestHTTPServer.response(302, headers: ["Location": "http://example.com/steal"])
    }
    let error = try failure(["url": server.url("/"), "method": "GET"])
    XCTAssertEqual(error.code, BridgeErrorCode.badArgs)
    XCTAssertTrue(error.message.contains("重定向"), error.message)
  }

  func testRedirectWithinLANDropsTokenOnOtherPort() throws {
    let target = try startServer { _ in TestHTTPServer.response(200, body: "moved") }
    let location = target.url("/new")
    let server = try startServer { _ in
      TestHTTPServer.response(302, headers: ["Location": location])
    }
    let value = try success([
      "url": server.url("/"), "method": "GET", "headers": ["Authorization": "Bearer abc"],
    ])
    XCTAssertEqual(value["body"] as? String, "moved")
    XCTAssertTrue(try XCTUnwrap(server.requests.first).contains("Bearer abc"))
    XCTAssertFalse(try XCTUnwrap(target.requests.first).contains("Bearer abc"))
  }

  // MARK: - 错误翻译与配置

  func testErrorMapping() {
    func code(_ code: Int, _ userInfo: [String: Any] = [:]) -> String {
      SyncExchange.bridgeError(
        from: NSError(domain: NSURLErrorDomain, code: code, userInfo: userInfo)
      ).code
    }
    XCTAssertEqual(code(NSURLErrorTimedOut), BridgeErrorCode.timeout)
    XCTAssertEqual(code(NSURLErrorCannotFindHost), BridgeErrorCode.offline)
    XCTAssertEqual(code(NSURLErrorNotConnectedToInternet), BridgeErrorCode.offline)
    XCTAssertEqual(code(NSURLErrorBadServerResponse), BridgeErrorCode.io)
    XCTAssertEqual(
      code(
        NSURLErrorNotConnectedToInternet,
        ["_NSURLErrorNWPathKey": "unsatisfied (Local network prohibited), interface: en0"]),
      BridgeErrorCode.denied)
    let dns = NSError(
      domain: "kCFErrorDomainCFNetwork", code: -1003, userInfo: ["_kCFStreamErrorCodeKey": -65570])
    XCTAssertEqual(
      code(NSURLErrorCannotFindHost, [NSUnderlyingErrorKey: dns]), BridgeErrorCode.denied)
  }

  func testInfo() throws {
    let bridge = SyncBridge(defaultHost: " my-mac.local:3737\n")
    let info = try result(["": 0], op: "sync.info", bridge: bridge).get()
    XCTAssertEqual(info["defaultHost"] as? String, "my-mac.local:3737")
    XCTAssertEqual(info["deviceName"] as? String, UIDevice.current.name)
  }

  func testInfoPlistAllowsOnlyLocalNetworking() throws {
    let info = try XCTUnwrap(Bundle.main.infoDictionary)
    let ats = try XCTUnwrap(info["NSAppTransportSecurity"] as? [String: Any])
    XCTAssertEqual(Set(ats.keys), ["NSAllowsLocalNetworking", "NSExceptionDomains"])
    let exceptions = try XCTUnwrap(ats["NSExceptionDomains"] as? [String: Any])
    XCTAssertEqual(Array(exceptions.keys), ["100.64.0.0/10"])
    XCTAssertEqual(ats["NSAllowsLocalNetworking"] as? Bool, true)
    XCTAssertFalse(try XCTUnwrap(info["NSLocalNetworkUsageDescription"] as? String).isEmpty)
    XCTAssertFalse(try XCTUnwrap(info["NCESyncHost"] as? String).contains("$("))
  }

  // MARK: - 辅助

  private func assertBadArgs(
    _ args: [String: Any], _ name: String, file: StaticString = #filePath, line: UInt = #line
  ) {
    XCTAssertThrowsError(try SyncBridge.makeRequest(args), name, file: file, line: line) {
      XCTAssertEqual(($0 as? BridgeError)?.code, BridgeErrorCode.badArgs, name, file: file, line: line)
    }
  }

  private func startServer(_ respond: @escaping (String) -> Data?) throws -> TestHTTPServer {
    let server = try TestHTTPServer(respond: respond)
    addTeardownBlock { server.stop() }
    return server
  }

  private func result(
    _ args: [String: Any], op: String = "sync.request", bridge: SyncBridge = SyncBridge()
  ) -> Result<[String: Any], BridgeError> {
    let done = expectation(description: "reply")
    var outcome: BridgeResult?
    bridge.handle(BridgeCall(op: op, args: args)) { result in
      DispatchQueue.main.async {
        outcome = result
        done.fulfill()
      }
    }
    wait(for: [done], timeout: 20)
    switch outcome {
    case .success(let value): return .success(value as? [String: Any] ?? [:])
    case .failure(let error): return .failure(error)
    case nil: return .failure(.io("没有回复"))
    }
  }

  private func success(
    _ args: [String: Any], bridge: SyncBridge = SyncBridge()
  ) throws -> [String: Any] {
    try result(args, bridge: bridge).get()
  }

  private func failure(
    _ args: [String: Any], bridge: SyncBridge = SyncBridge()
  ) throws -> BridgeError {
    switch result(args, bridge: bridge) {
    case .success(let value):
      XCTFail("应失败，实际返回 \(value)")
      throw BridgeError.io("应失败")
    case .failure(let error): return error
    }
  }
}

/// 只听 127.0.0.1 的最小 HTTP 服务：每个连接处理一个请求就关闭。
/// `respond` 收到完整请求文本，返回要写回的原始字节；返回 nil 表示收下请求但不回应
private final class TestHTTPServer {
  private let listener: NWListener
  private let queue = DispatchQueue(label: "nce.tests.http")
  private let respond: (String) -> Data?
  private var received: [String] = []
  private var connections: [NWConnection] = []
  private var port: UInt16 = 0

  var requests: [String] { queue.sync { received } }

  init(respond: @escaping (String) -> Data?) throws {
    self.respond = respond
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
    listener = try NWListener(using: parameters)
    let ready = DispatchSemaphore(value: 0)
    listener.stateUpdateHandler = { state in
      if case .ready = state { ready.signal() }
    }
    listener.newConnectionHandler = { [weak self] connection in
      guard let self else { return }
      self.connections.append(connection)
      connection.start(queue: self.queue)
      self.receive(connection, Data())
    }
    listener.start(queue: queue)
    guard ready.wait(timeout: .now() + 5) == .success, let port = listener.port?.rawValue else {
      throw BridgeError.io("测试服务没有启动")
    }
    self.port = port
  }

  func url(_ path: String) -> String { "http://127.0.0.1:\(port)\(path)" }

  func stop() {
    queue.sync {
      listener.cancel()
      connections.forEach { $0.cancel() }
      connections = []
    }
  }

  static func response(_ status: Int, headers: [String: String] = [:], body: String = "") -> Data {
    let extra = headers.map { "\($0.key): \($0.value)\r\n" }.joined()
    return Data(
      "HTTP/1.1 \(status) X\r\n\(extra)Content-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
        .utf8)
  }

  private func receive(_ connection: NWConnection, _ buffer: Data) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, _, error in
      guard let self, error == nil, let data else { return }
      let buffer = buffer + data
      guard Self.isComplete(buffer) else { return self.receive(connection, buffer) }
      let text = String(decoding: buffer, as: UTF8.self)
      self.received.append(text)
      guard let reply = self.respond(text) else { return }
      connection.send(
        content: reply, contentContext: .finalMessage, isComplete: true,
        completion: .contentProcessed { _ in })
    }
  }

  private static func isComplete(_ buffer: Data) -> Bool {
    guard let headerEnd = buffer.range(of: Data("\r\n\r\n".utf8)) else { return false }
    let head = String(decoding: buffer[..<headerEnd.lowerBound], as: UTF8.self).lowercased()
    let length =
      head.components(separatedBy: "\r\n").first { $0.hasPrefix("content-length:") }
      .flatMap { Int($0.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) }
    return buffer.count - headerEnd.upperBound >= (length ?? 0)
  }
}
