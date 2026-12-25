'use strict';

// 闯关：小故事和语法讲解（设计见 docs/design/learning-path-20261225.md §7.5、§7.6）
//
// NCE.pathStory = {
//   openStory(el, storyId, ctx)     在 el 里打开故事；同一篇没读完时再次调用会接着读
//   openGrammar(el, unitId, ctx, pointId)  在 el 里打开语法讲解；给了要点 id 就滚到那个要点
//   openGrammarOverlay(unitId, { onClose })  答题页答错时用的浮层，不影响下面的页面
//   stop()      停止朗读、关掉浮层、清理监听；已读到的位置和作答都保留
//   isActive()  el 里是否还有打开着的故事或语法（stop 之后仍为 true；退出、进入下一步或 el 被清空后为 false）
//   hasUnsaved() 有没有「丢了就找不回」的内容：读到一半的作答、做到一半的小题、没保存成功的成绩
// }
// ctx = { onExit(), go(next) }，由 feat-path.js 提供。
(function () {
  const NCE = window.NCE;
  if (!NCE) return;

  const esc = NCE.escapeHtml;
  const wrapWords = NCE.wrapPassageWords;

  const VOICE_WAIT_MS = 1000; // 声音列表可能晚加载，最多等这么久
  const LINE_GAP_MS = 600; // 自动播放时两行之间的停顿
  const IDLE_CAP_MS = 60000; // 两次操作隔得再久也只算这么多学习时间
  const PITCHES = [1, 1.2, 0.85, 1.35];

  // ---------- 样式（前缀 path-story-）----------
  const style = document.createElement('style');
  style.textContent = `
    .path-story-wrap { max-width: 760px; margin: 0 auto; color: var(--ink); }
    .path-story-live { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    .path-story-head { display: flex; align-items: flex-start; gap: 12px; margin-bottom: 12px; }
    .path-story-head h2 { margin: 0; font-size: 20px; line-height: 1.4; }
    .path-story-titles { flex: 1; min-width: 0; }
    .path-story-sub { color: var(--muted); font-size: 14px; }
    .path-story-bar { height: 6px; border-radius: 999px; background: var(--border); overflow: hidden; margin-bottom: 12px; }
    .path-story-bar > span { display: block; height: 100%; background: var(--accent-grad); transition: width .2s; }
    .path-story-tools, .path-story-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .path-story-tools { margin-bottom: 12px; }
    .path-story-actions { margin-top: 14px; }
    .path-story-tools .btn[aria-pressed="true"] { border-color: var(--brand); color: var(--brand); }
    .path-story-note { margin: 0 0 12px; padding: 10px 14px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--accent-grad-soft); font-size: 14px; }
    .path-story-line { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; margin-bottom: 8px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--card); }
    .path-story-line.is-narrator { border-style: dashed; background: transparent; }
    .path-story-line.is-on { border-color: var(--brand); box-shadow: var(--ring); }
    .path-story-line:not(.is-masked) { cursor: pointer; }
    .path-story-body { flex: 1; min-width: 0; }
    .path-story-who { font-size: 12px; font-weight: 700; color: var(--brand); }
    .path-story-en { font-size: 17px; line-height: 1.7; overflow-wrap: anywhere; }
    .path-story-cn { font-size: 14px; color: var(--muted); }
    .path-story-icon { flex: none; min-width: 32px; min-height: 32px; padding: 2px 6px; border: 0; border-radius: 8px; background: transparent; color: var(--muted); font-size: 15px; cursor: pointer; }
    .path-story-icon:hover { color: var(--brand); }
    .path-story-icon:focus-visible, .path-story-opt:focus-visible, .path-story-tile:focus-visible { outline: none; box-shadow: var(--ring); }
    .path-story-card { padding: 16px; margin: 14px 0; border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); box-shadow: var(--shadow-sm); }
    .path-story-card:focus { outline: none; }
    .path-story-card[data-point] { scroll-margin-top: calc(var(--topbar-h, 64px) + 12px); }
    .path-story-card h3 { margin: 0 0 8px; font-size: 17px; }
    .path-story-card h4 { margin: 16px 0 6px; font-size: 14px; color: var(--muted); }
    .path-story-prompt { font-weight: 700; margin-bottom: 10px; }
    .path-story-opts { display: grid; gap: 8px; }
    .path-story-opt, .path-story-tile { border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--card); color: var(--ink); font: inherit; cursor: pointer; }
    .path-story-opt { padding: 11px 14px; text-align: left; }
    .path-story-opt:not(:disabled):hover, .path-story-tile:not(:disabled):hover { border-color: var(--brand); }
    .path-story-opt:disabled, .path-story-tile:disabled { cursor: default; }
    .path-story-opt.is-ok { border: 2px solid var(--ok); }
    .path-story-opt.is-bad { border: 2px solid var(--bad); }
    .path-story-tiles { display: flex; flex-wrap: wrap; gap: 8px; min-height: 46px; }
    .path-story-slot { padding: 8px; margin-bottom: 10px; min-height: 60px; border: 1px dashed var(--muted-2); border-radius: var(--radius-sm); }
    .path-story-tile { padding: 8px 14px; min-height: 42px; }
    .path-story-tile:disabled { opacity: .3; }
    .path-story-fb { margin-top: 12px; line-height: 1.7; }
    .path-story-fb b.ok, .path-story-right { color: var(--ok); }
    .path-story-fb b.bad, .path-story-wrong { color: var(--bad); }
    .path-story-pattern { padding: 10px 14px; border-radius: var(--radius-sm); background: var(--accent-grad-soft); font-weight: 700; }
    .path-story-row { display: flex; gap: 8px; align-items: flex-start; padding: 6px 0; }
    .path-story-row + .path-story-row { border-top: 1px solid var(--border-soft); }
    .path-story-quiz + .path-story-quiz { margin-top: 18px; }
    .path-story-overlay { position: fixed; inset: 0; z-index: 980; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(15, 23, 42, .5); }
    .path-story-sheet { width: min(760px, 100%); max-height: 100%; overflow: auto; overscroll-behavior: contain; padding: 18px; border-radius: var(--radius); background: var(--pop, var(--card)); box-shadow: var(--shadow-lg); }
    @media (max-width: 480px) {
      .path-story-overlay { padding: 8px; }
      .path-story-sheet, .path-story-card { padding: 12px; }
    }
  `;
  document.head.appendChild(style);

  // ---------- 状态 ----------
  let current = null; // el 里打开着的故事或语法
  let overlay = null; // 语法浮层
  // 正在进行的朗读；token 一变，旧的回调和定时器全部作废
  const speech = { token: 0, active: false, timer: null, cleanup: null, utterance: null };

  // ---------- 朗读 ----------
  function haltSpeech() {
    speech.token += 1;
    clearTimeout(speech.timer);
    speech.timer = null;
    speech.utterance = null;
    const cleanup = speech.cleanup;
    speech.cleanup = null;
    if (speech.active) {
      speech.active = false;
      NCE.stopAllSpeakAudio({ keepLessonPlayer: true });
    }
    if (cleanup) cleanup();
  }

  // 开始一次朗读，返回只生效一次的结束函数 finish('end' | 'interrupted' | 'error')
  function beginSpeech(cleanup, onDone) {
    haltSpeech();
    watchLeave();
    const token = speech.token;
    speech.active = true;
    speech.cleanup = cleanup || null;
    return {
      alive: () => token === speech.token,
      finish: (kind) => {
        if (token !== speech.token) return;
        speech.active = false;
        haltSpeech();
        if (onDone) onDone(kind);
      },
    };
  }

  function estimateMs(text, rate) {
    const words = String(text).split(/\s+/).filter(Boolean).length;
    return Math.round((words / (2.4 * (rate || 1))) * 1000);
  }

  // 故事里没有录音的行：自己建 utterance，才能按角色换声音，也能准确知道何时读完
  function speakWithVoice(text, slot, cleanup, onDone) {
    const run = beginSpeech(cleanup, onDone);
    NCE.stopAllSpeakAudio();
    const u = NCE.makeUtterance(text);
    if (slot) {
      u.voice = slot.voice;
      u.lang = slot.voice.lang || u.lang;
      u.pitch = slot.pitch;
    }
    u.onend = () => run.finish('end');
    u.onerror = (ev) => {
      if (!run.alive()) return;
      const code = ev && ev.error;
      // not-allowed：浏览器要求先点一下页面，不代表没有声音
      if (code === 'interrupted' || code === 'canceled' || code === 'not-allowed') {
        run.finish('interrupted');
        return;
      }
      console.warn('[path-story] 朗读失败', code);
      NCE.toastSpeakFail();
      run.finish('error');
    };
    speech.utterance = u; // 持有引用：被回收后部分浏览器不再触发 onend
    speech.timer = setTimeout(() => {
      console.warn('[path-story] 没有收到朗读结束事件，按读完处理');
      run.finish('end');
    }, estimateMs(text, u.rate) * 2 + 4000);
    speechSynthesis.resume();
    speechSynthesis.speak(u);
  }

  // 走 NCE.speakPlain：结果为 'ended' 读完、'stopped' 被停止或换成了别的、'failed' 录音和 TTS 都没能出声
  function speakPlain(text, opts, cleanup, onDone) {
    const run = beginSpeech(cleanup, onDone);
    const reasons = { ended: 'end', stopped: 'interrupted', failed: 'error' };
    NCE.speakPlain(text, opts).then(
      (result) => {
        if (result === 'failed') console.warn('[path-story] speakPlain 没能出声');
        run.finish(reasons[result] || 'end');
      },
      (e) => {
        console.warn('[path-story] speakPlain 出错', e);
        run.finish('error');
      }
    );
    // 个别浏览器不触发朗读结束事件，留足时间后按读完处理，免得自动播放卡住
    speech.timer = setTimeout(() => {
      console.warn('[path-story] 没有等到朗读结束，按读完处理');
      run.finish('end');
    }, estimateMs(text) * 3 + 15000);
  }

  // 等声音列表加载；录音不需要它
  function waitForVoice() {
    return new Promise((resolve) => {
      const deadline = Date.now() + VOICE_WAIT_MS;
      const check = () => {
        if (NCE.canSpeak()) resolve(true);
        else if (Date.now() >= deadline) resolve(false);
        else setTimeout(check, 100);
      };
      check();
    });
  }

  // 旁白用默认声音，角色依次用其余声音；声音不够时调音高区分
  function voiceSlots() {
    const seen = new Set();
    const voices = NCE.englishVoices().filter((v) => {
      // 同一个声音的增强版听起来几乎一样，只留一个
      const base = v.name.replace(/\s*\(.*$/, '').replace(/\b(enhanced|premium|compact)\b/gi, '').trim().toLowerCase();
      if (seen.has(base)) return false;
      seen.add(base);
      return true;
    });
    return PITCHES.flatMap((pitch) => voices.map((voice) => ({ voice, pitch })));
  }

  function slotFor(s, speaker) {
    const slots = voiceSlots();
    if (!slots.length) return null;
    const index = s.data.characters.findIndex((c) => c.id === speaker);
    return slots[(index + 1) % slots.length];
  }

  // ---------- 离开页面 ----------
  // 切标签时停声。app.js 也会停，但这里要先作废回调，免得自动播放在后台接着读下一行
  function onLeaveClick(e) {
    if (e.target.closest && e.target.closest('.tab, .subtab')) stop();
  }
  function watchLeave() {
    document.addEventListener('click', onLeaveClick, true); // 重复添加同一个函数无副作用
  }

  // 成绩提交中或提交失败（4xx、5xx）：离开就丢了。断网排进离线队列的不算
  function saveFailed(s) {
    return !!s && Object.values(s.saves || {}).some((save) => save.state === 'saving' || save.state === 'error');
  }

  function sessionUnsaved(s) {
    if (!s || !s.data) return false;
    if (saveFailed(s)) return true;
    if (s.kind === 'story') return !s.done && Object.keys(s.answers).length > 0;
    return s.data.points.some((p) => p.quiz.some((q) => s.answers[q.id]) && !p.quiz.every((q) => s.answers[q.id]));
  }

  const hasUnsaved = () => sessionUnsaved(current) || !!(overlay && sessionUnsaved(overlay.s));

  window.addEventListener('beforeunload', (e) => {
    if (!hasUnsaved()) return;
    e.preventDefault();
    e.returnValue = ''; // 旧版浏览器靠它触发提示
  });

  const LOSE_SCORE = '这次的成绩还没有保存，退出后会丢掉。确定退出吗？';

  function stop() {
    if (current && current.kind === 'story') {
      current.auto = false;
      current.replay = false;
    }
    haltSpeech();
    if (!(overlay && saveFailed(overlay.s))) closeOverlay(); // 成绩没保存成功的浮层留着，免得丢掉
    document.removeEventListener('click', onLeaveClick, true);
    if (isActive()) render(current);
  }

  function isActive() {
    return !!(current && current.root.isConnected);
  }

  function isVisible(s) {
    return s.root.isConnected && s.root.getClientRects().length > 0;
  }

  // ---------- 公共界面 ----------
  function createSession(kind, id, ctx) {
    const root = document.createElement('div');
    root.className = 'path-story-wrap';
    // 读屏播报区：和 root 并排常驻，整块重画时不会换掉，只改里面的文字
    const live = document.createElement('div');
    live.className = 'path-story-live';
    live.setAttribute('role', 'status');
    const s = { kind, id, ctx: ctx || {}, root, live, data: null, error: '', answers: {}, activeMs: 0, touchedAt: Date.now() };
    NCE.bindPassageWords(root);
    root.addEventListener('click', (e) => onClick(s, e));
    return s;
  }

  function mount(s, el) {
    el.replaceChildren(s.root, s.live);
  }

  // 离开当前内容，交还给 feat-path.js
  function leave(s, callback) {
    haltSpeech();
    document.removeEventListener('click', onLeaveClick, true);
    current = null;
    if (callback) callback();
  }

  function exit(s) {
    if (saveFailed(s)) {
      if (!window.confirm(LOSE_SCORE)) return;
    } else if (s.kind === 'story' && !s.done && Object.keys(s.answers).length
      && !window.confirm('故事还没读完，退出后要从头读。确定退出吗？')) return;
    leave(s, s.ctx.onExit);
  }

  function touch(s) {
    const now = Date.now();
    s.activeMs += Math.min(now - s.touchedAt, IDLE_CAP_MS);
    s.touchedAt = now;
  }

  // 整块重画；用 data-key 找回原来的焦点，键盘操作才不会断
  function render(s) {
    const active = document.activeElement;
    const key = active && s.root.contains(active) ? active.dataset.key : '';
    if (s.error) s.root.innerHTML = errorHtml(s);
    else if (!s.data) s.root.innerHTML = '<p class="hint">加载中…</p>';
    else s.root.innerHTML = s.kind === 'story' ? storyHtml(s) : grammarHtml(s);
    if (key) focusKey(s, key);
  }

  function focusKey(s, key) {
    const target = [...s.root.querySelectorAll('[data-key]')].find((n) => n.dataset.key === key);
    if (!target || target.disabled) return false;
    target.focus({ preventScroll: true });
    return true;
  }

  function scrollToKey(s, key) {
    const target = [...s.root.querySelectorAll('[data-key]')].find((n) => n.dataset.key === key);
    if (!target) return;
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ block: 'nearest', behavior: calm ? 'auto' : 'smooth' });
  }

  function button(act, label, opts) {
    const o = opts || {};
    const pressed = o.pressed === undefined ? '' : ` aria-pressed="${o.pressed}"`;
    return `<button type="button" class="btn ${o.cls || ''}" data-act="${act}" data-key="${esc(o.key || act)}"`
      + `${o.value === undefined ? '' : ` data-value="${esc(o.value)}"`}${pressed}${o.disabled ? ' disabled' : ''}>${label}</button>`;
  }

  function iconButton(act, value, icon, label) {
    return `<button type="button" class="path-story-icon" data-act="${act}" data-value="${esc(value)}"`
      + ` data-key="${act}:${esc(value)}" aria-label="${label}" title="${label}">${icon}</button>`;
  }

  function headHtml(s, title, sub) {
    return `<div class="path-story-head">
      ${button('exit', s.overlay ? '✕ 回到题目' : '← 返回', { cls: 'small' })}
      <div class="path-story-titles"><h2>${esc(title)}</h2>${sub ? `<div class="path-story-sub">${esc(sub)}</div>` : ''}</div>
    </div>`;
  }

  function errorHtml(s) {
    return headHtml(s, s.kind === 'story' ? '小故事' : '语法讲解')
      + `<p class="path-story-note">加载失败：${esc(s.error)}</p>${button('reload', '重试', { cls: 'primary' })}`;
  }

  function optionsHtml(id, options, answer, answered) {
    return `<div class="path-story-opts">${options.map((opt, i) => {
      let cls = '';
      if (answered && opt === answer) cls = 'is-ok';
      else if (answered && opt === answered.response) cls = 'is-bad';
      const mark = cls === 'is-ok' ? '✓ ' : cls === 'is-bad' ? '✗ ' : '';
      return `<button type="button" class="path-story-opt ${cls}" data-act="choose" data-id="${esc(id)}" data-value="${i}"`
        + ` data-key="choose:${esc(id)}:${i}"${answered ? ' disabled' : ''}>${mark}${esc(opt)}</button>`;
    }).join('')}</div>`;
  }

  function feedbackHtml(answered, answer, explain) {
    return `<div class="path-story-fb">
      <b class="${answered.ok ? 'ok' : 'bad'}">${answered.ok ? '✓ 答对了' : '✗ 不对'}</b>
      ${answered.ok ? '' : `<div>正确答案：${esc(answer)}</div>`}
      ${explain ? `<div>${esc(explain)}</div>` : ''}
    </div>`;
  }

  // 先清空再写入，连续两次相同的文字（「答对了」）也会播报
  function announceResult(s, ok, answer, explain) {
    s.live.textContent = '';
    const text = [ok ? '答对了' : `不对，正确答案：${answer}`, explain].filter(Boolean).join('，');
    setTimeout(() => { s.live.textContent = text; }, 50);
  }

  async function load(s, url, onData) {
    s.error = '';
    render(s);
    try {
      const [data, tts] = await Promise.all([NCE.api(url), waitForVoice()]);
      s.tts = tts;
      onData(data);
    } catch (e) {
      console.error('[path-story] 加载失败', url, e);
      s.error = e.message;
    }
    s.touchedAt = Date.now();
    if (!s.root.isConnected) return;
    render(s);
    // 打开后焦点给「开始读」或「返回」，键盘不用从页面开头重新找
    if (!s.overlay && isVisible(s) && !s.root.contains(document.activeElement)) focusKey(s, s.kind === 'story' ? 'next' : 'exit');
  }

  // 提交首次作答。s.saves[ref] = { state: 'saving' | 'saved' | 'queued' | 'error', data }
  async function submit(s, ref, ids) {
    touch(s);
    const save = { state: 'saving', data: null };
    s.saves[ref] = save;
    render(s);
    const body = {
      ref,
      durationSec: Math.round(s.activeMs / 1000),
      answers: ids.map((id) => ({ id, response: s.answers[id].response })),
    };
    s.activeMs = 0;
    try {
      const res = await NCE.outbox.post('/api/path/submit', body, { kind: 'path', label: s.kind === 'story' ? '闯关小故事' : '闯关语法' });
      save.state = res.queued ? 'queued' : 'saved';
      save.data = res.data || null;
    } catch (e) {
      console.error('[path-story] 提交失败', ref, e);
      save.state = 'error';
      save.message = e.message;
      s.activeMs = body.durationSec * 1000; // 重试时仍带上这段时间
    }
    if (s.root.isConnected) render(s);
  }

  function saveHtml(save, ref) {
    if (!save) return '';
    if (save.state === 'saving') return '<p class="hint" role="status">正在保存…</p>';
    if (save.state === 'queued') return '<p class="hint" role="status">已离线保存，联网后自动同步。</p>';
    if (save.state === 'error') {
      return `<p class="path-story-note" role="alert">保存失败：${esc(save.message)} ${button('resubmit', '重试', { cls: 'small', value: ref })}</p>`;
    }
    return '';
  }

  // ---------- 小故事 ----------
  function openStory(el, storyId, ctx) {
    const same = current && current.kind === 'story' && current.id === storyId && current.data && (!current.done || saveFailed(current));
    haltSpeech();
    if (same) {
      current.ctx = ctx || {};
      current.auto = false;
      mount(current, el);
      render(current);
      return;
    }
    const s = createSession('story', storyId, ctx);
    Object.assign(s, {
      shown: 0, // 已显示到第几行
      openCn: new Set(), // 单独点开译文的行
      allCn: false,
      auto: false,
      quiet: false, // 「现在不方便听」
      picks: {}, // 拼句题已选词块的下标
      replay: false,
      done: false,
      saves: {},
      stars: new Set(),
    });
    current = s;
    mount(s, el);
    loadStory(s);
  }

  function loadStory(s) {
    load(s, '/api/path/story/' + encodeURIComponent(s.id), (data) => {
      const total = data.lines.length;
      data.checks.forEach((c) => {
        c.at = Math.min(Math.max(c.afterLine, 1), total);
        if (c.kind === 'listen' && !c.hideLine) c.hideLine = c.at; // 数据漏写时也不能提前露出答案
      });
      s.data = data;
      // 只有部分行有录音时整篇用 TTS，免得同一个角色忽然换声音；没有 TTS 时有录音的照常播放
      s.fullAudio = data.lines.every((l) => l.audio && l.audio.length);
      if (!s.tts && !s.fullAudio) NCE.toastSpeakFail();
    });
  }

  function lineAt(s, n) {
    return s.data.lines[n - 1];
  }

  // 正在遮住第 n 行的理解题；没有就返回 undefined
  function maskOf(s, n) {
    return s.data.checks.find((c) => c.hideLine === n && !s.answers[c.id]);
  }

  function pendingCheck(s) {
    return s.data.checks.find((c) => c.at <= s.shown && !s.answers[c.id]);
  }

  function usesRecording(s, n) {
    const audio = lineAt(s, n).audio;
    return !!(audio && audio.length) && (s.fullAudio || !s.tts);
  }

  function canHear(s, n) {
    return !s.quiet && (s.tts || usesRecording(s, n));
  }

  function setLineOn(s, n, on) {
    const row = s.root.querySelector(`[data-line="${n}"]`);
    if (row) row.classList.toggle('is-on', on);
  }

  function readLine(s, n, onDone) {
    const line = lineAt(s, n);
    const text = NCE.enOnly(line.en);
    const recorded = usesRecording(s, n);
    const cleanup = () => {
      s.speaking = 0;
      setLineOn(s, n, false);
    };
    const done = (kind) => {
      if (kind === 'error') {
        // 真的读不出来：听力题当场换成看文字。录音失败时 speakPlain 已经试过 TTS
        if (recorded) {
          line.audio = [];
          s.fullAudio = false;
        } else {
          s.tts = false;
          s.brokenTts = true;
        }
      }
      if (kind === 'error' || (kind === 'interrupted' && (s.auto || s.replay))) {
        s.auto = false;
        s.replay = false;
        render(s);
      }
      if (onDone && kind === 'end') onDone();
    };
    haltSpeech();
    s.speaking = n;
    setLineOn(s, n, true);
    if (recorded) speakPlain(text, { audio: line.audio, source: 'tts', rate: 1 }, cleanup, done);
    else speakWithVoice(text, slotFor(s, line.speaker), cleanup, done);
  }

  // 自动播放：停顿一下再往下走。停顿也算在 speech 里，停止时一起取消
  function scheduleNext(s, fn) {
    haltSpeech();
    const token = speech.token;
    speech.timer = setTimeout(() => {
      if (token !== speech.token) return;
      if (isVisible(s)) fn();
      else stop();
    }, LINE_GAP_MS);
  }

  function afterLine(s) {
    if (!s.auto || pendingCheck(s)) return;
    scheduleNext(s, () => nextLine(s));
  }

  function nextLine(s) {
    if (s.done || pendingCheck(s)) return;
    if (s.shown >= s.data.lines.length) {
      finishStory(s);
      return;
    }
    haltSpeech();
    // 进故事时声音列表可能还没加载好，后来有了就用上
    if (!s.tts && !s.brokenTts) s.tts = NCE.canSpeak();
    s.shown += 1;
    render(s);
    if (canHear(s, s.shown)) readLine(s, s.shown, () => afterLine(s));
    showNextStep(s);
  }

  function showNextStep(s) {
    const check = pendingCheck(s);
    const key = check ? 'check:' + check.id : 'next';
    focusKey(s, key);
    scrollToKey(s, key);
  }

  function answerCheck(s, check, response, ok) {
    if (s.answers[check.id]) return;
    touch(s);
    haltSpeech();
    s.answers[check.id] = { response, ok };
    render(s);
    announceResult(s, ok, check.kind === 'order' ? check.answers[0] : check.answer, check.explain);
    showNextStep(s);
    // 答完露出原句并读一遍；自动播放在理解题停下，等用户点「继续」
    if (check.hideLine && check.hideLine <= s.shown && canHear(s, check.hideLine)) readLine(s, check.hideLine);
  }

  function finishStory(s) {
    haltSpeech();
    s.auto = false;
    s.done = true;
    render(s);
    focusKey(s, 'result');
    scrollToKey(s, 'result');
    if (s.data.checks.length) submit(s, s.id, s.data.checks.map((c) => c.id));
    else console.warn('[path-story] 这篇故事没有理解题，无法记录完成', s.id);
    loadStars(s);
  }

  // 生词本状态只影响按钮显示，读不到就都按未加入处理
  async function loadStars(s) {
    try {
      const r = await fetch('/api/vocab/stars');
      if (!r.ok) throw new Error('状态 ' + r.status);
      const data = await r.json();
      (data.words || []).forEach((w) => s.stars.add(NCE.normWordKey(w.word)));
      if (s.root.isConnected) render(s);
    } catch (e) {
      console.warn('[path-story] 读取生词本失败', e);
    }
  }

  async function addStar(s, index) {
    const k = s.data.keywords[index];
    try {
      await NCE.api('/api/vocab/star', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ word: k.word, cn: k.cn }),
      });
    } catch (e) {
      console.warn('[path-story] 加入生词本失败', e); // 提示已由 NCE.api 弹出
      return;
    }
    s.stars.add(NCE.normWordKey(k.word));
    NCE.toast(`已加入生词本：${k.word}`, 'ok');
    if (s.root.isConnected) render(s);
  }

  function replayFrom(s, n) {
    if (n > s.data.lines.length) {
      s.replay = false;
      render(s);
      return;
    }
    const goOn = () => scheduleNext(s, () => replayFrom(s, n + 1));
    if (!canHear(s, n)) {
      goOn();
      return;
    }
    readLine(s, n, goOn);
    const row = s.root.querySelector(`[data-line="${n}"]`);
    row.scrollIntoView({ block: 'center' });
  }

  function speakerName(s, id) {
    if (id === 'narrator') return '旁白';
    const c = s.data.characters.find((x) => x.id === id);
    return c ? c.name : id;
  }

  function lineHtml(s, n) {
    const line = lineAt(s, n);
    const mask = maskOf(s, n);
    const hear = canHear(s, n);
    const who = `<div class="path-story-who">${esc(speakerName(s, line.speaker))}</div>`;
    const cls = ['path-story-line', line.speaker === 'narrator' ? 'is-narrator' : '', mask ? 'is-masked' : '', s.speaking === n ? 'is-on' : ''].join(' ');
    if (mask) {
      // 能听时中英文都不放进页面；不能听时听力题只露英文，拼句题只露中文
      const text = mask.kind === 'listen'
        ? `<div class="path-story-en">${wrapWords(line.en)}</div>`
        : `<div class="path-story-cn">${esc(line.cn)}</div>`;
      return `<div class="${cls}" data-line="${n}"><div class="path-story-body">${who}${hear
        ? `${button('speak', '🔊 听一听', { cls: 'small', value: n, key: 'speak:' + n })} <span class="path-story-sub">答完题再显示文字</span>`
        : text}</div></div>`;
    }
    const cnOn = s.allCn || s.openCn.has(n);
    return `<div class="${cls}" data-line="${n}">
      ${s.tts || usesRecording(s, n) ? iconButton('speak', n, '🔊', '朗读这一行') : ''}
      <div class="path-story-body">${who}<div class="path-story-en">${wrapWords(line.en)}</div>
        ${cnOn ? `<div class="path-story-cn">${esc(line.cn)}</div>` : ''}</div>
      ${s.allCn ? '' : iconButton('cn', n, '译', cnOn ? '隐藏译文' : '显示译文')}
    </div>`;
  }

  function orderHtml(s, check) {
    const picked = s.picks[check.id] || [];
    const tile = (i, act, disabled) => `<button type="button" class="path-story-tile" data-act="${act}" data-id="${esc(check.id)}"`
      + ` data-value="${i}" data-key="${act}:${esc(check.id)}:${i}"${disabled ? ' disabled' : ''}>${esc(check.tiles[i])}</button>`;
    return `<div class="path-story-tiles path-story-slot" aria-label="已选词块，点一下放回">${picked.map((i) => tile(i, 'unpick')).join('')}</div>
      <div class="path-story-tiles">${check.tiles.map((t, i) => tile(i, 'pick', picked.includes(i))).join('')}</div>
      <div class="path-story-actions">
        ${button('check-order', '检查', { cls: 'primary', value: check.id, disabled: picked.length !== check.tiles.length })}
        ${button('give-up', '看答案', { cls: 'ghost', value: check.id })}
      </div>`;
  }

  function checkHtml(s, check) {
    const answered = s.answers[check.id];
    const isListen = check.kind === 'listen';
    const hear = isListen && canHear(s, check.at);
    let prompt = check.prompt;
    if (isListen && !hear && !answered) prompt = '看上面这句英文，选出正确的中文意思。';
    let body;
    if (check.kind !== 'order') body = optionsHtml(check.id, check.options, check.answer, answered);
    else body = answered ? `<div>你的答案：${esc(answered.response || '（没有作答）')}</div>` : orderHtml(s, check);
    const listenTools = hear && !answered
      ? `<div class="path-story-tools">${button('speak', '🔊 再听一遍', { cls: 'small', value: check.at, key: 'again:' + check.id })}
          ${button('quiet', '现在不方便听', { cls: 'small ghost', key: 'quiet:' + check.id })}</div>`
      : '';
    const answer = check.kind === 'order' ? check.answers[0] : check.answer;
    return `<div class="path-story-card" tabindex="-1" data-key="check:${esc(check.id)}">
      <div class="path-story-prompt">${esc(prompt)}</div>${listenTools}${body}
      ${answered ? feedbackHtml(answered, answer, check.explain) : ''}
    </div>`;
  }

  function endingHtml(s) {
    const save = s.saves[s.id];
    const server = save && save.data;
    const total = server ? server.total : s.data.checks.length;
    const correct = server ? server.correct : s.data.checks.filter((c) => s.answers[c.id].ok).length;
    const next = server && server.next;
    const canReplay = !s.quiet && (s.tts || s.data.lines.some((l, i) => usesRecording(s, i + 1)));
    const words = s.data.keywords.map((k, i) => {
      const starred = s.stars.has(NCE.normWordKey(k.word));
      return `<div class="path-story-row">
        ${s.tts ? iconButton('speak-word', i, '🔊', '朗读') : ''}
        <div class="path-story-body"><b>${wrapWords(k.word)}</b> <span class="path-story-sub">${esc(k.cn)}</span></div>
        ${button('star', starred ? '★ 已在生词本' : '☆ 加入生词本', { cls: 'small', value: i, key: 'star:' + i, disabled: starred })}
      </div>`;
    }).join('');
    return `<div class="path-story-card" tabindex="-1" data-key="result">
      <h3>读完了</h3>
      ${total ? `<div>理解题答对 ${correct} / ${total}</div>` : ''}
      ${saveHtml(save, s.id)}
      ${words ? `<h4>重点词</h4>${words}` : ''}
      <div class="path-story-actions">
        ${next ? button('go', `下一步：${esc(next.title)}`, { cls: 'primary' }) : ''}
        ${canReplay ? button('replay', s.replay ? '■ 停止' : '🔊 从头听一遍') : ''}
        ${button('exit', '返回闯关', { key: 'exit-end' })}
      </div>
    </div>`;
  }

  function storyHtml(s) {
    const total = s.data.lines.length;
    const hasVoice = s.tts || s.fullAudio;
    const flow = [];
    for (let n = 1; n <= s.shown; n += 1) {
      flow.push(lineHtml(s, n));
      s.data.checks.filter((c) => c.at === n && (s.answers[c.id] || c === pendingCheck(s))).forEach((c) => flow.push(checkHtml(s, c)));
    }
    let foot = '';
    if (s.done) foot = endingHtml(s);
    else if (!pendingCheck(s)) {
      const label = s.shown === 0 ? '开始读' : s.shown < total ? '继续' : '完成';
      foot = `<div class="path-story-actions">${button('next', label, { cls: 'primary' })}</div>`;
    }
    return `${headHtml(s, s.data.title, s.data.titleCn)}
      <div class="path-story-bar" role="progressbar" aria-label="阅读进度" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${s.shown}"><span style="width:${(s.shown / total) * 100}%"></span></div>
      <div class="path-story-tools">
        ${s.done || s.quiet || !hasVoice ? '' : button('auto', s.auto ? '⏸ 自动播放中' : '▶ 自动播放', { cls: 'small', pressed: s.auto })}
        ${button('all-cn', '显示全部中文', { cls: 'small', pressed: s.allCn })}
        ${s.quiet ? button('unquiet', '🔇 已静音，恢复朗读', { cls: 'small' }) : ''}
      </div>
      ${hasVoice ? '' : '<p class="path-story-note">这台设备现在读不了英文（没有可用的英文语音），听力题已改成看文字的题。可以在系统设置里安装英文语音后重新打开。</p>'}
      ${flow.join('')}${foot}`;
  }

  function findCheck(s, id) {
    return s.data.checks.find((c) => c.id === id);
  }

  const STORY_ACTIONS = {
    next: (s) => nextLine(s),
    auto: (s) => {
      s.auto = !s.auto;
      render(s);
      if (!s.auto) {
        if (!s.speaking) haltSpeech(); // 正在两行之间停顿：取消下一行；读到一半的让它读完
      } else if (!s.speaking && !pendingCheck(s)) nextLine(s);
    },
    'all-cn': (s) => {
      s.allCn = !s.allCn;
      render(s);
    },
    cn: (s, d) => toggleCn(s, Number(d.value)),
    speak: (s, d) => {
      s.auto = false;
      s.replay = false;
      haltSpeech();
      render(s);
      readLine(s, Number(d.value));
    },
    quiet: (s) => {
      haltSpeech();
      s.quiet = true;
      s.auto = false;
      render(s);
      showNextStep(s);
    },
    unquiet: (s) => {
      s.quiet = false;
      render(s);
    },
    choose: (s, d) => {
      const check = findCheck(s, d.id);
      const response = check.options[Number(d.value)];
      answerCheck(s, check, response, response === check.answer);
    },
    pick: (s, d) => {
      const picked = s.picks[d.id] || (s.picks[d.id] = []);
      picked.push(Number(d.value));
      render(s);
      if (document.activeElement === document.body) focusNextTile(s, d.id);
    },
    unpick: (s, d) => {
      s.picks[d.id] = s.picks[d.id].filter((i) => i !== Number(d.value));
      render(s);
      focusKey(s, `pick:${d.id}:${d.value}`);
    },
    'check-order': (s, d) => {
      const check = findCheck(s, d.value);
      const response = s.picks[check.id].map((i) => check.tiles[i]).join(' ');
      answerCheck(s, check, response, window.NCEAnswerMatch.matchSentence(response, check.answers));
    },
    'give-up': (s, d) => {
      answerCheck(s, findCheck(s, d.value), '', false); // 看答案算没有作答，服务端重判也是错
    },
    star: (s, d) => addStar(s, Number(d.value)),
    'speak-word': (s, d) => {
      s.replay = false;
      haltSpeech();
      render(s);
      speakPlain(s.data.keywords[Number(d.value)].word, { source: 'auto' });
    },
    replay: (s) => {
      haltSpeech();
      s.replay = !s.replay;
      render(s);
      if (s.replay) replayFrom(s, 1);
    },
    go: (s) => {
      const next = s.saves[s.id].data.next;
      leave(s, () => s.ctx.go && s.ctx.go(next));
    },
    resubmit: (s) => submit(s, s.id, s.data.checks.map((c) => c.id)),
    reload: (s) => loadStory(s),
  };

  function focusNextTile(s, checkId) {
    const next = s.root.querySelector('[data-act="pick"]:not(:disabled)');
    if (next) next.focus({ preventScroll: true });
    else focusKey(s, 'check-order');
  }

  function toggleCn(s, n) {
    if (maskOf(s, n) || s.allCn) return;
    if (!s.openCn.delete(n)) s.openCn.add(n);
    render(s);
  }

  // ---------- 语法讲解 ----------
  function createGrammar(unitId, ctx, isOverlay) {
    const s = createSession('grammar', unitId, ctx);
    s.overlay = isOverlay;
    s.saves = {};
    return s;
  }

  // 滚到指定要点；编号不存在（内容改过）就停在开头
  function showPoint(s) {
    const target = s.pointId && s.root.querySelector(`[data-point="${CSS.escape(s.pointId)}"]`);
    s.pointId = null;
    if (!target) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'start' });
  }

  function openGrammar(el, unitId, ctx, pointId) {
    haltSpeech();
    const same = current && current.kind === 'grammar' && current.id === unitId && current.data;
    if (same) {
      current.ctx = ctx || {};
      mount(current, el);
      current.pointId = pointId;
      render(current);
      showPoint(current);
      return;
    }
    current = createGrammar(unitId, ctx, false);
    current.pointId = pointId;
    mount(current, el);
    loadGrammar(current);
  }

  function loadGrammar(s) {
    load(s, '/api/path/grammar/' + encodeURIComponent(s.id), (data) => { s.data = data; }).then(() => showPoint(s));
  }

  function fillStem(stem, answer) {
    return stem.replace(/_{2,}/, () => answer);
  }

  function quizHtml(s, q, no) {
    const answered = s.answers[q.id];
    const full = fillStem(q.stem, q.answer);
    // 中文提示只显示，不朗读
    return `<div class="path-story-quiz">
      <div class="path-story-prompt">${no}. ${answered ? wrapWords(full) : esc(q.stem)}
        ${answered && s.tts ? iconButton('speak-quiz', q.id, '🔊', '朗读这一句') : ''}</div>
      ${q.cn ? `<div class="path-story-sub">${esc(q.cn)}</div>` : ''}
      ${optionsHtml(q.id, q.options, q.answer, answered)}
      ${answered ? feedbackHtml(answered, q.answer, q.explain) : ''}
    </div>`;
  }

  function pointHtml(s, p, pi) {
    const correct = p.quiz.filter((q) => s.answers[q.id] && s.answers[q.id].ok).length;
    const finished = p.quiz.every((q) => s.answers[q.id]);
    return `<section class="path-story-card" tabindex="-1" data-point="${esc(p.id)}">
      <h3>${esc(p.title)}</h3>
      <div>${esc(p.explain)}</div>
      ${p.pattern ? `<h4>句型</h4><div class="path-story-pattern">${esc(p.pattern)}</div>` : ''}
      <h4>例句</h4>
      ${p.examples.map((x, i) => `<div class="path-story-row">
        ${s.tts ? iconButton('speak-example', `${pi}:${i}`, '🔊', '朗读例句') : ''}
        <div class="path-story-body"><div class="path-story-en">${wrapWords(x.en)}</div><div class="path-story-cn">${esc(x.cn)}</div></div>
      </div>`).join('')}
      ${p.mistakes && p.mistakes.length ? `<h4>常见错误</h4>${p.mistakes.map((m) => `<div class="path-story-row"><div class="path-story-body">
        <div class="path-story-wrong">✗ ${esc(m.wrong)}</div><div class="path-story-right">✓ ${esc(m.right)}</div>
        <div class="path-story-sub">${esc(m.why)}</div></div></div>`).join('')}` : ''}
      <h4>小题</h4>
      ${p.quiz.map((q, i) => quizHtml(s, q, i + 1)).join('')}
      ${finished ? `<p class="hint" role="status">这个要点答对 ${correct} / ${p.quiz.length}</p>` : ''}
      ${saveHtml(s.saves[p.id], p.id)}
    </section>`;
  }

  function grammarHtml(s) {
    const points = s.data.points;
    const tags = [...new Set(points.flatMap((p) => p.related || []))];
    return `${headHtml(s, '语法讲解', s.data.unitTitle)}
      ${points.length ? points.map((p, i) => pointHtml(s, p, i)).join('') : '<p class="hint">这个单元还没有语法讲解。</p>'}
      ${s.overlay || !tags.length ? '' : `<div class="path-story-card"><h3>多练几题</h3><div class="path-story-actions">
        ${tags.map((t) => button('practice', esc(t), { cls: 'small', value: t, key: 'practice:' + t })).join('')}</div></div>`}
      <div class="path-story-actions">${button('exit', s.overlay ? '回到题目' : '返回闯关', { key: 'exit-end', cls: 'primary' })}</div>`;
  }

  function findQuiz(s, id) {
    const point = s.data.points.find((p) => p.quiz.some((q) => q.id === id));
    return { point, quiz: point.quiz.find((q) => q.id === id) };
  }

  function speakQuiz(quiz) {
    speakPlain(NCE.enOnly(fillStem(quiz.stem, quiz.answer)), { source: 'tts' });
  }

  const GRAMMAR_ACTIONS = {
    choose: (s, d) => {
      const { point, quiz } = findQuiz(s, d.id);
      if (s.answers[quiz.id]) return;
      touch(s);
      const response = quiz.options[Number(d.value)];
      s.answers[quiz.id] = { response, ok: response === quiz.answer };
      render(s);
      announceResult(s, response === quiz.answer, quiz.answer, quiz.explain);
      if (s.tts) speakQuiz(quiz);
      if (point.quiz.every((q) => s.answers[q.id])) submit(s, point.id, point.quiz.map((q) => q.id));
    },
    'speak-quiz': (s, d) => speakQuiz(findQuiz(s, d.value).quiz),
    'speak-example': (s, d) => {
      const [pi, i] = d.value.split(':').map(Number);
      speakPlain(NCE.enOnly(s.data.points[pi].examples[i].en), { source: 'tts' });
    },
    practice: (s, d) => {
      stop();
      NCE.practiceGrammar(d.value);
    },
    resubmit: (s, d) => submit(s, d.value, s.data.points.find((p) => p.id === d.value).quiz.map((q) => q.id)),
    reload: (s) => loadGrammar(s),
  };

  // ---------- 语法浮层 ----------
  function openGrammarOverlay(unitId, opts) {
    closeOverlay();
    haltSpeech();
    NCE.stopAllSpeakAudio(); // 答题页可能正在读答案
    const s = createGrammar(unitId, null, true);
    const mask = document.createElement('div');
    mask.className = 'path-story-overlay';
    mask.innerHTML = '<div class="path-story-sheet" role="dialog" aria-modal="true" aria-label="语法讲解" tabindex="-1"></div>';
    const sheet = mask.firstElementChild;
    sheet.append(s.root, s.live);
    mask.addEventListener('click', (e) => { if (e.target === mask) dismissOverlay(); });
    overlay = { s, mask, sheet, onClose: opts && opts.onClose, focusBack: document.activeElement, bodyOverflow: document.body.style.overflow };
    document.body.appendChild(mask);
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onOverlayKey, true);
    watchLeave();
    sheet.focus({ preventScroll: true });
    loadGrammar(s);
  }

  // 用户主动关浮层：成绩没保存成功时先确认
  function dismissOverlay() {
    if (overlay && saveFailed(overlay.s) && !window.confirm(LOSE_SCORE)) return;
    closeOverlay();
  }

  function closeOverlay() {
    if (!overlay) return;
    const o = overlay;
    overlay = null;
    haltSpeech();
    window.removeEventListener('keydown', onOverlayKey, true);
    o.mask.remove();
    document.body.style.overflow = o.bodyOverflow;
    if (o.focusBack && o.focusBack.isConnected) o.focusBack.focus({ preventScroll: true });
    if (o.onClose) o.onClose();
  }

  // 浮层开着时按键不传给下面的答题页；按钮的回车和空格是浏览器默认动作，不受影响
  function onOverlayKey(e) {
    if (NCE.isDictOverlayOpen && NCE.isDictOverlayOpen()) return; // 词典盖在最上面，由它处理
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      dismissOverlay();
      return;
    }
    if (e.key !== 'Tab') return;
    const items = [...overlay.sheet.querySelectorAll('button:not(:disabled)')];
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    const outside = !overlay.sheet.contains(active) || active === overlay.sheet;
    if (e.shiftKey ? outside || active === first : outside || active === last) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  }

  // ---------- 点击分发 ----------
  function onClick(s, e) {
    if (e.target.closest('.pw')) {
      // 查词典时先停下，免得和词典里的发音叠在一起
      if (s.kind === 'story' && (s.auto || s.replay)) {
        s.auto = false;
        s.replay = false;
        haltSpeech();
        render(s);
      } else haltSpeech();
      return;
    }
    const btn = e.target.closest('[data-act]');
    if (btn) {
      const act = btn.dataset.act;
      if (act === 'exit') {
        if (s.overlay) dismissOverlay();
        else exit(s);
        return;
      }
      touch(s);
      (s.kind === 'story' ? STORY_ACTIONS : GRAMMAR_ACTIONS)[act](s, btn.dataset);
      return;
    }
    const row = e.target.closest('[data-line]');
    if (row && window.getSelection().isCollapsed) toggleCn(s, Number(row.dataset.line));
  }

  NCE.pathStory = { openStory, openGrammar, openGrammarOverlay, stop, isActive, hasUnsaved };
})();
