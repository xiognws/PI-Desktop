---
id: "TIP-20261226-pi-desktop-gpu"
title: "PI-Desktop 客户端反复闪退根因与 GPU 回退标记的一次性限制"
keywords: ["闪退", "renderer.process.gone", "GPU", "硬件加速", "renderer-crash-loop.json", "disable-gpu", "崩溃循环", "STATUS_BREAKPOINT", "diagnostics.log"]
status: active
created: 2026-12-26
source: pi-desktop
---

症状：客户端反复闪退，logs/app/diagnostics.log 出现多条 renderer.process.gone。根因：本机 GPU 加速不稳定；应用有自愈回退（5 次启动崩溃 → 写 <userData>/renderer-crash-loop.json → 重启禁 GPU），但该标记是一次性的：健康会话 10 分钟后自动清除（renderer-crash-loop.ts GPU_FALLBACK_STABLE_MS），之后启动又恢复 GPU → 循环复发（12-24 崩溃循环→清标记→12-26 复发即此模式）。注意：应用没有用户级 GPU 设置；data/crash-dumps/settings.dat 是 Crashpad 的数据库，不是应用设置。userData 实际解析为 D:/PiWorkspace/userdata（不是 D:/PiWorkspace/data）。修复分层：临时=手动写 renderer-crash-loop.json（仅保下一次启动）；持久无代码=快捷方式目标加 --disable-gpu；产品级=新增'禁用硬件加速'用户设置并在安装阶段启动路径消费、用户选择时跳过自动清除。
