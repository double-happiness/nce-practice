'use strict';
// 两台设备同步的三方合并（纯函数）。lib/backup-merge.js 只看两边现在的数据，分不清「这边新加的」和「那边删掉的」；
// 这里多拿一份 base（两边上次一致时的数据）来分辨：
//   - 学习记录：照旧两边都留（backup-merge 的规则）；
//   - 能取消的东西（收藏、已掌握、打卡、外部任务打勾、剑雅成绩）：base 里有、一边没了，就是那边取消的，两边都取消；
//   - 设置和「上次看到哪」：谁改了用谁的；两边都改了用 a 的。
// 没有 base（第一次同步、换了手机、重装过）时不做任何删除，设置用 a 的。
// 重置刷题进度不算删除：分不清是用户重置还是数据出了问题，宁可保留。
const { mergeModule } = require('./backup-merge');
const { KEYS, isPlainObject } = require('./backup-check');
const { normKey } = require('./dict');

const objectOr = (v) => (isPlainObject(v) ? v : {});
const arrayOr = (v) => (Array.isArray(v) ? v : []);

// 和键的顺序无关的内容比较
function same(x, y) {
  if (x === y) return true;
  if (x === null || y === null || typeof x !== 'object' || typeof y !== 'object') return false;
  if (Array.isArray(x) !== Array.isArray(y)) return false;
  const kx = Object.keys(x).filter((k) => x[k] !== undefined);
  const ky = Object.keys(y).filter((k) => y[k] !== undefined);
  return kx.length === ky.length && kx.every((k) => Object.prototype.hasOwnProperty.call(y, k) && same(x[k], y[k]));
}

// 三方取值：a 没动过才用 b 的（b 删了就是 undefined）
const pick = (base, a, b) => (same(a, base) ? b : a);

// 按字段取值，返回两边共用的结果
function pickFields(base, a, b, skip = []) {
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (skip.includes(k)) continue;
    const v = pick(base[k], a[k], b[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// base 里有、但有一边已经没有的键：视为在那一边取消了
function removedKeys(base, a, b, keyOf) {
  const ka = new Set(a.map(keyOf));
  const kb = new Set(b.map(keyOf));
  return new Set(base.map(keyOf).filter((k) => !ka.has(k) || !kb.has(k)));
}

// 从两边的列表里去掉已取消的
function dropFromLists(base, a, b, keyOf) {
  const gone = removedKeys(arrayOr(base), arrayOr(a), arrayOr(b), keyOf);
  const keep = (list) => (Array.isArray(list) ? list.filter((x) => !gone.has(keyOf(x))) : list);
  return [keep(a), keep(b)];
}

// 从两边的对象里去掉已取消的键
function dropFromMaps(base, a, b) {
  const gone = removedKeys(Object.keys(objectOr(base)), Object.keys(objectOr(a)), Object.keys(objectOr(b)), (k) => k);
  const keep = (v) => (isPlainObject(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => !gone.has(k))) : v);
  return [keep(a), keep(b)];
}

const withField = (o, key, v) => {
  const out = { ...o };
  if (v === undefined) delete out[key];
  else out[key] = v;
  return out;
};

// 界面状态里由 backup-merge 按学习成果合并的键；其余都按设置取
const UI_LEARNING = ['nce-viewed-lessons', 'nce-mastered-lessons', 'nce-checkin-lessons', 'dct-best', 'dct-last', 'dct-pos'];

// 每个模块先把「取消」和「设置」处理成两边一致，剩下的交给 backup-merge
const PREPARE = {
  vocab(base, a, b) {
    const [x, y] = dropFromLists(base.stars, a.stars, b.stars, (s) => normKey(s.word));
    return [withField(a, 'stars', x), withField(b, 'stars', y)];
  },
  plan(base, a, b) {
    const v = pickFields(base, a, b);
    return [v, v];
  },
  ui(base, a, b) {
    const settings = pickFields(base, a, b, UI_LEARNING);
    const sides = [{ ...settings }, { ...settings }];
    const put = (key, [x, y]) => {
      if (x !== undefined) sides[0][key] = x;
      if (y !== undefined) sides[1][key] = y;
    };
    // 「已学」只会增加，页面上没有取消，不处理删除
    for (const k of ['nce-viewed-lessons', 'dct-best', 'dct-last']) put(k, [a[k], b[k]]);
    put('nce-mastered-lessons', dropFromLists(base['nce-mastered-lessons'], a['nce-mastered-lessons'], b['nce-mastered-lessons'], String));
    put('nce-checkin-lessons', dropFromMaps(base['nce-checkin-lessons'], a['nce-checkin-lessons'], b['nce-checkin-lessons']));
    if (a['dct-pos'] !== undefined || b['dct-pos'] !== undefined) {
      const pos = pickFields(objectOr(base['dct-pos']), objectOr(a['dct-pos']), objectOr(b['dct-pos']));
      put('dct-pos', [pos, pos]);
    }
    return sides;
  },
  ielts(base, a, b) {
    const profile = pick(base.profile, a.profile, b.profile);
    let x = withField(a, 'profile', profile);
    let y = withField(b, 'profile', profile);
    const [ex, ey] = dropFromLists(base.externalTests, a.externalTests, b.externalTests, (t) => t && t.id);
    x = withField(x, 'externalTests', ex);
    y = withField(y, 'externalTests', ey);
    // 外部任务打勾 { 日期: [任务] }：逐条比较，某一天全取消时那天的键会消失
    const flat = (v) => Object.entries(objectOr(v)).flatMap(([d, ks]) => arrayOr(ks).map((k) => `${d}\n${k}`));
    const gone = removedKeys(flat(base.manualDone), flat(a.manualDone), flat(b.manualDone), (k) => k);
    const keep = (v) => {
      if (!isPlainObject(v)) return v;
      const days = Object.entries(v).map(([d, ks]) => [d, arrayOr(ks).filter((k) => !gone.has(`${d}\n${k}`))]);
      return Object.fromEntries(days.filter(([, ks]) => ks.length));
    };
    return [withField(x, 'manualDone', keep(a.manualDone)), withField(y, 'manualDone', keep(b.manualDone))];
  },
};

/**
 * 合并一个模块，返回合并后的整份数据。a、b 都要先过 lib/backup-check.js 的校验。
 * base 为 null 表示没有上次一致的数据。
 */
function syncModule(key, base, a, b) {
  const prepare = PREPARE[key];
  const [x, y] = base && prepare ? prepare(objectOr(base), objectOr(a), objectOr(b)) : [objectOr(a), objectOr(b)];
  return mergeModule(key, x, y).value;
}

/** 合并全部模块。base 可以为 null；a、b 是 { 键: 数据 }，缺的键视为没有数据 */
function syncAll(base, a, b) {
  const out = {};
  for (const key of KEYS) out[key] = syncModule(key, base ? objectOr(base[key]) : null, a[key], b[key]);
  return out;
}

/** 内容真的不同的键（忽略「没有文件」和「空数据」的区别由调用方决定） */
const changedKeys = (before, after) => KEYS.filter((k) => !same(objectOr(before[k]), objectOr(after[k])));

module.exports = { syncModule, syncAll, changedKeys, same };
