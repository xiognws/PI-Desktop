---
id: "TIP-20261227-docs-adr"
title: "docs 闸对悬空 ADR 编号报错：先查该编号是否存在，再决定补记录还是改措辞"
keywords: ["check-docs", "test:docs", "悬空 ADR 引用", "dangling ADR", "Amends", "ADR 编号断号", "伪造决策历史"]
status: active
created: 2026-12-27
source: pi-desktop
---

症状：pnpm test:docs（docs/scripts/check-docs.mjs 的 `every ADR links to existing ADRs`）报 `adr/XXXX.md: cites ADR NNNN, which no ADR record declares`。成因：本 fork 的 ADR 编号存在断号（如 0001-0461 后直接跳 0463），被引用的编号从未有对应文件，可能来自上游或已消失的记录。诊断：`git log --all --diff-filter=D -- 'docs/adr/NNNN*'` 确认本地历史从未存在该文件；上游当前 ADR 集合的编号上限可用 GitHub API（经 gh-proxy.com 免 token 读 public 仓库）核对。处置：check-docs.mjs 没有外部编号/撤销编号的豁免机制，且不得凭空补写 ADR 记录（等于伪造决策历史）——若被引决策确无记录，只改措辞（把 `ADR NNNN` 改成对该规则的文字描述并从前置元数据 `Amends:` 里去掉该编号），保留可核事实。
