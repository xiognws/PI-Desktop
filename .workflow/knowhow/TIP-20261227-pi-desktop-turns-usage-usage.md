---
id: "TIP-20261227-pi-desktop-turns-usage-usage"
title: "PI-Desktop turns 表 usage 盲区：中转不回 usage 的估算兑底与替换规则"
keywords: ["usage", "turns表", "估算", "costStatus estimated", "merge_usage", "中转不回usage", "统计盲区", "backfill", "end_turn_settling"]
status: active
created: 2026-12-27
source: pi-desktop
---

现象：某些 OpenAI 兼容中转（如 xtzyx）在流式响应中完全不回 usage，agent 层拿到的 assistant 消息 meta.usage 为 ABSENT，turns 表对应轮次 input/output 全为 0（含 completed 状态），所有基于 turns 的统计对这类 provider 全盲。修复（2026-12-27 合入 main，d043efe36）：1) host-core end_turn_settling 在无任何 usage 时用持久化 transcript 估算（~4 字符/token，assistant 计输出、其余计输入），JSON 标 costStatus:"estimated"（shared 类型早有此枚举，勿新加 usageOrigin 枚举值）；2) usage::merge_usage 规则：estimated 与真实数据相遇时整体替换不叠加，两个 estimated 保留第一个；3) db::migrations::boot_maintenance 调 backfill_estimated_turn_usage 幂等回填历史行（+ idx_messages_turn 部分索引）。新增测试：sessions::usage::tests（估算兑底 + 替换规则，8/8）。
