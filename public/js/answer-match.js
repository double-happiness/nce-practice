'use strict';
// 答案匹配规则（单一来源）：浏览器与 Node 共用的 UMD 文件，无任何依赖。
// - Node：lib/grade.js、lib/answer-equiv.js、lib/answer-variant.js 都 require 本文件再导出，
//   服务端刷题判分、情景对话判分、SRS 判分走的是同一份规则。
// - 浏览器：挂到 window.NCEAnswerMatch，供离线情景对话判分（dialogue-offline.js）使用，
//   保证断网时的判分结果与在线完全一致。index.html 里必须在 dialogue-offline.js 之前加载。
// 修改规则后跑 npm run test:equiv、npm run scan:dialogue 回归。
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.NCEAnswerMatch = api;
  }
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : this, function () {
  // ---------- 归一化 ----------
  // 归一化用户输入与标准答案后再比对，避免以下情况被误判为错：
  // - 手机键盘自动替换的弯引号/弯撇号（isn’t vs isn't）
  // - 多敲的空格、全角空格
  // - 句尾多写/少写的 . ? !（填空常见）
  function normalizeAnswer(s) {
    var trimmed = String(s == null ? '' : s)
      .replace(/[‘’ʼ]/g, "'") // ‘ ’ ʼ → '
      .replace(/[“”]/g, '"') // “ ” → "
      .replace(/[　 ]/g, ' ') // 全角空格 / nbsp → 半角空格
      .trim();
    return stripTrailingPunct(trimmed) // 句尾标点（含全角 。？！）不参与判分
      .replace(/\s+/g, ' ')
      .toLowerCase();
  }

  // 去掉末尾连续的句尾标点，结果与原写法 .replace(/[.?!。？！]+$/, '') 完全一致。
  // 不用那个正则：它在「一长串标点后跟一个非标点字符」的输入上二次方回溯（8 万个 ! 加 x 约 3 秒），
  // 服务端判分时会卡住整个事件循环；从末尾往前逐字符扫描是线性的。
  // 一致性对比测试：scripts/test-answer-normalize.js
  var TRAILING_PUNCT = '.?!。？！';
  function stripTrailingPunct(s) {
    var end = s.length;
    while (end > 0 && TRAILING_PUNCT.indexOf(s.charAt(end - 1)) !== -1) end--;
    return end === s.length ? s : s.slice(0, end);
  }

  // ---------- 口语等价写法（原 lib/answer-equiv.js）----------
  // 在 normalizeAnswer 之后使用，把歧义低的同义表达映射为同一形式再比对。
  // 仅用于情景对话等需要容忍礼貌用语/缩写变体的场景；刷题仍走精确匹配。
  // 每组第一项为 canonical，其余项归一化后与 canonical 等价。长短语排在前面。
  var EQUIV_GROUPS = [
    ['thank you very much', 'thanks very much', 'thanks a lot'],
    ['thank you for', 'thanks for'],
    ['you are welcome', "you're welcome"],
    ['no thank you', 'no thanks'],
    ['no problem', 'not a problem'],
    ['my pleasure', 'with pleasure'],
    ['of course', 'certainly', 'sure'],
    ['sounds good', 'that sounds good', 'that works for me'],
    ['i would like', "i'd like"],
    ['i will have', "i'll have"],
    ['i will need', "i'll need"],
    ['i am', "i'm"],
    ['you are', "you're"],
    ['we are', "we're"],
    ['they are', "they're"],
    ['it is', "it's"],
    ['that is', "that's"],
    ['there is', "there's"],
    ['here is', "here's"],
    ['what is', "what's"],
    ['where is', "where's"],
    ['how is', "how's"],
    ['do not', "don't"],
    ['does not', "doesn't"],
    ['did not', "didn't"],
    ['is not', "isn't"],
    ['are not', "aren't"],
    ['was not', "wasn't"],
    ['were not', "weren't"],
    ['have not', "haven't"],
    ['has not', "hasn't"],
    ['had not', "hadn't"],
    ['will not', "won't"],
    ['would not', "wouldn't"],
    ['could not', "couldn't"],
    ['should not', "shouldn't"],
    ['can not', "can't", 'cannot'],
    ['going to', 'gonna'],
    ['want to', 'wanna'],
    ['give me', 'gimme'],
    ['all right', 'alright'],
    ['excuse me', 'pardon me'],
    ['thank you', 'thanks', 'thank u', 'thx'],
    ['hello', 'hi', 'hey'],
    ['okay', 'ok'],
    ['yes', 'yeah', 'yep'],
    ['no', 'nope', 'nah'],
    ['please', 'pls'],
    ['got it', 'gotcha'],
  ];

  function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function replaceWholePhrase(text, from, to) {
    if (!from || from === to) return text;
    var esc = escapeRegExp(from).replace(/ /g, '\\s+');
    var re = new RegExp('\\b' + esc + '\\b', 'g');
    return text.replace(re, to);
  }

  /** @param {string} normalized 已经过 normalizeAnswer 的字符串 */
  function canonicalize(normalized) {
    var s = String(normalized || '');
    if (!s) return '';
    for (var g = 0; g < EQUIV_GROUPS.length; g++) {
      var group = EQUIV_GROUPS[g];
      var canon = group[0];
      for (var i = 1; i < group.length; i++) {
        s = replaceWholePhrase(s, group[i], canon);
      }
    }
    return s.replace(/\s+/g, ' ').trim();
  }

  // ---------- 自动展开口语变体（原 lib/answer-variant.js）----------
  // 根据标准答案自动展开口语变体，供情景对话判分使用（无需手工维护 aliases）。
  var MAX_VARIANTS = 192;

  // 句型级替换：从语料高频表达归纳，仅做歧义低的整句/短语变换
  var STRUCTURAL_RULES = [
    {
      variants: function (n) {
        var out = [];
        var modSwaps = [
          [/^can i /, ['could i ', 'may i ']],
          [/^could i /, ['can i ', 'may i ']],
          [/^may i /, ['can i ', 'could i ']],
          [/^can you /, ['could you ', 'would you ']],
          [/^could you /, ['can you ', 'would you ']],
          [/^would you /, ['could you ', 'can you ']],
          [/^will you /, ['would you ', 'could you ']],
        ];
        for (var k = 0; k < modSwaps.length; k++) {
          var re = modSwaps[k][0];
          var reps = modSwaps[k][1];
          if (!re.test(n)) continue;
          for (var r = 0; r < reps.length; r++) out.push(n.replace(re, reps[r]));
        }
        return out;
      },
    },
    {
      variants: function (n) {
        var m = /^(can|could|may) i (get|have) (.+)$/.exec(n);
        if (!m) return [];
        var mod = m[1];
        var verb = m[2];
        var rest = m[3];
        var out = [];
        var mods = ['can', 'could', 'may'];
        var verbs = ['get', 'have'];
        for (var a = 0; a < mods.length; a++) {
          for (var b = 0; b < verbs.length; b++) {
            if (mods[a] === mod && verbs[b] === verb) continue;
            out.push(mods[a] + ' i ' + verbs[b] + ' ' + rest);
          }
        }
        return out;
      },
    },
    {
      variants: function (n) {
        var out = [];
        if (n.includes('do you have')) out.push(n.replace(/do you have/g, 'have you got'));
        if (n.includes('have you got')) out.push(n.replace(/have you got/g, 'do you have'));
        return out;
      },
    },
    {
      variants: function (n) {
        var out = [];
        if (/\bi(?:'d| would) like\b/.test(n)) {
          out.push(n.replace(/\bi(?:'d| would) like\b/g, 'i want'));
        }
        if (/\bi want\b/.test(n)) {
          out.push(n.replace(/\bi want\b/g, "i'd like"));
          out.push(n.replace(/\bi want\b/g, 'i would like'));
        }
        return out;
      },
    },
    {
      variants: function (n) {
        var out = [];
        if (n.includes('thank you for')) out.push(n.replace(/thank you for/g, 'thanks for'));
        if (n.includes('thanks for')) out.push(n.replace(/thanks for/g, 'thank you for'));
        return out;
      },
    },
    {
      variants: function (n) {
        var out = [];
        if (n.includes('no thank you')) out.push(n.replace(/no thank you/g, 'no thanks'));
        if (n.includes('no thanks')) out.push(n.replace(/no thanks/g, 'no thank you'));
        return out;
      },
    },
    {
      variants: function (n) {
        var out = [];
        if (n.startsWith('how much is ')) {
          out.push(n.replace(/^how much is /, 'how much does '));
        }
        if (n.startsWith('how much does ')) {
          out.push(n.replace(/^how much does /, 'how much is '));
        }
        if (n.startsWith('where is ')) {
          out.push(n.replace(/^where is /, 'where can i find '));
        }
        if (n.startsWith('where can i find ')) {
          out.push(n.replace(/^where can i find /, 'where is '));
        }
        return out;
      },
    },
  ];

  function pushVariant(set, queue, text, maxSize) {
    var t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t || set.has(t) || set.size >= maxSize) return;
    set.add(t);
    queue.push(t);
  }

  function expandEquivSwaps(set, queue, cur, maxSize) {
    for (var g = 0; g < EQUIV_GROUPS.length; g++) {
      var group = EQUIV_GROUPS[g];
      for (var i = 0; i < group.length; i++) {
        for (var j = 0; j < group.length; j++) {
          if (i === j) continue;
          var next = replaceWholePhrase(cur, group[i], group[j]);
          pushVariant(set, queue, next, maxSize);
        }
      }
    }
  }

  /** 从已 normalize 的标准答案展开可接受变体集合（含原句），返回 Set */
  function generateAllVariants(normalized, maxSize) {
    var limit = maxSize || MAX_VARIANTS;
    var set = new Set();
    var queue = [];
    pushVariant(set, queue, normalized, limit);

    while (queue.length && set.size < limit) {
      var cur = queue.shift();
      expandEquivSwaps(set, queue, cur, limit);
      for (var r = 0; r < STRUCTURAL_RULES.length; r++) {
        var vs = STRUCTURAL_RULES[r].variants(cur);
        for (var k = 0; k < vs.length; k++) {
          pushVariant(set, queue, vs[k], limit);
          expandEquivSwaps(set, queue, vs[k], limit);
        }
      }
    }
    return set;
  }

  /** 用户输入是否与某一标准答案（含自动变体）等价；两个参数都需已 normalize */
  function matchesDialogueResponse(responseNormalized, answerNormalized) {
    var target = canonicalize(responseNormalized);
    if (!target) return false;
    var found = false;
    generateAllVariants(answerNormalized).forEach(function (form) {
      if (!found && canonicalize(form) === target) found = true;
    });
    return found;
  }

  // ---------- 判分入口（原 lib/grade.js 的 matchAnswers）----------
  // answers 可为字符串或数组；equiv=true 时启用口语等价归一化（情景对话用）
  function matchAnswers(response, answers, opts) {
    var equiv = !!(opts && opts.equiv);
    if (response == null) return false;
    var r = normalizeAnswer(response);
    if (!r) return false;
    var list = (Array.isArray(answers) ? answers : [answers]).filter(function (s) {
      return s != null && String(s).trim();
    });
    if (!list.length) return false;
    var normalizedResponse = equiv ? canonicalize(r) : r;
    return list.some(function (a) {
      var normalizedAnswer = normalizeAnswer(a);
      if (!normalizedAnswer) return false;
      if (equiv) return matchesDialogueResponse(r, normalizedAnswer);
      return normalizedAnswer === normalizedResponse;
    });
  }

  return {
    normalizeAnswer: normalizeAnswer,
    EQUIV_GROUPS: EQUIV_GROUPS,
    canonicalize: canonicalize,
    replaceWholePhrase: replaceWholePhrase,
    MAX_VARIANTS: MAX_VARIANTS,
    STRUCTURAL_RULES: STRUCTURAL_RULES,
    generateAllVariants: generateAllVariants,
    matchesDialogueResponse: matchesDialogueResponse,
    matchAnswers: matchAnswers,
  };
});
