'use strict';

// 数据备份 导出/导入 —— 自动挂载到 /api
//
// 导入语义（POST /backup/import）：
// - 覆盖式，只作用于当前档案；只处理 KEYS 里、且备份 data 里确实有的键，没有的键不动现有文件。
// - 逐键校验结构（规则见 lib/backup-check.js）。不合格的键整键跳过、保留现有文件，其余合格的键照常导入；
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
const { KEYS, isPlainObject, checkKey, checkBackup } = require('../lib/backup-check');
const { mergeModule } = require('../lib/backup-merge');

const router = express.Router();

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
    path: build('path', (v) => ({ exists: true, runs: countEntries(v && v.runs), placements: countEntries(v && v.placements) })),
  });
});

module.exports = router;
