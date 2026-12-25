'use strict';
// 学习计划 / 打卡 / 连续天数 / 趋势 功能模块（后端路由）
const express = require('express');
const progress = require('../lib/progress');
const profile = require('../lib/profile');
const activity = require('../lib/activity');
const learningPath = require('../lib/learning-path-progress');
const { readJSON, writeJSONAtomic } = require('../lib/store');

const router = express.Router();

const DEFAULT_GOAL = 10;
const DAY = 86400000;

const SOURCE_LABEL = {
  quiz: '刷题/测验',
  transform: '句型转换',
  words: '背单词',
  vocab: '词汇量测试',
  dictation: '听写',
  dialogue: '情景对话',
  lesson: '课文学习打卡',
  comprehension: '理解训练',
  'ielts-writing': '雅思写作',
  'ielts-speaking': '雅思口语',
  'ielts-reading': '雅思阅读',
  'ielts-listening': '雅思听力',
  'ielts-knowledge': '雅思基础',
  'ielts-mock': '雅思模考',
  'ielts-vocab': '雅思词汇诊断',
  path: '闯关',
};

// 听·说·读·写·记 五技能每日闭环。每个技能绑定已被记录的活动来源，做了即自动完成；tab 用于前端「去做 →」深链。
// 各技能的每日目标数量由「水平预设」决定（见 LEVELS），描述里不写死数字。
const SKILL_PLAN = [
  { key: 'listen', icon: '🎧', label: '听', desc: '听写本课（放音→打出句子）', sources: ['dictation', 'ielts-listening'], unit: '次', tab: 'dictation' },
  { key: 'speak', icon: '💬', label: '说', desc: '情景对话角色扮演（开口/朗读跟读）', sources: ['dialogue', 'ielts-speaking'], unit: '组', tab: 'dialogue' },
  { key: 'read', icon: '📖', label: '读', desc: '学新课精读 + 练本课题', sources: ['quiz', 'ielts-reading', 'ielts-knowledge'], unit: '题', tab: 'learn' },
  { key: 'write', icon: '✍️', label: '写', desc: '句型转换（中译英 + 改写）', sources: ['transform', 'ielts-writing'], unit: '组', tab: 'transform' },
  { key: 'memo', icon: '🔤', label: '记', desc: '背单词 + 到期错题复习', sources: ['words', 'vocab'], unit: '词', tab: 'words' },
];

// 水平预设：一键切换一套每日目标（存在 plan.json 的 level 字段）；ielts 为雅思备考强度（设计 D8）
const LEVELS = {
  starter: { label: '初级', note: '零基础 · 45–60min', book: 'NCE1', targets: { listen: 1, speak: 1, read: 5, write: 1, memo: 10 } },
  medium: { label: '中级', note: 'NCE2 · 约 60min', book: 'NCE2', targets: { listen: 1, speak: 2, read: 8, write: 2, memo: 15 } },
  sprint: { label: '冲刺', note: '强化 · 90min+', book: '强化', targets: { listen: 2, speak: 2, read: 12, write: 3, memo: 20 } },
  ielts: { label: '雅思', note: 'A2→7.0 · 3h+/天', book: 'IELTS', targets: { listen: 3, speak: 4, read: 20, write: 3, memo: 40 } },
};
const DEFAULT_LEVEL = 'starter';
const levelList = () => Object.keys(LEVELS).map((k) => ({ key: k, label: LEVELS[k].label, note: LEVELS[k].note, book: LEVELS[k].book }));

function buildSkills(todayBy, levelKey) {
  const targets = (LEVELS[levelKey] || LEVELS[DEFAULT_LEVEL]).targets;
  return SKILL_PLAN.map((s) => {
    const target = targets[s.key] || 1;
    const done = s.sources.reduce((n, src) => n + (todayBy[src] || 0), 0);
    return {
      key: s.key, icon: s.icon, label: s.label, desc: s.desc, tab: s.tab, unit: s.unit,
      target, done, met: done >= target,
    };
  });
}

// plan.json 同时存 goal（每日总练习量）与 level（水平预设）；读写都做合并，避免互相覆盖。
function loadPlan() {
  const obj = readJSON(profile.file('plan.json'), {}) || {};
  const g = Number(obj.goal);
  const goal = Number.isFinite(g) && g > 0 ? Math.round(g) : DEFAULT_GOAL;
  const level = LEVELS[obj.level] ? obj.level : DEFAULT_LEVEL;
  return { goal, level };
}

function savePlan(patch) {
  const cur = readJSON(profile.file('plan.json'), {}) || {};
  writeJSONAtomic(profile.file('plan.json'), { ...cur, ...patch });
}

function dateKey(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function startOfDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function groupByDate(attempts) {
  const map = new Map();
  for (const a of attempts) {
    if (!a || typeof a.ts !== 'number') continue;
    const key = dateKey(a.ts);
    const e = map.get(key) || { count: 0, correct: 0 };
    e.count++;
    if (a.correct) e.correct++;
    map.set(key, e);
  }
  return map;
}

function computeStreak(byDate, now) {
  const today = startOfDay(now);
  let cursor;
  if (byDate.has(dateKey(today))) {
    cursor = today;
  } else if (byDate.has(dateKey(today - DAY))) {
    cursor = today - DAY;
  } else {
    return 0;
  }
  let streak = 0;
  while (byDate.has(dateKey(cursor))) {
    streak++;
    cursor -= DAY;
  }
  return streak;
}

function loadTransformAttempts() {
  const obj = readJSON(profile.file('transforms.json'), null);
  return obj && Array.isArray(obj.attempts) ? obj.attempts : [];
}

/** 汇总计入今日目标的所有活动（刷题/转换/背单词/词汇测/听写/对话/闯关） */
function collectAllAttempts() {
  const p = progress.load();
  const out = (Array.isArray(p.attempts) ? p.attempts : []).map((a) => ({
    ts: a.ts,
    correct: !!a.correct,
    source: 'quiz',
  }));
  for (const a of loadTransformAttempts()) {
    if (!a || typeof a.ts !== 'number') continue;
    out.push({ ts: a.ts, correct: !!a.correct, source: 'transform' });
  }
  for (const a of activity.load().log) {
    if (!a || typeof a.ts !== 'number') continue;
    out.push({ ts: a.ts, correct: !!a.correct, source: a.source || 'other' });
  }
  // 闯关直接读 path.json：每关十几题，写进 activity.json 会很快挤掉旧记录
  for (const a of learningPath.collectAttempts()) out.push(a);
  return out;
}

function todayBreakdown(attempts, todayKey) {
  const by = {};
  let correct = 0;
  let count = 0;
  for (const a of attempts) {
    if (dateKey(a.ts) !== todayKey) continue;
    const src = a.source || 'other';
    by[src] = (by[src] || 0) + 1;
    count++;
    if (a.correct) correct++;
  }
  const lines = Object.keys(by)
    .sort((a, b) => by[b] - by[a])
    .map((k) => ({ source: k, label: SOURCE_LABEL[k] || k, count: by[k] }));
  return { count, correct, by, lines };
}

// GET /plan/overview
router.get('/plan/overview', (req, res) => {
  const attempts = collectAllAttempts();
  const byDate = groupByDate(attempts);
  const now = Date.now();
  const { goal, level } = loadPlan();
  const streak = computeStreak(byDate, now);
  const todayKey = dateKey(now);
  const today = todayBreakdown(attempts, todayKey);
  const todayAccuracy = today.count ? Math.round((today.correct / today.count) * 100) : 0;

  const todayStart = startOfDay(now);
  const calendar = [];
  for (let i = 29; i >= 0; i--) {
    const key = dateKey(todayStart - i * DAY);
    const e = byDate.get(key) || { count: 0, correct: 0 };
    calendar.push({
      date: key,
      count: e.count,
      accuracy: e.count ? Math.round((e.correct / e.count) * 100) : 0,
    });
  }

  const metricNote = attempts.some((a) => a.source === 'path')
    ? '今日目标统计刷题、句型转换、背单词、词汇量测试、听写、情景对话、闯关、雅思写作与口语等所有练习次数'
    : '今日目标统计刷题、句型转换、背单词、词汇量测试、听写、情景对话、雅思写作与口语等所有练习次数';

  const skills = buildSkills(today.by, level);
  const skillsMet = skills.filter((s) => s.met).length;

  res.json({
    level,
    levels: levelList(),
    streak,
    todayCount: today.count,
    todayCorrect: today.correct,
    todayAccuracy,
    todayBySource: today.by,
    todayLines: today.lines,
    goal,
    skills,
    skillsMet,
    skillsTotal: skills.length,
    calendar,
    totalDays: byDate.size,
    metricNote,
  });
});

// POST /plan/goal  body { goal:数字 }
router.post('/plan/goal', (req, res) => {
  const raw = req.body && req.body.goal;
  const g = Number(raw);
  if (!Number.isFinite(g) || g <= 0) {
    return res.status(400).json({ error: 'goal 必须是正数' });
  }
  const goal = Math.round(g);
  savePlan({ goal }); // 合并写，保留已选的 level
  res.json({ ok: true, goal });
});

// POST /plan/level  body { level:'starter'|'medium'|'sprint'|'ielts' }
router.post('/plan/level', (req, res) => {
  const lv = req.body && req.body.level;
  // hasOwnProperty 防止 'toString' 等原型属性绕过校验
  if (typeof lv !== 'string' || !Object.prototype.hasOwnProperty.call(LEVELS, lv)) {
    return res.status(400).json({ error: `level 必须是 ${Object.keys(LEVELS).join(' / ')} 之一` });
  }
  savePlan({ level: lv }); // 合并写，保留 goal
  res.json({ ok: true, level: lv, targets: LEVELS[lv].targets });
});

module.exports = router;
