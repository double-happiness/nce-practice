'use strict';
// smoke-probe.js —— T0 冒烟探针：只在启动参数 -smokeProbe 时由原生注入（document start，主 frame）。
// -smokeProbe logs 时只验证 logs.export。
// 用「页面内探测 + 原生日志回传」验证 T0 验收项（见 ios/README.md「T0 验证结论」）：
//   页面环境、cookie 读写（及覆盖 getter 的备选方案）、静态资源与 /api 501、原声 Range/206 与拖动、
//   http(s) 拦截与导航策略、feat-backup 导出，最后弹一个 confirm 验证 JS 对话框。
// 结果经 selftest.report 写到 Documents/selftest/smoke-probe.json；过程日志经 log op 写进 Documents/Logs/。
(function () {
  const handler =
    window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.nce;
  if (!handler) return;

  const call = (op, args) => handler.postMessage({ op, args: args || {} });
  const log = (level, msg) => {
    call('log', { level, msg: '[smoke-probe] ' + msg }).catch(() => {});
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const text = (value) => {
    try {
      if (typeof value === 'string') return value;
      return (value && (value.stack || value.message)) || JSON.stringify(value);
    } catch (e) {
      return String(value);
    }
  };

  const report = {
    startedAt: new Date().toISOString(),
    jsErrors: [],
    consoleErrors: [],
    consoleWarnings: [],
    pageApi: [],
    checks: {},
  };

  // ---------- document start：错误捕获 ----------
  window.addEventListener(
    'error',
    (event) => {
      if (event.target && event.target !== window) {
        // 捕获阶段也能收到 <script>/<link>/<img> 的加载失败
        const target = event.target;
        report.jsErrors.push('resource: ' + (target.src || target.href || target.tagName));
        return;
      }
      const message = `${event.message} @${event.filename || ''}:${event.lineno || 0}`;
      report.jsErrors.push(message);
      log('error', 'jserror ' + message);
    },
    true
  );
  window.addEventListener('unhandledrejection', (event) => {
    const message = text(event.reason);
    report.jsErrors.push('unhandledrejection: ' + message);
    log('error', 'unhandledrejection ' + message);
  });
  for (const [level, bucket] of [
    ['error', report.consoleErrors],
    ['warn', report.consoleWarnings],
  ]) {
    const original = console[level];
    console[level] = function (...args) {
      bucket.push(args.map(text).join(' ').slice(0, 500));
      return original.apply(console, args);
    };
  }

  // ---------- document start：包一层 fetch，记录页面自己发出的 /api 请求 ----------
  const originalFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const raw = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    const url = new URL(raw, location.href);
    const method = ((init && init.method) || (input instanceof Request && input.method) || 'GET').toUpperCase();
    const isApi = url.origin === location.origin && url.pathname.startsWith('/api/');
    if (isApi && url.pathname === '/api/backup/export') {
      // T0 里 /api 一律 501：给 feat-backup 一份假数据，只为验证「blob 下载 → Exports → 分享面板」这条链路
      const payload = { version: 1, probe: 'T0 smoke-probe', exportedAt: new Date().toISOString(), data: {} };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }
    const response = await originalFetch(input, init);
    if (isApi) {
      const entry = {
        method,
        path: url.pathname,
        status: response.status,
        contentType: response.headers.get('content-type') || '',
      };
      try {
        const body = await response.clone().json();
        entry.error = body && body.error;
      } catch (e) {
        entry.error = 'NOT_JSON';
      }
      report.pageApi.push(entry);
    }
    return response;
  };

  // ---------- 工具 ----------
  function once(target, eventName, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待 ${eventName} 超时`)), timeoutMs);
      target.addEventListener(
        eventName,
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
      target.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error(`${eventName} 之前发生 error`));
        },
        { once: true }
      );
    });
  }

  async function waitFor(fn, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = fn();
      if (value) return value;
      await sleep(100);
    }
    throw new Error('等待超时');
  }

  async function step(name, fn) {
    try {
      report.checks[name] = await fn();
    } catch (error) {
      report.checks[name] = { error: text(error) };
    }
    log('info', `${name}: ${JSON.stringify(report.checks[name]).slice(0, 800)}`);
  }

  // ---------- 各项检查 ----------
  async function checkEnv() {
    return {
      href: location.href,
      isSecureContext: window.isSecureContext,
      randomUUID: typeof (window.crypto && window.crypto.randomUUID) === 'function',
      nceAppDefined: typeof window.__NCE_APP__ !== 'undefined',
      runtimeStubs: Object.keys(window.__NCE_APP_LIB__ || {}).sort(),
      serviceWorker: 'serviceWorker' in navigator,
      envInfo: await call('env.info'),
      unknownOp: await call('nope.op').then(
        () => 'resolved',
        (error) => text(error)
      ),
      todoOp: await call('fs.stats').then(
        () => 'resolved',
        (error) => text(error)
      ),
    };
  }

  async function checkCookie() {
    const previous = document.cookie;
    const stamp = String(Date.now());
    document.cookie = `nce_probe=${stamp}; path=/; max-age=86400; samesite=lax`;
    const afterWrite = document.cookie;
    // profile-store.js / offline-outbox.js 读 nce_pid 的写法
    const match = afterWrite.match(/(?:^|;\s*)nce_probe=([^;]+)/);
    const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    return {
      previous,
      written: !!match && match[1] === stamp,
      afterWrite,
      // 写不进时 T5 的备选方案是覆盖 Document.prototype.cookie 的 getter
      prototypeCookieConfigurable: !!(descriptor && descriptor.configurable),
    };
  }

  // T5 的备选方案能否成立：在 document 实例上覆盖 cookie 的 getter/setter，读写后删掉覆盖、恢复原生访问器
  async function checkCookieOverride() {
    const jar = new Map();
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: () => [...jar].map(([key, value]) => `${key}=${value}`).join('; '),
      set: (raw) => {
        const pair = String(raw).split(';')[0];
        const index = pair.indexOf('=');
        if (index > 0) jar.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
      },
    });
    document.cookie = 'nce_pid=probe-profile; path=/';
    const match = document.cookie.match(/(?:^|;\s*)nce_pid=([^;]+)/);
    const works = !!match && match[1] === 'probe-profile';
    delete document.cookie;
    return { overrideWorks: works, restoredNative: !Object.prototype.hasOwnProperty.call(document, 'cookie') };
  }

  async function checkStatic() {
    const paths = new Set(['/', '/index.html', '/help.html', '/manifest.json', '/icon.svg', '/sw.js']);
    document.querySelectorAll('script[src]').forEach((el) => paths.add(new URL(el.src).pathname));
    document.querySelectorAll('link[href]').forEach((el) => paths.add(new URL(el.href).pathname));
    const statuses = {};
    for (const path of paths) {
      const response = await originalFetch(path, { method: 'HEAD' });
      statuses[path] = response.status;
    }
    const appManifest = await originalFetch('/__app/userscripts.json');
    return {
      count: paths.size,
      not200: Object.entries(statuses).filter(([, status]) => status !== 200),
      notFound: (await originalFetch('/no-such-file.js')).status,
      postToStatic: (await originalFetch('/index.html', { method: 'POST', body: 'x' })).status,
      appUserscripts: { status: appManifest.status, body: appManifest.ok ? await appManifest.json() : null },
      nativeFsPack: (await originalFetch('/__native/fs/pack')).status,
      nativeUnknown: (await originalFetch('/__native/nope')).status,
    };
  }

  async function checkApi() {
    const get = await originalFetch('/api/meta?x=1');
    const post = await originalFetch('/api/grade', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answers: [] }),
    });
    const byStatus = {};
    for (const entry of report.pageApi) {
      const key = `${entry.status} ${entry.contentType.split(';')[0]} ${entry.error === 'NOT_JSON' ? 'not-json' : 'json'}`;
      byStatus[key] = (byStatus[key] || 0) + 1;
    }
    return {
      get: { status: get.status, contentType: get.headers.get('content-type'), body: await get.json() },
      post: { status: post.status, body: await post.json() },
      pageRequests: report.pageApi.length,
      pagePaths: [...new Set(report.pageApi.map((entry) => entry.path))].sort(),
      pageByStatus: byStatus,
    };
  }

  async function checkAudio() {
    const src = '/audio/nce/b1-l001.mp3';
    const result = {};
    const range = await originalFetch(src, { headers: { Range: 'bytes=100-199' } });
    result.rangeFetch = {
      status: range.status,
      contentRange: range.headers.get('content-range'),
      bytes: (await range.arrayBuffer()).byteLength,
    };
    const suffix = await originalFetch(src, { headers: { Range: 'bytes=-500' } });
    result.suffixFetch = { status: suffix.status, bytes: (await suffix.arrayBuffer()).byteLength };
    const outOfRange = await originalFetch(src, { headers: { Range: 'bytes=999999999-' } });
    result.outOfRange = { status: outOfRange.status, contentRange: outOfRange.headers.get('content-range') };

    // 和课文页同一个 URL、同一条 scheme handler 路径；静音播放，免得自动化时出声
    const audio = document.createElement('audio');
    audio.preload = 'auto';
    audio.muted = true;
    audio.src = src;
    document.body.appendChild(audio);
    await once(audio, 'loadedmetadata', 8000);
    result.duration = audio.duration;
    await audio.play();
    await sleep(1500);
    result.afterPlay = audio.currentTime;
    audio.currentTime = 20;
    await once(audio, 'seeked', 8000);
    result.afterSeek = audio.currentTime;
    await sleep(1500);
    result.afterSeekPlaying = audio.currentTime;
    audio.pause();
    audio.remove();
    result.ok = result.afterPlay > 0.5 && result.afterSeekPlaying > result.afterSeek + 0.5;
    return result;
  }

  async function checkNetwork() {
    let httpFetch;
    try {
      await originalFetch('https://example.com/nce-smoke-probe', { mode: 'no-cors' });
      httpFetch = 'not-blocked';
    } catch (error) {
      httpFetch = 'blocked: ' + text(error);
    }
    const before = location.href;
    const link = document.createElement('a');
    link.href = 'https://example.com/nce-smoke-probe-nav';
    document.body.appendChild(link);
    link.click();
    link.remove();
    await sleep(1000);
    return { httpFetch, navigationStayed: location.href === before };
  }

  async function checkExport() {
    const tab = document.querySelector('.tab[data-tab="backup"]');
    if (!tab) throw new Error('找不到「数据备份」标签');
    tab.click();
    const button = await waitFor(() => document.querySelector('#feat-backup [data-a="export"]'), 5000);
    button.click();
    // 导出结果在操作区那条 .bk-msg（.bk-hint 后面）；概览区另有一条「无法读取数据概览」
    const message = await waitFor(() => {
      const el = document.querySelector('#feat-backup .bk-hint + .bk-msg');
      return el && /已下载|失败/.test(el.textContent) ? el.textContent.trim() : null;
    }, 5000);
    return { message };
  }

  async function run() {
    log('info', '开始');
    await step('env', checkEnv);
    await step('cookie', checkCookie);
    await step('cookieOverride', checkCookieOverride);
    await step('static', checkStatic);
    await step('api', checkApi);
    await step('audio', checkAudio);
    await step('network', checkNetwork);
    await step('export', checkExport);
    report.finishedAt = new Date().toISOString();
    try {
      // JSON 往返：把 NaN/Infinity 变成 null，原生 JSONSerialization 才收
      const saved = await call('selftest.report', { phase: 'smoke-probe', result: JSON.parse(JSON.stringify(report)) });
      log('info', `完成，报告已写入 ${saved && saved.path}`);
    } catch (error) {
      log('error', '写报告失败 ' + text(error));
    }
    // 最后验证原生实现了 JS 对话框（会弹在分享面板之上）；confirm 会一直阻塞到有人点按钮
    const confirmed = window.confirm('冒烟探针：JS 对话框测试，点任意按钮结束');
    log('info', `confirm 返回 ${confirmed}`);
  }

  // -smokeProbe logs：只验证 logs.export（弹分享面板，用户关闭后才回复 { shared }）
  async function runLogsExport() {
    log('info', 'logs.export 开始');
    try {
      const result = await call('logs.export');
      log('info', 'logs.export 回复 ' + JSON.stringify(result));
    } catch (error) {
      log('error', 'logs.export 失败 ' + text(error));
    }
  }

  // 等页面启动请求（T0 下全部 501）跑完再开始
  const mode = window.__NCE_SMOKE_PROBE_MODE__ || 'full';
  window.addEventListener('load', () => setTimeout(mode === 'logs' ? runLogsExport : run, 2500), { once: true });
})();
