'use strict';
// PWA 支撑模块:Service Worker 注册 + 安装提示 + 每日学习提醒。
// 依赖 window.NCE(app.js 定义)与 window.NCEStore(js/profile-store.js),
// 必须放在 app.js 之后加载(app.js 会整体重建 window.NCE 对象)。
//
// 图标说明:manifest 里只有 SVG 图标(purpose any)。Chrome/Edge/Android 支持良好;
// iOS Safari 不认 manifest 的 SVG 图标(添加到主屏幕会用页面截图),
// 如需 iOS 图标需另加 PNG 的 apple-touch-icon,属后续可选优化。
(function () {
  var NCE = window.NCE;
  if (!NCE) {
    console.warn('[pwa] 未找到 window.NCE,请确认 pwa.js 在 app.js 之后加载');
    return;
  }

  // ---------- Service Worker 注册 ----------
  // iPhone 独立 App（运行时注入 window.__NCE_APP__）：资源已全部打包、/api 由页面内的 local-api 处理，
  // 不注册 SW；以前注册过的（如早期版本）一并注销，免得它拦截请求、拿旧缓存。网页版没有这个变量，行为不变。
  var IS_APP = !!window.__NCE_APP__;
  if (IS_APP && 'serviceWorker' in navigator && typeof navigator.serviceWorker.getRegistrations === 'function') {
    var warnUnregister = function (err) {
      console.warn('[pwa] App 模式：注销 Service Worker 失败', err);
    };
    try {
      navigator.serviceWorker
        .getRegistrations()
        .then(function (regs) {
          return Promise.all(
            regs.map(function (reg) {
              return reg.unregister();
            })
          ).then(function () {
            if (regs.length) console.log('[pwa] App 模式：已注销 ' + regs.length + ' 个 Service Worker');
          });
        })
        .catch(warnUnregister);
    } catch (err) {
      warnUnregister(err); // 防御：getRegistrations 同步抛错（如 SecurityError）时也只记日志，不影响页面
    }
  }
  if (!IS_APP && 'serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker
        .register('/sw.js')
        .then(function (reg) {
          console.log('[pwa] Service Worker 已注册,scope:', reg.scope);
        })
        .catch(function (err) {
          console.warn('[pwa] Service Worker 注册失败(不影响在线使用)', err);
        });
    });
  }

  // ---------- 首次访问的启动接口补缓存 ----------
  // 第一次打开页面时，启动阶段的接口请求(全站 meta、句型转换 meta、学习状态)早于 Service Worker 接管，
  // 没进缓存;之后服务连不上时一启动就弹「无法连接本机服务」。SW 第一次接管页面后把它们补取一次,
  // 由 sw.js 的 network-first 写进接口缓存。已被接管的老页面不会触发(没有这次 controllerchange)。
  var STARTUP_API_URLS = ['/api/meta', '/api/transform/meta', '/api/ui-state'];
  if (!IS_APP && 'serviceWorker' in navigator && !navigator.serviceWorker.controller) {
    navigator.serviceWorker.addEventListener(
      'controllerchange',
      function () {
        if (!navigator.onLine) return;
        STARTUP_API_URLS.forEach(function (url) {
          fetch(url, { credentials: 'same-origin' })
            .then(function (r) {
              if (!r.ok) throw new Error('HTTP ' + r.status);
              return r.arrayBuffer(); // 读完响应体,SW 才会写完缓存
            })
            .catch(function (e) {
              console.warn('[pwa] 启动接口补缓存失败(不影响在线使用)', url, e);
            });
        });
      },
      { once: true }
    );
  }

  // ---------- 安装提示(A2HS) ----------
  var deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault(); // 攒起来,等用户在设置卡里主动点「安装」
    deferredPrompt = e;
  });
  window.addEventListener('appinstalled', function () {
    deferredPrompt = null;
    if (NCE.toast) NCE.toast('已安装到桌面/主屏幕 🎉');
  });

  // ---------- 每日学习提醒 ----------
  var REMINDER_KEY = 'nce-reminder';
  var FIRED_KEY = 'nce-reminder-fired'; // 当天是否已提醒过(仅本浏览器,无需跨设备)
  var REMINDER_TITLE = '📘 英语学习库';
  var REMINDER_BODY = '今天的听说读写还没完成哦,来学一会吧~';

  function pad2(n) { return n < 10 ? '0' + n : String(n); }
  function todayStr() {
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  // NCEStore 启动时只回填内置键,自定义键需从其本地镜像兜底读取
  // (镜像 key 规则与 profile-store.js 保持一致:default 档案不加前缀)
  function mirrorRead() {
    try {
      var pid = (window.NCEStore && window.NCEStore.profileId) || 'default';
      var raw = localStorage.getItem(pid === 'default' ? REMINDER_KEY : pid + ':' + REMINDER_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function getReminder() {
    var v = (window.NCEStore && window.NCEStore.get(REMINDER_KEY)) || mirrorRead();
    var cfg = { enabled: false, time: '20:00' };
    if (v && typeof v === 'object') {
      if (typeof v.enabled === 'boolean') cfg.enabled = v.enabled;
      if (typeof v.time === 'string' && /^\d{2}:\d{2}$/.test(v.time)) cfg.time = v.time;
    }
    return cfg;
  }

  function setReminder(patch) {
    var merged = Object.assign(getReminder(), patch || {});
    if (window.NCEStore) window.NCEStore.set(REMINDER_KEY, merged);
    return merged;
  }

  function firedToday() {
    try { return localStorage.getItem(FIRED_KEY) === todayStr(); } catch (e) { return false; }
  }
  function markFired() {
    try { localStorage.setItem(FIRED_KEY, todayStr()); } catch (e) { /* 隐私模式下不可用 */ }
  }

  function requestNotificationPermission() {
    if (!('Notification' in window)) return Promise.resolve('unsupported');
    if (Notification.permission !== 'default') return Promise.resolve(Notification.permission);
    try {
      var p = Notification.requestPermission();
      if (p && typeof p.then === 'function') return p;
      // 旧版回调式 API
      return new Promise(function (resolve) { Notification.requestPermission(resolve); });
    } catch (e) {
      return new Promise(function (resolve) { Notification.requestPermission(resolve); });
    }
  }

  function showNotification() {
    var opts = { body: REMINDER_BODY, icon: '/icon.svg', badge: '/icon.svg', tag: 'nce-daily-reminder' };
    var fallback = function () {
      try { new Notification(REMINDER_TITLE, opts); } catch (e) { console.warn('[pwa] 弹通知失败', e); }
    };
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker
        .getRegistration()
        .then(function (reg) {
          if (reg && reg.showNotification) return reg.showNotification(REMINDER_TITLE, opts);
          fallback();
        })
        .catch(fallback);
    } else {
      fallback();
    }
  }

  // 今日「听说读写」是否已全部达标(d 为 /api/plan/overview 的返回)。
  // 网页版到点检查和 iPhone App 的通知排期(ios/runtime/reminder.js)都用它,口径只在这一处
  function isTodayMet(d) {
    return !!d && d.skillsTotal > 0 && d.skillsMet >= d.skillsTotal;
  }

  // 每 30 秒检查一次;到点(或过点补提醒)且当天未提醒过 → 查今日达标情况再决定是否弹
  var CHECK_INTERVAL_MS = 30 * 1000;
  function reminderTick() {
    var cfg = getReminder();
    if (!cfg.enabled) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if (firedToday()) return;
    var now = new Date();
    var hm = pad2(now.getHours()) + ':' + pad2(now.getMinutes());
    if (hm < cfg.time) return; // 还没到设定时间(零填充 HH:MM 可直接按字符串比较)
    markFired(); // 先标记,避免请求返回前重复触发
    NCE.api('/api/plan/overview')
      .then(function (d) {
        if (isTodayMet(d)) return; // 今日听说读写已全部达标,不打扰
        showNotification();
      })
      .catch(function () {
        showNotification(); // 拿不到进度(如离线)时照常提醒,宁多勿漏
      });
  }
  setInterval(reminderTick, CHECK_INTERVAL_MS);
  // 后台标签页定时器会被浏览器节流,切回前台时立即补查一次
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) reminderTick();
  });

  // ---------- 暴露给设置卡(feat-plan.js)的接口 ----------
  NCE.pwa = {
    canInstall: function () { return !!deferredPrompt; },
    promptInstall: function () {
      if (!deferredPrompt) return Promise.resolve(null);
      var evt = deferredPrompt;
      deferredPrompt = null; // prompt 只能调用一次
      evt.prompt();
      return evt.userChoice.then(function (r) { return r ? r.outcome : null; });
    },
    isStandalone: function () {
      return (
        (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
        window.navigator.standalone === true
      );
    },
    notificationPermission: function () {
      return 'Notification' in window ? Notification.permission : 'unsupported';
    },
    requestNotificationPermission: requestNotificationPermission,
    getReminder: getReminder,
    setReminder: setReminder,
    isTodayMet: isTodayMet,
    mountOfflineCard: mountOfflineCard,
  };

  // ---------- 离线下载（设置卡「📥 离线下载」区）----------
  // 原理：页面只发请求，缓存由 sw.js 写，本模块不直接写缓存、也不写死缓存名：
  // - 按册下载逐课调用 app.js 的 NCE.offlineLesson.download（与播放条「⬇ 离线下载本课」同一套逻辑）：
  //   课程数据带 X-NCE-Offline: 1 请求，SW 另存到不随发版清空的离线缓存；MP3 不带 Range 整文件写进音频缓存。
  //   是否已下载用 NCE.offlineLesson.isOffline 判断，课程 URL 清单只在 app.js 维护一份。
  // - 真人发音：对 /audio/pronunc/*.mp3 发不带 Range 的 fetch()，SW 整文件写进音频缓存（与发版解耦），
  //   是否已下载用 caches.match(url) 跨全部缓存判断。
  // 卡片挂在「学习计划」页的「⏰ 学习提醒」卡后面（该卡由 feat-plan.js 渲染），页面重绘后自动重新挂上；
  // 下载任务和进度保存在本模块里，不随重绘丢失。
  var OFF_CONCURRENCY = 3; // 同时下载的文件数
  var OFF_CHECK_CONCURRENCY = 16; // 统计「已下载」时并发的 caches.match 数
  var OFF_MAX_CONSECUTIVE_FAIL = 5; // 连续失败这么多项就暂停（多半是断网或本机服务停了）
  var OFF_CACHE_WAIT_MS = 4000; // fetch 完成后，等 SW 把响应写进缓存的最长时间
  // 各册原声 MP3 合计体积（public/audio/nce 实测，2026-12），只用于展示；未列出的册显示「体积未知」
  var BOOK_AUDIO_MB = { 1: 91.6, 2: 150.9, 3: 167.9, 4: 141.1 };
  // 不属于某一课、但只靠缓存启动时要用的接口（app.js init 与本卡的册列表都读 /api/meta）。
  // 每课的课程数据和生词星标、各课正确率由 NCE.offlineLesson.download 负责，这里不重复。
  var OFF_SHARED_API = ['/api/meta'];
  // 与 sw.js 的 OFFLINE_HEADER 一致：带这个头的 /api/ 请求另存到不随发版清空的离线缓存
  var OFF_DATA_HEADER = 'X-NCE-Offline';
  var PRONUNC_INDEX_URL = '/audio/pronunc-index.json';
  var PRONUNC_AUDIO_MB = 18.1; // public/audio/pronunc 实测合计（2026-12），只用于展示

  var off = {
    rows: {}, // key（'b1'…、'pronunc'）→ 行状态
    booksLoaded: false,
    listError: '',
    activeJob: null, // 同一时间只跑一个下载任务，避免超过并发上限
    card: null, // 当前挂载的卡片元素
    checking: null, // 正在进行的「已下载」统计（Promise），避免重复统计
    persist: null, // 持久化存储：null 未申请 | 'granted' | 'denied' | 'unsupported'
    persistRequested: false, // 本次打开页面后是否已申请过
    storage: { usage: null, quota: null, error: '' },
    clearing: false,
    asrSubscribed: false,
  };

  var OFF_STYLE =
    '.pwa-off-net{font-size:13px;margin-top:10px;color:#d97706}' +
    '.pwa-off-net:empty{display:none}' +
    '.pwa-off-rows{display:flex;flex-direction:column;gap:10px;margin-top:12px}' +
    '.pwa-off-row{display:flex;gap:12px;align-items:center;padding:10px 12px;border:1px solid #eef2f7;border-radius:10px;background:#fbfcfe}' +
    '.pwa-off-row.complete{background:#f0fdf4;border-color:#bbf7d0}' +
    '.pwa-off-main{flex:1;min-width:0}' +
    '.pwa-off-title{font-size:14px;color:#374151;font-weight:600}' +
    '.pwa-off-meta{font-size:12px;color:#6b7280;margin-top:2px}' +
    '.pwa-off-bar{height:6px;background:#e5e7eb;border-radius:4px;overflow:hidden;margin-top:6px}' +
    '.pwa-off-bar>i{display:block;height:100%;width:0;background:linear-gradient(90deg,#60a5fa,#2563eb);transition:width .3s}' +
    '.pwa-off-row.complete .pwa-off-bar>i{background:linear-gradient(90deg,#34d399,#059669)}' +
    '.pwa-off-msg{font-size:12px;color:#6b7280;margin-top:4px;line-height:1.5;word-break:break-all}' +
    '.pwa-off-msg:empty{display:none}' +
    '.pwa-off-msg.ok{color:#059669}.pwa-off-msg.warn{color:#d97706}.pwa-off-msg.err{color:#dc2626}' +
    '.pwa-off-acts{display:flex;gap:6px;flex:none}' +
    '.pwa-off-acts .pln-btn{white-space:nowrap}' +
    '.pwa-off-cancel{background:#6b7280}.pwa-off-cancel:hover{background:#4b5563}' +
    '.pwa-off-sec{margin-top:16px;padding-top:12px;border-top:1px dashed #e5e7eb}' +
    '.pwa-off-sec h4{margin:0 0 8px;font-size:14px;color:#374151}' +
    '.pwa-off-line{font-size:13px;color:#4b5563;margin-top:6px;line-height:1.6}' +
    '.pwa-off-line.ok{color:#059669}.pwa-off-line.warn{color:#d97706}.pwa-off-line.err{color:#dc2626}' +
    '.pwa-off-line:empty{display:none}' +
    '.pwa-off-danger{background:#dc2626;margin-top:10px}.pwa-off-danger:hover{background:#b91c1c}' +
    '@media (max-width:520px){.pwa-off-row{flex-wrap:wrap}.pwa-off-acts{width:100%;justify-content:flex-end}}';

  var OFF_CARD_HTML =
    '<h3>📥 离线下载</h3>' +
    '<div class="pln-note">联网时把各册原声 MP3、课文和单词语法等课程数据、真人单词发音提前存进<b>本浏览器</b>。' +
    '之后断网，甚至本机服务没开（只要浏览器还能打开本站的离线页面），也能打开已下载的课、播放原声。' +
    '内容只存在当前浏览器里：换浏览器、清除站点数据后需要重新下载。</div>' +
    '<div class="pwa-off-net" id="pwa-off-net"></div>' +
    '<div class="pwa-off-rows" id="pwa-off-rows"></div>' +
    '<div class="pwa-off-sec"><h4>🎙️ 离线语音识别</h4>' +
    '<div class="pwa-off-row" id="pwa-off-asr"><div class="pwa-off-main">' +
    '<div class="pwa-off-title">离线语音识别（约 60MB，Chrome 桌面版）</div>' +
    '<div class="pwa-off-meta"></div><div class="pwa-off-msg"></div></div>' +
    '<div class="pwa-off-acts"><button type="button" class="pln-btn small" data-act="asr" hidden>启用</button></div></div></div>' +
    '<div class="pwa-off-sec" id="pwa-off-storage"><h4>💾 存储空间</h4>' +
    '<div class="pwa-off-line" id="pwa-off-usage">正在查询存储用量…</div>' +
    '<div class="pwa-off-line" id="pwa-off-persist"></div>' +
    '<button type="button" class="pln-btn small pwa-off-danger" data-act="clear">🗑 清除已下载音频</button></div>';

  function injectOfflineStyle() {
    if (document.getElementById('pwa-off-style')) return;
    var style = document.createElement('style');
    style.id = 'pwa-off-style';
    style.textContent = OFF_STYLE;
    document.head.appendChild(style);
  }

  function offToast(msg, type) {
    if (NCE.toast) NCE.toast(msg, type);
  }

  function isAbortError(err) {
    return !!err && err.name === 'AbortError';
  }

  function abortError() {
    var err = new Error('已取消');
    err.name = 'AbortError';
    return err;
  }

  function newController() {
    if (typeof AbortController === 'function') return new AbortController();
    // 极旧浏览器：无法中断进行中的请求，但取消后不再领取新任务
    return { signal: undefined, abort: function () {} };
  }

  // 不能离线缓存时返回原因（给用户看），可以时返回空串
  function offSupportProblem() {
    if (!('caches' in window) || !('serviceWorker' in navigator)) {
      return '当前浏览器或访问方式不支持离线缓存：需要通过 localhost 或 HTTPS 打开本站。';
    }
    if (!navigator.serviceWorker.controller) {
      return '离线缓存服务（Service Worker）还没有接管本页：刷新一次页面后再下载。';
    }
    return '';
  }

  function rowProblem(row) {
    return offSupportProblem() || (row && row.kind === 'book' ? offlineLessonProblem() : '');
  }

  // 跨全部缓存查找；查找出错按未命中处理（只影响统计，不影响下载）
  function cachedResponse(url) {
    if (!('caches' in window)) return Promise.resolve(undefined);
    return caches.match(url, { ignoreVary: true }).catch(function (err) {
      console.warn('[pwa] caches.match 失败', url, err);
      return undefined;
    });
  }

  function responseError(resp, url) {
    return resp
      .json()
      .then(
        function (j) { return j && j.error; },
        function () { return ''; }
      )
      .then(function (msg) {
        var err = new Error(msg || '请求失败（HTTP ' + resp.status + '）');
        err.url = url;
        return err;
      });
  }

  // 经 SW 取 JSON（在线取最新，离线回退缓存）；不走 NCE.api，避免失败时弹全局 toast
  function fetchJson(url) {
    return fetch(url, { credentials: 'same-origin' }).then(function (resp) {
      if (!resp.ok) return responseError(resp, url).then(function (err) { throw err; });
      return resp.json();
    });
  }

  // 拦住「服务器上的 MP3 只是 Git LFS 指针」「返回的根本不是音频」两种情况
  function assertAudioBody(resp, buf) {
    var head = '';
    try {
      head = String.fromCharCode.apply(null, new Uint8Array(buf, 0, Math.min(24, buf.byteLength)));
    } catch (e) {
      head = '';
    }
    if (head.indexOf('version https://git-lfs') === 0) {
      throw new Error('服务器上的 MP3 只是 Git LFS 指针文件：请在项目目录执行 git lfs pull 后重启服务');
    }
    var type = (resp.headers.get('content-type') || '').toLowerCase();
    if (type && type.indexOf('audio/') !== 0 && type.indexOf('application/octet-stream') !== 0) {
      throw new Error('返回的不是音频文件（' + type + '）');
    }
  }

  // SW 写缓存是异步的（不阻塞响应），fetch 读完后轮询 caches.match 确认真的写进去了
  function waitUntilCached(url, signal) {
    var deadline = Date.now() + OFF_CACHE_WAIT_MS;
    var delay = 10;
    return new Promise(function (resolve, reject) {
      (function poll() {
        if (signal && signal.aborted) return reject(abortError());
        cachedResponse(url).then(function (hit) {
          if (hit) return resolve(hit);
          if (Date.now() > deadline) {
            return reject(new Error('已取回但没有写进离线缓存（Service Worker 未接管、存储空间不足或拒绝缓存）'));
          }
          // 小文件通常几毫秒就写完，先密后疏地轮询
          setTimeout(poll, delay);
          delay = Math.min(delay * 2, 160);
        });
      })();
    });
  }

  // 确保 url 已在缓存里，返回一个可读的 Response（缓存命中的，或刚取回的副本）。
  // opts.fresh：即使已缓存也重新取一次（用于目录、共享接口这类会变的数据）；opts.audio：校验是真音频；
  // opts.keep：带离线下载请求头，让 SW 另存到不随发版清空的缓存（只对 /api/ 有效）。
  function fetchIntoCache(url, signal, opts) {
    opts = opts || {};
    var lookup = opts.fresh ? Promise.resolve(undefined) : cachedResponse(url);
    return lookup
      .then(function (hit) {
        if (hit) return hit;
        if (signal && signal.aborted) throw abortError();
        var init = { signal: signal, credentials: 'same-origin' };
        if (opts.keep) {
          init.headers = {};
          init.headers[OFF_DATA_HEADER] = '1';
        }
        return fetch(url, init).then(function (resp) {
          if (!resp.ok) return responseError(resp, url).then(function (err) { throw err; });
          var copy = resp.clone();
          return resp
            .arrayBuffer()
            .then(function (buf) {
              if (opts.audio) assertAudioBody(resp, buf);
              return waitUntilCached(url, signal);
            })
            .then(function () { return copy; });
        });
      })
      .catch(function (err) {
        if (isAbortError(err)) throw err;
        if (err instanceof TypeError) {
          // fetch 本身失败（断网、服务停了且 SW 没兜住）
          err = new Error(navigator.onLine ? '网络请求失败：请确认本机服务在运行' : '网络已断开');
        }
        if (!err.url) err.url = url;
        throw err;
      });
  }

  // 以最多 limit 路并发依次处理 items；shouldStop() 为真时不再领取新任务。worker 不应 reject。
  function eachLimit(items, limit, worker, shouldStop) {
    var next = 0;
    function lane() {
      if (next >= items.length || (shouldStop && shouldStop())) return Promise.resolve();
      var item = items[next++];
      return Promise.resolve()
        .then(function () { return worker(item); })
        .then(lane);
    }
    var lanes = [];
    for (var i = 0; i < Math.min(limit, items.length); i++) lanes.push(lane());
    return Promise.all(lanes);
  }

  // 返回与 items 一一对应的「已缓存」布尔数组
  function cachedFlags(items, test) {
    var flags = new Array(items.length);
    var indexes = items.map(function (_, i) { return i; });
    return eachLimit(indexes, OFF_CHECK_CONCURRENCY, function (i) {
      return test(items[i]).then(
        function (ok) { flags[i] = !!ok; },
        function () { flags[i] = false; }
      );
    }).then(function () { return flags; });
  }

  // ---- 按册：逐课复用 app.js 的 NCE.offlineLesson（课程 URL 清单、下载与「已离线」判断都在那边）----
  function offlineLessonApi() {
    var api = window.NCE && window.NCE.offlineLesson;
    return api && typeof api.download === 'function' && typeof api.isOffline === 'function' ? api : null;
  }

  function offlineLessonProblem() {
    return offlineLessonApi() ? '' : '离线下载模块未加载（页面脚本版本不一致），请刷新页面后再试';
  }

  // isOffline 需要本课 MP3 路径：从已缓存的原声接口响应里读（离线也能读），不按命名规则拼
  function isBookLessonOffline(book, lesson) {
    var api = offlineLessonApi();
    var urls = typeof api.dataUrls === 'function' ? api.dataUrls(book, lesson) : [];
    var officialUrl = urls.filter(function (u) { return u.indexOf('/api/official/') === 0; })[0];
    if (!officialUrl) return api.isOffline(book, lesson, null);
    return cachedResponse(officialUrl).then(function (hit) {
      if (!hit) return false; // 原声接口都没缓存，课程数据肯定不全
      return hit.json().then(
        function (official) { return api.isOffline(book, lesson, (official && official.audio) || null); },
        function () { return false; }
      );
    });
  }

  function listBookLessons(book) {
    return fetchJson('/api/lessons?book=' + book).then(function (data) {
      return ((data && data.lessons) || []).map(function (l) { return l.lesson; });
    });
  }

  function checkBook(row) {
    return listBookLessons(row.book).then(function (lessons) {
      return cachedFlags(lessons, function (n) { return isBookLessonOffline(row.book, n); }).then(function (flags) {
        row.total = lessons.length;
        row.cached = flags.filter(Boolean).length;
      });
    });
  }

  function prepareBook(row, job) {
    var api = offlineLessonApi();
    var signal = job.controller.signal;
    var book = row.book;
    // 共享接口失败只记录，不影响课程本身的下载
    var shared = eachLimit(OFF_SHARED_API, OFF_CONCURRENCY, function (url) {
      return fetchIntoCache(url, signal, { fresh: true, keep: true }).then(null, function (err) {
        if (!isAbortError(err)) job.failures.push({ label: '共享数据', url: url, reason: err.message });
      });
    });
    return Promise.all([listBookLessons(book), shared])
      .then(function (results) {
        var lessons = results[0];
        return cachedFlags(lessons, function (n) { return isBookLessonOffline(book, n); }).then(function (flags) {
          var units = [];
          lessons.forEach(function (n, i) {
            if (flags[i]) return;
            units.push({
              label: '第 ' + book + ' 册第 ' + n + ' 课',
              // download 不支持中断：取消后不再领取新课，进行中的课下完即停
              run: function () { return api.download(book, n); },
            });
          });
          return { total: lessons.length, done: lessons.length - units.length, units: units };
        });
      });
  }

  // ---- 真人单词发音整包：文件清单来自 pronunc-index.json（SW 预缓存，离线也能读）----
  function listPronuncFiles() {
    return fetchJson(PRONUNC_INDEX_URL).then(function (index) {
      var seen = {};
      var files = [];
      Object.keys(index || {}).forEach(function (word) {
        if (word === '_meta') return;
        var file = index[word] && index[word].file;
        if (typeof file !== 'string' || file.indexOf('/audio/pronunc/') !== 0 || seen[file]) return;
        seen[file] = true; // 个别词共用同一个文件
        files.push(file);
      });
      return files;
    });
  }

  function pronuncTitle(count) {
    return '真人单词发音（' + (count ? count + ' 个，' : '') + '约 ' + PRONUNC_AUDIO_MB + 'MB）';
  }

  function checkPronunc(row) {
    return listPronuncFiles().then(function (files) {
      return cachedFlags(files, cachedResponse).then(function (flags) {
        row.total = files.length;
        row.title = pronuncTitle(files.length);
        row.cached = flags.filter(Boolean).length;
      });
    });
  }

  function preparePronunc(row) {
    return listPronuncFiles().then(function (files) {
      row.total = files.length;
      row.title = pronuncTitle(files.length);
      return cachedFlags(files, cachedResponse).then(function (flags) {
        var units = [];
        files.forEach(function (file, i) {
          if (flags[i]) return;
          units.push({
            label: file.split('/').pop(),
            run: function (signal) { return fetchIntoCache(file, signal, { audio: true }); },
          });
        });
        return { total: files.length, done: files.length - units.length, units: units };
      });
    });
  }

  // ---- 行（册）列表与统计 ----
  function ensureRow(key, props) {
    var row = off.rows[key];
    if (!row) {
      row = { key: key, total: null, cached: null, checking: false, error: '', job: null, result: null };
      off.rows[key] = row;
    }
    Object.keys(props).forEach(function (k) { row[k] = props[k]; });
    return row;
  }

  function sortedRows() {
    return Object.keys(off.rows)
      .map(function (k) { return off.rows[k]; })
      .sort(function (a, b) { return a.sort - b.sort; });
  }

  function loadRows() {
    var tasks = [];
    if (!off.booksLoaded) {
      // 册列表来自 /api/meta 的 stats.lessonsByBook（应用启动就会请求，离线时一般已有缓存）
      tasks.push(
        fetchJson('/api/meta').then(
          function (meta) {
            var byBook = (meta && meta.stats && meta.stats.lessonsByBook) || {};
            Object.keys(byBook)
              .map(Number)
              .filter(function (b) { return b > 0; })
              .forEach(function (book) {
                var row = ensureRow('b' + book, {
                  kind: 'book',
                  book: book,
                  sort: book,
                  title: '第 ' + book + ' 册 · 原声 + 课程数据',
                  unit: '课',
                  sizeMB: BOOK_AUDIO_MB[book] || null,
                });
                if (row.total == null) row.total = byBook[book];
              });
            off.booksLoaded = true;
            off.listError = '';
          },
          function (err) {
            off.listError = '读取教材目录失败：' + err.message;
          }
        )
      );
    }
    if (!off.rows.pronunc) {
      ensureRow('pronunc', { kind: 'pronunc', sort: 1000, title: pronuncTitle(0), unit: '个', sizeMB: PRONUNC_AUDIO_MB });
    }
    return Promise.all(tasks);
  }

  function checkRow(row) {
    if (row.job || !('caches' in window)) return Promise.resolve();
    if (row.kind === 'book' && offlineLessonProblem()) {
      row.error = offlineLessonProblem();
      renderRow(row);
      return Promise.resolve();
    }
    row.checking = true;
    renderRow(row);
    var check = row.kind === 'book' ? checkBook(row) : checkPronunc(row);
    return check
      .then(
        function () { row.error = ''; },
        function (err) {
          console.warn('[pwa] 统计已下载失败', row.key, err);
          row.error = '统计已下载失败：' + err.message;
        }
      )
      .then(function () {
        row.checking = false;
        renderRow(row);
      });
  }

  function refreshOfflineStatus() {
    if (off.checking) return off.checking;
    off.checking = loadRows()
      .then(function () {
        renderAll();
        return eachLimit(sortedRows(), 1, checkRow);
      })
      .catch(function (err) {
        console.warn('[pwa] 刷新离线下载状态失败', err);
      })
      .then(function () {
        off.checking = null;
        renderAll();
        return refreshStorage();
      });
    return off.checking;
  }

  // ---- 下载任务 ----
  function startJob(row) {
    if (!row || row.job || off.activeJob) return;
    var problem = rowProblem(row);
    if (problem) {
      offToast(problem, 'warn');
      renderAll();
      return;
    }
    if (!navigator.onLine) {
      offToast('当前离线，联网后再下载', 'warn');
      renderAll();
      return;
    }
    requestPersistOnce(); // 在点击回调里同步发起（Firefox 会弹询问框，需要用户手势）
    var job = {
      row: row,
      controller: newController(),
      cancelled: false,
      userCancelled: false,
      stopReason: '',
      failures: [],
      consecutiveFail: 0,
      done: 0,
      total: 0,
    };
    row.job = job;
    row.result = null;
    row.error = '';
    off.activeJob = job;
    renderAll();
    var prepare = row.kind === 'book' ? prepareBook(row, job) : preparePronunc(row, job);
    prepare
      .then(function (plan) {
        job.total = plan.total;
        job.done = plan.done;
        renderRow(row);
        return eachLimit(
          plan.units,
          OFF_CONCURRENCY,
          function (unit) { return runUnit(job, unit); },
          function () { return job.cancelled; }
        );
      })
      .catch(function (err) {
        if (job.cancelled || isAbortError(err)) return;
        job.failures.push({ label: '准备下载清单', url: err.url || '', reason: err.message });
      })
      .then(function () { finishJob(job); });
  }

  function runUnit(job, unit) {
    return unit
      .run(job.controller.signal)
      .then(
        function () {
          job.done++;
          job.consecutiveFail = 0;
        },
        function (err) {
          if (job.cancelled || isAbortError(err)) return;
          job.failures.push({ label: unit.label, url: err.url || '', reason: err.message || String(err) });
          job.consecutiveFail++;
          if (job.consecutiveFail >= OFF_MAX_CONSECUTIVE_FAIL) {
            stopJob(job, '连续 ' + OFF_MAX_CONSECUTIVE_FAIL + ' 项下载失败，已暂停：请确认网络和本机服务正常后再点「继续」');
          }
        }
      )
      .then(function () { renderRow(job.row); });
  }

  // 立即停止：中断进行中的请求，不再领取新任务；已写进缓存的保留
  function stopJob(job, reason) {
    if (job.cancelled) return;
    job.cancelled = true;
    job.stopReason = reason;
    try {
      job.controller.abort();
    } catch (e) {
      console.warn('[pwa] 中断下载请求失败', e);
    }
    renderRow(job.row);
  }

  function cancelJob(row) {
    var job = row && row.job;
    if (!job || job.cancelled) return;
    job.userCancelled = true;
    stopJob(job, '已取消：已下载的部分会保留，点「继续」可接着下载');
  }

  function finishJob(job) {
    var row = job.row;
    row.job = null;
    if (off.activeJob === job) off.activeJob = null;
    row.result = { stopReason: job.stopReason, userCancelled: job.userCancelled, failures: job.failures };
    if (job.total) {
      row.total = job.total;
      row.cached = job.done; // 先用计数展示，随后按缓存重新核对
    }
    if (job.failures.length) console.warn('[pwa] 离线下载失败项', row.key, job.failures);
    if (job.userCancelled) {
      // 用户自己点的取消，不再弹提示
    } else if (job.stopReason) {
      offToast(job.stopReason, 'warn');
    } else if (job.failures.length) {
      // 与按钮文案保持一致（见 renderRow）：只剩失败项时按钮是「重试失败项」，否则是「继续（含重试 N 项失败）」
      var onlyFailuresLeft = job.total > 0 && job.done + job.failures.length >= job.total;
      offToast(
        row.title + '：' + job.failures.length + ' 项下载失败，可点「' + (onlyFailuresLeft ? '重试失败项' : '继续') + '」补齐',
        'warn'
      );
    } else {
      offToast(row.title + ' 已全部下载，断网也能用', 'ok');
    }
    renderAll();
    checkRow(row).then(refreshStorage);
  }

  // ---- 存储用量、持久化、清除已下载音频 ----
  function formatBytes(bytes) {
    if (typeof bytes !== 'number' || !(bytes >= 0)) return '未知';
    var mb = bytes / 1048576;
    if (mb >= 1024) return (mb / 1024).toFixed(1) + 'GB';
    return (mb >= 100 ? Math.round(mb) : mb.toFixed(1)) + 'MB';
  }

  function refreshStorage() {
    var st = navigator.storage;
    var tasks = [];
    if (st && typeof st.estimate === 'function') {
      tasks.push(
        st.estimate().then(
          function (est) {
            off.storage = { usage: est.usage, quota: est.quota, error: '' };
          },
          function (err) {
            off.storage = { usage: null, quota: null, error: '查询存储用量失败：' + err.message };
          }
        )
      );
    } else {
      off.storage = { usage: null, quota: null, error: '当前浏览器不支持查询存储用量' };
    }
    if (st && typeof st.persisted === 'function' && off.persist !== 'granted') {
      tasks.push(
        st.persisted().then(
          function (persisted) { if (persisted) off.persist = 'granted'; },
          function (err) { console.warn('[pwa] 查询持久化状态失败', err); }
        )
      );
    }
    return Promise.all(tasks).then(renderStorage);
  }

  // 第一次下载前申请持久化存储，避免磁盘紧张时被浏览器回收；每次打开页面最多申请一次
  function requestPersistOnce() {
    if (off.persistRequested || off.persist === 'granted') return;
    off.persistRequested = true;
    var st = navigator.storage;
    if (!st || typeof st.persist !== 'function') {
      off.persist = 'unsupported';
      renderStorage();
      return;
    }
    st.persist().then(
      function (granted) {
        off.persist = granted ? 'granted' : 'denied';
        renderStorage();
      },
      function (err) {
        console.warn('[pwa] 申请持久化存储失败', err);
        off.persist = 'denied';
        renderStorage();
      }
    );
  }

  function isDownloadedAudioUrl(url) {
    try {
      var u = new URL(url, location.href);
      return u.origin === location.origin && (u.pathname.indexOf('/audio/nce/') === 0 || u.pathname.indexOf('/audio/pronunc/') === 0);
    } catch (e) {
      return false;
    }
  }

  // 逐个缓存删除原声 / 真人发音条目（不按缓存名整删，以免误删页面壳和课程数据）
  function clearDownloadedAudio() {
    return caches.keys().then(function (names) {
      var removed = 0;
      return Promise.all(
        names.map(function (name) {
          return caches.open(name).then(function (cache) {
            return cache.keys().then(function (requests) {
              return Promise.all(
                requests
                  .filter(function (req) { return isDownloadedAudioUrl(req.url); })
                  .map(function (req) {
                    return cache.delete(req).then(function (ok) { if (ok) removed++; });
                  })
              );
            });
          });
        })
      ).then(function () { return removed; });
    });
  }

  function onClearClick() {
    if (off.activeJob) {
      offToast('请先取消或等当前下载完成', 'warn');
      return;
    }
    if (!('caches' in window)) {
      offToast('当前浏览器不支持离线缓存', 'warn');
      return;
    }
    var ok = window.confirm(
      '确定清除已下载的音频吗？\n\n' +
        '会从本浏览器删除已缓存的原声 MP3 和真人单词发音，之后断网时无法播放，需要联网重新下载。\n' +
        '课程文字数据和学习记录不受影响。'
    );
    if (!ok) return;
    off.clearing = true;
    renderStorage();
    clearDownloadedAudio()
      .then(
        function (removed) {
          offToast('已清除 ' + removed + ' 个已下载的音频文件', 'ok');
        },
        function (err) {
          console.error('[pwa] 清除已下载音频失败', err);
          offToast('清除失败：' + err.message, 'bad');
        }
      )
      .then(function () {
        off.clearing = false;
        Object.keys(off.rows).forEach(function (k) { off.rows[k].result = null; });
        return refreshOfflineStatus();
      });
  }

  function renderStorage() {
    var box = off.card && off.card.querySelector('#pwa-off-storage');
    if (!box) return;
    var usageEl = box.querySelector('#pwa-off-usage');
    var persistEl = box.querySelector('#pwa-off-persist');
    var clearBtn = box.querySelector('[data-act="clear"]');
    var s = off.storage;
    if (s.error) {
      usageEl.textContent = s.error;
    } else if (s.usage != null) {
      usageEl.textContent = '本站已用 ' + formatBytes(s.usage) + ' / 浏览器给本站的配额 ' + formatBytes(s.quota) + '（含页面、课程数据和已下载音频）';
    }
    var p = { text: '首次下载时会向浏览器申请「持久保存」，避免磁盘空间紧张时被自动清除。', cls: '' };
    if (off.persist === 'granted') {
      p = { text: '✓ 已获准持久保存：浏览器不会因空间紧张自动清除已下载的内容。', cls: 'ok' };
    } else if (off.persist === 'denied') {
      p = {
        text: '⚠ 浏览器没有批准持久保存：磁盘空间紧张时可能回收已下载的内容，届时需要联网重新下载。把本站安装为应用（PWA）后再下载，通常更容易获准。',
        cls: 'warn',
      };
    } else if (off.persist === 'unsupported') {
      p = { text: '⚠ 当前浏览器不支持申请持久保存，空间紧张时已下载的内容可能被回收。', cls: 'warn' };
    }
    persistEl.textContent = p.text;
    persistEl.className = 'pwa-off-line' + (p.cls ? ' ' + p.cls : '');
    clearBtn.disabled = off.clearing || !!off.activeJob || !('caches' in window);
    clearBtn.textContent = off.clearing ? '正在清除…' : '🗑 清除已下载音频';
    clearBtn.title = off.activeJob ? '请先取消或等当前下载完成' : '';
  }

  // ---- 离线语音识别入口（NCE.localAsr，见 js/local-asr.js）----
  // local-asr.js 在本文件之后加载，NCE.localAsr 只能在用到时再取，不能在模块初始化时缓存。
  var ASR_STATUS_TEXT = {
    available: '已启用：断网时也能识别英语短句',
    downloadable: '未启用：需要下载英语语言包（各网站共用一份）',
    downloading: '语言包下载中…',
    unavailable: '不可用：当前浏览器没有英语离线识别包',
    unknown: '正在查询…',
  };

  function asrUnsupportedReason() {
    if (!(window.SpeechRecognition || window.webkitSpeechRecognition)) {
      return '当前浏览器没有语音识别功能（Safari、Firefox 和多数手机浏览器都没有），用不了离线识别。';
    }
    return '当前浏览器版本不支持本机离线识别（需要较新的 Chrome 桌面版）；联网时的在线识别不受影响。';
  }

  function subscribeAsr() {
    var asr = NCE.localAsr;
    if (!asr || !asr.supported) return;
    if (!off.asrSubscribed) {
      off.asrSubscribed = true;
      asr.onChange(function () { renderAsr(); });
    }
    asr.refresh();
  }

  // 必须在 click 回调里同步调用：SpeechRecognition.install() 需要用户手势
  function onAsrClick(btn) {
    var asr = NCE.localAsr;
    if (!asr || !asr.supported) return;
    asr.handleInstallClick(btn, { onDone: renderAsr, onError: renderAsr });
  }

  function renderAsr() {
    var box = off.card && off.card.querySelector('#pwa-off-asr');
    if (!box) return;
    var metaEl = box.querySelector('.pwa-off-meta');
    var msgEl = box.querySelector('.pwa-off-msg');
    var btn = box.querySelector('[data-act="asr"]');
    var asr = NCE.localAsr;
    var msg = { text: '', cls: '' };
    box.classList.remove('complete');
    if (!asr) {
      metaEl.textContent = '离线识别模块未加载（需要引入 js/local-asr.js）';
      btn.hidden = true;
    } else if (!asr.supported) {
      metaEl.textContent = asrUnsupportedReason();
      btn.hidden = true;
    } else {
      var status = asr.status();
      metaEl.textContent = '状态：' + (ASR_STATUS_TEXT[status] || status);
      btn.hidden = status === 'unavailable';
      if (status === 'available') {
        box.classList.add('complete');
        btn.textContent = '✓ 已启用';
        btn.disabled = true;
        btn.title = '';
      } else if (status === 'downloading') {
        btn.textContent = '⏳ 下载中…';
        btn.disabled = true;
        btn.title = '';
      } else if (status === 'unavailable') {
        msg = { text: '浏览器表示本机无法安装英语离线识别包；联网时的在线识别不受影响。', cls: '' };
      } else {
        btn.textContent = '启用';
        btn.disabled = !navigator.onLine;
        btn.title = navigator.onLine ? '' : '下载语言包需要联网';
        if (!navigator.onLine) msg = { text: '当前离线，联网后才能下载语言包', cls: 'warn' };
        else msg = { text: '启用后，情景对话的「跟读」「开口说」和雅思口语实时转写断网时也能识别，语音不上传；适合短句，结果仅供参考。', cls: '' };
      }
    }
    msgEl.textContent = msg.text;
    msgEl.className = 'pwa-off-msg' + (msg.cls ? ' ' + msg.cls : '');
  }

  // ---- 渲染（只改文字和属性，不重建按钮，避免下载进度刷新时点不中「取消」）----
  function findRowEl(row) {
    return off.card ? off.card.querySelector('.pwa-off-row[data-key="' + row.key + '"]') : null;
  }

  function createRowEl(row) {
    var el = document.createElement('div');
    el.className = 'pwa-off-row';
    el.dataset.key = row.key;
    el.innerHTML =
      '<div class="pwa-off-main"><div class="pwa-off-title"></div><div class="pwa-off-meta"></div>' +
      '<div class="pwa-off-bar"><i></i></div><div class="pwa-off-msg"></div></div>' +
      '<div class="pwa-off-acts">' +
      '<button type="button" class="pln-btn small" data-act="start">下载</button>' +
      '<button type="button" class="pln-btn small pwa-off-cancel" data-act="cancel" hidden>取消</button>' +
      '</div>';
    return el;
  }

  function resultMessage(row, complete) {
    var r = row.result;
    if (!r) return null;
    if (r.stopReason) {
      var tail = r.failures.length && !r.userCancelled ? '（失败示例：' + failureSample(r.failures) + '）' : '';
      return { text: r.stopReason + tail, cls: 'warn' };
    }
    if (r.failures.length) {
      return { text: '有 ' + r.failures.length + ' 项下载失败，点「重试失败项」再试。' + failureSample(r.failures), cls: 'err' };
    }
    if (complete) return { text: '已全部下载，断网也能用', cls: 'ok' };
    return null;
  }

  function failureSample(failures) {
    return failures
      .slice(0, 2)
      .map(function (f) { return f.label + '：' + f.reason; })
      .join('；');
  }

  function renderRow(row) {
    var el = findRowEl(row);
    if (!el) return;
    var job = row.job;
    var size = row.sizeMB ? '约 ' + row.sizeMB + 'MB' : '体积未知';
    var total = job && job.total ? job.total : row.total;
    var done = job ? (job.total ? job.done : null) : row.cached;
    var complete = !job && total > 0 && done != null && done >= total;
    var meta;
    if (job && !job.total) meta = size + ' · 正在准备下载清单…';
    else if (done == null) meta = size + (total ? ' · 共 ' + total + ' ' + row.unit : '') + (row.checking ? ' · 正在统计已下载…' : '');
    else meta = size + ' · 已下载 ' + done + '/' + total + ' ' + row.unit;
    var pct = total > 0 && done != null ? Math.min(100, Math.round((done / total) * 100)) : 0;

    var msg = { text: '', cls: '' };
    var problem = rowProblem(row);
    if (job) {
      msg.text = job.cancelled
        ? '正在停止…' + (row.kind === 'book' ? '（进行中的课下完就停，最多 ' + OFF_CONCURRENCY + ' 课）' : '')
        : '下载中（同时最多 ' + OFF_CONCURRENCY + ' 个文件）。可以先去别的页面学习，但不要关闭或刷新本页' +
          (job.failures.length ? '；已有 ' + job.failures.length + ' 项失败，结束后可重试' : '');
      msg.cls = job.failures.length ? 'warn' : '';
    } else if (row.error) {
      msg = { text: row.error, cls: 'err' };
    } else {
      msg = resultMessage(row, complete) || msg;
    }

    el.classList.toggle('complete', complete);
    el.querySelector('.pwa-off-title').textContent = row.title;
    el.querySelector('.pwa-off-meta').textContent = meta;
    el.querySelector('.pwa-off-bar > i').style.width = pct + '%';
    var msgEl = el.querySelector('.pwa-off-msg');
    msgEl.textContent = msg.text;
    msgEl.className = 'pwa-off-msg' + (msg.cls ? ' ' + msg.cls : '');

    var startBtn = el.querySelector('[data-act="start"]');
    var cancelBtn = el.querySelector('[data-act="cancel"]');
    startBtn.hidden = !!job;
    cancelBtn.hidden = !job;
    cancelBtn.disabled = !!(job && job.cancelled);
    // 按钮做的事其实都是「把没下的补齐」（失败项也算没下）；只有其余都已下完、只剩失败项时才叫「重试失败项」，
    // 否则（如中途取消）叫「继续」并注明含几项重试，和取消后的提示「点『继续』可接着下载」一致
    var failCount = row.result && row.result.failures ? row.result.failures.length : 0;
    var onlyFailuresLeft = failCount > 0 && total > 0 && done != null && done + failCount >= total;
    startBtn.textContent = complete
      ? '✓ 已下载'
      : onlyFailuresLeft
        ? '重试失败项'
        : failCount
          ? '继续（含重试 ' + failCount + ' 项失败）'
          : done > 0 ? '继续' : '下载';
    var why = '';
    if (complete) why = '已全部下载';
    else if (problem) why = problem;
    else if (!navigator.onLine) why = '当前离线，联网后再下载';
    else if (off.activeJob) why = '请等当前下载完成或先取消';
    else if (row.checking) why = '正在统计已下载…';
    startBtn.disabled = !!why;
    startBtn.title = why;
  }

  function renderNet() {
    var el = off.card && off.card.querySelector('#pwa-off-net');
    if (!el) return;
    var problem = offSupportProblem();
    var text = problem;
    if (!text && !navigator.onLine) text = '⚠ 当前离线：下载按钮已禁用，联网后再下载。已下载的内容照常可用。';
    if (!text && off.listError) text = off.listError;
    el.textContent = text;
  }

  function renderAll() {
    if (!off.card || !off.card.isConnected) return;
    renderNet();
    var box = off.card.querySelector('#pwa-off-rows');
    sortedRows().forEach(function (row, i) {
      var el = findRowEl(row) || createRowEl(row);
      if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null);
      renderRow(row);
    });
    renderStorage();
    renderAsr();
  }

  function onOfflineCardClick(e) {
    var btn = e.target.closest ? e.target.closest('button[data-act]') : null;
    if (!btn || btn.disabled) return;
    var act = btn.dataset.act;
    var rowEl = btn.closest('.pwa-off-row');
    var row = rowEl && off.rows[rowEl.dataset.key];
    if (act === 'start') startJob(row);
    else if (act === 'cancel') cancelJob(row);
    else if (act === 'clear') onClearClick();
    else if (act === 'asr') onAsrClick(btn);
  }

  // 在 afterEl 后面插入离线下载卡；也可供其他页面显式调用
  function mountOfflineCard(afterEl) {
    if (!afterEl || !afterEl.parentNode) return null;
    injectOfflineStyle();
    var card = document.createElement('div');
    card.className = 'pln-card pwa-off-card';
    card.id = 'pwa-off-card';
    card.innerHTML = OFF_CARD_HTML;
    card.addEventListener('click', onOfflineCardClick);
    afterEl.parentNode.insertBefore(card, afterEl.nextSibling);
    off.card = card;
    subscribeAsr();
    renderAll();
    refreshOfflineStatus();
    return card;
  }

  // feat-plan.js 每次显示「学习计划」都会整页重绘，提醒卡出现时把离线下载卡挂到它后面
  function autoMountOfflineCard() {
    if (off.card && off.card.isConnected) return;
    var anchor = document.getElementById('pln-rem-install');
    var reminderCard = anchor && anchor.closest ? anchor.closest('.pln-card') : null;
    if (reminderCard) mountOfflineCard(reminderCard);
  }

  function watchForSettingsCard() {
    // iPhone 独立 App（运行时注入 window.__NCE_APP__）里资源已全部打包、也没有 Service Worker，
    // 不需要离线下载卡；网页版没有这个变量，行为不变
    if (window.__NCE_APP__) return;
    var root = document.getElementById('feat-plan') || document.body;
    if (!root || typeof MutationObserver !== 'function') return;
    new MutationObserver(autoMountOfflineCard).observe(root, { childList: true, subtree: true });
    autoMountOfflineCard();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchForSettingsCard);
  else watchForSettingsCard();

  window.addEventListener('offline', function () {
    if (off.activeJob) stopJob(off.activeJob, '网络已断开，下载已暂停：联网后点「继续」接着下载');
    renderAll();
  });
  window.addEventListener('online', renderAll);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('controllerchange', renderAll);
  }
})();
