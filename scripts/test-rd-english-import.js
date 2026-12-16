'use strict';
// 研发英语导入回归：node scripts/test-rd-english-import.js [研发英语仓库目录]（有失败时退出码 1）
// 1. 解析单测：scripts/fixtures/rd-english/ 下 3 个真实源文件片段 + 1 个复习日片段，
//    以及行尾中文拆分、角色规范化、翻译补充文件合并与报错
// 2. 已导入数据 data/dialogues/rd-*.json：780 组、72 条链、链不跨场景、每组有学习者轮次、
//    学习者 en / cn 非空、服务端判分（lib/dialogue-grade）对标准答案判对
// 3. 传入源目录（参数或环境变量 RD_ENGLISH_DIR）时：重新解析源目录，核对与已导入数据一致（只读，不写文件）
// 不读写 data/profiles；补充文件报错用例写在系统临时目录，结束后删除。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJSON } = require('../lib/store');
const { CATEGORIES, CATEGORY_GROUP, LEARNER_ROLE } = require('../lib/dialogue-meta');
const { isDialogueTurnCorrect } = require('../lib/dialogue-grade');
const rd = require('./import-rd-english');

const ROOT = path.join(__dirname, '..');
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'rd-english');
const FIXTURE_CN_DIR = path.join(__dirname, 'fixtures', 'rd-english-cn');
const DLG_DIR = path.join(ROOT, 'data', 'dialogues');
const EXPECTED_DIALOGUES = 780;
const EXPECTED_CHAINS = 72;

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL ${label}${detail ? '：' + detail : ''}`);
  }
}
function throws(label, fn, pattern) {
  try {
    fn();
    check(label, false, '没有抛错');
  } catch (e) {
    check(label, !pattern || pattern.test(e.message), e.message);
  }
}
const byId = (list) => new Map(list.map((d) => [d.id, d]));

// ---------- 1. 解析单测 ----------
(function unitHelpers() {
  const nested = rd.splitTrailingCn(
    'Can the payment API also return the currency, like AED?（支付接口也能返回币种吗，比如 AED（阿联酋迪拉姆）？）'
  );
  check('行尾中文：中文里套括号也能拆对', nested.en === 'Can the payment API also return the currency, like AED?' &&
    nested.cn === '支付接口也能返回币种吗，比如 AED（阿联酋迪拉姆）？', JSON.stringify(nested));
  const bare = rd.splitTrailingCn('Hi! I just **joined** the platform team.');
  check('行尾中文：没有中文时 cn 为空', bare.cn === '' && bare.en === 'Hi! I just **joined** the platform team.');
  throws('行尾中文：括号不配对报错', () => rd.splitTrailingCn('Hello）'), /不配对/);
  check('plain 去掉加粗并压缩空白', rd.plain('  It is **almost   done**. ') === 'It is almost done.');

  const role = (label) => rd.parseRoleLabel(label);
  check('角色：你 → You', role('你').role === LEARNER_ROLE && role('你').note === '');
  check('角色：你（今天，在同一个线程里）→ You + 备注',
    role('你（今天，在同一个线程里）').role === LEARNER_ROLE && role('你（今天，在同一个线程里）').note === '今天，在同一个线程里');
  check('角色：Priya（PM）→ Priya (PM)', role('Priya（PM）').role === 'Priya (PM)');
  check('角色：同事 → Colleague', role('同事').role === 'Colleague');
  check('角色：Ahmed（tech lead，前天）→ Tech Lead + 备注',
    role('Ahmed（tech lead，前天）').role === 'Ahmed (Tech Lead)' && role('Ahmed（tech lead，前天）').note === '前天');
  check('角色：Fatima（Tech Lead）大小写统一', role('Fatima（Tech Lead）').role === 'Fatima (Tech Lead)');
  check('角色：前台（电话）→ Receptionist (Phone)', role('前台（电话）').role === 'Receptionist (Phone)');
  check('角色：Mr. Khalid（房东）', role('Mr. Khalid（房东）').role === 'Mr. Khalid (Landlord)');
  check('角色：只有名字保持原样', role('Sara').role === 'Sara');
  throws('角色：未知中文身份报错', () => role('Bob（宇航员）'), /IDENTITY_EN/);
  throws('角色：未知无名角色报错', () => role('宇航员'), /BARE_ROLE_EN/);

  check('复习日（没有今日 N 句）解析为空', rd.parseDayMarkdown('# Day 07\n\n## 本周复习\n\n1. 我刚加入平台组。\n').length === 0);
  const okBlock = '## 今日 10 句\n\n### 1. **Hi**.\n你好。\n\n**场景**：打招呼。\n\n> - **同事**：Hi!（嗨！）\n> - **你**：**Hi**.\n';
  check('最小合法片段可解析', rd.parseDayMarkdown(okBlock).length === 1);
  throws('对话后夹了无法识别的行报错（带行号）', () => rd.parseDayMarkdown(okBlock + '多出来的一行\n', 'x.md'), /^x\.md:10: /);
  throws('缺场景报错', () => rd.parseDayMarkdown(okBlock.replace('**场景**：打招呼。\n', '')), /缺少「\*\*场景\*\*：」/);
  throws('句子编号不连续报错', () => rd.parseDayMarkdown(okBlock.replace('### 1.', '### 2.')), /句子编号应为 1/);
  check('今日一节之外的 ### 不当句子', rd.parseDayMarkdown(okBlock + '\n## 复习\n\n### 1. Not a sentence\n').length === 1);
})();

(function fixtureDays() {
  const { days, skipped } = rd.readSourceDays(FIXTURE_DIR);
  check('片段：识别 3 个新句日、跳过 1 个复习日', days.map((d) => d.day).join() === '22,34,48' && skipped.join() === '7',
    `days=${days.map((d) => d.day)} skipped=${skipped}`);
  check('片段：每天 2 句、中文主题取自文件名', days.every((d) => d.sentences.length === 2) && days[1].topicCn === '确认致歉催办');
  const d48 = days[2].sentences[0];
  check('片段：「**对话**（…）：」写法记下对话场合', d48.setting === '会议室，每周 1:1 开场', d48.setting);
  check('片段：要点说明不当中文翻译', d48.cn === '总体来说，事情进展得挺顺利的。', d48.cn);

  // 不带补充文件、不允许缺失：3 行扩展台词缺中文，cn 为空
  const strict = rd.buildDialogues(days, new Map(), { allowMissing: false });
  check('片段：生成 6 组对话', strict.dialogues.length === 6);
  check('片段：缺 3 行扩展台词的中文',
    strict.missing.map((m) => `${m.day}-${m.sentence}`).join() === '22-1,22-2,34-1', JSON.stringify(strict.missing.map((m) => m.en)));
  check('片段：与句子一致的重点行用句子中文', strict.stats.keyExact === 3, JSON.stringify(strict.stats));

  const loose = rd.buildDialogues(days, new Map(), { allowMissing: true });
  const m = byId(loose.dialogues);
  const d2201 = m.get('dlg-rd-d22-01');
  check('片段：id / 场景 / 链字段', d2201 && d2201.category === 'rdhelp' && d2201.chain.id === 'rd-day22' &&
    d2201.chain.part === 1 && d2201.chain.parts === 2 && d2201.chain.titleCn === '研发英语 Day 22：道歉与解释' &&
    d2201.chain.title === 'R&D English Day 22: Apologizing and Explaining', JSON.stringify(d2201 && d2201.chain));
  check('片段：title / titleCn 用该句英文（去 **）和中文', d2201.title === 'Sorry, my mistake.' && d2201.titleCn === '抱歉，是我搞错了。');
  check('片段：只写名字的 Sara 沿用 Sara (Colleague)', d2201.roles.join('|') === 'You|Sara (Colleague)' &&
    d2201.turns[2].role === 'Sara (Colleague)', d2201.roles.join('|'));
  check('片段：--allow-missing 时扩展行暂用句子中文', d2201.turns[1].cn === '抱歉，是我搞错了。' && d2201.turns[1].en === 'Oh! Sorry, my mistake.');
  const d3401 = m.get('dlg-rd-d34-01');
  check('片段：其他角色的时间备注加在 cn 前', d3401.turns[0].role === 'Arjun (Colleague)' && d3401.turns[0].cn === '（周一）这周我会改登录接口。',
    JSON.stringify(d3401.turns[0]));
  check('片段：学习者时间备注加在 cn 前', d3401.turns[1].role === LEARNER_ROLE && d3401.turns[1].cn === '（周三）API 改动有进展了吗？',
    JSON.stringify(d3401.turns[1]));
  check('片段：场景带 Day 前缀与对话场合', m.get('dlg-rd-d48-01').scene ===
    '（研发英语 Day 48）每周 1:1 刚开始，经理问你最近怎么样，你先给一个整体判断。（会议室，每周 1:1 开场）', m.get('dlg-rd-d48-01').scene);

  // 带补充文件：3 行全部补上，与句子一致那条不使用
  const cn = rd.loadCnSupplement(FIXTURE_CN_DIR);
  const full = rd.buildDialogues(days, cn, { allowMissing: false });
  const fm = byId(full.dialogues);
  check('补充文件：缺失清零', full.missing.length === 0 && full.stats.keySupplemented === 3, JSON.stringify(full.stats));
  check('补充文件：en 带 ** 也能匹配', fm.get('dlg-rd-d22-01').turns[1].cn === '哦！抱歉，是我搞错了。');
  check('补充文件：时间备注仍加在前面', fm.get('dlg-rd-d34-01').turns[1].cn === '（周三）嗨 Arjun！API 改动有进展了吗？');
  check('补充文件：与句子一致的行不用补充', fm.get('dlg-rd-d34-02').turns[2].cn === '我的错，链接发错了。这个才是对的。' &&
    full.usedCnKeys.size === 3 && cn.size === 4);
  const files = rd.groupByFile(full.dialogues);
  check('分片：按场景拆文件', Object.keys(files).join() === 'rd-help.json,rd-teamwork.json', Object.keys(files).join());
  check('分片：目录不存在时补充表为空', rd.loadCnSupplement(path.join(os.tmpdir(), 'rd-english-cn-not-exist-' + process.pid)).size === 0);

  // 补充文件格式错误 / 同一行给了不同中文
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-english-cn-'));
  try {
    fs.writeFileSync(path.join(tmp, 'a.json'), JSON.stringify([{ day: 22, sentence: 1, en: 'Oh! Sorry, my mistake.', cn: '甲' }]));
    fs.writeFileSync(path.join(tmp, 'b.json'), JSON.stringify([{ day: 22, sentence: 1, en: 'Oh! Sorry, **my mistake**.', cn: '乙' }]));
    throws('补充文件：同一行 cn 不一致报错', () => rd.loadCnSupplement(tmp), /cn 不一致/);
    fs.writeFileSync(path.join(tmp, 'b.json'), JSON.stringify([{ day: '22', sentence: 1, en: 'x', cn: 'y' }]));
    throws('补充文件：day 不是整数报错', () => rd.loadCnSupplement(tmp), /须为整数/);
    fs.writeFileSync(path.join(tmp, 'b.json'), '{ not json');
    throws('补充文件：非法 JSON 报错', () => rd.loadCnSupplement(tmp), /不是合法 JSON/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();

// ---------- 2. 已导入数据 ----------
function loadImported() {
  const files = fs.readdirSync(DLG_DIR).filter((f) => /^rd-.+\.json$/.test(f)).sort();
  const list = [];
  for (const f of files) {
    const arr = readJSON(path.join(DLG_DIR, f), null);
    check(`已导入：${f} 是数组`, Array.isArray(arr));
    if (Array.isArray(arr)) list.push(...arr);
  }
  return { files, list };
}

const imported = loadImported();
(function importedData() {
  const { files, list } = imported;
  const expectedFiles = rd.SCENES.map((s) => s.file).sort();
  check('已导入：分片文件与 SCENES 一致', files.join() === expectedFiles.join(), files.join());
  check(`已导入：${EXPECTED_DIALOGUES} 组对话`, list.length === EXPECTED_DIALOGUES, String(list.length));
  check('已导入：id 唯一且都以 dlg-rd- 开头', new Set(list.map((d) => d.id)).size === list.length && list.every((d) => /^dlg-rd-d\d{2}-\d{2}$/.test(d.id)));

  const chains = new Map();
  let learnerTurns = 0;
  let gradeFail = 0;
  const problems = [];
  for (const d of list) {
    if (!CATEGORIES[d.category] || CATEGORY_GROUP[d.category] !== 'rd') problems.push(`${d.id}: 场景 ${d.category} 不在研发英语大类下`);
    if (d.roles[0] !== LEARNER_ROLE) problems.push(`${d.id}: roles 第一个不是学习者`);
    const turnRoles = new Set(d.turns.map((t) => t.role));
    if ([...turnRoles].some((r) => !d.roles.includes(r)) || d.roles.some((r) => !turnRoles.has(r))) problems.push(`${d.id}: roles 与轮次角色不一致`);
    if (/[㐀-鿿（）]/.test(d.roles.join(''))) problems.push(`${d.id}: 角色名里有中文：${d.roles.join(', ')}`);
    if (/\*\*|`/.test(JSON.stringify(d))) problems.push(`${d.id}: 残留 Markdown 标记`);
    if (!d.title || !d.titleCn || !d.scene) problems.push(`${d.id}: title / titleCn / scene 为空`);

    const learner = d.turns.filter((t) => t.role === LEARNER_ROLE);
    if (!learner.length) problems.push(`${d.id}: 没有学习者轮次`);
    for (const t of learner) {
      learnerTurns++;
      if (!String(t.en || '').trim() || !String(t.cn || '').trim()) problems.push(`${d.id}: 学习者轮次 en / cn 为空`);
      // 用服务端判分规则检查：说出标准答案必须判对
      if (!isDialogueTurnCorrect(t, t.en)) {
        gradeFail++;
        problems.push(`${d.id}: 标准答案判错：${t.en}`);
      }
    }
    for (const t of d.turns) {
      if (!String(t.en || '').trim() || !String(t.cn || '').trim()) problems.push(`${d.id}: 轮次 en / cn 为空（${t.role}）`);
    }

    const c = d.chain || {};
    if (!chains.has(c.id)) chains.set(c.id, { parts: c.parts, nums: [], cats: new Set() });
    const g = chains.get(c.id);
    g.nums.push(c.part);
    g.cats.add(d.category);
    if (g.parts !== c.parts) problems.push(`${d.id}: chain.parts 与同链其他环不一致`);
  }
  check(`已导入：${EXPECTED_CHAINS} 条对话链`, chains.size === EXPECTED_CHAINS, String(chains.size));
  for (const [id, g] of chains) {
    const nums = g.nums.slice().sort((a, b) => a - b);
    if (nums.join() !== Array.from({ length: g.parts }, (_, i) => i + 1).join()) problems.push(`${id}: 环号不连续`);
    if (g.cats.size !== 1) problems.push(`${id}: 对话链跨了场景 ${[...g.cats].join(', ')}`);
  }
  check('已导入：逐组检查（角色 / 中英文 / 链 / 判分）无问题', problems.length === 0,
    problems.slice(0, 10).join('；') + (problems.length > 10 ? ` ……共 ${problems.length} 条` : ''));
  check('已导入：学习者标准答案全部判对', gradeFail === 0, `${gradeFail} 条判错`);

  const sample = list.find((d) => d.id === 'dlg-rd-d08-01');
  const keyTurn = sample && sample.turns.find((t) => t.role === LEARNER_ROLE);
  check('判分：缩写展开也判对', !!keyTurn && isDialogueTurnCorrect(keyTurn, 'Yes, it is done.'), keyTurn && keyTurn.en);
  check('判分：意思不同判错', !!keyTurn && !isDialogueTurnCorrect(keyTurn, 'No, it is not done yet.'));
  console.log(`已导入：${list.length} 组对话、${chains.size} 条链、学习者台词 ${learnerTurns} 行`);
})();

// ---------- 3. 与源目录一致（可选） ----------
(function sourceConsistency() {
  const srcDir = process.argv[2] || process.env.RD_ENGLISH_DIR || '';
  if (!srcDir) {
    console.log('未传源目录（参数或 RD_ENGLISH_DIR），跳过「与源目录一致」检查');
    return;
  }
  const { days } = rd.readSourceDays(path.resolve(srcDir));
  const built = rd.buildDialogues(days, rd.loadCnSupplement(), { allowMissing: true });
  check(`源目录：${EXPECTED_CHAINS} 个新句日`, days.length === EXPECTED_CHAINS, String(days.length));
  const got = byId(imported.list);
  const diff = built.dialogues.filter((d) => JSON.stringify(d) !== JSON.stringify(got.get(d.id)));
  check('源目录：重新解析结果与已导入数据一致（不一致请重新导入）',
    diff.length === 0 && built.dialogues.length === imported.list.length, diff.slice(0, 5).map((d) => d.id).join(', '));
  console.log(`源目录：学习者扩展行缺翻译 ${built.missing.length} 行（已导入数据里暂用句子翻译）`);
})();

console.log(`\n研发英语导入测试：${passed} 通过，${failed} 失败`);
if (failed) process.exitCode = 1;
