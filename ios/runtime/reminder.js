'use strict';
// reminder.js —— 每日学习提醒：决定什么时候让原生重排本地通知（设计 §2.3 L3、§7.3.5、§8.4 的 notify.*）。
//
// iOS 本地通知到点时不会运行页面代码，所以要提前把今天和以后的提醒排好；今天达标了再撤掉今天那条。
// 会改变排期的事情发生时就重排：App 启动、回到前台、跨天或改时间、学习数据有写入、改提醒设置。
// 切换档案、导入备份之后页面都会整页刷新，走「App 启动」这条路。
//
// 按当前档案走：设置（NCE.pwa.getReminder）和进度（/api/plan/overview）都取当前档案的；
// 当前档案没开提醒，就把之前档案排的全部撤掉。是否达标用 NCE.pwa.isTodayMet，与网页版提醒是同一处判断。
//
// 页面接口：window.__NCE_APP__.reminder（有原生桥时才有），提醒卡（public/js/feat-plan.js）用它：
//   getState()           { supported, permission, banner, metToday, nextDate, error }
//                        supported：null 还没问过原生；false 原生不支持 notify，卡片应隐藏
//   sync()               按当前设置重排一次，返回 Promise<state>，不会 reject（出错写在 state.error）
//   requestPermission()  没问过时弹系统权限框，返回 Promise<'granted' | 'denied' | 'default'>
//   openSettings()       打开系统设置里本 App 的通知页
//   onChange(fn)         每次重排后调用 fn(state)；返回取消订阅函数
//
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.reminder 并自动安装；Node 里 module.exports（scripts/test-app-reminder.js 用）。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
    return;
  }
  (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).reminder = api;
  api.autoInstall(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const CHANNEL = 'notify';
  const OVERVIEW_URL = '/api/plan/overview';
  const PLAN_HASH = '#plan';
  // 一次提交往往带着几个写请求，稍等一下合并成一次重排；又不能太久，免得用户做完题马上切走时来不及撤
  const WRITE_DELAY_MS = 300;
  const UNSUPPORTED_CODES = ['E_UNKNOWN_OP', 'E_UNSUPPORTED', 'E_NO_BRIDGE'];

  function install(win) {
    const app = win.__NCE_APP__;
    const bridge = app.bridge;
    const listeners = [];
    const state = { supported: null, permission: 'default', banner: true, metToday: false, nextDate: null, error: null };
    let started = false;
    let running = null;
    let again = false;
    let writeTimer = null;

    function warn(text) {
      if (win.console) win.console.warn('[reminder] ' + text);
    }

    // 页面脚本没加载成功时返回 null：读不到设置，就不动已经排好的
    function pageApi() {
      const pwa = win.NCE && win.NCE.pwa;
      return pwa && typeof pwa.getReminder === 'function' && typeof pwa.isTodayMet === 'function' ? pwa : null;
    }

    // 切换档案成功到整页刷新之间，页面读到的设置还是旧档案的，这时不重排
    function profileChanging() {
      return !!win.NCEStore && !!app.profileId && win.NCEStore.profileId !== app.profileId;
    }

    // ---------- 重排 ----------
    // 同时只跑一轮；跑的时候又有触发，就在这一轮之后再跑一轮，保证最后一次用的是最新数据
    function sync() {
      if (running) {
        again = true;
        return running;
      }
      running = (async function () {
        do {
          again = false;
          await syncOnce();
        } while (again);
        running = null;
        listeners.slice().forEach((fn) => fn(getState()));
        return getState();
      })();
      return running;
    }

    async function syncOnce() {
      try {
        const status = await bridge.call('notify.status');
        state.supported = true;
        state.permission = status.permission;
        state.banner = status.banner !== false;
        state.error = null;
        const pwa = pageApi();
        if (!pwa || profileChanging()) return;
        const config = pwa.getReminder();
        state.nextDate = null;
        if (!config.enabled) {
          await bridge.call('notify.cancel');
        } else if (state.permission === 'granted') {
          const metDate = await readMetDate(pwa);
          const reply = await bridge.call('notify.schedule', { time: config.time, metDate: metDate });
          state.nextDate = (reply && reply.nextDate) || null;
        }
      } catch (e) {
        if (UNSUPPORTED_CODES.includes(e.code)) {
          state.supported = false;
          return;
        }
        state.supported = true;
        state.error = { code: e.code || 'E_UNKNOWN', message: e.message };
        warn('重排提醒失败（' + state.error.code + '）：' + e.message);
      }
    }

    // 今天达标时返回今天的日期（取服务端算达标时用的那个日期，跨零点时不会错撤第二天的），否则返回 null。
    // 读不到进度时按没达标处理，与网页版一致：宁可多提醒，不漏
    async function readMetDate(pwa) {
      state.metToday = false;
      try {
        const res = await win.fetch(OVERVIEW_URL);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const overview = await res.json();
        if (!pwa.isTodayMet(overview)) return null;
        state.metToday = true;
        return overview.calendar[overview.calendar.length - 1].date;
      } catch (e) {
        warn('读取今日进度失败，按没达标排提醒：' + e.message);
        return null;
      }
    }

    // ---------- 学习数据变化 ----------
    // 所有学习记录都经 /api 的写请求落盘；fetch 已被 boot.js 换成本地接口，这里只在外面看一眼有没有写成功
    function watchWrites() {
      const inner = win.fetch;
      win.fetch = function (input, init) {
        const result = inner.apply(this, arguments);
        const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        const url = String((input && input.url) || input);
        if (method !== 'GET' && method !== 'HEAD' && url.includes('/api/')) {
          result.then(
            function (res) {
              if (res.ok) onWrite();
            },
            function () { /* 失败由发起请求的一方处理 */ }
          );
        }
        return result;
      };
    }

    function onWrite() {
      if (!started || writeTimer) return;
      writeTimer = setTimeout(flushWrite, WRITE_DELAY_MS);
    }

    function flushWrite() {
      clearTimeout(writeTimer);
      writeTimer = null;
      const pwa = pageApi();
      if (!pwa || state.permission !== 'granted') return;
      const config = pwa.getReminder();
      // 今天的时间已经过了：今天那条早就没了，学习记录不影响以后的
      if (config.enabled && currentTime() < config.time) sync();
    }

    function currentTime() {
      const now = new Date();
      return String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    }

    // ---------- 点通知 ----------
    async function openPlanIfTapped() {
      try {
        const reply = await bridge.call('notify.tapped');
        if (!reply || !reply.tapped) return;
        // 与页面的深链走同一条路：app.js 还没初始化完时由它在最后读取，之后由 hashchange 切换
        if (win.location.hash !== PLAN_HASH) win.location.hash = PLAN_HASH;
        else if (win.NCE && win.NCE.gotoTab) win.NCE.gotoTab('plan');
      } catch (e) {
        if (!UNSUPPORTED_CODES.includes(e.code)) warn('读取「是否点提醒打开」失败：' + e.message);
      }
    }

    // ---------- 页面接口 ----------
    function getState() {
      return Object.assign({}, state);
    }

    function requestPermission() {
      // 要等用户点系统权限框，不设超时
      return bridge.call('notify.request', null, { timeoutMs: 0 }).then(function (status) {
        return status.permission;
      });
    }

    function openSettings() {
      return bridge.call('notify.settings');
    }

    function onChange(fn) {
      listeners.push(fn);
      return function () {
        const index = listeners.indexOf(fn);
        if (index >= 0) listeners.splice(index, 1);
      };
    }

    function start() {
      bridge.on(CHANNEL, function (event) {
        if (!started) return;
        if (event.type === 'tapped') openPlanIfTapped();
        else sync();
      });
      // 做完最后一题马上切走：趁还没被系统挂起，把等着合并的那次先做掉
      bridge.on('app', function (event) {
        if (event.type === 'background' && writeTimer) flushWrite();
      });
      watchWrites();
      const domReady = new Promise(function (resolve) {
        if (win.document.readyState !== 'loading') resolve();
        else win.document.addEventListener('DOMContentLoaded', resolve, { once: true });
      });
      return Promise.all([app.ready, domReady]).then(
        function () {
          started = true;
          openPlanIfTapped();
          return sync();
        },
        function () { /* 运行时启动失败：读不到进度，保留之前排好的提醒 */ }
      );
    }

    const reminder = { getState, sync, requestPermission, openSettings, onChange };
    app.reminder = reminder;
    start();
    return reminder;
  }

  // 有原生桥和 boot.js 建好的 __NCE_APP__.bridge 才安装；否则什么也不做，提醒卡保持隐藏
  function autoInstall(win) {
    const handler = win.webkit && win.webkit.messageHandlers && win.webkit.messageHandlers.nce;
    const bridge = win.__NCE_APP__ && win.__NCE_APP__.bridge;
    if (!win.document || !handler || !bridge) return null;
    return install(win);
  }

  return { install, autoInstall, WRITE_DELAY_MS };
});
