'use strict';
// 学习记录的写入规则（纯函数：不读写文件、不取当前时间）。
// 路由逐条写入（routes/core.js、exam.js、transform.js、srs.js）和备份合并（lib/backup-merge.js）共用，
// 合并后由明细重算的统计因此和线上逐条写入的结果一致；改规则只改这里。

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// 「做过几次、对了几次」的计数：map[key] = { seen, correct }
function bumpTally(map, key, correct) {
  const t = (hasOwn(map, key) && map[key]) || { seen: 0, correct: 0 };
  t.seen++;
  if (correct) t.correct++;
  map[key] = t;
}

/** 一条刷题 / 测验作答 { id, correct } 记入 perQuestion 和 wrong：答对移出错题本，答错次数 +1 */
function tallyQuestion(p, attempt) {
  const { id, correct } = attempt;
  bumpTally(p.perQuestion, id, correct);
  if (correct) delete p.wrong[id];
  else p.wrong[id] = ((hasOwn(p.wrong, id) && p.wrong[id]) || 0) + 1;
}

/** 句型转换的步骤键：练习 id + 第几步 */
function stepKey(id, step) {
  return `${id}#${step}`;
}

/** 一条句型转换作答 { id, step, correct } 记入 perStep */
function tallyStep(db, attempt) {
  bumpTally(db.perStep, stepKey(attempt.id, attempt.step), attempt.correct);
}

// ---- 间隔复习（srs.json 的条目 { step, dueAt, reps, lapses, addedAt }）----
//
// 【不能直接改这三个数】srs.json 没有记「最近一次复习是什么时候」，合并两台设备的进度时，
// lastReviewAt 是用它们从 dueAt 倒推出来的。已经存下来的 dueAt 都是按旧的数算的，一改就全部推错：
// 不报错，但合并会悄悄选错更新的那一边，刚答错的题可能被旧进度盖掉。两台设备版本不同时也一样。
// 要改的话，先让 applyReview 把复习时间存进条目、lastReviewAt 优先用它，没有这个字段的旧条目仍按旧表倒推。
// scripts/test-backup-merge.js 里有一条测试盯着这几个值。
const STEPS = [0, 1, 2, 4, 7, 15, 30, 60]; // 第 n 档隔几天再复习
const DAY = 86400000;
const LAPSE_DELAY = 600000; // 答错后 10 分钟再来一次

/** 复习一次：答对升一档，答错打回第 0 档。直接修改 it */
function applyReview(it, correct, now) {
  it.reps++;
  if (correct) {
    it.step = Math.min(it.step + 1, STEPS.length - 1);
    it.dueAt = now + STEPS[it.step] * DAY;
  } else {
    it.step = 0;
    it.dueAt = now + LAPSE_DELAY;
    it.lapses++;
  }
}

/**
 * 由条目反推最近一次复习的时间：条目没有单独记复习时间，但 dueAt 就是按 applyReview 从那一刻算出来的。
 * 没复习过的返回 null；dueAt 不是数字的坏条目返回 -Infinity（和谁比都算更旧）。
 */
function lastReviewAt(it) {
  const step = Number.isInteger(it.step) ? it.step : 0;
  const reviewed = step > 0 || (Number.isFinite(it.reps) && it.reps > 0);
  if (!reviewed) return null;
  if (!Number.isFinite(it.dueAt)) return -Infinity;
  if (step <= 0) return it.dueAt - LAPSE_DELAY;
  return it.dueAt - STEPS[Math.min(step, STEPS.length - 1)] * DAY;
}

module.exports = { tallyQuestion, tallyStep, stepKey, applyReview, lastReviewAt, STEPS, DAY, LAPSE_DELAY };
