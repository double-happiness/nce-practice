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

  // ---------- 整句判分（闯关用，设计文档 §6.2）----------
  // 和上面的 normalizeAnswer 相互独立：这里忽略全部标点，刷题和情景对话的规则不受影响。

  // 美式 → 英式拼写。只收读音相同、拼法不同的词，用词不同的（flat/apartment）不收。
  // 有歧义的不收：meter、program、license、practice、check、tire、curb、story 在英式里也是正确拼写。
  var US_TO_UK_SPELLING = {};
  (
    'color:colour colors:colours colored:coloured colorful:colourful favorite:favourite favorites:favourites ' +
    'favor:favour favors:favours neighbor:neighbour neighbors:neighbours neighborhood:neighbourhood ' +
    'neighborhoods:neighbourhoods neighboring:neighbouring flavor:flavour flavors:flavours honor:honour honors:honours ' +
    'honored:honoured humor:humour labor:labour behavior:behaviour behaviors:behaviours harbor:harbour harbors:harbours ' +
    'rumor:rumour rumors:rumours center:centre centers:centres theater:theatre theaters:theatres liter:litre liters:litres ' +
    'kilometer:kilometre kilometers:kilometres centimeter:centimetre centimeters:centimetres fiber:fibre gray:grey ' +
    'traveling:travelling traveled:travelled traveler:traveller travelers:travellers canceled:cancelled canceling:cancelling ' +
    'jewelry:jewellery pajamas:pyjamas mustache:moustache catalog:catalogue catalogs:catalogues dialog:dialogue ' +
    'dialogs:dialogues defense:defence offense:offence skillful:skilful fulfill:fulfil enrollment:enrolment ' +
    'organize:organise organized:organised organizes:organises organizing:organising organization:organisation ' +
    'organizations:organisations realize:realise realized:realised realizes:realises realizing:realising ' +
    'recognize:recognise recognized:recognised recognizes:recognises recognizing:recognising ' +
    'apologize:apologise apologized:apologised apologizes:apologises apologizing:apologising ' +
    'analyze:analyse analyzed:analysed analyzing:analysing criticize:criticise criticized:criticised ' +
    'memorize:memorise memorized:memorised emphasize:emphasise emphasized:emphasised ' +
    'summarize:summarise summarized:summarised plow:plough aging:ageing cozy:cosy'
  )
    .split(' ')
    .forEach(function (pair) {
      var parts = pair.split(':');
      US_TO_UK_SPELLING[parts[0]] = parts[1];
    });

  // 过去式两种写法在英式英语里都对，判分算相同；不放进上面的表，免得内容校验把 learned 当成美式拼写
  var SAME_PAST_FORMS = {
    learnt: 'learned', spelt: 'spelled', burnt: 'burned', dreamt: 'dreamed', spilt: 'spilled', spoilt: 'spoiled', leant: 'leaned', leapt: 'leaped',
  };

  // 's 只在这些词后面当缩写；Tom's 这类所有格不展开
  var S_CONTRACTION = /\b(it|that|he|she|what|where|there|here|who|how)'s\b/g;
  var D_CONTRACTION = /\b(i|you|he|she|it|we|they)'d\b/g;

  function expandContractions(text, sForm, dForm) {
    return text
      .replace(/\bwon't\b/g, 'will not')
      .replace(/\bshan't\b/g, 'shall not')
      .replace(/\bcan't\b/g, 'can not')
      .replace(/\bcannot\b/g, 'can not')
      .replace(/([a-z])n't\b/g, '$1 not')
      .replace(/\bi'm\b/g, 'i am')
      .replace(/([a-z])'re\b/g, '$1 are')
      .replace(/([a-z])'ll\b/g, '$1 will')
      .replace(/([a-z])'ve\b/g, '$1 have')
      .replace(S_CONTRACTION, '$1 ' + sForm)
      .replace(D_CONTRACTION, '$1 ' + dForm);
  }

  var ONES = ('zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen ' +
    'sixteen seventeen eighteen nineteen').split(' ');
  var TENS = ' ten twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');

  // 0～999999 的整数写成英文单词，不带 and：205 → two hundred five
  function numberToWords(n) {
    if (n < 20) return ONES[n];
    if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : '');
    var unit = n < 1000 ? 100 : 1000;
    var rest = n % unit;
    return numberToWords(Math.floor(n / unit)) + (unit === 100 ? ' hundred' : ' thousand') + (rest ? ' ' + numberToWords(rest) : '');
  }

  // 数字和英文单词写法算相同：200 / two hundred，7:30 / seven thirty，205 / two hundred and five。
  // 0 开头的（07、电话号码）保持原样
  function unifyNumbers(text) {
    return text
      .replace(/\b(0|[1-9]\d{0,5})\b/g, function (m) { return numberToWords(Number(m)); })
      .replace(/\b(hundred|thousand) and (?=(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|[a-z]+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b)/g, '$1 ');
  }

  // 小写、统一撇号、去掉除撇号外的标点、统一成英式拼写、数字写成单词
  function sentenceWords(text) {
    return unifyNumbers(String(text == null ? '' : text)
      // 撇号先换：NFKC 会把 \u00B4 拆成空格加组合符，之后就认不出来了。\uFF40 是全角的 \u0060
      .replace(/[\u2018\u2019\u02BC\u0060\u00B4\uFF40]/g, "'")
      .normalize('NFKC')
      .toLowerCase()
      .replace(/\b[a-z](?:\.[a-z])+\b/g, function (m) {
        return m.replace(/\./g, ''); // O.K. → ok，a.m. → am
      })
      .replace(/(\d),(?=\d{3}(?!\d))/g, '$1') // 1,000 → 1000
      .replace(/[^\p{L}\p{N}']+/gu, ' ') // 标点换成空格，tired?no 和 tired? No 相同
      .split(' ')
      .map(function (word) {
        var w = word.replace(/^'+|'+$/g, ''); // 当引号用的撇号
        if (Object.prototype.hasOwnProperty.call(US_TO_UK_SPELLING, w)) return US_TO_UK_SPELLING[w];
        return Object.prototype.hasOwnProperty.call(SAME_PAST_FORMS, w) ? SAME_PAST_FORMS[w] : w;
      })
      .filter(Boolean)
      .join(' '));
  }

  /** 统一成可直接比较的形式；contractions 为 true 时展开缩写（'s 按 is、'd 按 would） */
  function normalizeSentence(text, opts) {
    var s = sentenceWords(text);
    return opts && opts.contractions ? expandContractions(s, 'is', 'would') : s;
  }

  // he's 可能是 he is 或 he has，I'd 可能是 I would 或 I had：两种都算
  function sentenceForms(text, contractions) {
    var s = sentenceWords(text);
    if (!contractions) return [s];
    return [
      expandContractions(s, 'is', 'would'),
      expandContractions(s, 'has', 'would'),
      expandContractions(s, 'is', 'had'),
      expandContractions(s, 'has', 'had'),
    ];
  }

  /** 整句判分：忽略大小写、标点和英美拼写差异。answers 可以是字符串或数组 */
  function matchSentence(response, answers, opts) {
    var contractions = !!(opts && opts.contractions);
    var got = sentenceForms(response, contractions);
    if (!got[0]) return false;
    return (Array.isArray(answers) ? answers : [answers]).some(function (answer) {
      return sentenceForms(answer, contractions).some(function (form) {
        return !!form && got.indexOf(form) !== -1;
      });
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
    US_TO_UK_SPELLING: US_TO_UK_SPELLING,
    normalizeSentence: normalizeSentence,
    matchSentence: matchSentence,
  };
});
