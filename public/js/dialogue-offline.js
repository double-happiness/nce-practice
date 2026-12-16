'use strict';
// 离线情景对话：从 /data/dialogue-bundle.json 加载，API 不可用时的回退
(function (global) {
  var BUNDLE_URL = '/data/dialogue-bundle.json';
  var bundle = null;
  var loadPromise = null;

  // 判分规则与服务端共用 answer-match.js（浏览器里是 window.NCEAnswerMatch，Node 里直接 require），
  // 离线判分与在线结果一致：缩写展开、Can/Could、I'd like/I want 等口语等价写法都认
  function answerMatcher() {
    if (global.NCEAnswerMatch) return global.NCEAnswerMatch;
    if (typeof module !== 'undefined' && module.exports && typeof require === 'function') {
      return require('./answer-match.js');
    }
    return null;
  }

  // answer-match.js 没加载到时（例如旧版 SW 缓存里还没有这个文件）的兜底：归一化后全等比较
  function norm(s) {
    return String(s || '')
      .toLowerCase()
      .replace(/[‘’ʼ]/g, "'")
      .replace(/[^a-z0-9'\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function matchAnswerStrict(response, answers) {
    var r = norm(response);
    if (!r) return false;
    for (var i = 0; i < answers.length; i++) {
      if (r === norm(answers[i])) return true;
    }
    return false;
  }

  function matchAnswer(response, answers) {
    var m = answerMatcher();
    if (m) return m.matchAnswers(response, answers, { equiv: true });
    console.warn('[dialogue-offline] answer-match.js 未加载，离线判分退回严格比对');
    return matchAnswerStrict(response, answers);
  }

  function loadBundle() {
    if (bundle) return Promise.resolve(bundle);
    if (loadPromise) return loadPromise;
    loadPromise = fetch(BUNDLE_URL)
      .then(function (res) {
        if (!res.ok) throw new Error('dialogue-bundle load failed: ' + res.status);
        return res.json();
      })
      .then(function (data) {
        bundle = data;
        return bundle;
      })
      .catch(function (err) {
        loadPromise = null;
        throw err;
      });
    return loadPromise;
  }

  function getMeta() {
    return loadBundle().then(function (b) {
      return Object.assign({}, b.meta, { offline: true });
    });
  }

  function listDialogues(category) {
    return loadBundle().then(function (b) {
      var list = b.summaries || [];
      if (category) list = list.filter(function (d) { return d.category === category; });
      return { count: list.length, dialogues: list, offline: true };
    });
  }

  function getDialogue(id) {
    return loadBundle().then(function (b) {
      var d = b.details && b.details[id];
      if (!d) throw new Error('对话不存在');
      return Object.assign({}, d, { offline: true });
    });
  }

  function firstText(v) {
    var list = Array.isArray(v) ? v : [v];
    for (var i = 0; i < list.length; i++) {
      if (list[i] != null && String(list[i]).trim()) return String(list[i]);
    }
    return '';
  }

  // 完整台本（「朗读整段」用），格式同 GET /api/dialogue/:id/script。
  // 离线包的 details 隐藏了学习者台词英文，从判分键补上：判分键 = collectTurnAnswers，首项就是题库 en 原文。
  // 判分键缺这一句（旧离线包）时 en 留空，由调用方跳过朗读
  function getScript(id) {
    return loadBundle().then(function (b) {
      var d = b.details && b.details[id];
      if (!d) throw new Error('对话不存在');
      var keys = (b.gradeKeys && b.gradeKeys[id]) || {};
      return {
        id: d.id,
        title: d.title,
        titleCn: d.titleCn,
        roles: d.roles,
        turns: (d.turns || []).map(function (t, i) {
          var idx = typeof t.index === 'number' ? t.index : i;
          var practice = !!t.practice;
          return {
            index: idx,
            role: t.role,
            en: practice ? firstText(keys[String(idx)]) : firstText(t.en),
            cn: t.cn || '',
            practice: practice,
          };
        }),
        offline: true,
      };
    });
  }

  function gradeDialogue(id, turn, response) {
    return loadBundle().then(function (b) {
      var keys = (b.gradeKeys && b.gradeKeys[id]) || {};
      var answers = keys[String(turn)];
      if (!answers || !answers.length) throw new Error('无法离线判分');
      var d = b.details[id];
      var correct = matchAnswer(response, answers);
      var turnCn = '';
      if (d && d.turns && d.turns[turn]) turnCn = d.turns[turn].cn || '';
      return {
        correct: correct,
        answer: answers.length === 1 ? answers[0] : answers,
        cn: turnCn,
        srsKey: null,
        offline: true,
      };
    });
  }

  function emptyStats() {
    return {
      total: 0,
      correct: 0,
      accuracy: 0,
      completed: 0,
      completedMap: {},
      offline: true,
    };
  }

  function getStats() {
    return Promise.resolve(emptyStats());
  }

  var api = {
    matchAnswer: matchAnswer,
    loadBundle: loadBundle,
    getMeta: getMeta,
    listDialogues: listDialogues,
    getDialogue: getDialogue,
    getScript: getScript,
    gradeDialogue: gradeDialogue,
    getStats: getStats,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.NCEDialogueOffline = api;
  }
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis);
