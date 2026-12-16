'use strict';
// speech-polyfill.js —— App 里的离线语音识别：与 webkitSpeechRecognition 同接口的 polyfill，识别交给原生 speech.*
// （设计 docs/design/ios-standalone-app-20261216.md §7.3.2、§8.3、§8.4）
//
// 为什么要它：WKWebView 自带的 webkitSpeechRecognition 不可用或不保证离线（WebKit bug 239816；模拟器上是 mock），
// 也没有 Chrome 的 SpeechRecognition.available() / install()。装上之后，public/ 里的 local-asr.js（supported=true、
// 状态 'available'）、feat-dialogue.js（开口说 / 跟读：非连续模式）、ielts-speaking-ui.js（实时转写：continuous +
// interimResults）不用改就走「本机识别」分支。识别一律在本机（原生 requiresOnDeviceRecognition），processLocally
// 只是可读写的属性，设成 false 也不会改走云端。
//
// 安装：原生在 document start 按 userscripts.json 注入（boot.js 之后、页面脚本之前）。本文件发现
// window.__NCE_APP__.bridge 就自动 install(window, { bridge })；没有（不在 App 里、boot 没启动）时不动页面原有的识别接口。
//
// 页面看到的行为（与 Chrome 对齐）：
//   属性：lang（空串按 en-US）、continuous、interimResults、maxAlternatives、processLocally、quality、
//         phrases（SpeechRecognitionPhrase 数组 → 原生 contextualStrings，boost 忽略）、on<事件>
//   方法：start()（已在识别中抛 InvalidStateError）、stop()（定稿已说的部分后 end）、abort()（error:aborted → end）
//   事件：start → audiostart → soundstart → speechstart → result… → speechend → soundend → audioend → [error] → end
//         每次 start() 恰好一个 end；派发 end 前实例已回到空闲，onend 里可以直接再 start()（口语页的用法）
//   非连续模式：收到一个最终结果就派发 end。连续模式：一段话一条结果（先中间、后最终），列表累积；
//         只有 stop / abort / 出错 / 原生结束时才 end。interimResults=false 时只派发最终结果
//   同一页面同时只有一个实例在识别：新实例 start() 会先 abort 旧实例（Chrome 的做法）
//   错误码：not-allowed、no-speech、audio-capture、aborted、language-not-supported（原生 E_* 的对照见 BRIDGE_ERROR_MAP）；
//         error 事件的 message 是可以直接给用户看的中文说明（例如去哪里开权限），没有合适的说明时为空串
//   静态：SpeechRecognition.available({ langs }) → 'available' | 'unavailable'
//         SpeechRecognition.install({ langs }) → true（必要时先请求语音识别和麦克风权限）；不可用 / 被拒时 reject 带设置指引
//
// 原生协议（§8.4）：bridge.call('speech.availability' | 'speech.start' | 'speech.stop' | 'speech.abort')；
// 原生经 channel 'speech' 推 { sessionId, type, resultIndex?, results?: [{ transcript, confidence, isFinal }], error?, message? }，
// results 是从 resultIndex 起被更新的几段（没有 resultIndex 时按整张列表处理）。原生事件只是输入，
// 页面可见的事件顺序由这里的状态机保证，和原生回复、事件谁先到无关。
//
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.speechPolyfill 并自动安装；Node 里 module.exports（测试用）。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
    return;
  }
  (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).speechPolyfill = api;
  api.autoInstall(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const CHANNEL = 'speech';
  const DEFAULT_LANG = 'en-US';
  const LOG_PREFIX = '[speech-polyfill] ';
  const INSTALLED_KEY = '__nceSpeechPolyfill__';

  const DEFAULT_TIMEOUTS = {
    availabilityMs: 10000,
    // start() / install() 可能先弹系统权限框（语音识别、麦克风各一个），给用户留足时间
    permissionMs: 120000,
    // stop() 之后等原生定稿并结束的上限；超时按结束处理并让原生 abort
    stopMs: 5000,
    // stop / abort 调用本身的超时
    controlMs: 10000,
  };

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
  const QUALITIES = ['command', 'dictation', 'conversation'];
  // 原生事件里允许透传的 Web Speech 错误码；其余按 audio-capture 处理
  const WEB_SPEECH_ERRORS = [
    'not-allowed',
    'no-speech',
    'audio-capture',
    'aborted',
    'language-not-supported',
    'service-not-allowed',
    'network',
    'bad-grammar',
    'phrases-not-supported',
  ];
  // 桥错误码（speech.start 失败）→ Web Speech 错误码；表里没有的（E_TIMEOUT、E_BAD_ARGS、E_NO_BRIDGE…）按 audio-capture。
  // E_UNSUPPORTED 只在这台设备不能离线识别该语言时出现；识别器暂时不可用、音频被占用、App 在后台都是可重试的 E_BUSY
  const BRIDGE_ERROR_MAP = {
    E_DENIED: 'not-allowed',
    E_UNSUPPORTED: 'language-not-supported',
    E_BUSY: 'audio-capture',
    E_IO: 'audio-capture',
  };
  const FALLBACK_ERROR = 'audio-capture';
  // 这些错误的说明是原生写给用户看的（怎么开权限、为什么暂时不能用），放进 error 事件的 message，页面会直接显示；
  // 其余（E_TIMEOUT、E_BAD_ARGS、E_NO_BRIDGE…）是排查用的，只记日志，message 留空，页面用自己的文案
  const USER_FACING_CODES = ['E_DENIED', 'E_UNSUPPORTED', 'E_BUSY', 'E_IO'];
  // 与原生 SpeechBridge 的校验上限一致
  const MAX_CONTEXTUAL_STRINGS = 100;
  const MAX_CONTEXTUAL_LENGTH = 200;

  // 设置路径来自 iOS 17/18 的菜单，具体以真机为准（T9 核对）
  const GUIDANCE = {
    'locale-unsupported': '这台 iPhone 不支持英语（美国）语音识别，请改用键盘输入',
    'on-device-unsupported':
      '这台 iPhone 还没有可离线使用的英语识别模型：请在「设置 → 通用 → 键盘」打开「启用听写」，确认听写语言里有 English (US)，联网等模型下载完成后再试',
    denied: '没有语音识别或麦克风权限：请到「设置 → 隐私与安全性 → 语音识别 / 麦克风」里允许本 App 后重试',
    unknown: '本机语音识别暂不可用，请稍后再试或改用键盘输入',
  };

  // ---------------------------------------------------------------------------
  // 小工具
  // ---------------------------------------------------------------------------
  function errorText(err) {
    if (err && typeof err.message === 'string') return err.message;
    return String(err);
  }

  // 桥错误码：bridge-client 给的 err.code；没有时从 "<CODE>: <说明>" 里解析（§8.4 的回复格式）
  function bridgeErrorCode(err) {
    if (err && typeof err.code === 'string' && err.code) return err.code;
    const match = /^([A-Z][A-Z0-9_]*):/.exec(errorText(err));
    return match ? match[1] : '';
  }

  // 给用户看的说明（去掉 "<CODE>: " 前缀）；不适合直接显示的返回空串
  function userMessageOf(err) {
    const code = bridgeErrorCode(err);
    if (USER_FACING_CODES.indexOf(code) === -1) return '';
    const text = errorText(err);
    return (text.indexOf(code + ':') === 0 ? text.slice(code.length + 1) : text).trim();
  }

  function webSpeechErrorOf(bridgeCode) {
    return BRIDGE_ERROR_MAP[bridgeCode] || FALLBACK_ERROR;
  }

  function normalizeErrorCode(code) {
    return WEB_SPEECH_ERRORS.indexOf(code) !== -1 ? code : FALLBACK_ERROR;
  }

  function domError(win, name, message) {
    const Ctor = (win && win.DOMException) || (typeof DOMException === 'function' ? DOMException : null);
    if (typeof Ctor === 'function') return new Ctor(message, name);
    const error = new Error(message);
    error.name = name;
    return error;
  }

  function randomPrefix() {
    return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function langsOf(options) {
    const raw = options && options.langs;
    const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
    const langs = list.map((lang) => String(lang).trim()).filter(Boolean);
    return langs.length ? langs : [DEFAULT_LANG];
  }

  // ---------------------------------------------------------------------------
  // 结果对象（SpeechRecognitionResultList / Result / Alternative 的形状：length、item(i)、[i]、可迭代）
  // ---------------------------------------------------------------------------
  function arrayLikeIterator() {
    return Array.prototype[Symbol.iterator].call(this);
  }

  class SpeechRecognitionAlternative {
    constructor(transcript, confidence) {
      Object.defineProperty(this, 'transcript', { value: transcript, enumerable: true });
      Object.defineProperty(this, 'confidence', { value: confidence, enumerable: true });
      Object.freeze(this);
    }
  }

  class SpeechRecognitionResult {
    constructor(item) {
      this[0] = new SpeechRecognitionAlternative(item.transcript, item.confidence);
      Object.defineProperty(this, 'length', { value: 1 });
      Object.defineProperty(this, 'isFinal', { value: item.isFinal, enumerable: true });
      Object.freeze(this);
    }
    item(index) {
      return this[index >>> 0] || null;
    }
  }
  SpeechRecognitionResult.prototype[Symbol.iterator] = arrayLikeIterator;

  class SpeechRecognitionResultList {
    constructor(items) {
      items.forEach((item, index) => {
        this[index] = new SpeechRecognitionResult(item);
      });
      Object.defineProperty(this, 'length', { value: items.length });
      Object.freeze(this);
    }
    item(index) {
      return this[index >>> 0] || null;
    }
  }
  SpeechRecognitionResultList.prototype[Symbol.iterator] = arrayLikeIterator;

  // 原生结果的一段 → { transcript, confidence, isFinal }；格式不对的丢掉
  function normalizeResult(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const transcript = typeof raw.transcript === 'string' ? raw.transcript : '';
    const confidence = Number(raw.confidence);
    return {
      transcript: transcript,
      confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
      isFinal: !!raw.isFinal,
    };
  }

  // ---------------------------------------------------------------------------
  // 事件与 SpeechRecognitionPhrase 类
  // ---------------------------------------------------------------------------
  function createEventClasses(BaseEvent) {
    class SpeechRecognitionEvent extends BaseEvent {
      #resultIndex;
      #results;
      constructor(type, init) {
        super(type, init);
        const options = init || {};
        this.#resultIndex = options.resultIndex >>> 0;
        this.#results = options.results || new SpeechRecognitionResultList([]);
      }
      get resultIndex() {
        return this.#resultIndex;
      }
      get results() {
        return this.#results;
      }
      get interpretation() {
        return null;
      }
      get emma() {
        return null;
      }
    }

    class SpeechRecognitionErrorEvent extends BaseEvent {
      #error;
      #message;
      constructor(type, init) {
        super(type, init);
        const options = init || {};
        this.#error = String(options.error || '');
        this.#message = options.message ? String(options.message) : '';
      }
      get error() {
        return this.#error;
      }
      get message() {
        return this.#message;
      }
    }

    return { SpeechRecognitionEvent, SpeechRecognitionErrorEvent };
  }

  function createPhraseClass(win) {
    // Chrome 的识别偏置短语；App 里映射到 SFSpeechRecognitionRequest.contextualStrings，boost 只做校验不生效
    return class SpeechRecognitionPhrase {
      #phrase;
      #boost;
      constructor(phrase, boost) {
        if (arguments.length < 1) {
          throw new TypeError("Failed to construct 'SpeechRecognitionPhrase': 1 argument required, but only 0 present.");
        }
        const value = boost === undefined ? 1 : Number(boost);
        if (!Number.isFinite(value) || value < 0 || value > 10) {
          throw domError(win, 'SyntaxError', "Failed to construct 'SpeechRecognitionPhrase': boost must be between 0 and 10.");
        }
        this.#phrase = String(phrase);
        this.#boost = value;
      }
      get phrase() {
        return this.#phrase;
      }
      get boost() {
        return this.#boost;
      }
    };
  }

  // phrases → contextualStrings：去空白、去重，数量和长度按原生上限截断
  function contextualStringsOf(phrases) {
    const seen = new Set();
    const list = [];
    for (const item of phrases) {
      if (!item || typeof item.phrase !== 'string') continue; // 页面可能直接往数组里塞过别的东西
      const text = String(item.phrase).replace(/\s+/g, ' ').trim().slice(0, MAX_CONTEXTUAL_LENGTH);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      list.push(text);
      if (list.length >= MAX_CONTEXTUAL_STRINGS) break;
    }
    return list;
  }

  // ---------------------------------------------------------------------------
  // 识别运行时：会话状态机 + 与原生的往来
  // ---------------------------------------------------------------------------
  // 会话 = 一次 start() 到 end：
  //   phase 'starting'（等原生回复，可能在等权限）→ 'listening' → 'stopping'（stop() 后等原生定稿）
  //   done：已派发 end；aborting：abort() 之后等派发 error:aborted + end
  //   nativeEnded：原生已经没有这个会话（收到 end / error、start 失败或已发过 abort），结束时不必再让原生 abort
  function createRuntime(win, bridge, options, makeEvent, dispatch) {
    const timeouts = Object.assign({}, DEFAULT_TIMEOUTS, options.timeouts || {});
    const idPrefix = options.idPrefix || randomPrefix();
    const logger = options.console || win.console || (typeof console !== 'undefined' ? console : null);
    const sessions = new Map(); // sessionId → session
    let active = null; // 当前占用识别的会话
    let seq = 0;

    function warn(message, detail) {
      if (logger && typeof logger.warn === 'function') {
        if (detail === undefined) logger.warn(LOG_PREFIX + message);
        else logger.warn(LOG_PREFIX + message, errorText(detail));
      }
    }

    function call(op, args, timeoutMs) {
      try {
        return Promise.resolve(bridge.call(op, args, { timeoutMs: timeoutMs }));
      } catch (e) {
        return Promise.reject(e);
      }
    }

    // 只发不等（abort 等）；失败只记日志
    function send(op, args) {
      call(op, args, timeouts.controlMs).catch((err) => warn(op + ' 失败', err));
    }

    function alive(session) {
      return !session.done && !session.aborting;
    }

    function fire(session, type, init) {
      session.fired[type] = true;
      dispatch.call(session.target, makeEvent(type, init));
    }

    function fireOnce(session, type) {
      if (!session.fired[type] && alive(session)) fire(session, type);
    }

    // start、audiostart：原生回复 { started: true } 或任何原生事件先到都会补齐，顺序与到达先后无关
    function announceStarted(session) {
      fireOnce(session, 'start');
      fireOnce(session, 'audiostart');
      if (session.phase === 'starting') session.phase = 'listening';
    }

    function announceSpeech(session) {
      announceStarted(session);
      fireOnce(session, 'soundstart');
      fireOnce(session, 'speechstart');
    }

    function announceSpeechEnd(session) {
      if (!session.fired.speechstart) return;
      fireOnce(session, 'speechend');
      fireOnce(session, 'soundend');
    }

    function announceAudioEnd(session) {
      if (!session.fired.audiostart) return;
      announceSpeechEnd(session);
      fireOnce(session, 'audioend');
    }

    function release(session) {
      sessions.delete(session.id);
      if (active === session) active = null;
    }

    // 结束会话：补齐成对事件 → [error] → 回到空闲 → end。每个会话只执行一次
    function finish(session, errorInfo) {
      if (session.done) return;
      session.done = true;
      clearTimeout(session.stopTimer);
      release(session);
      if (!session.nativeEnded) {
        session.nativeEnded = true;
        send('speech.abort', { sessionId: session.id });
      }
      if (session.fired.audiostart && !session.fired.audioend) {
        if (session.fired.speechstart && !session.fired.speechend) {
          fire(session, 'speechend');
          fire(session, 'soundend');
        }
        fire(session, 'audioend');
      }
      if (errorInfo) fire(session, 'error', errorInfo);
      session.owner.session = null; // 先回到空闲：onend 里可以再 start()
      fire(session, 'end');
    }

    function open(target, owner) {
      if (active) abort(active); // 同一时刻只允许一个识别（Chrome 也会中止前一个）
      const session = {
        id: idPrefix + '-' + ++seq,
        target: target,
        owner: owner,
        config: {
          lang: owner.lang.trim() || DEFAULT_LANG,
          continuous: owner.continuous,
          interimResults: owner.interimResults,
          contextualStrings: contextualStringsOf(owner.phrases),
        },
        phase: 'starting',
        fired: Object.create(null),
        results: [], // 原生的各段结果（含中间结果），下标即段号
        finals: [], // interimResults=false 时派发的最终结果列表（只追加）
        nativeEnded: false,
        aborting: false,
        done: false,
        stopTimer: null,
      };
      owner.session = session;
      sessions.set(session.id, session);
      active = session;

      const args = {
        sessionId: session.id,
        lang: session.config.lang,
        continuous: session.config.continuous,
        interimResults: session.config.interimResults,
      };
      if (session.config.contextualStrings.length) args.contextualStrings = session.config.contextualStrings;
      call('speech.start', args, timeouts.permissionMs).then(
        (reply) => {
          if (!alive(session)) return;
          if (reply && reply.started === false) {
            // 原生在等权限期间收到了 stop / abort，没有真正开始
            session.nativeEnded = true;
            finish(session, null);
            return;
          }
          announceStarted(session);
        },
        (err) => {
          if (!alive(session)) return;
          const code = bridgeErrorCode(err);
          // 只有超时时原生可能还在启动，其余失败原生都没有这个会话
          if (code !== 'E_TIMEOUT') session.nativeEnded = true;
          warn('speech.start 失败', err);
          finish(session, { error: webSpeechErrorOf(code), message: userMessageOf(err) });
        }
      );
      return session;
    }

    function stop(session) {
      if (!alive(session) || session.phase === 'stopping') return;
      session.phase = 'stopping';
      call('speech.stop', { sessionId: session.id }, timeouts.controlMs).catch((err) => {
        if (!alive(session)) return;
        warn('speech.stop 失败，按结束处理', err);
        finish(session, null);
      });
      session.stopTimer = setTimeout(() => {
        if (!alive(session)) return;
        warn('原生在 stop 之后 ' + timeouts.stopMs + ' ms 内没有结束，按结束处理');
        finish(session, null);
      }, timeouts.stopMs);
    }

    // abort：立即让原生丢弃，异步派发 error:aborted 和 end（与 Chrome 一样不同步触发事件）
    function abort(session) {
      if (!alive(session)) return;
      session.aborting = true;
      clearTimeout(session.stopTimer);
      release(session);
      session.nativeEnded = true;
      send('speech.abort', { sessionId: session.id });
      setTimeout(() => finish(session, { error: 'aborted', message: '' }), 0);
    }

    function applyResults(session, payload) {
      const items = (Array.isArray(payload.results) ? payload.results : []).map(normalizeResult).filter(Boolean);
      if (!items.length) return;
      let from = Number.isInteger(payload.resultIndex) && payload.resultIndex >= 0 ? payload.resultIndex : 0;
      if (from > session.results.length) from = session.results.length;

      let changedFrom = -1;
      const newlyFinal = [];
      items.forEach((item, offset) => {
        const index = from + offset;
        const previous = session.results[index];
        if (previous && previous.isFinal) return; // 定稿的段不再改
        session.results[index] = item;
        if (changedFrom < 0) changedFrom = index;
        if (item.isFinal) newlyFinal.push(item);
      });
      if (changedFrom < 0) return;

      if (items.some((item) => item.transcript.trim())) announceSpeech(session);
      else announceStarted(session);
      if (!alive(session)) return;

      if (session.config.interimResults) {
        fire(session, 'result', {
          resultIndex: changedFrom,
          results: new SpeechRecognitionResultList(session.results),
        });
      } else if (newlyFinal.length) {
        const firstNew = session.finals.length;
        session.finals.push.apply(session.finals, newlyFinal);
        fire(session, 'result', {
          resultIndex: firstNew,
          results: new SpeechRecognitionResultList(session.finals),
        });
      }
      // 非连续模式：一个最终结果就是这次识别的全部，随即结束（原生随后的 audioend / end 会被忽略）
      if (!session.config.continuous && newlyFinal.length && alive(session)) finish(session, null);
    }

    function onNativeEvent(payload) {
      if (!payload || typeof payload.sessionId !== 'string') return;
      const session = sessions.get(payload.sessionId);
      if (!session || !alive(session)) return; // 已结束或别的页面的会话
      switch (payload.type) {
        case 'start':
        case 'audiostart':
          announceStarted(session);
          break;
        case 'speechstart':
          announceSpeech(session);
          break;
        case 'speechend':
          announceSpeechEnd(session);
          break;
        case 'audioend':
          announceAudioEnd(session);
          break;
        case 'result':
          applyResults(session, payload);
          break;
        case 'error':
          session.nativeEnded = true;
          finish(session, {
            error: normalizeErrorCode(payload.error),
            message: typeof payload.message === 'string' ? payload.message : '',
          });
          break;
        case 'end':
          session.nativeEnded = true;
          finish(session, null);
          break;
        default:
          break;
      }
    }

    function available(options) {
      const langs = langsOf(options);
      return Promise.all(langs.map((lang) => call('speech.availability', { lang: lang }, timeouts.availabilityMs))).then(
        (list) => (list.every((reply) => reply && reply.status === 'available') ? 'available' : 'unavailable'),
        (err) => {
          warn('查询本机语音识别状态失败，按不可用处理', err);
          return 'unavailable';
        }
      );
    }

    // Chrome 的 install() 是下载语言包；App 里没有可下载的东西：可用就（必要时先请求权限）返回 true，否则给出设置指引
    function install(options) {
      const langs = langsOf(options);
      return Promise.all(
        langs.map((lang) => call('speech.availability', { lang: lang, requestPermission: true }, timeouts.permissionMs))
      ).then(
        (list) => {
          const missing = list.find((reply) => !reply || reply.status !== 'available');
          if (missing) throw new Error(GUIDANCE[(missing && missing.reason) || 'unknown'] || GUIDANCE.unknown);
          if (list.some((reply) => reply.authorized === false)) throw new Error(GUIDANCE.denied);
          return true;
        },
        (err) => {
          warn('install 查询本机语音识别状态失败', err);
          throw new Error(GUIDANCE.unknown + '（' + errorText(err) + '）');
        }
      );
    }

    const unsubscribe = bridge.on(CHANNEL, onNativeEvent);
    // 页面卸载（刷新、恢复快照后 reload）时让原生停掉麦克风
    const onPageHide = () => {
      if (active) abort(active);
    };
    if (typeof win.addEventListener === 'function') win.addEventListener('pagehide', onPageHide);

    function dispose() {
      if (active) abort(active);
      if (typeof unsubscribe === 'function') unsubscribe();
      if (typeof win.removeEventListener === 'function') win.removeEventListener('pagehide', onPageHide);
    }

    return { open, stop, abort, onNativeEvent, available, install, dispose, timeouts };
  }

  // ---------------------------------------------------------------------------
  // SpeechRecognition 类
  // ---------------------------------------------------------------------------
  function createRecognitionClass(win, runtime, EventTargetBase, Phrase) {
    const internals = new WeakMap();

    function own(target) {
      const state = internals.get(target);
      if (!state) throw new TypeError('Illegal invocation');
      return state;
    }

    class SpeechRecognition extends EventTargetBase {
      constructor() {
        super();
        const state = {
          lang: '',
          continuous: false,
          interimResults: false,
          maxAlternatives: 1,
          processLocally: false,
          quality: 'command',
          phrases: [],
          handlers: Object.create(null), // on<事件> 的当前处理函数
          handlerListening: Object.create(null), // 已为该事件注册过内部监听
          session: null,
        };
        internals.set(this, state);
      }

      get lang() {
        return own(this).lang;
      }
      set lang(value) {
        own(this).lang = String(value);
      }
      get continuous() {
        return own(this).continuous;
      }
      set continuous(value) {
        own(this).continuous = !!value;
      }
      get interimResults() {
        return own(this).interimResults;
      }
      set interimResults(value) {
        own(this).interimResults = !!value;
      }
      get maxAlternatives() {
        return own(this).maxAlternatives;
      }
      // 原生只给一个候选，存下来但结果里总是 1 个 alternative
      set maxAlternatives(value) {
        own(this).maxAlternatives = Number(value) >>> 0;
      }
      get processLocally() {
        return own(this).processLocally;
      }
      set processLocally(value) {
        own(this).processLocally = !!value;
      }
      get quality() {
        return own(this).quality;
      }
      // WebIDL 枚举属性：非法值忽略，不抛错
      set quality(value) {
        if (QUALITIES.indexOf(value) !== -1) own(this).quality = value;
      }
      get phrases() {
        return own(this).phrases;
      }
      set phrases(value) {
        if (value == null || typeof value[Symbol.iterator] !== 'function') {
          throw new TypeError("Failed to set the 'phrases' property on 'SpeechRecognition': The provided value cannot be converted to a sequence.");
        }
        const list = Array.from(value);
        if (list.some((item) => !(item instanceof Phrase))) {
          throw new TypeError("Failed to set the 'phrases' property on 'SpeechRecognition': Failed to convert value to 'SpeechRecognitionPhrase'.");
        }
        own(this).phrases = list;
      }

      // Chrome 新版支持 start(MediaStreamTrack)；App 用原生麦克风（采集方案 S1），传了也忽略
      start() {
        const state = own(this);
        if (state.session) {
          throw domError(win, 'InvalidStateError', "Failed to execute 'start' on 'SpeechRecognition': recognition has already started.");
        }
        runtime.open(this, state);
      }

      stop() {
        const session = own(this).session;
        if (session) runtime.stop(session);
      }

      abort() {
        const session = own(this).session;
        if (session) runtime.abort(session);
      }

      static available(options) {
        return runtime.available(options);
      }

      static install(options) {
        return runtime.install(options);
      }
    }

    for (const type of EVENT_TYPES) {
      Object.defineProperty(SpeechRecognition.prototype, 'on' + type, {
        configurable: true,
        enumerable: true,
        get() {
          return own(this).handlers[type] || null;
        },
        // 与浏览器的事件处理属性一致：第一次设成函数时注册监听，之后只换函数，调用顺序按第一次设置的位置
        set(handler) {
          const state = own(this);
          state.handlers[type] = typeof handler === 'function' ? handler : null;
          if (!state.handlers[type] || state.handlerListening[type]) return;
          state.handlerListening[type] = true;
          this.addEventListener(type, (event) => {
            const current = state.handlers[type];
            if (current) current.call(this, event);
          });
        },
      });
    }
    Object.defineProperty(SpeechRecognition.prototype, Symbol.toStringTag, {
      value: 'SpeechRecognition',
      configurable: true,
    });
    return SpeechRecognition;
  }

  // ---------------------------------------------------------------------------
  // 安装
  // ---------------------------------------------------------------------------
  /**
   * 在 win 上安装 SpeechRecognition / webkitSpeechRecognition（含 available()、install()）、SpeechRecognitionPhrase
   * 和事件类。重复调用返回第一次的结果。
   * @param {Window} win
   * @param {{
   *   bridge: { call(op, args, opts): Promise, on(channel, handler): (Function|void) },
   *   timeouts?: { availabilityMs?, permissionMs?, stopMs?, controlMs? },   // 测试用
   *   idPrefix?: string,                                                     // 测试用：固定 sessionId 前缀
   *   console?: { warn: Function }
   * }} options
   * @returns {{ SpeechRecognition, SpeechRecognitionPhrase, SpeechRecognitionEvent, SpeechRecognitionErrorEvent, uninstall(): void }}
   */
  function install(win, options) {
    const opts = options || {};
    const bridge = opts.bridge;
    if (!win) throw new TypeError('speechPolyfill.install 需要 window');
    if (!bridge || typeof bridge.call !== 'function' || typeof bridge.on !== 'function') {
      throw new TypeError('speechPolyfill.install 需要 bridge（含 call、on，见设计 §8.3）');
    }
    if (win[INSTALLED_KEY]) return win[INSTALLED_KEY];

    const EventTargetBase = win.EventTarget || (typeof EventTarget === 'function' ? EventTarget : null);
    const BaseEvent = win.Event || (typeof Event === 'function' ? Event : null);
    if (!EventTargetBase || !BaseEvent) throw new TypeError('speechPolyfill.install 需要 EventTarget 和 Event');

    const eventClasses = createEventClasses(BaseEvent);
    // error → SpeechRecognitionErrorEvent，result / nomatch → SpeechRecognitionEvent，其余是普通 Event
    function makeEvent(type, init) {
      if (type === 'error') return new eventClasses.SpeechRecognitionErrorEvent(type, init);
      if (type === 'result' || type === 'nomatch') return new eventClasses.SpeechRecognitionEvent(type, init);
      return new BaseEvent(type);
    }
    const runtime = createRuntime(win, bridge, opts, makeEvent, EventTargetBase.prototype.dispatchEvent);
    const Phrase = createPhraseClass(win);
    const Recognition = createRecognitionClass(win, runtime, EventTargetBase, Phrase);

    const globals = {
      SpeechRecognition: Recognition,
      webkitSpeechRecognition: Recognition,
      SpeechRecognitionPhrase: Phrase,
      SpeechRecognitionEvent: eventClasses.SpeechRecognitionEvent,
      webkitSpeechRecognitionEvent: eventClasses.SpeechRecognitionEvent,
      SpeechRecognitionErrorEvent: eventClasses.SpeechRecognitionErrorEvent,
      webkitSpeechRecognitionError: eventClasses.SpeechRecognitionErrorEvent,
    };
    const previous = {};
    for (const name of Object.keys(globals)) {
      previous[name] = Object.getOwnPropertyDescriptor(win, name);
      // 与 WebIDL 接口对象的属性特性一致：可写、可配置、不可枚举
      Object.defineProperty(win, name, { value: globals[name], writable: true, configurable: true, enumerable: false });
    }

    const handle = {
      SpeechRecognition: Recognition,
      SpeechRecognitionPhrase: Phrase,
      SpeechRecognitionEvent: eventClasses.SpeechRecognitionEvent,
      SpeechRecognitionErrorEvent: eventClasses.SpeechRecognitionErrorEvent,
      timeouts: Object.assign({}, runtime.timeouts),
      // 测试用：停掉进行中的识别、取消订阅、恢复原来的全局属性
      uninstall() {
        runtime.dispose();
        for (const name of Object.keys(globals)) {
          if (previous[name]) Object.defineProperty(win, name, previous[name]);
          else delete win[name];
        }
        delete win[INSTALLED_KEY];
      },
    };
    Object.defineProperty(win, INSTALLED_KEY, { value: handle, configurable: true, enumerable: false });
    return handle;
  }

  // 注入到 App 页面时自动安装：必须有原生桥通道和 boot 建好的 __NCE_APP__.bridge（原生事件只推给它）
  function autoInstall(win) {
    if (!win || !win.document) return null;
    const handler = win.webkit && win.webkit.messageHandlers && win.webkit.messageHandlers.nce;
    if (!handler) return null; // 不在 App 里：不动浏览器自带的识别
    const app = win.__NCE_APP__;
    const bridge = app && app.bridge;
    const logger = win.console;
    if (!bridge || typeof bridge.call !== 'function' || typeof bridge.on !== 'function') {
      if (logger) logger.warn(LOG_PREFIX + '没有 window.__NCE_APP__.bridge（App 运行时没有启动），不安装离线语音识别');
      return null;
    }
    try {
      return install(win, { bridge: bridge });
    } catch (e) {
      if (logger) logger.error(LOG_PREFIX + '安装离线语音识别失败：' + errorText(e));
      return null;
    }
  }

  return {
    install: install,
    autoInstall: autoInstall,
    // 测试和 T8 信息页可用的常量
    DEFAULT_LANG: DEFAULT_LANG,
    BRIDGE_ERROR_MAP: Object.freeze(Object.assign({}, BRIDGE_ERROR_MAP)),
    GUIDANCE: Object.freeze(Object.assign({}, GUIDANCE)),
  };
});
