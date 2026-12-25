'use strict';
/*
 * iOS 离线 App 运行时 —— mini-express、原生桥客户端、本地 API、fetch 拦截、启动流程，以及与真实 Express 的对拍
 * （依据 docs/design/ios-standalone-app-20261216.md §3.3、§3.5、§4.6、§5.3、§8.3、§8.4、§9、§14.3 T5）
 *
 * 运行：node scripts/test-app-runtime.js      有失败时退出码 1
 *   NCE_APP_RUNTIME_PORT=3893   对照 Express 的端口（默认 3893，被占用时自动换一个空闲端口）
 *   NCE_APP_RUNTIME_VERBOSE=1   逐条打印对拍请求
 *
 * 覆盖：
 *   1. mini-express：注册顺序、路径语义（大小写、尾斜杠、参数解码）、HEAD、query（重复键、+、坏编码）、
 *      express.json 的 400/413/415 语义、res.send/json 的 Content-Type、错误中间件、next('route')、async 拒绝、超时、404/500 文案。
 *   2. bridge-client：成功、"<CODE>: <说明>" 错误、超时、非 App 环境、不可序列化参数、无 reply 的回复通道、事件。
 *   3. local-api：fetch 拦截范围、各种请求体、Response 构造、AbortSignal、串行、先落盘再响应、失败重试与退避、卸载前落盘。
 *   4. boot（真实 App 路径：buildPack → pack-format → VFS → 加载器 → mini-express → local-api → 假原生桥 + 假 window）：
 *      __NCE_APP__、onLine、nce_pid、启动前请求排队、首启写入在 ready 前落盘、重启后数据还在；
 *      commit 延迟 300 ms 时响应晚于落盘；commit 失败时响应成功 + 重试队列非空 + degraded；commit 超时；
 *      overlay 装载失败（6 种）→ fatal、/api 全部 reject、零 commit；core.js 失败 → fatal；导入前快照；
 *      切档案同步 nce-app:pid 与 nce_pid；档案 id 自愈；卸载前落盘；console.error 转发原生日志。
 *   5. 对拍：仓库内容复制到临时目录（不带 profiles、backups），子进程起真实 Express（隔离数据目录）；
 *      同一份请求语料在本进程的 App 运行时上跑一遍，逐条比较状态码、Content-Type、Content-Disposition 和 JSON。
 *      两边每个请求都固定同一个时钟、随机数种子和 UUID 序列（Express 用 -r 预加载、按请求头设置），
 *      所以随机出题、时间戳、新建档案的 id 都能逐字比较；另按设计做归一化（去掉 id/ts/createdAt/exportedAt，
 *      带 id 的数组和选项数组排序）后比较。最后比较两边落盘的 data/profiles 与 lesson-texts.json。
 *
 * 【隔离】不写仓库：App 运行时全在内存（假原生存储是一个 Map）；Express 在系统临时目录的副本里运行，
 *   结束时只停自己启动的子进程（记录 PID），并删除临时目录。
 */

const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const miniExpress = require('../ios/runtime/mini-express.js');
const localApiLib = require('../ios/runtime/local-api.js');
const bridgeClient = require('../ios/runtime/bridge-client.js');
const bootLib = require('../ios/runtime/boot.js');
const packFormat = require('../ios/runtime/pack-format.js');
const vfsLib = require('../ios/runtime/vfs.js');
const nodeShims = require('../ios/runtime/node-shims.js');
const cjsLoader = require('../ios/runtime/cjs-loader.js');
const { buildPack } = require('./ios-stage.js');

// boot 从 window.__NCE_APP_LIB__ 取各模块；测试直接注入同一组模块
const LIB = { bridgeClient, packFormat, cjsLoader, vfs: vfsLib, nodeShims, miniExpress, localApi: localApiLib };
const VERBOSE = process.env.NCE_APP_RUNTIME_VERBOSE === '1';
const PID_KEY = 'nce-app:pid';

// ======================================================================
// 小工具
// ======================================================================
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => performance.now();
const silentLogger = { error() {}, warn() {}, log() {}, info() {} };

async function waitFor(cond, timeoutMs, what) {
  const t0 = now();
  while (!cond()) {
    if (now() - t0 > timeoutMs) throw new Error(`等待超时（${timeoutMs} ms）：${what}`);
    await delay(5);
  }
}

async function expectReject(promise, check, what) {
  let caught = null;
  try {
    await promise;
  } catch (e) {
    caught = e;
  }
  assert.ok(caught, `${what}：应当 reject，实际成功`);
  if (check) check(caught);
  return caught;
}

function coded(code, message) {
  return Object.assign(new Error(message), { code });
}

const readJson = async (res) => {
  const text = await res.text();
  return text ? JSON.parse(text) : null;
};

// ======================================================================
// 确定性：固定时钟、随机数、UUID（Express 子进程和本进程各装一份，源码共用，必须自包含）
// ======================================================================
function installDeterminism(globalObject, cryptoObject) {
  const RealDate = globalObject.Date;
  const realRandom = globalObject.Math.random;
  const state = { clock: null, seed: 0, rng: 0, uuids: 0 };
  // mulberry32：同一个种子在两个进程里产生同样的序列
  function seeded() {
    state.rng = (state.rng + 0x6d2b79f5) | 0;
    let t = Math.imul(state.rng ^ (state.rng >>> 15), 1 | state.rng);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function FakeDate(...args) {
    if (!new.target) return new RealDate(FakeDate.now()).toString();
    return args.length === 0 ? new RealDate(FakeDate.now()) : new RealDate(...args);
  }
  Object.setPrototypeOf(FakeDate, RealDate);
  FakeDate.prototype = RealDate.prototype;
  FakeDate.now = () => (state.clock === null ? RealDate.now() : state.clock);
  globalObject.Date = FakeDate;
  globalObject.Math.random = () => (state.clock === null ? realRandom() : seeded());
  const realUuid = typeof cryptoObject.randomUUID === 'function' ? cryptoObject.randomUUID.bind(cryptoObject) : null;
  cryptoObject.randomUUID = () => {
    if (state.clock === null && realUuid) return realUuid();
    state.uuids += 1;
    const hex = (n, width) => n.toString(16).padStart(width, '0').slice(-width);
    return `${hex(state.seed, 8)}-0000-4000-8000-${hex(state.uuids, 12)}`;
  };
  return {
    set(clock, seed) {
      state.clock = clock;
      state.seed = seed || 0;
      state.rng = state.seed;
      state.uuids = 0;
    },
    clear() {
      state.clock = null;
    },
  };
}

// ======================================================================
// pack：真实 buildPack（T3）
// ======================================================================
let builtPack = null;
function appPack() {
  if (!builtPack) builtPack = buildPack({ repoRoot: ROOT, validate: false });
  return builtPack;
}

// 在 app 包里替换某些模块的源码（模拟路由加载失败）
function patchedAppPack(replacements) {
  const decoded = packFormat.decode(appPack().buffer);
  const entries = decoded.manifest.entries.map((e) => ({
    path: e.path,
    kind: e.kind,
    text: Object.prototype.hasOwnProperty.call(replacements, e.path) ? replacements[e.path] : decoded.files.get(e.path),
  }));
  return packFormat.encode(entries, {
    kind: 'app',
    buildId: decoded.manifest.buildId + '.patched',
    fresh: null,
    root: decoded.manifest.root,
    excluded: decoded.manifest.excluded,
  });
}

// ======================================================================
// 假原生存储（T6 的替身）：overlay 是一个 Map，fs.commit 按 §8.4 的语义应用到它
// ======================================================================
function createNative(initial) {
  const native = {
    files: new Map(initial || []),
    exists: !!(initial && initial.size),
    commits: [], // { batchId, ops, startAt, doneAt, ok, error }
    snapshots: [],
    logs: [],
    commitHook: null, // async (args, record) → 抛带 code 的错误表示整批失败
    opHook: null, // (op) → 抛带 code 的错误表示这一条写不成
    legacy: false, // true：旧版原生，不认识 partial，遇错即停、整批报错
    snapshotHook: null,
    awaitingReload: false, // 同 OverlayStore.swift：恢复快照后、页面重新装载 overlay 之前拒绝 commit
  };
  native.applyOps = (ops) => {
    for (const op of ops) {
      if (op.op === 'write') {
        native.files.set(op.path, op.text);
        continue;
      }
      let moved = 0;
      if (native.files.has(op.from)) {
        native.files.set(op.to, native.files.get(op.from));
        native.files.delete(op.from);
        moved++;
      }
      for (const key of Array.from(native.files.keys())) {
        if (key.startsWith(op.from + '/')) {
          native.files.set(op.to + key.slice(op.from.length), native.files.get(key));
          native.files.delete(key);
          moved++;
        }
      }
      if (!moved) throw coded('E_NOT_FOUND', `rename 源不存在 ${op.from}`);
    }
    native.exists = true;
  };
  // 一条失败时的处理，同 OverlayStore.swift commitOnQueue：partial 时跳过它和依赖它的后续操作、其余照常执行，
  // 返回没执行的下标；没有 partial（或旧版原生）时遇错即停；一条都没执行成也按整批失败报错
  native.commitOps = (args) => {
    const partial = args.partial === true && !native.legacy;
    const related = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
    const blocked = [];
    const failed = [];
    args.ops.forEach((op, index) => {
      const paths = op.op === 'write' ? [op.path] : [op.from, op.to];
      try {
        if (paths.some((p) => blocked.some((b) => related(p, b)))) throw coded('E_IO', '依赖前面没写成的操作');
        if (native.opHook) native.opHook(op);
        native.applyOps([op]);
      } catch (e) {
        if (!partial) throw e;
        failed.push({ index, code: e.code || 'E_IO', message: e.message });
        blocked.push(...paths);
      }
    });
    if (failed.length && failed.length === args.ops.length) throw coded(failed[0].code, failed[0].message);
    return failed;
  };
  // GET /__native/fs/pack：排除 .trash/、*.tmp.*、*.corrupt.*（§5.2）
  native.overlayPack = () => {
    const entries = Array.from(native.files.keys())
      .filter((k) => !k.includes('/.trash/') && !k.includes('.tmp.') && !k.includes('.corrupt.'))
      .sort()
      .map((p) => ({ path: p, kind: 'data', text: native.files.get(p) }));
    return packFormat.encode(entries, { kind: 'overlay', fresh: !native.exists });
  };
  native.handlers = {
    'env.info': () => ({ appVersion: '1.0', build: '7', iosVersion: '26.0', model: 'test', launchCount: 1, selftest: null }),
    log: (args) => {
      native.logs.push(args);
      return null;
    },
    'fs.commit': async (args) => {
      const record = { batchId: args.batchId, ops: args.ops, startAt: now(), doneAt: null, ok: false, error: null };
      let failed = [];
      native.commits.push(record);
      try {
        if (native.awaitingReload) throw coded('E_RESTORED', `快照刚恢复，页面重新加载之前不接受写入（批次 ${args.batchId} 已拒绝）`);
        if (native.commitHook) await native.commitHook(args, record);
        failed = native.commitOps(args);
      } catch (e) {
        record.error = e.code || 'E_NATIVE';
        record.doneAt = now();
        throw e;
      }
      record.doneAt = now();
      record.ok = failed.length === 0;
      return Object.assign({ batchId: args.batchId, bytes: 0 }, failed.length ? { failed } : null);
    },
    'fs.snapshots.restore': async (args) => {
      const snap = native.snapshots[Number(String(args.id).replace('snap-', '')) - 1];
      if (!snap) throw coded('E_NOT_FOUND', `快照不存在：${args.id}`);
      native.files = new Map(snap.files);
      native.awaitingReload = true; // 真实原生随后 reloadWebView()；新页面读 overlay 时解除
      return { restored: true, preRestoreId: 'pre-restore-test' };
    },
    'fs.snapshot': async (args) => {
      if (native.snapshotHook) await native.snapshotHook(args);
      native.snapshots.push({ reason: args.reason, afterCommits: native.commits.length, files: new Map(native.files) });
      return { id: `snap-${native.snapshots.length}`, path: 'Snapshots/test' };
    },
  };
  return native;
}

// ======================================================================
// 假 window（WKWebView 页面的最小替身）
// ======================================================================
function createEventTarget(target) {
  const listeners = new Map();
  target.addEventListener = (type, fn, options) => {
    const capture = options === true || !!(options && options.capture);
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push({ fn, capture });
  };
  target.removeEventListener = (type, fn) => {
    const list = listeners.get(type) || [];
    const i = list.findIndex((l) => l.fn === fn);
    if (i >= 0) list.splice(i, 1);
  };
  target.dispatchEvent = (event) => {
    const list = (listeners.get(event.type) || []).slice();
    const ordered = list.filter((l) => l.capture).concat(list.filter((l) => !l.capture));
    let stopped = false;
    event.stopImmediatePropagation = () => {
      stopped = true;
    };
    event.stopPropagation = event.stopPropagation || (() => {});
    for (const l of ordered) {
      if (stopped) break;
      l.fn.call(target, event);
    }
    return true;
  };
  return target;
}

function createFakeDocument() {
  function element(tag) {
    return {
      tagName: String(tag).toUpperCase(),
      id: '',
      style: {},
      attributes: {},
      children: [],
      parentNode: null,
      textContent: '',
      listeners: {},
      setAttribute(k, v) {
        this.attributes[k] = String(v);
      },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const i = this.children.indexOf(child);
        if (i >= 0) this.children.splice(i, 1);
        child.parentNode = null;
        return child;
      },
      addEventListener(type, fn) {
        this.listeners[type] = fn;
      },
    };
  }
  const body = element('body');
  const doc = createEventTarget({
    body,
    cookie: '',
    visibilityState: 'visible',
    createElement: element,
    getElementById(id) {
      const walk = (n) => {
        if (n.id === id) return n;
        for (const c of n.children) {
          const hit = walk(c);
          if (hit) return hit;
        }
        return null;
      };
      return walk(body);
    },
  });
  doc.textOf = (id) => {
    const node = doc.getElementById(id);
    if (!node) return null;
    const parts = [];
    const walk = (n) => {
      if (n.textContent) parts.push(n.textContent);
      n.children.forEach(walk);
    };
    walk(node);
    return parts.join('\n');
  };
  return doc;
}

function createStorage(init) {
  const map = new Map(Object.entries(init || {}));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    get length() {
      return map.size;
    },
    _map: map,
  };
}

function cookiePid(doc) {
  const m = String(doc.cookie || '').match(/(?:^|;\s*)nce_pid=([^;]+)/); // 与 public/js/profile-store.js 的读法一致
  return m ? decodeURIComponent(m[1]) : null;
}

// options：native、appPackBytes、overlayResponse(native, url)、storage、session
function createFakeWindow(options) {
  const o = options || {};
  const win = createEventTarget({});
  const lines = [];
  win.consoleLines = lines;
  win.console = {
    log: (...a) => lines.push(['log', a.join(' ')]),
    info: (...a) => lines.push(['info', a.join(' ')]),
    warn: (...a) => lines.push(['warn', a.join(' ')]),
    error: (...a) => lines.push(['error', a.join(' ')]),
  };
  win.location = {
    href: 'app://localhost/index.html',
    protocol: 'app:',
    host: 'localhost',
    origin: 'app://localhost',
    reloads: 0,
    reload() {
      this.reloads++;
    },
  };
  win.navigator = { onLine: false, userAgent: 'nce-test' };
  win.document = createFakeDocument();
  win.localStorage = o.storage || createStorage();
  win.sessionStorage = o.session || createStorage();
  win.performance = performance;
  win.Request = Request;
  win.Response = Response;
  win.Headers = Headers;
  win.URL = URL;
  win.nativeFetches = [];
  // 被 boot 替换之前的「原生 fetch」：/__app、/__native 由 scheme handler 提供，其余当静态资源
  win.fetch = async function nativeFetch(input) {
    if (this !== win && this !== undefined) throw new TypeError('Illegal invocation');
    const url = typeof input === 'string' ? input : input.url;
    win.nativeFetches.push(url);
    if (url === '/__app/content.pack') return new Response(o.appPackBytes || appPack().buffer, { status: 200 });
    if (url === '/__native/fs/pack') {
      if (o.overlayResponse) return o.overlayResponse(o.native, url);
      o.native.awaitingReload = false;
      return new Response(o.native.overlayPack(), {
        status: 200,
        headers: { 'X-NCE-Overlay': o.native.exists ? 'existing' : 'fresh' },
      });
    }
    return new Response('static:' + url, { status: 200, headers: { 'content-type': 'text/plain' } });
  };
  return win;
}

// 启动一个 App 运行时；waitReady=false 时不等 ready（测试排队）
async function startApp(options) {
  const o = options || {};
  const native = o.native || createNative();
  const bridge = bridgeClient.createFakeBridge(native.handlers);
  const win = createFakeWindow({
    native,
    appPackBytes: o.appPackBytes,
    overlayResponse: o.overlayResponse,
    storage: o.storage,
    session: o.session,
  });
  const app = bootLib.boot(win, { lib: LIB, bridge, localApiOptions: o.localApiOptions });
  const rt = {
    native,
    bridge,
    win,
    app,
    readyError: null,
    localApi: () => app._runtime && app._runtime.localApi,
    vfs: () => app._runtime && app._runtime.vfs,
    commitCalls: () => bridge.calls.filter((c) => c.op === 'fs.commit'),
    async request(method, url, body, headers) {
      const init = { method, headers: Object.assign({}, headers) };
      if (body !== undefined) {
        init.headers['Content-Type'] = init.headers['Content-Type'] || 'application/json';
        init.body = typeof body === 'string' ? body : JSON.stringify(body);
      }
      const res = await win.fetch(url, init);
      return { status: res.status, headers: res.headers, body: method === 'HEAD' ? null : await readJson(res) };
    },
    get(url) {
      return rt.request('GET', url);
    },
    post(url, body) {
      return rt.request('POST', url, body === undefined ? {} : body);
    },
  };
  if (o.waitReady !== false) {
    try {
      await app.ready;
    } catch (e) {
      rt.readyError = e;
    }
  }
  return rt;
}

// 原生持久层的内容应与 VFS 里会落盘的文件完全一致（不含 .trash：VFS 里 .trash 也在 overlayFiles 中，原生同样保留）
function assertNativeMatchesVfs(rt) {
  const expected = rt.vfs().overlayFiles();
  assert.deepStrictEqual(Array.from(rt.native.files.keys()).sort(), Array.from(expected.keys()).sort(), '原生存储的文件列表应与 VFS 一致');
  for (const [key, text] of expected) assert.strictEqual(rt.native.files.get(key), text, `原生存储 ${key} 的内容应与 VFS 一致`);
}

// ======================================================================
// 1. mini-express
// ======================================================================
function dispatcherWith(setup, options) {
  const router = miniExpress.Router();
  setup(router);
  return miniExpress.createDispatcher(Object.assign({ routers: [router], logger: silentLogger }, options));
}

function call(dispatcher, method, url, options) {
  const o = options || {};
  const headers = Object.assign({}, o.headers);
  let bodyText = null;
  if (o.json !== undefined) {
    headers['content-type'] = headers['content-type'] || 'application/json';
    bodyText = JSON.stringify(o.json);
  } else if (o.bodyText !== undefined) {
    bodyText = o.bodyText;
  }
  return dispatcher.handle({ method, url, headers, bodyText }).then((res) => {
    res.json = res.bodyText && /json/.test(res.headers['content-type'] || '') ? JSON.parse(res.bodyText) : null;
    return res;
  });
}

test('mini-express：按注册顺序匹配（/dialogue/stats 必须先于 /dialogue/:id），和 Express 一样', async () => {
  const right = dispatcherWith((r) => {
    r.get('/dialogue/stats', (req, res) => res.json({ hit: 'stats' }));
    r.get('/dialogue/:id', (req, res) => res.json({ hit: 'id', id: req.params.id }));
  });
  assert.deepStrictEqual((await call(right, 'GET', '/api/dialogue/stats')).json, { hit: 'stats' });
  assert.deepStrictEqual((await call(right, 'GET', '/api/dialogue/cafe-01')).json, { hit: 'id', id: 'cafe-01' });
  const wrong = dispatcherWith((r) => {
    r.get('/dialogue/:id', (req, res) => res.json({ hit: 'id', id: req.params.id }));
    r.get('/dialogue/stats', (req, res) => res.json({ hit: 'stats' }));
  });
  assert.deepStrictEqual((await call(wrong, 'GET', '/api/dialogue/stats')).json, { hit: 'id', id: 'stats' }, '反过来注册时 :id 截走 stats');
  // 多个 Router 按挂载顺序：前一个 Router 没匹配才轮到后一个
  const a = miniExpress.Router();
  a.get('/x', (req, res) => res.json({ from: 'a' }));
  const b = miniExpress.Router();
  b.get('/x', (req, res) => res.json({ from: 'b' }));
  b.get('/y', (req, res) => res.json({ from: 'b' }));
  const d = miniExpress.createDispatcher({ routers: [a, b], logger: silentLogger });
  assert.strictEqual((await call(d, 'GET', '/api/x')).json.from, 'a');
  assert.strictEqual((await call(d, 'GET', '/api/y')).json.from, 'b');
});

test('mini-express：路径不区分大小写、尾斜杠可有可无、参数解码；解码失败 500', async () => {
  const d = dispatcherWith((r) => {
    r.get('/lesson/:book/:lesson', (req, res) => res.json({ params: req.params, path: req.path, baseUrl: req.baseUrl, originalUrl: req.originalUrl }));
  });
  const ok = await call(d, 'GET', '/API/Lesson/1/%E4%B8%AD%20x/?q=1');
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual(ok.json.params, { book: '1', lesson: '中 x' });
  assert.strictEqual(ok.json.path, '/Lesson/1/%E4%B8%AD%20x/');
  assert.strictEqual(ok.json.baseUrl, '/API');
  assert.strictEqual(ok.json.originalUrl, '/API/Lesson/1/%E4%B8%AD%20x/?q=1');
  const bad = await call(d, 'GET', '/api/lesson/1/%E0%A4%A');
  assert.strictEqual(bad.status, 500);
  assert.deepStrictEqual(bad.json, { error: '服务器内部错误，详情见服务端日志' });
  const extra = await call(d, 'GET', '/api/lesson/1/2/3');
  assert.strictEqual(extra.status, 404);
  assert.deepStrictEqual(extra.json, { error: '接口不存在：GET /api/lesson/1/2/3' });
  // /api 本身、/apix 不是 /api 前缀
  assert.deepStrictEqual((await call(d, 'GET', '/api')).json, { error: '接口不存在：GET /api/' });
  const apix = await call(d, 'GET', '/apix/lesson/1/2');
  assert.strictEqual(apix.status, 404);
  assert.deepStrictEqual(apix.json, { error: '接口不存在：GET /apix/lesson/1/2' }, '不在 /api 下的请求走最后的兜底');
});

test('mini-express：HEAD 走 GET 路由、只回状态和头；未知方法 404', async () => {
  let ran = 0;
  const d = dispatcherWith((r) => {
    r.get('/stats', (req, res) => {
      ran++;
      res.json({ ok: true, method: req.method });
    });
    r.post('/only-post', (req, res) => res.json({ ok: true }));
  });
  const head = await call(d, 'HEAD', '/api/stats');
  assert.strictEqual(head.status, 200);
  assert.strictEqual(head.bodyText, '');
  assert.strictEqual(head.headers['content-type'], 'application/json; charset=utf-8');
  assert.strictEqual(ran, 1, 'HEAD 与 Express 一样会执行 GET 处理函数');
  const headPost = await call(d, 'HEAD', '/api/only-post');
  assert.strictEqual(headPost.status, 404);
  assert.strictEqual(headPost.bodyText, '');
  assert.deepStrictEqual((await call(d, 'PUT', '/api/stats')).json, { error: '接口不存在：PUT /api/stats' });
  assert.deepStrictEqual((await call(d, 'POST', '/api/stats', { json: {} })).json, { error: '接口不存在：POST /api/stats' });
});

test('mini-express：query 按 qs 平铺语义（重复键成数组、+ 是空格、坏编码保留原文、丢弃空键与 __proto__）', async () => {
  const d = dispatcherWith((r) => r.get('/q', (req, res) => res.json({ q: req.query, own: Object.keys(req.query) })));
  const r = await call(d, 'GET', '/api/q?a=1&a=2&a=3&b=x+y&c=%E0%A4%A&d&=e&__proto__=z&e=%E4%B8%AD');
  assert.deepStrictEqual(r.json.q, { a: ['1', '2', '3'], b: 'x y', c: '%E0%A4%A', d: '', e: '中' });
  assert.deepStrictEqual(r.json.own, ['a', 'b', 'c', 'd', 'e']);
  assert.deepStrictEqual((await call(d, 'GET', '/api/q')).json.q, {});
  assert.deepStrictEqual(miniExpress._internal.parseQuery('a[b]=1&a[]=2'), { 'a[b]': '1', 'a[]': '2' }, '不支持嵌套（前端没用到）');
});

test('mini-express：请求体与 express.json({limit:10mb}) 一致（默认 {}、非 JSON 忽略、strict、400、413、415）', async () => {
  const d = dispatcherWith((r) => r.post('/echo', (req, res) => res.json({ body: req.body })));
  assert.deepStrictEqual((await call(d, 'POST', '/api/echo', { json: { a: [1, '中'] } })).json, { body: { a: [1, '中'] } });
  assert.deepStrictEqual((await call(d, 'POST', '/api/echo')).json, { body: {} }, '没有请求体时 req.body 是 {}');
  assert.deepStrictEqual((await call(d, 'POST', '/api/echo', { bodyText: '{"a":1}', headers: { 'content-type': 'text/plain' } })).json, { body: {} });
  assert.deepStrictEqual((await call(d, 'POST', '/api/echo', { bodyText: '', headers: { 'content-type': 'application/json' } })).json, { body: {} });
  assert.deepStrictEqual((await call(d, 'POST', '/api/echo', { bodyText: '﻿  [1,2]', headers: { 'content-type': 'Application/JSON; charset=UTF-8' } })).json, { body: [1, 2] });
  const parseErr = { error: '请求体不是合法的 JSON' };
  for (const text of ['"str"', '123', 'null', '{bad', '[1,']) {
    const r = await call(d, 'POST', '/api/echo', { bodyText: text, headers: { 'content-type': 'application/json' } });
    assert.strictEqual(r.status, 400, text);
    assert.deepStrictEqual(r.json, parseErr, text);
  }
  const tooLarge = { error: '请求体过大（上限 10MB）' };
  const ascii = await call(d, 'POST', '/api/echo', { bodyText: '{"a":"' + 'x'.repeat(10 * 1024 * 1024) + '"}', headers: { 'content-type': 'application/json' } });
  assert.strictEqual(ascii.status, 413);
  assert.deepStrictEqual(ascii.json, tooLarge);
  // 按 UTF-8 字节数算：3.6M 个汉字的 length 不到上限，字节数超过
  const cjk = await call(d, 'POST', '/api/echo', { bodyText: '{"a":"' + '中'.repeat(3600000) + '"}', headers: { 'content-type': 'application/json' } });
  assert.strictEqual(cjk.status, 413);
  const justUnder = '{"a":"' + 'x'.repeat(10 * 1024 * 1024 - 8) + '"}';
  assert.strictEqual(miniExpress._internal.utf8Length(justUnder, Infinity), 10 * 1024 * 1024);
  assert.strictEqual((await call(d, 'POST', '/api/echo', { bodyText: justUnder, headers: { 'content-type': 'application/json' } })).status, 200, '恰好 10MB 不算超');
  // 不支持的 charset：body-parser 抛 415 错误，server.js 的错误处理器统一回 500
  const latin = await call(d, 'POST', '/api/echo', { bodyText: '{}', headers: { 'content-type': 'application/json; charset=latin1' } });
  assert.strictEqual(latin.status, 500);
});

test('mini-express：res.send / res.json / setHeader 的 Content-Type 与 Express 一致，204 去掉 body', async () => {
  const d = dispatcherWith((r) => {
    r.get('/html', (req, res) => res.send('<b>x</b>'));
    r.get('/attach', (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', 'attachment; filename="a.json"');
      res.send(JSON.stringify({ a: 1 }, null, 2));
    });
    r.get('/obj', (req, res) => res.send({ a: 1 }));
    r.get('/empty', (req, res) => res.status(204).json({ a: 1 }));
    r.get('/twice', (req, res) => {
      res.json({ first: true });
      res.json({ second: true });
    });
  });
  const html = await call(d, 'GET', '/api/html');
  assert.strictEqual(html.headers['content-type'], 'text/html; charset=utf-8');
  assert.strictEqual(html.bodyText, '<b>x</b>');
  const attach = await call(d, 'GET', '/api/attach');
  assert.strictEqual(attach.headers['content-type'], 'application/json; charset=utf-8');
  assert.strictEqual(attach.headers['content-disposition'], 'attachment; filename="a.json"');
  assert.strictEqual(attach.bodyText, '{\n  "a": 1\n}');
  assert.strictEqual((await call(d, 'GET', '/api/obj')).headers['content-type'], 'application/json; charset=utf-8');
  const empty = await call(d, 'GET', '/api/empty');
  assert.strictEqual(empty.status, 204);
  assert.strictEqual(empty.bodyText, '');
  assert.strictEqual(empty.headers['content-type'], undefined);
  const twice = await call(d, 'GET', '/api/twice');
  assert.deepStrictEqual(twice.json, { first: true }, '第二次响应抛错但不影响已发出的响应');
});

test('mini-express：错误中间件、next(err)、next("route")、async 拒绝、超时', async () => {
  const d = dispatcherWith(
    (r) => {
      r.get('/throw', () => {
        throw new Error('boom');
      });
      r.get('/next-err', (req, res, next) => next(new Error('x')));
      r.get(
        '/route',
        (req, res, next) => next('route'),
        (req, res) => res.json({ hit: 'second handler' })
      );
      r.get('/route', (req, res) => res.json({ hit: 'next route' }));
      r.get('/async', async () => {
        throw new Error('async boom');
      });
      r.get('/hang', () => {});
      r.get('/handled', (req, res, next) => next(Object.assign(new Error('teapot'), { status: 418 })));
      // eslint-disable-next-line no-unused-vars
      r.use((err, req, res, next) => {
        if (err.status === 418) return res.status(418).json({ error: err.message });
        next(err);
      });
    },
    { timeoutMs: 60 }
  );
  const internal = { error: '服务器内部错误，详情见服务端日志' };
  for (const p of ['/throw', '/next-err', '/async']) {
    const r = await call(d, 'GET', '/api' + p);
    assert.strictEqual(r.status, 500, p);
    assert.deepStrictEqual(r.json, internal, p);
  }
  assert.deepStrictEqual((await call(d, 'GET', '/api/route')).json, { hit: 'next route' });
  assert.deepStrictEqual((await call(d, 'GET', '/api/handled')).json, { error: 'teapot' });
  const t0 = now();
  const hang = await call(d, 'GET', '/api/hang');
  assert.strictEqual(hang.status, 500);
  assert.ok(now() - t0 >= 50, '处理函数不响应时等到超时才回 500');
});

test('mini-express：express() / json() / static() / Router.use 前缀与 listRoutes；不支持的路径语法直接报错', async () => {
  assert.strictEqual(typeof miniExpress, 'function');
  assert.strictEqual(miniExpress.express, miniExpress);
  const passthrough = miniExpress.json({ limit: '10mb' });
  let nexted = false;
  passthrough({}, {}, () => {
    nexted = true;
  });
  assert.ok(nexted, 'json() 是透传中间件（请求体由分发器统一解析）');
  assert.strictEqual(typeof miniExpress.static('public'), 'function');
  const app = miniExpress();
  assert.strictEqual(typeof app.listen, 'function');
  const inner = miniExpress.Router();
  inner.get('/info', (req, res) => res.json({ baseUrl: req.baseUrl, path: req.path }));
  const outer = miniExpress.Router();
  outer.use('/ielts', inner);
  outer.post('/grade', (req, res) => res.json({}));
  const d = miniExpress.createDispatcher({ routers: [outer], logger: silentLogger });
  assert.deepStrictEqual((await call(d, 'GET', '/api/ielts/info')).json, { baseUrl: '/api/ielts', path: '/info' });
  assert.deepStrictEqual(miniExpress.listRoutes(outer), [
    { method: 'GET', path: '/ielts/info' },
    { method: 'POST', path: '/grade' },
  ]);
  for (const p of ['/a/*', '/a/:id?', '/a/(\\d+)', '/a:id']) {
    assert.throws(() => miniExpress.Router().get(p, () => {}), TypeError, p);
  }
});

// ======================================================================
// 2. bridge-client
// ======================================================================
test('bridge-client：成功、"<CODE>: <说明>" 错误、超时、非 App 环境、不可序列化参数', async () => {
  const bridge = bridgeClient.createFakeBridge(
    {
      'env.info': () => ({ appVersion: '1.0' }),
      'fs.commit': () => {
        throw coded('E_NO_SPACE', '存储空间不足');
      },
      'speech.start': () => delay(80).then(() => ({ started: true })),
      'logs.export': () => delay(40).then(() => ({ shared: true })),
    },
    { defaultTimeoutMs: 20 }
  );
  assert.strictEqual(bridge.available, true);
  assert.deepStrictEqual(await bridge.call('env.info'), { appVersion: '1.0' });
  assert.deepStrictEqual(bridge.calls[0], { id: 1, op: 'env.info', args: null }, '消息形状 { id, op, args }');
  await expectReject(bridge.call('fs.commit', { batchId: 'b1', ops: [] }), (e) => {
    assert.strictEqual(e.code, 'E_NO_SPACE');
    assert.strictEqual(e.message, '存储空间不足');
    assert.strictEqual(e.op, 'fs.commit');
  }, '原生失败');
  await expectReject(bridge.call('speech.start', {}), (e) => assert.strictEqual(e.code, 'E_TIMEOUT'), '超时');
  assert.deepStrictEqual(await bridge.call('speech.start', {}, { timeoutMs: 500 }), { started: true }, '单次放宽超时');
  assert.deepStrictEqual(await bridge.call('logs.export'), { shared: true }, 'logs.export 默认不超时（等用户关掉分享面板）');
  await expectReject(bridge.call('env.info', { fn() {} }), (e) => assert.strictEqual(e.code, 'E_BAD_ARGS'), '不可序列化');
  await expectReject(bridge.call('nope.op'), (e) => assert.strictEqual(e.code, 'E_UNSUPPORTED'), '未知 op');

  const none = bridgeClient.createBridge({});
  assert.strictEqual(none.available, false);
  await expectReject(none.call('env.info'), (e) => assert.strictEqual(e.code, 'E_NO_BRIDGE'), '非 App 环境');
  assert.strictEqual(none.post('log', {}), false);

  const parsed = bridgeClient.parseReplyError('E_IO: 写入失败：No space', 'fs.commit');
  assert.strictEqual(parsed.code, 'E_IO');
  assert.strictEqual(parsed.message, '写入失败：No space');
  assert.strictEqual(bridgeClient.parseReplyError('随便什么').code, 'E_NATIVE');
});

test('bridge-client：不带 reply 的 handler 走 _emit("reply")；on/_emit 事件与监听器隔离', async () => {
  const bridge = bridgeClient.createFakeBridge(
    {
      'fs.stats': () => ({ files: 3 }),
      'fs.snapshot': () => {
        throw coded('E_IO', '复制失败');
      },
    },
    { withReply: false }
  );
  assert.deepStrictEqual(await bridge.call('fs.stats'), { files: 3 });
  await expectReject(bridge.call('fs.snapshot', { reason: 'manual' }), (e) => assert.strictEqual(e.code, 'E_IO'), '回复通道的错误');
  const got = [];
  const errors = [];
  const b2 = bridgeClient.createBridge({ webkit: { messageHandlers: { nce: { postMessage() {} } } } }, { onListenerError: (e) => errors.push(e) });
  b2.on('app', () => {
    throw new Error('坏监听器');
  });
  const off = b2.on('app', (p) => got.push(p.type));
  assert.strictEqual(b2._emit('app', { type: 'background' }), 2);
  off();
  b2._emit('app', { type: 'foreground' });
  assert.deepStrictEqual(got, ['background']);
  assert.strictEqual(errors.length, 2);
  assert.strictEqual(b2.post('log', { level: 'info', msg: 'x' }), true);
});

// ======================================================================
// 3. local-api：fetch 拦截与分发
// ======================================================================
function stubWindow() {
  const passed = [];
  const win = {
    location: { href: 'app://localhost/index.html', protocol: 'app:', host: 'localhost' },
    Request,
    Response,
    URL,
    fetch(input, init) {
      passed.push({ input, init, self: this });
      return Promise.resolve(new Response('native'));
    },
  };
  return { win, passed };
}

function okResult(obj) {
  return { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, bodyText: JSON.stringify(obj || { ok: true }) };
}

test('fetch 拦截：只接管同源 /api（大小写不敏感），其余原样交给原来的 fetch', async () => {
  const { win, passed } = stubWindow();
  const seen = [];
  const ic = localApiLib.installFetchInterceptor(win, {
    dispatch: (desc) => {
      seen.push(desc);
      return Promise.resolve(okResult());
    },
  });
  for (const u of ['/api/meta', '/API/meta?x=1&x=2', 'app://localhost/api', 'api/progress']) await win.fetch(u);
  assert.deepStrictEqual(seen.map((d) => d.url), ['/api/meta', '/API/meta?x=1&x=2', '/api', '/api/progress']);
  const outside = ['/apix', '/index.html', '/__app/content.pack', 'https://example.com/api/meta', 'app://other.host/api/meta', 'http://localhost/api/meta'];
  for (const u of outside) assert.strictEqual(await (await win.fetch(u)).text(), 'native', u);
  assert.deepStrictEqual(passed.map((p) => p.input), outside);
  assert.ok(passed.every((p) => p.self === win), '放行时以 window 为 this 调用原 fetch');
  // Request 对象输入
  await win.fetch(new Request('app://localhost/api/ui-state', { method: 'POST', body: '{"a":1}', headers: { 'Content-Type': 'application/json', 'X-Test': 'y' } }));
  const last = seen[seen.length - 1];
  assert.strictEqual(last.method, 'POST');
  assert.strictEqual(last.bodyText, '{"a":1}');
  assert.strictEqual(last.headers['content-type'], 'application/json');
  assert.strictEqual(last.headers['x-test'], 'y');
  ic.uninstall();
  assert.strictEqual(await (await win.fetch('/api/meta')).text(), 'native', 'uninstall 后恢复原 fetch');
});

test('fetch 拦截：请求体（字符串、URLSearchParams、FormData、Blob、无 body）按浏览器语义转成文本和 Content-Type', async () => {
  const { win } = stubWindow();
  const seen = [];
  localApiLib.installFetchInterceptor(win, { dispatch: (desc) => (seen.push(desc), Promise.resolve(okResult())) });
  await win.fetch('/api/a', { method: 'POST', body: new URLSearchParams({ a: '1', b: '中' }) });
  assert.strictEqual(seen[0].headers['content-type'], 'application/x-www-form-urlencoded;charset=UTF-8');
  assert.strictEqual(seen[0].bodyText, 'a=1&b=%E4%B8%AD');
  const form = new FormData();
  form.append('k', 'v');
  await win.fetch('/api/a', { method: 'POST', body: form });
  assert.match(seen[1].headers['content-type'], /^multipart\/form-data; boundary=/);
  assert.match(seen[1].bodyText, /name="k"\r\n\r\nv\r\n/);
  await win.fetch('/api/a', { method: 'POST', body: new Blob(['{"x":2}'], { type: 'application/json' }) });
  assert.strictEqual(seen[2].headers['content-type'], 'application/json');
  assert.strictEqual(seen[2].bodyText, '{"x":2}');
  await win.fetch('/api/a', { method: 'POST' });
  assert.strictEqual(seen[3].bodyText, '');
  await win.fetch('/api/a', { method: 'delete', body: '{"id":1}', headers: { 'content-type': 'application/json' } });
  assert.strictEqual(seen[4].method, 'DELETE');
  await win.fetch('/api/a');
  assert.strictEqual(seen[5].bodyText, null, 'GET 没有请求体');
  await expectReject(win.fetch('/api/a', { method: 'GET', body: 'x' }), (e) => assert.ok(e instanceof TypeError), 'GET 带 body');
  assert.strictEqual(seen.length, 6, 'GET 带 body 时不分发');
});

test('fetch 拦截：交给 dispatch 的顺序就是 fetch() 的调用顺序（POST 读请求体不会让后发的 GET 插队）', async () => {
  const { win } = stubWindow();
  const seen = [];
  localApiLib.installFetchInterceptor(win, { dispatch: (desc) => (seen.push(`${desc.method} ${desc.url}`), Promise.resolve(okResult())) });
  const big = new Blob(['{"a":"' + 'x'.repeat(200000) + '"}'], { type: 'application/json' });
  await Promise.all([
    win.fetch('/api/ui-state', { method: 'POST', body: big }),
    win.fetch('/api/ui-state'),
    win.fetch('/api/grade', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } }),
    win.fetch('/api/progress', { method: 'HEAD' }),
  ]);
  assert.deepStrictEqual(seen, ['POST /api/ui-state', 'GET /api/ui-state', 'POST /api/grade', 'HEAD /api/progress']);
  // 前一个请求失败（GET 带 body）不影响后面的请求
  await expectReject(win.fetch('/api/x', { method: 'GET', body: 'x' }), null, 'GET 带 body');
  await win.fetch('/api/after');
  assert.strictEqual(seen[seen.length - 1], 'GET /api/after');
});

test('fetch 拦截：返回标准 Response（状态、头、HEAD/204 无 body、非法状态码转 500）', async () => {
  const { win } = stubWindow();
  const results = [
    { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' }, bodyText: '{"error":"接口不存在：GET /api/x"}' },
    okResult({ a: 1 }),
    { status: 204, headers: {}, bodyText: '' },
    { status: 0, headers: {}, bodyText: 'x' },
  ];
  localApiLib.installFetchInterceptor(win, { dispatch: () => Promise.resolve(results.shift()) });
  const r404 = await win.fetch('/api/x');
  assert.strictEqual(r404.ok, false);
  assert.strictEqual(r404.status, 404);
  assert.strictEqual(r404.statusText, 'Not Found');
  assert.strictEqual(r404.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.deepStrictEqual(await r404.json(), { error: '接口不存在：GET /api/x' });
  const head = await win.fetch('/api/dialogue/stats', { method: 'HEAD', cache: 'no-store' });
  assert.strictEqual(head.status, 200);
  assert.strictEqual(head.body, null);
  assert.strictEqual((await win.fetch('/api/y')).body, null, '204 没有 body');
  const bad = await win.fetch('/api/z');
  assert.strictEqual(bad.status, 500);
  assert.match((await bad.json()).error, /无效的状态码/);
});

// local-api 的单元测试用最小运行时：假 loader（只有 routes/core.js）、假 VFS、假桥
function miniRuntime(options) {
  const o = options || {};
  const handled = [];
  let pending = [];
  let seq = 0;
  const vfs = {
    write(p, text) {
      pending.push({ op: 'write', path: p, text });
    },
    takeBatch() {
      if (!pending.length) return null;
      const ops = pending;
      pending = [];
      return { batchId: `b${++seq}`, ops };
    },
    restoreBatch(batch) {
      pending = batch.ops.concat(pending);
    },
    hasPending() {
      return pending.length > 0;
    },
  };
  const router = miniExpress.Router();
  router.post('/write', (req, res) => {
    handled.push('write:' + req.body.n);
    vfs.write('data/x.json', JSON.stringify(req.body));
    res.json({ ok: true, n: req.body.n });
  });
  router.get('/read', (req, res) => {
    handled.push('read');
    res.json({ ok: true });
  });
  const native = createNative();
  const bridge = bridgeClient.createFakeBridge(native.handlers);
  const states = [];
  const api = localApiLib.createLocalApi(
    Object.assign(
      {
        loader: { require: (id) => (id === '/nce/routes/core.js' ? router : null) },
        vfs,
        bridge,
        routeFiles: ['routes/core.js'],
        logger: silentLogger,
        log() {},
        onStateChange: (state, st) => states.push({ state, retryDelayMs: st.retryDelayMs, retryScheduled: st.retryScheduled }),
      },
      o
    )
  );
  return { api, vfs, native, bridge, handled, states };
}

const writeReq = (n, signal) => ({ method: 'POST', url: '/api/write', headers: { 'content-type': 'application/json' }, bodyText: JSON.stringify({ n }), signal });
const readReq = (signal) => ({ method: 'GET', url: '/api/read', headers: {}, bodyText: null, signal });

test('local-api：串行处理；写请求等落盘才返回，读请求不等；init 前分发报错', async () => {
  const m = miniRuntime();
  await expectReject(m.api.dispatch(readReq()), (e) => assert.match(e.message, /尚未初始化/), 'init 前');
  await m.api.init();
  assert.strictEqual(m.api.status().state, 'ready');
  m.native.commitHook = () => delay(120);
  const t0 = now();
  const w1 = m.api.dispatch(writeReq(1));
  const w2 = m.api.dispatch(writeReq(2));
  const r = m.api.dispatch(readReq());
  const r1 = await w1;
  const t1 = now();
  assert.strictEqual(r1.status, 200);
  assert.ok(m.native.commits[0].doneAt <= t1, '响应在落盘完成之后');
  assert.ok(t1 - t0 >= 110);
  await Promise.all([w2, r]);
  assert.deepStrictEqual(m.handled, ['write:1', 'write:2', 'read'], '按到达顺序执行');
  assert.strictEqual(m.native.commits.length, 2, '每个写请求一个批次');
  assert.ok(m.native.commits[0].doneAt <= m.native.commits[1].startAt, '第二个请求在第一个落盘之后才执行');
  const t2 = now();
  await m.api.dispatch(readReq());
  assert.ok(now() - t2 < 100, '没有写入的请求不等落盘');
  assert.strictEqual(m.native.commits.length, 2);
});

test('local-api：AbortSignal——排队时已中止的不执行；等落盘时中止，页面拿到 AbortError，落盘照常完成', async () => {
  const m = miniRuntime();
  await m.api.init();
  const aborted = new AbortController();
  aborted.abort();
  await expectReject(m.api.dispatch(writeReq(1, aborted.signal)), (e) => assert.strictEqual(e.name, 'AbortError'), '已中止');
  assert.deepStrictEqual(m.handled, []);
  // 走 fetch 拦截：等落盘期间中止
  const { win } = stubWindow();
  localApiLib.installFetchInterceptor(win, { dispatch: (desc) => m.api.dispatch(desc) });
  m.native.commitHook = () => delay(100);
  const ctrl = new AbortController();
  const p = win.fetch('/api/write', { method: 'POST', body: '{"n":2}', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal });
  await waitFor(() => m.native.commits.length === 1, 1000, '开始落盘');
  ctrl.abort();
  await expectReject(p, (e) => assert.strictEqual(e.name, 'AbortError'), '等落盘时中止');
  await waitFor(() => m.native.commits[0].ok, 1000, '落盘完成');
  assert.deepStrictEqual(m.handled, ['write:2']);
});

test('local-api：落盘失败时响应照常成功、批次进重试队列（1、2、4… 封顶退避）、degraded，重试成功回到 ready', async () => {
  const m = miniRuntime({ retryBaseMs: 15, retryMaxMs: 60 });
  await m.api.init();
  let failures = 5;
  m.native.commitHook = () => {
    if (failures-- > 0) throw coded('E_IO', '磁盘写入失败');
  };
  const res = await m.api.dispatch(writeReq(7));
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(JSON.parse(res.bodyText), { ok: true, n: 7 });
  const st = m.api.status();
  assert.strictEqual(st.state, 'degraded');
  assert.strictEqual(st.pendingWrites, true, '重试队列非空');
  assert.strictEqual(st.retryScheduled, true);
  assert.strictEqual(st.lastCommitError.code, 'E_IO');
  // degraded 期间的读请求不等别人的重试
  const t0 = now();
  await m.api.dispatch(readReq());
  assert.ok(now() - t0 < 50);
  await waitFor(() => m.api.status().state === 'ready', 3000, '重试成功');
  const delays = Array.from(new Set(m.states.filter((s) => s.retryScheduled).map((s) => s.retryDelayMs)));
  assert.deepStrictEqual(delays, [15, 30, 60], '退避按倍数增长并封顶');
  assert.strictEqual(m.native.files.get('data/x.json'), '{"n":7}');
  assert.strictEqual(m.api.status().pendingWrites, false);
});

test('local-api：落盘超过 commitWaitMs 先响应（degraded），提交完成后回到 ready；flushOnUnload 直接交给原生', async () => {
  const m = miniRuntime({ commitWaitMs: 40 });
  await m.api.init();
  m.native.commitHook = () => delay(200);
  const t0 = now();
  const res = await m.api.dispatch(writeReq(1));
  assert.strictEqual(res.status, 200);
  assert.ok(now() - t0 < 150, '最多等 commitWaitMs');
  assert.strictEqual(m.native.commits[0].doneAt, null, '响应时提交还没完成');
  assert.strictEqual(m.api.status().state, 'degraded');
  await waitFor(() => m.api.status().state === 'ready', 2000, '慢提交完成');
  // 卸载前落盘
  m.native.commitHook = () => {
    throw coded('E_IO', 'x');
  };
  await m.api.dispatch(writeReq(2));
  assert.strictEqual(m.api.status().pendingWrites, true);
  m.native.commitHook = null;
  const batch = m.api.flushOnUnload();
  assert.ok(batch && batch.ops.length === 1);
  await waitFor(() => m.native.files.get('data/x.json') === '{"n":2}', 1000, '卸载前的批次落盘');
  assert.strictEqual(m.api.flushOnUnload(), null, '没有改动时不发');
});

// 用真实 VFS 的最小运行时：m.save(fn) 在一次「请求」里改文件，随后按 local-api 的流程落盘
async function vfsRuntime(options) {
  const vfs = vfsLib.createVfs();
  vfs.mountBase(new Map([['data/meta.json', '{}']]));
  vfs.mountOverlay(new Map(), { fresh: true });
  vfs.mkdir('/nce/data/profiles/.trash', { recursive: true });
  vfs.mkdir('/nce/data/profiles/p2', { recursive: true });
  const m = miniRuntime(Object.assign({ vfs, retryBaseMs: 60000 }, options));
  await m.api.init();
  const write = (rel, text) => vfs.writeFile('/nce/' + rel, text);
  return Object.assign(m, { vfs, write, save: (fn) => (fn(), m.api.flush(2000)) });
}
const cannotWrite = (path) => (op) => {
  if (op.path === path) throw coded('E_IO', '写不成：' + path);
};

test('local-api：批次里有一条一直写不成，不影响其他文件落盘；失败的那条留着重试，degraded 保持，写成后恢复', async () => {
  const m = await vfsRuntime({ retryBaseMs: 20, retryMaxMs: 40 });
  m.native.opHook = cannotWrite('data/bad.json');
  const r = await m.save(() => {
    m.write('data/a.json', 'a1');
    m.write('data/bad.json', 'bad1');
    m.write('data/b.json', 'b1');
  });
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(Array.from(m.native.files), [['data/a.json', 'a1'], ['data/b.json', 'b1']], '坏操作前后的文件都落盘');
  let st = m.api.status();
  assert.strictEqual(st.state, 'degraded');
  assert.strictEqual(st.pendingWrites, true);
  assert.strictEqual(st.retryScheduled, true);
  assert.strictEqual(st.lastCommitError.code, 'E_IO');
  assert.match(st.lastCommitError.message, /bad\.json/);
  assert.strictEqual(st.lastCommitError.ops, 1, '只剩写不成的那一条');
  // 之后的学习记录：坏操作排在最前面也不挡路
  await m.save(() => m.write('data/c.json', 'c1'));
  await m.save(() => m.write('data/a.json', 'a2'));
  assert.strictEqual(m.native.files.get('data/c.json'), 'c1');
  assert.strictEqual(m.native.files.get('data/a.json'), 'a2');
  assert.strictEqual(m.api.status().state, 'degraded', '坏操作没写成之前横幅保持');
  // 已经写成的不重发
  await waitFor(() => m.native.commits.length >= 5, 2000, '定时重试');
  assert.deepStrictEqual(m.native.commits[4].ops.map((op) => op.path), ['data/bad.json']);
  // 同一文件以更新的内容为准
  m.write('data/bad.json', 'bad2');
  m.native.opHook = null;
  await waitFor(() => m.api.status().state === 'ready', 2000, '重试成功');
  assert.strictEqual(m.native.files.get('data/bad.json'), 'bad2');
  st = m.api.status();
  assert.strictEqual(st.pendingWrites, false);
  assert.strictEqual(st.retryScheduled, false);
});

test('local-api：依赖失败操作的改名和后续写入一起留下、不乱序；重试后结果和内存一致', async () => {
  const m = await vfsRuntime();
  await m.save(() => m.write('data/profiles/p2/old.json', 'old'));
  m.native.opHook = cannotWrite('data/profiles/p2/srs.json');
  await m.save(() => {
    m.write('data/profiles/p2/srs.json', 'srs');
    m.vfs.rename('/nce/data/profiles/p2', '/nce/data/profiles/.trash/p2-1'); // 要等 srs.json 写进去才能搬
    m.write('data/x.json', 'x');
  });
  assert.deepStrictEqual(Array.from(m.native.files), [['data/profiles/p2/old.json', 'old'], ['data/x.json', 'x']]);
  // 改名还没执行时，同名目录又有新写入：不能先落盘，否则会被后来的改名一起搬走
  await m.save(() => {
    m.vfs.mkdir('/nce/data/profiles/p2', { recursive: true });
    m.write('data/profiles/p2/new.json', 'new');
    m.write('data/y.json', 'y');
  });
  assert.strictEqual(m.native.files.has('data/profiles/p2/new.json'), false);
  assert.strictEqual(m.native.files.get('data/y.json'), 'y');
  m.native.opHook = null;
  await m.save(() => {});
  assertNativeMatchesVfs({ vfs: () => m.vfs, native: m.native });
  assert.strictEqual(m.native.files.get('data/profiles/.trash/p2-1/srs.json'), 'srs');
  assert.strictEqual(m.api.status().state, 'ready');
});

test('local-api：改名一直不成时，涉及它两端的写入都等着，无关的照常落盘', async () => {
  const m = await vfsRuntime();
  await m.save(() => m.write('data/profiles/p2/srs.json', 'v1'));
  m.native.opHook = (op) => {
    if (op.op === 'rename') throw coded('E_IO', '改名不成');
  };
  await m.save(() => {
    m.vfs.rename('/nce/data/profiles/p2', '/nce/data/profiles/.trash/p2-1');
    m.vfs.mkdir('/nce/data/profiles/p2', { recursive: true });
    m.write('data/profiles/p2/srs.json', 'v2');
    m.write('data/profiles/.trash/p2-1/note.json', 'n');
    m.write('data/z.json', 'z');
  });
  assert.deepStrictEqual(Array.from(m.native.files), [['data/profiles/p2/srs.json', 'v1'], ['data/z.json', 'z']]);
  m.native.opHook = null;
  await m.save(() => {});
  assert.deepStrictEqual(
    Object.fromEntries(m.native.files),
    { 'data/z.json': 'z', 'data/profiles/.trash/p2-1/srs.json': 'v1', 'data/profiles/.trash/p2-1/note.json': 'n', 'data/profiles/p2/srs.json': 'v2' },
  );
});

test('local-api：整批失败的错误码语义不变——E_NO_SPACE、E_PATH 整批留着重试；旧版原生不认识 partial 时也不丢', async () => {
  for (const [code, retryable] of [['E_NO_SPACE', true], ['E_PATH', false]]) {
    const m = await vfsRuntime();
    m.native.commitHook = () => {
      throw coded(code, '整批未执行');
    };
    await m.save(() => {
      m.write('data/a.json', 'a');
      m.write('data/b.json', 'b');
    });
    const st = m.api.status();
    assert.deepStrictEqual([st.lastCommitError.code, st.lastCommitError.retryable, st.lastCommitError.ops], [code, retryable, 2]);
    assert.strictEqual(st.state, 'degraded');
    assert.strictEqual(m.native.files.size, 0);
    m.native.commitHook = null;
    await m.save(() => {});
    assert.deepStrictEqual(Array.from(m.native.files.keys()), ['data/a.json', 'data/b.json']);
    assert.strictEqual(m.api.status().state, 'ready');
  }
  const old = await vfsRuntime();
  old.native.legacy = true;
  old.native.opHook = cannotWrite('data/bad.json');
  await old.save(() => {
    old.write('data/bad.json', 'bad');
    old.write('data/c.json', 'c');
  });
  assert.strictEqual(old.api.status().lastCommitError.ops, 2, '旧版原生报整批失败：整批留着');
  old.native.opHook = null;
  await old.save(() => {});
  assertNativeMatchesVfs({ vfs: () => old.vfs, native: old.native });
});

test('local-api：原生回复的 failed 看不懂时按整批失败处理，不能当成已落盘', async () => {
  for (const failed of ['x', [{ index: 5, code: 'E_IO', message: '' }], [{ code: 'E_IO' }], [null], { 0: {} }]) {
    const m = await vfsRuntime();
    const commit = m.native.handlers['fs.commit'];
    m.native.handlers['fs.commit'] = async (args) => ({ batchId: args.batchId, bytes: 0, failed });
    await m.save(() => {
      m.write('data/a.json', 'a');
      m.write('data/b.json', 'b');
    });
    assert.strictEqual(m.api.status().state, 'degraded', JSON.stringify(failed));
    assert.strictEqual(m.api.status().lastCommitError.ops, 2);
    m.native.handlers['fs.commit'] = commit;
    await m.save(() => {});
    assertNativeMatchesVfs({ vfs: () => m.vfs, native: m.native });
  }
});

test('local-api：页面卸载前的落盘也不被坏操作挡住', async () => {
  const m = await vfsRuntime();
  m.native.commitHook = () => {
    throw coded('E_IO', '暂时写不进');
  };
  await m.save(() => {
    m.write('data/bad.json', 'bad');
    m.write('data/a.json', 'a');
  });
  m.native.commitHook = null;
  m.native.opHook = cannotWrite('data/bad.json');
  assert.strictEqual(m.api.flushOnUnload().ops.length, 2);
  await waitFor(() => m.native.files.get('data/a.json') === 'a', 1000, '无关文件落盘');
});

test('local-api：快照恢复后原生拒绝旧页面的 commit——预期情况：响应照常、不重试、不 degraded、之后不再提交', async () => {
  const m = miniRuntime({ retryBaseMs: 10 });
  await m.api.init();
  assert.ok(localApiLib.isRestoreRejection(coded('E_IO', '快照刚恢复，页面重新加载之前不接受写入（批次 b1 已拒绝）')));
  assert.ok(!localApiLib.isRestoreRejection(coded('E_IO', '磁盘写入失败')));
  m.native.awaitingReload = true;
  const res = await m.api.dispatch(writeReq(1));
  assert.strictEqual(res.status, 200);
  const st = m.api.status();
  assert.strictEqual(st.state, 'ready', '不进入 degraded');
  assert.strictEqual(st.commitsSuspended, 'snapshot-restored');
  assert.strictEqual(st.retryScheduled, false, '不进重试队列');
  assert.strictEqual(st.pendingWrites, false);
  assert.ok(!m.states.some((x) => x.state === 'degraded'));
  const sent = m.native.commits.length;
  await m.api.dispatch(writeReq(2));
  assert.strictEqual(m.api.flushOnUnload(), null);
  await delay(30);
  assert.strictEqual(m.native.commits.length, sent, '之后的改动不再提交（页面即将重新加载）');
  assert.ok(!m.native.files.has('data/x.json'));
});

test('local-api：快照恢复后的拒绝按专用错误码 E_RESTORED 识别，旧版原生的 E_IO + 前缀仍兼容', async () => {
  const message = '快照刚恢复，页面重新加载之前不接受写入（批次 b1 已拒绝）';
  assert.ok(localApiLib.isRestoreRejection(coded('E_RESTORED', message)));
  assert.ok(localApiLib.isRestoreRejection(coded('E_RESTORED', '任意说明')), '按码识别，不看消息');
  assert.ok(localApiLib.isRestoreRejection(coded('E_IO', message)), '旧版原生');
  assert.ok(!localApiLib.isRestoreRejection(coded('E_PATH', message)), '别的码带同样前缀不算');
  assert.ok(!localApiLib.isRestoreRejection(null));
  // 旧版原生（E_IO + 前缀）端到端：照样停止提交、不重试、不 degraded
  const m = miniRuntime({ retryBaseMs: 10 });
  await m.api.init();
  m.native.commitHook = async (args) => {
    throw coded('E_IO', `快照刚恢复，页面重新加载之前不接受写入（批次 ${args.batchId} 已拒绝）`);
  };
  const res = await m.api.dispatch(writeReq(1));
  assert.strictEqual(res.status, 200);
  const st = m.api.status();
  assert.strictEqual(st.state, 'ready', '不进入 degraded');
  assert.strictEqual(st.commitsSuspended, 'snapshot-restored');
  assert.strictEqual(st.retryScheduled, false, '不进重试队列');
  assert.ok(!m.states.some((x) => x.state === 'degraded'));
});

test('local-api：core.js 加载失败时 init 失败；其他路由失败只记下来', async () => {
  const router = miniExpress.Router();
  const make = (files, map) =>
    localApiLib.createLocalApi({
      loader: {
        require(id) {
          if (map[id] instanceof Error) throw map[id];
          return map[id];
        },
      },
      vfs: null,
      bridge: null,
      routeFiles: files,
      logger: silentLogger,
      log() {},
    });
  await expectReject(make(['routes/core.js'], { '/nce/routes/core.js': new Error('语法错误') }).init(), (e) => assert.match(e.message, /routes\/core\.js 加载失败：语法错误/), 'core 失败');
  await expectReject(make(['routes/a.js'], { '/nce/routes/a.js': router }).init(), (e) => assert.match(e.message, /没有找到核心接口/), '缺 core');
  const api = make(['routes/z.js', 'routes/core.js', 'routes/b.js', 'routes/README.md'], { '/nce/routes/core.js': router, '/nce/routes/b.js': new Error('坏了'), '/nce/routes/z.js': router });
  await api.init();
  assert.deepStrictEqual(api.status().mounted, ['core.js', 'z.js'], '按文件名排序挂载，只挂 .js');
  assert.deepStrictEqual(api.status().failed, [{ file: 'b.js', error: '坏了' }]);
});

// ======================================================================
// 4. boot：真实 App 路径
// ======================================================================
test('boot：document start 同步建好 __NCE_APP__、固定 onLine、提供 nce_pid；启动前的请求排队，ready 后按顺序返回', async () => {
  const rt = await startApp({ waitReady: false });
  const { win, app } = rt;
  assert.strictEqual(win.__NCE_APP__, app);
  assert.strictEqual(app.platform, 'ios');
  assert.strictEqual(app.state, 'booting');
  assert.strictEqual(app.profileId, 'default');
  assert.ok(app.ready instanceof Promise);
  for (const k of ['call', 'post', 'on', '_emit']) assert.strictEqual(typeof app.bridge[k], 'function', `bridge.${k}`);
  assert.strictEqual(typeof app.metrics.bootStart, 'number');
  assert.ok(Array.isArray(app.metrics.requests));
  assert.strictEqual(win.navigator.onLine, true, 'navigator.onLine 固定为 true');
  let offline = 0;
  win.addEventListener('offline', () => offline++);
  win.addEventListener('online', () => offline++);
  win.dispatchEvent({ type: 'offline' });
  win.dispatchEvent({ type: 'online' });
  assert.strictEqual(offline, 0, 'online/offline 事件被吞掉');
  assert.strictEqual(cookiePid(win.document), 'default', 'profile-store.js 的正则能读到 nce_pid');
  win.document.cookie = 'nce_probe=1; path=/';
  assert.match(win.document.cookie, /nce_probe=1/);
  // 启动前发出的请求
  const order = [];
  const p1 = win.fetch('/api/meta').then((r) => (order.push('meta'), r));
  const p2 = win
    .fetch('/api/ui-state', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ 'nce-onboarded': 1 }) })
    .then((r) => (order.push('post'), r));
  const p3 = win.fetch('/api/ui-state').then((r) => (order.push('get'), r));
  const stat = await (await win.fetch('/index.html')).text();
  assert.strictEqual(stat, 'static:/index.html', '非 /api 请求不排队，直接放行');
  await app.ready;
  assert.strictEqual(app.state, 'ready');
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.deepStrictEqual([r1.status, r2.status, r3.status], [200, 200, 200]);
  assert.deepStrictEqual(await r3.json(), { 'nce-onboarded': 1 }, '写后读');
  assert.deepStrictEqual(order, ['meta', 'post', 'get']);
  // 首启写入（profiles.json）在 ready 之前落盘
  const first = rt.native.commits[0];
  assert.ok(first.ops.some((op) => op.op === 'write' && op.path === 'data/profiles/profiles.json'), '首启写 profiles.json');
  assert.ok(first.doneAt <= app.metrics.ready, '首启写入在 ready 前落盘');
  for (const k of ['packLoaded', 'overlayLoaded', 'ready']) assert.strictEqual(typeof app.metrics[k], 'number', k);
  assert.ok(app.metrics.requests.length >= 3);
  assert.deepStrictEqual(Object.keys(app.metrics.requests[0]).sort(), ['method', 'ms', 'path', 'status']);
  assert.strictEqual(app.version.pack, appPack().manifest.buildId);
  await waitFor(() => app.version.app === '1.0 (7)', 1000, 'env.info');
  // 全部路由挂上，按文件名排序
  const routes = rt.localApi().routes();
  assert.strictEqual(routes.length, 134, `路由数 ${routes.length}`);
  const files = rt.localApi().status().mounted;
  assert.deepStrictEqual(files, files.slice().sort());
  assert.strictEqual(files.length, 32);
  assertNativeMatchesVfs(rt);
});

test('boot：重启后从 overlay 读回数据（fresh=false），没有写入时启动不产生 commit', async () => {
  const first = await startApp();
  assert.strictEqual((await first.post('/api/ui-state', { 'dct-best': 77 })).status, 200);
  const native = first.native;
  const commitsBefore = native.commits.length;
  const second = await startApp({ native });
  assert.strictEqual(second.app.state, 'ready');
  assert.strictEqual(second.vfs().stats().fresh, false);
  assert.deepStrictEqual((await second.get('/api/ui-state')).body, { 'dct-best': 77 });
  assert.strictEqual(native.commits.length, commitsBefore, '启动和只读请求不产生 commit');
});

test('boot：假桥 commit 延迟 300 ms 时，写请求的响应晚于 commit 完成', async () => {
  const rt = await startApp();
  rt.native.commitHook = () => delay(300);
  const t0 = now();
  const res = await rt.post('/api/ui-state', { 'dct-best': 90 });
  const tResp = now();
  assert.strictEqual(res.status, 200);
  const rec = rt.native.commits[rt.native.commits.length - 1];
  assert.ok(rec.ops.some((op) => op.path === 'data/profiles/default/ui.json'));
  assert.ok(rec.ok && rec.doneAt <= tResp, `响应（${tResp.toFixed(1)}）应晚于 commit 完成（${rec.doneAt.toFixed(1)}）`);
  assert.ok(tResp - t0 >= 290, `应至少等 300 ms，实际 ${(tResp - t0).toFixed(1)} ms`);
  const t1 = now();
  await rt.get('/api/ui-state');
  assert.ok(now() - t1 < 200, '只读请求不等落盘');
});

test('boot：commit 失败时响应仍然成功、重试队列非空、state === "degraded"、页面顶部提示；重试成功后恢复', async () => {
  const rt = await startApp({ localApiOptions: { retryBaseMs: 30, retryMaxMs: 120 } });
  let failures = 2;
  rt.native.commitHook = () => {
    if (failures-- > 0) throw coded('E_IO', '磁盘写入失败');
  };
  const res = await rt.post('/api/ui-state', { 'dct-best': 88 });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.ok, true);
  const st = rt.localApi().status();
  assert.strictEqual(rt.app.state, 'degraded');
  assert.strictEqual(st.pendingWrites, true, '重试队列非空');
  assert.strictEqual(st.retryScheduled, true);
  assert.ok(rt.app.metrics.pendingCommits >= 1);
  assert.strictEqual(rt.app.metrics.lastCommitError.code, 'E_IO');
  assert.match(rt.win.document.textOf('nce-app-commit-banner'), /学习记录暂时没存到手机存储，正在重试，请先别强制退出 App/);
  assert.deepStrictEqual((await rt.get('/api/ui-state')).body, { 'dct-best': 88 }, '内存里保留新值');
  await waitFor(() => rt.app.state === 'ready', 3000, '重试成功');
  assert.strictEqual(rt.win.document.getElementById('nce-app-commit-banner'), null, '恢复后横幅消失');
  assert.strictEqual(JSON.parse(rt.native.files.get('data/profiles/default/ui.json'))['dct-best'], 88);
  assertNativeMatchesVfs(rt);
  assert.ok(rt.native.logs.some((l) => l.level === 'warn' && /落盘失败/.test(l.msg)), '失败写进原生日志');
});

test('boot：一个文件一直写不成时，其他学习数据照常落盘，横幅保持；写成后横幅消失', async () => {
  const rt = await startApp({ localApiOptions: { retryBaseMs: 60000 } });
  rt.native.opHook = cannotWrite('data/profiles/default/ui.json');
  assert.strictEqual((await rt.post('/api/ui-state', { 'dct-best': 5 })).status, 200);
  assert.strictEqual(rt.app.state, 'degraded');
  const created = await rt.post('/api/profile/create', { name: '小明', emoji: '🙂' });
  assert.strictEqual(created.status, 200);
  const meta = JSON.parse(rt.native.files.get('data/profiles/profiles.json'));
  assert.ok(meta.profiles.some((p) => p.name === '小明'), '坏操作排在前面，新档案仍然落盘');
  assert.strictEqual(rt.app.state, 'degraded');
  assert.ok(rt.win.document.getElementById('nce-app-commit-banner'), '横幅保持');
  rt.native.opHook = null;
  await rt.post('/api/ui-state', { 'dct-best': 6 });
  assert.strictEqual(rt.app.state, 'ready');
  assert.strictEqual(rt.win.document.getElementById('nce-app-commit-banner'), null);
  assertNativeMatchesVfs(rt);
});

test('boot：commit 超过等待上限时先响应（degraded），提交完成后回到 ready', async () => {
  const rt = await startApp({ localApiOptions: { commitWaitMs: 80 } });
  rt.native.commitHook = () => delay(400);
  const t0 = now();
  const res = await rt.post('/api/ui-state', { 'dct-best': 60 });
  const elapsed = now() - t0;
  assert.strictEqual(res.status, 200);
  assert.ok(elapsed < 350, `应在等待上限后先响应，实际 ${elapsed.toFixed(1)} ms`);
  assert.strictEqual(rt.app.state, 'degraded');
  await waitFor(() => rt.app.state === 'ready', 2000, '慢提交完成');
  assert.strictEqual(JSON.parse(rt.native.files.get('data/profiles/default/ui.json'))['dct-best'], 60);
});

// 已有用户数据的原生存储（current 不是 default，用来确认安全阀没有写出默认档案）
function existingNative() {
  const meta = { current: 'p1', profiles: [{ id: 'default', name: '默认档案', emoji: '👤', createdAt: 0 }, { id: 'p1', name: '我', emoji: '🙂', createdAt: 1 }] };
  return createNative(
    new Map([
      ['data/profiles/profiles.json', JSON.stringify(meta, null, 2)],
      ['data/profiles/p1/ui.json', JSON.stringify({ 'dct-best': 99 }, null, 2)],
    ])
  );
}

const OVERLAY_FAILURES = [
  ['原生返回 HTTP 500', () => new Response('{"error":"E_IO"}', { status: 500 })],
  ['pack 损坏', () => new Response(new Uint8Array([1, 2, 3, 4]))],
  ['overlay 缺 fresh 标记（T3 字节向量）', () => new Response(fs.readFileSync(path.join(ROOT, 'scripts/fixtures/ios-pack/bad-overlay-no-fresh.pack')))],
  [
    'fresh=false 却没有 profiles.json',
    () =>
      new Response(packFormat.encode([{ path: 'data/profiles/p1/ui.json', kind: 'data', text: '{}' }], { kind: 'overlay', fresh: false }), {
        headers: { 'X-NCE-Overlay': 'existing' },
      }),
  ],
  ['X-NCE-Overlay 与 fresh 不一致', (native) => new Response(native.overlayPack(), { headers: { 'X-NCE-Overlay': 'fresh' } })],
  [
    'fresh=true 却带着文件',
    () => new Response(packFormat.encode([{ path: 'data/profiles/profiles.json', kind: 'data', text: '{}' }], { kind: 'overlay', fresh: true })),
  ],
  [
    '读取 overlay 抛错',
    () => {
      throw new TypeError('Load failed');
    },
  ],
];

test(`boot：overlay 装载失败（${OVERLAY_FAILURES.length} 种）→ fatal，所有 /api 请求 reject，不执行 ensureInit，零 commit`, async () => {
  for (const [name, overlayResponse] of OVERLAY_FAILURES) {
    const native = existingNative();
    const before = new Map(native.files);
    const rt = await startApp({ native, overlayResponse, waitReady: false });
    const queued = rt.win.fetch('/api/profile/list');
    const queuedWrite = rt.win.fetch('/api/ui-state', { method: 'POST', body: '{"dct-best":1}', headers: { 'Content-Type': 'application/json' } });
    await expectReject(rt.app.ready, null, `${name}：ready`);
    assert.strictEqual(rt.app.state, 'fatal', name);
    assert.ok(rt.app.error && rt.app.error.message, `${name}：有错误信息`);
    for (const p of [queued, queuedWrite, rt.win.fetch('/api/meta'), rt.win.fetch('/api/progress/reset', { method: 'POST' })]) {
      await expectReject(p, (e) => {
        assert.ok(e instanceof TypeError, `${name}：应是 TypeError`);
        assert.strictEqual(e.message, 'Failed to fetch');
      }, `${name}：/api 请求`);
    }
    assert.strictEqual(rt.commitCalls().length, 0, `${name}：不应有任何 commit`);
    assert.deepStrictEqual(native.files, before, `${name}：原生数据不变`);
    assert.ok(!rt.app._runtime || !rt.app._runtime.loader.cache['/nce/lib/profile.js'], `${name}：没有加载 lib/profile.js（不执行 ensureInit）`);
    const overlayText = rt.win.document.textOf('nce-app-fatal');
    assert.match(overlayText, /App 启动失败/, `${name}：错误遮罩`);
    assert.match(overlayText, /数据仍在手机里|学习数据仍在手机里/);
    assert.strictEqual(await (await rt.win.fetch('/index.html')).text(), 'static:/index.html', `${name}：静态资源照常放行`);
    const logged = rt.bridge.calls.filter((c) => c.op === 'log' && c.args.level === 'error');
    assert.ok(logged.some((c) => /启动失败/.test(c.args.msg)), `${name}：错误写进原生日志`);
  }
});

test('boot：routes/core.js 加载失败 → fatal、零 commit；其他路由失败只影响自己', async () => {
  const broken = patchedAppPack({ 'routes/core.js': "'use strict';\nthrow new Error('core 坏了');\n" });
  const rt = await startApp({ appPackBytes: broken });
  assert.strictEqual(rt.app.state, 'fatal');
  assert.match(rt.app.error.message, /routes\/core\.js 加载失败：core 坏了/);
  assert.strictEqual(rt.commitCalls().length, 0, '首启写入没有落盘');
  await expectReject(rt.win.fetch('/api/meta'), (e) => assert.ok(e instanceof TypeError), 'fatal 后的请求');

  const partial = patchedAppPack({ 'routes/badges.js': "'use strict';\nthrow new Error('badges 坏了');\n" });
  const rt2 = await startApp({ appPackBytes: partial });
  assert.strictEqual(rt2.app.state, 'ready');
  assert.deepStrictEqual(rt2.localApi().status().failed, [{ file: 'badges.js', error: 'badges 坏了' }]);
  const r = await rt2.get('/api/badges');
  assert.strictEqual(r.status, 404);
  assert.deepStrictEqual(r.body, { error: '接口不存在：GET /api/badges' });
  assert.strictEqual((await rt2.get('/api/meta')).status, 200);
  assert.ok(rt2.native.logs.some((l) => /路由加载失败: badges\.js/.test(l.msg)), '写进原生日志');
});

test('boot：导入备份前先做 pre-import 快照；快照失败时返回 503、数据不动', async () => {
  const rt = await startApp();
  await rt.post('/api/ui-state', { 'dct-best': 50 });
  const backup = (await rt.get('/api/backup/export')).body;
  backup.data.ui = { 'dct-best': 10 };
  const commitsBefore = rt.native.commits.length;
  const ok = await rt.post('/api/backup/import', backup);
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(rt.native.snapshots.length, 1);
  assert.strictEqual(rt.native.snapshots[0].reason, 'pre-import');
  assert.strictEqual(rt.native.snapshots[0].afterCommits, commitsBefore, '快照在导入的 commit 之前');
  assert.strictEqual(JSON.parse(rt.native.snapshots[0].files.get('data/profiles/default/ui.json'))['dct-best'], 50, '快照里是导入前的数据');
  assert.strictEqual(JSON.parse(rt.native.files.get('data/profiles/default/ui.json'))['dct-best'], 10);
  rt.native.snapshotHook = () => {
    throw coded('E_IO', '快照目录不可写');
  };
  backup.data.ui = { 'dct-best': 1 };
  const commits = rt.native.commits.length;
  const fail = await rt.post('/api/backup/import', backup);
  assert.strictEqual(fail.status, 503);
  assert.match(fail.body.error, /E_IO/);
  assert.strictEqual(rt.native.commits.length, commits, '没有导入');
  assert.deepStrictEqual((await rt.get('/api/ui-state')).body, { 'dct-best': 10 });
});

test('boot：合并导入同样先做 pre-import 快照；预览不做快照、不落盘；没有变化的合并不提交', async () => {
  const rt = await startApp();
  await rt.post('/api/ui-state', { 'dct-best': 50 });
  const backup = (await rt.get('/api/backup/export')).body;
  backup.data.ui = { 'dct-best': 90 };
  const commits = rt.native.commits.length;
  const preview = await rt.post('/api/backup/merge-preview', backup);
  assert.strictEqual(preview.status, 200);
  assert.strictEqual(preview.body.modules.find((m) => m.key === 'ui').updated, 1);
  assert.deepStrictEqual([rt.native.snapshots.length, rt.native.commits.length], [0, commits], '预览不做快照、不提交');
  const merged = await rt.post('/api/backup/import', { ...backup, mode: 'merge' });
  assert.deepStrictEqual([merged.status, merged.body.restored], [200, ['ui']]);
  assert.strictEqual(JSON.parse(rt.native.snapshots[0].files.get('data/profiles/default/ui.json'))['dct-best'], 50, '快照里是合并前的数据');
  assert.strictEqual(JSON.parse(rt.native.files.get('data/profiles/default/ui.json'))['dct-best'], 90);
  const after = rt.native.commits.length;
  assert.deepStrictEqual((await rt.post('/api/backup/import', { ...backup, mode: 'merge' })).body.restored, []);
  assert.strictEqual(rt.native.commits.length, after, '没有变化时不写文件');
});

test('boot：新建、切换、删除档案后同步 nce-app:pid、nce_pid 与 __NCE_APP__.profileId；删除时目录移入 .trash', async () => {
  const rt = await startApp();
  const created = await rt.post('/api/profile/create', { name: '测试档案' });
  assert.strictEqual(created.status, 200);
  const id = created.body.id;
  assert.strictEqual(rt.win.localStorage.getItem(PID_KEY), id);
  assert.strictEqual(cookiePid(rt.win.document), id);
  assert.strictEqual(rt.app.profileId, id);
  await rt.post('/api/ui-state', { 'dct-best': 5 });
  assert.ok(rt.native.files.has(`data/profiles/${id}/ui.json`));
  await rt.post('/api/profile/switch', { id: 'default' });
  assert.strictEqual(rt.win.localStorage.getItem(PID_KEY), 'default');
  assert.strictEqual(cookiePid(rt.win.document), 'default');
  const bad = await rt.post('/api/profile/switch', { id: 'nope' });
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(rt.win.localStorage.getItem(PID_KEY), 'default', '失败的切换不改 pid');
  const removed = await rt.post('/api/profile/remove', { id });
  assert.strictEqual(removed.status, 200);
  const last = rt.native.commits[rt.native.commits.length - 1];
  const rename = last.ops.find((op) => op.op === 'rename');
  assert.ok(rename && rename.from === `data/profiles/${id}` && rename.to.startsWith(`data/profiles/.trash/${id}-`), '目录 rename 进 .trash');
  assert.ok(!rt.native.files.has(`data/profiles/${id}/ui.json`));
  assert.ok(Array.from(rt.native.files.keys()).some((k) => k.startsWith(`data/profiles/.trash/${id}-`) && k.endsWith('/ui.json')));
  // 重启：.trash 不进 overlay
  const again = await startApp({ native: rt.native });
  assert.ok(!again.vfs().exists(`/nce/data/profiles/.trash`), '.trash 不装载');
  assert.strictEqual((await again.get('/api/profile/list')).body.profiles.length, 1);
});

test('boot：页面的档案 id 与 profiles.json 不一致时自愈（修正后刷新一次，不循环）', async () => {
  const native = existingNative(); // current = p1
  const storage = createStorage({ [PID_KEY]: 'default' });
  const session = createStorage();
  const rt = await startApp({ native, storage, session });
  assert.strictEqual(rt.app.state, 'ready');
  assert.strictEqual(storage.getItem(PID_KEY), 'p1');
  assert.strictEqual(cookiePid(rt.win.document), 'p1');
  assert.strictEqual(rt.app.profileId, 'p1');
  await waitFor(() => rt.win.location.reloads === 1, 500, '刷新一次');
  const rt2 = await startApp({ native, storage, session });
  await delay(20);
  assert.strictEqual(rt2.win.location.reloads, 0, '一致后不再刷新');
  // 修正后刷新仍不一致（例如 localStorage 写不进去）：第一次照常修正并刷新，刷新后还不一致就不再刷新、记错误日志
  const stuck = createStorage({ [PID_KEY]: 'default' });
  stuck.setItem = () => {};
  const rt3 = await startApp({ native, storage: stuck, session });
  await delay(20);
  assert.strictEqual(rt3.win.location.reloads, 1, '第一次不一致：刷新');
  const rt4 = await startApp({ native, storage: stuck, session });
  await delay(20);
  assert.strictEqual(rt4.win.location.reloads, 0, '防循环');
  assert.strictEqual(rt4.app.state, 'ready');
  assert.ok(rt4.bridge.calls.some((c) => c.op === 'log' && c.args.level === 'error' && /不再刷新/.test(c.args.msg)));
});

test('boot：页面卸载（pagehide）时把没落盘的改动直接交给原生；console.error 与未捕获异常转发原生日志', async () => {
  const rt = await startApp({ localApiOptions: { retryBaseMs: 60000 } });
  rt.native.commitHook = () => {
    throw coded('E_IO', '暂时写不进');
  };
  await rt.post('/api/ui-state', { 'dct-best': 33 });
  assert.strictEqual(rt.app.state, 'degraded');
  rt.native.commitHook = null;
  const calls = rt.commitCalls().length;
  rt.win.dispatchEvent({ type: 'pagehide' });
  assert.strictEqual(rt.commitCalls().length, calls + 1, 'pagehide 时同步发出 fs.commit');
  await waitFor(() => rt.native.files.has('data/profiles/default/ui.json') && JSON.parse(rt.native.files.get('data/profiles/default/ui.json'))['dct-best'] === 33, 1000, '落盘');
  rt.win.dispatchEvent({ type: 'beforeunload' });
  assert.strictEqual(rt.commitCalls().length, calls + 1, '没有改动时不再发');

  rt.win.console.error('页面里的错误', { a: 1 });
  rt.win.dispatchEvent({ type: 'error', message: 'x is not defined', filename: 'app://localhost/app.js', lineno: 3, colno: 5, error: new Error('x') });
  rt.win.dispatchEvent({ type: 'unhandledrejection', reason: new Error('promise 坏了') });
  await delay(10);
  const logs = rt.native.logs.map((l) => `${l.level}:${l.msg}`);
  assert.ok(logs.includes('error:页面里的错误 {"a":1}'), logs.join('\n'));
  assert.ok(logs.some((l) => l.startsWith('error:未捕获的异常：x is not defined')));
  assert.ok(logs.some((l) => l.startsWith('error:未处理的 Promise 拒绝：promise 坏了')));
  assert.ok(rt.win.consoleLines.some(([level, text]) => level === 'error' && text.startsWith('页面里的错误')), '原来的 console.error 照常输出');
});

// ---- 前后台切换（§5.3-9）----
const toBackground = (rt) => rt.app.bridge._emit('app', { type: 'background' });
const toForeground = (rt) => rt.app.bridge._emit('app', { type: 'foreground' });
const hidePage = (rt) => {
  rt.win.document.visibilityState = 'hidden';
  rt.win.document.dispatchEvent({ type: 'visibilitychange' });
};
// 落盘失败过一次、正在等 60 s 退避的 App
async function degradedApp() {
  const rt = await startApp({ localApiOptions: { retryBaseMs: 60000 } });
  rt.native.commitHook = () => {
    throw coded('E_IO', '暂时写不进');
  };
  await rt.post('/api/ui-state', { 'dct-best': 44 });
  assert.strictEqual(rt.app.state, 'degraded');
  rt.sentBefore = rt.commitCalls().length;
  rt.sent = () => rt.commitCalls().length - rt.sentBefore;
  rt.saved = () => JSON.parse(rt.native.files.get('data/profiles/default/ui.json') || '{}')['dct-best'];
  return rt;
}

test('boot：degraded 时进后台——原生 background 事件或 visibilitychange 任一到达都立即补交，不等退避', async () => {
  for (const signal of [toBackground, hidePage]) {
    const rt = await degradedApp();
    rt.native.commitHook = null;
    signal(rt);
    await waitFor(() => rt.saved() === 44, 1000, '进后台时落盘');
    await waitFor(() => rt.app.state === 'ready', 1000, '恢复 ready');
    assert.strictEqual(rt.sent(), 1);
    assert.strictEqual(rt.localApi().status().retryScheduled, false, '原来的退避定时器已取消');
    assert.strictEqual(rt.win.document.getElementById('nce-app-commit-banner'), null);
  }
  // 页面变为可见、内存警告不触发
  const idle = await degradedApp();
  idle.win.document.dispatchEvent({ type: 'visibilitychange' });
  idle.app.bridge._emit('app', { type: 'memoryWarning' });
  idle.app.bridge._emit('app', null);
  await delay(20);
  assert.strictEqual(idle.sent(), 0);
});

test('boot：进后台的两个信号先后到，同一批只提交一次（提交很慢、提交失败、间隔一段时间都一样）', async () => {
  for (const order of [[toBackground, hidePage], [hidePage, toBackground]]) {
    for (const gap of [0, 30]) {
      // 提交成功但很慢：第二个信号到时第一次还在途中
      const slow = await degradedApp();
      slow.native.commitHook = () => delay(80);
      order[0](slow);
      if (gap) await delay(gap);
      order[1](slow);
      await waitFor(() => slow.app.state === 'ready', 2000, '慢提交完成');
      await delay(20);
      assert.strictEqual(slow.sent(), 1, '慢提交');
      assert.strictEqual(slow.native.logs.filter((l) => /进后台时补交/.test(l.msg)).length, 1, '日志也只记一条');
      // 提交又失败：第二个信号不再重发同一批；改动还在、退避重新排上，没有丢
      const failing = await degradedApp();
      order[0](failing);
      if (gap) await delay(gap);
      order[1](failing);
      await delay(40);
      assert.strictEqual(failing.sent(), 1, '失败的提交');
      const st = failing.localApi().status();
      assert.deepStrictEqual([failing.app.state, st.pendingWrites, st.retryScheduled], ['degraded', true, true]);
    }
  }
});

test('boot：回前台时还有没落盘的改动，立即重试；没有改动时什么都不发', async () => {
  const rt = await degradedApp();
  toBackground(rt);
  hidePage(rt);
  await delay(20);
  assert.strictEqual(rt.sent(), 1);
  rt.native.commitHook = null;
  toForeground(rt);
  await waitFor(() => rt.saved() === 44, 1000, '回前台时落盘');
  assert.strictEqual(rt.sent(), 2);
  await waitFor(() => rt.app.state === 'ready', 1000, '恢复 ready');
  toForeground(rt);
  toBackground(rt);
  hidePage(rt);
  await delay(20);
  assert.strictEqual(rt.sent(), 2, '没有改动时不发');
  // 进后台的那次还没结束就回到前台：等它结束，失败了再立即补一次
  const quick = await degradedApp();
  let failures = 1;
  quick.native.commitHook = async () => {
    await delay(50);
    if (failures-- > 0) throw coded('E_IO', '还是写不进');
  };
  toBackground(quick);
  toForeground(quick);
  toForeground(quick);
  await waitFor(() => quick.saved() === 44, 1000, '回前台补交');
  assert.strictEqual(quick.sent(), 2);
});

test('boot：进后台时正有请求在落盘，等它的结果，不重复提交；又一次进后台仍会补交', async () => {
  const rt = await startApp({ localApiOptions: { retryBaseMs: 60000 } });
  rt.native.commitHook = () => delay(60);
  const before = rt.commitCalls().length;
  const pending = rt.post('/api/ui-state', { 'dct-best': 9 });
  await waitFor(() => rt.commitCalls().length === before + 1, 1000, '开始落盘');
  toBackground(rt);
  hidePage(rt);
  await pending;
  await delay(20);
  assert.strictEqual(rt.commitCalls().length, before + 1);
  toForeground(rt);
  // 第二次进后台之前又有一批失败的
  rt.native.commitHook = () => {
    throw coded('E_IO', '写不进');
  };
  await rt.post('/api/ui-state', { 'dct-best': 10 });
  rt.native.commitHook = null;
  toBackground(rt);
  await waitFor(() => rt.app.state === 'ready', 1000, '第二次进后台补交');
  assert.strictEqual(JSON.parse(rt.native.files.get('data/profiles/default/ui.json'))['dct-best'], 10);
});

test('boot：快照恢复后、启动失败后，前后台切换都不再提交', async () => {
  const rt = await startApp();
  rt.native.awaitingReload = true;
  await rt.post('/api/ui-state', { 'dct-best': 1 });
  assert.strictEqual(rt.localApi().status().commitsSuspended, 'snapshot-restored');
  const calls = rt.commitCalls().length;
  toBackground(rt);
  hidePage(rt);
  toForeground(rt);
  await delay(20);
  assert.strictEqual(rt.commitCalls().length, calls);
  const fatal = await startApp({ overlayResponse: () => new Response('x', { status: 500 }) });
  assert.strictEqual(fatal.app.state, 'fatal');
  toBackground(fatal);
  hidePage(fatal);
  await delay(20);
  assert.strictEqual(fatal.commitCalls().length, 0);
});

test('boot：页面发起恢复快照后停止提交（原生在 reload 前会拒绝旧页面的 commit），不进 degraded；重新加载后读到恢复的数据', async () => {
  const rt = await startApp();
  await rt.post('/api/ui-state', { 'dct-best': 1 });
  const snap = await rt.app.bridge.call('fs.snapshot', { reason: 'manual' });
  await rt.post('/api/ui-state', { 'dct-best': 2 });
  const reply = await rt.app.bridge.call('fs.snapshots.restore', { id: snap.id });
  assert.deepStrictEqual(reply, { restored: true, preRestoreId: 'pre-restore-test' });
  await delay(0);
  assert.strictEqual(rt.localApi().status().commitsSuspended, 'snapshot-restored');
  const calls = rt.commitCalls().length;
  const res = await rt.post('/api/ui-state', { 'dct-best': 3 });
  assert.strictEqual(res.status, 200);
  rt.win.dispatchEvent({ type: 'pagehide' });
  assert.strictEqual(rt.commitCalls().length, calls, '恢复后旧页面不再发 commit');
  assert.strictEqual(rt.app.state, 'ready');
  assert.strictEqual(rt.win.document.getElementById('nce-app-commit-banner'), null);
  const reloaded = await startApp({ native: rt.native });
  assert.deepStrictEqual((await reloaded.get('/api/ui-state')).body, { 'dct-best': 1 }, '新页面读到恢复的数据');
  // 恢复不是这个页面发起的（例如另一个页面实例）：靠拒绝的错误识别，同样不进 degraded
  const other = await startApp();
  other.native.awaitingReload = true;
  assert.strictEqual((await other.post('/api/ui-state', { 'dct-best': 4 })).status, 200);
  assert.strictEqual(other.app.state, 'ready');
  assert.strictEqual(other.localApi().status().commitsSuspended, 'snapshot-restored');
});

test('boot：__NCE_APP__.bridge 满足 speech-polyfill（T7）的约定：call 失败带 code、超时 E_TIMEOUT，on 返回取消订阅', async () => {
  const native = createNative();
  native.handlers['speech.start'] = () => delay(100).then(() => ({ started: true }));
  native.handlers['speech.stop'] = () => {
    throw coded('E_BUSY', '识别器忙');
  };
  const rt = await startApp({ native });
  const { bridge } = rt.app;
  await expectReject(bridge.call('speech.start', { sessionId: 's1' }, { timeoutMs: 20 }), (e) => assert.strictEqual(e.code, 'E_TIMEOUT'), '超时');
  await expectReject(bridge.call('speech.stop', { sessionId: 's1' }), (e) => {
    assert.strictEqual(e.code, 'E_BUSY');
    assert.strictEqual(e.message, '识别器忙');
  }, '原生错误');
  const got = [];
  const off = bridge.on('speech', (p) => got.push(p.type));
  assert.strictEqual(typeof off, 'function');
  bridge._emit('speech', { sessionId: 's1', type: 'start' });
  off();
  bridge._emit('speech', { sessionId: 's1', type: 'end' });
  assert.deepStrictEqual(got, ['start']);
  // 没有桥的退化实现也遵守约定
  const win = createFakeWindow({ native: createNative() });
  const bare = bootLib.boot(win, { lib: Object.assign({}, LIB, { bridgeClient: null }) });
  await expectReject(bare.bridge.call('speech.start'), (e) => assert.strictEqual(e.code, 'E_NO_BRIDGE'), '无桥');
  assert.strictEqual(typeof bare.bridge.on('speech', () => {}), 'function');
  assert.strictEqual(bare.state, 'fatal');
});

test('boot：按 userscripts.json 的顺序以浏览器方式加载 ios/runtime/*.js（UMD 浏览器分支），有原生桥时自动启动', async () => {
  const { USERSCRIPTS } = require('./ios-stage.js');
  const native = createNative();
  const calls = [];
  const win = createFakeWindow({ native });
  // WKScriptMessageHandlerWithReply 的替身：失败时 reject 一个 message 为 "<CODE>: <说明>" 的 Error
  win.webkit = {
    messageHandlers: {
      nce: {
        postMessage(message) {
          const copy = JSON.parse(JSON.stringify(message));
          calls.push(copy);
          const fn = native.handlers[copy.op];
          if (!fn) return Promise.reject(new Error(`E_UNKNOWN_OP: 不支持的操作 ${copy.op}`));
          return Promise.resolve()
            .then(() => fn(copy.args))
            .catch((e) => {
              throw new Error(`${e.code || 'E_NATIVE'}: ${e.message}`);
            });
        },
      },
    },
  };
  win.window = win;
  // T3/T4 的文件以 globalThis 为根挂 __NCE_APP_LIB__，T5 的以 window 为根：让两者指向同一个对象（页面里本来就是同一个）
  const hadLib = Object.prototype.hasOwnProperty.call(globalThis, '__NCE_APP_LIB__');
  globalThis.__NCE_APP_LIB__ = win.__NCE_APP_LIB__ = {};
  try {
    for (const rel of USERSCRIPTS.always) {
      const src = fs.readFileSync(path.join(ROOT, 'ios', rel), 'utf8');
      // new Function 的函数体里没有 CommonJS 的 module/require，走的就是 UMD 的浏览器分支
      new Function('window', 'self', src + `\n//# sourceURL=${rel}`)(win, win);
    }
    for (const name of ['bridgeClient', 'packFormat', 'cjsLoader', 'vfs', 'nodeShims', 'miniExpress', 'localApi', 'boot']) {
      assert.ok(win.__NCE_APP_LIB__[name], `__NCE_APP_LIB__.${name}`);
    }
    const app = win.__NCE_APP__;
    assert.ok(app, 'boot.js 自动启动，建好 __NCE_APP__');
    await app.ready;
    assert.strictEqual(app.state, 'ready');
    const res = await win.fetch('/api/meta');
    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray((await res.json()).books), '/api/meta 返回册目录');
    assert.ok(calls.some((c) => c.op === 'fs.commit'), '首启写入经 webkit.messageHandlers.nce 落盘');
    assert.ok(native.files.has('data/profiles/profiles.json'));
  } finally {
    if (hadLib) globalThis.__NCE_APP_LIB__ = win.__NCE_APP_LIB__;
    else delete globalThis.__NCE_APP_LIB__;
  }
});

// ======================================================================
// 5. 与真实 Express 对拍
// ======================================================================
const parity = { results: [], skipped: [], cookieMismatches: [], pathFailures: [], express: null, app: null, routes: null };

function copyRecursive(from, to, skip) {
  const stat = fs.statSync(from);
  if (stat.isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(from)) {
      const child = path.join(from, name);
      if (skip && skip(child)) continue;
      copyRecursive(child, path.join(to, name), skip);
    }
  } else {
    fs.copyFileSync(from, to);
  }
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, () => srv.close(() => resolve(true)));
  });
}
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// 仓库内容复制到临时目录（不带 profiles、backups），子进程起 server.js；-r 预加载按请求头固定时钟/随机数/UUID
async function startExpress() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nce-app-runtime-'));
  for (const rel of ['server.js', 'package.json']) fs.copyFileSync(path.join(ROOT, rel), path.join(dir, rel));
  copyRecursive(path.join(ROOT, 'lib'), path.join(dir, 'lib'));
  copyRecursive(path.join(ROOT, 'routes'), path.join(dir, 'routes'));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(path.join(ROOT, 'scripts/validate.js'), path.join(dir, 'scripts/validate.js'));
  fs.mkdirSync(path.join(dir, 'public/js'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'public/js/answer-match.js'), path.join(dir, 'public/js/answer-match.js'));
  const dataRoot = path.join(ROOT, 'data');
  copyRecursive(dataRoot, path.join(dir, 'data'), (p) => {
    const rel = path.relative(dataRoot, p).split(path.sep).join('/');
    return rel === 'profiles' || rel === 'backups';
  });
  const preload = path.join(dir, 'determinism-preload.js');
  fs.writeFileSync(
    preload,
    [
      "'use strict';",
      '// 由 scripts/test-app-runtime.js 生成：按请求头 x-nce-test-det: <clock>,<seed> 固定时钟、随机数和 UUID',
      `const det = (${installDeterminism.toString()})(globalThis, require('crypto'));`,
      "const http = require('http');",
      'const emit = http.Server.prototype.emit;',
      'http.Server.prototype.emit = function (type, req) {',
      "  if (type === 'request') {",
      "    const h = req.headers['x-nce-test-det'];",
      "    if (h) { const [clock, seed] = h.split(',').map(Number); det.set(clock, seed); } else det.clear();",
      '  }',
      '  return emit.apply(this, arguments);',
      '};',
      '',
    ].join('\n')
  );
  const preferred = Number(process.env.NCE_APP_RUNTIME_PORT) || 3893;
  const port = (await portFree(preferred)) ? preferred : await freePort();
  const env = Object.assign({}, process.env);
  for (const k of Object.keys(env)) if (/^(ANTHROPIC_|IELTS_)/.test(k)) delete env[k];
  env.IELTS_AI_ENABLED = '0'; // 与 App 的 process.env 一致（node-shims 默认 '0'）
  env.PORT = String(port);
  env.NODE_PATH = path.dirname(path.dirname(require.resolve('express/package.json'))); // 临时目录没有 node_modules
  const child = spawn(process.execPath, ['-r', preload, 'server.js'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = [];
  child.stdout.on('data', (b) => output.push(String(b)));
  child.stderr.on('data', (b) => output.push(String(b)));
  const server = {
    dir,
    port,
    pid: child.pid,
    child,
    output,
    base: `http://127.0.0.1:${port}`,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGTERM'); // 只停自己启动的子进程
        await Promise.race([exited, delay(3000)]);
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Express 60 s 内没有启动：\n' + output.join(''))), 60000);
    const check = () => {
      if (output.join('').includes('英语学习库: http://localhost:')) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', check);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Express 提前退出（${code}）：\n${output.join('')}`));
    });
  });
  return server;
}

// ---------- 请求语料 ----------
// 每条：{ name, method, url, json?, body?, headers?, capture?(json, ctx, res) }；url/json/body 可以是 (ctx) => 值，
// ctx 是这一侧（Express 或 App）自己的上下文：now = 本条请求的固定时钟，以及前面 capture 下来的 id。
function pad2(n) {
  return String(n).padStart(2, '0');
}
function dayKey(ms, offsetDays) {
  const d = new Date(ms + (offsetDays || 0) * 86400000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
const first = (list, what) => {
  if (!Array.isArray(list) || !list.length) throw new Error(`没有可用的${what}`);
  return list[0];
};

// ---------- 闯关语料（docs/design/learning-path-20261225.md §15.2「对拍语料」） ----------
// 顺序固定：两边学习记录相同，选出的旧句复习题也相同；须排在其他任何闯关记录之前。
// 题目 id、答案一律从响应里取，只写死单元 id 和题数，换句子不用改这里。
// 每条另外核对状态码和行为（两边一起错时对拍本身看不出来），不符的记进 parity.pathFailures。
function addPathCorpus(add) {
  const step = (method, name, url, status, check, json) => {
    const label = `闯关 ${name}`;
    const capture = (j, c, res) => {
      try {
        assert.strictEqual(res.status, status, JSON.stringify(j));
        if (check) check(j, c);
      } catch (e) {
        parity.pathFailures.push(`${label}：${e.message}`);
      }
    };
    add(method, label, url, json === undefined ? { capture } : { json, capture });
  };
  const get = (name, url, check) => step('GET', name, url, 200, check);
  const post = (name, url, json, check) => step('POST', name, url, 200, check, json);
  const getFail = (name, url, status) => step('GET', name, url, status);
  const postFail = (name, url, status, json) => step('POST', name, url, status, null, json);

  const isSentence = (q) => /\.l\d\.s\d+:/.test(q.id);
  const sentenceId = (id) => id.split(':')[0];
  const reviewsOf = (lesson) => lesson.questions.filter((q) => q.review);
  const rightResponse = (q) => {
    if (q.kind === 'match') return { wrong: [] };
    return q.answers ? q.answers[0] : q.answer;
  };
  const wrongResponse = (q) => (q.kind === 'match' ? { wrong: [q.pairs[0].key] } : 'zzz');
  // wrongIds 里的题故意答错，其余按响应里带的答案作答
  const answersFor = (questions, wrongIds = []) =>
    questions.map((q) => ({ id: q.id, response: wrongIds.includes(q.id) ? wrongResponse(q) : rightResponse(q) }));
  const run = (c, ref, clientId, answers) => ({ ref, durationSec: 120, answers, clientId, clientTs: c.now });

  get('1 无记录取第一关', '/api/path/lesson/greetings-intro.l1', (j, c) => {
    c.pathFirst = j;
    assert.strictEqual(j.questions.length, 14);
    assert.strictEqual(reviewsOf(j).length, 0, '没有记录时不出复习题');
  });
  post('2 提交第一关，错两道句子题', '/api/path/submit', (c) => {
    c.pathMissed = c.pathFirst.questions.filter(isSentence).slice(0, 2).map((q) => q.id);
    return run(c, 'greetings-intro.l1', 'path-run-0001', answersFor(c.pathFirst.questions, c.pathMissed));
  }, (j, c) => {
    assert.deepStrictEqual([j.duplicate, j.correct, j.total], [false, 12, 14]);
    assert.deepStrictEqual(j.wrong.slice().sort(), c.pathMissed.slice().sort());
    assert.strictEqual(j.next.ref, 'greetings-intro.l2');
  });
  get('3 下一单元带两道旧句', '/api/path/lesson/family-people.l1', (j, c) => {
    c.pathSecond = j;
    assert.strictEqual(j.questions.length, 16);
    assert.deepStrictEqual(reviewsOf(j).map((q) => sentenceId(q.id)).sort(), c.pathMissed.map(sentenceId).sort(), '复习题应是刚答错的两句');
  });
  const secondRun = (c) => {
    const [fixed, stillWrong] = reviewsOf(c.pathSecond).map((q) => q.id);
    c.pathFixed = sentenceId(fixed);
    c.pathStillWrong = sentenceId(stillWrong);
    return run(c, 'family-people.l1', 'path-run-0002', answersFor(c.pathSecond.questions, [stillWrong]));
  };
  post('4 提交，复习题一对一错', '/api/path/submit', (c) => (c.pathSecondBody = secondRun(c)), (j, c) => {
    c.pathSecondResult = j;
    assert.deepStrictEqual([j.duplicate, j.correct, j.total], [false, 15, 16]);
    assert.deepStrictEqual(j.review, { correct: 1, total: 2 });
  });
  post('5 同一 clientId 重交', '/api/path/submit', (c) => c.pathSecondBody, (j, c) => {
    assert.deepStrictEqual(j, { ...c.pathSecondResult, duplicate: true });
  });
  get('6 答对的旧句不再优先', '/api/path/lesson/family-people.l2', (j, c) => {
    c.pathThird = j;
    const picked = reviewsOf(j).map((q) => sentenceId(q.id));
    assert.ok(picked.includes(c.pathStillWrong), '仍错的句子应再出现');
    assert.ok(!picked.includes(c.pathFixed), '刚答对的句子不应优先出现');
  });
  // 全部答错：错词写进 words.json、srs.json，落盘内容由后面的文件对拍比较
  post('整关答错，错词进复习', '/api/path/submit', (c) => run(c, 'family-people.l2', 'path-run-0003', answersFor(c.pathThird.questions, c.pathThird.questions.map((q) => q.id))), (j) => {
    assert.strictEqual(j.correct, 0);
    assert.ok(j.reviewWords.length > 0, '应有单词进入复习');
    assert.strictEqual(j.next.ref, 'family-people.st1');
  });

  // ---- 地图、单元 ----
  get('地图', '/api/path/overview', (j, c) => {
    c.pathSectionId = j.sections[0].id;
    assert.deepStrictEqual([j.totals.doneLessons, j.placement.taken], [3, false]);
  });
  get('阶段', (c) => `/api/path/section/${c.pathSectionId}`, (j) => assert.ok(j.units.some((u) => u.id === 'greetings-intro')));
  getFail('阶段不存在', '/api/path/section/no-such-section', 404);
  get('单元', '/api/path/unit/greetings-intro', (j) => assert.strictEqual(j.nodes[0].status, 'done'));
  getFail('单元不存在', '/api/path/unit/no-such-unit', 404);
  getFail('关卡不存在', '/api/path/lesson/greetings-intro.l9', 404);

  // ---- 挑战、故事、语法 ----
  get('挑战关', '/api/path/lesson/greetings-intro.ch', (j, c) => {
    c.pathChallenge = j;
    assert.strictEqual(j.kind, 'challenge');
    assert.ok(j.questions.some((q) => q.kind === 'type_en'), '挑战关应有整句输入题');
  });
  post('提交挑战，「我的意思也对」', '/api/path/submit', (c) => {
    const typed = c.pathChallenge.questions.find((q) => q.kind === 'type_en').id;
    const answers = answersFor(c.pathChallenge.questions, [typed]).map((a) => (a.id === typed ? { ...a, override: true } : a));
    return run(c, 'greetings-intro.ch', 'path-run-0004', answers);
  }, (j) => assert.deepStrictEqual([j.correct === j.total, j.next], [true, null]));
  get('故事', '/api/path/story/greetings-intro.st1', (j, c) => (c.pathStory = j));
  getFail('故事不存在', '/api/path/story/greetings-intro.st9', 404);
  post('提交故事', '/api/path/submit', (c) => run(c, 'greetings-intro.st1', 'path-run-0005', answersFor(c.pathStory.checks)), (j) => {
    assert.deepStrictEqual([j.correct === j.total, j.stars], [true, 0]);
  });
  get('语法', '/api/path/grammar/greetings-intro', (j, c) => (c.pathPoint = j.points[0]));
  getFail('语法不存在', '/api/path/grammar/no-such-unit', 404);
  get('语法索引', '/api/path/grammar-index', (j) => assert.ok(j.answered && j.groups.length > 10));
  post('提交语法小题', '/api/path/submit', (c) => run(c, c.pathPoint.id, 'path-run-0006', answersFor(c.pathPoint.quiz)), (j) => {
    assert.deepStrictEqual([j.correct === j.total, j.next], [true, null]);
  });
  postFail('提交缺 ref', '/api/path/submit', 400, { answers: [] });
  postFail('answers 非数组', '/api/path/submit', 400, { ref: 'greetings-intro.l1', answers: 'x' });
  postFail('没有可识别的作答', '/api/path/submit', 400, { ref: 'greetings-intro.l1', answers: [{ id: 'nope:order', response: 'x' }] });
  postFail('提交的关卡不存在', '/api/path/submit', 404, { ref: 'no-such-unit.l1', answers: [] });

  // ---- 来源 ----
  get('来源总览', '/api/path/sources', (j) => assert.ok(Array.isArray(j.sources)));
  get('单元署名', '/api/path/sources?unit=greetings-intro', (j) => assert.strictEqual(j.unit, 'greetings-intro'));
  getFail('署名单元不存在', '/api/path/sources?unit=no-such-unit', 404);
  getFail('署名 unit 重复', '/api/path/sources?unit=greetings-intro&unit=family-people', 404);

  // ---- 定级：起点那轮全对，最后一个定级点全错 ----
  get('定级题', '/api/path/placement', (j, c) => {
    c.pathPlacement = j;
    assert.ok(j.sections.length >= 2);
    assert.ok(j.sections.every((s) => s.questions.length === 4), '每个定级点 4 题');
  });
  const placementBody = (c) => {
    const { sections, startIndex } = c.pathPlacement;
    const last = sections[sections.length - 1];
    return {
      durationSec: 200,
      rounds: [
        { sectionId: sections[startIndex].id, answers: answersFor(sections[startIndex].questions) },
        { sectionId: last.id, answers: answersFor(last.questions, last.questions.map((q) => q.id)) },
      ],
      clientId: 'path-place-0001',
      clientTs: c.now,
    };
  };
  post('提交定级', '/api/path/placement/submit', (c) => (c.pathPlacementBody = placementBody(c)), (j, c) => {
    c.pathPlaced = j;
    assert.deepStrictEqual(j.rounds.map((r) => r.passed), [true, false]);
    assert.deepStrictEqual([j.duplicate, j.correct, j.total], [false, 4, 8]);
    assert.ok(j.section && j.skippedUnits > 0, '应定到靠后的阶段并跳过前面的单元');
  });
  post('定级重交', '/api/path/placement/submit', (c) => c.pathPlacementBody, (j, c) => {
    assert.deepStrictEqual(j, { ...c.pathPlaced, duplicate: true, rounds: [] });
  });
  postFail('定级 rounds 为空', '/api/path/placement/submit', 400, { rounds: [] });
  postFail('定级阶段不存在', '/api/path/placement/submit', 400, { rounds: [{ sectionId: 'no-such-section', answers: [] }] });
  get('定级后的地图', '/api/path/overview', (j, c) => {
    assert.deepStrictEqual([j.placement.taken, j.placement.sectionId], [true, c.pathPlaced.section.id]);
  });
}

function buildCorpus() {
  const S = [];
  const add = (method, name, url, extra) => S.push(Object.assign({ name, method, url }, extra));
  const get = (name, url, extra) => add('GET', name, url, extra);
  const head = (name, url, extra) => add('HEAD', name, url, extra);
  const post = (name, url, json, extra) => add('POST', name, url, Object.assign({ json: json === undefined ? {} : json }, extra));
  const del = (name, url, extra) => add('DELETE', name, url, extra);

  // ---- 通用：404、方法、大小写、HEAD、请求体错误 ----
  get('未知接口 404', '/api/nope');
  get('/api 本身 404', '/api');
  post('GET 接口用 POST 404', '/api/meta', {});
  add('PUT', 'PUT 404', '/api/ui-state', { json: {} });
  del('DELETE 不存在的路由 404', '/api/ui-state');
  get('路径大小写', '/API/META');
  get('尾斜杠', '/api/meta/');
  head('HEAD 走 GET', '/api/meta');
  head('HEAD 未知接口', '/api/nope');
  head('HEAD 探测对话服务', '/api/dialogue/stats');
  add('POST', '坏 JSON 400', '/api/ui-state', { body: '{bad', headers: { 'Content-Type': 'application/json' } });
  add('POST', 'strict 模式裸字符串 400', '/api/ui-state', { body: '"str"', headers: { 'Content-Type': 'application/json' } });
  add('POST', '超过 10MB 413', '/api/ui-state', { body: () => '{"a":"' + 'x'.repeat(10 * 1024 * 1024) + '"}', headers: { 'Content-Type': 'application/json' } });
  add('POST', 'UTF-8 字节数超过 10MB 413', '/api/ui-state', { body: () => '{"a":"' + '中'.repeat(3600000) + '"}', headers: { 'Content-Type': 'application/json' } });
  add('POST', '不支持的 charset → 500', '/api/ui-state', { body: '{}', headers: { 'Content-Type': 'application/json; charset=latin1' } });
  add('POST', 'text/plain 请求体被忽略', '/api/grade', { body: '{"answers":"x"}' });
  add('POST', 'URLSearchParams 请求体被忽略', '/api/ui-state', { body: () => new URLSearchParams({ 'dct-best': '1' }) });
  add('POST', 'FormData 请求体被忽略', '/api/ui-state', {
    body: () => {
      const f = new FormData();
      f.append('dct-best', '1');
      return f;
    },
  });
  add('POST', '空请求体 + json 类型', '/api/ui-state', { body: '', headers: { 'Content-Type': 'application/json' } });
  post('JSON 数组请求体（路由自己 400）', '/api/ui-state', [1, 2]);

  // ---- 核心 ----
  get('meta', '/api/meta');
  get('lessons', '/api/lessons');
  get('lessons?book=2', '/api/lessons?book=2');
  get('lesson 1/1', '/api/lesson/1/1');
  get('lesson 9/9 404', '/api/lesson/9/9');
  get('questions 按课', '/api/questions?book=1&lessonMin=1&lessonMax=3', { capture: (j, c) => (c.qids = j.questions.slice(0, 6).map((q) => q.id)) });
  get('questions countOnly', '/api/questions?book=1&countOnly=1');
  get('questions 随机 + limit', '/api/questions?book=2&random=1&limit=5');
  get('questions 重复 query 参数', '/api/questions?book=1&book=2&countOnly=1');
  post('grade', '/api/grade', (c) => ({ answers: c.qids.map((id, i) => ({ id, response: i % 2 ? 'zzz' : 'a' })) }));
  post('grade answers 非数组 400', '/api/grade', { answers: 'x' });
  post('grade answers 含 null（非对象项跳过）', '/api/grade', { answers: [null, 'x'] });
  get('progress', '/api/progress');
  get('wrong', '/api/wrong');
  get('search/index', '/api/search/index');

  // ---- 活动、计划、徽章、UI 状态 ----
  post('activity/log', '/api/activity/log', (c) => ({ source: 'dictation', correct: true, clientId: 'act-1', clientTs: c.now - 60000 }));
  post('activity/log 重复 clientId', '/api/activity/log', (c) => ({ source: 'dictation', correct: true, clientId: 'act-1', clientTs: c.now - 60000 }));
  post('activity/log source 非法 400', '/api/activity/log', { source: 'hack' });
  get('ui-state', '/api/ui-state');
  post('ui-state 写入', '/api/ui-state', { 'nce-last-lesson': { book: 1, lesson: 3 }, 'nce-viewed-lessons': ['1-1', '1-3'], 'dct-best': 80 });
  post('ui-state 非白名单键 400', '/api/ui-state', { evil: 1 });
  get('ui-state 写后读', '/api/ui-state');
  get('plan/overview', '/api/plan/overview');
  post('plan/goal', '/api/plan/goal', { goal: 25 });
  post('plan/goal 非法 400', '/api/plan/goal', { goal: -1 });
  post('plan/level', '/api/plan/level', { level: 'medium' });
  post('plan/level toString 400', '/api/plan/level', { level: 'toString' });
  get('badges', '/api/badges');

  // ---- 课文原文、原声、统计 ----
  get('lesson-text', '/api/lesson-text/1/1');
  post('lesson-text 保存', '/api/lesson-text/1/1', { en: 'Excuse me!', cn: '对不起！' });
  get('lesson-text 写后读', '/api/lesson-text/1/1');
  post('lesson-text 清空', '/api/lesson-text/1/1', { en: '' });
  get('official/meta（死端点）', '/api/official/meta');
  get('official 1/1', '/api/official/1/1');
  get('official 不存在', '/api/official/9/999');
  get('stats/grammar', '/api/stats/grammar');
  get('stats/recommend', '/api/stats/recommend?minSeen=1&maxAccuracy=100&limit=3&book=1');
  get('stats/overview', '/api/stats/overview');
  get('stats/lesson', '/api/stats/lesson');
  get('stats/training', '/api/stats/training');

  // ---- 测验、复习、句型转换、理解训练 ----
  get('exam/generate', '/api/exam/generate?book=1&count=4', { capture: (j, c) => (c.examQs = j.questions) });
  post('exam/submit', '/api/exam/submit', (c) => ({
    answers: c.examQs.map((q, i) => ({ id: q.id, response: Array.isArray(q.options) && q.options.length ? q.options[i % q.options.length] : 'x' })),
    durationSec: 95,
    scope: { book: 1 },
  }));
  get('exam/history', '/api/exam/history?limit=5');
  post('srs/add', '/api/srs/add', (c) => ({ ids: c.qids.slice(0, 3) }));
  post('srs/add ids 非数组 400', '/api/srs/add', { ids: 'x' });
  post('srs/add-words', '/api/srs/add-words', { words: ['hello', { word: 'book' }, 'zzzqqq'] });
  post('srs/add-words 空 400', '/api/srs/add-words', { words: [] });
  get('srs/due', '/api/srs/due?limit=5');
  post('srs/grade', '/api/srs/grade', (c) => ({ id: c.qids[0], response: 'zzz' }));
  post('srs/grade 不存在 404', '/api/srs/grade', { id: 'no-such-id', response: 'x' });
  get('srs/stats', '/api/srs/stats');
  get('transform/meta', '/api/transform/meta');
  get('transform/exercises', '/api/transform/exercises?book=1&limit=3', { capture: (j, c) => (c.tf = first(j.exercises, '句型转换')) });
  get('transform/exercises 随机', '/api/transform/exercises?book=2&random=1&limit=2');
  post('transform/grade', '/api/transform/grade', (c) => ({ id: c.tf.id, step: 0, response: 'I am a student.' }));
  post('transform/grade step 越界 400', '/api/transform/grade', (c) => ({ id: c.tf.id, step: 99, response: 'x' }));
  post('transform/grade 不存在 404', '/api/transform/grade', { id: 'nope', step: 0 });
  get('transform/stats', '/api/transform/stats');
  get('comprehension/meta', '/api/comprehension/meta');
  get('comprehension/quiz', '/api/comprehension/quiz?mode=read&book=2&count=3', { capture: (j, c) => (c.cq = j) });
  get('comprehension/quiz mode 非法 400', '/api/comprehension/quiz?mode=x');
  post('comprehension/grade', '/api/comprehension/grade', (c) => ({
    quizId: c.cq.quizId,
    answers: c.cq.questions.map((q) => ({ id: q.id, choice: Array.isArray(q.options) && q.options.length ? q.options[0] : 'x' })),
  }));
  post('comprehension/grade 已判过 404', '/api/comprehension/grade', (c) => ({ quizId: c.cq.quizId, answers: [{ id: 'x', choice: 'y' }] }));

  // ---- 情景对话 ----
  get('dialogue/meta', '/api/dialogue/meta');
  get('dialogue/list', '/api/dialogue/list', { capture: (j, c) => (c.dlgId = first(j.dialogues, '对话').id) });
  get('dialogue/list?category', '/api/dialogue/list?category=cafe');
  get('dialogue/stats', '/api/dialogue/stats');
  get('dialogue/:id', (c) => `/api/dialogue/${encodeURIComponent(c.dlgId)}`, {
    capture: (j, c) => {
      c.dlgTurn = j.turns.find((t) => t.practice).index;
    },
  });
  get('dialogue/:id 不存在 404', '/api/dialogue/no-such-dialogue');
  get('dialogue/:id 参数解码失败 500', '/api/dialogue/%E0%A4%A');
  get('dialogue/:id/script', (c) => `/api/dialogue/${encodeURIComponent(c.dlgId)}/script`);
  get('dialogue/:id/script 不存在 404', '/api/dialogue/no-such-dialogue/script');
  post('dialogue/grade', '/api/dialogue/grade', (c) => ({ id: c.dlgId, turn: c.dlgTurn, response: 'Hello, nice to meet you.', clientId: 'dlg-1', clientTs: c.now - 30000 }));
  post('dialogue/grade 重放', '/api/dialogue/grade', (c) => ({ id: c.dlgId, turn: c.dlgTurn, response: 'Hello, nice to meet you.', clientId: 'dlg-1', clientTs: c.now - 30000 }));
  post('dialogue/grade turn 越界 400', '/api/dialogue/grade', (c) => ({ id: c.dlgId, turn: 999 }));
  post('dialogue/complete', '/api/dialogue/complete', (c) => ({ id: c.dlgId, correct: 1, total: 1, clientId: 'dlg-2', clientTs: c.now - 1000 }));
  post('dialogue/complete 计数非法 400', '/api/dialogue/complete', (c) => ({ id: c.dlgId, correct: 2, total: 1 }));
  get('dialogue/stats 写后读', '/api/dialogue/stats');

  // ---- 两台设备同步（手机端本地接口） ----
  get('sync/local 未登录', '/api/sync/local');
  post('sync/apply 未登录 409', '/api/sync/apply', { id: 'r1', sent: {}, result: {} });
  post('sync/link 不完整 400', '/api/sync/link', { link: { token: 't' } });
  post('sync/link 登录', '/api/sync/link', { link: { token: 't', serverId: 's', deviceId: 'phone-0001', base: 'http://192.168.1.2:3737', ackId: null } });
  post('sync/link 部分更新', '/api/sync/link', { patch: { lastError: null } });
  post('sync/apply', '/api/sync/apply', { id: 'r1', sent: { vocab: { stars: [] } }, result: { vocab: { stars: [{ word: 'sync', cn: '同步' }] } } });
  post('sync/apply 数据有问题 400', '/api/sync/apply', { id: 'r2', sent: { vocab: { stars: [] } }, result: { vocab: { stars: 'x' } } });
  post('sync/link 退出登录', '/api/sync/link', { link: null });
  get('sync/local 退出后', '/api/sync/local');

  // ---- 词汇 ----
  get('vocab/words（死端点）', '/api/vocab/words?book=1');
  post('vocab/star', '/api/vocab/star', { word: 'apple', cn: '苹果', book: 1, lesson: 5 });
  post('vocab/star 缺 word 400', '/api/vocab/star', {});
  get('vocab/stars', '/api/vocab/stars');
  post('vocab/unstar', '/api/vocab/unstar', { word: 'apple' });
  get('words/list', '/api/words/list?book=1&q=ex&filter=all');
  get('words/detail', '/api/words/detail?word=book');
  get('words/stats', '/api/words/stats?book=1');
  post('words/rate', '/api/words/rate', { word: 'book', rating: 'known' });
  post('words/rate 模糊', '/api/words/rate', { word: 'book', rating: 'vague' });
  post('words/rate 非法 400', '/api/words/rate', { word: 'book', rating: 'meh' });
  post('words/mark-missed', '/api/words/mark-missed', { words: ['pen', { word: 'desk', cn: '桌子', pos: 'n.' }], book: 1 });
  post('words/spell 对', '/api/words/spell', { word: 'book', input: 'Book ' });
  post('words/spell 错', '/api/words/spell', { word: 'pen', input: 'pan' });
  get('words/study new', '/api/words/study?mode=new&limit=5&book=1');
  get('words/study due', '/api/words/study?mode=due&limit=5');
  for (const [prefix, bookQ] of [
    ['listen-vocab', '?book=1'],
    ['read-vocab', '?book=1'],
    ['global-vocab', ''],
  ]) {
    const key = prefix.replace('-', '');
    if (prefix === 'global-vocab') get(`${prefix}/info`, `/api/${prefix}/info`);
    else get(`${prefix}/books`, `/api/${prefix}/books`);
    get(`${prefix}/sample`, `/api/${prefix}/sample${bookQ ? bookQ + '&' : '?'}size=6`, { capture: (j, c) => (c[key] = j.items) });
    post(`${prefix}/grade`, `/api/${prefix}/grade`, (c) => ({ word: c[key][0].word, chosen: c[key][0].options[0], book: '1' }));
    post(`${prefix}/grade 不在词表 404`, `/api/${prefix}/grade`, { word: 'zzzqqq', chosen: 'x' });
    post(`${prefix}/finish`, `/api/${prefix}/finish`, (c) => ({ book: '1', results: c[key].map((it, i) => ({ word: it.word, band: it.band, correct: i % 3 === 0 })) }));
    post(`${prefix}/finish 空 400`, `/api/${prefix}/finish`, { results: [] });
    get(`${prefix}/history`, `/api/${prefix}/history${bookQ}`);
  }
  get('vocab-test/trend', '/api/vocab-test/trend?book=1');
  get('vocab-test/overview', '/api/vocab-test/overview?book=1');

  // ---- 雅思 ----
  get('ielts/profile', '/api/ielts/profile');
  post('ielts/profile 开启', '/api/ielts/profile', (c) => ({ active: true, examType: 'A', examDate: dayKey(c.now, 150) }));
  post('ielts/profile examType 非法 400', '/api/ielts/profile', { examType: 'X' });
  // 计划第 1 周没有 external 任务（模板第 9 周起才有）：用备份导入把开始日回拨 70 天，再给今天的 external 任务打勾
  get('backup/export（取雅思档案）', '/api/backup/export', { capture: (j, c) => (c.ieltsData = j.data.ielts) });
  post('backup/import 回拨备考开始日', '/api/backup/import', (c) => {
    const ielts = JSON.parse(JSON.stringify(c.ieltsData));
    ielts.profile.startDate = dayKey(c.now, -70);
    return { app: 'nce', version: 1, data: { ielts } };
  });
  get('ielts/plan', '/api/ielts/plan', {
    capture: (j, c) => {
      const tasks = (j.today && j.today.tasks) || [];
      const ext = tasks.find((t) => t.kind === 'external');
      c.extTask = ext ? ext.key : 'no-external-task-today';
    },
  });
  post('ielts/plan/check', '/api/ielts/plan/check', (c) => ({ date: dayKey(c.now), taskKey: c.extTask, done: true }));
  post('ielts/plan/check 日期格式 400', '/api/ielts/plan/check', { date: '2026/12/16', taskKey: 'x', done: true });
  get('ielts/vocab', '/api/ielts/vocab?limit=5');
  get('ielts/vocab limit 越界 400', '/api/ielts/vocab?limit=501');
  get('ielts/vocab 重复 query 参数 400', '/api/ielts/vocab?topic=a&topic=b');
  get('ielts/vocab-check', '/api/ielts/vocab-check', { capture: (j, c) => (c.vc = j) });
  post('ielts/vocab-check 判分', '/api/ielts/vocab-check', (c) => ({ quizId: c.vc.quizId, answers: c.vc.items.map((it, i) => ({ id: it.id, choice: i % 4 === 3 ? '' : it.options[i % it.options.length] })) }));
  post('ielts/vocab-check 无效 quizId 404', '/api/ielts/vocab-check', { quizId: 'nope', answers: [{ id: 'q1', choice: 'x' }] });
  get('ielts/writing', '/api/ielts/writing');
  get('ielts/writing?task=2', '/api/ielts/writing?task=2', { capture: (j, c) => (c.w2 = first(j.items, '写作题')) });
  get('ielts/writing/:id', (c) => `/api/ielts/writing/${c.w2.id}`);
  get('ielts/writing/:id 不存在', '/api/ielts/writing/no-such-id');
  post('ielts/writing/submit', '/api/ielts/writing/submit', (c) => ({ promptId: c.w2.id, text: words(265), durationSec: 2400, selfScores: { TR: 6, CC: 6, LR: 5.5, GRA: 5.5 } }));
  post('ielts/writing/submit 缺维度 400', '/api/ielts/writing/submit', (c) => ({ promptId: c.w2.id, text: 'x', durationSec: 1, selfScores: { TR: 6 } }));
  get('ielts/speaking', '/api/ielts/speaking');
  get('ielts/speaking?part=2', '/api/ielts/speaking?part=2', { capture: (j, c) => (c.sp = first(j.items, '口语题')) });
  get('ielts/speaking/:id', (c) => `/api/ielts/speaking/${c.sp.id}`);
  post('ielts/speaking/submit', '/api/ielts/speaking/submit', (c) => ({
    itemId: c.sp.id,
    part: c.sp.part,
    durationSec: 118,
    selfScores: { FC: 5, LR: 5, GRA: 5, P: 5.5 },
    notes: '对拍',
    clientId: 'sp-1',
    clientTs: c.now - 120000,
  }));
  post('ielts/speaking/submit 重放', '/api/ielts/speaking/submit', (c) => ({ itemId: c.sp.id, part: c.sp.part, durationSec: 118, selfScores: { FC: 5, LR: 5, GRA: 5, P: 5.5 }, clientId: 'sp-1' }));
  get('ielts/rubrics', '/api/ielts/rubrics');
  get('ielts/ai/status', '/api/ielts/ai/status');
  post('ielts/writing/:id/ai-review（MVP 关闭）', (c) => `/api/ielts/writing/${c.w2.id}/ai-review`, {});
  get('ielts/external-tests', '/api/ielts/external-tests');
  post('ielts/external-tests 录入', '/api/ielts/external-tests', (c) => ({ date: dayKey(c.now, -1), book: 18, test: 2, listening: { raw: 31 }, reading: { raw: 27 } }), {
    capture: (j, c) => (c.extId = j.item.id),
  });
  post('ielts/external-tests 非法 400', '/api/ielts/external-tests', { date: 'x' });
  del('ielts/external-tests/:id 非法 400', '/api/ielts/external-tests/bad%20id');
  del('ielts/external-tests/:id 不存在 404', '/api/ielts/external-tests/ext-nope');
  del('ielts/external-tests/:id 删除', (c) => `/api/ielts/external-tests/${c.extId}`);
  get('ielts/knowledge', '/api/ielts/knowledge', { capture: (j, c) => (c.kn = first(j.items, '知识文章').id) });
  get('ielts/knowledge/:id', (c) => `/api/ielts/knowledge/${c.kn}`);
  get('ielts/knowledge/:id 非法 400', '/api/ielts/knowledge/Bad_ID');
  post('ielts/knowledge/:id/progress', (c) => `/api/ielts/knowledge/${c.kn}/progress`, { read: true });
  get('ielts/listening', '/api/ielts/listening', { capture: (j, c) => (c.ls = first(j.items, '听力').id) });
  get('ielts/listening/:id', (c) => `/api/ielts/listening/${c.ls}`, {
    capture: (j, c) => {
      const nos = [];
      for (const g of j.groups) for (const q of g.questions || []) nos.push(q.no);
      c.lsAnswers = Object.fromEntries(nos.slice(0, 4).map((no) => [String(no), 'a']));
    },
  });
  post('ielts/listening/:id/submit', (c) => `/api/ielts/listening/${c.ls}/submit`, (c) => ({ mode: 'practice', answers: c.lsAnswers, durationSec: 420 }));
  post('ielts/listening/:id/submit mode 非法 400', (c) => `/api/ielts/listening/${c.ls}/submit`, { mode: 'x', answers: {} });
  get('ielts/reading', '/api/ielts/reading', { capture: (j, c) => (c.rd = first(j.items, '阅读').id) });
  get('ielts/reading/:id', (c) => `/api/ielts/reading/${c.rd}`, {
    capture: (j, c) => {
      const ids = [];
      for (const g of j.groups) for (const q of g.questions || []) ids.push(q.id);
      c.rdAnswers = Object.fromEntries(ids.slice(0, 5).map((id) => [id, 'TRUE']));
    },
  });
  post('ielts/reading/:id/submit', (c) => `/api/ielts/reading/${c.rd}/submit`, (c) => ({ mode: 'exam', answers: c.rdAnswers, durationSec: 1200 }));
  post('ielts/mock/start', '/api/ielts/mock/start', {}, { capture: (j, c) => (c.mock = j.mock) });
  post('ielts/mock/start 已有进行中 409', '/api/ielts/mock/start', {});
  post('ielts/mock/start 参数非法 400', '/api/ielts/mock/start', { replaceActive: 'yes' });
  get('ielts/mocks', '/api/ielts/mocks');
  get('ielts/mock/:id', (c) => `/api/ielts/mock/${c.mock.id}`);
  get('ielts/mock/:id 不存在 404', '/api/ielts/mock/no-such-mock');
  post('ielts/mock/:id/section begin', (c) => `/api/ielts/mock/${c.mock.id}/section`, { section: 'listening', action: 'begin' });
  post('ielts/mock/:id/section submit', (c) => `/api/ielts/mock/${c.mock.id}/section`, (c) => ({
    section: 'listening',
    action: 'submit',
    durationSec: 1500,
    answers: Object.fromEntries(((c.mock.paper && c.mock.paper.listening) || []).map((sid) => [sid, { 1: 'a', 2: 'b' }])),
  }));
  post('ielts/mock/:id/section 未开始就提交 400', (c) => `/api/ielts/mock/${c.mock.id}/section`, { section: 'reading', action: 'submit', answers: {} });
  post('ielts/mock/:id/section abandon', (c) => `/api/ielts/mock/${c.mock.id}/section`, { section: 'reading', action: 'abandon' });
  post('ielts/mock/:id/finish 放弃', (c) => `/api/ielts/mock/${c.mock.id}/finish`, { abandon: true });
  post('ielts/mock/start 再来一套', '/api/ielts/mock/start', { replaceActive: true });
  get('ielts/history writing', '/api/ielts/history?type=writing&limit=5');
  get('ielts/history listening', '/api/ielts/history?type=listening');
  get('ielts/history type 非法 400', '/api/ielts/history?type=x');
  get('ielts/history 重复 limit 400', '/api/ielts/history?type=writing&limit=1&limit=2');
  get('ielts/summary', '/api/ielts/summary');
  get('ielts/weakness', '/api/ielts/weakness?days=30');
  get('ielts/weakness days 非法 400', '/api/ielts/weakness?days=abc');

  // ---- 闯关（放在写后读和备份之前：让每日目标、徽章、备份导出带上闯关记录） ----
  addPathCorpus(add);

  // ---- 写后读：统计类在大量写入之后再看一遍 ----
  for (const p of ['/api/progress', '/api/wrong', '/api/stats/overview', '/api/stats/training', '/api/plan/overview', '/api/badges', '/api/srs/due?limit=10', '/api/srs/stats', '/api/words/stats', '/api/vocab-test/overview', '/api/backup/info']) {
    get(`写后读 ${p}`, p);
  }

  // ---- 备份导出、导入 ----
  get('backup/export', '/api/backup/export', { capture: (j, c) => (c.backup = j) });
  head('HEAD backup/export', '/api/backup/export');
  post('backup/import 格式不对 400', '/api/backup/import', { app: 'x' });
  post('backup/import 结构不对的键跳过', '/api/backup/import', { app: 'nce', data: { exams: { exams: 'bad' }, ui: 'x', progress: [] } });
  post('backup/import', '/api/backup/import', (c) => {
    const b = JSON.parse(JSON.stringify(c.backup));
    b.data.ui = { 'nce-onboarded': 1, 'dct-best': 42 };
    b.data.progress = { attempts: [], perQuestion: {}, wrong: {} };
    return b;
  });
  get('导入后 ui-state', '/api/ui-state');
  get('导入后 progress', '/api/progress');
  // 合并：刚才覆盖时清掉了刷题记录，再把导出的备份合并回来，另加几条只有备份里有的
  const mergeBody = (c) => {
    const b = JSON.parse(JSON.stringify(c.backup));
    const ts = c.now - 3 * 86400000;
    b.profile = { name: '另一台设备', emoji: '📱' };
    b.data.progress.attempts.push({ id: c.qids[0], correct: false, response: 'x', ts }, { id: c.qids[0], correct: true, response: 'a', ts: ts + 1 });
    b.data.activity.log.push({ ts, correct: true, source: 'words' }, { ts, correct: true, source: 'words' });
    b.data.srs.items[c.qids[0]] = { step: 3, dueAt: c.now + 86400000, reps: 4, lapses: 1, addedAt: ts };
    b.data.words.states.merged = { level: 2, correct: 1, wrong: 0, ts };
    b.data.ui['nce-viewed-lessons'] = ['1-1', '1-3'];
    b.data.vocab = { stars: 'bad' };
    return b;
  };
  post('backup/merge-preview', '/api/backup/merge-preview', mergeBody);
  post('backup/merge-preview 格式不对 400', '/api/backup/merge-preview', { app: 'nce' });
  get('预览后 progress 不变', '/api/progress');
  post('backup/import 合并', '/api/backup/import', (c) => ({ ...mergeBody(c), mode: 'merge' }));
  post('backup/import 再合并一次', '/api/backup/import', (c) => ({ ...mergeBody(c), mode: 'merge' }));
  post('backup/import mode 拼错 400', '/api/backup/import', (c) => ({ ...mergeBody(c), mode: 'Merge' }));
  get('合并后 progress', '/api/progress');
  get('合并后 wrong', '/api/wrong');
  get('合并后 badges', '/api/badges');
  get('合并后 backup/export', '/api/backup/export');
  get('导入后 backup/info', '/api/backup/info');
  post('progress/reset', '/api/progress/reset');
  get('reset 后 progress', '/api/progress');

  // ---- 档案增删切换 ----
  get('profile/list', '/api/profile/list');
  post('profile/create', '/api/profile/create', { name: '对拍档案', emoji: '🧪' }, { capture: (j, c) => (c.pid = j.id) });
  post('profile/create 同名 400', '/api/profile/create', { name: '对拍档案' });
  post('profile/create 空名 400', '/api/profile/create', { name: '  ' });
  get('新档案 ui-state', '/api/ui-state');
  post('新档案写 ui-state', '/api/ui-state', { 'dct-best': 7 });
  post('新档案 grade', '/api/grade', (c) => ({ answers: [{ id: c.qids[0], response: 'a' }] }));
  get('新档案 progress', '/api/progress');
  post('profile/rename', '/api/profile/rename', (c) => ({ id: c.pid, name: '改名档案' }));
  post('profile/switch default', '/api/profile/switch', { id: 'default' });
  get('切回后 ui-state', '/api/ui-state');
  post('profile/switch 不存在 400', '/api/profile/switch', { id: 'nope' });
  post('profile/remove 当前档案 400', '/api/profile/remove', { id: 'default' });
  post('profile/remove', '/api/profile/remove', (c) => ({ id: c.pid }));
  get('删除后 profile/list', '/api/profile/list');
  post('profile/remove 最后一个 400', '/api/profile/remove', { id: 'x' });
  return S;
}

// 设计 §14.3 T5 的归一化：去掉 id、ts、createdAt、exportedAt；带 id 的数组按 id 排序，选项数组排序
const DROP_KEYS = new Set(['id', 'ts', 'createdAt', 'exportedAt']);
const OPTION_KEYS = new Set(['options', 'choices']);
const byJson = (a, b) => {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  return x < y ? -1 : x > y ? 1 : 0;
};
function normalize(value, key) {
  if (Array.isArray(value)) {
    let items = value.slice();
    const withId = items.length && items.every((x) => x && typeof x === 'object' && !Array.isArray(x) && (typeof x.id === 'string' || typeof x.id === 'number'));
    if (withId) items.sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
    else if (OPTION_KEYS.has(key)) items = items.sort(byJson);
    return items.map((x) => normalize(x));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (DROP_KEYS.has(k)) continue;
      out[k] = normalize(value[k], k);
    }
    return out;
  }
  return value;
}

// 第一处差异的路径（报告用）
function firstDiff(a, b, at) {
  const here = at || '$';
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    const keys = Array.from(new Set(Object.keys(a).concat(Object.keys(b))));
    for (const k of keys) {
      const d = firstDiff(a[k], b[k], `${here}.${k}`);
      if (d) return d;
    }
  }
  const show = (v) => (v === undefined ? 'undefined' : JSON.stringify(v).slice(0, 160));
  return `${here}: Express=${show(a)} App=${show(b)}`;
}

function materialize(step, ctx) {
  const value = (v) => (typeof v === 'function' ? v(ctx) : v);
  const url = value(step.url);
  const headers = Object.assign({}, step.headers);
  let body;
  if (step.json !== undefined) {
    body = JSON.stringify(value(step.json));
    headers['Content-Type'] = headers['Content-Type'] || 'application/json';
  } else if (step.body !== undefined) {
    body = value(step.body);
  }
  return { method: step.method, url, headers, body };
}

async function sendExpress(server, req, clock, seed) {
  const res = await fetch(server.base + req.url, {
    method: req.method,
    headers: Object.assign({}, req.headers, { 'x-nce-test-det': `${clock},${seed}` }),
    body: req.body,
  });
  const text = req.method === 'HEAD' ? '' : await res.text();
  const cookie = res.headers.get('set-cookie') || '';
  const m = cookie.match(/nce_pid=([^;]+)/);
  return { status: res.status, headers: res.headers, text, pid: m ? decodeURIComponent(m[1]) : null };
}

async function sendApp(rt, det, req, clock, seed) {
  const pid = cookiePid(rt.win.document);
  det.set(clock, seed);
  try {
    const res = await rt.win.fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
    const text = req.method === 'HEAD' ? '' : await res.text();
    return { status: res.status, headers: res.headers, text, pid };
  } finally {
    det.clear();
  }
}

function parseMaybe(text) {
  if (!text) return { ok: true, value: null };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (e) {
    return { ok: false, value: text };
  }
}

function compareOne(e, a) {
  const diffs = [];
  if (e.status !== a.status) diffs.push(`status: Express=${e.status} App=${a.status}`);
  for (const h of ['content-type', 'content-disposition']) {
    const x = (e.headers.get(h) || '').replace(/\s+/g, '').toLowerCase();
    const y = (a.headers.get(h) || '').replace(/\s+/g, '').toLowerCase();
    if (x !== y) diffs.push(`${h}: Express=${x || '（无）'} App=${y || '（无）'}`);
  }
  const pe = parseMaybe(e.text);
  const pa = parseMaybe(a.text);
  if (pe.ok && pa.ok) {
    const d = firstDiff(normalize(pe.value), normalize(pa.value));
    if (d) diffs.push(d);
  } else if (e.text !== a.text) {
    diffs.push(`body（非 JSON）不同：Express=${e.text.slice(0, 80)} App=${a.text.slice(0, 80)}`);
  }
  return { diffs, strict: e.status === a.status && e.text === a.text };
}

function matchRoute(routes, method, url) {
  const pathname = url.split('?')[0];
  const m = method === 'HEAD' ? 'GET' : method;
  for (const r of routes) {
    if (r.method !== m) continue;
    if (r.compiled.regexp.test(pathname)) return r;
  }
  return null;
}

test('对拍：同一份请求语料在 App 运行时与真实 Express 上逐条一致（状态码、Content-Type、JSON）', async () => {
  parity.express = await startExpress();
  // 先装确定性再启动 App：模块加载时就取走 Date.now 引用的代码（如 ielts-knowledge 的 now）也要拿到固定时钟
  const det = installDeterminism(globalThis, globalThis.crypto);
  const rt = await startApp();
  parity.app = rt;
  assert.strictEqual(rt.app.state, 'ready');
  parity.routes = rt
    .localApi()
    .routes()
    .map((r) => Object.assign({}, r, { compiled: miniExpress._internal.compilePath(r.path, true), hits: 0, ok: 0 }));
  const corpus = buildCorpus();
  const base = new Date();
  base.setHours(12, 0, 0, 0); // 当天正午起，每条请求 +1 s，避开日期边界
  const ctxE = {};
  const ctxA = {};
  for (let i = 0; i < corpus.length; i++) {
    const step = corpus[i];
    const clock = base.getTime() + i * 1000;
    const seed = i + 1;
    ctxE.now = clock;
    ctxA.now = clock;
    let reqE;
    let reqA;
    try {
      reqE = materialize(step, ctxE);
      reqA = materialize(step, ctxA);
    } catch (e) {
      parity.skipped.push(`${step.name}：前置数据缺失（${e.message}）`);
      continue;
    }
    const e = await sendExpress(parity.express, reqE, clock, seed);
    const a = await sendApp(rt, det, reqA, clock, seed);
    // Express 的 Set-Cookie 中间件排在 express.json 之后：请求体解析失败（400/413/415）时不带 Set-Cookie，不比较
    if (e.pid !== null && e.pid !== a.pid) parity.cookieMismatches.push(`${step.name}：Express Set-Cookie nce_pid=${e.pid}，App document.cookie nce_pid=${a.pid}`);
    if (step.capture) {
      for (const [side, ctx, r] of [
        ['Express', ctxE, e],
        ['App', ctxA, a],
      ]) {
        try {
          step.capture(JSON.parse(r.text), ctx, r);
        } catch (err) {
          parity.skipped.push(`${step.name}：${side} 侧没能取到后续请求要用的数据（${err.message}）`);
        }
      }
    }
    const cmp = compareOne(e, a);
    const route = matchRoute(parity.routes, reqA.method, reqA.url);
    if (route) {
      route.hits++;
      if (a.status >= 200 && a.status < 300) route.ok++;
    }
    parity.results.push({ name: step.name, method: reqA.method, url: reqA.url.length > 90 ? reqA.url.slice(0, 90) + '…' : reqA.url, status: a.status, diffs: cmp.diffs, strict: cmp.strict, route });
    if (VERBOSE) console.log(`  ${cmp.diffs.length ? '✗' : '✓'} ${reqA.method} ${reqA.url.slice(0, 80)} → ${e.status}/${a.status}`);
  }
  det.clear();
  const bad = parity.results.filter((r) => r.diffs.length);
  const strict = parity.results.filter((r) => r.strict).length;
  console.log(`    对拍 ${parity.results.length} 条：归一化后一致 ${parity.results.length - bad.length}，逐字节一致 ${strict}`);
  assert.ok(!bad.length, '不一致项：\n' + bad.map((r) => `  ${r.method} ${r.url}（${r.name}）\n    ${r.diffs.join('\n    ')}`).join('\n'));
  assert.deepStrictEqual(parity.skipped, [], '语料里有请求因前置数据缺失没跑');
  assert.deepStrictEqual(parity.pathFailures, [], '闯关语料的状态码或行为不符');
  assert.deepStrictEqual(parity.cookieMismatches, [], 'nce_pid 不一致');
  assert.strictEqual(strict, parity.results.length, '固定了时钟、随机数和 UUID 之后，应当逐字节一致：\n' + parity.results.filter((r) => !r.strict).map((r) => `  ${r.method} ${r.url}`).join('\n'));
  assert.strictEqual(rt.app.state, 'ready');
});

// 只能走到错误路径的端点：写作 AI 批改在 App 里关闭（MVP，D4），两边都按「未开启」返回错误
const EXPECTED_NO_2XX = ['POST /api/ielts/writing/:id/ai-review'];

test('对拍：覆盖全部 133 个端点（含 2 个死端点），除 AI 批改外每个端点至少一次 2xx', async () => {
  assert.ok(parity.routes, '依赖上一项对拍');
  const missing = parity.routes.filter((r) => !r.hits).map((r) => `${r.method} ${r.path}`);
  const noOk = parity.routes.filter((r) => r.hits && !r.ok && !EXPECTED_NO_2XX.includes(`${r.method} ${r.path}`)).map((r) => `${r.method} ${r.path}`);
  const covered = parity.routes.length - missing.length;
  const statusCounts = {};
  for (const r of parity.results) statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
  console.log(`    覆盖端点 ${covered}/${parity.routes.length}；状态码分布 ${JSON.stringify(statusCounts)}`);
  assert.deepStrictEqual(missing, [], '没覆盖到的端点');
  assert.deepStrictEqual(noOk, [], '只覆盖到错误路径的端点');
  for (const s of [400, 404, 409, 413, 500]) assert.ok(statusCounts[s], `语料应包含 ${s}`);
  assert.ok(parity.results.some((r) => r.method === 'HEAD'), '语料应包含 HEAD');
});

test('对拍：两边落盘的 data/profiles 与 lesson-texts.json 一致（含 .trash）', async () => {
  assert.ok(parity.express && parity.app, '依赖上一项对拍');
  const dataDir = path.join(parity.express.dir, 'data');
  const expressFiles = new Map();
  const walk = (abs) => {
    for (const name of fs.readdirSync(abs)) {
      const child = path.join(abs, name);
      if (fs.statSync(child).isDirectory()) walk(child);
      else if (!name.includes('.tmp.')) expressFiles.set('data/' + path.relative(dataDir, child).split(path.sep).join('/'), fs.readFileSync(child, 'utf8'));
    }
  };
  walk(path.join(dataDir, 'profiles'));
  expressFiles.set('data/lesson-texts.json', fs.readFileSync(path.join(dataDir, 'lesson-texts.json'), 'utf8'));
  const appFiles = parity.app.native.files;
  assert.deepStrictEqual(Array.from(appFiles.keys()).sort(), Array.from(expressFiles.keys()).sort(), '文件列表');
  for (const [p, text] of expressFiles) assert.strictEqual(appFiles.get(p), text, `${p} 内容`);
  console.log(`    落盘文件 ${expressFiles.size} 个，逐字节一致`);
});

// ======================================================================
// 运行
// ======================================================================
async function main() {
  const print = console.log.bind(console);
  const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  let passed = 0;
  let failed = 0;
  const failures = [];
  try {
    for (const t of tests) {
      // lib 里的 console 输出（档案初始化提示、路由错误等）收起来，失败时再打印
      const lines = [];
      console.log = (...a) => (/^    (对拍|覆盖|落盘)/.test(String(a[0])) || /^  [✓✗] /.test(String(a[0])) ? print(...a) : lines.push(a.join(' ')));
      console.warn = console.error = console.info = (...a) => lines.push(a.map((x) => (x && x.stack) || String(x)).join(' '));
      try {
        await t.fn();
        passed++;
        print(`✓ ${t.name}`);
      } catch (e) {
        failed++;
        failures.push(t.name);
        print(`✗ ${t.name}`);
        print(`    ${String(e.stack || e.message).split('\n').join('\n    ')}`);
        if (lines.length) print(`    （测试期间的控制台输出，最后 20 行）\n      ${lines.slice(-20).join('\n      ')}`);
      } finally {
        Object.assign(console, saved);
      }
    }
  } finally {
    if (parity.express) {
      if (failed && parity.express.output.length) print('Express 输出（最后 2000 字）：\n' + parity.express.output.join('').slice(-2000));
      await parity.express.stop();
    }
  }
  print(`\n共 ${passed + failed} 项：通过 ${passed}，失败 ${failed}`);
  if (failures.length) {
    print('失败清单：');
    for (const name of failures) print(`  - ${name}`);
  }
  process.exit(failed ? 1 : 0);
}

process.on('exit', () => {
  // 兜底：异常退出时也停掉自己启动的 Express 子进程
  if (parity.express && parity.express.child.exitCode === null) parity.express.child.kill('SIGTERM');
});

main();
