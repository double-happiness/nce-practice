'use strict';
/*
 * iOS App —— 和电脑同步学习数据（ios/runtime/sync.js）的测试
 *
 * 运行：node scripts/test-app-sync.js      有失败时退出码 1
 *
 * 原生一侧用 bridge-client 的假桥，sync.request 接到内存里的假电脑；本机 /api/sync/* 也打桩（真实的在 routes/sync.js）。
 * 合并算法不在这里测。覆盖：
 *   - 登录：地址和登录码容错、码错、不是学习库、重新登录沿用设备号；
 *   - 一轮同步：先核对是哪台电脑再发数据、换备用地址、ackId 与 apply 的参数、各种失败；
 *   - 自动触发：启动、回前台、写入后静默；不自己触发自己、并发合并、切换档案和自测启动时不同步。
 * 不需要网络和 Xcode，不写任何文件。
 */

const assert = require('node:assert');
const { createFakeBridge } = require('../ios/runtime/bridge-client');
const syncLib = require('../ios/runtime/sync');

const WRITE_DELAY_MS = 60;
const HOME = 'http://192.168.1.5:3737';
const LOCAL_NAME = 'http://mac.local:3737';
const TOKEN = 'secret-token';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const clone = (value) => JSON.parse(JSON.stringify(value));
const fail = (code, message) => Object.assign(new Error(message), { code });

function savedLink(patch) {
  return Object.assign({
    base: HOME, addresses: [LOCAL_NAME, HOME], serverId: 'mac-1', serverName: '书房的 Mac',
    profile: { id: 'default', name: '小明', emoji: '🙂' }, deviceId: 'device-1', token: TOKEN,
    ackId: 'r0', lastSyncAt: 1000, lastError: null,
  }, patch);
}

// ---------- 假电脑（可以有几台，按地址区分）----------
function createServer({ serverId = 'mac-1', hello } = {}) {
  const server = { serverId, code: '482913', loginValid: true, results: 0, changed: true };
  server.handle = function (path, args) {
    const body = args.body && JSON.parse(args.body);
    if (path === '/api/sync/hello') {
      return hello || { status: 200, data: { app: 'nce', sync: 1, serverId: server.serverId, name: '书房的 Mac' } };
    }
    if (path === '/api/sync/login') {
      if (body.code !== server.code) return { status: 401, data: { error: '登录码不对', code: 'E_CODE' } };
      const profile = { id: 'default', name: '小明', emoji: '🙂' };
      return { status: 200, data: { token: TOKEN, serverId: server.serverId, profile, addresses: [LOCAL_NAME, HOME] } };
    }
    if (path === '/api/sync/exchange') {
      if (!server.loginValid) return { status: 401, data: { error: '未登录', code: 'E_LOGIN' } };
      const id = 'r' + ++server.results;
      return { status: 200, data: server.reply || { id, data: { merged: id }, changed: true, addresses: [LOCAL_NAME, HOME] } };
    }
    return { status: 404, data: { error: 'not found' } };
  };
  return server;
}

// ---------- 假页面 ----------
// servers：{ 地址: 假电脑 }，没列出的地址连不上
function createPage({ link = null, servers = { [HOME]: createServer() }, selftest = false, exchangeDelay = 0 } = {}) {
  const page = {
    link: clone(link), data: { progress: 'v1' }, servers, remote: [], local: [], warnings: [], events: [],
    applyFails: false, changedKeys: ['progress'], profileGate: null, exchangeDelay, hostInfo: { deviceName: '小明的 iPhone', defaultHost: 'mac.local' },
  };
  const bridge = createFakeBridge({
    'sync.info': () => page.hostInfo,
    async 'sync.request'(args) {
      const url = new URL(args.url);
      page.remote.push({ base: url.origin, path: url.pathname, args, body: args.body && JSON.parse(args.body) });
      if (page.denied) throw fail('E_DENIED', '没有本地网络权限');
      if (url.pathname === '/api/sync/exchange') {
        if (page.onExchange) await page.onExchange();
        await tick(page.exchangeDelay);
      }
      const server = page.servers[url.origin];
      if (!server) throw fail('E_OFFLINE', '连不上');
      const reply = server.handle(url.pathname, args);
      return { status: reply.status, body: reply.html || JSON.stringify(reply.data) };
    },
  });

  function handleLocal(url, body) {
    if (url === '/api/sync/local') return { link: clone(page.link), data: clone(page.data) };
    if (url === '/api/sync/link') {
      if (body.patch) Object.assign(page.link, body.patch);
      else page.link = clone(body.link);
      return { ok: true };
    }
    if (url === '/api/sync/apply') {
      if (page.applyFails) return null;
      Object.assign(page.link, { ackId: body.id, lastSyncAt: Date.now() });
      page.data = body.result;
      return { ok: true, changed: page.changedKeys };
    }
    return { ok: true };
  }

  const win = {
    document: { readyState: 'complete', addEventListener() {} },
    console: { warn: (text) => page.warnings.push(String(text)) },
    crypto: globalThis.crypto,
    NCEStore: { profileId: 'default' },
    webkit: { messageHandlers: { nce: {} } },
    __NCE_APP__: { profileId: 'default', ready: Promise.resolve(), bridge },
    async fetch(url, init) {
      const body = init && init.body ? JSON.parse(init.body) : null;
      page.local.push({ url, body });
      if (url.startsWith('/api/profile/')) await page.profileGate;
      if (url === '/api/bad') return { ok: false, status: 400, json: async () => ({ error: '不行' }) };
      const reply = handleLocal(url, body);
      if (!reply) return { ok: false, status: 500, json: async () => ({ error: '写入失败' }) };
      return { ok: true, status: 200, json: async () => reply };
    },
  };
  if (selftest) win.__NCE_SELFTEST__ = {};
  const sync = syncLib.install(win, { writeDelayMs: WRITE_DELAY_MS });
  sync.onChange((state, result) => page.events.push({ state, result }));
  return Object.assign(page, {
    win, bridge, sync,
    count: (path) => page.remote.filter((r) => r.path === path).length,
    exchanges: () => page.remote.filter((r) => r.path === '/api/sync/exchange'),
    lastLocal: (url) => page.local.filter((r) => r.url === url).pop(),
    write: (url = '/api/progress') => win.fetch(url, { method: 'POST' }),
    foreground: () => bridge._emit('app', { type: 'foreground' }),
  });
}

// 等启动时的那次自动同步跑完
async function startedPage(options) {
  const page = createPage(options);
  await tick(30);
  return page;
}

const loggedInPage = (options) => startedPage(Object.assign({ link: savedLink() }, options));

// ---------- 输入容错 ----------
test('地址规整：可省略 http:// 和端口，全角、空格、路径都能认', () => {
  const cases = {
    '192.168.1.5': HOME,
    ' http://192.168.1.5:3737/ ': HOME,
    '１９２．１６８．１．５：３７３７': HOME,
    '192。168。1。5': HOME,
    'ｈｔｔｐ：／／192.168.1.5': HOME,
    'http://192.168.1.5:3737/#backup': HOME,
    'Mac.local': LOCAL_NAME,
    'mac.local.': LOCAL_NAME,
    'mac.local:8080': 'http://mac.local:8080',
  };
  for (const [input, expected] of Object.entries(cases)) assert.strictEqual(syncLib.normalizeAddress(input), expected, input);
  for (const bad of ['', '  ', null, 'http://', 'a@b.local', 'mac.local:99999', 'mac.local:0', 'mac..local', '我的电脑']) {
    assert.throws(() => syncLib.normalizeAddress(bad), { code: 'E_ADDRESS' }, String(bad));
  }
});

test('登录码规整：全角、空格、短横都能认，不是 6 位数字直接提示', () => {
  for (const input of ['482913', ' 482 913 ', '４８２９１３', '482-913']) assert.strictEqual(syncLib.normalizeCode(input), '482913');
  for (const bad of ['', '48291', '4829133', 'abcdef']) assert.throws(() => syncLib.normalizeCode(bad), { code: 'E_CODE' });
});

test('没有 randomUUID（非安全上下文）时也能生成设备号', () => {
  const id = syncLib.createDeviceId({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) });
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

// ---------- 登录 ----------
test('登录成功：保存登录信息，随后立刻同步一次', async () => {
  const page = await startedPage();
  assert.strictEqual(page.sync.getState().loggedIn, false);
  const state = await page.sync.login({ address: '192.168.1.5', code: '482 913' });

  const login = page.remote.find((r) => r.path === '/api/sync/login');
  assert.strictEqual(login.body.code, '482913');
  assert.strictEqual(login.body.deviceName, '小明的 iPhone');
  assert.match(login.body.deviceId, /^[0-9a-f-]{36}$/);
  const saved = page.local.find((r) => r.body && r.body.link).body.link;
  assert.deepStrictEqual(saved, {
    base: HOME, addresses: [LOCAL_NAME, HOME], serverId: 'mac-1', serverName: '书房的 Mac',
    profile: { id: 'default', name: '小明', emoji: '🙂' }, deviceId: login.body.deviceId, token: TOKEN,
    ackId: null, lastSyncAt: null, lastError: null,
  });
  assert.strictEqual(page.exchanges().length, 1);
  assert.strictEqual(page.exchanges()[0].body.ackId, null);
  assert.strictEqual(typeof state.lastSyncAt, 'number');
  assert.deepStrictEqual(Object.assign({}, state, { lastSyncAt: 0 }), {
    loggedIn: true, busy: false, serverName: '书房的 Mac', profileName: '小明', base: HOME, lastSyncAt: 0, lastError: null,
  });
  assert.ok(page.events.some((e) => e.state.busy), '登录过程中页面能看到 busy');
});

test('登录码不对：带 E_CODE 和电脑给的说明，不保存', async () => {
  const page = await startedPage();
  await assert.rejects(page.sync.login({ address: HOME, code: '000000' }), { code: 'E_CODE', message: '登录码不对' });
  assert.strictEqual(page.link, null);
  assert.strictEqual(page.sync.getState().busy, false);
  assert.strictEqual(page.exchanges().length, 0);
});

test('地址上不是学习库（网页、别的服务、旧版）或版本不同：不发登录码', async () => {
  const cases = [
    [{ status: 200, html: '<html>路由器</html>' }, 'E_NOT_NCE'],
    [{ status: 200, data: { app: 'other' } }, 'E_NOT_NCE'],
    [{ status: 404, data: { error: 'not found' } }, 'E_NOT_NCE'],
    [{ status: 200, data: { app: 'nce', sync: 2 } }, 'E_VERSION'],
  ];
  for (const [hello, code] of cases) {
    const page = await startedPage({ servers: { [HOME]: createServer({ hello }) } });
    await assert.rejects(page.sync.login({ address: HOME, code: '482913' }), { code });
    assert.strictEqual(page.count('/api/sync/login'), 0);
  }
});

test('登录时连不上：把原生的原因交给页面', async () => {
  const page = await startedPage({ servers: {} });
  await assert.rejects(page.sync.login({ address: HOME, code: '482913' }), { code: 'E_OFFLINE', message: '连不上' });
});

test('重新登录：沿用设备号；同一账号保留 ackId，换了电脑就清空', async () => {
  const same = await loggedInPage();
  await same.sync.login({ address: HOME, code: '482913' });
  const saved = same.local.find((r) => r.body && r.body.link).body.link;
  assert.strictEqual(saved.deviceId, 'device-1');
  assert.strictEqual(saved.ackId, 'r1');

  const other = await loggedInPage({ servers: { [HOME]: createServer({ serverId: 'mac-2' }) } });
  await other.sync.login({ address: HOME, code: '482913' });
  const next = other.local.find((r) => r.body && r.body.link).body.link;
  assert.strictEqual(next.deviceId, 'device-1');
  assert.strictEqual(next.ackId, null);
});

test('改地址：是同一台电脑就换过去并同步，不重新登录；不是或连不上就保持原样', async () => {
  const moved = 'http://192.168.1.99:3737';
  const other = 'http://192.168.1.50:3737';
  const page = await loggedInPage({ servers: { [moved]: createServer(), [other]: createServer({ serverId: 'mac-2' }) } });
  assert.strictEqual(page.sync.getState().lastError.code, 'E_OFFLINE', '旧地址已经连不上');
  const base = page.link.base;
  await assert.rejects(page.sync.setAddress('我的电脑'), { code: 'E_ADDRESS' });
  await assert.rejects(page.sync.setAddress('192.168.1.50'), { code: 'E_OTHER_SERVER' });
  await assert.rejects(page.sync.setAddress('192.168.1.51'), { code: 'E_OFFLINE' });
  assert.strictEqual(page.link.base, base);
  assert.strictEqual(page.exchanges().length, 0, '没核对通过之前不发数据和 token');

  const state = await page.sync.setAddress('192.168.1.99');
  assert.strictEqual(state.base, moved);
  assert.strictEqual(state.lastError, null);
  assert.strictEqual(page.link.base, moved);
  assert.strictEqual(page.exchanges().length, 1);
  assert.strictEqual(page.count('/api/sync/login'), 0);
  assert.strictEqual(page.events.filter((e) => e.result).pop().result.reason, 'address');
});

test('没登录时改地址：直接拒绝', async () => {
  const page = await startedPage();
  await assert.rejects(page.sync.setAddress('192.168.1.5'), { code: 'E_LOGIN' });
  assert.strictEqual(page.remote.length, 0);
});

test('退出登录：只清登录信息，通知电脑移除设备，之后不再同步', async () => {
  const page = await loggedInPage();
  await page.sync.logout();
  assert.deepStrictEqual(page.lastLocal('/api/sync/link').body, { link: null });
  assert.strictEqual(page.sync.getState().loggedIn, false);
  await tick(20);
  const last = page.remote[page.remote.length - 1];
  assert.strictEqual(last.path, '/api/sync/logout', '通知电脑移除这台设备');
  assert.strictEqual(last.args.headers.Authorization, 'Bearer ' + TOKEN);
  const before = page.remote.length;
  assert.deepStrictEqual((await page.sync.sync({ reason: 'manual' })).changed, []);
  page.foreground();
  await page.write();
  await tick(WRITE_DELAY_MS + 40);
  assert.strictEqual(page.remote.length, before);
});

// ---------- 一轮同步 ----------
test('同步成功：ackId、token、apply 参数正确，登录信息更新', async () => {
  const page = await loggedInPage();
  const [exchange] = page.exchanges();
  assert.deepStrictEqual(exchange.body, { ackId: 'r0', data: { progress: 'v1' } });
  assert.strictEqual(exchange.args.headers.Authorization, 'Bearer ' + TOKEN);
  assert.deepStrictEqual(page.lastLocal('/api/sync/apply').body, { id: 'r1', sent: { progress: 'v1' }, result: { merged: 'r1' } });
  assert.deepStrictEqual(page.lastLocal('/api/sync/link').body, { patch: { base: HOME, addresses: [LOCAL_NAME, HOME], lastError: null } });
  const { result } = page.events[page.events.length - 1];
  assert.deepStrictEqual(result, { changed: ['progress'], reason: 'start', error: null }, '自动同步的结果也通知页面');

  await page.sync.sync({ reason: 'manual' });
  assert.strictEqual(page.exchanges()[1].body.ackId, 'r1', '下一次带上刚应用的结果 id');
});

test('上次的地址不通：换备用地址，并记住新的', async () => {
  const page = await loggedInPage({ servers: { [LOCAL_NAME]: createServer() } });
  assert.deepStrictEqual(page.remote.map((r) => r.base + r.path), [
    HOME + '/api/sync/hello', LOCAL_NAME + '/api/sync/hello', LOCAL_NAME + '/api/sync/exchange',
  ]);
  assert.strictEqual(page.remote[0].args.timeoutMs, syncLib.HELLO_TIMEOUT_MS);
  assert.strictEqual(page.link.base, LOCAL_NAME);
  assert.strictEqual(page.sync.getState().base, LOCAL_NAME);
});

test('地址现在是另一台电脑：不发数据和 token', async () => {
  const other = createServer({ serverId: 'mac-2' });
  const page = await loggedInPage({ servers: { [HOME]: other, [LOCAL_NAME]: other } });
  assert.strictEqual(page.exchanges().length, 0);
  assert.ok(!JSON.stringify(page.remote).includes(TOKEN));
  assert.strictEqual(page.sync.getState().lastError.code, 'E_OTHER_SERVER');
});

test('连不上：记下原因，不 reject、不重试，同样的错误不反复写盘；恢复后清掉', async () => {
  const page = await loggedInPage({ servers: {} });
  assert.strictEqual(page.link.lastError.code, 'E_OFFLINE');
  const result = await page.sync.sync({ reason: 'manual' });
  assert.deepStrictEqual(result.changed, []);
  assert.strictEqual(result.error.code, 'E_OFFLINE');
  assert.strictEqual(page.local.filter((r) => r.url === '/api/sync/link').length, 1);
  const before = page.remote.length;
  await tick(WRITE_DELAY_MS * 2);
  assert.strictEqual(page.remote.length, before);

  page.servers = { [HOME]: createServer() };
  await page.sync.sync({ reason: 'manual' });
  assert.strictEqual(page.link.lastError, null);
  assert.strictEqual(page.sync.getState().lastError, null);
});

test('没有本地网络权限：直接报 E_DENIED，不再试别的地址', async () => {
  const page = createPage({ link: savedLink() });
  page.denied = true;
  await tick(30);
  assert.strictEqual(page.remote.length, 1);
  assert.strictEqual(page.link.lastError.code, 'E_DENIED');
});

test('本机应用失败：ackId 不前进，下次仍带旧的', async () => {
  const page = createPage({ link: savedLink() });
  page.applyFails = true;
  await tick(30);
  assert.strictEqual(page.link.ackId, 'r0');
  assert.deepStrictEqual(page.link.lastError, { code: 'E_LOCAL', message: '写入失败' });
  page.applyFails = false;
  await page.sync.sync({ reason: 'manual' });
  assert.strictEqual(page.exchanges()[1].body.ackId, 'r0');
  assert.strictEqual(page.link.ackId, 'r2');
});

test('登录失效（401）：提示重新登录，登录信息和学习数据都保留', async () => {
  const server = createServer();
  server.loginValid = false;
  const page = await loggedInPage({ servers: { [HOME]: server } });
  assert.deepStrictEqual(page.sync.getState().lastError, { code: 'E_LOGIN', message: '登录已失效，请重新登录' });
  assert.strictEqual(page.sync.getState().loggedIn, true);
  assert.strictEqual(page.link.token, TOKEN);
  assert.deepStrictEqual(page.data, { progress: 'v1' });
});

test('电脑返回的结果不完整：不应用', async () => {
  const server = createServer();
  server.reply = { id: 'r1' };
  const page = await loggedInPage({ servers: { [HOME]: server } });
  assert.strictEqual(page.lastLocal('/api/sync/apply'), undefined);
  assert.strictEqual(page.link.lastError.code, 'E_BAD_REPLY');
});

test('token 不进日志', async () => {
  const page = await loggedInPage({ servers: {} });
  page.servers = { [HOME]: createServer({ hello: { status: 500, data: null } }) };
  await page.sync.sync({ reason: 'manual' });
  assert.ok(page.warnings.length);
  assert.ok(!page.warnings.join('\n').includes(TOKEN));
});

// ---------- 自动触发 ----------
test('回到前台：同步一次', async () => {
  const page = await loggedInPage();
  page.foreground();
  await tick(30);
  assert.strictEqual(page.exchanges().length, 2);
});

test('学习数据写入：静默一段时间后只同步一次；读请求和失败的写不触发', async () => {
  const page = await loggedInPage();
  await page.win.fetch('/api/progress');
  await page.write('/api/bad');
  await tick(WRITE_DELAY_MS + 40);
  assert.strictEqual(page.exchanges().length, 1);

  await page.write();
  await tick(WRITE_DELAY_MS * 0.6);
  await page.write();
  await tick(WRITE_DELAY_MS * 0.6);
  assert.strictEqual(page.exchanges().length, 1, '又有写入就重新计时');
  await tick(WRITE_DELAY_MS + 40);
  assert.strictEqual(page.exchanges().length, 2);
});

test('同步自己的写请求不触发下一次同步', async () => {
  const page = await loggedInPage();
  await tick(WRITE_DELAY_MS * 3);
  assert.strictEqual(page.exchanges().length, 1);
});

test('同步途中又触发几次：只补跑一轮，各轮的变化合在一起', async () => {
  const page = await loggedInPage({ exchangeDelay: 20 });
  await tick(30);
  const before = page.exchanges().length;
  const first = page.sync.sync({ reason: 'manual' });
  const second = page.sync.sync({ reason: 'manual' });
  page.foreground();
  assert.strictEqual(first, second);
  page.onExchange = () => {
    page.changedKeys = page.exchanges().length === before + 1 ? ['words'] : ['progress'];
  };
  assert.deepStrictEqual((await first).changed.sort(), ['progress', 'words']);
  assert.strictEqual(page.exchanges().length, before + 2);
});

test('同步途中切换档案：合并结果不写进新档案；切换后到页面刷新前也不同步', async () => {
  const page = await loggedInPage();
  const applied = () => page.local.filter((r) => r.url === '/api/sync/apply').length;
  const before = applied();
  let finishSwitch;
  page.profileGate = new Promise((resolve) => { finishSwitch = resolve; });
  let switching;
  page.onExchange = () => { switching = page.write('/api/profile/switch'); };
  const result = await page.sync.sync({ reason: 'manual' });
  assert.deepStrictEqual(result, { changed: [], reason: 'manual', error: null });
  assert.strictEqual(applied(), before);

  page.win.__NCE_APP__.profileId = 'p2';
  finishSwitch();
  await switching;
  const requests = page.remote.length;
  page.foreground();
  await tick(30);
  assert.strictEqual(page.remote.length, requests);
});

test('同步途中退出登录：结果不应用，登录信息不会被写回来', async () => {
  const page = await loggedInPage();
  const applied = () => page.local.filter((r) => r.url === '/api/sync/apply').length;
  const before = applied();
  page.onExchange = () => page.sync.logout();
  await page.sync.sync({ reason: 'manual' });
  assert.strictEqual(applied(), before);
  assert.strictEqual(page.link, null);
  assert.strictEqual(page.sync.getState().loggedIn, false);
});

test('自测启动：启动、回前台、写入都不自动同步', async () => {
  const page = await loggedInPage({ selftest: true });
  page.foreground();
  await page.write();
  await tick(WRITE_DELAY_MS + 40);
  assert.strictEqual(page.remote.length, 0);
});

test('默认地址取自原生；没有原生桥时不安装', async () => {
  const page = await startedPage();
  assert.strictEqual(await page.sync.defaultHost(), 'mac.local');
  delete page.bridge.handlers['sync.info'];
  assert.strictEqual(await page.sync.defaultHost(), '');
  const web = { document: {}, __NCE_APP__: {} };
  assert.strictEqual(syncLib.autoInstall(web), null);
  assert.strictEqual(web.__NCE_APP__.sync, undefined);
});

async function main() {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`✓ ${t.name}`);
    } catch (e) {
      failed++;
      console.log(`✗ ${t.name}\n    ${String(e.stack || e).split('\n').join('\n    ')}`);
    }
  }
  console.log(`\n共 ${tests.length} 项：通过 ${tests.length - failed}，失败 ${failed}`);
  process.exit(failed ? 1 : 0);
}

main();
