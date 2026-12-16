'use strict';
/*
 * iOS 离线 App —— 语音识别 polyfill 测试（依据 docs/design/ios-standalone-app-20261216.md §7.3.2、§8.3、§8.4、§14.3 T7）
 *
 * 运行：node scripts/test-speech-polyfill.js      有失败时退出码 1
 *
 * 覆盖（T7 验收 1）：
 *   - 加载真实的 public/js/local-asr.js：supported=true、refresh() 得到 'available'、applyTo(rec) 能设上 processLocally；
 *     原生不可用 / 桥出错时为 'unavailable'；install() 的权限请求与设置指引；
 *   - feat-dialogue 的用法（非连续）：phrases → contextualStrings，收到一次最终结果后发 end；
 *   - ielts-speaking 的用法（continuous + interim）：结果列表累积，stop 后发 end，abort 先 error:aborted 再 end；
 *   - 同一实例可以重复 start()（含在 onend 里重启），识别中再 start 抛 InvalidStateError；
 *   - 错误码对照、抢占、超时兜底、原生回复与事件的到达顺序、页面卸载、自动安装与卸载、结果对象形状；
 *   - 情景对话和雅思口语两个页面在 App / 网页版里的识别提示（用例在 test-speech-pages.js，也可以单独运行）。
 *
 * 原生一侧用假桥（接口同设计 §8.3 的 bridge-client：call / on / _emit），行为模拟 ios/NCE/Bridge/SpeechBridge.swift。
 * 不需要 Xcode，不写任何文件。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const POLYFILL_PATH = path.join(ROOT, 'ios/runtime/speech-polyfill.js');
const LOCAL_ASR_PATH = path.join(ROOT, 'public/js/local-asr.js');
const polyfill = require(POLYFILL_PATH);

const EVENT_TYPES = [
  'start',
  'end',
  'error',
  'result',
  'nomatch',
  'audiostart',
  'audioend',
  'soundstart',
  'soundend',
  'speechstart',
  'speechend',
];

// ---------- 小工具 ----------
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, what, timeoutMs = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待超时：' + what);
    await tick(2);
  }
}

// 假原生：实现 §8.3 bridge 的 call / post / on / _emit，speech.* 的行为模拟 SpeechBridge.swift。
// 失败时按 bridge-client 的约定 reject 带 code 的 Error（messageOnly 时只有 "<CODE>: 说明" 形式的 message）
function createFakeNative(options = {}) {
  const config = Object.assign(
    {
      availability: { status: 'available', authorized: true, lang: 'en-US' },
      availabilityError: null, // 'E_XXX: 说明'
      startError: null, // 'E_XXX: 说明'
      startReply: { started: true },
      holdStart: false, // true：start 不回复，直到手动 releaseStart()
      eventsBeforeReply: false, // true：先推 start/audiostart，再回复 start
      stopBehavior: 'finalize', // 'finalize'：stop 后定稿并 end；'silent'：什么也不做
      messageOnly: false,
    },
    options
  );
  const calls = [];
  const listeners = {};
  const live = new Map(); // sessionId → { results: [] }
  let heldStart = null;

  function fail(text) {
    const error = new Error(text);
    if (!config.messageOnly) error.code = /^([A-Z][A-Z0-9_]*):/.exec(text)[1];
    return error;
  }

  function emit(sessionId, type, extra) {
    bridge._emit('speech', Object.assign({ sessionId, type }, extra || {}));
  }

  const handlers = {
    'speech.availability'() {
      if (config.availabilityError) return Promise.reject(fail(config.availabilityError));
      return Promise.resolve(Object.assign({}, config.availability));
    },
    'speech.start'(args) {
      if (config.startError) return Promise.reject(fail(config.startError));
      const begin = () => {
        live.set(args.sessionId, { results: [] });
        emit(args.sessionId, 'start');
        emit(args.sessionId, 'audiostart');
      };
      if (config.holdStart) {
        return new Promise((resolve) => {
          heldStart = { args, resolve, begin };
        });
      }
      if (config.eventsBeforeReply) {
        begin();
        return tick().then(() => config.startReply);
      }
      return Promise.resolve(config.startReply).then((reply) => {
        setTimeout(begin, 0);
        return reply;
      });
    },
    'speech.stop'(args) {
      const session = live.get(args.sessionId);
      if (session && config.stopBehavior === 'finalize') {
        setTimeout(() => {
          if (!live.has(args.sessionId)) return;
          emit(args.sessionId, 'speechend');
          emit(args.sessionId, 'audioend');
          session.results.forEach((item, index) => {
            if (!item.isFinal) {
              item.isFinal = true;
              emit(args.sessionId, 'result', { resultIndex: index, results: [item] });
            }
          });
          live.delete(args.sessionId);
          emit(args.sessionId, 'end');
        }, 1);
      }
      return Promise.resolve({});
    },
    'speech.abort'(args) {
      if (live.delete(args.sessionId)) setTimeout(() => emit(args.sessionId, 'end'), 1);
      return Promise.resolve({});
    },
  };

  const bridge = {
    available: true,
    call(op, args, callOptions) {
      calls.push({ op, args: JSON.parse(JSON.stringify(args === undefined ? null : args)), callOptions });
      const handler = handlers[op];
      if (!handler) return Promise.reject(fail('E_UNKNOWN_OP: 不支持的操作 ' + op));
      const timeoutMs = callOptions && callOptions.timeoutMs;
      const pending = handler(args);
      if (!(timeoutMs > 0)) return pending;
      // 与 bridge-client 一样：超时以 E_TIMEOUT 结束
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(fail('E_TIMEOUT: 原生没有在 ' + timeoutMs + ' ms 内回复 ' + op)), timeoutMs);
        pending.then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (error) => {
            clearTimeout(timer);
            reject(error);
          }
        );
      });
    },
    post(op, args) {
      this.call(op, args).catch(() => {});
      return true;
    },
    on(channel, fn) {
      (listeners[channel] = listeners[channel] || []).push(fn);
      return () => {
        listeners[channel] = (listeners[channel] || []).filter((item) => item !== fn);
      };
    },
    _emit(channel, payload) {
      const list = (listeners[channel] || []).slice();
      list.forEach((fn) => fn(payload));
      return list.length;
    },
  };

  return {
    bridge,
    calls,
    config,
    live,
    listenerCount: (channel) => (listeners[channel] || []).length,
    callsOf: (op) => calls.filter((item) => item.op === op),
    lastSessionId: () => {
      const starts = calls.filter((item) => item.op === 'speech.start');
      return starts.length ? starts[starts.length - 1].args.sessionId : null;
    },
    emit,
    // 模拟识别出一段话：index 为段号
    say(sessionId, index, transcript, isFinal, confidence) {
      const session = live.get(sessionId);
      const item = { transcript, confidence: confidence == null ? (isFinal ? 0.9 : 0) : confidence, isFinal: !!isFinal };
      if (session) session.results[index] = item;
      if (transcript && session && !session.spoke) {
        session.spoke = true;
        emit(sessionId, 'speechstart');
      }
      emit(sessionId, 'result', { resultIndex: index, results: [item] });
    },
    releaseStart(reply) {
      const held = heldStart;
      heldStart = null;
      if (!held) throw new Error('没有挂起的 start');
      if (!reply || reply.started !== false) held.begin();
      held.resolve(reply || { started: true });
    },
  };
}

// 假 window：有 addEventListener（pagehide）；EventTarget / Event / DOMException 用 Node 自带的
function createWindow(extra) {
  return Object.assign(new EventTarget(), { console: quietConsole() }, extra || {});
}

function quietConsole() {
  const lines = [];
  return {
    lines,
    warn: (...args) => lines.push(['warn', args.join(' ')]),
    error: (...args) => lines.push(['error', args.join(' ')]),
    log: (...args) => lines.push(['log', args.join(' ')]),
  };
}

function setup(nativeOptions, installOptions) {
  const native = createFakeNative(nativeOptions);
  const win = createWindow();
  const handle = polyfill.install(win, Object.assign({ bridge: native.bridge, console: win.console }, installOptions || {}));
  return { native, win, handle, SR: win.webkitSpeechRecognition };
}

// 记下实例上的所有事件：'start'、'error:aborted'、'result' …
function record(rec) {
  const log = [];
  const events = [];
  for (const type of EVENT_TYPES) {
    rec.addEventListener(type, (event) => {
      log.push(type === 'error' ? 'error:' + event.error : type);
      events.push(event);
    });
  }
  return { log, events };
}

function countOf(list, item) {
  return list.filter((value) => value === item).length;
}

// 按 ielts-speaking-ui.js:567-579 的写法从 results 重建定稿 / 未定稿两段
function rebuild(results) {
  let fin = '';
  let interim = '';
  for (let i = 0; i < results.length; i++) {
    const res = results[i];
    const alt = res && res[0];
    const text = alt && typeof alt.transcript === 'string' ? alt.transcript : '';
    if (res && res.isFinal) fin += ' ' + text;
    else interim += ' ' + text;
  }
  const squash = (s) => s.replace(/\s+/g, ' ').trim();
  return { fin: squash(fin), interim: squash(interim) };
}

// 在 vm 里加载真实的 public/js/local-asr.js；window 就是 context 本身
function loadLocalAsr(native) {
  const context = {
    NCE: { toast() {} },
    navigator: { onLine: false },
    console: quietConsole(),
    setTimeout,
    clearTimeout,
    Promise,
  };
  context.window = context;
  vm.createContext(context);
  polyfill.install(context, { bridge: native.bridge, console: context.console });
  vm.runInContext(fs.readFileSync(LOCAL_ASR_PATH, 'utf8'), context, { filename: LOCAL_ASR_PATH });
  return context;
}

// ---------- local-asr.js 兼容 ----------
test('local-asr.js：supported=true，refresh() 得到 available，applyTo(rec) 设上 processLocally', async () => {
  const native = createFakeNative();
  const ctx = loadLocalAsr(native);
  const asr = ctx.NCE.localAsr;
  assert.ok(asr, 'local-asr.js 应挂出 NCE.localAsr');
  assert.strictEqual(asr.supported, true);
  assert.strictEqual(await asr.refresh('en-US'), 'available');
  assert.strictEqual(asr.status('en-US'), 'available');
  assert.strictEqual(asr.isReady('en-US'), true);
  assert.strictEqual(asr.canRecognize('en-US'), true, '离线（navigator.onLine=false）时也能识别');
  const rec = new ctx.webkitSpeechRecognition();
  assert.strictEqual(rec.processLocally, false);
  assert.strictEqual(asr.applyTo(rec, 'en-US'), true);
  assert.strictEqual(rec.processLocally, true);
  const availability = native.callsOf('speech.availability');
  assert.ok(availability.length >= 1);
  assert.deepStrictEqual(availability[0].args, { lang: 'en-US' });
});

test('local-asr.js：原生报不可用或桥出错时状态为 unavailable，applyTo 不设置', async () => {
  const native = createFakeNative({ availability: { status: 'unavailable', authorized: true, reason: 'on-device-unsupported' } });
  const ctx = loadLocalAsr(native);
  assert.strictEqual(ctx.NCE.localAsr.supported, true);
  assert.strictEqual(await ctx.NCE.localAsr.refresh('en-US'), 'unavailable');
  const rec = new ctx.SpeechRecognition();
  assert.strictEqual(ctx.NCE.localAsr.applyTo(rec, 'en-US'), false);
  assert.strictEqual(rec.processLocally, false);

  const broken = createFakeNative({ availabilityError: 'E_TODO: TODO(T7)：speech.availability 尚未实现' });
  const ctx2 = loadLocalAsr(broken);
  assert.strictEqual(await ctx2.NCE.localAsr.refresh('en-US'), 'unavailable');
  assert.ok(ctx2.console.lines.some(([level, text]) => level === 'warn' && text.includes('按不可用处理')));
});

test('install()：可用时返回 true 并请求权限；不可用、权限被拒时 reject 带设置指引', async () => {
  const native = createFakeNative();
  const ctx = loadLocalAsr(native);
  assert.strictEqual(await ctx.NCE.localAsr.install('en-US'), true);
  const withPermission = native.callsOf('speech.availability').filter((call) => call.args.requestPermission === true);
  assert.strictEqual(withPermission.length, 1);
  assert.strictEqual(withPermission[0].args.lang, 'en-US');

  const { SR } = setup({ availability: { status: 'unavailable', authorized: true, reason: 'on-device-unsupported' } });
  await assert.rejects(SR.install({ langs: ['en-US'] }), (err) => err.message.includes('启用听写'));

  const denied = setup({ availability: { status: 'available', authorized: false } });
  await assert.rejects(denied.SR.install({ langs: ['en-US'] }), (err) => err.message.includes('隐私与安全性'));

  const broken = setup({ availabilityError: 'E_TIMEOUT: 原生没有回复' });
  await assert.rejects(broken.SR.install({ langs: ['en-US'] }), (err) => err.message.includes('E_TIMEOUT'));
});

// ---------- feat-dialogue 的用法（非连续） ----------
test('对话用法（非连续）：phrases 映射到 contextualStrings，收到一次最终结果后发 end', async () => {
  const native = createFakeNative();
  const ctx = loadLocalAsr(native);
  await ctx.NCE.localAsr.refresh('en-US');
  // 照抄 feat-dialogue.js:442-506 的关键步骤
  const rec = new ctx.webkitSpeechRecognition();
  rec.lang = 'en-US';
  rec.interimResults = false;
  rec.maxAlternatives = 1;
  const local = ctx.NCE.localAsr.applyTo(rec, 'en-US');
  assert.strictEqual(local, true);
  assert.ok('phrases' in rec && typeof ctx.SpeechRecognitionPhrase === 'function', '应满足 applyPhrases 的前提');
  rec.phrases = ['Nice to meet you.', '  How   are you? ', 'Nice to meet you.'].map((t) => new ctx.SpeechRecognitionPhrase(String(t), 5.0));
  const texts = [];
  let ended = 0;
  let errors = [];
  rec.onresult = (ev) => texts.push(ev.results[0][0].transcript.trim());
  rec.onerror = (ev) => errors.push(ev.error);
  rec.onend = () => ended++;
  const { log } = record(rec);
  rec.start();

  const start = native.callsOf('speech.start')[0];
  assert.deepStrictEqual(start.args, {
    sessionId: start.args.sessionId,
    lang: 'en-US',
    continuous: false,
    interimResults: false,
    contextualStrings: ['Nice to meet you.', 'How are you?'],
  });
  const id = start.args.sessionId;
  await waitFor(() => native.live.has(id), '原生开始');
  native.say(id, 0, 'nice', false);
  native.say(id, 0, 'nice to meet', false);
  assert.deepStrictEqual(texts, [], 'interimResults=false 时不派发中间结果');
  native.say(id, 0, 'nice to meet you', true);
  assert.deepStrictEqual(texts, ['nice to meet you']);
  assert.strictEqual(ended, 1, '最终结果之后立即 end');
  assert.deepStrictEqual(log, ['start', 'audiostart', 'soundstart', 'speechstart', 'result', 'speechend', 'soundend', 'audioend', 'end']);
  assert.deepStrictEqual(errors, []);
  // 原生随后的事件被忽略；polyfill 让原生 abort 兜底释放麦克风
  native.emit(id, 'audioend');
  native.emit(id, 'end');
  await tick(5);
  assert.strictEqual(ended, 1);
  assert.ok(native.callsOf('speech.abort').some((call) => call.args.sessionId === id));
});

test('对话用法：stop() 定稿已说的部分，结果之后 end', async () => {
  const { native, SR } = setup();
  const rec = new SR();
  rec.lang = 'en-US';
  const texts = [];
  rec.onresult = (ev) => texts.push(ev.results[0][0].transcript);
  const { log } = record(rec);
  rec.start();
  const id = native.lastSessionId();
  await waitFor(() => native.live.has(id), '原生开始');
  native.say(id, 0, 'good morning', false);
  rec.stop();
  rec.stop(); // 重复 stop 无副作用
  await waitFor(() => log.includes('end'), 'end');
  assert.deepStrictEqual(texts, ['good morning']);
  assert.strictEqual(countOf(log, 'end'), 1);
  assert.strictEqual(log[log.length - 1], 'end');
  assert.ok(log.indexOf('result') < log.indexOf('end'));
  assert.strictEqual(native.callsOf('speech.stop').length, 1);
});

// ---------- ielts-speaking 的用法（continuous + interim） ----------
test('口语用法（continuous + interim）：结果列表累积，stop 后发 end', async () => {
  const { native, SR } = setup();
  const rec = new SR();
  rec.lang = 'en-US';
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;
  rec.processLocally = true;
  rec.quality = 'command';
  const snapshots = [];
  rec.onresult = (ev) => snapshots.push(Object.assign({ length: ev.results.length, resultIndex: ev.resultIndex }, rebuild(ev.results)));
  const { log } = record(rec);
  rec.start();
  const start = native.callsOf('speech.start')[0].args;
  assert.strictEqual(start.continuous, true);
  assert.strictEqual(start.interimResults, true);
  assert.ok(!('contextualStrings' in start), '没有 phrases 时不传 contextualStrings');
  const id = start.sessionId;
  await waitFor(() => native.live.has(id), '原生开始');

  native.say(id, 0, 'I think', false);
  native.say(id, 0, 'I think that travel', false);
  native.say(id, 1, 'is', false); // 换段后旧段的最终结果晚到
  native.say(id, 0, 'I think that travel', true);
  native.say(id, 1, 'is really important', false);
  assert.deepStrictEqual(snapshots, [
    { length: 1, resultIndex: 0, fin: '', interim: 'I think' },
    { length: 1, resultIndex: 0, fin: '', interim: 'I think that travel' },
    { length: 2, resultIndex: 1, fin: '', interim: 'I think that travel is' },
    { length: 2, resultIndex: 0, fin: 'I think that travel', interim: 'is' },
    { length: 2, resultIndex: 1, fin: 'I think that travel', interim: 'is really important' },
  ]);
  assert.ok(!log.includes('end'), '连续模式下一段定稿不结束');

  rec.stop();
  await waitFor(() => log.includes('end'), 'end');
  const last = snapshots[snapshots.length - 1];
  assert.deepStrictEqual(last, { length: 2, resultIndex: 1, fin: 'I think that travel is really important', interim: '' });
  assert.strictEqual(countOf(log, 'end'), 1);
  assert.strictEqual(log[log.length - 1], 'end');
  assert.ok(!log.some((item) => item.startsWith('error')), 'stop 不应产生 error');
  assert.deepStrictEqual(log.slice(0, 4), ['start', 'audiostart', 'soundstart', 'speechstart']);
});

test('口语用法：abort 先发 error:aborted 再发 end，之后原生的事件被忽略', async () => {
  const { native, SR } = setup();
  const rec = new SR();
  rec.continuous = true;
  rec.interimResults = true;
  const { log } = record(rec);
  rec.start();
  const id = native.lastSessionId();
  await waitFor(() => native.live.has(id), '原生开始');
  native.say(id, 0, 'well', false);
  const before = log.length;
  rec.abort();
  assert.strictEqual(log.length, before, 'abort 不同步派发事件（与 Chrome 一致）');
  rec.abort(); // 重复 abort 无副作用
  assert.throws(() => rec.start(), (err) => err.name === 'InvalidStateError', 'end 之前不能再 start');
  await waitFor(() => log.includes('end'), 'end');
  const errorIndex = log.indexOf('error:aborted');
  assert.ok(errorIndex !== -1, '应有 error:aborted');
  assert.strictEqual(errorIndex, log.length - 2);
  assert.strictEqual(log[log.length - 1], 'end');
  assert.strictEqual(countOf(log, 'end'), 1);
  assert.deepStrictEqual(native.callsOf('speech.abort').map((call) => call.args), [{ sessionId: id }]);
  native.say(id, 0, 'well I', false);
  native.emit(id, 'end');
  await tick(5);
  assert.strictEqual(log[log.length - 1], 'end');
  assert.strictEqual(countOf(log, 'end'), 1);
  // 空闲时 abort / stop 什么也不做
  rec.abort();
  rec.stop();
  await tick(5);
  assert.strictEqual(countOf(log, 'end'), 1);
});

test('同一实例可以重复 start()：onend 里重启（口语页用法），识别中再 start 抛 InvalidStateError', async () => {
  const { native, SR } = setup();
  const rec = new SR();
  rec.continuous = true;
  rec.interimResults = true;
  let ends = 0;
  const errors = [];
  rec.onerror = (ev) => errors.push(ev.error);
  rec.onend = () => {
    ends++;
    if (ends === 1) rec.start(); // ielts-speaking-ui.js:630 的 asrBegin(r, step)
  };
  rec.start();
  assert.throws(() => rec.start(), (err) => err.name === 'InvalidStateError');
  const first = native.lastSessionId();
  await waitFor(() => native.live.has(first), '第一次开始');
  native.live.delete(first);
  native.emit(first, 'error', { error: 'no-speech', message: '8 秒内没有听到说话' });
  native.emit(first, 'end');
  await waitFor(() => native.callsOf('speech.start').length === 2, '第二次 start');
  const second = native.lastSessionId();
  assert.notStrictEqual(second, first, '每次 start 用新的 sessionId');
  await waitFor(() => native.live.has(second), '第二次开始');
  native.say(second, 0, 'second time', true);
  rec.stop();
  await waitFor(() => ends === 2, '第二次 end');
  assert.deepStrictEqual(errors, ['no-speech']);
  // 第三次（不在 onend 里）
  rec.start();
  const third = native.lastSessionId();
  assert.notStrictEqual(third, second);
  rec.abort();
  await waitFor(() => ends === 3, '第三次 end');
});

test('interimResults=false：非连续只派发最终结果；连续模式只派发并累积最终结果', async () => {
  const { native, SR } = setup();
  const rec = new SR();
  rec.continuous = true;
  rec.interimResults = false;
  const snapshots = [];
  rec.onresult = (ev) => snapshots.push({ resultIndex: ev.resultIndex, texts: Array.from(ev.results, (r) => r[0].transcript), finals: Array.from(ev.results, (r) => r.isFinal) });
  rec.start();
  const id = native.lastSessionId();
  await waitFor(() => native.live.has(id), '原生开始');
  native.say(id, 0, 'one', false);
  native.say(id, 0, 'one two', true);
  native.say(id, 1, 'three', false);
  native.say(id, 1, 'three four', true);
  assert.deepStrictEqual(snapshots, [
    { resultIndex: 0, texts: ['one two'], finals: [true] },
    { resultIndex: 1, texts: ['one two', 'three four'], finals: [true, true] },
  ]);
  rec.abort();
});

// ---------- 错误码 ----------
test('错误码对照：start 失败先 error 再 end，没有 start 事件；原生 error 事件透传标准码', async () => {
  // 最后一列：error 事件的 message。页面会直接显示它，所以去掉错误码前缀；排查用的说明不给页面
  const cases = [
    ['E_DENIED: 没有麦克风权限', 'not-allowed', false, '没有麦克风权限'],
    ['E_UNSUPPORTED: 这台设备还没有 en-US 的离线识别模型', 'language-not-supported', true, '这台设备还没有 en-US 的离线识别模型'],
    ['E_BUSY: 音频会话被占用', 'audio-capture', false, '音频会话被占用'],
    ['E_IO: 麦克风启动失败', 'audio-capture', true, '麦克风启动失败'],
    ['E_BAD_ARGS: 参数不对', 'audio-capture', false, ''],
    ['E_TODO: TODO(T7)：speech.start 尚未实现', 'audio-capture', true, ''],
  ];
  for (const [startError, expected, messageOnly, message] of cases) {
    const { native, win, SR } = setup({ startError, messageOnly });
    const rec = new SR();
    const { log, events } = record(rec);
    rec.start();
    await waitFor(() => log.includes('end'), 'end：' + startError);
    assert.deepStrictEqual(log, ['error:' + expected, 'end'], startError);
    assert.strictEqual(events[0].message, message, startError);
    assert.ok(win.console.lines.some(([, text]) => text.includes(startError.split(': ')[1])), '完整说明记在日志里');
    assert.strictEqual(native.callsOf('speech.abort').length, 0, '原生没有开始时不必 abort：' + startError);
  }
  const native = createFakeNative();
  const win = createWindow();
  polyfill.install(win, { bridge: native.bridge, console: win.console });
  for (const [nativeCode, expected] of [
    ['no-speech', 'no-speech'],
    ['not-allowed', 'not-allowed'],
    ['language-not-supported', 'language-not-supported'],
    ['something-new', 'audio-capture'],
  ]) {
    const rec = new win.SpeechRecognition();
    const { log } = record(rec);
    rec.start();
    const id = native.lastSessionId();
    await waitFor(() => native.live.has(id), '原生开始');
    native.live.delete(id);
    native.emit(id, 'error', { error: nativeCode, message: 'x' });
    native.emit(id, 'end');
    await tick(2);
    // 开过音频的会话：补 audioend 之后才是 error、end
    assert.deepStrictEqual(log, ['start', 'audiostart', 'audioend', 'error:' + expected, 'end'], nativeCode);
    assert.strictEqual(log[log.length - 1], 'end');
    assert.strictEqual(countOf(log, 'end'), 1);
  }
  assert.deepStrictEqual(Object.keys(polyfill.BRIDGE_ERROR_MAP).sort(), ['E_BUSY', 'E_DENIED', 'E_IO', 'E_UNSUPPORTED']);
});

// ---------- 并发、超时与顺序 ----------
// 原生的 E_BUSY（识别器暂时不可用、App 在后台、音频被占用）可重试，不能让页面以为「这台设备不支持」
test('识别器暂时不可用（E_BUSY）：报 audio-capture 并带上原生说明，同一实例随后可以再开始', async () => {
  const { native, SR } = setup({ startError: 'E_BUSY: 本机语音识别暂时不可用，请稍后再试' });
  const rec = new SR();
  const { log, events } = record(rec);
  rec.start();
  await waitFor(() => log.includes('end'), '暂时不可用时应结束');
  assert.deepStrictEqual(log, ['error:audio-capture', 'end']);
  assert.ok(events[0].message.includes('暂时不可用'));
  native.config.startError = null;
  rec.start();
  await waitFor(() => log.includes('audiostart'), '再次 start 应能开始');
  rec.abort();
});

test('抢占：另一个实例 start 时先中止前一个（error:aborted → end），原生先收到 abort 再收到新的 start', async () => {
  const { native, SR } = setup();
  const first = new SR();
  const second = new SR();
  const firstLog = record(first).log;
  const secondLog = record(second).log;
  first.start();
  const firstId = native.lastSessionId();
  await waitFor(() => native.live.has(firstId), '第一个开始');
  second.start();
  const secondId = native.lastSessionId();
  assert.deepStrictEqual(
    native.calls.filter((call) => call.op !== 'speech.availability').map((call) => call.op + ':' + call.args.sessionId),
    ['speech.start:' + firstId, 'speech.abort:' + firstId, 'speech.start:' + secondId]
  );
  await waitFor(() => firstLog.includes('end') && secondLog.includes('audiostart'), '第一个结束、第二个开始');
  assert.deepStrictEqual(firstLog.slice(-2), ['error:aborted', 'end']);
  assert.ok(!secondLog.includes('end'));
  second.abort();
  await waitFor(() => secondLog.includes('end'), '第二个结束');
});

test('超时兜底：start 不回复 → error:audio-capture + end 并让原生 abort；stop 后原生不结束也会 end', async () => {
  const hung = setup({ holdStart: true }, { timeouts: { permissionMs: 30 } });
  const rec = new hung.SR();
  const { log } = record(rec);
  rec.start();
  await waitFor(() => log.includes('end'), 'start 超时后 end');
  assert.deepStrictEqual(log, ['error:audio-capture', 'end']);
  assert.strictEqual(hung.native.callsOf('speech.abort').length, 1, '超时后原生可能还在启动，要 abort');
  assert.strictEqual(hung.native.callsOf('speech.start')[0].callOptions.timeoutMs, 30);

  const silent = setup({ stopBehavior: 'silent' }, { timeouts: { stopMs: 30 } });
  const rec2 = new silent.SR();
  const log2 = record(rec2).log;
  rec2.start();
  const id = silent.native.lastSessionId();
  await waitFor(() => silent.native.live.has(id), '原生开始');
  rec2.stop();
  await waitFor(() => log2.includes('end'), 'stop 超时后 end');
  assert.ok(!log2.some((item) => item.startsWith('error')), '按正常结束处理');
  assert.deepStrictEqual(silent.native.callsOf('speech.abort').map((call) => call.args.sessionId), [id]);
});

test('等权限期间 stop：原生回 { started: false } 时只派发 end', async () => {
  const { native, SR } = setup({ holdStart: true });
  const rec = new SR();
  const { log } = record(rec);
  rec.start();
  await tick(2);
  rec.stop();
  assert.strictEqual(native.callsOf('speech.stop').length, 1);
  native.releaseStart({ started: false });
  await waitFor(() => log.includes('end'), 'end');
  assert.deepStrictEqual(log, ['end']);
  assert.strictEqual(native.callsOf('speech.abort').length, 0);
});

test('到达顺序无关：原生事件先于 start 回复，或结果先于 start 事件，都会先补齐 start、audiostart', async () => {
  const early = setup({ eventsBeforeReply: true });
  const rec = new early.SR();
  rec.interimResults = true;
  const { log } = record(rec);
  rec.start();
  await waitFor(() => log.includes('audiostart'), 'audiostart');
  await tick(5);
  assert.deepStrictEqual(log, ['start', 'audiostart']);

  const resultFirst = setup({ holdStart: true });
  const rec2 = new resultFirst.SR();
  rec2.interimResults = true;
  const log2 = record(rec2).log;
  rec2.start();
  const id = resultFirst.native.lastSessionId();
  resultFirst.native.live.set(id, { results: [] });
  resultFirst.native.say(id, 0, 'hello', false);
  assert.deepStrictEqual(log2, ['start', 'audiostart', 'soundstart', 'speechstart', 'result']);
  resultFirst.native.releaseStart();
  await tick(5);
  assert.strictEqual(countOf(log2, 'start'), 1);
  assert.strictEqual(countOf(log2, 'audiostart'), 1);
  rec2.abort();
});

test('页面卸载（pagehide）时中止进行中的识别', async () => {
  const { native, win, SR } = setup();
  const rec = new SR();
  const { log } = record(rec);
  rec.start();
  const id = native.lastSessionId();
  await waitFor(() => native.live.has(id), '原生开始');
  win.dispatchEvent(new Event('pagehide'));
  assert.deepStrictEqual(native.callsOf('speech.abort').map((call) => call.args.sessionId), [id]);
  await waitFor(() => log.includes('end'), 'end');
});

// ---------- 接口形状 ----------
test('SpeechRecognitionPhrase 与 phrases：boost 校验、只接受 Phrase、contextualStrings 去重截断', async () => {
  const { native, win, SR } = setup();
  const Phrase = win.SpeechRecognitionPhrase;
  const phrase = new Phrase('hello', 5);
  assert.strictEqual(phrase.phrase, 'hello');
  assert.strictEqual(phrase.boost, 5);
  assert.strictEqual(new Phrase('hi').boost, 1);
  assert.throws(() => new Phrase('x', 11), (err) => err.name === 'SyntaxError');
  assert.throws(() => new Phrase('x', -1), (err) => err.name === 'SyntaxError');
  assert.throws(() => new Phrase(), TypeError);

  const rec = new SR();
  assert.ok('phrases' in rec);
  assert.deepStrictEqual(rec.phrases, []);
  assert.throws(() => {
    rec.phrases = [{ phrase: 'plain object' }];
  }, TypeError);
  assert.throws(() => {
    rec.phrases = 'not a list of phrases';
  }, TypeError);
  const many = Array.from({ length: 130 }, (_, i) => new Phrase('phrase ' + (i % 120) + ' ' + 'x'.repeat(i === 0 ? 300 : 0)));
  many.push(new Phrase('   '));
  rec.phrases = many;
  rec.phrases.push({ phrase: 42 }); // 页面直接改数组：非法项在 start 时跳过
  rec.start();
  const strings = native.callsOf('speech.start')[0].args.contextualStrings;
  assert.strictEqual(strings.length, 100);
  assert.strictEqual(strings[0].length, 200);
  assert.strictEqual(new Set(strings).size, strings.length);
  rec.abort();
});

test('属性默认值、类型转换与事件处理属性', async () => {
  const { native, win, SR, handle } = setup();
  assert.strictEqual(win.SpeechRecognition, SR);
  assert.strictEqual(typeof SR.available, 'function');
  assert.strictEqual(typeof SR.install, 'function');
  assert.strictEqual(handle.SpeechRecognition, SR);
  assert.strictEqual(await SR.available({ langs: ['en-US'], processLocally: true, quality: 'command' }), 'available');
  assert.strictEqual(await SR.available(), 'available', '没给 langs 时按 en-US');

  const rec = new SR();
  assert.ok(rec instanceof EventTarget);
  assert.strictEqual(Object.prototype.toString.call(rec), '[object SpeechRecognition]');
  assert.deepStrictEqual(
    [rec.lang, rec.continuous, rec.interimResults, rec.maxAlternatives, rec.processLocally, rec.quality],
    ['', false, false, 1, false, 'command']
  );
  rec.continuous = 1;
  rec.interimResults = 'yes';
  rec.maxAlternatives = '3';
  rec.quality = 'dictation';
  rec.quality = 'bogus'; // 非法枚举值忽略
  assert.deepStrictEqual([rec.continuous, rec.interimResults, rec.maxAlternatives, rec.quality], [true, true, 3, 'dictation']);
  for (const type of EVENT_TYPES) assert.strictEqual(rec['on' + type], null, 'on' + type);

  // 处理属性和 addEventListener 都能收到；置 null 后不再调用；调用顺序按第一次设置的位置
  const order = [];
  rec.addEventListener('start', () => order.push('listener-1'));
  rec.onstart = () => order.push('handler-a');
  rec.addEventListener('start', () => order.push('listener-2'));
  rec.onstart = () => order.push('handler-b');
  rec.onend = () => order.push('end');
  rec.onend = 'not a function';
  assert.strictEqual(rec.onend, null);
  rec.start();
  await waitFor(() => order.length >= 3, 'start 事件');
  assert.deepStrictEqual(order, ['listener-1', 'handler-b', 'listener-2']);
  assert.strictEqual(native.callsOf('speech.start')[0].args.lang, 'en-US', 'lang 为空时按 en-US');
  rec.abort();
  await tick(5);
  assert.ok(!order.includes('end'));
});

test('结果对象与事件类型：length、item()、下标、isFinal、可迭代；SpeechRecognitionEvent / ErrorEvent', async () => {
  const { native, win, SR } = setup();
  const rec = new SR();
  rec.continuous = true;
  rec.interimResults = true;
  const { events } = record(rec);
  rec.start();
  const id = native.lastSessionId();
  await waitFor(() => native.live.has(id), '原生开始');
  native.say(id, 0, 'alpha', true, 0.875);
  native.say(id, 1, 'beta', false, 'bad');
  const resultEvents = events.filter((ev) => ev.type === 'result');
  const ev = resultEvents[resultEvents.length - 1];
  assert.ok(ev instanceof win.SpeechRecognitionEvent);
  assert.strictEqual(win.webkitSpeechRecognitionEvent, win.SpeechRecognitionEvent);
  assert.strictEqual(ev.resultIndex, 1);
  assert.strictEqual(ev.results.length, 2);
  assert.strictEqual(ev.results.item(0), ev.results[0]);
  assert.strictEqual(ev.results.item(5), null);
  assert.strictEqual(ev.results[0].isFinal, true);
  assert.strictEqual(ev.results[0].length, 1);
  assert.strictEqual(ev.results[0].item(0).transcript, 'alpha');
  assert.strictEqual(ev.results[0][0].confidence, 0.875);
  assert.strictEqual(ev.results[1][0].confidence, 0, '非法置信度按 0');
  assert.deepStrictEqual(Array.from(ev.results, (r) => r[0].transcript), ['alpha', 'beta']);
  assert.deepStrictEqual([...ev.results[1]].map((alt) => alt.transcript), ['beta']);
  assert.ok(Object.isFrozen(ev.results));
  // 之前的事件对象是当时的快照
  assert.strictEqual(resultEvents[0].results.length, 1);
  rec.abort();
  await waitFor(() => events.some((item) => item.type === 'end'), 'end');
  const errorEvent = events.find((item) => item.type === 'error');
  assert.ok(errorEvent instanceof win.SpeechRecognitionErrorEvent);
  assert.strictEqual(errorEvent.error, 'aborted');
  assert.strictEqual(errorEvent.message, '');
  // 页面自己构造事件对象（Chrome 支持）
  const custom = new win.SpeechRecognitionErrorEvent('error', { error: 'no-speech', message: 'm' });
  assert.deepStrictEqual([custom.error, custom.message], ['no-speech', 'm']);
});

// ---------- 安装 ----------
function runInBrowserMode(context) {
  context.window = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(POLYFILL_PATH, 'utf8'), context, { filename: POLYFILL_PATH });
  return context;
}

function browserContext(extra) {
  function NativeWebkitSpeechRecognition() {}
  return Object.assign(
    {
      document: {},
      console: quietConsole(),
      EventTarget,
      Event,
      DOMException,
      setTimeout,
      clearTimeout,
      Promise,
      webkitSpeechRecognition: NativeWebkitSpeechRecognition,
      NativeWebkitSpeechRecognition,
    },
    extra || {}
  );
}

test('自动安装：App 页面里有 __NCE_APP__.bridge 才安装；不在 App 里或 boot 没启动时不动原有接口', async () => {
  const native = createFakeNative();
  const app = runInBrowserMode(
    browserContext({ webkit: { messageHandlers: { nce: { postMessage() {} } } }, __NCE_APP__: { bridge: native.bridge } })
  );
  assert.ok(app.__NCE_APP_LIB__.speechPolyfill, '挂到 __NCE_APP_LIB__.speechPolyfill');
  assert.notStrictEqual(app.webkitSpeechRecognition, app.NativeWebkitSpeechRecognition);
  assert.strictEqual(app.SpeechRecognition, app.webkitSpeechRecognition);
  assert.strictEqual(typeof app.SpeechRecognitionPhrase, 'function');
  assert.strictEqual(Object.getOwnPropertyDescriptor(app, 'SpeechRecognition').enumerable, false);
  assert.strictEqual(native.listenerCount('speech'), 1, '订阅了 speech 事件');
  // 重复安装返回同一个结果，不重复订阅
  const again = app.__NCE_APP_LIB__.speechPolyfill.install(app, { bridge: native.bridge });
  assert.strictEqual(again.SpeechRecognition, app.SpeechRecognition);
  assert.strictEqual(native.listenerCount('speech'), 1);
  assert.strictEqual(await app.SpeechRecognition.available({ langs: ['en-US'] }), 'available');
  // uninstall 恢复原有接口、取消订阅
  again.uninstall();
  assert.strictEqual(app.webkitSpeechRecognition, app.NativeWebkitSpeechRecognition);
  assert.strictEqual(app.SpeechRecognition, undefined);
  assert.strictEqual(native.listenerCount('speech'), 0);

  const noBoot = runInBrowserMode(browserContext({ webkit: { messageHandlers: { nce: { postMessage() {} } } } }));
  assert.strictEqual(noBoot.webkitSpeechRecognition, noBoot.NativeWebkitSpeechRecognition);
  assert.strictEqual(noBoot.SpeechRecognition, undefined);
  assert.ok(noBoot.console.lines.some(([level, text]) => level === 'warn' && text.includes('__NCE_APP__')));

  const browser = runInBrowserMode(browserContext());
  assert.strictEqual(browser.webkitSpeechRecognition, browser.NativeWebkitSpeechRecognition);
  assert.deepStrictEqual(browser.console.lines, [], '普通浏览器里不打扰');

  assert.throws(() => polyfill.install(createWindow(), {}), TypeError);
});

// ---------- 两个页面的识别提示 ----------
tests.push(...require('./test-speech-pages').tests);

// ---------- 运行 ----------
async function main() {
  let passed = 0;
  let failed = 0;
  const failures = [];
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log(`✓ ${t.name}`);
    } catch (e) {
      failed++;
      failures.push(t.name);
      console.log(`✗ ${t.name}`);
      console.log(`    ${String(e.stack || e.message).split('\n').join('\n    ')}`);
    }
  }
  console.log(`\n共 ${passed + failed} 项：通过 ${passed}，失败 ${failed}`);
  if (failures.length) {
    console.log('失败清单：');
    for (const name of failures) console.log(`  - ${name}`);
  }
  process.exit(failed ? 1 : 0);
}

main();
