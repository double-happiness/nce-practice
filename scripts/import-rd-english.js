'use strict';

// 研发英语导入：把「研发英语」仓库的每日课程（Markdown）转成情景对话分片 data/dialogues/rd-*.json
// 用法： node scripts/import-rd-english.js <源目录> [--allow-missing]
//        源目录也可用环境变量 RD_ENGLISH_DIR 指定（命令行参数优先）
//
// 源文件：<源目录>/YYYY-MM-DD_DayNN_主题.md，只解析「## 今日 N 句」一节；周复习日没有 `### N.` 句子，自动跳过。
// 每句生成一组对话（id = dlg-rd-dNN-MM），每天一条对话链（chain.id = rd-dayNN，按句序编号），
// 场景按 SCENES 映射，一个场景一个分片文件。
//
// 台词规则：
//   - 每行形如 `> - **角色（身份）**：English（中文）`；en 去掉 ** 与行尾（中文），cn 取行尾括号内的中文
//   - 「你」及「你（昨天）」这类带时间备注的标签一律是学习者 You，备注加在 cn 前面，如「（昨天）……」
//   - 其他角色「Priya（PM）」规范成「Priya (PM)」，中文身份按 IDENTITY_EN / BARE_ROLE_EN 翻成英文，查不到直接报错
//   - 学习者重点行（含加粗、行尾没有中文）：去掉 ** 后与该句英文一致 → cn 用该句中文翻译；
//     多了几个词 → cn 从 data/reference/rd-english-cn/*.json 取（按 day + sentence + en 精确匹配）；
//     补充文件里也没有 → 默认报错退出并列出缺失项，--allow-missing 时暂用该句中文翻译并统计
//
// 输出稳定（按 Day、句号排序），重复运行覆盖旧分片；data/dialogues/rd-*.json 归本脚本所有，
// 本次没有产出的旧 rd-*.json 会被删除。导入后需重建离线包：npm run build:offline-dialogues

const fs = require('fs');
const path = require('path');
const { writeJSONAtomic } = require('../lib/store');
const { CATEGORIES, LEARNER_ROLE } = require('../lib/dialogue-meta');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'data', 'dialogues');
const CN_DIR = path.join(ROOT, 'data', 'reference', 'rd-english-cn');
const OUT_FILE_RE = /^rd-.+\.json$/;
const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})_Day(\d+)_(.+)\.md$/;
const MAX_LIST_SHOWN = 20;

// 场景映射：每天的句子整天放进同一个场景（对话链不跨场景）
const SCENES = [
  { category: 'rdintro', file: 'rd-intro.json', days: [1, 13, 20, 26, 27, 58, 78] },
  { category: 'rdstandup', file: 'rd-standup.json', days: [2, 8, 24, 29, 45] },
  { category: 'rdhelp', file: 'rd-help.json', days: [3, 4, 6, 10, 12, 15, 22, 23, 30, 33, 34, 38, 50, 51, 79] },
  { category: 'rdmeeting', file: 'rd-meeting.json', days: [5, 25, 39, 80] },
  { category: 'rdincident', file: 'rd-incident.json', days: [9, 31, 32, 43] },
  { category: 'rdrelease', file: 'rd-release.json', days: [36, 37, 40, 41, 52] },
  { category: 'rdtech', file: 'rd-tech.json', days: [11, 16, 17, 18, 46, 53, 54] },
  { category: 'rdteamwork', file: 'rd-teamwork.json', days: [44, 47, 48, 55] },
  { category: 'rdonboard', file: 'rd-onboard.json', days: [19, 57, 59, 60, 61, 62, 83] },
  { category: 'rdarrival', file: 'rd-arrival.json', days: [64, 65, 66, 74, 81] },
  { category: 'rdhousing', file: 'rd-housing.json', days: [67, 68, 75] },
  { category: 'rdlife', file: 'rd-life.json', days: [69, 71, 72, 73, 76, 82] },
];

// 对话链英文标题（中文标题取源文件名里的主题）
const DAY_TOPICS_EN = {
  1: 'Self-Introduction',
  2: 'Stand-up Basics',
  3: 'Asking for Help and Saying Thanks',
  4: 'Simple Replies',
  5: "When You Didn't Catch It in a Meeting",
  6: 'Scheduling, Running Late and Taking Leave',
  8: 'Progress Updates',
  9: 'Describing Simple Problems',
  10: 'Checking Understanding',
  11: 'Numbers, Times and Dates',
  12: 'Agreeing and Disagreeing',
  13: 'Small Talk',
  15: 'Buying Time',
  16: 'Saying Tech Words',
  17: 'Spelling Things Out',
  18: 'Short Slack Messages',
  19: 'Desk and Office',
  20: 'Describing Your Work',
  22: 'Apologizing and Explaining',
  23: 'Finding Things and People',
  24: 'Saying How You Are',
  25: 'Online Meetings',
  26: 'Lunch Chat',
  27: 'One-Minute Self-Introduction',
  29: 'Full Stand-up',
  30: 'Blockers and Asking for Support',
  31: 'Bug Symptoms and Repro Steps',
  32: 'Bug Causes and Fix Plans',
  33: 'Slack Requests and Follow-ups',
  34: 'Slack Confirmations, Apologies and Reminders',
  36: 'Writing Code Review Comments',
  37: 'Replying to Code Review',
  38: 'Checking In and Cutting In at Meetings',
  39: 'Wrapping Up Meetings',
  40: 'Tests and CI',
  41: 'Releases and Rollbacks',
  43: 'Production Incidents',
  44: 'Clarifying Requirements',
  45: 'Estimates and Deadlines',
  46: 'Explaining Your Service',
  47: 'Cross-Team Collaboration',
  48: 'One-on-One with Your Manager',
  50: 'Saying No Politely',
  51: 'Giving and Receiving Feedback',
  52: 'PR Descriptions and Emails',
  53: 'Database and Cache Issues',
  54: 'Understanding Different Accents',
  55: 'A Full Workday',
  57: 'First Day at Work',
  58: 'Meeting the Team',
  59: 'Getting to Know the Codebase',
  60: 'Dev Environment and Access',
  61: 'Your First Task',
  62: 'HR and Admin',
  64: 'Arriving at the Airport',
  65: 'Visa Medical and Emirates ID',
  66: 'Bank Account and Transfers',
  67: 'Viewing Apartments',
  68: 'Signing the Lease',
  69: 'Taxis and Getting Around',
  71: 'Supermarket and Shopping',
  72: 'Restaurants and Delivery',
  73: 'Seeing a Doctor',
  74: 'Phone and Internet',
  75: 'Repairs with the Landlord and Building',
  76: 'Ramadan and Local Etiquette',
  78: 'Small Talk at Work',
  79: 'Leave, Sick Days and Overtime',
  80: 'Speaking Up in Meetings',
  81: 'Phone Calls for Errands',
  82: 'Emergencies',
  83: 'First Day, Start to Finish',
};

// 「名字（身份）」里的身份 → 英文。英文身份按小写查（tech lead / Tech Lead 统一成 Tech Lead）
const IDENTITY_EN = {
  同事: 'Colleague',
  新同事: 'New Colleague',
  经理: 'Manager',
  组长: 'Team Lead',
  技术负责人: 'Tech Lead',
  架构师: 'Architect',
  实习生: 'Intern',
  数据分析师: 'Data Analyst',
  设计师: 'Designer',
  测试: 'Tester',
  前端: 'Frontend',
  后端: 'Backend',
  移动端: 'Mobile',
  移动端同事: 'Mobile Dev',
  前端同事: 'Frontend Dev',
  'web 前端': 'Web Frontend',
  'ios 开发': 'iOS Dev',
  'ios 同事': 'iOS Dev',
  'android 开发': 'Android Dev',
  'sre 同事': 'SRE',
  平台组: 'Platform Team',
  数据组: 'Data Team',
  推送组: 'Push Team',
  计费组: 'Billing Team',
  支付组: 'Payments Team',
  用户组: 'User Team',
  搜索组: 'Search Team',
  用户资料组: 'Profile Team',
  网络组: 'Network Team',
  客户端组: 'Client Team',
  客服组: 'Support Team',
  隔壁组: 'Next Team',
  别的组: 'Other Team',
  其他团队: 'Other Team',
  班加罗尔团队: 'Bangalore Team',
  支付组负责人: 'Payments Lead',
  '支付组 tech lead': 'Payments Tech Lead',
  网关负责人: 'Gateway Lead',
  发布负责人: 'Release Manager',
  '隔壁组 lead': 'Next Team Lead',
  行政: 'Admin',
  中介: 'Agent',
  房东: 'Landlord',
  物业: 'Property Office',
  物业前台: 'Front Desk',
  前台: 'Front Desk',
  大楼经理: 'Building Manager',
  客服: 'Support',
  在线客服: 'Online Support',
  快递客服: 'Courier Support',
  客户经理: 'Account Manager',
  搬家公司: 'Movers',
  租车公司: 'Car Rental',
  语言学校: 'Language School',
  维修店: 'Repair Shop',
  体检中心: 'Medical Center',
  清洁公司: 'Cleaning Company',
  理发店: 'Barber',
  家具店: 'Furniture Store',
  组织者: 'Organizer',
  技术员: 'Technician',
  护士: 'Nurse',
  pm: 'PM',
  hr: 'HR',
  it: 'IT',
  qa: 'QA',
  sre: 'SRE',
  dba: 'DBA',
  cto: 'CTO',
  pro: 'PRO',
  devops: 'DevOps',
  mentor: 'Mentor',
  buddy: 'Buddy',
  reviewer: 'Reviewer',
  'tech lead': 'Tech Lead',
  'team lead': 'Team Lead',
  'scrum master': 'Scrum Master',
};

// 没有名字的角色（整段标签）→ 英文
const BARE_ROLE_EN = {
  同事: 'Colleague',
  经理: 'Manager',
  mentor: 'Mentor',
  实习生: 'Intern',
  店员: 'Clerk',
  服务员: 'Waiter',
  收银员: 'Cashier',
  前台: 'Receptionist',
  '前台（电话）': 'Receptionist (Phone)',
  物业前台: 'Front Desk',
  物业维修: 'Maintenance',
  保安: 'Security Guard',
  大楼保安: 'Building Security',
  客服: 'Support',
  '客服（在线聊天）': 'Support (Live Chat)',
  '客服（WhatsApp）': 'Support (WhatsApp)',
  在线客服: 'Online Support',
  银行客服: 'Bank Agent',
  银行接待员: 'Bank Receptionist',
  司机: 'Driver',
  医生: 'Doctor',
  '医生（视频问诊）': 'Doctor (Video Call)',
  护士: 'Nurse',
  药师: 'Pharmacist',
  机场工作人员: 'Airport Staff',
  行李服务柜台: 'Baggage Services',
  '行李服务（电话）': 'Baggage Services (Phone)',
  问讯处工作人员: 'Information Desk',
  入境官员: 'Immigration Officer',
  海关人员: 'Customs Officer',
  柜台职员: 'Counter Clerk',
  工作人员: 'Staff',
  警察: 'Police Officer',
  '999 接线员': '999 Operator',
};

const pad2 = (n) => String(n).padStart(2, '0');

// 去掉 Markdown 加粗 / 行内代码标记并压缩空白
function plain(text) {
  return String(text || '')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const hasCjk = (s) => /[㐀-鿿]/.test(s);

/**
 * 拆出行尾的（中文）：按全角括号配对从行尾往前找，兼容中文里再套括号，
 * 如「…比如 AED（阿联酋迪拉姆）？）」。行尾不是「）」时 cn 为空串。
 */
function splitTrailingCn(text) {
  const s = String(text || '').trim();
  if (!s.endsWith('）')) return { en: s, cn: '' };
  let depth = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    if (s[i] === '）') depth++;
    else if (s[i] === '（' && --depth === 0) {
      return { en: s.slice(0, i).trim(), cn: s.slice(i + 1, -1).trim() };
    }
  }
  throw new Error(`行尾中文括号不配对：${s}`);
}

/**
 * 角色标签 → { role, note }。note 是时间 / 渠道之类的备注（如「昨天」），由调用方加到 cn 前面。
 * 无名字的「同事」「经理」等直接翻成 Colleague / Manager；查不到的标签抛错，避免中文角色名混进数据。
 */
function parseRoleLabel(label) {
  const raw = String(label || '').trim();
  if (raw === '你') return { role: LEARNER_ROLE, note: '' };
  const learner = raw.match(/^你（(.+)）$/);
  if (learner) return { role: LEARNER_ROLE, note: learner[1].trim() };

  if (BARE_ROLE_EN[raw]) return { role: BARE_ROLE_EN[raw], note: '' };

  const named = raw.match(/^([A-Z][A-Za-z.' -]*?)（(.+)）$/);
  if (named) {
    const [identity, ...notes] = named[2].split('，').map((s) => s.trim());
    const identityEn = IDENTITY_EN[identity] || IDENTITY_EN[identity.toLowerCase()];
    if (!identityEn) throw new Error(`未知的角色身份「${identity}」（标签：${raw}），请在 IDENTITY_EN 补上英文`);
    return { role: `${named[1].trim()} (${identityEn})`, note: notes.join('，') };
  }
  // 只有名字（Sara）或英文职位缩写（PM / SRE / QA）
  if (/^[A-Za-z][A-Za-z.' -]*$/.test(raw)) return { role: raw, note: '' };
  throw new Error(`未知的角色标签「${raw}」，请在 BARE_ROLE_EN 补上英文`);
}

/**
 * 解析一天的 Markdown，只看「## 今日 N 句」一节。
 * 返回 [{ n, en, cn, scene, setting, turns: [{ label, text, line }], line }]；周复习日返回空数组。
 * 格式不符（缺中文 / 场景 / 对话、对话中间夹了无法识别的行）直接抛错并带上行号。
 */
function parseDayMarkdown(markdown, where = '<input>') {
  const lines = String(markdown).split(/\r?\n/);
  const sentences = [];
  const fail = (lineNo, msg) => {
    throw new Error(`${where}:${lineNo}: ${msg}`);
  };
  let inSection = false;
  let cur = null;

  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    if (/^## /.test(line)) {
      inSection = /^## 今日 \d+ 句\s*$/.test(line);
      cur = null;
      return;
    }
    if (!inSection) return;

    const head = line.match(/^### (\d+)\. (.+)$/);
    if (head) {
      cur = { n: Number(head[1]), enRaw: head[2].trim(), cn: '', scene: '', setting: '', turns: [], line: lineNo };
      sentences.push(cur);
      return;
    }
    if (/^###/.test(line)) fail(lineNo, '句子标题应为「### N. 英文句子」');
    if (!cur) return;

    const t = line.trim();
    if (!t || /^-{3,}$/.test(t)) return;

    const turn = line.match(/^> - \*\*([^*]+)\*\*：(.*)$/);
    if (turn) {
      cur.turns.push({ label: turn[1].trim(), text: turn[2].trim(), line: lineNo });
      return;
    }
    if (t.startsWith('>')) fail(lineNo, '无法识别的对话行（应为「> - **角色**：台词」）');
    // 对话开始后只允许对话行：其他内容多半是被拆成两行的台词，静默丢掉会让对话缺句
    if (cur.turns.length) fail(lineNo, `第 ${cur.n} 句的对话后出现无法识别的内容`);

    if (!cur.cn) {
      if (/^(- |\*\*)/.test(t)) fail(lineNo, `第 ${cur.n} 句标题下一行应为中文翻译`);
      cur.cn = t;
      return;
    }
    const scene = t.match(/^\*\*场景\*\*：(.+)$/);
    if (scene) {
      cur.scene = scene[1].trim();
      return;
    }
    const setting = t.match(/^\*\*对话\*\*(?:（(.+)）)?：$/);
    if (setting) {
      cur.setting = (setting[1] || '').trim();
      return;
    }
    // 其余是要点说明（「- **词**：…」「**重点词**：」），导入不用
  });

  sentences.forEach((s, i) => {
    if (s.n !== i + 1) fail(s.line, `句子编号应为 ${i + 1}，实际 ${s.n}`);
    if (!s.cn) fail(s.line, `第 ${s.n} 句缺少中文翻译`);
    if (!s.scene) fail(s.line, `第 ${s.n} 句缺少「**场景**：」`);
    if (!s.turns.length) fail(s.line, `第 ${s.n} 句缺少前后对话`);
  });
  return sentences;
}

/** 读取源目录下全部每日文件；返回 { days: [{ day, date, topicCn, file, sentences }], skipped: [day] } */
function readSourceDays(srcDir) {
  const stat = fs.statSync(srcDir);
  if (!stat.isDirectory()) throw new Error(`源路径不是目录：${srcDir}`);
  const days = [];
  const skipped = [];
  const seen = new Map();
  const files = fs.readdirSync(srcDir).filter((f) => DAY_FILE_RE.test(f)).sort();
  for (const file of files) {
    const [, date, dayStr, topicCn] = file.match(DAY_FILE_RE);
    const day = Number(dayStr);
    if (seen.has(day)) throw new Error(`Day ${day} 有两个文件：${seen.get(day)}、${file}`);
    seen.set(day, file);
    const sentences = parseDayMarkdown(fs.readFileSync(path.join(srcDir, file), 'utf8'), file);
    if (!sentences.length) skipped.push(day);
    else days.push({ day, date, topicCn: topicCn.trim(), file, sentences });
  }
  days.sort((a, b) => a.day - b.day);
  return { days, skipped };
}

const cnKey = (day, sentence, en) => `${day}|${sentence}|${plain(en)}`;

/**
 * 读取学习者扩展行的中文补充文件：<dir>/*.json，每个文件是 [{ day, sentence, en, cn }]。
 * 目录不存在返回空表；字段不合法、同一 (day, sentence, en) 给了不同 cn 时抛错。
 */
function loadCnSupplement(dir = CN_DIR) {
  const map = new Map();
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  } catch (e) {
    if (e.code === 'ENOENT') return map;
    throw e;
  }
  for (const f of files) {
    const file = path.join(dir, f);
    // 输入文件不走 store.readJSON：它在 JSON 损坏时会在文件旁生成 .corrupt 备份并返回默认值，这里需要直接报错
    let arr;
    try {
      arr = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new Error(`翻译补充文件 ${f} 不是合法 JSON：${e.message}`);
    }
    if (!Array.isArray(arr)) throw new Error(`翻译补充文件 ${f} 顶层应为数组`);
    arr.forEach((item, i) => {
      const where = `${f}[${i}]`;
      if (!item || typeof item !== 'object') throw new Error(`${where}: 应为对象`);
      if (!Number.isInteger(item.day) || !Number.isInteger(item.sentence)) {
        throw new Error(`${where}: day 与 sentence 须为整数`);
      }
      if (typeof item.en !== 'string' || !plain(item.en)) throw new Error(`${where}: en 须为非空字符串`);
      if (typeof item.cn !== 'string' || !item.cn.trim()) throw new Error(`${where}: cn 须为非空字符串`);
      const key = cnKey(item.day, item.sentence, item.en);
      const prev = map.get(key);
      if (prev && prev.cn !== item.cn.trim()) {
        throw new Error(`${where}: Day ${item.day} 第 ${item.sentence} 句「${plain(item.en)}」与 ${prev.where} 的 cn 不一致`);
      }
      if (!prev) map.set(key, { cn: item.cn.trim(), where });
    });
  }
  return map;
}

function sceneByDay() {
  const map = new Map();
  for (const s of SCENES) {
    if (!CATEGORIES[s.category]) throw new Error(`场景 ${s.category} 未在 lib/dialogue-meta.js 的 CATEGORIES 中定义`);
    for (const d of s.days) {
      if (map.has(d)) throw new Error(`Day ${d} 同时分到了 ${map.get(d).category} 和 ${s.category}`);
      map.set(d, s);
    }
  }
  return map;
}

// 只写名字的角色（如「Sara」）沿用同一段对话里「Sara（同事）」的完整写法，同一个人只显示一种名字
function unifyBareNames(turns) {
  const fullRoles = [...new Set(turns.map((t) => t.role))].filter((r) => / \(.+\)$/.test(r));
  for (const t of turns) {
    if (t.role === LEARNER_ROLE || / \(/.test(t.role)) continue;
    const hits = fullRoles.filter((r) => r.startsWith(`${t.role} (`));
    if (hits.length === 1) t.role = hits[0];
  }
}

/**
 * 解析结果 → 对话数组。
 * 返回 { dialogues, missing, usedCnKeys, stats }；missing 是没找到中文的学习者扩展行，
 * allowMissing=false 时这些行的 cn 为空串（调用方据此报错退出），true 时暂用该句中文翻译。
 */
function buildDialogues(days, cnSupplement = new Map(), { allowMissing = false } = {}) {
  const scenes = sceneByDay();
  const dialogues = [];
  const missing = [];
  const usedCnKeys = new Set();
  const stats = { learnerTurns: 0, otherTurns: 0, keyExact: 0, keySupplemented: 0, keyMissing: 0 };

  for (const d of days) {
    const scene = scenes.get(d.day);
    if (!scene) throw new Error(`Day ${d.day}（${d.topicCn}）没有分配场景，请在 SCENES 里补上`);
    const topicEn = DAY_TOPICS_EN[d.day];
    if (!topicEn) throw new Error(`Day ${d.day}（${d.topicCn}）缺少英文主题，请在 DAY_TOPICS_EN 里补上`);
    const dd = pad2(d.day);
    const chainBase = {
      id: `rd-day${dd}`,
      title: `R&D English Day ${dd}: ${topicEn}`,
      titleCn: `研发英语 Day ${dd}：${d.topicCn}`,
    };

    for (const s of d.sentences) {
      const where = `${d.file} 第 ${s.n} 句`;
      const sentEn = plain(s.enRaw);
      const sentCn = plain(s.cn);
      const turns = s.turns.map((raw) => {
        const { role, note } = parseRoleLabel(raw.label);
        const split = splitTrailingCn(raw.text);
        const en = plain(split.en);
        let cn = plain(split.cn);
        const at = `${d.file}:${raw.line}`;
        if (!en) throw new Error(`${at}: 台词英文为空`);
        if (hasCjk(en)) throw new Error(`${at}: 台词英文里混有中文，可能是行尾括号没识别出来：${raw.text}`);

        if (role === LEARNER_ROLE) {
          stats.learnerTurns++;
          if (!cn) {
            // 学习者重点行：源文件不写中文，按与句子是否一致决定中文来源
            if (en === sentEn) {
              cn = sentCn;
              stats.keyExact++;
            } else {
              const key = cnKey(d.day, s.n, en);
              const hit = cnSupplement.get(key);
              if (hit) {
                cn = hit.cn;
                usedCnKeys.add(key);
                stats.keySupplemented++;
              } else {
                stats.keyMissing++;
                missing.push({ day: d.day, sentence: s.n, en, sentenceEn: sentEn, sentenceCn: sentCn, at });
                cn = allowMissing ? sentCn : '';
              }
            }
          }
        } else {
          stats.otherTurns++;
          if (!cn) throw new Error(`${at}: 非学习者台词缺少行尾（中文）：${raw.text}`);
        }
        if (note && cn) cn = `（${note}）${cn}`;
        return { role, en, cn };
      });
      if (!turns.some((t) => t.role === LEARNER_ROLE)) throw new Error(`${where}: 对话里没有「你」的台词`);
      unifyBareNames(turns);

      const others = [...new Set(turns.map((t) => t.role).filter((r) => r !== LEARNER_ROLE))];
      dialogues.push({
        id: `dlg-rd-d${dd}-${pad2(s.n)}`,
        category: scene.category,
        chain: { ...chainBase, part: s.n, parts: d.sentences.length },
        title: sentEn,
        titleCn: sentCn,
        scene: `（研发英语 Day ${dd}）${plain(s.scene)}${s.setting ? `（${plain(s.setting)}）` : ''}`,
        roles: [LEARNER_ROLE, ...others],
        turns,
      });
    }
  }
  return { dialogues, missing, usedCnKeys, stats };
}

/** 按场景拆分片：{ 文件名: 对话数组 }，文件与对话顺序固定 */
function groupByFile(dialogues) {
  const fileOf = new Map(SCENES.map((s) => [s.category, s.file]));
  const out = {};
  for (const s of SCENES) out[s.file] = [];
  for (const d of dialogues) out[fileOf.get(d.category)].push(d);
  for (const f of Object.keys(out)) {
    if (!out[f].length) delete out[f];
    else out[f].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  return out;
}

function writeShards(byFile, outDir = OUT_DIR) {
  const written = [];
  for (const [file, list] of Object.entries(byFile)) {
    writeJSONAtomic(path.join(outDir, file), list);
    written.push(`${file}（${list.length} 组）`);
  }
  // 删掉本次没有产出的旧分片（场景改名或合并后），免得重复 id
  const removed = fs
    .readdirSync(outDir)
    .filter((f) => OUT_FILE_RE.test(f) && !byFile[f]);
  for (const f of removed) fs.unlinkSync(path.join(outDir, f));
  return { written, removed };
}

function parseArgs(argv) {
  const opts = { srcDir: '', allowMissing: false, help: false };
  for (const a of argv) {
    if (a === '--allow-missing') opts.allowMissing = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a.startsWith('-')) throw new Error(`未知参数 ${a}`);
    else if (!opts.srcDir) opts.srcDir = a;
    else throw new Error(`多余的参数 ${a}`);
  }
  if (!opts.srcDir) opts.srcDir = process.env.RD_ENGLISH_DIR || '';
  return opts;
}

function usage() {
  console.log('用法: node scripts/import-rd-english.js <研发英语仓库目录> [--allow-missing]');
  console.log('  源目录也可用环境变量 RD_ENGLISH_DIR 指定（命令行参数优先）');
  console.log('  --allow-missing  学习者扩展行缺中文时暂用该句中文翻译，不报错（只用于翻译补充文件就位前开发测试）');
  console.log('  翻译补充文件：data/reference/rd-english-cn/*.json，格式见该目录 README.md');
}

function printList(title, items, fmt, limit = MAX_LIST_SHOWN) {
  console.log(title);
  items.slice(0, limit).forEach((x) => console.log('  ' + fmt(x)));
  if (items.length > limit) console.log(`  …… 共 ${items.length} 条，其余未列出`);
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error('❌ ' + e.message);
    usage();
    process.exit(2);
  }
  if (opts.help) {
    usage();
    return;
  }
  if (!opts.srcDir) {
    console.error('❌ 缺少源目录：请传入研发英语仓库目录，或设置环境变量 RD_ENGLISH_DIR');
    usage();
    process.exit(2);
  }

  const srcDir = path.resolve(opts.srcDir);
  const { days, skipped } = readSourceDays(srcDir);
  if (!days.length) throw new Error(`源目录里没有找到含句子的每日文件（YYYY-MM-DD_DayNN_主题.md）`);
  const cnSupplement = loadCnSupplement(CN_DIR);
  const { dialogues, missing, usedCnKeys, stats } = buildDialogues(days, cnSupplement, opts);

  const mappedDays = new Set(SCENES.flatMap((s) => s.days));
  const absent = [...mappedDays].filter((d) => !days.some((x) => x.day === d)).sort((a, b) => a - b);
  const unused = [...cnSupplement.entries()].filter(([k]) => !usedCnKeys.has(k));

  console.log(`源文件：新句日 ${days.length} 天，跳过无句子的复习日 ${skipped.length} 天（Day ${skipped.join(', ')}）`);
  console.log(`对话：${dialogues.length} 组，对话链 ${days.length} 条；学习者台词 ${stats.learnerTurns} 行，其他角色台词 ${stats.otherTurns} 行`);
  console.log(
    `学习者重点行中文：与句子一致 ${stats.keyExact}，取自补充文件 ${stats.keySupplemented}，缺失 ${stats.keyMissing}` +
      `（补充文件 ${cnSupplement.size} 条）`
  );
  if (absent.length) console.warn(`⚠️ SCENES 里的这些天在源目录里没有句子：Day ${absent.join(', ')}`);
  if (unused.length) {
    printList(`⚠️ 补充文件里有 ${unused.length} 条没用上（en 与源文件对不上，或该行与句子完全一致不需要补）：`, unused, ([k, v]) => `${v.where}  ${k}`);
  }

  if (missing.length) {
    const fmt = (m) => `Day ${m.day} 第 ${m.sentence} 句（${m.at}）：${m.en}  ←句子：${m.sentenceEn}`;
    if (!opts.allowMissing) {
      // 报错时列出全部缺失项，方便照着补翻译文件
      printList(`❌ ${missing.length} 行学习者台词缺中文翻译（data/reference/rd-english-cn/ 里没有）：`, missing, fmt, Infinity);
      console.error('未写入任何文件。补齐翻译后重跑，或加 --allow-missing 暂用句子翻译。');
      process.exit(1);
    }
    printList(`⚠️ --allow-missing：${missing.length} 行学习者台词暂用该句中文翻译：`, missing, fmt);
  }

  const { written, removed } = writeShards(groupByFile(dialogues));
  console.log(`写入 data/dialogues/：${written.join('、')}`);
  if (removed.length) console.log(`删除不再产出的旧分片：${removed.join('、')}`);
  console.log('下一步：npm run validate && npm run build:offline-dialogues');
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error('❌ ' + e.message);
    process.exit(1);
  }
}

module.exports = {
  SCENES,
  DAY_TOPICS_EN,
  plain,
  splitTrailingCn,
  parseRoleLabel,
  parseDayMarkdown,
  readSourceDays,
  loadCnSupplement,
  buildDialogues,
  groupByFile,
};
