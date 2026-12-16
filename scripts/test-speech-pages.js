'use strict';
/*
 * 语音识别的页面提示测试：情景对话（public/js/feat-dialogue.js）和雅思口语（public/js/ielts-speaking-ui.js）
 *
 * 运行：node scripts/test-speech-pages.js      有失败时退出码 1（npm run test:speech-polyfill 也会带上这些用例）
 *
 * 在 vm 里加载真实的页面脚本，用下面的最小 DOM 驱动到「正在识别」，再让识别出错，检查提示文案和后续行为：
 *   - App（window.__NCE_APP__）：真实的 bridge-client + speech-polyfill + local-asr，原生用假桥。识别始终在本机，
 *     任何文案都不能提云端、Google、Chrome、地址栏、下载识别包，出错后不退云端、下次还能重试；
 *   - 网页版：假的 Chrome SpeechRecognition，文案和退回云端的行为保持原样。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const bridgeClient = require(path.join(ROOT, 'ios/runtime/bridge-client.js'));
const polyfill = require(path.join(ROOT, 'ios/runtime/speech-polyfill.js'));

// App 里不该出现的说法：识别始终在本机，没有语言包要下载，也没有浏览器界面
const WEB_ONLY = /云端|Google|Chrome|地址栏|浏览器|语言包|识别包|需要?联网/;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, what, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待超时：' + what);
    await tick(2);
  }
}

// ---------- 最小 DOM：只实现这两个页面用到的部分 ----------
const VOID_TAGS = new Set(['input', 'br', 'img', 'hr', 'meta', 'link']);

function decodeEntities(text) {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

class MiniElement {
  constructor(tagName) {
    this.tagName = tagName.toLowerCase();
    this.attributes = {};
    this.childNodes = []; // MiniElement 或字符串
    this.parentNode = null;
    this.style = {};
    this.listeners = {};
    this.value = '';
    this.disabled = false;
    this.checked = false;
    this.hidden = false;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    const self = this;
    this.dataset = new Proxy({}, {
      get: (_, key) => self.attributes['data-' + String(key).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())],
      set: (_, key, value) => {
        self.attributes['data-' + String(key).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())] = String(value);
        return true;
      },
    });
    this.classList = {
      list: () => (self.attributes.class || '').split(/\s+/).filter(Boolean),
      contains: (name) => self.classList.list().includes(name),
      add: (...names) => { self.className = [...new Set([...self.classList.list(), ...names])].join(' '); },
      remove: (...names) => { self.className = self.classList.list().filter((n) => !names.includes(n)).join(' '); },
      toggle: (name, force) => {
        const on = force === undefined ? !self.classList.contains(name) : !!force;
        if (on) self.classList.add(name);
        else self.classList.remove(name);
        return on;
      },
    };
  }
  get className() { return this.attributes.class || ''; }
  set className(value) { this.attributes.class = String(value); }
  get id() { return this.attributes.id || ''; }
  set id(value) { this.attributes.id = String(value); }
  get title() { return this.attributes.title || ''; }
  set title(value) { this.attributes.title = String(value); }
  get children() { return this.childNodes.filter((n) => n instanceof MiniElement); }
  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node.tagName === 'html';
  }
  get textContent() {
    return this.childNodes.map((n) => (typeof n === 'string' ? n : n.textContent)).join('');
  }
  set textContent(value) { this.childNodes = [String(value)]; }
  get innerHTML() { return this.textContent; }
  set innerHTML(html) {
    this.childNodes.forEach((n) => { if (n instanceof MiniElement) n.parentNode = null; });
    this.childNodes = parseHtml(String(html), this);
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; }
  appendChild(node) {
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.childNodes = this.parentNode.childNodes.filter((n) => n !== this);
    this.parentNode = null;
  }
  insertAdjacentHTML(position, html) {
    assert.strictEqual(position, 'afterend', '最小 DOM 只支持 afterend');
    const siblings = this.parentNode.childNodes;
    siblings.splice(siblings.indexOf(this) + 1, 0, ...parseHtml(html, this.parentNode));
  }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  focus() {}
  scrollIntoView() {}
  click() { if (!this.disabled && this.onclick) this.onclick({ stopPropagation() {}, preventDefault() {} }); }
  descendants() { return this.children.flatMap((child) => [child, ...child.descendants()]); }
  // 选择器：空格分隔的后代，每段是 标签 / #id / .class / [属性] / [属性="值"] 的组合
  querySelectorAll(selector) {
    const parts = selector.trim().split(/\s+/);
    return parts.reduce((scopes, part) => {
      const found = new Set();
      scopes.forEach((scope) => scope.descendants().forEach((el) => { if (el.matchesPart(part)) found.add(el); }));
      return [...found];
    }, [this]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  matchesPart(part) {
    return (part.match(/#[\w-]+|\.[\w-]+|\[[^\]]+\]|[\w-]+/g) || []).every((token) => {
      if (token[0] === '#') return this.id === token.slice(1);
      if (token[0] === '.') return this.classList.contains(token.slice(1));
      if (token[0] === '[') {
        const [, name, value] = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(token);
        return name in this.attributes && (value === undefined || this.attributes[name] === value);
      }
      return this.tagName === token;
    });
  }
}

function parseHtml(html, parent) {
  const roots = [];
  const stack = [];
  const push = (node) => {
    const top = stack[stack.length - 1];
    if (node instanceof MiniElement) node.parentNode = top || parent;
    (top ? top.childNodes : roots).push(node);
  };
  const token = /<(\/?)([a-z0-9]+)((?:\s+[\w-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*)\s*\/?>|([^<]+)/gi;
  let match;
  while ((match = token.exec(html))) {
    if (match[4] !== undefined) {
      push(decodeEntities(match[4]));
    } else if (match[1]) {
      while (stack.length && stack.pop().tagName !== match[2].toLowerCase());
    } else {
      const el = new MiniElement(match[2]);
      for (const [, name, dq, sq] of match[3].matchAll(/([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g)) {
        el.attributes[name] = decodeEntities(dq !== undefined ? dq : sq !== undefined ? sq : '');
      }
      for (const name of ['disabled', 'checked', 'hidden']) el[name] = name in el.attributes;
      push(el);
      if (!VOID_TAGS.has(el.tagName)) stack.push(el);
    }
  }
  return roots;
}

function createDocument() {
  const html = new MiniElement('html');
  const head = html.appendChild(new MiniElement('head'));
  const body = html.appendChild(new MiniElement('body'));
  return {
    head,
    body,
    documentElement: html,
    createElement: (tag) => new MiniElement(tag),
    getElementById: (id) => html.querySelector('#' + id),
    querySelector: (selector) => html.querySelector(selector),
    addEventListener() {},
  };
}

// ---------- 页面环境 ----------
// 网页版用的假识别：local 为 null 表示浏览器没有本机识别；startError 让每次 start 后报这个错误
function createChromeRecognition(config) {
  const instances = [];
  class FakeRecognition {
    constructor() {
      this.processLocally = false;
      this.startedLocally = null;
      instances.push(this);
    }
    start() {
      this.startedLocally = this.processLocally;
      const code = this.processLocally ? config.localError : config.cloudError;
      if (code) setTimeout(() => this.onerror && this.onerror({ error: code, message: '' }), 0);
    }
    stop() {}
    abort() {}
  }
  if (config.local) {
    FakeRecognition.available = () => Promise.resolve(config.local);
    FakeRecognition.install = () => Promise.resolve(true);
  }
  return { FakeRecognition, instances };
}

class FakeRecorder {
  constructor() { this.state = 'inactive'; }
  start() { this.state = 'recording'; }
  stop() {
    this.state = 'inactive';
    setTimeout(() => this.onstop && this.onstop(), 0);
  }
}

// 加载 local-asr.js 和指定的页面脚本。
// app: { availability, startError: { code, message } } 表示 App；否则 web: { local, localError, cloudError }
function createPage(scripts, options) {
  const toasts = [];
  const prefs = {};
  const document = createDocument();
  const features = {};
  const quiet = process.env.DEBUG ? console : { log() {}, info() {}, warn() {}, error() {} };
  const context = {
    document,
    console: quiet,
    navigator: {
      onLine: options.online !== false,
      mediaDevices: {
        getUserMedia: () => (options.micDenied
          ? Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }))
          : Promise.resolve({ getTracks: () => [{ stop() {} }] })),
      },
    },
    MediaRecorder: FakeRecorder,
    Blob,
    localStorage: {
      getItem: (key) => (key in prefs ? prefs[key] : null),
      setItem: (key, value) => { prefs[key] = String(value); },
      removeItem: (key) => { delete prefs[key]; },
    },
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    addEventListener() {},
    scrollTo() {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    fetch: (url) => {
      const data = options.api ? options.api(String(url)) : {};
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data), text: () => Promise.resolve(JSON.stringify(data)) });
    },
    AbortController,
    setTimeout, clearTimeout, setInterval, clearInterval, Promise,
    NCE: {
      toast: (msg, kind) => toasts.push({ msg, kind }),
      escapeHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
      registerFeature: (feature) => { features[feature.id] = feature; },
      speak() {},
      enOnly: (s) => s,
      firstAnswer: (s) => s,
    },
  };
  context.window = context;
  vm.createContext(context);

  const native = { starts: [], config: options.app || null, bridge: null };
  const chrome = options.app ? null : createChromeRecognition(options.web || {});
  if (options.app) {
    const bridge = bridgeClient.createFakeBridge({
      'speech.availability': () => Object.assign({ status: 'available', authorized: true }, native.config.availability),
      'speech.start': (args) => {
        native.starts.push(args);
        if (native.config.startError) throw Object.assign(new Error(native.config.startError.message), { code: native.config.startError.code });
        return { started: true };
      },
      'speech.stop': () => ({}),
      'speech.abort': () => ({}),
    });
    native.bridge = bridge;
    context.__NCE_APP__ = { bridge };
    polyfill.install(context, { bridge, console: quiet });
  } else {
    context.webkitSpeechRecognition = chrome.FakeRecognition;
  }

  if (options.prepare) options.prepare(context);
  for (const file of ['public/js/local-asr.js', ...scripts]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), context, { filename: file });
  }
  return {
    context, document, toasts, features, native, chrome,
    asr: context.NCE.localAsr,
    // 识别中出错（原生事件）
    nativeError(error, message) {
      const sessionId = native.starts[native.starts.length - 1].sessionId;
      native.bridge._emit('speech', { sessionId, type: 'error', error, message });
      native.bridge._emit('speech', { sessionId, type: 'end' });
    },
    // 页面上所有文字（含 title）和弹过的提示
    allText() {
      const titles = document.documentElement.descendants().map((el) => (el.hidden ? '' : el.title));
      return [document.body.textContent, ...titles, ...toasts.map((t) => t.msg)].join('\n');
    },
  };
}

const DIALOGUE = {
  id: 'd1', title: 'Coffee', titleCn: '买咖啡', category: 'cafe',
  turns: [
    { index: 0, role: 'You', en: 'A latte, please.', cn: '请给我一杯拿铁。', practice: true },
    { index: 1, role: 'Barista', en: 'Sure.', cn: '好的。', practice: false },
  ],
};

function dialogueApi(url) {
  if (url.startsWith('/api/dialogue/meta')) return { categories: { cafe: { label: '咖啡店' } }, byCategory: { cafe: 1 }, chains: [] };
  if (url.startsWith('/api/dialogue/list')) {
    return { dialogues: [{ id: 'd1', title: 'Coffee', titleCn: '买咖啡', category: 'cafe', practiceCount: 1, turnCount: 2 }] };
  }
  return url.startsWith('/api/dialogue/d1') ? DIALOGUE : {};
}

// 情景对话：打开一段对话，停在需要开口的那一轮
// partnerFirst：先轮到对方说（有「跟读」按钮）
async function openDialogue(options) {
  const api = (url) => {
    const data = dialogueApi(url);
    return options.partnerFirst && data === DIALOGUE ? Object.assign({}, data, { turns: data.turns.slice().reverse() }) : data;
  };
  const page = createPage(['public/js/feat-dialogue.js'], Object.assign({ api }, options));
  await page.asr.refresh('en-US');
  const panel = page.document.body.appendChild(page.document.createElement('div'));
  page.features.dialogue.onShow(panel);
  await waitFor(() => page.document.querySelector('.dlg-item'), '对话列表');
  page.document.querySelector('.dlg-item').click();
  await waitFor(() => page.document.getElementById(options.partnerFirst ? 'dlg-shadow' : 'dlg-mic'), '开口说 / 跟读按钮');
  page.mic = () => page.document.getElementById('dlg-mic');
  return page;
}

// 雅思口语：渲染 Part 1 列表；talk() 打开题目并开始作答
async function openSpeaking(options) {
  let pageDef = null;
  const page = createPage(['public/js/ielts-speaking-ui.js'], Object.assign({
    prepare(context) {
      const item = { id: 's1', part: 1, topic: 'Work', questions: [{ q: 'Do you work?' }, { q: 'Do you like it?' }] };
      context.NCE.ielts = {
        registerPage: (name, def) => { pageDef = def; },
        storeKey: (name) => name,
        get: (url) => Promise.resolve(url.includes('?part=') ? { items: [item] } : item),
        fmtClock: (sec) => String(Math.round(sec)),
        fmtDuration: (sec) => sec + ' 秒',
        errorHtml: (title, e) => title + e.message,
        bindRetry() {},
      };
      if (options.asrOn !== false) context.localStorage.setItem('speaking-asr', 'true');
    },
  }, options));
  await page.asr.refresh('en-US');
  const root = page.document.body.appendChild(page.document.createElement('div'));
  pageDef.render(root, { isActive: () => true });
  await waitFor(() => root.querySelector('.ies-item'), '口语题目列表');
  return Object.assign(page, {
    root,
    note: () => root.querySelector('.ies-asr-note').textContent,
    live: () => root.querySelector('.ies-tx-live').textContent,
    async open() {
      root.querySelector('.ies-item').click();
      await waitFor(() => root.querySelector('.ies-talk'), '题目页');
    },
    async talk() {
      root.querySelector('.ies-talk').click();
      await waitFor(() => root.querySelector('.ies-tx-live'), '作答中');
    },
    async next() {
      root.querySelector('.ies-stop').click();
      await waitFor(() => root.querySelector('.ies-next'), '本题结束');
      root.querySelector('.ies-next').click();
      await waitFor(() => root.querySelector('.ies-talk'), '下一题');
    },
    leave: () => pageDef.leave(), // 停掉计时器
  });
}

function assertNoWebWords(page, where) {
  const text = page.allText();
  const hit = WEB_ONLY.exec(text);
  assert.ok(!hit, `${where}：App 里出现了「${hit && hit[0]}」：…${hit && text.slice(Math.max(0, hit.index - 30), hit.index + 30)}…`);
}

const UNSUPPORTED = { code: 'E_UNSUPPORTED', message: '这台设备还没有 en-US 的离线识别模型' };

// ---------- 雅思口语 · App ----------
test('口语页（App）：开关说明、作答中的状态都说本机识别，不提云端', async () => {
  for (const asrOn of [false, true]) {
    for (const online of [true, false]) {
      const page = await openSpeaking({ app: {}, asrOn, online });
      assertNoWebWords(page, `列表页 asrOn=${asrOn} online=${online}`);
      assert.ok(page.note().includes('本机识别') || page.note().includes('本机离线识别'), page.note());
      await page.open();
      await page.talk();
      if (asrOn) await waitFor(() => page.live().includes('本机识别中'), '转写框应显示本机识别');
      assertNoWebWords(page, `作答中 asrOn=${asrOn} online=${online}`);
      page.leave();
    }
  }
});

test('口语页（App）：本机识别出错不退云端、不锁死整页，下一题重新尝试', async () => {
  const page = await openSpeaking({ app: { startError: UNSUPPORTED } });
  await page.open();
  await page.talk();
  await waitFor(() => page.toasts.length > 0, '出错提示');
  await tick(20);
  assert.strictEqual(page.native.starts.length, 1, '没有云端可退，同一题不应再启动一次');
  assertNoWebWords(page, '第一题出错后');
  page.native.config.startError = null;
  await page.next();
  await page.talk();
  await waitFor(() => page.native.starts.length === 2, '恢复后下一题应重新启动识别');
  assert.ok(page.live().includes('本机识别中'), page.live());
  page.leave();
});

test('口语页（App）：识别中途报 language-not-supported 也只影响本题', async () => {
  const page = await openSpeaking({ app: {} });
  await page.open();
  for (let i = 0; i < 2; i++) {
    await page.talk();
    await waitFor(() => page.native.starts.length === i + 1, '第 ' + (i + 1) + ' 题应启动识别');
    await tick(5);
    page.nativeError('language-not-supported', '');
    await waitFor(() => page.live().includes('只录音'), '转写框应说明本题只录音');
    assertNoWebWords(page, '第 ' + (i + 1) + ' 题出错后');
    if (i === 0) await page.next();
  }
  page.leave();
});

test('口语页（App）：查到本机不可用时说明原因并重新查询，恢复后能转写', async () => {
  const page = await openSpeaking({ app: { availability: { status: 'unavailable', reason: 'on-device-unsupported' } } });
  assert.ok(page.note().includes('不能离线识别'), page.note());
  assertNoWebWords(page, '不可用时的说明');
  await page.open();
  page.native.config.availability = { status: 'available' };
  await page.talk();
  assert.strictEqual(page.native.starts.length, 0);
  assertNoWebWords(page, '不可用时作答');
  await waitFor(() => page.asr.isReady('en-US'), '作答时应重新查询');
  await page.next();
  await page.talk();
  await waitFor(() => page.native.starts.length === 1, '恢复后下一题应启动识别');
  page.leave();
});

const DENIED = { code: 'E_DENIED', message: '没有麦克风权限：请到「设置 → 隐私与安全性 → 麦克风」里允许本 App' };

test('口语页（App）：没有权限时显示原生给的指引；原生没给时指向「设置 → 英语学习库」', async () => {
  const page = await openSpeaking({ app: { startError: DENIED } });
  await page.open();
  await page.talk();
  await waitFor(() => page.live().includes(DENIED.message), '应显示原生的指引');
  assert.strictEqual(page.toasts[0].msg, DENIED.message + '；本题只录音、不转写。');
  assertNoWebWords(page, '原生给了指引');
  page.leave();

  const bare = await openSpeaking({ app: {} });
  await bare.open();
  await bare.talk();
  await waitFor(() => bare.native.starts.length === 1, '启动识别');
  await tick(5);
  bare.nativeError('not-allowed', '');
  await waitFor(() => bare.live().includes('请到「设置 → 英语学习库」里打开麦克风和语音识别'), '应指向设置');
  assertNoWebWords(bare, '原生没给指引');
  bare.leave();
});

test('口语页（App）：录音权限被拒时也指向「设置 → 英语学习库」', async () => {
  const page = await openSpeaking({ app: {}, micDenied: true });
  await page.open();
  await page.talk();
  assert.ok(page.root.querySelector('.ies-rec-note').textContent.includes('请到「设置 → 英语学习库」里打开麦克风'));
  assertNoWebWords(page, '录音权限被拒');
  page.leave();
});

// ---------- 情景对话 · App ----------
test('情景对话（App）：没有权限时显示原生给的指引；原生没给时指向「设置 → 英语学习库」', async () => {
  const page = await openDialogue({ app: { startError: DENIED } });
  page.mic().click();
  await waitFor(() => page.toasts.length > 0, '权限提示');
  assert.strictEqual(page.toasts[0].msg, DENIED.message, '不带 E_DENIED 前缀');
  page.native.config.startError = null;
  page.mic().click();
  await waitFor(() => page.native.starts.length === 2, '再次启动');
  await tick(5);
  page.nativeError('not-allowed', '');
  await waitFor(() => page.toasts.length === 2, '第二次提示');
  assert.ok(page.toasts[1].msg.includes('请到「设置 → 英语学习库」里打开麦克风和语音识别'), page.toasts[1].msg);
  assertNoWebWords(page, '权限提示');
});

test('情景对话（App）：排查用的错误说明不直接显示给用户', async () => {
  const page = await openDialogue({ app: { startError: { code: 'E_TIMEOUT', message: '原生没有在 120000 ms 内回复 speech.start' } } });
  page.mic().click();
  await waitFor(() => page.toasts.length > 0, '出错提示');
  assert.strictEqual(page.toasts[0].msg, '暂时用不了麦克风（可能被占用），请稍后再试');
});

test('情景对话（App）：本机识别出错不退云端重试，提示里不提云端，再点可以重来', async () => {
  for (const online of [true, false]) {
    const page = await openDialogue({ app: { startError: UNSUPPORTED }, online });
    page.mic().click();
    await waitFor(() => page.toasts.length > 0, '出错提示');
    await tick(20);
    assert.strictEqual(page.native.starts.length, 1, '没有云端可退，不应再启动一次');
    assert.strictEqual(page.mic().textContent, '🎤 开口说', '按钮应复位');
    assertNoWebWords(page, `online=${online}`);
    page.native.config.startError = null;
    page.mic().click();
    await waitFor(() => page.native.starts.length === 2, '再点一次应重新开始识别');
  }
});

test('情景对话（App）：上次查到不可用也能点「开口说」，并重新查询状态', async () => {
  const page = await openDialogue({ app: { availability: { status: 'unavailable' } }, online: false });
  assertNoWebWords(page, '不可用时的按钮');
  page.native.config.availability = { status: 'available' };
  page.mic().click();
  await waitFor(() => page.native.starts.length === 1, '应尝试识别');
  await waitFor(() => page.asr.isReady('en-US'), '应重新查询状态');
  assertNoWebWords(page, '点过之后');
});

test('情景对话（App）：本机不可用时跟读改为录音回放，说明里不说离线、不提下载', async () => {
  const page = await openDialogue({ app: { availability: { status: 'unavailable' } }, partnerFirst: true });
  const feedback = () => page.document.getElementById('dlg-shadow-fb').textContent;
  page.document.getElementById('dlg-shadow').click();
  await waitFor(() => feedback().includes('正在录下你的跟读'), '应改为录音');
  assert.ok(feedback().startsWith('本机识别暂时不可用'), feedback());
  assertNoWebWords(page, '跟读录音中');
  page.document.getElementById('dlg-shadow').click();
  await tick(5);
});

// ---------- local-asr.js · App ----------
test('local-asr（App）：能不能识别与联网无关；install 不提下载和浏览器', async () => {
  const page = createPage([], { app: {}, online: false });
  assert.strictEqual(page.asr.canRecognize('en-US'), true, '状态还没查回来时先试');
  const rec = new page.context.SpeechRecognition();
  assert.strictEqual(page.asr.applyTo(rec, 'en-US'), true);
  await page.asr.refresh('en-US');
  assert.strictEqual(await page.asr.install('en-US'), true);
  page.native.config.availability = { status: 'unavailable', reason: 'locale-unsupported' };
  const button = page.document.createElement('button');
  assert.strictEqual(await page.asr.handleInstallClick(button, {}), false);
  assertNoWebWords(page, 'install 失败');
  await page.asr.refresh('en-US');
  page.context.navigator.onLine = true;
  assert.strictEqual(page.asr.canRecognize('en-US'), false, '本机不可用时，联网也没有云端可用');
});

// ---------- 网页版保持原样 ----------
test('口语页（网页版）：没有本机识别时如实说明会发送到 Google', async () => {
  const off = await openSpeaking({ web: {}, asrOn: false });
  assert.ok(off.note().includes('开启后语音会由 Chrome 发送到 Google 语音识别服务（云端识别，需联网）'), off.note());
  off.leave();
  const on = await openSpeaking({ web: {} });
  assert.ok(on.note().includes('当前走云端识别：语音会由 Chrome 发送到 Google 语音识别服务（需联网）'), on.note());
  await on.open();
  await on.talk();
  assert.ok(on.live().includes('实时转写中（en-US，云端识别）'), on.live());
  on.leave();
});

test('口语页（网页版）：本机识别不可用时提示并改用云端；权限被拒后整页不再尝试', async () => {
  const page = await openSpeaking({ web: { local: 'available', localError: 'language-not-supported' } });
  await page.open();
  await page.talk();
  await waitFor(() => page.chrome.instances.length === 2, '应改用云端');
  assert.deepStrictEqual(page.chrome.instances.map((r) => r.startedLocally), [true, false]);
  assert.ok(page.toasts.some((t) => t.msg === '本机离线识别不可用，本题改用云端识别：语音会发送到 Google 语音识别服务'));
  page.leave();

  const denied = await openSpeaking({ web: { cloudError: 'not-allowed' } });
  await denied.open();
  await denied.talk();
  await waitFor(() => denied.live().includes('在地址栏允许麦克风后刷新可重试'), '网页版的权限提示');
  await denied.next();
  await denied.talk();
  assert.strictEqual(denied.chrome.instances.length, 1, '权限被拒后本页不再尝试');
  denied.leave();
});

test('情景对话（网页版）：本机失败在线退云端、离线提示启用离线识别；权限提示指向地址栏', async () => {
  const online = await openDialogue({ web: { local: 'available', localError: 'language-not-supported', cloudError: 'not-allowed' } });
  online.mic().click();
  await waitFor(() => online.toasts.length > 0, '权限提示');
  assert.deepStrictEqual(online.chrome.instances.map((r) => r.startedLocally), [true, false]);
  assert.strictEqual(online.toasts[0].msg, '麦克风权限被拒绝，请在浏览器地址栏允许使用麦克风后重试');

  const offline = await openDialogue({ web: { local: 'available', localError: 'language-not-supported' }, online: false });
  offline.mic().click();
  await waitFor(() => offline.toasts.length > 0, '离线提示');
  assert.strictEqual(offline.toasts[0].msg, '本机离线识别暂不可用，请改用键盘输入；联网后可重新点「⬇ 启用离线识别」');

  const none = await openDialogue({ web: {}, online: false });
  none.mic().click();
  assert.strictEqual(none.toasts[0].msg, '离线无法识别语音，请改用键盘输入');
});

module.exports = { tests, openDialogue, openSpeaking };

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

if (require.main === module) main();
