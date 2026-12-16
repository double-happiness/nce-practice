'use strict';
// app-panel.js —— App 信息页（设计 §2.1-8、§5.5、§7.3.2、§8.3、§8.4、§14.3 T8）。
// 只在 App 里（window.__NCE_APP__ 存在）注册到「我的」组；网页版不会加载 ios/runtime/，即使误加载也不注册。
//
// 显示：版本与 buildId、启动耗时与接口 P95、存储统计、待落盘批次与最近错误、快照列表与「恢复到此快照」（恢复前确认）、
//       语音识别状态（不可用时给设置指引）、声音列表、导出日志。每个分区独立加载：桥 op 报错（含接口桩的 E_TODO）
//       时该分区显示「暂不可用」和错误码，其余分区照常显示。
//
// 注册时机：本文件在 document start 注入，那时 window.NCE（app.js 定义）和页面 DOM 都还没有。
//   registerFeature 只是建标签和面板 DOM、绑点击，没有「只能在 init 之前调用」的限制，所以在 DOMContentLoaded
//   时注册（这时 app.js、feat-*.js 这些同步脚本都已执行完，标签排在「我的」组最后）。window.NCE 仍不存在时
//   （app.js 加载失败）再等 load 试一次，仍失败就记一条日志、不注册。
//
// 依赖（只读）：__NCE_APP__.version / state / error / profileId / metrics（bootStart、packLoaded、overlayLoaded、ready、
//   requests、pendingCommits、lastCommitError）、__NCE_APP__.bridge.call(op, args, { timeoutMs })；
//   有 __NCE_APP__._runtime（T5 的诊断入口，不是稳定接口）时再读 localApi.status()（pendingCommits、pendingWrites、
//   retryScheduled、retryDelayMs、committed、commitsSuspended、mounted、failed、lastCommitError）和 vfs.stats()；
//   读不到就退回 metrics。
//   桥 op（§8.4，T6/T7 已实现）：env.info、fs.stats、fs.snapshots.list（createdAt 为毫秒数）、
//   fs.snapshots.restore（回复 { restored, preRestoreId }，随后原生 reload WebView；3 s 内没 reload 时页面自己刷新）、
//   speech.availability（{ status, reason 代码, authorized, permissions: { speech, microphone } }）、logs.export、log。
//
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.appPanel 并自动 install；Node 里 module.exports（scripts/test-app-selftest.js 用）。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).appPanel = api;
    const handler = root.webkit && root.webkit.messageHandlers && root.webkit.messageHandlers.nce;
    if (root.document && handler) api.install(root);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const FEATURE_ID = 'appinfo';
  const STYLE_ID = 'nce-app-panel-style';
  // 原生看门狗：fs.snapshots.restore 300 s、其余 fs.* 120 s。恢复多等 10 s，超时时显示原生回的 E_TIMEOUT；
  // 统计和列表只等 30 s，免得分区长时间停在「加载中」
  const RESTORE_TIMEOUT_MS = 310000;
  const FS_READ_TIMEOUT_MS = 30000;
  const RELOAD_FALLBACK_MS = 3000;
  const RESTORE_UNKNOWN_TEXT =
    '恢复用了太长时间，还不知道有没有成功。请从后台退出 App，再重新打开，查看学习数据是不是已经恢复。'; // 与 boot.js 相同
  const SNAPSHOT_KIND_LABEL = { daily: '每日', 'pre-import': '导入前', 'pre-restore': '恢复前', manual: '手动' };
  const SECTIONS = [
    ['version', '版本'],
    ['perf', '启动与接口耗时'],
    ['storage', '存储'],
    ['commits', '运行与落盘状态'],
    ['snapshots', '快照'],
    ['speech', '语音识别'],
    ['voices', '朗读声音'],
    ['logs', '日志'],
  ];
  // 设置路径以 iOS 26 为准，真机上的菜单名可能略有不同（设计 §7.3.2「待真机验证」）
  const SPEECH_GUIDE = {
    permission: '允许语音识别和麦克风：设置 → 隐私与安全性 → 语音识别、麦克风，打开「英语学习库」。',
    offline: '下载离线识别：设置 → 通用 → 键盘，打开「启用听写」，在「听写语言」里勾选「英语（美国）」；联网时等系统下载完成，之后飞行模式下也能识别。',
    note: '具体菜单名称以手机上显示的为准。识别不可用时，对话和口语页仍可打字作答或只录音。',
  };
  const VOICE_GUIDE = '没有英文声音时：设置 → 辅助功能 → 朗读内容 → 声音 → 英语，下载一个声音（增强版音质更好）。';

  const CSS = `
    .ap-wrap { max-width: 680px; margin: 0 auto; }
    .ap-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
    .ap-head h2 { margin: 0; font-size: 18px; }
    .ap-card { background: var(--card, #fff); border: 1px solid var(--border, #e4e8f2); border-radius: var(--radius, 14px);
      padding: 14px 16px; margin-bottom: 12px; box-shadow: var(--shadow-sm, none); }
    .ap-card h3 { margin: 0 0 10px; font-size: 15px; }
    .ap-row { display: flex; justify-content: space-between; gap: 12px; padding: 4px 0; font-size: 14px;
      border-bottom: 1px dashed var(--border-soft, #eef1f7); }
    .ap-row:last-child { border-bottom: none; }
    .ap-row .ap-k { color: var(--muted, #6b7280); flex: none; }
    .ap-row .ap-v { text-align: right; word-break: break-all; }
    .ap-note { font-size: 13px; color: var(--muted, #6b7280); line-height: 1.6; margin: 6px 0 0; }
    .ap-bad { color: var(--bad, #dc2626); }
    .ap-ok { color: var(--ok, #16a34a); }
    .ap-unavail { color: var(--muted, #6b7280); font-size: 14px; }
    .ap-list { list-style: none; padding: 0; margin: 0; }
    .ap-list li { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 6px 0;
      border-bottom: 1px dashed var(--border-soft, #eef1f7); font-size: 14px; }
    .ap-list li:last-child { border-bottom: none; }
    .ap-msg { font-size: 14px; margin-top: 8px; min-height: 18px; }
    .ap-voices { max-height: 240px; overflow: auto; }
  `;

  // ---------------------------------------------------------------------------
  // 工具
  // ---------------------------------------------------------------------------
  /** 建元素：只用 textContent 和 setAttribute，不拼 HTML（错误信息、声音名等都按纯文本处理） */
  function h(doc, tag, props, children) {
    const el = doc.createElement(tag);
    const p = props || {};
    Object.keys(p).forEach((key) => {
      const value = p[key];
      if (value == null) return;
      if (key === 'className') el.className = value;
      else if (key === 'text') el.textContent = String(value);
      else if (key === 'onClick') el.addEventListener('click', value);
      else if (key === 'type' || key === 'disabled') el[key] = value;
      else el.setAttribute(key, String(value));
    });
    [].concat(children == null ? [] : children).forEach((child) => {
      if (child == null) return;
      el.appendChild(typeof child === 'string' ? doc.createTextNode(child) : child);
    });
    return el;
  }

  function errorCode(error) {
    if (error && error.code) return String(error.code);
    const text = error && error.message ? error.message : String(error);
    const match = /^([A-Z][A-Z0-9_]*):/.exec(text);
    return match ? match[1] : 'E_UNKNOWN';
  }

  function errorMessage(error) {
    const text = error && error.message ? error.message : String(error);
    return text.replace(/^[A-Z][A-Z0-9_]*:\s*/, '');
  }

  /** 最近秩法分位数 */
  function percentile(values, p) {
    const sorted = values.filter((v) => typeof v === 'number' && isFinite(v)).sort((a, b) => a - b);
    if (!sorted.length) return null;
    const rank = Math.ceil((p / 100) * sorted.length);
    return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
  }

  function ms(value) {
    return typeof value === 'number' && isFinite(value) ? `${Math.round(value)} ms` : '—';
  }

  function formatBytes(bytes) {
    if (typeof bytes !== 'number' || !isFinite(bytes)) return '—';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  function formatTime(value) {
    if (value == null || value === '') return '—';
    const date = typeof value === 'number' ? new Date(value) : new Date(String(value));
    if (isNaN(date.getTime())) return String(value);
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  /** 原生桥调用：优先 __NCE_APP__.bridge（T5），没有时直接用 messageHandlers；失败的 Error 都带 code */
  function createCaller(win, app) {
    return function call(op, args, timeoutMs) {
      const bridge = app && app.bridge;
      let promise;
      if (bridge && typeof bridge.call === 'function') {
        promise = Promise.resolve().then(() => bridge.call(op, args || {}, { timeoutMs }));
      } else {
        const handler = win.webkit && win.webkit.messageHandlers && win.webkit.messageHandlers.nce;
        if (!handler) {
          const error = new Error('原生桥不可用');
          error.code = 'E_NO_BRIDGE';
          return Promise.reject(error);
        }
        promise = Promise.resolve().then(() => handler.postMessage({ op, args: args || {} }));
        if (timeoutMs > 0) {
          // 没有 bridge-client 时自己兜一个超时，免得分区一直停在「加载中」
          promise = Promise.race([
            promise,
            new Promise((resolve, reject) => {
              setTimeout(() => {
                const error = new Error(`原生没有在 ${timeoutMs} ms 内回复 ${op}`);
                error.code = 'E_TIMEOUT';
                reject(error);
              }, timeoutMs);
            }),
          ]);
        }
      }
      return promise.catch((error) => {
        const wrapped = error instanceof Error ? error : new Error(String(error));
        if (!wrapped.code) wrapped.code = errorCode(wrapped);
        throw wrapped;
      });
    };
  }

  function postLog(win, app, level, msg) {
    try {
      const bridge = app && app.bridge;
      if (bridge && typeof bridge.post === 'function') return bridge.post('log', { level, msg: '[app-panel] ' + msg });
      const handler = win.webkit && win.webkit.messageHandlers && win.webkit.messageHandlers.nce;
      if (handler) {
        const ret = handler.postMessage({ op: 'log', args: { level, msg: '[app-panel] ' + msg } });
        if (ret && typeof ret.then === 'function') ret.then(undefined, () => {});
      }
    } catch (error) {
      // 记日志失败不影响页面
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // 注册
  // ---------------------------------------------------------------------------
  function ensureStyle(doc) {
    if (doc.getElementById(STYLE_ID)) return;
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    (doc.head || doc.body).appendChild(style);
  }

  /**
   * 立即注册（要求 window.NCE 已存在）。网页版（没有 __NCE_APP__）返回 null。
   * @returns {object|null} registerFeature 的返回值
   */
  function register(win) {
    const app = win.__NCE_APP__;
    if (!app) return null;
    const NCE = win.NCE;
    if (!NCE || typeof NCE.registerFeature !== 'function') {
      throw new Error('window.NCE.registerFeature 不可用（app.js 没有加载）');
    }
    ensureStyle(win.document);
    return NCE.registerFeature({
      id: FEATURE_ID,
      label: 'App 信息',
      icon: '📱',
      onShow: (panel) => {
        render(panel, { win, app: win.__NCE_APP__ }).catch((error) => {
          postLog(win, app, 'error', '渲染失败：' + errorMessage(error));
        });
      },
    });
  }

  /**
   * 在正确的时机注册：DOMContentLoaded（已过则立即）；那时 window.NCE 还没有就再等 load。
   * @returns {{registered: boolean, when: string|null, reason: string|null, feature: object|null}}
   */
  function install(win) {
    const state = { registered: false, when: null, reason: null, feature: null };
    const doc = win.document;
    const attempt = (when) => {
      if (state.registered) return true;
      if (!win.__NCE_APP__) {
        state.reason = '不在 App 里（没有 __NCE_APP__），不注册';
        return true;
      }
      if (!win.NCE || typeof win.NCE.registerFeature !== 'function') {
        state.reason = 'window.NCE 还没有定义';
        return false;
      }
      try {
        state.feature = register(win);
        state.registered = true;
        state.when = when;
        state.reason = null;
      } catch (error) {
        state.reason = errorMessage(error);
        postLog(win, win.__NCE_APP__, 'error', '注册 App 信息页失败：' + state.reason);
      }
      return true;
    };
    const retryOnLoad = () => {
      const onLoad = () => {
        if (!attempt('load')) postLog(win, win.__NCE_APP__, 'warn', 'load 之后 window.NCE 仍不存在，App 信息页没有注册');
      };
      if (doc.readyState === 'complete') onLoad();
      else win.addEventListener('load', onLoad, { once: true });
    };
    if (doc.readyState === 'loading') {
      doc.addEventListener(
        'DOMContentLoaded',
        () => {
          if (!attempt('DOMContentLoaded')) retryOnLoad();
        },
        { once: true }
      );
    } else if (!attempt('immediate')) {
      retryOnLoad();
    }
    win.__NCE_APP_PANEL__ = state;
    return state;
  }

  // ---------------------------------------------------------------------------
  // 渲染
  // ---------------------------------------------------------------------------
  /**
   * 把信息页画进 panel；各分区独立加载，返回的 Promise 在全部分区结束后 resolve（不会 reject）
   * @param {HTMLElement} panel
   * @param {{win: Window, app: object, call?: function}} options  call 可注入（测试用）
   */
  function render(panel, options) {
    const win = options.win;
    const app = options.app || {};
    const doc = win.document;
    const call = options.call || createCaller(win, app);
    panel.textContent = '';

    const wrap = h(doc, 'div', { className: 'ap-wrap' });
    const refresh = h(doc, 'button', { type: 'button', className: 'btn small', text: '刷新' });
    refresh.addEventListener('click', () => {
      render(panel, options);
    });
    wrap.appendChild(h(doc, 'div', { className: 'ap-head' }, [h(doc, 'h2', { text: 'App 信息' }), refresh]));
    panel.appendChild(wrap);

    const sections = {};
    SECTIONS.forEach(([key, title]) => {
      const body = h(doc, 'div', { className: 'ap-body' }, [h(doc, 'div', { className: 'ap-unavail', text: '加载中…' })]);
      const card = h(doc, 'section', { className: 'ap-card', 'data-ap-section': key, 'data-ap-state': 'loading' }, [
        h(doc, 'h3', { text: title }),
        body,
      ]);
      wrap.appendChild(card);
      sections[key] = { card, body };
    });

    const ctx = { win, doc, app, call, options, panel };
    const loaders = {
      version: renderVersion,
      perf: renderPerf,
      storage: renderStorage,
      commits: renderCommits,
      snapshots: renderSnapshots,
      speech: renderSpeech,
      voices: renderVoices,
      logs: renderLogs,
    };
    const jobs = SECTIONS.map(([key]) => {
      const section = sections[key];
      return Promise.resolve()
        .then(() => loaders[key](ctx, section.body))
        .then(
          (state) => {
            section.card.setAttribute('data-ap-state', state || 'ok');
          },
          (error) => {
            // 桥 op 报错（含接口桩 E_TODO）只影响本分区
            section.body.textContent = '';
            section.body.appendChild(unavailable(doc, error));
            section.card.setAttribute('data-ap-state', 'unavailable');
            section.card.setAttribute('data-ap-code', errorCode(error));
          }
        );
    });
    return Promise.all(jobs).then(() => undefined);
  }

  function unavailable(doc, error) {
    return h(doc, 'div', { className: 'ap-unavail' }, [
      `暂不可用（${errorCode(error)}）`,
      h(doc, 'div', { className: 'ap-note', text: errorMessage(error) }),
    ]);
  }

  function rows(doc, body, pairs) {
    body.textContent = '';
    pairs.forEach(([key, value, className]) => {
      body.appendChild(
        h(doc, 'div', { className: 'ap-row' }, [
          h(doc, 'span', { className: 'ap-k', text: key }),
          h(doc, 'span', { className: 'ap-v' + (className ? ' ' + className : ''), text: value == null || value === '' ? '—' : String(value) }),
        ])
      );
    });
  }

  const STATE_LABEL = { booting: '启动中', ready: '正常', degraded: '落盘重试中', fatal: '启动失败' };

  function renderVersion(ctx, body) {
    const { doc, app, call } = ctx;
    const version = app.version || {};
    const base = [
      ['App 版本', version.app],
      ['内容包 buildId', version.pack],
      ['iOS', version.ios],
      ['运行状态', STATE_LABEL[app.state] || app.state, app.state === 'ready' ? 'ap-ok' : 'ap-bad'],
      ['当前档案', app.profileId],
    ];
    rows(doc, body, base);
    return call('env.info', {}, 5000).then(
      (info) => {
        const i = info || {};
        rows(doc, body, [
          ['App 版本', version.app || (i.appVersion ? `${i.appVersion} (${i.build || '?'})` : null)],
          ['内容包 buildId', version.pack],
          ['iOS', version.ios || i.iosVersion],
          ['机型', i.model],
          ['启动次数', i.launchCount],
          ['运行状态', STATE_LABEL[app.state] || app.state, app.state === 'ready' ? 'ap-ok' : 'ap-bad'],
          ['当前档案', app.profileId],
        ]);
        return 'ok';
      },
      (error) => {
        // 版本号本身来自 __NCE_APP__，env.info 失败只补一行说明
        body.appendChild(h(doc, 'div', { className: 'ap-note', text: `机型、启动次数暂不可用（${errorCode(error)}）` }));
        return 'partial';
      }
    );
  }

  function renderPerf(ctx, body) {
    const { doc, app } = ctx;
    const m = app.metrics;
    if (!m) {
      rows(doc, body, [['启动耗时', '暂无数据（运行时没有提供 metrics）']]);
      return 'partial';
    }
    const since = (t) => (typeof t === 'number' && typeof m.bootStart === 'number' ? t - m.bootStart : null);
    const requests = Array.isArray(m.requests) ? m.requests : [];
    const values = requests.map((r) => r && r.ms);
    const slowest = requests.slice().sort((a, b) => (b.ms || 0) - (a.ms || 0))[0];
    rows(doc, body, [
      ['runtime 就绪（从页面导航开始）', ms(m.ready)],
      ['boot → 就绪', ms(since(m.ready))],
      ['内容包装载', ms(since(m.packLoaded))],
      ['用户数据装载', ms(since(m.overlayLoaded))],
      ['接口次数（最近）', requests.length],
      ['接口 P50', ms(percentile(values, 50))],
      ['接口 P95', ms(percentile(values, 95)), percentile(values, 95) > 100 ? 'ap-bad' : null],
      ['最慢', slowest ? `${ms(slowest.ms)} ${slowest.method || ''} ${slowest.path || ''}` : null],
    ]);
    body.appendChild(h(doc, 'div', { className: 'ap-note', text: '目标：runtime 就绪 ≤ 1 s，接口 P95 ≤ 100 ms。' }));
    return 'ok';
  }

  /** T5 的诊断入口；读不到（字段变了、运行时没起来）时返回 null，由调用方退回 metrics */
  function runtimePart(app, name) {
    try {
      const part = app._runtime && app._runtime[name];
      return part && typeof part[name === 'vfs' ? 'stats' : 'status'] === 'function' ? part : null;
    } catch (error) {
      return null;
    }
  }

  function renderStorage(ctx, body) {
    const { doc, call, app } = ctx;
    return call('fs.stats', {}, FS_READ_TIMEOUT_MS).then((stats) => {
      const s = stats || {};
      const pairs = [
        ['学习数据（手机存储）', formatBytes(s.overlayBytes)],
        ['文件数', s.files],
        ['回收站（已删档案）', formatBytes(s.trashBytes)],
        ['快照合计', formatBytes(s.snapshotBytes)],
      ];
      const vfs = runtimePart(app, 'vfs');
      if (vfs) {
        const v = vfs.stats();
        pairs.push(['内存中的学习数据', `${v.overlayFiles} 个文件，${formatBytes(v.overlayBytes)}`]);
        pairs.push(['内存中的内容包', `${v.baseFiles} 个文件，${formatBytes(v.baseBytes)}`]);
      }
      rows(doc, body, pairs);
      return 'ok';
    });
  }

  function renderCommits(ctx, body) {
    const { doc, app } = ctx;
    const m = app.metrics || {};
    const localApi = runtimePart(app, 'localApi');
    const st = localApi ? localApi.status() : null;
    const pending = st ? st.pendingCommits : m.pendingCommits;
    const last = (st ? st.lastCommitError : null) || m.lastCommitError;
    const pairs = [['待落盘批次', pending == null ? '—' : pending, pending > 0 ? 'ap-bad' : null]];
    if (st) {
      pairs.push(['内存里没落盘的改动', st.pendingWrites ? '有（等待重试）' : '没有', st.pendingWrites ? 'ap-bad' : 'ap-ok']);
      if (st.retryScheduled) pairs.push(['下次重试', `${Math.round((st.retryDelayMs || 0) / 1000)} s 后`, 'ap-bad']);
      pairs.push(['已落盘批次', st.committed]);
      if (st.commitsSuspended) pairs.push(['提交已暂停', '已恢复快照，等待页面重新加载', 'ap-bad']);
      const failed = Array.isArray(st.failed) ? st.failed : [];
      pairs.push([
        '已挂载路由',
        `${(st.mounted || []).length} 个${failed.length ? `，${failed.length} 个加载失败：${failed.map((f) => f.file).join('、')}` : ''}`,
        failed.length ? 'ap-bad' : null,
      ]);
    }
    pairs.push(['最近落盘错误', last ? `${last.code || ''} ${last.message || ''}`.trim() : '无', last ? 'ap-bad' : 'ap-ok']);
    if (last && last.at) pairs.push(['发生时间', formatTime(last.at)]);
    if (last && last.permanent) pairs.push(['处理', '原生拒收，不会重试（请导出日志）', 'ap-bad']);
    if (app.error) pairs.push(['运行时错误', app.error.message || String(app.error), 'ap-bad']);
    rows(doc, body, pairs);
    return 'ok';
  }

  function renderSnapshots(ctx, body) {
    const { doc, call } = ctx;
    return call('fs.snapshots.list', {}, FS_READ_TIMEOUT_MS).then((result) => {
      const items = ((result && result.items) || []).slice().sort((a, b) => {
        const ta = new Date(a.createdAt).getTime() || 0;
        const tb = new Date(b.createdAt).getTime() || 0;
        return tb - ta;
      });
      body.textContent = '';
      if (!items.length) {
        body.appendChild(h(doc, 'div', { className: 'ap-unavail', text: '还没有快照（每天第一次打开 App 时自动做一份）。' }));
        return 'ok';
      }
      const message = h(doc, 'div', { className: 'ap-msg', 'data-ap-role': 'restore-msg' });
      const buttons = [];
      const list = h(doc, 'ul', { className: 'ap-list' });
      items.forEach((item) => {
        const label = `${SNAPSHOT_KIND_LABEL[item.kind] || item.kind || '快照'} · ${formatTime(item.createdAt)} · ${formatBytes(item.bytes)}`;
        const button = h(doc, 'button', {
          type: 'button',
          className: 'btn small',
          text: '恢复到此快照',
          'data-ap-snapshot': item.id,
        });
        button.addEventListener('click', () => restoreSnapshot(ctx, item, label, buttons, message));
        buttons.push(button);
        list.appendChild(h(doc, 'li', null, [h(doc, 'span', { text: label }), button]));
      });
      body.appendChild(list);
      body.appendChild(message);
      body.appendChild(
        h(doc, 'div', {
          className: 'ap-note',
          text: '恢复会用所选快照替换当前全部学习数据；恢复前会自动给当前数据再做一份「恢复前」快照，恢复后 App 自动重新加载。',
        })
      );
      return 'ok';
    });
  }

  /** 恢复前二次确认：点按钮后再弹系统确认框，确认了才调原生 */
  function restoreSnapshot(ctx, item, label, buttons, message) {
    const { win, call } = ctx;
    const ok = win.confirm(
      `确定恢复到这份快照吗？\n\n${label}\n\n当前的学习数据会被替换（恢复前会自动备份一份「恢复前」快照），恢复后 App 会重新加载。`
    );
    if (!ok) return Promise.resolve(false);
    buttons.forEach((b) => {
      b.disabled = true;
    });
    message.className = 'ap-msg';
    message.textContent = '正在恢复…请不要关闭 App。';
    return call('fs.snapshots.restore', { id: item.id }, RESTORE_TIMEOUT_MS).then(
      (result) => {
        // 原生回复后会 reload WebView（T6：host.reloadWebView），这行字只在 reload 之前短暂可见
        const backup = result && result.preRestoreId ? `，恢复前的数据已另存为快照 ${result.preRestoreId}` : '';
        message.className = 'ap-msg ap-ok';
        message.textContent = `已恢复${backup}。App 正在重新加载…`;
        // 兜底：原生没有按时 reload 时页面自己整页刷新，免得继续用内存里的旧数据
        const fallbackMs = ctx.options.reloadFallbackMs != null ? ctx.options.reloadFallbackMs : RELOAD_FALLBACK_MS;
        setTimeout(() => {
          if (win.location && typeof win.location.reload === 'function') win.location.reload();
        }, fallbackMs);
        return true;
      },
      (error) => {
        message.className = 'ap-msg ap-bad';
        if (errorCode(error) === 'E_TIMEOUT') {
          // 只是没等到结果：原生可能还在恢复，随后仍会成功并重新加载页面。按钮保持禁用，免得再排一次恢复
          message.textContent = RESTORE_UNKNOWN_TEXT;
          return false;
        }
        buttons.forEach((b) => {
          b.disabled = false;
        });
        message.textContent = `恢复失败（${errorCode(error)}）：${errorMessage(error)}。当前数据没有改动。`;
        return false;
      }
    );
  }

  // T7 SpeechBridge：reason 是代码，permissions 是系统授权状态的原文
  const SPEECH_REASON = {
    'locale-unsupported': '系统不支持英语（美国）的语音识别',
    'on-device-unsupported': '还没有英语（美国）的离线识别模型',
  };
  const PERMISSION_LABEL = {
    authorized: '已允许',
    granted: '已允许',
    denied: '已拒绝',
    restricted: '受限制（屏幕使用时间或管理描述文件）',
    notDetermined: '还没询问（第一次开口说时系统会弹窗）',
    undetermined: '还没询问（第一次开口说时系统会弹窗）',
  };

  function renderSpeech(ctx, body) {
    const { doc, call } = ctx;
    return call('speech.availability', { lang: 'en-US' }, 10000).then((result) => {
      const r = result || {};
      const available = r.status === 'available';
      const permissions = r.permissions || {};
      const permissionText = (value) => (value ? PERMISSION_LABEL[value] || value : r.authorized === true ? '已允许' : '未知');
      const pairs = [['英语（美国）离线识别', available ? '可用' : '不可用', available ? 'ap-ok' : 'ap-bad']];
      if (!available) pairs.push(['原因', SPEECH_REASON[r.reason] || r.reason || '未说明']);
      pairs.push(['语音识别权限', permissionText(permissions.speech), /denied|restricted/.test(permissions.speech || '') ? 'ap-bad' : null]);
      pairs.push(['麦克风权限', permissionText(permissions.microphone), /denied|restricted/.test(permissions.microphone || '') ? 'ap-bad' : null]);
      rows(doc, body, pairs);
      // 只有「被拒、受限」需要去设置里改；还没询问的，第一次使用时系统会弹窗
      const blocked = /denied|restricted/.test(`${permissions.speech || ''} ${permissions.microphone || ''}`) ||
        (r.authorized === false && !permissions.speech && !permissions.microphone);
      if (!available || blocked) {
        const guide = h(doc, 'div', { 'data-ap-role': 'speech-guide' });
        if (blocked) guide.appendChild(h(doc, 'p', { className: 'ap-note', text: SPEECH_GUIDE.permission }));
        if (!available) guide.appendChild(h(doc, 'p', { className: 'ap-note', text: SPEECH_GUIDE.offline }));
        guide.appendChild(h(doc, 'p', { className: 'ap-note', text: SPEECH_GUIDE.note }));
        body.appendChild(guide);
      }
      return 'ok';
    });
  }

  function loadVoices(win) {
    const synth = win.speechSynthesis;
    if (!synth || typeof synth.getVoices !== 'function') {
      const error = new Error('当前环境没有 speechSynthesis');
      error.code = 'E_UNSUPPORTED';
      return Promise.reject(error);
    }
    const voices = synth.getVoices();
    if (voices.length || typeof synth.addEventListener !== 'function') return Promise.resolve(voices);
    // 声音列表可能异步到达：最多等 1.5 s 的 voiceschanged
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        synth.removeEventListener('voiceschanged', finish);
        resolve(synth.getVoices());
      };
      synth.addEventListener('voiceschanged', finish);
      setTimeout(finish, 1500);
    });
  }

  function renderVoices(ctx, body) {
    const { doc, win } = ctx;
    return loadVoices(win).then((voices) => {
      const english = voices.filter((v) => /^en[-_]/i.test(v.lang || ''));
      rows(doc, body, [
        ['声音总数', voices.length],
        ['英文声音', english.length, english.length ? null : 'ap-bad'],
        ['本机声音（离线可用）', voices.filter((v) => v.localService).length],
      ]);
      if (english.length) {
        const list = h(doc, 'ul', { className: 'ap-list ap-voices', 'data-ap-role': 'voice-list' });
        english.forEach((voice) => {
          list.appendChild(
            h(doc, 'li', null, [
              h(doc, 'span', { text: voice.name }),
              h(doc, 'span', { className: 'ap-k', text: `${voice.lang} · ${voice.localService ? '本机' : '联网'}` }),
            ])
          );
        });
        body.appendChild(list);
      } else {
        body.appendChild(h(doc, 'p', { className: 'ap-note', text: VOICE_GUIDE }));
      }
      return 'ok';
    });
  }

  function renderLogs(ctx, body) {
    const { doc, call } = ctx;
    body.textContent = '';
    const message = h(doc, 'div', { className: 'ap-msg', 'data-ap-role': 'logs-msg' });
    const button = h(doc, 'button', { type: 'button', className: 'btn small', text: '导出日志', 'data-ap-role': 'logs-export' });
    button.addEventListener('click', () => {
      button.disabled = true;
      message.className = 'ap-msg';
      message.textContent = '正在准备日志…';
      // logs.export 要等用户关掉分享面板才回复，不设超时（timeoutMs 0）
      return call('logs.export', {}, 0).then(
        (result) => {
          button.disabled = false;
          message.className = 'ap-msg ap-ok';
          message.textContent = result && result.shared ? '日志已导出。' : '已关闭分享面板，没有导出。';
        },
        (error) => {
          button.disabled = false;
          message.className = 'ap-msg ap-bad';
          message.textContent = `暂不可用（${errorCode(error)}）：${errorMessage(error)}`;
        }
      );
    });
    body.appendChild(button);
    body.appendChild(message);
    body.appendChild(h(doc, 'div', { className: 'ap-note', text: '最近 7 天的 App 日志，可以 AirDrop 到 Mac 或存到「文件」，出问题时用来排查。' }));
    return 'ok';
  }

  return { FEATURE_ID, SECTIONS, install, register, render, percentile, formatBytes, errorCode };
});
