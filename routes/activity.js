'use strict';
// 客户端上报学习活动（听写等无专用后端判分链路的模块）
const express = require('express');
const activity = require('../lib/activity');
const dedupe = require('../lib/client-dedupe');
const { recordTime } = require('../lib/client-ts');

const router = express.Router();
const ALLOWED = new Set(['dictation', 'words', 'vocab', 'dialogue', 'lesson', 'other']);

// POST /activity/log  body { correct, source, clientId?, clientTs? }
// clientId / clientTs 由 NCE.outbox 附带：重放同一条记录时只记一次
router.post('/activity/log', (req, res) => {
  const body = req.body || {};
  const source = body.source || 'other';
  if (!ALLOWED.has(source)) {
    return res.status(400).json({ error: 'source 非法' });
  }
  if (dedupe.seen(body.clientId)) return res.json({ ok: true, duplicate: true });
  activity.record(!!body.correct, source, recordTime(body.clientTs)); // 落账规则见 lib/client-ts.js
  dedupe.rememberSafe(body.clientId, `activity-${source}`); // 活动已落盘，去重表写失败不返回 500
  res.json({ ok: true });
});

module.exports = router;
