'use strict';
// 判分逻辑统一出口：routes/core.js / routes/srs.js / routes/exam.js 共用，
// 避免各处复制 isCorrect 导致判分标准不一致。

// normalizeAnswer / matchAnswers 的本体在 public/js/answer-match.js：浏览器离线判分与服务端共用同一份规则，
// 断网时情景对话的判分结果与在线一致。
const { normalizeAnswer, matchAnswers } = require('../public/js/answer-match.js');

// q.answer 可为字符串或「多个可接受答案」数组
function isCorrect(q, response) {
  return matchAnswers(response, q.answer, { equiv: false });
}

module.exports = { normalizeAnswer, isCorrect, matchAnswers };
