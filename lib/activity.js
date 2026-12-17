'use strict';
// 统一学习活动记录（背单词/听写/词汇测/对话等），供学习计划汇总

const profile = require('./profile');
const { readJSON, writeJSONAtomic } = require('./store');

const MAX = 3000;

function load() {
  const v = readJSON(profile.file('activity.json'), { log: [] });
  if (!v || !Array.isArray(v.log)) return { log: [] };
  return v;
}

function save(v) {
  if (v.log.length > MAX) v.log = v.log.slice(-MAX);
  writeJSONAtomic(profile.file('activity.json'), v);
}

// ts 可选：离线补传时传入练习实际发生的时间（调用方负责校验），缺省为当前时间
function record(correct, source, ts) {
  const v = load();
  v.log.push({ ts: Number.isFinite(ts) ? ts : Date.now(), correct: !!correct, source: source || 'other' });
  save(v);
}

function logBatch(entries) {
  if (!entries || !entries.length) return;
  const v = load();
  const now = Date.now();
  for (const e of entries) {
    v.log.push({
      ts: e.ts != null ? e.ts : now,
      correct: !!e.correct,
      source: e.source || 'other',
    });
  }
  save(v);
}

module.exports = { load, record, logBatch, MAX };
