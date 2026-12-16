'use strict';
// 本机离线语音识别 NCE.localAsr：封装 Chrome 的 on-device Web Speech API（特性检测 + 语言包安装 + 状态缓存）。
//
// 浏览器 API（Chrome 桌面版；Safari / Firefox / Android 没有，supported=false，调用方保持原有行为）：
//   SpeechRecognition.available({ langs, processLocally: true, quality }) → 'available' | 'downloadable' | 'downloading' | 'unavailable'
//   SpeechRecognition.install({ langs, quality }) → Promise<boolean>   需要下载时必须在用户点击回调里调用，否则 NotAllowedError
//   recognition.processLocally = true                                   强制本机识别，不走云端
// 实测与文档要点（2026-12，Chrome 159 / macOS）：
// - 只有 quality 'command'（短句、单人）可下载；'dictation'、'conversation' 为 unavailable。
//   适合跟读、开口说这类短句；两分钟连续口语的转写质量可能不够，调用方应标注「离线识别，仅供参考」。
// - 防指纹：本站点调用 install() 之前，available() 可能一直返回 'downloadable'，即使浏览器已装过语言包，
//   所以「启用离线识别」按钮总是调用 install()，已装时会很快返回 true。语言包约 60MB，各站点共用一份。
// - 未安装就设 processLocally=true 再 start()，实测立即报 error 'language-not-supported'（MDN 写的是
//   'service-not-allowed'），且之后不触发 end 事件：调用方要在 onerror 里自行收尾，不能等 onend。
//
// 用法：
//   NCE.localAsr.supported                     浏览器是否提供这套 API
//   NCE.localAsr.status(lang)                  同步读缓存状态：上面四种之一，或 'unknown' / 'unsupported'
//   NCE.localAsr.refresh(lang)                 重新查询，返回 Promise<status>
//   NCE.localAsr.isReady(lang)                 本机识别已可用（status === 'available'）
//   NCE.localAsr.canRecognize(lang)            现在能不能识别：在线 → 有识别 API 即可；离线 → 需本机包可用
//   NCE.localAsr.applyTo(rec, lang)            本机包可用时给识别实例设 processLocally=true，返回是否设置成功
//   NCE.localAsr.isLocalUnavailableError(code) 是否为「本机包不可用」类错误码
//   NCE.localAsr.install(lang)                 安装语言包并等到可用，返回 Promise<true>；失败时 reject 带中文 message
//   NCE.localAsr.handleInstallClick(btn, opts) 现成的按钮点击处理：禁用按钮、显示进度、成功/失败提示
//   NCE.localAsr.onChange(fn)                  状态变化回调 fn(lang, status)
//
// iPhone 独立 App（运行时注入 window.__NCE_APP__）：SpeechRecognition 由 ios/runtime/speech-polyfill.js 提供，识别始终由原生
// 在本机完成，和联网与否无关；没有云端可退，也没有语言包可下载，状态只有 available / unavailable / unknown。
(function () {
  var NCE = window.NCE;
  if (!NCE) return;

  var SR = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  var IN_APP = !!window.__NCE_APP__;
  var DEFAULT_LANG = 'en-US';
  var QUALITY = 'command';
  var POLL_MS = 2000;
  var POLL_TIMEOUT_MS = 10 * 60 * 1000; // 60MB 慢网下载留足时间

  var supported = !!(SR && typeof SR.available === 'function' && typeof SR.install === 'function');
  var statusCache = {}; // lang → status
  var listeners = [];
  var installing = {}; // lang → Promise，避免重复点击发起多次安装

  function langOf(lang) {
    return lang || DEFAULT_LANG;
  }

  function setStatus(lang, status) {
    if (statusCache[lang] === status) return;
    statusCache[lang] = status;
    listeners.forEach(function (fn) {
      try { fn(lang, status); } catch (e) { console.error('[localAsr] onChange 回调出错', e); }
    });
  }

  function refresh(lang) {
    lang = langOf(lang);
    if (!supported) {
      setStatus(lang, 'unsupported');
      return Promise.resolve('unsupported');
    }
    return Promise.resolve()
      .then(function () {
        return SR.available({ langs: [lang], processLocally: true, quality: QUALITY });
      })
      .then(
        function (s) {
          setStatus(lang, s);
          return s;
        },
        function (err) {
          console.warn('[localAsr] available() 查询失败，按不可用处理', err);
          setStatus(lang, 'unavailable');
          return 'unavailable';
        }
      );
  }

  function status(lang) {
    lang = langOf(lang);
    if (!supported) return 'unsupported';
    return statusCache[lang] || 'unknown';
  }

  function isReady(lang) {
    return status(lang) === 'available';
  }

  function canRecognize(lang) {
    if (!SR) return false;
    if (IN_APP) return supported && status(lang) !== 'unavailable'; // 还没查回来也先试，真不行时识别会报错
    if (navigator.onLine) return true;
    return isReady(lang);
  }

  function applyTo(rec, lang) {
    if (!rec || !(IN_APP ? supported : isReady(lang))) return false;
    try {
      rec.processLocally = true;
      return rec.processLocally === true;
    } catch (e) {
      console.warn('[localAsr] 设置 processLocally 失败', e);
      return false;
    }
  }

  function isLocalUnavailableError(code) {
    return code === 'language-not-supported' || code === 'service-not-allowed';
  }

  function installErrorMessage(err) {
    var name = err && err.name;
    if (name === 'NotAllowedError') {
      return '浏览器拒绝了下载：需要在点击按钮时触发，或站点权限策略不允许，请再点一次按钮重试';
    }
    if (!navigator.onLine) return '下载离线识别语言包需要联网，请联网后再试';
    return (err && err.message) || '离线识别语言包安装失败';
  }

  // 轮询 available() 直到 'available'；'unavailable' 或超时则失败
  function waitUntilAvailable(lang) {
    var started = Date.now();
    return new Promise(function (resolve, reject) {
      function tick() {
        refresh(lang).then(function (s) {
          if (s === 'available') return resolve(true);
          if (s === 'unavailable') return reject(new Error('当前浏览器不支持该语言的离线识别'));
          if (Date.now() - started > POLL_TIMEOUT_MS) return reject(new Error('语言包下载超时，请稍后再试'));
          setTimeout(tick, POLL_MS);
        });
      }
      tick();
    });
  }

  // App：没有语言包可下载，install() 只请求权限并确认本机可用；失败时 polyfill 给的 message 已带设置指引
  function installInApp(lang) {
    if (!supported) return Promise.reject(new Error('本机语音识别没有启动，请重新打开 App 后再试'));
    return SR.install({ langs: [lang], quality: QUALITY })
      .then(function () { return refresh(lang); })
      .then(function (s) {
        if (s !== 'available') throw new Error('本机语音识别暂时不可用，请稍后再试');
        return true;
      });
  }

  function install(lang) {
    lang = langOf(lang);
    if (IN_APP) return installInApp(lang);
    if (!supported) {
      return Promise.reject(new Error('当前浏览器不支持本机离线识别（需要较新的 Chrome 桌面版）'));
    }
    if (installing[lang]) return installing[lang];
    var p;
    try {
      // 必须在用户手势的同步调用栈里发起，不能先 await 别的东西
      p = SR.install({ langs: [lang], quality: QUALITY });
    } catch (e) {
      return Promise.reject(new Error(installErrorMessage(e)));
    }
    setStatus(lang, 'downloading');
    installing[lang] = Promise.resolve(p)
      .then(function (ok) {
        if (ok === false) throw new Error('离线识别语言包安装未完成');
        return waitUntilAvailable(lang);
      })
      .catch(function (err) {
        refresh(lang); // 失败后回到真实状态
        throw new Error(installErrorMessage(err));
      })
      .then(
        function (v) { delete installing[lang]; return v; },
        function (e) { delete installing[lang]; throw e; }
      );
    return installing[lang];
  }

  // 现成的「启用离线识别」按钮处理。opts: { lang, doneText, onDone(), onError(err) }
  function handleInstallClick(btn, opts) {
    opts = opts || {};
    var lang = langOf(opts.lang);
    var original = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = IN_APP ? '⏳ 正在检查本机识别…' : '⏳ 正在下载离线识别包（约 60MB）…';
    }
    return install(lang).then(
      function () {
        if (btn) {
          btn.textContent = opts.doneText || '✓ 离线识别已启用';
        }
        if (NCE.toast) NCE.toast('离线语音识别已启用：断网时也能跟读、开口说', 'ok');
        if (typeof opts.onDone === 'function') opts.onDone();
        return true;
      },
      function (err) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = original;
        }
        if (NCE.toast) NCE.toast(err.message, 'bad');
        if (typeof opts.onError === 'function') opts.onError(err);
        return false;
      }
    );
  }

  function onChange(fn) {
    if (typeof fn === 'function') listeners.push(fn);
  }

  if (supported) refresh(DEFAULT_LANG);

  NCE.localAsr = {
    supported: supported,
    DEFAULT_LANG: DEFAULT_LANG,
    QUALITY: QUALITY,
    status: status,
    refresh: refresh,
    isReady: isReady,
    canRecognize: canRecognize,
    applyTo: applyTo,
    isLocalUnavailableError: isLocalUnavailableError,
    install: install,
    handleInstallClick: handleInstallClick,
    onChange: onChange,
  };
})();
