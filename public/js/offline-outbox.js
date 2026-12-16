'use strict';
// 离线补传队列 NCE.outbox：练习记录提交失败（断网 / 本机服务连不上）时暂存到 localStorage，
// 联网或服务恢复后按入队顺序重放。每条记录带 clientId，服务端用 lib/client-dedupe.js 去重，
// 所以重放多次也只记一次。
//
// 用法：
//   NCE.outbox.post(url, body, { kind, label, queuedMsg, silent })
//     → Promise<{ queued: false, data, clientId }>  服务端已处理
//     → Promise<{ queued: true, clientId }>         网络失败，已入队，稍后自动补传
//     → reject(Error{status})                       服务端明确返回 4xx/5xx（业务错误），不入队
//   NCE.outbox.onSynced(fn)    每次补传结束回调 fn({ synced, dropped, remaining, items })，items 为成功补传的记录
//   NCE.outbox.pending(kind)   当前积压条数（kind 可选）
//   NCE.outbox.flush()         立即尝试补传
// 补传时机：页面加载后、online 事件、页面重新可见、有积压时每 30 秒重试一次。
// 补传时服务端返回 4xx 的记录会被丢弃（数据本身无效，重试也不会成功），并在控制台留痕；5xx 保留，下次再试。
(function () {
  var NCE = window.NCE;
  if (!NCE) return;

  var MAX_ITEMS = 500;
  var RETRY_MS = 30000;
  var FIRST_FLUSH_DELAY_MS = 1500;

  // 档案 id 与 profile-store.js 一致：来自后端 cookie nce_pid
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
      console.error('[outbox] 写入离线队列失败（存储已满或被禁用），本条记录无法暂存', e);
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

  // 发一次 POST。网络失败时 fetch 直接 reject（无 status）；服务端报错时 reject 并带上 status
  function send(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(function (r) {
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
    });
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
    };
    var q = read();
    q.push(item);
    if (q.length > MAX_ITEMS) {
      console.warn('[outbox] 离线队列超过 ' + MAX_ITEMS + ' 条，丢弃最早的 ' + (q.length - MAX_ITEMS) + ' 条');
      q = q.slice(-MAX_ITEMS);
    }
    if (!write(q)) return null;
    scheduleRetry();
    return item;
  }

  function post(url, body, opts) {
    opts = opts || {};
    var payload = Object.assign({}, body, { clientId: newClientId(), clientTs: Date.now() });

    function queueIt() {
      var item = enqueue(url, payload, opts);
      if (!item) return Promise.reject(new Error('离线记录保存失败'));
      if (!opts.silent && NCE.toast) NCE.toast(opts.queuedMsg || '已离线保存，联网后自动同步', 'warn');
      return { queued: true, clientId: item.clientId };
    }

    // 已有积压时直接排到队尾，保证记录按发生顺序到达服务端
    if (read().length) {
      var res = queueIt();
      flush();
      return Promise.resolve(res);
    }
    return send(url, payload).then(
      function (data) { return { queued: false, data: data, clientId: payload.clientId }; },
      function (err) {
        if (err && err.status) throw err; // 服务端明确拒绝：业务错误，不入队
        return queueIt();
      }
    );
  }

  function flush() {
    if (flushing) return flushing;
    var initial = read();
    if (!initial.length) return Promise.resolve({ synced: 0, dropped: 0, remaining: 0, items: [] });

    var done = {}; // clientId → true（成功或丢弃，需移出队列）
    var syncedItems = [];
    var dropped = 0;
    var stoppedOnFailure = false;

    function step(i) {
      if (i >= initial.length) return Promise.resolve();
      var item = initial[i];
      return send(item.url, item.body).then(
        function () {
          done[item.clientId] = true;
          syncedItems.push(item);
          return step(i + 1);
        },
        function (err) {
          if (err && err.status >= 400 && err.status < 500) {
            console.warn('[outbox] 服务端拒收离线记录，已丢弃', item, err.message);
            done[item.clientId] = true;
            dropped++;
            return step(i + 1);
          }
          // 网络失败或 5xx：停在这里，保持顺序，稍后重试
          stoppedOnFailure = true;
          return null;
        }
      );
    }

    flushing = step(0)
      .then(function () {
        // 补传期间可能有新记录入队：重新读一次，只移除已处理的
        var remain = read().filter(function (it) { return !done[it.clientId]; });
        write(remain);
        // 剩下的是补传期间新入队的记录且通路正常：马上再补一轮；否则等重试
        if (remain.length && !stoppedOnFailure) setTimeout(flush, 0);
        else if (remain.length) scheduleRetry();
        var result = { synced: syncedItems.length, dropped: dropped, remaining: remain.length, items: syncedItems };
        if (result.synced && NCE.toast) NCE.toast('已同步 ' + result.synced + ' 条离线练习记录', 'ok');
        syncListeners.forEach(function (fn) {
          try { fn(result); } catch (e) { console.error('[outbox] onSynced 回调出错', e); }
        });
        return result;
      })
      .catch(function (e) {
        console.error('[outbox] 补传过程出错', e);
        scheduleRetry();
        return { synced: syncedItems.length, dropped: dropped, remaining: read().length, items: syncedItems };
      })
      .then(function (result) {
        flushing = null;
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
