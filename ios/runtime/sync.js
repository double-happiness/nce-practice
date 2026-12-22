'use strict';
// sync.js —— 和电脑（Mac 网页版）同步学习数据：登录、一轮同步的流程、什么时候自动同步。
//
// 一轮同步：读本机数据 → 找到登录时的那台电脑 → 把数据发过去合并 → 把合并结果应用到本机。
// 合并由电脑（/api/sync/exchange）和本机接口（/api/sync/apply）做，这里只管流程；
// 局域网请求走原生 sync.request，本机读写走页面的 fetch（boot.js 已换成本地接口，与其他请求一起串行）。
//
// 自动触发：启动就绪、回到前台、学习数据写入后静默 20 秒。失败不弹窗也不定时重试，等下一次触发。
// 自测启动（-selftest，页面里有 __NCE_SELFTEST__）时不自动同步。
//
// 页面接口：window.__NCE_APP__.sync（有原生桥时才有），同步卡片（public/js/feat-sync.js）用它：
//   getState()                 { loggedIn, busy, serverName, profileName, base, lastSyncAt, lastError }
//   login({ address, code })   登录并立刻同步一次，返回 Promise<state>；登录失败 reject（带 code、中文 message），
//                              登录成功但随后的同步失败不算登录失败，原因在 state.lastError
//   setAddress(address)        电脑地址变了时改地址，不用重新登录：先核对是登录时的那台电脑，不是就 reject、不改；
//                              改好后立刻同步一次，返回 Promise<state>
//   sync({ reason })           返回 Promise<{ changed, reason, error }>，不会 reject：失败时 error 是 { code, message }。
//                              正在同步时再调，本轮结束后补跑一轮，返回的是同一个 Promise，changed 是两轮合起来的
//   logout()                   只删本机的登录信息，不动学习数据
//   onChange(fn)               状态变化时调用 fn(state, result)；result 只在一次同步结束时有（同 sync 的返回值），
//                              自动同步改了哪些数据也从这里知道。返回取消订阅函数
//   defaultHost()              构建时写进 App 的电脑地址，没有则为空字符串
//
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.sync 并自动安装；Node 里 module.exports（scripts/test-app-sync.js 用）。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
    return;
  }
  (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).sync = api;
  api.autoInstall(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const DEFAULT_PORT = 3737;
  const WRITE_DELAY_MS = 5000; // 太长的话，学完马上切走就来不及送出
  const HELLO_TIMEOUT_MS = 3000;
  // 首次登录时系统会弹「本地网络」权限框，请求要等用户点完才有结果，不能用同步时的短超时
  const LOGIN_TIMEOUT_MS = 20000;
  const EXCHANGE_TIMEOUT_MS = 60000;
  // 桥的超时要比原生的长，让原生先报出具体原因
  const BRIDGE_MARGIN_MS = 5000;
  const DEFAULT_DEVICE_NAME = 'iPhone';
  const SYNC_API_RE = /\/api\/sync(?:\/|$)/i;
  const PROFILE_CHANGE_RE = /\/api\/profile\/(?:switch|create|remove)(?:[/?#]|$)/i;

  function syncError(code, message) {
    return Object.assign(new Error(message), { code });
  }

  function describeError(e) {
    return { code: (e && e.code) || 'E_UNKNOWN', message: (e && e.message) || String(e) };
  }

  // 全角字母、数字、标点转半角，去掉空白和零宽字符
  function toHalfWidth(value) {
    return String(value == null ? '' : value)
      .normalize('NFKC')
      .replace(/。/g, '.')
      .replace(/[\s\u200b-\u200f\u2060\ufeff]/g, '');
  }

  // 「192.168.1.5」「http://xxx.local:3737/」等 → http://主机:端口。能不能访问（只许局域网）由原生判断
  function normalizeAddress(address) {
    const text = toHalfWidth(address).replace(/^https?:\/*/i, '').replace(/[/?#].*$/, '');
    if (!text) throw syncError('E_ADDRESS', '请输入电脑地址');
    const match = /^([a-z0-9_-]+(?:\.[a-z0-9_-]+)*)\.?(?::(\d*))?$/i.exec(text);
    const port = match && match[2] ? Number(match[2]) : DEFAULT_PORT;
    if (!match || port < 1 || port > 65535) {
      throw syncError('E_ADDRESS', '电脑地址不对，应该像 192.168.1.5 或 xxx.local');
    }
    return 'http://' + match[1].toLowerCase() + ':' + port;
  }

  function normalizeCode(code) {
    const text = toHalfWidth(code).replace(/-/g, '');
    if (!/^\d{6}$/.test(text)) throw syncError('E_CODE', '登录码是 6 位数字，请照电脑上显示的输入');
    return text;
  }

  // App 页面不一定算安全上下文，那时没有 randomUUID，用 getRandomValues 组装 v4（与 node-shims.js 一致）
  function createDeviceId(webCrypto) {
    if (typeof webCrypto.randomUUID === 'function') return webCrypto.randomUUID();
    const bytes = webCrypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  }

  function install(win, options) {
    const writeDelayMs = (options && options.writeDelayMs) || WRITE_DELAY_MS;
    const app = win.__NCE_APP__;
    const bridge = app.bridge;
    const listeners = [];
    let link = null; // 本机保存的登录信息；loaded 之前不知道有没有登录
    let loaded = false;
    let started = false;
    let loggingIn = false;
    let running = null;
    let again = false;
    let writeTimer = null;
    let linkEpoch = 0; // 登录、退出登录时加一：还在跑的那轮用的是旧登录信息，不能再写入
    let profileRequests = 0; // 正在处理的切换 / 新建 / 删除档案请求数

    // 只写错误码和说明，不写请求内容：里面有 token
    function warn(text) {
      if (win.console) win.console.warn('[sync] ' + text);
    }

    // 切换档案的请求已发出，或已成功但页面还没刷新
    function profileChanging() {
      return profileRequests > 0 || (!!win.NCEStore && !!app.profileId && win.NCEStore.profileId !== app.profileId);
    }

    // ---------- 本机接口 ----------
    async function localRequest(path, body) {
      const init = body && {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      };
      const res = await win.fetch(path, init);
      const reply = await res.json().catch(() => null); // 不是 JSON 时按状态码或下面的检查报错
      if (!res.ok) throw syncError((reply && reply.code) || 'E_LOCAL', (reply && reply.error) || '本机保存失败（HTTP ' + res.status + '）');
      if (!reply) throw syncError('E_LOCAL', '本机接口返回的内容不对');
      return reply;
    }

    async function patchLink(patch) {
      await localRequest('/api/sync/link', { patch });
      link = Object.assign({}, link, patch);
    }

    // ---------- 电脑接口 ----------
    async function remoteRequest(base, path, { method = 'GET', headers = {}, body, timeoutMs }) {
      const args = { url: base + path, method, headers, timeoutMs };
      if (body) {
        args.headers = Object.assign({ 'Content-Type': 'application/json' }, headers);
        args.body = JSON.stringify(body);
      }
      const reply = await bridge.call('sync.request', args, { timeoutMs: timeoutMs + BRIDGE_MARGIN_MS });
      let data = null;
      try {
        data = JSON.parse(reply.body);
      } catch (e) {
        // 不是 JSON（例如地址是路由器的网页）：data 为 null，由调用方按「内容不对」处理
      }
      return { status: reply.status, data };
    }

    function remoteFailure(reply) {
      const data = reply.data || {};
      return syncError(data.code || 'E_SERVER', data.error || '电脑返回了错误（HTTP ' + reply.status + '）');
    }

    async function hello(base, timeoutMs) {
      const { status, data } = await remoteRequest(base, '/api/sync/hello', { timeoutMs });
      if (status !== 200 || !data || data.app !== 'nce') {
        throw syncError('E_NOT_NCE', '这个地址上没有找到英语学习库，请核对地址；电脑上的版本太旧也会这样');
      }
      if (data.sync !== 1) throw syncError('E_VERSION', '电脑和 App 的同步版本不一致，请把两边都更新到最新');
      return data;
    }

    // 依次试上次能用的地址和备用地址。先核对是登录时的那台电脑，再发数据和 token
    async function findServer(saved) {
      let problem = null;
      for (const base of new Set([saved.base].concat(saved.addresses || []))) {
        try {
          const info = await hello(base, HELLO_TIMEOUT_MS);
          if (info.serverId === saved.serverId) return base;
          problem = syncError('E_OTHER_SERVER', '找到的不是登录时的那台电脑，请重新登录');
        } catch (e) {
          if (e.code === 'E_DENIED') throw e; // 系统不让访问本地网络，换地址也没用
          warn('连不上 ' + base + '（' + describeError(e).code + '）');
        }
      }
      throw problem || syncError('E_OFFLINE', '连不上电脑。可能是电脑的地址变了，也可能是学习库没开，或和手机不在同一个 Wi-Fi');
    }

    async function exchange(base, saved, data) {
      const reply = await remoteRequest(base, '/api/sync/exchange', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + saved.token },
        body: { ackId: saved.ackId || null, data },
        timeoutMs: EXCHANGE_TIMEOUT_MS,
      });
      if (reply.status === 401) throw syncError('E_LOGIN', '登录已失效，请重新登录');
      if (reply.status !== 200) throw remoteFailure(reply);
      const result = reply.data;
      if (!result || !result.id || !result.data || typeof result.data !== 'object') {
        throw syncError('E_BAD_REPLY', '电脑返回的同步结果不完整');
      }
      return result;
    }

    function usableAddresses(addresses) {
      return (Array.isArray(addresses) ? addresses : []).filter(function (address) {
        try {
          return normalizeAddress(address) === address;
        } catch (e) {
          warn('电脑给的地址不能用，已忽略：' + address);
          return false;
        }
      });
    }

    // ---------- 同步 ----------
    // 同时只跑一轮；跑的时候又有触发，就在这一轮之后再跑一轮，保证最后一次用的是最新数据
    function sync(request) {
      const reason = (request && request.reason) || 'manual';
      if (running) {
        again = true;
        return running;
      }
      if (loaded && !link) return Promise.resolve({ changed: [], reason, error: null });
      running = (async function () {
        const changed = new Set();
        let error;
        do {
          again = false;
          error = await syncOnce(changed);
        } while (again);
        running = null;
        const result = { changed: Array.from(changed), reason, error };
        notify(result);
        return result;
      })();
      return running;
    }

    // 跑一轮，把有变化的键加进 changed；返回 null 或 { code, message }
    async function syncOnce(changed) {
      const epoch = linkEpoch;
      const profileId = app.profileId;
      // 中途切换了档案或登录信息：这轮的数据和 token 属于之前的，既不能发出去，也不能写进现在的档案
      const outdated = () => epoch !== linkEpoch || profileId !== app.profileId || profileChanging();
      if (outdated()) return null;
      cancelWriteTimer(); // 之前写入的数据这一轮都会读到
      try {
        const local = await localRequest('/api/sync/local');
        if (outdated()) return null;
        link = local.link || null;
        loaded = true;
        if (!link) return null;
        notify();

        const base = await findServer(link);
        if (outdated()) return null;
        const reply = await exchange(base, link, local.data);
        if (outdated()) return null;
        // ackId 由 apply 在写入成功时一并保存，这里不碰：写入失败就还是上一次的
        const applied = await localRequest('/api/sync/apply', { id: reply.id, sent: local.data, result: reply.data });
        (applied.changed || []).forEach((key) => changed.add(key));
        if (outdated()) return null;
        link = Object.assign({}, link, { ackId: reply.id, lastSyncAt: Date.now() });

        const addresses = usableAddresses(reply.addresses);
        await patchLink({ base, addresses: addresses.length ? addresses : link.addresses, lastError: null });
        return null;
      } catch (e) {
        if (outdated()) return null;
        return recordError(describeError(e));
      }
    }

    async function recordError(error) {
      warn('同步失败（' + error.code + '）：' + error.message);
      if (!link) return error;
      const previous = link.lastError;
      link = Object.assign({}, link, { lastError: error });
      // 一直离线时每次触发都是同一个错误，不必反复写盘
      if (previous && previous.code === error.code && previous.message === error.message) return error;
      try {
        await localRequest('/api/sync/link', { patch: { lastError: error } });
      } catch (e) {
        warn('保存同步失败原因时出错：' + describeError(e).message);
      }
      return error;
    }

    // ---------- 登录 ----------
    async function login(request) {
      if (loggingIn) throw syncError('E_BUSY', '正在登录，请稍等');
      const base = normalizeAddress(request && request.address);
      const code = normalizeCode(request && request.code);
      const profileId = app.profileId;
      loggingIn = true;
      notify();
      try {
        const previous = (await localRequest('/api/sync/local')).link;
        const info = await hello(base, LOGIN_TIMEOUT_MS);
        const deviceId = (previous && previous.deviceId) || createDeviceId(win.crypto);
        const reply = await remoteRequest(base, '/api/sync/login', {
          method: 'POST',
          body: { code, deviceId, deviceName: await deviceName() },
          timeoutMs: LOGIN_TIMEOUT_MS,
        });
        if (reply.status !== 200) throw remoteFailure(reply);
        const account = reply.data;
        if (!account || !account.token || !account.serverId || !account.profile) {
          throw syncError('E_BAD_REPLY', '电脑返回的登录结果不完整');
        }
        if (profileId !== app.profileId || profileChanging()) throw syncError('E_PROFILE', '登录途中切换了档案，请重新登录');
        // 重新登录同一个账号时，之前应用过的结果仍然有效；换了账号就从头开始
        const sameAccount =
          !!previous && previous.serverId === account.serverId && !!previous.profile && previous.profile.id === account.profile.id;
        const next = {
          base,
          addresses: usableAddresses(account.addresses),
          serverId: account.serverId,
          serverName: info.name || '',
          profile: account.profile,
          deviceId,
          token: account.token,
          ackId: (sameAccount && previous.ackId) || null,
          lastSyncAt: (sameAccount && previous.lastSyncAt) || null,
          lastError: null,
        };
        linkEpoch++;
        await localRequest('/api/sync/link', { link: next });
        link = next;
        loaded = true;
      } finally {
        loggingIn = false;
        notify();
      }
      await sync({ reason: 'login' });
      return getState();
    }

    async function setAddress(address) {
      if (loggingIn) throw syncError('E_BUSY', '正在登录，请稍等');
      const base = normalizeAddress(address);
      const epoch = linkEpoch;
      const profileId = app.profileId;
      const saved = (await localRequest('/api/sync/local')).link;
      if (!saved) throw syncError('E_LOGIN', '还没有登录');
      const info = await hello(base, HELLO_TIMEOUT_MS);
      if (info.serverId !== saved.serverId) throw syncError('E_OTHER_SERVER', '这个地址是另一台电脑，不是登录时的那台');
      if (epoch !== linkEpoch || profileId !== app.profileId || profileChanging()) {
        throw syncError('E_PROFILE', '途中切换了档案或登录信息，请重试');
      }
      linkEpoch++; // 正在跑的那轮用的是旧地址，作废，由下面的同步补上
      link = saved;
      loaded = true;
      await patchLink({ base });
      await sync({ reason: 'address' });
      return getState();
    }

    async function logout() {
      if (loggingIn) throw syncError('E_BUSY', '正在登录，请稍等');
      linkEpoch++;
      cancelWriteTimer();
      const old = link || (await localRequest('/api/sync/local')).link;
      await localRequest('/api/sync/link', { link: null });
      if (old) dropFromComputer(old); // 不等结果：连不上电脑也能退出
      link = null;
      loaded = true;
      notify();
    }

    // 让电脑把这台手机从已登录设备里去掉；连不上就算了，可以在电脑上手动移除
    async function dropFromComputer(old) {
      try {
        const base = await findServer(old);
        await remoteRequest(base, '/api/sync/logout', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + old.token },
          body: {},
          timeoutMs: LOGIN_TIMEOUT_MS,
        });
      } catch (e) {
        warn('退出登录时没能通知电脑（' + describeError(e).code + '）');
      }
    }

    async function deviceName() {
      try {
        return (await bridge.call('sync.info')).deviceName || DEFAULT_DEVICE_NAME;
      } catch (e) {
        warn('读取手机名称失败：' + describeError(e).message);
        return DEFAULT_DEVICE_NAME;
      }
    }

    async function defaultHost() {
      try {
        return (await bridge.call('sync.info')).defaultHost || '';
      } catch (e) {
        warn('读取默认电脑地址失败：' + describeError(e).message);
        return '';
      }
    }

    // ---------- 状态 ----------
    function getState() {
      const saved = link || {};
      return {
        loggedIn: !!link,
        busy: loggingIn || (!!running && !!link),
        serverName: saved.serverName || '',
        profileName: (saved.profile && saved.profile.name) || '',
        base: saved.base || '',
        lastSyncAt: saved.lastSyncAt || null,
        lastError: saved.lastError || null,
      };
    }

    function notify(result) {
      listeners.slice().forEach(function (fn) {
        try {
          fn(getState(), result);
        } catch (e) {
          warn('页面处理同步状态时出错：' + describeError(e).message);
        }
      });
    }

    function onChange(fn) {
      listeners.push(fn);
      return function () {
        const index = listeners.indexOf(fn);
        if (index >= 0) listeners.splice(index, 1);
      };
    }

    // ---------- 自动触发 ----------
    function autoSync(reason) {
      if (started && !win.__NCE_SELFTEST__) sync({ reason });
    }

    // 学习记录都经 /api 的写请求落盘，在 fetch 外面看一眼有没有写成功（做法同 reminder.js）。
    // /api/sync/ 是同步自己在写，不算，否则会同步个没完
    function watchWrites() {
      const inner = win.fetch;
      win.fetch = function (input, init) {
        const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        const url = String((input && input.url) || input);
        const isWrite = method !== 'GET' && method !== 'HEAD' && url.includes('/api/') && !SYNC_API_RE.test(url);
        if (!isWrite) return inner.apply(this, arguments);
        const changesProfile = PROFILE_CHANGE_RE.test(url);
        if (changesProfile) profileRequests++;
        const result = inner.apply(this, arguments);
        result.then(
          function (res) {
            if (changesProfile) profileRequests--;
            if (res.ok) onWrite();
          },
          function () {
            if (changesProfile) profileRequests--; // 失败由发起请求的一方处理
          }
        );
        return result;
      };
    }

    function onWrite() {
      if (!started || !link || win.__NCE_SELFTEST__) return;
      cancelWriteTimer();
      writeTimer = setTimeout(function () {
        writeTimer = null;
        autoSync('write');
      }, writeDelayMs);
    }

    function cancelWriteTimer() {
      clearTimeout(writeTimer);
      writeTimer = null;
    }

    function start() {
      watchWrites();
      bridge.on('app', function (event) {
        if (event.type === 'foreground') autoSync('foreground');
      });
      // 等页面脚本都跑过再开始，它们才来得及用 onChange 订阅到这次的结果
      const domReady = new Promise(function (resolve) {
        if (win.document.readyState !== 'loading') resolve();
        else win.document.addEventListener('DOMContentLoaded', resolve, { once: true });
      });
      Promise.all([app.ready, domReady]).then(
        function () {
          started = true;
          autoSync('start');
        },
        function () { /* 运行时启动失败：boot.js 已显示错误页，读不到数据，不同步 */ }
      );
    }

    app.sync = { getState, login, setAddress, sync, logout, onChange, defaultHost };
    start();
    return app.sync;
  }

  // 有原生桥和 boot.js 建好的 __NCE_APP__.bridge 才安装；否则什么也不做，页面按电脑版处理
  function autoInstall(win) {
    const handler = win.webkit && win.webkit.messageHandlers && win.webkit.messageHandlers.nce;
    const bridge = win.__NCE_APP__ && win.__NCE_APP__.bridge;
    if (!win.document || !handler || !bridge) return null;
    return install(win);
  }

  return { install, autoInstall, normalizeAddress, normalizeCode, createDeviceId, WRITE_DELAY_MS, HELLO_TIMEOUT_MS };
});
