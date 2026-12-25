'use strict';
// 闯关语法索引和薄弱点：全部由 path.json 的记录现算，不写任何文件

const content = require('./learning-path');
const progress = require('./learning-path-progress');

const WEAK_BELOW = 85; // 正确率（%）低于它算薄弱，和巩固单元进主线的标准一致
const MIN_ANSWERS = 8; // 做题太少时正确率没有参考价值
const MAX_WEAK = 10;

// [编号, 名称, 匹配语法标签的正则]。从上往下取第一个匹配的，所以窄的写在前面
const GROUPS = [
  ['passive', '被动与使役', /被动|使役|something done|it is said/],
  ['conditional', '条件句与虚拟语气', /条件|虚拟|wish|as if|even if/],
  ['modal', '情态动词', /情态|have to|had better|able to|could|need to|would rather|prefer/],
  ['perfect', '完成时', /完成/],
  ['past', '过去时', /一般过去时|过去进行时|used to 表|^used to$|表过去习惯/],
  ['future', '将来时', /将来|be going to|表示意图/],
  ['present', '现在时', /一般现在时|现在进行时|频率副词/],
  ['nonfinite', '不定式、动名词与分词', /不定式|动名词|非谓语|分词|to do|too\.\.\.to|enough|spend time|with 复合/],
  ['emphasis', '强调与倒装', /倒装|强调|形式主语/],
  ['clause', '从句与转述', /从句|间接|同位语|whether|no matter/],
  ['link', '连词与衔接', /连词|连接|并列|让步|状语|despite|in spite of|that$|对比/],
  ['compare', '形容词、副词与比较', /比较|最高级|as\.\.\.as|形容词|人物描写/],
  ['noun', '名词、冠词与数量', /名词|冠词|可数|数量|some\/any|所有格/],
  ['pronoun', '代词与归属', /代词|所属|this\/that/],
  ['phrase', '动词搭配与短语动词', /短语动词|搭配|be used to/],
  ['preposition', '介词', /介词/],
  ['sentence', '基本句型与提问', /be动词|疑问句|祈使句|there be|双重否定/],
  ['other', '用词辨析与其他', /./],
];
// 很多要点都带的标签，只有没有更具体的标签时才用它分组
const GENERIC = new Set(['疑问句', '词汇辨析', '时态', '介词', '形容词']);

function groupOf(tags) {
  const ordered = [...tags.filter((tag) => !GENERIC.has(tag)), ...tags.filter((tag) => GENERIC.has(tag))];
  const tag = ordered[0] || '其他';
  return GROUPS.find(([, , pattern]) => pattern.test(tag))[0];
}

const percent = ({ correct, total }) => Math.round((correct / total) * 100);
const unitIdOf = (id) => id.slice(0, id.indexOf('.'));

/** 每个 ref 只看最近一次：重做对了就不再算薄弱 */
function latestRuns(runs) {
  return new Map(runs.map((run) => [run.ref, run])); // runs 已按时间排序，后面的覆盖前面的
}

/** 一条记录里属于本单元的题，去掉混进来的旧句复习题 */
function ownResult(run) {
  const review = new Set(run.review);
  const reviewWrong = run.wrong.filter((id) => review.has(id)).length;
  const total = Math.max(0, run.total - review.size);
  return { total, correct: Math.min(total, Math.max(0, run.correct - (review.size - reviewWrong))) };
}

function weakUnits(latest) {
  const byUnit = new Map();
  for (const run of latest.values()) {
    const unit = content.getUnit(unitIdOf(run.ref));
    if (!unit) continue;
    const isLesson = unit.lessonRefs.includes(run.ref);
    if (!isLesson && run.ref !== unit.challengeRef && !unit.grammar.some((point) => point.id === run.ref)) continue; // 故事考的是读懂，不算
    const own = ownResult(run);
    if (!own.total) continue;
    const entry = byUnit.get(unit.id) || { unit, correct: 0, total: 0, worst: null };
    entry.correct += own.correct;
    entry.total += own.total;
    if (isLesson && (!entry.worst || percent(own) < percent(entry.worst))) entry.worst = { ...own, ref: run.ref };
    byUnit.set(unit.id, entry);
  }
  const { units } = content.getCatalog();
  return [...byUnit.values()]
    .filter((entry) => entry.total >= MIN_ANSWERS && percent(entry) < WEAK_BELOW)
    .sort((a, b) => a.correct / a.total - b.correct / b.total || a.unit.index - b.unit.index)
    .slice(0, MAX_WEAK)
    .map(({ unit, correct, total, worst }) => {
      const source = content.grammarUnits(unit).find((item) => item.grammar.length);
      const practice = units.find((item) => item.practiceOf.includes(unit.id) && !item.lessonRefs.every((ref) => latest.has(ref)));
      return {
        unitId: unit.id,
        title: unit.title,
        cefr: unit.cefr,
        accuracy: percent({ correct, total }),
        wrong: total - correct,
        total,
        redo: worst ? { ref: worst.ref, title: content.lessonTitle(worst.ref) } : null,
        grammarRef: source ? source.grammar[0].id : null,
        practice: practice ? { unitId: practice.id, title: practice.title } : null,
      };
    });
}

/** { groups: [{ id, title, points }], weak, answered }；answered 为 false 表示还没有任何闯关记录 */
function grammarIndex() {
  const { runs } = progress.load();
  const latest = latestRuns(runs);
  const groups = new Map(GROUPS.map(([id, title]) => [id, { id, title, points: [] }]));
  for (const unit of content.getCatalog().units) {
    if (unit.kind !== 'core' || !unit.grammar.length) continue;
    const tags = new Map(content.loadGrammarPoints(unit.id).map((point) => [point.id, Array.isArray(point.related) ? point.related : []]));
    for (const point of unit.grammar) {
      const run = latest.get(point.id);
      groups.get(groupOf(tags.get(point.id) || [])).points.push({
        id: point.id,
        title: point.title,
        unitId: unit.id,
        unitTitle: unit.title,
        cefr: unit.cefr,
        tags: tags.get(point.id) || [],
        result: run ? { correct: run.correct, total: run.total } : null,
      });
    }
  }
  return { groups: [...groups.values()].filter((group) => group.points.length), weak: weakUnits(latest), answered: runs.length > 0 };
}

module.exports = { grammarIndex, groupOf };
