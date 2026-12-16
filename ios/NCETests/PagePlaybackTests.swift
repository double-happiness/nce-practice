import WebKit
import XCTest

@testable import NCE

/// BridgeRouter.queryPagePlayback：停用音频会话之前，用真实的 WKWebView 确认页面有没有在出声
final class PagePlaybackTests: XCTestCase {
  private let router = BridgeRouter()
  private var webView: WKWebView!

  override func setUpWithError() throws {
    try super.setUpWithError()
    let config = WKWebViewConfiguration()
    config.allowsInlineMediaPlayback = true
    config.mediaTypesRequiringUserActionForPlayback = []
    webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 480), configuration: config)
    router.webView = webView
    // 不在窗口上的 WKWebView 不加载媒体，play() 会一直挂着；挂到测试宿主 App 的窗口最底层
    let window = try XCTUnwrap(
      UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.windows.first }
        .first)
    window.insertSubview(webView, at: 0)
  }

  override func tearDown() {
    webView.removeFromSuperview()
    super.tearDown()
  }

  private func load(_ html: String) {
    let loaded = expectation(description: "页面加载")
    let observer = webView.observe(\.isLoading, options: [.new]) { webView, _ in
      if !webView.isLoading { loaded.fulfill() }
    }
    loaded.assertForOverFulfill = false
    webView.loadHTMLString(html, baseURL: nil)
    wait(for: [loaded], timeout: 30)
    observer.invalidate()
  }

  private func runScript(_ script: String) {
    let done = expectation(description: "脚本")
    webView.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
      if case .failure(let error) = result { XCTFail("脚本出错：\(error)") }
      done.fulfill()
    }
    wait(for: [done], timeout: 30)
  }

  private func queryPlayback() -> PagePlayback {
    let done = expectation(description: "查询")
    var answer = PagePlayback.unknown
    router.queryPagePlayback {
      answer = $0
      done.fulfill()
    }
    wait(for: [done], timeout: 30)
    return answer
  }

  /// 1 秒的静音 WAV（8 kHz、8 位、单声道）
  private static let silentWAV: String = {
    var data = Data()
    func append(_ value: UInt32, bytes: Int) {
      for index in 0..<bytes { data.append(UInt8((value >> (8 * index)) & 0xff)) }
    }
    data.append(Data("RIFF".utf8))
    append(36 + 8000, bytes: 4)
    data.append(Data("WAVEfmt ".utf8))
    append(16, bytes: 4)
    append(1, bytes: 2)
    append(1, bytes: 2)
    append(8000, bytes: 4)
    append(8000, bytes: 4)
    append(1, bytes: 2)
    append(8, bytes: 2)
    data.append(Data("data".utf8))
    append(8000, bytes: 4)
    data.append(Data(repeating: 128, count: 8000))
    return data.base64EncodedString()
  }()

  func testUnknownWithoutWebView() {
    router.webView = nil
    XCTAssertEqual(queryPlayback(), .unknown)
  }

  func testQuietPage() {
    load("<p>安静</p>")
    XCTAssertEqual(queryPlayback(), .quiet)
  }

  func testAudioElementPlayingThenPaused() {
    load("<audio id='a' loop src='data:audio/wav;base64,\(Self.silentWAV)'></audio>")
    runScript("await document.getElementById('a').play();")
    XCTAssertEqual(queryPlayback(), .playing)
    runScript("document.getElementById('a').pause();")
    XCTAssertEqual(queryPlayback(), .quiet, "暂停的 <audio> 没有在跑的 I/O，可以停用会话")
  }

  /// TTS 不是媒体元素，要单独问页面；用假的 speechSynthesis，不依赖模拟器有没有声音
  func testSpeechSynthesisCountsAsPlaying() {
    load("<p>朗读</p>")
    for state in ["speaking: true, pending: false", "speaking: false, pending: true"] {
      runScript(
        "Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: { \(state) } });"
      )
      XCTAssertEqual(queryPlayback(), .playing, state)
    }
  }
}
