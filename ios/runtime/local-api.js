'use strict';
// iOS App 运行时：本地 API 层（设计 docs/design/ios-standalone-app-20261216.md §3.2、§5.3、§8.3、§9）。
//
// 三部分：
//   1. createLocalApi：按文件名排序挂载 routes/*.js（与 server.js 一致，core.js 失败即启动失败），
//      把请求交给 mini-express 分发；每个请求结束后把 VFS 里这次产生的改动打成一个 fs.commit 批次交给原生，
//      等原生确认落盘才返回响应（§5.3「先落盘再响应」）。
//   2. installFetchInterceptor：在页面里替换 window.fetch，只拦截同源（同 protocol + host）的 /api/…，
//      其余请求原样交给原来的 fetch。用浏览器自己的 Request 把各种 body（字符串、URLSearchParams、FormData、Blob…）
//      转成文本与默认 Content-Type，结果和真实发请求时服务端收到的一致；返回标准 Response。
//   3. createAppHooks：App 专属的前后置钩子——导入备份前先做快照；档案切换/新建/删除落盘后同步 nce-app:pid。
//
// 并发：所有请求严格按 fetch() 的调用顺序串行处理（分发 + 等落盘作为一个整体；读请求体是异步的，入口另有一条链保序）。
//   理由：路由本身是同步的，串行不损失吞吐；而「写 → 落盘」必须按顺序，否则失败批次回滚后可能用旧内容盖掉新内容。
//   代价：一个请求等落盘时（正常几 ms，最多 commitWaitMs）后面的请求要排队；async 处理函数（只有 AI 批改，MVP 关闭）
//   会占住队列直到它完成或超时（200 s）。
//
// 先落盘再响应（§5.3-3、§9.1）：请求产生了写入时，等原生回复 fs.commit 成功再交出响应，最多等 commitWaitMs（2 s）。
//   失败或超时：响应照常返回（内存里已经是新值），批次退回 VFS 的待落盘队列，按 1、2、4…最多 30 s 退避重试，
//   状态变为 degraded；重试成功（或超时的那次提交最终成功）后回到 ready。所有错误码一视同仁地重试，
//   原生明确拒收的错误码（E_BAD_ARGS、E_PATH 等，正常情况下 VFS 已先拦下）记 error 级日志，方便排查。
//   批次里只有几条写不成时（fs.commit 带 partial: true，§8.4）：原生跳过它们和依赖它们的后续操作，其余照常落盘，
//   用 failed 回报没执行的下标；这里只把这几条退回队列重试，一条写不成的操作不会挡住后面的学习记录。
//   只读请求（GET/HEAD）不排在别人的落盘后面：只有这次请求自己产生了写入才等待。
// 页面卸载（切档案、导入备份后整页刷新）时还有没落盘的批次：flushOnUnload() 把它直接交给原生、不等回复，
//   原生串行队列保证下一次启动读 overlay 排在这次写之后（§5.3-6）。
// 进后台、回前台：flushNow(reason) 取消退避等待、立即提交，走正常流程等结果，失败照样放回重试（§5.3-9）。
// 恢复快照（T6）：原生恢复后会 reload 页面，reload 之前拒绝这个旧页面的 commit（E_RESTORED；旧版原生是 E_IO + 消息前缀「快照刚恢复」），
//   防止旧数据覆盖刚恢复的内容。这是预期情况：收到这种拒绝、或页面自己发起的 fs.snapshots.restore 成功后
//   （boot 调 suspendCommits），之后的改动只留在内存、不再提交，不进重试队列，也不进入 degraded。
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory(require('./mini-express.js'));
  } else {
    var lib = (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {});
    lib.localApi = factory(lib.miniExpress);
  }
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : this, function (miniExpress) {
  var PID_KEY = 'nce-app:pid';
  var API_PATH_RE = /^\/api(?:\/|$)/i; // Express 的 /api 前缀匹配不区分大小写
  var IMPORT_RE = /^\/api\/backup\/import\/?$/i;
  var PROFILE_CHANGE_RE = /^\/api\/profile\/(?:switch|create|remove)\/?$/i;
  var AI_REVIEW_RE = /\/ai-review\/?$/i;
  // 原生明确拒收、单纯重试大概率不会成功的错误码（§8.4 加上原生路由层的 E_UNKNOWN_OP / E_FORBIDDEN、接口桩的 E_TODO）：
  // 仍然重试（设计 §5.3 不区分），只是日志级别提到 error，并在 lastError 里标出来给 App 信息页
  var NON_RETRYABLE_COMMIT_ERRORS = {
    E_BAD_ARGS: true,
    E_PATH: true,
    E_UNSUPPORTED: true,
    E_UNKNOWN_OP: true,
    E_FORBIDDEN: true,
    E_TODO: true,
    E_NO_BRIDGE: true,
  };
  var JSON_TYPE = 'application/json; charset=utf-8';
  var STATUS_TEXT = {
    200: 'OK',
    201: 'Created',
    204: 'No Content',
    400: 'Bad Request',
    404: 'Not Found',
    409: 'Conflict',
    413: 'Payload Too Large',
    415: 'Unsupported Media Type',
    500: 'Internal Server Error',
    501: 'Not Implemented',
    503: 'Service Unavailable',
  };

  function noop() {}

  // 原生在「快照已恢复、页面还没重新加载」期间拒绝 commit 的错误（ios/NCE/Storage/OverlayStore.swift commitOnQueue）：
  // 按专用错误码 E_RESTORED 识别；旧版原生回 E_IO + 消息前缀「快照刚恢复」，保留兼容
  var RESTORE_REJECT_CODE = 'E_RESTORED';
  var RESTORE_REJECT_RE = /^快照刚恢复/;
  function isRestoreRejection(err) {
    if (!err) return false;
    if (err.code === RESTORE_REJECT_CODE) return true;
    return err.code === 'E_IO' && RESTORE_REJECT_RE.test(String(err.message || ''));
  }

  function errorText(e) {
    return e && e.message ? e.message : String(e);
  }

  function jsonResult(status, obj) {
    return { status: status, headers: { 'content-type': JSON_TYPE }, bodyText: JSON.stringify(obj) };
  }

  function defaultNow() {
    return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  }

  function defaultLog(level, msg) {
    var fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    fn.call(console, '[local-api] ' + msg);
  }

  // 被中止的请求：用包装对象穿过 catch，最后把原始的 abort reason 抛给页面
  function Aborted(reason) {
    this.reason = reason;
  }

  function abortReason(signal) {
    if (signal && signal.reason !== undefined) return signal.reason;
    try {
      return new DOMException('The operation was aborted.', 'AbortError');
    } catch (e) {
      var err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      return err;
    }
  }

  // 让 promise 在 signal 中止时立刻 reject（底层处理继续，和真实服务端一样：请求已发出就照常执行）
  function abortable(promise, signal) {
    if (!signal || typeof signal.addEventListener !== 'function') return promise;
    if (signal.aborted) return Promise.reject(abortReason(signal));
    return new Promise(function (resolve, reject) {
      function onAbort() {
        reject(abortReason(signal));
      }
      signal.addEventListener('abort', onAbort);
      promise.then(
        function (v) {
          signal.removeEventListener('abort', onAbort);
          resolve(v);
        },
        function (e) {
          signal.removeEventListener('abort', onAbort);
          reject(e);
        }
      );
    });
  }

  function pathOf(url) {
    var q = String(url).indexOf('?');
    return q === -1 ? String(url) : String(url).slice(0, q);
  }

  function basename(p) {
    return p.slice(p.lastIndexOf('/') + 1);
  }

  // ---------------------------------------------------------------------------
  // 落盘：fs.commit 串行提交、失败退回 dirty 并退避重试
  // ---------------------------------------------------------------------------
  function createCommitter(cfg) {
    var chain = Promise.resolve();
    var retryTimer = null;
    var retryDelay = 0;
    var inFlight = 0;
    var failing = false; // 最近一次提交失败，之后还没有成功过
    var slowWaits = 0; // 等待超时、但提交还没结束的个数
    var lastError = null;
    var committed = 0;
    var suspended = null; // 非 null 时不再提交（值是原因，如 'snapshot-restored'），等页面重新加载
    var attempts = 0; // 真正发出过的提交次数
    var urgent = null; // 进行中的立即提交 { reason, promise }
    var lastUrgent = null; // 上一次立即提交 { reason, attempts：结束时的提交次数 }

    function enqueue(fn) {
      var p = chain.then(fn);
      chain = p.then(noop, noop);
      return p;
    }

    function changed() {
      if (cfg.onChange) cfg.onChange(status());
    }

    function clearRetry() {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      retryDelay = 0;
    }

    function scheduleRetry() {
      if (retryTimer) return;
      retryDelay = retryDelay ? Math.min(retryDelay * 2, cfg.retryMaxMs) : cfg.retryBaseMs;
      retryTimer = setTimeout(function () {
        retryTimer = null;
        enqueue(commitOnce);
      }, retryDelay);
    }

    // 停止提交：清掉重试和失败状态（不算 degraded），待落盘的改动直接丢弃（页面马上重新加载，内容以原生为准）
    function suspend(reason) {
      if (suspended) return;
      suspended = reason || 'suspended';
      clearRetry();
      failing = false;
      if (cfg.vfs) cfg.vfs.takeBatch();
      cfg.log('warn', '停止向原生提交改动（' + suspended + '），等页面重新加载');
      changed();
    }

    // fs.commit 的参数。partial：有的操作写不成时跳过它、其余照常落盘；旧版原生不认识这个参数，遇错即停、整批报错
    function commitArgs(batch) {
      return { batchId: batch.batchId, ops: batch.ops, partial: true };
    }

    // 原生回复成功时，从 failed 里取出没执行的操作：全部落盘返回 null，否则返回 { batch（只含没执行的，顺序不变）, error }。
    // failed 看不懂时当作整批都没落盘：重复写一遍没有害处，漏掉会丢数据
    function undoneOps(batch, reply) {
      var failed = reply && reply.failed;
      if (failed == null) return null;
      if (Array.isArray(failed) && !failed.length) return null;
      var byIndex = {};
      var valid =
        Array.isArray(failed) &&
        failed.every(function (f) {
          if (!f || typeof f.index !== 'number' || !batch.ops[f.index]) return false;
          byIndex[f.index] = true;
          return true;
        });
      var error = new Error(valid ? String(failed[0].message || '原生没有说明原因') : '原生回复的 failed 格式不对：' + JSON.stringify(failed));
      error.code = (valid && failed[0].code) || 'E_NATIVE';
      var ops = valid
        ? batch.ops.filter(function (op, index) {
            return byIndex[index];
          })
        : batch.ops;
      return { batch: { batchId: batch.batchId, ops: ops }, error: error };
    }

    // 没落盘的操作（整批，或 partial 时的几条）放回 VFS 的待落盘队列（内存保留新值），之后的提交或定时重试会把它和新改动合并后一起提交
    function onFailure(batch, err) {
      if (isRestoreRejection(err)) {
        // 快照刚恢复、页面即将重新加载：预期内的拒绝，不重试、不 degraded
        suspend('snapshot-restored');
        return { ok: false, suspended: true, error: err };
      }
      var code = (err && err.code) || 'E_NATIVE';
      var suspicious = !!NON_RETRYABLE_COMMIT_ERRORS[code];
      lastError = {
        code: code,
        message: errorText(err),
        retryable: !suspicious,
        at: Date.now(),
        batchId: batch.batchId,
        ops: batch.ops.length,
      };
      var paths = batch.ops.map(function (op) {
        return op.path || op.from + ' → ' + op.to;
      });
      try {
        cfg.vfs.restoreBatch(batch);
      } catch (e) {
        // restoreBatch 只会因批次结构不对而抛错（不该发生）；记下来，不让它变成未处理的拒绝
        cfg.log('error', '退回落盘批次失败，这批改动只在内存里：' + errorText(e), { paths: paths });
      }
      scheduleRetry();
      cfg.log(suspicious ? 'error' : 'warn', '落盘失败，' + retryDelay + ' ms 后重试（' + code + '：' + lastError.message + '）', {
        paths: paths,
      });
      failing = true;
      changed();
      return { ok: false, error: err };
    }

    function commitOnce() {
      if (!cfg.vfs) return { ok: true, empty: true };
      var batch = cfg.vfs.takeBatch();
      if (!batch || !batch.ops || !batch.ops.length) return { ok: true, empty: true };
      if (suspended) return { ok: false, suspended: true }; // 改动只留在内存（批次已取出丢弃）
      inFlight++;
      attempts++;
      changed();
      return Promise.resolve()
        .then(function () {
          return cfg.bridge.call('fs.commit', commitArgs(batch), { timeoutMs: cfg.commitTimeoutMs });
        })
        .then(
          function (reply) {
            inFlight--;
            var undone = undoneOps(batch, reply);
            if (undone) return onFailure(undone.batch, undone.error); // 保持 failing 和退避，直到它们也写成
            committed++;
            failing = false;
            clearRetry(); // 退回的批次已并进这次提交
            changed();
            return { ok: true, batchId: batch.batchId, reply: reply };
          },
          function (err) {
            inFlight--;
            return onFailure(batch, err);
          }
        );
    }

    // 提交当前全部改动；waitMs 内没结束就先返回 { ok:false, timeout:true }，提交在后台继续
    function flush(waitMs) {
      var p = enqueue(commitOnce);
      if (!(waitMs > 0)) return p;
      return new Promise(function (resolve) {
        var done = false;
        var timedOut = false;
        var timer = setTimeout(function () {
          if (done) return;
          done = true;
          timedOut = true;
          slowWaits++;
          changed();
          resolve({ ok: false, timeout: true });
        }, waitMs);
        p.then(function (r) {
          if (timedOut) {
            slowWaits--;
            changed();
          }
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(r);
        });
      });
    }

    // 取消退避等待，立即提交待落盘的改动（reason：'background' 或 'foreground'）。和 flushOnUnload 不同：排进串行链、
    // 等原生的结果，失败照常放回重试，不会丢。
    // 同一次切换会先后来两个信号（原生 app 事件、visibilitychange），同一批只提交一次：
    //   - 同方向的还在提交：共用那一次；方向相反（进后台还没提交完就回来了）：等它结束再补一次。
    //   - 同方向的刚失败过、之后没有别的提交：待落盘的还是同一批，交给退避定时器，不马上重发。
    function flushNow(reason) {
      if (urgent) {
        if (urgent.reason === reason) return urgent.promise;
        return urgent.promise.then(function () {
          return flushNow(reason);
        });
      }
      if (lastUrgent && lastUrgent.reason === reason && lastUrgent.attempts === attempts) {
        return Promise.resolve({ ok: false, duplicate: true });
      }
      if (retryTimer) clearTimeout(retryTimer); // 只取消这次等待；retryDelay 保留，再失败时继续加倍
      retryTimer = null;
      function done(r) {
        urgent = null;
        lastUrgent = { reason: reason, attempts: attempts };
        if (r.ok && !r.empty) cfg.log('info', (reason === 'background' ? '进后台' : '回前台') + '时补交的改动已落盘');
        return r;
      }
      var promise = enqueue(commitOnce).then(done, function (e) {
        cfg.log('error', '立即提交出错：' + errorText(e)); // commitOnce 自己处理失败，正常走不到这里
        return done({ ok: false, error: e });
      });
      urgent = { reason: reason, promise: promise };
      return promise;
    }

    function status() {
      return {
        degraded: !suspended && (failing || slowWaits > 0),
        suspended: suspended,
        inFlight: inFlight,
        retryScheduled: !!retryTimer,
        retryDelayMs: retryDelay,
        pendingCommits: inFlight + (retryTimer ? 1 : 0),
        committed: committed,
        lastError: lastError,
      };
    }

    // 页面卸载前的最后一搏：把还没落盘的改动直接交给原生，不进串行链、不等回复（页面马上就没了）。
    // 原生按收到的顺序串行执行，和之前已经发出的提交不会乱序；返回交出去的批次（没有改动时 null）
    function flushOnUnload() {
      if (!cfg.vfs) return null;
      var batch = cfg.vfs.takeBatch();
      if (!batch || !batch.ops || !batch.ops.length) return null;
      if (suspended) return null; // 快照恢复后的旧页面：原生会拒绝，也不该覆盖恢复的数据
      clearRetry();
      try {
        var failed = function (e) {
          cfg.log('error', '页面卸载前的落盘失败（' + ((e && e.code) || 'E_NATIVE') + '：' + errorText(e) + '）');
        };
        Promise.resolve(cfg.bridge.call('fs.commit', commitArgs(batch), { timeoutMs: 0 })).then(function (reply) {
          var undone = undoneOps(batch, reply);
          if (undone) failed(undone.error);
        }, failed);
      } catch (e) {
        cfg.log('error', '页面卸载前的落盘没能发出：' + errorText(e));
      }
      return batch;
    }

    return { flush: flush, flushNow: flushNow, status: status, flushOnUnload: flushOnUnload, suspend: suspend };
  }

  // ---------------------------------------------------------------------------
  // 本地 API
  // ---------------------------------------------------------------------------
  // options：
  //   loader       cjs-loader（require(id)）；vfs：takeBatch / restoreBatch / hasPending（或 stats）；bridge：call(op, args, {timeoutMs})
  //   routeFiles   ['routes/core.js', …]（pack 里的路由模块，内部按文件名排序）
  //   hooks        { beforeDispatch(info) → null | 响应（短路）, afterDispatch(info, res, commit) }
  //   root         虚拟根，默认 /nce
  //   commitWaitMs 响应最多等落盘多久（默认 2000）；commitTimeoutMs 单次 fs.commit 的桥超时（默认 15000）
  //   retryBaseMs / retryMaxMs  重试退避（默认 1000 / 30000）
  //   timeoutMs    数字或 function(req) → 毫秒，处理函数超时；默认 AI 批改 200 s、其余 30 s
  //   onStateChange(state, status)、onRequest({ method, path, status, ms })、log(level, msg, ctx)、logger（给 mini-express）
  function createLocalApi(options) {
    var o = options || {};
    var root = o.root || '/nce';
    var hooks = o.hooks || {};
    var log = o.log || defaultLog;
    var now = o.now || defaultNow;
    var commitWaitMs = o.commitWaitMs == null ? 2000 : o.commitWaitMs;
    var dispatcher = null;
    var mounted = [];
    var failed = [];
    var initPromise = null;
    var state = 'booting';
    var queue = Promise.resolve();

    var committer = createCommitter({
      vfs: o.vfs,
      bridge: o.bridge,
      commitTimeoutMs: o.commitTimeoutMs || 15000,
      retryBaseMs: o.retryBaseMs || 1000,
      retryMaxMs: o.retryMaxMs || 30000,
      log: log,
      onChange: function (st) {
        if (state === 'booting') return;
        setState(st.degraded ? 'degraded' : 'ready', st);
      },
    });

    function setState(next, st) {
      var changedState = next !== state;
      state = next;
      if (o.onStateChange && (changedState || st)) o.onStateChange(state, st || committer.status());
    }

    function defaultTimeout(req) {
      return AI_REVIEW_RE.test(req.path) ? 200000 : 30000;
    }

    function init() {
      if (initPromise) return initPromise;
      initPromise = Promise.resolve()
        .then(function () {
          var files = (o.routeFiles || [])
            .filter(function (f) {
              return /\.js$/.test(f);
            })
            .slice()
            .sort(function (a, b) {
              var x = basename(a);
              var y = basename(b);
              return x < y ? -1 : x > y ? 1 : 0; // 与 server.js 的 readdirSync().sort() 相同（按 UTF-16 码元）
            });
          files.forEach(function (rel) {
            var file = basename(rel);
            try {
              var router = o.loader.require(root + '/' + rel.replace(/^\/+/, ''));
              if (typeof router !== 'function') throw new TypeError(file + ' 没有导出 Express Router');
              mounted.push({ file: file, router: router });
              log('info', '挂载功能路由: ' + file);
            } catch (e) {
              // 与 server.js 相同：核心接口挂不上整个应用不可用，直接启动失败；其他路由只影响各自功能
              if (file === 'core.js') {
                var err = new Error('核心接口 routes/core.js 加载失败：' + errorText(e));
                err.cause = e;
                throw err;
              }
              failed.push({ file: file, error: errorText(e) });
              log('error', '路由加载失败: ' + file + ' - ' + errorText(e), { stack: e && e.stack });
            }
          });
          if (!mounted.some(function (m) { return m.file === 'core.js'; })) {
            throw new Error('没有找到核心接口 routes/core.js');
          }
          dispatcher = miniExpress.createDispatcher({
            prefix: '/api',
            routers: mounted.map(function (m) {
              return m.router;
            }),
            bodyLimit: o.bodyLimit,
            timeoutMs: o.timeoutMs || defaultTimeout,
            logger: o.logger || console,
          });
          // require 时的副作用（lib/profile.js 首次启动写 profiles.json）在 ready 之前落盘
          return committer.flush(commitWaitMs);
        })
        .then(function () {
          // 首启写入没能落盘时同样只是 degraded：内存里有默认数据，批次在重试队列里
          setState(committer.status().degraded ? 'degraded' : 'ready');
        });
      return initPromise;
    }

    // VFS 里有没有待落盘的改动。优先用 hasPending()（O(1)）；stats() 要逐字符统计全部文件，不能每个请求都调
    function hasPendingWrites() {
      if (!o.vfs) return false;
      if (typeof o.vfs.hasPending === 'function') return o.vfs.hasPending();
      if (typeof o.vfs.stats !== 'function') return true;
      var st = o.vfs.stats();
      return !st || st.dirtyCount !== 0;
    }

    // 这次请求要不要等落盘：请求结束时有待落盘的改动，并且是这次请求产生的。
    // 请求开始前就有（上次失败、等重试的批次）时没法区分，写方法照常提交（顺带重试），只读方法不等，免得被别人的重试拖慢
    function shouldCommit(method, pendingBefore) {
      if (!hasPendingWrites()) return false;
      return !pendingBefore || (method !== 'GET' && method !== 'HEAD');
    }

    function runOne(req) {
      if (!dispatcher) return Promise.reject(new Error('本地接口尚未初始化（init 未完成）'));
      var signal = req.signal || null;
      if (signal && signal.aborted) return Promise.reject(abortReason(signal)); // 还没轮到就被中止：不执行
      var info = { method: String(req.method || 'GET').toUpperCase(), url: req.url, path: pathOf(req.url), headers: req.headers || {} };
      var t0 = now();
      var result = null;
      var pendingBefore = false;
      return new Promise(function (resolve) {
        setTimeout(resolve, 0); // 让页面先刷新一帧（§5.3）
      })
        .then(function () {
          if (signal && signal.aborted) throw new Aborted(abortReason(signal));
          pendingBefore = hasPendingWrites();
          return hooks.beforeDispatch ? hooks.beforeDispatch(info) : null;
        })
        .then(function (early) {
          return early || dispatcher.handle(req);
        })
        .then(function (res) {
          result = res;
          // 先落盘再响应；失败或超时时 commit.ok 为 false，响应照常返回，批次已在重试队列里（§5.3-3）
          return shouldCommit(info.method, pendingBefore) ? committer.flush(commitWaitMs) : { ok: true, empty: true };
        })
        .then(function (commit) {
          if (!hooks.afterDispatch) return null;
          return Promise.resolve()
            .then(function () {
              return hooks.afterDispatch(info, result, commit);
            })
            .catch(function (e) {
              log('error', 'afterDispatch 钩子出错：' + errorText(e), { stack: e && e.stack });
            });
        })
        .then(function () {
          if (o.onRequest) o.onRequest({ method: info.method, path: info.path, status: result.status, ms: now() - t0 });
          return result;
        })
        .catch(function (e) {
          if (e instanceof Aborted) throw e.reason;
          // 本层自身的意外（路由异常已由 mini-express 转成 500）：给页面一个可读的 500，而不是网络错误
          log('error', '本地接口分发出错：' + info.method + ' ' + info.path + ' - ' + errorText(e), { stack: e && e.stack });
          var res = jsonResult(500, { error: 'App 本地接口出错：' + errorText(e) });
          if (o.onRequest) o.onRequest({ method: info.method, path: info.path, status: 500, ms: now() - t0 });
          return res;
        });
    }

    // req：{ method, url（路径 + 查询串）, headers（小写名）, bodyText, signal? } → { status, headers, bodyText }
    function dispatch(req) {
      var job = queue.then(function () {
        return runOne(req);
      });
      queue = job.then(noop, noop);
      return job;
    }

    function routes() {
      var out = [];
      mounted.forEach(function (m) {
        miniExpress.listRoutes(m.router).forEach(function (r) {
          out.push({ method: r.method, path: '/api' + r.path, file: m.file });
        });
      });
      return out;
    }

    // 当前档案 id（profiles.json 的 current）；lib/profile.js 已在 core.js 加载时初始化
    function profileId() {
      try {
        return o.loader.require(root + '/lib/profile.js').currentId();
      } catch (e) {
        log('error', '读取当前档案失败：' + errorText(e));
        return null;
      }
    }

    function status() {
      var st = committer.status();
      return {
        state: state,
        mounted: mounted.map(function (m) {
          return m.file;
        }),
        failed: failed.slice(),
        pendingCommits: st.pendingCommits,
        retryScheduled: st.retryScheduled,
        retryDelayMs: st.retryDelayMs,
        pendingWrites: hasPendingWrites(), // 重试队列（VFS 待落盘）非空
        lastCommitError: st.lastError,
        committed: st.committed,
        commitsSuspended: st.suspended, // 非 null：快照已恢复，等页面重新加载，改动不再提交
      };
    }

    return {
      init: init,
      dispatch: dispatch,
      routes: routes,
      profileId: profileId,
      status: status,
      flush: function (waitMs) {
        return committer.flush(waitMs);
      },
      flushNow: committer.flushNow,
      flushOnUnload: committer.flushOnUnload,
      suspendCommits: committer.suspend,
    };
  }

  // ---------------------------------------------------------------------------
  // App 专属钩子
  // ---------------------------------------------------------------------------
  // cfg：{ bridge, storage（localStorage 或同接口）, getProfileId(), onProfileChange(id), log, snapshotTimeoutMs }
  function createAppHooks(cfg) {
    var log = cfg.log || defaultLog;
    return {
      // 导入备份是覆盖式的：先让原生做 pre-import 快照（§5.5、§9.3）。快照没做成就不导入、返回 503，
      // 现有数据一个字节都不动（设计没写失败分支，这里选保守的一侧）
      beforeDispatch: function (info) {
        if (info.method !== 'POST' || !IMPORT_RE.test(info.path)) return null;
        return cfg.bridge.call('fs.snapshot', { reason: 'pre-import' }, { timeoutMs: cfg.snapshotTimeoutMs || 30000 }).then(
          function () {
            return null;
          },
          function (e) {
            var code = (e && e.code) || 'E_NATIVE';
            log('error', '导入前快照失败，已取消导入（' + code + '：' + errorText(e) + '）');
            return jsonResult(503, {
              ok: false,
              error: '导入前的自动快照没做成（' + code + '：' + errorText(e) + '），为保护现有数据已取消导入，请稍后再试',
            });
          }
        );
      },
      // 档案切换 / 新建 / 删除成功且已落盘后，同步 localStorage 里的档案 id（§5.4、§9.2）
      afterDispatch: function (info, res, commit) {
        if (info.method !== 'POST' || !PROFILE_CHANGE_RE.test(info.path) || res.status !== 200) return;
        if (!commit || !commit.ok) {
          log('warn', '档案变更还没确认落盘，暂不更新 ' + PID_KEY + '（下次启动会按 profiles.json 自动修正）');
          return;
        }
        var id = cfg.getProfileId();
        if (!id) return;
        try {
          cfg.storage.setItem(PID_KEY, id);
        } catch (e) {
          log('error', '写入 ' + PID_KEY + ' 失败：' + errorText(e));
        }
        if (cfg.onProfileChange) cfg.onProfileChange(id);
      },
    };
  }

  // ---------------------------------------------------------------------------
  // fetch 拦截
  // ---------------------------------------------------------------------------
  function isLocalApiUrl(url, location) {
    return url.protocol === location.protocol && url.host === location.host && API_PATH_RE.test(url.pathname);
  }

  function toResponse(win, res, method) {
    var status = res.status;
    var bodyText = res.bodyText;
    var headers = res.headers || {};
    if (!(status >= 200 && status <= 599)) {
      bodyText = JSON.stringify({ error: 'App 本地接口返回了无效的状态码：' + status });
      headers = { 'content-type': JSON_TYPE };
      status = 500;
    }
    var nullBody = method === 'HEAD' || status === 204 || status === 205 || status === 304;
    try {
      return new win.Response(nullBody ? null : bodyText || '', {
        status: status,
        statusText: STATUS_TEXT[status] || '',
        headers: headers,
      });
    } catch (e) {
      return new win.Response(JSON.stringify({ error: 'App 本地接口返回了无法构造的响应：' + errorText(e) }), {
        status: 500,
        statusText: STATUS_TEXT[500],
        headers: { 'content-type': JSON_TYPE },
      });
    }
  }

  // cfg.dispatch(desc) → Promise<{ status, headers, bodyText }>；返回 { originalFetch, uninstall }
  function installFetchInterceptor(win, cfg) {
    var originalFetch = win.fetch;
    var URLCtor = win.URL || URL;
    // 读请求体是异步的（POST 要等 request.text()，GET 不用等）：用一条入口链保证交给 dispatch 的顺序就是 fetch() 的调用顺序，
    // 否则先发的 POST 可能排到后发的 GET 后面，「写后读」会读到旧值
    var intake = Promise.resolve();

    function passThrough(self, args) {
      if (typeof originalFetch !== 'function') return Promise.reject(new TypeError('fetch 不可用'));
      return originalFetch.apply(win, args);
    }

    function appFetch(input, init) {
      var url = null;
      try {
        var raw = typeof input === 'string' ? input : input && typeof input.url === 'string' ? input.url : String(input);
        url = new URLCtor(raw, win.location.href);
      } catch (e) {
        url = null; // 解析不了的交给原 fetch，由它按浏览器语义报错
      }
      if (!url || !isLocalApiUrl(url, win.location)) return passThrough(this, arguments);

      var request;
      try {
        request = win.Request && input instanceof win.Request ? new win.Request(input, init) : new win.Request(url.href, init);
      } catch (e) {
        return Promise.reject(e); // 与 fetch 一致：例如 GET 带 body 时 TypeError
      }
      var method = String(request.method).toUpperCase();
      var headers = {};
      request.headers.forEach(function (value, name) {
        headers[name.toLowerCase()] = value;
      });
      var signal = request.signal || null;
      var bodyPromise = method === 'GET' || method === 'HEAD' ? Promise.resolve(null) : request.text();
      var dispatched = intake.then(function () {
        return bodyPromise.then(function (bodyText) {
          var desc = { method: method, url: url.pathname + url.search, headers: headers, bodyText: bodyText, signal: signal };
          return { result: Promise.resolve(cfg.dispatch(desc)) }; // 包一层：入口链只等「已交给 dispatch」，不等处理完
        });
      });
      intake = dispatched.then(noop, noop);
      return dispatched
        .then(function (slot) {
          return abortable(slot.result, signal);
        })
        .then(function (res) {
          return toResponse(win, res, method);
        });
    }

    win.fetch = appFetch;
    return {
      originalFetch: originalFetch,
      uninstall: function () {
        if (win.fetch === appFetch) win.fetch = originalFetch;
      },
    };
  }

  return {
    PID_KEY: PID_KEY,
    createLocalApi: createLocalApi,
    createAppHooks: createAppHooks,
    installFetchInterceptor: installFetchInterceptor,
    isLocalApiUrl: isLocalApiUrl,
    isRestoreRejection: isRestoreRejection,
    jsonResult: jsonResult,
  };
});
