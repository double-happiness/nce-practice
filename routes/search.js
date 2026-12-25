'use strict';

// 全局搜索的目录索引，自动挂载到 /api。只读，和学习档案无关
const express = require('express');
const { getIndex } = require('../lib/search-index');

const router = express.Router();

// GET /search/index —— 字段说明见 lib/search-index.js 的 buildIndex
router.get('/search/index', (req, res) => {
  res.json(getIndex());
});

module.exports = router;
