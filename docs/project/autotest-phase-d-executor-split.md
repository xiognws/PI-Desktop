# AutoTest 阶段 D 拆分方案：引擎从常驻 HTTP 服务退成 stdio 执行器

状态：D1–D4 已落地；**D5 已完成**（执行器 stdio、单脚本/用例/计划/工作流运行执行、重试、租约、JUnit、locator 回迁）；**D6 已完成**（D6-1 env-status 迁 host；D6-2 拆常驻引擎、探活、runtime.json 与 `/api/` 转发）｜2026-12-16｜基线 main @ `6c7473e88`

上游：方案 0413（引擎成为执行器、host-core 拥有持久化）、方案 0495（schema 归
`crates/autotest-db`）。相关：`docs/project/autotest-agent-native-tools.md`（插件
工具现形态）、`docs/project/autotest-framework-adoption.md`（P1–P6 已落地）。

注：文中的「方案 0413 / 0495」是上游方案编号，本仓库没有为它们落成 ADR 记录。

数据口径：本文所有计数都取自基线下的一次检索，命令与结果写在各节；「已迁移」
的读侧不含在本方案内（它已完成，见方案 0413 的 2026-12-16 注记）。

---

## 1. 现状（实测）

### 1.1 引擎还有多少 HTTP 面

| 路由文件 | `/api/…` 路由条数 |
| --- | --- |
| `crates/autotest-core/src/api/mod.rs`（项目/用例/脚本/执行/需求/计划/报表/仓） | 37 |
| `crates/autotest-core/src/workflow/routes.rs`（流程步骤/运行/缺陷/审批/计划/台账…） | 35 |
| `crates/autotest-core/src/knowledge/routes.rs`（知识文档/检索/配方册） | 8 |
| 合计 | **80** |

（口径：对三个文件 `grep -c '"/api/'` 求和，基线 `6c7473e88`。）

读侧已迁完（方案 0413 注记）；**仍在引擎上的读**只剩 `env-status`
（`ProjectLayout.vue` 2 处轮询）与 `DutContract.vue`/`Pipeline.vue` 里通用
`api()` 混着读写的调用。

### 1.2 工作台仍在调用的写操作（38 处）

口径：`services/autotest/ui/src/views/*.vue` 中 `fetch(..., { method })` 且
method ≠ GET 的调用点，基线实测 38 处，按类别：

| 类别 | 代表路由 | UI 调用点 |
| --- | --- | --- |
| 项目 | `PATCH/DELETE /api/projects/{id}`、`POST /api/projects` | Home 3 |
| 用例 | `POST/PUT/DELETE /api/projects/{id}/cases…`、`POST …/cases/{id}/run` | Cases 6、ExecutionDetail 1 |
| 脚本 | `POST /scripts`、`PUT …/scripts/{id}/content|resources`、`POST …/gate|check|run` | Scripts 4、ScriptEditor 4 |
| 需求 | `POST …/requirements/upload`、`DELETE …/requirements/{file}` | RequirementUpload 2 |
| 知识文档 | `POST …/knowledge/documents/batch|from-specs|delete-batch`、`PATCH/DELETE …/documents/{id}` | Knowledge 4、RequirementUpload 1 |
| 缺陷 | `PATCH …/workflow/bugs/{id}`、`POST …/workflow/bugs/status` | Defects 2 |
| 审批 | `POST …/workflow/runs/{run}/pending/{id}/decide` | Approvals 1、Runs 1 |
| 流程/运行 | `POST …/workflow/runs/{id}/execute|report` | Runs 2 |
| 执行控制 | `POST …/executions/{id}/cancel` | ExecutionDetail 1 |
| 计划 | `POST …/plans`、`POST …/plans/{id}/fire?manual=true` | Plans 2 |
| 步骤接入 | `PUT …/workflow/prompts/{stage}`、`PUT …/workflow/stages/{stage}/adapter|manual` | Stages 3 |
| 其他 | `POST …/backend/restart`、仓同步/合并、DutContract 保存等 | `backend-guard.vue`、`DutContract.vue`、`Pipeline.vue` |

### 1.3 插件 agent 工具：13 个工具走 loopback + runtime.json

`plugins/autotest-shell/src/tools.ts` 的 13 个工具全部用
`http://127.0.0.1:${runtime.port}` 直连引擎，带 `x-autotest-token`（token 来自
`runtime.json`）：

```text
autotest_prd_parse / autotest_case_design / autotest_case_review /
autotest_run_status / autotest_request_confirmation / autotest_decide /
autotest_script_author / autotest_run / autotest_log_analyze /
autotest_report / autotest_knowledge_search /
autotest_repo_merge_prepare / autotest_repo_merge_apply
```

它们命中的引擎路由（实测 grep）：`workflow/{prd-parse,case-design,case-review,
script-author,log-analyze}`、`workflow/runs/{id}/execute|report|pending…`、
`workflow/knowledge/search`、`workflow/runs/{id}/status`、`workflow/runs/{id}`、
`workflow/runs?limit=5`。

**这是阶段 D 最大的一条外部依赖**：即使工作台全部迁完，只要这 13 个工具还在读
`runtime.json`，引擎就不能关端口。

### 1.4 引擎如何被拉起、如何回连 host

- 启动：`pi-autotest --host 127.0.0.1 --port <n>`（`crates/autotest-core/src/main.rs`），
  由 `apps/desktop/electron/autotest/service.ts` spawn，成功后原子写
  `<dataDir>/runtime/<pid>/autotest/runtime.json`（`{ port, pid, workspace, startedAt }`）。
- 引擎 → host：`crates/autotest-core/src/knowledge/host_client.rs` 读环境变量里的
  RPC 地址（`configured()` / `resolve_address()`），用于
  `knowledge.records.save|search`、`recipe.*` 等（`workflow/host_bridge.rs`）。
- 执行：`exec::execute_script`（通道 `python` / `command` / `e2e` /
  `agent-browser` / 阶段适配器）写 `executions`、`execution_cases`、
  `execution_events`（`exec/mod.rs::execution_with_events` 读回），事件是
  RunEvent JSON（`schemaVersion/type/runId/…`）。

---

## 2. 目标形态（对齐 方案 0413 第 2、3 条）

```text
UI / 插件（工具） ── host RPC（autotestCall / knowledgeCall）──▶ host-core
                                                              │  唯一写者：SQLite
                                                              │
                                                              └─ spawn一次一次──▶ pi-autotest --stdio-exec
                                                                                    stdin:  任务 JSON（一行）
                                                                                    stdout: RunEvent JSON 行（seq）
                                                                                    stderr: 日志（诊断用）
```

- **executor 不写任何表、不开端口、不读 runtime.json**。它是纯执行器：收任务、
  跑脚本/通道、把事件按行流回、退出。取消 = host 杀子进程（并要求它在 SIGTERM/
  进程终止前不做持久化）。
- **host 是唯一写者**：`executions` 行由 host 在 spawn 前预分配（id 自增），
  `execution_events` 由 host 按收到的行写入，终态写 `execution_cases`、
  `test_cases.status`、报告文件路径（`workflow_steps.autotest_report` 等由 host
  在生成类写回后落库）。
- **工作台与插件只认 host RPC**：`autotestCall` 增加写白名单
  （`AUTOTEST_HOST_WRITE_METHODS`，与读 keep-list 分开），`knowledgeCall` 同理；
  插件工具改走 host IPC 的「同机桥」（见 §4 D4）。
- **`--host --port` 模式保留为 dev-only**：浏览器走查与 E2E
  （`scripts/autotest-ui-check.mjs`、打包产物的 walkthrough）继续用，但不再写
  `runtime.json`、不再被主流程 spawn，打包默认不启用（或由环境变量显式打开）。

---

## 3. 边界：什么留 executor，什么搬 host

| 能力 | 归属 | 理由 |
| --- | --- | --- |
| 起子进程、跑 pytest / command / e2e-node / agent-browser / 适配器 | **executor** | 需要进程与工作目录；崩溃隔离（方案 0413 后果 2） |
| pytest 输出解析、四栏计数（pass/fail/skip/unavailable）、失败摘录 | **executor**（产出结构化结果事件） | 与解释器/输出格式强耦合；已测试的 `exec/` 代码整体保留 |
| `executions`/`execution_cases`/`execution_events` 写 | **host** | 单写者；方案 0413 后果 4 |
| 资源租约（`resources`/`resource_leases`）、计划 fire 幂等（`plan_fires`） | **host** | 都是表状态和事务；租约冲突要在 spawn 前判定 |
| 生成类步骤（prd-parse / case-design / script-author / log-analyze / report） | **待定（见 D4 的两个选项）** | 它们调模型/工具，不是执行脚本；方案 0413 没规定归属 |
| 知识检索/保存 | host（已有 `knowledge.*` 与 `autotest-db` 共享读） | 读已迁完；写（importText/delete）剩 CRUD |
| `env-status` 探活（MCP 三路 HTTP、basedpyright、python 路径） | 暂留引擎（dev-only 模式） | 探的是引擎运行时事实；真搬需先决定是否由 host 做网络探测 |

---

## 4. 拆分步骤（每步独立可验、可回滚）

> 顺序按「风险前置、依赖递增」排。D1 是所有写迁移的地基；D2/D3 是纯 SQLite
> CRUD；D5 是执行器；D4（生成类 + 插件工具）必须在 D6 之前完成。

### D1 写通道与清单（小，1 次交付）

- `apps/desktop/electron/main/ipc/autotest-ipc.ts`：读 keep-list 旁新增
  `AUTOTEST_HOST_WRITE_METHODS`（白名单式，一方法一决定），`autotestCall`
  放行「读 ∪ 写」；electron 测试延续现有三条：白名单转发、表外拒绝且不触达
  host、host 不可用报错；新增「读白名单不含写方法，反之亦然」。
- `services/autotest/ui/src/lib/host.ts`：新增 `hostWrite<T>(method, params)`，
  语义与 `hostRead` 对称（无桥返回 `null` → 调用方走原 fetch）；`Knowledge`
  页用 `knowledgeWrite`。
- 产出一张 **写路由 → host 方法名** 映射表（放本文件 §5），之后 D2/D3/D5 按表
  填实现，不再改通道。
- 验收：既有 130 条渲染层测试 + electron 测试全绿；无新增行为。

### D2 纯 CRUD 写（中，1–2 次交付）

- 迁：项目 `PATCH/DELETE`、用例 `POST/PUT/DELETE`（含 `case_versions` 版本+1、
  `version` 列）、脚本 `POST` 与 `PUT content/resources`、需求 `upload/delete`、
  知识文档 `PATCH/DELETE/batch/delete-batch/from-specs`。
- host 侧模块：`autotest/{projects,cases,scripts,requirements}.rs` 加写函数；
  知识写走 `knowledge.*`（`knowledge.documents.delete` 与 `knowledge.documents.importText`
  已有，上传/批量/改标签按同一族补齐）。
- 文件落盘（`specs/`、`scripts/`、`knowledge/<doc>/`）也归 host：路径规则已在
  `autotest/paths.rs`；`scripts` 的 `filepath` 写入沿用引擎的规范化方式。
- 验收：每类写 1 条 Rust 集成测试（host 写 → 引擎路由读回同形）+ UI 页面
  host 优先/fallback 断言（沿用现有 `autotest-workbench-host-reads.test.mjs`）。

### D3 状态类写（中，1 次交付）

- 迁：缺陷 `PATCH`/`POST status`、审批 `POST …/pending/{id}/decide`（写
  `workflow_decisions` + 台账步）、提示词 `PUT workflow/prompts/{stage}`、
  台架 `PUT …/stages/{stage}/adapter|manual`、计划 `POST /plans`。
- `plan fire` 与 `scripts/{id}/run`、`cases/{id}/run` 依赖执行 → 留给 D5。
- 验收：host 写后 `autotest.pending.list`/`autotest.bugs.list` 立即看到状态
  变化（同库同事务）；非法状态/选项返回 400 语义（`ReadError::Invalid` 先例）。

### D4 生成类步骤与插件工具（大，2 次交付；先决策）

D4 之前要拍板一个设计点——生成类步骤（prd-parse/case-design/case-review/
script-author/log-analyze/report、仓 merge）今天都是引擎 HTTP 路由、靠引擎进程
里的模型/工具桥完成。两个选项：

- **选项 A（推荐）：生成类保留为「host 按需 spawn 的生成子进程」**。
  引擎增加 `--stdio-call`：stdin 收一条 `{ method, projectId, runId, params }`，
  stdout 回一条 `{ ok, data, summary }`（与现有路由响应同形），进程退出。
  插件工具和 UI 的生成按钮都变为 host RPC（`autotest.workflow.*`），host 转发给
  这个子进程。代价：每个生成调用一次冷启动（实测引擎冷启动 ~0.6 s，模型调用
  秒级，可接受）；收益：与方案 0413「无常驻进程」完全一致，且复用现有路由代码。
- **选项 B：生成类留在常驻引擎（阶段 D 只搬执行与 CRUD）**。代价：常驻进程
  与端口留到 D6 之后，方案 0413 的收益兑现一半。

按选项 A，D4 拆两半：
1. `--stdio-call` 与 `autotest.workflow.*` 转发（host 侧薄壳，超时/错误映射）；
2. 插件 `plugins/autotest-shell/src/tools.ts` 从「HTTP + runtime.json」改为
   「host RPC 桥」（插件经 `pi.*` IPC 调 `autotestCall`/`knowledgeCall`，
   或插件宿主暴露的等价局部桥），13 个工具逐一改，逐个补契约测试（现有
   `plugins/autotest-shell` 的 mock engine 测试改 mock host）。

### D5 执行器 stdio 模式与执行类写（大，2 次交付）

1. executor 侧：`pi-autotest --stdio-exec`（`main.rs` 新增参数与
   `exec::stdio` 模块）：读 stdin 一行任务 JSON，执行，stdout 逐行写 RunEvent
   （带 `seq`、`executionId`），退出码 0/非 0；不打开 SQLite 写连接**（只可读
   配置/脚本文件）**；取消由 host 终止进程实现（Windows 下用
   `process_containment` 既有机制）。
2. host 侧：`autotest.executions.run` / `executeRun` / `cancel` / `scripts.run` /
   `cases.run`：

   ```text
   host：校验 → 资源租约（表）→ 预分配 executions 行（status 运行中）→
         spawn --stdio-exec（cwd=项目 scripts 目录）→ 逐行收事件写 execution_events →
         终态：execution_cases + test_cases.status + executions 计数 + 释放租约
   cancel：杀子进程 → 写 已取消 + skip 计数（沿用引擎现有语义）
   ```

   四栏计数（`total = pass + fail + skip + unavailable`，**不用历史的
   `passed = pass + skip`**）与报告通过率口径沿用 `docs/project/autotest-framework-adoption.md`。
3. UI：`Runs.vue`（execute/report）、`ExecutionDetail.vue`（cancel/rerun）、
   `Cases.vue`（run）、`Scripts.vue`/`ScriptEditor.vue`（run/gate/check）切
   `hostWrite`，保留 fetch fallback。
4. 验收（必须真跑）：UI 点「运行脚本」→ host spawn 子进程 → 事件流落库 → 详情页
   回放；`取消` 生效并写 `已取消`；两个并发执行按租约冲突 409；崩溃（kill -9 子
   进程）后 host 写 `unavailable` 并释放租约。

### D6 拆除常驻 HTTP（中，1 次交付）

- 删：`runtime.json` 写入与读取（`service.ts`、`tools.ts`）、健康轮询、
  `x-autotest-token`、`/api/health`、`/api/backend/restart`、
  `autotest-ui-protocol` 的 `/api/` 转发（`autotest://` 页面此时只走 host RPC，
  无 fallback 需要）、`env-status`（或改为 host 读本地两项 + 探活移除）。
- 保留 dev-only：`--host --port` 仅由 `scripts/autotest-ui-check.mjs` 与打包走查
  脚本显式启动，不进主流程、不写 runtime.json；产品文档与 skill 里标注。
- 验收：桌面应用正常启动后**没有** `pi-autotest` 常驻进程、没有监听端口
  （`netstat`/进程表实测）；UI 全页无 `/api/` 请求；走查脚本仍绿。

---

## 5. 写路由 → host 方法映射（D1 产出，随实现打勾）

| 现路由（写） | host 方法 | 步 |
| --- | --- | --- |
| `PATCH/DELETE /api/projects/{id}`、`POST /api/projects` | `autotest.projects.update/delete/create` | D2 |
| `POST/PUT/DELETE …/cases`、`POST …/cases/{id}/run` | `autotest.cases.create/update/delete/run` | D2 / D5(run) |
| `POST …/scripts`、`PUT …/scripts/{id}/content|resources` | `autotest.scripts.create/saveContent/setResources` | D2 |
| `POST …/scripts/{id}/check|gate|run` | `autotest.scripts.check/gate/run` | D2(check/gate) / D5(run) |
| `POST …/requirements/upload`、`DELETE …/requirements/{file}` | `autotest.requirements.upload/delete` | D2 |
| `…/knowledge/documents/*` 写 | `knowledge.documents` 写方法（扩展 `knowledge.*`） | D2 |
| `PATCH …/workflow/bugs/{id}`、`POST …/workflow/bugs/status` | `autotest.bugs.update/updateStatus` | D3 |
| `POST …/workflow/runs/{run}/pending/{id}/decide` | `autotest.pending.decide` | D3 |
| `PUT …/workflow/prompts/{stage}`、`PUT …/stages/{stage}/adapter|manual` | `autotest.prompts.save`、`autotest.stages.saveAdapter/saveManual` | D3 |
| `POST …/plans`、`POST …/plans/{id}/fire` | `autotest.plans.create/fire` | D3 / D5(fire) |
| `POST …/workflow/runs/{id}/execute|report` | `autotest.runs.execute/report` | D5 |
| `POST …/executions/{id}/cancel` | `autotest.executions.cancel` | D5 |
| `POST …/workflow/{prd-parse,case-design,case-review,script-author,log-analyze}`、仓合并 | `autotest.workflow.*` → `--stdio-call` | D4 |
| `POST …/backend/restart` | 删除（无常驻后端可重启） | D6 |

---

## 6. 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| 双写者（host 与引擎同时写 `executions` 等） | D5 起 executor **不开写连接**；`--stdio-exec` 的代码路径在测试里断言「不调用任何写事务」（可用只读连接打开 DB） |
| 取消/崩溃留下「运行中」行 | host 监控子进程退出；启动时 `ensureStorage` 顺带把残留 running 收尾为 `unavailable`（沿用引擎 `mark_interrupted_runs` 语义） |
| 生成类步骤迁 host 后超时/错误语义漂移 | `--stdio-call` 复用现有路由 handler，响应信封原形返回；host 只做超时与进程错误映射（超时 → `unavailable`） |
| 插件 13 个工具改动面大 | D4 分两半：先 host 侧转发可用（工具可逐个切），再删 runtime.json；每个工具补契约测试 |
| 浏览器走查/E2E 依赖 HTTP | dev-only `--host --port` 保留，脚本显式启动；打包默认不启用；产品运行时无端口 |
| 工作台混合期同时存在 host 写与引擎写 | 每类写迁完才切 UI（读已全部 host）；混合期按表逐类切换，未切的类别仍走引擎，DB 单写者由「谁写这张表」决定：D2/D3 迁移的表只由 host 写，引擎侧路由保留为只读转发或直接删路由（按调用者归零再删） |

## 7. 工作量与交付口径

以已完成的读侧（10 次交付、每次 1 个 RPC 族 + 测试 + 一次推送）为尺：

| 步 | 估计交付次数 | 主要成本 |
| --- | --- | --- |
| D1 | 1 | 通道 + 映射表 + 测试 |
| D2 | 1–2 | SQLite CRUD + 文件落盘 + 每条 Rust 测试 |
| D3 | 1 | 状态事务（审批/计划幂等） |
| D4 | 2 | `--stdio-call` + 插件 13 工具 |
| D5 | 2 | 执行器 stdio、事件落库、取消、租约 |
| D6 | 1 | 删常驻路径 + 验收「无进程/无端口」 |

总计 8–9 次交付。D5 之前产品仍保留常驻引擎，可随时回退（方案 0413 后果 6：在
schema 迁移之前可逆；schema 已迁，但 HTTP 模式与 stdio 模式可并存一个 release，
由环境变量 `PI_AUTOTEST_HTTP=1` 选择）。

---

## 8. 落地进度

- **D1 已落地（2026-12-16，`986b90d16` 之后）**：`autotest-ipc.ts` 新增
  `AUTOTEST_HOST_WRITE_METHODS`（与读 keep-list 互不相交，`autotestCall` 用
  `isAutotestHostMethod` 合并判断，当前为空表，D2 起逐方法加入）；preload 新增
  `write(method, params)` 走同一条 `autotestCall`；工作台 `lib/host.ts` 新增
  `hostWrite` / `knowledgeWrite`（无桥返回 `null`，调用方保留 fetch 回退）。
  测试：electron 侧固定「两表互不相交、未列出的写被拒、表内方法带 params 转发」，
  preload/页面契约测试固定新出口；133 条渲染层与 electron 测试全绿，desktop
  typecheck 与 `vue-tsc` 干净。行为无变化：没有页面调用 `hostWrite` 尚未有。
- **D2 第一批已落地（2026-12-16）**：项目写（`autotest.projects.create/update/delete`，
  `projects.rs`：建目录树+按当前 schema 建库+写 `project.json`、改名/改描述、二次确认后移入
  `workspace/.trash`，删项目前按 `executions.status = '执行中'` 判占用——引擎另有一份
  内存 map，D5 执行器接管后由 host 统一）、需求写（`autotest.requirements.upload/delete`，
  页面把文件读成 base64 走 JSON 通道，host 解码后写 `specs/<name>` 与行，同名覆盖）。
- **D2 第二批已落地（2026-12-16）**：用例写（`autotest.cases.create/update/delete`，
  `cases.rs`：逐字段复刻引擎（`name`/`title` 双写、`module`/`type` 别名、`tags` 存 JSON 串、
  `COALESCE` 保留未提字段、每次更新写一条 `case_versions(author='人工')` 并 +1 `version`）、
  脚本写（`autotest.scripts.create/saveContent/setResources`，`scripts.rs`：落盘目录
  `<dataDir>/AutoTest/frameworks/target/<显示名>`，无 `.git` 检出返回 `REPO_MISSING`
  冲突；保存后用 `knowledge::recipe_citations::refresh_scripts` 刷新引用索引；台架名须为
  已注册且 enabled 的 `resources` 行）。`scripts.check`/`gate` **仍留引擎**：它们跑外部
  语法检查、不改数据，归 D4 的 `--stdio-call` 一起迁。UI：Home / RequirementUpload /
  Cases / Scripts / ScriptEditor 改 `hostWrite`/`hostWriteOr` + 原路由回退。
- **D2 第三批已落地（2026-12-16）**：知识文档写（`knowledge.documents.uploadBatch` /
  `importFromSpecs` / `deleteBatch` / `patch`，`documents_ingest.rs` 移植引擎
  `ingest_file`/`store_text`/`replace_same_name_documents`/`import_from_specs`：sha256
  内容寻址、同名旧版替换、原文存 `<project>/knowledge/<doc_id>/<file>`、导入后同事务
  `recipe_ingest::rebuild_document`；`delete` 与 `deleteBatch` 同步删原文档目录）。
  页面：`Knowledge.vue`（PATCH / delete-batch / batch 上传 base64 / DELETE）与
  `RequirementUpload.vue`（from-specs）走 `knowledgeWrite` + 原路由回退；
  `lib/host.ts` 新增 `hasKnowledgeBridge`、`readBase64`（两页共用）。
  `documents/text` 与单文件 `POST /documents` 页面未调用，暂留引擎。
- **D3 第一批已落地（2026-12-16）**：缺陷状态（`autotest.bugs.update` /
  `updateStatus`，`bugs.rs`：状态四值校验、按「有本项目 occurrence」判存在、批量逐张
  报成败，summary 与引擎同形）、审批（`autotest.pending.decide`，`pending.rs`：按
  decision id 更新 `answer/note/status/decided_at`，该 run 无 waiting 时状态回
  `running`，否则 `waiting_human`，信封含 `refs:[{kind:"run"}]`）、计划创建
  （`autotest.plans.create`，`plans.rs`：cron 校验并用共享解析器算 `next_run_at`、
  `max_attempts` clamp 1..5、空 cron 为一次性计划、`case_count` 缺省取 `case_ids`
  长度）。`cron.rs` 从引擎搬到 `autotest-db::cron`（引擎 `workflow/cron.rs` 改为
  `pub use autotest_db::cron::*`），host 与引擎共用同一解析器。
  UI：`Defects.vue`（单条 PATCH / 批量 status）、`Approvals.vue`、`Runs.vue`（decide）、
  `Plans.vue`（新建）切 `hostWriteOr` + 原路由回退；`plans/:id/fire` 仍留引擎（会
  起执行，归 D5）。
- **D3 延后项（已确认原因）**：`PUT /workflow/prompts/:stage` 需要引擎 `service_root`
  下的内置提示词文件来算 ref/digest（host 没有这个锚点）；`PUT /stages/:stage/adapter`
  与 `/manual` 依赖 `workflow/adapters.rs` 942 行的适配器校验（command/http/mcp/manual
  各一套）。两者随 D4 的 `--stdio-call` 按需转发到引擎子进程即可复用现有实现。
- **D4 第一批已落地（2026-12-16）· 选项 A 的转发通道**：
  - 引擎新增 `--stdio-call`（`crates/autotest-core/src/stdio_call.rs`）：stdin 读一条
    `{"method","path","body"}`，经 `Router::oneshot` 在进程内直跑既有 handler，stdout
    回一条 `{"status","body"}`，随后退出；不绑端口、不常驻；stdout 只留 JSON，日志
    在 stdio 模式全部改写 stderr。
  - host 新增 `crates/host-core/src/autotest/forward.rs`：按 `PI_AUTOTEST_ENGINE` /
    host 同目录 / `<resources>/autotest/` 定位引擎，带 `AUTOTEST_DATA_DIR` /
    `AUTOTEST_REPO_DIR` / `AUTOTEST_SETTINGS_FILE` 启动、写一条请求、读一条回答；
    路径段 percent-encode；引擎 `{status, body}` 按 404→NotFound、400/409/422→Invalid、
    其余→Internal 映射并保留 `detail` 原文（页面文案与走引擎时一致）。
  - 白名单 +5：`autotest.scripts.check` / `autotest.scripts.gate` /
    `autotest.prompts.save` / `autotest.stages.saveAdapter` /
    `autotest.stages.saveManual`（即 D3 延后项全部接手）。
  - UI：`Scripts.vue`（check/gate 两个按钮）、`ScriptEditor.vue`（闸门）、
    `Stages.vue`（提示词保存、适配器保存、手工结果保存）切 `hostWriteOr` + 原路由回退。
  - 测试：引擎 `flow_tests::a_stdio_call_reaches_the_same_handlers_without_a_bound_port`
    （in-process 派发建项目 + 存适配器 200、未知路由 404）；host `forward::tests`
    （路径段编码、状态→错误类型映射）；契约测试 +1 例。
  - 未做：生成类写入（`routes_author` / `routes_design` / `routes_agent_calls` 等）与
    `plugins/autotest-shell` 的 13 个工具仍走引擎 HTTP（下一批，同一条转发通道）。
- **D4 第二批已落地（2026-12-16）· 生成类步骤走转发**：
  - host `forward.rs` 再加 `workflow_post`（`POST …/workflow/{slug}`）与
    `dut_contract_save`（`PUT …/workflow/dut-contract`）；请求体原样转发，答案原样回传。
  - 白名单 +6：`autotest.workflow.{prdParse,caseDesign,caseReview,scriptAuthor,logAnalyze}`
    与 `autotest.workflow.saveDutContract`。`body` 参数即引擎路由请求体（页面原对象）。
  - UI：`Pipeline.vue` 加 `stageWrite(slug, body)` —— 解析 → 设计 → 评审 → 生成脚本四步
    走 `hostWriteOr` + 原 `POST /workflow/{slug}` 回退；「资料入库」改走
    `knowledgeWrite('knowledge.documents.importFromSpecs')`（host 已答，不再打
    `/knowledge/documents/from-specs`）。`DutContract.vue` 保存改走
    `autotest.workflow.saveDutContract` + 原 PUT 回退。执行与报告两步仍留 HTTP（归 D5）。
  - 契约测试 +1 例（五条转发方法名 + importFromSpecs + DUT 契约保存）。
  - 未做：`plugins/autotest-shell/src/tools.ts` 的 13 个 agent 工具仍读 runtime.json
    直连引擎 loopback（sidecar 里要新增宿主 RPC 桥，下一批）；`env-status` 探活、
    `Pipeline.vue`/`DutContract.vue` 的读仍走 `/api/…`（与 D6 一起收口）。
- **D4 第三批已落地（2026-12-16）· 插件 13 个工具走 host RPC，D4 完成**：
  - host 新增 `autotest.pending.create`（`pending.rs`，复刻引擎 `POST …/pending`：
    写 `workflow_decisions` 行 + 把 run 置 `waiting_human`，信封 `refs:[{kind:"decision",
    id:run_id}]`）。`forward.rs` 新增 `run_execute` / `run_report` /
    `repo_conflicts` / `repo_merge`；白名单：读 +1 `autotest.repo.conflicts`，写 +4
    `autotest.pending.create`、`autotest.runs.execute`、`autotest.runs.report`、
    `autotest.repo.merge`。
  - host 的 loopback 监听（`knowledge_listener.rs`，端口文件仍为
    `runtime/knowledge-rpc.json`）在 `knowledge.*` 之外新增 `PLUGIN_AUTOTEST_METHODS`
    显式允许表（13 个工具实际调用的 14 个方法），其余方法一律拒；列表外的 `autotest.*`
    不走 `handle_request`（`rpc::dispatch` 走 `handle_request_with_gate(..., false)` ——
    该通道无握手，与文件头既有说明一致）。
  - `plugins/autotest-shell/src/tools.ts`：删掉 runtime.json + loopback HTTP 层，换成
    `hostCall(method, params)`（`node:net` 连 host 端口，一条 NDJSON 行，超时 120 s）；
    13 个工具逐一映射到 host 方法（生成类走 `autotest.workflow.*` 且 body 原样，读走
    `autotest.runs.{status,list,get}`，knowledge 检索走 `knowledge.records.search`
    scope=project）。manifest 描述与 README 传输说明同步。
  - 测试：host `autotest::` 35 passed（+1 pending.create 建卡点→decide 恢复）；
    `knowledge_listener` 3 → 4 passed（新增 allow-list 用例：允许表内方法到达 dispatch
    返回 NOT_FOUND、表外 `autotest.nope` 回 `method not available on this loopback
    channel`）；插件 `node --test plugins/autotest-shell/test/*.test.mjs` 9 passed
    （两条 author-context 用例改成真 loopback NDJSON 桩，断言方法名与参数）。
  - 未做（D5 范围）：`plans/{id}/fire`、`cases/{id}/run`、`scripts/{id}/run`、
    `executions/{id}/cancel` 仍留引擎；`autotest.runs.execute` 目前是转发（D5 会把执行
    与执行类写收归 host）。`env-status` 与 `Pipeline.vue`/`DutContract.vue` 的读仍走
    `/api/…`，随 D6 收口。
- **D5 第一批已落地（2026-12-16）· 执行器 `--stdio-exec` 与录制后端拆分**：
  - 引擎新增 `exec/recorder.rs`：一个 run 的记账（`executions` 行、事件流、结果列、
    监听器）收在一个 `Recorder` 后面，两个后端 —— `Db`（进程内，原样保留：建表/
    插行/注册取消旗标/写事件/终态列/监听器/清旗标）与 `Stdio`（`--stdio-exec`：
    不开任何连接，向 stdout 打 `exec.header`、每事件一行 `exec.event`、终局一行
    `exec.done`，携带宿主需要写的全部字段：`statusLabel`/`caseResult`/`counts`/
    `failure`/`durationMs`/`writeCaseRow`/`runListeners`）。判定措辞仍由通道决定，
    宿主不重新解释结果。
  - 五个通道（`python`、`command`、`e2e`、`browser`、`adapter`）不再自己开库写行：
    统一走 `Recorder::open_db`（在 `--stdio-exec` 下自动切到 `Stdio` 后端的
    `open_stdio`，通道代码不变）与 `rec.finish(Finish{…})`；`AbCtx` 的
    `conn/log/state/db_path` 字段收成 `rec: Recorder`。
  - 新入口 `stdio_exec.rs` + `main.rs --stdio-exec`：日志全部走 stderr，不建平台库、
    不跑路径迁移（`Paths::load_exec`）、不写任何表；`db::open_read_only` 仅用于读
    配置（`adapters::exec_spec` 读装配规格、`adapters::manual` 读手工判定）；
    `execute_script` 在 stdio 模式下跳过租约门（租约在 host）；browser 通道的
    「已验证 locator」写入在 stdio 模式暂不落（待 host 接管，见方案 0413）。
  - 测试：新增 `exec_tests::a_stdio_exec_run_writes_no_table_and_keeps_the_verdict`
    （不写 `executions`/`execution_events`/`execution_cases`，六步事件不变，协议
    8 行：header + 6 event + done，断言 done 的字段；不注册取消旗标）；
    `cargo test -p autotest-core` **346 passed / 0 failed / 2 ignored**。
  - 未做（D5 第二批）：host 侧 `autotest.executions.run|cancel`（预分配行、spawn
    子进程、落事件、终态写、杀进程取消、租约）以及 `scripts.run`/`cases.run`/
    `plans.fire`/`runs.execute` 与 UI 切换；`--stdio-exec` 目前无调用方，行为与
    之前完全一致。
- **D5 第二批已落地（2026-12-17）· host 侧执行与取消**：
  - `crates/host-core/src/autotest/executor.rs`：`run_script`（`autotest.scripts.run`
    与 `autotest.executions.run`）——预分配 `executions` 行（`执行中`，executor/channel
    由首个 `exec.header` 回填）→ spawn `pi-autotest --stdio-exec`（任务 JSON 走 stdin，
    `AUTOTEST_DATA_DIR`/`REPO_DIR`/`SETTINGS_FILE` 同转发）→ `exec.event` 逐条写
    `execution_events`（宿主自己编号 seq）→ `exec.done` 写执行列 + `execution_cases`
    + `test_cases.status` → 响应拼回 `ScriptEditor` 读的 `stdout/stderr/returncode/
    duration_ms/run_id`。无 `done` 行（崩溃/启动失败）→ 写 `无法执行`（0 计数，原因取
    `exec.error` 或 stderr 末行）并补 `case.end`/`run.end` 事件；响应 404/409 文案沿用
    引擎（`项目数据库不存在`/`脚本不存在`/`脚本文件不存在`）。
  - `cancel`（`autotest.executions.cancel`）：按 `project:execution` 查运行表 → 置旗标
    + `taskkill /PID <pid> /T /F`（非 Windows `kill -9`）→ 等待线程写 `已取消`、skip 1、
    追加 `case.end(skip)`+`run.end(cancelled)`；未知或已结束 → `该执行已结束或未在运行`
    （409）。后台执行 `background:true` 返回 `{status:"started"}`，由 tokio
    spawn_blocking 持有。
  - 白名单写表 +3：`autotest.executions.run`、`autotest.scripts.run`、
    `autotest.executions.cancel`（共 34）；`Scripts.vue`（后台运行）、`ScriptEditor.vue`
    （同步运行）、`ExecutionDetail.vue`（取消）切 `hostWriteOr` 保留 fetch 回退。
    electron 测试里拿 `autotest.executions.run` 当「未列方法」探针的两处改用仍未列的
    `autotest.executions.explode` / `autotest.scripts.delete` / `autotest.plans.fire`。
  - 测试：`cargo test -p host-core autotest::executor` 4 passed（协议行→行落库、
    无 done→无法执行、未知/未运行取消两种错、**真引擎端到端**：设
    `PI_AUTOTEST_ENGINE=target/debug/pi-autotest.exe` 时跑一个命令脚本（事件 ≥6、
    行=`已完成`/1/0、用例状态=`通过`）并从另一线程取消长命令（`已取消`/skip 1））；
    不设该环境变量时真引擎用例直接返回，其余 3 条始终运行。
  - 未做（D5 第三批）：`cases.run`（含 background 批量脚本与 `runs` 汇总）、`plans.fire`、
    `runs.execute`、`scripts.run?max_attempts` 重试、资源租约表归属（host 尚未接管
    `resource_leases`/`held_resources` 语义）、监听器（junit/租约释放/stage report 在
    stdio 后端未执行）、browser 通道 locator 写入回迁、`Cases.vue` 等剩余 UI 切换。
- **D5 第三批已落地（2026-12-17）· 用例执行、台架租约与 JUnit 产物**：
  - host `autotest.cases.run`（`executor.rs::run_case`）：校验用例存在（`用例不存在` 404）、
    取该用例脚本按 `created_at ASC` 逐个走 `run_script`，汇总规则同引擎（任一非
    pass/skip → `fail`；全部 skip/unavailable → `skip`；否则 `pass`），`background:true`
    返回 `{status:"started", case_id}`；白名单写表 +1（共 35）；`Cases.vue` 运行与
    `ExecutionDetail.vue` 重跑切 `hostWriteOr`。
  - 台架租约迁到 host（`autotest/leases.rs`）：`script_resources` 解析
    `resources`（数组或 JSON 串）；`acquire` 在 `executions` 行之前逐个 `BEGIN IMMEDIATE`
    取租约（资源表缺/停用 → `资源不存在或已停用: <name>` 404；被占 →
    `WAITING_RESOURCE：资源 <name> 正被 <holder> 占用（至 <expires>|未设到期）` 409，
    并把已取的退回），`release` 在成功/失败/取消/启动失败后一律释放；TTL =
    timeout + 120s，holder `script_run`。
  - JUnit 文档生成移到 `autotest-db::junit`（`document`/`tally`/`xml_escape`，连同 3 条
    测试；引擎 `api/export.rs` 只留路由与转发），host 在终态后写
    `reports/executions/<id>.junit.xml`，失败只记 `listeners.warnings`。
  - 测试：`autotest-db` **25 passed**（含 junit 3 条）；`autotest-core` **343 passed /
    0 failed / 2 ignored**（导出测试随代码迁移）；`host-core autotest::`（带真引擎）
    **42 passed**：新增租约单测 2 条（409 文案含 holder 与到期、半取集合回退释放、未知
    资源 404、两种 `resources` 形态）+ 真引擎用例 `a_real_run_takes_its_bench_writes_the_junit_artifact_and_rolls_a_case_up`
    （他方占台架 → 409 且不建行；释放后 `run_case` 两脚本 1 pass 1 fail → 用例 `fail`、
    `runs` 长度 2；租约归零；`reports/executions/<id>.junit.xml` 存在且含 `case_c`、
    `tests="1"`）。
  - 未做（D5 第四批）：`plans.fire`、`runs.execute`、`max_attempts` 重试、租约与
    `执行中` 残留行在启动时的收尾（`ensureStorage` 顺带 mark interrupted）、browser 通道
    verified-locator 写入回迁到 host、`Plans.vue`/`Runs.vue`/`Pipeline.vue` 切换。
- **D5 第四批已落地（2026-12-17）· 计划触发、重试预算与残留行收尾**：
  - 计划的「触发」半边（`reserve_fire`/`undo_fire`/`record_fire`/`due`/`FireReceipt`）
    从引擎迁到 `autotest-db::plans`（`PlanError` 三态 NotFound/Conflict/BadRequest + Db），
    引擎 `workflow/plans.rs` 改为 `pub use autotest_db::plans::{...}` 并加
    `From<PlanError> for ApiError`；测试随迁 2 条（幂等 slot、手动触发保 schedule+undo）。
  - host 新增 `autotest/plan_fire.rs`：`fire(project, plan, manual)` → `reserve_fire`
    （重复 slot 回 `{duplicate:true,…}` 不跑）→ `leases::acquire(holder="plan_fire", ttl 1800)`
    失败即 `undo_fire` 并返 409 → 逐 case 取脚本跑 `run_with_attempts`（`executions.plan_id`
    归属、`attempts` 明细进 `executions[]`、空用例进 `missing_cases`）→ `record_fire` →
    释放租约，返回引擎同形信封 `{ok, summary, data:{duplicate,fire,executions,missing_cases,statuses}, refs}`。
    新增进程内 `leases::mark_plan_held/clear_plan_held` + `acquire_for_run`：计划持有的台架
    对本次触发的脚本不再重复取（对应引擎 `AppState::held_resources` 的 plan_fire 捷径）。
  - `autotest.scripts.run` 支持 `maxAttempts`（>1 时走 `executor::run_with_attempts`，
    `MAX_ATTEMPTS_CEILING=5`，失效脚本重试直到 pass/skip/unavailable，`execution_cases.attempt`
    落数字）；`autotest.plans.fire` 加入写白名单（共 36）；`Plans.vue` 「触发」切 `hostWriteOr`。
    electron 测试里拿 `autotest.plans.fire` 当未列探针的改 `autotest.plans.delete`。
  - `storage.rs::ensure_storage`：项目库准备后收尾崩溃残留——`status='执行中'` 改
    `无法执行`+`finished_at`+`running=0`，并释放全部未释放租约。
  - 测试：`autotest-db` **27 passed**（+2 plan fire 迁入）；`autotest-core` **343 passed /
    0 failed / 2 ignored**；`host-core autotest::`（带真引擎）**45 passed**：新增 plan_fire
    2 条（无引擎时 NotFound/`计划不存在: X` 与空计划重复 slot；真引擎：失败脚本 3 次
    重试=3 行 attempt 1/2/3 且 flaky=false；计划持有 `bench_p`、脚本同声明继承不冲突、
    通过脚本 `statuses=["pass"]`、`executions.plan_id='plan_q'`、租约归零；他方占台架
    → 409 含 holder、undo 后重触发 `duplicate:false`）+ storage 1 条（`执行中`→`无法执行`、
    旧行不动、租约释放）。
  - 未做（D5 第五批 / D6）：`autotest.runs.execute`（工作流批量 + append_step/touch_run）、
    browser 通道 verified-locator 写入回迁、`Runs.vue`/`Pipeline.vue` 切换，之后 D6 删常驻。
- **D5 第五批已落地（2026-12-17）· browser 通道 verified-locator 写入回迁**：
  - locator 库的写半边（`ensure`/`record_verified`/`parse_snapshot_names` + `LocatorError`
    BadRequest/Db）从引擎 `knowledge/recipe_locators.rs` 迁入 `autotest-db::locators`，
    引擎函数保留同名委托（错误映射回 `ApiError::bad_request`/`internal`），读半边与写入
    现在同源。
  - host `executor.rs::record_browser_locators`：stdio 子进程没有连接，宿主在终态后从
    自己的事件流重放——脚本文件给每步 `action/ref/intent`；`step.end`（`stepId=ab-step-N`）
    `status=pass` 且 `detail.spawned=true` 视为 CLI 已确认；最近一次 `pass` 的
    `snapshot` 输出用 `parse_snapshot_names` 建 `ref→name` 映射；`click`/`fill` 按
    （target、intent、action）写一行，页键沿用 `page_key`（去 query/fragment）。写入
    失败只 `tracing::warn` 不改变判定；触发条件按 `exec.header` 的 `executor ==
    "agent-browser"`（注意 `channel` 是 `ui`，不是 `agent-browser`）。
  - 测试：`host-core autotest::`（真引擎）**46 passed**：新增
    `a_browser_run_writes_its_verified_locators_back_from_the_stream`（伪 CLI 打印
    snapshot JSON，`snapshot`+`click @e7`+`fill @e3 intent="user field"` → 2 行；
    click 的 intent=`Login`、`ref_value=@e7`、`page_key` 去 query；fill 的 intent=
    `user field`）；取消用例改短命令（`ping -n 6`，取消 1.2s 后）消除平行跑时的管道
    拖尾超时。`autotest-core` 343 passed / 0 failed / 2 ignored；`autotest-db` 27 passed。
  - 未做（D5 最后一块）：`autotest.runs.execute`（工作流批量 + `workflow_steps`
    append/close + `touch_run` + `autotest_run_result` 统计）与 `Runs.vue`/`Pipeline.vue`
    切换；之后 D6 删常驻 HTTP。
- **D5 第六批已落地（2026-12-17）· `autotest.runs.execute` 迁 host，D5 完成**：
  - 新增 `crates/host-core/src/autotest/runs_execute.rs`：`dispatch`（同步：校验运行存在
    `运行不存在: <id>`、解析 `script_ids` 显式列表或最近 `autotest_script_author` 的
    `scripts[].script_id`、空→409 `还没有可执行的脚本，先调用 script-author`、查脚本、
    写 `autotest_run` 步（`running`，摘要 `投递 N 个脚本`，payload `{script_ids}`）、
    `touch_run(status=running)`）；`run_batch`（后台阻塞任务：逐脚本走
    `executor::run_script`（timeout 取 body `timeout_s` 默认 60），移植引擎 `Tally`
    两层计数——用例 pass/fail/skip 与脚本 error/cancelled/unavailable，拼 `{results,
    stats, runnable}`，收尾 `close_latest_step`（有失败/异常/无法执行→`warning` 否则
    `ok`，摘要 `跑完 N 个脚本、M 条用例，通过 P`）+ 追加 `autotest_run_result`（`executed`）
    + `touch_run(stage=executed)`）。
  - `rpc/mod.rs` 的 `autotest.runs.execute` 从 `forward::run_execute` 改为 host 实现
    （dispatch 同步、batch spawn_blocking），回 `{ok, summary:"已投递 N 个脚本，轮询 run
    状态获取结果", data:{run_id,status:"started",script_total,script_ids(<=10)}, refs}`；
    方法名已在写白名单，无新增。`Runs.vue`「执行」与 `Pipeline.vue` execute 步切
    `hostWriteOr('autotest.runs.execute', {projectId, runId, body})`。
  - 测试：`host-core autotest::runs_execute`（真引擎）2 条：拒绝路径（未知运行 404 文案、
    无脚本 409 文案、且不落任何 `workflow_steps` 行）；真引擎批量（dispatch 后步=`autotest_run`
    running、run.status=running；`run_batch` 后两步：`autotest_run` warning 摘要
    `跑完 2 个脚本、2 条用例，通过 1` + `autotest_run_result`，run.stage=executed；
    payload `stats.scripts=2,total=2,pass=1,fail=1,runnable=true`，results 长度 2 且
    首条 execution_id>0）。
  - `fake-engine` 说明：引擎侧 `workflow/routes_runs.rs::execute_run`、`workflow/execution.rs`
    保留（引擎路由仍可用，D6 随常驻拆除）；host 不再调用它。
- **D6-1 已落地（2026-12-17）· 页面不再读引擎 `/api/` 的最后一条读**：
  - 新增 `crates/host-core/src/autotest/env_status.rs`（`status(data_dir, project_id)`）：与引擎
    `probe_env` 同形同键（`api`/`database`/`python`/`scripts_dir`/`basedpyright`/`mcp_can`/`mcp_hmi`/
    `mcp_logger`，每项 `{ok,label}`，中文标签逐字一致）；`database`/`scripts_dir` 走 `paths::project_db`，
    `python` 依次查 `NUBO_PYTHON`（host 进程由 Electron 传入）→ `PI_PYTHON` → `AUTOTEST_PYTHON`
    → 可执行体旁 `python/runtime/python.exe`、`autotest/python/python.exe`；`basedpyright` 走 PATH；
    MCP 三项沿用引擎 1 秒 TCP 探针（同一条 GET 请求）；非法 project id → `ReadError::Invalid`。
  - RPC `autotest.env.status {projectId}`（`rpc/autotest_rpc.rs` 的 host 分派，`spawn_blocking`）；
    写白名单不变，**读白名单 +1**（`autotest.env.status`，共 17 读 / 35 写）。
  - UI：`Overview.vue` 走 `getHostJson('autotest.env.status', …)`，`ProjectLayout.vue` 页脚轮询与
    设置弹窗都先 `hostRead('autotest.env.status')`，无桥仍走原 `/api/projects/:id/env-status`；
    `lib/host.ts` 新增 `hasHostBridge()`；`backend-guard.vue` 在 `hasHostBridge()` 为真时**不再**
    轮询 `/api/health`、不再显示「后端离线」遮罩与「重启后端」按钮（宿主管辖下没有可重启的远端服务）。
  - 测试：`host-core autotest::env_status` 1 passed（项目文件存在/缺失两态 + 字段三角 + 非法 id）；
    `apps/desktop/test/autotest-workbench-host-reads.test.mjs` 新增守卫断言；node autotest 全组
    **142 passed**；`vue-tsc` rc=0。
  - 未做（D6-2）：Electron `AutotestService` 仍常驻 spawn 引擎、探活、写 `runtime.json`，`autotest://`
    仍转发 `/api/…`；拆掉它们后引擎只以 `--stdio-call`/`--stdio-exec` 按需启动（dev-only `--host --port`
    留给走查脚本）。
- **D6-2 已落地（2026-12-17）· 常驻 HTTP 拆除，D6 完成**：
  - `apps/desktop/electron/autotest/service.ts`：`AutotestService` 不再 spawn 引擎、不再
    `/api/health` 探活、不再写 `<runtime>/<pid>/autotest/runtime.json`；`state()` 只按
    `<serviceDir>/ui/dist/index.html` 是否存在答 `ready`/`failed`（port 恒 0，错误文案
    `autotest workbench bundle not found in the install`），`start/ensureStarted/restart/stop`
    均为无进程操作。纯路径/解释器 resolver 保留供 dev 走查；`backendCommand` 与引擎
    `--host --port` 只留给显式启动的走查脚本。
  - `autotest/ui-protocol.ts` 删除 `resolveApiBase`/`fetchImpl` 与整个 `forwardApi`（含
    `API_METHODS`、请求/响应头过滤），`autotest://app/api*` 固定答 410 `{"error":"the workbench
    talks to the host process"}`；`main/autotest-ui-protocol.ts` deps 去掉 `resolveApiBase`。
  - `main/ipc/autotest-ipc.ts` 的 `autotestWorkbenchFetch` 保留通道但直接拒绝
    `"/api/ is gone; use autotestCall"`，不再是通用 fetcher；`bootstrap/autotest-workbench.ts`
    删除 `resolveApiBase` 与基于 stopped→starting 的拉起分支；`main/index.ts` 删除启动期
    `ensureHostStorage` 回调（host 读侧 `open_project` 已逐库 `ensure_project`）。
  - 测试：`autotest-service.test.mjs` 删掉 runtime.json 原子写/端口分配/无 Python 启动/
    引擎+Python 双缺/主机预建库等旧用例，新增「bundle 检查 + 不产生任何 runtime.json」
    与源码守卫（无 `spawn(`/`writeRuntimeFile(`/`probeHealth(`/`pickFreePort(`）；
    `autotest-ui-protocol.test.mjs` 三条转发用例换为 410（含「零 fetch」）与无转发器源码守卫。
    node autotest 全组 **137 passed / 0 failed**；desktop typecheck 干净。
  - 验收口径：桌面启动后没有 `pi-autotest` 常驻进程、没有监听端口、没有 `runtime.json`；
    引擎只在 `--stdio-call`（生成/静态检查）与 `--stdio-exec`（执行）按需启动并退出。
