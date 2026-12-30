---
id: "TIP-20261227-pi-desktop-token-smart-mode-json"
title: "PI-Desktop 智能分流（省token优化）排查：smart_mode_json 三态语义"
keywords: ["smart_mode_json", "智能模式", "turnRouting", "省token", "enabled false", "快照", "会话级开关", "sync_smart_pair"]
status: active
created: 2026-12-27
source: pi-desktop
---

现象：设置里配好了智能模型对（smartModeMain/Sub* + smartModeTurnRouting=true），但省 token 分流感觉没生效。根因：设置层只是模板，分流必须会话级激活。sessions.smart_mode_json 三态：NULL=从未开启；{"enabled":false}=用户明确退订（选了单模型）；{"enabled":true,"main":{...},"sub":{...},"policy":{...}}=激活。全量核对 SQL（node:sqlite 只读拷贝 pi.sqlite 后执行）：SELECT CASE WHEN smart_mode_json IS NULL THEN 'NULL' ELSE json_extract(smart_mode_json,'$.enabled') END, COUNT(*) FROM sessions WHERE deleted_at IS NULL GROUP BY 1; 运行证据看 logs/agent/tool.log 的 smart-mode escalated 行（from/to/reason/step）。sync_smart_pair 只回写已有非退订快照的会话，跳过 NULL 与 {"enabled":false}。相关代码：crates/host-core/src/sessions/smart_mode.rs、db/session_smart_mode_migration.rs。
