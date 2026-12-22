'use strict';
// 两台设备同步的电脑端：档案就是账号，数据存在这台电脑上，手机用登录码登录后和它保持一致。
// 只给网页版服务用（server.js 挂载），不进 iPhone App。合并规则见 lib/sync-merge.js，App 端见 routes/sync.js。
//
// 一次同步（POST /sync/exchange）：手机发来它现在的全部数据 → 和电脑上的数据、上次一致时的数据三方合并 →
// 写回电脑 → 把结果返回给手机应用。
//
// 「上次一致时的数据」（base）只在手机确认应用成功后才前移：结果先记为 pending，手机下次带着它的 id（ackId）来，
// 才把它当成 base。否则回程丢包、App 被杀时，手机还没收到的新内容会被误当成「手机上取消了」而删掉。
//
// 安全：
//   - 登录码、设备管理只有这台电脑自己能调；登录码 10 分钟有效、用一次作废、输错 5 次作废；
//   - 登录后发随机 token，这里只存它的 SHA-256；移除设备后 token 立即失效；
//   - 传输是局域网 HTTP，不加密，所以 App 只允许连局域网地址，并先核对 serverId 再发数据。
//
// 文件都在 <档案目录>/.sync/：state.json（电脑标识、已登录设备）、<设备>.json（base 和 pending）。
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const express = require('express');
const profile = require('./profile');
const { readJSON, writeJSONAtomic } = require('./store');
const { KEYS, checkKey } = require('./backup-check');
const { syncModule, changedKeys } = require('./sync-merge');

const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_MAX_TRIES = 5;
const MAX_DEVICES = 10;
const DEVICE_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

const SYNC_DIR = path.join(profile.PROFILES_DIR, '.sync');
const STATE_FILE = path.join(SYNC_DIR, 'state.json');
const pairFile = (deviceId) => path.join(SYNC_DIR, `${deviceId}.json`);
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

let loginCode = null; // { code, profileId, expiresAt, tries }，只在内存里，重启就作废

function loadState() {
  const s = readJSON(STATE_FILE, null);
  if (s && typeof s.serverId === 'string' && Array.isArray(s.devices)) return s;
  const fresh = { serverId: crypto.randomUUID(), devices: [], revs: {} };
  saveState(fresh);
  return fresh;
}
function saveState(s) {
  fs.mkdirSync(SYNC_DIR, { recursive: true });
  writeJSONAtomic(STATE_FILE, s);
}

// ---------- 这台电脑在局域网里的地址 ----------

// macOS 的 .local 名字不随 Wi-Fi 分配的 IP 变，放最前面
function localHostName() {
  if (process.platform !== 'darwin') return os.hostname().replace(/\.local$/, '');
  try {
    return execFileSync('scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', timeout: 2000 }).trim();
  } catch (e) {
    console.warn(`[sync] 读取本机名失败，改用 hostname：${e.message}`);
    return os.hostname().replace(/\.local$/, '');
  }
}
const HOST_NAME = localHostName();

function lanAddresses(port) {
  const ips = Object.entries(os.networkInterfaces())
    .filter(([name]) => !/^(lo|utun|awdl|llw|bridge|vmnet|docker)/.test(name))
    .flatMap(([, list]) => list || [])
    .filter((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))
    .map((a) => a.address);
  return [`${HOST_NAME}.local`, ...ips].map((h) => `http://${h}:${port}`);
}

// 是不是这台电脑自己发来的：回环地址，或者来源就是本机的某个 IP
function isLocalRequest(req) {
  const from = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (from === '127.0.0.1' || from === '::1') return true;
  return Object.values(os.networkInterfaces()).some((list) => (list || []).some((a) => a.address === from));
}

// ---------- 数据 ----------

const fileOf = (profileId, key) => profile.fileIn(profileId, `${key}.json`);

/** 读一个档案的全部数据；结构坏了的键不放进来，记在 broken 里 */
function readProfile(profileId) {
  const data = {};
  const broken = [];
  for (const key of KEYS) {
    const checked = checkKey(key, readJSON(fileOf(profileId, key), {}));
    if (checked.error) broken.push(key);
    else data[key] = checked.value;
  }
  return { data, broken };
}

/**
 * 三方合并。只处理两边都有且结构完好的键：缺一边时没法判断是「没有数据」还是「数据坏了」，
 * 当成空数据去合会把对方的取消掉，所以整键跳过、两边都不动。
 */
function mergeAll(base, mine, theirs) {
  const result = {};
  for (const key of KEYS) {
    if (!mine[key] || !Object.prototype.hasOwnProperty.call(theirs, key)) continue;
    const checked = checkKey(key, theirs[key]);
    if (checked.error) {
      console.warn(`[sync] 手机上的 ${key} 数据有问题，这次不同步：${checked.error}`);
      continue;
    }
    try {
      result[key] = syncModule(key, base ? base[key] || null : null, mine[key], checked.value);
    } catch (e) {
      console.error(`[sync] 合并 ${key} 失败，这次不同步：${e.stack || e.message}`);
    }
  }
  return result;
}

function removeDevice(state, device) {
  state.devices = state.devices.filter((d) => d !== device);
  saveState(state);
  fs.rmSync(pairFile(device.id), { force: true });
}

const publicProfile = (p) => ({ id: p.id, name: String(p.name || ''), emoji: String(p.emoji || '') });
const findProfile = (id) => profile.list().profiles.find((p) => p.id === id);
const publicDevice = (d) => ({ id: d.id, name: d.name, createdAt: d.createdAt, lastSyncAt: d.lastSyncAt || null });

/**
 * @param {{ takeSnapshot: () => void }} deps  takeSnapshot：改动电脑上的数据之前先留一份，失败要抛错
 */
function createSyncRouter({ takeSnapshot }) {
  const router = express.Router();
  const fail = (res, status, code, error) => res.status(status).json({ code, error });
  const addressesOf = (req) => lanAddresses(req.socket.localPort);

  router.use('/sync', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  const localOnly = (req, res, next) => {
    if (isLocalRequest(req)) return next();
    return fail(res, 403, 'E_LOCAL_ONLY', '只能在运行学习库的这台电脑上操作');
  };

  router.get('/sync/hello', (req, res) => {
    res.json({ app: 'nce', sync: 1, serverId: loadState().serverId, name: HOST_NAME });
  });

  router.get('/sync/status', localOnly, (req, res) => {
    const state = loadState();
    const current = findProfile(profile.currentId());
    res.json({
      serverId: state.serverId,
      profile: publicProfile(current),
      addresses: addressesOf(req),
      devices: state.devices.filter((d) => d.profileId === current.id).map(publicDevice),
      rev: (state.revs || {})[current.id] || 0,
    });
  });

  router.post('/sync/code', localOnly, (req, res) => {
    loginCode = {
      code: String(crypto.randomInt(0, 1000000)).padStart(6, '0'),
      profileId: profile.currentId(),
      expiresAt: Date.now() + CODE_TTL_MS,
      tries: 0,
    };
    res.json({ code: loginCode.code, expiresAt: loginCode.expiresAt });
  });

  router.delete('/sync/devices/:id', localOnly, (req, res) => {
    const state = loadState();
    const device = state.devices.find((d) => d.id === req.params.id);
    if (!device) return fail(res, 404, 'E_NOT_FOUND', '没有这台设备');
    removeDevice(state, device);
    return res.json({ ok: true });
  });

  router.post('/sync/login', (req, res) => {
    const { code, deviceId, deviceName } = req.body || {};
    if (typeof deviceId !== 'string' || !DEVICE_ID_RE.test(deviceId)) return fail(res, 400, 'E_BAD_ARGS', 'deviceId 不合法');
    if (!loginCode || Date.now() > loginCode.expiresAt) {
      loginCode = null;
      return fail(res, 401, 'E_CODE', '登录码已过期，请在电脑上重新生成');
    }
    if (String(code) !== loginCode.code) {
      loginCode.tries += 1;
      if (loginCode.tries >= CODE_MAX_TRIES) loginCode = null;
      return fail(res, 401, 'E_CODE', loginCode ? '登录码不对，请核对电脑上显示的 6 位数字' : '输错次数太多，请在电脑上重新生成登录码');
    }
    const account = findProfile(loginCode.profileId);
    loginCode = null;
    if (!account) return fail(res, 404, 'E_NOT_FOUND', '这个档案已经删除，请在电脑上重新生成登录码');

    const state = loadState();
    const others = state.devices.filter((d) => d.id !== deviceId);
    if (others.length >= MAX_DEVICES) return fail(res, 409, 'E_LIMIT', `最多登录 ${MAX_DEVICES} 台设备，请先在电脑上移除不用的`);
    const token = crypto.randomBytes(32).toString('base64url');
    const name = String(deviceName || '').trim().slice(0, 40) || '手机';
    state.devices = [...others, { id: deviceId, name, tokenHash: sha256(token), profileId: account.id, createdAt: Date.now(), lastSyncAt: null }];
    saveState(state);
    // 重新登录从头开始：手机可能重装过、恢复过快照，沿用旧的 base 会把它没有的东西当成取消
    fs.rmSync(pairFile(deviceId), { force: true });
    return res.json({ token, serverId: state.serverId, profile: publicProfile(account), addresses: addressesOf(req) });
  });

  // 按请求头里的 token 找设备，找不到返回 undefined
  function deviceOf(req, state) {
    const token = /^Bearer (.+)$/.exec(req.get('authorization') || '');
    if (!token) return undefined;
    const hash = Buffer.from(sha256(token[1]));
    return state.devices.find((d) => crypto.timingSafeEqual(Buffer.from(d.tokenHash), hash));
  }

  // 手机退出登录：移除这台设备。token 已经无效也算成功
  router.post('/sync/logout', (req, res) => {
    const state = loadState();
    const device = deviceOf(req, state);
    if (device) removeDevice(state, device);
    res.json({ ok: true });
  });

  router.post('/sync/exchange', (req, res) => {
    const state = loadState();
    const device = deviceOf(req, state);
    if (!device || !findProfile(device.profileId)) return fail(res, 401, 'E_LOGIN', '登录已失效，请重新登录');
    const { ackId = null, data } = req.body || {};
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return fail(res, 400, 'E_BAD_ARGS', '缺少 data');

    // 手机确认收到了上次的结果，它才成为 base
    const pair = readJSON(pairFile(device.id), {});
    if (pair.pending && pair.pending.id === ackId) pair.base = pair.pending.data;

    const mine = readProfile(device.profileId).data;
    const merged = mergeAll(pair.base || null, mine, data);
    const changed = changedKeys({ ...merged, ...mine }, { ...mine, ...merged });
    if (changed.length) {
      try {
        takeSnapshot();
      } catch (e) {
        console.error(`[sync] 同步前快照失败：${e.message}`);
        return fail(res, 503, 'E_SNAPSHOT', `同步前的自动备份没做成（${e.code || e.message}），为保护现有数据已取消同步`);
      }
    }

    // 先记 pending 再写数据：中途失败时手机没拿到结果，下次用旧 base 重来，只会多留、不会误删
    const id = crypto.randomUUID();
    pair.pending = { id, data: { ...(pair.base || {}), ...merged } };
    try {
      writeJSONAtomic(pairFile(device.id), pair);
      for (const key of changed) writeJSONAtomic(fileOf(device.profileId, key), merged[key]);
      device.lastSyncAt = Date.now();
      if (changed.length) state.revs = { ...state.revs, [device.profileId]: ((state.revs || {})[device.profileId] || 0) + 1 };
      saveState(state);
    } catch (e) {
      console.error(`[sync] 写入失败：${e.message}`);
      return fail(res, 500, 'E_IO', `电脑上保存失败（${e.code || e.message}），下次同步会自动补齐`);
    }
    return res.json({ id, data: merged, changed: changed.length > 0, addresses: addressesOf(req) });
  });

  return router;
}

module.exports = { createSyncRouter, SYNC_DIR };
