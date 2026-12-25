'use strict';

// 闯关：语法索引和薄弱点。数据来自 /api/path/grammar-index
//
// NCE.pathIndex = { open(el, ctx), stop(), isActive(), hasUnsaved() }，和 path-story.js 的约定相同。
// ctx = { onExit(), go(ref) }，由 feat-path.js 提供；ref 是关卡、语法要点或单元 id。
(function () {
  const NCE = window.NCE;
  if (!NCE) return;

  const esc = (s) => NCE.escapeHtml(s == null ? '' : String(s));
  const LEVELS = ['A1', 'A2', 'B1', 'B2'];

  const style = document.createElement('style');
  style.textContent = `
    .path-index { max-width: 760px; margin: 0 auto; }
    .path-index h2 { margin: 14px 0 6px; }
    .path-index h3 { margin: 22px 0 8px; font-size: 16px; }
    .path-index-tools { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
    .path-index-tools input { flex: 1 1 200px; min-width: 0; min-height: 40px; padding: 8px 12px; border: 1px solid var(--border);
      border-radius: var(--radius-sm); background: var(--card); color: var(--ink); font: inherit; font-size: 16px; }
    .path-index-tools .btn[aria-pressed=true] { border-color: var(--brand); color: var(--brand); }
    .path-index-weak { padding: 12px 14px; margin-bottom: 8px; border: 1px solid var(--border); border-radius: var(--radius); }
    .path-index-weak-title { font-weight: 700; color: var(--ink); overflow-wrap: anywhere; }
    .path-index-sub { font-size: 13px; color: var(--muted); }
    .path-index-btns { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    .path-index-group { border: 1px solid var(--border); border-radius: var(--radius); margin-bottom: 8px; }
    .path-index-group > summary { min-height: 44px; padding: 11px 14px; font-weight: 700; color: var(--ink); cursor: pointer; }
    .path-index-point { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 48px; padding: 8px 14px; border: 0;
      border-top: 1px solid var(--border-soft); background: none; color: var(--ink); font: inherit; font-size: 14px; text-align: left; cursor: pointer; }
    .path-index-point:hover { background: var(--accent-grad-soft); }
    .path-index :is(button, summary, input):focus-visible { outline: none; box-shadow: var(--ring); }
    .path-index-main { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .path-index-main .path-index-sub { display: block; }
    .path-index-ok { flex: none; font-size: 12px; font-weight: 700; color: var(--ok); }
    .path-index-bad { flex: none; font-size: 12px; font-weight: 700; color: var(--bad); }
  `;
  document.head.appendChild(style);

  let root = null;
  let ctx = null;
  let data = null;
  let seq = 0;
  // 点开讲解再回来时，搜索词、等级、展开的分组和滚动位置都还在
  const view = { query: '', level: '', open: new Set(), scroll: 0 };

  const isActive = () => !!(root && root.isConnected);

  async function load() {
    const mine = ++seq;
    if (!data) root.innerHTML = headHtml() + '<p class="hint">加载中…</p>';
    let next;
    try {
      const res = await fetch('/api/path/grammar-index');
      next = await res.json();
      if (!res.ok) throw new Error(next.error || `请求失败（${res.status}）`);
    } catch (e) {
      console.warn('[path] 语法索引加载失败', e);
      if (mine === seq && isActive()) {
        root.innerHTML = `${headHtml()}<p class="hint">语法索引加载失败，请确认学习库服务在运行。</p>` +
          '<button type="button" class="btn" data-act="retry">重试</button>';
      }
      return;
    }
    if (mine !== seq || !isActive()) return;
    data = next;
    render();
    if (view.scroll) window.scrollTo(0, view.scroll);
  }

  const headHtml = () => '<button type="button" class="btn small" data-act="exit">← 返回闯关</button><h2>语法索引</h2>';

  function weakHtml() {
    if (!data.weak.length) {
      return `<p class="path-index-sub">${data.answered ? '目前没有正确率低于 85% 的单元。' : '做过几关以后，这里会列出最该补的单元。'}</p>`;
    }
    return data.weak.map((w) => {
      const buttons = [
        w.grammarRef && ['看语法', w.grammarRef],
        w.redo && [`重做${w.redo.title}`, w.redo.ref],
        w.practice && [`巩固：${w.practice.title}`, w.practice.unitId],
      ].filter(Boolean);
      return `<div class="path-index-weak"><div class="path-index-weak-title">${esc(w.title)}</div>` +
        `<div class="path-index-sub">${esc(w.cefr)} · 正确率 ${w.accuracy}% · ${w.total} 题错 ${w.wrong} 题</div>` +
        `<div class="path-index-btns">${buttons.map(([text, ref]) =>
          `<button type="button" class="btn small" data-act="go" data-ref="${esc(ref)}">${esc(text)}</button>`).join('')}</div></div>`;
    }).join('');
  }

  function pointHtml(p) {
    const r = p.result;
    const mark = !r ? '' : r.correct === r.total
      ? '<span class="path-index-ok">✓ 全对</span>'
      : `<span class="path-index-bad">错 ${r.total - r.correct} 题</span>`;
    return `<button type="button" class="path-index-point" data-act="go" data-ref="${esc(p.id)}">` +
      `<span class="path-index-main">${esc(p.title)}<span class="path-index-sub">${esc(p.cefr)} · ${esc(p.unitTitle)}</span></span>${mark}</button>`;
  }

  function matches(p, group) {
    if (view.level && p.cefr !== view.level) return false;
    const words = view.query.toLowerCase().split(/\s+/).filter(Boolean);
    const text = [p.title, p.unitTitle, group.title, ...p.tags].join(' ').toLowerCase();
    return words.every((word) => text.includes(word));
  }

  function listHtml() {
    const groups = data.groups
      .map((group) => ({ ...group, points: group.points.filter((p) => matches(p, group)) }))
      .filter((group) => group.points.length);
    if (!groups.length) return '<p class="hint">没有找到。换个词试试，例如「现在完成时」「冠词」「used to」。</p>';
    const searching = !!view.query.trim();
    return groups.map((g) =>
      `<details class="path-index-group" data-group="${esc(g.id)}"${searching || view.open.has(g.id) ? ' open' : ''}>` +
      `<summary>${esc(g.title)}（${g.points.length}）</summary>${g.points.map(pointHtml).join('')}</details>`).join('');
  }

  function render() {
    root.innerHTML = `${headHtml()}
      <h3>最该补的</h3>${weakHtml()}
      <h3>全部语法</h3>
      <div class="path-index-tools">
        <input type="search" placeholder="搜语法，例如 现在完成时" aria-label="搜索语法" value="${esc(view.query)}">
        ${['', ...LEVELS].map((level) => `<button type="button" class="btn small" data-act="level" data-level="${level}" aria-pressed="${view.level === level}">${level || '全部'}</button>`).join('')}
      </div>
      <div class="path-index-list">${listHtml()}</div>`;
  }

  // 只重画列表，输入框的焦点和输入法状态不受影响
  function renderList() {
    root.querySelector('.path-index-list').innerHTML = listHtml();
  }

  function onClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const { act, ref, level } = btn.dataset;
    if (act === 'exit') {
      view.scroll = 0;
      ctx.onExit();
    } else if (act === 'retry') load();
    else if (act === 'go') {
      view.scroll = window.scrollY;
      ctx.go(ref);
    } else if (act === 'level') {
      view.level = level;
      for (const b of root.querySelectorAll('[data-act=level]')) b.setAttribute('aria-pressed', String(b.dataset.level === level));
      renderList();
    }
  }

  function open(el, nextCtx) {
    ctx = nextCtx;
    root = document.createElement('div');
    root.className = 'path-index';
    root.addEventListener('click', onClick);
    root.addEventListener('input', (e) => {
      if (!e.target.matches('input[type=search]')) return;
      view.query = e.target.value;
      renderList();
    });
    // toggle 事件不冒泡，用捕获阶段收。搜索时是自动展开的，不记
    root.addEventListener('toggle', (e) => {
      if (view.query.trim() || !e.target.isConnected) return;
      if (e.target.open) view.open.add(e.target.dataset.group);
      else view.open.delete(e.target.dataset.group);
    }, true);
    el.appendChild(root);
    if (data) render(); // 先显示上次的，再取最新成绩
    load();
  }

  NCE.pathIndex = { open, stop() {}, isActive, hasUnsaved: () => false };
})();
