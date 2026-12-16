'use strict';
// selftest.js —— 模拟器自测（设计 §15.2、§14.3 T8）。只在 `-selftest` 启动时由原生注入（userscripts.json 的 selftest 组，
// 排在 always 组之后，所以执行时 boot.js 已经建好 window.__NCE_APP__、替换好 fetch）。
//
// 阶段（启动参数 -selftestPhase，经 env.info.selftest.phase 读到）：
//   write   等 __NCE_APP__.ready → 首页 17 个启动接口 → 各模块主路径（写入）→ 在 /api/ui-state 写持久化标记
//           → 发「写入完成」信号 → App 信息页 → 原声播放并拖到 20 s → 真人发音连播 → getVoices 计数并朗读一句
//           → 统计 console.error → 性能指标 → selftest.report
//   verify  等 ready → 首页 17 个启动接口 → 读标记，逐项校验 write 阶段写入的数据还在 → selftest.report
//   screens 依次切到首页、课文、对话、雅思、App 信息，每屏发一次截图信号，停留一会儿供脚本截图 → selftest.report
//   restore 在 App 信息页完成一次「恢复到快照」（T8 验收 3）：写标记 before → fs.snapshot manual → 写标记 after
//           → 打开 App 信息页、点这份快照的「恢复到此快照」（确认框由自测代答并记下文案）→ 原生恢复并重新加载页面；
//           重新加载后（sessionStorage 记着进度）校验：标记回到 before、多了一份 pre-restore 快照、提交恢复正常
//           → 截一张信息页 → selftest.report。页面没有被重新加载时第一次加载就写报告（记 FAIL）
// 每一步记录 status（pass / fail / warn / skip）、耗时和错误信息；单步失败不中断后续步骤。
//
// 和 scripts/ios-sim-test.js 的约定（文件都在沙盒 Documents/selftest/ 下，由 selftest.report 写出）：
//   <phase>.json          各阶段的完整报告（format: nce-selftest/1）
//   write-committed.json  写入完成信号：持久化标记的写请求已返回（local-api 先落盘再响应），
//                         脚本看到它就在 0.5 s 内 kill -9；内容 { runId, ok, at, error }。同时写一行
//                         「[selftest] WRITE_COMMITTED runId=… ok=…」到 App 日志，方便事后核对
//   screen.json           截图信号 { seq, name, at }，seq 递增；脚本看到新的 seq 就截图
//
// 注意：write 阶段会往**当前档案**写测试数据（刷题、测验、雅思记录等），只用于模拟器自动化，不要在有真实数据的手机上加 -selftest。
//
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.selftest 并自动启动；Node 里 module.exports（scripts/test-app-selftest.js 用）。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).selftest = api;
    if (root.document && api.nativeHandler(root)) api.autoStart(root);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const FORMAT = 'nce-selftest/1';
  const PHASES = ['write', 'verify', 'screens', 'restore'];
  const SIGNAL_PHASE = 'write-committed';
  const SCREEN_SIGNAL_PHASE = 'screen';
  // 持久化标记放在 ui-state 白名单键 dct-pos（听写断点 { lesson: idx }）下的 __selftest 字段：
  // 听写只按课号取值，多一个字段不影响页面；ui-state 是浅合并，所以写时带上原有的断点
  const MARKER_KEY = 'dct-pos';
  const MARKER_FIELD = '__selftest';
  const RESTORE_FIELD = '__selftestRestore';
  const RESTORE_STATE_KEY = 'nce-selftest:restore';
  const DEFAULTS = {
    readyTimeoutMs: 30000,
    requestTimeoutMs: 15000,
    settleTimeoutMs: 8000,
    screenDwellMs: 2500,
    restoreReloadTimeoutMs: 15000,
  };
  // 性能目标（设计 §1.3、§12.2，待真机验证）：超出记 warn，不记 fail
  const TARGETS = { runtimeReadyMs: 1000, firstDataMs: 2000, apiP95Ms: 100 };

  // 首页启动时的 17 个接口（spike §3.10 实测清单；查询参数取页面实际用的写法）
  const STARTUP_ENDPOINTS = [
    '/api/progress',
    '/api/ui-state',
    '/api/profile/list',
    '/api/meta',
    '/api/transform/meta',
    '/api/questions?book=1&countOnly=1',
    '/api/lessons?book=1',
    '/api/stats/lesson',
    '/api/plan/overview',
    '/api/srs/stats',
    '/api/stats/grammar',
    '/api/words/stats?book=1',
    '/api/vocab-test/overview?book=1',
    '/api/vocab/stars',
    '/api/stats/training',
    '/api/stats/recommend?book=1&limit=5',
    '/api/ielts/profile',
  ];

  // ---------------------------------------------------------------------------
  // 小工具
  // ---------------------------------------------------------------------------
  function errorText(error) {
    if (error == null) return String(error);
    if (typeof error === 'string') return error;
    const code = error.code ? error.code + ': ' : '';
    return code + (error.message || String(error));
  }

  function clip(text, max) {
    const s = String(text == null ? '' : text);
    return s.length > max ? s.slice(0, max) + '…' : s;
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function withTimeout(promise, ms, what) {
    let timer = null;
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`${what} 超时（${ms} ms）`);
        error.code = 'E_TIMEOUT';
        reject(error);
      }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  /** 最近秩法（nearest-rank）分位数；空数组返回 null */
  function percentile(values, p) {
    const sorted = values.filter((v) => typeof v === 'number' && isFinite(v)).sort((a, b) => a - b);
    if (!sorted.length) return null;
    const rank = Math.ceil((p / 100) * sorted.length);
    return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
  }

  function round(value) {
    return typeof value === 'number' && isFinite(value) ? Math.round(value * 10) / 10 : null;
  }

  /** 32 位 FNV-1a，只用来比较课文原文前后是否一致，不做安全用途 */
  function fnv1a(text) {
    let hash = 0x811c9dc5;
    const s = String(text);
    for (let i = 0; i < s.length; i++) {
      hash ^= s.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
  }

  function todayKey(now) {
    const d = new Date(now);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function addDaysKey(now, days) {
    const d = new Date(now);
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() + days);
    return todayKey(d.getTime());
  }

  function makeRunId(now) {
    const rand = Math.floor(Math.random() * 0xffffff).toString(36).padStart(5, '0');
    return `st-${now.toString(36)}-${rand}`;
  }

  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }

  /** 把 { pass, fail, warn, skip } 计数汇总出来 */
  function summarize(steps) {
    const summary = { total: steps.length, pass: 0, fail: 0, warn: 0, skip: 0 };
    for (const step of steps) summary[step.status] = (summary[step.status] || 0) + 1;
    return summary;
  }

  /** 统计接口耗时：{ count, p50, p95, max, slowest:[{method,path,ms}] } */
  function requestStats(entries) {
    const list = (entries || []).filter((e) => e && typeof e.ms === 'number');
    const values = list.map((e) => e.ms);
    const slowest = list
      .slice()
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 5)
      .map((e) => ({ method: e.method, path: e.path, status: e.status, ms: round(e.ms) }));
    return {
      count: list.length,
      p50: round(percentile(values, 50)),
      p95: round(percentile(values, 95)),
      max: round(values.length ? Math.max.apply(null, values) : null),
      slowest,
    };
  }

  // ---------------------------------------------------------------------------
  // 原生桥：优先用 boot.js 建好的 __NCE_APP__.bridge；没有时（T5 未合入、运行时启动失败）直接用 messageHandlers
  // ---------------------------------------------------------------------------
  function nativeHandler(win) {
    const handler = win && win.webkit && win.webkit.messageHandlers && win.webkit.messageHandlers.nce;
    return handler && typeof handler.postMessage === 'function' ? handler : null;
  }

  /** 原生失败回复是 "<CODE>: <说明>"；转成带 code 的 Error */
  function parseReplyError(raw) {
    const text = typeof raw === 'string' ? raw : raw && raw.message ? raw.message : String(raw);
    const match = /^([A-Z][A-Z0-9_]*):\s*([\s\S]*)$/.exec(text);
    const error = new Error(match ? match[2] || match[1] : text);
    error.code = (raw && raw.code) || (match ? match[1] : 'E_NATIVE');
    return error;
  }

  function createBridgeCaller(win, app) {
    const appBridge = app && app.bridge && typeof app.bridge.call === 'function' ? app.bridge : null;
    const handler = nativeHandler(win);
    return {
      available: !!(appBridge || handler),
      call(op, args, timeoutMs) {
        const ms = timeoutMs || 10000;
        let promise;
        if (appBridge) {
          promise = Promise.resolve().then(() => appBridge.call(op, args || {}, { timeoutMs: ms }));
        } else if (handler) {
          promise = Promise.resolve().then(() => handler.postMessage({ op, args: args || {} }));
        } else {
          const error = new Error('原生桥不可用');
          error.code = 'E_NO_BRIDGE';
          return Promise.reject(error);
        }
        return withTimeout(promise, ms + 1000, op).catch((error) => {
          throw error && error.code ? error : parseReplyError(error);
        });
      },
      post(op, args) {
        try {
          if (appBridge && typeof appBridge.post === 'function') return appBridge.post(op, args || {});
          if (handler) {
            const ret = handler.postMessage({ op, args: args || {} });
            if (ret && typeof ret.then === 'function') ret.then(undefined, () => {});
            return true;
          }
        } catch (error) {
          // 日志发不出去不影响自测本身
        }
        return false;
      },
    };
  }

  // ---------------------------------------------------------------------------
  // document start 时安装的钩子：统计 console.error / 未捕获异常，记录页面自己发出的 /api 请求
  // ---------------------------------------------------------------------------
  function now(win) {
    const perf = win && win.performance;
    return perf && typeof perf.now === 'function' ? perf.now() : Date.now();
  }

  function installEarlyHooks(win) {
    const probe = {
      consoleErrors: [],
      consoleErrorCount: 0,
      consoleWarnCount: 0,
      jsErrors: [],
      pageApi: [],
      pageInFlight: 0,
      innerFetch: typeof win.fetch === 'function' ? win.fetch : null,
    };
    const con = win.console;
    if (con && typeof con.error === 'function') {
      const originalError = con.error;
      con.error = function () {
        probe.consoleErrorCount++;
        if (probe.consoleErrors.length < 30) {
          probe.consoleErrors.push(clip(Array.prototype.map.call(arguments, errorText).join(' '), 300));
        }
        return originalError.apply(con, arguments);
      };
    }
    if (con && typeof con.warn === 'function') {
      const originalWarn = con.warn;
      con.warn = function () {
        probe.consoleWarnCount++;
        return originalWarn.apply(con, arguments);
      };
    }
    if (typeof win.addEventListener === 'function') {
      win.addEventListener(
        'error',
        (event) => {
          if (event && event.target && event.target !== win) {
            const target = event.target;
            probe.jsErrors.push(clip('资源加载失败：' + (target.src || target.href || target.tagName), 300));
            return;
          }
          probe.jsErrors.push(clip(`${event && event.message} @${(event && event.filename) || ''}:${(event && event.lineno) || 0}`, 300));
        },
        true
      );
      win.addEventListener('unhandledrejection', (event) => {
        probe.jsErrors.push(clip('未处理的 Promise 拒绝：' + errorText(event && event.reason), 300));
      });
    }
    // 包一层 fetch，只记页面自己发出的同源 /api 请求（自测自己的请求走 innerFetch，不进这里）
    if (probe.innerFetch) {
      const inner = probe.innerFetch;
      win.fetch = function (input, init) {
        let path = null;
        let method = 'GET';
        try {
          const raw = typeof input === 'string' ? input : input && input.url ? input.url : String(input);
          const url = new win.URL(raw, win.location.href);
          if (url.origin === win.location.origin && url.pathname.indexOf('/api/') === 0) path = url.pathname;
          method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        } catch (error) {
          path = null;
        }
        const promise = inner.apply(this, arguments);
        if (!path) return promise;
        const entry = { method, path, status: null, start: now(win), end: null, error: null };
        probe.pageApi.push(entry);
        probe.pageInFlight++;
        const done = () => {
          entry.end = now(win);
          probe.pageInFlight--;
        };
        return promise.then(
          (response) => {
            entry.status = response && response.status;
            done();
            return response;
          },
          (error) => {
            entry.error = clip(errorText(error), 200);
            done();
            throw error;
          }
        );
      };
    }
    return probe;
  }

  // ---------------------------------------------------------------------------
  // 自测主体
  // ---------------------------------------------------------------------------
  /**
   * @param {object} options
   * @param {'write'|'verify'|'screens'} [options.phase]  不给时按 env.info.selftest.phase，再不行默认 write
   * @param {Window} [options.win]       浏览器窗口；Node 测试里不给（媒体、TTS、界面步骤记 skip）
   * @param {object} [options.app]       window.__NCE_APP__
   * @param {function} [options.fetch]   (path, init) → Promise<Response>；浏览器里默认是 boot 替换后的 fetch
   * @param {object} [options.bridge]    { available, call(op, args, timeoutMs), post(op, args) }
   * @param {object} [options.probe]     installEarlyHooks 的结果
   * @param {object} [options.timing]    覆盖 DEFAULTS 里的超时与停留时间
   * @param {function} [options.onStep] 每步结束时回调（测试和日志用）
   * @returns {Promise<object>} 报告（也会交给 selftest.report）
   */
  async function run(options) {
    const opts = options || {};
    const win = opts.win || null;
    const app = opts.app !== undefined ? opts.app : win ? win.__NCE_APP__ || null : null;
    const probe = opts.probe || null;
    const timing = Object.assign({}, DEFAULTS, opts.timing || {});
    const bridge = opts.bridge || createBridgeCaller(win, app);
    const fetchFn =
      opts.fetch ||
      (probe && probe.innerFetch ? (path, init) => probe.innerFetch.call(win, path, init) : win && win.fetch ? win.fetch.bind(win) : null);
    const clock = () => (win ? now(win) : Date.now());
    const startedAt = Date.now();

    const report = {
      format: FORMAT,
      phase: opts.phase || null,
      runId: makeRunId(startedAt),
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: null,
      durationMs: null,
      env: null,
      app: null,
      summary: null,
      steps: [],
      perf: null,
      page: null,
      marker: null,
      expect: null,
      screens: null,
    };
    const selftestRequests = [];
    const log = (level, msg, ctx) => bridge.post('log', ctx ? { level, msg: '[selftest] ' + msg, ctx } : { level, msg: '[selftest] ' + msg });

    async function step(id, group, name, fn) {
      const started = clock();
      const entry = { id, group, name, status: 'pass', ms: null };
      try {
        const result = await fn();
        if (result && typeof result === 'object' && result.__status) {
          entry.status = result.__status;
          if (result.reason) entry.error = result.reason;
          if (result.detail !== undefined) entry.detail = result.detail;
        } else if (result !== undefined) {
          entry.detail = result;
        }
      } catch (error) {
        entry.status = 'fail';
        entry.error = clip(errorText(error), 500);
      }
      entry.ms = round(clock() - started);
      report.steps.push(entry);
      if (typeof opts.onStep === 'function') opts.onStep(entry);
      if (entry.status === 'fail') log('warn', `${id} 失败：${entry.error}`);
      return entry;
    }
    const skip = (reason, detail) => ({ __status: 'skip', reason, detail });
    const warn = (reason, detail) => ({ __status: 'warn', reason, detail });

    // ---- 接口调用：非 2xx 抛错，错误信息带状态码和 { error } ----
    async function api(method, path, body) {
      if (!fetchFn) throw new Error('fetch 不可用');
      const init = { method, headers: {} };
      if (body !== undefined) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const started = clock();
      let response;
      try {
        response = await withTimeout(Promise.resolve(fetchFn(path, init)), timing.requestTimeoutMs, `${method} ${path}`);
      } catch (error) {
        selftestRequests.push({ method, path, status: 0, ms: clock() - started });
        throw error;
      }
      const text = await response.text();
      const ms = clock() - started;
      selftestRequests.push({ method, path, status: response.status, ms });
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch (error) {
        json = null;
      }
      if (response.status < 200 || response.status >= 300) {
        const message = json && json.error ? json.error : clip(text, 200);
        const error = new Error(`HTTP ${response.status}：${message}`);
        error.code = 'E_HTTP_' + response.status;
        throw error;
      }
      if (json === null) throw new Error(`${method} ${path} 返回的不是 JSON：${clip(text, 120)}`);
      return json;
    }
    const get = (path) => api('GET', path);
    const post = (path, body) => api('POST', path, body || {});

    // ---- 1. 环境与运行时 ----
    let envInfo = null;
    await step('env.info', 'env', '原生 env.info', async () => {
      envInfo = await bridge.call('env.info', {}, 5000);
      return { appVersion: envInfo && envInfo.appVersion, build: envInfo && envInfo.build, selftest: envInfo && envInfo.selftest };
    });
    const envPhase = envInfo && envInfo.selftest && envInfo.selftest.phase;
    report.phase = opts.phase || (PHASES.indexOf(envPhase) >= 0 ? envPhase : 'write');
    report.env = envInfo
      ? Object.assign({}, envInfo, win ? { href: String(win.location && win.location.href), userAgent: win.navigator && win.navigator.userAgent } : {})
      : null;
    log('info', `开始：phase=${report.phase} runId=${report.runId}`);

    let readyOk = false;
    await step('runtime.ready', 'env', '等待 __NCE_APP__.ready', async () => {
      if (!app) throw new Error('window.__NCE_APP__ 不存在：App 运行时（boot.js）没有启动');
      if (!app.ready || typeof app.ready.then !== 'function') throw new Error('__NCE_APP__.ready 不是 Promise');
      await withTimeout(app.ready, timing.readyTimeoutMs, '__NCE_APP__.ready');
      readyOk = true;
      return { state: app.state, profileId: app.profileId, version: app.version };
    });
    report.app = app
      ? { present: true, state: app.state, profileId: app.profileId, version: app.version || null, error: app.error || null }
      : { present: false };

    // 等页面自己的启动请求跑完（它们在 ready 前排队），再开始自测请求，计时不互相干扰
    if (probe && win) {
      const deadline = Date.now() + timing.settleTimeoutMs;
      while (probe.pageInFlight > 0 && Date.now() < deadline) await delay(100);
    }
    const settledAt = clock();

    // ---- 2. 各阶段 ----
    const ctx = { report, step, skip, warn, api, get, post, bridge, win, app, timing, log, probe, readyOk, screenSeq: 0 };
    if (report.phase === 'screens') {
      await runScreens(ctx);
    } else if (report.phase === 'restore') {
      // 第一次加载点了恢复后页面会被原生重新加载，这次的 JS 上下文随之销毁，报告由重新加载后的那一次写；
      // 没被重新加载时 restore.ui 记 FAIL，照常往下写报告
      await runRestore(ctx);
    } else {
      await runRuntimeRoutes(ctx);
      await runStartupEndpoints(ctx);
      if (report.phase === 'write') await runWrite(ctx);
      else await runVerify(ctx);
    }

    // ---- 3. 页面错误、性能 ----
    if (probe) {
      report.page = {
        apiRequests: probe.pageApi.length,
        byStatus: probe.pageApi.reduce((acc, e) => {
          const key = e.status == null ? 'error' : String(e.status);
          acc[key] = (acc[key] || 0) + 1;
          return acc;
        }, {}),
        consoleErrorCount: probe.consoleErrorCount,
        consoleWarnCount: probe.consoleWarnCount,
        consoleErrors: probe.consoleErrors.slice(),
        jsErrors: probe.jsErrors.slice(0, 30),
      };
    }
    if (report.phase === 'write') {
      await step('page.consoleErrors', 'page', '页面 console.error 与未捕获异常', async () => {
        if (!probe) return skip('没有页面钩子（非浏览器环境）');
        const count = probe.consoleErrorCount + probe.jsErrors.length;
        const detail = { consoleError: probe.consoleErrorCount, jsErrors: probe.jsErrors.length, consoleWarn: probe.consoleWarnCount };
        if (count > 0) {
          const first = probe.consoleErrors.concat(probe.jsErrors).slice(0, 3).join(' | ');
          throw new Error(`共 ${count} 条：${first}`);
        }
        return detail;
      });
    }
    report.perf = collectPerf({ app, probe, win, selftestRequests, settledAt });
    if (report.phase === 'write') addPerfSteps(ctx, report.perf);

    // ---- 4. 报告 ----
    report.summary = summarize(report.steps);
    report.finishedAt = new Date().toISOString();
    report.durationMs = Date.now() - startedAt;
    try {
      // JSON 往返：去掉 undefined、NaN，原生 JSONSerialization 才收
      const payload = JSON.parse(JSON.stringify(report));
      const saved = await bridge.call('selftest.report', { phase: report.phase, result: payload }, 15000);
      log('info', `完成：${JSON.stringify(report.summary)}，报告 ${saved && saved.path}`);
    } catch (error) {
      log('error', '写自测报告失败：' + errorText(error));
      report.reportError = errorText(error);
    }
    return report;
  }

  // ---------------------------------------------------------------------------
  // 运行时状态（T5：__NCE_APP__._runtime.localApi.status()，诊断入口，不是稳定接口）
  // ---------------------------------------------------------------------------
  function runtimeStatus(app) {
    try {
      const localApi = app && app._runtime && app._runtime.localApi;
      return localApi && typeof localApi.status === 'function' ? localApi.status() : null;
    } catch (error) {
      return null;
    }
  }

  function commitStatus(app) {
    const st = runtimeStatus(app);
    if (!st) return null;
    return {
      state: st.state,
      pendingCommits: st.pendingCommits,
      pendingWrites: st.pendingWrites,
      retryScheduled: st.retryScheduled,
      committed: st.committed,
      commitsSuspended: st.commitsSuspended || null,
      lastCommitError: st.lastCommitError || null,
    };
  }

  async function runRuntimeRoutes(ctx) {
    await ctx.step('runtime.routes', 'env', 'routes/*.js 全部挂载', async () => {
      const st = runtimeStatus(ctx.app);
      if (!st) return ctx.skip('读不到 __NCE_APP__._runtime.localApi.status()（运行时没起来）');
      const failed = Array.isArray(st.failed) ? st.failed : [];
      assert(!failed.length, '路由加载失败：' + failed.map((f) => `${f.file}（${f.error}）`).join('；'));
      return { mounted: (st.mounted || []).length };
    });
  }

  /** 把元素滚到吸顶头部（.topbar）下面，截图时不被头部挡住 */
  async function scrollIntoViewBelowHeader(win, el) {
    if (!el || typeof el.getBoundingClientRect !== 'function' || typeof win.scrollTo !== 'function') return;
    const topbar = win.document.querySelector('.topbar');
    const offset = topbar ? topbar.getBoundingClientRect().height : 0;
    const y = el.getBoundingClientRect().top + (win.scrollY || 0) - offset - 8;
    win.scrollTo(0, Math.max(0, y));
    await delay(300);
  }

  /** 发截图信号并停留，供脚本截图；seq 在一次页面加载内递增 */
  async function signalScreen(ctx, name) {
    ctx.screenSeq += 1;
    const signal = { seq: ctx.screenSeq, name, at: Date.now() };
    await ctx.bridge.call('selftest.report', { phase: SCREEN_SIGNAL_PHASE, result: signal }, 10000);
    await delay(ctx.timing.screenDwellMs);
    return ctx.screenSeq;
  }

  // ---------------------------------------------------------------------------
  // 首页 17 个启动接口
  // ---------------------------------------------------------------------------
  async function runStartupEndpoints(ctx) {
    for (const path of STARTUP_ENDPOINTS) {
      await ctx.step('startup:' + path, 'startup', 'GET ' + path, async () => {
        const json = await ctx.get(path);
        return { keys: Object.keys(json).slice(0, 6) };
      });
    }
  }

  // ---------------------------------------------------------------------------
  // write 阶段：各模块主路径。每个模块把「verify 阶段要校验什么」记进 expect
  // ---------------------------------------------------------------------------
  async function runWrite(ctx) {
    const { step, get, post, report } = ctx;
    const expect = {};
    report.expect = expect;
    const shared = {};
    const runTag = report.runId;

    await step('module.practice', 'module', '刷题判分后查进度', async () => {
      const before = await get('/api/progress');
      const quiz = await get('/api/questions?book=1&limit=3&random=1');
      assert(quiz.questions && quiz.questions.length, '没有取到题目');
      shared.questionIds = quiz.questions.map((q) => q.id);
      const graded = await post('/api/grade', { answers: quiz.questions.map((q) => ({ id: q.id, response: 'selftest' })) });
      assert(graded.total === quiz.questions.length, `判分条数 ${graded.total} ≠ 题数 ${quiz.questions.length}`);
      const after = await get('/api/progress');
      assert(after.totalAttempts === before.totalAttempts + graded.total, `作答数没有增加：${before.totalAttempts} → ${after.totalAttempts}`);
      expect.practice = { totalAttempts: after.totalAttempts };
      return { graded: graded.total, totalAttempts: after.totalAttempts };
    });

    await step('module.exam', 'module', '阶段测验', async () => {
      const paper = await get('/api/exam/generate?book=1&count=3');
      assert(paper.questions && paper.questions.length, '没有组出试卷');
      const result = await post('/api/exam/submit', {
        answers: paper.questions.map((q) => ({ id: q.id, response: 'selftest' })),
        durationSec: 5,
        scope: { book: 1, selftest: runTag },
      });
      assert(result.total === paper.questions.length, '成绩单题数不对');
      const history = await get('/api/exam/history?limit=1');
      const latest = history.exams && history.exams[0];
      assert(latest && latest.scope && latest.scope.selftest === runTag, '历史里没有这次测验');
      expect.exam = { ts: latest.ts };
      return { total: result.total, accuracy: result.accuracy };
    });

    await step('module.transform', 'module', '句型转换判分', async () => {
      const list = await get('/api/transform/exercises?book=1&limit=1&random=1');
      const exercise = list.exercises && list.exercises[0];
      assert(exercise, '没有取到练习');
      const before = await get('/api/transform/stats');
      const graded = await post('/api/transform/grade', { id: exercise.id, step: 0, response: 'selftest' });
      assert(typeof graded.correct === 'boolean', '判分结果缺 correct');
      const after = await get('/api/transform/stats');
      assert(after.total === before.total + 1, `练习步数没有增加：${before.total} → ${after.total}`);
      expect.transform = { total: after.total };
      return { id: exercise.id, total: after.total };
    });

    await step('module.comprehension', 'module', '理解训练（读句选义）', async () => {
      const meta = await get('/api/comprehension/meta');
      assert(meta.books && meta.books.length, '没有可用的精读文章');
      const book = meta.books[0].book;
      const quiz = await get(`/api/comprehension/quiz?mode=read&book=${encodeURIComponent(book)}&count=2`);
      assert(quiz.quizId && quiz.questions && quiz.questions.length, '没有出题');
      const first = quiz.questions[0];
      const graded = await post('/api/comprehension/grade', {
        quizId: quiz.quizId,
        answers: [{ id: first.id, choice: first.options[0] }],
      });
      assert(graded.total === 1, '判分条数不对');
      return { book, lesson: quiz.lesson, correct: graded.correct };
    });

    await step('module.dialogue', 'module', '情景对话判分与完成', async () => {
      const list = await get('/api/dialogue/list');
      const summary = (list.dialogues || []).find((d) => d.practiceCount > 0);
      assert(summary, '没有可练习的对话');
      const dialogue = await get('/api/dialogue/' + encodeURIComponent(summary.id));
      const turn = (dialogue.turns || []).find((t) => t.practice);
      assert(turn, '对话里没有学习者台词');
      // 「朗读整段」用的完整台本（含学习者台词英文）
      const script = await get(`/api/dialogue/${encodeURIComponent(summary.id)}/script`);
      assert(script && Array.isArray(script.turns) && script.turns.length === dialogue.turns.length, '台本轮次和对话不一致');
      const before = await get('/api/dialogue/stats');
      const graded = await post('/api/dialogue/grade', {
        id: summary.id,
        turn: turn.index,
        response: 'selftest',
        clientId: `${runTag}-dlg-grade`,
      });
      assert(typeof graded.correct === 'boolean', '判分结果缺 correct');
      const done = await post('/api/dialogue/complete', {
        id: summary.id,
        correct: graded.correct ? 1 : 0,
        total: 1,
        clientId: `${runTag}-dlg-complete`,
      });
      assert(done.count >= 1, '完成记录没有累加');
      const after = await get('/api/dialogue/stats');
      assert(after.total === before.total + 1, `对话练习轮次没有增加：${before.total} → ${after.total}`);
      assert(after.completedMap && after.completedMap[summary.id], '完成记录里没有这篇对话');
      expect.dialogue = { id: summary.id, total: after.total, count: done.count };
      return { id: summary.id, total: after.total };
    });

    await step('module.review', 'module', '间隔复习：加入、到期、判分', async () => {
      const id = (shared.questionIds || [])[0];
      assert(id, '没有可加入复习的题目（刷题一步失败）');
      const added = await post('/api/srs/add', { ids: [id] });
      assert(added.total >= 1, '复习队列为空');
      const due = await get('/api/srs/due?limit=200');
      const found = (due.questions || []).some((q) => q.id === id);
      const graded = await post('/api/srs/grade', { id, response: 'selftest' });
      assert(typeof graded.correct === 'boolean' && graded.nextDueAt, '复习判分结果不完整');
      const stats = await get('/api/srs/stats');
      expect.review = { total: stats.total };
      return { id, dueListed: found, total: stats.total, nextDueAt: graded.nextDueAt };
    });

    await step('module.words', 'module', '背单词：评级与默写', async () => {
      const study = await get('/api/words/study?mode=all&book=1&limit=2');
      assert(study.words && study.words.length >= 2, '没有取到单词');
      const [rated, spelled] = study.words;
      const rate = await post('/api/words/rate', { word: rated.word, rating: 'known' });
      assert(rate.ok && rate.level >= 1, '评级没有生效');
      const spell = await post('/api/words/spell', { word: spelled.word, input: spelled.word });
      assert(spell.correct === true, '默写正确却判错');
      expect.words = { rated: rated.word, ratedLevel: rate.level, spelled: spelled.word, spelledLevel: spell.level };
      shared.word = rated;
      return expect.words;
    });

    await step('module.vocab', 'module', '生词本收藏', async () => {
      const word = shared.word || { word: 'selftest', cn: '自测' };
      const starred = await post('/api/vocab/star', { word: word.word, cn: word.cn, phon: word.phon, book: word.book, lesson: word.lesson });
      assert(starred.ok, '收藏失败');
      const stars = await get('/api/vocab/stars');
      assert((stars.words || []).some((w) => String(w.word).toLowerCase() === String(word.word).toLowerCase()), '收藏列表里没有');
      expect.vocab = { word: word.word };
      return { word: word.word, count: stars.count };
    });

    const vocabTests = [
      { key: 'listen', prefix: 'listen-vocab', useBook: true, label: '听力' },
      { key: 'read', prefix: 'read-vocab', useBook: true, label: '阅读' },
      { key: 'global', prefix: 'global-vocab', useBook: false, label: '总' },
    ];
    expect.vocabTests = {};
    for (const test of vocabTests) {
      await step('module.vocabtest.' + test.key, 'module', `${test.label}词汇量测试`, async () => {
        const bookQuery = test.useBook ? 'book=1&' : '';
        if (test.useBook) await get(`/api/${test.prefix}/books`);
        else await get(`/api/${test.prefix}/info`);
        const sample = await get(`/api/${test.prefix}/sample?${bookQuery}size=6`);
        const item = sample.items && sample.items[0];
        assert(item, '没有抽到题');
        const graded = await post(`/api/${test.prefix}/grade`, Object.assign({ word: item.word, chosen: item.options[0] }, test.useBook ? { book: '1' } : {}));
        assert(typeof graded.correct === 'boolean', '判分结果缺 correct');
        const finished = await post(
          `/api/${test.prefix}/finish`,
          Object.assign({ results: [{ word: item.word, band: item.band, correct: graded.correct }] }, test.useBook ? { book: '1' } : {})
        );
        assert(typeof finished.estimate === 'number', '没有给出估算');
        const history = await get(`/api/${test.prefix}/history?${bookQuery}`.replace(/[?&]$/, ''));
        const latest = history.tests && history.tests[0];
        assert(latest && latest.asked === 1, '历史里没有这次测试');
        expect.vocabTests[test.key] = { ts: latest.ts };
        return { estimate: finished.estimate, ts: latest.ts };
      });
    }

    await runWriteIelts(ctx, expect, runTag);

    await step('module.backup', 'module', '备份导出与概览', async () => {
      const exported = await get('/api/backup/export');
      assert(exported.app === 'nce' && exported.data && typeof exported.data === 'object', '导出内容格式不对');
      const info = await get('/api/backup/info');
      assert(info.progress && info.progress.exists, '概览里没有刷题记录');
      return { keys: Object.keys(exported.data).length, attempts: info.progress.attempts };
    });

    await step('module.lessonText', 'module', '课文原文保存', async () => {
      const current = await get('/api/lesson-text/1/1');
      const existing = current.text;
      // 已有原文就原样再存一遍（不改用户内容）；没有就存一段自测文本
      const en = existing && existing.en ? existing.en : `Selftest text ${runTag}.`;
      const cn = existing && existing.cn ? existing.cn : '自测文本。';
      const saved = await post('/api/lesson-text/1/1', { en, cn });
      assert(saved.ok && saved.saved, '保存失败');
      const again = await get('/api/lesson-text/1/1');
      assert(again.text && again.text.en === en, '读回的原文不一致');
      expect.lessonText = { book: 1, lesson: 1, enHash: fnv1a(en), enLength: en.length };
      return { reused: !!existing, length: en.length };
    });

    // 档案放在最后：中途失败时 finally 里切回原档案，后面的标记仍写进原档案
    await step('module.profile', 'module', '档案新建、切换、删除', async () => {
      const list = await get('/api/profile/list');
      const original = list.current;
      assert(original, '档案列表缺 current');
      let createdId = null;
      let failure = null;
      try {
        const created = await post('/api/profile/create', { name: `自测 ${runTag.slice(-5)}` });
        createdId = created.id || null;
        assert(createdId && createdId !== original, '新建档案没有返回新 id');
        const afterCreate = await get('/api/profile/list');
        assert(afterCreate.current === createdId, '新建档案后当前档案不是新档案');
      } catch (error) {
        failure = error;
      }
      // 不论上面成败都切回原档案、删掉临时档案，后面的写入（持久化标记）仍落在原档案
      const nowList = await get('/api/profile/list');
      if (nowList.current !== original) await post('/api/profile/switch', { id: original });
      if (createdId) await post('/api/profile/remove', { id: createdId });
      if (failure) throw failure;
      const finalList = await get('/api/profile/list');
      assert(finalList.current === original, `没有切回原档案：${finalList.current}`);
      assert(!(finalList.profiles || []).some((p) => p.id === createdId), '删除后档案仍在列表里');
      expect.profile = { current: original, removed: createdId };
      return expect.profile;
    });

    // ---- 持久化标记：最后一个写入。写请求返回即已落盘（local-api 先落盘再响应），随后发「写入完成」信号 ----
    let markerOk = false;
    let markerError = null;
    await step('marker.write', 'marker', '通过 /api/ui-state 写持久化标记', async () => {
      try {
        const ui = await get('/api/ui-state');
        const base = ui[MARKER_KEY] && typeof ui[MARKER_KEY] === 'object' && !Array.isArray(ui[MARKER_KEY]) ? ui[MARKER_KEY] : {};
        const marker = { runId: runTag, at: Date.now(), expect };
        await post('/api/ui-state', { [MARKER_KEY]: Object.assign({}, base, { [MARKER_FIELD]: marker }) });
        const back = await get('/api/ui-state');
        const read = back[MARKER_KEY] && back[MARKER_KEY][MARKER_FIELD];
        assert(read && read.runId === runTag, '读回的标记不一致');
        markerOk = true;
        report.marker = { runId: runTag, at: marker.at, ok: true };
        return { runId: runTag };
      } catch (error) {
        markerError = errorText(error);
        report.marker = { runId: runTag, ok: false, error: markerError };
        throw error;
      }
    });
    await step('marker.signal', 'marker', '发写入完成信号（供脚本 kill -9）', async () => {
      const signal = { runId: runTag, ok: markerOk, at: Date.now(), error: markerError };
      ctx.log('info', `WRITE_COMMITTED runId=${runTag} ok=${markerOk}`);
      await ctx.bridge.call('selftest.report', { phase: SIGNAL_PHASE, result: signal }, 10000);
      return { ok: markerOk };
    });

    await step('runtime.commits', 'runtime', '落盘队列已清空', async () => {
      const st = commitStatus(ctx.app);
      if (!st) return ctx.skip('读不到 __NCE_APP__._runtime.localApi.status()（运行时没起来）');
      assert(!st.lastCommitError, `有落盘错误：${JSON.stringify(st.lastCommitError)}`);
      assert(!st.pendingWrites && !st.pendingCommits, `还有没落盘的改动：${JSON.stringify(st)}`);
      assert(!st.commitsSuspended, `提交被暂停：${st.commitsSuspended}`);
      return { committed: st.committed };
    });

    await runAppPanelCheck(ctx);
    await runMedia(ctx);
  }

  async function runWriteIelts(ctx, expect, runTag) {
    const { step, get, post } = ctx;
    const ielts = {};
    expect.ielts = ielts;
    const today = todayKey(Date.now());

    await step('module.ielts.profile', 'ielts', '雅思档案', async () => {
      const current = await get('/api/ielts/profile');
      const profile = current.profile || {};
      // 已开启就提交一个不改变内容的补丁；未开启（模拟器首装）就按默认值开启，后面的计划接口才有数据
      const patch = profile.active
        ? { examType: profile.examType || 'A' }
        : { active: true, examType: profile.examType || 'A', examDate: addDaysKey(Date.now(), 120), target: { overall: 7 } };
      const saved = await post('/api/ielts/profile', patch);
      assert(saved.ok && saved.profile && saved.profile.active === (profile.active || patch.active === true), '档案没有保存');
      const plan = await get('/api/ielts/plan');
      ielts.active = true;
      return { activated: !profile.active, examDate: saved.profile.examDate, week: plan && plan.currentWeek };
    });

    await step('module.ielts.writing', 'ielts', '雅思写作提交', async () => {
      const list = await get('/api/ielts/writing?task=2');
      const prompt = list.items && list.items[0];
      assert(prompt, '没有写作题目');
      await get('/api/ielts/writing/' + encodeURIComponent(prompt.id));
      const result = await post('/api/ielts/writing/submit', {
        promptId: prompt.id,
        text: `Selftest essay ${runTag}. This is a short automated submission used to check that records persist.`,
        durationSec: 60,
        selfScores: { TR: 6, CC: 6, LR: 6, GRA: 6 },
      });
      assert(result.ok && result.entry && result.entry.id, '提交结果缺 entry');
      ielts.writingId = result.entry.id;
      return { id: result.entry.id, band: result.band };
    });

    await step('module.ielts.speaking', 'ielts', '雅思口语自评', async () => {
      const list = await get('/api/ielts/speaking?part=1');
      const item = list.items && list.items[0];
      assert(item, '没有口语题目');
      const result = await post('/api/ielts/speaking/submit', {
        itemId: item.id,
        part: 1,
        durationSec: 30,
        selfScores: { FC: 6, LR: 6, GRA: 6, P: 6 },
        notes: 'selftest',
        clientId: `${runTag}-speaking`,
      });
      assert(result.ok && result.entry && result.entry.id, '提交结果缺 entry');
      ielts.speakingId = result.entry.id;
      return { id: result.entry.id };
    });

    await step('module.ielts.listening', 'ielts', '雅思听力交卷', async () => {
      const list = await get('/api/ielts/listening');
      const summary = list.items && list.items[0];
      assert(summary, '没有听力题组');
      const section = await get('/api/ielts/listening/' + encodeURIComponent(summary.id));
      const group = (section.groups || []).find((g) => g.questions && g.questions.length);
      assert(group, '题组里没有题目');
      const result = await post(`/api/ielts/listening/${encodeURIComponent(summary.id)}/submit`, {
        answers: { [String(group.questions[0].no)]: 'selftest' },
        durationSec: 30,
        mode: 'practice',
      });
      assert(result.ok && result.entry && result.entry.id, '交卷结果缺 entry');
      ielts.listeningId = result.entry.id;
      return { id: result.entry.id, raw: result.raw };
    });

    await step('module.ielts.reading', 'ielts', '雅思阅读交卷', async () => {
      const list = await get('/api/ielts/reading');
      const summary = list.items && list.items[0];
      assert(summary, '没有阅读文章');
      const passage = await get('/api/ielts/reading/' + encodeURIComponent(summary.id));
      const group = (passage.groups || []).find((g) => g.questions && g.questions.length);
      assert(group, '文章里没有题目');
      const result = await post(`/api/ielts/reading/${encodeURIComponent(summary.id)}/submit`, {
        answers: { [group.questions[0].id]: 'TRUE' },
        durationSec: 30,
        mode: 'practice',
      });
      assert(result.ok && result.record && result.record.id, '交卷结果缺 record');
      ielts.readingId = result.record.id;
      return { id: result.record.id, raw: result.raw };
    });

    await step('module.ielts.mock', 'ielts', '雅思模考：组卷、开始一节、放弃', async () => {
      const started = await post('/api/ielts/mock/start', { replaceActive: true });
      const mock = started.mock;
      assert(mock && mock.id, '组卷结果缺 mock.id');
      await get('/api/ielts/mock/' + encodeURIComponent(mock.id));
      await post(`/api/ielts/mock/${encodeURIComponent(mock.id)}/section`, { section: 'listening', action: 'begin' });
      await post(`/api/ielts/mock/${encodeURIComponent(mock.id)}/finish`, { abandon: true });
      const list = await get('/api/ielts/mocks?limit=5');
      assert((list.items || []).some((m) => m.id === mock.id), '历史列表里没有这套模考');
      ielts.mockId = mock.id;
      return { id: mock.id };
    });

    await step('module.ielts.knowledge', 'ielts', '雅思知识库标记已读', async () => {
      const list = await get('/api/ielts/knowledge');
      const article = list.items && list.items[0];
      assert(article, '知识库为空');
      await get('/api/ielts/knowledge/' + encodeURIComponent(article.id));
      const result = await post(`/api/ielts/knowledge/${encodeURIComponent(article.id)}/progress`, { read: true });
      assert(result.ok && result.progress && result.progress.readAt, '已读没有保存');
      ielts.knowledgeId = article.id;
      return { id: article.id };
    });

    await step('module.ielts.external', 'ielts', '雅思外部成绩录入与删除', async () => {
      const keep = await post('/api/ielts/external-tests', { date: today, title: `selftest ${runTag}`, listening: { band: 6.5 } });
      const drop = await post('/api/ielts/external-tests', { date: today, title: `selftest-del ${runTag}`, reading: { band: 6 } });
      assert(keep.ok && keep.item && keep.item.id && drop.ok && drop.item && drop.item.id, '录入结果缺 item.id');
      await ctx.api('DELETE', '/api/ielts/external-tests/' + encodeURIComponent(drop.item.id));
      const list = await get('/api/ielts/external-tests');
      const ids = (list.items || []).map((i) => i.id);
      assert(ids.indexOf(keep.item.id) >= 0 && ids.indexOf(drop.item.id) < 0, '录入或删除没有生效');
      ielts.externalKeep = keep.item.id;
      ielts.externalDeleted = drop.item.id;
      return { kept: keep.item.id, deleted: drop.item.id };
    });

    await step('module.ielts.overview', 'ielts', '雅思弱项、总览、AI 状态', async () => {
      const weakness = await get('/api/ielts/weakness?days=60');
      const summary = await get('/api/ielts/summary');
      const ai = await get('/api/ielts/ai/status');
      return { weakest: weakness.weakest ? true : false, overall: summary.estimate && summary.estimate.overall, aiEnabled: !!ai.enabled };
    });
  }

  // ---------------------------------------------------------------------------
  // verify 阶段：读标记，逐项校验 write 阶段写入的数据
  // ---------------------------------------------------------------------------
  async function runVerify(ctx) {
    const { step, get, report } = ctx;
    let marker = null;
    await step('marker.read', 'marker', '读持久化标记', async () => {
      const ui = await get('/api/ui-state');
      marker = ui[MARKER_KEY] && ui[MARKER_KEY][MARKER_FIELD];
      assert(marker && marker.runId && marker.expect, '/api/ui-state 里没有自测标记（write 阶段的写入没有保存下来）');
      report.marker = { found: true, runId: marker.runId, at: marker.at };
      return { runId: marker.runId, ageMs: Date.now() - marker.at };
    });
    if (!report.marker) report.marker = { found: false };
    const expect = (marker && marker.expect) || {};
    report.expect = marker ? expect : null;

    // 每项校验单独成步；标记读不到时全部记 fail（原因写清楚），不跳过，免得汇总里看起来像通过
    const check = (id, name, key, fn) =>
      step('persist.' + id, 'persist', name, async () => {
        if (!marker) throw new Error('没有标记，无法校验');
        const value = key.split('.').reduce((obj, k) => (obj ? obj[k] : undefined), expect);
        if (value === undefined) throw new Error(`标记里没有 ${key}（write 阶段这一步失败了）`);
        return fn(value);
      });

    await check('practice', '刷题记录', 'practice', async (e) => {
      const p = await get('/api/progress');
      assert(p.totalAttempts >= e.totalAttempts, `作答数 ${p.totalAttempts} < 写入时的 ${e.totalAttempts}`);
      return { totalAttempts: p.totalAttempts };
    });
    await check('exam', '测验历史', 'exam', async (e) => {
      const h = await get('/api/exam/history?limit=1000');
      assert((h.exams || []).some((x) => x.ts === e.ts), '找不到写入时的那次测验');
      return { count: h.count };
    });
    await check('transform', '句型转换记录', 'transform', async (e) => {
      const s = await get('/api/transform/stats');
      assert(s.total >= e.total, `练习步数 ${s.total} < 写入时的 ${e.total}`);
      return { total: s.total };
    });
    await check('dialogue', '对话练习与完成', 'dialogue', async (e) => {
      const s = await get('/api/dialogue/stats');
      assert(s.total >= e.total, `对话轮次 ${s.total} < 写入时的 ${e.total}`);
      const done = s.completedMap && s.completedMap[e.id];
      assert(done && done.count >= e.count, '完成记录不见了');
      return { total: s.total };
    });
    await check('review', '复习队列', 'review', async (e) => {
      const s = await get('/api/srs/stats');
      assert(s.total >= e.total, `复习条目 ${s.total} < 写入时的 ${e.total}`);
      return { total: s.total };
    });
    await check('words', '单词评级与默写', 'words', async (e) => {
      for (const [word, level] of [
        [e.rated, e.ratedLevel],
        [e.spelled, e.spelledLevel],
      ]) {
        const list = await get('/api/words/list?scope=all&q=' + encodeURIComponent(word));
        const hit = (list.words || []).find((w) => String(w.word).toLowerCase() === String(word).toLowerCase());
        assert(hit, `单词 ${word} 查不到`);
        assert(hit.level >= Math.min(level, 1), `单词 ${word} 的掌握度丢了（${hit.level}）`);
      }
      return { rated: e.rated, spelled: e.spelled };
    });
    await check('vocab', '生词本收藏', 'vocab', async (e) => {
      const s = await get('/api/vocab/stars');
      assert((s.words || []).some((w) => String(w.word).toLowerCase() === String(e.word).toLowerCase()), `收藏的 ${e.word} 不见了`);
      return { count: s.count };
    });
    for (const [key, prefix, bookQuery, label] of [
      ['listen', 'listen-vocab', '?book=1', '听力'],
      ['read', 'read-vocab', '?book=1', '阅读'],
      ['global', 'global-vocab', '', '总'],
    ]) {
      await check('vocabtest.' + key, `${label}词汇量测试历史`, 'vocabTests.' + key, async (e) => {
        const h = await get(`/api/${prefix}/history${bookQuery}`);
        assert((h.tests || []).some((t) => t.ts === e.ts), '找不到写入时的那次测试');
        return { count: h.count };
      });
    }
    await check('ielts.profile', '雅思档案已开启', 'ielts.active', async () => {
      const p = await get('/api/ielts/profile');
      assert(p.profile && p.profile.active === true, '雅思档案没有保持开启');
      return { examDate: p.profile.examDate };
    });
    for (const [id, type, key, label] of [
      ['writing', 'writing', 'ielts.writingId', '写作'],
      ['speaking', 'speaking', 'ielts.speakingId', '口语'],
      ['listening', 'listening', 'ielts.listeningId', '听力'],
      ['reading', 'reading', 'ielts.readingId', '阅读'],
    ]) {
      await check('ielts.' + id, `雅思${label}记录`, key, async (recordId) => {
        const h = await get(`/api/ielts/history?type=${type}&limit=200`);
        assert((h.items || []).some((i) => i.id === recordId), `找不到记录 ${recordId}`);
        return { total: h.total };
      });
    }
    await check('ielts.mock', '雅思模考记录', 'ielts.mockId', async (mockId) => {
      const m = await get('/api/ielts/mock/' + encodeURIComponent(mockId));
      assert(m && (m.id === mockId || (m.mock && m.mock.id === mockId)), '模考记录不见了');
      return { id: mockId };
    });
    await check('ielts.knowledge', '雅思知识库已读', 'ielts.knowledgeId', async (articleId) => {
      const a = await get('/api/ielts/knowledge/' + encodeURIComponent(articleId));
      assert(a.progress && a.progress.readAt, '已读标记不见了');
      return { id: articleId };
    });
    await check('ielts.external', '雅思外部成绩', 'ielts.externalKeep', async (keepId) => {
      const list = await get('/api/ielts/external-tests');
      const ids = (list.items || []).map((i) => i.id);
      assert(ids.indexOf(keepId) >= 0, '录入的成绩不见了');
      assert(ids.indexOf(expect.ielts.externalDeleted) < 0, '已删除的成绩又出现了');
      return { total: list.total };
    });
    await check('lessonText', '课文原文', 'lessonText', async (e) => {
      const t = await get(`/api/lesson-text/${e.book}/${e.lesson}`);
      assert(t.text && fnv1a(t.text.en) === e.enHash && t.text.en.length === e.enLength, '课文原文和写入时不一致');
      return { length: t.text.en.length };
    });
    await check('profile', '档案状态', 'profile', async (e) => {
      const list = await get('/api/profile/list');
      assert(list.current === e.current, `当前档案 ${list.current} ≠ 写入时的 ${e.current}`);
      assert(!(list.profiles || []).some((p) => p.id === e.removed), '已删除的临时档案又出现了');
      return { current: list.current };
    });
  }

  // ---------------------------------------------------------------------------
  // App 信息页：核对注册时机与渲染（app-panel.js）
  // ---------------------------------------------------------------------------
  async function runAppPanelCheck(ctx) {
    const { step, skip, win, app } = ctx;
    await step('ui.appPanel', 'ui', 'App 信息页注册与渲染', async () => {
      if (!win || !win.document) return skip('没有页面（非浏览器环境）');
      if (!app) return skip('没有 __NCE_APP__，信息页按约定不注册（运行时未启动）');
      const doc = win.document;
      const tab = doc.querySelector('.tab[data-tab="appinfo"]');
      assert(tab, '找不到「App 信息」标签：registerFeature 没有生效');
      const group = tab.closest('.tab-group');
      assert(group && group.getAttribute('data-group') === 'mine', '「App 信息」不在「我的」组');
      tab.click();
      const panel = doc.getElementById('feat-appinfo');
      assert(panel && !panel.classList.contains('hidden'), '点标签后信息页没有显示');
      const deadline = Date.now() + 8000;
      let sections = [];
      while (Date.now() < deadline) {
        sections = Array.prototype.slice.call(panel.querySelectorAll('[data-ap-section]'));
        const loading = sections.filter((s) => s.getAttribute('data-ap-state') === 'loading');
        if (sections.length && !loading.length) break;
        await delay(200);
      }
      const states = {};
      sections.forEach((s) => {
        states[s.getAttribute('data-ap-section')] = s.getAttribute('data-ap-state');
      });
      if (win.NCE && typeof win.NCE.gotoTab === 'function') win.NCE.gotoTab('home');
      assert(sections.length >= 8, `信息页只渲染了 ${sections.length} 个分区`);
      const stillLoading = Object.keys(states).filter((k) => states[k] === 'loading');
      assert(!stillLoading.length, '分区一直在加载：' + stillLoading.join('、'));
      // app-panel.js 记下的注册时机（DOMContentLoaded / load / immediate）
      const install = win.__NCE_APP_PANEL__ || {};
      return { registeredAt: install.when || null, sections: states };
    });
  }

  // ---------------------------------------------------------------------------
  // 媒体：原声播放并拖到 20 s、真人发音连播、TTS
  // ---------------------------------------------------------------------------
  function once(target, eventName, timeoutMs) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        target.removeEventListener(eventName, onEvent);
        target.removeEventListener('error', onError);
      };
      const onEvent = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        const mediaError = target.error;
        reject(new Error(`等待 ${eventName} 时出错${mediaError ? '（code ' + mediaError.code + '）' : ''}`));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`等待 ${eventName} 超时（${timeoutMs} ms）`));
      }, timeoutMs);
      target.addEventListener(eventName, onEvent);
      target.addEventListener('error', onError);
    });
  }

  async function runMedia(ctx) {
    const { step, skip, warn, win } = ctx;
    const doc = win && win.document;

    await step('media.official', 'media', '原声播放并拖到 20 s', async () => {
      if (!doc) return skip('没有页面（非浏览器环境）');
      const audio = doc.createElement('audio');
      audio.preload = 'auto';
      audio.muted = true; // 自动化时不出声
      audio.src = '/audio/nce/b1-l001.mp3';
      doc.body.appendChild(audio);
      try {
        await once(audio, 'loadedmetadata', 10000);
        const duration = audio.duration;
        await audio.play();
        await delay(1200);
        const afterPlay = audio.currentTime;
        audio.currentTime = 20;
        await once(audio, 'seeked', 10000);
        const afterSeek = audio.currentTime;
        await delay(1200);
        const afterSeekPlaying = audio.currentTime;
        const detail = { duration: round(duration), afterPlay: round(afterPlay), afterSeek: round(afterSeek), afterSeekPlaying: round(afterSeekPlaying) };
        assert(afterPlay > 0.3, `播放后没有前进：${afterPlay}`);
        assert(afterSeek >= 19.5 && afterSeekPlaying > afterSeek + 0.3, `拖到 20 s 后没有继续播放：${JSON.stringify(detail)}`);
        return detail;
      } finally {
        audio.pause();
        audio.remove();
      }
    });

    await step('media.pronunc', 'media', '真人发音连播', async () => {
      if (!doc) return skip('没有页面（非浏览器环境）');
      const response = await win.fetch('/audio/pronunc-index.json');
      assert(response.ok, `读发音索引失败：HTTP ${response.status}`);
      const index = await response.json();
      const files = Object.keys(index)
        .filter((k) => k.charAt(0) !== '_' && index[k] && index[k].file)
        .slice(0, 3)
        .map((k) => index[k].file);
      assert(files.length === 3, '发音索引里不足 3 条');
      const audio = doc.createElement('audio');
      audio.muted = true;
      doc.body.appendChild(audio);
      const played = [];
      try {
        for (const file of files) {
          audio.src = file;
          const ended = once(audio, 'ended', 8000);
          await audio.play();
          await ended;
          played.push(file);
        }
      } finally {
        audio.pause();
        audio.remove();
      }
      return { played };
    });

    await step('media.tts', 'media', 'getVoices 计数并朗读一句', async () => {
      const synth = win && win.speechSynthesis;
      if (!synth) return skip('没有 speechSynthesis（非浏览器环境）');
      let voices = synth.getVoices();
      if (!voices.length) {
        await Promise.race([once(synth, 'voiceschanged', 3000).catch(() => {}), delay(3000)]);
        voices = synth.getVoices();
      }
      const english = voices.filter((v) => /^en[-_]/i.test(v.lang));
      const detail = { voices: voices.length, english: english.length, local: voices.filter((v) => v.localService).length };
      assert(voices.length > 0, 'getVoices() 为空');
      const utterance = new win.SpeechSynthesisUtterance('This is a self test.');
      utterance.lang = 'en-US';
      utterance.volume = 0; // 自动化时不出声
      if (english[0]) utterance.voice = english[0];
      const finished = new Promise((resolve, reject) => {
        utterance.onstart = () => {
          detail.started = true;
        };
        utterance.onend = () => resolve();
        utterance.onerror = (event) => reject(new Error('朗读出错：' + ((event && event.error) || 'unknown')));
      });
      synth.cancel();
      synth.speak(utterance);
      try {
        await withTimeout(finished, 10000, '朗读');
      } catch (error) {
        synth.cancel();
        if (detail.started) return warn('开始朗读了，但 10 s 内没有收到 end', detail);
        throw error;
      }
      detail.ended = true;
      return detail;
    });
  }

  // ---------------------------------------------------------------------------
  // 性能：启动耗时与接口 P95
  // ---------------------------------------------------------------------------
  function collectPerf({ app, probe, win, selftestRequests, settledAt }) {
    const metrics = (app && app.metrics) || null;
    const startup = {
      basis: '毫秒，从页面导航开始（performance.now 的零点）计，不含原生启动和 WebView 创建',
      bootStartMs: null,
      packLoadedMs: null,
      overlayLoadedMs: null,
      runtimeReadyMs: null,
      bootToReadyMs: null,
      firstDataMs: null,
      domContentLoadedMs: null,
      loadEventMs: null,
    };
    if (metrics) {
      startup.bootStartMs = round(metrics.bootStart);
      startup.packLoadedMs = round(metrics.packLoaded);
      startup.overlayLoadedMs = round(metrics.overlayLoaded);
      startup.runtimeReadyMs = round(metrics.ready);
      startup.bootToReadyMs = typeof metrics.ready === 'number' && typeof metrics.bootStart === 'number' ? round(metrics.ready - metrics.bootStart) : null;
    }
    // 首页出数据：页面在自测开始前发出的 /api 请求（主要是排队等 ready 的启动请求）全部返回的时刻
    if (probe) {
      const startupRequests = probe.pageApi.filter((e) => e.start <= settledAt && e.end != null);
      if (startupRequests.length) startup.firstDataMs = round(Math.max.apply(null, startupRequests.map((e) => e.end)));
    }
    if (win && win.performance && typeof win.performance.getEntriesByType === 'function') {
      const nav = win.performance.getEntriesByType('navigation')[0];
      if (nav) {
        startup.domContentLoadedMs = round(nav.domContentLoadedEventEnd);
        startup.loadEventMs = round(nav.loadEventEnd);
      }
    }
    const runtimeRequests = metrics && Array.isArray(metrics.requests) ? metrics.requests : null;
    const api = runtimeRequests && runtimeRequests.length
      ? Object.assign({ source: 'runtime（__NCE_APP__.metrics.requests，local-api 内部计时）' }, requestStats(runtimeRequests))
      : Object.assign({ source: 'selftest（自测端到端计时，含 fetch 拦截与排队）' }, requestStats(selftestRequests));
    return {
      startup,
      api,
      selftestApi: requestStats(selftestRequests),
      commits: commitStatus(app) || (metrics ? { pendingCommits: metrics.pendingCommits, lastCommitError: metrics.lastCommitError || null } : null),
      targets: TARGETS,
    };
  }

  function addPerfSteps(ctx, perf) {
    const { report } = ctx;
    const add = (id, name, value, target, missingReason) => {
      const entry = { id, group: 'perf', name, status: 'pass', ms: null, detail: { value, target } };
      if (value == null) {
        entry.status = 'skip';
        entry.error = missingReason;
      } else if (value > target) {
        entry.status = 'warn';
        entry.error = `${value} ms 超出目标 ${target} ms（目标值待真机验证，不计失败）`;
      }
      report.steps.push(entry);
    };
    add('perf.runtimeReady', 'runtime 就绪耗时', perf.startup.runtimeReadyMs, TARGETS.runtimeReadyMs, '没有 __NCE_APP__.metrics.ready');
    add('perf.firstData', '首页出数据耗时', perf.startup.firstDataMs, TARGETS.firstDataMs, '没有观察到页面的启动请求');
    add('perf.apiP95', '接口 P95', perf.api.p95, TARGETS.apiP95Ms, '没有接口计时');
  }

  // ---------------------------------------------------------------------------
  // screens 阶段：切页并发截图信号
  // ---------------------------------------------------------------------------
  async function runScreens(ctx) {
    const { step, skip, win, report } = ctx;
    const shots = [];
    report.screens = shots;
    const doc = win && win.document;
    const visible = (id) => {
      const el = doc && doc.getElementById(id);
      return !!(el && !el.classList.contains('hidden'));
    };
    const screens = [
      { name: 'home', label: '首页', panel: 'homePanel', go: (NCE) => NCE.gotoTab('home') },
      { name: 'lesson', label: '课文', panel: 'lessonsPanel', focus: 'lessonDetailWrap', go: (NCE) => NCE.goToLesson(1, 1) },
      { name: 'dialogue', label: '对话', panel: 'feat-dialogue', go: (NCE) => NCE.gotoTab('dialogue') },
      { name: 'ielts', label: '雅思', panel: 'feat-ielts', go: (NCE) => NCE.gotoTab('ielts') },
      { name: 'appinfo', label: 'App 信息', panel: 'feat-appinfo', optional: true, go: (NCE) => NCE.gotoTab('appinfo') },
    ];
    for (const screen of screens) {
      await step('screen.' + screen.name, 'screen', `切到${screen.label}并截图`, async () => {
        if (!doc) return skip('没有页面（非浏览器环境）');
        const NCE = win.NCE;
        assert(NCE && typeof NCE.gotoTab === 'function', 'window.NCE 不可用');
        if (screen.optional && !doc.querySelector('.tab[data-tab="' + screen.name + '"]')) {
          return skip('没有这个标签（运行时未启动时信息页不注册）');
        }
        let navError = null;
        try {
          await withTimeout(Promise.resolve(screen.go(NCE)), 8000, '切页');
        } catch (error) {
          navError = errorText(error); // 接口不可用时页面会走自己的失败分支，照样截图
        }
        await delay(1500); // 等渲染和动画
        const shown = visible(screen.panel);
        // 首页以外的面板在标签导航下面，滚到可视区再截图（课文页直接对准正文）
        if (shown && screen.name !== 'home') {
          const target = (screen.focus && doc.getElementById(screen.focus)) || doc.getElementById(screen.panel);
          await scrollIntoViewBelowHeader(win, target);
        }
        const seq = await signalScreen(ctx, screen.name); // 发信号并停留，留给脚本截图
        shots.push({ seq, name: screen.name, shown, navError });
        assert(shown, `${screen.label}面板没有显示${navError ? '：' + navError : ''}`);
        return { seq, navError };
      });
    }
  }

  // ---------------------------------------------------------------------------
  // restore 阶段：在 App 信息页完成一次「恢复到快照」
  // ---------------------------------------------------------------------------
  function readRestoreState(storage) {
    try {
      return storage ? JSON.parse(storage.getItem(RESTORE_STATE_KEY) || 'null') : null;
    } catch (error) {
      return null;
    }
  }

  async function writeRestoreMarker(ctx, value, runId) {
    const ui = await ctx.get('/api/ui-state');
    const base = ui[MARKER_KEY] && typeof ui[MARKER_KEY] === 'object' && !Array.isArray(ui[MARKER_KEY]) ? ui[MARKER_KEY] : {};
    const next = Object.assign({}, base);
    if (value === null) delete next[RESTORE_FIELD];
    else next[RESTORE_FIELD] = { runId, value };
    await ctx.post('/api/ui-state', { [MARKER_KEY]: next });
  }

  async function readRestoreMarker(ctx) {
    const ui = await ctx.get('/api/ui-state');
    return (ui[MARKER_KEY] && ui[MARKER_KEY][RESTORE_FIELD]) || null;
  }

  async function runRestore(ctx) {
    const { step, skip, win, report } = ctx;
    const storage = win && win.sessionStorage;
    const state = readRestoreState(storage);
    if (!win || !win.document || !storage) {
      await step('restore.env', 'restore', '页面环境', async () => skip('没有页面或 sessionStorage（非浏览器环境）'));
      return;
    }
    if (state && state.stage === 'restoring') {
      storage.removeItem(RESTORE_STATE_KEY);
      report.runId = state.runId; // 两次加载算同一次自测
      await finishRestore(ctx, state);
      return;
    }
    await startRestore(ctx, storage);
  }

  async function startRestore(ctx, storage) {
    const { step, win, report, bridge } = ctx;
    const doc = win.document;
    const runId = report.runId;
    let snapshotId = null;
    const prepared = await step('restore.prepare', 'restore', '写标记 before → 做快照 → 写标记 after', async () => {
      await writeRestoreMarker(ctx, 'before', runId);
      const snapshot = await bridge.call('fs.snapshot', { reason: 'manual' }, 125000); // 原生 fs.* 看门狗 120 s
      assert(snapshot && snapshot.id, 'fs.snapshot 没有返回 id');
      snapshotId = snapshot.id;
      await writeRestoreMarker(ctx, 'after', runId);
      const marker = await readRestoreMarker(ctx);
      assert(marker && marker.value === 'after' && marker.runId === runId, '标记没有写成 after');
      return { snapshotId };
    });
    if (prepared.status !== 'pass') return;

    await step('restore.ui', 'restore', 'App 信息页点「恢复到此快照」', async () => {
      const tab = doc.querySelector('.tab[data-tab="appinfo"]');
      assert(tab, '找不到「App 信息」标签');
      tab.click();
      const selector = `[data-ap-snapshot="${String(snapshotId).replace(/["\\]/g, '')}"]`;
      const deadline = Date.now() + 8000;
      let button = null;
      while (!button && Date.now() < deadline) {
        button = doc.querySelector('#feat-appinfo ' + selector);
        if (!button) await delay(200);
      }
      assert(button, `快照列表里没有 ${snapshotId}`);
      const state = { stage: 'restoring', runId, snapshotId, startedAt: Date.now(), confirmText: null };
      storage.setItem(RESTORE_STATE_KEY, JSON.stringify(state));
      // 系统确认框没法自动点：自测代答「确定」，并把文案记下来，重新加载后校验确实弹过确认
      const originalConfirm = win.confirm;
      win.confirm = function (text) {
        state.confirmText = String(text);
        storage.setItem(RESTORE_STATE_KEY, JSON.stringify(state));
        return true;
      };
      try {
        button.click();
      } finally {
        win.confirm = originalConfirm;
      }
      assert(state.confirmText, '点「恢复到此快照」没有弹确认框');
      // 原生恢复后会 reload WebView；正常情况下下面的等待会被页面重新加载打断
      await delay(ctx.timing.restoreReloadTimeoutMs);
      storage.removeItem(RESTORE_STATE_KEY);
      const message = doc.querySelector('#feat-appinfo [data-ap-role="restore-msg"]');
      throw new Error(`${ctx.timing.restoreReloadTimeoutMs / 1000} s 内页面没有被重新加载；信息页提示：${message ? message.textContent : '（无）'}`);
    });
  }

  async function finishRestore(ctx, state) {
    const { step, win, app, bridge, report } = ctx;
    report.restore = { snapshotId: state.snapshotId, reloadedAfterMs: Date.now() - state.startedAt };
    await step('restore.reloaded', 'restore', '恢复后页面被重新加载', async () => ({ afterMs: Date.now() - state.startedAt }));
    await step('restore.confirm', 'restore', '恢复前弹了确认框', async () => {
      assert(state.confirmText && /恢复/.test(state.confirmText), '没有记录到确认框');
      return { text: clip(state.confirmText, 120) };
    });
    await step('restore.data', 'restore', '数据回到快照时的状态', async () => {
      const marker = await readRestoreMarker(ctx);
      assert(marker && marker.runId === state.runId, `标记不是这次自测写的：${JSON.stringify(marker)}`);
      assert(marker.value === 'before', `标记是 ${marker.value}，应回到 before`);
      return marker;
    });
    await step('restore.preRestore', 'restore', '恢复前自动做了 pre-restore 快照', async () => {
      const list = await bridge.call('fs.snapshots.list', {}, 30000);
      const items = (list && list.items) || [];
      const pre = items.filter((i) => i.kind === 'pre-restore' && Number(new Date(i.createdAt)) >= state.startedAt - 5000);
      assert(pre.length, '没有新的 pre-restore 快照');
      return { preRestore: pre.map((i) => i.id), total: items.length };
    });
    await step('restore.commits', 'restore', '重新加载后写入照常落盘', async () => {
      await writeRestoreMarker(ctx, null, state.runId); // 清掉恢复标记，顺便验证提交没被暂停
      const st = commitStatus(app);
      if (st) {
        assert(!st.commitsSuspended && !st.pendingWrites && !st.lastCommitError, `落盘状态异常：${JSON.stringify(st)}`);
      }
      const marker = await readRestoreMarker(ctx);
      assert(!marker, '恢复标记没有清掉');
      return st ? { committed: st.committed } : { status: '读不到 localApi.status()' };
    });
    await step('restore.screen', 'restore', '恢复后的 App 信息页截图', async () => {
      const NCE = win.NCE;
      assert(NCE && typeof NCE.gotoTab === 'function', 'window.NCE 不可用');
      NCE.gotoTab('appinfo');
      await delay(1500);
      await scrollIntoViewBelowHeader(win, win.document.querySelector('#feat-appinfo [data-ap-section="snapshots"]'));
      return { seq: await signalScreen(ctx, 'appinfo-restored') };
    });
  }

  // ---------------------------------------------------------------------------
  // 浏览器里自动启动：document start 装钩子，load 之后再跑
  // ---------------------------------------------------------------------------
  function autoStart(win) {
    if (win.__NCE_SELFTEST__) return win.__NCE_SELFTEST__;
    const probe = installEarlyHooks(win);
    const state = { probe, report: null, promise: null };
    win.__NCE_SELFTEST__ = state;
    const start = () => {
      // load 之后再等一拍，让 app.js 的 init 和各 feat 的注册先跑完
      setTimeout(() => {
        state.promise = run({ win, probe }).then(
          (report) => {
            state.report = report;
            return report;
          },
          (error) => {
            const bridge = createBridgeCaller(win, win.__NCE_APP__);
            bridge.post('log', { level: 'error', msg: '[selftest] 自测异常终止：' + errorText(error) });
            throw error;
          }
        );
      }, 300);
    };
    if (win.document.readyState === 'complete') start();
    else win.addEventListener('load', start, { once: true });
    return state;
  }

  return {
    FORMAT,
    PHASES,
    SIGNAL_PHASE,
    SCREEN_SIGNAL_PHASE,
    MARKER_KEY,
    MARKER_FIELD,
    STARTUP_ENDPOINTS,
    TARGETS,
    run,
    autoStart,
    installEarlyHooks,
    nativeHandler,
    createBridgeCaller,
    percentile,
    requestStats,
    summarize,
    fnv1a,
  };
});
