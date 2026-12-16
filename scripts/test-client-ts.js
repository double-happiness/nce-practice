'use strict';
// 离线补传 clientTs 落账规则（lib/client-ts.js）单元测试：node scripts/test-client-ts.js
// 纯函数测试，不读写任何文件。

const assert = require('node:assert');
const { recordTime, MAX_AGE_MS, MAX_SKEW_MS } = require('../lib/client-ts');

const NOW = Date.UTC(2026, 11, 16, 4, 0, 0);
const DAY = 24 * 3600 * 1000;

const cases = [
  // [说明, clientTs, 期望]
  ['缺失', undefined, NOW],
  ['null', null, NOW],
  ['数字字符串（前端只发数值）', String(NOW - 1000), NOW],
  ['空串', '', NOW],
  ['布尔', true, NOW],
  ['数组', [NOW - 1000], NOW],
  ['对象', { ts: NOW - 1000 }, NOW],
  ['NaN', NaN, NOW],
  ['Infinity', Infinity, NOW],
  ['-Infinity', -Infinity, NOW],
  ['0（1970 年）', 0, NOW],
  ['负数', -1, NOW],
  ['2021 年（设备时钟被重置到过去）', Date.UTC(2021, 0, 1), NOW],
  ['1 小时前', NOW - 3600 * 1000, NOW - 3600 * 1000],
  ['89 天前', NOW - 89 * DAY, NOW - 89 * DAY],
  ['恰好 90 天前（含边界）', NOW - MAX_AGE_MS, NOW - MAX_AGE_MS],
  ['90 天前再早 1 毫秒', NOW - MAX_AGE_MS - 1, NOW],
  ['91 天前', NOW - 91 * DAY, NOW],
  ['等于服务器时间', NOW, NOW],
  ['超前 1 毫秒 → 截到当前', NOW + 1, NOW],
  ['超前 5 分钟（含边界）→ 截到当前', NOW + MAX_SKEW_MS, NOW],
  ['超前 5 分钟再多 1 毫秒 → 不可信', NOW + MAX_SKEW_MS + 1, NOW],
  ['超前 1 天 → 不可信', NOW + DAY, NOW],
  ['小数毫秒取整', NOW - 1000.4, NOW - 1000],
];

let pass = 0;
let fail = 0;
for (const [name, input, expected] of cases) {
  try {
    const got = recordTime(input, NOW);
    assert.strictEqual(got, expected, `期望 ${expected}，实际 ${got}`);
    assert.ok(Number.isInteger(got), '结果必须是整数毫秒');
    pass++;
  } catch (e) {
    fail++;
    console.error(`FAIL ${name}\n  ${e.message}`);
  }
}

// 不传 now 时用 Date.now()
try {
  const before = Date.now();
  const got = recordTime(undefined);
  assert.ok(got >= before && got <= Date.now(), `缺省 now 应为当前时间，实际 ${got}`);
  const ago = Date.now() - 60000;
  assert.strictEqual(recordTime(ago), ago);
  pass++;
} catch (e) {
  fail++;
  console.error(`FAIL 缺省 now\n  ${e.message}`);
}

console.log(`clientTs 落账规则测试：${pass} 通过，${fail} 失败`);
if (fail) process.exitCode = 1;
