'use strict';
// 学习数据快照：把 data/profiles/ 整体复制到 data/backups/ 下，误重置、导错备份时可手动把目录拷回去。
//   - 每日：data/backups/YYYY-MM-DD/，保留最近 7 份。服务启动时执行一次，之后由 server.js 定时触发
//     （当天已有快照则直接返回，代价极低）。
//   - 导入备份前：data/backups/pre-import-YYYYMMDD-HHMMSS-毫秒/，保留最近 5 份。routes/backup.js 确定有东西要写时才做。
//     导入写到一半失败时，这一份改名加上 -unfinished，不参与清理：之后重试几次都挤不掉它，
//     直到有一次导入成功才恢复原名、按普通快照对待。
//   - 和手机同步前：data/backups/pre-sync-YYYYMMDD-HHMMSS-毫秒/，保留最近 3 份，一小时内最多做一份
//     （同步很频繁，每次都做会很快把有用的旧快照挤掉）。lib/sync-server.js 确定要改动数据时才做。
// 只给网页版用；iPhone App 的快照由原生做（ios/runtime/local-api.js 的 createAppHooks）。
// 环境变量 NCE_SNAPSHOT_DIR 可换掉快照目录，测试用，免得挤掉真实快照。

const fs = require('fs');
const path = require('path');

const { PROFILES_DIR: SRC } = require('./profile');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DEST = process.env.NCE_SNAPSHOT_DIR ? path.resolve(process.env.NCE_SNAPSHOT_DIR) : path.join(DATA_DIR, 'backups');
const KEEP = 7;
const KEEP_PRE_IMPORT = 5;
const KEEP_PRE_SYNC = 3;
const PRE_SYNC_INTERVAL_MS = 3600 * 1000;
const DAILY_RE = /^\d{4}-\d{2}-\d{2}$/;
const PRE_IMPORT_RE = /^pre-import-\d{8}-\d{6}-\d{3}$/;
const PRE_SYNC_RE = /^pre-sync-\d{8}-\d{6}-\d{3}$/;
const UNFINISHED = '-unfinished';

const pad = (n, width = 2) => String(n).padStart(width, '0');

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function stampedDir(prefix, ts) {
  const d = new Date(ts);
  const day = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
  return path.join(DEST, `${prefix}-${day}-${time}`);
}
const preImportDir = (ts) => stampedDir('pre-import', ts);

// 先复制到临时目录再改名，避免复制中途崩溃留下半份快照
function copyProfiles(dir) {
  fs.mkdirSync(DEST, { recursive: true });
  const tmp = `${dir}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    fs.cpSync(SRC, tmp, {
      recursive: true,
      filter: (src) => !path.basename(src).startsWith('.trash') && !/\.tmp\./.test(src),
    });
    fs.renameSync(tmp, dir);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true }); // 多半是磁盘满了，别留下半份再占空间
    throw e;
  }
}

// 只保留名字符合 re 的最近 keep 份（目录名即时间，字典序 = 时间序）
function prune(re, keep) {
  const all = fs.readdirSync(DEST).filter((f) => re.test(f)).sort();
  for (const old of all.slice(0, Math.max(0, all.length - keep))) {
    fs.rmSync(path.join(DEST, old), { recursive: true, force: true });
  }
}

function snapshotDaily() {
  try {
    if (!fs.existsSync(SRC)) return null;
    const dir = path.join(DEST, today());
    if (fs.existsSync(dir)) return null; // 今天已有快照
    copyProfiles(dir);
    prune(DAILY_RE, KEEP);
    return dir;
  } catch (e) {
    console.error('每日数据快照失败:', e.message);
    return null;
  }
}

const unfinishedSnapshots = () => fs.readdirSync(DEST).filter((f) => f.endsWith(UNFINISHED) && PRE_IMPORT_RE.test(f.slice(0, -UNFINISHED.length)));

// 导入结束后收尾。只改目录名，不占空间，磁盘满的时候也能做；出错只记日志，不影响导入的结果
function finishImport(dir, ok) {
  try {
    const held = unfinishedSnapshots();
    if (ok) {
      for (const f of held) fs.renameSync(path.join(DEST, f), path.join(DEST, f.slice(0, -UNFINISHED.length)));
    } else if (!held.length) {
      fs.renameSync(dir, dir + UNFINISHED); // 连续失败时只留第一次的：那份才是导入之前的数据
    }
  } catch (e) {
    console.error('导入前快照收尾失败:', e.message);
  }
}

/**
 * 导入备份前的快照。复制失败会抛错，由调用方决定要不要继续导入。
 * 返回 finish(ok)：导入结束后必须调用，ok 表示是否全部写完。
 */
function snapshotPreImport() {
  // 名字必须比已有的都新，否则清理时会把刚做的这份当成旧的删掉
  let ts = Date.now();
  while (fs.existsSync(preImportDir(ts)) || fs.existsSync(preImportDir(ts) + UNFINISHED)) ts++;
  const dir = preImportDir(ts);
  copyProfiles(dir);
  try {
    prune(PRE_IMPORT_RE, KEEP_PRE_IMPORT);
  } catch (e) {
    console.error('清理旧的导入前快照失败:', e.message); // 快照已经做好，不影响导入
  }
  return (ok) => finishImport(dir, ok);
}

/** 和手机同步、改动数据之前的快照。复制失败会抛错，由调用方取消这次同步 */
function snapshotPreSync() {
  const last = fs.existsSync(DEST) ? fs.readdirSync(DEST).filter((f) => PRE_SYNC_RE.test(f)).sort().pop() : null;
  if (last && Date.now() - fs.statSync(path.join(DEST, last)).ctimeMs < PRE_SYNC_INTERVAL_MS) return;
  copyProfiles(stampedDir('pre-sync', Date.now()));
  try {
    prune(PRE_SYNC_RE, KEEP_PRE_SYNC);
  } catch (e) {
    console.error('清理旧的同步前快照失败:', e.message); // 快照已经做好，不影响同步
  }
}

module.exports = { snapshotDaily, snapshotPreImport, snapshotPreSync, DEST, KEEP, KEEP_PRE_IMPORT };
