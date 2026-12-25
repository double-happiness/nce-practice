'use strict';

// 数据备份 导出/导入 —— 自注册功能模块
(function () {
  const NCE = window.NCE;
  if (!NCE || !NCE.registerFeature) return;

  // ---------- 注入样式（类名前缀 bk-）----------
  const style = document.createElement('style');
  style.textContent = `
    .bk-wrap { max-width: 640px; margin: 0 auto; }
    .bk-intro { color: #475569; font-size: 14px; line-height: 1.7; margin-bottom: 18px; }
    .bk-card { border: 1px solid #e2e8f0; border-radius: 14px; padding: 20px 22px; background: #fbfcff;
      box-shadow: 0 2px 8px rgba(0,0,0,.04); margin-bottom: 18px; }
    .bk-card h3 { margin: 0 0 14px; font-size: 15px; color: #111; }
    .bk-stats { list-style: none; padding: 0; margin: 0; display: grid;
      grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; }
    .bk-stats li { border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 14px; background: #fff; }
    .bk-stats .bk-num { font-size: 22px; font-weight: 700; color: #2563eb; }
    .bk-stats .bk-lbl { font-size: 13px; color: #64748b; margin-top: 2px; }
    .bk-stats li.bk-off .bk-num { color: #cbd5e1; }
    .bk-actions { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
    .bk-btn { padding: 10px 18px; border: 1px solid #2563eb; background: #2563eb; color: #fff;
      border-radius: 8px; cursor: pointer; font-size: 14px; }
    .bk-btn:hover { background: #1d4ed8; }
    .bk-btn.ghost { background: #fff; color: #2563eb; }
    .bk-btn.ghost:hover { background: #eff6ff; }
    .bk-hint { font-size: 12px; color: #94a3b8; margin-top: 10px; line-height: 1.6; }
    .bk-msg { font-size: 14px; margin-top: 12px; min-height: 20px; }
    .bk-msg.ok { color: #16a34a; }
    .bk-msg.warn { color: #b45309; }
    .bk-msg.bad { color: #dc2626; }
    .bk-msg ul { margin: 6px 0 0; padding-left: 20px; color: #475569; font-size: 13px; line-height: 1.7; }
    .bk-msg .bk-note { margin-top: 6px; color: #475569; font-size: 13px; line-height: 1.7; }
    .bk-msg .bk-btn { margin-top: 10px; }
    .bk-loading { color: #94a3b8; padding: 12px 0; }
    /* scroll-margin-top：自动滚到预览时，标题不被吸顶栏挡住（窄屏顶栏约 131px 高） */
    .bk-preview { margin-top: 16px; border-top: 1px solid #e2e8f0; padding-top: 14px; color: #334155; scroll-margin-top: 136px; }
    .bk-preview h4 { margin: 0 0 4px; font-size: 15px; color: #111; }
    .bk-from { font-size: 13px; color: #64748b; line-height: 1.7; overflow-wrap: anywhere; }
    .bk-warn { margin-top: 10px; padding: 10px 12px; border: 1px solid #fcd34d; border-radius: 10px;
      background: #fffbeb; color: #92400e; font-size: 14px; line-height: 1.7; overflow-wrap: anywhere; }
    .bk-rows { margin: 12px 0 0; font-size: 14px; line-height: 1.6; }
    .bk-rows > div { display: flex; gap: 12px; padding: 7px 0; border-bottom: 1px solid #eef2f7; }
    .bk-rows dt { flex: 0 0 6.5em; color: #475569; }
    .bk-rows dd { flex: 1; min-width: 0; margin: 0; color: #15803d; font-weight: 600; }
    .bk-rows .bk-same dd { color: #64748b; font-weight: 400; }
    .bk-rows .bk-skip dd { color: #b45309; font-weight: 400; overflow-wrap: anywhere; }
    .bk-notes { margin: 12px 0 14px; padding-left: 20px; color: #64748b; font-size: 13px; line-height: 1.7; }
    .bk-btn:disabled { opacity: .5; cursor: default; }
    .bk-cover { margin-top: 14px; padding-top: 12px; border-top: 1px dashed #e2e8f0; font-size: 13px; color: #64748b; line-height: 1.7; }
    .bk-link { border: 0; background: none; padding: 6px 0; color: #b91c1c; text-decoration: underline; cursor: pointer; font-size: 13px; }
  `;
  document.head.appendChild(style);

  const esc = NCE.escapeHtml;

  // 拼下载文件名里的日期 YYYYMMDD
  function dateStamp() {
    const d = new Date();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}${m}${day}`;
  }

  // ---------- 数据概览 ----------
  async function renderInfo(box) {
    box.innerHTML = '<div class="bk-loading">加载中…</div>';
    let info;
    try {
      info = await NCE.api('/api/backup/info');
    } catch (e) {
      box.innerHTML = '<div class="bk-msg bad">无法读取数据概览。</div>';
      return;
    }
    const cell = (obj, count, label) => {
      const off = !obj || !obj.exists;
      const num = off ? '—' : count;
      return `<li class="${off ? 'bk-off' : ''}"><div class="bk-num">${esc(String(num))}</div>` +
        `<div class="bk-lbl">${esc(label)}</div></li>`;
    };
    box.innerHTML =
      '<ul class="bk-stats">' +
      cell(info.progress, info.progress && info.progress.attempts, '练习记录数') +
      cell(info.vocab, info.vocab && info.vocab.stars, '收藏词数') +
      cell(info.words, info.words && info.words.states, '单词掌握数') +
      cell(info.srs, info.srs && info.srs.items, '错题复习数') +
      cell(info.plan, info.plan && info.plan.exists ? '已设置' : '—', '学习计划') +
      cell(info.transforms, info.transforms && info.transforms.attempts, '句型转换步数') +
      cell(info['listen-vocab'], info['listen-vocab'] && info['listen-vocab'].tests, '听力词汇量测次') +
      cell(info['read-vocab'], info['read-vocab'] && info['read-vocab'].tests, '阅读词汇量测次') +
      cell(info['global-vocab'], info['global-vocab'] && info['global-vocab'].tests, '总词汇量测次') +
      cell(info.dialogues, info.dialogues && info.dialogues.attempts, '情景对话练习轮次') +
      cell(info.exams, info.exams && info.exams.count, '测验次数') +
      cell(info.path, info.path && info.path.runs, '闯关记录数') +
      '</ul>';
  }

  // ---------- 导出 ----------
  async function doExport(msg) {
    msg.className = 'bk-msg';
    msg.textContent = '正在导出…';
    try {
      const res = await fetch('/api/backup/export');
      if (!res.ok) throw new Error('导出请求失败');
      const payload = await res.json();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `nce-backup-${dateStamp()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      msg.className = 'bk-msg ok';
      msg.textContent = '✓ 备份已下载。';
    } catch (e) {
      msg.className = 'bk-msg bad';
      msg.textContent = '✗ 导出失败：' + (e.message || e);
    }
  }

  // ---------- 导入 ----------
  // 备份里的键 → 界面名称（键见 routes/backup.js 的 KEYS）；没列到的键原样显示
  const KEY_LABELS = {
    progress: '练习记录',
    srs: '错题复习',
    vocab: '收藏词',
    plan: '学习计划',
    words: '单词掌握',
    transforms: '句型转换',
    ui: '界面状态',
    activity: '学习打卡',
    'listen-vocab': '听力词汇量',
    'read-vocab': '阅读词汇量',
    'global-vocab': '总词汇量',
    dialogues: '情景对话',
    ielts: '雅思备考',
    exams: '测验成绩',
    path: '闯关',
  };
  const keyLabel = (k) => (KEY_LABELS[k] ? `${KEY_LABELS[k]}（${k}）` : String(k));
  const keyList = (keys) => (keys && keys.length ? keys.map(keyLabel).join('、') : '无');

  // 结构校验没通过、被整键跳过的部分：「收藏词（vocab）：vocab.stars[2] 应为对象」
  function skippedItems(r) {
    const reasons = r.skippedReasons || {};
    return (r.skipped || []).map((k) => `${keyLabel(k)}：${reasons[k] || '未通过结构校验'}`);
  }

  // 写到一半失败后怎么回到导入前：两边导入前都会自动做快照。网页版失败那次的快照目录带 -unfinished 后缀，
  // 重试不会挤掉它（lib/snapshot.js）；App 的快照由原生做，没有这个标记，重试后要挑时间最早的那份
  function rollbackHint() {
    return window.__NCE_APP__
      ? '想回到导入前的状态：在 App 信息页恢复导入前自动做的快照（pre-import）；重试过几次的话，选第一次失败时的那份。'
      : '想回到导入前的状态：在 data/backups/ 里找到名字以 -unfinished 结尾的目录（这次导入前自动做的快照），' +
        '把里面当前档案的文件拷回 data/profiles/<档案 id>/。';
  }

  // 在 msg 里显示一行结论，可选：明细列表、补充说明、刷新按钮。
  // 一律用 textContent：跳过原因里带有备份文件里的键名，不能当 HTML 插入
  function showResult(msg, cls, title, opts) {
    const o = opts || {};
    msg.className = 'bk-msg' + (cls ? ' ' + cls : '');
    msg.textContent = title;
    if (o.items && o.items.length) {
      const ul = document.createElement('ul');
      for (const text of o.items) {
        const li = document.createElement('li');
        li.textContent = text;
        ul.appendChild(li);
      }
      msg.appendChild(ul);
    }
    for (const note of o.notes || []) {
      const div = document.createElement('div');
      div.className = 'bk-note';
      div.textContent = note;
      msg.appendChild(div);
    }
    if (o.reloadButton) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bk-btn ghost';
      btn.textContent = '刷新页面';
      btn.onclick = () => location.reload();
      msg.appendChild(btn);
    }
  }

  // 发导入、预览请求。不走 NCE.api：它在非 2xx 时只留下 error 文案，而写入中途失败的 500 响应里
  // restored / failed / notWritten / skipped 都要拿来提示用户
  async function postBackup(url, obj) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(obj),
      });
    } catch (e) {
      throw new Error('网络请求失败，请确认服务是否在运行（' + (e.message || e) + '）');
    }
    let body = null;
    try {
      body = await res.json();
    } catch (e) {
      console.warn('[backup] 导入响应不是 JSON，按状态码报错', e);
    }
    return { status: res.status, ok: res.ok, body: body || {} };
  }

  // 200：可能有部分键因结构不对被跳过（routes/backup.js 文件头的导入语义）
  function showImportDone(msg, r) {
    const merging = r.mode === 'merge';
    const restored = r.restored || [];
    const skipped = skippedItems(r);
    if (!skipped.length) {
      const done = merging ? '✓ 合并完成' : `✓ 已恢复：${keyList(restored)}`;
      showResult(msg, 'ok', `${done}。页面即将自动刷新以加载最新数据…`);
      // 页面内存中的学习状态（NCEStore 缓存等）已是旧值，刷新一次全部对齐
      setTimeout(() => location.reload(), 1500);
      return;
    }
    // 有跳过的部分时不自动刷新，免得用户还没看完原因页面就刷掉了
    const [verb, partly] = merging ? ['合并', '已合并'] : ['导入', '已恢复'];
    const title = restored.length
      ? `⚠ 部分${verb}：${partly} ${keyList(restored)}；以下 ${skipped.length} 项未通过结构校验、没有${verb}，这几项的现有数据保持不变：`
      : `⚠ 没有${verb}任何数据：以下 ${skipped.length} 项未通过结构校验，现有数据保持不变：`;
    showResult(msg, 'warn', title, {
      items: skipped,
      notes: restored.length ? [`${partly}的部分刷新页面后才会显示。`] : [],
      reloadButton: restored.length > 0,
    });
  }

  // 500：写到一半失败。单个文件是原子写的，失败的键和之后的键都还是导入前的数据
  function showImportBroken(msg, r) {
    const merging = r.mode === 'merge';
    const restored = r.restored || [];
    const items = [
      `${merging ? '已经合并好' : '已覆盖为备份里的数据'}：${keyList(restored)}`,
      `没有写入、仍是${merging ? '合并' : '导入'}前的数据：${keyList([r.failed].concat(r.notWritten || []))}`,
    ];
    for (const s of skippedItems(r)) items.push(`未通过结构校验、已跳过：${s}`);
    const notes = [];
    if (merging) notes.push('排除问题后（比如清理磁盘空间），用同一份备份再合并一次就能补齐，已经合并好的部分不会重复。');
    if (r.error) notes.push('出错信息：' + r.error);
    notes.push(rollbackHint());
    const what = merging ? '当前档案只合并了一部分' : '当前档案只恢复了一部分';
    showResult(msg, 'bad', `✗ ${merging ? '合并' : '导入'}写到一半失败：写入「${keyLabel(r.failed)}」时出错，${what}。`, {
      items,
      notes,
      reloadButton: restored.length > 0,
    });
  }

  // ---------- 合并预览 ----------
  // 模块在预览里的名字，和每一项统计的 [名称, 量词]（统计项见 lib/backup-merge.js 各模块的 parts）。
  // 几个模块共用一个名字时合成一行；没列到的不显示明细，只写「有更新」
  const PREVIEW_ROWS = [
    ['刷题', { progress: { attempts: ['', '条'] } }],
    ['测验', { exams: { exams: ['', '次'] } }],
    ['闯关', { path: { runs: ['', '条'], placements: ['定级', '次'] } }],
    ['错题复习', { srs: { items: ['', '道'] } }],
    ['生词', { vocab: { stars: ['', '个'] } }],
    ['背单词', { words: { states: ['', '个'] } }],
    ['句型转换', { transforms: { attempts: ['', '条'] } }],
    ['情景对话', { dialogues: { attempts: ['', '句'], completed: ['完成记录', '组'] } }],
    ['词汇量测试', {
      'listen-vocab': { tests: ['听力', '次'] },
      'read-vocab': { tests: ['阅读', '次'] },
      'global-vocab': { tests: ['总词汇', '次'] },
    }],
    ['雅思备考', {
      ielts: {
        writings: ['写作', '篇'],
        speakings: ['口语', '次'],
        listenings: ['听力', '次'],
        readings: ['阅读', '次'],
        mocks: ['模考', '套'],
        externalTests: ['剑雅成绩', '条'],
        vocabChecks: ['词汇诊断', '次'],
        knowledge: ['基础知识', '篇'],
        manualDone: ['任务打勾', '个'],
      },
    }],
    ['课程进度', {
      ui: { viewed: ['已学', '课'], mastered: ['已掌握', '课'], checkins: ['打卡', '课'], dictation: ['听写成绩', ''] },
    }],
    ['每日练习量', { activity: { log: ['', '条'] } }],
    ['学习计划', { plan: {} }],
  ];

  // 一行的说明文字；没有变化时返回 ''
  function rowText(mods, names) {
    const added = [];
    const updated = [];
    const extra = [];
    let changed = false;
    for (const m of mods) {
      changed = changed || m.changed;
      for (const p of m.parts) {
        if (p.name === 'settings') {
          if (p.updated) extra.push('用备份里的设置');
          continue;
        }
        const [noun, unit] = (names[m.key] || {})[p.name] || ['', '条'];
        const amount = (n) => (unit ? `${noun ? noun + ' ' : ''}${n} ${unit}` : noun);
        if (p.added) added.push(amount(p.added));
        if (p.updated) updated.push(amount(p.updated));
        if (p.closed) extra.push('两边各有一套没做完的模考，只能留一套：保留做得多的，另一套记为放弃，做完的部分还在');
        if (p.trimmed) extra.push(`超出最多保留的条数，最早的 ${p.trimmed} 条不再保留`);
      }
      if ((m.kept || []).includes('settings')) extra.push('两边的设置不同，保留这台设备的');
    }
    const text = [];
    if (added.length) text.push(`新增 ${added.join('、')}`);
    if (updated.length) text.push(`更新 ${updated.join('、')}`);
    return text.concat(extra).join('；') || (changed ? '有更新' : '');
  }

  const node = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const profileName = (p) => `「${p.emoji ? p.emoji + ' ' : ''}${p.name}」`;

  function previewRows(r) {
    const dl = node('dl', 'bk-rows');
    const row = (label, text, cls) => {
      const div = node('div', cls);
      div.appendChild(node('dt', '', label));
      div.appendChild(node('dd', '', text));
      dl.appendChild(div);
    };
    for (const [label, names] of PREVIEW_ROWS) {
      const mods = r.modules.filter((m) => Object.prototype.hasOwnProperty.call(names, m.key));
      if (!mods.length) continue; // 备份里没有这个模块
      const text = rowText(mods, names);
      row(label, text || '没有变化', mods.some((m) => m.changed) ? '' : 'bk-same');
    }
    for (const k of r.skipped || []) {
      row(KEY_LABELS[k] || k, `数据有问题，不合并（${(r.skippedReasons || {})[k] || '未通过结构校验'}）`, 'bk-skip');
    }
    return dl;
  }

  /**
   * 显示合并预览。actions：{ merge(), overwrite(), cancel() }。
   * 备份文件里的文字（档案名、跳过原因里的键名）一律用 textContent 显示。
   */
  function showPreview(box, r, actions) {
    const { current, backup } = r.profile;
    const otherPerson = backup && backup.name !== current.name;
    const changed = r.modules.some((m) => m.changed);
    const damaged = (r.skipped || []).length > 0;
    box.textContent = '';
    box.hidden = false;
    box.appendChild(node('h4', '', changed ? '合并后会有这些变化' : damaged ? '没有可以合并的内容' : '不用合并'));
    const when = r.exportedAt ? `备份导出于 ${new Date(r.exportedAt).toLocaleString('zh-CN')}` : '选中的备份';
    box.appendChild(node('div', 'bk-from', `${when}${backup ? `，来自档案${profileName(backup)}` : ''}；合并到当前档案${profileName(current)}。`));
    if (otherPerson) {
      box.appendChild(node('div', 'bk-warn',
        `档案名字不一样：备份是${profileName(backup)}的，现在用的是${profileName(current)}。` +
        '如果不是同一个人的记录，先不要合并，在页面顶部切换到对应的档案再来。'));
    } else if (!backup) {
      box.appendChild(node('div', 'bk-from', `这份备份没有写明来自哪个档案，请确认它是${profileName(current)}的。`));
    }
    box.appendChild(previewRows(r));

    const notes = node('ul', 'bk-notes');
    const tips = changed
      ? [
          '两边的记录会合在一起，不会丢掉这台设备上的记录；同一份备份合并几次都不会重复。',
          '在这台设备上取消过的收藏、「已掌握」和打勾，或者清空过的进度，如果备份里还有，会重新出现。',
          '合并前会自动备份这台设备现在的数据。想让两台设备一样：合并后在这台导出，再到另一台合并一次。',
        ]
      : [damaged ? '标着「数据有问题」的部分不能合并，备份里其余的记录这台设备上都有了。' : '备份里的记录这台设备上都有了。'];
    tips.forEach((t) => notes.appendChild(node('li', '', t)));
    box.appendChild(notes);

    const button = (parent, cls, text, act, fn) => {
      const b = node('button', cls, text);
      b.type = 'button';
      b.dataset.a = act;
      b.onclick = fn;
      parent.appendChild(b);
    };
    const main = node('div', 'bk-actions');
    if (changed) button(main, 'bk-btn', '合并', 'merge', () => actions.merge(otherPerson ? { current, backup } : null));
    button(main, 'bk-btn ghost', changed ? '取消' : '关闭', 'cancel', actions.cancel);
    box.appendChild(main);
    const cover = node('div', 'bk-cover', '也可以不合并，把这台设备上的记录整个换成备份里的（这台设备上新学的会丢掉）：');
    cover.appendChild(document.createElement('br'));
    button(cover, 'bk-link', '用备份覆盖', 'overwrite', actions.overwrite);
    box.appendChild(cover);
    box.scrollIntoView({ block: 'nearest' });
  }

  // ---------- 选文件 → 预览 → 合并或覆盖 ----------
  function readText(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('读取失败'));
      reader.readAsText(file);
    });
  }

  // 读文件并确认是本系统的备份；不合格时显示原因、返回 null
  async function loadBackup(file, msg) {
    let text;
    try {
      text = await readText(file);
    } catch (e) {
      console.warn('[backup] 读取文件失败', e);
      showResult(msg, 'bad', '✗ 读取文件失败。');
      return null;
    }
    let obj;
    try {
      obj = JSON.parse(text);
    } catch (e) {
      showResult(msg, 'bad', '✗ 文件不是有效的 JSON，无法解析。');
      return null;
    }
    if (!obj || obj.app !== 'nce' || !obj.data) {
      showResult(msg, 'bad', '✗ 这不是本系统的备份文件（缺少 app:"nce"）。');
      return null;
    }
    return obj;
  }

  async function submitImport(backup, msg, infoBox) {
    const merging = backup.mode === 'merge';
    const failed = `✗ ${merging ? '合并' : '导入'}失败：`;
    showResult(msg, '', merging ? '正在合并…' : '正在导入…');
    let result;
    try {
      result = await postBackup('/api/backup/import', backup);
    } catch (e) {
      showResult(msg, 'bad', failed + (e.message || e));
      return;
    }
    const r = result.body;
    if (result.ok && r.ok) {
      showImportDone(msg, r);
      renderInfo(infoBox);
    } else if (r.failed) {
      showImportBroken(msg, r);
      renderInfo(infoBox); // 已写入的部分概览会变
    } else {
      // 400（格式不对）、导入前快照没做成的 503 等：现有数据没动
      showResult(msg, 'bad', failed + (r.error || `请求失败（${result.status}）`));
    }
  }

  let pickSeq = 0; // 预览还没返回又选了另一个文件时，只显示后一个
  async function doImport(input, msg, infoBox, previewBox) {
    const file = input.files && input.files[0];
    input.value = ''; // 允许重复选同一文件
    if (!file) return;
    const seq = ++pickSeq;
    const closePreview = () => {
      previewBox.hidden = true;
      previewBox.textContent = '';
    };
    closePreview();
    showResult(msg, '', '正在对比备份和这台设备上的记录…');
    const obj = await loadBackup(file, msg);
    if (!obj || seq !== pickSeq) return;
    // 只带需要的字段，文件里多出来的（比如同名的 mode）不会影响导入方式
    const { app, version, exportedAt, profile, data } = obj;
    const backup = { app, version, exportedAt, profile, data };
    let result;
    try {
      result = await postBackup('/api/backup/merge-preview', backup);
    } catch (e) {
      if (seq === pickSeq) showResult(msg, 'bad', '✗ 无法预览：' + (e.message || e));
      return;
    }
    if (seq !== pickSeq) return;
    if (!result.ok || !result.body.ok) {
      const why = result.status === 404
        ? '学习库服务还是旧版本，不支持合并。请重启服务、刷新页面后再试'
        : result.body.error || `请求失败（${result.status}）`;
      showResult(msg, 'bad', `✗ 无法预览：${why}。现有数据没有改动。`);
      return;
    }
    showResult(msg, '', '');
    showPreview(previewBox, result.body, {
      cancel: closePreview,
      merge(mismatch) {
        if (mismatch && !window.confirm(
          `备份来自档案${profileName(mismatch.backup)}，当前档案是${profileName(mismatch.current)}。\n` +
          '确定是同一个人的记录，要合并到当前档案吗？'
        )) return;
        closePreview();
        submitImport({ ...backup, mode: 'merge' }, msg, infoBox);
      },
      overwrite() {
        const { current, backup: from } = result.body.profile;
        const mismatch = from && from.name !== current.name
          ? `备份来自档案${profileName(from)}，会覆盖掉当前档案${profileName(current)}的数据。\n`
          : '';
        if (!window.confirm(`${mismatch}导入会覆盖当前对应数据，确定继续？`)) return;
        closePreview();
        submitImport(backup, msg, infoBox);
      },
    });
  }

  // ---------- 入口 ----------
  function onShow(panel) {
    panel.innerHTML =
      '<div class="bk-wrap">' +
      '<div class="bk-sync-mount"></div>' +
      '<div class="bk-intro">把练习记录、收藏词、单词掌握、错题复习、学习计划、测验成绩一次性导出为 JSON 文件保存；' +
      '换设备或重装后再导入即可恢复。两台设备上都学过，也可以用它把两边的记录合在一起。</div>' +
      '<div class="bk-card"><h3>📊 当前数据概览</h3><div class="bk-info"></div></div>' +
      '<div class="bk-card"><h3>💾 备份与恢复</h3>' +
      '<div class="bk-actions">' +
      '<button class="bk-btn" data-a="export">导出备份</button>' +
      '<button class="bk-btn ghost" data-a="import">导入备份</button>' +
      '<input type="file" class="bk-file" accept="application/json,.json" hidden>' +
      '</div>' +
      '<div class="bk-hint">导出：下载一个 nce-backup-日期.json 文件。<br>' +
      '导入：选择之前导出的文件，先看会有哪些变化，再决定合并还是覆盖。</div>' +
      '<div class="bk-msg" role="status"></div>' +
      '<div class="bk-preview" hidden></div>' +
      '</div>' +
      '</div>';

    const infoBox = panel.querySelector('.bk-info');
    const msg = panel.querySelector('.bk-msg');
    const fileInput = panel.querySelector('.bk-file');
    const previewBox = panel.querySelector('.bk-preview');

    panel.querySelector('[data-a="export"]').onclick = () => doExport(msg);
    panel.querySelector('[data-a="import"]').onclick = () => fileInput.click();
    fileInput.onchange = () => doImport(fileInput, msg, infoBox, previewBox);

    renderInfo(infoBox);
    // 「两台设备同步」卡片由 js/feat-sync.js 渲染
    if (NCE.mountSyncCard) NCE.mountSyncCard(panel.querySelector('.bk-sync-mount'));
  }

  NCE.registerFeature({ id: 'backup', label: '数据备份', icon: '💾', onShow });
})();
