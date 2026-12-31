---
id: "TIP-20261227-pi-desktop"
title: "PI-Desktop 压缩触发值的三层归属与分档封顶的正确落点"
keywords: ["压缩阈值", "compaction", "trigger", "分档封顶", "contextWindow", "automaticCompactionThresholdFor", "contextBudgetLimitsFor", "native pi", "agent_core"]
status: active
created: 2026-12-27
source: pi-desktop
---

排查压缩触发值时容易只改一处。实际有四层：1) agent-runtime automaticCompactionThresholdFor（budget 路径）；2) agent-runtime contextBudgetLimitsFor（自己调 builtinAutoCompactionThresholdFor 算 autoCompactAt，另一条路径）；3) agent-runtime context-coordinator.ts 的 builtinPolicies.autoCompactAt（plugin budget.compactAt 路径）；4) native pi 运行时（Rust agent_core，独立二进制，supervisor 每次物化到 .pi-desktop/pi-host/current/bin/ 后清理）内部自算 64%×window，仓库内改不到。2026-12-30 修订分档（旧档 ≥300K→200K 作废）：≥1M→300K、≥256K→200K、<256K 按 200/256=78.125% 比例（与 200K 档在 256K 处连续）；统一入口 shared/context-window.ts 的 piDesktopAutoCompactionThresholdForWindow(contextWindow, inputLimit?)（比例用 inputLimit、分档用 contextWindow）。坑：比例入参是 effectiveWindow（=inputLimit），分档基准必须用 budget.contextWindow，否则 1M 窗口模型 inputLimit<1M 会落错档。测试覆盖：context-budget / model-context-percent / context-strategy-budget(-isolation) / compaction-convergence。
