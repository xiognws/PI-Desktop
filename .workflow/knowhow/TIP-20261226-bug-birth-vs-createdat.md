---
id: "TIP-20261226-bug-birth-vs-createdat"
title: "多副本便携安装共用数据目录：历史会话消息会伪装成现行 bug，先对 birth vs createdAt"
keywords: ["会话取证", "birth time", "createdAt", "多副本", "数据目录", "旧构建", "Local OCR", "误判现行bug", "JSONL", "sessions"]
status: active
created: 2026-12-26
source: pi-desktop
---

症状：历史会话消息的行为与现行代码矛盾（如 [Local OCR: 标签后无识别文本），疑似现行 bug。修复/上报前先核对：会话 JSONL 文件的 birth 时间 vs 消息内 createdAt。若 birth 晚于 createdAt 几十分钟以上，该文件是复制/迁移进来的，消息由别处（可能是已删除的旧构建实例，如 I: 盘副本）产出，不能作为现行代码的罪证。本例（2026-12-26）：坏消息 createdAt 12:41/12:50，文件 birth 13:17/13:35，实为 I: 盘旧实例产物；现行构建（D:\PiExe 便携版 v0.25.3，11:47 构建）拼接逻辑逐字核验正确。相关：D:/PiWorkspace/data/logs 里同目录混有 5 个宿主 app.asar 路径（多个 temp 解压 + E: 两个副本 + I:），是该数据目录被多实例共用的直接证据。
