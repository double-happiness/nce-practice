'use strict';
// 根据标准答案自动展开口语变体，供情景对话判分使用（无需手工维护 aliases）。
// 规则本体在 public/js/answer-match.js（浏览器离线判分与服务端共用的单一来源），这里只转出。

const {
  MAX_VARIANTS,
  STRUCTURAL_RULES,
  generateAllVariants,
  matchesDialogueResponse,
} = require('../public/js/answer-match.js');

module.exports = {
  MAX_VARIANTS,
  STRUCTURAL_RULES,
  generateAllVariants,
  matchesDialogueResponse,
};
