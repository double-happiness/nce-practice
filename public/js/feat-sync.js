'use strict';

// 两台设备同步的界面：「我的 → 数据备份」最上方的卡片，以及数据被同步改动后的刷新提示。
// - 电脑（网页版）：显示地址和登录码、管理已登录的手机；定时查同步版本号 rev（GET /api/sync/status）
// - iPhone App（运行时注入 window.__NCE_APP__.sync）：登录、立即同步、退出登录
// 同步本身不在这里做：电脑在服务端，手机在 App 运行时。
// 设备名、电脑名、出错信息都来自外部，一律用 textContent 显示，不拼 HTML。
(function () {
  const NCE = window.NCE;
  if (!NCE) return;

  const IN_APP = !!window.__NCE_APP__;
  const POLL_MS = 30000; // 查 rev、刷新「几分钟前」的间隔
  const CODE_POLL_MS = 3000; // 登录码有效期间查得勤一些，手机一登录就能看到
  const NOTICE_MS = 12000;
  const NOTICE_GAP_MS = 5 * 60000; // 手机连续学习时每隔几十秒就同步一次，不能每次都弹提示
  const RELOAD_FLAG = 'nce-sync-reloaded';

  // ---------- 样式（沿用备份页的 bk- 前缀；卡片在深色主题里也是浅底）----------
  const style = document.createElement('style');
  style.textContent = `
    .bk-sync p { margin: 0 0 12px; color: #475569; font-size: 14px; line-height: 1.7; }
    .bk-sync ol, .bk-sync-notes { margin: 0 0 14px; padding-left: 20px; color: #475569; font-size: 14px; line-height: 1.8; }
    .bk-sync-notes { margin: 14px 0 0; font-size: 13px; line-height: 1.7; }
    .bk-sync-box { border: 1px solid #e2e8f0; border-radius: 10px; background: #fff; padding: 12px 14px; margin-bottom: 14px; }
    .bk-sync-lbl { font-size: 13px; color: #5a6170; line-height: 1.6; }
    .bk-sync-addr { font: 600 16px/1.7 ui-monospace, SFMono-Regular, Menlo, monospace; color: #1e293b; overflow-wrap: anywhere; user-select: all; }
    .bk-sync-code { font: 700 36px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace; color: #1d4ed8; letter-spacing: .06em; white-space: nowrap; }
    .bk-sync-box .bk-btn { margin-top: 8px; }
    .bk-sync h4 { margin: 0 0 6px; font-size: 14px; color: #111; }
    .bk-sync-dev { display: flex; align-items: center; gap: 12px; padding: 8px 0; border-top: 1px solid #eef2f7; }
    .bk-sync-dev > div { flex: 1; min-width: 0; }
    .bk-sync-dev b { display: block; font-size: 14px; color: #1e293b; overflow-wrap: anywhere; }
    .bk-sync .bk-link { flex: none; padding: 10px 4px; }
    .bk-sync-field { display: block; margin-bottom: 14px; font-size: 14px; color: #334155; }
    .bk-sync-field input { display: block; box-sizing: border-box; width: 100%; margin-top: 6px; padding: 11px 12px;
      border: 1px solid #94a3b8; border-radius: 8px; background: #fff; color: #1e293b; font-size: 16px; }
    .bk-sync-field input:focus { outline: 2px solid #2563eb; outline-offset: 0; border-color: #2563eb; }
    .bk-sync-field input[name=code] { letter-spacing: .2em; font-weight: 600; }
    .bk-sync .bk-rows { margin: 0 0 14px; }
    .bk-sync .bk-rows dd { color: #1e293b; overflow-wrap: anywhere; }
    .bk-sync .bk-warn { margin: 0 0 14px; }
    .bk-sync .bk-warn ul { margin: 4px 0 0; padding-left: 20px; font-size: 13px; }
    .bk-sync .bk-msg:empty { display: none; }
    .toast.bk-sync-toast { display: flex; align-items: center; gap: 12px; box-sizing: border-box; width: min(88vw, 440px);
      max-width: none; border-radius: 14px; padding: 12px 14px 12px 18px; line-height: 1.5; pointer-events: auto; }
    .bk-sync-toast span { flex: 1; }
    .bk-sync-toast button { flex: none; border: 0; border-radius: 8px; padding: 9px 12px; background: #fff; color: #1d4ed8;
      font-size: 14px; font-weight: 600; cursor: pointer; }
  `;
  document.head.appendChild(style);

  // ---------- 小工具 ----------
  function node(tag, cls, ...children) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    e.append(...children.filter((c) => c != null)); // 字符串按纯文本插入
    return e;
  }

  function button(cls, text, onClick) {
    const b = node('button', cls, text);
    b.type = 'button';
    if (onClick) b.onclick = onClick;
    return b;
  }

  const bullets = (cls, items) => node('ul', cls, ...items.map((t) => node('li', '', t)));

  function timeText(at) {
    const t = at ? new Date(at) : null;
    if (!t || Number.isNaN(t.getTime())) return '还没有同步过';
    const minutes = Math.floor((Date.now() - t.getTime()) / 60000);
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return `${minutes} 分钟前`;
    const clock = t.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    if (t.toDateString() === new Date().toDateString()) return `今天 ${clock}`;
    return `${t.getMonth() + 1} 月 ${t.getDate()} 日 ${clock}`;
  }

  // 一行结论 + 可选的下一步
  function showMsg(box, cls, title, steps) {
    box.className = 'bk-msg' + (cls ? ' ' + cls : '');
    box.replaceChildren(title);
    if (steps && steps.length) box.append(bullets('', steps));
  }

  // 内容没变就不重建，免得定时刷新时丢掉键盘焦点
  function renderIfChanged(box, key, build) {
    const sig = JSON.stringify(key);
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    box.replaceChildren(...build().filter(Boolean));
  }

  // 当前页面上的卡片；切走标签页后备份页会整个重建，旧的自动失效
  let card = null;
  const mountedCard = () => (card && card.root.isConnected ? card : null);

  // ---------- 数据变了：提示刷新 ----------
  let lastNoticeAt = 0;
  function showNotice(text) {
    if (Date.now() - lastNoticeAt < NOTICE_GAP_MS) return;
    lastNoticeAt = Date.now();
    let box = document.getElementById('toastBox'); // 与 app.js 的 toast 共用容器
    if (!box) {
      box = node('div');
      box.id = 'toastBox';
      document.body.appendChild(box);
    }
    const el = node('div', 'toast bk-sync-toast', node('span', '', text), button('', '刷新页面', () => location.reload()));
    el.setAttribute('role', 'status');
    box.appendChild(el);
    setTimeout(() => el.remove(), NOTICE_MS);
  }

  // ==================== 电脑版 ====================
  const desktop = {
    status: null, // 最近一次成功的 /api/sync/status
    problem: null, // 拿不到状态的原因：{ kind: 'old' | 'remote' | 'offline' | 'other', text }
    code: null, // { code, expiresAt, known } known：生成登录码时已有的设备
    joined: '', // 刚用登录码登录进来的设备名
  };
  let rev = null; // 页面上的数据对应的同步版本号
  let statusInflight = null;
  let pollTimer = null;
  let pollingOff = false; // 服务端没有同步接口，或不是在本机打开的：这个页面不再轮询
  let applyingRev = false;

  // 不走 NCE.api：它失败时会弹红色提示，后台轮询不能打扰用户
  async function request(path, method) {
    let res;
    try {
      res = await fetch('/api/sync' + path, { method: method || 'GET', cache: 'no-store' });
    } catch (e) {
      throw Object.assign(new Error('连不上学习库服务'), { kind: 'offline', cause: e });
    }
    const body = await res.json().catch(() => null); // 不是 JSON 时按状态码报错
    if (res.ok && body) return body;
    const kind = { 403: 'remote', 404: 'old', 502: 'offline', 503: 'offline', 504: 'offline' }[res.status] || 'other';
    throw Object.assign(new Error((body && body.error) || `请求失败（${res.status}）`), { kind });
  }

  function problemOf(e) {
    const text = {
      old: '学习库服务还是旧版本，没有同步功能。请重启服务，再刷新这个页面。',
      remote: '要在运行学习库的那台电脑上设置同步。请在那台电脑的浏览器里打开 http://localhost:3737 。',
      offline: '连不上学习库服务。请确认它还在运行，然后点「重试」。',
    }[e.kind];
    return { kind: e.kind || 'other', text: text || `读取同步状态失败：${e.message}` };
  }

  function loadStatus() {
    if (statusInflight) return statusInflight;
    statusInflight = request('/status')
      .then(
        (status) => {
          desktop.status = status;
          desktop.problem = null;
          pollingOff = false;
          startPolling();
          noteJoined(status);
          checkRev(status);
        },
        (e) => {
          desktop.problem = problemOf(e);
          if (e.kind === 'old' || e.kind === 'remote') pollingOff = true;
          stopPolling(); // 断网时先停；切回页面时再试
        }
      )
      .finally(() => {
        statusInflight = null;
        renderDesktop();
      });
    return statusInflight;
  }

  // rev 变大 = 手机带来了新数据：先更新 NCEStore，免得页面拿旧值写回去，再提示刷新
  async function checkRev(status) {
    // 别的标签页切换了档案：rev 是另一个档案的，和这个页面无关
    if (status.profile && status.profile.id !== NCEStore.profileId) return;
    if (rev === null) rev = status.rev;
    if (status.rev === rev || applyingRev) return;
    const grew = status.rev > rev;
    applyingRev = true;
    try {
      const result = await NCEStore.reload();
      if (!result.ok) return; // rev 不动，下次轮询再试
      rev = status.rev;
      if (grew) showNotice('已同步手机上的学习记录，刷新页面可看到最新内容');
    } finally {
      applyingRev = false;
    }
  }

  function poll() {
    if (document.visibilityState === 'visible' && !pollingOff) loadStatus();
  }

  function startPolling() {
    if (!pollTimer && document.visibilityState === 'visible') pollTimer = setInterval(poll, POLL_MS);
  }

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  const deviceKey = (d) => `${d.id}|${d.createdAt}`;

  // 登录码用掉了：换成「已登录」
  function noteJoined(status) {
    if (!desktop.code) return;
    const fresh = (status.devices || []).find((d) => !desktop.code.known.has(deviceKey(d)));
    if (!fresh) return;
    desktop.code = null;
    desktop.joined = fresh.name || '手机';
  }

  async function createCode(btn) {
    const c = mountedCard();
    btn.disabled = true;
    try {
      const r = await request('/code', 'POST');
      const known = new Set(((desktop.status && desktop.status.devices) || []).map(deviceKey));
      desktop.code = { code: String(r.code), expiresAt: Number(r.expiresAt), known };
      desktop.joined = '';
      showMsg(c.msg, '', '');
      renderCode();
      tickCode();
      watchCode();
    } catch (e) {
      showMsg(c.msg, 'bad', `没能生成登录码：${problemOf(e).text}`);
    } finally {
      btn.disabled = false;
    }
  }

  let codeTimer = null;
  function tickCode() {
    clearTimeout(codeTimer);
    const c = mountedCard();
    if (!c || !desktop.code) return;
    const left = Math.ceil((desktop.code.expiresAt - Date.now()) / 1000);
    if (left <= 0) {
      renderCode();
      return;
    }
    const label = c.codeBox.querySelector('.bk-sync-left');
    if (label) label.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} 后失效，只能用一次`;
    codeTimer = setTimeout(tickCode, 1000);
  }

  // 等手机登录；卡片不在页面上、过期或已用掉就停
  let watchTimer = null;
  function watchCode() {
    clearTimeout(watchTimer);
    if (!mountedCard() || !desktop.code || desktop.code.expiresAt <= Date.now()) return;
    watchTimer = setTimeout(async () => {
      if (document.visibilityState === 'visible') await loadStatus();
      watchCode();
    }, CODE_POLL_MS);
  }

  function renderCode() {
    const c = mountedCard();
    if (!c || !c.codeBox) return;
    const { code, joined } = desktop;
    const expired = !!code && code.expiresAt <= Date.now();
    renderIfChanged(c.codeBox, [code && code.code, expired, joined], () => {
      const make = (text, cls) => {
        const b = button(cls, text);
        b.onclick = () => createCode(b);
        return b;
      };
      if (code && !expired) {
        return [
          node('div', 'bk-sync-lbl', '登录码（在手机上输入）'),
          node('div', 'bk-sync-code', code.code.replace(/^(\d{3})(\d{3})$/, '$1 $2')),
          node('div', 'bk-sync-lbl bk-sync-left'),
          make('换一个', 'bk-btn ghost'),
        ];
      }
      let hint = '每台手机登录一次就行，之后自动同步。';
      if (expired) hint = '登录码已过期，请重新生成。';
      else if (joined) hint = `✓「${joined}」已登录，以后会自动同步。`;
      return [
        node('div', 'bk-sync-lbl', hint),
        make(joined ? '再登录一台手机' : expired ? '重新生成' : '生成登录码', joined ? 'bk-btn ghost' : 'bk-btn'),
      ];
    });
  }

  async function removeDevice(device, btn) {
    const name = device.name || '手机';
    if (!window.confirm(`移除「${name}」？\n它会停止同步，要重新输入登录码才能再连上。两边已有的学习记录都不受影响。`)) return;
    const c = mountedCard();
    btn.disabled = true;
    try {
      await request(`/devices/${encodeURIComponent(device.id)}`, 'DELETE');
      showMsg(c.msg, 'ok', `✓ 已移除「${name}」。`);
      desktop.joined = '';
      await loadStatus();
    } catch (e) {
      btn.disabled = false;
      showMsg(c.msg, 'bad', `没能移除「${name}」：${problemOf(e).text}`);
    }
  }

  function renderDesktop() {
    const c = mountedCard();
    if (!c) return;
    const { status, problem } = desktop;
    renderIfChanged(c.problemBox, problem, () => {
      if (!problem) return [];
      const retry = problem.kind === 'offline' || problem.kind === 'other';
      return [node('div', 'bk-warn', problem.text), retry && button('bk-btn ghost', '重试', loadStatus)];
    });
    c.main.hidden = !status || !!problem;
    c.notes.hidden = c.main.hidden;
    c.loading.hidden = !!status || !!problem;
    if (c.main.hidden) return;

    const addresses = status.addresses || [];
    const who = status.profile ? `「${[status.profile.emoji, status.profile.name].filter(Boolean).join(' ')}」` : '当前档案';
    renderIfChanged(c.addrBox, [addresses, who], () => [
      node('div', 'bk-sync-lbl', `电脑地址（手机登录后同步的是档案${who}）`),
      ...addresses.map((a) => node('div', 'bk-sync-addr', a)),
      node('div', 'bk-sync-lbl', !addresses.length ? '没有找到可用的地址，请确认电脑已经连上 Wi-Fi。'
        : addresses.length > 1 ? '先用第一个，连不上再换下一个。' : null),
    ]);
    renderCode();
    tickCode();

    const devices = status.devices || [];
    renderIfChanged(c.devBox, devices.map((d) => [d.id, d.name, timeText(d.lastSyncAt)]), () => [
      node('h4', '', '已登录的手机'),
      ...devices.map((d) => {
        const remove = button('bk-link', '移除');
        remove.setAttribute('aria-label', `移除「${d.name || '手机'}」`);
        remove.onclick = () => removeDevice(d, remove);
        return node('div', 'bk-sync-dev',
          node('div', '', node('b', '', d.name || '手机'), node('span', 'bk-sync-lbl', `上次同步：${timeText(d.lastSyncAt)}`)), remove);
      }),
      !devices.length && node('div', 'bk-sync-lbl', '还没有手机登录。'),
    ]);
  }

  function mountDesktop(body, c) {
    c.loading = node('div', 'bk-loading', '加载中…');
    c.problemBox = node('div');
    c.addrBox = node('div', 'bk-sync-box');
    c.codeBox = node('div', 'bk-sync-box');
    c.devBox = node('div');
    c.main = node('div', '',
      node('ol', '',
        node('li', '', '手机和这台电脑连同一个 Wi-Fi，电脑上的学习库保持打开。'),
        node('li', '', '在手机 App 里打开「我的 → 数据备份」，填下面的地址和登录码。')),
      c.addrBox, c.codeBox, c.devBox);
    c.notes.append(bullets('bk-sync-notes', [
      '取消收藏、取消「已掌握」这类操作也会同步到另一边。',
      '电脑睡眠或学习库关掉时，手机照常能学，下次连上再同步。',
      '公司 VPN 可能挡住连接，连不上时先把手机和电脑上的 VPN 都关掉。',
    ]));
    body.append(node('p', '', '手机 App 登录一次，以后两边的学习记录自动合并，不会丢记录。'), c.loading, c.problemBox, c.main);
    renderDesktop();
    loadStatus();
    watchCode();
  }

  // ==================== 手机版（iPhone App） ====================
  const appSync = () => (window.__NCE_APP__ && window.__NCE_APP__.sync) || null;
  let phoneState = null; // 最近一次 getState()
  let relogin = false; // 已登录但要重新输入登录码
  let editingAddress = false; // 已登录，正在改电脑地址
  let touched = false; // 打开页面后有没有点按、输入过
  let manual = false; // 正在等用户点出来的同步或登录：结果写在卡片里，不另弹提示
  let lastResult = null; // 最近一次同步的结果 { changed, reason, error }

  // 出错原因对应的下一步
  function nextSteps(code) {
    const connect = [
      '核对地址：照电脑「数据备份」页上显示的数字地址填，例如 192.168.1.5。换过 Wi-Fi 后地址会变。',
      '手机和电脑连同一个 Wi-Fi。',
      '电脑没有睡眠，学习库还开着。',
      '关掉手机和电脑上的 VPN 再试（公司 VPN 可能挡住连接）。',
    ];
    return {
      E_CODE: ['在电脑的备份页重新生成登录码，10 分钟内输入。每个登录码只能用一次。'],
      E_LOGIN: ['这台手机可能在电脑上被移除了。在电脑上生成新的登录码，再重新登录。手机上的学习记录都还在。'],
      E_DENIED: ['在 iPhone「设置 → 隐私与安全性 → 本地网络」里打开「英语学习库」，再回来重试。'],
      E_OTHER_SERVER: ['在你要同步的那台电脑上生成新的登录码，再重新登录。手机上的学习记录都还在。'],
      E_NOT_NCE: ['照着电脑备份页上显示的地址填。', '电脑上的学习库更新到最新并重启后再试。'],
      E_VERSION: ['电脑上的学习库更新并重启，手机 App 重新安装最新版（直接覆盖，不要先删除）。'],
      E_LIMIT: ['在电脑的备份页移除不用的手机，再重新登录。'],
      E_ADDRESS: ['照着电脑备份页上显示的地址填，例如 http://192.168.1.5:3737 。'],
      E_BAD_ARGS: ['照着电脑备份页上显示的地址填，例如 http://192.168.1.5:3737 。'],
      E_OFFLINE: connect,
      E_TIMEOUT: connect,
    }[code] || ['稍后再试一次；还是不行的话，在电脑上重启学习库再试。'];
  }

  const reasonOf = (e) => (e && e.message) || '原因不明';

  // 粘贴「482 913」「482-913」或全角数字都能认
  const cleanCode = (raw) => String(raw).normalize('NFKC').replace(/\D/g, '').slice(0, 6);

  function isEditing() {
    const a = document.activeElement;
    return !!a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
  }

  // 每次打开 App 最多自动刷新一次。sessionStorage 用不了就不自动刷新，免得无限循环
  function claimAutoReload() {
    try {
      if (sessionStorage.getItem(RELOAD_FLAG)) return false;
      sessionStorage.setItem(RELOAD_FLAG, '1');
      return true;
    } catch (e) {
      console.warn('[sync] sessionStorage 不可用，不自动刷新', e);
      return false;
    }
  }

  // 同步带来了变化：更新 NCEStore；刚打开、还没动过才直接刷新，其余情况只提示
  async function afterSync(reason) {
    const silent = manual; // 等 reload 的时候 manual 可能已经变了
    await NCEStore.reload();
    if (silent) return;
    if (reason === 'start' && !touched && !isEditing() && claimAutoReload()) {
      location.reload();
      return;
    }
    showNotice('已同步电脑上的学习记录，刷新页面可看到最新内容');
  }

  // 什么时候自动同步由 App 决定（启动、回到前台、学完之后），这里只收状态和结果。
  // 失败不弹提示：原因在 state.lastError 里，卡片上能看到
  function onPhoneChange(state, result) {
    phoneState = state;
    if (result) {
      lastResult = result;
      if (result.changed.length) afterSync(result.reason);
    }
    renderPhone();
  }

  async function submitLogin(form, submit) {
    const c = mountedCard();
    const address = form.elements.address.value.trim(); // 格式由 App 检查和补全
    const code = cleanCode(form.elements.code.value);
    if (!address) {
      showMsg(c.msg, 'bad', '请填电脑地址。', nextSteps('E_ADDRESS'));
      form.elements.address.focus();
      return;
    }
    if (code.length !== 6) {
      showMsg(c.msg, 'bad', '登录码是 6 位数字，在电脑的备份页点「生成登录码」就能看到。');
      form.elements.code.focus();
      return;
    }
    submit.disabled = true;
    submit.textContent = '正在登录…';
    showMsg(c.msg, '', '');
    manual = true;
    lastResult = null;
    try {
      phoneState = await appSync().login({ address, code }); // 登录后 App 会马上同步一次，等它做完才返回
    } catch (e) {
      submit.disabled = false;
      submit.textContent = '登录';
      showMsg(c.msg, 'bad', `登录失败：${reasonOf(e)}`, nextSteps(e && e.code));
      return;
    } finally {
      manual = false;
    }
    relogin = false;
    showSyncResult(c, '✓ 登录成功', lastResult);
    renderPhone();
  }

  async function submitAddress(form, submit) {
    const c = mountedCard();
    const label = submit.textContent;
    submit.disabled = true;
    submit.textContent = '正在连接…';
    showMsg(c.msg, '', '');
    manual = true;
    lastResult = null;
    try {
      phoneState = await appSync().setAddress(form.elements.address.value); // 改好后 App 会马上同步一次
    } catch (e) {
      submit.disabled = false;
      submit.textContent = label;
      showMsg(c.msg, 'bad', `地址没有改：${reasonOf(e)}`, nextSteps(e && e.code));
      return;
    } finally {
      manual = false;
    }
    editingAddress = false;
    showSyncResult(c, '✓ 地址已更新', lastResult);
    renderPhone();
  }

  async function manualSync() {
    const c = mountedCard();
    showMsg(c.msg, '', '');
    manual = true;
    try {
      const result = await appSync().sync({ reason: 'manual' }); // 失败也不抛错，看 result.error
      phoneState = appSync().getState();
      showSyncResult(c, '✓ 同步完成', result);
    } finally {
      manual = false;
      renderPhone();
    }
  }

  function showSyncResult(c, prefix, result) {
    if (phoneState.lastError) { // 原因和下一步显示在账号信息下面
      showMsg(c.msg, '', '');
      return;
    }
    if (!result || result.error) {
      const e = result && result.error;
      showMsg(c.msg, 'bad', `同步失败：${reasonOf(e)}`, nextSteps(e && e.code));
      return;
    }
    const changed = result.changed.length > 0;
    showMsg(c.msg, 'ok', changed ? `${prefix}，电脑上的学习记录已经合并过来。刷新页面后显示。` : `${prefix}，两边的记录已经一致。`);
    if (changed) c.msg.append(node('div', '', button('bk-btn ghost', '刷新页面', () => location.reload())));
  }

  async function logout(btn) {
    if (!window.confirm('退出登录？\n退出后不再自动同步，手机和电脑上的学习记录都还在。')) return;
    const c = mountedCard();
    btn.disabled = true;
    try {
      await appSync().logout();
      phoneState = appSync().getState();
      showMsg(c.msg, 'ok', '✓ 已退出登录。');
    } catch (e) {
      btn.disabled = false;
      showMsg(c.msg, 'bad', `没能退出登录：${reasonOf(e)}`);
    }
    renderPhone();
  }

  function field(label, name, attrs) {
    const input = node('input');
    input.name = name;
    for (const [k, v] of Object.entries(attrs)) input.setAttribute(k, v);
    return [node('label', 'bk-sync-field', label, input), input];
  }

  const addressInput = () => field('电脑地址', 'address', {
    type: 'text', inputmode: 'url', autocapitalize: 'none', autocorrect: 'off', autocomplete: 'off', spellcheck: 'false',
    placeholder: '192.168.1.5',
  });

  function addressForm() {
    const [addressField, address] = addressInput();
    address.value = phoneState.base;
    const submit = button('bk-btn', '保存并同步');
    submit.type = 'submit';
    const cancel = button('bk-btn ghost', '取消', () => {
      editingAddress = false;
      showMsg(mountedCard().msg, '', '');
      renderPhone();
    });
    const form = node('form', '', addressField, node('div', 'bk-actions', submit, cancel));
    form.noValidate = true;
    form.onsubmit = (e) => {
      e.preventDefault();
      submitAddress(form, submit);
    };
    return [node('p', '', '照电脑「我的 → 数据备份」页上显示的数字地址填。还是同一台电脑时，不用重新登录。'), form];
  }

  function loginForm() {
    const [addressField, address] = addressInput();
    const [codeField, code] = field('6 位登录码', 'code', {
      type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: '000000',
    });
    // 不用 maxlength：粘贴「482 913」会先被截断再去空格
    code.addEventListener('input', () => {
      const v = cleanCode(code.value);
      if (v !== code.value) code.value = v;
    });
    const submit = button('bk-btn', '登录');
    submit.type = 'submit';
    const cancel = relogin && button('bk-btn ghost', '取消', () => {
      relogin = false;
      showMsg(mountedCard().msg, '', '');
      renderPhone();
    });
    const form = node('form', '', addressField, codeField, node('div', 'bk-actions', submit, cancel || null));
    form.noValidate = true;
    form.onsubmit = (e) => {
      e.preventDefault();
      submitLogin(form, submit);
    };
    if (relogin && phoneState.base) address.value = phoneState.base;
    else {
      Promise.resolve(appSync().defaultHost()).then(
        (host) => { if (host && !address.value) address.value = host; },
        (e) => console.warn('[sync] 读取预设的电脑地址失败，请手动填写', e)
      );
    }
    return [
      node('p', '', '登录电脑上的学习库，以后两边的学习记录自动合并，不会丢记录。'),
      node('ol', '',
        node('li', '', '手机和电脑连同一个 Wi-Fi，电脑上的学习库保持打开。'),
        node('li', '', '在电脑上打开「我的 → 数据备份」，点「生成登录码」。'),
        node('li', '', '把电脑上显示的地址和登录码填到下面。')),
      form,
    ];
  }

  function accountView(state, busy) {
    const row = (label, text) => node('div', '', node('dt', '', label), node('dd', '', text));
    const err = busy ? null : state.lastError;
    const needLogin = !!err && (err.code === 'E_LOGIN' || err.code === 'E_OTHER_SERVER');
    const main = needLogin
      ? button('bk-btn', '重新登录', () => { relogin = true; renderPhone(); })
      : button('bk-btn', busy ? '正在同步…' : '立即同步', manualSync);
    main.disabled = busy;
    const out = button('bk-btn ghost', '退出登录');
    out.disabled = busy;
    out.onclick = () => logout(out);
    const move = button('bk-btn ghost', '改地址', () => {
      editingAddress = true;
      showMsg(mountedCard().msg, '', '');
      renderPhone();
    });
    move.disabled = busy;
    return [
      node('dl', 'bk-rows',
        row('账号', state.profileName || '—'),
        row('电脑', state.serverName || '—'),
        row('地址', state.base || '—'),
        row('上次同步', timeText(state.lastSyncAt))),
      err && node('div', 'bk-warn', `上次同步没有成功：${reasonOf(err)}`, bullets('', nextSteps(err.code))),
      node('div', 'bk-actions', main, move, out),
    ];
  }

  const LOGIN_NOTES = [
    '第一次连接时，iPhone 会问是否允许访问本地网络，请选「允许」。',
    '取消收藏、取消「已掌握」这类操作也会同步到另一边。',
    '公司 VPN 可能挡住连接，连不上时先关掉。',
  ];
  const ACCOUNT_NOTES = [
    '打开 App、回到 App 和学完一会儿之后会自动同步。要和电脑连同一个 Wi-Fi，电脑上的学习库开着。',
    '连不上时照常能学，下次连上再同步，两边的记录都不会丢。',
    '取消收藏、取消「已掌握」这类操作也会同步到另一边。',
  ];

  function renderPhone() {
    const c = mountedCard();
    if (!c || !phoneState) return;
    const s = phoneState;
    const showForm = !s.loggedIn || relogin;
    renderIfChanged(c.notes, showForm, () => [bullets('bk-sync-notes', showForm ? LOGIN_NOTES : ACCOUNT_NOTES)]);
    // 登录表单不随状态重建，免得冲掉正在输入的内容
    if (showForm) {
      renderIfChanged(c.view, ['form', relogin], loginForm);
      return;
    }
    if (editingAddress) {
      renderIfChanged(c.view, 'address', addressForm);
      return;
    }
    const busy = !!s.busy;
    renderIfChanged(c.view, [s.profileName, s.serverName, s.base, timeText(s.lastSyncAt), busy, s.lastError], () => accountView(s, busy));
  }

  function mountPhone(body, c) {
    if (!appSync()) {
      body.append(node('p', '', '这个版本的 App 还不能自动同步。请在电脑上重新安装最新版（直接覆盖，不要先删除）；现在可以先用下面的导出和导入。'));
      return;
    }
    relogin = false;
    editingAddress = false;
    c.view = node('div');
    body.append(c.view);
    phoneState = appSync().getState();
    renderPhone();
  }

  // ==================== 入口 ====================
  // 备份页（feat-backup.js）每次打开时调用
  NCE.mountSyncCard = function (el) {
    const body = node('div');
    const msg = node('div', 'bk-msg');
    msg.setAttribute('role', 'status');
    const notes = node('div'); // 说明排在结果后面：出错信息要紧挨着按钮
    const root = node('div', 'bk-card bk-sync', node('h3', '', '🔄 两台设备同步'), body, msg, notes);
    el.replaceChildren(root);
    card = { root, msg, notes };
    if (IN_APP) mountPhone(body, card);
    else mountDesktop(body, card);
  };

  function startDesktop() {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') poll();
      else stopPolling();
    });
    window.addEventListener('focus', poll);
    poll();
  }

  function startPhone() {
    for (const type of ['pointerdown', 'touchstart', 'keydown', 'input']) {
      window.addEventListener(type, () => { touched = true; }, { capture: true, passive: true });
    }
    if (!appSync()) return; // 旧版 App 没有同步
    // 马上订阅：启动时那次同步在页面脚本跑完后就开始
    appSync().onChange(onPhoneChange);
    setInterval(renderPhone, POLL_MS); // 更新「几分钟前」
  }

  if (IN_APP) startPhone();
  else startDesktop();
})();
