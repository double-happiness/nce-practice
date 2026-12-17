'use strict';
// now-playing.js —— App 里课文原声的锁屏 / 控制中心播放控件，以及来电打断后恢复、拔耳机暂停
// （设计 docs/design/ios-standalone-app-20261216.md §2.3 L7、§8.4）
//
// 后台不断音本身不需要这个文件：Info.plist 的 UIBackgroundModes: audio 加上 WebKit 自己的播放会话已经够用（模拟器实测）。
// WebKit 也会自动登记系统播放信息，但标题只有「英语学习库」，句子片段会抢走控件，锁屏上的操作也不会反映到页面按钮。
//
// 为什么用 navigator.mediaSession 而不用原生 MPNowPlayingInfoCenter：WebKit 播放时一定会在 GPU 进程里替本 App 登记一份播放信息，
// App 进程再登记一份就是两家抢同一个控件。mediaSession 改的正是 WebKit 那一份。
//
// 分工：
//   页面（public/app.js）  播放逻辑不变；NCE.lessonPlayback() 给出课文信息，#officialAudio 收到 nce:sync-ui 时刷新按钮文字
//   本文件                 包一层 HTMLMediaElement.prototype.play，认出谁是课文原声、谁是句子片段，登记元数据和控件动作
//   原生 AudioEventsBridge 经 channel 'audio' 推 { type: 'interruption-began' | 'interruption-ended' | 'output-lost', shouldResume? }
//
// 另外给原生一个查询：window.__NCE_APP__.makingSound()，页面此刻有没有在出声（<audio>、new Audio()、TTS）。
// 语音识别结束后停用音频会话之前要问它（BridgeRouter.queryPagePlayback）。
//
// 打断和拔耳机 WebKit 自己也会处理（模拟器上无法触发、没有验证过），这里再兜一层底：动作都是幂等的，WebKit 先做了就什么也不发生。
//
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.nowPlaying 并自动安装；Node 里 module.exports（scripts/test-app-now-playing.js）。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
    return;
  }
  (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).nowPlaying = api;
  api.autoInstall(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const LOG_PREFIX = '[now-playing] ';
  const CHANNEL = 'audio';
  const SYNC_EVENT = 'nce:sync-ui';
  const LESSON_AUDIO_ID = 'officialAudio';
  const PLAY_BUTTON_ID = 'officialPlayBtn';
  const PREV_BUTTON_ID = 'prevLessonBtn';
  const NEXT_BUTTON_ID = 'nextLessonBtn';
  // WebKit 登记快退、快进命令时固定写 15 秒（系统据此画按钮上的数字），跳转的秒数要和它一致
  const SKIP_SECONDS = 15;
  // 暂停和「打断开始」谁先到不一定，间隔在这个范围内才算是被打断停下的
  const INTERRUPTION_WINDOW_MS = 1000;
  // 换课后等新播放器出现的上限
  const NAVIGATE_TIMEOUT_MS = 15000;
  const ARTWORK = [{ src: '/icon.svg', sizes: '512x512', type: 'image/svg+xml' }]; // App 图标就是由它生成的
  const ACTIONS = ['play', 'pause', 'seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack'];

  function errorText(e) {
    return e && e.message ? e.message : String(e);
  }

  function describeLesson(passage) {
    const p = passage || {};
    const where = [];
    if (p.book != null) where.push('第 ' + p.book + ' 册');
    if (p.lesson != null) where.push('第 ' + p.lesson + ' 课');
    return {
      title: p.title || '课文原声',
      artist: where.length ? '新概念英语 ' + where.join(' · ') : '新概念英语',
      album: '英语学习库',
    };
  }

  function install(win, options) {
    const bridge = (options && options.bridge) || null;
    const now = (options && options.now) || Date.now;
    const doc = win.document;
    const session = win.navigator.mediaSession;
    const console = win.console;
    const proto = win.HTMLMediaElement.prototype;
    const originalPlay = proto.play;
    const tracked = new WeakSet(); // 已挂监听的媒体元素
    const segments = new WeakSet(); // 句子片段：放完即弃
    const started = new Set(); // 开始播放后还没停下的媒体元素，课文以外的也算

    // 当前占着锁屏控件的课文原声：{ audio, inPage }。inPage：「原声课文」页的 #officialAudio；否则是「朗读全文」的游离播放器
    let current = null;
    let observer = null;
    let navigation = null; // 锁屏上点了上一课 / 下一课，等新播放器出现：{ previous, timer }
    let interruption = null; // { audio, at, stopped }；stopped：确认是被打断停下的
    let lastStop = null; // 课文最近一次停下：{ audio, at }
    let lastUserActionAt = -Infinity; // 页面点按或锁屏控件操作

    function warn(message) {
      console.warn(LOG_PREFIX + message); // boot 会转给原生日志
    }

    function playback() {
      const nce = win.NCE;
      return (nce && typeof nce.lessonPlayback === 'function' && nce.lessonPlayback()) || {};
    }

    function isLessonAudio(el) {
      return el.id === LESSON_AUDIO_ID || el === playback().fullAudio;
    }

    function userActedJustNow() {
      return now() - lastUserActionAt < INTERRUPTION_WINDOW_MS;
    }

    // ---------- 控件归谁 ----------
    function setAction(name, handler) {
      try {
        session.setActionHandler(name, handler);
      } catch (e) {
        warn('系统不支持控件动作 ' + name + '：' + errorText(e));
      }
    }

    function adopt(el) {
      if (current && current.audio !== el) {
        const old = clear();
        if (!old.inPage) discard(old.audio);
      }
      const inPage = el.id === LESSON_AUDIO_ID;
      const info = describeLesson(playback().passage);
      session.metadata = new win.MediaMetadata({
        title: info.title,
        artist: info.artist,
        album: info.album,
        artwork: ARTWORK,
      });
      if (current) return; // 同一课重新开始放，动作已经登记过
      current = { audio: el, inPage: inPage };
      setAction('play', byUser(resume));
      setAction('pause', byUser(pause));
      setAction('seekbackward', byUser(function () { seekTo(el.currentTime - SKIP_SECONDS); }));
      setAction('seekforward', byUser(function () { seekTo(el.currentTime + SKIP_SECONDS); }));
      setAction('seekto', byUser(function (details) { seekTo(details && details.seekTime); }));
      if (inPage) {
        setAction('previoustrack', navigateWith(PREV_BUTTON_ID));
        setAction('nexttrack', navigateWith(NEXT_BUTTON_ID));
        watchPage();
      }
    }

    function clear() {
      const old = current;
      current = null;
      interruption = null;
      if (observer && !navigation) stopWatching();
      session.metadata = null;
      ACTIONS.forEach(function (name) { setAction(name, null); });
      return old;
    }

    // 播放器被页面丢掉之后卸掉它，锁屏上不能再把它放出来。只去掉 src 不够：WebKit 仍可能选中这个空播放器来显示
    // （进度 0、没有时长，还会盖过正在放的课文，模拟器实测）；静音的元素不参与选择
    function discard(el) {
      el.muted = true;
      el.removeAttribute('src');
      el.load();
    }

    // ---------- 控件动作 ----------
    function byUser(fn) {
      return function (details) {
        lastUserActionAt = now();
        interruption = null; // 用户自己操作过，打断结束后不再自动恢复
        fn(details);
      };
    }

    // 「原声课文」页走页面自己的播放按钮：停掉其他朗读、放完重播、加载失败重试和提示都和手点一样
    function resume() {
      if (!current || !current.audio.paused) return;
      const button = current.inPage && doc.getElementById(PLAY_BUTTON_ID);
      if (button) {
        button.click();
        return;
      }
      current.audio.play().catch(function (e) { warn('继续播放失败：' + errorText(e)); });
    }

    function pause() {
      if (current) current.audio.pause();
    }

    function seekTo(seconds) {
      if (!current || !Number.isFinite(seconds)) return;
      const audio = current.audio;
      const end = Number.isFinite(audio.duration) ? audio.duration : seconds;
      audio.currentTime = Math.min(Math.max(0, seconds), end);
    }

    // 上一课 / 下一课：点页面上的翻页按钮，新课渲染出来后接着播放。已经是第一课 / 最后一课时不登记，控件上就没有这个按钮
    function navigateWith(buttonId) {
      const button = doc.getElementById(buttonId);
      if (!button || button.disabled) return null;
      return byUser(function () {
        const target = doc.getElementById(buttonId);
        if (!target || target.disabled) return;
        finishNavigation();
        navigation = {
          previous: doc.getElementById(LESSON_AUDIO_ID),
          timer: win.setTimeout(function () {
            warn('换课后没有等到新的播放器');
            finishNavigation();
            if (!current) stopWatching();
          }, NAVIGATE_TIMEOUT_MS),
        };
        target.click();
      });
    }

    function finishNavigation() {
      if (navigation) win.clearTimeout(navigation.timer);
      navigation = null;
    }

    // ---------- 页面变化：切课、切子页会换掉 #officialAudio ----------
    function watchPage() {
      if (observer) return;
      observer = new win.MutationObserver(onPageChange);
      observer.observe(doc.getElementById('lessonDetail') || doc.body, { childList: true, subtree: true });
    }

    function stopWatching() {
      if (observer) observer.disconnect();
      observer = null;
    }

    function onPageChange() {
      if (current && current.inPage && !current.audio.isConnected) discard(clear().audio);
      if (!navigation) return;
      const audio = doc.getElementById(LESSON_AUDIO_ID);
      if (!audio || audio === navigation.previous) return;
      finishNavigation();
      const button = doc.getElementById(PLAY_BUTTON_ID);
      if (button) button.click();
    }

    // ---------- 播放事件 ----------
    function track(el) {
      if (tracked.has(el)) return;
      tracked.add(el);
      el.addEventListener('play', function () {
        started.add(el); // 打断后由 WebKit 恢复的不经过 play()
        onPlay(el);
      });
      el.addEventListener('pause', function () { onPause(el); });
      el.addEventListener('ended', function () { onEnded(el); });
      // 停下就放手，不然放过的每个 new Audio() 都会一直留在内存里
      ['pause', 'emptied', 'error'].forEach(function (type) {
        el.addEventListener(type, function () {
          if (el.paused || el.error) started.delete(el);
        });
      });
    }

    // 以元素此刻的状态为准：事件是异步的，started 只用来找到那些不在文档里的 new Audio()。
    // 还在缓冲的也算，它马上就要出声
    function isSounding(el) {
      const hasSource = el.networkState !== 0; // 0 = NETWORK_EMPTY，src 被卸掉
      return !el.paused && !el.ended && !el.muted && !el.error && hasSource;
    }

    function makingSound() {
      const tts = win.speechSynthesis;
      return Array.from(started).some(isSounding) || !!(tts && (tts.speaking || tts.pending));
    }

    function syncPage(el) {
      if (el.id === LESSON_AUDIO_ID) el.dispatchEvent(new win.Event(SYNC_EVENT));
    }

    function onPlay(el) {
      if (!isLessonAudio(el)) return;
      interruption = null; // 已经恢复（WebKit 自己恢复的，或用户点的）
      if (!current || current.audio !== el) adopt(el);
      syncPage(el);
    }

    function onPause(el) {
      if (segments.has(el)) {
        discard(el);
        return;
      }
      if (!current || current.audio !== el) return;
      if (el.ended) { // 自己放完的，不算被打断：否则恰好这时来电，通话结束后会从头重播
        interruption = null;
        return;
      }
      lastStop = { audio: el, at: now() };
      if (interruption && interruption.audio === el && !interruption.stopped) {
        if (!userActedJustNow() && now() - interruption.at < INTERRUPTION_WINDOW_MS) interruption.stopped = true;
        else interruption = null;
      }
      syncPage(el);
      // 「朗读全文」被页面停掉：页面不再持有它，锁屏上也不该还能接着放
      if (!current.inPage && playback().fullAudio !== el) discard(clear().audio);
    }

    function onEnded(el) {
      if (!current || current.audio !== el) return;
      syncPage(el);
      // 「原声课文」放完后控件停在末尾，再点播放就从头重播，和页面按钮一致；「朗读全文」放完页面按钮已复位，控件随之撤掉
      if (!current.inPage) discard(clear().audio);
    }

    // ---------- 打断与拔耳机（原生事件） ----------
    function onNativeEvent(event) {
      const type = event && event.type;
      const audio = current && current.audio;
      if (type === 'interruption-began') {
        interruption = null;
        if (!audio) return;
        const stoppedByIt =
          audio.paused && lastStop && lastStop.audio === audio &&
          now() - lastStop.at < INTERRUPTION_WINDOW_MS && !userActedJustNow();
        if (!audio.paused || stoppedByIt) interruption = { audio: audio, at: now(), stopped: audio.paused };
      } else if (type === 'interruption-ended') {
        const was = interruption;
        interruption = null;
        // 没停下来过就不用恢复；不能恢复时停在原处，控件和页面显示的都是暂停
        if (event.shouldResume === true && was && was.stopped && was.audio === audio) resume();
      } else if (type === 'output-lost') {
        interruption = null; // 拔了耳机之后即使打断结束也不外放
        if (audio && !audio.paused) audio.pause();
      }
    }

    // ---------- 安装 ----------
    proto.play = function () {
      track(this);
      started.add(this);
      if (isLessonAudio(this)) adopt(this); // 先登记再播放，控件一出现就是课文名
      else if (this === playback().segmentAudio) segments.add(this);
      return originalPlay.apply(this, arguments);
    };
    function noteUserAction(event) {
      if (event.isTrusted) lastUserActionAt = now(); // 本文件用 click() 点页面按钮时不算
    }
    // <audio controls>（录音回放）点系统按钮播放时不经过上面的 play()；媒体事件不冒泡，但捕获阶段能收到
    function onDocumentPlay(event) {
      track(event.target);
      started.add(event.target);
    }
    function onVisible() {
      if (!doc.hidden && current) syncPage(current.audio);
    }
    doc.addEventListener('click', noteUserAction, true);
    doc.addEventListener('play', onDocumentPlay, true);
    doc.addEventListener('visibilitychange', onVisible);
    const off = bridge ? bridge.on(CHANNEL, onNativeEvent) : function () {};

    return {
      makingSound: makingSound,
      // 测试用：恢复原来的 play、取消监听
      uninstall: function () {
        off();
        proto.play = originalPlay;
        doc.removeEventListener('click', noteUserAction, true);
        doc.removeEventListener('play', onDocumentPlay, true);
        doc.removeEventListener('visibilitychange', onVisible);
        finishNavigation();
        clear();
      },
    };
  }

  // 注入到 App 页面时自动安装：要有原生桥，以及 WebKit 的 Media Session
  function autoInstall(win) {
    const handler = win && win.webkit && win.webkit.messageHandlers && win.webkit.messageHandlers.nce;
    if (!handler || !win.document) return null;
    const bridge = win.__NCE_APP__ && win.__NCE_APP__.bridge;
    const supported =
      win.HTMLMediaElement && win.MediaMetadata && win.MutationObserver && win.navigator && win.navigator.mediaSession;
    if (!bridge || !supported) {
      if (win.console) win.console.warn(LOG_PREFIX + '没有 App 运行时或 Media Session，锁屏控件只用系统默认的');
      return null;
    }
    try {
      const handle = install(win, { bridge: bridge });
      win.__NCE_APP__.makingSound = handle.makingSound;
      return handle;
    } catch (e) {
      win.console.error(LOG_PREFIX + '安装失败：' + errorText(e));
      return null;
    }
  }

  return { install: install, autoInstall: autoInstall, describeLesson: describeLesson, SKIP_SECONDS: SKIP_SECONDS };
});
