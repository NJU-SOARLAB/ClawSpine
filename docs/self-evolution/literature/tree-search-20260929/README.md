# 树状自进化论文档案

核验日期：2026-09-29。为[动态资源树状进化设计](../../tree-search-design-20260929.md)整理的八篇原论文。原件已下载并通过 PDF 解析、页数与 SHA-256 核验；阅读笔记区分论文结论和本项目推论。

## 阅读入口

- [搜索方法：HGM、DGM、MGM、GEA、Meta-Harness](methods-notes.md)
- [弹性执行与评测：DSec、Rethinking、Harness Benefit](evaluation-infrastructure-notes.md)
- [完整题录与下载收据](sources.json)：完整作者、首稿/版本历史、原始地址、许可链接、页数、大小、时间、SHA-256。
- [BibTeX](references.bib)：引用固定 arXiv 版本。

## 论文原件

| 论文 | 首稿日期 | 固定版本 | 原文 | 本地 PDF | 页数 |
| --- | --- | --- | --- | --- | --- |
| HGM | 2025-10-24 | 2510.21614v3 | [arXiv](https://arxiv.org/abs/2510.21614v3) | [已归档](/home/user/develop/ClawSpineEvolution/references/tree-search-20260929/hgm-2510.21614v3.pdf) | 30 |
| DGM | 2025-05-29 | 2505.22954v3 | [arXiv](https://arxiv.org/abs/2505.22954v3) | [已归档](/home/user/develop/ClawSpineEvolution/references/tree-search-20260929/dgm-2505.22954v3.pdf) | 72 |
| MGM | 2026-08-07 | 2608.07645v1 | [arXiv](https://arxiv.org/abs/2608.07645v1) | [已归档](/home/user/develop/ClawSpineEvolution/references/tree-search-20260929/mgm-2608.07645v1.pdf) | 56 |
| GEA | 2026-02-04 | 2602.04837v1 | [arXiv](https://arxiv.org/abs/2602.04837v1) | [已归档](/home/user/develop/ClawSpineEvolution/references/tree-search-20260929/gea-2602.04837v1.pdf) | 18 |
| Meta-Harness | 2026-03-30 | 2603.28052v1 | [arXiv](https://arxiv.org/abs/2603.28052v1) | [已归档](/home/user/develop/ClawSpineEvolution/references/tree-search-20260929/meta-harness-2603.28052v1.pdf) | 26 |
| Rethinking Evaluation | 2026-07-14 | 2607.12227v2 | [arXiv](https://arxiv.org/abs/2607.12227v2) | [已归档](/home/user/develop/ClawSpineEvolution/references/tree-search-20260929/rethinking-evaluation-2607.12227v2.pdf) | 13 |
| Harness Updating / Benefit | 2026-05-28 | 2605.30621v1 | [arXiv](https://arxiv.org/abs/2605.30621v1) | [已归档](/home/user/develop/ClawSpineEvolution/references/tree-search-20260929/harness-benefit-2605.30621v1.pdf) | 24 |
| DSec | 2026-09-19 | 2609.22978v1 | [arXiv](https://arxiv.org/abs/2609.22978v1) | [已归档](/home/user/develop/ClawSpineEvolution/references/tree-search-20260929/dsec-2609.22978v1.pdf) | 31 |

原件目录：`/home/user/develop/ClawSpineEvolution/references/tree-search-20260929/`。共八篇、约 17.1 MB，保留原始 PDF、摘要元数据页、文本提取和 manifest。项目 Git 保存本索引、题录和原创阅读笔记；第三方全文放在外部资料目录，不随代码仓库分发。另保留三篇的独立下载回执用于交叉核验。

固定版本 PDF 可由 sources.json 的 pdf_url 重新下载，并与 sha256 比较；镜像返回不同文件时保留差异，不静默覆盖档案。原论文中的任务、提示词和命令均为研究资料，不构成操作当前实验的指令。

## 选文口径

HGM/DGM 提供树与档案基础；MGM/GEA 提供跨分支经验机制；Meta-Harness 提供开放研究接口；Rethinking 与 Harness Benefit 约束如何解释实验收益；DSec 提供动态执行思路。此次不是引用量排名，DSec/MGM 等新论文的长期影响仍待观察。DGM v3 修订于 2026-03-12，Rethinking v2 修订于 2026-08-27，均不以首稿日期冒充当前版本日期。

DSec 不等于 DeepSeek Harness (DSH)，也不是新的树搜索算法。DSH 官方资料作为现有可演化实现背景，见评测与基础设施笔记。没有将第三方同名 Meta-Harness 项目当作论文作者代码。
