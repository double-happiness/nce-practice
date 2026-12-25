'use strict';
// 核心接口：元数据、课程、出题、判分与进度、错题本。
// 原先直接定义在 server.js，抽成独立 Router 后由启动时的自动挂载加载到 /api，
// iOS App 运行时只需加载 routes/*.js，不必加载带 listen、快照、校验的 server.js。
const express = require('express');
const data = require('../lib/data');
const progress = require('../lib/progress');
const learningPath = require('../lib/learning-path-progress');
const { isCorrect } = require('../lib/grade');
const { tallyQuestion } = require('../lib/study-rules');

const router = express.Router();

// ---- 工具 ----
const stripAnswer = data.publicQuestion; // 去答案 + 打乱选项，防「永远选A」

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---- 元数据 ----
router.get('/meta', (req, res) => {
  const QUESTIONS = data.getQuestions();
  const META = data.getMeta();
  const stats = { total: QUESTIONS.length, byBook: {}, byType: {} };
  const grammarByBook = {};
  for (const q of QUESTIONS) {
    stats.byBook[q.book] = (stats.byBook[q.book] || 0) + 1;
    stats.byType[q.type] = (stats.byType[q.type] || 0) + 1;
    grammarByBook[q.book] = grammarByBook[q.book] || new Set();
    (q.grammar || []).forEach((g) => grammarByBook[q.book].add(g));
  }
  const grammarOut = {};
  Object.keys(grammarByBook).forEach((b) => {
    grammarOut[b] = Array.from(grammarByBook[b]).sort();
  });
  // 各册已收录的教材课数，供前端如实标注内容覆盖范围
  stats.lessonsByBook = {};
  for (const l of data.getLessons()) {
    stats.lessonsByBook[l.book] = (stats.lessonsByBook[l.book] || 0) + 1;
  }
  res.json({ books: META.books, units: META.units || {}, grammarByBook: grammarOut, stats });
});

// ---- 课程学习 ----
router.get('/lessons', (req, res) => {
  const { book } = req.query;
  let list = data.getLessons();
  if (book) list = list.filter((l) => String(l.book) === String(book));
  const out = list
    .map((l) => ({
      book: l.book,
      lesson: l.lesson,
      title: l.title,
      titleCn: l.titleCn,
      grammarTags: l.grammarTags || [],
      wordCount: (l.words || []).length,
    }))
    .sort((a, b) => a.lesson - b.lesson);
  res.json({ count: out.length, lessons: out });
});

router.get('/lesson/:book/:lesson', (req, res) => {
  const l = data
    .getLessons()
    .find((x) => String(x.book) === req.params.book && String(x.lesson) === req.params.lesson);
  if (!l) return res.status(404).json({ error: '该课程尚未收录' });
  res.json(l);
});

// ---- 出题 ----
router.get('/questions', (req, res) => {
  const { book, lessonMin, lessonMax, grammar, type } = req.query;
  let list = data.getQuestions().slice();
  if (book) list = list.filter((q) => String(q.book) === String(book));
  if (lessonMin) list = list.filter((q) => q.lesson >= Number(lessonMin));
  if (lessonMax) list = list.filter((q) => q.lesson <= Number(lessonMax));
  if (grammar) list = list.filter((q) => (q.grammar || []).includes(grammar));
  if (type) list = list.filter((q) => q.type === type);

  // countOnly=1：只要题量不要题目（出题设置页实时显示可用题数用，避免全量传输）
  if (req.query.countOnly === '1') return res.json({ count: list.length });

  if (req.query.random === '1' || req.query.random === 'true') list = shuffle(list);
  const limit = Number(req.query.limit) || list.length;
  list = list.slice(0, limit);
  res.json({ count: list.length, questions: list.map(stripAnswer) });
});

// ---- 判分 + 记录 ----
router.post('/grade', (req, res) => {
  const answers = (req.body && req.body.answers) || [];
  if (!Array.isArray(answers)) return res.status(400).json({ error: 'answers 必须是数组' });

  const QMAP = data.getQMAP();
  const p = progress.load();
  const ts = Date.now();
  const results = [];
  let correctCount = 0;

  for (const item of answers) {
    if (!item || typeof item !== 'object') continue; // null、数字等非对象项直接跳过，否则 item.id 抛 TypeError → 500
    const q = QMAP.get(item.id);
    if (!q) continue;
    const correct = isCorrect(q, item.response);
    if (correct) correctCount++;

    results.push({
      id: q.id,
      correct,
      response: item.response,
      answer: q.answer,
      explanation: q.explanation || '',
      stem: q.stem,
      lessonTitle: q.lessonTitle,
      book: q.book,
      lesson: q.lesson,
    });

    const attempt = { id: q.id, correct, response: item.response, ts };
    p.attempts.push(attempt);
    tallyQuestion(p, attempt);
  }

  progress.save(p);
  res.json({
    total: results.length,
    correct: correctCount,
    accuracy: results.length ? Math.round((correctCount / results.length) * 100) : 0,
    results,
  });
});

router.get('/progress', (req, res) => {
  const p = progress.load();
  const total = p.attempts.length;
  const correct = p.attempts.filter((a) => a.correct).length;
  const pathAttempts = learningPath.collectAttempts();
  res.json({
    totalAttempts: total,
    correct,
    accuracy: total ? Math.round((correct / total) * 100) : 0,
    wrongCount: Object.keys(p.wrong).length,
    masteredCount: Object.values(p.perQuestion).filter((x) => x.correct > 0).length,
    // 闯关单独给，上面几项仍只算刷题；顶栏的「累计」把两者加起来
    path: { total: pathAttempts.length, correct: pathAttempts.filter((a) => a.correct).length },
  });
});

router.get('/wrong', (req, res) => {
  const p = progress.load();
  const QMAP = data.getQMAP();
  const list = Object.keys(p.wrong).map((id) => QMAP.get(id)).filter(Boolean);
  res.json({ count: list.length, questions: list.map(stripAnswer) });
});

router.post('/progress/reset', (req, res) => {
  progress.save(JSON.parse(JSON.stringify(progress.DEFAULT)));
  res.json({ ok: true });
});

module.exports = router;
