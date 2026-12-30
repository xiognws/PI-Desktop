# AutoTest 升级：吸收顶级开源测试框架的调研、重构与测试计划

状态：P1–P6 已落地（2026-12-15）｜落地于 2026-12-15
上游：`docs/project/autotest-agent-native-tools.md`（现形态）、方案 0411、方案 0413（演进方向）

注：文中的「方案 0411 / 0413 / 0482 / 0483」是上游方案编号，本仓库没有为它们落成 ADR
记录，`docs/adr/` 里查不到，别按 ADR 去检索。

落地记录见 §10；§9 的 5 个待拍板项已全部按推荐执行，唯一改动是第 5 条：
**开放了外部命令通道**（用户要求「第五点要可以支持命令执行」）。

数据口径：本方案里所有 star / 最后提交 / 许可证数字，取自 2026-12-15 对 40 个候选
仓库的一手抓取（`ungh.cc` 的仓库元数据 + 仓库 `HEAD` 处的 `LICENSE` 原文），
摘录见 §8。凡是「本仓零命中」的结论，检索命令与结果都写在 §3。

---

## 0. 结论

AutoTest 已经有一条**纵向**闭环：资料入库 → 解析 → 用例 → 契约断言 → 脚本 → 执行 →
判定 → 报告 → 缺陷单（`crates/autotest-core` 38,665 行、74 条路由、263 个测试函数）。
差的不是「再引一个框架」，而是八件**横向**工程能力——计划/调度、设备资源租约、
多 attempt 与 flaky 判定、对外结果协议、可插拔执行通道、结果监听钩子、
测量值带单位与校验器、AI 闭环的缓存回放与断言守卫。

三个判断：

1. **不换底座。** Playwright / Robot Framework 是引擎不是工作台；ReportPortal 要
   9–10 个容器；Kiwi TCMS 只做用例库不做编排；Tuleap CE 的测试管理是企业版独占
   （官方帮助文档明示）；Cerberus Core 虽形态最像全栈工作台但只有 369★、社区过小。
   这些都不进方案。
2. **抄的是零件，不是代码。** 八件零件全部是「概念 + 契约」级吸收；不复制任何
   GPL / AGPL / LGPL 项目的代码（Kiwi GPL-2.0、Squash LGPL-3.0、labgrid LGPL-2.1、
   tbot GPL-3.0、k6 / Artillery AGPL-3.0），可安全复用的 Apache-2.0 / MIT 项目
   （Playwright、Midscene、Karate、Allure2）的形态又与我们的进程模型不匹配。
3. **与方案 0413 对齐。** 0413 已定：持久化与读侧归 `host-core`，执行留在
   `autotest-core` 且退成 stdio 执行器。本方案每个阶段都写「0413 前 / 后」两处落点，
   不新增常驻进程、不新增监听端口、不给渲染层开直连。

---

## 1. 吸收清单（每行都能验收）

| 编号 | 吸收的零件 | 抄谁（一手来源） | 落到本仓 | 完成判据 |
|---|---|---|---|---|
| A1 | TestPlan / TestStep 树 + 执行前资源声明 | OpenTAP（MPL-2.0，Keysight） | `test_plans` 复活成真计划（§4.1） | 计划 fire 出 run 且 `next_run_at` 推进；重复 fire 不产生第二个 run |
| A2 | Resource / Place 设备租约（acquire/release + TTL） | labgrid（LGPL-2.1，只取概念） | 新表 `resources` + `resource_leases`（§4.2） | 两个并发 run 争同一台架，第二个得到 `WAITING_RESOURCE` 而不是同时跑 |
| A3 | Measurement + validator + unit | OpenHTF（Apache-2.0） | `dut_contract`s 的 `expect` 扩 `unit` / `validators`（§4.3） | 断言失败信息带值与单位；旧 4 种 `kind` 契约差分不变 |
| A4 | 结果对外协议：JUnit XML + Allure2 元数据 | ReportPortal（Apache-2.0）/ Allure2（Apache-2.0） | `GET …/executions/{eid}/junit` + 报告元数据（§4.4） | 导出 XML 被第三方解析器读回，计数 == `execution_cases` |
| A5 | 多 attempt + 确定性 flaky 判定 | ReportPortal + JUnit/TestNG 重试语义 | `execution_cases.attempt` + `GET …/workflow/flaky`（§4.5） | 合成 3 次 run（pass/fail/pass）标 flaky；稳定用例不标 |
| A6 | 录制 → 缓存 → `strict` 零模型回放 | e2e（Apache-2.0，只抄语义不引依赖） | `workflow/action_cache`（§4.6） | 同一用例第二次执行 `agent_calls` 新增 0 条 |
| A7 | plan → generate → heal 三阶段 + 断言守卫 | Playwright Test Agents（Apache-2.0） + 本仓 `vacuity.rs` | `routes_author` 的 heal 分支（§4.6） | healer 把 `assert` 改成 `pytest.skip` 被拒并留 step warning |
| A8 | ResultListener 生命周期钩子 | OpenTAP | 结果落库后的内置 listener 列表（§4.7） | 新增一个消费者不改路由；listener 抛错不影响 run 终态 |

---

## 2. 调研：八件零件各抄什么

### 2.1 编排：TestPlan / TestStep 组合树（OpenTAP，MPL-2.0，266★）

OpenTAP 的核心不是「脚本」，而是**声明式树**：`TestPlan` 是 `TestStep` 的组合树，
仪器与 DUT 以 `Resource`（`IResource` / `Instrument` / `Dut`）声明并带 open/close
生命周期，结果经 `ResultListener` 插件导出；落库时保留 TestPlan 副本以便复跑。
它同时证明了这个赛道的分层：引擎（`OpenTap.dll`）开源，**编辑器与结果分析闭源**
（Keysight 自己的商业产品 PathWave Test Automation 就建在这套开源引擎上）。

抄什么：把「步 → 资源 → 结果」三段契约做成 AutoTest 的领域模型；**不抄 C# 实现**。
不抄什么：它的 `Package` 版本化插件仓库（我们没有第三方插件分发需求，见 §4.8）。

### 2.2 资源：Environment / Place + 租约（labgrid，LGPL-2.1，578★）

labgrid 四层：`Resource`（板卡/电源/串口/USB）→ `Driver` → `Strategy`（reset、shell、
bootstrap）→ `Target`/`Environment`（YAML 声明「哪个 Place 有哪些 resource，各用哪个
driver」），外加 `Coordinator` + `Exporter` 让多台机器上的板子按名字被申请与锁定，
`Target.acquire()` / `release()` 是排他租约。它自述「not a testing framework，配合
pytest 用」——正好是我们要的那一层：**资源分配有了，用例编排仍在自己手里**。

抄什么：Place / Resource / 租约语义与「角色名 → 资源」解耦；不抄 Python 实现，
不引 Coordinator 多机模式（当前无跨机台架池需求，见 §9 问题 2）。

### 2.3 测量与判定：Measurement + validator + unit（OpenHTF，Apache-2.0，734★）

OpenHTF 把「测量值 + 限值 + 单位 + 判定」做成一等公民：`Phase` 序列 + `Plug` 生命周期
（created → teardown，测试时可用假 plug 覆盖真硬件）+ `Measurement` + validator
（范围 / 正则 / 自定义，带 `unit`，自动算 Pass/Fail）+ `TestRecord`（protobuf，唯一
输出契约）+ `Attachment`。它的「is not」清单同样有价值：**无编辑器、无数据库、无
良率分析**——这三样正是开源侧的空白，也是工作台的价值区。

抄什么：`expect` 里补 `unit` 与可组合 validator，断言消息带「值 + 限值 + 单位」；
`TestRecord` 的「单一输出契约」思路我们已有（`execution_events` + `execution_cases`），
不再另造。

### 2.4 结果协议：JUnit XML + Allure2 元数据（ReportPortal 2,041★ Apache-2.0 / Allure2 5,599★ Apache-2.0）

ReportPortal 把「任意框架 → 一个结果仓库 → 失败自动归因 + 历史趋势」这条路走通了，
它的接入面就是各框架的 agent（JUnit / PyTest / TestNG / Cucumber…），而 Allure2 的
结果 JSON 定义了 `steps / attachments / severity / epic / feature` 这套元数据模型。
两者共同的教训：**工作台之间交换结果靠的是标准文件，不是私有 API**。

抄什么：把 JUnit XML 作为对外导出的第一协议（CI 通用），把 Allure2 的元数据模型作为
字段命名与维度参考；**不引入** Allure2 的 Java 渲染器，也不引 ReportPortal 的容器栈。

### 2.5 多 attempt 与 flaky（ReportPortal 的失败归因 + 框架重试语义）

ReportPortal 的 `launches > suites > test items` 层级 + `service-auto-analyzer` 让
「同一用例在历史 run 里的表现」可查；JUnit/TestNG 的重试语义给了「一次 run 内多次
attempt」的标准形状。AutoTest 现在只有「一次 run 一行 `execution_cases`」，
`exec/events.rs:88` 把 `attempt` **硬编码成 1**——既没有重试，也没有「这条用例是否
flaky」的判定，只能靠人看历史。

抄什么：attempt 作为一等字段，flaky 用**确定性规则**判（同 `signature` 在最近 N 次
run 里出现 pass↔fail 转换），不交给模型。与现有 `bugs.signature`（`script_name +
case_id`）天然对齐，不新建归并口径。

### 2.6 AI 闭环：录制 → 缓存 → `strict` 回放（e2e，Apache-2.0，15,103★，2026-07 创建）

e2e 是这一层里唯一把「可复现 CI」写进产品语义的项目：agent 步骤一旦被断言验证就
录制动作到 `.e2e/cache/`，CI 用 `--strict-cache` 零模型回放，无录制或录制过期即失败；
另给 `npx e2e mcp` 让外部 coding agent 驱动应用而不是把 agent 循环写进工作台。

抄什么：语义与目录形状（`.cache` + `strict` 开关 + 过期即失败）。**不引依赖**：
0.x 版本、5 个月历史、商业公司单点维护，不适合做底座。

### 2.7 三阶段闭环与断言守卫（Playwright Test Agents，Apache-2.0，Playwright 102,501★）

`npx playwright init-agents --loop=<vscode|claude|codex|opencode>` 产出 planner /
generator / healer 三个可审计的 agent 定义（不是 `npx playwright agents`）：
planner 探索产出 Markdown 计划；generator 把计划变成 spec 并在真实执行中校验 locator
与断言；healer 重放失败用例给出补丁直到通过。已知风险写在官方外的评测里：**healer
会改写断言或把用例标 skip**，必须加人工/脚本 gate。

抄什么：三阶段的阶段语义 + 「heal 之后必须校验断言没被削弱」。后者本仓已经有半件
工具：`workflow/vacuity.rs` 的变异抽查（把期望写反，变异体还能过＝空断言）。
接法是把 healer 产物当变异体过一遍，断言被削弱就拒。

### 2.8 本轮明确不抄

| 不抄 | 理由 |
|---|---|
| Robot Framework 的 keyword 层 | 会造出第二套用例语言，与现有 `test_cases.steps` 语义重叠 |
| ReportPortal 容器栈 / Testkube / K8s 编排 | 单机桌面形态不需要，且要 9–10 个容器 / 强依赖 K8s |
| Kiwi TCMS / Squash 的用例库 | 我们的用例库已在项目库内，换成外服务会违反「每项目一个 SQLite」的数据归属 |
| TestLink / Tuleap CE | 遗留 PHP / 测试管理在付费墙后 |
| 任何 MCP / stdio 工具协议 | 旧文档 §11 已定，且 `agentExtensions` 直连 loopback 的路径已验证 |
| e2e / Midscene 作为依赖 | 0.x / 形态不匹配；只抄语义 |

---

## 3. 现状对账（G1–G8）

| 编号 | 缺口 | 我方现状（路径） | 检索证据 | 后果 | 对应 |
|---|---|---|---|---|---|
| G1 | 计划/调度缺失 | `test_plans` 表有 `cron / last_run / last_result / status`（`src/schema.rs`），只有 list + create 两条路由（`src/api/executions.rs:104`、`:120`），没有触发实现，也没有计划页面（`services/autotest/ui/src/views/` 17 个视图里没有它） | `grep -rni schedule crates/autotest-core/src services/autotest/ui/src` → 0 命中 | 夜间回归 / 周期计划不可用 | A1 |
| G2 | 无设备/资源模型 | 执行链路上只有 `execution_cases(execution_id, case_id, …)`，没有任何「这条用例需要哪台台架 / 哪个 ECU / 哪路串口」的表达；多项目并发执行时无法互斥 | `grep -rnE "trait .*(Resource\|Device\|Pool)\|acquire\(\|lease\|device_pool\|resource_pool" crates/autotest-core/src` → 0 命中（唯一命中是 `db.rs:48` 的注释） | 两台机器跑同一台架会互相抢设备，且事后查不出是谁抢的 | A2 |
| G3 | 执行器是 if/else 派发 | `src/exec/python.rs:139-168` 按 `language` 字符串分支：`e2e` / `agent-browser` / 其余走 python；通道写死在 `execute_script` 里 | `grep -rn "pub trait \|fn dispatch" crates/autotest-core/src/exec` → 0 命中 | 加第四种通道要改同一条函数，通道之间没有统一契约 | §4.4 |
| G4 | 无多 attempt、无 flaky | `execution_cases` 无 attempt 列（`schema.rs`），`exec/events.rs:88` 的 `map.insert("attempt", 1)` 是硬编码 | `grep -rn -i "flaky\|retry_count\|max_retries" crates/autotest-core/src services/autotest/ui/src` → 0 命中 | 「偶发失败」只能靠人翻历史，报告无法区分「一直坏」和「偶尔坏」 | A5 |
| G5 | 对外结果协议只有自家 JSON | 结果只存在于 `execution_events`（RunEvent v1，`src/exec/events.rs`）与 `execution_cases`；没有 JUnit 导出，也没有外部框架结果的导入 | `grep -rn -i junit crates/autotest-core/src services/autotest/ui/src` → 0 命中 | Jenkins / GitLab CI 读不到结果，外部框架的 JUnit 也进不来 | A4 |
| G6 | 断言模型无单位、校验器不可组合 | `dut_contracts` 的 `expect.kind` 只有 `bool / number(±tolerance) / contains / raises`（`src/workflow/dut_contract.rs`、`assertion_gen.rs`） | `grep -rnE "unit\|validator" src/workflow/assertion_gen.rs src/workflow/dut_contract.rs` → 仅 2 处命中，且都是「剥掉单位」的注释（`assertion_gen.rs:85`、`:110`），没有字段 | 断言消息写不出「3.65 V 超过 3.65 V 上限」，报告可读性差 | A3 |
| G7 | AI 闭环没有缓存回放 | `script-author` 每次都重新产脚本（`src/workflow/routes_author.rs`），执行阶段无任何「动作缓存」；`EventLog::replay`（`exec/events.rs:49`）是事件流回放，不是动作缓存 | `grep -rn "cachepath\|action_cache\|strict_cache" crates/autotest-core/src` → 0 命中 | 同一条用例每跑一次就烧一次模型；CI 上不可复现 | A6、A7 |
| G8 | 没有结果监听面 | 报告 / 知识库归档 / 缺陷写入都直连在 `src/workflow/routes_report.rs`（归档在 `:254`）；要新增一种结果消费者就得改这条路由 | 读 `routes_report.rs`；无 listener / hook 注册点 | 每加一个消费者（导出、通知、统计）都改核心路由，风险累积 | A8 |

---

## 4. 目标模型与契约变更

所有新列一律 **`ensure_*` 幂等迁移**（`schema.rs` 是 `IF NOT EXISTS`，老库不会自己长出新列），
并且只做**加法**：不改已有取值、不改四栏计数语义、不改 RunEvent v1 字段。

### 4.1 计划层（A1）：让 `test_plans` 变成真计划

现有列：`id / project_id / name / description / cron / case_count / last_run /
last_result / status`。补的列：

| 列 | 用途 |
|---|---|
| `case_ids` (JSON) | 计划包含的用例集合（有序）；为空时按 `filter_tags` / `filter_priority` 解析 |
| `next_run_at` | 下次触发时间；`cron` 解析结果 |
| `resource_requirements` (JSON) | 本计划需要占用的资源角色（见 §4.2），执行前统一 acquire |
| `max_attempts` | 单用例最大 attempt（默认 1，老行为不变） |

触发语义照抄旧文档 §5.1 的教训：**fire 必须在同一事务里建 run + 推进 `next_run_at`**，
两步分开做，主机半路挂掉就会同一晚重复跑或以后永不跑；幂等键 `(plan_id, due_at)`，
重复 fire 返回已有 run 而不是新建。

### 4.2 资源层（A2）：`resources` + `resource_leases`

```sql
CREATE TABLE IF NOT EXISTS resources (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
  name TEXT NOT NULL,          -- 角色名：bench_a / ecu_uds / serial_com7
  kind TEXT NOT NULL,          -- bench | ecu | instrument | bus | port
  attrs TEXT DEFAULT '{}',     -- 地址/波特率/序列号等
  enabled INTEGER DEFAULT 1
);
CREATE TABLE IF NOT EXISTS resource_leases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  resource_id TEXT NOT NULL, execution_id INTEGER, holder TEXT NOT NULL,
  acquired_at TEXT, expires_at TEXT, released_at TEXT
);
```

租约语义只做 labgrid 的最小面：`acquire` 成功写入一行未释放租约并返回 lease id；
冲突返回 `409 WAITING_RESOURCE` + 当前持有者；`expires_at` 到期自动可抢（收尾时
按过期清扫，不靠后台线程）。不引入多机 Coordinator。

### 4.3 断言层（A3）：`expect` 扩 `unit` / `validators`

```jsonc
"expect": { "kind": "number", "value": 3.65, "tolerance": 0.05,
            "unit": "V", "validators": ["range"] }
```

* 四种 `kind` 保持原语义；`unit` / `validators` 可选，缺省行为与今天逐字节一致。
* `assertion_gen` 的失败消息改为「实际值 + 单位 vs 限值 + 单位」，仅改文案不改判定。
* 坏契约（`unit` 非字符串、`validators` 含未知名）继续 400、不入库。

### 4.4 通道层（A4/G3）：静态通道表，不做动态插件

现在 `execute_script` 里三个 `if language ==`。改成同模块内的静态表：

```rust
struct Channel { name: &'static str, languages: &'static [&'static str], run: fn(&RunCtx) -> ApiResult<()> }
const CHANNELS: &[Channel] = &[python_channel, e2e_channel, agent_browser_channel];
```

只是把派发从 `if` 换成表（行为不变，差分测试证明），**不开放第三方注册**：
那里是进程内的可信代码，一开放就等于把执行权限外放（见 §4.8）。

### 4.5 结果层（A5）：attempt + flaky

* `execution_cases` 加 `attempt INTEGER DEFAULT 1`；重试写入同一 `execution_id` 的多行，
  或（更小改动）`executions` 加 `rerun_of`。两种都让 `GET …/executions/{eid}` 的
  四栏只统计最后一次 attempt 的结果，历史 attempt 进详情页。
* flaky 判定是纯函数（可单测）：
  `flaky(signature) = 最近 N=5 次该 signature 的 run 里同时出现 pass 与 fail`；
  数据来自现有 `bugs` + `execution_cases`，不新建归并口径。
* `GET /api/projects/{pid}/workflow/flaky` 返回 `{signature, case_id, case_title, runs[], transitions}`。
  `case_title` 2026-12-22 补（`SELECT id, title FROM test_cases`，表缺或空时回落空串）：名单只给
  `case_id` 时读者辨认不出来；界面把每个运行徽章做成到该次执行详情的链接，并加「最近失败 #N →」
  直达最近一次红色运行（`services/autotest/ui/src/lib/flakyEvidence.ts`）。

### 4.6 AI 闭环（A6/A7）

* **动作缓存**：`script-author` 成功后把「已验证的定位/输入/断言参数」写进
  `<project>/scripts/.cache/<script>.json`；执行阶段带 `strict_cache=true` 时
  不调模型，缓存缺失或过期即 `CACHE_MISS` 失败，而不是静默回落到模型。
  只有 `agent_calls` 计数能证明「这次真没调模型」——验收用它，不用日志。
* **heal 守卫**：healer 产物先过 `vacuity` 变异抽查；断言被删/被改成 `pytest.skip`/
  被改成恒真，一律拒并写 step `warning`（同现有 `check_scripts` 的失败形态）。

### 4.7 钩子层（A8）：内置 listener，不是插件

结果落库后按顺序调用内置 listener：`junit_export` → `flaky_stats` → `kb_archive`
（把 `routes_report.rs:254` 那段归档挪进来）。每个 listener 单独 `catch_unwind`，
一个失败只记 warning，不影响 run 终态。新增消费者只加一项，不改路由。

### 4.8 与方案 0413 的落点

| 本方案的改动 | 0413 前（现状：常驻 HTTP） | 0413 后（host-core 持有持久化） |
|---|---|---|
| 新表 / 新列 / 迁移 | `crates/autotest-core/src/schema.rs` | `crates/host-core/src/db/migrations.rs` + 读侧 |
| 计划 fire、租约、flaky 查询 | `crates/autotest-core/src/workflow/*` 与 `api/*` | host-core 的 autotest 模块；执行器只收「做什么」 |
| 执行通道表、事件流 | `crates/autotest-core/src/exec/*`（不动） | 同左，stdio 模式下事件改走 JSON lines |

**不新增常驻进程、不新增监听端口、不给渲染层开直连**——新能力一律走现有
「渲染层 → IPC → host-core / autotest-core」这条链。

---

## 5. 重构阶段（每阶段独立可验收、可回退）

| 阶段 | 内容 | 改动面 | 验收（数字） | 估计 |
|---|---|---|---|---|
| P0 | 基线钉扎 | 无代码 | `cargo test -p autotest-core --locked` 实跑记录 passed 数（当前 263 个测试函数）；74 条路由的差分 fixture 仍在 | 0.5 天 |
| P1 | A3 测量单位（最小闭环） | `workflow/dut_contract.rs`、`assertion_gen.rs`、契约 fixture | 双领域合成夹具各 1 条带 `unit` 断言；旧 4 种 `kind` 差分逐字节不变；坏契约仍 400 | 1 天 |
| P2 | A5 attempt + flaky | `schema.rs`、`exec/events.rs`、`api/executions.rs`、新 `workflow/flaky.rs` + UI 一列 | 合成 3 次 run（pass/fail/pass）→ `flaky=true`；稳定用例 `flaky=false`；四栏计数不变 | 2 天 |
| P3 | A4 结果协议 | 新 `api/export.rs`（JUnit XML）、报告元数据字段 | 第三方解析器读回计数 == `execution_cases`；XML 特殊字符（中文标题、`<`、`&`）转义往返 | 2 天 |
| P4 | A1 计划（修 G1） | `test_plans` 迁移、`workflow/plans.rs`、`routes_runs.rs` 的 fire、UI 计划页 | fire 单事务：run 出现且 `next_run_at` 推进；重复 fire 返回同一 run；停用计划 409 | 3 天 |
| P5 | A2 + A8 资源与钩子 | 新 `resources` / `resource_leases`、`workflow/resources.rs`、`workflow/listeners.rs` | 并发两 run 争同一台架：第二个 409 `WAITING_RESOURCE`；listener 抛错不影响 run 状态；租约过期可回收 | 3 天 |
| P6 | A6 + A7 AI 闭环 | `routes_author.rs` 缓存写入、`exec` 的 strict 开关、heal 守卫 | 第二次执行 `agent_calls` 新增 0；heal 产物 weaken 断言被拒（step warning） | 3 天 |
| — | G3 通道表 | `exec/python.rs` 的派发抽成静态表 | 纯重构，差分测试与今日事件流逐字节一致 | 含在 P6 内 |

合计约 **15 人日**；每阶段都可单独回退（只加表/列、只加路由，不改旧取值）。
P1→P2 是同一批数据模型的连续改动，建议一起上；P4/P5 依赖 0413 未落地时先在
`autotest-core` 做，0413 落地时把读侧迁到 host-core（迁移路径已在 §4.8 写明）。

---

## 6. 测试计划

### 6.1 动工前必须先拍基线（只读）

```bash
cargo test -p autotest-core --locked                  # 记录 passed/failed 数
cargo clippy -p autotest-core --all-targets
pnpm --filter @nubo/docs build                # 改文档后必跑
```

基线读数写进本文件 §5 表格的 P0 行，后续每阶段与它比对**新增失败**，不拿「全绿」
当唯一证据。当前已知的 263 是测试函数数量（`grep -rhoE '#\[(tokio::)?test\]'`），
不是实跑 passed 数，两者必须分别记录。

### 6.2 每阶段的红/绿判据（先红后绿）

| 阶段 | 应该先红的用例（写不出来就说明复现路径不对） | 变绿的条件 |
|---|---|---|
| P1 | 带 `unit` 的契约断言消息里找不到单位 | 消息含值与单位；旧 kind fixture 无 diff |
| P2 | 手工构造 pass/fail/pass 三条 `execution_cases`，`flaky` 查询返回 `false` | 返回 `true`，且稳定用例为 `false` |
| P3 | 中文标题 + `<>` 的用例导出后 XML 解析失败 | 解析器读回计数一致 |
| P4 | 同一计划连续 fire 两次产生两条 run | 第二次返回同一 run 且 `next_run_at` 未再推进 |
| P5 | 两个并发执行对同一 resource 都 `acquire` 成功 | 第二个 409 + 持有者可见；过期后能抢到 |
| P6 | 关掉模型（`agent_calls` 计数置基线）后第二次执行仍新增调用 | 新增 0；缓存缺失时以 `CACHE_MISS` 失败而非回落 |

### 6.3 测试层次

* **纯函数单测**（首选）：flaky 判定、`cron` 的 `next_run_at`、租约状态机、
  JUnit 序列化（转义/自闭合/属性顺序）、expect 的 `unit` 校验。这些没有 IO，
  不要放到集成层验证。
* **契约/集成测试**（真 API、真 SQLite 临时库，复用 `tests/common/mod.rs`）：
  fire 事务与幂等、租约冲突、listener 隔离、导出路由。断言只看状态码 + 结构 +
  确定性读数，不断言调用次数。
* **用户路径测试**（必须有一条）：合成项目 → 建计划 → fire → 执行 → 看 flaky 视图 →
  导出 JUnit → 报告里的计数与导出计数一致。这条走真实入口，不 mock 内部协作者。
* **合成夹具纪律**：沿用「两个无关领域各一套契约」（例如账号服务 + 温控），
  **不出现任何客户语料名**；语料身份只在测量记录里。

### 6.4 变异验证（沿用 `workflow/vacuity.rs`）

两条新增变异体，它们必须能失败，否则断言层是空的：

1. **断言削弱**：把 healer 产出的 `assert` 改成 `pytest.skip` → 守卫必须拒。
2. **flaky 误标**：把 flaky 判定阈值改成「一次失败即 flaky」→ 稳定用例被标 flaky，
   测试必须红（否则等于把每条偶发失败都当 flaky，报告失去意义）。

### 6.5 不可变的回归红线（任何阶段都不许动）

1. 计数永远是四栏 `pass / fail / skip / unavailable`；`passed = pass + skip` 是历史
   错误口径，不许回归。
2. `unavailable`（宿主没解释器 / pytest 不可用 / `.deps` 版本不符）永远不是 `fail`。
3. 报告里的数字只从 `execution_cases` 聚合，模型只写结论段落。
4. 断言覆盖行（`真断言 N / 骨架 M`）在 `skip > 0` 时必须在报告里出现。
5. `execution_cases` 的写入与 `test_cases.status` 的回写必须同时发生。
6. 孤儿脚本可见（`case_missing` / `orphan_total`）。
7. RunEvent v1 的字段名与事件顺序不变；`attempt` 从硬编码 1 变为真字段是加法。
8. 导出 XML 的计数与 `execution_cases` 逐条相等。

### 6.6 明确不打的验证层

* **不跑 `verify:ui:*`**（用户未要求）；UI 改动以组件/交互测试 + 页面读数为准。
* 不重启用户正在跑的桌面应用；需要生效新构建时只构建并告知。
* 没有真机台架时，P5 的资源冲突用合成 `resources` 夹具验证，并在交付里写明
  「未在真台架上验证」。

---

## 7. 风险与代价

| 风险 | 影响 | 处理 |
|---|---|---|
| 新表/列在老库上没迁移 | 安装版升级后路由 500 | 所有新列走 `ensure_*` 幂等迁移；升级测试用老库副本跑一遍读侧 |
| 0413 中途落地 | 新读侧要搬到 host-core | §4.8 已给出两处落点；新逻辑与 SQL 集中在单模块，搬迁只改调用点 |
| 租约过期清理 | 孤儿租约阻塞台架 | 过期即视为可抢 + 收尾清扫，不引入后台线程 |
| 动作缓存与真实变更不一致 | strict 模式下大量 CACHE_MISS | 缓存带输入指纹（脚本 + 契约 + 用例 `updated_at`），指纹变了就 MISS，且 MISS 必须显式失败 |
| listener 抛错 | run 看起来成功但报告缺失 | 单 listener `catch_unwind` + step warning；报告缺正文时报告路由返回 409（已有语义） |

---

## 8. 一手数据（2026-12-15 抓取，节选）

| 仓库 | ★ | License | 最后提交 | 本方案用途 |
|---|---|---|---|---|
| OpenTAP/opentap | 266 | MPL-2.0 | 12-11 | A1、A8 概念来源（Keysight，引擎开源/编辑器闭源） |
| google/openhtf | 734 | Apache-2.0 | 12-11 | A3 测量/校验/单位 |
| labgrid-project/labgrid | 578 | LGPL-2.1 | 12-11 | A2 资源/租约（只取概念） |
| espressif/pytest-embedded | 161 | MIT | 12-10 | 通道「service 声明式组合」参考 |
| reportportal/reportportal | 2,041 | Apache-2.0 | 12-04 | A5 多 attempt/失败归因、A4 接入面 |
| allure-framework/allure2 | 5,599 | Apache-2.0 | 12-14 | A4 元数据模型 |
| microsoft/playwright | 102,501 | Apache-2.0 | 12-14 | A7 三阶段闭环（含 Test Agents） |
| e2e-inc/e2e | 15,103 | Apache-2.0 | 12-14 | A6 缓存回放语义（0.x，只抄语义） |
| kiwitcms/Kiwi | 1,312 | GPL-2.0 | 12-15 | 不抄（GPL + 只做用例库） |
| cerberustesting/cerberus-core | 369 | GPL-3.0 | 12-14 | 不抄（社区过小） |
| grafana/k6 | 32,550 | AGPL-3.0 | 12-14 | 不抄（许可证 + 非本方向） |
| robotframework/robotframework | 12,022 | Apache-2.0 | 12-14 | 不抄 keyword 层 |

---

## 9. 待拍板（编号）—— 2026-12-15 已全部定案

1. **计划表复用还是新建？** ✅ 复用 `test_plans`：加了 `case_ids / next_run_at /
   resource_requirements / max_attempts` 四列（`PLAN_EXTRA_COLUMNS` + `db::migrate_project`
   幂等迁移），并新建 `plan_fires` 表做 `(plan_id, due_at)` 幂等键。
2. **资源模型几级？** ✅ 两级：`resources` + `resource_leases`（角色名 → 实例，
   租约带 TTL、按读时过期判定），没抄 labgrid 的 Place/Driver/Strategy。
3. **flaky 阈值取多少？** ✅ 规则定为「最近 5 次有效执行里既通过又失败」，
   **失败下限从 2 改为 1**：下限 2 与本方案 §6.2 的验收用例（3 次 run
   pass/fail/pass ⇒ flaky）互斥，落地时以验收用例为准；`Rules.min_failures` 仍是字段，
   单测钉住「下限 2 会漏掉单次交替」这条边界。
4. **结果协议先上哪个？** ✅ 先 JUnit XML（`GET …/executions/{id}/junit`，无新依赖），
   Allure2 只做字段命名参考，未引渲染器。
5. **要不要开放外部命令通道？** ✅ **按用户要求开放**：`language = command | shell | cmd`
   经 `exec/command.rs` 走平台 shell（`cmd /C` / `sh -c`），退出码判 pass/fail，
   解释器起不来是 `unavailable`，超时/取消 kill 子进程。通道仍是内置通道表的一行
   （`exec/python.rs` 的 `CHANNELS`），**不是**动态插件注册：进程内可信代码不开放外挂。

---

## 10. 落地记录（2026-12-15）

### 10.1 按阶段交付了什么

| 阶段 | 落地内容 | 文件 | 验收读数 |
|---|---|---|---|
| P1 | `expect.unit` + `expect.validators`（`non_negative` / `finite`），断言消息带单位、校验器各成一条断言 | `workflow/dut_contract.rs`、`workflow/assertion_gen.rs` | 新增 3 条单测；旧 4 种 `kind` 的生成结果不变 |
| P2 | `execution_cases.attempt` 列；`workflow/retry.rs`（有界重试 + 回填 attempt）；`workflow/flaky.rs`（纯函数判定 + 报告）；`GET …/workflow/flaky` | `schema.rs`、`db.rs`、`exec/python.rs`、`api/scripts.rs`（`?max_attempts=`）、`workflow/{flaky,retry,routes_flaky}.rs` | 3 次 run（通过/失败/通过）→ flaky；全失败不算 flaky；窗口外的旧失败被忘掉 |
| P3 | JUnit XML 导出 `GET …/executions/{id}/junit`（`通过/失败/跳过` → testcase/failure/skipped，XML 转义 + 控制字符剥离） | `api/export.rs`、`api/mod.rs` | 计数与 `execution_cases` 逐条相等；`<越界>`、引号往返解析通过 |
| P4 | `workflow/cron.rs`（5 字段解析 + 下一次触发，Vixie 日/周 OR 语义）；`workflow/plans.rs`（建计划校验 cron、算游标、`reserve_fire` 单事务、`due`）；路由 `POST /plans/{id}/fire`（`manual=true` 立刻执行）与 `GET /plans/due` | `workflow/{cron,plans,routes_plans}.rs`、`api/executions.rs`（建/列计划改走 plans） | 到期才触发、同槽只跑一次、打手动不挪游标、停用 409 |
| P5 | `resources` + `resource_leases`（TTL 读时过期）；`workflow/listeners.rs`（`release_leases`、`junit_artifact`，逐个 `catch_unwind`，失败只记 warning）；`workflow/routes_resources.rs` | `schema.rs`、`workflow/{resources,listeners,routes_resources}.rs`、`exec/{python,browser,e2e}.rs` | 租约冲突 409 `WAITING_RESOURCE` 带持有者；过期可抢；执行结束自动释放 + 落 `reports/executions/<id>.junit.xml` |
| P6 | 通道表 `CHANNELS`（`python / e2e / agent-browser / command`，未知语言仍回落 python）；`exec/command.rs` 命令通道；`workflow/action_cache.rs` + `script_author` 的 `cache=strict`（`CACHE_MISS` 不回落模型）；`workflow/heal.rs` 断言守卫（`overwrite=true` 也拦削弱断言的替换，`allow_weaken=true` 才放行） | `exec/{python,command,mod}.rs`、`workflow/{action_cache,heal,routes_author}.rs`、`api/scripts.rs` 闸门 | 命令通道 pass/fail 信封与六段事件一致；`pass/fail/pass` 缓存命中；削弱断言被拦 |
| UI | 新页「测试计划」：建计划、立即执行、flaky 名单（规则常数随响应下发） | `services/autotest/ui/src/views/Plans.vue`、`router/index.ts`、`views/ProjectLayout.vue` | `vue-tsc -b` rc=0、`vite build` rc=0；headless Edge 渲染 `/project/<id>/plans` 的 DOM 含「测试计划 / 夜间回归 / plan_454cc4e3 / 立即执行 / flaky 判定」 |

### 10.2 实测读数

* `cargo test -p autotest-core --locked`：**298 passed / 0 failed / 2 ignored**
  （落地前基线 264 passed / 2 ignored，本批新增 34 条测试函数）。
* `cargo fmt -p autotest-core --check` 见 §10.4。
* 真 HTTP 走查（`target/debug/pi-autotest.exe`，沙箱 workspace，`python` 脚本
  `scratch/autotest_e2e_check.py`，全部步骤 OK）节选：

```
{"step": "acquire_conflict", "status": 409, "detail": "WAITING_RESOURCE：资源 bench_a 正被 run_1 占用（至 2026-12-15T17:01:09）"}
{"step": "plan", "id": "plan_454cc4e3", "next_run_at": "2026-12-16T03:00:00"}
{"step": "bad_cron", "status": 400, "detail": "cron 字段「25」超出取值范围 0-23"}
{"step": "fire", "duplicate": false, "executions": [{"attempt": 1, "case_id": "case_462fb5da", "execution_id": 1, "status": "pass"}], "next_run_at": "2026-12-16T03:00:00"}
{"step": "fire_again", "duplicate": true}
{"step": "junit", "status": 200, "head": ["<?xml version=\"1.0\" encoding=\"UTF-8\"?>", "<testsuites name=\"autotest\" tests=\"1\" failures=\"0\" skipped=\"0\" time=\"0.369\">", ...]}
{"step": "flaky", "total": 0, "rules": {"min_failures": 1, "window": 5}}
{"step": "executions", "rows": 1, "status": "已完成", "plan_id": "plan_454cc4e3"}
{"step": "junit_artifact", "exists": true}
ALL STEPS OK
```

### 10.3 与方案不同的四处决定

1. flaky 失败下限取 1（理由见 §9.3）。
2. `fire` 增加 `manual=true` 立刻执行语义：非 manual 且 `next_run_at > now` 返 409
   「尚未到期」；manual 的到期槽取当前分钟，同分钟重复触发去重，且不挪动游标。
3. 命令通道（理由见 §9.5）：闸门拒绝含 NUL 的脚本；`scripts.language` 接受
   `command / shell / cmd`，`executor=command`、`channel=cli`。
4. **租约冲突时回滚预约**（路由测试逼出来的缺陷修复）：`reserve_fire` 先写
   `plan_fires` 行再查租约，冲突 409 时那一行会留下 —— 用户腾出台架再点「立即执行」
   就被认成 `duplicate` 什么也不跑。现在冲突/错误分支调 `plans::undo_fire`
   （删掉 `execution_ids='[]'` 的预约行并把 `next_run_at`/`last_run` 放回原值），
   详见 §10.3.1 的第二个用例。

### 10.3.1 路由级回归测试（2026-12-15 追加）

`crates/autotest-core/src/flow_tests.rs` 把这次的真 HTTP 走查搬进 `cargo test`：
真 router + 真项目库、**不绑端口**（`tower::ServiceExt::oneshot`，仅新增 dev-dependency
`tower`，已在 lock 里）、每个测试自建/自删 platform 临时目录。3 个用例：

1. `a_manual_fire_runs_the_command_case_once_and_exports_junit`：建项目 → 命令脚本
   用例 → 注册 `bench_a` → 建计划 → `plans/due` 为空 → manual fire（pass，游标不动）
   → 再 fire `duplicate:true` → 执行行 `已完成/plan_id/executor=command` → JUnit
   `tests="1"` 且带 case_id → 监听器把 `reports/executions/<id>.junit.xml` 写到盘上
   → flaky 0 → 台架租约已释放（再 acquire 成功）。
2. `an_unusable_plan_is_refused_before_it_can_create_executions`：坏 cron 400；
   计划引用未注册台架被拒；台架被占 → 409 带持有者；被拒的 fire 不产生执行行；
   释放后同计划再次 manual fire 成功（这条先挂在 `duplicate:true` 上，就是 §10.3 第 4 条那个缺陷）。
3. `a_failing_command_fails_and_a_half_taken_plan_gives_its_benches_back`：两台的计划
   第一台拿到、第二台被占 → 409 且**第一台已归还**（不泄漏）；非零退出码的执行行
   `fail`，`execution_cases.error_message` 保留「命令退出码 3」。

合计：`cargo test -p autotest-core --locked` = **301 passed / 0 failed / 2 ignored**。

### 10.3.2 计划页的真交互走查（2026-12-15 追加）

`node scripts/autotest-ui-check.mjs`：起一个自己的 sandbox 服务的
`pi-autotest.exe`（独立 data dir + 端口），用根仓已声明的 `playwright-core` 驱动
本机 headless Edge（一次性 profile），**真点**一遍页面。15 项断言全绿：

* 空态可见 → 填名称 / 用例 id / 设备资源 → 点「建计划」→ 卡片出现
  （`夜间回归 启用 plan_… 下次 2026-12-16T03:00:00 0 3 * * * 1 条用例 上次 — 立即执行`）；
* 点「立即执行」→ 提示 `已触发「夜间回归」：1 个执行（pass）`，`下次` 读数未变；
* 再点一次 → `这一分钟已经触发过`；
* flaky 区空态可见、无 `pageerror` / console error；
* 布局断言：导航 `测试计划` 高亮（router-link-active）、三个计数都在、
  `documentElement` 无横向溢出（0px）；
* 执行行 `status=已完成`、`plan_id` 回填、`executor=command`、`channel=cli`；
  `GET …/executions/{id}/junit` 返回 `tests="1"`；
* 截图落 `%TEMP%/autotest-plans-ui/plans-page.png`（未做人眼复核，见 §10.4）。

夹具说明：新 workspace 没有下载框架仓库，`POST /scripts` 会 409 `REPO_MISSING`，
所以脚本直接写 `scripts` 文件 + 在 `data.db` 插 `scripts` 行（与流水线的落盘形态一致）；
设备先 `POST …/workflow/resources` 注册 `bench_a`，否则计划触发会被租约闸门挡下。

### 10.4 未做 / 未验（如实记录）

* **只做了计划页的点击走查**，资料/用例/脚本等其它页面的交互没有逐页点；本机
  `browser_exec` 的 CDP 握手仍不可用（`WinError 1225`），改走 `playwright-core` +
  本机 Edge。页面截图没有经过人眼复核（视觉工具连续超时），布局靠 DOM 断言
  （导航高亮、计数、无溢出）代替。
* **方案 0413 的 host-core 持久化搬迁尚未发生**：新表/新列仍住在 `autotest-core`
  （`schema.rs` + `db::migrate_project`），0413 落地时按 §4.8 右列迁读侧。
* **设备租约没在真台架上验**：并发冲突只在真 HTTP 上验过（409 + 持有者可见）。
* `pnpm --filter @nubo/desktop typecheck` 未跑：本次没改 `apps/desktop`。
* `vue-tsc` / `vite build` / `cargo test` 都跑过；`pnpm --filter @nubo/docs build` 见交付报告。

---

## 11. 步骤接入（2026-12-15 追加，方案 0482）

需求原话：「整个测试流程开放性要大大增加，有些地方觉得不适合当前测试项时，能直接接入该步骤」。
落地两档：**手工接管** 与 **命令适配器**，都是项目级 opt-in，默认 `builtin`（无记录＝内置）。

### 11.1 三个可接管的步骤（服务端真干活的那些）

| 步骤 | 内置实现 | 接管后做什么 |
|---|---|---|
| `assert` 契约断言生成 | `workflow/assertion_gen.rs`（`routes_author.rs:157` 调用） | 返回自己的断言行 `{"assertions": [...]}` |
| `exec` 脚本执行 | `exec/python.rs` + `CHANNELS` 静态表 | 返回自己的判定 `{"status": "pass/fail/skip/unavailable", "message": "…"}` |
| `report` 执行后导出 | `workflow/listeners.rs` 的 `LISTENERS` | 拿到 `execution_id` 与 JUnit XML，做自己的导出 |

### 11.2 两种接入方式

* **`command`**：把该步骤输入写成 JSON 到子进程 **stdin**，从 **stdout** 读 JSON 结果；
  `target` 走平台 shell（`cmd /C` / `sh -c`），工作目录是项目目录，`timeout_s` 1–3600 硬限。
  非零退出 / 超时 / 输出不是 JSON → 失败并带上原因。
* **`manual`**：用户通过 API/UI 存手工结果（`PUT …/workflow/stages/{stage}/manual`），
  内置实现整步跳过。存的时候按步骤契约校验（`exec` 的 `status` 必须是四态之一；`assert` 的
  `assertions` 必须是非空字符串数组），打错字是保存时 400，不是跑完才发现判定错了。

**铁律**：适配器没给出合法判定 ⇒ `unavailable` + 原因，绝不判过、也不猜失败；记录半边不变
（同样的 `executions` / `execution_cases` / 六段事件 / 四栏计数，`executor=stage-adapter`、
`channel=adapter` 以便和内置通道区分）；`report` 适配器失败只是 listener warning，不改判定。

### 11.3 路由与表

* `GET /api/projects/:id/workflow/stages`（每步带 `contract` 说明输入输出）
* `PUT /api/projects/:id/workflow/stages/:stage/adapter`（`{kind: builtin|command|manual, target?, args?, timeout_s?}`）
* `PUT /api/projects/:id/workflow/stages/:stage/manual`（`{payload: {…}}`，`null` 清除）
* 表：`stage_adapters`、`stage_manual`（`schema.rs::STAGE_ADAPTER_SCHEMA`，`adapters::ensure_tables` 幂等建表）；
  住在项目自己的 `data.db`，随项目走。

### 11.4 文件与界面

* 新：`workflow/adapters.rs`（表、校验、`run_command`、三个 hook 助手）、`workflow/routes_adapters.rs`、
  `exec/adapter.rs`（适配器执行的记录半边）。
* 改：`exec/python.rs`（`exec` 钩子放在通道分派之前）、`workflow/listeners.rs`（`report` 钩子）、
  `workflow/routes_author.rs`（`assert` 钩子）、`workflow/routes.rs`、`workflow/mod.rs`、`exec/mod.rs`、`schema.rs`。
* UI：新页「步骤接入」`services/autotest/ui/src/views/Stages.vue`（三张卡片：接入方式下拉、命令、超时、
  手工结果 JSON），导航在「流程」组；路由 `stages`。

### 11.5 实测读数

* `cargo test -p autotest-core --locked`：**308 passed / 0 failed / 2 ignored**
  （新增：`workflow::adapters` 5 条单测 + `flow_tests` 2 条路由级用例）。
* 路由级用例：`a_manual_exec_adapter_decides_the_verdict`（手工接管 → 空结果 `unavailable` →
  存脚本级 `fail` 判定 → 执行行落 `失败 / 第 2 步溢出 / executor=stage-adapter` → 切回 `builtin`
  命令通道再跑 `pass`）；`a_command_exec_adapter_reads_the_script_and_answers_with_json`
  （真起 python 适配器，回报 `适配器看到脚本 cmd_case.txt`；输出垃圾时 `unavailable` 而非 pass）。
* UI 走查：`node scripts/autotest-ui-check.mjs` → **UI CHECK OK（18 项）**：计划页 15 项 + 步骤接入 3 项
  （3 张卡片、UI 切 `exec` 为手工结果并保存、再存手工判定，API 复核 `kind=manual` 且 `manual.status=pass`）。
* `vue-tsc -b` rc=0、`vite build` rc=0；`cargo build -p autotest-core --locked` 成功。
* 仍使用词：`build:pipeline` 未跑（构建锁仍被另一会话持有）；已安装的 exe 还没有这个页面。

---

## 12. 人工介入：提示词 / 用例 / 脚本（2026-12-15 追加，方案 0483）

需求原话：「生成用例的 prompt 可以人为修改；用例哪里不合适人为修改；生成脚本的依据可以人为介入修改；
就算脚本已经生成，人为也可主动修改脚本逻辑而不是修改代码」。落成三条规则，都是「存下来的人工修改
盖过生成时的快照，后续步骤按修改后的内容走」。

### 12.1 提示词（每项目一份）

* 表 `prompt_overrides(stage, body, updated_at)`（项目库，`schema.rs::PROMPT_OVERRIDE_SCHEMA`）。
* 路由：`GET …/workflow/prompts`（每阶段生效 marker + `source: builtin|local`）、
  `GET …/workflow/prompts/:stage`（当前正文 + `builtin_ref`）、
  `PUT …/workflow/prompts/:stage`（`{body}` 存；`{body: null}` 恢复内置）。
* 改过的阶段 ref 变成 `<内置>+local`（digest 按改后的正文算），输出里的 `prompt.ref` 一眼能看出是按
  人工规则跑的；`prompts::marker_for` 在 override 时把 `source: "local"` **和正文**一起放进 marker，
  否则 agent 拿到的还是磁盘上那份内置规则。
* 脚本生成依据：`script-author` 除了原有 author_context，还追加项目自改规则
  （`AuthorPrompt::with_local_rules`，payload 记 `local_rules_chars`）。
* 页面：`Stages.vue` 加「阶段提示词」区（查看/编辑 → 保存本项目规则 / 恢复内置）。

### 12.2 用例（人工改的字段要落库并传下去）

* `PUT /api/projects/:id/cases/:case_id` 现在真的持久化 `precondition / steps / expected / case_type /
  review_status`（此前只写 title/module/type/priority/status/tags/favorite，steps/expected 被静默丢弃）；
  没传的键用 `COALESCE` 保留原值（列表页只改状态不会把步骤清空）；每次写把
  `test_cases.version` +1（新列 `CASE_EXTRA_COLUMNS`），并写 `case_versions(author='人工', changes='人工修改')`。
* `workflow::cases::overlay_saved_edits`：`script_author` 在拼 author_context / 生成断言 / 出脚本之前，
  把 `test_cases` 里人工改过的行盖到设计快照上（标题/前置/步骤/预期/类型）；表里没有的字段
  （function_point、契约关联）保持设计值。
* 页面：`Cases.vue` 行操作加「编辑」对话框（名称/类型/优先级/前置/步骤/预期）。

### 12.3 脚本（改逻辑不改代码）

* 沿用既有路径：`PUT /scripts/:id/content`（脚本页 `ScriptEditor.vue` 自动保存），
  `script-author` 默认 `overwrite=false` 时不覆盖已手填断言的脚本。
* 这次补上证据：路由级用例把命令脚本改成 `exit 7`，下一次执行按新文本判 `失败`，`execution_cases`
  的失败原因带退出码 7。

### 12.4 实测读数

* `cargo test -p autotest-core --locked`：**311 passed / 0 failed / 2 ignored**
  （新增 `flow_tests`：`a_local_prompt_override_is_what_the_stage_records`、
  `an_edited_case_is_stored_and_overlaid_onto_the_design_snapshot`、
  `an_edited_script_is_what_actually_runs`）。
* `node scripts/autotest-ui-check.mjs`：**UI CHECK OK（20 项）**，含从真实页面把 `case-design`
  切成项目自改（API 复核 `source=local`、正文一致），再点「恢复内置」复核 `source=builtin`。
* `vue-tsc -b` rc=0、`vite build` rc=0、`cargo build -p autotest-core --locked` 成功、
  `cargo fmt --check` rc=0、clippy 0 error。
* 仍未跑 `build:pipeline`（版本号/构建锁由产物构建流程管理），已安装 exe 尚未带这些页面与路由。

---

## 13. 单条执行也占用台架（2026-12-15 追加）

P5 只给计划触发按 `resource_requirements` 占了台架；「单条脚本执行 / 跑整个用例 / 流水线批量执行」
不占，手动跑能抢别人正占着的台架。这一步把闸门挪到所有执行都过的那个入口上。

### 13.1 做法

* `scripts.resources`（新列 `SCRIPT_EXTRA_COLUMNS`：`ALTER TABLE scripts ADD COLUMN resources TEXT DEFAULT '[]'`）
  存脚本需要的台架名；`PUT /api/projects/:id/scripts/:script_id/resources {resources: [...]}` 保存，
  名字必须已在 `/workflow/resources` 注册且启用（否则 400，`资源不存在或已停用`）。
* 闸门在 `exec::execute_script` 入口（不是每个路由各写一遍）：`resources::script_resources` 读声明 →
  `resources::acquire_for_run` 逐个占 → 被占返 409 `WAITING_RESOURCE` 且**还没有执行行** →
  跑完 `resources::release_for_run` 归还；占不到时把本次已占的部分先还掉。
* **重入**：计划 fire 的租约（`holder="plan_fire"`）登记在 `AppState.held_resources`
  （key=`<project_id>:<resource>` → `(lease_id, holder)`）；它派发的脚本继承这份租约，不二次占用、不自冲突；
  只有 `plan_fire` 才走这个跳过，两个并发的单条执行仍会在租约表里真冲突。
* 页面：脚本编辑器工具栏加「台架(逗号分隔) + 保存台架」。

### 13.2 实测

* `cargo test -p autotest-core --locked`：**313 passed / 0 failed / 2 ignored**
  （新增 `a_single_run_takes_the_benches_its_script_declares`：未知台架 400、别人占着 409 且无执行行、
  释放后跑通并归还租约；`a_plan_fire_does_not_conflict_with_the_bench_its_script_declares`：计划与脚本
  声明同台架时 fire 正常 pass 且租约归还）。
* `node scripts/autotest-ui-check.mjs`：UI CHECK OK（20 项）；`vue-tsc -b` / `vite build` rc=0。
* 未做：脚本编辑器的「保存台架」按钮没进自动走查（页面挂 Monaco+LSP，headless 下未点）；接口层已覆盖。

---

## 14. http / mcp 步骤适配器 + UI 走查补全（2026-12-15 追加）

### 14.1 适配器多两种接法（方案 0482 修订）

* `kind = "http"`：`target` 是 `http://` 地址；步骤输入 POST 成 JSON，2xx 的响应体就是步骤结果。
  客户端是 `TcpStream` 上手写的最小 HTTP/1.1（不引新依赖、不带 TLS）：`https://` 在保存时就被拒
  （要接 https 服务用 `command` 适配器转发）。
* `kind = "mcp"`：`target` 是 MCP 服务地址（`http://…`），`args[0]` 是工具名；先尽力发一次
  `initialize` 并转发 `Mcp-Session-Id`，再 `tools/call`（`arguments` 就是步骤输入）；结果取
  `result.structuredContent`，没有就把 `content[].text` 当 JSON 解析，再不行取 `result` 本身。
* `adapters::run_adapter` 统一分发 command / http / mcp；`assert` 与 `report` 三种接法都收，
  `exec` 的判定按原信封落库（适配器没给合法判定仍为 `unavailable`）。
* 界面：「步骤接入」页的接法下拉多了「HTTP 服务」「MCP 工具」，选 MCP 时多一个「MCP 工具名（args[0]）」输入。
* 实测：`flow_tests::http_and_mcp_adapters_can_take_a_step_over` 在测试里起了一台本地 axum 当适配器端点，
  http 适配器看到 `cmd_case.txt` 判 pass，mcp 适配器调用 `judge` 工具被 `structuredContent` 判 fail；
  https / 缺工具名都在保存时 400。

### 14.2 UI 走查补全（45 项，含全站 14 页与打包产物复跑）

`scripts/autotest-ui-check.mjs` 新增两项真点击：

* `case_edited_from_ui`：用例页点「编辑」→ 改前置/步骤/预期 → 保存 → API 回读 `steps`/`expected` 是改后的值。
* `script_bench_saved_from_ui`：脚本编辑器页填「台架(逗号分隔)」→ 点「保存台架」→ 轮询 `/scripts` 直到
  `resources` 含 `bench_a`（编辑器状态行与 LSP 启动文案抢同一个位置，所以证据从 API 回读而不是断言那行字）。

走查还把 HTTP / MCP 两种接法**从页面真点了一遍**（`stage_http_adapter_saved_from_ui`、
`http_adapter_judged_from_plans_page`、`stage_mcp_adapter_saved_from_ui`、`stage_mcp_badge_in_ui`、
`mcp_adapter_judged_from_plans_page`）：走查脚本里起一台本地 node HTTP 服务当适配器端点，在「步骤接入」页
选「HTTP 服务」填地址保存 → 到「测试计划」页新建计划并点「立即执行」→ 页面显示 `1 个执行（pass）` 且适配器端点
收到 `/exec` 带着 `cmd_case.txt` 的输入；再把 exec 改成「MCP 工具」填工具名 `judge` 保存 → 卡片徽标显示
「MCP 工具」→ 新建计划点「立即执行」→ 页面显示 `1 个执行（fail）`，端点收到 `tools/call` 的 `judge`。
（计划触发按分钟幂等，所以这两次执行各用一张新计划；直接复用「夜间回归」会被判为同分钟重复触发。）

全站走查：按侧栏把 14 个页面逐个打开（流水线 / 步骤接入 / 测试计划 / 运行记录 / 待审批 / 用例 / 脚本 / 执行 /
报告 / 缺陷 / 项目资料 / 知识库 / 被测件契约 / 设置），每页要求：无 4xx/5xx 的 `/api/` 请求、无 `pageerror`/console error、
无横向溢出、侧栏该项存在且是当前项标记、页面有正文；再从「执行」列表点一行进执行详情（URL 进到 `/executions/<id>` 且
详情有内容），从「脚本」列表点「编辑」进编辑器并等到工具栏出现。14 页全部干净。

**打包产物复跑**：同一支走查可用环境变量指向产物树，不复制、不改产物——
`AUTOTEST_UI_CHECK_BIN=C:/Pi/build/desktop-release/win-unpacked/resources/autotest/pi-autotest.exe AUTOTEST_UI_CHECK_KEEP_UI=1
AUTOTEST_UI_CHECK_OUT=<scratch>/autotest-ui-packaged AUTOTEST_UI_CHECK_PORT=4282 node scripts/autotest-ui-check.mjs`
对 0.22.75 的 `win-unpacked` 跑出 **UI CHECK OK（44 项）**：打包内的 `pi-autotest.exe` + `resources/autotest/ui/dist` 上
HTTP/MCP 适配器、用例编辑、脚本台架、全站 14 页都真点过。

顺带修掉两个真问题（都是这次走查逼出来的）：

1. `GET /scripts` 的 SELECT 没带 `resources` 列 → 脚本编辑器的「台架」框永远是空的（保存后重开看不到）。
   现在 `list()` 先补列再查 `resources`。
2. `POST /cases` 只认 `name`、不认 `title`（而 `PUT` 两个都认）→ 用 `title` 建的用例落到库里标题是空串。
   `create()` 现在 `name` 为空时回落到 `title`。

实测：`cargo test -p autotest-core --locked` = **315 passed / 0 failed / 2 ignored**；
`node scripts/autotest-ui-check.mjs` = **UI CHECK OK（45 项）**；vue-tsc / vite build rc=0；fmt / clippy 干净。

### 14.3 assert / report 两种接法的路由级与界面验证（2026-12-15 追加）

之前 HTTP/MCP 只对 `exec` 真跑过；`assert`（断言生成）与 `report`（执行后导出）两个钩子只有单测。
现在补齐：

* `flow_tests::assert_and_report_adapters_can_take_their_steps_over`（`#[tokio::test(flavor = "multi_thread")]`）：
  起本地 axum 当适配器端点 → PUT 一份只含 `fp_voltage` 的 DUT 契约 → `assert` 适配器设为 `http` →
  `POST /workflow/script-author`（`check_vacuity:false`）→ 端点收到一次 `{"stage":"assert","function_point":"fp_voltage",…}`，
  落盘的 pytest 脚本里断言行是**适配器返回的那句**（`http 适配器的断言`）而不是内置生成器那行；
  随后 `report` 适配器设为 `http`、`exit 0` 的命令用例跑完一次计划触发 → 端点收到一次
  `{"stage":"report","execution_id":…,"junit_xml":"<testsuite tests=…>"}`。
* 界面：走查在「步骤接入」页把 `assert` 卡片从「HTTP 服务」保存再切回内置，回读 `kind=builtin`
  （`stage_assert_card_switched_and_restored`），走查共 **45 项**。
* 已知边界（不是缺陷，记录取舍）：`assertion_override` 在 `script_author` 的 async handler 里直接做阻塞出站调用，
  在多线程运行时没问题（默认运行时就是多线程），但写测试要 `multi_thread` flavor 否则测试自带的桩服务会被同一线程饿死；
  `exec` 的适配器调用走的是 spawn_blocking 那条路，所以原测试用默认 flavor 也能过。

## 15. 已验证定位器库（2026-12-16 追加）

微信文章「AI 现场探索 + 自动修复」里有一条对 Web/HMI UI 通道真有用的能力：真浏览器探索成功后，把当时验证过的语义定位器沉淀下来，供生成/修复方复用。autotest 主航道是 ECU/HMI 契约驱动 pytest，不照搬其 AI 探索/队列架构；只在 agent-browser 通道补这一块，且以平台铁律「无真实依据不生成」为准——失败的步骤绝不入库。

### 15.1 做法与契约

* 表 `kb_locators`（项目自己的 `data.db`，`recipe_locators::ensure` 幂等建表；宿主主库 spec 见 §4.2 的指针）：
  唯一键 `(project_id, page_key, intent, action)` → `ref_value`、`hits`（重复成功累加）、`verified_at`。
  `page_key` 是去掉 query/fragment、trim、统一 host 大小的页面指纹——URL 里 `token=…` 变化不会分裂同一个页面。
* 沉淀只发生在 agent-browser 真执行且 CLI `returncode == 0` 时：`snapshot` 成功后尽力解析其输出的
  `ref → accessible name`（`parse_snapshot_names`，纯函数、不绑死 CLI 结构）；随后成功的 `click`/`fill`
  以 step 的可选 `intent` 字段优先、快照语义名兜底，写入一条已验证定位器。**没有语义名、`ref` 为空、
  或步骤失败 ⇒ 不写**（宁可漏记，不把易变的 `@eN` 当语义名）。失败执行的既有 `kb_locators` 行不被改动。
* 执行入口 `execute_agent_browser` 在 `PROJECT_SCHEMA` 后显式调用 `recipe_locators::ensure`，修掉"没打开过知识库页的项目跑 agent-browser 会 `no such table`"这个既有缺陷。
  定位器写失败只作为 step detail 的 `locator_note` 记录，不把通过的 UI 步改成失败。
* 读侧 `GET /api/projects/:id/recipe/locators`：带 `intent` + `action` 返回单条 `data.verified`（脚本作者/修复流程据此复用已验证 ref），
  否则返回项目全量列表（可按 `target` 收窄）；纯函数 `locators_payload` 供路由与测试共享。
* 界面：知识库页（`Knowledge.vue`）加「已验证定位器」表，展示控件/动作/ref/命中次数/页面指纹/最近验证时间。

### 15.2 实测读数

* `cargo test -p autotest-core --locked` = **328 passed / 0 failed / 2 ignored**（38.53s，最终提交前复跑）。
* 端到端闭环（stub CLI，非真浏览器）：`agent_browser_success_persists_verified_locators` 证明
  snapshot 语义名 → click 沉淀、`fill` 显式 `intent` 覆盖快照名、命中次数计数；
  `agent_browser_failed_step_does_not_persist_a_locator` 证明 CLI 非零退出时一行不写。
* 读侧契约（`locator_payload_lists_and_reuses_verified_refs`）：列表形状、带 `?token=fresh` 的复用查询命中同一 ref、
  未见过的控件返回 `verified: null`（不臆造）。
* UI：`vue-tsc -b` + `vite build` rc=0，产物 `Knowledge-Cc-eIf75.js` 含新区块文案。

### 15.3 边界与未做（如实记录）

* "复用"是提供读取 API，不是平台自动改写脚本——autotest 不生成 agent-browser 脚本（脚本由外部/人工编写，
  `script-author` 默认产 python），定位器库的消费方是读 `GET /recipe/locators` 的脚本作者/修复流程；
  本轮不造第二条 AI 探索链路。
* 验证用固定输出的 stub CLI，未打真浏览器；真浏览器 smoke 不在本轮范围。
* 文章另三项（失败回浏览器重探索、长驻会话、登录态加密共享）本轮未做，只开工用户点名的 #2。

## 16. 重试账本可见（2026-12-21 追加）

A5 落地时 `workflow::retry` 已经把「第几次尝试」写进 `execution_cases.attempt`，JUnit 导出也
带 `attempt="3"`，但**界面读不到**：执行列表与详情把重试出来的兄弟执行显示成一模一样的重复行，
计划页的 flaky 名单说「这条偶尔坏」，却没有地方能看出它是第几次才过的。

* 读侧唯一实现：`crates/autotest-db/src/attempts.rs`（`attempts_by_execution` / `attach`）——
  取 `MAX(attempt) GROUP BY execution_id`，把 `attempt` 附到每一行（默认 1）；库里**没有**
  `attempt` 列（从没重试过的项目）时返回空表而不是报错。引擎 `GET …/executions`、`GET
  …/executions/{id}`（`exec::execution_with_events`）与 host 读 `autotest.executions.list` /
  `autotest.executions.get` 都调它，两条读路径形状一致。
* 界面：执行列表在「执行号」后加 `第 N 次` 小牌（只在 `attempt > 1` 时出现，`title` 说明是
  失败自动重试记录的次数）；执行详情头部加 `第 N 次尝试`。没有重试过的行不长出任何新字。
* 覆盖：`autotest-db` 单测 2 条（没列 / 多用例取最大）、`host-core` 单测 1 条（桌面读路径）、
  engine flow 测试 1 条（`POST /scripts/:id/run?max_attempts=2` → 列表 `attempt` 为 1/2、详情为 2）、
  走查 `execution_attempt_visible`（列表出现「第 2 次」、详情出现「第 2 次尝试」）。
* 走查踩坑：前面的步骤接入检查会把 `exec` 适配器指到不可达的 MCP 目标，重试循环拿到「无法执行」
  第一个 attempt 就停（`unavailable` 不重试），所以这条断言先把适配器拨回 `builtin` 再跑。

### 16.1 重试预算下到「运行一条用例」（2026-12-22 追加）

重试此前只挂在**计划触发**（`plan.max_attempts`）与脚本跳转接口上，用例页的「运行」只跑一次：
一条偶发失败的命令用例在界面上只能手动连点，且各入口自己算「要不要重试」，迟早会分叉。

* 规则唯一：`autotest_db::attempts::should_retry(status, attempt, budget)` 与
  `stamp(conn, execution_id, attempt)`、上限 `MAX_ATTEMPTS_CEILING = 5`。引擎 `workflow::retry`
  与 host `autotest::executor::run_case` 都调它 —— 只重试 `fail`/`error`；`pass` 是答案，
  `skip`/`unavailable` 重跑 N 次还是同一句话（宿主起不来时白等三遍）。
* 通道：引擎 `POST /cases/:id/run?max_attempts=N`（响应加 `max_attempts`，每条 run 带
  `attempt`/`attempts_used`/`flaky_within_run`）；host RPC `autotest.cases.run` 收 `maxAttempts`
  （默认 1 = 原样只跑一次，老调用方不受影响）。两条入口进的仍是同一个 `run_case`。
* 界面：用例页工具栏「失败重试」下拉（1/2/3，存 `autotest:case-retry-attempts`，夹 1..3）；
  运行提示在真重试过时补一句「（第 2 次尝试才出结果）」；执行页重跑与详情「重跑此用例」
  复用同一偏好，避免「运行」与「重跑」预算读心不一。
* 覆盖：`autotest-db` 4 条、engine flow 1 条（`a_case_run_can_budget_retries_and_reports_the_attempt`：
  预算 2 → 两次执行 1/2，不传 → 单次无 `attempt`）、host 1 条（通过脚本不重跑）、
  `autotest-workbench-retry-budget.test.mjs` 4 条、走查 `cases_retry_budget_applies`。

## 17. 失败归因（2026-12-22 追加）

重试账本与 flaky 名单回答的是「这条用例稳不稳」；它们回答不了「这次失败是谁的问题」。
§2.5 抄 ReportPortal 的失败归因时只写了词汇，没有落库 —— 一次失败只留下「红了」，
「这是产品缺陷、脚本写错、台架掉线，还是本来就该失败」只在对话里说了一遍就没了。

* 表 `execution_verdicts`（`autotest-db::verdicts`，`schema.rs::VERDICT_SCHEMA`）：
  `UNIQUE(execution_id)`，一条执行一条结论（本引擎一次执行就是一条用例的一次脚本运行，
  所以不需要按 case 再拆一层）；`case_id` 一并存下，留给以后按用例汇总。
  `SCHEMA_VERSION` 2 → 3（v3 步只加表）；路由另调 `verdicts::ensure`，老库不等迁移也能写。
* 词汇表 `KINDS = ["product_bug", "automation_bug", "environment", "not_a_defect"]`
  （产品缺陷 / 自动化缺陷 / 环境问题 / 非缺陷）只在这个模块写一份；中文在界面
  `lib/status.ts` 的 `FAILURE_VERDICT`，两者由 `autotest-workbench-verdict.test.mjs` 逐项对齐。
  「未归因」不是第五个取值，而是没有行 —— 默认状态不需要写库。
* 写：`PUT /api/projects/:id/executions/:eid/verdict`（`kind` 不在词表内 400、备注 > 500 字 400、
  执行不存在 404、`kind: ""` 撤销）。读：`verdicts::attach` 挂在引擎列表 / 详情与 host
  `autotest.executions.list` / `.get` 上，桌面壳与引擎自托管页拿到同一个 `verdict` 对象（无结论 `null`）。
* 写的边界：仍是引擎路由，和取消执行 / 计划触发同一阶段；搬到 host 写通道属于
  方案 0413 step D 的后续批次，本轮不动 Electron main 的写 keep-list。
* 界面：执行详情「失败归因」卡片（四个单选 + 备注 + 保存/撤销，头部徽标）、执行列表「归因」列 +
  「未归因 N」按钮与「归因」筛选（`?verdict=`）、概览「· 未归因 N」直达该筛选。
* 未做（如实记录）：「归因 → 缺陷单」的关联（`bugs` 表仍在），以及把归因回写到通过率 / flaky
  统计里（例如把「环境问题」从 flaky 里摘出去）—— 那两条都要先定口径，本轮只把结论落下来并让它可见。

### 17.1 归因回写：分布与 flaky 名单（2026-12-22 追加）

判决定下来之后必须有人读它，否则只是多了一张表。

* **flaky 名单带归因**：`workflow::flaky::verdicts` 的每条 `runs[]` 多一个 `failure_verdict`
  （该次执行的 `execution_verdicts.kind`，没归因是 `null`），每条用例多一个
  `last_failure_verdict` —— 取**最近一次失败**的归因，最后一次失败没归因就是 `null`，
  不拿更早那次失败的决定来充数。读 `autotest_db::verdicts::by_execution`，没有归因表
  的库整份为空，名单照常渲染。
* **概览的失败分布**：`lib/verdictRules.ts::verdictBreakdown(rows)` 只数失败状态
  （`失败 / 无法执行 / 异常`）的行，给出总数、各档条数、未归因数；概览的「失败归因」条
  每档都是链接，点进 `executions?verdict=<kind|unattributed>`。原来挂在通过率格子里的
  「未归因」链接收进这一条。
* 界面接线：计划页 flaky 卡片的「最近失败 #N →」后面显示归因徽标（中文取 `FAILURE_VERDICT`，
  未归因不显示），`lib/flakyEvidence.ts` 增 `failureVerdictOf` / `lastFailureVerdict`
  并把这几个字段当可选出处理（旧响应没有字段）。
* 覆盖：`autotest-core` flaky 单测 9 条（新增一条覆盖「各自带归因 + 最后一次失败为准 +
  撤销回落 null」）；UI 单测 2 条（分布只数失败行；字段缺席给空串）；走查 2 条
  （`plans_flaky_card_shows_the_attribution`、`overview_breaks_failures_down_by_verdict`）。
* 仍没做：「归因 → 缺陷单」的关联，以及按归因改写 flaky 判定（例如把环境问题排除）。

### 17.2 按归因改写 flaky 判定（2026-12-22 追加）

上一轮把归因挂到了 flaky 卡片上，但判定没读它：一条「通过 → 失败（环境问题）」的用例照样
被判成 flaky，卡片上一句「环境问题」、一句「flaky」。这一轮让规则读结论。

* **两条免责词**：`workflow::flaky::DISMISSIVE_KINDS = ["environment", "not_a_defect"]` +
  `dismissed(kind)`。环境问题（台架）与非缺陷（预期写错）解释了一次红，但没说明用例本身
  稳不稳；`product_bug` / `automation_bug` 照算 —— 偶发的产品缺陷、偶发失灵的脚本正是这个
  名单要抓的。词表不另起一份：有单测钉着它必须是 `autotest_db::verdicts::KINDS` 的子集。
* **判定只读证据**：`verdicts()` 的窗口由「通过 + 未被免责的失败」组成；被免责的红仍留在
  `runs[]` 里（读者照样看得见那次红与它的归因），只是不进窗口。未归因的红照算 —— 撤销
  归因不等于免责。
* **响应**：每条多 `dismissed_failures`（窗口里有几次红被免责、却仍列在卡片上）；
  `rules.dismissive_kinds` 随响应走，页面用后端词表写规则句，不再抄一份 id。
* **界面**：计划页规则句补「归因为「环境问题」「非缺陷」的失败不计入（仍在下面的证据里
  列出）」（标签取 `FAILURE_VERDICT`）；卡片头在归因徽标后补「其中 N 次已归因，未计入」。
* 覆盖：`autotest-core` flaky 模块单测 11 条（+3）、引擎 flow +1
  （`a_bench_attributed_failure_takes_the_case_off_the_flaky_list`）、UI 单测 +1、走查 +2
  （`plans_flaky_rule_excuses_the_bench`、`plans_flaky_card_counts_the_dismissed_failures`）。
* 仍没做：「归因 → 缺陷单」的关联（`bugs` 表仍在，另一条线在做）。
