'use strict';
// 学习数据快照：把 data/profiles/ 整体复制到 data/backups/ 下，误重置、导错备份时可手动把目录拷回去。
//   - 每日：data/backups/YYYY-MM-DD/，保留最近 7 份。服务启动时执行一次，之后由 server.js 定时触发
//     （当天已有快照则直接返回，代价极低）。
//   - 导入备份前：data/backups/pre-import-YYYYMMDD-HHMMSS-毫秒/，保留最近 5 份，由 server.js 在导入接口之前调用。
// 只给网页版用；iPhone App 的快照由原生做（ios/runtime/local-api.js 的 createAppHooks）。
// 环境变量 NCE_SNAPSHOT_DIR 可换掉快照目录，测试用，免得挤掉真实快照。

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const SRC = path.join(DATA_DIR, 'profiles');
const DEST = process.env.NCE_SNAPSHOT_DIR ? path.resolve(process.env.NCE_SNAPSHOT_DIR) : path.join(DATA_DIR, 'backups');
const KEEP = 7;
const KEEP_PRE_IMPORT = 5;
const DAILY_RE = /^\d{4}-\d{2}-\d{2}$/;
const PRE_IMPORT_RE = /^pre-import-\d{8}-\d{6}-\d{3}$/;

const pad = (n, width = 2) => String(n).padStart(width, '0');

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function preImportDir(ts) {
  const d = new Date(ts);
  const day = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
  return path.join(DEST, `pre-import-${day}-${time}`);
}

// 先复制到临时目录再改名，避免复制中途崩溃留下半份快照
function copyProfiles(dir) {
  fs.mkdirSync(DEST, { recursive: true });
  const tmp = `${dir}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.cpSync(SRC, tmp, {
    recursive: true,
    filter: (src) => !path.basename(src).startsWith('.trash') && !/\.tmp\./.test(src),
  });
  fs.renameSync(tmp, dir);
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

/** 导入备份前的快照，返回快照目录。复制失败会抛错，由调用方决定要不要继续导入 */
function snapshotPreImport() {
  if (!fs.existsSync(SRC)) return null;
  // 名字必须比已有的都新，否则清理时会把刚做的这份当成旧的删掉
  let ts = Date.now();
  while (fs.existsSync(preImportDir(ts))) ts++;
  const dir = preImportDir(ts);
  copyProfiles(dir);
  try {
    prune(PRE_IMPORT_RE, KEEP_PRE_IMPORT);
  } catch (e) {
    console.error('清理旧的导入前快照失败:', e.message); // 快照已经做好，不影响导入
  }
  return dir;
}

module.exports = { snapshotDaily, snapshotPreImport, DEST, KEEP, KEEP_PRE_IMPORT };
