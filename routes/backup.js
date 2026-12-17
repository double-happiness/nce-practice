'use strict';

// 数据备份 导出/导入 —— 自动挂载到 /api
//
// 导入语义（POST /backup/import）：
// - 覆盖式，只作用于当前档案；只处理 KEYS 里、且备份 data 里确实有的键，没有的键不动现有文件。
// - 逐键校验结构（规则见 FIELD_RULES）。不合格的键整键跳过、保留现有文件，其余合格的键照常导入；
//   响应仍是 200：{ ok: true, restored: [已导入的键], skipped: [跳过的键], skippedReasons: { 键: 原因 } }。
//   与「data 是数组 / 没有可识别的键时 restored 为空、照样 200」一致：部分导入，跳过的键单独列出。
// - 合格但缺了必需字段的键（如来自还没刷过题的档案的 progress: {}）补空默认值后写入，保持覆盖语义。
// - 先把所有键校验完，再统一写；校验阶段不动任何文件。写入中途失败（磁盘满、权限等）就停下，返回 500：
//   { ok: false, error, restored: [已覆盖的键], failed: 失败的键, notWritten: [之后没写的键], skipped, skippedReasons }，
//   方便用户用快照回退（网页版 data/backups/pre-import-*，App 里在 App 信息页；导入前都会自动做一份）。
//   多文件之间不做事务，和其他写接口一致。
// - 整体不是 { app: 'nce', data: 对象 } 时 400。
//
// 合并导入（同一接口，请求体带 mode: 'merge'）：
// - 结构校验、逐键写入、写到一半失败的报错都和覆盖相同；合并规则见 lib/backup-merge.js。
// - 当前档案里结构已经坏掉的键同样跳过，不拿坏数据去合；没有变化的键不写文件，全都没变化时也不做快照。
// - 响应 { ok: true, mode: 'merge', restored: [写入的键], modules: [各模块新增、更新多少], skipped, skippedReasons }。
//   写到一半失败可以直接再合并一次：已经合并过的部分重复合并不会变。
// - 不带 mode（或 mode: 'overwrite'）是覆盖；别的值一律 400，拼错时不会误覆盖。
//
// 导入前快照（网页版）：server.js 通过 res.locals.takeSnapshot 交进来，确定有键要写时才做；
// 做不成时合并返回 503 并取消，覆盖照常继续。App 里没有它，由原生在分发请求之前做。
//
// 合并预览（POST /backup/merge-preview）：只计算不写入。单独一个路径而不是导入接口的参数，因为：
// - 页面文件更新了、服务还没重启时，旧服务会忽略不认识的参数、直接覆盖导入；换成新路径只会得到 404；
// - App 对导入接口的每次请求都会先做快照，预览不该占用快照份数。
const express = require('express');
const path = require('path');
const data = require('../lib/data');
const { readJSON, writeJSONAtomic } = require('../lib/store');
const { mergeModule } = require('../lib/backup-merge');

const router = express.Router();

// 需要备份的运行时文件（按档案隔离，都在 data/profiles/<id>/ 下，可能不存在）
// 注：课文原文(lesson-texts.json)是各档案共享的教材内容、随项目提交带走，不纳入按档案备份；
// client-ids.json 只是离线补传的去重缓存、不是学习数据，故意不备份。
// exams（阶段测验历次成绩）2026-12 补入，备份格式 version 仍为 1：旧备份没有这个键，导入时不会动 exams.json；
// 新备份导入到旧代码时多出的键会被跳过（导入只遍历 KEYS）。
const KEYS = ['progress', 'srs', 'vocab', 'plan', 'words', 'transforms', 'ui', 'activity', 'listen-vocab', 'read-vocab', 'global-vocab', 'dialogues', 'ielts', 'exams'];
const profile = require('../lib/profile');
const fileOf = (key) => profile.file(`${key}.json`); // 备份/恢复只作用于当前档案

// 读取全部备份文件，缺失的用 {} 兜底
function readAll() {
  const out = {};
  for (const k of KEYS) out[k] = readJSON(fileOf(k), {});
  return out;
}

// 拼出 nce-backup-YYYYMMDD.json 里的日期串
function dateStamp() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

// 数一个结构里的条目数：对象数键，数组数长度，否则 0
function countEntries(v) {
  if (Array.isArray(v)) return v.length;
  if (v && typeof v === 'object') return Object.keys(v).length;
  return 0;
}

// ---- 导入前的结构校验 ----
// 每个备份键都应是普通对象（{attempts}/{stars}/{items}…）；再按下表检查各模块读取时直接依赖的字段。
// 不合格的整键跳过、保留现有文件：否则写回后 load() 拿到的不是预期结构，
// /grade、/progress、/stats、/plan 等会集体 TypeError → 500，只能手动 reset 才能恢复。
//
// 字段规则：
//   kind     'array' | 'object'（普通对象，不含数组和 null）
//   each     数组的每一项 / 对象的每个值要满足的条件（读取方直接 a.correct、pq.seen++、db.items[id].dueAt，
//            遇到 null 或基本类型会 TypeError）；不写则不查内容
//   required 读取方不兜底这个字段（缺了会抛错，或把整份数据当成空的、下次保存时覆盖掉），
//            缺失时补空默认值再写入。典型来源是导出时档案里还没有这个文件，readAll 用 {} 兜底。
// 未列出的字段原样保留（向前兼容）；表里没有的键（plan、ui）只要求是普通对象：
// routes/plan.js、routes/badges.js 只按需取个别标量并自带兜底，ui 的值由前端解读。
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const OBJECT_ITEM = { test: isPlainObject, desc: '对象' };
// routes/exam.js、routes/stats.js 按 ts 排序历次成绩
const EXAM_ITEM = { test: (x) => isPlainObject(x) && Number.isFinite(x.ts), desc: '带数值 ts 的对象' };
const arrayOfObjects = (extra) => ({ kind: 'array', each: OBJECT_ITEM, ...extra });
const mapOfObjects = (extra) => ({ kind: 'object', each: OBJECT_ITEM, ...extra });
const VOCAB_TEST_RULES = { tests: arrayOfObjects() }; // lib/vocabtest.js、routes/vocaboverview.js 读 t.book / t.ts

const FIELD_RULES = {
  // lib/progress.js 不兜底；routes/core.js 直接 p.attempts.push / .filter(a => a.correct)、
  // p.perQuestion[id].seen++、Object.values(p.perQuestion).filter(x => x.correct)、Object.keys(p.wrong)
  progress: {
    attempts: arrayOfObjects({ required: true }),
    wrong: { kind: 'object', required: true },
    perQuestion: mapOfObjects({ required: true }),
  },
  // routes/srs.js 读 db.items[id].dueAt；lib/ielts-srs.js 在 items 不是对象时抛错
  srs: { items: mapOfObjects({ required: true }) },
  // routes/vocab.js 对每项 normKey(s.word)
  vocab: { stars: arrayOfObjects() },
  // routes/words.js 缺 states 时连 extras 一起丢弃；ensureState 后直接 s.level++；lib/wordlookup.js 读 meta.word
  words: { states: mapOfObjects({ required: true }), extras: mapOfObjects() },
  // routes/transform.js 缺任一字段就整份当空；/stats/training 读 a.kind；perStep 的值 ps.seen++
  transforms: { attempts: arrayOfObjects({ required: true }), perStep: mapOfObjects({ required: true }) },
  // lib/activity.js 的 log 每项是 { ts, correct, source }
  activity: { log: arrayOfObjects() },
  'listen-vocab': VOCAB_TEST_RULES,
  'read-vocab': VOCAB_TEST_RULES,
  'global-vocab': VOCAB_TEST_RULES,
  // routes/dialogue.js 缺任一字段就整份当空；completed 为 null 时 db.completed[id] 抛错；/stats/training 读 a.id / a.correct
  dialogues: { attempts: arrayOfObjects({ required: true }), completed: mapOfObjects({ required: true }) },
  // lib/ielts.js loadUser 与各 sanitize* 会逐条过滤记录，这里只拦顶层类型不对的情况
  ielts: {
    profile: { kind: 'object' },
    writings: { kind: 'array' },
    speakings: { kind: 'array' },
    vocabChecks: { kind: 'array' },
    listenings: { kind: 'array' },
    readings: { kind: 'array' },
    mocks: { kind: 'array' },
    externalTests: { kind: 'array' },
    manualDone: { kind: 'object' },
    knowledge: { kind: 'object' },
  },
  // routes/exam.js、routes/stats.js 对 exams 做 slice().sort((a, b) => b.ts - a.ts)。
  // 没有 exams 字段的 {}（导出时档案里还没测过）照常写回，按覆盖语义清空历次成绩（读取方自带兜底）。
  exams: { exams: { kind: 'array', each: EXAM_ITEM } },
};

// 报错里带上出问题的下标或键名；键名来自用户文件，截短后再拼进提示
function itemLabel(isArray, k) {
  return isArray ? `[${k}]` : `[${JSON.stringify(String(k).slice(0, 40))}]`;
}

// 校验一个备份键：合格时返回 { value }（缺失的必需字段已补默认值），否则返回 { error: 原因 }
function checkKey(key, v) {
  if (!isPlainObject(v)) {
    const actual = v === null ? 'null' : Array.isArray(v) ? '数组' : typeof v;
    return { error: `${key} 应为对象，实际是 ${actual}` };
  }
  const value = { ...v };
  const rules = FIELD_RULES[key] || {};
  for (const [field, rule] of Object.entries(rules)) {
    const isArray = rule.kind === 'array';
    if (!Object.prototype.hasOwnProperty.call(v, field)) {
      if (rule.required) value[field] = isArray ? [] : {};
      continue;
    }
    const fv = v[field];
    if (isArray ? !Array.isArray(fv) : !isPlainObject(fv)) {
      return { error: `${key}.${field} 应为${isArray ? '数组' : '对象'}` };
    }
    if (!rule.each) continue;
    const entries = isArray ? fv.entries() : Object.entries(fv);
    for (const [k, item] of entries) {
      if (!rule.each.test(item)) return { error: `${key}.${field}${itemLabel(isArray, k)} 应为${rule.each.desc}` };
    }
  }
  return { value };
}

// 当前档案的名字和图标。写进备份只用来在合并前核对是不是同一个人的，旧代码会忽略这个字段
function currentProfile() {
  const { current, profiles } = profile.list();
  const p = profiles.find((x) => x.id === current);
  return { name: String(p.name || ''), emoji: String(p.emoji || '') };
}

// 备份里的档案信息；旧备份没有，来源又是用户文件，不合格就当没有
function backupProfile(body) {
  const p = body.profile;
  if (!isPlainObject(p) || typeof p.name !== 'string' || !p.name.trim()) return null;
  return { name: p.name.trim().slice(0, 20), emoji: typeof p.emoji === 'string' ? p.emoji.slice(0, 16) : '' };
}

// GET /backup/export —— 把 KEYS 对应的文件打包为可下载 JSON
router.get('/backup/export', (req, res) => {
  const payload = {
    app: 'nce',
    version: 1,
    exportedAt: new Date().toISOString(),
    profile: currentProfile(),
    data: readAll(),
  };
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="nce-backup-${dateStamp()}.json"`);
  res.send(JSON.stringify(payload, null, 2));
});

const isBackup = (body) => body.app === 'nce' && !!body.data && typeof body.data === 'object';
const BAD_BACKUP = { ok: false, error: '备份文件格式不正确（缺少 app:"nce" 或 data 对象）' };

// 校验备份里的每个键，合格的放进 valid: [{ key, value }]，不合格的记下原因
function checkBackup(data) {
  const valid = [];
  const skipped = [];
  const skippedReasons = {};
  for (const k of KEYS) {
    if (!Object.prototype.hasOwnProperty.call(data, k)) continue;
    const checked = checkKey(k, data[k]);
    if (checked.error) {
      skipped.push(k);
      skippedReasons[k] = checked.error;
      continue;
    }
    valid.push({ key: k, value: checked.value });
  }
  return { valid, skipped, skippedReasons };
}

// 把校验过的备份和当前档案逐键合并，不写文件。
// 返回 { toWrite: [{ key, value }]（只含有变化的键）, modules（统计）, skipped, skippedReasons }
function planMerge(data) {
  const { valid, skipped, skippedReasons } = checkBackup(data);
  const toWrite = [];
  const modules = [];
  const skip = (key, reason) => {
    skipped.push(key);
    skippedReasons[key] = reason;
  };
  for (const { key, value: incoming } of valid) {
    const current = checkKey(key, readJSON(fileOf(key), {}));
    if (current.error) {
      skip(key, `当前档案里的这部分数据已经损坏（${current.error}），不能合并`);
      continue;
    }
    try {
      const { value, ...stats } = mergeModule(key, current.value, incoming);
      modules.push(stats);
      if (stats.changed) toWrite.push({ key, value });
    } catch (e) {
      console.error(`[backup] 合并 ${key} 失败：${e.stack || e.message}`);
      skip(key, `合并时出错（${e.message}），这部分没有改动`);
    }
  }
  return { toWrite, modules, skipped, skippedReasons };
}

// POST /backup/merge-preview —— 合并后每个模块会新增、更新多少条；只计算，不写任何文件
router.post('/backup/merge-preview', (req, res) => {
  const body = req.body || {};
  if (!isBackup(body)) return res.status(400).json(BAD_BACKUP);
  const { modules, skipped, skippedReasons } = planMerge(body.data);
  const exportedAt = typeof body.exportedAt === 'string' && Number.isFinite(Date.parse(body.exportedAt)) ? body.exportedAt : null;
  res.json({ ok: true, modules, skipped, skippedReasons, profile: { current: currentProfile(), backup: backupProfile(body) }, exportedAt });
});

// POST /backup/import —— 逐键校验，合格的键写回对应文件；mode: 'merge' 时先和当前数据合并（语义见文件头）
router.post('/backup/import', (req, res) => {
  const body = req.body || {};
  if (!isBackup(body)) return res.status(400).json(BAD_BACKUP);
  const { mode = 'overwrite' } = body;
  if (mode !== 'overwrite' && mode !== 'merge') {
    return res.status(400).json({ ok: false, error: 'mode 只能是 merge（合并）或 overwrite（覆盖，缺省）' });
  }
  const merging = mode === 'merge';
  // 第一步：所有键都校验（合并）完，再动任何文件
  const plan = merging ? planMerge(body.data) : checkBackup(body.data);
  const { skipped, skippedReasons } = plan;
  const toWrite = merging ? plan.toWrite : plan.valid;
  const extra = merging ? { mode, modules: plan.modules } : {};

  let finishSnapshot = () => {};
  if (toWrite.length && res.locals.takeSnapshot) {
    try {
      finishSnapshot = res.locals.takeSnapshot();
    } catch (e) {
      console.error(`[backup] 导入前快照失败：${e.message}`);
      if (merging) {
        return res.status(503).json({ ok: false, error: `合并前的自动备份没做成（${e.code || e.message}），为保护现有数据已取消合并` });
      }
      // 覆盖导入一直不依赖快照，快照失败不拦
    }
  }

  // 第二步：统一写入。单个文件是原子的，多个文件之间不是；中途失败就停下，
  // 告诉用户哪些键已经写入、哪个键失败、哪些还没写，方便用快照回退到导入前
  const restored = [];
  for (let i = 0; i < toWrite.length; i++) {
    const { key, value } = toWrite[i];
    try {
      writeJSONAtomic(fileOf(key), value);
    } catch (e) {
      console.error(`[backup] 导入写入 ${key} 失败：${e.message}`);
      finishSnapshot(false);
      const notWritten = toWrite.slice(i + 1).map((x) => x.key);
      return res.status(500).json({
        ok: false,
        error:
          `导入写入「${key}」时失败（${e.code || e.message}）。` +
          `${merging ? '已合并' : '已覆盖'}：${restored.join('、') || '无'}；未写入：${[key, ...notWritten].join('、')}。` +
          (merging ? '可以再合并一次，已经合并的部分不会重复。' : '当前档案可能只恢复了一部分，可用导入前的快照回退。'),
        restored,
        failed: key,
        notWritten,
        skipped,
        skippedReasons,
        ...extra,
      });
    }
    restored.push(key);
  }
  finishSnapshot(true);
  res.json({ ok: true, restored, skipped, skippedReasons, ...extra });
});

// GET /backup/info —— 各文件概览，供前端展示
router.get('/backup/info', (req, res) => {
  const NONE = Symbol('none');
  const read = (k) => readJSON(fileOf(k), NONE);

  const build = (k, fn) => {
    const v = read(k);
    if (v === NONE) return { exists: false };
    return fn(v);
  };

  res.json({
    progress: build('progress', (v) => ({ exists: true, attempts: countEntries(v.attempts) })),
    vocab: build('vocab', (v) => ({ exists: true, stars: countEntries(v.stars) })),
    words: build('words', (v) => ({ exists: true, states: countEntries(v.states) })),
    srs: build('srs', (v) => ({ exists: true, items: countEntries(v.items) })),
    plan: build('plan', () => ({ exists: true })),
    transforms: build('transforms', (v) => ({ exists: true, attempts: countEntries(v.attempts) })),
    ui: build('ui', (v) => ({ exists: true, keys: countEntries(v) })),
    'listen-vocab': build('listen-vocab', (v) => ({ exists: true, tests: countEntries(v.tests) })),
    'read-vocab': build('read-vocab', (v) => ({ exists: true, tests: countEntries(v.tests) })),
    'global-vocab': build('global-vocab', (v) => ({ exists: true, tests: countEntries(v.tests) })),
    dialogues: build('dialogues', (v) => ({
      exists: true,
      attempts: countEntries(v.attempts),
      completed: countEntries(v.completed),
    })),
    ielts: build('ielts', (v) => ({
      exists: true,
      active: !!(v && v.profile && v.profile.active),
      writings: countEntries(v && v.writings),
      speakings: countEntries(v && v.speakings),
    })),
    exams: build('exams', (v) => ({ exists: true, count: countEntries(v && v.exams) })),
  });
});

module.exports = router;
