'use strict';
/*
 * POST /api/grade 的答案项容错 —— 接口测试
 *
 * 运行：node scripts/test-grade-answers.js      有失败时退出码 1
 *
 * 覆盖：answers 里混有 null、数字、字符串等非对象项时跳过这些项，不 500；对象项照常判分并记进度。
 *   （修复前 answers:[null] 会在 routes/core.js 的 item.id 处抛 TypeError → 500。）
 *
 * 【隔离】进程内起一个只挂 routes/core.js 的 express（随机空闲端口），先用 lib/profile 新建临时档案并切过去，
 *   所有判分都写在临时档案里；finally 里切回原档案 → remove 临时档案（移入 data/profiles/.trash/）
 *   → 删掉 .trash 里属于它的目录 → 关闭服务。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const { PROFILES_DIR } = require('./isolate-profiles'); // 须在加载 lib/ 之前
const profile = require('../lib/profile');
const data = require('../lib/data');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

let BASE = '';
async function post(url, body) {
  const res = await fetch(BASE + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  let json = null;
  try { json = JSON.parse(raw); } catch (_) { /* 非 JSON 留给断言处理 */ }
  return { status: res.status, body: json, raw };
}
async function get(url) {
  const res = await fetch(BASE + url);
  return { status: res.status, body: await res.json() };
}

const realId = () => data.getQuestions().find((q) => q.book === 1).id;

test('answers 只有 null：200，total 为 0，不记进度', async () => {
  const r = await post('/api/grade', { answers: [null] });
  assert.strictEqual(r.status, 200, `期望 200，实际 ${r.status} ${r.raw.slice(0, 200)}`);
  assert.strictEqual(r.body.total, 0);
  assert.deepStrictEqual(r.body.results, []);
  const p = await get('/api/progress');
  assert.strictEqual(p.status, 200);
  assert.strictEqual(p.body.totalAttempts, 0);
});

test('非对象项与对象项混在一起：跳过非对象项，对象项照常判分并记进度', async () => {
  const id = realId();
  const r = await post('/api/grade', {
    answers: [null, 5, 'x', true, [], { id: 'no-such-question', response: 'a' }, { id, response: '' }],
  });
  assert.strictEqual(r.status, 200, `期望 200，实际 ${r.status} ${r.raw.slice(0, 200)}`);
  assert.strictEqual(r.body.total, 1);
  assert.strictEqual(r.body.results[0].id, id);
  const p = await get('/api/progress');
  assert.strictEqual(p.body.totalAttempts, 1);
});

test('answers 不是数组时仍是 400（行为不变）', async () => {
  const r = await post('/api/grade', { answers: 'abc' });
  assert.strictEqual(r.status, 400);
  assert.deepStrictEqual(r.body, { error: 'answers 必须是数组' });
});

function cleanupTrash(tempId) {
  const trash = path.join(PROFILES_DIR, '.trash');
  if (!fs.existsSync(trash)) return;
  for (const name of fs.readdirSync(trash)) {
    if (name.startsWith(`${tempId}-`)) fs.rmSync(path.join(trash, name), { recursive: true, force: true });
  }
  if (fs.readdirSync(trash).length === 0) fs.rmdirSync(trash);
}

async function main() {
  let server = null;
  let passed = 0;
  let failed = 0;
  const origId = profile.currentId();
  const created = profile.create(`grade-test-${Math.random().toString(36).slice(2, 8)}`, '🧪');
  if (!created.ok) {
    console.error(`✗ 新建临时档案失败：${created.error}`);
    process.exit(1);
  }
  try {
    const app = express();
    app.use(express.json());
    app.use('/api', require('../routes/core'));
    server = await new Promise((resolve, reject) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
      s.once('error', reject);
    });
    BASE = `http://127.0.0.1:${server.address().port}`;
    console.log(`原档案 ${origId}，临时档案 ${created.id}\n`);
    for (const t of tests) {
      try {
        await t.fn();
        passed++;
        console.log(`✓ ${t.name}`);
      } catch (e) {
        failed++;
        console.log(`✗ ${t.name}`);
        console.log(`    ${String(e.message).split('\n').join('\n    ')}`);
      }
    }
  } catch (e) {
    failed++;
    console.error(`✗ 启动阶段出错：${e.stack || e.message}`);
  } finally {
    const sw = profile.switchTo(origId);
    if (!sw.ok) console.error(`!! 切回原档案失败：${sw.error}，请手动切回 ${origId}`);
    else {
      const rm = profile.remove(created.id);
      if (!rm.ok) console.error(`!! 删除临时档案失败：${rm.error}（id=${created.id}）`);
      cleanupTrash(created.id);
    }
    if (server) server.close();
  }
  console.log(`\n共 ${passed + failed} 项：通过 ${passed}，失败 ${failed}`);
  process.exit(failed ? 1 : 0);
}

main();
