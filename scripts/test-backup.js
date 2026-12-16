'use strict';
/*
 * 数据备份 —— 接口集成测试（依据 docs/design/ios-standalone-app-20261216.md §10.1、§14.3 T2）
 *
 * 运行：node scripts/test-backup.js      有失败时退出码 1
 *
 * 覆盖：
 *   - 导出包含 exams（阶段测验历次成绩），内容与 /exam/history 一致；
 *   - /backup/info 带 exams 计数；
 *   - 导入新格式备份能写回 exams；
 *   - 导入旧格式备份（data 里没有 exams 键）不会清空现有 exams；
 *   - exams 结构不对（exams.exams 不是数组）时整键跳过、保留现有数据，/stats/training 不 500；
 *   - 导出 → 导入往返后 exams 不变。
 *
 * 【隔离方案】与 scripts/test-ielts-api.js 相同：lib/profile.js 的数据目录写死为 <repo>/data/profiles，
 *   所以启动服务（随机空闲端口）后先记下原档案 id，再 POST /api/profile/create 新建临时档案（会自动切过去），
 *   之后所有读写都落在临时档案；finally 里切回原档案 → remove 临时档案（移入 data/profiles/.trash/）
 *   → 删掉 .trash 里属于它的目录 → 杀掉服务进程。
 *   注意：若脚本被 kill -9 等硬杀，finally 不会执行，当前档案会停在临时档案上，需手动切回。
 */

const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PROFILES_DIR = path.join(ROOT, 'data', 'profiles');
const READY_LINE = '英语学习库: http://localhost:';

// ---------- 小工具 ----------
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

let BASE = '';
async function api(method, url, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + url, opts);
  const raw = await res.text();
  let json = null;
  try { json = JSON.parse(raw); } catch (_) { /* 非 JSON 留给断言处理 */ }
  return { status: res.status, body: json, raw, headers: res.headers };
}
const get = (u) => api('GET', u);
const post = (u, b) => api('POST', u, b);

const isOk = (r, msg) => {
  assert.strictEqual(r.status, 200, `${msg || ''} 期望 200，实际 ${r.status} ${r.raw.slice(0, 300)}`);
  assert.ok(r.body !== null, `${msg || ''} 应返回 JSON`);
  return r.body;
};

// ---------- 服务进程 ----------
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function startServer(port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`服务 30 秒内未就绪，输出：\n${out}`));
    }, 30000);
    child.stdout.on('data', (b) => {
      out += b.toString();
      if (!settled && out.includes(READY_LINE)) {
        settled = true;
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.stderr.on('data', (b) => { out += b.toString(); });
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`服务提前退出（code ${code}），输出：\n${out}`));
    });
    child.once('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
  });
}

// ---------- 共享上下文 ----------
const ctx = { origId: null, tempId: null, exported: null };

// 造一条与 routes/exam.js 写入结构一致的测验记录（{ts,scope,total,correct,accuracy,passed,durationSec}）
function fakeExam(i) {
  const total = 10;
  const correct = 5 + (i % 5);
  const accuracy = Math.round((correct / total) * 100);
  return {
    ts: Date.UTC(2026, 10, 1 + i, 8, 0, 0),
    scope: { book: 1, lessonMin: 1, lessonMax: 10 },
    total,
    correct,
    accuracy,
    passed: accuracy >= 60,
    durationSec: 300 + i,
  };
}

async function examHistory() {
  const b = isOk(await get('/api/exam/history?limit=1000'), 'exam/history');
  assert.ok(Array.isArray(b.exams), 'exam/history 应返回 exams 数组');
  return b.exams;
}
async function exportBackup() {
  const r = await get('/api/backup/export');
  const b = isOk(r, 'backup/export');
  assert.strictEqual(b.app, 'nce');
  assert.strictEqual(b.version, 1, '备份格式 version 应保持 1（向后兼容）');
  assert.ok(b.data && typeof b.data === 'object', '导出应含 data 对象');
  return b;
}
async function importBackup(payload) {
  return isOk(await post('/api/backup/import', payload), 'backup/import');
}
const sortedTs = (list) => list.map((e) => e.ts).sort((a, b) => a - b);

// =====================================================================
// 用例（按顺序执行，后一个依赖前一个留下的状态）
// =====================================================================
test('新档案：info.exams 不存在，导出的 exams 为空对象兜底', async () => {
  const info = isOk(await get('/api/backup/info'), 'backup/info');
  assert.ok(info.exams, 'info 应含 exams 项');
  assert.strictEqual(info.exams.exists, false);
  const b = await exportBackup();
  assert.ok(Object.prototype.hasOwnProperty.call(b.data, 'exams'), '导出 data 应含 exams 键');
  assert.deepStrictEqual(b.data.exams, {});
});

test('真实交卷一次后：导出含 exams，内容与 /exam/history 一致；info 计数为 1', async () => {
  const gen = isOk(await get('/api/exam/generate?book=1&count=3'), 'exam/generate');
  assert.ok(gen.questions.length > 0, '题库里应能组出第 1 册的卷');
  const answers = gen.questions.map((q) => ({ id: q.id, response: '' }));
  isOk(await post('/api/exam/submit', { answers, durationSec: 42, scope: { book: 1 } }), 'exam/submit');

  const hist = await examHistory();
  assert.strictEqual(hist.length, 1);
  const b = await exportBackup();
  assert.ok(b.data.exams && Array.isArray(b.data.exams.exams), '导出的 exams 应为 { exams: [] } 结构');
  assert.strictEqual(b.data.exams.exams.length, 1);
  assert.deepStrictEqual(b.data.exams.exams[0], hist[0]);
  assert.strictEqual(b.data.exams.exams[0].durationSec, 42);

  const info = isOk(await get('/api/backup/info'));
  assert.deepStrictEqual(info.exams, { exists: true, count: 1 });
  ctx.exported = b;
});

test('导入新格式备份：exams 被写回（覆盖为备份里的 3 条），info 计数随之变化', async () => {
  const payload = JSON.parse(JSON.stringify(ctx.exported));
  payload.data.exams = { exams: [fakeExam(1), fakeExam(2), fakeExam(3)] };
  const r = await importBackup(payload);
  assert.ok(r.ok);
  assert.ok(r.restored.includes('exams'), `restored 应含 exams：${JSON.stringify(r)}`);

  const hist = await examHistory();
  assert.strictEqual(hist.length, 3);
  assert.deepStrictEqual(sortedTs(hist), sortedTs(payload.data.exams.exams));
  const info = isOk(await get('/api/backup/info'));
  assert.deepStrictEqual(info.exams, { exists: true, count: 3 });
});

test('导入旧格式备份（没有 exams 键）：不清空现有 exams，其他键照常恢复', async () => {
  const before = await examHistory();
  assert.strictEqual(before.length, 3);
  const payload = JSON.parse(JSON.stringify(ctx.exported));
  delete payload.data.exams;
  const r = await importBackup(payload);
  assert.ok(r.ok);
  assert.ok(!r.restored.includes('exams'), '旧格式备份不应恢复 exams');
  assert.ok(!r.skipped.includes('exams'), '旧格式备份里没有 exams，也不应算作 skipped');
  assert.ok(r.restored.includes('progress'), `旧格式备份的其他键应照常恢复：${JSON.stringify(r)}`);

  const after = await examHistory();
  assert.deepStrictEqual(after, before, '导入旧备份后 exams 应原样保留');
});

test('exams 结构不对（exams.exams 不是数组 / 整体是数组）：整键跳过，现有数据保留，统计接口不 500', async () => {
  const before = await examHistory();
  for (const bad of [{ exams: 'oops' }, { exams: { a: 1 } }, [fakeExam(9)], null]) {
    const payload = { app: 'nce', version: 1, data: { exams: bad } };
    const r = await importBackup(payload);
    assert.ok(r.skipped.includes('exams'), `坏结构 ${JSON.stringify(bad)} 应被跳过：${JSON.stringify(r)}`);
    assert.ok(!r.restored.includes('exams'));
  }
  assert.deepStrictEqual(await examHistory(), before);
  isOk(await get('/api/stats/training'), 'stats/training');
});

test('导出 → 导入往返：exams 与导入前一致', async () => {
  const before = await examHistory();
  const b = await exportBackup();
  assert.strictEqual(b.data.exams.exams.length, before.length);
  const r = await importBackup(b);
  assert.ok(r.restored.includes('exams'));
  assert.deepStrictEqual(await examHistory(), before);
});

test('导入 exams 为 {}（来源档案还没测过）：按覆盖语义清空，history 为空、不报错', async () => {
  const r = await importBackup({ app: 'nce', version: 1, data: { exams: {} } });
  assert.ok(r.restored.includes('exams'));
  assert.deepStrictEqual(await examHistory(), []);
  const info = isOk(await get('/api/backup/info'));
  assert.deepStrictEqual(info.exams, { exists: true, count: 0 });
  isOk(await get('/api/stats/training'), 'stats/training');
});

// =====================================================================
// 主流程
// =====================================================================
function cleanupTrash(tempId) {
  const trash = path.join(PROFILES_DIR, '.trash');
  if (!fs.existsSync(trash)) return;
  for (const name of fs.readdirSync(trash)) {
    if (name.startsWith(`${tempId}-`)) fs.rmSync(path.join(trash, name), { recursive: true, force: true });
  }
  if (fs.readdirSync(trash).length === 0) fs.rmdirSync(trash);
}

async function main() {
  let child = null;
  let failed = 0;
  let passed = 0;
  const failures = [];
  const killChild = () => { if (child && !child.killed) child.kill('SIGTERM'); };
  process.on('SIGINT', () => { killChild(); process.exit(130); });

  try {
    const port = await freePort();
    child = await startServer(port);
    BASE = `http://127.0.0.1:${port}`;
    console.log(`服务已就绪：${BASE}`);

    // 隔离：先记原档案，再建临时档案（create 会自动切换过去）
    const list = isOk(await get('/api/profile/list'), 'profile/list');
    ctx.origId = list.current;
    const name = `backup-test-${Math.random().toString(36).slice(2, 8)}`;
    const created = isOk(await post('/api/profile/create', { name, emoji: '🧪' }), 'profile/create');
    ctx.tempId = created.id;
    const now = isOk(await get('/api/profile/list'));
    assert.strictEqual(now.current, ctx.tempId, '应已切换到临时档案');
    console.log(`原档案 ${ctx.origId}，临时档案 ${ctx.tempId}\n`);

    for (const t of tests) {
      try {
        await t.fn();
        passed++;
        console.log(`✓ ${t.name}`);
      } catch (e) {
        failed++;
        failures.push({ name: t.name, msg: e.message });
        console.log(`✗ ${t.name}`);
        console.log(`    ${String(e.message).split('\n').join('\n    ')}`);
      }
    }
  } catch (e) {
    failed++;
    failures.push({ name: '(启动/隔离阶段)', msg: e.stack || e.message });
    console.error(`✗ 启动/隔离阶段出错：${e.stack || e.message}`);
  } finally {
    // 清理：切回原档案 -> 删除临时档案 -> 清 .trash -> 杀服务
    try {
      if (BASE && ctx.origId) {
        const sw = await post('/api/profile/switch', { id: ctx.origId });
        if (sw.status !== 200) console.error(`!! 切回原档案失败：${sw.raw}，请手动切回 ${ctx.origId}`);
        if (ctx.tempId && sw.status === 200) {
          const rm = await post('/api/profile/remove', { id: ctx.tempId });
          if (rm.status !== 200) console.error(`!! 删除临时档案失败：${rm.raw}（id=${ctx.tempId}）`);
          cleanupTrash(ctx.tempId);
        }
      }
    } catch (e) {
      console.error(`!! 清理出错：${e.message}（原档案 ${ctx.origId}，临时档案 ${ctx.tempId}）`);
      failed++;
    }
    killChild();
  }

  console.log(`\n共 ${passed + failed} 项：通过 ${passed}，失败 ${failed}`);
  if (failures.length) {
    console.log('失败清单：');
    for (const f of failures) console.log(`  - ${f.name}`);
  }
  process.exit(failed ? 1 : 0);
}

main();
