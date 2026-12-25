'use strict';
// 闯关接口 /api/path/*：只做取参和状态码，规则在 lib/learning-path.js、lib/learning-path-progress.js
const express = require('express');
const content = require('../lib/learning-path');
const progress = require('../lib/learning-path-progress');
const insight = require('../lib/learning-path-insight');

const router = express.Router();

// 处理函数返回 { status, body }；抛异常时返回 500，离线队列会保留这条记录稍后重试
function handle(fn) {
  return (req, res) => {
    try {
      const { status, body } = fn(req);
      res.status(status).json(body);
    } catch (e) {
      console.error(`[path] ${req.method} ${req.path} 处理失败:`, e);
      res.status(500).json({ error: `闯关处理失败：${e.message}` });
    }
  };
}

const found = (body, error) => (body ? { status: 200, body } : { status: 404, body: { error } });
const shown = (id) => String(id).slice(0, 80);

router.get('/path/overview', handle(() => found(progress.overview())));

router.get('/path/section/:id', handle(({ params }) => found(progress.sectionDetail(params.id), `阶段不存在：${shown(params.id)}`)));

router.get('/path/unit/:id', handle(({ params }) => found(progress.unitDetail(params.id), `单元不存在：${shown(params.id)}`)));

router.get('/path/lesson/:id', handle(({ params }) => found(progress.lessonDetail(params.id), `关卡不存在：${shown(params.id)}`)));

router.get('/path/grammar/:unitId', handle(({ params }) => found(content.buildGrammar(params.unitId), '这个单元还没有语法讲解')));

// 全部语法要点按主题分组，附最近一次小题成绩和薄弱单元
router.get('/path/grammar-index', handle(() => found(insight.grammarIndex())));

router.get('/path/story/:id', handle(({ params }) => found(content.buildStory(params.id), `故事不存在：${shown(params.id)}`)));

// ?unit=<id> 时返回该单元外部内容的逐条署名
router.get('/path/sources', handle(({ query }) =>
  query.unit === undefined
    ? found(content.sourcesOverview())
    : found(content.unitCredits(query.unit), `单元不存在：${shown(query.unit)}`)));

router.post('/path/submit', handle(({ body }) => progress.submit(body)));

router.get('/path/placement', handle(() => found(content.buildPlacement(), '定级测试还没有准备好')));

router.post('/path/placement/submit', handle(({ body }) => progress.submitPlacement(body)));

module.exports = router;
