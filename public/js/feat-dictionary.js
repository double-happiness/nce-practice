'use strict';
// 教材词典：在新概念收录的单词库中按中英文检索
(function () {
  const NCE = window.NCE;
  if (!NCE || !NCE.registerFeature) return;

  const { api, speak, escapeHtml, escapeAttr, goToLesson, toast } = NCE;
  const HIST_KEY = 'nce-dict-history';
  const BOOK_KEY = 'nce-dict-book';
  const QUEUE_KEY = 'nce-dict-queue';
  const DETAIL_CACHE_KEY = 'nce_dict_detail_cache';
  const DETAIL_CACHE_MAX = 200;
  const HIST_MAX = 10;
  const PER_PAGE = 25;
  const LV_NAME = ['未学', '学习中', '熟悉', '已掌握'];
  const RETURN_LABELS = {
    listenvocab: '👂 返回听力测试',
    readvocab: '📖 返回阅读测试',
    globalvocab: '🌐 返回总词汇测试',
    vocab: '📚 返回词表',
  };

  const style = document.createElement('style');
  style.textContent = `
    .dict-wrap { max-width: 760px; margin: 0 auto; }
    .dict-head { margin-bottom: 18px; }
    .dict-head h2 { margin: 0 0 6px; font-size: 20px; }
    .dict-head p { margin: 0; font-size: 14px; color: var(--muted, #6b7280); }
    .dict-tools { display: flex; flex-direction: column; gap: 12px; margin-bottom: 16px; }
    .dict-search { display: flex; align-items: center; gap: 8px; position: relative; }
    .dict-search input {
      flex: 1; padding: 12px 36px 12px 14px; font-size: 16px;
      border: 1px solid var(--border, #e4e8f2); border-radius: 12px;
    }
    .dict-search input:focus {
      outline: none; border-color: var(--brand, #2f6fed);
      box-shadow: 0 0 0 3px rgba(47, 111, 237, .16);
    }
    .dict-clear {
      position: absolute; right: 10px; top: 50%; transform: translateY(-50%);
      border: none; background: none; cursor: pointer; font-size: 18px; color: var(--muted-2, #9aa2b1);
      line-height: 1; padding: 4px;
    }
    .dict-clear:hover { color: var(--ink-soft, #3a4356); }
    .dict-kbd { font-size: 11px; color: var(--muted-2, #9aa2b1); white-space: nowrap; }
    .dict-books { display: flex; flex-wrap: wrap; gap: 8px; }
    .dict-chip {
      padding: 6px 14px; border: 1px solid var(--border, #e4e8f2); border-radius: 999px;
      background: #fff; cursor: pointer; font-size: 13px; font-weight: 600;
      color: var(--ink-soft, #3a4356); user-select: none;
    }
    .dict-chip:hover { border-color: var(--brand, #2f6fed); color: var(--brand, #2f6fed); }
    .dict-chip.on { background: var(--brand, #2f6fed); color: #fff; border-color: transparent; }
    .dict-hist { margin-bottom: 4px; }
    .dict-hist-lab { font-size: 12px; color: var(--muted-2, #9aa2b1); margin-bottom: 8px; }
    .dict-hist-list { display: flex; flex-wrap: wrap; gap: 8px; }
    .dict-hist-item {
      padding: 5px 12px; border: 1px dashed var(--border, #e4e8f2); border-radius: 999px;
      background: #fafbfc; cursor: pointer; font-size: 13px; color: var(--ink-soft, #3a4356);
    }
    .dict-hist-item:hover { border-color: var(--brand, #2f6fed); color: var(--brand, #2f6fed); background: #f0f5ff; }
    .dict-hist-clear {
      margin-left: 6px; padding: 0; border: none; background: none; cursor: pointer;
      font-size: 12px; color: var(--muted-2, #9aa2b1);
    }
    .dict-hist-clear:hover { color: var(--brand, #2f6fed); text-decoration: underline; }
    .dict-count { font-size: 13px; color: var(--muted, #6b7280); margin-bottom: 10px; min-height: 20px; }
    .dict-list { display: flex; flex-direction: column; gap: 10px; }
    .dict-item {
      padding: 14px 16px; border: 1px solid var(--border, #e4e8f2); border-radius: 12px; background: #fff;
    }
    .dict-item-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
    .dict-word {
      font-size: 22px; font-weight: 700; color: var(--ink, #1b2030); cursor: pointer;
      border-bottom: 1px dashed transparent;
    }
    .dict-word:hover { border-bottom-color: var(--brand, #2f6fed); color: var(--brand, #2f6fed); }
    .dict-phon { font-size: 14px; color: var(--muted, #6b7280); }
    .dict-pos { font-size: 13px; font-weight: 600; color: var(--brand, #2f6fed); }
    .dict-badge {
      font-size: 11px; padding: 2px 8px; border-radius: 999px; font-weight: 600; white-space: nowrap;
    }
    .dict-badge.lv0 { background: #f1f5f9; color: #64748b; }
    .dict-badge.lv1 { background: #fef3c7; color: #b45309; }
    .dict-badge.lv2 { background: #dbeafe; color: #1d4ed8; }
    .dict-badge.lv3 { background: #dcfce7; color: #15803d; }
    .dict-spk { cursor: pointer; font-size: 18px; opacity: .65; border: none; background: none; padding: 0; line-height: 1; }
    .dict-detail .dict-spk { flex: none; width: 22px; font-size: 16px; text-align: left; position: relative; top: 1px; } /* 22 + 间距 6 = 下面译文的缩进 28 */
    .dict-spk:hover { opacity: 1; }
    .dict-star {
      cursor: pointer; font-size: 20px; line-height: 1; flex: none;
      color: #cbd2de; user-select: none; transition: color .12s, transform .12s;
      border: none; background: none; padding: 0;
    }
    .dict-star.on { color: #f5a623; }
    .dict-star:hover { transform: scale(1.12); }
    .dict-actions { display: flex; align-items: center; gap: 8px; margin-left: auto; }
    .dict-cn { font-size: 16px; color: var(--ink-soft, #3a4356); margin-top: 8px; }
    .dict-eg { font-size: 14px; color: var(--muted, #6b7280); margin-top: 8px; line-height: 1.6; }
    .dict-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 10px; flex-wrap: wrap; }
    .dict-src {
      display: inline-flex; align-items: center; gap: 4px; padding: 0;
      border: none; background: none; cursor: pointer; font-size: 13px; color: var(--brand, #2f6fed);
    }
    .dict-src:hover { text-decoration: underline; }
    .dict-mark { background: #fef08a; color: inherit; border-radius: 3px; padding: 0 1px; }
    .dict-pager { display: flex; align-items: center; justify-content: center; gap: 12px; margin-top: 16px; }
    .dict-pager button {
      border: 1px solid var(--border, #e4e8f2); background: #fff; border-radius: 8px;
      padding: 7px 14px; font-size: 13px; font-weight: 600; cursor: pointer;
    }
    .dict-pager button:disabled { opacity: .4; cursor: not-allowed; }
    .dict-pager .pg { font-size: 13px; color: var(--muted, #6b7280); }
    .dict-empty, .dict-hint { text-align: center; color: var(--muted, #6b7280); padding: 36px 16px; font-size: 14px; line-height: 1.7; }
    .dict-msg { text-align: center; color: var(--muted, #6b7280); padding: 24px 0; }
    .dict-queue-bar {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      padding: 12px 14px; margin-bottom: 14px; border-radius: 12px;
      background: linear-gradient(135deg, #eff6ff, #f0fdf4); border: 1px solid #bfdbfe;
    }
    .dict-queue-bar .ql { font-size: 14px; font-weight: 700; color: #1e40af; }
    .dict-queue-bar .qr { display: flex; gap: 8px; flex-wrap: wrap; }
    .dict-queue-btn {
      padding: 6px 14px; border: 1px solid var(--border, #e4e8f2); border-radius: 8px;
      background: #fff; cursor: pointer; font-size: 13px; font-weight: 600;
    }
    .dict-queue-btn:hover { border-color: var(--brand, #2f6fed); color: var(--brand, #2f6fed); }
    .dict-queue-btn.primary { background: var(--brand, #2f6fed); color: #fff; border-color: transparent; }
    .dict-queue-btn.primary:hover { opacity: .92; color: #fff; }
    .dict-queue-done { text-align: center; padding: 40px 16px; }
    .dict-queue-done h3 { margin: 0 0 8px; font-size: 20px; color: #15803d; }
    .dict-tools.queue-hide { display: none; }
    .dict-more {
      margin-top: 10px; padding: 0; border: none; background: none; cursor: pointer;
      font-size: 13px; font-weight: 600; color: var(--brand, #2f6fed);
    }
    .dict-more:hover { text-decoration: underline; }
    .dict-more.loading { opacity: .6; pointer-events: none; }
    .dict-detail {
      margin-top: 12px; padding-top: 12px; border-top: 1px dashed var(--border, #e4e8f2);
      display: none;
    }
    .dict-detail.open { display: block; }
    .dict-sec { margin-bottom: 14px; }
    .dict-sec:last-child { margin-bottom: 0; }
    .dict-sec-title {
      font-size: 12px; font-weight: 700; color: var(--muted, #6b7280);
      text-transform: uppercase; letter-spacing: .04em; margin-bottom: 8px;
    }
    .dict-col-list, .dict-ex-list, .dict-pat-list { display: flex; flex-direction: column; gap: 8px; }
    .dict-col-item, .dict-ex-item {
      font-size: 14px; line-height: 1.55; color: var(--ink-soft, #3a4356);
      padding: 8px 10px; background: #f8fafc; border-radius: 8px;
    }
    .dict-col-en, .dict-ex-en { font-weight: 600; color: var(--ink, #1b2030); display: flex; align-items: baseline; gap: 6px; }
    .dict-col-en > span, .dict-ex-en > span, .dict-pat-li-en > span { flex: 1; min-width: 0; }
    .dict-col-cn, .dict-ex-cn, .dict-ex-src { font-size: 13px; color: var(--muted, #6b7280); margin-top: 2px; padding-left: 28px; }
    .dict-ex-src { margin-top: 4px; }
    .dict-ex-go { margin: 4px 0 0 28px; font-size: 13px; text-align: left; }
    .dict-pat-item {
      padding: 10px 12px; background: #f0f5ff; border-radius: 8px; border-left: 3px solid var(--brand, #2f6fed);
    }
    .dict-pat-title { font-size: 14px; font-weight: 700; color: var(--ink, #1b2030); }
    .dict-pat-explain { font-size: 13px; color: var(--ink-soft, #3a4356); margin-top: 4px; line-height: 1.55; }
    .dict-pat-exs { margin: 8px 0 0; padding-left: 0; list-style: none; font-size: 13px; color: var(--muted, #6b7280); line-height: 1.6; }
    .dict-pat-li { margin-bottom: 8px; }
    .dict-pat-li:last-child { margin-bottom: 0; }
    .dict-pat-li-en { display: flex; align-items: baseline; gap: 6px; color: var(--ink, #1b2030); font-weight: 600; }
    .dict-pat-cn { font-size: 13px; color: var(--muted, #6b7280); margin-top: 2px; padding-left: 28px; }
    .dict-detail-empty { font-size: 13px; color: var(--muted-2, #9aa2b1); }
    .dict-form-groups { display: flex; flex-direction: column; gap: 10px; }
    .dict-form-group { padding: 10px 12px; background: #f8fafc; border-radius: 8px; }
    .dict-form-group-title { font-size: 12px; font-weight: 700; color: var(--ink-soft, #3a4356); margin-bottom: 6px; }
    .dict-form-table { width: 100%; border-collapse: collapse; font-size: 14px; }
    .dict-form-table td { padding: 4px 0; vertical-align: top; line-height: 1.5; }
    .dict-form-label { color: var(--muted, #6b7280); width: 38%; padding-right: 8px; white-space: nowrap; }
    .dict-form-val { color: var(--ink, #1b2030); font-weight: 600; display: flex; align-items: baseline; gap: 6px; }
    .dict-syn-list, .dict-rel-list { display: flex; flex-wrap: wrap; gap: 8px; }
    .dict-syn-item, .dict-rel-item {
      display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap;
      padding: 6px 10px; background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px;
      font-size: 14px;
    }
    .dict-rel-item { background: #fefce8; border-color: #fde68a; }
    .dict-syn-link, .dict-rel-link {
      border: none; background: none; cursor: pointer; font-size: 14px; font-weight: 700;
      color: var(--brand, #2f6fed); padding: 0;
    }
    .dict-syn-link:hover, .dict-rel-link:hover { text-decoration: underline; }
    .dict-syn-cn, .dict-syn-note, .dict-rel-note { font-size: 12px; color: var(--muted, #6b7280); }
    .dict-var-list { display: flex; flex-direction: column; gap: 6px; }
    .dict-var-item { font-size: 14px; color: var(--ink-soft, #3a4356); padding: 6px 10px; background: #f8fafc; border-radius: 8px; }
    .dict-var-form { font-weight: 600; color: var(--ink, #1b2030); }
    .dict-overlay {
      position: fixed; inset: 0; z-index: 9000; display: none;
      align-items: flex-end; justify-content: center;
    }
    .dict-overlay.open { display: flex; }
    .dict-overlay-backdrop {
      position: absolute; inset: 0; background: rgba(15, 23, 42, .42);
    }
    .dict-overlay-sheet {
      position: relative; z-index: 1; width: min(760px, 100%); max-height: min(88vh, 900px);
      background: var(--bg, #f6f8fc); border-radius: 16px 16px 0 0;
      box-shadow: 0 -8px 40px rgba(15, 23, 42, .18);
      display: flex; flex-direction: column; overflow: hidden;
    }
    @media (min-width: 720px) {
      .dict-overlay { align-items: center; padding: 24px 16px; }
      .dict-overlay-sheet { border-radius: 16px; max-height: min(84vh, 900px); }
    }
    .dict-overlay-bar {
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      padding: 12px 16px; border-bottom: 1px solid var(--border, #e4e8f2);
      background: #fff; flex: none;
    }
    .dict-overlay-back {
      border: none; background: none; cursor: pointer; font-size: 15px; font-weight: 700;
      color: var(--brand, #2f6fed); padding: 4px 0;
    }
    .dict-overlay-back:hover { text-decoration: underline; }
    .dict-overlay-full {
      border: 1px solid var(--border, #e4e8f2); background: #fff; cursor: pointer;
      font-size: 12px; font-weight: 600; color: var(--muted, #6b7280);
      padding: 6px 10px; border-radius: 8px; white-space: nowrap;
    }
    .dict-overlay-full:hover { border-color: var(--brand, #2f6fed); color: var(--brand, #2f6fed); }
    .dict-overlay-body { flex: 1; overflow: auto; padding: 16px; -webkit-overflow-scrolling: touch; }
    body.dict-overlay-open { overflow: hidden; }
    .dict-overlay-body .dict-head h2 { font-size: 18px; }
    .dict-return-bar {
      display: flex; align-items: center; gap: 10px; margin-bottom: 14px;
    }
    .dict-return-bar .dict-queue-btn { font-size: 14px; }
  `;
  document.head.appendChild(style);

  let panelEl = null;
  let mainPanelEl = null;
  let overlayRoot = null;
  let overlayBodyEl = null;
  let overlayMode = false;
  let overlayReturn = null;
  let META = null;
  let totalWords = 0;
  let timer = null;
  let starSet = new Set();
  let lastWords = [];
  let keyBound = false;
  const detailCache = new Map();

  function loadDetailCacheFromStorage() {
    try {
      const raw = localStorage.getItem(DETAIL_CACHE_KEY);
      if (!raw) return;
      const store = JSON.parse(raw);
      if (!store || typeof store !== 'object') return;
      Object.keys(store)
        .sort((a, b) => (store[b].ts || 0) - (store[a].ts || 0))
        .slice(0, DETAIL_CACHE_MAX)
        .forEach((k) => {
          const entry = store[k];
          if (entry && entry.data) detailCache.set(k, entry.data);
        });
    } catch (e) { /* ignore */ }
  }

  function persistDetailCacheEntry(key, data) {
    try {
      let store = {};
      try { store = JSON.parse(localStorage.getItem(DETAIL_CACHE_KEY) || '{}'); } catch (e) { store = {}; }
      store[key] = { data, ts: Date.now() };
      const keys = Object.keys(store).sort((a, b) => (store[b].ts || 0) - (store[a].ts || 0));
      while (keys.length > DETAIL_CACHE_MAX) delete store[keys.pop()];
      localStorage.setItem(DETAIL_CACHE_KEY, JSON.stringify(store));
    } catch (e) { /* ignore */ }
  }

  loadDetailCacheFromStorage();
  const st = { book: '', q: '', page: 0, queue: null, expandDetail: false };

  function wordKey(word) {
    return String(word || '').trim().toLowerCase();
  }

  function loadBookPref() {
    try {
      if (typeof NCEStore !== 'undefined') {
        const v = NCEStore.get('nce-dict-book');
        return v != null ? String(v) : '';
      }
      return localStorage.getItem(BOOK_KEY) || '';
    } catch (e) { return ''; }
  }

  function saveBookPref() {
    try {
      if (typeof NCEStore !== 'undefined') NCEStore.set('nce-dict-book', st.book);
      else localStorage.setItem(BOOK_KEY, st.book);
    } catch (e) { /* ignore */ }
  }

  function syncHash() {
    if (overlayMode) return;
    const params = new URLSearchParams();
    const q = st.q.trim();
    if (q) params.set('q', q);
    if (st.book) params.set('book', st.book);
    const tail = params.toString();
    const hash = '#dictionary' + (tail ? '?' + tail : '');
    if (location.hash !== hash) history.replaceState(null, '', hash);
  }

  function isDictionaryPageActive() {
    const panel = document.getElementById('feat-dictionary');
    return !!(panel && !panel.classList.contains('hidden') && !overlayMode);
  }

  function ensureOverlay() {
    if (overlayRoot) return;
    overlayRoot = document.createElement('div');
    overlayRoot.className = 'dict-overlay';
    overlayRoot.id = 'dictOverlay';
    overlayRoot.innerHTML =
      '<div class="dict-overlay-backdrop" data-act="close"></div>' +
      '<div class="dict-overlay-sheet" role="dialog" aria-modal="true" aria-label="查词典">' +
      '<div class="dict-overlay-bar">' +
      '<button type="button" class="dict-overlay-back" data-act="back">← 返回继续</button>' +
      '<button type="button" class="dict-overlay-full" data-act="full">在词典页打开</button>' +
      '</div>' +
      '<div class="dict-overlay-body"></div>' +
      '</div>';
    document.body.appendChild(overlayRoot);
    overlayBodyEl = overlayRoot.querySelector('.dict-overlay-body');
    overlayRoot.querySelector('[data-act="back"]').onclick = () => closeDictOverlay();
    overlayRoot.querySelector('[data-act="close"]').onclick = () => closeDictOverlay();
    overlayRoot.querySelector('[data-act="full"]').onclick = () => {
      const q = st.q;
      const book = st.book;
      closeDictOverlay({ restoreScroll: false });
      NCE.goToDictionary(q, book, { forcePage: true });
    };
  }

  function closeDictOverlay(opts) {
    if (!overlayMode) return;
    overlayMode = false;
    panelEl = mainPanelEl;
    if (overlayRoot) overlayRoot.classList.remove('open');
    document.body.classList.remove('dict-overlay-open');
    const ret = overlayReturn;
    overlayReturn = null;
    const keepReturn = opts && opts.restoreScroll === false;
    if (!keepReturn && NCE.dictReturnState) NCE.dictReturnState = null;
    if (opts && opts.restoreScroll === false) return;
    if (ret && typeof ret.scrollY === 'number') {
      setTimeout(() => window.scrollTo(0, ret.scrollY), 80);
    }
  }

  function refreshOverlayBackLabel() {
    if (!overlayRoot) return;
    const btn = overlayRoot.querySelector('[data-act="back"]');
    if (!btn) return;
    const label = (NCE.dictReturnState && NCE.dictReturnState.label) || '← 返回继续';
    btn.textContent = label;
  }

  async function openDictOverlay(q, book) {
    if (NCE.hideDictReturnBar) NCE.hideDictReturnBar();
    ensureOverlay();
    overlayReturn = { scrollY: window.scrollY };
    overlayMode = true;
    panelEl = overlayBodyEl;
    st.q = String(q == null ? '' : q);
    if (book != null && book !== '') st.book = String(book);
    else if (!st.book) st.book = loadBookPref();
    st.page = 0;
    st.expandDetail = !!st.q.trim();
    refreshOverlayBackLabel();
    overlayRoot.classList.add('open');
    document.body.classList.add('dict-overlay-open');
    if (!META) META = await api('/api/meta').catch(() => ({ books: [{ id: 1 }] }));
    await Promise.all([loadTotal(), loadStars()]);
    renderShell();
    if (st.q.trim()) search();
    else renderIdle();
  }

  function hl(text, q) {
    const s = String(text == null ? '' : text);
    if (!q || !s) return escapeHtml(s);
    const kw = q.trim();
    if (!kw) return escapeHtml(s);
    const low = s.toLowerCase();
    const kwLow = kw.toLowerCase();
    let out = '';
    let i = 0;
    while (i < s.length) {
      const idx = low.indexOf(kwLow, i);
      if (idx < 0) {
        out += escapeHtml(s.slice(i));
        break;
      }
      out += escapeHtml(s.slice(i, idx));
      out += '<mark class="dict-mark">' + escapeHtml(s.slice(idx, idx + kw.length)) + '</mark>';
      i = idx + kw.length;
    }
    return out;
  }

  function levelBadge(lv) {
    const n = Number(lv) || 0;
    return `<span class="dict-badge lv${n}">${LV_NAME[n] || LV_NAME[0]}</span>`;
  }

  async function loadStars() {
    const d = await api('/api/vocab/stars').catch(() => ({ words: [] }));
    starSet = new Set((d.words || []).map((w) => wordKey(w.word)));
  }

  function starBtn(w) {
    const on = starSet.has(wordKey(w.word));
    return `<button type="button" class="dict-star${on ? ' on' : ''}" data-word="${escapeAttr(w.word)}" title="${on ? '移出生词本' : '加入生词本'}">${on ? '★' : '☆'}</button>`;
  }

  async function copyWord(word) {
    const text = String(word || '').trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast(`已复制：${text}`, 'ok');
    } catch (e) {
      toast(text, 'ok');
    }
  }

  async function toggleStar(word, btn) {
    const key = wordKey(word);
    const w = lastWords.find((x) => wordKey(x.word) === key);
    if (!w) return;
    const on = starSet.has(key);
    btn.classList.toggle('on', !on);
    btn.textContent = on ? '☆' : '★';
    btn.title = on ? '加入生词本' : '移出生词本';
    try {
      if (on) {
        await api('/api/vocab/unstar', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ word: w.word }),
        });
        starSet.delete(key);
        toast(`已移出生词本：${w.word}`, 'ok');
      } else {
        await api('/api/vocab/star', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            word: w.word,
            phon: w.phon || '',
            pos: w.pos || '',
            cn: w.cn || '',
            eg: w.eg || '',
            book: w.book,
            lesson: w.lesson,
          }),
        });
        starSet.add(key);
        toast(`⭐ 已加入生词本：${w.word}`, 'ok');
      }
    } catch (e) {
      btn.classList.toggle('on', on);
      btn.textContent = on ? '★' : '☆';
      btn.title = on ? '移出生词本' : '加入生词本';
    }
  }

  function spkBtn(text) {
    const t = String(text || '').trim();
    if (!t) return '';
    return `<button type="button" class="dict-spk" data-speak="${escapeAttr(t)}" title="朗读">🔊</button>`;
  }

  function normalizePatExample(ex) {
    if (ex == null) return { en: '', cn: '' };
    if (typeof ex === 'string') {
      const en = ex.replace(/\s*[（(][^）)]+[）)]\s*$/, '').trim();
      const m = ex.match(/[（(]([^）)]+)[）)]\s*$/);
      return { en, cn: m ? m[1].trim() : '' };
    }
    if (typeof ex === 'object') {
      let en = ex.en != null ? ex.en : (ex.text || ex.english || '');
      let cn = ex.cn != null ? ex.cn : (ex.zh || ex.chinese || '');
      if (en && typeof en === 'object') {
        cn = cn || en.cn || '';
        en = en.en || en.text || '';
      }
      en = String(en || '').trim();
      cn = String(cn || '').trim();
      if (!en || en === '[object Object]') return { en: '', cn: '' };
      return { en, cn };
    }
    const raw = String(ex);
    const en = raw.replace(/\s*[（(][^）)]+[）)]\s*$/, '').trim();
    const m = raw.match(/[（(]([^）)]+)[）)]\s*$/);
    return { en, cn: m ? m[1].trim() : '' };
  }

  function patExampleHtml(ex, q) {
    const { en, cn } = normalizePatExample(ex);
    if (!en) return '';
    return (
      '<li class="dict-pat-li">' +
      `<div class="dict-pat-li-en">${spkBtn(en)}<span>${hl(en, q)}</span></div>` +
      (cn ? `<div class="dict-pat-cn">${hl(cn, q)}</div>` : '') +
      '</li>'
    );
  }

  function detailSectionHtml(detail, q) {
    const cols = detail.collocations || [];
    const pats = detail.patterns || [];
    const exs = detail.examples || [];
    const forms = detail.forms || [];
    const syns = detail.synonyms || [];
    const related = detail.related || [];
    const variants = detail.variants || [];
    let html = '';
    if (detail.source === 'global') {
      html +=
        '<div class="dict-detail-empty" style="margin-bottom:10px;padding:0;background:none">' +
        '🌐 全局词库' + (detail.bandLabel ? ' · ' + escapeHtml(detail.bandLabel) : '') +
        ' · 不在教材词表中' +
        '</div>';
    }
    if (forms.length) {
      html +=
        '<div class="dict-sec"><div class="dict-sec-title">词形变化</div><div class="dict-form-groups">' +
        forms.map((g) =>
          '<div class="dict-form-group">' +
          (g.group ? `<div class="dict-form-group-title">${escapeHtml(g.group)}</div>` : '') +
          '<table class="dict-form-table"><tbody>' +
          (g.items || []).map((it) =>
            '<tr>' +
            `<td class="dict-form-label">${escapeHtml(it.label)}</td>` +
            `<td class="dict-form-val">${spkBtn(it.form)}<span>${hl(it.form, q)}</span></td>` +
            '</tr>'
          ).join('') +
          '</tbody></table></div>'
        ).join('') +
        '</div></div>';
    }
    if (syns.length) {
      html +=
        '<div class="dict-sec"><div class="dict-sec-title">同义词 / 近义词</div><div class="dict-syn-list">' +
        syns.map((s) =>
          '<span class="dict-syn-item">' +
          `<button type="button" class="dict-syn-link" data-word="${escapeAttr(s.word)}">${escapeHtml(s.word)}</button>` +
          (s.cn ? `<span class="dict-syn-cn">${escapeHtml(s.cn)}</span>` : '') +
          (s.note ? `<span class="dict-syn-note">${escapeHtml(s.note)}</span>` : '') +
          '</span>'
        ).join('') +
        '</div></div>';
    }
    if (related.length) {
      html +=
        '<div class="dict-sec"><div class="dict-sec-title">相关表达</div><div class="dict-rel-list">' +
        related.map((r) =>
          '<span class="dict-rel-item">' +
          `<button type="button" class="dict-rel-link" data-word="${escapeAttr(r.word)}">${escapeHtml(r.word)}</button>` +
          (r.cn ? `<span class="dict-syn-cn">${escapeHtml(r.cn)}</span>` : '') +
          (r.note ? `<span class="dict-rel-note">${escapeHtml(r.note)}</span>` : '') +
          '</span>'
        ).join('') +
        '</div></div>';
    }
    if (variants.length) {
      html +=
        '<div class="dict-sec"><div class="dict-sec-title">拼写变体</div><div class="dict-var-list">' +
        variants.map((v) =>
          '<div class="dict-var-item">' +
          `<span class="dict-var-form">${hl(v.form, q)}</span>` +
          (v.note ? ` <span class="dict-syn-note">${escapeHtml(v.note)}</span>` : '') +
          '</div>'
        ).join('') +
        '</div></div>';
    }
    if (!cols.length && !pats.length && !exs.length && !forms.length && !syns.length && !related.length && !variants.length) {
      return html + '<div class="dict-detail-empty">暂无更多搭配与例句</div>';
    }
    if (cols.length) {
      html +=
        '<div class="dict-sec"><div class="dict-sec-title">固定搭配 / 短语</div><div class="dict-col-list">' +
        cols.map((c) =>
          '<div class="dict-col-item">' +
          `<div class="dict-col-en">${spkBtn(c.en)}<span>${hl(c.en, q)}</span></div>` +
          (c.cn ? `<div class="dict-col-cn">${hl(c.cn, q)}</div>` : '') +
          '</div>'
        ).join('') +
        '</div></div>';
    }
    if (pats.length) {
      html +=
        '<div class="dict-sec"><div class="dict-sec-title">课内常用句型</div><div class="dict-pat-list">' +
        pats.map((p) =>
          '<div class="dict-pat-item">' +
          `<div class="dict-pat-title">${escapeHtml(p.title)}</div>` +
          (p.explain ? `<div class="dict-pat-explain">${escapeHtml(p.explain)}</div>` : '') +
          (p.examples && p.examples.length
            ? '<ul class="dict-pat-exs">' +
              p.examples.map((ex) => patExampleHtml(ex, q)).join('') +
              '</ul>'
            : '') +
          '</div>'
        ).join('') +
        '</div></div>';
    }
    if (exs.length) {
      html +=
        '<div class="dict-sec"><div class="dict-sec-title">例句</div><div class="dict-ex-list">' +
        exs.map((ex) =>
          '<div class="dict-ex-item">' +
          `<div class="dict-ex-en">${spkBtn(ex.en)}<span>${hl(ex.en, q)}</span></div>` +
          (ex.cn ? `<div class="dict-ex-cn">${hl(ex.cn, q)}</div>` : '') +
          (ex.lesson
            ? `<button type="button" class="dict-ex-go dict-src" data-book="${ex.book}" data-lesson="${ex.lesson}" data-word="${escapeAttr(q)}">` +
              `📖 第${ex.book}册 · Lesson ${ex.lesson}${ex.lessonTitle ? ' · ' + escapeHtml(ex.lessonTitle) : ''} →` +
              '</button>'
            : '') +
          '</div>'
        ).join('') +
        '</div></div>';
    }
    return html;
  }

  async function loadWordDetail(word) {
    const key = wordKey(word);
    if (detailCache.has(key)) {
      const cached = detailCache.get(key);
      persistDetailCacheEntry(key, cached);
      return cached;
    }
    const d = await api('/api/words/detail?word=' + encodeURIComponent(word)).catch(() => null);
    if (d && d.word) {
      detailCache.set(key, d);
      persistDetailCacheEntry(key, d);
    }
    return d;
  }

  async function openDetail(btn, forceOpen) {
    const word = btn.dataset.word || '';
    const box = btn.closest('.dict-item')?.querySelector('.dict-detail');
    if (!box) return;
    if (forceOpen && !box.classList.contains('open')) {
      box.classList.add('open');
      btn.textContent = '收起详情 ▲';
    } else if (!forceOpen) {
      const open = box.classList.toggle('open');
      btn.textContent = open ? '收起详情 ▲' : '展开词形 · 搭配 · 例句 ▼';
      if (!open) return;
    }
    if (box.dataset.loaded === '1') return;
    btn.classList.add('loading');
    box.innerHTML = '<div class="dict-detail-empty">加载中…</div>';
    const detail = await loadWordDetail(word);
    btn.classList.remove('loading');
    if (!detail) {
      const item = btn.closest('.dict-item');
      const isGlobal = item && item.dataset.source === 'global';
      box.innerHTML =
        '<div class="dict-detail-empty">' +
        (isGlobal
          ? '该词来自全局词库，暂无教材搭配与句型。'
          : '暂无更多搭配与例句') +
        '</div>';
      box.dataset.loaded = '1';
      return;
    }
    box.dataset.loaded = '1';
    box.innerHTML = detailSectionHtml(detail, word);
    bindResultActions(box.closest('.dict-list') || box.parentElement);
  }

  async function toggleDetail(btn) {
    const box = btn.closest('.dict-item')?.querySelector('.dict-detail');
    if (box && box.classList.contains('open')) {
      box.classList.remove('open');
      btn.textContent = '展开词形 · 搭配 · 例句 ▼';
      return;
    }
    await openDetail(btn, true);
  }

  function autoExpandForQuery(root, q) {
    if (!root || !q) return;
    const key = wordKey(q);
    const items = root.querySelectorAll('.dict-item');
    let target = null;
    items.forEach((item) => {
      const btn = item.querySelector('.dict-more');
      if (btn && wordKey(btn.dataset.word) === key) target = btn;
    });
    if (target) {
      openDetail(target, true);
      return;
    }
    if (items.length === 1) {
      const btn = items[0].querySelector('.dict-more');
      if (btn) openDetail(btn, true);
    }
  }

  function autoExpandDetails(root) {
    autoExpandForQuery(root, st.q);
  }

  function bindResultActions(root) {
    root.querySelectorAll('.dict-word').forEach((el) => {
      el.onclick = () => copyWord(el.textContent);
    });
    root.querySelectorAll('.dict-spk').forEach((el) => {
      el.onclick = (e) => {
        e.stopPropagation();
        speak(el.dataset.speak);
      };
    });
    root.querySelectorAll('.dict-star').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        toggleStar(btn.dataset.word, btn);
      };
    });
    root.querySelectorAll('.dict-src').forEach((btn) => {
      btn.onclick = () => {
        if (!goToLesson) return;
        if (overlayMode) closeDictOverlay();
        goToLesson(btn.dataset.book, btn.dataset.lesson, { highlightWord: btn.dataset.word });
      };
    });
    root.querySelectorAll('.dict-more').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        toggleDetail(btn);
      };
    });
    root.querySelectorAll('.dict-syn-link, .dict-rel-link').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const w = btn.dataset.word || '';
        if (!w || !NCE.goToDictionary) return;
        NCE.goToDictionary(w);
      };
    });
  }

  function loadQueue() {
    try {
      const raw = sessionStorage.getItem(QUEUE_KEY);
      if (!raw) { st.queue = null; return; }
      const q = JSON.parse(raw);
      if (!q || !Array.isArray(q.words) || !q.words.length) { st.queue = null; return; }
      st.queue = q;
      if (typeof st.queue.idx !== 'number') st.queue.idx = 0;
    } catch (e) {
      st.queue = null;
    }
  }

  function saveQueue() {
    if (st.queue && st.queue.words && st.queue.words.length) {
      sessionStorage.setItem(QUEUE_KEY, JSON.stringify(st.queue));
    } else {
      sessionStorage.removeItem(QUEUE_KEY);
    }
  }

  function exitQueue() {
    st.queue = null;
    sessionStorage.removeItem(QUEUE_KEY);
  }

  function inQueueMode() {
    return !!(st.queue && st.queue.words && st.queue.words.length);
  }

  function wordCardHtml(w, q) {
    const book = w.book != null ? w.book : (st.book || '');
    const src = w.source ? ` data-source="${escapeAttr(w.source)}"` : '';
    return (
      '<article class="dict-item"' + src + '>' +
      '<div class="dict-item-head">' +
      `<span class="dict-word" title="点击复制">${hl(w.word, q || w.word)}</span>` +
      (w.phon ? `<span class="dict-phon">${hl(w.phon, q || w.word)}</span>` : '') +
      (w.pos ? `<span class="dict-pos">${escapeHtml(w.pos)}</span>` : '') +
      levelBadge(w.level) +
      `<span class="dict-actions">` +
      starBtn(w) +
      `<span class="dict-spk" data-speak="${escapeAttr(w.word)}" title="朗读">🔊</span>` +
      `</span>` +
      '</div>' +
      (w.cn ? `<div class="dict-cn">${hl(w.cn, q || w.word)}</div>` : '') +
      (w.eg ? `<div class="dict-eg">${hl(w.eg, q || w.word)}</div>` : '') +
      `<button type="button" class="dict-more" data-word="${escapeAttr(w.word)}">展开词形 · 搭配 · 例句 ▼</button>` +
      `<div class="dict-detail" data-word="${escapeAttr(w.word)}"></div>` +
      (w.lesson
        ? '<div class="dict-foot">' +
          `<button type="button" class="dict-src" data-book="${book}" data-lesson="${w.lesson}" data-word="${escapeAttr(w.word)}">` +
          `📖 第${book}册 · Lesson ${w.lesson}${w.lessonTitle ? ' · ' + escapeHtml(w.lessonTitle) : ''} →` +
          '</button></div>'
        : w.source === 'global'
          ? `<div class="dict-foot"><span class="dict-src" style="cursor:default">🌐 全局词库 · ${escapeHtml(w.bandLabel || 'CEFR')}</span></div>`
          : '') +
      '</article>'
    );
  }

  function loadHistory() {
    try {
      let raw;
      if (typeof NCEStore !== 'undefined') raw = NCEStore.get('nce-dict-history');
      else raw = localStorage.getItem(HIST_KEY);
      const arr = raw ? (Array.isArray(raw) ? raw : JSON.parse(raw)) : [];
      return Array.isArray(arr) ? arr.filter((s) => typeof s === 'string' && s.trim()) : [];
    } catch (e) {
      return [];
    }
  }

  function saveHistory(list) {
    try {
      const sliced = list.slice(0, HIST_MAX);
      if (typeof NCEStore !== 'undefined') NCEStore.set('nce-dict-history', sliced);
      else localStorage.setItem(HIST_KEY, JSON.stringify(sliced));
    } catch (e) { /* ignore */ }
  }

  function addHistory(q) {
    const text = String(q || '').trim();
    if (!text) return;
    const list = loadHistory().filter((s) => s !== text);
    list.unshift(text);
    saveHistory(list);
  }

  function clearHistory() {
    try {
      if (typeof NCEStore !== 'undefined') NCEStore.set('nce-dict-history', []);
      else localStorage.removeItem(HIST_KEY);
    } catch (e) { /* ignore */ }
  }

  function historyHtml() {
    const list = loadHistory();
    if (!list.length) return '';
    return (
      '<div class="dict-hist">' +
      '<div class="dict-hist-lab">最近搜索' +
      '<button type="button" class="dict-hist-clear">清空</button></div>' +
      '<div class="dict-hist-list">' +
      list.map((q) => `<button type="button" class="dict-hist-item" data-q="${escapeAttr(q)}">${escapeHtml(q)}</button>`).join('') +
      '</div></div>'
    );
  }

  function bindHistory(root) {
    root.querySelectorAll('.dict-hist-item').forEach((btn) => {
      btn.onclick = () => {
        st.q = btn.dataset.q || '';
        st.page = 0;
        const qInput = panelEl.querySelector('.dict-q');
        if (qInput) qInput.value = st.q;
        updateClearBtn();
        search();
      };
    });
    const clearBtn = root.querySelector('.dict-hist-clear');
    if (clearBtn) {
      clearBtn.onclick = () => {
        clearHistory();
        renderIdle();
      };
    }
  }

  function updateClearBtn() {
    const btn = panelEl && panelEl.querySelector('.dict-clear');
    if (btn) btn.classList.toggle('hidden', !st.q.trim());
  }

  async function loadTotal() {
    const d = await api('/api/words/stats' + (st.book ? `?book=${encodeURIComponent(st.book)}` : ''))
      .catch(() => ({ total: 0 }));
    totalWords = d.total || 0;
  }

  function renderIdle() {
    const countEl = panelEl.querySelector('.dict-count');
    const box = panelEl.querySelector('.dict-results');
    if (countEl) countEl.textContent = '';
    if (!box) return;
    let queueHint = '';
    try {
      const q = JSON.parse(sessionStorage.getItem(QUEUE_KEY) || 'null');
      if (q && q.words && q.words.length) {
        const left = Math.max(0, q.words.length - (Number(q.idx) || 0));
        queueHint =
          '<div class="dict-hist" style="margin-bottom:12px">' +
          `<button type="button" class="dict-hist-item" id="dictResumeQueue">继续错词复习（剩 ${left} 个）</button></div>`;
      }
    } catch (e) { /* ignore */ }
    box.innerHTML =
      queueHint +
      historyHtml() +
      '<div class="dict-hint">输入关键词开始查询<br><span style="font-size:13px">英文查整词 · 中文查释义（不含例句碎片）· 按 <b>/</b> 快速聚焦</span></div>';
    bindHistory(box);
    const resume = box.querySelector('#dictResumeQueue');
    if (resume) {
      resume.onclick = () => {
        loadQueue();
        if (inQueueMode()) renderQueueContent();
      };
    }
  }

  function renderShell() {
    const books = (META && META.books) || [{ id: 1, title: '第一册' }];
    const headTitle = overlayMode ? '📕 查词' : '📕 查词典';
    const returnBar = (!overlayMode && NCE.dictReturnState)
      ? `<div class="dict-return-bar"><button type="button" class="dict-queue-btn primary" id="dictPageBack">${escapeHtml(NCE.dictReturnState.label || '← 返回继续')}</button></div>`
      : '';
    panelEl.innerHTML =
      returnBar +
      '<div class="dict-wrap">' +
      '<div class="dict-head">' +
      `<h2>${headTitle}</h2>` +
      `<p>在${st.book ? `第${st.book}册教材 + 全局` : '教材 + 全局'}词库共 <b>${totalWords || '…'}</b> 个词条中检索。</p>` +
      '</div>' +
      '<div class="dict-queue-slot"></div>' +
      '<div class="dict-tools">' +
      '<div class="dict-search">' +
      `<input type="text" class="dict-q" placeholder="英文 / 中文 / 例句 / 音标…" value="${escapeAttr(st.q)}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">` +
      `<button type="button" class="dict-clear${st.q.trim() ? '' : ' hidden'}" title="清空">×</button>` +
      '<span class="dict-kbd">/</span>' +
      '</div>' +
      '<div class="dict-books">' +
      '<div class="dict-chip' + (st.book === '' ? ' on' : '') + '" data-book="">全部册</div>' +
      books.map((b) =>
        `<div class="dict-chip${String(st.book) === String(b.id) ? ' on' : ''}" data-book="${b.id}">第${b.id}册</div>`
      ).join('') +
      '</div>' +
      '</div>' +
      '<div class="dict-count"></div>' +
      '<div class="dict-results"></div>' +
      '</div>';

    const qInput = panelEl.querySelector('.dict-q');
    const clearBtn = panelEl.querySelector('.dict-clear');
    qInput.oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        st.q = qInput.value;
        st.page = 0;
        updateClearBtn();
        search();
      }, 250);
    };
    qInput.onkeydown = (e) => {
      if (e.key === 'Enter') {
        clearTimeout(timer);
        st.q = qInput.value;
        st.page = 0;
        search();
      }
      if (e.key === 'Escape') {
        if (overlayMode) {
          e.preventDefault();
          closeDictOverlay();
          return;
        }
        st.q = '';
        st.page = 0;
        qInput.value = '';
        updateClearBtn();
        syncHash();
        renderIdle();
      }
    };
    clearBtn.onclick = () => {
      st.q = '';
      st.page = 0;
      qInput.value = '';
      qInput.focus();
      updateClearBtn();
      syncHash();
      renderIdle();
    };

    panelEl.querySelectorAll('.dict-chip').forEach((chip) => {
      chip.onclick = async () => {
        st.book = chip.dataset.book || '';
        st.page = 0;
        saveBookPref();
        panelEl.querySelectorAll('.dict-chip').forEach((c) =>
          c.classList.toggle('on', c.dataset.book === st.book)
        );
        await loadTotal();
        panelEl.querySelector('.dict-head p').innerHTML =
          `在${st.book ? `第${st.book}册教材 + 全局` : '教材 + 全局'}词库共 <b>${totalWords || '…'}</b> 个词条中检索。`;
        search();
      };
    });

    if (!st.q.trim() && !inQueueMode()) renderIdle();
    setTimeout(() => qInput.focus(), 50);
    updateQueueChrome();
    const pageBack = panelEl.querySelector('#dictPageBack');
    if (pageBack) {
      pageBack.onclick = () => {
        if (NCE.restoreDictReturn) NCE.restoreDictReturn();
      };
    }
  }

  function updateQueueChrome() {
    if (!panelEl) return;
    const tools = panelEl.querySelector('.dict-tools');
    const slot = panelEl.querySelector('.dict-queue-slot');
    const head = panelEl.querySelector('.dict-head');
    if (!inQueueMode()) {
      if (tools) tools.classList.remove('queue-hide');
      if (slot) slot.innerHTML = '';
      if (head) {
        head.querySelector('h2').textContent = '📕 教材词典';
        head.querySelector('p').style.display = '';
      }
      return;
    }
    if (tools) tools.classList.add('queue-hide');
    if (head) {
      head.querySelector('h2').textContent = '📕 错词复习';
      head.querySelector('p').style.display = 'none';
    }
    const { words, idx } = st.queue;
    const returnTo = st.queue.returnTo;
    const returnBtn = returnTo && returnTo.tab && RETURN_LABELS[returnTo.tab]
      ? `<button type="button" class="dict-queue-btn" data-qact="return">${RETURN_LABELS[returnTo.tab]}</button>`
      : '';
    if (slot) {
      slot.innerHTML =
        '<div class="dict-queue-bar">' +
        `<span class="ql">逐个复习错词 · 第 ${idx + 1} / ${words.length}</span>` +
        '<span class="qr">' +
        returnBtn +
        `<button type="button" class="dict-queue-btn" data-qact="prev" ${idx <= 0 ? 'disabled' : ''}>← 上一个</button>` +
        `<button type="button" class="dict-queue-btn primary" data-qact="next">${idx >= words.length - 1 ? '完成 ✓' : '下一个 →'}</button>` +
        '<button type="button" class="dict-queue-btn" data-qact="exit">退出复习</button>' +
        '</span></div>';
      slot.querySelectorAll('[data-qact]').forEach((btn) => {
        btn.onclick = () => {
          if (btn.dataset.qact === 'return') {
            const tab = st.queue.returnTo && st.queue.returnTo.tab;
            exitQueue();
            updateQueueChrome();
            renderIdle();
            if (tab) NCE.gotoTab(tab);
          } else if (btn.dataset.qact === 'prev' && st.queue.idx > 0) {
            st.queue.idx--;
            saveQueue();
            renderQueueContent();
          } else if (btn.dataset.qact === 'next') {
            if (st.queue.idx >= st.queue.words.length - 1) {
              renderQueueDone();
            } else {
              st.queue.idx++;
              saveQueue();
              renderQueueContent();
            }
          } else if (btn.dataset.qact === 'exit') {
            exitQueue();
            updateQueueChrome();
            renderIdle();
          }
        };
      });
    }
  }

  async function renderQueueContent() {
    if (!inQueueMode()) return;
    updateQueueChrome();
    const countEl = panelEl.querySelector('.dict-count');
    const box = panelEl.querySelector('.dict-results');
    const raw = st.queue.words[st.queue.idx];
    if (!raw) return;
    countEl.textContent = `复习进度 ${st.queue.idx + 1} / ${st.queue.words.length}`;
    box.innerHTML = '<div class="dict-msg">加载中…</div>';
    const book = st.queue.book || raw.book || '';
    const params = `filter=all&scope=all&q=${encodeURIComponent(raw.word)}` +
      (book ? `&book=${encodeURIComponent(book)}` : '');
    const d = await api('/api/words/list?' + params).catch(() => ({ words: [] }));
    const enriched = (d.words || []).find((x) => wordKey(x.word) === wordKey(raw.word)) || {
      ...raw,
      book: raw.book || book,
      level: 0,
    };
    lastWords = [enriched];
    box.innerHTML = '<div class="dict-list">' + wordCardHtml(enriched, raw.word) + '</div>';
    bindResultActions(box);
    autoExpandDetails(box);
    speak(raw.word);
  }

  function renderQueueDone() {
    const n = st.queue.words.length;
    const returnTo = st.queue.returnTo;
    exitQueue();
    updateQueueChrome();
    panelEl.querySelector('.dict-count').textContent = '';
    let doneBtns =
      '<button type="button" class="dict-queue-btn primary" id="dictDoneVocab">📚 去词表</button>' +
      '<button type="button" class="dict-queue-btn" id="dictDoneWords">🔤 去背单词</button>';
    if (returnTo && returnTo.tab && RETURN_LABELS[returnTo.tab]) {
      doneBtns =
        `<button type="button" class="dict-queue-btn primary" id="dictDoneReturn">${RETURN_LABELS[returnTo.tab]}</button>` +
        doneBtns;
    }
    panelEl.querySelector('.dict-results').innerHTML =
      '<div class="dict-queue-done">' +
      `<h3>🎉 错词复习完成</h3>` +
      `<p>已浏览 ${n} 个错词。建议把它们加入生词本，或用「背单词」巩固。</p>` +
      '<div style="margin-top:16px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap">' +
      doneBtns +
      '</div></div>';
    const ret = panelEl.querySelector('#dictDoneReturn');
    if (ret) ret.onclick = () => NCE.gotoTab(returnTo.tab);
    const v = panelEl.querySelector('#dictDoneVocab');
    if (v) v.onclick = () => NCE.gotoTab('vocab');
    const w = panelEl.querySelector('#dictDoneWords');
    if (w) w.onclick = () => NCE.gotoTab('words');
  }

  function renderResults(words, q) {
    const countEl = panelEl.querySelector('.dict-count');
    const box = panelEl.querySelector('.dict-results');
    const total = words.length;
    const pages = Math.max(1, Math.ceil(total / PER_PAGE));
    if (st.page >= pages) st.page = pages - 1;
    const slice = words.slice(st.page * PER_PAGE, (st.page + 1) * PER_PAGE);

    countEl.textContent = total > PER_PAGE
      ? `找到 ${total} 个结果 · 第 ${st.page + 1} / ${pages} 页`
      : `找到 ${total} 个结果`;

    box.innerHTML =
      '<div class="dict-list">' +
      slice.map((w) => wordCardHtml(w, q)).join('') +
      '</div>' +
      (pages > 1
        ? `<div class="dict-pager">
            <button type="button" class="dict-prev" ${st.page <= 0 ? 'disabled' : ''}>上一页</button>
            <span class="pg">${st.page + 1} / ${pages}</span>
            <button type="button" class="dict-next" ${st.page >= pages - 1 ? 'disabled' : ''}>下一页</button>
          </div>`
        : '');

    bindResultActions(box);
    if (st.expandDetail || (total === 1 && wordKey(lastWords[0].word) === wordKey(q))) {
      autoExpandForQuery(box, q);
      st.expandDetail = false;
    }
    const prev = box.querySelector('.dict-prev');
    const next = box.querySelector('.dict-next');
    if (prev) prev.onclick = () => { st.page--; renderResults(lastWords, q); };
    if (next) next.onclick = () => { st.page++; renderResults(lastWords, q); };
  }

  async function search() {
    const box = panelEl.querySelector('.dict-results');
    const q = st.q.trim();
    if (!q) {
      syncHash();
      renderIdle();
      return;
    }

    box.innerHTML = '<div class="dict-msg">检索中…</div>';
    syncHash();

    const params = `filter=all&scope=all&q=${encodeURIComponent(q)}` +
      (st.book ? `&book=${encodeURIComponent(st.book)}` : '');
    let d;
    let offline = false;
    try {
      d = await api('/api/words/list?' + params);
    } catch (e) {
      const offlineApi = window.NCEWordOffline;
      if (offlineApi) {
        try {
          d = await offlineApi.searchWords(q, st.book || '');
          offline = !!d.offline;
        } catch (err) {
          d = null;
        }
      }
      if (!d) {
        panelEl.querySelector('.dict-count').textContent = '';
        // iPhone 独立 App 里没有本地服务和联网缓存，直接让用户重开
        box.innerHTML = window.__NCE_APP__
          ? '<div class="dict-empty">词典加载失败，请退出 App 重新打开。</div>'
          : '<div class="dict-empty">词典服务暂时不可用，请确认本地服务已启动后刷新重试。<br>' +
          '<span style="font-size:13px">若显示「当前离线」，请先联网打开一次词典以缓存数据。</span></div>';
        return;
      }
    }
    lastWords = d.words || [];
    addHistory(q);

    if (!lastWords.length) {
      panelEl.querySelector('.dict-count').textContent = '';
      const isEngWord = /^[a-z][a-z'-]*$/i.test(q) && !/\s/.test(q);
      box.innerHTML =
        '<div class="dict-empty">' +
        (isEngWord
          ? `词库中暂无「${escapeHtml(q)}」。本词典收录新概念教材 + 全局词库，并非完整英汉词典。`
          : '没有匹配的单词，换个关键词试试。') +
        '<br><span style="font-size:13px">英文请输入完整单词；中文可搜释义</span></div>';
      return;
    }

    if (offline) {
      renderResults(lastWords, q);
      const countEl = panelEl.querySelector('.dict-count');
      countEl.textContent = '离线教材词表 · ' + countEl.textContent + '（不含全局词库）';
      return;
    }
    renderResults(lastWords, q);
  }

  function bindGlobalKeys() {
    if (keyBound) return;
    keyBound = true;
    document.addEventListener('keydown', (e) => {
      if (overlayMode && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeDictOverlay();
        return;
      }
      if (!panelEl || !panelEl.isConnected) return;
      if (overlayMode) {
        if (e.key === '/' && !/^(input|textarea|select)$/i.test(e.target.tagName)) {
          e.preventDefault();
          panelEl.querySelector('.dict-q')?.focus();
        }
        return;
      }
      const panel = panelEl.closest('.panel');
      if (!panel || panel.classList.contains('hidden')) return;
      if (e.key === '/' && !/^(input|textarea|select)$/i.test(e.target.tagName)) {
        e.preventDefault();
        panelEl.querySelector('.dict-q')?.focus();
      }
      if (inQueueMode()) {
        if (e.key === 'ArrowRight' && !/^(input|textarea|select)$/i.test(e.target.tagName)) {
          e.preventDefault();
          const next = panelEl.querySelector('[data-qact="next"]');
          if (next) next.click();
        }
        if (e.key === 'ArrowLeft' && !/^(input|textarea|select)$/i.test(e.target.tagName)) {
          e.preventDefault();
          const prev = panelEl.querySelector('[data-qact="prev"]');
          if (prev && !prev.disabled) prev.click();
        }
      }
    });
  }

  function readHashQuery() {
    const raw = (location.hash || '').replace(/^#/, '');
    if (!raw.startsWith('dictionary')) return null;
    const qi = raw.indexOf('?');
    if (qi < 0) return null;
    const params = new URLSearchParams(raw.slice(qi + 1));
    return { q: params.get('q') || '', book: params.get('book') || '' };
  }

  function warmDictApiCache() {
    if (!navigator.onLine) return;
    const warm = (params) =>
      fetch('/api/words/list?' + params).catch(() => {});
    warm('filter=all&scope=all&q=' + encodeURIComponent('hello'));
    warm('filter=all&scope=all&q=' + encodeURIComponent('你好'));
    for (let b = 1; b <= 4; b++) {
      warm('filter=all&scope=all&book=' + b + '&q=' + encodeURIComponent('a'));
    }
  }

  NCE.registerFeature({
    id: 'dictionary',
    label: '查词典',
    icon: '📕',
    async onShow(panel) {
      if (overlayMode) closeDictOverlay({ restoreScroll: false });
      mainPanelEl = panel;
      panelEl = panel;
      bindGlobalKeys();
      loadQueue();
      let freshQueue = false;
      const pend = NCE.pendingDictionary;
      if (pend) {
        if (pend.reviewQueue) {
          loadQueue();
          freshQueue = true;
          if (pend.book != null) st.book = String(pend.book);
        } else {
          if (pend.q != null) st.q = String(pend.q);
          if (pend.book != null) st.book = String(pend.book);
          st.expandDetail = pend.expandDetail !== false && !!String(pend.q || '').trim();
        }
        st.page = 0;
        NCE.pendingDictionary = null;
      } else if (!inQueueMode()) {
        const fromHash = readHashQuery();
        if (fromHash) {
          st.q = fromHash.q;
          st.book = fromHash.book;
          st.page = 0;
          st.expandDetail = !!fromHash.q.trim();
        } else if (!st.book) {
          st.book = loadBookPref();
        }
      }
      if (!META) META = await api('/api/meta').catch(() => ({ books: [{ id: 1 }] }));
      warmDictApiCache();
      await Promise.all([loadTotal(), loadStars()]);
      renderShell();
      if (inQueueMode()) {
        if (freshQueue) {
          st.queue.idx = 0;
          saveQueue();
        }
        renderQueueContent();
      } else if (st.q.trim()) {
        search();
      }
      if (NCE.showDictReturnBar) NCE.showDictReturnBar();
    },
  });

  NCE.openDictOverlay = openDictOverlay;
  NCE.closeDictOverlay = closeDictOverlay;
  NCE.isDictionaryPageActive = isDictionaryPageActive;
  NCE.isDictOverlayOpen = () => overlayMode;
})();
