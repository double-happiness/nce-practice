'use strict';
// NCEStore：轻量 UI 学习状态存储（最近学习课/已学/已掌握/听写成绩与断点）。
// 服务器为准（/api/ui-state，按档案隔离，跨浏览器一致、可备份），
// localStorage 作离线兜底镜像（key 按档案加前缀，档案 id 来自后端 cookie: nce_pid）。
// 例外：离线时写入、还没送到服务器的键记为「待同步」，联网后补推；补推成功前加载服务器状态时
// 这些键保留本地值，避免离线期间的修改（如情景对话书签）被服务器旧值覆盖。
// 必须在 app.js 及各 feat 脚本之前加载；读写方须先 await NCEStore.ready。
(function () {
  var KEYS = [
    'nce-last-lesson',
    'nce-viewed-lessons',
    'nce-mastered-lessons',
    'nce-checkin-lessons',
    'nce-onboarded',
    'dct-best',
    'dct-last',
    'dct-pos',
    'nce-wordhub-tab',
    'nce-dict-book',
    'nce-dict-history',
    'nce-last-dialogue',
  ];

  function readPid() {
    try {
      var m = document.cookie.match(/(?:^|;\s*)nce_pid=([^;]+)/);
      return m ? decodeURIComponent(m[1]) : 'default';
    } catch (e) {
      return 'default';
    }
  }
  var pid = readPid();
  // default 档案不加前缀：兼容档案功能上线前的旧数据，也让旧数据可被迁移上服务器
  function lsKey(k) { return pid === 'default' ? k : pid + ':' + k; }

  function mirrorRead(k) {
    try {
      var raw = localStorage.getItem(lsKey(k));
      return raw == null ? undefined : JSON.parse(raw);
    } catch (e) {
      return undefined;
    }
  }
  function mirrorWrite(k, v) {
    try { localStorage.setItem(lsKey(k), JSON.stringify(v)); } catch (e) { /* 隐私模式下不可用 */ }
  }
  function mirrorRemove(k) {
    try { localStorage.removeItem(lsKey(k)); } catch (e) { /* ignore */ }
  }

  // 先用本地镜像同步填充缓存（旧数据/离线兜底），服务器数据到达后以服务器为准
  var cache = {};
  KEYS.forEach(function (k) {
    var v = mirrorRead(k);
    if (v !== undefined && v !== null) cache[k] = v;
  });

  // ---------- 待同步标记：值在 cache / 本地镜像里，这里只记键名 ----------
  var PENDING_KEY = lsKey('nce-store-pending');
  var RETRY_MS = 30000;
  var retryTimer = null;
  var flushing = null;

  function readPending() {
    try {
      var arr = JSON.parse(localStorage.getItem(PENDING_KEY) || '[]');
      return Array.isArray(arr) ? arr.filter(function (k) { return KEYS.indexOf(k) >= 0; }) : [];
    } catch (e) {
      return [];
    }
  }
  function writePending(list) {
    try {
      if (list.length) localStorage.setItem(PENDING_KEY, JSON.stringify(list));
      else localStorage.removeItem(PENDING_KEY);
    } catch (e) {
      console.warn('[NCEStore] 记录待同步标记失败（浏览器存储不可用）', e);
    }
  }
  function scheduleRetry() {
    if (retryTimer) return;
    retryTimer = setTimeout(function () {
      retryTimer = null;
      flushPending();
    }, RETRY_MS);
  }
  function markPending(keys) {
    var cur = readPending();
    keys.forEach(function (k) {
      if (cur.indexOf(k) < 0) cur.push(k);
    });
    writePending(cur);
    scheduleRetry();
  }
  // 推送成功：只清掉「送上去的值仍是当前值」的键；推送期间又被改过的键继续待同步
  function clearPending(patch) {
    var cur = readPending();
    if (!cur.length) return;
    writePending(cur.filter(function (k) {
      if (!Object.prototype.hasOwnProperty.call(patch, k)) return true;
      return JSON.stringify(cache[k]) !== JSON.stringify(patch[k]);
    }));
  }
  function dropPending(keys) {
    var cur = readPending();
    if (cur.length) writePending(cur.filter(function (k) { return keys.indexOf(k) < 0; }));
  }

  function push(patch) {
    var keys = Object.keys(patch);
    return fetch('/api/ui-state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }).then(
      function (r) {
        if (r.ok) {
          clearPending(patch);
          return;
        }
        if (r.status >= 500) {
          markPending(keys);
          console.warn('[NCEStore] 服务器暂时出错（' + r.status + '），已记为待同步，稍后自动补推');
          return;
        }
        // 4xx：服务器不接受这些键，重试也不会成功
        dropPending(keys);
        console.warn('[NCEStore] 服务器拒收状态同步（' + r.status + '）', keys);
      },
      function (e) {
        markPending(keys);
        console.warn('[NCEStore] 同步到服务器失败，已记为待同步（数据在本地镜像中），联网后自动补推', e);
      }
    );
  }

  // 把待同步的键按当前值补推一次
  function flushPending() {
    if (flushing) return flushing;
    var keys = readPending();
    if (!keys.length) return Promise.resolve();
    var patch = {};
    keys.forEach(function (k) {
      if (cache[k] !== undefined) patch[k] = cache[k];
    });
    if (!Object.keys(patch).length) {
      writePending([]);
      return Promise.resolve();
    }
    flushing = push(patch).then(
      function () { flushing = null; },
      function () { flushing = null; }
    );
    return flushing;
  }

  window.addEventListener('online', flushPending);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') flushPending();
  });

  var ready = fetch('/api/ui-state')
    .then(function (r) {
      // 离线时 SW 无缓存会返回 503 { error }：那不是服务器状态，不能拿它覆盖（清空）本地镜像
      if (!r.ok) throw new Error('读取 /api/ui-state 失败（' + r.status + '）');
      return r.json();
    })
    .then(function (server) {
      var pending = readPending();
      // 服务器完全为空 → 首次启用，把本地旧数据一次性迁移上去；
      // 服务器非空 → 一律以服务器为准，镜像同步成服务器状态（含删除服务器没有的键，
      // 避免恢复备份后被本地旧镜像"复活"已删数据）。
      if (!Object.keys(server).length) {
        if (Object.keys(cache).length) return push(cache);
        return;
      }
      KEYS.forEach(function (k) {
        if (pending.indexOf(k) >= 0) return; // 待同步：保留本地值，下面补推
        if (server[k] !== undefined && server[k] !== null) {
          cache[k] = server[k];
          mirrorWrite(k, server[k]);
        } else {
          delete cache[k];
          mirrorRemove(k);
        }
      });
      if (pending.length) flushPending();
    })
    .catch(function (e) {
      console.warn('[NCEStore] 读取服务器状态失败，本次使用本地镜像', e);
    });

  window.NCEStore = {
    profileId: pid,
    ready: ready,
    get: function (k) { return cache[k]; },
    set: function (k, v) {
      cache[k] = v;
      mirrorWrite(k, v);
      push((function () { var p = {}; p[k] = v; return p; })());
    },
  };
})();
