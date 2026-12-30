---
id: "TIP-20261227-pi-desktop-worktree-desktop-typecheck"
title: "PI-Desktop 专用 worktree 里跑 desktop typecheck 的正确环境配方"
keywords: ["worktree", "typecheck", "pnpm offline", "workspace dist", "junction", "PI-Desktop 验证环境"]
status: active
created: 2026-12-27
source: pi-desktop
---

症状：在专用 worktree 里跑 pnpm --filter @pi-desktop/desktop typecheck，报一串 Cannot find module '@pi-desktop/*' 与 implicit any。
根因：worktree 没有 node_modules 与 workspace 包的 dist；用 junction 指向主 checkout 的 node_modules 会因解析回主 checkout 的旧 dist / 旧类型而失败，且 pnpm 会清掉 junction。
正确姿势：① 在 worktree 根跑 pnpm install --frozen-lockfile --offline（内容可寻址 store 已热，约 1 分钟）；② 用主 checkout 的 tsc 逐个构建 workspace 包 dist：packages/i18n、racp、host-runtime、agent-host、agent-runtime、computer-use、plugin-devkit（node <主checkout>/node_modules/.pnpm/typescript@5.9.3/node_modules/typescript/bin/tsc -b <pkg>）；③ 再跑 pnpm --filter @pi-desktop/desktop typecheck。合并回 main 后主 checkout 无需这些 dist（主 checkout 自己的验证只跑 Rust 测试与 node --test 即可）。
