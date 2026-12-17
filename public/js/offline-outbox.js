'use strict';
// 离线补传队列 NCE.outbox：练习记录提交失败（断网 / 本机服务连不上）时暂存到 localStorage，
// 联网或服务恢复后按入队顺序重放。每条记录带 clientId，服务端用 lib/client-dedupe.js 去重，
// 所以重放多次也只记一次。
//
// 用法：
//   NCE.outbox.post(url, body, { kind, label, queuedMsg, silent })
//     → Promise<{ queued: false, data, clientId }>  服务端已处理
//     → Promise<{ queued: true, clientId }>         网络失败或超时，已入队，稍后自动补传
//     → reject(Error{status})                       服务端明确返回 4xx/5xx（业务错误），不入队
//   NCE.outbox.onSynced(fn)    每次补传结束回调 fn({ synced, dropped, remaining, items })，items 为成功补传的记录
//   NCE.outbox.pending(kind)   当前积压条数（kind 可选）
//   NCE.outbox.flush()         立即尝试补传
// 补传时机：页面加载后、online 事件、页面重新可见、有积压时每 30 秒重试一次。
// 补传失败的处理：
//   - 网络失败 / 超时：停在这一条，保持顺序，稍后重试（不计次数）
//   - 400/404/410/413/422：记录本身无效，重放也不会成功 → 丢弃，弹提示并在控制台留痕
//   - 其余状态码（408 超时、429 限流、5xx 等）：保留重试；同一条累计失败 MAX_ATTEMPTS 次后丢弃，
//     避免一条坏记录永久堵住后面的队列
// 多标签页：队列的读-改-写用 Web Locks（navigator.locks）串行化，补传同一时间只在一个标签页进行；
// 浏览器不支持 Web Locks 时退化为无锁（重复发送由服务端 clientId 去重兜底）。
(function () {
  var NCE = window.NCE;
  if (!NCE) return;

  var MAX_ITEMS = 500;
  var RETRY_MS = 30000;
  var FIRST_FLUSH_DELAY_MS = 1500;
  var SEND_TIMEOUT_MS = 10000; // 半通网络（如需要网页登录的 Wi-Fi）下请求可能一直挂着，超时按网络失败处理
  var MAX_ATTEMPTS = 10;
  var PERMANENT_REJECT = { 400: true, 404: true, 410: true, 413: true, 422: true };

  // 档案 id 与 profile-store.js 一致：来自后端 cookie nce_pid（切换档案会整页刷新，加载时取一次即可）
  function readPid() {
    try {
      var m = document.cookie.match(/(?:^|;\s*)nce_pid=([^;]+)/);
      return m ? decodeURIComponent(m[1]) : 'default';
    } catch (e) {
      return 'default';
    }
  }
  var pid = (window.NCEStore && window.NCEStore.profileId) || readPid();
  var STORAGE_KEY = 'nce-outbox:' + pid;
  var QUEUE_LOCK = 'nce-outbox-queue:' + pid;
  var FLUSH_LOCK = 'nce-outbox-flush:' + pid;
  var hasLocks = !!(navigator.locks && typeof navigator.locks.request === 'function');

  // 串行执行一段队列读-改-写（跨标签页）
  function withQueueLock(fn) {
    if (!hasLocks) return Promise.resolve().then(fn);
    return navigator.locks.request(QUEUE_LOCK, function () { return fn(); });
  }

  function read() {
    try {
      var arr = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      console.warn('[outbox] 读取离线队列失败，按空队列处理', e);
      return [];
    }
  }

  function write(arr) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(arr));
      return true;
    } catch (e) {
      console.error('[outbox] 写入离线队列失败（存储已满或被禁用）', e);
      if (NCE.toast) NCE.toast('离线记录保存失败：浏览器存储已满或被禁用', 'bad');
      return false;
    }
  }

  // 服务端校验规则：/^[A-Za-z0-9_-]{8,64}$/
  function newClientId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID().replace(/-/g, '');
    }
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 8);
  }

  // 发一次 POST。网络失败 / 超时时 reject 且不带 status；服务端报错时 reject 并带上 status
  function send(url, body) {
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, SEND_TIMEOUT_MS) : null;
    function done() {
      if (timer) clearTimeout(timer);
    }
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl ? ctrl.signal : undefined,
    })
      .then(function (r) {
        return r
          .json()
          .catch(function () { return {}; })
          .then(function (j) {
            if (!r.ok) {
              var err = new Error((j && j.error) || '请求失败（' + r.status + '）');
              err.status = r.status;
              throw err;
            }
            return j;
          });
      })
      .then(
        function (j) { done(); return j; },
        function (err) {
          done();
          if (err && err.name === 'AbortError') {
            var timeout = new Error('请求超时（' + SEND_TIMEOUT_MS / 1000 + ' 秒）');
            timeout.timeout = true;
            throw timeout; // 不带 status：按网络失败处理
          }
          throw err;
        }
      );
  }

  var syncListeners = [];
  var flushing = null;
  var retryTimer = null;

  function scheduleRetry() {
    if (retryTimer) return;
    retryTimer = setTimeout(function () {
      retryTimer = null;
      flush();
    }, RETRY_MS);
  }

  // 入队（异步，跨标签页串行）。返回 Promise<item | null>，null 表示存储写入失败
  function enqueue(url, body, opts) {
    opts = opts || {};
    var payload = Object.assign({}, body);
    if (!payload.clientId) payload.clientId = newClientId();
    if (!payload.clientTs) payload.clientTs = Date.now();
    var item = {
      clientId: payload.clientId,
      url: url,
      body: payload,
      kind: opts.kind || '',
      label: opts.label || '',
      ts: Date.now(),
      attempts: 0,
    };
    return withQueueLock(function () {
      var q = read();
      q.push(item);
      if (q.length > MAX_ITEMS) {
        console.warn('[outbox] 离线队列超过 ' + MAX_ITEMS + ' 条，丢弃最早的 ' + (q.length - MAX_ITEMS) + ' 条');
        q = q.slice(-MAX_ITEMS);
      }
      return write(q) ? item : null;
    }).then(function (saved) {
      if (saved) scheduleRetry();
      return saved;
    });
  }

  function post(url, body, opts) {
    opts = opts || {};
    var payload = Object.assign({}, body, { clientId: newClientId(), clientTs: Date.now() });

    function queueIt() {
      return enqueue(url, payload, opts).then(function (item) {
        if (!item) throw new Error('离线记录保存失败');
        if (!opts.silent && NCE.toast) NCE.toast(opts.queuedMsg || (window.__NCE_APP__ ? '已暂存，稍后自动保存' : '已离线保存，联网后自动同步'), 'warn');
        return { queued: true, clientId: item.clientId };
      });
    }

    // 已有积压时直接排到队尾，保证记录按发生顺序到达服务端
    if (read().length) {
      return queueIt().then(function (res) {
        flush();
        return res;
      });
    }
    return send(url, payload).then(
      function (data) { return { queued: false, data: data, clientId: payload.clientId }; },
      function (err) {
        if (err && err.status) throw err; // 服务端明确拒绝：业务错误，不入队
        return queueIt();
      }
    );
  }

  // 依次补传快照里的记录，返回各条的处理结果（不改队列）
  function sendAll(snapshot) {
    var outcome = { done: {}, synced: [], dropped: [], failedId: null, stoppedOnFailure: false };
    function step(i) {
      if (i >= snapshot.length) return Promise.resolve(outcome);
      var item = snapshot[i];
      return send(item.url, item.body).then(
        function () {
          outcome.done[item.clientId] = true;
          outcome.synced.push(item);
          return step(i + 1);
        },
        function (err) {
          var status = err && err.status;
          var attempts = (item.attempts || 0) + (status ? 1 : 0);
          if (status && (PERMANENT_REJECT[status] || attempts >= MAX_ATTEMPTS)) {
            console.warn('[outbox] 服务端拒收离线记录，已丢弃（状态 ' + status + '，第 ' + attempts + ' 次）', item, err.message);
            outcome.done[item.clientId] = true;
            outcome.dropped.push(item);
            return step(i + 1);
          }
          // 网络失败 / 超时 / 可重试的状态码：停在这一条，保持顺序，稍后重试
          if (status) outcome.failedId = item.clientId;
          outcome.stoppedOnFailure = true;
          return outcome;
        }
      );
    }
    return step(0);
  }

  // 补传结果写回队列：移除已处理的，给失败的那条累计次数（在锁内读最新队列，不覆盖别的标签页新入队的记录）
  function commit(outcome) {
    return withQueueLock(function () {
      var remain = read()
        .filter(function (it) { return !outcome.done[it.clientId]; })
        .map(function (it) {
          if (it.clientId !== outcome.failedId) return it;
          return Object.assign({}, it, { attempts: (it.attempts || 0) + 1 });
        });
      write(remain);
      return remain.length;
    });
  }

  function runFlush() {
    var snapshot = read();
    if (!snapshot.length) return Promise.resolve({ synced: 0, dropped: 0, remaining: 0, items: [] });
    return sendAll(snapshot).then(function (outcome) {
      return commit(outcome).then(function (remaining) {
        // 剩下的是补传期间新入队的记录且通路正常：马上再补一轮；否则等重试
        if (remaining && !outcome.stoppedOnFailure) setTimeout(flush, 0);
        else if (remaining) scheduleRetry();
        var result = {
          synced: outcome.synced.length,
          dropped: outcome.dropped.length,
          remaining: remaining,
          items: outcome.synced,
        };
        if (result.synced && NCE.toast) NCE.toast('已同步 ' + result.synced + ' 条离线练习记录', 'ok');
        if (result.dropped && NCE.toast) {
          NCE.toast('有 ' + result.dropped + ' 条离线记录被服务端拒收（数据无效或多次失败），已丢弃', 'warn');
        }
        syncListeners.forEach(function (fn) {
          try { fn(result); } catch (e) { console.error('[outbox] onSynced 回调出错', e); }
        });
        return result;
      });
    });
  }

  function flush() {
    if (flushing) return flushing;
    if (!read().length) return Promise.resolve({ synced: 0, dropped: 0, remaining: 0, items: [] });
    var skipped = { synced: 0, dropped: 0, remaining: read().length, items: [], skipped: true };
    var task = hasLocks
      // 同一时间只让一个标签页补传；拿不到锁说明别的标签页正在补，本页直接跳过
      ? navigator.locks.request(FLUSH_LOCK, { ifAvailable: true }, function (lock) {
          return lock ? runFlush() : skipped;
        })
      : runFlush();
    flushing = Promise.resolve(task)
      .catch(function (e) {
        console.error('[outbox] 补传过程出错', e);
        scheduleRetry();
        return { synced: 0, dropped: 0, remaining: read().length, items: [], error: e };
      })
      .then(function (result) {
        flushing = null;
        if (result && result.skipped) scheduleRetry();
        return result;
      });
    return flushing;
  }

  function pending(kind) {
    var q = read();
    if (!kind) return q.length;
    return q.filter(function (it) { return it.kind === kind; }).length;
  }

  function onSynced(fn) {
    if (typeof fn === 'function') syncListeners.push(fn);
  }

  window.addEventListener('online', flush);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') flush();
  });
  setTimeout(flush, FIRST_FLUSH_DELAY_MS);

  NCE.outbox = {
    post: post,
    enqueue: enqueue,
    flush: flush,
    pending: pending,
    onSynced: onSynced,
    newClientId: newClientId,
  };
})();
