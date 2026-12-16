'use strict';

// 离线补传的幂等去重：前端 NCE.outbox（public/js/offline-outbox.js）给每条记录生成 clientId，
// 断网暂存后联网重放时，服务端据此跳过已经处理过的记录，重放多次也只记一次。
// 按档案存 data/profiles/<id>/client-ids.json，只保留最近 MAX_IDS 条（先进先出）。
// 用法（路由里）：
//   if (dedupe.seen(body.clientId)) return res.json({ ok: true, duplicate: true });
//   ……正常写入……
//   dedupe.rememberSafe(body.clientId, 'source');   // 记录落盘之后用这个，不要用会抛异常的 remember
const profile = require('./profile');
const { readJSON, writeJSONAtomic } = require('./store');

const FILE = 'client-ids.json';
const MAX_IDS = 2000;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function isValidClientId(clientId) {
  return typeof clientId === 'string' && CLIENT_ID_RE.test(clientId);
}

function load() {
  const obj = readJSON(profile.file(FILE), null);
  return obj && Array.isArray(obj.ids) ? obj : { ids: [] };
}

// 没带 clientId（在线直接提交的老调用方）一律视为未处理过，保持原有行为
function seen(clientId) {
  if (!isValidClientId(clientId)) return false;
  return load().ids.includes(clientId);
}

function remember(clientId) {
  if (!isValidClientId(clientId)) return;
  const obj = load();
  if (obj.ids.includes(clientId)) return;
  obj.ids.push(clientId);
  if (obj.ids.length > MAX_IDS) obj.ids = obj.ids.slice(-MAX_IDS);
  writeJSONAtomic(profile.file(FILE), obj);
}

// 记录已落盘后登记 clientId：去重表写失败只打日志、不抛出。
// 这时练习记录已经写进去了，若把异常抛成 500，前端 outbox 会保留这条并重放，反而记出重复记录；
// 不抛的代价只是这一条没进去重表，只有「响应在路上丢了、客户端又重放」时才会重复，概率低得多。
// 返回是否登记成功，调用方一般不用关心。
function rememberSafe(clientId, source) {
  try {
    remember(clientId);
    return true;
  } catch (e) {
    console.error(`[client-dedupe] clientId 去重记录写入失败 source=${source || 'unknown'}: ${e.message}`);
    return false;
  }
}

module.exports = { isValidClientId, seen, remember, rememberSafe, MAX_IDS };
