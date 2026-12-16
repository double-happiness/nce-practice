# 研发英语 · 学习者扩展行中文补充

`scripts/import-rd-english.js` 导入研发英语每日课程时读取本目录下的全部 `*.json`（按文件名排序合并）。

## 为什么需要

源文件里「你」的重点台词（含 `**加粗**` 的那一行）行尾不写中文：

- 去掉 `**` 后与该句英文完全一致 → 中文直接用该句的中文翻译，不需要补；
- 比句子多了几个词（如句子是 `I just joined the platform team.`，台词是 `Hi! I just joined the platform team.`）→ 需要在这里补整行的中文。

## 格式

每个文件是一个数组：

```json
[
  { "day": 1, "sentence": 4, "en": "Hi! I just joined the platform team.", "cn": "嗨！我刚加入平台组。" },
  { "day": 8, "sentence": 2, "en": "Soon. It's almost done.", "cn": "快了。快做完了。" }
]
```

| 字段 | 说明 |
|------|------|
| `day` | Day 编号（整数，对应文件名里的 `DayNN`） |
| `sentence` | 当天第几句（整数，对应 `### N.`） |
| `en` | 台词英文，可带或不带 `**`；匹配时去掉 `**`、压缩空白后与源文件**精确匹配**（大小写、标点都要一致） |
| `cn` | 整行台词的中文翻译 |

- 同一 `(day, sentence, en)` 在多个文件里重复出现时，`cn` 必须一致，否则导入报错。
- 没用上的条目（`en` 对不上，或该行与句子完全一致）导入时会列出警告。
- 不要在这里放别的内容；文件可以按批次拆分，例如 `part-1.json`、`part-2.json`。

## 导入

```bash
node scripts/import-rd-english.js <研发英语仓库目录>   # 或 RD_ENGLISH_DIR=<目录> npm run import:rd-english
npm run validate && npm run build:offline-dialogues
```

缺翻译时默认报错退出并列出缺失项；`--allow-missing` 会暂用该句的中文翻译（只用于补充文件就位前的开发测试）。
