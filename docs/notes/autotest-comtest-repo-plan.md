# 方案：ComTestTool 作为 AutoTest 的基础代码库

- Status: 已定稿，待实施（本文档只描述方案，未改任何代码）
- Date: 2026-12-31
- 目标代码库: `ssh://gaia.changan.com.cn:30022/changan/changankeji/BSW/hardware_integration_test/ComTestTool.git`
- 工作分支: `feat/autotest-comtest-repo`
- 取代对象: AutoTest 现有的 `autotest-frameworks.git` checkout

---

## 0. 目标

1. 作为编写测试脚本的基础框架，脚本源码可本地编辑；
2. 生成产物由 AutoTest 直接产出到该代码库，可被 `git` 提交上传；
3. 多成员共同维护同一份代码库；
4. 首次使用只给一个入口：主动把代码库下载到用户数据目录。内网 Gitea 需要网页登录后本机 git 凭据可用，方能下载。

非目标：不在应用内收集账号密码；不把运行数据（项目库、平台库）提交进代码库。

---

## 1. 现状（已核实）

| 事实 | 位置 | 证据 |
| --- | --- | --- |
| AutoTest 已有一份「测试代码库」机制：检出目录 `<dataDir>/AutoTest/frameworks`，默认远端为同一 Gitea 组的 `autotest-frameworks.git` | `crates/autotest-core/src/config.rs` | `DEFAULT_FRAMEWORK_REPO_URL` / `repo_dir` |
| 该 checkout 当前同时承载运行数据：`autotest-data/projects`、`autotest-data/platform.db` | `crates/autotest-core/src/config.rs` | `target_workspace` / `target_platform_db` |
| 生成脚本落在 checkout 内 `<checkout>/target/<项目 display name>/` | `crates/autotest-core/src/config.rs` | `script_target_dir()`，无 checkout 时返回 409 `REPO_MISSING` |
| 下载/更新走 `git clone` 与 `git pull --ff-only`，进程内 `GIT_TERMINAL_PROMPT=0`、`GIT_ASKPASS=echo`，即不交互，依赖本机已配置凭据 | `crates/autotest-core/src/api/repo.rs` | clone / sync 实现 |
| 提交范围白名单只允许 `target/<项目名>` | `crates/autotest-core/src/api/repo.rs` | `validate_merge_path` / `commit_push` |
| 迁移入口在 clone 成功后执行，幂等，marker 为 `<dataDir>/AutoTest/autotest-data/.migrated` | `crates/autotest-core/src/api/repo_migrate.rs` | `migrate_legacy_once` |
| Electron 侧不硬编码任何 AutoTest 路径，`repoDir` 完全由 Rust 推导；`AUTOTEST_REPO_DIR` 只是可选覆盖 | `apps/desktop/electron/autotest/service.ts` | `buildServiceEnv`（路径仅出现在过期注释中） |
| `D:\PiWorkspace\AutoTest` 与小写 `autotest` 是同一目录（Windows 大小写不敏感），其中已有 legacy 的 `platform.db`、`workspace/projects` | 数据目录实测 | 目录列举 |

结论：本次不是新建机制，而是**换掉 checkout 的落位与来源**，并把运行数据从 checkout 内部移出去。

---

## 2. 落位

```
D:\PiWorkspace\                                     (= <dataDir>)
  ComTestTool\                                      ← 唯一代码库 checkout（git 上传）
    .git\
    target\<项目 display name>\case_<hash>.py        ← AutoTest 生成的脚本，入库
  AutoTest\                                         ← 数据根（= 小写 autotest 同一目录）
    autotest-data\projects\                         ← 运行数据：项目树，不入库
    autotest-data\platform.db                       ← 运行数据：平台库，不入库
    platform.db                                     ← legacy 平台库，保留不动
    workspace\                                      ← legacy 工作区，保留不动
    frameworks\                                     ← 旧 checkout，只读保留（回退用）
```

| 用途 | 位置 | 进 git |
| --- | --- | --- |
| 代码库 checkout | `<dataDir>/ComTestTool` | 是（`repo_dir`） |
| 生成脚本产物 | `<dataDir>/ComTestTool/target/<项目名>` | 是（`script_target_dir()`，路径规则不变） |
| 项目数据 | `<dataDir>/AutoTest/autotest-data/projects` | 否 |
| 平台库 | `<dataDir>/AutoTest/autotest-data/platform.db` | 否 |

要点：checkout 与运行数据彻底分离。`AutoTest` 目录继续保持 legacy 语义（旧布局就住在这一层），所以迁移只是把 `frameworks/autotest-data` 上移一层，不新建整棵树，也不会与 legacy 撞车。

---

## 3. `target/` 结构（决定「哪些该入库」）

```
<checkout>/target/<项目 display name>/
    case_<hash>.py                    ← 每用例一个 pytest 文件；可 pytest 收集，也可 python 直跑
    .cache/<功能点>_<类型>.json         ← 动作缓存，本机运行态
    __pycache__/                      ← Python 运行态
```

- `case_*.py` 由 workflow 的 author 阶段生成，文件头自带机械门禁标记；**必须入库**，这就是团队共享的脚本资产。
- `.cache` 是「重跑跳过已完成动作」的本机缓存，由 `crates/autotest-core/src/workflow/action_cache.rs` 维护；**不入库**：它含本机执行状态，跨机共享会产生过期判定。
- `__pycache__` 是解释器产物，**不入库**。
- 目录名取 `project.json` 里的 `name`，经 `validate_project_name` 校验。

因为入库范围就是 `target/<项目名>`，所以**提交白名单无需放宽**，只需在 `git add` 时排除上述两类运行态文件。

---

## 4. 改动清单

### 4.1 `crates/autotest-core/src/config.rs`

- `DEFAULT_FRAMEWORK_REPO_URL` → `ssh://gaia.changan.com.cn:30022/changan/changankeji/BSW/hardware_integration_test/ComTestTool.git`
- `repo_dir` 默认值 → `data_dir/ComTestTool`（原 `<dataDir>/AutoTest/frameworks`）
- `target_workspace` → `data_dir/AutoTest/autotest-data/projects`（不再从 `repo_dir` 派生）
- `target_platform_db` → `data_dir/AutoTest/autotest-data/platform.db`
- 新增 legacy 常量：`data_dir/AutoTest/frameworks/autotest-data`、`data_dir/AutoTest/frameworks/target`
- `script_target_dir()` 不变；`repo_ready` 判定不变（`repo_dir/.git` 存在），保留「未下载不能生成脚本」的 409 语义
- 模块注释同步：checkout 位置由 `<dataDir>/AutoTest` 改为 `<dataDir>/ComTestTool`

### 4.2 `crates/autotest-core/src/api/repo_migrate.rs`（新增）与 `repo.rs`

`repo.rs` 原为 985 行，贴着 Rust 1000 行棘轮上限，因此这次把迁移职责整体拆成新模块，`repo.rs` 只留 git 操作与路由。

- 新模块承接 `copy_dir`、`remap_script_paths`、`migrate_legacy_once`，并新增上一代 checkout 的迁移段：`AutoTest/frameworks/autotest-data/{projects,platform.db}` → 新运行数据根，`AutoTest/frameworks/target/*` → `ComTestTool/target/*`
- marker 从 `<checkout>/autotest-data/.migrated` 改为 `<dataDir>/AutoTest/autotest-data/.migrated`（由 `target_workspace.parent()` 取得，不再从 checkout 推导）
- 全部复制不移动、目标已存在则跳过、失败保留原件且不写 marker；脚本行路径统一 remap 到新 checkout
- `commit_push` 的 `git add` 增加 pathspec 排除：`:(exclude)target/<项目名>/.cache/**`、`:(exclude)**/__pycache__/**`；提交白名单与冲突合并逻辑不变

### 4.3 AutoTest 设置页 `services/autotest/ui/src/views/Settings.vue`

- 默认 URL 展示更新为新仓库
- 未下载状态提示改为：先在浏览器登录内网 Gitea，确认本机 git 凭据可用后再点下载
- 下载失败时按 stderr 归类提示（凭据未配置 / 登录过期 / 网络不可达），不采集、不存储任何凭据

### 4.4 `apps/desktop/electron/autotest/service.ts`

- 仅同步过期路径注释，无逻辑改动

### 4.5 `crates/host-core/src/autotest/paths.rs`（集成缺口）

`host-core` 另有一套镜像路径规则，且 `forward.rs` 用 `.env("AUTOTEST_REPO_DIR", ...)` 覆盖引擎默认值，只改引擎侧不会生效：

- `repo_dir()` → `<dataDir>/ComTestTool`；新增 `run_time_root()` → `<dataDir>/AutoTest/autotest-data`
- `checkout_ready` 仍判 `repo_dir/.git`；未就绪时 `projects_dir` / `platform_db` 回落 legacy（`<dataDir>/autotest/workspace/projects`、`<dataDir>/autotest/platform.db`），与引擎 `config.rs` 的 `repo_ready` 分支保持一致
- `scripts.rs` 注释、`tests.rs` 与 `tests/workflows.rs` 断言同步到新落位

### 4.6 下载进度（`api/repo_progress.rs` + `Settings.vue`）

真实首次 clone 实测 4.4 GB / 18.5 分钟且全程无反馈，因此补一条可观测链路：

- 引擎：clone / pull 由 `Command::output()` 改为流式读取 stderr（加 `--progress`），`parse_fragment` 解析 `Counting objects` / `Receiving objects` / `Resolving deltas` / `Updating files` 片段的阶段与百分比，非法值（如 `140%`）与 banner 噪声被丢弃
- 快照挂在 `AppState.repo_progress`，新增 `GET /api/framework/repo/progress` 返回 `{active, phase, percent, detail, error}`
- 前端：`Settings.vue` 在点击下载后以 800 ms 轮询该接口，`syncOp.busy` 期间渲染百分比 + 阶段文案 + 进度条；百分比未知时用脉冲条兜底；`finally` 中清除定时器避免泄漏
- 选择轮询而非 SSE：改动面最小，且 clone/pull 已被 `git_lock` 串行化，不存在并发读的复杂度

---

## 5. 认证方式

沿用现状：`git` 子进程不交互（`GIT_TERMINAL_PROMPT=0`），依赖本机 SSH key 或 credential helper。网页登录只解决「本机凭据能否被 Gitea 认可」，凭据本身不进入应用：不读 token、不写 `.git/config`、不落日志。

---

## 6. 验证

```bash
cargo fmt --check
cargo test -p autotest-core --locked
cargo clippy -p autotest-core --all-targets
pnpm build:js
```

新增单测覆盖：

- 旧布局 → 新布局的迁移：projects / platform.db / target 三处都到位，重复执行幂等，失败时不写 marker；
- 脚本内绝对路径 remap 后指向新 checkout；
- `commit_push` 的 `git add` 不包含 `.cache/` 与 `__pycache__/`。

人工链路（需用户授权并在真实环境执行）：设置页点下载 → 检出到 `D:\PiWorkspace\ComTestTool` → 生成一个项目脚本 → `target/<项目名>/case_*.py` 出现在 checkout 内 → 提交推送一次成功后，远端可见。

---

## 7. 风险与回退

| 风险 | 处理 |
| --- | --- |
| 旧 `AutoTest\frameworks` 里的历史脚本产物路径被写死 | 迁移时对 `case_*.py` 做绝对路径 remap；首次迁移后抽查一个项目 |
| `.cache` 被误提交 | 提交时 pathspec 排除，并在检查项里加回归单测 |
| 迁移中断留下半份数据 | 复制不移动、marker 只在全部成功时写入，失败可重跑 |
| 需要回退 | 旧 checkout 与 legacy 数据全部保留未删，改回默认 URL 即可 |

---

## 8. 分期

| 期 | 内容 |
| --- | --- |
| P1 | 落位 + 默认 URL + 运行数据外移 + 两段式迁移 + 提交排除规则 + 设置页文案 |
| P2 | 首次下载的凭据失败诊断细化（stderr 归类、可复制提示） |
| P3 | 多成员协作体验：冲突合并提示、提交前 diff 摘要 |

P2、P3 不由本方案首次提交实现。
