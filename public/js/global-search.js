'use strict';
// 全局搜索：顶栏「🔍 搜索」按钮和 ⌘K / Ctrl+K 打开。输入一个场景（看病、airport……）列出各模块里和它有关的内容，
// 也能按课号、标题、语法点、功能名称找；选中后直接跳过去。
// 自己挂按钮和浮层，不注册标签页；目录来自 GET /api/search/index（字段顺序见 lib/search-index.js）。
// 上半部分是不碰页面的匹配逻辑，Node 里由 scripts/test-search.js 直接测；下半部分是界面和跳转。
(function (root, factory) {
  const core = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = core;
  else if (root.NCE) core.mount(root.NCE);
  else console.warn('[search] 未找到 window.NCE，请确认 global-search.js 在 app.js 之后加载');
})(typeof window !== 'undefined' ? window : this, function () {
  // ---------- 匹配 ----------
  const CJK = '\\u3400-\\u9fff';
  const CJK_SPACE = new RegExp(`([${CJK}]) +| +(?=[${CJK}])`, 'g');
  const CN_DIGITS = '一二三四五六七八九';

  // 忽略大小写、全角半角、标点；撇号直接去掉，don't 和 dont 算一样
  function words(s) {
    return String(s == null ? '' : s)
      .normalize('NFKC')
      .toLowerCase()
      .replace(/['’‘`]/g, '')
      .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
      .trim();
  }
  // 汉字两边的空格不算数：「第 3 课」等于「第3课」
  const squash = (s) => s.replace(CJK_SPACE, '$1');
  const norm = (s) => squash(words(s));

  // 一到九十九的汉字数字转成阿拉伯数字；不是数字返回 0
  function cnNumber(s) {
    if (/^\d+$/.test(s)) return Number(s);
    const m = /^([一二三四五六七八九])?(十)?([一二三四五六七八九])?$/.exec(s);
    if (!m || !s || (!m[2] && m[1] && m[3])) return 0;
    const digit = (c) => (c ? CN_DIGITS.indexOf(c) + 1 : 0);
    return m[2] ? (digit(m[1]) || 1) * 10 + digit(m[3]) : digit(m[1] || m[3]);
  }

  // 课号写法：15、第15课、第十五课、L15、lesson 15、2-15、第二册第15课、b2l15。book 为 0 表示没说哪一册
  function parseLessonNo(raw) {
    const s = String(raw || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
    const m = /^(?:第?([1-4一二三四])册|([1-4])[-.]|b(?:ook)?([1-4]))?(?:第|lesson|l)?(\d{1,3}|[一二三四五六七八九十]{1,3})(课)?$/.exec(s);
    if (!m) return null;
    // 单独一个「一」「十」更可能是在搜汉字，带了「课」或册才当课号
    if (!/\d/.test(m[4]) && !m[5] && !m[1]) return null;
    const lesson = cnNumber(m[4]);
    return lesson ? { book: cnNumber(m[1] || m[2] || m[3] || '') || 0, lesson } : null;
  }

  function lessonNoRank(item, no) {
    const [book, lesson] = item.a;
    if (no.book && no.book !== book) return -1;
    if (lesson === no.lesson) return 0;
    // 第一册只收单数课，双数课是上一课的配套练习
    return book === 1 && no.lesson % 2 === 0 && lesson === no.lesson - 1 ? 1 : -1;
  }

  // ---------- 场景 ----------
  const isCjk = (s) => new RegExp(`[${CJK}]`).test(s);
  // 太短的说法只认完全一致：「it」「病」出现在一句话里不代表在搜这个场景
  const longEnough = (s) => s.length >= (isCjk(s) ? 2 : 3);
  const hasPhrase = (text, phrase) => (isCjk(phrase) ? text.indexOf(phrase) >= 0 : new RegExp(`(^| )${phrase}(s|es)?( |$)`).test(text));

  // 输入的话对应哪些场景（序号）：先看有没有完全一致的说法；再看整句里提到哪个场景；最后当作还没打完的说法。
  // exactOnly：输入已经是某一课、语法点或功能的名称，只认完全一致的说法（present perfect 不该搜出「开会」）
  function matchScenes(scenes, text, exactOnly) {
    const pick = (test) => scenes.map((s, i) => (test(s) ? i : -1)).filter((i) => i >= 0);
    const tests = [
      (s) => s.words.includes(text) || s.also.includes(text),
      (s) => s.words.some((w) => longEnough(w) && hasPhrase(text, w)),
      (s) => s.also.some((w) => longEnough(w) && hasPhrase(text, w)),
      (s) => longEnough(text) && s.words.concat(s.also).some((w) => w.indexOf(text) === 0),
    ];
    for (const test of text ? tests.slice(0, exactOnly ? 1 : tests.length) : []) {
      const found = pick(test);
      if (found.length) return found;
    }
    return [];
  }

  // 没搜到时给相近的场景：中文按共同的字，英文按开头几个字母。一点不沾边就返回空，由调用方改为列常见场景
  function similarScenes(scenes, raw, limit) {
    const text = norm(raw);
    const chars = [...new Set(text)].filter(isCjk);
    const score = (word) => {
      if (chars.length) return chars.filter((c) => word.indexOf(c) >= 0).length / word.length;
      return !isCjk(word) && text.length >= 3 && word.slice(0, 3) === text.slice(0, 3) ? 1 : 0;
    };
    return scenes
      .map((s) => ({ s, n: Math.max(...s.words.concat(s.also).map(score)) }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n)
      .slice(0, limit)
      .map((x) => x.s);
  }

  function parseQuery(raw) {
    const spaced = words(raw);
    const text = squash(spaced);
    const tokens = spaced.split(' ').filter(Boolean);
    return {
      text,
      // 一两个字母到处都是，只认标题开头
      short: !isCjk(text) && text.length < 3,
      // 分词匹配只用于几个像样的词：英文从词首对，太短的（2-15 里的 2）不参与
      tokens: tokens.length > 1 && tokens.every((t) => isCjk(t) || t.length > 1) ? tokens : [],
      lessonNo: parseLessonNo(raw),
      scenes: [],
    };
  }

  // 标题匹配：0 完全一致，1 开头一致，2 从某个英文单词开头处匹配，3 包含，4 几个词都出现；-1 不匹配
  function nameRank(item, query) {
    let best = -1;
    for (const name of item.names) {
      const at = name.indexOf(query.text);
      if (at < 0) continue;
      let r = 3;
      if (at === 0) r = name === query.text ? 0 : 1;
      else if (name.indexOf(' ' + query.text) >= 0) r = 2;
      if (query.short && r > 1) continue;
      if (best < 0 || r < best) best = r;
    }
    if (best >= 0) return best;
    const hasToken = (t) => (isCjk(t) ? item.hay.indexOf(t) >= 0 : ` ${item.hay}`.indexOf(` ${t}`) >= 0);
    return query.tokens.length && query.tokens.every(hasToken) ? 4 : -1;
  }

  // 在标题匹配之后接着排：5 主题就是这个场景，6 描述里有这个词，7 描述里提到这个场景
  function rank(item, query) {
    if (item.t === 'lesson' && query.lessonNo) {
      const r = lessonNoRank(item, query.lessonNo);
      if (r >= 0) return r;
    }
    if (!query.text) return -1;
    const strong = query.scenes.some((i) => item.tags.includes(i * 2));
    if (item.t === 'scene' && strong) return 0; // 整个场景的入口放在单篇对话前面
    const r = nameRank(item, query);
    if (r >= 0) return r;
    if (strong) return 5;
    if (!query.short && item.desc && item.desc.indexOf(query.text) >= 0) return 6;
    return query.scenes.some((i) => item.tags.includes(i * 2 + 1)) ? 7 : -1;
  }

  const GROUPS = [
    { id: 'dialogue', label: '情景对话' },
    { id: 'path', label: '闯关单元和故事' },
    { id: 'lesson', label: '课文' },
    { id: 'language', label: '句型和语法' },
    { id: 'ielts', label: '雅思话题' },
    { id: 'word', label: '相关单词和短语' },
    { id: 'feature', label: '功能页面' },
  ];

  // 返回 { scenes: 对上的场景, groups: [{ id, label, items }] }。
  // 搜的是场景时各组按上面的固定顺序；搜的是名称、课号时，谁匹配得最好谁在前。功能名称完全打对了总是排第一
  function search(catalog, raw) {
    const query = parseQuery(raw);
    const isName = (item) => ['lesson', 'grammar', 'feature'].includes(item.t) && [0, 1].includes(nameRank(item, query));
    query.scenes = matchScenes(catalog.scenes, query.text, !!query.text && catalog.items.some(isName));
    const hits = new Map(GROUPS.map((g) => [g.id, []]));
    catalog.items.forEach((item) => {
      const r = rank(item, query);
      if (r >= 0) hits.get(item.group).push({ item, r });
    });
    const scenes = query.scenes.map((i) => catalog.scenes[i]);
    const seen = new Set();
    scenes.forEach((s) => s.vocab.forEach(([word, cn]) => {
      if (seen.has(word)) return;
      seen.add(word);
      hits.get('word').push({ item: { t: 'dict', group: 'word', id: `dict:${word}`, title: word, sub: cn, a: [word] }, r: 5 });
    }));
    const groups = GROUPS.map((g, order) => {
      const list = hits.get(g.id).sort((a, b) => a.r - b.r); // sort 稳定：同档保持原来的顺序
      const best = list.length ? list[0].r : 9;
      const weight = g.id === 'feature' && best === 0 ? -1 : scenes.length ? 0 : best;
      return { id: g.id, label: g.label, order, weight, items: list.map((h) => h.item) };
    });
    return { scenes, groups: groups.filter((g) => g.items.length).sort((a, b) => a.weight - b.weight || a.order - b.order) };
  }

  // ---------- 目录条目 ----------
  // t 决定怎么跳（见 JUMP），a 是跳转参数；names 用来匹配标题，extra 只在输入多个词时参与，
  // tags 是场景标记（含义见 lib/search-scenes.js），desc 是只用来搜、不显示的情景描述
  function makeItem(t, group, id, title, sub, a, names, more) {
    const { extra = '', tags = [], desc = '' } = more || {};
    const list = names.map(norm).filter(Boolean);
    const text = norm(desc);
    return { t, group, id: `${t}:${id}`, title, sub, a, names: list, hay: list.concat(norm(extra), text).join(' '), tags, desc: text };
  }

  const lessonName = (book, lesson) => `第${book}册 第${lesson}课`;

  function grammarItem([tag, en, quiz, transform, book, lesson]) {
    const does = quiz ? `刷题 ${quiz} 题` : transform ? `句型转换 ${transform} 句` : lessonName(book, lesson);
    return makeItem('grammar', 'language', tag, tag, [en, does].filter(Boolean).join(' · '), [tag, quiz, transform, book, lesson], [tag, en]);
  }

  function dialogueItems(dialogues, scenes) {
    const out = [];
    const single = [];
    dialogues.forEach(([cat, label, list]) => {
      const catTags = scenes.map((s, i) => (s.cats.includes(cat) ? i * 2 : -1)).filter((n) => n >= 0);
      out.push(makeItem('scene', 'dialogue', cat, `${label}：全部对话`, `${list.length} 篇`, [cat], [label, cat], { tags: catTags }));
      list.forEach(([id, titleCn, title, desc, tags]) => {
        single.push(makeItem('dialogue', 'dialogue', id, titleCn || title, `${label} · ${title}`, [cat, id], [titleCn, title], { extra: label, desc, tags: catTags.concat(tags) }));
      });
    });
    return out.concat(single);
  }

  function pathItems({ units = [], stories = [], grammar = [] }) {
    return units
      .map(([id, title, where, about, tags]) => makeItem('path', 'path', id, title, `单元 · ${where}`, [id], [title], { extra: where, desc: about, tags }))
      .concat(stories.map(([id, title, titleCn, unit, tags]) => makeItem('path', 'path', id, titleCn || title, `小故事 · ${title}`, [id], [titleCn, title], { extra: unit, tags })))
      .concat(grammar.map(([id, title, unit]) => makeItem('path', 'path', id, title, `语法要点 · ${unit}`, [id], [title], { extra: unit })));
  }

  function ieltsItems({ speaking = [], writing = [] }) {
    const kind = (task, variant) => `写作 Task ${task}${task === 1 ? (variant === 'G' ? ' · G 类书信' : ' · A 类图表') : ''}`;
    return speaking
      .map(([id, part, cn, en, tags]) => makeItem('speaking', 'ielts', id, cn || en, `口语 Part ${part} · ${en}`, [id, part], [cn, en], { tags }))
      .concat(writing.map(([id, task, variant, cn, en, tags]) => makeItem('writing', 'ielts', id, cn || en, kind(task, variant), [id, task, variant], [cn, en], { tags })));
  }

  // 接口数据 → { scenes, items }
  function buildCatalog(index) {
    const src = index || {};
    const scenes = (src.scenes || []).map(([id, label, quick, cats, say, also, vocab]) => (
      { id, label, quick: !!quick, cats, words: [norm(label)].concat(say.map(norm)), also: also.map(norm), vocab }));
    const lessons = [];
    const points = [];
    (src.lessons || []).forEach(([book, lesson, title, titleCn, pts, tags]) => {
      const where = lessonName(book, lesson);
      lessons.push(makeItem('lesson', 'lesson', `${book}-${lesson}`, title, `${where} · ${titleCn}`, [book, lesson], [title, titleCn], { extra: where, tags }));
      pts.forEach((p, i) => points.push(makeItem('point', 'language', `${book}-${lesson}-${i}`, p, `${where} ${title} · 语法精讲`, [book, lesson, p], [p], { extra: where })));
    });
    const transforms = (src.transforms || []).map(([id, book, lesson, cn, en, tags]) => (
      makeItem('transform', 'language', id, cn, `句型转换 · ${lessonName(book, lesson)}`, [id, book, lesson], [cn, en], { extra: lessonName(book, lesson), tags })));
    const items = [].concat(
      dialogueItems(src.dialogues || [], scenes),
      pathItems(src.path || {}),
      lessons,
      (src.grammar || []).map(grammarItem),
      points,
      transforms,
      ieltsItems(src.ielts || {}),
    );
    return { scenes, items };
  }

  // ---------- 以下只在浏览器里跑 ----------
  const PER_GROUP = 4;
  const PER_GROUP_MAX = 200; // 展开后的上限，再多该换个更具体的词
  const RECENT_KEY = 'nce-search-recent';
  const RECENT_MAX = 8;
  const INDEX_STALE_MS = 10 * 60 * 1000;
  const JUMP_WAIT_MS = 8000;
  const SIMILAR_MAX = 4;

  function mount(NCE) {
    const doc = document;
    const isMac = /mac|iphone|ipad/i.test(navigator.platform || '');

    // ---------- 跳转：每种结果怎么打开都集中在这里 ----------
    const JUMP = {
      feature: ([tab]) => NCE.gotoTab(tab),
      lesson: ([book, lesson]) => NCE.goToLesson(book, lesson),
      point: ([book, lesson, point]) => NCE.goToLesson(book, lesson).then(() => scrollToPoint(point)),
      grammar: ([tag, quiz, transform, book, lesson]) => {
        if (quiz) return NCE.practiceGrammar(tag);
        if (transform) return NCE.goToTransform({ grammar: tag, autoStart: false });
        return NCE.goToLesson(book, lesson);
      },
      scene: ([cat]) => openDialogueTab({ category: cat }),
      dialogue: ([cat, id]) => {
        openDialogueTab({ category: cat, dialogueId: id });
        clickWhenReady('feat-dialogue', '[data-dlg-id]', (el) => el.dataset.dlgId === id);
      },
      // 先列出这一课的句子，再点这一句的「开始训练」
      transform: ([id, book, lesson]) => {
        NCE.goToTransform({ book, lessonMin: lesson, lessonMax: lesson, autoStart: false });
        clickWhenReady('feat-transform', '.tf-preview-start', (el) => el.dataset.id === id);
      },
      speaking: ([id, part]) => {
        NCE.gotoTab('ielts:speaking');
        clickWhenReady('feat-ielts', '.ies-parts .chip', (el) => el.dataset.p === String(part), () => {
          clickWhenReady('feat-ielts', '.ies-item', (el) => el.dataset.id === id);
        });
      },
      // 写作列表会记住上次的筛选，先调到能看见这道题的状态
      writing: ([id, task, variant]) => {
        NCE.gotoTab('ielts:writing');
        clickWhenReady('feat-ielts', '.iew-task .chip', (el) => el.dataset.v === String(task), () => {
          const panel = doc.getElementById('feat-ielts');
          const variantChip = variant && panel.querySelector(`.iew-variant .chip[data-v="${variant === 'G' ? 'G' : 'A'}"]`);
          if (variantChip) variantChip.click();
          ['.iew-topic', '.iew-qtype'].forEach((selector) => {
            const select = panel.querySelector(selector);
            if (!select || !select.value) return;
            select.value = '';
            select.dispatchEvent(new Event('change'));
          });
          clickWhenReady('feat-ielts', '.iew-item', (el) => el.dataset.id === id);
        });
      },
      // ref 是单元、故事或语法要点的 id，由 feat-path.js 打开对应内容
      path: ([ref]) => {
        if (!doc.querySelector('.tab[data-tab="path"]')) {
          NCE.toast('当前版本没有闯关功能', 'warn');
          return;
        }
        NCE.pendingPath = { ref };
        NCE.gotoTab('path');
      },
      dict: ([q]) => NCE.goToDictionary(q),
    };

    // 情景对话打开时按这个书签选场景、翻到那一页；用户自己点进对话时它也会写同样的内容
    function openDialogueTab(bookmark) {
      const key = 'nce-last-dialogue';
      window.NCEStore.set(key, Object.assign({}, window.NCEStore.get(key), bookmark));
      NCE.gotoTab('dialogue');
    }

    function scrollToPoint(point) {
      const el = [...doc.querySelectorAll('#lessonDetail .gram-item .gp')].find((x) => x.textContent.includes(point));
      if (!el) return;
      el.style.scrollMarginTop = 'calc(var(--topbar-h, 64px) + 16px)';
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    // 列表是异步画出来的：等目标出现再点。用户先离开该页、又搜了别的、或超时就算了，停在列表页
    let stopWaiting = null;
    function clickWhenReady(panelId, selector, match, then) {
      const panel = doc.getElementById(panelId);
      if (!panel) return;
      if (stopWaiting) stopWaiting();
      const tryClick = () => {
        if (panel.classList.contains('hidden')) {
          stopWaiting();
          return;
        }
        const el = [...panel.querySelectorAll(selector)].find(match);
        if (!el) return;
        stopWaiting();
        el.click();
        if (then) then();
      };
      const observer = new MutationObserver(tryClick);
      const timer = setTimeout(() => stopWaiting && stopWaiting(), JUMP_WAIT_MS);
      stopWaiting = () => {
        observer.disconnect();
        clearTimeout(timer);
        stopWaiting = null;
      };
      observer.observe(panel, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
      tryClick();
    }

    function jump(item) {
      close({ restoreFocus: false });
      if (stopWaiting) stopWaiting();
      saveRecent(item);
      if (item.t !== 'dict') {
        // 有的跳转不经过标签点击，查词浮层、返回条和朗读要在这里收掉（点标签时 app.js 会做同样的事）
        if (NCE.isDictOverlayOpen && NCE.isDictOverlayOpen()) NCE.closeDictOverlay({ restoreScroll: false });
        NCE.dictReturnState = null;
        NCE.hideDictReturnBar();
        NCE.stopAllSpeakAudio({ keepLessonPlayer: true });
      }
      Promise.resolve()
        .then(() => JUMP[item.t](item.a))
        .catch((e) => {
          console.error('[search] 跳转失败', item.id, e);
          NCE.toast('打开失败，请从对应标签页进入', 'bad');
        });
    }

    // ---------- 数据 ----------
    let catalog = { scenes: [], items: [] };
    let loadedAt = 0;
    let loading = null;
    let failed = false;

    // 用 fetch 不用 NCE.api：加载失败只在浮层里说明，不弹全局提示。离线时由 Service Worker 给上次的缓存
    function loadIndex() {
      if (loading || (loadedAt && Date.now() - loadedAt < INDEX_STALE_MS)) return loading || Promise.resolve();
      loading = fetch('/api/search/index')
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        })
        .then((index) => {
          catalog = buildCatalog(index);
          loadedAt = Date.now();
          failed = false;
        })
        .catch((e) => {
          console.warn('[search] 目录加载失败', e);
          failed = !loadedAt;
        })
        .then(() => {
          loading = null;
          if (isOpen()) render(true);
        });
      return loading;
    }

    // 已注册的标签页直接从页面上读，新增功能不用改这里。标签页 id 是英文，也拿来匹配
    function featureItems() {
      const seen = new Set();
      return [...doc.querySelectorAll('.tabs .tab[data-tab], .subtab[data-host]')]
        .filter((el) => !seen.has(el.dataset.tab) && seen.add(el.dataset.tab))
        .map((el) => {
          const name = el.textContent.replace(/^[^\p{L}\p{N}]+/u, '').trim();
          const host = el.dataset.host && doc.querySelector(`.tab[data-tab="${el.dataset.host}"]`);
          const group = el.closest('.tab-group');
          const label = group && group.querySelector('.tab-group-label');
          const parent = (host || label || { textContent: '' }).textContent.replace(/^[^\p{L}\p{N}]+/u, '').trim();
          return makeItem('feature', 'feature', el.dataset.tab, name, parent ? `${parent} › ${name}` : '', [el.dataset.tab], [name, el.dataset.tab], { extra: parent });
        });
    }

    // ---------- 最近打开（只存本机，按档案分开）----------
    const pid = (window.NCEStore && window.NCEStore.profileId) || 'default';
    const recentKey = pid === 'default' ? RECENT_KEY : `${pid}:${RECENT_KEY}`;

    function readRecent() {
      let list;
      try {
        list = JSON.parse(localStorage.getItem(recentKey) || '[]');
      } catch (e) {
        console.warn('[search] 读取最近打开失败', e);
        return [];
      }
      if (!Array.isArray(list)) return [];
      return list.filter((x) => x && Object.prototype.hasOwnProperty.call(JUMP, x.t) && typeof x.title === 'string' && Array.isArray(x.a));
    }

    function saveRecent({ t, id, title, sub, a }) {
      const list = [{ t, id, title, sub, a }].concat(readRecent().filter((x) => x.id !== id)).slice(0, RECENT_MAX);
      try {
        localStorage.setItem(recentKey, JSON.stringify(list));
      } catch (e) {
        console.warn('[search] 保存最近打开失败', e);
      }
    }

    // 目录已加载时去掉已经不存在的内容；没加载到时照样列出
    function recentItems(features) {
      const known = new Set(catalog.items.concat(features).map((x) => x.id));
      return readRecent().filter((x) => x.t === 'dict' || known.has(x.id) || (!loadedAt && x.t !== 'feature'));
    }

    // ---------- 界面 ----------
    injectStyle();
    const mask = doc.createElement('div');
    mask.className = 'gs-mask';
    mask.hidden = true;
    // 静态模板，不含任何数据；结果都用 textContent 写入
    mask.innerHTML =
      '<div class="gs-box" role="dialog" aria-modal="true" aria-label="全局搜索">' +
      '<div class="gs-head"><input class="gs-input" type="text" inputmode="search" enterkeyhint="go" maxlength="80" ' +
      'placeholder="搜场景：看病、机场、面试…" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" ' +
      'role="combobox" aria-label="搜索" aria-autocomplete="list" aria-expanded="true" aria-controls="gsList" />' +
      '<button type="button" class="gs-close">关闭</button></div>' +
      '<div class="gs-list" id="gsList" role="listbox" aria-label="搜索结果"></div>' +
      '<div class="gs-dict" role="listbox" aria-label="查词典"></div>' +
      '</div>';
    doc.body.appendChild(mask);
    const input = mask.querySelector('.gs-input');
    const listBox = mask.querySelector('.gs-list');
    const dictBox = mask.querySelector('.gs-dict');

    let rows = []; // [{ el, run }]，按显示顺序，上下键在其中移动
    let active = 0;
    let expanded = new Set();
    let lastFocus = null;

    const isOpen = () => !mask.hidden;

    function el(tag, className, text) {
      const node = doc.createElement(tag);
      node.className = className;
      if (text != null) node.textContent = text;
      return node;
    }

    function addRow(box, className, title, sub, run) {
      const node = el('div', `gs-row ${className}`);
      node.id = `gsRow${rows.length}`;
      node.setAttribute('role', 'option');
      node.appendChild(el('div', 'gs-title', title));
      if (sub) node.appendChild(el('div', 'gs-sub', sub));
      const index = rows.length;
      node.addEventListener('mousemove', () => { if (active !== index) setActive(index, false); });
      node.addEventListener('click', run);
      rows.push({ el: node, run });
      box.appendChild(node);
    }

    function addGroup(label, list, className) {
      listBox.appendChild(el('div', 'gs-group', label));
      list.forEach((item) => addRow(listBox, className || '', item.title, item.sub, () => jump(item)));
    }

    // 场景按钮：点一下等于搜这个场景。也算在上下键的行里
    function addSceneChips(label, scenes) {
      if (!scenes.length) return;
      listBox.appendChild(el('div', 'gs-group', label));
      const box = el('div', 'gs-chips');
      listBox.appendChild(box);
      scenes.forEach((s) => addRow(box, 'gs-chip', s.label, '', () => {
        input.value = s.label;
        expanded = new Set();
        render(false);
      }));
    }

    function addResultGroup(g) {
      const max = expanded.has(g.id) ? PER_GROUP_MAX : PER_GROUP;
      addGroup(g.items.length > PER_GROUP ? `${g.label}（${g.items.length}）` : g.label, g.items.slice(0, max));
      if (g.items.length <= PER_GROUP || expanded.has(g.id)) return;
      const total = Math.min(g.items.length, PER_GROUP_MAX);
      addRow(listBox, 'gs-more', total < g.items.length ? `显示前 ${total} 条` : `显示全部 ${total} 条`, '', () => {
        expanded.add(g.id);
        render(true);
      });
    }

    function renderResults(raw, features) {
      const { scenes, groups } = search({ scenes: catalog.scenes, items: catalog.items.concat(features) }, raw);
      if (scenes.length) listBox.appendChild(el('div', 'gs-scene', `场景：${scenes.map((s) => s.label).join('、')}`));
      groups.forEach(addResultGroup);
      if (!groups.length && loadedAt) {
        listBox.appendChild(el('div', 'gs-hint', '没有找到相关内容。'));
        const similar = similarScenes(catalog.scenes, raw, SIMILAR_MAX);
        if (similar.length) addSceneChips('相近的场景', similar);
        else addSceneChips('可以试试这些场景', catalog.scenes.filter((s) => s.quick));
      }
      const q = raw.trim().replace(/\s+/g, ' ');
      addRow(dictBox, '', `📕 查词典：${q}`, '', () => jump({ t: 'dict', id: `dict:${q.toLowerCase()}`, title: q, sub: '查词典', a: [q] }));
    }

    function renderIdle(features) {
      addSceneChips('常见场景', catalog.scenes.filter((s) => s.quick));
      const recent = recentItems(features);
      if (recent.length) addGroup('最近打开', recent);
      listBox.appendChild(el('div', 'gs-hint', '也可以搜课号（2-15、第3课）、标题、语法点和功能名称。'));
    }

    function render(keepActive) {
      const previous = active;
      const raw = input.value;
      const features = featureItems();
      rows = [];
      listBox.textContent = '';
      dictBox.textContent = '';
      if (raw.trim()) renderResults(raw, features);
      else renderIdle(features);
      if (failed) listBox.appendChild(el('div', 'gs-hint', '内容目录加载失败，暂时只能搜功能名称和查词典。重新打开搜索会再试一次。'));
      else if (!loadedAt) listBox.appendChild(el('div', 'gs-hint', '正在加载内容目录…'));
      if (!keepActive) listBox.scrollTop = 0;
      setActive(keepActive ? Math.min(previous, rows.length - 1) : 0, false);
    }

    function setActive(index, scroll) {
      if (rows[active]) {
        rows[active].el.classList.remove('on');
        rows[active].el.removeAttribute('aria-selected');
      }
      active = Math.max(0, index);
      const row = rows[active];
      if (!row) {
        input.removeAttribute('aria-activedescendant');
        return;
      }
      row.el.classList.add('on');
      row.el.setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', row.el.id);
      if (scroll) row.el.scrollIntoView({ block: 'nearest' });
    }

    // 手机弹出键盘后可见区域变小，浮层跟着缩，最下面的结果不会被键盘盖住
    function fitViewport() {
      const vv = window.visualViewport;
      if (!vv) return;
      mask.style.setProperty('--gs-top', `${Math.max(0, vv.offsetTop)}px`);
      mask.style.setProperty('--gs-h', `${vv.height}px`);
    }

    function open() {
      if (isOpen()) {
        input.focus();
        input.select();
        return;
      }
      lastFocus = doc.activeElement;
      mask.hidden = false;
      doc.body.classList.add('gs-open');
      input.value = '';
      expanded = new Set();
      fitViewport();
      loadIndex();
      render(false);
      input.focus(); // 要在点击事件里同步调用，iOS 才会弹键盘
    }

    function close(opts) {
      if (!isOpen()) return;
      input.blur();
      mask.hidden = true;
      doc.body.classList.remove('gs-open');
      const back = lastFocus;
      lastFocus = null;
      if (!(opts && opts.restoreFocus === false) && back && back.isConnected && back.focus) back.focus({ preventScroll: true });
    }

    function onDialogKey(e) {
      e.stopPropagation(); // 页面上的快捷键（回车下一题、方向键翻课等）不该在搜索时触发
      if (e.isComposing || e.keyCode === 229) return; // 输入法选字中
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      } else if (e.key === 'Tab') {
        e.preventDefault(); // 焦点只在输入框和关闭按钮之间转
        (doc.activeElement === input ? mask.querySelector('.gs-close') : input).focus();
      } else if (e.target !== input) {
        return;
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (rows.length) setActive((active + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length, true);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (rows[active]) rows[active].run();
      }
    }

    // 用捕获阶段：不管焦点在哪个模块的输入框里都能打开
    doc.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && String(e.key).toLowerCase() === 'k') {
        e.preventDefault();
        e.stopPropagation();
        open();
      } else if (isOpen() && !mask.contains(e.target)) {
        onDialogKey(e);
        if (isOpen()) input.focus();
      }
    }, true);
    mask.addEventListener('keydown', onDialogKey);
    input.addEventListener('input', (e) => {
      if (e.isComposing) return; // 拼音还没选成字时不搜，选定后由 compositionend 触发
      expanded = new Set();
      render(false);
    });
    input.addEventListener('compositionend', () => {
      expanded = new Set();
      render(false);
    });
    mask.addEventListener('mousedown', (e) => {
      if (e.target !== input) e.preventDefault(); // 点结果时输入框不失焦，手机键盘不会先收起把列表顶走
    });
    mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
    mask.querySelector('.gs-close').addEventListener('click', () => close());
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', fitViewport);
      window.visualViewport.addEventListener('scroll', fitViewport);
    }

    function mountButton() {
      const brand = doc.querySelector('.topbar .brand');
      if (!brand) return;
      const btn = el('button', 'gs-btn');
      btn.type = 'button';
      btn.title = `搜索全部内容（${isMac ? '⌘K' : 'Ctrl+K'}）`;
      btn.setAttribute('aria-label', '搜索全部内容');
      btn.append(el('span', '', '🔍'), el('span', '', '搜索'), el('kbd', 'gs-kbd', isMac ? '⌘K' : 'Ctrl K'));
      btn.addEventListener('click', open);
      brand.after(btn);
    }
    mountButton();

    // 网页版空闲时先取一次目录，断网后也能搜；App 的接口就在本机，打开时再取
    if (!window.__NCE_APP__) window.addEventListener('load', () => setTimeout(loadIndex, 3000));
  }

  function injectStyle() {
    const style = document.createElement('style');
    style.id = 'gs-style';
    style.textContent = `
      .gs-btn{display:inline-flex;align-items:center;gap:6px;min-height:34px;padding:6px 12px;border:1px solid var(--border);border-radius:999px;background:var(--pop,var(--card));color:var(--ink-soft);font:inherit;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap;touch-action:manipulation}
      .gs-btn:hover{border-color:var(--brand);color:var(--brand)}
      .gs-kbd{font:inherit;font-size:11px;color:var(--muted)}
      .gs-mask{position:fixed;left:0;right:0;top:var(--gs-top,0px);height:var(--gs-h,100vh);z-index:10000;display:flex;justify-content:center;align-items:flex-start;padding:min(10vh,80px) 16px 16px;background:rgba(15,23,42,.45)}
      .gs-mask[hidden]{display:none}
      body.gs-open{overflow:hidden}
      .gs-box{display:flex;flex-direction:column;width:min(640px,100%);max-height:min(100%,620px);border:1px solid var(--border);border-radius:14px;background:var(--pop,var(--card));color:var(--ink);box-shadow:var(--shadow-lg);overflow:hidden}
      .gs-head{flex:none;display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--border)}
      .gs-input{flex:1;min-width:0;padding:8px 6px;border:0;outline:0;background:transparent;color:var(--ink);font:inherit;font-size:16px}
      .gs-input::placeholder{color:var(--placeholder,var(--muted))}
      .gs-close{flex:none;min-height:40px;padding:6px 10px;border:0;border-radius:8px;background:transparent;color:var(--brand);font:inherit;font-size:14px;font-weight:600;cursor:pointer}
      .gs-list{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;padding:6px}
      .gs-group{padding:10px 10px 4px;font-size:12px;font-weight:700;color:var(--muted)}
      .gs-row{padding:8px 10px;border-radius:10px;cursor:pointer;touch-action:manipulation}
      .gs-row.on{background:var(--accent-grad-soft);box-shadow:inset 3px 0 0 var(--brand)}
      .gs-title{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;font-size:15px;line-height:1.45;overflow-wrap:anywhere}
      .gs-sub{font-size:12px;line-height:1.45;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .gs-more .gs-title{font-size:13px;font-weight:600;color:var(--brand)}
      .gs-scene{padding:8px 10px 0;font-size:12px;color:var(--muted)}
      .gs-chips{display:flex;flex-wrap:wrap;gap:8px;padding:4px 10px 8px}
      .gs-chip{display:flex;align-items:center;min-height:36px;padding:4px 14px;border:1px solid var(--border);border-radius:999px}
      .gs-chip .gs-title{font-size:14px}
      .gs-chip.on{border-color:var(--brand);box-shadow:none}
      .gs-hint{padding:14px 10px;font-size:13px;color:var(--muted)}
      .gs-dict{flex:none;padding:6px;border-top:1px solid var(--border)}
      .gs-dict:empty{display:none}
      .gs-dict .gs-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      @media (max-width:560px){.gs-mask{padding:0}.gs-box{width:100%;max-height:100%;border-width:0 0 1px;border-radius:0 0 14px 14px}.gs-row:not(.gs-chip){padding:10px}.gs-kbd{display:none}}
      html.nce-app .gs-kbd{display:none}
      html.nce-app:has(body.gs-open){background-color:color-mix(in srgb,rgb(15 23 42) 45%,var(--nce-chrome-bg))}
    `;
    document.head.appendChild(style);
  }

  return { norm, parseLessonNo, matchScenes, similarScenes, search, buildCatalog, mount };
});
