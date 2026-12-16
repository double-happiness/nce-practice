'use strict';

// 离线补传的幂等去重：前端 NCE.outbox（public/js/offline-outbox.js）给每条记录生成 clientId，
// 断网暂存后联网重放时，服务端据此跳过已经处理过的记录，重放多次也只记一次。
// 按档案存 data/profiles/<id>/client-ids.json，只保留最近 MAX_IDS 条（先进先出）。
// 用法（路由里）：
//   if (dedupe.seen(body.clientId)) return res.json({ ok: true, duplicate: true });
//   ……正常写入……
//   dedupe.remember(body.clientId);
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

module.exports = { isValidClientId, seen, remember, MAX_IDS };
