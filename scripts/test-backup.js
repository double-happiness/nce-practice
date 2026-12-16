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
 *   - 导出 → 导入往返后 exams 不变；
 *   - 导入前逐键校验结构：exams 项为 null / 没有数值 ts、progress.attempts 不是数组等坏结构整键跳过，
 *     响应带 skippedReasons；现有数据不变，读接口与判分都不 500；合格的键照常导入（部分导入）；
 *   - 来自空档案的备份（各键都是 {}）补默认值后导入，读接口不 500；
 *   - 先校验后写：把临时档案的 words.json 换成目录让写入中途失败，响应为 500 JSON，
 *     列出已覆盖 / 失败 / 未写的键，排在失败键之后的坏键也出现在 skippedReasons 里。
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

// 读当前档案学习数据的 GET 接口：导入任何备份后都不应 500（覆盖 FIELD_RULES 里各键的读取方）
const READ_ENDPOINTS = [
  '/api/progress', '/api/wrong',
  '/api/stats/overview', '/api/stats/grammar', '/api/stats/recommend', '/api/stats/lesson', '/api/stats/training',
  '/api/exam/history', '/api/srs/due', '/api/srs/stats', '/api/vocab/stars',
  '/api/words/list?book=1&q=ab', '/api/words/stats', '/api/transform/stats', '/api/dialogue/stats',
  '/api/plan/overview', '/api/badges', '/api/vocab-test/overview', '/api/vocab-test/trend',
  '/api/listen-vocab/history', '/api/read-vocab/history', '/api/global-vocab/history',
  '/api/ielts/profile', '/api/ielts/summary', '/api/ielts/weakness', '/api/ielts/mocks', '/api/ielts/external-tests',
  '/api/ielts/history?type=writing', '/api/ui-state', '/api/backup/info', '/api/backup/export',
];
async function assertReadsOk(when) {
  const bad = [];
  for (const url of READ_ENDPOINTS) {
    const r = await get(url);
    if (r.status !== 200 || r.body === null) bad.push(`${url} → ${r.status} ${r.raw.slice(0, 120)}`);
  }
  assert.deepStrictEqual(bad, [], `${when}：这些读接口出错`);
}
// 用题库里的一道真题走一遍判分（写 progress 的路径：attempts.push、perQuestion[id].seen++、wrong[id]）
async function gradeOnce() {
  const q = isOk(await get('/api/questions?book=1&limit=1'), 'questions').questions[0];
  assert.ok(q && q.id, '题库里应有第 1 册的题');
  return isOk(await post('/api/grade', { answers: [{ id: q.id, response: '' }] }), 'grade');
}
// 导入一份只含 data 的备份，断言这些键被跳过且给出原因、没有任何键被恢复
async function expectSkipped(data, keys) {
  const r = await importBackup({ app: 'nce', version: 1, data });
  assert.deepStrictEqual(r.restored, [], `不应恢复任何键：${JSON.stringify(r)}`);
  assert.deepStrictEqual(r.skipped.slice().sort(), keys.slice().sort(), `跳过的键不对：${JSON.stringify(r)}`);
  for (const k of keys) {
    assert.strictEqual(typeof r.skippedReasons[k], 'string', `${k} 应有跳过原因：${JSON.stringify(r)}`);
    assert.ok(r.skippedReasons[k].length > 0);
  }
  return r;
}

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

test('复现：exams.exams 的项是 null 或 ts 不是数字时整键跳过并给出原因，/stats/training 与 /exam/history 不 500', async () => {
  await importBackup({ app: 'nce', version: 1, data: { exams: { exams: [fakeExam(1), fakeExam(2)] } } });
  const before = await examHistory();
  assert.strictEqual(before.length, 2);
  for (const bad of [[null, null], [{ ts: '1' }], [fakeExam(3), 5], [{ total: 10 }]]) {
    const r = await expectSkipped({ exams: { exams: bad } }, ['exams']);
    assert.match(r.skippedReasons.exams, /^exams\.exams\[\d+\] 应为带数值 ts 的对象$/, r.skippedReasons.exams);
  }
  assert.deepStrictEqual(await examHistory(), before, '跳过后现有成绩应原样保留');
  isOk(await get('/api/stats/training'), 'stats/training');
});

test('复现：progress.attempts 不是数组时整键跳过，/progress 不 500、原有记录保留', async () => {
  await gradeOnce();
  const before = isOk(await get('/api/progress'), 'progress');
  assert.ok(before.totalAttempts >= 1);
  const r = await expectSkipped({ progress: { attempts: 'zzz' } }, ['progress']);
  assert.strictEqual(r.skippedReasons.progress, 'progress.attempts 应为数组');
  assert.deepStrictEqual(isOk(await get('/api/progress'), 'progress'), before);
});

test('各键的典型坏结构都被拦下：现有数据一字不变，所有读接口与判分仍正常', async () => {
  const BAD = {
    progress: [{ attempts: [null] }, { attempts: [], wrong: [], perQuestion: {} }, { perQuestion: { q1: null } }, { perQuestion: { q1: 5 } }, { wrong: null }],
    srs: [{ items: null }, { items: [] }, { items: { a: null } }, { items: { a: 3 } }],
    vocab: [{ stars: {} }, { stars: [null] }, { stars: ['apple'] }],
    plan: ['x', [], null, 3],
    words: [{ states: null }, { states: [] }, { states: { a: 1 } }, { extras: { a: null } }, { extras: 'x' }],
    transforms: [{ attempts: {}, perStep: {} }, { attempts: [], perStep: null }, { attempts: [null], perStep: {} }, { attempts: [], perStep: { k: 3 } }],
    ui: [[1], 'x'],
    activity: [{ log: 'x' }, { log: [null] }],
    'listen-vocab': [{ tests: [null] }],
    'read-vocab': [{ tests: {} }],
    'global-vocab': [{ tests: [1] }],
    dialogues: [{ attempts: [], completed: null }, { attempts: [null], completed: {} }, { attempts: 'x', completed: {} }, { attempts: [], completed: { d1: 2 } }],
    ielts: [{ writings: {} }, { profile: [] }, { listenings: 'x' }, { manualDone: null }],
    exams: [{ exams: [{ ts: 'x' }] }, { exams: null }],
  };
  const before = (await exportBackup()).data;
  for (const [key, list] of Object.entries(BAD)) {
    for (const bad of list) {
      const r = await expectSkipped({ [key]: bad }, [key]);
      assert.ok(r.skippedReasons[key].startsWith(key), `原因应以键名开头：${r.skippedReasons[key]}`);
    }
  }
  assert.deepStrictEqual((await exportBackup()).data, before, '坏备份不应改动任何现有数据');
  await assertReadsOk('拦下坏备份后');
  await gradeOnce();
});

test('合格与不合格的键在同一份备份里：合格的照常导入，不合格的列在 skipped / skippedReasons', async () => {
  const r = await importBackup({
    app: 'nce',
    version: 1,
    data: { vocab: { stars: [{ word: 'apple', cn: '苹果' }] }, srs: { items: null }, exams: { exams: [fakeExam(5)] }, unknown: 1 },
  });
  assert.deepStrictEqual(r.restored, ['vocab', 'exams']);
  assert.deepStrictEqual(r.skipped, ['srs']);
  assert.deepStrictEqual(Object.keys(r.skippedReasons), ['srs']);
  assert.strictEqual(r.skippedReasons.srs, 'srs.items 应为对象');
  const stars = isOk(await get('/api/vocab/stars'), 'vocab/stars');
  assert.deepStrictEqual(stars.words.map((s) => s.word), ['apple']);
  assert.deepStrictEqual(sortedTs(await examHistory()), [fakeExam(5).ts]);
});

test('来自空档案的备份（每个键都是 {}）：全部导入，缺的必需字段补默认值，读接口与判分都不 500', async () => {
  const data = Object.fromEntries(Object.keys((await exportBackup()).data).map((k) => [k, {}]));
  const r = await importBackup({ app: 'nce', version: 1, data });
  assert.deepStrictEqual(r.skipped, [], JSON.stringify(r));
  assert.deepStrictEqual(r.restored.slice().sort(), Object.keys(data).sort());
  const after = (await exportBackup()).data;
  assert.deepStrictEqual(after.progress, { attempts: [], wrong: {}, perQuestion: {} });
  assert.deepStrictEqual(after.srs, { items: {} });
  assert.deepStrictEqual(after.transforms, { attempts: [], perStep: {} });
  assert.deepStrictEqual(after.dialogues, { attempts: [], completed: {} });
  assert.deepStrictEqual(after.words, { states: {} });
  assert.deepStrictEqual(after.exams, {}, 'exams 的读取方自带兜底，{} 原样写回');
  const prog = isOk(await get('/api/progress'), 'progress');
  assert.strictEqual(prog.totalAttempts, 0);
  await assertReadsOk('导入空档案备份后');
  await gradeOnce();
  assert.strictEqual(isOk(await get('/api/progress')).totalAttempts, 1);
});

test('先校验后写：写到一半失败时返回 500 JSON，列出已覆盖 / 失败 / 未写的键；排在失败键之后的坏键也已校验', async () => {
  // 让 words.json 变成一个目录：writeJSONAtomic 的 rename 会失败（EISDIR），模拟写入中途出错
  const profileDir = path.join(PROFILES_DIR, ctx.tempId);
  const blocker = path.join(profileDir, 'words.json');
  await importBackup({ app: 'nce', version: 1, data: { exams: { exams: [fakeExam(6)] }, transforms: { attempts: [], perStep: {} } } });
  const examsBefore = await examHistory();
  const transformsBefore = (await exportBackup()).data.transforms;
  fs.rmSync(blocker, { recursive: true, force: true });
  fs.mkdirSync(blocker);
  fs.writeFileSync(path.join(blocker, 'keep'), 'x');
  try {
    const r = await post('/api/backup/import', {
      app: 'nce',
      version: 1,
      data: {
        // KEYS 顺序：progress, srs, vocab, plan, words, transforms, ..., dialogues, ielts, exams
        progress: { attempts: [], wrong: {}, perQuestion: {} },
        srs: { items: null }, // 坏：排在失败键之前
        vocab: { stars: [{ word: 'banana' }] },
        words: { states: {} }, // 写入会失败
        transforms: { attempts: [{ id: 't1', kind: 'x', correct: true, ts: 1 }], perStep: {} },
        dialogues: { attempts: 'x', completed: {} }, // 坏：排在失败键之后，先校验后写时同样会被列出
        exams: { exams: [fakeExam(7)] },
      },
    });
    assert.strictEqual(r.status, 500, `应返回 500：${r.raw.slice(0, 300)}`);
    assert.ok(r.body, `500 也应是 JSON：${r.raw.slice(0, 300)}`);
    assert.strictEqual(r.body.ok, false);
    assert.deepStrictEqual(r.body.restored, ['progress', 'vocab']);
    assert.strictEqual(r.body.failed, 'words');
    assert.deepStrictEqual(r.body.notWritten, ['transforms', 'exams']);
    assert.deepStrictEqual(r.body.skipped, ['srs', 'dialogues']);
    assert.deepStrictEqual(Object.keys(r.body.skippedReasons).sort(), ['dialogues', 'srs']);
    assert.ok(r.body.error.includes('words') && r.body.error.includes('快照'), r.body.error);
    // 失败键之后的键没有被写
    assert.deepStrictEqual(await examHistory(), examsBefore);
    assert.deepStrictEqual((await exportBackup()).data.transforms, transformsBefore);
    // 失败之前的键已经覆盖
    assert.deepStrictEqual(isOk(await get('/api/vocab/stars')).words.map((s) => s.word), ['banana']);
  } finally {
    fs.rmSync(blocker, { recursive: true, force: true });
    for (const name of fs.readdirSync(profileDir)) {
      if (name.startsWith('words.json.tmp.')) fs.rmSync(path.join(profileDir, name), { force: true });
    }
  }
  // 障碍移除后同一份合格数据可以正常导入
  const ok = await importBackup({ app: 'nce', version: 1, data: { words: { states: {} } } });
  assert.deepStrictEqual(ok.restored, ['words']);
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
