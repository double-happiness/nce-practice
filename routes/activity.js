'use strict';
// 客户端上报学习活动（听写等无专用后端判分链路的模块）
const express = require('express');
const activity = require('../lib/activity');
const dedupe = require('../lib/client-dedupe');

const router = express.Router();
const ALLOWED = new Set(['dictation', 'words', 'vocab', 'dialogue', 'lesson', 'other']);

// 离线补传的记录按练习发生时间（clientTs）入账，才能计入当天的打卡/热力图；
// 超出这个窗口或晚于服务器时间的值视为不可信，改用服务器当前时间
const CLIENT_TS_MAX_AGE_MS = 90 * 24 * 3600 * 1000;

function pickRecordTs(clientTs, now) {
  const t = Number(clientTs);
  if (!Number.isFinite(t) || t > now || t < now - CLIENT_TS_MAX_AGE_MS) return now;
  return t;
}

// POST /activity/log  body { correct, source, clientId?, clientTs? }
// clientId / clientTs 由 NCE.outbox 附带：重放同一条记录时只记一次
router.post('/activity/log', (req, res) => {
  const body = req.body || {};
  const source = body.source || 'other';
  if (!ALLOWED.has(source)) {
    return res.status(400).json({ error: 'source 非法' });
  }
  if (dedupe.seen(body.clientId)) return res.json({ ok: true, duplicate: true });
  activity.record(!!body.correct, source, pickRecordTs(body.clientTs, Date.now()));
  dedupe.remember(body.clientId);
  res.json({ ok: true });
});

module.exports = router;
