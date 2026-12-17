import WebKit
import XCTest

@testable import NCE

/// BridgeRouter.queryPagePlayback：停用音频会话之前，用真实的 WKWebView 和 App 里那份 now-playing.js 确认页面有没有在出声
final class PagePlaybackTests: XCTestCase {
  private final class IgnoreMessages: NSObject, WKScriptMessageHandler {
    func userContentController(
      _ controller: WKUserContentController, didReceive message: WKScriptMessage
    ) {}
  }

  private let router = BridgeRouter()
  private var webView: WKWebView!

  override func setUpWithError() throws {
    try super.setUpWithError()
    try makeWebView(withRuntime: true)
  }

  /// withRuntime：和 App 页面一样在 document start 注入 now-playing.js。
  /// nativePlay 是包装之前的 play，用来模拟用户点 <audio controls> 的系统按钮（不经过页面里的 play()）
  private func makeWebView(withRuntime: Bool) throws {
    webView?.removeFromSuperview()
    let config = WKWebViewConfiguration()
    if withRuntime {
      let runtime = try XCTUnwrap(AppPaths.bundleApp)
        .appendingPathComponent("runtime/now-playing.js")
      let setup = """
        window.nativePlay = HTMLMediaElement.prototype.play;
        window.__NCE_APP__ = { bridge: { on: () => () => {} } };
        """
      for source in [setup, try String(contentsOf: runtime, encoding: .utf8)] {
        config.userContentController.addUserScript(
          UserScriptLoader.makeScript(source: source, sourceURL: "app://localhost/test.js"))
      }
      config.userContentController.add(IgnoreMessages(), name: BridgeRouter.handlerName)
    }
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

  /// 拿不准就不停用会话：页面还没加载、或没有 App 运行时
  func testUnknownWithoutRuntime() throws {
    XCTAssertEqual(queryPlayback(), .unknown, "还没加载页面")
    try makeWebView(withRuntime: false)
    load("<p>没有 now-playing.js</p>")
    XCTAssertEqual(queryPlayback(), .unknown)
  }

  func testQuietPage() {
    load("<p>安静</p>")
    XCTAssertEqual(queryPlayback(), .quiet)
  }

  private static func audioTag(_ id: String, _ attributes: String = "") -> String {
    "<audio id='\(id)' \(attributes) src='data:audio/wav;base64,\(silentWAV)'></audio>"
  }

  /// 打开课文就是这种情况：播放器预加载了，但一次也没放过
  func testPreloadedAudioThatNeverPlayedIsQuiet() {
    load(Self.audioTag("a", "preload='metadata'"))
    runScript(
      """
      const a = document.getElementById('a');
      if (a.readyState < 1) await new Promise((r) => a.addEventListener('loadedmetadata', r, { once: true }));
      """)
    XCTAssertEqual(queryPlayback(), .quiet)
  }

  func testAudioElementPlayingThenPaused() {
    load(Self.audioTag("a", "loop"))
    runScript("await document.getElementById('a').play();")
    XCTAssertEqual(queryPlayback(), .playing)
    runScript("document.getElementById('a').pause();")
    XCTAssertEqual(queryPlayback(), .quiet, "暂停的 <audio> 没有在跑的 I/O，可以停用会话")
  }

  func testFinishedAudioIsQuiet() {
    load(Self.audioTag("a"))
    runScript(
      """
      const a = document.getElementById('a');
      const ended = new Promise((r) => a.addEventListener('ended', r, { once: true }));
      await a.play();
      await ended;
      """)
    XCTAssertEqual(queryPlayback(), .quiet)
  }

  /// 课文暂停着，又点了单词发音或句子 🔊（游离的 new Audio()）：在出声，不能停用会话
  func testDetachedAudioPlayingWhileAnotherIsPaused() {
    load(Self.audioTag("a", "loop"))
    runScript(
      """
      const a = document.getElementById('a');
      await a.play();
      a.pause();
      window.word = new Audio(a.src);
      window.word.loop = true;
      await window.word.play();
      """)
    XCTAssertEqual(queryPlayback(), .playing)
    runScript("window.word.pause();")
    XCTAssertEqual(queryPlayback(), .quiet)
  }

  /// 录音回放的 <audio controls>：点系统按钮播放不经过页面里的 play()
  func testPlaybackFromNativeControlsCounts() {
    load(Self.audioTag("a", "controls loop"))
    runScript("await window.nativePlay.call(document.getElementById('a'));")
    XCTAssertEqual(queryPlayback(), .playing)
  }

  func testSilentElementsAreQuiet() {
    load(Self.audioTag("a", "loop"))
    runScript("await document.getElementById('a').play();")
    runScript("document.getElementById('a').muted = true;")
    XCTAssertEqual(queryPlayback(), .quiet, "静音")
    runScript(
      """
      const a = document.getElementById('a');
      a.muted = false;
      a.removeAttribute('src');
      a.load();
      """)
    XCTAssertEqual(queryPlayback(), .quiet, "src 被卸掉")
    runScript("await new Audio('data:audio/wav;base64,AAAA').play().catch(() => {});")
    XCTAssertEqual(queryPlayback(), .quiet, "加载出错")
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
