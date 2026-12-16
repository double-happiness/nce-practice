'use strict';

// 情景对话练习 —— 按场景分类，角色扮演式输入练习，自动挂载到 /api
const express = require('express');
const data = require('../lib/data');
const profile = require('../lib/profile');
const { readJSON, writeJSONAtomic } = require('../lib/store');
const { collectTurnAnswers, isDialogueTurnCorrect } = require('../lib/dialogue-grade');
const { CATEGORIES, buildGroupTree } = require('../lib/dialogue-meta');
const { publicDialogue, publicSummary, buildMeta, isLearnerTurn } = require('../lib/dialogue-public');
const activity = require('../lib/activity');
const dlgSrs = require('../lib/dialogue-srs');
const dedupe = require('../lib/client-dedupe');

const router = express.Router();

const DEFAULT = { attempts: [], completed: {} };

function load() {
  const obj = readJSON(profile.file('dialogues.json'), null);
  if (!obj || !Array.isArray(obj.attempts) || typeof obj.completed !== 'object') {
    return JSON.parse(JSON.stringify(DEFAULT));
  }
  return obj;
}

function save(obj) {
  writeJSONAtomic(profile.file('dialogues.json'), obj);
}

function allDialogues() {
  return data.getDialogues();
}

// 离线补传（public/js/offline-outbox.js）会带上作答发生时的 clientTs：记录按真实练习时间落账。
// 只接受「2020 年以后、不晚于服务器时间 5 分钟」的值，其余（缺失、乱填、时钟偏差过大）用服务器时间。
const MIN_CLIENT_TS = Date.UTC(2020, 0, 1);
const MAX_CLIENT_SKEW_MS = 5 * 60 * 1000;
function recordTime(body) {
  const now = Date.now();
  const ts = Number(body && body.clientTs);
  if (!Number.isFinite(ts) || ts < MIN_CLIENT_TS || ts > now + MAX_CLIENT_SKEW_MS) return now;
  return Math.min(Math.round(ts), now);
}

// GET /dialogue/meta —— 场景分类与对话数量
router.get('/dialogue/meta', (req, res) => {
  res.json(buildMeta(allDialogues(), CATEGORIES, buildGroupTree));
});

// GET /dialogue/list?category= —— 对话目录（不含答案）
router.get('/dialogue/list', (req, res) => {
  let list = allDialogues().slice();
  const { category } = req.query;
  if (category) list = list.filter((d) => d.category === category);
  res.json({ count: list.length, dialogues: list.map((d) => publicSummary(d, allDialogues())) });
});

// GET /dialogue/stats —— 累计练习统计
// 必须注册在 /dialogue/:id 之前：Express 按注册顺序匹配，放在后面会被 :id 截走（stats 当成对话 id → 404）
router.get('/dialogue/stats', (req, res) => {
  const db = load();
  const attempts = db.attempts || [];
  const total = attempts.length;
  const correct = attempts.filter((a) => a.correct).length;
  const completed = Object.keys(db.completed || {}).length;
  res.json({
    total,
    correct,
    accuracy: total ? Math.round((correct / total) * 100) : 0,
    completed,
    completedMap: db.completed || {},
  });
});

// GET /dialogue/:id —— 单条对话（学习者台词隐藏英文）
router.get('/dialogue/:id', (req, res) => {
  const d = data.getDLGMAP().get(req.params.id);
  if (!d) return res.status(404).json({ error: '对话不存在' });
  res.json(publicDialogue(d, allDialogues()));
});

// POST /dialogue/grade  body { id, turn, response, clientId?, clientTs? }
// 服务端按原文判分并记 attempts / activity。离线补传的作答同样走这里（服务端重判，结果与在线一致），
// 带 clientId 的重放只记一次。错句进 SRS 由前端拿 srsKey 调 /srs/add（离线时前端把它也排进补传队列）。
router.post('/dialogue/grade', (req, res) => {
  const { id, turn, response, clientId } = req.body || {};
  const d = data.getDLGMAP().get(id);
  if (!d) return res.status(404).json({ error: '对话不存在' });
  const idx = Number(turn);
  if (!Number.isInteger(idx) || idx < 0 || idx >= d.turns.length) {
    return res.status(400).json({ error: 'turn 越界' });
  }
  const t = d.turns[idx];
  if (!isLearnerTurn(t)) {
    return res.status(400).json({ error: '该轮次不需要练习' });
  }
  const correct = isDialogueTurnCorrect(t, response);
  const answers = collectTurnAnswers(t);
  const result = {
    correct,
    answer: answers.length === 1 ? answers[0] : answers,
    cn: t.cn,
    srsKey: correct ? null : dlgSrs.dialogueKey(id, idx),
  };
  if (dedupe.seen(clientId)) return res.json({ ...result, duplicate: true });

  const ts = recordTime(req.body);
  const db = load();
  db.attempts.push({ id, turn: idx, correct, ts });
  save(db);
  activity.logBatch([{ ts, correct, source: 'dialogue' }]);
  dedupe.remember(clientId);

  res.json(result);
});

// POST /dialogue/complete  body { id, correct, total, clientId?, clientTs? }
// 带 clientId 的离线补传只记一次；补传的完成时间早于已有记录时只累加次数、更新最佳，不覆盖「最近一次」
router.post('/dialogue/complete', (req, res) => {
  const { id, correct, total, clientId } = req.body || {};
  if (!id) return res.status(400).json({ error: '缺少 id' });
  const db = load();
  if (dedupe.seen(clientId)) return res.json({ ...(db.completed[id] || {}), duplicate: true });
  const prev = db.completed[id] || { count: 0, best: 0 };
  const score = total > 0 ? Math.round((correct / total) * 100) : 0;
  const ts = recordTime(req.body);
  const isLatest = !prev.ts || ts >= prev.ts;
  db.completed[id] = {
    count: prev.count + 1,
    best: Math.max(prev.best, score),
    last: isLatest ? score : prev.last,
    ts: isLatest ? ts : prev.ts,
  };
  save(db);
  dedupe.remember(clientId);
  res.json(db.completed[id]);
});

module.exports = router;
