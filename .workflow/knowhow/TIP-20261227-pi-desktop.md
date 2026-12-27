---
id: "TIP-20261227-pi-desktop"
title: "PI-Desktop 压缩触发值的三层归属与分档封顶的正确落点"
keywords: ["压缩阈值", "compaction", "trigger", "分档封顶", "contextWindow", "automaticCompactionThresholdFor", "contextBudgetLimitsFor", "native pi", "agent_core"]
status: active
created: 2026-12-27
source: pi-desktop
---

排查压缩触发值时容易只改一处。实际有三层：1) agent-runtime automaticCompactionThresholdFor（budget 路径）；2) agent-runtime contextBudgetLimitsFor（自己调 builtinAutoCompactionThresholdFor 算 autoCompactAt，另一条路径）；3) native pi 运行时（Rust agent_core，独立二进制，supervisor 每次物化到 .pi-desktop/pi-host/current/bin/ 后清理）内部自算 64%×window，仓库内改不到。2026-12-27 合入 main（d043efe36+659fec264）：分档封顶（≥1M→300K、≥300K→200K、小窗口纯公式不变）必须同时打在 1) 和 2)（pi-desktop 策略、contextWindow 基准），只打一处会被 vitest 的 400K/1M 断言抓包。坑：piDesktopAutoCompactionThreshold 的入参是 effectiveWindow（=inputLimit），分档基准必须用 budget.contextWindow，否则 1M 窗口模型 inputLimit<1M 会落错档。测试：context-budget.test.ts 26/26。
