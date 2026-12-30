---
id: "TIP-20261227-pi-desktop-host-core-windows-26-tool-budget-tool"
title: "PI-Desktop host-core 全套测试在 Windows 上有 26 个既有失败（tool_budget/tools/windows_tests），判定回归需基线对照"
keywords: ["host-core", "tool_budget", "windows_tests", "基线对照", "transcript", "keep-last", "LNK1104", "回归判定"]
status: active
created: 2026-12-27
source: pi-desktop
---

症状：在 host-core 改动后跑全套测试，tool_budget 19 个、tools 4 个、background_tasks::windows_tests 3 个失败，疑似回归。
根因：这三组是 Windows 上既有的环境性失败（tokio::task::yield_now 在 Windows 调度下 poll_once 即完成、进程树语义差异），与改动无关。
正确姿势：在同一提交的基线（主 checkout）串行重跑同名测试对照分布是否一致；注意 host-core 是二进制 crate（测试用 cargo test -p host-core 不带 --lib），且不要与另一 cargo 进程共用 CARGO_TARGET_DIR 并发跑（会 LNK1104 文件锁）。
另外：transcript 文件重写是 JSONL keep-last（同一 id 多行，后写赢）；read_transcript_window 层不去重，任何扫描/修复器必须按 id keep-last 去重，否则每次启动都会重复处理被遮蔽的旧行并追加新行。
