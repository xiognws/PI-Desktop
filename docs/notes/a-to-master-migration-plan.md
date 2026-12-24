# 迁移计划：把 PiPiAgent (A) 的独有能力迁到 PI-Desktop master 基线

- Status: 计划待批准。尚未实施任何迁移代码。
- Date: 2026-12-24
- 源（A）: `E:\1_Project\Pi\PI-Desktop` — `xiognws/PiPiAgent`，品牌 Nubo，`0.22.128`
- 目标（B / master）: `E:\1_Project\Pi\PI-Desktop-master` — `xiognws/PI-Desktop` main，上游 `vastsa/PI-Desktop` `0.25.2-beta.3`
- 方向：**以 B 为新基线**，A 的独有能力以适配补丁叠加

---

## 0. 为什么这不是一次"合并"

先纠正一个容易误判的前提：**A 与 B 不是同一棵树的两个版本，而是分叉出的两个产品。**

| 证据 | 数值 |
| --- | --- |
| 提交历史交集 | A 近 400 条中只有 **3 条** 能在 B 近 800 条里找到同主题 |
| 文件规模 | A 7,665 个受版本控制文件 / B 5,008 个 |
| 树差异 | 4,691 条差异记录：**2,463** 个同路径文件内容不同，**1,234** 个仅 A 有，**980** 个仅 B 有 |
| 包命名空间 | A = `@nubo/*`，B = `@pi-desktop/*` |
| 上游 pin | A pin `@earendil-works/pi-agent-core@1.5.0`，B pin `1.10.0` |
| Rust workspace | A **7 个 crate**（`host-core`、`agent-core`、`autotest-core`、`autotest-db`、`native-text`、`llama-sys`、`sandbox-probe`）；B 只有 `["crates/host-core"]` 一个。迁移后 B 应扩到 **6 个**（不含 `sandbox-probe`） |

B 领先 A 约三个版本，并且已经自行演进出一批 A 完全没有的能力（memory / session_artifacts / background_tasks / session_experts / MCP / voice / computer-use / session_worktrees / session_goals / lan-webui / codemode / delegation-* 等）。A 领先 B 的则是另一批（autotest / pi-cli / python-runtime / Rust kernel / 一批 UI 扩展）。

**因此冲突处理原则定为：B 为准，A 的能力做适配叠加。** 凡是 B 已有等价或更新实现的地方，不搬 A 的旧实现，只搬 B 缺的那部分。

---

## 1. 范围（已确认）

### 1.1 迁移

| # | 资产 | A 侧位置 | 规模 |
| --- | --- | --- | --- |
| M1 | autotest 全套 | `crates/autotest-core`、`crates/autotest-db`、`packages/autotest-framework`、`services/autotest`、`plugins/autotest-shell`、`apps/desktop/src/features/surfaces/autotest`、`apps/desktop/electron/autotest` | core 125 `.rs` / 48,598 行；UI 14 文件；service 37 TS / 2,087 行；34 个测试文件 |
| M2 | Rust kernel | `crates/agent-core` + `crates/llama-sys` + `crates/native-text` | agent-core 147 `.rs` / 63,942 行 |
| M3 | pi-cli | `apps/pi-cli` | 44 文件 / 4,846 行 TS |
| M4 | python-runtime | `packages/python-runtime` + `scripts/sync-python-runtime.mjs` | bundle 壳 37 KB（真实 CPython 树由 `bundle.mjs` 按 `inputHash` 构建，约 182 MiB） |

### 1.2 明确不迁

- B 已有且更成熟的：memory、session_artifacts、background_tasks、session_experts、MCP、voice、computer-use、session_worktrees、session_goals、lan-webui、codemode、delegation-*、experts、config_sync、turn_permissions
- `crates/sandbox-probe` — 与本次四块无关
- A 的 `zh-TW` locale（B 已收敛为仅 en + zh-CN，见 `ee3c6a645`）
- A 的 voice/computer-use **移除** 决策（`docs/adr/0399-remove-voice-feature.md`、`0460-remove-the-computer-use-capability.md`）——B 侧保留这些功能，不跟随 A 删除
- A 的 450 份 ADR 中未被上述四块引用的部分

### 1.3 ADR / docs

只迁被 M1–M4 实际引用的 ADR 与 spec 段落。已确认引用的锚点：

- `docs/adr/0413`、`0492` — autotest-db schema 与 migration 归属（`crates/autotest-core/Cargo.toml` 注释直接引用）
- `docs/adr/0436` — kernel supervisor 状态（`runtime/sidecar.ts:1004`）
- `docs/spec/06-delivery/04-e2e-test-plan.md` — autotest 的验收口径（A 侧 1,362,261 字节 vs B 侧 54,910，差 1.3 MB，需人工挑段落而非整搬）

---

## 2. 三个必须先解决的结构性冲突

这一节是本计划的重点。M1–M4 不是"拷贝四个目录"就能完成的，每一块都撞在 B 的架构决策上。

### 冲突 C1（最高风险）：A 的 Rust kernel 与 B 的 TS runtime 是两条并行执行路径

A 是**双运行时**：

```ts
// A: apps/desktop/electron/main/runtime/sidecar.ts:320
s.runtime === "rust" ? adaptKernelEvent(params) : (params as AgentEventEnvelope);
```

- `agent-sidecar-launch.ts:38` 定义 `type AgentSidecarRuntime = "node" | "rust"`
- `agent-sidecar-launch.ts:161` 默认 `runtime: "rust"`
- kernel 适配层：`kernel/kernel-adapter.ts` (653) + `kernel/kernel-methods.ts` (63) + `kernel/kernel-prompt.ts` (505) + `super-agent-bridge.ts` (794) ≈ 2,181 行

**B 完全没有 kernel 这一层**：`apps/desktop/electron/main/kernel/` 不存在，`crates/host-core` 与 `apps/desktop/electron` 对 `agent_core` 零引用，B 走的是 `packages/agent-runtime`（TS，pin pi-agent-core 1.10.0）。

后果：迁 M2 不是加一个 crate，而是给 B 引入**第二个 agent 执行引擎**。而 A 的 kernel pin 的是 pi-agent-core 1.5.0 时代的语义，B 已是 1.10.0。两边的 turn / tool-call / abort / cancellation / usage 语义必须逐条对齐，否则同一个会话在两条路径下表现不同。

> 附带澄清（已核实）：`crates/host-core` 里那 4 处 "agent-core" 引用（`hooks.rs:3`、`rewind.rs:5`、`rpc/support.rs:389`、`knowledge/knowledge_listener.rs:3`）**全是文档注释，不是编译依赖**。所以 Rust 侧的耦合只有 `agent-core → llama-sys / native-text` 这一条，host-core 不必为 kernel 改动。

### 冲突 C2：`agent-core` 无条件依赖 `llama-sys`，没有 feature gate

- `crates/agent-core/src/provider/mod.rs:16` — `pub mod local_inference;`，无条件
- `provider/local_inference.rs:531-555` — `llama_sys::Model` / `Context` / `Runtime` 直接使用
- `local_inference.rs` 834 行 + `tests.rs` 301 行

**已确认决策：`agent-core` + `llama-sys` + `native-text` 全迁，连带本地推理链。** 因此 M2 的验收包含 llama-sys 的构建链（含 `fetch-llama-runtime.ps1` / `fetch-local-model.ps1`）在 B 侧可跑通。

注意这会改变 B 的发布产物体积与构建时间，需要与 B 现有的 `[profile.release] lto = true, codegen-units = 1`（`Cargo.toml:15-18`，为把二进制从 19.5 MB 压到 12.8 MB 而设）一起重新评估。

### 冲突 C3：`native-text` 名字有误导，它是必须迁的编码修复

`crates/native-text` **不是**语义搜索/向量检索。它是 Windows 子进程输出编码解码：

```
//! Decode text that a Windows program produced, without assuming it is UTF-8.
//!   python 无 PYTHONUTF8 + .bat 内建命令 → ANSI 代码页 936
//!   PowerShell 重定向 → UTF-16
//!   规范工具 → UTF-8
//! 逐行判定，不逐 buffer（一个日志可以真混合两种编码）
```

- 227 行，**零外部依赖**（仅 `windows-sys` 的 `Win32_Globalization`）
- A 侧 4 处使用：`agent-core/src/exec.rs`、`host-core/src/tools/bash_runtime.rs`、`output_options.rs`、`process_runner.rs`
- **B 侧完全没有等价实现**：grep `decode_native_text|CHILD_UTF8_ENV|native_text` 在 B 全树为空

不迁它的后果是具体的：B 上 python / `.bat` / PowerShell 重定向的中文输出会变成 `??`（`但` = `b5 ab` GBK → 每字节一个替换字符）。B 的 tools 目录是 `bash_launch.rs` / `process_group.rs` / `windows_process_tree.rs`，与 A 的 `bash_runtime.rs` / `process_runner.rs` 命名不同，所以这是**移植而非替换**，要找到 B 侧对应的输出处插入解码。

---

## 3. 迁移顺序

四块之间有依赖，顺序不能随意调换。

```
C3 native-text  ─┐
                 ├─→ M2 agent-core (+llama-sys) ─→ M3 pi-cli ─→ M1 autotest
C3 native-text  ─┘                                    ↑
                                              M4 python-runtime
```

理由：

1. **C3 先行**。227 行、零依赖、B 侧无等价物，且是 M2 的编译前提（`exec.rs` 用它）。风险最低、收益立即，作为整个迁移的第一个可验证增量。
2. **M2 第二**。它是最重的一块，也是唯一会引入并行执行路径的（C1）。必须在 M1/M3 之前落地并验证，否则 autotest 跑起来后无法区分"autotest 的问题"和"双运行时的语义漂移"。
3. **M3、M4 第三**。两者都要先于 M1 可用，但依赖方式不同（见下）：`pi-cli` 在 A 侧**没有任何 TS/Rust 引用者**（宽松 grep 亦为空），它是独立可执行入口，迁它是为了 autotest/evals 的驱动场景；`python-runtime` 由 A 的 `apps/desktop/package.json` 的 `bundle:python` 脚本驱动，并被 `scripts/release.mjs:57-60` 与 `scripts/check-release-docs.mjs` 引用，即**发布链耦合**而非运行时引用。
4. **M1 最后**。它是消费者，横跨 Rust（autotest-core/db）+ TS（framework/UI/service）+ 插件（autotest-shell）+ **sidecar 二进制**四层，且要求 B 的 `Cargo.toml` workspace members 从 `["crates/host-core"]` 扩到 6 个 crate。

> **关键机制（已核实）**：`crates/autotest-core` 编译出的是名为 **`pi-autotest`** 的可执行文件（`Cargo.toml` 的 `[[bin]] name = "pi-autotest"`），它不是被 Rust 引用的 crate，而是运行时被拉起的 **sidecar 进程**。接线点：
> - `electron/main/app-features.ts:27` — `platform === "win32" ? "pi-autotest.exe" : "pi-autotest"`；`:38-39` 按 `existsSync(engine)` 决定是否启用 autotest 特性
> - `electron/autotest/service.ts:57-63,91` — 打包内路径 `<serviceDir>/pi-autotest(.exe)`
> - 由 `build-pipeline --with-autotest` 编译（`app-features.ts:5` 注释），实现在 `scripts/build-pipeline.mjs` / `build-pipeline-lib.mjs`，`package-linux.mjs` / `package-windows.mjs` 亦参与
>
> 所以 M1 迁的是"一个 Rust sidecar + 一套 Vue UI + 一条构建流水线"，不是三个目录。

---

## 4. 分步计划

执行策略：**一个大分支 `feat/migrate-pipiagent-capabilities` 一次性迁完**（已确认）。下面的 Step 是该分支内的提交顺序，每个 Step 自带验收，不是独立分支。

### Step 0 — 准备（不动产品代码）

1. 从 B 的 `main` 建 `feat/migrate-pipiagent-capabilities`（B 主 checkout 当前有未提交改动：`AGENTS.md`、`CLAUDE.md`、`ComposerEnvironmentBar.tsx`、`crates/host-core/src/db/repositories.rs`、`rpc/git_rpc.rs` 等，**不得覆盖或丢弃**；用独立 worktree 操作）。
2. 在 A 侧确认 M1–M4 四块的测试基线是绿的，记录每条命令与其结果，作为迁移后的对照。
3. 建立差异台账 `docs/notes/a-to-master-migration-ledger.md`：每迁一个文件登记源 commit、目标路径、冲突处理决定。

**验收**：worktree 就绪；A 侧基线命令与输出已记录。

### Step 1 — C3：native-text（第一个增量）

1. 新建 `crates/native-text`（A 版 227 行原样搬，零依赖）。
2. B 的 `Cargo.toml`：`members = ["crates/host-core", "crates/native-text"]`。
3. 在 B 的子进程输出处接 `decode_native_text` + `CHILD_UTF8_ENV`。落点候选：`crates/host-core/src/tools/bash_launch.rs`、`process_group.rs`。A 的落点是 `bash_runtime.rs` / `output_options.rs` / `process_runner.rs`，**B 无同名文件，需逐处对照，不做机械替换**。
4. `agent-core` 落地后（Step 2）再补 `exec.rs` 的落点。

**验收**：
```bash
cargo test -p native-text --locked
cargo build --workspace --locked
```
手工验证：在中文 Windows 上让子进程输出 GBK（无 `PYTHONUTF8` 的 python + `.bat`），B 侧 Bash 工具结果不再出现 `??`。

### Step 2 — M2：agent-core + llama-sys

1. 搬 `crates/llama-sys`、`crates/agent-core`（147 `.rs` / 63,942 行）。
2. 搬 A 的 `scripts/fetch-llama-runtime.ps1`、`scripts/fetch-local-model.ps1`。
3. B 的 `Cargo.toml` 加这两个 member；保留 B 的 `[profile.release]` 设置，重新测二进制体积。
4. **C1 的正题**：把 kernel 适配层（`kernel-adapter.ts` 653 / `kernel-methods.ts` 63 / `kernel-prompt.ts` 505 / `super-agent-bridge.ts` 794）落到 B 的 `apps/desktop/electron/main/kernel/`，并在 B 的 `runtime/sidecar.ts` 引入 `runtime: "node" | "rust"` 分支。
5. **默认值决策**：B 的默认保持 `"node"`（B 现有行为不变，A 的 `runtime: "rust"` 默认**不跟随**）。kernel 作为可切换能力引入，符合 AGENTS.md §3「默认不改用户可见行为」。
6. 语义对齐清单：turn 边界、tool-call 编码、abort / cancellation、usage 上报、stop 语义。A pin pi-agent-core 1.5.0，B pin 1.10.0，差异按清单逐条走。

**验收**：
```bash
cargo build --workspace --locked
cargo test -p agent-core --locked
cargo fmt --check && cargo clippy --workspace --all-targets
pnpm --filter @pi-desktop/desktop typecheck
```
手工验证：同一会话在 `runtime: "node"` 与 `"rust"` 下 turn 数、tool 调用序列、abort 行为一致。

### Step 3 — M4 + M3：python-runtime、pi-cli

1. 搬 `packages/python-runtime`（bundle 壳 + `bundle.mjs` / `verify.mjs` / `MANIFEST.json` 的 `inputHash` 复用机制）。
2. 搬 A 的 `scripts/sync-python-runtime.mjs`、`scripts/python-runtime.lock.json`、`scripts/python-tools`。
3. 接 B 的落点：`electron/main/python-runtime.ts`、`python-scan.ts`、`ipc/python-ipc.ts`、`runtime/host.ts`、`host-process.ts`。
4. 搬 `apps/pi-cli`（44 文件 / 4,846 行）与 A 的 `cli-chat-bridge.ts`、`cli-chat-ipc.ts`。
5. **命名空间**：`@nubo/python-runtime` → `@pi-desktop/python-runtime`，`@nubo/pi-cli` → `@pi-desktop/pi-cli`。`pnpm-workspace.yaml` 的 `packages` 从 `["apps/*", "packages/*", "docs"]` 确认能覆盖新增包。
6. `bundle.mjs` 依赖 `../../../scripts/platform-pack.mjs` 的 `packProfile`（A 侧独有），需一并搬或提供 B 侧等价。
7. **发布链耦合**：A 的 `apps/desktop/package.json` 有 `"bundle:python": "pnpm --filter @nubo/python-runtime bundle && node ../../scripts/sync-python-runtime.mjs"`；`scripts/release.mjs:57-60` 与 `scripts/check-release-docs.mjs` 都引用该包。B 侧需同步这三处，否则 python 树不会被打包、发布校验会因缺包而失败。

**验收**：
```bash
pnpm --filter @pi-desktop/python-runtime build
pnpm --filter @pi-desktop/python-runtime verify
pnpm --filter @pi-desktop/pi-cli build
pnpm -r --if-present test
```
手工验证：B 上 python 工具可执行中文输出脚本且不乱码；pi-cli 能起一轮对话。

### Step 4 — M1：autotest 全套

1. 搬 `crates/autotest-db`（依赖干净：rusqlite / chrono / serde / serde_json / regex，**不依赖 agent-core**）。
2. 搬 `crates/autotest-core`（125 `.rs` / 48,598 行）。
3. B 的 `crates/host-core/Cargo.toml` 加 `autotest-db = { path = "../autotest-db" }`（A 侧唯一一行 autotest 引用）。
4. 搬 `packages/autotest-framework` + `requirements.lock.json` + `scripts/bundle.mjs` / `install-deps.mjs` / `verify.mjs`。
5. 搬 `services/autotest`（`runner` / `ui` / `ui-shell` / `prompts` / `requirements-runtime.txt`；37 TS / 2,087 行）。
6. 搬 `plugins/autotest-shell`（10 文件）；B 的 `plugins/` 目录不存在，需新建并对齐 B 的插件 manifest 契约。
7. 搬 UI：`apps/desktop/src/features/surfaces/autotest`（14 文件）+ `styles/autotest-native.css` + `electron/autotest/service.ts` + `electron/main/autotest-ui-protocol.ts`。
8. 搬 A 的 34 个 `apps/desktop/test/autotest-*.test.mjs`。
9. 接 sidecar 接线：`electron/main/app-features.ts`（特性开关）与 `electron/autotest/service.ts`（`pi-autotest` 二进制解析路径）。
10. 搬 autotest 的构建流水线：`scripts/build-pipeline.mjs`、`build-pipeline-lib.mjs`、`autotest-host-ui-check.mjs`、`autotest-ui-check.mjs`、`autotest-ui-contrast.mjs`、`autotest-ui-shots.mjs`，以及 `--with-autotest` 开关；`package-windows.mjs` / `package-linux.mjs` 需相应接入。
11. i18n：autotest 的用户可见字符串按 AGENTS.md §8 走 B 的 i18n，**只出 en + zh-CN**。

**验收**：
```bash
cargo build --workspace --locked
cargo test -p autotest-core -p autotest-db --locked
cargo fmt --check && cargo clippy --workspace --all-targets
pnpm --filter @pi-desktop/desktop typecheck
pnpm lint
pnpm -r --if-present test
```
手工验证（用户路径，非仅纯函数）：在 B 上从入口打开 AutoTest workbench → 建项目 → 跑一轮 → 看到 verdict。

### Step 5 — ADR / spec 同步

1. 搬被引用的 ADR（`0413`、`0492`、`0436`），编号若与 B 的 ADR 序列冲突则重编号并保留来源注记。
2. `docs/spec/06-delivery/04-e2e-test-plan.md` 按段落挑选合并（A 1.36 MB vs B 54.9 KB，禁止整搬）。
3. 按 AGENTS.md §13 更新受影响 spec。

**验收**：`node scripts/check-agent-policy-sync.mjs` 绿；引用链无悬空。

### Step 6 — 收口

```bash
pnpm build:js
pnpm --filter @pi-desktop/desktop typecheck
pnpm lint
pnpm -r --if-present test
cargo fmt --check
cargo test --workspace --locked
cargo clippy --workspace --all-targets
node scripts/check-architecture.mjs
```

`check-architecture.mjs` 会盯 Rust 文件 >1000 LOC 的增长。`autotest-core` 与 `agent-core` 是按 crate 整体迁入的，需确认它们的阈值判定与 allowlist 处理（B 已有先例：`f2b4f559e chore(architecture): allowlist the grown config-sync apply tests`）。

---

## 5. 已知风险

| # | 风险 | 影响 | 处置 |
| --- | --- | --- | --- |
| R1 | **双运行时语义漂移**（C1） | 同一会话在 node/rust 下行为不同；A pin pi-agent-core 1.5.0，B 为 1.10.0 | Step 2.6 语义对齐清单；B 默认保持 `"node"`，kernel 仅作可切换能力 |
| R2 | llama-sys 引入使发布产物与构建时间变化 | 与 B 的 `lto=true, codegen-units=1`（19.5→12.8 MB 优化）冲突 | Step 2.3 重新测体积；必要时对 llama-sys 单独放宽 codegen |
| R3 | B 的 tools 层与 A 命名不同（`bash_launch.rs` vs `bash_runtime.rs`），编码修复不能机械替换 | 漏接则中文乱码残留 | Step 1.3 逐处对照，不批量 sed |
| R4 | `bundle.mjs` 依赖 A 独有的 `scripts/platform-pack.mjs` 的 `packProfile`；python-runtime 又被 `release.mjs` / `check-release-docs.mjs` 引用 | python-runtime 构建或发布校验失败 | Step 3.6 一并搬 `platform-pack.mjs`；Step 3.7 同步发布链三处 |
| R5 | B 主 checkout 有未提交改动 | 误覆盖用户工作 | 全程在独立 worktree 操作，不 stash、不 discard |
| R6 | 一个大分支一次性迁完（已确认策略） | 冲突集中、回滚粒度粗、验收周期长 | 用 Step 1–6 的提交顺序与逐 Step 验收缓解；每个 Step 一个 commit，便于二分定位 |
| R7 | autotest 横跨 Rust+TS+插件三层，B 无 `plugins/` 目录 | 插件 manifest 契约可能对不上 | Step 4.6 先对齐 B 的插件契约再搬 |
| R8 | `04-e2e-test-plan.md` 差 1.3 MB | 整搬会污染 B 的 spec | 只挑被 autotest 引用的段落 |
| R9 | `pi-autotest` 是 sidecar 二进制，靠 `existsSync` 静默降级 | 二进制没编出来时 autotest 只是**悄悄不可用**，不报错，容易误判为迁移成功 | Step 4.9/4.10 后必须验证 `pi-autotest.exe` 实际产出且 `app-features.ts` 返回 `autotest: true`，不能只看构建通过 |
| R10 | autotest 的 UI 是 `services/autotest/ui` 下的**独立 Vue 子项目**（自带 `package.json` / `tsconfig.app.json` / 已存在 `dist/`） | 与 B 的 React 技术栈不同，构建链需并存 | 保留其独立构建（`pnpm-lock.yaml` 与根 `pnpm-lock.yaml` 分离），不要并入 B 的 workspace |

---

## 6. 不在本计划内

- A 独有的 UI 扩展（RadialMenu、SideQuestion、KnowledgePage、ToolsPage、workpanel 终端/问题清单/ReviewCommit、OnboardingChecklist、RewindDialog 等）——本次范围未包含，需要单独一轮
- A 的 kernel/agent 增强（org-roster、stream-rules、compaction-*、turn-token-ledger、rewind、session 文件占用等）——同上
- 包命名空间从 `@nubo/*` 到 `@pi-desktop/*` 的全量改名（除 M3/M4 新包外不动存量）
- 数据库 schema 合并：A 与 B 的 host-core schema 版本已各自前进，autotest-db 是独立 crate 故不直接冲突，但 host-core 主库的迁移链需单独评估

---

## 7. 决策（已确认）

原 4 个待决项按以下推荐落定，理由附事实依据。

### D1 — kernel 默认值保持 `"node"`

B 侧**完全没有 runtime 分支概念**（`AgentSidecarRuntime`、`runtime === "rust"` 在 B 全树 grep 为空），所以引入 `"node"` 默认不改变任何现有行为，符合 AGENTS.md §3。A 的 `runtime: "rust"` 默认（`agent-sidecar-launch.ts:161`）**不跟随**。

kernel 作为可切换能力引入，默认关闭。这也让 R1（双运行时语义漂移）在默认配置下不暴露给用户。

### D2 — 一个大分支，但按 Step 分 commit

已确认策略。缓解措施是 Step 1–6 各自一个 commit，便于二分定位。R6 记录在案。

### D3 — ADR 保留原号，不重编号

**事实核查结果：不存在冲突。** B 侧 `docs/adr/` 无 `0413`、`0436`、`0492` 三个编号（B 的编号序列到 `0455`，共 444 份 ADR）。三份文档在 A 侧为：

- `0413-autotest-engine-as-executor.md`
- `0436-the-supervisor-state-is-one-document-host-core-stores.md`
- `0492-no-unenforced-sandbox-capability.md`

直接按原号迁入，保留来源注记。若后续 B 的序列前进到这些编号，再按当时的实际情况处理。

### D4 — 第二轮范围

第 6 节排除的两块**排为独立的后续计划**，不在本次范围：

- A 独有的 UI 扩展（RadialMenu、SideQuestion、KnowledgePage、ToolsPage、workpanel 终端/问题清单/ReviewCommit、OnboardingChecklist、RewindDialog 等）
- A 的 kernel/agent 增强（org-roster、stream-rules、compaction-*、turn-token-ledger、rewind、session 文件占用等）

理由：这两块与 M1–M4 无编译依赖，混在一个分支里会让 R6 的集中冲突进一步放大。

### D5 — 开工前必须先确认的前提

用户告知"本地模型已经迁移了"，但核查结果相反：

- B 全树 grep `native_text`、`decode_native_text`、`CHILD_UTF8_ENV` 均为空
- B 侧不存在 `crates/llama-sys`

即 B 的本地模型能力若存在，走的是与 A 不同的实现路径。**Step 2 开工前需先定位它落在哪**，否则可能与 A 的 `local_inference` 产生第二套本地推理实现。
