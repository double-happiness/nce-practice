'use strict';
// iOS App 运行时：冷启动编排（设计 docs/design/ios-standalone-app-20261216.md §3.3、§3.5、§5.3-7、§5.4、§8.3、§9.1）。
//
// document start 时同步完成（早于所有页面脚本）：
//   建 window.__NCE_APP__（state=booting，ready 为 Promise）→ <html> 加 nce-app class（App 专属样式的开关）
//   → console.error/warn 与未捕获异常转发原生日志
//   → navigator.onLine 固定为 true 并吞掉 online/offline 事件 → 提供 nce_pid cookie → 替换 fetch（/api 请求先排队）。
// 随后异步：
//   并行读 /__app/content.pack 与 /__native/fs/pack → 启动安全阀（overlay 必须带布尔 fresh 标记；fresh: false 时
//   必须有 profiles.json，否则拒绝启动，不让 ensureInit 把「读不到」当成首次启动）
//   → 建 VFS（base=内容分片，overlay=用户数据）→ Node shim + CommonJS 加载器 → local-api.init()
//   （按文件名排序挂载 routes，core.js 失败即启动失败；首启写入先落盘）→ 档案 id 自愈 → state=ready、resolve ready，
//   排队的请求按顺序分发。任何一步失败：state=fatal、ready reject、排队和之后的 /api 请求以 TypeError 结束、显示错误遮罩。
// 就绪信号：window.__NCE_APP__.ready（页面脚本不被阻塞，它们的 /api 请求在 ready 前排队）。
// 运行中：落盘失败或超时 → state=degraded + 页面顶部横幅，重试成功后回到 ready；pagehide / beforeunload 时
//   把还没落盘的改动直接交给原生（local-api.flushOnUnload）；进后台、回前台时立即重试还没落盘的改动（local-api.flushNow）。
// 启动方式：原生只按 userscripts.json 注入脚本、不另外调用，所以本文件在 App 页面里自动执行 start(window)。
//
// 依赖（userscripts.json 里排在本文件之前注入，挂在 window.__NCE_APP_LIB__ 上）：
//   bridgeClient、packFormat、cjsLoader、vfs、nodeShims、miniExpress、localApi（也接受短横线文件名作键）。
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    var lib = (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {});
    lib.boot = api;
    // 只在原生注入的 App 页面里自动启动（有 nce 消息通道）；误加载到普通浏览器时不接管 fetch
    if (root.document && !root.__NCE_APP__ && !root.__NCE_APP_NO_AUTOBOOT__) {
      if (root.webkit && root.webkit.messageHandlers && root.webkit.messageHandlers.nce) api.start(root);
      else if (root.console) root.console.warn('[nce-app] 没有原生桥（不在 App 里），不启动 App 运行时');
    }
  }
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : this, function () {
  var PID_KEY = 'nce-app:pid';
  var PID_HEAL_KEY = 'nce-app:pid-healed';
  var ROOT = '/nce';
  var APP_PACK_URL = '/__app/content.pack';
  var OVERLAY_PACK_URL = '/__native/fs/pack';
  var MAX_REQUEST_LOG = 200;
  var LOG_MSG_LIMIT = 4000;
  var BANNER_ID = 'nce-app-commit-banner';
  var BANNER_TEXT = '学习记录暂时没存到手机存储，正在重试，请先别强制退出 App'; // §5.3-3 的文案
  var PROFILES_META = 'data/profiles/profiles.json';
  var FATAL_ID = 'nce-app-fatal';
  // <html> 上的 App 模式标记：public/ 的样式只在这个 class 下写 App 专属规则（状态栏背景色等），网页版没有它
  var APP_CLASS = 'nce-app';
  var LIB_KEYS = {
    bridgeClient: ['bridgeClient', 'bridge-client'],
    packFormat: ['packFormat', 'pack-format'],
    cjsLoader: ['cjsLoader', 'cjs-loader'],
    vfs: ['vfs'],
    nodeShims: ['nodeShims', 'node-shims'],
    miniExpress: ['miniExpress', 'mini-express'],
    localApi: ['localApi', 'local-api'],
  };

  function noopFn() {}

  function errorText(e) {
    return e && e.message ? e.message : String(e);
  }

  function resolveLibs(lib) {
    var out = {};
    Object.keys(LIB_KEYS).forEach(function (name) {
      var keys = LIB_KEYS[name];
      for (var i = 0; i < keys.length; i++) {
        if (lib && lib[keys[i]]) {
          out[name] = lib[keys[i]];
          return;
        }
      }
      out[name] = null;
    });
    return out;
  }

  function requireLibs(L, names) {
    var missing = names.filter(function (n) {
      return !L[n];
    });
    if (missing.length) throw new Error('缺少 App 运行时模块：' + missing.join('、') + '（检查 userscripts.json 的注入顺序）');
  }

  // localStorage / sessionStorage 读写失败（隐私模式、配额）时退化为内存，不让启动因此失败
  function safeStorage(win, name) {
    var mem = {};
    var store = null;
    try {
      store = win[name] || null;
    } catch (e) {
      store = null;
    }
    return {
      getItem: function (k) {
        try {
          if (store) return store.getItem(k);
        } catch (e) { /* 退化为内存 */ }
        return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null;
      },
      setItem: function (k, v) {
        mem[k] = String(v);
        try {
          if (store) store.setItem(k, String(v));
        } catch (e) { /* 退化为内存 */ }
      },
      removeItem: function (k) {
        delete mem[k];
        try {
          if (store) store.removeItem(k);
        } catch (e) { /* 退化为内存 */ }
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 环境适配（§3.3）
  // ---------------------------------------------------------------------------
  // document start 时 <html> 已经建好（WKUserScript 的约定），早于页面样式生效；失败只影响样式，不影响启动
  function markAppDocument(win) {
    try {
      var el = win.document && win.document.documentElement;
      if (el && el.classList) el.classList.add(APP_CLASS);
    } catch (e) { /* 只影响样式 */ }
  }

  // navigator.onLine 固定为 true：App 网页层不需要外网，按「在线、服务可达」这条路径运行
  function pinOnline(win) {
    var nav = win.navigator;
    var proto = win.Navigator && win.Navigator.prototype;
    var getter = { configurable: true, enumerable: true, get: function () { return true; } };
    try {
      Object.defineProperty(proto || nav, 'onLine', getter);
    } catch (e) { /* 下面在实例上再试一次 */ }
    if (nav && nav.onLine !== true) {
      try {
        Object.defineProperty(nav, 'onLine', getter);
      } catch (e) { /* 无法覆盖时保持原样 */ }
    }
    // 在 window 上最先注册捕获监听，阻止后注册的监听（含 ononline/onoffline）收到事件
    ['online', 'offline'].forEach(function (type) {
      win.addEventListener(
        type,
        function (e) {
          e.stopImmediatePropagation();
        },
        true
      );
    });
  }

  function readCookie(doc, name) {
    try {
      var m = new RegExp('(?:^|;\\s*)' + name + '=([^;]+)').exec(doc.cookie || '');
      return m ? decodeURIComponent(m[1]) : null;
    } catch (e) {
      return null;
    }
  }

  // nce_pid：profile-store.js、offline-outbox.js 同步读 document.cookie 取档案 id。
  // T0 在模拟器上验证过：app:// 下 document.cookie 写入后读回为空，所以直接在 document 上覆盖 cookie 的
  // getter/setter，用内存实现（只服务页面脚本的同步读写，不发给任何服务端）。覆盖失败时退回写真 cookie。
  function installPidCookie(win, pid) {
    var doc = win.document;
    var jar = Object.create(null);
    jar.nce_pid = encodeURIComponent(pid);
    var handle = {
      mode: 'shim',
      set: function (id) {
        jar.nce_pid = encodeURIComponent(id);
      },
    };
    try {
      Object.defineProperty(doc, 'cookie', {
        configurable: true,
        get: function () {
          return Object.keys(jar)
            .map(function (k) {
              return k + '=' + jar[k];
            })
            .join('; ');
        },
        set: function (v) {
          var text = String(v);
          var m = /^\s*([^=;\s]+)\s*=\s*([^;]*)/.exec(text);
          if (!m) return;
          if (/;\s*(max-age\s*=\s*0|expires\s*=[^;]*1970)/i.test(text)) delete jar[m[1]];
          else jar[m[1]] = m[2];
        },
      });
    } catch (e) {
      handle.mode = 'native';
      handle.set = function (id) {
        try {
          doc.cookie = 'nce_pid=' + encodeURIComponent(id) + '; Path=/; SameSite=Lax';
        } catch (err) { /* 下面的读回校验会发现 */ }
      };
      handle.set(pid);
    }
    if (readCookie(doc, 'nce_pid') !== pid) handle.mode = 'failed';
    return handle;
  }

  function formatArgs(args) {
    return Array.prototype.map
      .call(args, function (a) {
        if (a instanceof Error) return a.stack || a.message;
        if (typeof a === 'string') return a;
        try {
          return JSON.stringify(a);
        } catch (e) {
          return String(a);
        }
      })
      .join(' ')
      .slice(0, LOG_MSG_LIMIT);
  }

  // console.error / warn 与未捕获异常另外转给原生日志（设计 §4.3）；返回 boot 自己用的 log(level, msg, ctx)
  function installNativeLog(win, bridge) {
    var con = win.console || console;
    var forwarding = false;
    function post(level, msg, ctx) {
      if (!bridge || !bridge.available || forwarding) return;
      forwarding = true;
      try {
        bridge.post('log', ctx ? { level: level, msg: msg, ctx: ctx } : { level: level, msg: msg });
      } finally {
        forwarding = false;
      }
    }
    var originals = {};
    ['error', 'warn'].forEach(function (level) {
      var original = con[level];
      if (typeof original !== 'function') return;
      originals[level] = original;
      con[level] = function () {
        original.apply(con, arguments);
        post(level, formatArgs(arguments));
      };
    });
    if (typeof win.addEventListener === 'function') {
      win.addEventListener('error', function (e) {
        post('error', '未捕获的异常：' + (e && e.message), {
          source: e && e.filename,
          line: e && e.lineno,
          col: e && e.colno,
          stack: e && e.error && e.error.stack,
        });
      });
      win.addEventListener('unhandledrejection', function (e) {
        var r = e && e.reason;
        post('error', '未处理的 Promise 拒绝：' + errorText(r), { stack: r && r.stack });
      });
    }
    return function log(level, msg, ctx) {
      var line = '[nce-app] ' + msg;
      var original = originals[level] || (level === 'info' ? con.log : null);
      if (typeof original === 'function') original.call(con, line);
      post(level === 'error' || level === 'warn' ? level : 'info', msg, ctx);
    };
  }

  // ---------------------------------------------------------------------------
  // 页面提示：落盘失败横幅、fatal 遮罩（只用 textContent，错误文本不当 HTML 解析）
  // ---------------------------------------------------------------------------
  function whenBody(win, fn) {
    var doc = win.document;
    if (!doc) return;
    if (doc.body) return fn(doc);
    doc.addEventListener('DOMContentLoaded', function () {
      fn(doc);
    });
  }

  function setBanner(win, text) {
    whenBody(win, function (doc) {
      var el = doc.getElementById(BANNER_ID);
      if (!text) {
        if (el && el.parentNode) el.parentNode.removeChild(el);
        return;
      }
      if (!el) {
        el = doc.createElement('div');
        el.id = BANNER_ID;
        el.setAttribute('role', 'alert');
        el.style.cssText =
          'position:fixed;left:0;right:0;top:0;z-index:2147483646;padding:calc(env(safe-area-inset-top) + 8px) 12px 8px;' +
          'background:#b45309;color:#fff;font:14px/1.5 -apple-system,sans-serif;text-align:center';
        doc.body.appendChild(el);
      }
      el.textContent = text;
    });
  }

  // fatal 遮罩盖住整个页面、/api 全部 reject，用户进不了 App 信息页，所以「恢复到快照」和「导出日志」的入口放在遮罩上，
  // 直接调原生桥（fs.snapshots.list / fs.snapshots.restore / logs.export），不经过 local-api。
  // 原生看门狗：fs.snapshots.restore 300 s，多等 10 s 让原生的 E_TIMEOUT 显示出来；列表只等 30 s
  var FATAL_RESTORE_TIMEOUT_MS = 310000;
  var FATAL_LIST_TIMEOUT_MS = 30000;
  var FATAL_RELOAD_FALLBACK_MS = 3000;
  var RESTORE_UNKNOWN_TEXT =
    '恢复用了太长时间，还不知道有没有成功。请从后台退出 App，再重新打开，查看学习数据是不是已经恢复。'; // 与 app-panel.js 相同
  var SNAPSHOT_KIND_LABEL = { daily: '每日', 'pre-import': '导入前', 'pre-restore': '恢复前', manual: '手动' };

  function fatalErrorCode(e) {
    if (e && e.code) return String(e.code);
    var m = /^([A-Z][A-Z0-9_]*):/.exec(errorText(e));
    return m ? m[1] : 'E_UNKNOWN';
  }

  function snapshotLabel(item) {
    var d = new Date(item.createdAt);
    var pad = function (n) {
      return (n < 10 ? '0' : '') + n;
    };
    var when = isNaN(d.getTime())
      ? String(item.createdAt || '')
      : d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    var size = typeof item.bytes === 'number' ? ' · ' + (item.bytes / 1024 / 1024).toFixed(1) + ' MB' : '';
    return (SNAPSHOT_KIND_LABEL[item.kind] || item.kind || '快照') + ' · ' + when + size;
  }

  function showFatal(win, app) {
    whenBody(win, function (doc) {
      if (doc.getElementById(FATAL_ID)) return;
      var box = doc.createElement('div');
      box.id = FATAL_ID;
      box.setAttribute('role', 'alertdialog');
      box.style.cssText =
        'position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;justify-content:center;gap:12px;' +
        'padding:24px;background:#fff;color:#1f2937;font:15px/1.6 -apple-system,sans-serif;overflow:auto';
      function line(text, css) {
        var p = doc.createElement('div');
        p.textContent = text;
        if (css) p.style.cssText = css;
        box.appendChild(p);
        return p;
      }
      function button(text, role, onClick) {
        var b = doc.createElement('button');
        b.type = 'button';
        b.textContent = text;
        b.setAttribute('data-role', role);
        b.style.cssText = 'padding:8px 20px;font-size:16px';
        b.addEventListener('click', onClick);
        return b;
      }
      function say(text, isError) {
        message.textContent = text;
        message.style.color = isError ? '#b91c1c' : '#374151';
      }
      function callNative(op, args, timeoutMs) {
        return app.bridge.call(op, args, { timeoutMs: timeoutMs });
      }
      line('App 启动失败', 'font-size:20px;font-weight:600');
      line((app.error && app.error.message) || '未知错误', 'white-space:pre-wrap;word-break:break-all;color:#b91c1c');
      line('内容包版本：' + (app.version.pack || '未知'), 'color:#6b7280;font-size:13px');
      line('学习数据仍在手机里，没有被改动。可以先重试；仍然失败时导出日志，或恢复到之前的快照（恢复前会自动备份当前数据）。');

      var actions = doc.createElement('div');
      actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:10px';
      actions.appendChild(
        button('重试', 'fatal-retry', function () {
          win.location.reload();
        })
      );
      actions.appendChild(button('查看快照并恢复', 'fatal-snapshots', showSnapshots));
      actions.appendChild(button('导出日志', 'fatal-logs', exportLogs));
      box.appendChild(actions);
      var message = line('', 'min-height:1.6em');
      message.setAttribute('data-role', 'fatal-msg');
      var list = doc.createElement('div');
      list.setAttribute('data-role', 'fatal-snapshot-list');
      list.style.cssText = 'display:flex;flex-direction:column;gap:8px';
      box.appendChild(list);

      function showSnapshots() {
        say('正在读取快照…');
        list.textContent = '';
        return callNative('fs.snapshots.list', null, FATAL_LIST_TIMEOUT_MS).then(
          function (result) {
            var items = ((result && result.items) || []).slice().sort(function (a, b) {
              return (new Date(b.createdAt).getTime() || 0) - (new Date(a.createdAt).getTime() || 0);
            });
            if (!items.length) {
              say('还没有快照，可以先重试或导出日志。');
              return;
            }
            say('选一份快照恢复（新的在前）：');
            var restoreButtons = [];
            items.forEach(function (item) {
              var row = doc.createElement('div');
              row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px';
              var label = doc.createElement('span');
              label.textContent = snapshotLabel(item);
              row.appendChild(label);
              var b = button('恢复到此快照', 'fatal-restore', function () {
                restore(item, restoreButtons);
              });
              b.setAttribute('data-snapshot', item.id);
              b.style.cssText = 'padding:6px 14px;font-size:14px';
              restoreButtons.push(b);
              row.appendChild(b);
              list.appendChild(row);
            });
          },
          function (e) {
            say('读取快照失败（' + fatalErrorCode(e) + '）：' + errorText(e), true);
          }
        );
      }

      function restore(item, restoreButtons) {
        var ok = win.confirm(
          '确定恢复到这份快照吗？\n\n' + snapshotLabel(item) + '\n\n当前的学习数据会被替换（恢复前会自动备份一份「恢复前」快照），恢复后 App 会重新加载。'
        );
        if (!ok) return Promise.resolve(false);
        restoreButtons.forEach(function (b) {
          b.disabled = true;
        });
        say('正在恢复…请不要关闭 App。');
        return callNative('fs.snapshots.restore', { id: item.id }, FATAL_RESTORE_TIMEOUT_MS).then(
          function (result) {
            say('已恢复' + (result && result.preRestoreId ? '，恢复前的数据已另存为快照 ' + result.preRestoreId : '') + '。App 正在重新加载…');
            // 原生恢复后会 reload WebView；没有按时 reload 时自己刷新
            setTimeout(function () {
              win.location.reload();
            }, FATAL_RELOAD_FALLBACK_MS);
            return true;
          },
          function (e) {
            if (fatalErrorCode(e) === 'E_TIMEOUT') {
              // 只是没等到结果：原生可能还在恢复，随后仍会成功并重新加载页面。按钮保持禁用，免得再排一次恢复
              say(RESTORE_UNKNOWN_TEXT, true);
              return false;
            }
            restoreButtons.forEach(function (b) {
              b.disabled = false;
            });
            say('恢复失败（' + fatalErrorCode(e) + '）：' + errorText(e) + '。当前数据没有改动。', true);
            return false;
          }
        );
      }

      function exportLogs() {
        say('正在准备日志…');
        // logs.export 要等用户关掉分享面板才回复，不设超时
        return callNative('logs.export', null, 0).then(
          function (result) {
            say(result && result.shared ? '日志已导出。' : '已关闭分享面板，没有导出。');
          },
          function (e) {
            say('导出日志失败（' + fatalErrorCode(e) + '）：' + errorText(e), true);
          }
        );
      }

      doc.body.appendChild(box);
    });
  }

  // ---------------------------------------------------------------------------
  // 运行时装配（boot 与集成测试共用）
  // ---------------------------------------------------------------------------
  // 启动安全阀（§5.3-7）：只有原生明确标记 fresh: true（overlay 目录不存在）才允许首启初始化。
  //   - fresh 不是布尔值、和响应头 X-NCE-Overlay 不一致：拒绝启动。
  //   - fresh: false 却没有 profiles.json：lib/profile.js 的 ensureInit 会把它当成首次启动、写出默认档案，
  //     之后的保存可能覆盖真实数据（例如当前档案不是 default 时），同样拒绝启动。
  function checkOverlay(overlayPack, overlayHeader) {
    var manifest = overlayPack && overlayPack.manifest;
    if (!manifest || manifest.kind !== 'overlay') throw new Error('用户数据包格式不对（manifest.kind 不是 overlay）');
    if (typeof manifest.fresh !== 'boolean') {
      throw new Error('用户数据包缺少 fresh 标记，为避免误当成首次启动覆盖数据，已停止启动');
    }
    if (overlayHeader && overlayHeader !== (manifest.fresh ? 'fresh' : 'existing')) {
      throw new Error('用户数据包的 fresh 标记（' + manifest.fresh + '）与响应头 X-NCE-Overlay（' + overlayHeader + '）不一致');
    }
    var files = overlayPack.files;
    if (!files || typeof files.has !== 'function') throw new Error('用户数据包没有文件表（files 不是 Map）');
    if (!manifest.fresh && !files.has(PROFILES_META)) {
      throw new Error('用户数据目录已存在，但读不到 ' + PROFILES_META + '；为避免当成首次启动写出默认档案、覆盖真实数据，已停止启动');
    }
    return manifest.fresh;
  }

  // cfg：{ lib, appPack, overlayPack, overlayHeader?, bridge, env?, log?, localApiOptions? }
  // appPack / overlayPack 是 packFormat.decode 的结果：{ manifest, files: Map<path,text>, kinds: Map<path,kind> }
  function assembleRuntime(cfg) {
    var L = cfg.lib;
    requireLibs(L, ['vfs', 'nodeShims', 'cjsLoader', 'miniExpress', 'localApi']);
    if (!cfg.appPack || !cfg.appPack.manifest || cfg.appPack.manifest.kind !== 'app') {
      throw new Error('内容包格式不对（manifest.kind 不是 app）');
    }
    var fresh = checkOverlay(cfg.overlayPack, cfg.overlayHeader);

    var sources = new Map();
    var content = new Map();
    cfg.appPack.files.forEach(function (text, p) {
      (cfg.appPack.kinds.get(p) === 'module' ? sources : content).set(p, text);
    });

    var vfs = L.vfs.createVfs({ root: ROOT, persistPrefix: 'data/' });
    vfs.mountBase(content);
    vfs.mountOverlay(cfg.overlayPack.files, { fresh: fresh });

    var shims = L.nodeShims.createNodeShims({ vfs: vfs, env: cfg.env || { IELTS_AI_ENABLED: '0' }, log: cfg.log });
    // shims.builtins 含 fs / path / crypto / @anthropic-ai/sdk 及 node: 前缀别名；express 由 mini-express 提供
    var builtins = Object.assign({}, shims.builtins, { express: L.miniExpress.express || L.miniExpress });
    var loader = L.cjsLoader.createLoader({
      root: ROOT,
      sources: sources,
      builtins: builtins,
      globals: { process: shims.process },
    });

    var routeFiles = [];
    sources.forEach(function (text, p) {
      if (/^routes\/[^/]+\.js$/.test(p)) routeFiles.push(p);
    });

    var localApi = L.localApi.createLocalApi(
      Object.assign({ loader: loader, vfs: vfs, bridge: cfg.bridge, routeFiles: routeFiles, root: ROOT, log: cfg.log }, cfg.localApiOptions || {})
    );
    return { vfs: vfs, loader: loader, shims: shims, localApi: localApi, routeFiles: routeFiles, fresh: fresh };
  }

  // fetchFn 是被替换之前的原生 fetch，以 win 为 this 调用（WebKit 对非 window 的 this 会报 Illegal invocation）
  function loadPack(win, fetchFn, packFormat, url, kind) {
    return Promise.resolve(fetchFn.call(win, url, { cache: 'no-store' })).then(function (r) {
      if (!r.ok) throw new Error('读取 ' + url + ' 失败（HTTP ' + r.status + '）');
      var header = r.headers && typeof r.headers.get === 'function' ? r.headers.get('X-NCE-Overlay') : null;
      return r.arrayBuffer().then(function (buf) {
        var pack;
        try {
          pack = packFormat.decode(buf);
        } catch (e) {
          throw new Error(url + ' 解码失败：' + errorText(e));
        }
        if (!pack || !pack.manifest || pack.manifest.kind !== kind) throw new Error(url + ' 不是 ' + kind + ' 包');
        return { pack: pack, header: header };
      });
    });
  }

  // ---------------------------------------------------------------------------
  // boot
  // ---------------------------------------------------------------------------
  // options（都可选，测试用）：lib、bridge、appPackUrl、overlayPackUrl、env、localApiOptions
  function boot(win, options) {
    var opts = options || {};
    var L = resolveLibs(opts.lib || win.__NCE_APP_LIB__ || {});
    var perf = win.performance;
    var now = function () {
      return perf && typeof perf.now === 'function' ? perf.now() : Date.now();
    };
    var bridge = opts.bridge || (L.bridgeClient ? L.bridgeClient.createBridge(win) : null);
    var storage = safeStorage(win, 'localStorage');
    var session = safeStorage(win, 'sessionStorage');
    var pid = storage.getItem(PID_KEY) || 'default';

    var resolveReady;
    var rejectReady;
    var ready = new Promise(function (resolve, reject) {
      resolveReady = resolve;
      rejectReady = reject;
    });
    ready.catch(function () { /* 消费方自己处理；这里避免 unhandledrejection 噪音 */ });

    var app = {
      platform: 'ios',
      profileId: pid,
      state: 'booting',
      ready: ready,
      error: null,
      version: { app: null, pack: null, ios: null },
      // 页面脚本（speech-polyfill、app-panel、selftest）用的桥：call 失败时 reject 带 code 的 Error（超时 E_TIMEOUT），
      // on 返回取消订阅函数。document start 时就建好，早于 speech-polyfill.js
      bridge: bridge
        ? { call: appCall, post: bridge.post, on: bridge.on, _emit: bridge._emit }
        : {
            call: function (op) {
              return Promise.reject(Object.assign(new Error('原生桥不可用（' + op + '）'), { code: 'E_NO_BRIDGE', op: op }));
            },
            post: function () { return false; },
            on: function () { return function () {}; },
            _emit: function () { return 0; },
          },
      metrics: {
        bootStart: now(),
        packLoaded: null,
        overlayLoaded: null,
        ready: null,
        requests: [],
        pendingCommits: 0,
        lastCommitError: null,
      },
    };
    win.__NCE_APP__ = app;
    markAppDocument(win);

    var log = installNativeLog(win, bridge);
    var localApi = null;

    // 页面发起的恢复快照成功后，原生马上 reload 页面，并在 reload 前拒绝这个页面的 commit：
    // 先一步停掉提交，免得之后的写入被拒、误进 degraded（local-api 也会按拒绝的错误识别，双保险）
    function appCall(op, args, callOptions) {
      var p = bridge.call(op, args, callOptions);
      if (op === 'fs.snapshots.restore') {
        p.then(
          function () {
            if (localApi) localApi.suspendCommits('snapshot-restored');
          },
          noopFn
        );
      }
      return p;
    }

    function fail(e) {
      if (app.state === 'fatal') return;
      app.state = 'fatal';
      app.error = { message: errorText(e), stack: (e && e.stack) || null };
      log('error', 'App 运行时启动失败：' + app.error.message, { stack: app.error.stack });
      rejectReady(e);
      showFatal(win, app);
    }

    try {
      requireLibs(L, ['bridgeClient', 'localApi']);
      pinOnline(win);
      var cookie = installPidCookie(win, pid);
      if (cookie.mode === 'failed') log('error', '无法提供 nce_pid（document.cookie 覆盖与写入都失败），页面会按 default 档案读本地缓存');

      // ready 前的 /api 请求挂在 ready 上排队；ready 后按调用顺序进入 local-api 的串行队列
      var interceptor = L.localApi.installFetchInterceptor(win, {
        dispatch: function (req) {
          if (app.state === 'fatal') return Promise.reject(new TypeError('Failed to fetch'));
          return ready.then(
            function () {
              return localApi.dispatch(req);
            },
            function () {
              throw new TypeError('Failed to fetch');
            }
          );
        },
      });
      var originalFetch = interceptor.originalFetch;
    } catch (e) {
      fail(e);
      return app;
    }

    if (bridge && bridge.available) {
      bridge.call('env.info', null, { timeoutMs: 5000 }).then(
        function (info) {
          if (!info) return;
          app.version.app = info.appVersion ? info.appVersion + (info.build ? ' (' + info.build + ')' : '') : null;
          app.version.ios = info.iosVersion || null;
        },
        function (e) {
          log('warn', '读取 App 版本信息失败：' + errorText(e));
        }
      );
    }

    function onStateChange(state, st) {
      app.metrics.pendingCommits = st ? st.pendingCommits : 0;
      app.metrics.lastCommitError = st ? st.lastError : null;
      if (app.state === 'fatal' || app.state === 'booting') return; // booting 期间由 ready 时统一设置
      app.state = state;
      // 错误原因（lastCommitError）由 App 信息页展示，横幅只给统一的提示
      setBanner(win, state === 'degraded' ? BANNER_TEXT : null);
    }

    // 整页刷新（切档案、导入备份后前端会 reload）或进后台被回收前，把还没落盘的改动直接交给原生（只在 degraded 时会有）
    function onUnload() {
      if (!localApi || app.state === 'fatal') return;
      var batch = localApi.flushOnUnload();
      if (batch) log('warn', '页面卸载前还有 ' + batch.ops.length + ' 个改动没落盘，已直接交给原生');
    }
    if (typeof win.addEventListener === 'function') {
      win.addEventListener('pagehide', onUnload);
      win.addEventListener('beforeunload', onUnload);
    }

    // 进后台后系统随时可能挂起、回收 App，而 iOS 切后台不保证触发 pagehide，退避定时器也不再走：立即补交，不等退避。
    // 原生的 background 事件（SceneDelegate）和 visibilitychange 谁先到不一定，重复的由 flushNow 合并；回前台时再试一次
    function flushPending(reason) {
      if (localApi && app.state !== 'fatal') localApi.flushNow(reason);
    }
    app.bridge.on('app', function (e) {
      if (e && (e.type === 'background' || e.type === 'foreground')) flushPending(e.type);
    });
    if (win.document && typeof win.document.addEventListener === 'function') {
      win.document.addEventListener('visibilitychange', function () {
        if (win.document.visibilityState === 'hidden') flushPending('background');
      });
    }

    function onRequest(entry) {
      var list = app.metrics.requests;
      list.push(entry);
      if (list.length > MAX_REQUEST_LOG) list.splice(0, list.length - MAX_REQUEST_LOG);
    }

    // 页面用的档案 id 与 profiles.json 的 current 不一致时修正并整页刷新一次（§5.4）；sessionStorage 防循环
    function reconcilePid() {
      var current = localApi.profileId();
      if (!current || current === pid) {
        session.removeItem(PID_HEAL_KEY);
        return;
      }
      storage.setItem(PID_KEY, current);
      app.profileId = current;
      cookie.set(current);
      if (session.getItem(PID_HEAL_KEY) === current) {
        log('error', '档案 id 修正后刷新仍不一致（页面 ' + pid + '，profiles.json ' + current + '），不再刷新以免循环');
        return;
      }
      session.setItem(PID_HEAL_KEY, current);
      log('warn', '页面档案 ' + pid + ' 与 profiles.json 的 ' + current + ' 不一致，已修正并刷新页面');
      setTimeout(function () {
        win.location.reload();
      }, 0);
    }

    requireLibsAsync()
      .then(function () {
        return Promise.all([
          loadPack(win, originalFetch, L.packFormat, opts.appPackUrl || APP_PACK_URL, 'app').then(function (r) {
            app.metrics.packLoaded = now();
            return r;
          }),
          loadPack(win, originalFetch, L.packFormat, opts.overlayPackUrl || OVERLAY_PACK_URL, 'overlay').then(function (r) {
            app.metrics.overlayLoaded = now();
            return r;
          }),
        ]);
      })
      .then(function (packs) {
        app.version.pack = packs[0].pack.manifest.buildId || null;
        var hooks = L.localApi.createAppHooks({
          bridge: bridge,
          storage: storage,
          log: log,
          getProfileId: function () {
            return localApi.profileId();
          },
          onProfileChange: function (id) {
            app.profileId = id;
            cookie.set(id);
          },
        });
        var rt = assembleRuntime({
          lib: L,
          appPack: packs[0].pack,
          overlayPack: packs[1].pack,
          overlayHeader: packs[1].header,
          bridge: bridge,
          env: opts.env,
          log: log,
          localApiOptions: Object.assign({ hooks: hooks, onStateChange: onStateChange, onRequest: onRequest }, opts.localApiOptions || {}),
        });
        localApi = rt.localApi;
        app._runtime = rt; // 诊断用（App 信息页读 vfs.stats() 等），不属于稳定接口
        return localApi.init();
      })
      .then(function () {
        reconcilePid();
        var st = localApi.status();
        app.state = st.state === 'degraded' ? 'degraded' : 'ready';
        onStateChange(app.state, { pendingCommits: st.pendingCommits, lastError: st.lastCommitError });
        app.metrics.ready = now();
        log('info', '运行时就绪：' + Math.round(app.metrics.ready - app.metrics.bootStart) + ' ms，路由 ' + st.mounted.length + ' 个');
        resolveReady(app);
      })
      .catch(fail);

    function requireLibsAsync() {
      return Promise.resolve().then(function () {
        requireLibs(L, ['packFormat', 'vfs', 'nodeShims', 'cjsLoader', 'miniExpress']);
      });
    }

    return app;
  }

  return {
    PID_KEY: PID_KEY,
    APP_CLASS: APP_CLASS,
    start: boot, // T0 接口桩约定的名字
    boot: boot,
    assembleRuntime: assembleRuntime,
    checkOverlay: checkOverlay,
    pinOnline: pinOnline,
    installPidCookie: installPidCookie,
    resolveLibs: resolveLibs,
  };
});
