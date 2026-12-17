'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const data = require('./lib/data');
const profile = require('./lib/profile');
const { snapshotDaily, snapshotPreImport } = require('./lib/snapshot');
const { validate } = require('./scripts/validate');

const app = express();
const PORT = process.env.PORT || 3737;

// 默认 100kb 会拒收较大的备份导入（学习记录多了以后 nce-backup-*.json 很容易超）
app.use(express.json({ limit: '10mb' }));
// 把当前档案 id 下发给前端（cookie 可在脚本里同步读取），
// 供 public/js/profile-store.js 给 localStorage key 加档案前缀
app.use((req, res, next) => {
  res.setHeader('Set-Cookie', `nce_pid=${encodeURIComponent(profile.currentId())}; Path=/; SameSite=Lax`);
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

// 浏览器会自动请求 favicon，未提供时避免 404 噪音
app.get('/favicon.ico', (req, res) => res.status(204).end());

// 导入备份（覆盖或合并）前先给全部学习数据做一份快照，导错了可以拷回来。
// 放在这里而不是 routes/backup.js：iPhone App 只加载 routes，导入前的快照由原生做。
app.post('/api/backup/import', (req, res, next) => {
  const body = req.body || {};
  if (body.app !== 'nce' || !body.data) return next(); // 不是备份文件，路由会返回 400，不用做快照
  try {
    snapshotPreImport();
  } catch (e) {
    console.error('导入前快照失败:', e.message);
    if (body.mode === 'merge') {
      return res.status(503).json({ ok: false, error: `合并前的自动备份没做成（${e.code || e.message}），为保护现有数据已取消合并` });
    }
    // 覆盖导入一直不依赖快照，快照失败不拦
  }
  next();
});

// ---- 自动挂载功能路由（routes/*.js），每个功能一个独立文件 ----
// 按文件名排序挂载：readdir 的返回顺序不受保证，排序后各平台（含 iOS App 运行时）挂载顺序一致
const routesDir = path.join(__dirname, 'routes');
if (fs.existsSync(routesDir)) {
  for (const f of fs.readdirSync(routesDir).sort()) {
    if (!f.endsWith('.js')) continue;
    try {
      app.use('/api', require(path.join(routesDir, f)));
      console.log('挂载功能路由:', f);
    } catch (e) {
      // 核心接口（题库、判分、进度、课程）挂不上时整个应用不可用：直接启动失败，问题第一时间暴露；
      // 其他功能路由失败只影响各自功能，记日志后继续启动
      if (f === 'core.js') throw e;
      console.error('路由加载失败:', f, '-', e.message);
    }
  }
}

// ---- API 兜底：未知接口返回 JSON 404；路由抛异常返回 JSON 500 ----
// （Express 默认返回 HTML 错误页，前端 api() 解析不了、只能显示笼统的状态码）
app.use('/api', (req, res) => res.status(404).json({ error: `接口不存在：${req.method} /api${req.path}` }));
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: '请求体过大（上限 10MB）' });
  }
  // express.json() 解析失败（格式错误的 JSON、strict 模式下的裸字符串等）属于客户端错误，返回 400 而不是 500
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: '请求体不是合法的 JSON' });
  }
  console.error('未捕获的路由错误:', err);
  res.status(500).json({ error: '服务器内部错误，详情见服务端日志' });
});

app.listen(PORT, () => {
  data.reload();
  // 学习数据每日滚动快照（保留 7 份），长期不重启的进程由定时器兜底
  const snap = snapshotDaily();
  if (snap) console.log('已创建学习数据每日快照:', path.relative(__dirname, snap));
  setInterval(snapshotDaily, 6 * 3600 * 1000).unref();
  const { errors, warnings } = validate();
  console.log(`英语学习库: http://localhost:${PORT}`);
  console.log(`题库 ${data.getQuestions().length} 题 · 课程 ${data.getLessons().length} 课`);
  if (warnings.length) console.log(`⚠️  数据警告 ${warnings.length} 条（运行 npm run validate 查看）`);
  if (errors.length) console.error(`❌ 数据错误 ${errors.length} 条（运行 npm run validate 查看）`);
});
