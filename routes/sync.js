'use strict';
// 两台设备同步的手机端本地接口（自动挂载到 /api）。由 iPhone App 的 ios/runtime/sync.js 调用：
// 读出当前档案的数据发给电脑，再把电脑返回的一致结果应用到本机。电脑端见 lib/sync-server.js。
// 登录信息存在当前档案的 sync-link.json，每个档案各登各的；它不是学习数据，不进备份。
const express = require('express');
const profile = require('../lib/profile');
const { readJSON, writeJSONAtomic } = require('../lib/store');
const { KEYS, isPlainObject, checkKey } = require('../lib/backup-check');
const { syncModule, changedKeys } = require('../lib/sync-merge');

const router = express.Router();
const LINK_FILE = 'sync-link.json';
const LINK_FIELDS = ['base', 'addresses', 'serverId', 'serverName', 'profile', 'deviceId', 'token', 'ackId', 'lastSyncAt', 'lastError'];

const fileOf = (key) => profile.file(`${key}.json`);
const readLink = () => {
  const link = readJSON(profile.file(LINK_FILE), null);
  return isPlainObject(link) && typeof link.token === 'string' ? link : null;
};
const writeLink = (link) => writeJSONAtomic(profile.file(LINK_FILE), link);
const onlyKnown = (o) => Object.fromEntries(LINK_FIELDS.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

// 结构坏了的键不放进来：发出去会被当成「都取消了」，不发则两边都不动
function readData() {
  const data = {};
  for (const key of KEYS) {
    const checked = checkKey(key, readJSON(fileOf(key), {}));
    if (checked.error) console.warn(`[sync] ${key} 数据有问题，不同步：${checked.error}`);
    else data[key] = checked.value;
  }
  return data;
}

// GET /sync/local —— 登录信息和当前档案的全部学习数据
router.get('/sync/local', (req, res) => {
  res.json({ link: readLink(), data: readData() });
});

// POST /sync/link { link } 保存登录信息（null = 退出登录，不动学习数据）；{ patch } 只改其中几项
router.post('/sync/link', (req, res) => {
  const { link, patch } = req.body || {};
  if (link === null) {
    writeLink(null);
    return res.json({ ok: true });
  }
  if (isPlainObject(link)) {
    if (typeof link.token !== 'string' || typeof link.serverId !== 'string' || typeof link.deviceId !== 'string') {
      return res.status(400).json({ error: '登录信息不完整' });
    }
    writeLink(onlyKnown(link));
    return res.json({ ok: true });
  }
  if (isPlainObject(patch)) {
    const cur = readLink();
    if (!cur) return res.status(409).json({ error: '还没有登录' });
    writeLink({ ...cur, ...onlyKnown(patch) });
    return res.json({ ok: true });
  }
  return res.status(400).json({ error: '缺少 link 或 patch' });
});

// POST /sync/apply { id, sent, result } —— 应用电脑返回的结果。
// 以发出去的数据为 base、和「现在的数据」三方合并：同步途中手机上新学、新取消的都算数，不会被结果盖掉。
// 全部写完才记 ackId；写到一半失败时 ackId 不变，下次重新同步，只会多留、不会误删。
router.post('/sync/apply', (req, res) => {
  const { id, sent, result } = req.body || {};
  if (typeof id !== 'string' || !isPlainObject(sent) || !isPlainObject(result)) {
    return res.status(400).json({ error: '需要 id、sent、result' });
  }
  const link = readLink();
  if (!link) return res.status(409).json({ error: '还没有登录' });

  const now = readData();
  const next = { ...now };
  for (const key of KEYS) {
    if (!now[key] || !isPlainObject(sent[key]) || !Object.prototype.hasOwnProperty.call(result, key)) continue;
    const checked = checkKey(key, result[key]);
    if (checked.error) return res.status(400).json({ error: `电脑返回的数据有问题：${checked.error}` });
    next[key] = syncModule(key, sent[key], now[key], checked.value);
  }
  const changed = changedKeys(now, next);
  for (const key of changed) writeJSONAtomic(fileOf(key), next[key]);
  writeLink({ ...link, ackId: id, lastSyncAt: Date.now(), lastError: null });
  return res.json({ ok: true, changed });
});

module.exports = router;
