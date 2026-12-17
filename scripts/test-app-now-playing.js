'use strict';
/*
 * test-app-now-playing.js —— iOS App 锁屏播放控件（ios/runtime/now-playing.js）的 Node 测试（设计 §2.3 L7）
 *
 * 运行：node scripts/test-app-now-playing.js      有失败时退出码 1
 *
 * 用假的 <audio>、mediaSession、MutationObserver 和原生桥，页面部分按 public/app.js 的真实行为搭：
 * 点播放按钮会先停掉其他朗读再切换播放 / 暂停，切课会换掉 #officialAudio，句子片段是放完即弃的 new Audio()。
 * 另外从 public/app.js 里核对用到的接口和元素 id 还在，防止页面改名后锁屏控件悄悄失效。
 * 真实 WebKit 里的表现（后台不断音、系统播放信息）在模拟器和真机上验证，不在这里测。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const nowPlaying = require('../ios/runtime/now-playing.js');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const LESSONS = [
  { book: 2, lesson: 1, title: 'A Private Conversation' },
  { book: 2, lesson: 2, title: 'Breakfast or Lunch?' },
];

/** 事件默认异步派发（和浏览器的媒体事件一样），用 flush() 等它们跑完 */
const flush = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

function createPage() {
  let clock = 100000;
  const timers = new Map();
  let timerSeq = 0;
  const observers = new Set();
  const warnings = [];
  const docListeners = {};
  const elements = {};

  class FakeEvent {
    constructor(type) { this.type = type; }
  }

  class FakeMedia {
    constructor(src) {
      this.id = '';
      this.src = src || '';
      this.paused = true;
      this.ended = false;
      this.currentTime = 0;
      this.duration = 80;
      this.isConnected = false;
      this.playCount = 0;
      this.loadCount = 0;
      this.muted = false;
      this.error = null;
      this.networkState = 1;
      this.listeners = {};
    }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    dispatchEvent(event) { (this.listeners[event.type] || []).slice().forEach((fn) => fn(event)); }
    later(type) { setImmediate(() => this.dispatchEvent(new FakeEvent(type))); }
    play() {
      this.playCount += 1;
      if (this.ended) { this.ended = false; this.currentTime = 0; }
      if (this.paused) { this.paused = false; this.later('play'); }
      return Promise.resolve();
    }
    pause() {
      if (this.paused) return;
      this.paused = true;
      this.later('pause');
    }
    finish() {
      this.currentTime = this.duration;
      this.paused = true;
      this.ended = true;
      this.later('pause');
      this.later('ended');
    }
    removeAttribute(name) { if (name === 'src') this.src = ''; }
    load() {
      this.loadCount += 1;
      this.paused = true;
      this.networkState = this.src ? 1 : 0;
    }
  }

  const session = {
    metadata: null,
    handlers: {},
    setActionHandler(name, fn) {
      if (fn) this.handlers[name] = fn;
      else delete this.handlers[name];
    },
  };
  const page = { index: 0, full: null, segment: null, renderDelay: 0 };
  const doc = {
    hidden: false,
    body: {},
    getElementById: (id) => elements[id] || null,
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener(type, fn) { docListeners[type] = (docListeners[type] || []).filter((x) => x !== fn); },
  };
  const bridgeListeners = [];
  const win = {
    document: doc,
    navigator: { mediaSession: session },
    console: { warn: (m) => warnings.push(m), error: (m) => warnings.push(m) },
    HTMLMediaElement: FakeMedia,
    Event: FakeEvent,
    MediaMetadata: class { constructor(init) { Object.assign(this, init); } },
    MutationObserver: class {
      constructor(fn) { this.fn = fn; }
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
    setTimeout(fn, ms) { timers.set(++timerSeq, { fn, at: clock + ms }); return timerSeq; },
    clearTimeout(id) { timers.delete(id); },
    NCE: {
      lessonPlayback: () => ({ passage: LESSONS[page.index], fullAudio: page.full, segmentAudio: page.segment }),
    },
  };
  const bridge = {
    on(channel, fn) {
      assert.strictEqual(channel, 'audio');
      bridgeListeners.push(fn);
      return () => bridgeListeners.splice(bridgeListeners.indexOf(fn), 1);
    },
  };

  const emitDoc = (type, event) => (docListeners[type] || []).slice().forEach((fn) => fn(event || { isTrusted: true }));
  function makeButton(onclick, extra) {
    return Object.assign({
      disabled: false,
      textContent: '',
      onclick,
      // click()：脚本触发；tap()：用户手点
      click() { if (!this.disabled) { emitDoc('click', { isTrusted: false }); this.onclick(); } },
      tap() { if (!this.disabled) { emitDoc('click', { isTrusted: true }); this.onclick(); } },
    }, extra);
  }

  // 下面三个函数对应 app.js 的 stopAllSpeakAudio / bindOfficialPassage / openLesson
  function stopAllSpeakAudio() {
    if (page.segment) { page.segment.pause(); page.segment = null; }
    if (page.full) { page.full.pause(); page.full.currentTime = 0; page.full = null; }
  }
  function renderLesson() {
    if (elements.officialAudio) {
      const old = elements.officialAudio;
      old.isConnected = false;
      old.pause(); // 元素移出文档时浏览器会暂停它
    }
    const audio = new FakeMedia(`/audio/nce/${page.index}.mp3`);
    audio.id = 'officialAudio';
    audio.isConnected = true;
    const button = makeButton(() => {
      stopAllSpeakAudio();
      if (!audio.paused && !audio.ended) { audio.pause(); button.textContent = '▶'; return; }
      audio.play().then(() => { button.textContent = '⏸'; });
    }, { textContent: '▶' });
    audio.addEventListener('nce:sync-ui', () => { button.textContent = audio.paused || audio.ended ? '▶' : '⏸'; });
    elements.officialAudio = audio;
    elements.officialPlayBtn = button;
    elements.prevLessonBtn = makeButton(() => openLesson(page.index - 1), { disabled: page.index === 0 });
    elements.nextLessonBtn = makeButton(() => openLesson(page.index + 1), { disabled: page.index === LESSONS.length - 1 });
    page.full = audio; // bindOfficialPassage 会先把它记进 officialLessonAudio，第一次点播放时清掉
    [...observers].forEach((o) => o.fn([]));
  }
  function openLesson(index) {
    setImmediate(() => { page.index = index; stopAllSpeakAudio(); renderLesson(); });
  }
  renderLesson();

  return {
    win, doc, bridge, session, page, elements, warnings, stopAllSpeakAudio, renderLesson, openLesson,
    Media: FakeMedia,
    observerCount: () => observers.size,
    native: (event) => bridgeListeners.slice().forEach((fn) => fn(event)),
    act: (name, details) => session.handlers[name](details || {}),
    now: () => clock,
    async tick(ms) {
      clock += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= clock) { timers.delete(id); timer.fn(); }
      }
      await flush();
    },
    get audio() { return elements.officialAudio; },
    get button() { return elements.officialPlayBtn; },
    docEvent: emitDoc,
    setVisible(visible) { doc.hidden = !visible; emitDoc('visibilitychange'); },
  };
}

function setup() {
  const page = createPage();
  page.handle = nowPlaying.install(page.win, { bridge: page.bridge, now: page.now });
  return page;
}

async function playing() {
  const page = setup();
  page.button.tap();
  await page.tick(5000); // 离开「刚操作过」的时间窗
  assert.strictEqual(page.audio.paused, false);
  return page;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------- 信息和动作 ----------
test('播放课文：登记课文名、册和课号、App 图标，动作齐全', async () => {
  const page = setup();
  assert.strictEqual(page.session.metadata, null, '没播放时不登记');
  page.button.tap();
  assert.deepStrictEqual(
    { title: page.session.metadata.title, artist: page.session.metadata.artist, album: page.session.metadata.album },
    { title: 'A Private Conversation', artist: '新概念英语 第 2 册 · 第 1 课', album: '英语学习库' });
  assert.strictEqual(page.session.metadata.artwork[0].src, '/icon.svg');
  await flush();
  assert.deepStrictEqual(Object.keys(page.session.handlers).sort(),
    ['nexttrack', 'pause', 'play', 'seekbackward', 'seekforward', 'seekto'], '第一课没有上一课');
});

test('锁屏暂停、继续：播放器和页面按钮一致', async () => {
  const page = await playing();
  page.act('pause');
  await flush();
  assert.strictEqual(page.audio.paused, true);
  assert.strictEqual(page.button.textContent, '▶');
  page.act('play');
  await flush();
  assert.strictEqual(page.audio.paused, false);
  assert.strictEqual(page.button.textContent, '⏸');
  page.act('play'); // 正在放时再收到播放，不能变成暂停
  await flush();
  assert.strictEqual(page.audio.paused, false);
});

test('快退、快进 15 秒，拖动到指定位置，都不越界', async () => {
  const page = await playing();
  page.audio.currentTime = 30;
  page.act('seekforward', { seekOffset: 10 });
  assert.strictEqual(page.audio.currentTime, 45, '按系统按钮上显示的 15 秒跳');
  page.act('seekbackward');
  page.act('seekbackward');
  assert.strictEqual(page.audio.currentTime, 15);
  page.act('seekbackward');
  page.act('seekbackward');
  assert.strictEqual(page.audio.currentTime, 0);
  page.act('seekto', { seekTime: 62.5 });
  assert.strictEqual(page.audio.currentTime, 62.5);
  page.act('seekforward');
  page.act('seekforward');
  assert.strictEqual(page.audio.currentTime, 80);
  page.act('seekto', {});
  assert.strictEqual(page.audio.currentTime, 80, '没有位置时不动');
});

test('放完：控件留着，再点播放从头重播；按钮文字跟上', async () => {
  const page = await playing();
  page.audio.finish();
  await flush();
  assert.strictEqual(page.button.textContent, '▶');
  assert.ok(page.session.metadata, '放完后控件还能用来重播');
  page.act('play');
  await flush();
  assert.strictEqual(page.audio.paused, false);
  assert.strictEqual(page.audio.currentTime, 0);
  assert.strictEqual(page.button.textContent, '⏸');
});

test('系统自己改了播放状态：回到前台后按钮文字与实际一致', async () => {
  const page = await playing();
  page.setVisible(false);
  page.audio.paused = true; // 没有收到事件的极端情况
  page.setVisible(true);
  assert.strictEqual(page.button.textContent, '▶');
});

// ---------- 上一课 / 下一课、切课、离开 ----------
test('下一课：翻页后自动接着放新课，信息更新，旧播放器卸掉', async () => {
  const page = await playing();
  const old = page.audio;
  page.act('nexttrack');
  await flush();
  await flush();
  assert.notStrictEqual(page.audio, old);
  assert.strictEqual(page.audio.paused, false, '新课接着放');
  assert.strictEqual(page.session.metadata.title, 'Breakfast or Lunch?');
  assert.strictEqual(old.src, '', '旧课不能再被锁屏控件放出来');
  assert.strictEqual(old.muted, true);
  assert.ok(page.session.handlers.previoustrack);
  assert.strictEqual(page.session.handlers.nexttrack, undefined, '最后一课没有下一课');
});

test('页面上手动切课：控件撤掉，不自动播放新课', async () => {
  const page = await playing();
  const old = page.audio;
  page.openLesson(1);
  await flush();
  await flush();
  assert.strictEqual(page.session.metadata, null);
  assert.deepStrictEqual(page.session.handlers, {});
  assert.strictEqual(old.src, '');
  assert.strictEqual(page.audio.playCount, 0);
  assert.strictEqual(page.observerCount(), 0, '不再监听页面');
});

test('换课一直没有新播放器：超时后放弃，之后手动切课不会自动播放', async () => {
  const page = await playing();
  page.elements.nextLessonBtn.onclick = () => {};
  page.act('nexttrack');
  await page.tick(20000);
  assert.ok(page.warnings.some((m) => m.includes('没有等到新的播放器')));
  page.openLesson(1);
  await flush();
  await flush();
  assert.strictEqual(page.audio.playCount, 0);
});

// ---------- 短音频不抢控件 ----------
test('句子片段：不改控件信息，放完卸掉', async () => {
  const page = await playing();
  page.act('pause');
  await flush();
  const meta = page.session.metadata;
  const segment = new page.Media('/audio/nce/0.mp3');
  page.page.segment = segment;
  segment.play();
  await flush();
  assert.strictEqual(page.session.metadata, meta);
  segment.pause();
  page.page.segment = null;
  await flush();
  assert.strictEqual(segment.src, '', '片段放完后不能再被放出来');
  assert.strictEqual(segment.muted, true, '静音后 WebKit 才不会拿这个空播放器当控件的内容');
  page.act('play');
  await flush();
  assert.strictEqual(page.audio.paused, false, '控件仍然管课文');
});

test('单词发音、跟读回放：不登记，也不卸掉（还可能重放）', async () => {
  const page = setup();
  const word = new page.Media('/audio/pronunc/apple.mp3');
  word.play();
  await flush();
  word.finish();
  await flush();
  assert.strictEqual(page.session.metadata, null);
  assert.deepStrictEqual(page.session.handlers, {});
  assert.strictEqual(word.src, '/audio/pronunc/apple.mp3');
});

test('「朗读全文」：有控件；页面停掉或放完后控件撤掉', async () => {
  for (const end of ['stop', 'finish']) {
    const page = setup();
    page.stopAllSpeakAudio();
    const full = new page.Media('/audio/nce/0.mp3');
    page.page.full = full;
    full.play();
    await page.tick(5000);
    assert.strictEqual(page.session.metadata.title, 'A Private Conversation');
    assert.strictEqual(page.session.handlers.nexttrack, undefined);
    page.act('pause');
    await flush();
    assert.ok(page.session.metadata, '锁屏暂停后控件还在');
    page.act('play');
    await flush();
    assert.strictEqual(full.paused, false);
    if (end === 'stop') page.stopAllSpeakAudio();
    else full.finish();
    await flush();
    assert.strictEqual(page.session.metadata, null, end);
    assert.strictEqual(full.src, '', end);
  }
});

// ---------- 打断、拔耳机 ----------
const BEGAN = { type: 'interruption-began' };
const ended = (shouldResume) => ({ type: 'interruption-ended', shouldResume });

test('打断时在放、系统提示可恢复：接着放（打断和暂停谁先到都行）', async () => {
  for (const order of ['began-first', 'pause-first']) {
    const page = await playing();
    if (order === 'began-first') page.native(BEGAN);
    page.audio.pause(); // WebKit 停下它
    await page.tick(50);
    if (order === 'pause-first') page.native(BEGAN);
    assert.strictEqual(page.button.textContent, '▶', '打断期间显示暂停');
    await page.tick(60000);
    page.native(ended(true));
    await flush();
    assert.strictEqual(page.audio.paused, false, order);
    assert.strictEqual(page.button.textContent, '⏸');
  }
});

test('系统没提示可恢复：停在原处，控件仍可用', async () => {
  const page = await playing();
  page.audio.currentTime = 33;
  page.native(BEGAN);
  page.audio.pause();
  await page.tick(5000);
  page.native(ended(false));
  await flush();
  assert.strictEqual(page.audio.paused, true);
  assert.strictEqual(page.audio.currentTime, 33);
  page.act('play');
  await flush();
  assert.strictEqual(page.audio.paused, false);
});

test('打断前就是暂停的，或打断期间用户按了暂停：不恢复', async () => {
  const before = await playing();
  before.button.tap();
  await flush();
  await before.tick(5000);
  before.native(BEGAN);
  before.native(ended(true));
  await flush();
  assert.strictEqual(before.audio.paused, true);

  const during = await playing();
  during.native(BEGAN);
  during.audio.pause();
  await during.tick(5000);
  during.act('pause');
  during.native(ended(true));
  await flush();
  assert.strictEqual(during.audio.paused, true);
});

test('放完的同时来电：通话结束后不从头重播', async () => {
  for (const order of ['began-first', 'ended-first']) {
    const page = await playing();
    if (order === 'began-first') page.native(BEGAN);
    page.audio.finish();
    await flush();
    if (order === 'ended-first') page.native(BEGAN);
    await page.tick(5000);
    page.native(ended(true));
    await flush();
    assert.strictEqual(page.audio.paused, true, order);
    assert.strictEqual(page.button.textContent, '▶');
  }
});

test('WebKit 已经自己恢复：不重复操作', async () => {
  const page = await playing();
  page.native(BEGAN);
  page.audio.pause();
  await page.tick(3000);
  page.audio.play();
  await flush();
  const count = page.audio.playCount;
  page.native(ended(true));
  await flush();
  assert.strictEqual(page.audio.playCount, count);
  assert.strictEqual(page.audio.paused, false);
});

// 语音识别之后 App 进程自己也占着会话，WebKit 开始放课文可能让 App 收到「打断开始」，用户暂停后又收到「打断结束」
test('会话在 App 内部换手：课文没被打断，用户之后的暂停不会被撤销', async () => {
  for (const how of ['lockscreen', 'button']) {
    const page = setup();
    page.button.tap();
    await flush();
    page.native(BEGAN);
    await page.tick(300);
    if (how === 'lockscreen') page.act('pause');
    else page.button.tap();
    await flush();
    page.native(ended(true));
    await flush();
    assert.strictEqual(page.audio.paused, true, how);
  }
  const page = await playing();
  page.native(BEGAN);
  await page.tick(30000);
  page.audio.pause(); // 打断开始很久之后才停的，和打断无关
  await page.tick(5000);
  page.native(ended(true));
  await flush();
  assert.strictEqual(page.audio.paused, true);
});

test('拔掉耳机：暂停；之后打断结束也不外放；已经暂停时什么也不做', async () => {
  const page = await playing();
  page.native({ type: 'output-lost' });
  await flush();
  assert.strictEqual(page.audio.paused, true);
  assert.strictEqual(page.button.textContent, '▶');
  page.native({ type: 'output-lost' });
  await flush();
  assert.strictEqual(page.audio.paused, true);

  const call = await playing();
  call.native(BEGAN);
  call.audio.pause();
  await call.tick(5000);
  call.native({ type: 'output-lost' });
  call.native(ended(true));
  await flush();
  assert.strictEqual(call.audio.paused, true);
});

test('没有课文在放时收到原生事件不出错', () => {
  const page = setup();
  [BEGAN, ended(true), { type: 'output-lost' }, { type: 'other' }, null].forEach((e) => page.native(e));
  assert.strictEqual(page.audio.playCount, 0);
});

// ---------- 原生来问：页面有没有在出声 ----------
test('只预加载、没放过的不算在出声；放着算，暂停和放完不算', async () => {
  const page = setup();
  assert.strictEqual(page.handle.makingSound(), false);
  page.button.tap();
  assert.strictEqual(page.handle.makingSound(), true, 'play() 之后立刻算，不等 play 事件');
  await flush();
  page.button.tap();
  assert.strictEqual(page.handle.makingSound(), false);
  page.button.tap();
  page.audio.finish();
  assert.strictEqual(page.handle.makingSound(), false);
});

test('课文暂停时放单词发音（不在文档里）：算在出声', async () => {
  const page = await playing();
  page.act('pause');
  await flush();
  const word = new page.Media('/audio/pronunc/apple.mp3');
  word.play();
  await flush();
  assert.strictEqual(page.handle.makingSound(), true);
  word.finish();
  assert.strictEqual(page.handle.makingSound(), false);
  await flush();
  word.paused = false; // 只为看它是否还被记着：停下之后应当已经放手，不占内存
  word.ended = false;
  assert.strictEqual(page.handle.makingSound(), false);
});

test('系统控件播放的录音回放：靠 document 捕获到的 play 事件算进来', async () => {
  const page = setup();
  const recording = new page.Media('blob:answer');
  recording.paused = false; // 没有经过包装过的 play()
  page.docEvent('play', { target: recording });
  assert.strictEqual(page.handle.makingSound(), true);
  recording.paused = true;
  assert.strictEqual(page.handle.makingSound(), false);
  assert.strictEqual(page.session.metadata, null, '录音回放不占锁屏控件');
});

test('静音、出错、src 被卸掉的不算；取消静音又算', async () => {
  const page = await playing();
  page.audio.muted = true;
  assert.strictEqual(page.handle.makingSound(), false);
  page.audio.muted = false;
  assert.strictEqual(page.handle.makingSound(), true);
  page.audio.networkState = 0;
  assert.strictEqual(page.handle.makingSound(), false);
  page.audio.networkState = 1;
  page.audio.error = { code: 4 };
  assert.strictEqual(page.handle.makingSound(), false);
});

test('朗读中或排队中的 TTS 算在出声', () => {
  const page = setup();
  page.win.speechSynthesis = { speaking: false, pending: false };
  assert.strictEqual(page.handle.makingSound(), false);
  page.win.speechSynthesis = { speaking: true, pending: false };
  assert.strictEqual(page.handle.makingSound(), true);
  page.win.speechSynthesis = { speaking: false, pending: true };
  assert.strictEqual(page.handle.makingSound(), true);
});

// ---------- 安装 ----------
test('网页版不安装；App 里缺 Media Session 时只告警', () => {
  const web = createPage();
  const play = web.Media.prototype.play;
  assert.strictEqual(nowPlaying.autoInstall(web.win), null);
  assert.strictEqual(web.Media.prototype.play, play, '不碰页面的 play');
  assert.deepStrictEqual(web.warnings, []);

  const app = createPage();
  app.win.webkit = { messageHandlers: { nce: {} } };
  app.win.__NCE_APP__ = { bridge: app.bridge };
  assert.ok(nowPlaying.autoInstall(app.win));
  assert.strictEqual(app.win.__NCE_APP__.makingSound(), false, '原生从 __NCE_APP__ 上查');
  app.win.navigator = {};
  assert.strictEqual(nowPlaying.autoInstall(app.win), null);
  assert.strictEqual(app.warnings.length, 1);
});

test('uninstall 恢复原状', async () => {
  const page = await playing();
  const patched = page.Media.prototype.play;
  page.handle.uninstall();
  assert.notStrictEqual(page.Media.prototype.play, patched);
  assert.strictEqual(page.session.metadata, null);
  assert.strictEqual(page.observerCount(), 0);
});

test('public/app.js 里用到的接口和元素还在', () => {
  for (const piece of [
    'lessonPlayback: function',
    "audio.addEventListener('nce:sync-ui'",
    '<audio id="officialAudio"',
    'id="officialPlayBtn"',
    'id="prevLessonBtn"',
    'id="nextLessonBtn"',
    "$('lessonDetail').innerHTML",
  ]) {
    assert.ok(APP_JS.includes(piece), `app.js 里找不到 ${piece}`);
  }
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`✓ ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`✗ ${name}\n${error.stack}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} 通过`);
  if (failed) process.exit(1);
})();
