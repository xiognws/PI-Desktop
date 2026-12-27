---
id: "TIP-20261227-host-core-cfg-unix-import"
title: "host-core 测试命令与 cfg(unix) 门控 import 的坑"
keywords: ["host-core", "cargo test --lib", "no targets specified", "OnceLock", "cfg(unix)", "E0433", "MSYS PATH", "cargo test --locked"]
status: active
created: 2026-12-27
source: pi-desktop
---

两条会浪费几分钟的坑：1) host-core 是 bin crate，`cargo test -p host-core --lib` 会报 `no targets specified in the manifest`；按仓库门禁用 `cargo test -p host-core --locked -- <模块路径过滤>`。2) `crates/host-core/src/tools/shell.rs` 顶部把 `OnceLock`（以及 `Stdio`、`Duration`）放在 `#[cfg(unix)]` 下导入，新增 `#[cfg(windows)]` 分支使用它们会直接 E0433 并连带若干衍生 E0425/E0308；先确认 import 的平台门控再写跨平台代码。附：从 agent 的 MSYS bash 里跑 Rust 测试时，进程 PATH 是 POSIX 风格（`/c/...`），任何断言 "PATH 条目以 / 开头/绝对" 的测试都会假失败——这类断言必须 cfg 到 Unix。
