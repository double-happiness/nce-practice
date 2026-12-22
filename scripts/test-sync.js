'use strict';
// 两台设备同步测试：node scripts/test-sync.js   有失败时退出码 1
// 起两个真实的 express：「电脑」挂 lib/sync-server.js，「手机」挂 routes/sync.js（子进程，各用各的临时档案目录），
// 测试在中间扮演 ios/runtime/sync.js 搬运数据。不碰真实学习数据。
const { PROFILES_DIR } = require('./isolate-profiles'); // 须在加载 lib/ 之前
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const express = require('express');

if (process.argv[2] === '--phone') {
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use('/api', require('../routes/sync'));
  const server = app.listen(0, '127.0.0.1', () => process.send({ port: server.address().port, dir: PROFILES_DIR }));
  process.on('disconnect', () => process.exit(0));
  return;
}

const profile = require('../lib/profile');
const { createSyncRouter } = require('../lib/sync-server');
const { KEYS } = require('../lib/backup-check');
const { same, changedKeys } = require('../lib/sync-merge');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
let mac = '';
let phone = '';
let phoneDir = '';
let snapshots = 0;
let snapshotFails = false;

async function call(base, method, url, body, headers = {}) {
  const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const ok = (r) => { assert.strictEqual(r.status, 200, JSON.stringify(r.body)); return r.body; };

const T0 = Date.UTC(2026, 11, 1);
const dirOf = { mac: () => path.join(PROFILES_DIR, 'default'), phone: () => path.join(phoneDir, 'default') };
const read = (side, key) => { try { return JSON.parse(fs.readFileSync(path.join(dirOf[side](), `${key}.json`), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; } };
const write = (side, key, v) => { fs.mkdirSync(dirOf[side](), { recursive: true }); fs.writeFileSync(path.join(dirOf[side](), `${key}.json`), JSON.stringify(v)); };
const all = (side) => Object.fromEntries(KEYS.map((k) => [k, read(side, k)]));
const star = (word) => ({ word, cn: `释义${word}`, book: 1, lesson: 1 });
const starsOf = (side) => (read(side, 'vocab').stars || []).map((s) => s.word).sort();

function reset() {
  for (const d of [PROFILES_DIR, phoneDir]) {
    fs.rmSync(path.join(d, '.sync'), { recursive: true, force: true });
    fs.rmSync(path.join(d, 'default'), { recursive: true, force: true });
    fs.mkdirSync(path.join(d, 'default'), { recursive: true });
  }
  snapshots = 0;
  snapshotFails = false;
}
async function login(deviceId = 'phone-0001') {
  const { code } = ok(await call(mac, 'POST', '/api/sync/code', {}));
  const r = ok(await call(mac, 'POST', '/api/sync/login', { code, deviceId, deviceName: 'iPhone' }));
  ok(await call(phone, 'POST', '/api/sync/link', { link: { ...r, base: mac, deviceId, ackId: null } }));
  return r;
}
// 一轮同步；lose: 'reply' 电脑的回复丢了；during：结果应用前手机上又发生的操作
async function sync({ lose, during } = {}) {
  const { link, data } = ok(await call(phone, 'GET', '/api/sync/local'));
  const r = await call(mac, 'POST', '/api/sync/exchange', { ackId: link.ackId || null, data }, { Authorization: `Bearer ${link.token}` });
  if (r.status !== 200 || lose === 'reply') return r;
  if (during) during();
  return { ...ok(await call(phone, 'POST', '/api/sync/apply', { id: r.body.id, sent: data, result: r.body.data })), exchange: r.body };
}
const assertSame = (msg) => assert.deepStrictEqual(changedKeys(all('mac'), all('phone')), [], msg);

test('第一次同步：两边的记录都保留，设置用电脑的', async () => {
  write('mac', 'words', { states: { book: { level: 2, correct: 1, wrong: 0, ts: T0 } }, extras: {} });
  write('phone', 'words', { states: { pen: { level: 1, correct: 0, wrong: 0, ts: T0 }, book: { level: 3, correct: 2, wrong: 0, ts: T0 + 5 } }, extras: {} });
  write('mac', 'vocab', { stars: [star('a')] });
  write('phone', 'vocab', { stars: [star('b')] });
  write('mac', 'plan', { dailyGoal: 30 });
  write('phone', 'plan', { dailyGoal: 10 });
  await login();
  await sync();
  assert.deepStrictEqual(Object.keys(read('mac', 'words').states).sort(), ['book', 'pen']);
  assert.strictEqual(read('mac', 'words').states.book.level, 3, '同一个词以最近一次为准');
  assert.deepStrictEqual(starsOf('phone'), ['a', 'b']);
  assert.strictEqual(read('phone', 'plan').dailyGoal, 30);
  assertSame();
  assert.strictEqual(snapshots, 1);
});

test('没有变化时再同步：不写数据、不做快照', async () => {
  write('mac', 'vocab', { stars: [star('a')] });
  await login();
  await sync();
  await sync();
  const before = snapshots;
  const r = await sync();
  assert.deepStrictEqual(r.changed, []);
  assert.strictEqual(r.exchange.changed, false);
  assert.strictEqual(snapshots, before);
});

test('取消收藏、已掌握、打卡、任务打勾：在哪边取消，另一边也取消', async () => {
  write('mac', 'vocab', { stars: [star('a'), star('b'), star('c')] });
  write('mac', 'ui', { 'nce-mastered-lessons': ['1-1', '1-3'], 'nce-checkin-lessons': { '1-1': '2026-12-01', '1-3': '2026-12-02' } });
  write('mac', 'ielts', { manualDone: { '2026-12-01': ['x', 'y'] } });
  await login();
  await sync(); await sync();
  write('phone', 'vocab', { stars: read('phone', 'vocab').stars.filter((s) => s.word !== 'a') });
  write('mac', 'vocab', { stars: read('mac', 'vocab').stars.filter((s) => s.word !== 'b').concat(star('d')) });
  write('phone', 'ui', { ...read('phone', 'ui'), 'nce-mastered-lessons': ['1-3'], 'nce-checkin-lessons': { '1-3': '2026-12-02' } });
  write('mac', 'ielts', { ...read('mac', 'ielts'), manualDone: { '2026-12-01': ['y'] } });
  await sync();
  assert.deepStrictEqual(starsOf('mac'), ['c', 'd']);
  assert.deepStrictEqual(read('mac', 'ui')['nce-mastered-lessons'], ['1-3']);
  assert.deepStrictEqual(read('mac', 'ui')['nce-checkin-lessons'], { '1-3': '2026-12-02' });
  assert.deepStrictEqual(read('phone', 'ielts').manualDone, { '2026-12-01': ['y'] });
  assertSame();
});

test('设置和学习位置：谁改了用谁的，两边都改了用电脑的', async () => {
  write('mac', 'plan', { dailyGoal: 20, level: 'A2' });
  write('mac', 'ui', { 'nce-last-lesson': { book: 1, lesson: 1 } });
  await login();
  await sync(); await sync();
  write('phone', 'plan', { dailyGoal: 50, level: 'B1' });
  write('mac', 'plan', { dailyGoal: 40, level: 'A2' });
  write('phone', 'ui', { 'nce-last-lesson': { book: 2, lesson: 9 } });
  await sync();
  assert.deepStrictEqual(read('phone', 'plan'), { dailyGoal: 40, level: 'B1' });
  assert.deepStrictEqual(read('mac', 'ui')['nce-last-lesson'], { book: 2, lesson: 9 });
  assertSame();
});

test('电脑的回复丢了：手机没收到的新内容不会被当成手机取消了', async () => {
  write('mac', 'vocab', { stars: [star('a')] });
  await login();
  await sync(); await sync();
  write('mac', 'vocab', { stars: [star('a'), star('new')] });
  await sync({ lose: 'reply' });
  await sync({ lose: 'reply' });
  await sync();
  assert.deepStrictEqual(starsOf('mac'), ['a', 'new']);
  assert.deepStrictEqual(starsOf('phone'), ['a', 'new']);
});

test('同步途中手机上又学了新的、又取消了：都不丢，下一轮带给电脑', async () => {
  write('mac', 'vocab', { stars: [star('a'), star('b')] });
  await login();
  await sync(); await sync();
  await sync({ during: () => {
    write('phone', 'vocab', { stars: [star('b'), star('mid')] });
    write('phone', 'words', { states: { mid: { level: 1, correct: 0, wrong: 0, ts: T0 } }, extras: {} });
  } });
  assert.deepStrictEqual(starsOf('phone'), ['b', 'mid']);
  await sync();
  assert.deepStrictEqual(starsOf('mac'), ['b', 'mid']);
  assert.strictEqual(read('mac', 'words').states.mid.level, 1);
  assertSame();
});

test('手机重装（数据空了、重新登录）：电脑的数据一条不少，全部带回手机', async () => {
  write('mac', 'vocab', { stars: [star('a'), star('b')] });
  await login();
  await sync(); await sync();
  fs.rmSync(dirOf.phone(), { recursive: true });
  await login();
  await sync();
  assert.deepStrictEqual(starsOf('mac'), ['a', 'b']);
  assert.deepStrictEqual(starsOf('phone'), ['a', 'b']);
});

test('一边的某个模块数据坏了：跳过它，另一边的不受影响，其余照常同步', async () => {
  write('mac', 'vocab', { stars: [star('a')] });
  await login();
  await sync(); await sync();
  write('phone', 'vocab', { stars: 'broken' });
  write('phone', 'plan', { dailyGoal: 5 });
  await sync();
  assert.deepStrictEqual(starsOf('mac'), ['a']);
  assert.strictEqual(read('mac', 'plan').dailyGoal, 5);
  write('mac', 'vocab', { stars: 'broken' });
  write('phone', 'vocab', { stars: [star('a'), star('z')] });
  await sync();
  assert.deepStrictEqual(starsOf('phone'), ['a', 'z']);
});

test('端到端：真实的 App 运行时登录电脑、自动同步、退出登录', async () => {
  const syncLib = require('../ios/runtime/sync');
  const doc = { readyState: 'complete', addEventListener() {} };
  const pageHandlers = {};
  const win = { document: doc, console: { warn() {} }, crypto: globalThis.crypto, NCEStore: { profileId: 'default' }, fetch: (url, init) => fetch(phone + url, init) };
  win.__NCE_APP__ = {
    profileId: 'default',
    ready: Promise.resolve(),
    bridge: {
      on: (channel, fn) => { pageHandlers[channel] = fn; return () => {}; },
      async call(op, args) {
        if (op === 'sync.info') return { deviceName: '测试手机', defaultHost: '' };
        assert.strictEqual(op, 'sync.request');
        const res = await fetch(args.url, { method: args.method, headers: { 'Content-Type': 'application/json', ...args.headers }, body: args.body });
        return { status: res.status, body: await res.text() };
      },
    },
  };
  write('mac', 'vocab', { stars: [star('a')] });
  write('phone', 'words', { states: { pen: { level: 1, correct: 0, wrong: 0, ts: T0 } }, extras: {} });
  const app = syncLib.install(win, { writeDelayMs: 50 });
  const { code } = ok(await call(mac, 'POST', '/api/sync/code', {}));
  await assert.rejects(app.login({ address: mac, code: code === '111111' ? '222222' : '111111' }), /登录码不对/);
  const state = await app.login({ address: mac.replace('http://', ''), code: ` ${code.slice(0, 3)} ${code.slice(3)}` });
  assert.strictEqual(state.loggedIn, true);
  assert.strictEqual(state.lastError, null, JSON.stringify(state.lastError));
  assertSame('登录后');
  assert.deepStrictEqual(starsOf('phone'), ['a']);
  assert.ok(read('mac', 'words').states.pen);
  write('mac', 'vocab', { stars: [star('z')] }); // 电脑上取消 a、收藏 z
  const r = await app.sync({ reason: 'manual' });
  assert.strictEqual(r.error, null);
  assert.deepStrictEqual(starsOf('phone'), ['z']);
  await app.logout();
  for (let i = 0; i < 50 && ok(await call(mac, 'GET', '/api/sync/status')).devices.length; i++) await new Promise((done) => setTimeout(done, 20));
  assert.strictEqual(ok(await call(mac, 'GET', '/api/sync/status')).devices.length, 0, '电脑上的设备也移除了');
  assert.deepStrictEqual(starsOf('phone'), ['z'], '退出登录不动学习数据');
});

test('登录码：输错、过期、用过一次、输错太多次都不行；token 不对和移除设备后 401', async () => {
  assert.strictEqual((await call(mac, 'POST', '/api/sync/login', { code: '000000', deviceId: 'phone-0001' })).status, 401);
  const { code } = ok(await call(mac, 'POST', '/api/sync/code', {}));
  assert.match(code, /^\d{6}$/);
  const wrong = code === '111111' ? '222222' : '111111';
  assert.strictEqual((await call(mac, 'POST', '/api/sync/login', { code: wrong, deviceId: 'phone-0001' })).body.code, 'E_CODE');
  ok(await call(mac, 'POST', '/api/sync/login', { code, deviceId: 'phone-0001' }));
  assert.strictEqual((await call(mac, 'POST', '/api/sync/login', { code, deviceId: 'phone-0002' })).status, 401, '用过一次就作废');
  const second = ok(await call(mac, 'POST', '/api/sync/code', {})).code;
  const bad = second === '111111' ? '222222' : '111111';
  for (let i = 0; i < 5; i++) await call(mac, 'POST', '/api/sync/login', { code: bad, deviceId: 'phone-0002' });
  assert.strictEqual((await call(mac, 'POST', '/api/sync/login', { code: second, deviceId: 'phone-0002' })).status, 401, '输错 5 次作废');
  assert.strictEqual((await call(mac, 'POST', '/api/sync/login', { code: '1', deviceId: '../x' })).status, 400);
  assert.strictEqual((await call(mac, 'POST', '/api/sync/exchange', { data: {} }, { Authorization: 'Bearer nope' })).status, 401);
  await login();
  await sync();
  const st = ok(await call(mac, 'GET', '/api/sync/status'));
  assert.strictEqual(st.devices.length, 1);
  assert.ok(!JSON.stringify(st).includes('tokenHash'));
  ok(await call(mac, 'DELETE', `/api/sync/devices/${st.devices[0].id}`));
  assert.strictEqual((await sync()).status, 401);
  const { token } = await login();
  ok(await call(mac, 'POST', '/api/sync/logout', {}, { Authorization: `Bearer ${token}` }));
  assert.strictEqual(ok(await call(mac, 'GET', '/api/sync/status')).devices.length, 0);
  assert.strictEqual((await sync()).status, 401);
});

test('电脑上快照做不成：取消同步，两边都不动', async () => {
  write('mac', 'vocab', { stars: [star('a')] });
  write('phone', 'vocab', { stars: [star('b')] });
  await login();
  snapshotFails = true;
  assert.strictEqual((await sync()).status, 503);
  assert.deepStrictEqual(starsOf('mac'), ['a']);
  assert.deepStrictEqual(starsOf('phone'), ['b']);
});

test('随机操作 300 轮（含回复丢失、途中操作）：最后两边一致，学习记录一条不少', async () => {
  let seed = 20261222;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const words = Array.from({ length: 12 }, (_, i) => `w${i}`);
  const seen = new Set();
  let ts = T0;
  const act = (side) => {
    ts += 1000;
    const w = words[rand(words.length)];
    const kind = rand(5);
    if (kind === 0) { const v = read(side, 'vocab'); const s = v.stars || []; write(side, 'vocab', { stars: s.some((x) => x.word === w) ? s.filter((x) => x.word !== w) : [...s, star(w)] }); }
    if (kind === 1) { const v = read(side, 'words'); write(side, 'words', { states: { ...(v.states || {}), [w]: { level: rand(4), correct: 0, wrong: 0, ts } }, extras: v.extras || {} }); }
    if (kind === 2) { const v = read(side, 'activity'); write(side, 'activity', { log: [...(v.log || []), { ts, correct: true, source: 'words' }] }); seen.add(ts); }
    if (kind === 3) { const v = read(side, 'ui'); const m = v['nce-mastered-lessons'] || []; write(side, 'ui', { ...v, 'nce-mastered-lessons': m.includes(w) ? m.filter((x) => x !== w) : [...m, w] }); }
    if (kind === 4) write(side, 'plan', { ...read(side, 'plan'), dailyGoal: rand(100) });
  };
  await login();
  for (let i = 0; i < 300; i++) {
    for (let k = rand(3); k > 0; k--) act(rand(2) ? 'mac' : 'phone');
    const dice = rand(10);
    await sync(dice === 0 ? { lose: 'reply' } : dice === 1 ? { during: () => act('phone') } : {});
  }
  await sync(); await sync();
  assertSame('300 轮之后');
  const logged = new Set(read('mac', 'activity').log.map((x) => x.ts));
  assert.deepStrictEqual([...seen].filter((t) => !logged.has(t)), []);
  assert.ok(same(read('mac', 'words'), read('phone', 'words')));
});

(async () => {
  const child = fork(__filename, ['--phone'], { env: { ...process.env } });
  const info = await new Promise((resolve, reject) => { child.once('message', resolve); child.once('exit', () => reject(new Error('手机端进程没起来'))); });
  phone = `http://127.0.0.1:${info.port}`;
  phoneDir = info.dir;
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use('/api', createSyncRouter({ takeSnapshot: () => { snapshots++; if (snapshotFails) throw new Error('disk full'); } }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  mac = `http://127.0.0.1:${server.address().port}`;
  assert.notStrictEqual(phoneDir, PROFILES_DIR);
  assert.ok(phoneDir.startsWith(fs.realpathSync(os.tmpdir())) || phoneDir.startsWith(os.tmpdir()));
  profile.list();
  let failed = 0;
  for (const t of tests) {
    reset();
    try { await t.fn(); console.log(`✓ ${t.name}`); } catch (e) { failed++; console.log(`✗ ${t.name}\n    ${e.stack}`); }
  }
  child.disconnect();
  server.close();
  console.log(`\n共 ${tests.length} 项：通过 ${tests.length - failed}，失败 ${failed}`);
  process.exitCode = failed ? 1 : 0;
})();
