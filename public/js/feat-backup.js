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
  };
  const keyLabel = (k) => (KEY_LABELS[k] ? `${KEY_LABELS[k]}（${k}）` : String(k));
  const keyList = (keys) => (keys && keys.length ? keys.map(keyLabel).join('、') : '无');

  // 结构校验没通过、被整键跳过的部分：「收藏词（vocab）：vocab.stars[2] 应为对象」
  function skippedItems(r) {
    const reasons = r.skippedReasons || {};
    return (r.skipped || []).map((k) => `${keyLabel(k)}：${reasons[k] || '未通过结构校验'}`);
  }

  // 导入写坏了怎么回到导入前：App 里导入前会自动做 pre-import 快照；网页版只有每日快照（lib/snapshot.js）
  function rollbackHint() {
    return window.__NCE_APP__
      ? '想回到导入前的状态：在 App 信息页恢复导入前自动做的快照（pre-import）。'
      : '想回到导入前的状态：用 data/backups/ 下的每日快照，把对应日期目录里当前档案的文件拷回 data/profiles/<档案 id>/' +
        '（每日快照每天只做一次，之后的记录不在里面）。';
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

  // 发导入请求。不走 NCE.api：它在非 2xx 时只留下 error 文案，而写入中途失败的 500 响应里
  // restored / failed / notWritten / skipped 都要拿来提示用户
  async function postImport(obj) {
    let res;
    try {
      res = await fetch('/api/backup/import', {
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
    const restored = r.restored || [];
    const skipped = skippedItems(r);
    if (!skipped.length) {
      showResult(msg, 'ok', `✓ 已恢复：${keyList(restored)}。页面即将自动刷新以加载最新数据…`);
      // 页面内存中的学习状态（NCEStore 缓存等）已是旧值，刷新一次全部对齐
      setTimeout(() => location.reload(), 1500);
      return;
    }
    // 有跳过的部分时不自动刷新，免得用户还没看完原因页面就刷掉了
    const title = restored.length
      ? `⚠ 部分导入：已恢复 ${keyList(restored)}；以下 ${skipped.length} 项未通过结构校验、没有导入，这几项的现有数据保持不变：`
      : `⚠ 没有导入任何数据：以下 ${skipped.length} 项未通过结构校验，现有数据保持不变：`;
    showResult(msg, 'warn', title, {
      items: skipped,
      notes: restored.length ? ['已恢复的部分刷新页面后才会显示。'] : [],
      reloadButton: restored.length > 0,
    });
  }

  // 500：写到一半失败。单个文件是原子写的，失败的键和之后的键都还是导入前的数据
  function showImportBroken(msg, r) {
    const restored = r.restored || [];
    const items = [
      `已覆盖为备份里的数据：${keyList(restored)}`,
      `没有写入、仍是导入前的数据：${keyList([r.failed].concat(r.notWritten || []))}`,
    ];
    for (const s of skippedItems(r)) items.push(`未通过结构校验、已跳过：${s}`);
    const notes = [];
    if (r.error) notes.push('出错信息：' + r.error);
    notes.push(rollbackHint());
    showResult(msg, 'bad', `✗ 导入写到一半失败：写入「${keyLabel(r.failed)}」时出错，当前档案只恢复了一部分。`, {
      items,
      notes,
      reloadButton: restored.length > 0,
    });
  }

  function doImport(input, msg, infoBox) {
    const file = input.files && input.files[0];
    input.value = ''; // 允许重复选同一文件
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      let obj;
      try {
        obj = JSON.parse(reader.result);
      } catch (e) {
        msg.className = 'bk-msg bad';
        msg.textContent = '✗ 文件不是有效的 JSON，无法解析。';
        return;
      }
      if (!obj || obj.app !== 'nce' || !obj.data) {
        msg.className = 'bk-msg bad';
        msg.textContent = '✗ 这不是本系统的备份文件（缺少 app:"nce"）。';
        return;
      }
      if (!window.confirm('导入会覆盖当前对应数据，确定继续？')) return;
      msg.className = 'bk-msg';
      msg.textContent = '正在导入…';
      let result;
      try {
        result = await postImport(obj);
      } catch (e) {
        showResult(msg, 'bad', '✗ 导入失败：' + (e.message || e));
        return;
      }
      const r = result.body;
      if (result.ok && r.ok) {
        showImportDone(msg, r);
        renderInfo(infoBox);
      } else if (r.failed) {
        showImportBroken(msg, r);
        renderInfo(infoBox); // 已覆盖的部分概览会变
      } else {
        // 400（格式不对）、App 里导入前快照没做成的 503 等：现有数据没动
        showResult(msg, 'bad', '✗ 导入失败：' + (r.error || `请求失败（${result.status}）`));
      }
    };
    reader.onerror = () => {
      msg.className = 'bk-msg bad';
      msg.textContent = '✗ 读取文件失败。';
    };
    reader.readAsText(file);
  }

  // ---------- 入口 ----------
  function onShow(panel) {
    panel.innerHTML =
      '<div class="bk-wrap">' +
      '<div class="bk-intro">把练习记录、收藏词、单词掌握、错题复习、学习计划、测验成绩一次性导出为 JSON 文件保存；' +
      '换设备或重装后再导入即可恢复。</div>' +
      '<div class="bk-card"><h3>📊 当前数据概览</h3><div class="bk-info"></div></div>' +
      '<div class="bk-card"><h3>💾 备份与恢复</h3>' +
      '<div class="bk-actions">' +
      '<button class="bk-btn" data-a="export">导出备份</button>' +
      '<button class="bk-btn ghost" data-a="import">导入备份</button>' +
      '<input type="file" class="bk-file" accept="application/json,.json" hidden>' +
      '</div>' +
      '<div class="bk-hint">导出：下载一个 nce-backup-日期.json 文件。<br>' +
      '导入：选择之前导出的文件，会覆盖当前对应数据。</div>' +
      '<div class="bk-msg"></div>' +
      '</div>' +
      '</div>';

    const infoBox = panel.querySelector('.bk-info');
    const msg = panel.querySelector('.bk-msg');
    const fileInput = panel.querySelector('.bk-file');

    panel.querySelector('[data-a="export"]').onclick = () => doExport(msg);
    panel.querySelector('[data-a="import"]').onclick = () => fileInput.click();
    fileInput.onchange = () => doImport(fileInput, msg, infoBox);

    renderInfo(infoBox);
  }

  NCE.registerFeature({ id: 'backup', label: '数据备份', icon: '💾', onShow });
})();
