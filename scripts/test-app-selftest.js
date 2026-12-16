'use strict';
/*
 * iOS App 自测（ios/runtime/selftest.js）与 App 信息页（ios/runtime/app-panel.js）的 Node 测试（设计 §15.2、§14.3 T8）
 *
 * 运行：node scripts/test-app-selftest.js        有失败时退出码 1
 *
 * 一、selftest × 真实 Express
 *   1. 把仓库的 server.js、lib/、routes/、data/（不含 profiles/、backups/、ielts/local/）复制到临时目录，public/ 用符号链接，
 *      依赖经 NODE_PATH 指向当前项目能解析到的 node_modules（只读）。临时目录里起 `PORT=3895 node server.js`
 *      （3895 被占用时换空闲端口），档案数据只落在临时目录里，结束后整个删除。
 *   2. selftest.run 的 fetch 指向这个服务，桥用假桥（记录 selftest.report）：
 *      - write：全部步骤通过；17 个启动接口、各模块主路径都走到；先发 write-committed 信号、再写报告；
 *      - verify：全部步骤通过，标记 runId 与 write 一致；
 *      - 再跑一轮 write + verify（模拟 kill 那一轮），可重复；
 *      - 清空刷题记录后 verify 能发现丢失（persist.practice 失败）；
 *      - 运行时缺失 + /api 一律 501（当前 worktree 在模拟器上的情形）：不抛异常、照样发信号和写报告。
 * 二、app-panel × 假桥 + 最小 DOM 桩
 *      注册时机（DOMContentLoaded / load 兜底 / 网页版不注册）、全部分区渲染、E_TODO 降级为「暂不可用」、
 *      恢复快照的二次确认与失败恢复、语音识别不可用的指引、导出日志报错。
 * 三、boot.js 的 fatal 遮罩 × 假桥 + 最小 DOM 桩
 *      启动失败时遮罩上有「重试」「查看快照并恢复」「导出日志」；快照列表新的在前、恢复前确认、恢复成功与失败、
 *      列表读取失败、导出日志都直接走原生桥（不经过已经 reject 一切的 /api）。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const selftest = require('../ios/runtime/selftest.js');
const appPanel = require('../ios/runtime/app-panel.js');
const bootLib = require('../ios/runtime/boot.js');
const RUNTIME_LIB = {
  bridgeClient: require('../ios/runtime/bridge-client.js'),
  packFormat: require('../ios/runtime/pack-format.js'),
  cjsLoader: require('../ios/runtime/cjs-loader.js'),
  vfs: require('../ios/runtime/vfs.js'),
  nodeShims: require('../ios/runtime/node-shims.js'),
  miniExpress: require('../ios/runtime/mini-express.js'),
  localApi: require('../ios/runtime/local-api.js'),
};
const { createDocument } = require('./fixtures/app-panel-dom.js');

const DEFAULT_PORT = 3895;
const READY_LINE = 'http://localhost:';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`  ✗ ${name}\n    ${(error && error.stack) || error}`);
  }
}

// ---------------------------------------------------------------------------
// 临时仓库与服务
// ---------------------------------------------------------------------------
function copyRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nce-selftest-'));
  for (const name of ['server.js', 'package.json']) fs.copyFileSync(path.join(ROOT, name), path.join(dir, name));
  for (const name of ['lib', 'routes']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'validate.js'), path.join(dir, 'scripts', 'validate.js'));
  // data/：不带用户数据和私有资料
  const skip = new Set(['profiles', 'backups']);
  for (const name of fs.readdirSync(path.join(ROOT, 'data'))) {
    if (skip.has(name) || name.includes('.tmp.')) continue;
    fs.cpSync(path.join(ROOT, 'data', name), path.join(dir, 'data', name), { recursive: true });
  }
  fs.rmSync(path.join(dir, 'data', 'ielts', 'local'), { recursive: true, force: true });
  fs.symlinkSync(path.join(ROOT, 'public'), path.join(dir, 'public'), 'dir');
  return dir;
}

function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function startServer(dir, port) {
  // express 等依赖按当前仓库的解析结果给子进程（只读），临时目录里不装依赖
  const nodeModules = path.resolve(require.resolve('express/package.json'), '..', '..');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: dir,
      env: { ...process.env, PORT: String(port), NODE_PATH: nodeModules, ANTHROPIC_API_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`服务 20 s 内没有启动：\n${output}`));
    }, 20000);
    const onData = (chunk) => {
      output += chunk;
      if (output.includes(READY_LINE + port)) {
        clearTimeout(timer);
        resolve(child);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`服务提前退出（${code}）：\n${output}`));
    });
  });
}

// ---------------------------------------------------------------------------
// selftest 用的假桥与 fetch
// ---------------------------------------------------------------------------
function makeBridge({ phase } = {}) {
  const reports = [];
  const logs = [];
  return {
    reports,
    logs,
    available: true,
    async call(op, args) {
      if (op === 'env.info') return { appVersion: '1.0', build: '1', iosVersion: '26.4', model: 'test', launchCount: 1, selftest: { phase: phase || null } };
      if (op === 'selftest.report') {
        assert.match(args.phase, /^[A-Za-z0-9_-]{1,40}$/, 'phase 要符合原生的文件名规则');
        // 原生用 JSONSerialization：必须能 JSON 往返
        reports.push({ phase: args.phase, result: JSON.parse(JSON.stringify(args.result)) });
        return { path: `/sandbox/Documents/selftest/${args.phase}.json` };
      }
      const error = new Error(`TODO：${op}`);
      error.code = 'E_TODO';
      throw error;
    },
    post(op, args) {
      if (op === 'log') logs.push(args);
      return true;
    },
  };
}

function makeFetch(base, calls) {
  return async (p, init) => {
    const response = await fetch(base + p, init);
    calls.push({ method: (init && init.method) || 'GET', path: p.split('?')[0], status: response.status });
    return response;
  };
}

const readyApp = () => ({
  platform: 'ios',
  profileId: 'default',
  state: 'ready',
  ready: Promise.resolve(),
  error: null,
  version: { app: '1.0 (1)', pack: 'test-build', ios: '26.4' },
  metrics: null,
});

function failing(report) {
  return report.steps.filter((s) => s.status === 'fail').map((s) => `${s.id}: ${s.error}`);
}

// 写入阶段必须走到的接口（方法 + 路径前缀）
const WRITE_MUST_CALL = [
  'POST /api/grade',
  'POST /api/exam/submit',
  'POST /api/transform/grade',
  'POST /api/comprehension/grade',
  'POST /api/dialogue/grade',
  'POST /api/dialogue/complete',
  'POST /api/srs/add',
  'GET /api/srs/due',
  'POST /api/srs/grade',
  'POST /api/words/rate',
  'POST /api/words/spell',
  'POST /api/vocab/star',
  'POST /api/listen-vocab/finish',
  'POST /api/read-vocab/finish',
  'POST /api/global-vocab/finish',
  'POST /api/ielts/profile',
  'POST /api/ielts/writing/submit',
  'POST /api/ielts/speaking/submit',
  'POST /api/ielts/listening/',
  'POST /api/ielts/reading/',
  'POST /api/ielts/mock/start',
  'POST /api/ielts/knowledge/',
  'POST /api/ielts/external-tests',
  'DELETE /api/ielts/external-tests/',
  'GET /api/ielts/weakness',
  'GET /api/backup/export',
  'GET /api/backup/info',
  'POST /api/profile/create',
  'POST /api/profile/switch',
  'POST /api/profile/remove',
  'POST /api/lesson-text/1/1',
  'POST /api/ui-state',
];

function assertCalled(calls, patterns) {
  const seen = calls.map((c) => `${c.method} ${c.path}`);
  const missing = patterns.filter((p) => !seen.some((s) => s.startsWith(p)));
  assert.deepStrictEqual(missing, [], '没有走到的接口');
}

async function selftestSuite() {
  console.log('一、selftest × 真实 Express');
  const dir = copyRepo();
  const port = (await portFree(DEFAULT_PORT)) ? DEFAULT_PORT : await freePort();
  const base = `http://127.0.0.1:${port}`;
  let server = null;
  try {
    server = await startServer(dir, port);
    console.log(`  （临时目录 ${dir}，端口 ${port}）`);
    let firstRunId = null;

    await test('write：全部步骤通过，接口序列完整，先发信号再写报告', async () => {
      const bridge = makeBridge({ phase: 'write' });
      const calls = [];
      const report = await selftest.run({ app: readyApp(), bridge, fetch: makeFetch(base, calls) });
      assert.strictEqual(report.phase, 'write', 'phase 取自 env.info');
      assert.deepStrictEqual(failing(report), []);
      const startup = report.steps.filter((s) => s.group === 'startup');
      assert.strictEqual(startup.length, 17);
      assert.ok(startup.every((s) => s.status === 'pass'));
      assert.ok(calls.every((c) => c.status >= 200 && c.status < 300), '所有请求都应 2xx');
      assertCalled(calls, WRITE_MUST_CALL);
      assert.ok(calls.some((c) => c.method === 'GET' && /^\/api\/dialogue\/[^/]+\/script$/.test(c.path)), '要走到「朗读整段」的台本接口');
      const phases = bridge.reports.map((r) => r.phase);
      assert.deepStrictEqual(phases, ['write-committed', 'write'], '信号要早于报告');
      const signal = bridge.reports[0].result;
      assert.strictEqual(signal.ok, true);
      assert.strictEqual(signal.runId, report.runId);
      assert.ok(bridge.logs.some((l) => /WRITE_COMMITTED runId=\S+ ok=true/.test(l.msg)), '日志里要有 WRITE_COMMITTED 行');
      // 信号必须在最后一个写请求（标记）之后
      const lastWrite = calls.map((c) => c.method).lastIndexOf('POST');
      assert.strictEqual(calls[lastWrite].path, '/api/ui-state', '标记是最后一个写入');
      const saved = bridge.reports[1].result;
      assert.strictEqual(saved.format, 'nce-selftest/1');
      assert.strictEqual(saved.marker.runId, report.runId);
      assert.ok(saved.expect.practice && saved.expect.ielts && saved.expect.profile, 'expect 要记下各模块');
      assert.strictEqual(typeof saved.perf.api.p95, 'number', '报告里要有接口 P95');
      assert.ok('runtimeReadyMs' in saved.perf.startup && 'firstDataMs' in saved.perf.startup, '报告里要有启动耗时字段');
      assert.ok(['pass', 'warn'].includes(saved.steps.find((s) => s.id === 'perf.apiP95').status));
      for (const id of ['media.official', 'media.pronunc', 'media.tts', 'ui.appPanel']) {
        assert.strictEqual(saved.steps.find((s) => s.id === id).status, 'skip', `${id} 在 Node 里应 skip`);
      }
      firstRunId = report.runId;
    });

    await test('verify：全部校验通过，标记 runId 与 write 一致', async () => {
      const bridge = makeBridge({ phase: 'verify' });
      const calls = [];
      const report = await selftest.run({ app: readyApp(), bridge, fetch: makeFetch(base, calls) });
      assert.strictEqual(report.phase, 'verify');
      assert.deepStrictEqual(failing(report), []);
      assert.strictEqual(report.marker.found, true);
      assert.strictEqual(report.marker.runId, firstRunId);
      assert.ok(report.steps.filter((s) => s.group === 'persist').length >= 20, '每个模块都要有持久化校验');
      assert.ok(calls.every((c) => c.method === 'GET'), 'verify 不应写数据');
      assert.deepStrictEqual(bridge.reports.map((r) => r.phase), ['verify']);
    });

    await test('第二轮 write + verify 可重复，标记换成新 runId', async () => {
      const write = await selftest.run({ app: readyApp(), bridge: makeBridge({ phase: 'write' }), fetch: makeFetch(base, []) });
      assert.deepStrictEqual(failing(write), []);
      assert.notStrictEqual(write.runId, firstRunId);
      const verify = await selftest.run({ phase: 'verify', app: readyApp(), bridge: makeBridge(), fetch: makeFetch(base, []) });
      assert.deepStrictEqual(failing(verify), []);
      assert.strictEqual(verify.marker.runId, write.runId);
    });

    await test('数据丢失时 verify 报 FAIL（清空刷题记录）', async () => {
      const reset = await fetch(base + '/api/progress/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.strictEqual(reset.status, 200);
      const verify = await selftest.run({ phase: 'verify', app: readyApp(), bridge: makeBridge(), fetch: makeFetch(base, []) });
      const failed = failing(verify).map((f) => f.split(':')[0]);
      assert.deepStrictEqual(failed, ['persist.practice']);
    });
  } finally {
    if (server) {
      server.kill('SIGTERM');
      await new Promise((resolve) => server.once('exit', resolve));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }

  await test('运行时缺失、/api 一律 501：不抛异常，仍发信号（ok=false）并写报告', async () => {
    const bridge = makeBridge({ phase: 'write' });
    const fetch501 = async (p, init) =>
      new Response(JSON.stringify({ error: `App 本地接口未拦截：${(init && init.method) || 'GET'} ${p.split('?')[0]}` }), {
        status: 501,
        headers: { 'Content-Type': 'application/json' },
      });
    const report = await selftest.run({ app: null, bridge, fetch: fetch501 });
    assert.strictEqual(report.steps.find((s) => s.id === 'runtime.ready').status, 'fail');
    assert.match(report.steps.find((s) => s.id === 'startup:/api/meta').error, /HTTP 501/);
    assert.deepStrictEqual(bridge.reports.map((r) => r.phase), ['write-committed', 'write']);
    assert.strictEqual(bridge.reports[0].result.ok, false);
    assert.strictEqual(report.summary.fail + report.summary.pass + report.summary.skip + report.summary.warn, report.summary.total);
    const verify = await selftest.run({ phase: 'verify', app: null, bridge: makeBridge(), fetch: fetch501 });
    assert.strictEqual(verify.marker.found, false);
    assert.ok(verify.steps.filter((s) => s.group === 'persist').every((s) => s.status === 'fail'), '没有标记时校验项全部 FAIL');
  });

  await test('perf：有 __NCE_APP__.metrics 时用运行时计时算 P95，超目标记 warn', async () => {
    const app = readyApp();
    app.metrics = {
      bootStart: 5,
      packLoaded: 300,
      overlayLoaded: 120,
      ready: 1500,
      // 40 次里 4 次慢：最近秩 P95 是第 38 个，落在慢请求上
      requests: Array.from({ length: 40 }, (_, i) => ({ method: 'GET', path: '/api/x' + i, status: 200, ms: i < 36 ? 10 : 400 })),
      pendingCommits: 0,
      lastCommitError: null,
    };
    const fetchOk = async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    const report = await selftest.run({ phase: 'write', app, bridge: makeBridge(), fetch: fetchOk });
    assert.strictEqual(report.perf.startup.bootToReadyMs, 1495);
    assert.match(report.perf.api.source, /^runtime/);
    assert.strictEqual(report.perf.api.p95, 400);
    assert.strictEqual(report.steps.find((s) => s.id === 'perf.runtimeReady').status, 'warn');
    assert.strictEqual(report.steps.find((s) => s.id === 'perf.apiP95').status, 'warn');
  });

  await test('percentile 用最近秩法', async () => {
    assert.strictEqual(selftest.percentile([], 95), null);
    assert.strictEqual(selftest.percentile([5], 95), 5);
    assert.strictEqual(selftest.percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
    assert.strictEqual(selftest.percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95), 95);
  });
}

// ---------------------------------------------------------------------------
// app-panel
// ---------------------------------------------------------------------------
function makeWindow({ app, withNce = true, readyState = 'loading' } = {}) {
  const doc = createDocument({ readyState });
  // 和 index.html 一样的骨架：main.container > .tabs > .tab-group[data-group=mine]
  const main = doc.createElement('main');
  main.className = 'container';
  const tabs = doc.createElement('div');
  tabs.className = 'tabs';
  const mine = doc.createElement('div');
  mine.className = 'tab-group';
  mine.setAttribute('data-group', 'mine');
  tabs.appendChild(mine);
  main.appendChild(tabs);
  doc.body.appendChild(main);

  const listeners = {};
  const win = {
    document: doc,
    __NCE_APP__: app,
    confirmAnswers: [],
    confirmTexts: [],
    confirm(text) {
      this.confirmTexts.push(text);
      return this.confirmAnswers.length ? this.confirmAnswers.shift() : true;
    },
    addEventListener(type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    fire(type) {
      (listeners[type] || []).splice(0).forEach((fn) => fn({ type }));
    },
    speechSynthesis: {
      getVoices: () => [
        { name: 'Samantha', lang: 'en-US', localService: true },
        { name: 'Daniel', lang: 'en-GB', localService: true },
        { name: 'Tingting', lang: 'zh-CN', localService: true },
      ],
      addEventListener() {},
      removeEventListener() {},
    },
  };
  win.registered = [];
  const NCE = {
    // 和 public/app.js 的 registerFeature 一样：建标签和面板，点标签时显示面板并调用 onShow
    registerFeature(opts) {
      win.registered.push(opts);
      const tab = doc.createElement('div');
      tab.className = 'tab';
      tab.setAttribute('data-tab', opts.id);
      tab.textContent = (opts.icon ? opts.icon + ' ' : '') + opts.label;
      mine.appendChild(tab);
      const panel = doc.createElement('section');
      panel.className = 'panel hidden';
      panel.id = 'feat-' + opts.id;
      main.appendChild(panel);
      const feat = { id: opts.id, tab, panel };
      tab.addEventListener('click', () => {
        panel.classList.remove('hidden');
        opts.onShow(panel, feat);
      });
      return feat;
    },
  };
  if (withNce) win.NCE = NCE;
  win._NCE = NCE;
  return win;
}

function fakeApp(handlers) {
  const calls = [];
  return {
    calls,
    platform: 'ios',
    profileId: 'default',
    state: 'ready',
    ready: Promise.resolve(),
    error: null,
    version: { app: '1.0 (1)', pack: 'c73c07d.abcdef123456', ios: '26.4' },
    metrics: {
      bootStart: 4,
      packLoaded: 90,
      overlayLoaded: 60,
      ready: 420,
      requests: [10, 12, 8, 30, 250].map((ms, i) => ({ method: 'GET', path: '/api/p' + i, status: 200, ms })),
      pendingCommits: 0,
      lastCommitError: null,
    },
    bridge: {
      call(op, args, opts) {
        calls.push({ op, args, opts });
        const handler = handlers[op];
        if (!handler) {
          const error = new Error(`TODO(T6)：${op} 尚未实现`);
          error.code = 'E_TODO';
          return Promise.reject(error);
        }
        return Promise.resolve().then(() => handler(args));
      },
      post() {
        return true;
      },
    },
  };
}

const OK_HANDLERS = {
  'env.info': () => ({ appVersion: '1.0', build: '1', iosVersion: '26.4', model: 'iPhone18,3 (Simulator)', launchCount: 7, selftest: null }),
  'fs.stats': () => ({ overlayBytes: 3 * 1024 * 1024, files: 15, trashBytes: 2048, snapshotBytes: 9 * 1024 * 1024 }),
  'fs.snapshots.list': () => ({
    items: [
      // T6 的 createdAt 是毫秒数；ISO 字符串也要能显示
      { id: 'daily/2026-12-15', kind: 'daily', createdAt: Date.parse('2026-12-15T01:00:00Z'), bytes: 1000 },
      { id: 'pre-import-20261216-090000', kind: 'pre-import', createdAt: '2026-12-16T01:00:00Z', bytes: 2000 },
    ],
  }),
  'fs.snapshots.restore': () => ({ restored: true, preRestoreId: 'pre-restore-20261216-101010' }),
  // T7 SpeechBridge 的回复结构
  'speech.availability': () => ({ lang: 'en-US', status: 'available', authorized: true, permissions: { speech: 'authorized', microphone: 'granted' } }),
  'logs.export': () => ({ shared: true }),
};

const sectionOf = (panel, key) => panel.querySelector(`[data-ap-section="${key}"]`);

async function openPanel(win) {
  const tab = win.document.querySelector('.tab[data-tab="appinfo"]');
  assert.ok(tab, '应注册 appinfo 标签');
  tab.click();
  const panel = win.document.getElementById('feat-appinfo');
  // onShow 里异步渲染：等所有分区结束
  for (let i = 0; i < 50; i++) {
    const loading = panel.querySelectorAll('[data-ap-state="loading"]');
    if (panel.querySelectorAll('[data-ap-section]').length && !loading.length) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return panel;
}

async function appPanelSuite() {
  console.log('二、app-panel × 假桥 + 最小 DOM');

  await test('注册时机：document start 时 NCE 不存在，DOMContentLoaded 时注册到「我的」组', async () => {
    const win = makeWindow({ app: fakeApp(OK_HANDLERS), withNce: false });
    const state = appPanel.install(win);
    assert.strictEqual(win.registered.length, 0, 'document start 时不能注册');
    win.NCE = win._NCE; // app.js 执行完
    win.document.fire('DOMContentLoaded');
    assert.strictEqual(state.registered, true);
    assert.strictEqual(state.when, 'DOMContentLoaded');
    assert.strictEqual(win.registered.length, 1);
    assert.strictEqual(win.registered[0].id, 'appinfo');
    assert.strictEqual(win.registered[0].label, 'App 信息');
    const tab = win.document.querySelector('.tab[data-tab="appinfo"]');
    assert.strictEqual(tab.parentNode.getAttribute('data-group'), 'mine');
    assert.ok(win.document.getElementById('nce-app-panel-style'), '样式只注入一次');
  });

  await test('注册时机：DOMContentLoaded 时 NCE 仍没有，load 时再注册', async () => {
    const win = makeWindow({ app: fakeApp(OK_HANDLERS), withNce: false });
    const state = appPanel.install(win);
    win.document.fire('DOMContentLoaded');
    assert.strictEqual(win.registered.length, 0);
    win.NCE = win._NCE;
    win.fire('load');
    assert.strictEqual(state.when, 'load');
    assert.strictEqual(win.registered.length, 1);
  });

  await test('网页版（没有 __NCE_APP__）完全不注册', async () => {
    const win = makeWindow({ app: undefined });
    const state = appPanel.install(win);
    win.document.fire('DOMContentLoaded');
    win.fire('load');
    assert.strictEqual(win.registered.length, 0);
    assert.strictEqual(state.registered, false);
    assert.strictEqual(appPanel.register(win), null);
  });

  await test('页面已解析完时立即注册', async () => {
    const win = makeWindow({ app: fakeApp(OK_HANDLERS), readyState: 'interactive' });
    const state = appPanel.install(win);
    assert.strictEqual(state.when, 'immediate');
    assert.strictEqual(win.registered.length, 1);
  });

  await test('全部可用：8 个分区都渲染，内容正确', async () => {
    const app = fakeApp(OK_HANDLERS);
    const win = makeWindow({ app, readyState: 'interactive' });
    appPanel.install(win);
    const panel = await openPanel(win);
    const states = panel.querySelectorAll('[data-ap-section]').map((s) => `${s.getAttribute('data-ap-section')}=${s.getAttribute('data-ap-state')}`);
    assert.deepStrictEqual(states, ['version=ok', 'perf=ok', 'storage=ok', 'commits=ok', 'snapshots=ok', 'speech=ok', 'voices=ok', 'logs=ok']);
    assert.match(sectionOf(panel, 'version').textContent, /c73c07d\.abcdef123456/);
    assert.match(sectionOf(panel, 'version').textContent, /iPhone18,3/);
    assert.match(sectionOf(panel, 'perf').textContent, /接口 P95250 ms/);
    assert.match(sectionOf(panel, 'perf').textContent, /boot → 就绪416 ms/);
    assert.match(sectionOf(panel, 'storage').textContent, /3\.0 MB/);
    assert.match(sectionOf(panel, 'commits').textContent, /待落盘批次0/);
    const buttons = sectionOf(panel, 'snapshots').querySelectorAll('button[data-ap-snapshot]');
    assert.deepStrictEqual(buttons.map((b) => b.getAttribute('data-ap-snapshot')), ['pre-import-20261216-090000', 'daily/2026-12-15'], '新的在前');
    assert.match(sectionOf(panel, 'snapshots').textContent, /导入前 · 2026-12-16/);
    assert.match(sectionOf(panel, 'snapshots').textContent, /每日 · 2026-12-15/);
    assert.match(sectionOf(panel, 'speech').textContent, /离线识别可用/);
    assert.match(sectionOf(panel, 'speech').textContent, /麦克风权限已允许/);
    assert.ok(!sectionOf(panel, 'speech').querySelector('[data-ap-role="speech-guide"]'), '可用时不显示指引');
    assert.strictEqual(sectionOf(panel, 'voices').querySelectorAll('li').length, 2, '只列英文声音');
    assert.ok(!panel.textContent.includes('暂不可用'));
  });

  await test('E_TODO：存储、快照、语音识别显示「暂不可用」和错误码，其余照常', async () => {
    const handlers = { 'env.info': OK_HANDLERS['env.info'], 'logs.export': OK_HANDLERS['logs.export'] };
    const win = makeWindow({ app: fakeApp(handlers), readyState: 'complete' });
    appPanel.install(win);
    const panel = await openPanel(win);
    for (const key of ['storage', 'snapshots', 'speech']) {
      const section = sectionOf(panel, key);
      assert.strictEqual(section.getAttribute('data-ap-state'), 'unavailable', key);
      assert.strictEqual(section.getAttribute('data-ap-code'), 'E_TODO', key);
      assert.match(section.textContent, /暂不可用（E_TODO）/, key);
    }
    for (const key of ['version', 'perf', 'commits', 'voices', 'logs']) {
      assert.strictEqual(sectionOf(panel, key).getAttribute('data-ap-state'), 'ok', key);
    }
  });

  await test('没有 metrics、bridge 全部报错、没有 speechSynthesis 时也不会崩', async () => {
    const app = fakeApp({});
    app.metrics = null;
    app.state = 'fatal';
    app.error = { message: '用户数据包缺少 fresh 标记' };
    const win = makeWindow({ app, readyState: 'complete' });
    delete win.speechSynthesis;
    appPanel.install(win);
    const panel = await openPanel(win);
    assert.strictEqual(sectionOf(panel, 'version').getAttribute('data-ap-state'), 'partial');
    assert.match(sectionOf(panel, 'version').textContent, /启动失败/);
    assert.match(sectionOf(panel, 'commits').textContent, /fresh 标记/);
    assert.strictEqual(sectionOf(panel, 'voices').getAttribute('data-ap-code'), 'E_UNSUPPORTED');
    assert.strictEqual(panel.querySelectorAll('[data-ap-state="loading"]').length, 0);
  });

  await test('恢复快照：先确认，取消不调用；确认后调用 restore、禁用按钮，原生没 reload 时兜底整页刷新', async () => {
    const app = fakeApp(OK_HANDLERS);
    const win = makeWindow({ app, readyState: 'complete' });
    let reloads = 0;
    win.location = { reload: () => reloads++ };
    const panel = win.document.createElement('section');
    win.document.body.appendChild(panel);
    await appPanel.render(panel, { win, app, reloadFallbackMs: 5 });
    const buttons = sectionOf(panel, 'snapshots').querySelectorAll('button[data-ap-snapshot]');
    win.confirmAnswers.push(false);
    buttons[1].click();
    assert.strictEqual(win.confirmTexts.length, 1);
    assert.match(win.confirmTexts[0], /每日 · 2026-12-15/);
    assert.ok(!app.calls.some((c) => c.op === 'fs.snapshots.restore'), '取消时不能调用 restore');
    win.confirmAnswers.push(true);
    buttons[0].click();
    assert.ok(buttons.every((b) => b.disabled), '恢复中禁用所有恢复按钮');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const restore = app.calls.find((c) => c.op === 'fs.snapshots.restore');
    assert.deepStrictEqual(restore.args, { id: 'pre-import-20261216-090000' });
    assert.ok(restore.opts.timeoutMs > 300000, '恢复的超时要长于原生看门狗（300 s），让原生的 E_TIMEOUT 显示出来');
    assert.match(sectionOf(panel, 'snapshots').querySelector('[data-ap-role="restore-msg"]').textContent, /已恢复，恢复前的数据已另存为快照 pre-restore-20261216-101010/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(reloads, 1, '兜底整页刷新一次');
  });

  await test('恢复失败：显示错误码，按钮恢复可点', async () => {
    const handlers = Object.assign({}, OK_HANDLERS, {
      'fs.snapshots.restore': () => {
        const error = new Error('快照不存在');
        error.code = 'E_NOT_FOUND';
        throw error;
      },
    });
    const win = makeWindow({ app: fakeApp(handlers), readyState: 'complete' });
    appPanel.install(win);
    const panel = await openPanel(win);
    const buttons = sectionOf(panel, 'snapshots').querySelectorAll('button[data-ap-snapshot]');
    buttons[0].click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(sectionOf(panel, 'snapshots').querySelector('[data-ap-role="restore-msg"]').textContent, /恢复失败（E_NOT_FOUND）.*当前数据没有改动/);
    assert.ok(buttons.every((b) => !b.disabled));
  });

  await test('恢复超时：说明结果未知、请重新打开 App 查看，不说「没有改动」；按钮保持禁用，免得再排一次恢复', async () => {
    const handlers = Object.assign({}, OK_HANDLERS, {
      'fs.snapshots.restore': () => {
        throw Object.assign(new Error('操作 fs.snapshots.restore 超时（300 秒内没有返回）'), { code: 'E_TIMEOUT' });
      },
    });
    const win = makeWindow({ app: fakeApp(handlers), readyState: 'complete' });
    appPanel.install(win);
    const panel = await openPanel(win);
    const buttons = sectionOf(panel, 'snapshots').querySelectorAll('button[data-ap-snapshot]');
    buttons[0].click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const text = sectionOf(panel, 'snapshots').querySelector('[data-ap-role="restore-msg"]').textContent;
    assert.match(text, /不知道有没有成功.*重新打开/);
    assert.doesNotMatch(text, /恢复失败|没有改动/);
    assert.ok(buttons.every((b) => b.disabled));
  });

  await test('语音识别不可用、权限被拒：显示原因和设置指引', async () => {
    const handlers = Object.assign({}, OK_HANDLERS, {
      'speech.availability': () => ({
        lang: 'en-US',
        status: 'unavailable',
        reason: 'on-device-unsupported',
        authorized: false,
        permissions: { speech: 'denied', microphone: 'granted' },
      }),
    });
    const win = makeWindow({ app: fakeApp(handlers), readyState: 'complete' });
    appPanel.install(win);
    const panel = await openPanel(win);
    const guide = sectionOf(panel, 'speech').querySelector('[data-ap-role="speech-guide"]');
    assert.ok(guide, '应显示指引');
    assert.match(guide.textContent, /隐私与安全性/);
    assert.match(guide.textContent, /听写语言/);
    assert.match(sectionOf(panel, 'speech').textContent, /还没有英语（美国）的离线识别模型/);
    assert.match(sectionOf(panel, 'speech').textContent, /语音识别权限已拒绝/);
  });

  await test('语音识别可用、权限还没询问：不显示设置指引', async () => {
    const handlers = Object.assign({}, OK_HANDLERS, {
      'speech.availability': () => ({
        lang: 'en-US',
        status: 'available',
        authorized: false,
        permissions: { speech: 'notDetermined', microphone: 'undetermined' },
      }),
    });
    const win = makeWindow({ app: fakeApp(handlers), readyState: 'complete' });
    appPanel.install(win);
    const panel = await openPanel(win);
    assert.ok(!sectionOf(panel, 'speech').querySelector('[data-ap-role="speech-guide"]'));
    assert.match(sectionOf(panel, 'speech').textContent, /还没询问/);
  });

  await test('导出日志：不设超时；失败时显示错误码', async () => {
    const handlers = Object.assign({}, OK_HANDLERS, {
      'logs.export': () => {
        const error = new Error('还没有日志文件');
        error.code = 'E_IO';
        throw error;
      },
    });
    const app = fakeApp(handlers);
    const win = makeWindow({ app, readyState: 'complete' });
    appPanel.install(win);
    const panel = await openPanel(win);
    sectionOf(panel, 'logs').querySelector('[data-ap-role="logs-export"]').click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.strictEqual(app.calls.find((c) => c.op === 'logs.export').opts.timeoutMs, 0);
    assert.match(sectionOf(panel, 'logs').querySelector('[data-ap-role="logs-msg"]').textContent, /暂不可用（E_IO）/);
  });

  await test('没有 __NCE_APP__.bridge 时直接走 messageHandlers，并解析 "<CODE>: 说明"', async () => {
    const app = fakeApp({});
    delete app.bridge;
    const win = makeWindow({ app, readyState: 'complete' });
    win.webkit = {
      messageHandlers: {
        nce: {
          postMessage(message) {
            if (message.op === 'env.info') return Promise.resolve({ model: 'raw-model' });
            return Promise.reject(new Error('E_TODO: TODO(T6)：fs.stats 尚未实现'));
          },
        },
      },
    };
    appPanel.install(win);
    const panel = await openPanel(win);
    assert.match(sectionOf(panel, 'version').textContent, /raw-model/);
    assert.strictEqual(sectionOf(panel, 'storage').getAttribute('data-ap-code'), 'E_TODO');
  });
}

// ---------------------------------------------------------------------------
// boot.js 的 fatal 遮罩
// ---------------------------------------------------------------------------
/** 起一个读不到内容包的 boot（→ fatal），桥用 bridge-client 的假桥 */
async function bootFatal(handlers) {
  const doc = createDocument({ readyState: 'complete' });
  const quiet = { error() {}, warn() {}, log() {} };
  const win = {
    document: doc,
    navigator: {},
    console: quiet,
    performance,
    URL,
    Request,
    Response,
    Headers,
    reloads: 0,
    confirmAnswers: [],
    confirmTexts: [],
    location: { href: 'app://localhost/index.html', origin: 'app://localhost', protocol: 'app:', host: 'localhost' },
    confirm(text) {
      this.confirmTexts.push(text);
      return this.confirmAnswers.length ? this.confirmAnswers.shift() : true;
    },
    addEventListener() {},
    removeEventListener() {},
    // 内容包读不到：启动失败进 fatal（overlay 装载失败的各种情形由 test:app-runtime 覆盖）
    fetch: async () => new Response('missing', { status: 500 }),
  };
  win.location.reload = () => win.reloads++;
  const bridge = RUNTIME_LIB.bridgeClient.createFakeBridge(Object.assign({ 'env.info': () => ({}), log: () => null }, handlers));
  const app = bootLib.boot(win, { lib: RUNTIME_LIB, bridge });
  await app.ready.catch(() => {});
  assert.strictEqual(app.state, 'fatal');
  const overlay = doc.getElementById('nce-app-fatal');
  assert.ok(overlay, '应显示 fatal 遮罩');
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  const ops = () => bridge.calls.map((c) => c.op).filter((op) => op !== 'log' && op !== 'env.info');
  return { win, app, bridge, overlay, settle, ops, msg: () => overlay.querySelector('[data-role="fatal-msg"]').textContent };
}

const SNAPSHOT_ITEMS = [
  { id: 'daily/2026-12-15', kind: 'daily', createdAt: Date.parse('2026-12-15T01:00:00Z'), bytes: 1048576 },
  { id: 'pre-import-20261216-090000', kind: 'pre-import', createdAt: Date.parse('2026-12-16T01:00:00Z'), bytes: 2097152 },
];

async function fatalOverlaySuite() {
  console.log('三、boot.js 的 fatal 遮罩');

  await test('遮罩有「重试」「查看快照并恢复」「导出日志」，文案仍说明数据在手机里', async () => {
    const rt = await bootFatal({});
    const roles = rt.overlay.querySelectorAll('button').map((b) => b.getAttribute('data-role'));
    assert.deepStrictEqual(roles, ['fatal-retry', 'fatal-snapshots', 'fatal-logs']);
    assert.match(rt.overlay.textContent, /学习数据仍在手机里/);
    rt.overlay.querySelector('[data-role="fatal-retry"]').click();
    assert.strictEqual(rt.win.reloads, 1);
  });

  await test('查看快照：直接调 fs.snapshots.list，新的在前；确认后 fs.snapshots.restore，取消不调用', async () => {
    const rt = await bootFatal({
      'fs.snapshots.list': () => ({ items: SNAPSHOT_ITEMS }),
      'fs.snapshots.restore': (args) => ({ restored: true, preRestoreId: 'pre-restore-20261216-120000', echo: args.id }),
    });
    rt.overlay.querySelector('[data-role="fatal-snapshots"]').click();
    await rt.settle();
    const buttons = rt.overlay.querySelectorAll('button[data-snapshot]');
    assert.deepStrictEqual(buttons.map((b) => b.getAttribute('data-snapshot')), ['pre-import-20261216-090000', 'daily/2026-12-15']);
    assert.match(rt.overlay.textContent, /导入前 · 2026-12-16/);
    rt.win.confirmAnswers.push(false);
    buttons[1].click();
    await rt.settle();
    assert.ok(!rt.ops().includes('fs.snapshots.restore'), '取消时不调用 restore');
    assert.match(rt.win.confirmTexts[0], /每日 · 2026-12-15/);
    buttons[1].click();
    assert.ok(buttons.every((b) => b.disabled), '恢复中禁用按钮');
    await rt.settle();
    const restore = rt.bridge.calls.find((c) => c.op === 'fs.snapshots.restore');
    assert.deepStrictEqual(restore.args, { id: 'daily/2026-12-15' });
    assert.match(rt.msg(), /已恢复，恢复前的数据已另存为快照 pre-restore-20261216-120000/);
  });

  await test('恢复失败：显示错误码，按钮恢复可点', async () => {
    const rt = await bootFatal({
      'fs.snapshots.list': () => ({ items: SNAPSHOT_ITEMS }),
      'fs.snapshots.restore': () => {
        throw Object.assign(new Error('快照不存在'), { code: 'E_NOT_FOUND' });
      },
    });
    rt.overlay.querySelector('[data-role="fatal-snapshots"]').click();
    await rt.settle();
    const buttons = rt.overlay.querySelectorAll('button[data-snapshot]');
    buttons[0].click();
    await rt.settle();
    assert.match(rt.msg(), /恢复失败（E_NOT_FOUND）：快照不存在。当前数据没有改动/);
    assert.ok(buttons.every((b) => !b.disabled));
  });

  await test('恢复超时：说明结果未知、请重新打开 App 查看；按钮保持禁用', async () => {
    const rt = await bootFatal({
      'fs.snapshots.list': () => ({ items: SNAPSHOT_ITEMS }),
      'fs.snapshots.restore': () => {
        throw Object.assign(new Error('操作 fs.snapshots.restore 超时（300 秒内没有返回）'), { code: 'E_TIMEOUT' });
      },
    });
    rt.overlay.querySelector('[data-role="fatal-snapshots"]').click();
    await rt.settle();
    const buttons = rt.overlay.querySelectorAll('button[data-snapshot]');
    buttons[0].click();
    await rt.settle();
    assert.match(rt.msg(), /不知道有没有成功.*重新打开/);
    assert.doesNotMatch(rt.msg(), /恢复失败|没有改动/);
    assert.ok(buttons.every((b) => b.disabled));
  });

  await test('快照列表读取失败、没有快照时给出说明', async () => {
    const failing = await bootFatal({
      'fs.snapshots.list': () => {
        throw Object.assign(new Error('读不到快照目录'), { code: 'E_IO' });
      },
    });
    failing.overlay.querySelector('[data-role="fatal-snapshots"]').click();
    await failing.settle();
    assert.match(failing.msg(), /读取快照失败（E_IO）/);
    const empty = await bootFatal({ 'fs.snapshots.list': () => ({ items: [] }) });
    empty.overlay.querySelector('[data-role="fatal-snapshots"]').click();
    await empty.settle();
    assert.match(empty.msg(), /还没有快照/);
  });

  await test('导出日志：直接调 logs.export，成功和失败都有提示', async () => {
    const ok = await bootFatal({ 'logs.export': () => ({ shared: true }) });
    ok.overlay.querySelector('[data-role="fatal-logs"]').click();
    await ok.settle();
    assert.deepStrictEqual(ok.ops(), ['logs.export']);
    assert.match(ok.msg(), /日志已导出/);
    const bad = await bootFatal({
      'logs.export': () => {
        throw Object.assign(new Error('还没有日志文件'), { code: 'E_IO' });
      },
    });
    bad.overlay.querySelector('[data-role="fatal-logs"]').click();
    await bad.settle();
    assert.match(bad.msg(), /导出日志失败（E_IO）：还没有日志文件/);
  });
}

(async () => {
  await selftestSuite();
  await appPanelSuite();
  await fatalOverlaySuite();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
