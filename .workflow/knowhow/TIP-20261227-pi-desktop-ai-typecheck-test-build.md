---
id: "TIP-20261227-pi-desktop-ai-typecheck-test-build"
title: "PI-Desktop 仓库 AI 子代理跑 typecheck/test/build 的环境坑与正确姿势"
keywords: ["子代理校验", "node PATH", "pnpm 12", "junction", "worktree", "vite SSR", "transport disconnected", "idle timeout", "分离进程", "node --test", "挂死", "scoped tests"]
status: active
created: 2026-12-27
source: pi-desktop
---

在这仓库给 AI 子代理跑 typecheck/test/build 时：① node v24 在 D:\Program Files\nodejs，沙箱 PATH 里没有（只有 minigit），需从注册表 PATH 定位并 export PATH 前缀；② pnpm 12 + worktree 内 junction node_modules 会报 'workspace hoist directory is not a real directory' → worktree 内改用 node --run <script> 按包拓扑序执行，权威 pnpm 门禁放在合并后的主检出上跑；③ 全量桌面套件 node --test（901 文件）会环境性挂死（vite SSR 'transport was disconnected, cannot call fetchModule'），子代理跑前台长命令会被 idle-timeout 杀掉 → 只跑改动面相关测试文件；长命令用分离进程：.bat 写进会话 scratch，Start-Process -PassThru 启动，日志埋 EXIT_*= 锚点，另一个包轮询锚点判定；④ 主检出 node_modules 的 @pi-desktop/* junction 可能被子代理改指向 worktree 包，删 worktree 前必须先指回主检出并跑 AGENTS.md §5 的 shim 检查（grep -l worktrees/ node_modules/.bin/*）。⑤ main 基线本身有预存红（如 prompt-templates OCR 测试是用户 WIP），交付按改动面 scoped 校验并记录残留风险。
