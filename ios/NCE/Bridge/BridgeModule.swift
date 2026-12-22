import UIKit

// 原生桥协议（§8.4）：
// JS 调原生：window.webkit.messageHandlers.nce.postMessage({ op, args }) → Promise
//   成功：reply(result, nil)；失败：reply(nil, "<CODE>: <中文说明>")，bridge-client 转成带 code 的 Error
// 原生调 JS：BridgeHost.emit(channel:payload:) → window.__NCE_APP__.bridge._emit(channel, payload)

/// 错误码。§8.4 表里的码由各 op 使用；E_UNKNOWN_OP、E_FORBIDDEN 是路由层的，E_TODO 只给接口桩用
enum BridgeErrorCode {
  static let badArgs = "E_BAD_ARGS"
  static let path = "E_PATH"
  static let io = "E_IO"
  static let noSpace = "E_NO_SPACE"
  static let notFound = "E_NOT_FOUND"
  static let busy = "E_BUSY"
  static let denied = "E_DENIED"
  static let unsupported = "E_UNSUPPORTED"
  /// 快照刚恢复、页面重新加载之前，原生拒绝旧页面的 fs.commit（local-api 收到后停止提交、不重试）
  static let restored = "E_RESTORED"
  /// op 不在白名单里
  static let unknownOp = "E_UNKNOWN_OP"
  /// 消息不是来自主 frame 的 app://localhost
  static let forbidden = "E_FORBIDDEN"
  /// 路由层看门狗：op 在模块声明的时限内没有回复（§8.4 表里没有超时码，这里补一个）
  static let timeout = "E_TIMEOUT"
  /// 局域网同步连不上电脑（SyncBridge）
  static let offline = "E_OFFLINE"
  /// 接口桩：对应任务还没实现
  static let todo = "E_TODO"
}

struct BridgeError: Error, CustomStringConvertible {
  let code: String
  let message: String

  /// 回复给 JS 的错误字符串
  var replyText: String { "\(code): \(message)" }
  var description: String { replyText }

  static func badArgs(_ message: String) -> BridgeError {
    BridgeError(code: BridgeErrorCode.badArgs, message: message)
  }

  static func io(_ message: String) -> BridgeError {
    BridgeError(code: BridgeErrorCode.io, message: message)
  }

  /// 接口桩统一用这个：`E_TODO: TODO(T6)：fs.commit 尚未实现`
  static func todo(task: String, what: String) -> BridgeError {
    BridgeError(code: BridgeErrorCode.todo, message: "TODO(\(task))：\(what) 尚未实现")
  }
}

/// 接口桩抛出的错误（Storage 等非桥接口用）
struct TodoError: Error, CustomStringConvertible {
  let task: String
  let what: String
  var description: String { "TODO(\(task))：\(what) 尚未实现" }
}

enum BridgeResult {
  case success(Any?)
  case failure(BridgeError)
}

/// 一次 JS → 原生调用
struct BridgeCall {
  let op: String
  /// postMessage 的 args；缺省为空字典。值只会是 JSON 能表达的类型（NSString/NSNumber/NSArray/NSDictionary/NSNull）
  let args: [String: Any]
}

/// 模块能用到的宿主能力（由 BridgeRouter 提供）
protocol BridgeHost: AnyObject {
  /// 原生 → JS 事件；页面没有 __NCE_APP__ 时静默忽略
  func emit(channel: String, payload: [String: Any])
  /// 重新加载页面（例如恢复快照之后，T6）
  func reloadWebView()
  /// 弹出系统界面（分享面板、提示）用的控制器
  var presenter: UIViewController? { get }
  /// 页面是否正在用麦克风（getUserMedia，含静音状态）。语音识别结束后据此决定能不能切走录音类别
  var isPageCapturingMicrophone: Bool { get }
  /// 页面此刻有没有在出声（<audio> 和 TTS）。主线程调用、主线程回调；页面没响应时可能一直不回调
  func queryPagePlayback(_ completion: @escaping (PagePlayback) -> Void)
}

extension BridgeHost {
  var isPageCapturingMicrophone: Bool { false }
  func queryPagePlayback(_ completion: @escaping (PagePlayback) -> Void) { completion(.unknown) }
}

/// 页面的播放状态。unknown：查不到（页面没加载好、内容进程刚终止等），调用方应按「可能在播」处理
enum PagePlayback {
  case quiet
  case playing
  case unknown
}

/// 原生桥模块：一个模块负责一个或多个 op 命名空间。
/// 命名空间是 op 第一个点之前的部分（`fs.snapshots.list` → `fs`）；没有点的 op 自身就是命名空间（`log`）。
protocol BridgeModule: AnyObject {
  var namespaces: [String] { get }
  /// op 白名单（完整 op 名）；不在里面的 op 由路由回复 E_UNKNOWN_OP，不会到达 handle
  var ops: Set<String> { get }
  /// 在主线程被调用。`reply` 可以在任意线程调用，必须且只能调用一次。
  /// 兜底：超过 `replyTimeout(for:)` 还没回复，路由回 E_TIMEOUT；`reply` 没被调用就被释放，路由回 E_IO
  func handle(_ call: BridgeCall, reply: @escaping (BridgeResult) -> Void)
  /// 注册到 app://localhost/__native/ 下的路由（默认没有）
  func nativeRoutes() -> [NativeRoute]
  /// 注册时由路由调用一次，模块可以保存 host（弱引用）用来发事件
  func attach(host: BridgeHost)
  /// 看门狗时长（秒）：op 在这段时间内没有回复，路由回 `E_TIMEOUT`，之后迟到的回复被忽略。
  /// 默认 `BridgeRouter.defaultReplyTimeout`（30 s）；返回 nil 表示不设超时（例如要等用户关闭分享面板的 logs.export）。
  /// 有长操作的模块（快照恢复、语音会话等）按 op 覆盖这个方法。
  func replyTimeout(for op: String) -> TimeInterval?
  /// 页面没有经过正常卸载就没了（网页内容进程被系统终止）：替旧页面收尾（停麦克风、丢弃等待中的请求）。
  /// 主线程调用，此时新页面还没有开始加载。正常的 reload 不会触发：旧页面会收到 pagehide，由页面脚本自己收尾。
  func pageDidReset()
}

extension BridgeModule {
  func nativeRoutes() -> [NativeRoute] { [] }
  func attach(host: BridgeHost) {}
  func replyTimeout(for op: String) -> TimeInterval? { BridgeRouter.defaultReplyTimeout }
  func pageDidReset() {}
}

/// 参数读取与类型校验，失败时抛 E_BAD_ARGS
enum BridgeArgs {
  static func string(
    _ args: [String: Any], _ key: String, required: Bool = true, maxLength: Int = 1024
  ) throws -> String? {
    guard let raw = args[key], !(raw is NSNull) else {
      if required { throw BridgeError.badArgs("缺少参数 \(key)") }
      return nil
    }
    guard let value = raw as? String else { throw BridgeError.badArgs("参数 \(key) 必须是字符串") }
    guard value.count <= maxLength else {
      throw BridgeError.badArgs("参数 \(key) 过长（上限 \(maxLength)）")
    }
    return value
  }

  static func dictionary(_ args: [String: Any], _ key: String, required: Bool = true) throws
    -> [String: Any]?
  {
    guard let raw = args[key], !(raw is NSNull) else {
      if required { throw BridgeError.badArgs("缺少参数 \(key)") }
      return nil
    }
    guard let value = raw as? [String: Any] else { throw BridgeError.badArgs("参数 \(key) 必须是对象") }
    return value
  }
}
