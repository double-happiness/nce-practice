'use strict';
// 口语等价写法归一化：在 normalizeAnswer 之后使用，把歧义低的同义表达映射为同一形式再比对。
// 仅用于情景对话等需要容忍礼貌用语/缩写变体的场景；刷题仍走精确匹配。
// 规则本体在 public/js/answer-match.js（浏览器离线判分与服务端共用的单一来源），这里只转出。

const { EQUIV_GROUPS, canonicalize, replaceWholePhrase } = require('../public/js/answer-match.js');

module.exports = { EQUIV_GROUPS, canonicalize, replaceWholePhrase };
