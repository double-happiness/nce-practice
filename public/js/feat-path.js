'use strict';

// 闯关：地图、内容来源页，以及打开各关的入口。
// 答题和定级由 js/path-player.js 渲染，小故事和语法由 js/path-story.js 渲染；本文件只提供容器和 ctx。
(function () {
  const NCE = window.NCE;
  if (!NCE || !NCE.registerFeature) return;

  // ---------- 注入样式（类名前缀 path-map-）----------
  const style = document.createElement('style');
  style.textContent = `
    /* 撑到一屏高，内容还没加载出来时也能滚到位 */
    .path-map-stage { min-height: 100vh; }
    .path-map-panel { scroll-margin-top: calc(var(--topbar-h, 64px) + 12px); }
    .path-map-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
    .path-map-head h2 { margin-bottom: 6px; }
    .path-map-stats { font-size: 13px; color: var(--muted); margin-bottom: 16px; }
    .path-map-stats b { color: var(--ink); }
    .path-map-menu { position: relative; flex: none; }
    .path-map-menu summary { list-style: none; cursor: pointer; padding: 4px 12px; border: 1px solid var(--border);
      border-radius: var(--radius-sm); font-size: 13px; font-weight: 700; color: var(--ink-soft); }
    .path-map-menu summary::-webkit-details-marker { display: none; }
    .path-map-menu-list { position: absolute; right: 0; top: calc(100% + 6px); z-index: 5; min-width: 150px; padding: 6px;
      background: var(--pop, var(--card)); border: 1px solid var(--border); border-radius: var(--radius-sm); box-shadow: var(--shadow-lg); }
    .path-map-menu-list button { display: block; width: 100%; padding: 9px 12px; border: 0; border-radius: 6px; background: none;
      font: inherit; font-size: 14px; text-align: left; color: var(--ink); cursor: pointer; }
    .path-map-menu-list button:hover { background: var(--accent-grad-soft); }
    .path-map-next { padding: 16px 18px; margin-bottom: 20px; border: 1px solid var(--border); border-radius: var(--radius);
      background: var(--accent-grad-soft); }
    .path-map-next-title { font-size: 18px; font-weight: 800; color: var(--ink); overflow-wrap: anywhere; }
    .path-map-next-sub { margin: 4px 0 12px; font-size: 14px; color: var(--muted); }
    .path-map-btns { display: flex; flex-wrap: wrap; gap: 8px; }
    .path-map-note { padding: 14px 0; font-size: 14px; color: var(--muted); }
    .path-map-note .btn { margin-left: 8px; }

    .path-map-level { margin-bottom: 14px; }
    .path-map-row { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 44px; padding: 8px 12px;
      border: 0; border-radius: var(--radius-sm); background: none; font: inherit; color: var(--ink); text-align: left; cursor: pointer; }
    .path-map-row:hover { background: rgba(127, 140, 170, .1); }
    .path-map :is(button, summary):focus-visible { outline: none; box-shadow: var(--ring); }
    .path-map-row::after { content: "▸"; flex: none; color: var(--muted-2); transition: transform .15s; }
    .path-map-row[aria-expanded=true]::after { transform: rotate(90deg); }
    .path-map-main { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .path-map-sub { display: block; font-size: 12px; font-weight: 400; color: var(--muted); }
    .path-map-count { flex: none; font-size: 12px; color: var(--muted); }
    .path-map-level-row { padding-left: 4px; font-size: 15px; font-weight: 800; }
    .path-map-section { border: 1px solid var(--border); border-radius: var(--radius); margin-bottom: 8px; }
    .path-map-section.is-current { border-color: var(--brand); }
    .path-map-section-row { font-size: 14px; font-weight: 700; }
    .path-map-section-body { padding: 0 10px 10px; }

    .path-map-unit { border-top: 1px solid var(--border-soft); scroll-margin-top: calc(var(--topbar-h, 64px) + 12px); }
    .path-map-unit-head { display: flex; align-items: center; gap: 6px; }
    .path-map-unit-row { flex: 1; min-width: 0; padding: 10px 6px; font-size: 14px; font-weight: 600; }
    .path-map-no { flex: none; display: grid; place-items: center; width: 32px; height: 32px; border-radius: 50%;
      border: 2px solid var(--border); font-size: 12px; font-weight: 800; color: var(--muted); }
    .path-map-unit.st-done .path-map-no { border-color: var(--ok); color: var(--ok); }
    .path-map-unit.st-current .path-map-no { border-color: var(--brand); color: var(--brand); }
    .path-map-unit.st-locked .path-map-main { color: var(--muted); }
    .path-map-tag { display: inline-block; padding: 0 7px; border: 1px solid var(--border); border-radius: 999px;
      font-size: 11px; font-weight: 700; line-height: 18px; color: var(--muted); white-space: nowrap; }
    .path-map-tag.st-current { border-color: var(--brand); color: var(--brand); }
    .path-map-tag.st-done { border-color: var(--ok); color: var(--ok); }
    .path-map-grammar { flex: none; }
    .path-map-fact { white-space: nowrap; }
    .path-map-nodes { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 8px; padding: 4px 0 14px; }
    .path-map-node { display: flex; align-items: center; gap: 10px; min-height: 52px; padding: 8px 12px; border: 1px solid var(--border);
      border-radius: var(--radius-sm); background: none; font: inherit; font-size: 13px; font-weight: 600; text-align: left;
      color: var(--ink); cursor: pointer; }
    .path-map-node:hover:not(:disabled) { border-color: var(--brand); }
    .path-map-node.st-current { border-color: var(--brand); background: var(--accent-grad-soft); }
    .path-map-node:disabled { color: var(--muted); border-style: dashed; cursor: default; }
    .path-map-icon { flex: none; font-size: 18px; }

    .path-map-more { margin-top: 20px; padding-top: 14px; border-top: 1px solid var(--border); }
    .path-map-more-title { margin-bottom: 8px; font-size: 13px; font-weight: 700; color: var(--muted); }

    .path-map-source { padding: 12px 0; border-bottom: 1px solid var(--border-soft); font-size: 14px; color: var(--ink-soft); }
    .path-map-source h3 { margin: 0 0 4px; font-size: 15px; color: var(--ink); }
    .path-map-source p { margin: 4px 0; }
    .path-map-sources a { color: var(--brand); overflow-wrap: anywhere; }
    .path-map-item { padding: 10px 6px; border-top: 1px solid var(--border-soft); font-size: 13px; color: var(--ink-soft); overflow-wrap: anywhere; }
    .path-map-item dl { margin: 0; }
    .path-map-item dt { font-weight: 700; color: var(--muted); }
    .path-map-item dd { margin: 0 0 6px; }
    .path-map-item dd span { display: block; color: var(--muted); }

    @media (max-width: 480px) {
      .path-map-section-body { padding: 0 6px 8px; }
      .path-map-nodes { grid-template-columns: 1fr; }
      .path-map-grammar { padding: 7px 8px; }
      .path-map-row { padding-left: 8px; padding-right: 8px; }
    }
  `;
  document.head.appendChild(style);

  const esc = (s) => NCE.escapeHtml(s == null ? '' : s);
  const num = (n) => Number(n) || 0;

  // 单元、阶段、节点共用的状态：[图标, 说明]
  const STATUS = {
    done: ['✓', '已完成'],
    current: ['▶', '正在学'],
    skipped: ['⏭', '已跳过'],
    optional: ['＋', '可选'],
    open: ['○', '可补学'],
    locked: ['🔒', '还没轮到'],
  };
  const statusOf = (s) => (STATUS[s] ? s : 'open');
  const NODE_ICON = { lesson: '✏️', story: '📖', challenge: '🏆' };
  const MORE_LINKS = [
    ['dictation', '🎧 听写'],
    ['dialogue', '💬 情景对话'],
    ['words', '🔤 背单词'],
    ['review', '🔁 间隔复习'],
    ['plan', '🎯 学习计划'],
  ];

  let mapEl = null; // 地图和内容来源页
  let stageEl = null; // 子页面的位置
  let childEl = null; // 子页面的容器，每次打开都新建
  let child = null; // 正在显示的子页面模块（NCE.pathPlayer / NCE.pathStory）

  const view = {
    page: 'map', // map | sources
    overview: null,
    plan: null,
    sections: {}, // 阶段 id → 单元列表
    units: {}, // 单元 id → 单元详情
    openSections: new Set(),
    openUnits: new Set(),
    closedLevels: new Set(),
    focus: null, // 地图画好后要聚焦的位置：{ unitId, ref?, grammar?, jump? }
  };
  let lastOpened = null; // 最近打开的子页面，返回地图时焦点回到它
  let fromIndex = false; // 当前子页面是从语法索引点开的，退出时回到索引
  let loadSeq = 0; // 重新取过数据后，之前发出的请求作废
  const offlineDone = new Set(); // 断网做完、还没补传的 ref：先在页面上当作已完成

  // 不用 NCE.api：它失败时弹提示，这里要在页面里说明并给重试按钮
  async function getJson(url) {
    let res;
    try {
      res = await fetch(url);
    } catch (e) {
      throw new Error('连不上学习库服务，请确认服务是否在运行');
    }
    const body = await res.json().catch(() => null);
    if (!res.ok || !body) {
      const err = new Error((body && body.error) || `请求失败（${res.status}）`);
      err.status = res.status;
      throw err;
    }
    return body;
  }

  const noteHtml = (text, act, key) =>
    `<div class="path-map-note">${esc(text)}` +
    (act ? `<button type="button" class="btn small" data-act="${act}" data-key="${esc(key)}">重试</button>` : '') +
    '</div>';

  // ---------- 数据 ----------
  async function refresh() {
    const seq = ++loadSeq;
    const fromSources = view.page === 'sources';
    view.page = 'map';
    if (!view.overview) mapEl.innerHTML = '<h2>闯关</h2><p class="hint">加载中…</p>';
    else if (fromSources) renderMap(); // 先显示上次的地图，不用等请求
    const planReq = getJson('/api/plan/overview').catch((e) => {
      console.warn('[path] 今日目标暂不可用，顶部不显示', e);
      return null;
    });
    let overview;
    try {
      overview = await getJson('/api/path/overview');
    } catch (e) {
      if (seq !== loadSeq) return;
      const text = e.status === 404 ? '闯关还没有准备好：学习库服务可能是旧版本，请重启服务后再试。' : `闯关进度加载失败：${e.message}`;
      view.overview = null;
      mapEl.innerHTML = '<h2>闯关</h2>' + noteHtml(text, 'refresh', '');
      return;
    }
    const plan = await planReq;
    if (seq !== loadSeq) return;
    applyOverview(overview, plan);
    if (view.focus) await expandTo(view.focus.unitId, seq);
    if (seq !== loadSeq) return;
    renderMap();
  }

  // 把单元所在的等级、阶段和它自己设为展开。单元详情里没有阶段编号，只能逐个阶段找
  async function expandTo(unitId, seq) {
    for (const s of view.overview.sections || []) {
      if (!view.sections[s.id]) {
        try {
          const section = await getJson(`/api/path/section/${encodeURIComponent(s.id)}`);
          if (seq !== loadSeq) return;
          view.sections[s.id] = section.units || [];
        } catch (e) {
          console.warn('[path] 查找单元时阶段加载失败', s.id, e);
          continue;
        }
      }
      if (view.sections[s.id].some((u) => u.id === unitId)) {
        view.closedLevels.delete(s.cefr);
        view.openSections.add(s.id);
        view.openUnits.add(unitId);
        return;
      }
    }
    view.focus = null;
    NCE.toast('没有找到这个单元', 'warn');
  }

  // 展开的单元都画好后再聚焦：上面的单元晚画出来会把目标挤走
  function applyFocus() {
    const f = view.focus;
    const box = f && findBody('unit', f.unitId);
    if (!box || !box.offsetParent) return;
    view.focus = null;
    const unit = box.parentElement;
    const node = f.ref && box.querySelector(`[data-key="${CSS.escape(f.ref)}"]:not(:disabled)`);
    const target = node || unit.querySelector(f.grammar ? '[data-act="grammar"]' : '[data-act="unit"]');
    target.focus({ preventScroll: true });
    // 跳到单元时让它顶到上面；返回时只要焦点所在处看得见
    if (f.jump) unit.scrollIntoView({ block: 'start' });
    else target.scrollIntoView({ block: 'center' });
  }

  function applyOverview(overview, plan) {
    const before = view.overview;
    const unitId = overview.current ? overview.current.unitId : null;
    const section = overview.currentSection;
    // 位置变了就回到「只展开当前阶段和当前单元」，没变则保留用户展开的
    const moved = !before || (before.current ? before.current.unitId : null) !== unitId;
    if (moved) {
      view.openSections = new Set(section ? [section.id] : []);
      view.openUnits = new Set(unitId ? [unitId] : []);
    }
    view.overview = overview;
    view.plan = plan;
    view.units = {};
    view.sections = section ? { [section.id]: section.units || [] } : {};
    if (!NCE.outbox || !NCE.outbox.pending()) offlineDone.clear();
  }

  // 断网做完的关先当作已完成，并开放紧接着的内容（故事在对应关之后，挑战在最后一关之后）
  function withOfflineDone(nodes) {
    if (!offlineDone.size) return nodes;
    let unlocking = false;
    return nodes.map((n) => {
      if (offlineDone.has(n.ref)) {
        if (n.type === 'lesson') unlocking = true;
        return { ...n, status: 'done' };
      }
      if (!unlocking || n.status !== 'locked') {
        if (n.type === 'lesson') unlocking = false;
        return n;
      }
      if (n.type === 'lesson') unlocking = false; // 只开放下一关
      return { ...n, status: 'open' };
    });
  }

  // 断网做完、服务端还没算进去的关数或故事数。关卡和故事都按顺序做，编号比已完成数大的才是新做的，重做旧关不重复加
  function offlineExtra(unitId, type, done) {
    const re = new RegExp(`^${unitId.replace(/-/g, '\\-')}\\.${type}(\\d)$`);
    return [...offlineDone].filter((ref) => Number((re.exec(ref) || [])[1]) > done).length;
  }

  function offlineLessonCount() {
    return Object.values(view.sections).flat().reduce((n, u) => n + offlineExtra(u.id, 'l', num(u.doneLessons)), 0);
  }

  // ---------- 地图 ----------
  function statsHtml() {
    const t = view.overview.totals || {};
    const p = view.plan;
    const parts = [];
    if (p) {
      parts.push(`🔥 连续 <b>${num(p.streak)}</b> 天`);
      parts.push(`今日 <b>${num(p.todayCount)}</b> / ${num(p.goal)} 题`);
    }
    parts.push(`完成 <b>${num(t.doneLessons) + offlineLessonCount()}</b> / ${num(t.lessons)} 关`);
    return `<div class="path-map-stats">${parts.join(' · ')}</div>`;
  }

  function nextCardHtml() {
    const { current, placement, totals } = view.overview;
    if (!current) {
      return '<div class="path-map-next"><div class="path-map-next-title">已上线的单元都学完了</div>' +
        '<div class="path-map-next-sub">可以回头重做，或试试各单元的挑战。</div></div>';
    }
    if (offlineDone.has(current.ref)) {
      return `<div class="path-map-next"><div class="path-map-next-title">${esc(current.unitTitle)}</div>` +
        `<div class="path-map-next-sub">${esc(current.title)}已离线完成，连上服务后更新进度。可以先在下面选后面的内容继续学。</div></div>`;
    }
    const canPlace = !!(placement && placement.available);
    const fresh = !num(totals && totals.doneLessons) && !(placement && placement.taken);
    if (fresh && canPlace) {
      return '<div class="path-map-next"><div class="path-map-next-title">从哪里开始？</div>' +
        '<div class="path-map-next-sub">学过一些的话，先花几分钟测一测，跳过已会的部分。</div>' +
        '<div class="path-map-btns"><button type="button" class="btn primary" data-act="placement">测一测，从合适的地方开始</button>' +
        `<button type="button" class="btn" data-act="open" data-key="${esc(current.ref)}">从头开始</button></div></div>`;
    }
    return `<div class="path-map-next"><div class="path-map-next-title">${esc(current.unitTitle)}</div>` +
      `<div class="path-map-next-sub">${esc(current.title)}</div>` +
      `<div class="path-map-btns"><button type="button" class="btn primary" data-act="open" data-key="${esc(current.ref)}">${fresh ? '开始' : '继续'} →</button></div></div>`;
  }

  function headHtml() {
    const placement = view.overview.placement || {};
    return '<div class="path-map-head"><h2>闯关</h2><details class="path-map-menu"><summary>菜单</summary><div class="path-map-menu-list">' +
      (placement.available ? `<button type="button" data-act="placement">${placement.taken ? '重新定级' : '定级测试'}</button>` : '') +
      '<button type="button" data-act="index">语法索引</button>' +
      '<button type="button" data-act="sources">内容来源</button></div></details></div>';
  }

  // 相邻的同等级阶段归为一组
  function levelsOf(sections) {
    const levels = [];
    for (const s of sections) {
      const last = levels[levels.length - 1];
      if (last && last.cefr === s.cefr) last.sections.push(s);
      else levels.push({ cefr: s.cefr, title: s.levelTitle, sections: [s] });
    }
    return levels;
  }

  function levelHtml(level) {
    const open = !view.closedLevels.has(level.cefr);
    const sum = (k) => level.sections.reduce((n, s) => n + num(s[k]), 0);
    return '<div class="path-map-level">' +
      `<button type="button" class="path-map-row path-map-level-row" data-act="level" data-key="${esc(level.cefr)}" aria-expanded="${open}">` +
      `<span class="path-map-main">${esc(level.cefr)} ${esc(level.title)}</span><span class="path-map-count">完成 ${sum('doneUnits')}/${sum('units')} 单元</span></button>` +
      `<div ${open ? '' : 'hidden'}>${level.sections.map(sectionHtml).join('')}</div></div>`;
  }

  function sectionHtml(s) {
    const st = statusOf(s.status);
    const open = view.openSections.has(s.id);
    return `<div class="path-map-section is-${st}">` +
      `<button type="button" class="path-map-row path-map-section-row" data-act="section" data-key="${esc(s.id)}" aria-expanded="${open}">` +
      `<span role="img" title="${STATUS[st][1]}" aria-label="${STATUS[st][1]}">${STATUS[st][0]}</span>` +
      `<span class="path-map-main">${esc(s.title)}<span class="path-map-sub">${esc(s.goal)}</span></span>` +
      `<span class="path-map-count">完成 ${num(s.doneUnits)}/${num(s.units)}</span></button>` +
      `<div class="path-map-section-body" data-section="${esc(s.id)}" ${open ? '' : 'hidden'}></div></div>`;
  }

  function unitHtml(u) {
    const st = statusOf(u.status);
    const open = view.openUnits.has(u.id);
    const doneLessons = num(u.doneLessons) + offlineExtra(u.id, 'l', num(u.doneLessons));
    const storiesDone = num(u.storiesDone) + offlineExtra(u.id, 'st', num(u.storiesDone));
    const facts = [`${doneLessons}/${num(u.lessons)} 关`];
    if (num(u.stars)) facts.push(`★ ${num(u.stars)}`);
    if (num(u.stories)) facts.push(`故事 ${storiesDone}/${num(u.stories)}`);
    if (u.challengeDone) facts.push('🏆 挑战完成');
    return `<div class="path-map-unit st-${st}"><div class="path-map-unit-head">` +
      `<button type="button" class="path-map-row path-map-unit-row" data-act="unit" data-key="${esc(u.id)}" aria-expanded="${open}">` +
      `<span class="path-map-no">${st === 'done' ? '✓' : num(u.no)}</span>` +
      `<span class="path-map-main">${st === 'done' ? num(u.no) + '. ' : ''}${esc(u.title)}` +
      `<span class="path-map-sub"><span class="path-map-tag st-${st}">${STATUS[st][1]}</span> ` +
      `${u.kind === 'practice' ? '<span class="path-map-tag">巩固</span> ' : ''}${facts.map((t) => `<span class="path-map-fact">${t}</span>`).join(' · ')}</span></span></button>` +
      `<button type="button" class="btn small path-map-grammar" data-act="grammar" data-key="${esc(u.id)}">📖 语法</button></div>` +
      `<div data-unit="${esc(u.id)}" ${open ? '' : 'hidden'}></div></div>`;
  }

  function nodeHtml(n) {
    const st = statusOf(n.status);
    const title = n.type === 'story' ? `${n.title || ''}${n.titleCn ? ` · ${n.titleCn}` : ''}` : n.title;
    let sub = STATUS[st][1];
    if (st === 'open') sub = num(n.plays) ? '再来一次' : '可以学';
    if (num(n.stars)) sub = '★'.repeat(Math.min(3, num(n.stars))) + '☆'.repeat(Math.max(0, 3 - num(n.stars)));
    if (n.best != null) sub += ` 最好 ${num(n.best)}%`;
    return `<button type="button" class="path-map-node st-${st}" data-act="open" data-key="${esc(n.ref)}" ${st === 'locked' ? 'disabled' : ''}>` +
      `<span class="path-map-icon" aria-hidden="true">${st === 'locked' ? '🔒' : NODE_ICON[n.type] || '✏️'}</span>` +
      `<span class="path-map-main">${esc(title)}<span class="path-map-sub">${sub}</span></span></button>`;
  }

  function renderMap() {
    const ov = view.overview;
    if (!ov.sections || !ov.sections.length) {
      mapEl.innerHTML = '<h2>闯关</h2>' + noteHtml('还没有上线的内容，更新学习库后再来看看。');
      return;
    }
    mapEl.innerHTML = headHtml() + statsHtml() + nextCardHtml() + levelsOf(ov.sections).map(levelHtml).join('') +
      '<div class="path-map-more"><div class="path-map-more-title">更多练习</div><div class="path-map-btns">' +
      '<button type="button" class="btn small" data-act="index">📚 语法索引和薄弱点</button>' +
      MORE_LINKS.map(([id, label]) => `<button type="button" class="btn small" data-act="tab" data-key="${id}">${label}</button>`).join('') +
      '</div></div>';
    Promise.all([...view.openSections].map(showSection)).then(applyFocus);
  }

  const findBody = (attr, id) => mapEl.querySelector(`[data-${attr}="${CSS.escape(id)}"]`);

  async function showSection(id) {
    const seq = loadSeq;
    const box = findBody('section', id);
    if (!box) return;
    if (!view.sections[id]) {
      box.innerHTML = noteHtml('加载中…');
      try {
        const section = await getJson(`/api/path/section/${encodeURIComponent(id)}`);
        if (seq !== loadSeq) return;
        view.sections[id] = section.units || [];
      } catch (e) {
        if (seq === loadSeq) box.innerHTML = noteHtml(`单元加载失败：${e.message}`, 'retry-section', id);
        return;
      }
    }
    box.innerHTML = view.sections[id].map(unitHtml).join('') || noteHtml('这个阶段还没有单元。');
    await Promise.all(view.sections[id].filter((u) => view.openUnits.has(u.id)).map((u) => showUnit(u.id)));
  }

  async function showUnit(id) {
    const seq = loadSeq;
    const box = findBody('unit', id);
    if (!box) return;
    if (!view.units[id]) {
      box.innerHTML = noteHtml('加载中…');
      try {
        const unit = await getJson(`/api/path/unit/${encodeURIComponent(id)}`);
        if (seq !== loadSeq) return;
        view.units[id] = unit;
      } catch (e) {
        if (seq === loadSeq) box.innerHTML = noteHtml(`关卡加载失败：${e.message}`, 'retry-unit', id);
        return;
      }
    }
    // 等待期间所在阶段可能重画过，容器要重新找
    const target = findBody('unit', id);
    if (!target) return;
    target.innerHTML = `<div class="path-map-nodes">${withOfflineDone(view.units[id].nodes || []).map(nodeHtml).join('')}</div>`;
  }

  // 只改这一行的展开状态，不重画整页，键盘焦点留在原处
  function toggle(btn, set, id, body, show) {
    const open = btn.getAttribute('aria-expanded') !== 'true';
    btn.setAttribute('aria-expanded', String(open));
    body.hidden = !open;
    if (open) set.add(id);
    else set.delete(id);
    if (open) show(id);
  }

  // ---------- 内容来源 ----------
  // 链接只允许 https，其他一律只显示文字
  function linkHtml(url, text) {
    if (!/^https:\/\//i.test(String(url || ''))) return esc(text);
    return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>`;
  }

  async function showSources() {
    const seq = ++loadSeq;
    view.page = 'sources';
    view.sourceItems = {};
    const head = '<button type="button" class="btn small" data-act="back">← 返回闯关</button><h2 style="margin-top:16px">内容来源</h2>';
    mapEl.innerHTML = head + '<p class="hint">加载中…</p>';
    window.scrollTo(0, 0);
    let data;
    try {
      data = await getJson('/api/path/sources');
    } catch (e) {
      if (seq === loadSeq) mapEl.innerHTML = head + noteHtml(`内容来源加载失败：${e.message}`, 'sources', '');
      return;
    }
    if (seq !== loadSeq) return;
    view.sources = data;
    const units = (data.units || []).filter((u) => num(u.external) > 0);
    mapEl.innerHTML = `${head}<div class="path-map-sources">${(data.sources || []).map(sourceHtml).join('')}` +
      (units.length
        ? '<h3>逐条署名</h3>' + units.map((u) =>
          '<div class="path-map-section">' +
          `<button type="button" class="path-map-row path-map-section-row" data-act="source-unit" data-key="${esc(u.id)}" aria-expanded="false">` +
          `<span class="path-map-main">${esc(u.title)}</span><span class="path-map-count">${num(u.external)} 条</span></button>` +
          `<div class="path-map-section-body" data-source="${esc(u.id)}" hidden></div></div>`).join('')
        : '') + '</div>';
  }

  const PART_LABEL = { text: '文字', audio: '录音' };

  function sourceHtml(s) {
    const licenses = (s.licenses || []).map((l) =>
      `<p>${PART_LABEL[l.part] || ''}授权：${linkHtml(l.url, l.name || l.id)}（${num(l.items)} 条）</p>`).join('');
    return `<div class="path-map-source"><h3>${linkHtml(s.url, s.name)}</h3>` +
      (s.notice ? `<p>${esc(s.notice)}</p>` : '') + `<p>共 ${num(s.items)} 条</p>${licenses}</div>`;
  }

  // 授权编号 → 名称和官方链接，来自总览；总览里没有的只显示编号
  function licenseHtml(id) {
    for (const s of view.sources.sources || []) {
      const hit = (s.licenses || []).find((l) => l.id === id);
      if (hit) return linkHtml(hit.url, hit.name || id);
    }
    return esc(id);
  }

  function creditHtml(label, c) {
    const source = (view.sources.sources || []).find((s) => s.id === c.from);
    const changes = (c.changes || []).length ? `<span>改动：${c.changes.map(esc).join('、')}</span>` : '';
    return `<dt>${label}</dt><dd>${c.text ? esc(c.text) : ''}` +
      `<span>作者：${esc(c.author)} · 来源：${linkHtml(c.url, source ? source.name : c.from)} · 授权：${licenseHtml(c.license)}</span>${changes}</dd>`;
  }

  const itemHtml = (it) =>
    '<div class="path-map-item"><dl>' +
    (it.en ? creditHtml('英文', it.en) : '') +
    (it.cn ? creditHtml('中文', it.cn) : '<dt>中文</dt><dd>本项目自编</dd>') +
    (it.audio || []).map((a) => creditHtml('录音', a)).join('') +
    '</dl></div>';

  async function showSourceUnit(id) {
    const seq = loadSeq;
    const box = findBody('source', id);
    if (!box || view.sourceItems[id]) return;
    box.innerHTML = noteHtml('加载中…');
    try {
      const data = await getJson(`/api/path/sources?unit=${encodeURIComponent(id)}`);
      if (seq !== loadSeq) return;
      view.sourceItems[id] = data.items || [];
    } catch (e) {
      if (seq === loadSeq) box.innerHTML = noteHtml(`加载失败：${e.message}`, 'retry-source', id);
      return;
    }
    box.innerHTML = view.sourceItems[id].map(itemHtml).join('') || noteHtml('没有外部内容。');
  }

  // ---------- 打开子页面 ----------
  function closeChild() {
    if (child) child.stop();
    child = null;
    if (childEl) childEl.replaceChildren(); // 容器清空后，子页面的 isActive() 才变为 false
    childEl = null;
    stageEl.replaceChildren();
    stageEl.hidden = true;
  }

  // 手机上标签栏占掉大半屏，打开的内容和「开始」按钮都在屏幕外：标签栏太高时滚到内容处
  function showStage() {
    const panel = stageEl.parentElement;
    // 按文档里的位置判断：页面开了平滑滚动，当前滚动位置在连续两次滚动之间不可靠
    if (panel.getBoundingClientRect().top + window.scrollY > window.innerHeight * 0.4) panel.scrollIntoView({ block: 'start' });
    else window.scrollTo(0, 0);
  }

  // ref 为空表示定级。module 是渲染它的模块，open(el, ctx) 负责调用
  function openChild(module, ref, open) {
    if (!module) {
      NCE.toast('页面没有加载完整，请刷新后再试', 'warn');
      return;
    }
    closeChild();
    loadSeq++; // 地图上还没返回的请求作废
    const el = document.createElement('div'); // 每次用新容器，上一页留下的监听随旧容器一起丢掉
    stageEl.appendChild(el);
    stageEl.hidden = false;
    mapEl.hidden = true;
    showStage();
    child = module;
    childEl = el;
    const queuedBefore = NCE.outbox ? NCE.outbox.pending() : 0;
    // 离开时离线队列变长了，说明这次的提交还没到服务端
    const noteOffline = () => {
      if (ref && NCE.outbox && NCE.outbox.pending() > queuedBefore) offlineDone.add(ref);
    };
    const current = () => childEl === el; // 已经离开的页面再回调就不理
    open(el, {
      onExit() {
        if (!current()) return;
        noteOffline();
        if (fromIndex && module !== NCE.pathIndex) openIndex();
        else showMap(lastOpened);
      },
      go(next) {
        if (!current()) return;
        noteOffline();
        if (next && next.ref) openRef(next.ref, next.type);
        else showMap(lastOpened);
      },
    });
  }

  // 别处跳进来的 ref：单元 id（不带点）在地图上展开并滚到那个单元，其余直接打开
  function openPending(ref) {
    if (ref.includes('.')) openRef(ref);
    else showMap({ unitId: ref, jump: true });
  }

  // type 缺省时按 ref 的后缀判断：.st1 故事、.g1 语法，其余是关卡和挑战
  function openRef(ref, type) {
    lastOpened = { unitId: ref.split('.')[0], ref };
    const kind = type || (/\.st\d+$/.test(ref) ? 'story' : /\.g\d+$/.test(ref) ? 'grammar' : 'lesson');
    if (kind === 'story') openChild(NCE.pathStory, ref, (el, ctx) => NCE.pathStory.openStory(el, ref, ctx));
    else if (kind === 'grammar') openGrammar(ref.replace(/\.g\d+$/, ''), ref);
    else openChild(NCE.pathPlayer, ref, (el, ctx) => NCE.pathPlayer.openLesson(el, ref, ctx));
  }

  function openGrammar(unitId, pointId) {
    if (!lastOpened || lastOpened.unitId !== unitId) lastOpened = { unitId, grammar: true };
    openChild(NCE.pathStory, null, (el, ctx) => NCE.pathStory.openGrammar(el, unitId, ctx, pointId));
  }

  function openIndex() {
    lastOpened = null;
    openChild(NCE.pathIndex, null, (el, ctx) => NCE.pathIndex.open(el, {
      onExit: ctx.onExit,
      // 单元 id 在地图上展开，其余直接打开，退出后回到索引
      go(ref) {
        fromIndex = ref.includes('.');
        openPending(ref);
      },
    }));
  }

  function openPlacement() {
    lastOpened = null;
    openChild(NCE.pathPlayer, null, (el, ctx) => NCE.pathPlayer.openPlacement(el, ctx));
  }

  function showMap(focus) {
    fromIndex = false;
    view.focus = focus || null;
    closeChild();
    mapEl.hidden = false;
    window.scrollTo(0, 0);
    if (NCE.refreshStats) NCE.refreshStats(); // 刚做完的关计入顶栏累计
    refresh();
  }

  // ---------- 事件 ----------
  const ACTIONS = {
    refresh,
    back: refresh,
    placement: openPlacement,
    sources: showSources,
    index: openIndex,
    open: (id) => openRef(id),
    grammar(unitId) {
      lastOpened = { unitId, grammar: true };
      openGrammar(unitId);
    },
    tab: (id) => NCE.gotoTab(id),
    level(id, btn) {
      const open = btn.getAttribute('aria-expanded') !== 'true';
      btn.setAttribute('aria-expanded', String(open));
      btn.nextElementSibling.hidden = !open;
      if (open) view.closedLevels.delete(id);
      else view.closedLevels.add(id);
    },
    section: (id, btn) => toggle(btn, view.openSections, id, findBody('section', id), showSection),
    unit: (id, btn) => toggle(btn, view.openUnits, id, findBody('unit', id), showUnit),
    'source-unit': (id, btn) => toggle(btn, new Set(), id, findBody('source', id), showSourceUnit),
    'retry-section': showSection,
    'retry-unit': showUnit,
    'retry-source': showSourceUnit,
  };

  function onMapClick(e) {
    const btn = e.target.closest('[data-act]');
    if (btn) ACTIONS[btn.dataset.act](btn.dataset.key, btn);
  }

  // 点菜单以外的地方收起菜单
  document.addEventListener('click', (e) => {
    const menu = mapEl && mapEl.querySelector('.path-map-menu[open]');
    if (menu && !menu.contains(e.target)) menu.open = false;
  });

  function mount(panel) {
    mapEl = document.createElement('div');
    mapEl.className = 'path-map';
    mapEl.addEventListener('click', onMapClick);
    stageEl = document.createElement('div');
    stageEl.className = 'path-map-stage';
    panel.classList.add('path-map-panel');
    stageEl.hidden = true;
    panel.replaceChildren(mapEl, stageEl);
    // 切走标签时让子页面停止朗读，内容留着，回来接着做。
    // 有的跳转不经过标签点击（如跳到刷题），所以看面板是否被隐藏
    new MutationObserver(() => {
      if (child && panel.classList.contains('hidden')) child.stop();
    }).observe(panel, { attributes: true, attributeFilter: ['class'] });
  }

  function onShow(panel) {
    if (!mapEl) mount(panel);
    // 从别处跳进来的请求（首页、搜索）：{ ref } 打开对应位置，没有 ref 打开地图
    const pending = NCE.pendingPath;
    NCE.pendingPath = null;
    if (pending) fromIndex = false;
    // 点标签回来：接着看原来的页面。跳转进来：只有还没保存的内容才保留，免得停在旧页面
    if (child && child.isActive() && (!pending || child.hasUnsaved())) return;
    if (child) closeChild();
    if (pending && pending.ref) openPending(pending.ref);
    else showMap();
    if (!child && mapEl.hidden) showMap(); // 页面脚本没加载到
  }

  NCE.registerFeature({ id: 'path', label: '闯关', icon: '🚩', onShow });

  // 离线记录补传成功后，正在看地图就刷新进度
  if (NCE.outbox) {
    NCE.outbox.onSynced((r) => {
      if (!r.synced || !mapEl || mapEl.hidden || view.page !== 'map' || !mapEl.offsetParent) return;
      refresh();
    });
  }
})();
