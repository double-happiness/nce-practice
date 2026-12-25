# Tatoeba 授权核实记录（2026-12-25 核实，导出文件日期 2026-12-19）

## 1. 文本
- 默认 CC BY 2.0 FR。来源 https://tatoeba.org/en/downloads
  > "These files are released under CC BY 2.0 FR."
  > "A part of our sentences are also available under CC0 1.0."
- 署名要求。来源 https://tatoeba.org/en/terms_of_use （6.2、6.5）
  > "using, reusing, modifying and distributing the sentence is only allowed if the name of the author is cited."
  > "if you circulate a sentence under license, it is your responsibility to circulate it with its license."
- CC BY 2.0 FR 摘要 https://creativecommons.org/licenses/by/2.0/fr/deed.en
  > "You must give appropriate credit, provide a link to the license, and indicate if changes were made."
  法律文本 https://creativecommons.org/licenses/by/2.0/fr/legalcode 第 4 条要求随作品附上许可证副本或其网址。
- 英文句和中文译句是两个作者的两份作品，两边都要署名。
- 平台不保证译文质量，也不保证贡献者确有权利；条款 6.6 把侵权责任放在贡献者身上。

## 2. 音频
- 按贡献者单独授权。来源 https://tatoeba.org/en/downloads
  > "The license covering an audio file is chosen by the contributor"
  > "If the license field is empty, you may not reuse the audio outside the Tatoeba project."
- 贡献者 CK：https://tatoeba.org/en/audio/of/CK
  > "The following audio recordings by CK are licensed under the CC BY-NC-ND 3.0 license."
- 本清单已排除授权字段为空的音频。其余以导出文件 License 列为准，除 CK 外未逐个打开贡献者页面。
- CC BY-NC-ND 3.0：只能非商业使用，须署名，不得分发改动后的版本。裁剪、拼接、变速后再分发有违约风险；格式转换、响度处理是否算改编未核实，建议原样保存，响度只在播放时调整。
- 每个贡献者的同一授权适用于其全部音频；日后可能变更，下载时应留存导出文件作为依据。

## 3. 官方批量下载
- 说明页 https://tatoeba.org/en/downloads ，每周六 06:30 UTC 更新。
- 文件根地址 https://downloads.tatoeba.org/exports/
- eng-cmn_links、eng_tags、cmn_tags 的分语言文件在同一官方服务器上，但下载说明页只列出全量版 links.tar.bz2（约 151MB）和 tags.tar.bz2。
- 单条音频地址格式 https://tatoeba.org/audio/download/{audioId} （本次未下载任何音频）。

## 4. 本目录对中文译文做过的改动
- 271 条繁体原句转为简体（用官方 transcriptions 导出中的 Hans 字形，多数未经人工复核；已用 macOS ICU 复查无残留繁体字）。
- 部分译文把半角标点改为全角、去掉多余空格。
- 每条改动记在 cnChanges，原文保留在 cnOriginal。英文未改。

## 5. 建议的署名文字
仓库内放一份来源清单（句子 id、作者、链接、授权、是否改动），并在界面「关于/来源」处写：
> 部分例句来自 Tatoeba (https://tatoeba.org)，按 CC BY 2.0 FR (https://creativecommons.org/licenses/by/2.0/fr/) 使用；作者见来源清单，部分中文译文经繁简转换和标点调整。
