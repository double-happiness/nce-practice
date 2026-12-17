'use strict';
/*
 * iOS 离线 App —— 每日学习提醒测试（依据 docs/design/ios-standalone-app-20261216.md §2.3 L3、§7.3.5、§8.4 的 notify.*）
 *
 * 运行：node scripts/test-app-reminder.js      有失败时退出码 1
 *
 * 加载真实的 public/js/pwa.js、public/js/feat-plan.js 和 ios/runtime/reminder.js，原生一侧用 bridge-client 的假桥
 * （权限、待发列表的行为模拟 ios/NCE/Bridge/NotifyBridge.swift；排期的日期计算由 XCTest 测）。覆盖：
 *   - 提醒卡：有桥时显示且文案不含浏览器用语；没有桥（__NCE_APP__ = {}）、原生不支持 notify 时不显示；
 *     网页版仍是原来的卡；
 *   - 打开开关才请求权限；被拒时给设置路径和跳转按钮，从系统设置回来自动生效；
 *   - 重排时机：启动、回到前台、学习数据写入、进后台前；达标日期的传法；当前档案没开提醒时撤掉；
 *   - 点通知后进入学习计划页。
 * 不需要 Xcode，不写任何文件。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createDocument } = require('./fixtures/app-panel-dom');
const { createFakeBridge } = require('../ios/runtime/bridge-client');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const PWA = read('public/js/pwa.js');
const PLAN = read('public/js/feat-plan.js');
const REMINDER = read('ios/runtime/reminder.js');
const BROWSER_ONLY_TEXT = /浏览器|安装|PWA|保持本页面|主屏幕/;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- DOM 桩补充：feat-plan.js 用 innerHTML 拼页面 ----------
const ElementClass = createDocument().createElement('div').constructor;
const VOID_TAGS = new Set(['input', 'line', 'polyline']);
const decode = (t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

function parseInto(root, html) {
  const stack = [root];
  for (const [token, close, open, attrs] of html.matchAll(/<\/([\w-]+)>|<([\w-]+)((?:"[^"]*"|[^">])*)>|[^<]+/g)) {
    const parent = stack[stack.length - 1];
    if (close) stack.pop();
    else if (open) {
      const el = root.ownerDocument.createElement(open);
      for (const [, name, value] of attrs.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) {
        el.setAttribute(name, value === undefined ? '' : decode(value));
        if (name === 'value') el.value = decode(value);
        if (name === 'checked' || name === 'disabled') el[name] = true;
      }
      parent.appendChild(el);
      if (!VOID_TAGS.has(open) && !attrs.endsWith('/')) stack.push(el);
    } else parent.appendChild(root.ownerDocument.createTextNode(decode(token)));
  }
  assert.strictEqual(stack.length, 1, '页面的 HTML 标签没有配对');
}

Object.defineProperties(ElementClass.prototype, {
  innerHTML: {
    configurable: true,
    set(html) {
      this.textContent = '';
      parseInto(this, html);
    },
  },
  isConnected: {
    configurable: true,
    get() {
      let node = this;
      while (node.parentNode) node = node.parentNode;
      return node === this.ownerDocument;
    },
  },
  dataset: {
    configurable: true,
    get() {
      return new Proxy({}, { get: (_, key) => this.getAttribute('data-' + key) });
    },
  },
});
ElementClass.prototype.replaceWith = function (next) {
  const siblings = this.parentNode.childNodes;
  const index = siblings.indexOf(this);
  const parent = this.parentNode;
  this.remove();
  if (next.parentNode) next.parentNode.removeChild(next);
  next.parentNode = parent;
  parent.childNodes.splice(index, 0, next);
};

// ---------- 假原生 ----------
// permission：系统里的当前授权；answer：用户在权限框上点的结果
function createNative({ permission = 'default', answer = 'granted', tapped = false, supported = true } = {}) {
  const native = { permission, answer, tapped, banner: true, scheduled: null, openedSettings: 0 };
  const status = () => ({ permission: native.permission, banner: native.banner });
  const fail = (code, message) => Object.assign(new Error(message), { code });
  const handlers = {
    'notify.status': status,
    'notify.request'() {
      if (native.permission === 'default') native.permission = native.answer;
      return status();
    },
    'notify.schedule'(args) {
      if (native.scheduleError) throw fail('E_IO', native.scheduleError);
      if (native.permission !== 'granted') throw fail('E_DENIED', '没有通知权限');
      native.scheduled = args;
      return { count: args.metDate ? 59 : 60, nextDate: args.metDate ? shiftDate(args.metDate, 1) : today() };
    },
    'notify.cancel'() {
      native.scheduled = null;
      return {};
    },
    'notify.settings'() {
      native.openedSettings++;
      return { opened: true };
    },
    'notify.tapped'() {
      const value = native.tapped;
      native.tapped = false;
      return { tapped: value };
    },
  };
  if (!supported) {
    for (const op of Object.keys(handlers)) {
      handlers[op] = () => {
        throw fail('E_UNKNOWN_OP', '不支持的操作 ' + op);
      };
    }
  }
  native.bridge = createFakeBridge(handlers);
  native.ops = () => native.bridge.calls.map((c) => c.op);
  native.lastCall = (op) => native.bridge.calls.filter((c) => c.op === op).pop();
  return native;
}

const pad = (n) => String(n).padStart(2, '0');
const formatDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => formatDate(new Date());
function shiftDate(date, days) {
  const [y, m, d] = date.split('-').map(Number);
  return formatDate(new Date(y, m - 1, d + days));
}

// ---------- 假页面 ----------
// app：undefined 网页版；'bare' 是 __NCE_APP__ = {}；否则传 createNative() 的结果
function createPage({ app, skillsMet = 2, reminder = null, notification = null } = {}) {
  const document = createDocument({ readyState: 'complete' });
  const page = { skillsMet, overviewFails: false, requests: [], toasts: [], features: {}, gotoTabs: [], warnings: [] };
  const storage = new Map(reminder ? [['nce-reminder', JSON.stringify(reminder)]] : []);
  const cache = {};
  const overview = () => ({
    goal: 10, todayCount: 3, streak: 1, totalDays: 1, todayAccuracy: 100, level: 'starter', levels: [],
    skills: [{ key: 'listen', icon: '🎧', label: '听', desc: '听写', unit: '次', tab: 'dictation', target: 1, done: 0, met: false }],
    skillsMet: page.skillsMet, skillsTotal: 5,
    calendar: [{ date: shiftDate(today(), -1), count: 1, accuracy: 100 }, { date: today(), count: 3, accuracy: 100 }],
  });
  const win = {
    document,
    navigator: {},
    location: { hash: '' },
    console: Object.assign({}, console, { warn: (text) => page.warnings.push(String(text)) }),
    setTimeout, clearTimeout,
    setInterval: () => 0, // pwa.js 的网页版定时检查，测试里不需要
    addEventListener() {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    async fetch(url, init) {
      page.requests.push(`${(init && init.method) || 'GET'} ${url}`);
      if (url === '/api/bad') return { ok: false, status: 400 };
      if (url === '/api/plan/overview' && page.overviewFails) return { ok: false, status: 500 };
      const body = url === '/api/plan/overview' ? overview() : url === '/api/badges' ? { badges: [] } : { ok: true };
      return { ok: true, status: 200, json: async () => body };
    },
    NCEStore: {
      profileId: 'default',
      get: (k) => cache[k],
      set: (k, v) => { cache[k] = v; },
    },
    NCE: {
      escapeHtml: (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
      api: (url, init) => win.fetch(url, init).then((r) => r.json()),
      toast: (text) => page.toasts.push(text),
      gotoTab: (id) => page.gotoTabs.push(id),
      registerFeature: (f) => { page.features[f.id] = f; },
    },
  };
  if (notification) win.Notification = { permission: notification };
  if (app === 'bare') win.__NCE_APP__ = {};
  else if (app) {
    win.__NCE_APP__ = { profileId: 'default', ready: Promise.resolve(), bridge: app.bridge };
    win.webkit = { messageHandlers: { nce: {} } };
  }
  win.window = win;
  win.globalThis = win;
  const context = vm.createContext(win);
  vm.runInContext(REMINDER, context, { filename: 'reminder.js' }); // App 里 document start 注入，早于页面脚本
  vm.runInContext(PWA, context, { filename: 'pwa.js' });
  vm.runInContext(PLAN, context, { filename: 'feat-plan.js' });

  const panel = document.body.appendChild(document.createElement('div'));
  Object.assign(page, {
    win,
    $: (selector) => panel.querySelector(selector),
    async show() {
      page.features.plan.onShow(panel);
      await tick(20);
    },
    async toggle(on) {
      const box = page.$('#pln-rem-on');
      box.checked = on;
      box.onchange();
      await tick(20);
    },
    status: () => page.$('#pln-rem-status').textContent,
    saved: () => win.NCE.pwa.getReminder(),
  });
  return page;
}

async function appPage(nativeOptions, pageOptions) {
  const native = createNative(nativeOptions);
  const page = createPage(Object.assign({ app: native }, pageOptions));
  await tick(20);
  return { native, page };
}

// 设定时刻取一天里最晚的一分钟，保证测试运行时「今天的时间还没过」
const ON = { enabled: true, time: '23:59' };

// ---------- 提醒卡 ----------
test('有桥：显示提醒卡，默认关，启动和渲染都不请求权限，文案没有浏览器用语', async () => {
  const { native, page } = await appPage();
  await page.show();
  assert.ok(page.$('#pln-rem-card'));
  assert.strictEqual(page.$('#pln-rem-slot'), null);
  assert.strictEqual(page.$('#pln-rem-on').checked, false);
  assert.strictEqual(page.$('#pln-rem-time').disabled, true);
  assert.ok(page.$('#pln-rem-action').hidden);
  assert.match(page.status(), /未开启/);
  assert.doesNotMatch(page.$('#pln-rem-card').textContent, BROWSER_ONLY_TEXT);
  assert.ok(!native.ops().includes('notify.request'));
});

test('没有桥（__NCE_APP__ = {}）：不显示提醒卡，也不报错', async () => {
  const page = createPage({ app: 'bare' });
  await page.show();
  assert.ok(page.$('#pln-goal-save'), '页面其余部分照常');
  assert.strictEqual(page.$('#pln-rem-on'), null);
  assert.strictEqual(page.$('#pln-rem-slot'), null);
  assert.doesNotMatch(page.$('.pln-wrap').textContent, /学习提醒/);
});

test('原生不支持 notify（E_UNKNOWN_OP）：不显示提醒卡', async () => {
  const { native, page } = await appPage({ supported: false });
  await page.show();
  assert.ok(native.ops().includes('notify.status'));
  assert.strictEqual(page.$('#pln-rem-card'), null);
  assert.strictEqual(page.$('#pln-rem-slot'), null);
});

test('网页版：仍是原来的卡（浏览器通知、安装入口），不装 App 的控制器', async () => {
  const page = createPage({ notification: 'granted', reminder: { enabled: true, time: '21:30' } });
  await page.show();
  assert.strictEqual(page.$('#pln-rem-card'), null);
  assert.ok(page.$('#pln-rem-install'));
  assert.strictEqual(page.$('#pln-rem-on').checked, true);
  assert.match(page.status(), /已开启:每天 21:30 提醒/);
  assert.match(page.$('.pln-wrap').textContent, /提醒基于浏览器通知/);
});

// ---------- 权限 ----------
test('打开开关：这时才请求权限，同意后保存设置并排期，显示下次提醒', async () => {
  const { native, page } = await appPage({}, { reminder: { enabled: false, time: '23:59' } });
  await page.show();
  await page.toggle(true);
  assert.ok(native.ops().includes('notify.request'));
  assert.deepStrictEqual(Object.assign({}, page.saved()), ON);
  assert.deepStrictEqual(native.scheduled, { time: '23:59', metDate: null });
  assert.strictEqual(page.status(), '已开启。下次提醒：今天 23:59');
  assert.strictEqual(page.$('#pln-rem-on').disabled, false);

  await page.toggle(false);
  assert.strictEqual(native.scheduled, null, '关掉开关要撤掉已排的');
  assert.strictEqual(page.saved().enabled, false);
  assert.match(page.status(), /未开启/);
});

test('权限被拒：写清楚设置路径，按钮打开系统设置；回来后自动生效', async () => {
  const { native, page } = await appPage({ answer: 'denied' });
  await page.show();
  await page.toggle(true);
  assert.match(page.status(), /设置 → 通知 → 英语学习库/);
  assert.strictEqual(native.scheduled, null);
  const action = page.$('#pln-rem-action');
  assert.strictEqual(action.hidden, false);
  assert.strictEqual(action.textContent, '打开系统设置');
  await action.onclick();
  assert.strictEqual(native.openedSettings, 1);

  native.permission = 'granted';
  native.bridge._emit('notify', { type: 'active' });
  await tick(20);
  assert.ok(native.scheduled, '回到前台后自动排期');
  assert.match(page.status(), /^已开启/);
  assert.ok(action.hidden);
});

test('横幅被关：说明提醒只进通知中心，并给设置按钮', async () => {
  const { native, page } = await appPage({ permission: 'granted' }, { reminder: ON });
  native.banner = false;
  await page.show();
  assert.match(page.status(), /通知中心/);
  assert.strictEqual(page.$('#pln-rem-action').hidden, false);
});

// ---------- 重排 ----------
test('改时间：滚轮连续触发只重排一次；清空时间退回 20:00', async () => {
  const { native, page } = await appPage({ permission: 'granted' }, { reminder: ON });
  await page.show();
  const time = page.$('#pln-rem-time');
  const before = native.ops().filter((op) => op === 'notify.schedule').length;
  for (const value of ['07:03', '07:04', '07:05']) {
    time.value = value;
    time.onchange();
  }
  await tick(450);
  assert.strictEqual(native.scheduled.time, '07:05');
  assert.strictEqual(native.ops().filter((op) => op === 'notify.schedule').length, before + 1);
  time.value = '';
  time.onchange();
  await tick(450);
  assert.strictEqual(native.scheduled.time, '20:00');
  assert.strictEqual(time.value, '20:00');
});

test('启动时：开着就重排；已达标时把今天的日期传给原生', async () => {
  const open = await appPage({ permission: 'granted' }, { reminder: ON });
  assert.deepStrictEqual(open.native.scheduled, { time: '23:59', metDate: null });
  const met = await appPage({ permission: 'granted' }, { reminder: ON, skillsMet: 5 });
  assert.deepStrictEqual(met.native.scheduled, { time: '23:59', metDate: today() });
  await met.page.show();
  assert.strictEqual(met.page.status(), '已开启。今天已达标，不再提醒。下次提醒：明天 23:59');
});

test('启动时当前档案没开提醒：撤掉之前档案排的，不查进度', async () => {
  const { native, page } = await appPage({ permission: 'granted' });
  assert.ok(native.ops().includes('notify.cancel'));
  assert.ok(!native.ops().includes('notify.schedule'));
  assert.deepStrictEqual(page.requests, []);
});

test('学习数据写入后达标：合并成一次重排，撤掉今天那条；读请求和失败的写不触发', async () => {
  const { native, page } = await appPage({ permission: 'granted' }, { reminder: ON });
  const before = native.ops().length;
  await page.win.fetch('/api/plan/overview');
  await page.win.fetch('/api/bad', { method: 'POST' });
  await tick(350);
  assert.strictEqual(native.ops().length, before, '读请求和被拒的写不触发');

  page.skillsMet = 5;
  await page.win.fetch('/api/activity/log', { method: 'POST' });
  await page.win.fetch('/api/activity/log', { method: 'POST' });
  await tick(350);
  assert.strictEqual(native.ops().filter((op) => op === 'notify.schedule').length, 2, '启动一次 + 写入后一次');
  assert.strictEqual(native.scheduled.metDate, today());
});

test('今天的时间已过：写入不再重排', async () => {
  const { native, page } = await appPage({ permission: 'granted' }, { reminder: { enabled: true, time: '00:00' } });
  const before = native.ops().length;
  await page.win.fetch('/api/activity/log', { method: 'POST' });
  await tick(350);
  assert.strictEqual(native.ops().length, before);
});

test('刚做完题就切到后台：不等合并，马上重排', async () => {
  const { native, page } = await appPage({ permission: 'granted' }, { reminder: ON });
  page.skillsMet = 5;
  await page.win.fetch('/api/activity/log', { method: 'POST' });
  await tick(0);
  native.bridge._emit('app', { type: 'background' });
  await tick(50);
  assert.strictEqual(native.scheduled.metDate, today());
});

test('读不到进度：按没达标照常排', async () => {
  const native = createNative({ permission: 'granted' });
  const page = createPage({ app: native, reminder: ON, skillsMet: 5 });
  page.overviewFails = true;
  await tick(20);
  assert.deepStrictEqual(native.scheduled, { time: '23:59', metDate: null });
  assert.ok(page.warnings.some((w) => w.includes('按没达标排提醒')));
});

test('重排途中又有触发：结束后再排一轮，用的是最新数据', async () => {
  const { native, page } = await appPage({ permission: 'granted' }, { reminder: ON });
  const reminder = page.win.__NCE_APP__.reminder;
  const first = reminder.sync();
  page.win.NCE.pwa.setReminder({ time: '23:58' });
  const second = reminder.sync();
  assert.strictEqual(first, second);
  await second;
  assert.strictEqual(native.scheduled.time, '23:58');
});

test('切换档案后、页面刷新前：读到的还是旧档案的设置，不重排', async () => {
  const { native, page } = await appPage({ permission: 'granted' }, { reminder: ON });
  page.win.__NCE_APP__.profileId = 'p2';
  const before = native.scheduled;
  native.bridge._emit('notify', { type: 'active' });
  await tick(20);
  assert.strictEqual(native.scheduled, before);
  assert.strictEqual(native.ops().filter((op) => op === 'notify.cancel').length, 0);
});

test('排期失败：状态行写出错误码和原因', async () => {
  const { native, page } = await appPage({ permission: 'granted' }, { reminder: ON });
  native.scheduleError = '系统没有接受提醒';
  await page.show();
  assert.match(page.status(), /E_IO.*系统没有接受提醒/);
});

// ---------- 点通知 ----------
test('点通知打开：冷启动和已在运行时都进学习计划页，且只跳一次', async () => {
  const cold = await appPage({ tapped: true });
  assert.strictEqual(cold.page.win.location.hash, '#plan');

  const warm = await appPage();
  assert.strictEqual(warm.page.win.location.hash, '', '没点通知时不跳');
  warm.native.tapped = true;
  warm.native.bridge._emit('notify', { type: 'tapped' });
  await tick(20);
  assert.strictEqual(warm.page.win.location.hash, '#plan');
  warm.page.win.location.hash = '#words';
  warm.native.bridge._emit('notify', { type: 'active' });
  await tick(20);
  assert.strictEqual(warm.page.win.location.hash, '#words');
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
