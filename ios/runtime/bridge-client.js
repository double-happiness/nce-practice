'use strict';
// iOS App 运行时：页面侧的原生桥客户端（设计 docs/design/ios-standalone-app-20261216.md §8.3、§8.4）。
//
// JS 调原生：window.webkit.messageHandlers.nce.postMessage({ id, op, args })
//   - 原生用 WKScriptMessageHandlerWithReply 时 postMessage 直接返回 Promise：成功 reply(result, nil)；
//     失败 reply(nil, "<CODE>: <中文说明>")，WebKit 会把它变成 message 为该字符串的 Error。
//   - 兼容不带 reply 的 handler：postMessage 不返回 Promise 时，按 id 等原生调用
//     bridge._emit('reply', { id, result } 或 { id, error: "<CODE>: <说明>" })。
//   - 超时（默认 10 s，可按次指定；logs.export 默认不超时）以 E_TIMEOUT 结束；非 App 环境以 E_NO_BRIDGE 结束；
//     消息无法序列化（含函数等）以 E_BAD_ARGS 结束。错误对象带 code、op。
// 原生调 JS：callAsyncJavaScript("window.__NCE_APP__.bridge._emit(channel, payload)")，页面用 on(channel, fn) 订阅。
//
// 测试 / 非 App 环境：createFakeBridge(handlers) 用假的 messageHandlers 走同一套逻辑。
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {};
    root.__NCE_APP_LIB__.bridgeClient = api;
  }
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : this, function () {
  var DEFAULT_TIMEOUT_MS = 10000;
  // 个别 op 的默认超时（0 = 不超时）：logs.export 要等用户关掉分享面板才回复（ios/README.md「原生桥」）
  var OP_DEFAULT_TIMEOUT_MS = { 'logs.export': 0 };
  var REPLY_ERROR_RE = /^([A-Z][A-Z0-9_]*):\s*([\s\S]*)$/;

  function bridgeError(code, message, op) {
    var e = new Error(message);
    e.code = code;
    if (op) e.op = op;
    return e;
  }

  // 把原生的错误回复（字符串或 Error）转成带 code 的 Error
  function parseReplyError(raw, op) {
    var text = typeof raw === 'string' ? raw : raw && raw.message ? raw.message : String(raw);
    var m = REPLY_ERROR_RE.exec(text);
    var e = m ? bridgeError(m[1], m[2] || m[1], op) : bridgeError('E_NATIVE', text, op);
    e.raw = text;
    return e;
  }

  function getHandler(win) {
    var h = win && win.webkit && win.webkit.messageHandlers && win.webkit.messageHandlers.nce;
    return h && typeof h.postMessage === 'function' ? h : null;
  }

  function createBridge(win, options) {
    var opts = options || {};
    var handler = getHandler(win);
    var defaultTimeoutMs = opts.defaultTimeoutMs || DEFAULT_TIMEOUT_MS;
    var listeners = {}; // channel → 处理函数数组
    var pendingReplies = {}; // id → finish(err, value)，只在 handler 不返回 Promise 时使用
    var seq = 0;

    function call(op, args, callOptions) {
      if (!handler) {
        return Promise.reject(bridgeError('E_NO_BRIDGE', '当前不在 App 环境，原生桥不可用（' + op + '）', op));
      }
      var timeoutMs =
        callOptions && callOptions.timeoutMs != null
          ? callOptions.timeoutMs
          : Object.prototype.hasOwnProperty.call(OP_DEFAULT_TIMEOUT_MS, op)
            ? OP_DEFAULT_TIMEOUT_MS[op]
            : defaultTimeoutMs;
      var id = ++seq;
      return new Promise(function (resolve, reject) {
        var settled = false;
        var timer = null;
        function finish(err, value) {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          delete pendingReplies[id];
          if (err) reject(err);
          else resolve(value);
        }
        if (timeoutMs > 0) {
          timer = setTimeout(function () {
            finish(bridgeError('E_TIMEOUT', '原生没有在 ' + timeoutMs + ' ms 内回复 ' + op, op));
          }, timeoutMs);
        }
        var ret;
        try {
          ret = handler.postMessage({ id: id, op: op, args: args === undefined ? null : args });
        } catch (e) {
          finish(bridgeError('E_BAD_ARGS', '消息无法发送给原生（' + op + '）：' + (e && e.message ? e.message : e), op));
          return;
        }
        if (ret && typeof ret.then === 'function') {
          ret.then(
            function (value) {
              finish(null, value);
            },
            function (e) {
              finish(parseReplyError(e, op));
            }
          );
        } else {
          pendingReplies[id] = finish;
        }
      });
    }

    // 只发不等（日志等）：返回是否已交给原生
    function post(op, args) {
      if (!handler) return false;
      try {
        var ret = handler.postMessage({ id: ++seq, op: op, args: args === undefined ? null : args });
        if (ret && typeof ret.then === 'function') ret.then(undefined, function () {});
        return true;
      } catch (e) {
        return false;
      }
    }

    function on(channel, fn) {
      if (typeof fn !== 'function') throw new TypeError('bridge.on 需要处理函数');
      (listeners[channel] = listeners[channel] || []).push(fn);
      return function off() {
        var list = listeners[channel] || [];
        var i = list.indexOf(fn);
        if (i !== -1) list.splice(i, 1);
      };
    }

    // 原生事件入口；返回收到事件的处理函数个数。单个处理函数出错不影响其他处理函数
    function _emit(channel, payload) {
      if (channel === 'reply' && payload && pendingReplies[payload.id]) {
        var finish = pendingReplies[payload.id];
        if (payload.error) finish(parseReplyError(payload.error));
        else finish(null, payload.result);
        return 1;
      }
      var list = (listeners[channel] || []).slice();
      list.forEach(function (fn) {
        try {
          fn(payload);
        } catch (e) {
          // 不能用 console.error：boot 会把 console.error 转发给原生，桥本身出问题时可能循环
          if (typeof opts.onListenerError === 'function') opts.onListenerError(e, channel);
        }
      });
      return list.length;
    }

    return { available: !!handler, call: call, post: post, on: on, _emit: _emit };
  }

  // 假桥：handlers = { op: function (args, message) → 结果或 Promise；抛出带 code 的 Error 表示失败 }
  // options.delayMs：数字或 function (op, args) → 毫秒，模拟原生耗时
  // options.withReply === false：模拟不带 reply 的 handler（需要手动 _emit('reply', …)，或由假桥自动回复）
  function createFakeBridge(handlers, options) {
    var opts = options || {};
    var table = handlers || {};
    var calls = [];
    var bridge = null;
    function run(message) {
      var fn = table[message.op];
      if (!fn) {
        return Promise.reject(new Error('E_UNSUPPORTED: 假桥没有实现 ' + message.op));
      }
      var delay = typeof opts.delayMs === 'function' ? opts.delayMs(message.op, message.args) : opts.delayMs || 0;
      return new Promise(function (resolve) {
        setTimeout(resolve, delay);
      }).then(function () {
        return Promise.resolve()
          .then(function () {
            return fn(message.args, message);
          })
          .catch(function (e) {
            // 与 WebKit 一致：失败时 reject 一个 message 为 "<CODE>: <说明>" 的 Error
            var code = (e && e.code) || 'E_NATIVE';
            throw new Error(code + ': ' + (e && e.message ? e.message : String(e)));
          });
      });
    }
    var fakeWindow = {
      webkit: {
        messageHandlers: {
          nce: {
            postMessage: function (message) {
              // 与真实 WebKit 一样先做一次结构化复制：函数等不可序列化的值会同步抛错
              var copy = JSON.parse(JSON.stringify(message, function (k, v) {
                if (typeof v === 'function') throw new TypeError('DataCloneError: 不可序列化的值');
                return v;
              }));
              calls.push(copy);
              var p = run(copy);
              if (opts.withReply === false) {
                p.then(
                  function (result) {
                    bridge._emit('reply', { id: copy.id, result: result });
                  },
                  function (e) {
                    bridge._emit('reply', { id: copy.id, error: e.message });
                  }
                );
                return undefined;
              }
              return p;
            },
          },
        },
      },
    };
    bridge = createBridge(fakeWindow, opts);
    bridge.calls = calls;
    bridge.handlers = table;
    return bridge;
  }

  return { createBridge: createBridge, createFakeBridge: createFakeBridge, parseReplyError: parseReplyError };
});
