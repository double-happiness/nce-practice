'use strict';
// 情景对话 / 学习活动接口回归（离线补传去重 / 记录时间 / stats 路由）：node scripts/test-dialogue-sync.js
// 隔离：进程内挂载 routes/dialogue.js、routes/activity.js，并把 lib/profile 的 file() 指到系统临时目录，
// 不读写 data/profiles 下任何真实学习数据；结束后删除临时目录。

require('./isolate-profiles'); // 须在加载 lib/ 之前
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const profile = require('../lib/profile');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'nce-dialogue-sync-'));
profile.file = (name) => path.join(TMP, name);

const router = require('../routes/dialogue');
const activityRouter = require('../routes/activity');

const readJ = (name, fb) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(TMP, name), 'utf8'));
  } catch (e) {
    return fb;
  }
};
const attempts = () => readJ('dialogues.json', { attempts: [] }).attempts;
const completed = (id) => readJ('dialogues.json', { completed: {} }).completed[id];
const activityLog = (source = 'dialogue') => readJ('activity.json', { log: [] }).log.filter((e) => e.source === source);
const DAY = 24 * 3600 * 1000;

const DLG = 'dlg-it-01';
const TURN = 5; // 标准答案 "Thanks. That's all from me."
const cid = (s) => ('test' + s + 'x'.repeat(12)).slice(0, 20);

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

let base = '';
async function call(method, url, body) {
  const r = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() };
}

test('GET /dialogue/stats 不再被 /dialogue/:id 截走', async () => {
  const r = await call('GET', '/api/dialogue/stats');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(typeof r.body.total, 'number');
  assert.ok(r.body.completedMap && typeof r.body.completedMap === 'object');
  const d = await call('GET', `/api/dialogue/${DLG}`);
  assert.strictEqual(d.status, 200);
  const miss = await call('GET', '/api/dialogue/no-such-dialogue');
  assert.strictEqual(miss.status, 404);
});

test('服务端按原文重判：缩写展开判对', async () => {
  const r = await call('POST', '/api/dialogue/grade', {
    id: DLG, turn: TURN, response: 'Thanks. That is all from me.', clientId: cid('a'),
  });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.correct, true);
  assert.strictEqual(attempts().length, 1);
  assert.strictEqual(activityLog().length, 1);
});

test('同一 clientId 重放只记一次，仍返回判分结果', async () => {
  const r = await call('POST', '/api/dialogue/grade', {
    id: DLG, turn: TURN, response: 'Thanks. That is all from me.', clientId: cid('a'),
  });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.duplicate, true);
  assert.strictEqual(r.body.correct, true);
  assert.strictEqual(attempts().length, 1);
  assert.strictEqual(activityLog().length, 1);
});

test('错句返回 srsKey；离线作答按 clientTs 落账（attempts 与 activity）', async () => {
  const ts = Date.now() - 3600 * 1000;
  const r = await call('POST', '/api/dialogue/grade', {
    id: DLG, turn: TURN, response: 'I have no idea', clientId: cid('b'), clientTs: ts,
  });
  assert.strictEqual(r.body.correct, false);
  assert.strictEqual(r.body.srsKey, `dlg:${DLG}#${TURN}`);
  const last = attempts().at(-1);
  assert.strictEqual(last.ts, ts);
  assert.strictEqual(last.correct, false);
  assert.strictEqual(activityLog().at(-1).ts, ts);
});

test('clientTs 超前或非法时用服务器时间', async () => {
  const before = Date.now();
  await call('POST', '/api/dialogue/grade', {
    id: DLG, turn: TURN, response: 'x', clientId: cid('c'), clientTs: Date.now() + 86400000,
  });
  await call('POST', '/api/dialogue/grade', {
    id: DLG, turn: TURN, response: 'x', clientId: cid('d'), clientTs: 'abc',
  });
  const list = attempts().slice(-2);
  for (const a of list) assert.ok(a.ts >= before && a.ts <= Date.now() + 10, `ts=${a.ts}`);
});

test('clientTs 早于 90 天用服务器时间，90 天内按 clientTs（规则见 lib/client-ts.js）', async () => {
  const old = Date.now() - 91 * DAY;
  const recent = Date.now() - 89 * DAY;
  const before = Date.now();
  await call('POST', '/api/dialogue/grade', { id: DLG, turn: TURN, response: 'x', clientId: cid('old'), clientTs: old });
  const a = attempts().at(-1);
  assert.ok(a.ts >= before && a.ts <= Date.now() + 10, `91 天前应改用服务器时间，ts=${a.ts}`);
  await call('POST', '/api/dialogue/grade', { id: DLG, turn: TURN, response: 'x', clientId: cid('recent'), clientTs: recent });
  assert.strictEqual(attempts().at(-1).ts, recent);
  assert.strictEqual(activityLog().at(-1).ts, recent);
});

test('activity/log：clientTs 规则与情景对话一致，同一 clientId 只记一次', async () => {
  const ts = Date.now() - 2 * 3600 * 1000;
  const body = { correct: true, source: 'dictation', clientId: cid('act1'), clientTs: ts };
  const r1 = await call('POST', '/api/activity/log', body);
  const r2 = await call('POST', '/api/activity/log', body);
  assert.strictEqual(r1.status, 200);
  assert.strictEqual(r2.body.duplicate, true);
  assert.strictEqual(activityLog('dictation').length, 1);
  assert.strictEqual(activityLog('dictation')[0].ts, ts);
  const before = Date.now();
  // 超前 1 分钟（时钟偏差容忍内）→ 截到当前；字符串 / 91 天前 → 服务器时间
  for (const [i, clientTs] of [Date.now() + 60000, String(ts), Date.now() - 91 * DAY].entries()) {
    await call('POST', '/api/activity/log', { correct: false, source: 'dictation', clientId: cid(`act2${i}`), clientTs });
  }
  for (const e of activityLog('dictation').slice(1)) {
    assert.ok(e.ts >= before && e.ts <= Date.now(), `应落在服务器当前时间，ts=${e.ts}`);
  }
  const bad = await call('POST', '/api/activity/log', { correct: true, source: 'hack' });
  assert.strictEqual(bad.status, 400);
  assert.ok(bad.body.error);
});

test('不带 clientId 的老调用方保持原行为（每次都记）', async () => {
  const n = attempts().length;
  await call('POST', '/api/dialogue/grade', { id: DLG, turn: TURN, response: 'x' });
  await call('POST', '/api/dialogue/grade', { id: DLG, turn: TURN, response: 'x' });
  assert.strictEqual(attempts().length, n + 2);
});

test('非法 turn / 未知对话仍返回 4xx JSON', async () => {
  const a = await call('POST', '/api/dialogue/grade', { id: DLG, turn: 99, response: 'x', clientId: cid('e') });
  assert.strictEqual(a.status, 400);
  assert.ok(a.body.error);
  const b = await call('POST', '/api/dialogue/grade', { id: 'nope', turn: 1, response: 'x', clientId: cid('f') });
  assert.strictEqual(b.status, 404);
});

test('complete：同一 clientId 重放只记一次', async () => {
  const body = { id: DLG, correct: 2, total: 3, clientId: cid('g') };
  const r1 = await call('POST', '/api/dialogue/complete', body);
  const r2 = await call('POST', '/api/dialogue/complete', body);
  assert.strictEqual(r1.body.count, 1);
  assert.strictEqual(r2.body.duplicate, true);
  assert.strictEqual(completed(DLG).count, 1);
  assert.strictEqual(completed(DLG).last, 67);
});

test('complete：补传的旧记录只加次数和最佳，不覆盖最近一次', async () => {
  const prev = completed(DLG);
  const r = await call('POST', '/api/dialogue/complete', {
    id: DLG, correct: 3, total: 3, clientId: cid('h'), clientTs: prev.ts - 60000,
  });
  assert.strictEqual(r.status, 200);
  const cur = completed(DLG);
  assert.strictEqual(cur.count, 2);
  assert.strictEqual(cur.best, 100);
  assert.strictEqual(cur.last, prev.last);
  assert.strictEqual(cur.ts, prev.ts);
});

test('stats 汇总补传后的记录', async () => {
  const r = await call('GET', '/api/dialogue/stats');
  assert.strictEqual(r.body.total, attempts().length);
  assert.strictEqual(r.body.completedMap[DLG].count, 2);
});

test('grade：作答超过 1000 字符或不是字符串返回 400 JSON，且不记录', async () => {
  const n = attempts().length;
  const long = await call('POST', '/api/dialogue/grade', {
    id: DLG, turn: TURN, response: '!'.repeat(80000) + 'x', clientId: cid('long1'),
  });
  assert.strictEqual(long.status, 400);
  assert.ok(/过长/.test(long.body.error), long.body.error);
  const over = await call('POST', '/api/dialogue/grade', { id: DLG, turn: TURN, response: 'a'.repeat(1001) });
  assert.strictEqual(over.status, 400);
  for (const bad of [123, ['Thanks.'], { t: 1 }, true]) {
    const r = await call('POST', '/api/dialogue/grade', { id: DLG, turn: TURN, response: bad });
    assert.strictEqual(r.status, 400, `response=${JSON.stringify(bad)}`);
    assert.ok(r.body.error);
  }
  assert.strictEqual(attempts().length, n, '被拒的作答不记 attempts');
  const edge = await call('POST', '/api/dialogue/grade', { id: DLG, turn: TURN, response: 'a'.repeat(1000) });
  assert.strictEqual(edge.status, 200, '恰好 1000 字符可以提交');
  const skip = await call('POST', '/api/dialogue/grade', { id: DLG, turn: TURN });
  assert.strictEqual(skip.status, 200, '缺省 response 按空作答判错');
  assert.strictEqual(skip.body.correct, false);
  assert.strictEqual(attempts().length, n + 2);
});

test('complete：对话不存在返回 404，correct / total 非法返回 400，均不记录', async () => {
  const before = readJ('dialogues.json', { completed: {} }).completed;
  const miss = await call('POST', '/api/dialogue/complete', { id: 'no-such-dialogue', correct: 1, total: 1 });
  assert.strictEqual(miss.status, 404);
  assert.ok(miss.body.error);
  const proto = await call('POST', '/api/dialogue/complete', { id: '__proto__', correct: 1, total: 1 });
  assert.strictEqual(proto.status, 404);
  const objId = await call('POST', '/api/dialogue/complete', { id: { x: 1 }, correct: 1, total: 1 });
  assert.strictEqual(objId.status, 404);
  const noId = await call('POST', '/api/dialogue/complete', { correct: 1, total: 1 });
  assert.strictEqual(noId.status, 400);
  const bad = [
    {}, // 缺 correct / total
    { correct: 1 },
    { correct: -1, total: 2 },
    { correct: 1.5, total: 2 },
    { correct: '1', total: 2 },
    { correct: 1, total: '2' },
    { correct: 1, total: null },
    { correct: 1, total: -1 },
    { correct: 3, total: 2 }, // correct > total
    { correct: 0, total: 4 }, // dlg-it-01 只有 3 句练习
    { correct: 1e9, total: 1e9 },
  ];
  for (const b of bad) {
    const r = await call('POST', '/api/dialogue/complete', { id: DLG, ...b, clientId: cid('cbad') });
    assert.strictEqual(r.status, 400, `body=${JSON.stringify(b)} 实际 ${r.status}`);
    assert.ok(r.body.error);
  }
  assert.deepStrictEqual(readJ('dialogues.json', { completed: {} }).completed, before, '非法请求不改动完成记录');
  // 400 的那次不占用 clientId；边界值正常入账：total=0（整轮没判出分）、total=练习轮数
  const zero = await call('POST', '/api/dialogue/complete', { id: DLG, correct: 0, total: 0, clientId: cid('cbad') });
  assert.strictEqual(zero.status, 200);
  assert.ok(!zero.body.duplicate);
  const full = await call('POST', '/api/dialogue/complete', { id: DLG, correct: 3, total: 3 });
  assert.strictEqual(full.status, 200);
  assert.strictEqual(completed(DLG).count, before[DLG].count + 2);
});

// 让某个档案文件写不进去：在它的位置建同名目录（rename 覆盖目录会抛 EISDIR），fn 结束后恢复
async function withUnwritable(name, fn) {
  const target = path.join(TMP, name);
  const backup = `${target}.bak`;
  if (fs.existsSync(target)) fs.renameSync(target, backup);
  fs.mkdirSync(target);
  const origError = console.error;
  console.error = () => {}; // 写失败日志是预期内的，测试输出里不刷屏
  try {
    await fn();
  } finally {
    console.error = origError;
    fs.rmSync(target, { recursive: true, force: true });
    for (const f of fs.readdirSync(TMP)) if (f.startsWith(`${name}.tmp.`)) fs.rmSync(path.join(TMP, f), { force: true });
    if (fs.existsSync(backup)) fs.renameSync(backup, target);
  }
}

test('去重表写失败时 grade / complete / activity 仍返回 200，记录照常落盘', async () => {
  await withUnwritable('client-ids.json', async () => {
    const n = attempts().length;
    const g = await call('POST', '/api/dialogue/grade', { id: DLG, turn: TURN, response: 'x', clientId: cid('rm1') });
    assert.strictEqual(g.status, 200, JSON.stringify(g.body));
    assert.strictEqual(g.body.correct, false);
    assert.strictEqual(attempts().length, n + 1);
    const countBefore = completed(DLG).count;
    const c = await call('POST', '/api/dialogue/complete', { id: DLG, correct: 1, total: 2, clientId: cid('rm2') });
    assert.strictEqual(c.status, 200, JSON.stringify(c.body));
    assert.strictEqual(completed(DLG).count, countBefore + 1);
    const actBefore = activityLog('words').length;
    const a = await call('POST', '/api/activity/log', { correct: true, source: 'words', clientId: cid('rm3') });
    assert.strictEqual(a.status, 200, JSON.stringify(a.body));
    assert.strictEqual(activityLog('words').length, actBefore + 1);
  });
});

test('grade：attempts 已落盘后学习活动写失败也返回 200', async () => {
  const n = attempts().length;
  await withUnwritable('activity.json', async () => {
    const g = await call('POST', '/api/dialogue/grade', { id: DLG, turn: TURN, response: 'x', clientId: cid('rm4') });
    assert.strictEqual(g.status, 200, JSON.stringify(g.body));
  });
  assert.strictEqual(attempts().length, n + 1);
  const again = await call('POST', '/api/dialogue/grade', { id: DLG, turn: TURN, response: 'x', clientId: cid('rm4') });
  assert.strictEqual(again.body.duplicate, true, '去重表照常登记，重放不再重复记录');
});

(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  app.use('/api', activityRouter);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  let pass = 0;
  let fail = 0;
  try {
    for (const t of tests) {
      try {
        await t.fn();
        pass++;
        console.log(`ok ${t.name}`);
      } catch (e) {
        fail++;
        console.error(`FAIL ${t.name}\n  ${e.message}`);
      }
    }
  } finally {
    server.close();
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(`\n情景对话接口测试：${pass} 通过，${fail} 失败`);
  if (fail) process.exitCode = 1;
})();
