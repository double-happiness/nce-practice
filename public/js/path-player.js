'use strict';
// 闯关：答题（普通关、挑战关）和定级测试。设计见 docs/design/learning-path-20261225.md §4.7、§4.8、§6、§7.1、§7.4、§8。
//
// 对外接口（feat-path.js 调用）：
//   NCE.pathPlayer.openLesson(el, ref, ctx)   在 el 里开始一关；同一关没做完时接着做，不重新取题
//   NCE.pathPlayer.openPlacement(el, ctx)     在 el 里开始定级测试
//   NCE.pathPlayer.stop()                     停朗读。没做完的进度留在内存里，再次打开即可继续
//   NCE.pathPlayer.isActive()                 el 里是否还显示着答题页（含结果页）
//   NCE.pathPlayer.hasUnsaved()               有没有离开就会丢的作答（做到一半、提交中、没保存成功）
// ctx = { onExit(), go(next) }，next 为 { type, ref, title }。
//
// 渲染方式：所有状态放在 session（S）里，render() 按状态整块重画，所以换容器、切走再回来都不丢进度。
(function () {
  const NCE = window.NCE;
  if (!NCE) return;
  const esc = (s) => NCE.escapeHtml(s);

  const AUTOREAD_KEY = 'nce-path-autoread'; // 只存本机，不同步
  const VOICE_WAIT_MS = 1000;
  const SLOW_RATE = 0.7;
  const CHALLENGE_MAX_PLAYS = 3;
  const MAX_RESPONSE_LENGTH = 500; // 与服务端上限一致（§14.1）
  const IDLE_CAP_MS = 90000; // 单次停顿最多计 90 秒，切走去做别的不算进用时

  const KIND_TITLE = {
    cloze: '选词填空',
    order: '连词成句',
    build: '用词块拼出英文',
    choose_cn: '选出中文意思',
    listen: '听音选意思',
    dictation: '听写',
    match: '配对',
    type_en: '写出整句英文',
    choice: '理解选择',
  };
  const PLACEMENT_PASS = 3; // 每轮 4 题，答对 3 题以上算会（§7.4）
  const PLACEMENT_LONG_MS = 8 * 60 * 1000; // 超过 8 分钟提示可以提前结束
  const OPTION_KINDS = ['cloze', 'choose_cn', 'listen', 'choice'];

  let S = null; // 当前会话，见 newSession
  let attached = false; // 全局监听是否已挂上
  let overlayOpen = false; // 语法浮层打开时不响应快捷键
  let voiceNoticeShown = false; // 没有朗读声音的提示，每次加载页面只弹一次

  // ---------- 样式 ----------
  function injectStyle() {
    if (document.getElementById('path-play-style')) return;
    const style = document.createElement('style');
    style.id = 'path-play-style';
    // 颜色全部用主题变量，浅底用 color-mix 从主题色调出来，深色主题不用另写
    style.textContent = `
      .path-play { max-width: 720px; margin: 0 auto; color: var(--ink); scroll-margin-top: calc(var(--topbar-h, 64px) + 12px); }
      .path-play :is(h2, h3, p) { margin: 0; }
      .path-play [hidden] { display: none !important; }
      .path-play-live { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
      .path-play-bar { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; }
      .path-play-icon { flex: none; min-width: 40px; min-height: 40px; padding: 0 10px; border: 1px solid var(--border); border-radius: 10px; background: transparent; color: var(--ink-soft); font: inherit; font-size: 13px; cursor: pointer; }
      .path-play-track { flex: 1; min-width: 40px; height: 10px; border-radius: 999px; background: color-mix(in srgb, var(--muted) 22%, transparent); overflow: hidden; }
      .path-play-track > span { display: block; height: 100%; border-radius: inherit; background: var(--accent-fill, var(--accent-grad)); transition: width .25s; }
      .path-play-count { flex: none; font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; }
      .path-play-note { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 14px; padding: 10px 14px; border-radius: 10px; font-size: 14px; background: color-mix(in srgb, #f59e0b 16%, transparent); color: var(--ink); }
      .path-play-q { outline: none; }
      .path-play-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
      .path-play-head h2 { font-size: 18px; }
      .path-play-tag { padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; color: var(--brand); background: color-mix(in srgb, var(--brand) 14%, transparent); }
      .path-play-tag.redo { color: var(--bad); background: color-mix(in srgb, var(--bad) 14%, transparent); }
      .path-play-stem { font-size: 21px; line-height: 1.6; font-weight: 600; white-space: pre-line; overflow-wrap: anywhere; }
      .path-play-sub { margin-top: 4px !important; font-size: 15px; color: var(--muted); white-space: pre-line; }
      .path-play-blank { display: inline-block; min-width: 3em; padding: 0 6px; border-bottom: 2px solid var(--brand); text-align: center; color: var(--brand); }
      .path-play-prompt { margin-bottom: 18px; }
      .path-play-sound { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 18px; }
      .path-play-spk { min-width: 40px; min-height: 40px; padding: 0 8px; border: 0; border-radius: 10px; background: transparent; font-size: 18px; cursor: pointer; }
      .path-play-opts { display: grid; gap: 10px; }
      .path-play-opt, .path-play-tile, .path-play-cell {
        display: flex; align-items: center; gap: 10px; min-height: 48px; padding: 10px 14px; border: 1px solid var(--border); border-radius: 12px;
        background: var(--card); color: var(--ink); font: inherit; font-size: 16px; text-align: left; cursor: pointer; overflow-wrap: anywhere; touch-action: manipulation;
      }
      .path-play-num { flex: none; width: 22px; height: 22px; border: 1px solid var(--border); border-radius: 6px; font-size: 12px; line-height: 20px; text-align: center; color: var(--muted); }
      .path-play :is(.path-play-opt, .path-play-tile, .path-play-cell, .path-play-icon, .path-play-spk):focus-visible { outline: none; box-shadow: var(--ring); border-color: var(--brand); }
      @media (hover: hover) { .path-play :is(.path-play-opt, .path-play-tile, .path-play-cell, .path-play-icon):not(:disabled):hover { border-color: var(--brand); } }
      .path-play :is(.path-play-opt, .path-play-tile, .path-play-cell):disabled { cursor: default; color: var(--ink); opacity: 1; }
      .path-play .sel { border-color: var(--brand); background: color-mix(in srgb, var(--brand) 14%, transparent); }
      .path-play .ok { border-color: var(--ok); background: color-mix(in srgb, var(--ok) 15%, transparent); }
      .path-play .bad { border-color: var(--bad); background: color-mix(in srgb, var(--bad) 13%, transparent); }
      .path-play-line { display: flex; flex-wrap: wrap; gap: 8px; align-content: flex-start; min-height: 66px; margin-bottom: 14px; padding: 8px; border: 1px dashed var(--border); border-radius: 12px; }
      .path-play-line.ok, .path-play-line.bad { border-style: solid; }
      .path-play-line .hint { align-self: center; padding-left: 6px; font-size: 14px; color: var(--muted); }
      .path-play-bank { display: flex; flex-wrap: wrap; gap: 8px; }
      .path-play-tile.used { visibility: hidden; }
      .path-play-cols { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
      .path-play-cols > div { display: grid; gap: 10px; align-content: start; }
      .path-play .path-play-cell.done { opacity: .65; }
      .path-play-input { display: block; width: 100%; padding: 12px 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--card); color: var(--ink); font: inherit; font-size: 18px; line-height: 1.5; resize: vertical; }
      .path-play-input:focus { outline: none; border-color: var(--brand); box-shadow: var(--ring); }
      .path-play-input:disabled { opacity: 1; -webkit-text-fill-color: currentColor; }
      .path-play-acts { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 18px; }
      .path-play-acts .btn { min-height: 44px; }
      .path-play-note .btn, .path-play-note button { flex: none; white-space: nowrap; }
      .path-play-fb { margin-top: 18px; padding: 14px 16px; border: 1px solid; border-radius: 12px; scroll-margin: calc(var(--topbar-h, 64px) + 12px) 0 20px; }
      .path-play-fb .t { font-weight: 700; }
      .path-play-fb.ok .t { color: var(--ok); }
      .path-play-fb.bad .t { color: var(--bad); }
      .path-play-fb .en { display: flex; align-items: center; gap: 6px; font-size: 18px; font-weight: 600; white-space: pre-line; overflow-wrap: anywhere; }
      .path-play-fb p { color: var(--ink-soft); white-space: pre-line; overflow-wrap: anywhere; }
      .path-play-fb .path-play-acts { margin-top: 12px; }
      .path-play-list { margin: 14px 0 0; padding: 0; list-style: none; }
      .path-play-list li { display: flex; align-items: center; gap: 8px; min-height: 48px; padding: 4px 0; border-bottom: 1px solid var(--border-soft); overflow-wrap: anywhere; }
      .path-play-list .w { font-weight: 700; }
      .path-play-list .cn { color: var(--ink-soft); }
      .path-play-list .end { margin-left: auto; flex: none; }
      .path-play-card { padding: 16px 18px; border: 1px solid var(--border); border-radius: 12px; background: var(--card); }
      .path-play-card p + p { margin-top: 8px; }
      .path-play-center { padding: 20px 0 4px; text-align: center; }
      .path-play-stars { font-size: 44px; line-height: 1.2; letter-spacing: 6px; color: #f59e0b; }
      .path-play-stars i { font-style: normal; opacity: .25; }
      .path-play-big { font-size: 22px; font-weight: 700; }
      .path-play-muted { color: var(--muted); font-size: 14px; }
      .path-play h3 { margin-top: 20px; font-size: 15px; }
      @media (max-width: 480px) {
        .path-play-bar { gap: 8px; }
        .path-play-stem { font-size: 19px; }
        .path-play-cell { padding: 8px 10px; font-size: 15px; }
        .path-play-cell .path-play-num { display: none; }
        .path-play-acts .btn { flex: 1 1 auto; }
      }
    `;
    document.head.appendChild(style);
  }

  // ---------- 朗读 ----------
  function canSpeak() {
    return typeof NCE.canSpeak === 'function' && !!NCE.canSpeak();
  }

  // 声音列表可能晚加载，最多等 1 秒
  function waitForVoice() {
    if (canSpeak()) return Promise.resolve();
    return new Promise((resolve) => {
      const deadline = Date.now() + VOICE_WAIT_MS;
      const timer = setInterval(() => {
        if (!canSpeak() && Date.now() < deadline) return;
        clearInterval(timer);
        resolve();
      }, 100);
    });
  }

  // item: { text, audio, source }
  function liveAudio(item) {
    return (item.audio || []).filter((a) => a && a.url && !(S && S.deadAudio.has(a.url)));
  }
  function hasSound(item) {
    if (!item.text || typeof NCE.speakPlain !== 'function') return false;
    if (liveAudio(item).length || canSpeak()) return true;
    return item.source === 'auto' && NCE.hasHumanPronunc(item.text);
  }
  // 返回 'ended' | 'stopped' | 'failed'
  async function say(item, rate) {
    if (!hasSound(item)) return 'failed';
    try {
      // 两句题的 en 带换行，朗读时换成空格
      return await NCE.speakPlain(item.text.replace(/\s*\n\s*/g, ' '), {
        audio: liveAudio(item),
        source: item.source,
        rate: rate || 1,
      });
    } catch (e) {
      console.error('[path] 朗读失败', e);
      return 'failed';
    }
  }
  function stopSpeech() {
    NCE.stopAllSpeakAudio({ keepLessonPlayer: true });
  }

  function soundOf(q, text) {
    return { text, audio: q.audio, source: q.unitType === 'word' ? 'auto' : 'tts' };
  }
  const promptSound = (q) => soundOf(q, q.speak || q.en);
  const answerSound = (q) => soundOf(q, q.en);
  const isListening = (q) => q.kind === 'listen' || q.kind === 'dictation';

  // 听力题的录音和 TTS 都放不出来：这道题当场改成看题作答，题目 id 和判分不变
  function onPromptFailed(session, cur) {
    liveAudio(promptSound(cur.q)).forEach((a) => session.deadAudio.add(a.url));
    if (S !== session || session.cur !== cur || cur.result || cur.quiet) return;
    cur.quiet = true;
    noticeNoVoice(session, '这道题的声音放不出来，已改成看题作答。');
    render();
    focusQuestion();
  }

  function noticeNoVoice(session, message) {
    if (session.noticeClosed) return;
    session.notice = message;
    if (voiceNoticeShown) return;
    voiceNoticeShown = true;
    NCE.toastSpeakFail(); // 现有的安装语音说明
  }

  function readAutoread() {
    try {
      return localStorage.getItem(AUTOREAD_KEY) !== '0';
    } catch (e) {
      console.warn('[path] 读取朗读开关失败，按开启处理', e);
      return true;
    }
  }
  function saveAutoread(on) {
    try {
      localStorage.setItem(AUTOREAD_KEY, on ? '1' : '0');
    } catch (e) {
      console.warn('[path] 朗读开关没能保存，刷新后恢复默认', e);
    }
  }

  // ---------- 会话 ----------
  function newSession(mode, ref, el, ctx) {
    const root = document.createElement('div');
    root.className = 'path-play';
    // 读屏播报区：常驻在 root 旁边，整块重画时不会换掉，只改里面的文字
    const live = document.createElement('div');
    live.className = 'path-play-live';
    live.setAttribute('role', 'status');
    return {
      live,
      mode, // lesson | placement
      ref,
      ctx: ctx || {},
      el,
      root,
      view: 'loading', // loading | error | grammar | words | start | question | submitting | result | intro | placed
      data: null,
      place: null, // 定级进度，见 loadPlacement
      questions: [],
      queue: [], // 待做的题，答错的重新排到队尾
      first: new Map(), // 题目 id → 首次作答 { response, ok, override }
      cur: null, // 正在做的题，见 openQuestion
      quiet: false, // 「现在不方便听」
      autoread: readAutoread(),
      deadAudio: new Set(), // 确认加载不了的录音
      notice: '',
      noticeClosed: false,
      activeMs: 0,
      lastTick: Date.now(),
      nextLesson: null, // 预取成功的下一关，断网时用
      result: null,
      error: '',
    };
  }

  // 累计实际用时
  function tick() {
    const now = Date.now();
    S.activeMs += Math.min(now - S.lastTick, IDLE_CAP_MS);
    S.lastTick = now;
  }

  // 有没有「离开就会丢」的内容
  function hasUnsaved(session) {
    if (!session) return false;
    if (session.view === 'submitting') return true;
    if (session.view === 'result' || session.view === 'placed') return !!session.error;
    if (session.place && session.view === 'question') return session.place.rounds.length > 0 || session.place.answers.length > 0;
    return session.view === 'question' && (session.first.size > 0 || !!session.cur.result);
  }

  function mount(session, el, ctx) {
    injectStyle();
    session.el = el;
    if (ctx) session.ctx = ctx;
    el.innerHTML = '';
    el.append(session.root, session.live);
    session.root.onclick = onClick;
    session.root.oninput = onInput;
    attach();
  }

  function attach() {
    if (attached || !S) return;
    attached = true;
    S.lastTick = Date.now();
    document.addEventListener('keydown', onKeydown);
    window.addEventListener('beforeunload', onBeforeUnload);
  }
  function detach() {
    attached = false;
    document.removeEventListener('keydown', onKeydown);
    window.removeEventListener('beforeunload', onBeforeUnload);
  }

  function onBeforeUnload(e) {
    if (!hasUnsaved(S)) return;
    e.preventDefault();
    e.returnValue = ''; // 旧版浏览器靠它触发提示
  }

  // 结束会话并清空容器
  function teardown() {
    const session = S;
    stopSpeech();
    detach();
    S = null;
    overlayOpen = false;
    if (session) {
      session.root.remove();
      session.live.remove();
    }
    return session;
  }

  // 已有会话时怎么处理。返回 true 表示已接着做，不用新开
  function resumeExisting(mode, ref, el, ctx) {
    if (!S) return false;
    const same = S.mode === mode && S.ref === ref && !['result', 'placed', 'error'].includes(S.view);
    const keep = same || (hasUnsaved(S) && !window.confirm(`「${S.data.title}」还没做完，换一关会丢掉这次的作答。确定要换吗？`));
    if (!keep) {
      teardown();
      return false;
    }
    mount(S, el, same ? ctx : null);
    render();
    return true;
  }

  async function openLesson(el, ref, ctx) {
    if (resumeExisting('lesson', ref, el, ctx)) return;
    S = newSession('lesson', ref, el, ctx);
    mount(S, el, ctx);
    await loadLesson(S);
  }

  async function openPlacement(el, ctx) {
    if (resumeExisting('placement', 'placement', el, ctx)) return;
    S = newSession('placement', 'placement', el, ctx);
    mount(S, el, ctx);
    await loadPlacement(S);
  }

  async function loadLesson(session) {
    session.view = 'loading';
    render();
    let data;
    try {
      [data] = await Promise.all([NCE.api('/api/path/lesson/' + encodeURIComponent(session.ref)), waitForVoice()]);
    } catch (e) {
      if (S === session) showError(e.message);
      return;
    }
    if (S !== session) return;
    session.data = data;
    session.questions = knownQuestions(data.questions);
    if (!session.questions.length) {
      showError('这一关还没有题目');
      return;
    }
    session.queue = session.questions.slice();
    prefetchNext(session);
    const cards = (data.words || []).length + (data.phrases || []).length;
    if (data.kind === 'challenge') session.view = 'start';
    else if ((data.grammarCard || []).length) session.view = 'grammar';
    else if (cards) session.view = 'words';
    else {
      startQuestions();
      return;
    }
    render();
    focusPrimary(); // 键盘打开的关卡，焦点落在「继续」「开始」上
  }

  function knownQuestions(list) {
    return (Array.isArray(list) ? list : []).filter((q) => {
      if (q && KIND_TITLE[q.kind]) return true;
      console.warn('[path] 跳过不认识的题型', q);
      return false;
    });
  }

  function showError(message) {
    S.view = 'error';
    S.error = message;
    render();
  }

  // 预取同单元的下一关，让 Service Worker 缓存下来，断网时能接着做
  function prefetchNext(session) {
    const m = /^(.+)\.l([1-3])$/.exec(session.ref);
    if (!m) return;
    const ref = `${m[1]}.l${Number(m[2]) + 1}`;
    fetch('/api/path/lesson/' + encodeURIComponent(ref))
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d && d.ref) session.nextLesson = { type: 'lesson', ref: d.ref, title: d.title }; })
      .catch((e) => console.warn('[path] 预取下一关失败，不影响当前关', e));
  }

  // ---------- 出题 ----------
  function shuffle(list) {
    const a = list.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function startQuestions() {
    S.view = 'question';
    S.lastTick = Date.now();
    const silent = S.questions.some((q) => isListening(q) && !hasSound(promptSound(q)));
    if (silent) noticeNoVoice(S, '这台设备现在没有可用的英文朗读声音，没有录音的听力题已改成看题作答。');
    openQuestion();
  }

  // 取队首的题。必须在点击里同步执行：iOS 只允许由点击触发的朗读
  // 先清空再写入，连续两次相同的文字（「答对了」）也会播报
  function announce(text) {
    const session = S;
    session.live.textContent = '';
    setTimeout(() => { session.live.textContent = text; }, 50);
  }

  function openQuestion() {
    S.live.textContent = '';
    const q = S.queue[0];
    const redo = S.first.has(q.id);
    S.cur = {
      q,
      redo,
      quiet: isListening(q) && (S.quiet || !hasSound(promptSound(q))),
      options: redo ? shuffle(q.options || []) : q.options || [],
      tiles: redo ? shuffle(q.tiles || []) : q.tiles || [],
      picked: [], // 已选词块的下标
      text: '',
      selected: null, // 定级时先选再确认
      plays: 0,
      match: q.kind === 'match' ? newMatch(q) : null,
      result: null, // { ok, response, override }
    };
    render();
    focusQuestion();
    if (isListening(q) && !S.cur.quiet) playPrompt();
  }

  function newMatch(q) {
    const ids = q.pairs.map((_, i) => i);
    // 左右顺序不同，免得直接按行对上
    let right = shuffle(ids);
    const left = shuffle(ids);
    if (right.every((v, i) => v === left[i])) right = right.slice(1).concat(right[0]);
    return { left, right, sel: null, doneL: new Set(), doneR: new Set(), wrong: new Set(), miss: null };
  }

  const maxPlays = () => (S.data && S.data.kind === 'challenge' && S.cur.q.kind === 'dictation' ? CHALLENGE_MAX_PLAYS : Infinity);

  function playPrompt(rate) {
    const cur = S.cur;
    if (!cur.result) {
      if (cur.plays >= maxPlays()) return;
      cur.plays += 1;
      const btn = S.root.querySelector('[data-act="play"]');
      if (btn) {
        btn.textContent = playLabel(cur);
        btn.disabled = cur.plays >= maxPlays();
      }
    }
    const session = S;
    say(promptSound(cur.q), rate).then((state) => {
      if (state === 'failed') onPromptFailed(session, cur);
    });
  }
  function playLabel(cur) {
    const max = maxPlays();
    return max === Infinity ? '🔊 再听一遍' : `🔊 再听一遍（还剩 ${max - cur.plays} 次）`;
  }

  // ---------- 判分（规则同服务端，§6.2）----------
  function gradeLocal(q, response) {
    const match = window.NCEAnswerMatch.matchSentence;
    if (OPTION_KINDS.includes(q.kind)) return response === q.answer;
    if (q.kind === 'match') return !response.wrong.length;
    if (q.kind === 'dictation') return match(response, q.en);
    if (q.kind === 'type_en') return match(response, q.answers, { contractions: true });
    return match(response, q.answers);
  }

  function answer(response) {
    const cur = S.cur;
    if (cur.result) return;
    tick();
    cur.result = { ok: gradeLocal(cur.q, response), response, override: false };
    if (!cur.redo) S.first.set(cur.q.id, cur.result);
    render();
    showFeedback();
    if (S.autoread && !S.quiet && isSentence(cur.q)) say(answerSound(cur.q));
  }

  // 答完要朗读的句子题；单词、配对、理解题不读
  function isSentence(q) {
    return q.kind !== 'match' && q.kind !== 'choice' && q.unitType !== 'word' && !!q.en;
  }

  function next() {
    const cur = S.cur;
    if (!cur.result) return;
    stopSpeech();
    tick();
    S.queue.shift();
    if (!cur.result.ok) S.queue.push(cur.q);
    if (S.queue.length) openQuestion();
    else submitLesson();
  }

  // ---------- 提交 ----------
  function localScore() {
    const total = S.questions.length;
    const correct = S.questions.filter((q) => S.first.get(q.id).ok).length;
    const accuracy = Math.round((correct / total) * 100);
    const reviews = S.questions.filter((q) => q.review);
    return {
      correct,
      total,
      accuracy,
      stars: accuracy >= 90 ? 3 : accuracy >= 70 ? 2 : 1,
      review: { correct: reviews.filter((q) => S.first.get(q.id).ok).length, total: reviews.length },
      reviewWords: [],
      next: null,
    };
  }

  async function submitLesson() {
    const session = S;
    session.view = 'submitting';
    session.error = '';
    render();
    const answers = session.questions.map((q) => {
      const { response, override } = session.first.get(q.id);
      return override ? { id: q.id, response, override: true } : { id: q.id, response };
    });
    const body = { ref: session.ref, durationSec: Math.round(session.activeMs / 1000), answers };
    const local = localScore();
    let result;
    let error = '';
    try {
      const res = await NCE.outbox.post('/api/path/submit', body, { kind: 'path', label: '闯关 ' + session.data.title, silent: true });
      result = res.queued ? Object.assign(local, { queued: true, next: session.nextLesson }) : res.data;
    } catch (e) {
      console.error('[path] 提交失败', e);
      error = e.message;
      result = local;
    }
    if (S !== session) return;
    session.result = result;
    session.error = error;
    session.view = 'result';
    render();
    focusPrimary();
  }

  // ---------- 定级（§7.4）----------
  async function loadPlacement(session) {
    session.view = 'loading';
    render();
    let data;
    try {
      [data] = await Promise.all([NCE.api('/api/path/placement'), waitForVoice()]);
    } catch (e) {
      if (S === session) showError(e.message);
      return;
    }
    if (S !== session) return;
    const sections = (data.sections || []).map((s) => Object.assign({}, s, { questions: knownQuestions(s.questions) }));
    if (!sections.length || sections.some((s) => !s.questions.length)) {
      showError('定级测试还没有准备好');
      return;
    }
    session.data = Object.assign({}, data, { sections, title: '定级测试' });
    session.view = 'intro';
    render();
    focusPrimary();
  }

  function beginPlacement() {
    const { sections, startIndex } = S.data;
    // lo、hi 是还没确定的范围；at 是这一轮考的定级点
    S.place = { lo: 0, hi: sections.length - 1, at: Math.min(Math.max(startIndex || 0, 0), sections.length - 1), rounds: [], answers: [] };
    S.questions = sections.flatMap((s) => s.questions);
    S.lastTick = Date.now();
    openRound();
  }

  function openRound() {
    S.place.answers = [];
    S.queue = S.data.sections[S.place.at].questions.slice();
    if (S.place.rounds.length) openQuestion();
    else startQuestions();
  }

  // 定级中途不显示对错，答完直接下一题；response 为空串表示「不会」
  function placementAnswer(response) {
    const p = S.place;
    const { q } = S.cur;
    tick();
    stopSpeech();
    p.answers.push({ id: q.id, response, ok: response !== '' && gradeLocal(q, response) });
    S.queue.shift();
    if (S.queue.length) {
      openQuestion();
      return;
    }
    const passed = p.answers.filter((a) => a.ok).length >= PLACEMENT_PASS;
    p.rounds.push({ sectionId: S.data.sections[p.at].id, answers: p.answers.map(({ id, response: text }) => ({ id, response: text })) });
    p.answers = [];
    if (passed) p.lo = p.at + 1;
    else p.hi = p.at - 1;
    if (p.lo > p.hi) {
      submitPlacement();
      return;
    }
    p.at = Math.floor((p.lo + p.hi) / 2);
    openRound();
  }

  // 只交做完的轮次：做到一半的一轮题数不够，会被当成没通过
  async function submitPlacement() {
    const session = S;
    stopSpeech();
    session.view = 'submitting';
    session.error = '';
    render();
    const body = { durationSec: Math.round(session.activeMs / 1000), rounds: session.place.rounds };
    let result = null;
    let error = '';
    try {
      const res = await NCE.outbox.post('/api/path/placement/submit', body, { kind: 'path', label: '闯关定级', silent: true });
      result = res.queued ? { queued: true } : res.data;
    } catch (e) {
      console.error('[path] 提交定级失败', e);
      error = e.message;
    }
    if (S !== session) return;
    session.result = result;
    session.error = error;
    session.view = 'placed';
    render();
    focusPrimary();
  }

  // ---------- 画面 ----------
  const btn = (act, label, opts) => {
    const o = opts || {};
    return `<button type="button" class="btn${o.primary ? ' primary' : ''}" data-act="${act}"${o.primary ? ' data-primary' : ''}${o.disabled ? ' disabled' : ''}>${esc(label)}</button>`;
  };
  // 朗读按钮：要读的内容放在 S.sounds，按钮只带下标
  function spk(item, label) {
    if (!hasSound(item)) return '';
    S.sounds.push(item);
    return `<button type="button" class="path-play-spk" data-act="say" data-i="${S.sounds.length - 1}" aria-label="${esc(label || '朗读')}" title="朗读">🔊</button>`;
  }
  const num = (i) => `<span class="path-play-num" aria-hidden="true">${i + 1}</span>`;

  const VIEWS = {
    loading: () => '<p class="path-play-muted path-play-center" role="status">正在加载…</p>',
    error: () => `<div class="path-play-center"><p class="path-play-big">打不开</p><p>${esc(S.error)}</p></div>
      <div class="path-play-acts">${btn('retry', '重试', { primary: true })}${btn('exit', '返回')}</div>`,
    grammar: viewGrammar,
    words: viewWords,
    start: viewStart,
    question: viewQuestion,
    submitting: () => '<p class="path-play-muted path-play-center" role="status">正在保存…</p>',
    result: viewResult,
    intro: viewIntro,
    placed: viewPlaced,
  };

  function render() {
    S.sounds = [];
    S.root.innerHTML = VIEWS[S.view]();
  }

  function cardBar(title) {
    return `<div class="path-play-bar"><button type="button" class="path-play-icon" data-act="exit" aria-label="退出">✕</button><h2 style="font-size:18px">${esc(title)}</h2></div>`;
  }

  const hasGrammarOverlay = () => !!(NCE.pathStory && typeof NCE.pathStory.openGrammarOverlay === 'function');

  function viewGrammar() {
    const more = hasGrammarOverlay() ? btn('grammar', '看完整讲解') : '';
    return `${cardBar(S.data.title)}
      <p class="path-play-muted">这个单元的语法要点</p>
      <div class="path-play-card" style="margin-top:10px">${S.data.grammarCard.map((g) => `<p>${esc(g)}</p>`).join('')}</div>
      <div class="path-play-acts">${btn('words', '继续', { primary: true })}${more}${btn('begin', '跳过，直接答题')}</div>`;
  }

  // 新学的在前，复习的在后
  const newFirst = (list) => (list || []).filter((x) => x.isNew).concat((list || []).filter((x) => !x.isNew));

  function viewWords() {
    const tag = (x) => (x.isNew ? '' : '<span class="path-play-tag end">复习</span>');
    const words = newFirst(S.data.words).map((w) => `<li>${spk({ text: w.word, source: 'auto' }, '朗读 ' + w.word)}
      <span><span class="w">${esc(w.word)}</span> <span class="path-play-muted">${esc(w.pos)}</span> <span class="cn">${esc(w.cn)}</span></span>${tag(w)}</li>`);
    const phrases = newFirst(S.data.phrases).map((p) => `<li>${spk({ text: p.en, source: 'tts' }, '朗读 ' + p.en)}
      <span><span class="w">${esc(p.en)}</span> <span class="cn">${esc(p.cn)}</span></span>${tag(p)}</li>`);
    return `${cardBar(S.data.title)}
      ${words.length ? `<h3 style="margin-top:0">单词</h3><ul class="path-play-list" style="margin-top:0">${words.join('')}</ul>` : ''}
      ${phrases.length ? `<h3>短语</h3><ul class="path-play-list" style="margin-top:0">${phrases.join('')}</ul>` : ''}
      <div class="path-play-acts">${btn('begin', '开始答题', { primary: true })}</div>`;
  }

  function viewStart() {
    return `${cardBar(S.data.title)}
      <div class="path-play-card"><p>共 ${S.questions.length} 题：听写和整句翻译。</p>
      <p>听写每题最多放 ${CHALLENGE_MAX_PLAYS} 次，没有慢速。</p></div>
      <div class="path-play-acts">${btn('begin', '开始挑战', { primary: true })}</div>`;
  }

  function viewIntro() {
    const { rounds, sections } = S.data;
    const perRound = Math.max(...sections.map((s) => s.questions.length));
    return `${cardBar(S.data.title)}
      <div class="path-play-card"><p>测一测，从合适的地方开始。</p>
      <p>最多 ${rounds} 轮、${rounds * perRound} 题。题目会随你的回答变难或变简单，中途不显示对错。</p>
      <p>不确定就点「不会」，不用猜。跳过的单元随时可以回去学。</p></div>
      <div class="path-play-acts">${btn('beginPlacement', '开始测试', { primary: true })}${btn('exit', '先不测')}</div>`;
  }

  function viewPlaced() {
    const back = (primary) => btn('exit', '回到闯关地图', { primary });
    if (S.error) {
      return `<div class="path-play-note"><span>没有保存成功：${esc(S.error)}</span>${btn('resubmitPlacement', '重新提交')}</div>
        <div class="path-play-acts">${back(false)}</div>`;
    }
    const r = S.result;
    if (r.queued) {
      return `<div class="path-play-center"><p class="path-play-big">测完了</p>
        <p>现在连不上服务，作答已离线保存。联网后自动提交，再打开闯关就能看到起点。</p></div>
        <div class="path-play-acts">${back(true)}</div>`;
    }
    const start = r.section ? `从「${esc(r.section.cefr)} · ${esc(r.section.title)}」开始` : '现有的阶段你都会了';
    const go = r.section && r.current ? btn('goPlaced', '开始：' + r.current.title, { primary: true }) : '';
    return `<div class="path-play-center"><p class="path-play-muted">定级结果</p>
        <p class="path-play-big">${start}</p>
        <p>答对 ${r.correct} / ${r.total}${r.skippedUnits ? `，跳过前面 ${r.skippedUnits} 个单元` : ''}</p>
        ${r.skippedUnits ? '<p class="path-play-muted">跳过的单元随时可以回去学</p>' : ''}</div>
      <div class="path-play-acts">${go}${back(!go)}</div>`;
  }

  function placementBar() {
    const { place, cur, data } = S;
    const total = data.sections[place.at].questions.length;
    const n = total - S.queue.length;
    const pct = Math.round(((place.rounds.length + n / total) / Math.max(data.rounds || 1, place.rounds.length + 1)) * 100);
    // 至少做完一轮才有结果可用
    const long = place.rounds.length && S.activeMs > PLACEMENT_LONG_MS && !cur.result
      ? `<div class="path-play-note"><span>已经测了 8 分钟，可以用前面 ${place.rounds.length} 轮的结果结束。</span>${btn('finishPlacement', '结束测试')}</div>` : '';
    return `<div class="path-play-bar">
      <button type="button" class="path-play-icon" data-act="exit" aria-label="退出">✕</button>
      <div class="path-play-track" role="progressbar" aria-label="进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${pct}%"></span></div>
      <span class="path-play-count">第 ${place.rounds.length + 1} 轮 ${n + 1} / ${total}</span></div>${long}`;
  }

  function questionBar() {
    if (S.place) return placementBar();
    const total = S.questions.length;
    const done = S.first.size;
    const label = S.cur.redo ? `错题剩 ${S.queue.length}` : `${S.questions.indexOf(S.cur.q) + 1} / ${total}`;
    const pct = Math.round((done / total) * 100);
    return `<div class="path-play-bar">
      <button type="button" class="path-play-icon" data-act="exit" aria-label="退出">✕</button>
      <div class="path-play-track" role="progressbar" aria-label="进度" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}"><span style="width:${pct}%"></span></div>
      <span class="path-play-count">${label}</span>
      ${autoreadBtn()}</div>`;
  }
  function autoreadBtn() {
    return `<button type="button" class="path-play-icon" data-act="autoread" aria-pressed="${S.autoread}" title="答完一句后自动朗读正确的句子">答后朗读：${S.autoread ? '开' : '关'}</button>`;
  }

  function viewQuestion() {
    const cur = S.cur;
    const q = cur.q;
    let title = KIND_TITLE[q.kind];
    if (cur.quiet) title = q.kind === 'listen' ? KIND_TITLE.choose_cn : KIND_TITLE.order;
    const notice = S.notice && !S.noticeClosed
      ? `<div class="path-play-note"><span>${esc(S.notice)}</span><button type="button" class="path-play-icon" data-act="closeNotice">知道了</button></div>` : '';
    return `${questionBar()}${notice}
      <div class="path-play-q" tabindex="-1">
        <div class="path-play-head"><h2>${title}</h2>
          ${q.review ? '<span class="path-play-tag">旧句复习</span>' : ''}
          ${cur.redo ? '<span class="path-play-tag redo">错题重做</span>' : ''}
          ${q.sentences === 2 ? '<span class="path-play-tag">共两句</span>' : ''}</div>
        ${promptHtml(cur)}${bodyHtml(cur)}
      </div>
      ${cur.result ? feedbackHtml(cur) : actionsHtml(cur)}`;
  }

  function promptHtml(cur) {
    const q = cur.q;
    const wrap = (main, sub) => `<div class="path-play-prompt"><div class="path-play-stem">${main}</div>${sub ? `<p class="path-play-sub">${esc(sub)}</p>` : ''}</div>`;
    if (q.kind === 'match') return '';
    if (q.kind === 'cloze') {
      const blank = `<span class="path-play-blank">${cur.result ? esc(q.answer) : '&nbsp;'}</span>`;
      return wrap(esc(q.stem).replace(/_{2,}/g, blank), q.cn);
    }
    if (q.kind === 'choice') return wrap(esc(q.prompt));
    if (q.kind === 'choose_cn') return wrap(`${esc(q.en)} ${S.quiet ? '' : spk(promptSound(q))}`);
    if (!isListening(q)) return wrap(esc(q.cn));
    if (cur.quiet) return wrap(esc(q.kind === 'listen' ? q.en || q.speak : q.cn));
    if (cur.result) return '';
    const slow = S.data.kind === 'challenge' ? '' : btn('slow', '慢速');
    return `<div class="path-play-sound">
      <button type="button" class="btn" data-act="play"${cur.plays >= maxPlays() ? ' disabled' : ''}>${esc(playLabel(cur))}</button>${slow}${btn('quiet', '现在不方便听')}</div>`;
  }

  function bodyHtml(cur) {
    const q = cur.q;
    if (q.kind === 'match') return matchHtml(cur);
    if (OPTION_KINDS.includes(q.kind)) return optionsHtml(cur);
    if (q.kind === 'type_en' || (q.kind === 'dictation' && !cur.quiet)) return inputHtml(cur);
    return tilesHtml(cur);
  }

  function optionsHtml(cur) {
    const { result, q } = cur;
    const cls = (o) => {
      if (!result) return o === cur.selected ? ' sel' : '';
      if (o === q.answer) return ' ok';
      return o === result.response ? ' bad' : '';
    };
    return `<div class="path-play-opts">${cur.options.map((o, i) =>
      `<button type="button" class="path-play-opt${cls(o)}" data-act="option" data-i="${i}"${result ? ' disabled' : ''}>${num(i)}<span>${esc(o)}</span></button>`).join('')}</div>`;
  }

  function tilesHtml(cur) {
    const { result, picked, tiles } = cur;
    const off = result ? ' disabled' : '';
    const state = result ? (result.ok ? ' ok' : ' bad') : '';
    const line = picked.map((t, pos) => `<button type="button" class="path-play-tile" data-act="unpick" data-i="${pos}"${off}>${esc(tiles[t])}</button>`).join('');
    const hint = cur.q.kind === 'build' ? '按顺序点下面的词，有几个用不上' : '按顺序点下面的词，全部用上';
    const bank = tiles.map((t, i) => {
      const used = picked.includes(i);
      return `<button type="button" class="path-play-tile${used ? ' used' : ''}" data-act="pick" data-i="${i}"${used ? ' disabled' : off}>${i < 9 ? num(i) : ''}${esc(t)}</button>`;
    }).join('');
    return `<div class="path-play-line${state}" aria-label="你的句子">${line || `<span class="hint">${hint}</span>`}</div>
      ${result ? '' : `<div class="path-play-bank" aria-label="可选的词">${bank}</div>`}`;
  }

  function inputHtml(cur) {
    const state = cur.result ? (cur.result.ok ? ' ok' : ' bad') : '';
    const hint = cur.q.kind === 'dictation' ? '写下你听到的句子' : '写出英文，不用管大小写和标点';
    return `<textarea class="path-play-input${state}" rows="2" maxlength="${MAX_RESPONSE_LENGTH}" lang="en" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="done" placeholder="${hint}" aria-label="${hint}"${cur.result ? ' disabled' : ''}>${esc(cur.text)}</textarea>`;
  }

  function matchHtml(cur) {
    const { match: m, q, result } = cur;
    const cell = (side, idx, pos) => {
      const done = (side === 'L' ? m.doneL : m.doneR).has(idx);
      const sel = m.sel && m.sel.side === side && m.sel.idx === idx;
      const miss = m.miss && m.miss[side] === idx;
      const cls = done ? ' ok done' : sel ? ' sel' : miss ? ' bad' : '';
      const pair = q.pairs[idx];
      return `<button type="button" class="path-play-cell${cls}" data-act="cell" data-side="${side}" data-i="${idx}"${sel ? ' aria-pressed="true"' : ''}${done || result ? ' disabled' : ''}>${num(pos)}<span>${esc(side === 'L' ? pair.en : pair.cn)}</span></button>`;
    };
    return `<div class="path-play-cols">
      <div>${m.left.map((idx, i) => cell('L', idx, i)).join('')}</div>
      <div>${m.right.map((idx, i) => cell('R', idx, i)).join('')}</div></div>
      <p class="path-play-sub">${m.miss ? '这两个不是一对，再试一次' : result ? '' : '先点一个英文，再点它的中文意思'}</p>`;
  }

  // 拼句：连词成句要用上全部词块；拼出英文有多余的词，选了就能检查
  function canCheck(cur) {
    if (OPTION_KINDS.includes(cur.q.kind)) return cur.selected !== null;
    if (cur.q.kind === 'type_en' || (cur.q.kind === 'dictation' && !cur.quiet)) return !!cur.text.trim();
    if (cur.q.kind === 'build') return cur.picked.length > 0;
    return cur.picked.length === cur.tiles.length;
  }

  function actionsHtml(cur) {
    if (S.place) return `<div class="path-play-acts">${btn('check', '下一题', { primary: true, disabled: !canCheck(cur) })}${btn('unknown', '不会')}</div>`;
    if (cur.q.kind === 'match' || OPTION_KINDS.includes(cur.q.kind)) return '';
    return `<div class="path-play-acts">${btn('check', '检查', { primary: true, disabled: !canCheck(cur) })}</div>`;
  }

  function feedbackHtml(cur) {
    const { q, result } = cur;
    const parts = [];
    let title = result.ok ? '答对了' : '不对';
    if (result.override) title = '按你的判断算对';
    if (q.kind === 'match') {
      const missed = q.pairs.filter((p) => result.response.wrong.includes(p.key));
      title = result.ok ? '全部配对' : '配对完成，有配错过的，稍后再做一遍';
      missed.forEach((p) => parts.push(`<p>${esc(p.en)}：${esc(p.cn)}</p>`));
    } else if (q.en) {
      const typed = q.kind === 'type_en' && result.ok;
      parts.push(`<div class="en"><span>${typed ? '参考：' : ''}${esc(q.en)}</span>${spk(answerSound(q), '朗读正确的句子')}</div>`);
      const cn = q.cn || (q.kind === 'listen' || q.kind === 'choose_cn' ? q.answer : '');
      if (cn) parts.push(`<p>${esc(cn)}</p>`);
    } else if (!result.ok && q.answer) {
      parts.push(`<p>正确答案：${esc(q.answer)}</p>`);
    }
    if (q.explain) parts.push(`<p>${esc(q.explain)}</p>`);
    const acts = [btn('next', '继续', { primary: true })];
    if (!result.ok && q.kind === 'type_en') acts.push(btn('override', '我的意思也对'));
    if (!result.ok && hasGrammarOverlay()) acts.push(btn('grammar', '看本单元语法'));
    return `<div class="path-play-fb ${result.ok ? 'ok' : 'bad'}"><div class="t">${title}</div>${parts.join('')}
      <div class="path-play-acts">${acts.join('')}</div></div>`;
  }

  function nextLabel(n) {
    return (n.type === 'story' ? '读故事：' : '下一关：') + n.title;
  }

  function viewResult() {
    const r = S.result;
    const stars = [1, 2, 3].map((n) => (n <= r.stars ? '★' : '<i>★</i>')).join('');
    const words = (r.reviewWords || []).map((w) => `<li>${spk({ text: w.word, source: 'auto' }, '朗读 ' + w.word)}
      <span><span class="w">${esc(w.word)}</span> <span class="cn">${esc(w.cn)}</span></span></li>`).join('');
    const status = S.error
      ? `<div class="path-play-note"><span>没有保存成功：${esc(S.error)}</span>${btn('resubmit', '重新提交')}</div>`
      : r.queued ? '<div class="path-play-note"><span>已离线保存，联网后自动补传。</span></div>' : '';
    const acts = [];
    if (r.next && !S.error) acts.push(btn('go', nextLabel(r.next), { primary: true }));
    acts.push(btn('exit', '回到闯关地图', { primary: !acts.length && !S.error }));
    return `${status}<div class="path-play-center">
        <p class="path-play-muted">${esc(S.data.title)}</p>
        <div class="path-play-stars" role="img" aria-label="${r.stars} 颗星">${stars}</div>
        <p class="path-play-big">首次答对 ${r.correct} / ${r.total}（${r.accuracy}%）</p>
        ${r.review && r.review.total ? `<p class="path-play-muted">旧句复习 ${r.review.correct} / ${r.review.total}</p>` : ''}
      </div>
      ${words ? `<h3>这些词已加入单词复习</h3><ul class="path-play-list" style="margin-top:0">${words}</ul>` : ''}
      <div class="path-play-acts">${acts.join('')}</div>`;
  }

  // ---------- 焦点和滚动 ----------
  const finePointer = () => window.matchMedia('(pointer: fine)').matches;

  function focusQuestion() {
    const root = S.root;
    // 触屏上不主动聚焦输入框，免得一出题键盘就弹出来挡住题目
    const target = (finePointer() && root.querySelector('.path-play-input')) || root.querySelector('.path-play-q');
    target.focus({ preventScroll: true });
    const topbar = document.querySelector('.topbar'); // 顶栏吸顶，会盖住题目
    if (root.getBoundingClientRect().top < (topbar ? topbar.offsetHeight : 0)) root.scrollIntoView({ block: 'start' });
  }
  function focusPrimary() {
    const b = S.root.querySelector('[data-primary]');
    if (b) b.focus({ preventScroll: true });
  }
  function focusNext() {
    if (S.root.querySelector('[data-primary]:not(:disabled)') || S.view !== 'question') focusPrimary();
    else ((finePointer() && S.root.querySelector('.path-play-input')) || S.root.querySelector('.path-play-q')).focus({ preventScroll: true });
  }
  function showFeedback() {
    focusPrimary();
    const fb = S.root.querySelector('.path-play-fb');
    announce([...fb.querySelectorAll('.t, .en span, p')].map((n) => n.textContent).join('，'));
    fb.scrollIntoView({ block: 'nearest' });
  }

  // ---------- 操作 ----------
  function redrawTiles(fromKeyboard) {
    render();
    // 用 Tab 和空格操作时保住焦点；鼠标、数字键操作后焦点回到题目，回车就是「检查」
    const target = fromKeyboard && (S.root.querySelector('.path-play-bank .path-play-tile:not(:disabled)') || S.root.querySelector('[data-primary]'));
    (target || S.root.querySelector('.path-play-q')).focus({ preventScroll: true });
  }

  function pickCell(side, idx, fromKeyboard) {
    const { match: m, q } = S.cur;
    const pair = q.pairs[idx];
    m.miss = null;
    if (side === 'L') sayPair(q, pair);
    if (!m.sel || m.sel.side === side) {
      m.sel = { side, idx };
    } else {
      const l = side === 'L' ? idx : m.sel.idx;
      const r = side === 'R' ? idx : m.sel.idx;
      m.sel = null;
      // 按中文内容比：两个词的释义相同时，配哪个都算对
      if (q.pairs[l].cn === q.pairs[r].cn) {
        m.doneL.add(l);
        m.doneR.add(r);
      } else {
        m.wrong.add(q.pairs[l].key);
        m.miss = { L: l, R: r };
      }
    }
    if (m.doneL.size === q.pairs.length) {
      answer({ wrong: [...m.wrong] });
      return;
    }
    render();
    if (m.miss) announce('这两个不是一对，再试一次');
    // 重画后焦点会丢：键盘操作时留在原来那一格，已配对的格子不能聚焦就回到题目
    const cell = fromKeyboard && S.root.querySelector(`[data-side="${side}"][data-i="${idx}"]:not(:disabled)`);
    (cell || S.root.querySelector('.path-play-q')).focus({ preventScroll: true });
  }

  // 一组配对统一声音来源：全是单词且都有录音才用录音，否则都用 TTS
  function sayPair(q, pair) {
    if (S.quiet) return;
    const recorded = q.pairs.every((p) => !/\s/.test(p.en) && NCE.hasHumanPronunc(p.en));
    say({ text: pair.en, source: recorded ? 'auto' : 'tts' });
  }

  function openGrammar() {
    const session = S;
    const unitId = (session.view === 'question' && session.cur.q.unitId) || session.data.unitId;
    stopSpeech();
    overlayOpen = true;
    if (document.activeElement) document.activeElement.blur(); // 免得回车又触发浮层底下的按钮
    try {
      NCE.pathStory.openGrammarOverlay(unitId, {
        onClose() {
          overlayOpen = false;
          if (S === session) focusPrimary();
        },
      });
    } catch (e) {
      overlayOpen = false;
      console.error('[path] 打开语法失败', e);
      NCE.toast('语法讲解打不开，请稍后再试', 'bad');
    }
  }

  function exit() {
    const warning = ['result', 'placed'].includes(S.view) ? '这次的成绩还没有保存，退出后会丢掉。确定退出吗？' : '还没做完，退出后这次的作答不会保存。确定退出吗？';
    if (hasUnsaved(S) && !window.confirm(warning)) return;
    const { ctx, ref, view, result } = teardown();
    // 带上这次的结果：断网时地图要靠它把下一关设为可学（queued 为 true，next 是下一关）
    if (ctx.onExit) ctx.onExit(view === 'result' ? { ref, queued: !!result.queued, next: result.next || null } : undefined);
  }

  const ACTIONS = {
    exit,
    retry: () => (S.mode === 'placement' ? loadPlacement(S) : loadLesson(S)),
    words() {
      if ((S.data.words || []).length || (S.data.phrases || []).length) {
        S.view = 'words';
        render();
        focusPrimary();
      } else startQuestions();
    },
    begin: startQuestions,
    grammar: openGrammar,
    say: (d) => say(S.sounds[d.i]),
    play: () => playPrompt(),
    slow: () => playPrompt(SLOW_RATE),
    quiet() {
      S.quiet = true;
      S.cur.quiet = true;
      stopSpeech();
      render();
      focusQuestion();
    },
    closeNotice(d, e, el) {
      S.noticeClosed = true;
      el.closest('.path-play-note').remove(); // 页面上可能同时有别的提示条
    },
    autoread(d, e, el) {
      S.autoread = !S.autoread;
      saveAutoread(S.autoread);
      if (!S.autoread) stopSpeech();
      // 只换按钮，不整块重画，免得打断正在输入的内容
      el.setAttribute('aria-pressed', String(S.autoread));
      el.textContent = `答后朗读：${S.autoread ? '开' : '关'}`;
    },
    beginPlacement,
    unknown: () => placementAnswer(''),
    finishPlacement: submitPlacement,
    resubmitPlacement: submitPlacement,
    goPlaced() {
      const { result, ctx } = S;
      teardown();
      ctx.go({ type: 'lesson', ref: result.current.ref, title: result.current.title });
    },
    option(d) {
      if (!S.place) {
        answer(S.cur.options[d.i]);
        return;
      }
      // 定级没有反馈，点错了要能改，所以先选中，再点「下一题」
      S.cur.selected = S.cur.options[d.i];
      render();
      focusPrimary();
    },
    pick(d, e) {
      S.cur.picked.push(Number(d.i));
      redrawTiles(e.detail === 0);
    },
    unpick(d, e) {
      S.cur.picked.splice(Number(d.i), 1);
      redrawTiles(e.detail === 0);
    },
    cell: (d, e) => pickCell(d.side, Number(d.i), e.detail === 0),
    check() {
      const cur = S.cur;
      if (!canCheck(cur)) return;
      const typed = cur.q.kind === 'type_en' || (cur.q.kind === 'dictation' && !cur.quiet);
      const response = typed ? cur.text.trim() : cur.picked.map((i) => cur.tiles[i]).join(' ');
      if (S.place) placementAnswer(cur.selected !== null ? cur.selected : response);
      else answer(response);
    },
    override() {
      Object.assign(S.cur.result, { ok: true, override: true });
      render();
      showFeedback();
    },
    next,
    resubmit: submitLesson,
    go() {
      const { result, ctx } = S;
      teardown();
      ctx.go(result.next);
    },
  };

  // 用鼠标点这些按钮后画面不变，焦点要还回去，否则按回车会重复点它，而不是「检查」「继续」
  const STAY_ACTIONS = ['say', 'play', 'slow', 'autoread', 'closeNotice'];

  function onClick(e) {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled || !S) return;
    overlayOpen = false; // 能点到这里说明浮层已经不在了
    ACTIONS[el.dataset.act](el.dataset, e, el);
    if (e.detail > 0 && STAY_ACTIONS.includes(el.dataset.act)) focusNext();
  }

  function onInput(e) {
    if (!e.target.classList.contains('path-play-input') || !S.cur) return;
    S.cur.text = e.target.value;
    S.root.querySelector('[data-act="check"]').disabled = !canCheck(S.cur);
  }

  // 键盘：数字键选选项、词块、配对；Backspace 撤回词块；回车是当前的主按钮；空格重听
  function onKeydown(e) {
    if (!S || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey) return;
    if (overlayOpen || (NCE.isDictOverlayOpen && NCE.isDictOverlayOpen())) return;
    if (!S.root.getClientRects().length) return; // 标签切走了
    const t = e.target;
    if (t !== document.body && !S.root.contains(t)) return;
    const typing = /^(input|textarea)$/i.test(t.tagName);
    const onButton = !!t.closest('button');

    if (e.key === 'Enter') {
      if (e.repeat) {
        e.preventDefault(); // 按住回车不连跳
        return;
      }
      if (onButton) return; // 按钮自己会响应
      e.preventDefault(); // 检查后焦点移到「继续」，不拦的话同一次回车会接着触发它
      const primary = S.root.querySelector('[data-primary]:not(:disabled)');
      if (primary) primary.click();
      return;
    }
    if (typing || S.view !== 'question' || S.cur.result) return;
    const press = (selector) => {
      const target = S.root.querySelector(selector);
      if (!target || target.disabled) return;
      e.preventDefault();
      if (target.dataset.act === 'pick' || target.dataset.act === 'unpick') {
        // 直接改状态：用 click() 会被当成 Tab 操作而移动焦点
        ACTIONS[target.dataset.act](target.dataset, { detail: 1 });
      } else target.click();
    };
    if (/^[1-9]$/.test(e.key)) pressDigit(Number(e.key) - 1, press);
    else if (e.key === 'Backspace' && S.cur.picked.length) press(`[data-act="unpick"][data-i="${S.cur.picked.length - 1}"]`);
    else if (e.key === ' ' && !onButton) press('[data-act="play"]');
  }

  function pressDigit(i, press) {
    const { q, match: m } = S.cur;
    if (q.kind === 'match') {
      const side = m.sel && m.sel.side === 'L' ? 'R' : 'L';
      const idx = (side === 'L' ? m.left : m.right)[i];
      press(`[data-act="cell"][data-side="${side}"][data-i="${idx}"]`);
    } else if (OPTION_KINDS.includes(q.kind)) press(`[data-act="option"][data-i="${i}"]`);
    else press(`[data-act="pick"][data-i="${i}"]`);
  }

  function stop() {
    if (!S) return;
    // 全局监听要留到 teardown()：切走标签后刷新、关页面仍要拦截，切回来快捷键仍可用
    stopSpeech();
  }

  NCE.pathPlayer = {
    openLesson,
    openPlacement,
    stop,
    isActive: () => !!S && S.root.isConnected,
    hasUnsaved: () => hasUnsaved(S),
  };
})();
