---
id: "TIP-20261227-windows-bash-path-minigit"
title: "Windows 上 Bash 子进程 PATH 可能只剩内置 minigit 目录"
keywords: ["user_login_path", "prepend_path", "minigit", "PATH MISSING node pnpm cargo", "ADR 0045", "ADR 0475", "bundled shell", "E2E-019d"]
status: active
created: 2026-12-27
source: pi-desktop
---

症状：Bash 工具里 node/pnpm/npm/cargo/python 全部 `command -v` 为 MISSING，但用户终端能正常解析，而且这些工具确实装在盘上（常在 D:/E: 而非 C:）。成因链：`apps/desktop/electron/ipc/host-runtime/bash_launch.rs` 与 `crates/host-core/src/background_tasks/launch.rs` 把 `env_path` 设为 `shell::user_login_path()`；该函数在 Windows 下曾直接返回 `None`（ADR 0045 的登录 shell 探测是 Unix-only），于是 `crates/host-core/src/tools/mod.rs` 走 `prepend_path(None, bundle_dir)`，用内置 minigit 目录**替换**而非前缀子进程 PATH。排查顺序：先看 `user_login_path()` 的平台分支，再看 `prepend_path` 的 base 是否为 None；不变量是内置目录只能 prepend 在前（ADR 0475），不得丢弃宿主已继承的 PATH。注意 spec 早于实现：`docs/spec/03-runtime/07-process-model.md` 已写明 "falls back to the inherited PATH"，实现未兑现属于漂移，不要当成新增特性。
