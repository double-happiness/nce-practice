'use strict';

// 情景对话练习 —— 按场景分类，角色扮演式输入练习，自动挂载到 /api
const express = require('express');
const data = require('../lib/data');
const profile = require('../lib/profile');
const { readJSON, writeJSONAtomic } = require('../lib/store');
const { collectTurnAnswers, isDialogueTurnCorrect } = require('../lib/dialogue-grade');
const { CATEGORIES, buildGroupTree } = require('../lib/dialogue-meta');
const { publicDialogue, dialogueScript, publicSummary, buildMeta, isLearnerTurn } = require('../lib/dialogue-public');
const activity = require('../lib/activity');
const dlgSrs = require('../lib/dialogue-srs');
const dedupe = require('../lib/client-dedupe');
const { recordTime } = require('../lib/client-ts');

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

// 作答文本上限：现有学习者台词（含 aliases）最长 129 字符，语音识别多带几句也远到不了 1000。
// 判分要对作答做多轮正则归一化，不限长时一个几 MB 的请求就能长时间占住事件循环。
const MAX_RESPONSE_LEN = 1000;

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

// GET /dialogue/:id/script —— 完整台本（含学习者台词英文），只在用户点「朗读整段」时请求。
// 只读、不记录；注册在 /dialogue/:id 之前（:id 不跨 / 匹配，本不冲突，放前面是和 stats 同样的保险）
router.get('/dialogue/:id/script', (req, res) => {
  const d = data.getDLGMAP().get(req.params.id);
  if (!d) return res.status(404).json({ error: '对话不存在' });
  res.json(dialogueScript(d));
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
  const { id, turn, response, clientId, clientTs } = req.body || {};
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
  // 缺省 / null 按空作答判错（「跳过」）；其他非字符串一律拒收，否则 String() 后可绕过长度限制
  if (response != null && typeof response !== 'string') {
    return res.status(400).json({ error: 'response 必须是字符串' });
  }
  if (response && response.length > MAX_RESPONSE_LEN) {
    return res.status(400).json({ error: `作答过长（最多 ${MAX_RESPONSE_LEN} 字符）` });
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

  const ts = recordTime(clientTs);
  const db = load();
  db.attempts.push({ id, turn: idx, correct, ts });
  save(db);
  // attempts 已落盘：后面两步写失败只打日志，返回 500 会让 outbox 重放出重复的 attempts
  dedupe.rememberSafe(clientId, 'dialogue-grade');
  try {
    activity.logBatch([{ ts, correct, source: 'dialogue' }]);
  } catch (e) {
    console.error(`[dialogue] 学习活动记录失败: ${e.message}`);
  }

  res.json(result);
});

// 完成记录的计分校验。前端每轮只给判过分的学习者台词计数（离线包缺判分键、correct 为 null 的不计），
// 所以正常数据一定满足 0 ≤ correct ≤ total ≤ 练习轮数；total 为 0（整轮都没判出分）也是合法的完成记录。
// 离线补传的旧记录同样走这里：400 会让 outbox 丢弃该条，所以只拦明显不可能的数据。
function completeTallyError(d, correct, total) {
  if (!Number.isInteger(correct) || correct < 0) return 'correct 必须是非负整数';
  if (!Number.isInteger(total) || total < 0) return 'total 必须是非负整数';
  if (correct > total) return 'correct 不能大于 total';
  const practiceCount = d.turns.filter(isLearnerTurn).length;
  if (total > practiceCount) return `total 不能超过该对话的练习轮数（${practiceCount}）`;
  return null;
}

// POST /dialogue/complete  body { id, correct, total, clientId?, clientTs? }
// 带 clientId 的离线补传只记一次；补传的完成时间早于已有记录时只累加次数、更新最佳，不覆盖「最近一次」
router.post('/dialogue/complete', (req, res) => {
  const { id, correct, total, clientId, clientTs } = req.body || {};
  if (!id) return res.status(400).json({ error: '缺少 id' });
  const d = typeof id === 'string' ? data.getDLGMAP().get(id) : null;
  if (!d) return res.status(404).json({ error: '对话不存在' });
  const tallyError = completeTallyError(d, correct, total);
  if (tallyError) return res.status(400).json({ error: tallyError });
  const db = load();
  if (dedupe.seen(clientId)) return res.json({ ...(db.completed[id] || {}), duplicate: true });
  const prev = db.completed[id] || { count: 0, best: 0 };
  const score = total > 0 ? Math.round((correct / total) * 100) : 0;
  const ts = recordTime(clientTs);
  const isLatest = !prev.ts || ts >= prev.ts;
  db.completed[id] = {
    count: prev.count + 1,
    best: Math.max(prev.best, score),
    last: isLatest ? score : prev.last,
    ts: isLatest ? ts : prev.ts,
  };
  save(db);
  dedupe.rememberSafe(clientId, 'dialogue-complete'); // 完成记录已落盘，去重表写失败不返回 500
  res.json(db.completed[id]);
});

module.exports = router;
