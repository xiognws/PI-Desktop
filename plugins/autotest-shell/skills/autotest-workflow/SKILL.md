---
name: autotest-workflow
description: Use when the user asks for a test run on the Autotest workbench — 在 Autotest 工作台上跑一条测试流水线（PRD 解析 → 用例 → 评审 → 人工确认 → 脚本 → 执行 → 日志分析 → 报告）。当用户要求“根据这份 PRD 出用例/出测试计划/跑一轮测试/分析这批失败用例”时使用。
metadata:
  author: PI Desktop team
  tags: [autotest, workflow, testing]
---

# Autotest Workflow

## Purpose

在 Autotest 工作台上以 Agent 侧编排方式跑通一条测试流水线：PRD 解析 → 用例 → 评审 → 人工确认 → 脚本 → 执行 → 日志分析 → 报告。

编排在 Agent 侧完成，没有外部状态机。工具只做确定性动作并落库；顺序、分支、
什么时候停下来问人，由你按下面的规则决定。

## 固定提示词（不得自创格式）

每个阶段的产出规则固定在 `services/autotest/prompts/`，用 `id@version` 标识：

| 阶段 | 文件 | 当前引用 |
| --- | --- | --- |
| 需求解析 | `prompts/prd-parse.md` | `autotest.prd-parse@1.0.0` |
| 用例设计 | `prompts/case-design.md` | `autotest.case-design@1.0.0` |
| 用例评审 | `prompts/case-review.md` | `autotest.case-review@1.0.0` |
| 脚本生成 | `prompts/script-author.md` | `autotest.script-author@1.1.0` |
| 日志分析 | `prompts/log-analyze.md` | `autotest.log-analyze@1.0.0` |
| 测试报告 | `prompts/report.md` | `autotest.report@1.0.0` |

规则：

1. 进入某个阶段前先读对应文件，按它的"硬性规则 / 输出契约"产出，不要凭习惯写格式。
2. 每次调用的返回里都带 `data.prompt.ref` —— 把它当作这一批产物按哪一版规则生成的凭证。
3. 用例设计返回还带 `data.consistency`（不合格项 + `by_field` 计数）。`ok=false` 时先按
   明细修用例，不要直接进评审/脚本。
4. 要改规则就改 md 文件并**升 version**，不要只改代码或只在会话里口头约定。
5. 想确认线上生效版本：`GET /api/projects/{project_id}/workflow/prompts`。

## 入口条件

先确认三件事，缺一件就停下来问用户，不要自行假设：

1. 项目 id（`autotest_run_status` 不带 run_id 可查最近记录，但新任务需要明确项目）
2. 需求来源：PRD 文本，或项目 `specs/` 下已上传的文件名（用 `requirement_ref`）
3. 本轮范围：只出用例，还是跑到脚本/执行/报告

## Prerequisites

- 桌面端 Autotest 后端服务已启动（工具报连接失败即表示未启动，先让用户确认服务状态）。
- 桌面端已完成 Autotest 相关配置（后端地址 / API key 等由桌面端托管，工具调用不需要你传 key；缺配置时让用户去设置页补齐）。
- 明确的项目 id 与需求来源（见「入口条件」）；跑到脚本/执行时，框架仓库已在设置页「下载/更新代码库」。
- 本 skill 只编排 Agent 侧流程，不依赖外部状态机；所有产出由后端工具落库。

## Instructions

| 步骤 | 工具 | 产出 | 停止条件 |
| --- | --- | --- | --- |
| 0 | `autotest_knowledge_search` | 同类需求的历史经验（文档切分 + 上一轮归档报告） | 无命中就跳过，不要同一个词反复重试 |
| 1 | `autotest_prd_parse` | `run_id` + 功能点摘要 | 功能点为 0 → 停，让用户补文档章节 |
| 2 | `autotest_case_design` | 用例数与类型分布 | — |
| 3 | `autotest_request_confirmation` | 待确认项 | **必须停**：用例是人的资产，未经确认不得生成脚本 |
| 4 | `autotest_case_review` | verdict + 不可测/重复明细 | `needs_fix` → 修完用例再回到 3 |
| 5 | `autotest_script_author` | 脚本句柄 + 类型分布；引擎给出配方书时，结果**开头**是本轮的任务说明、被测件契约、已验证范例与规则页 | 脚本为 0 → 停，先确认用例是否为空 |
| 6 | `autotest_run` | `状态 queued` + 脚本数 | 投递完**不要等**，立刻进 7 |
| 7 | `autotest_run_status` | 执行统计 + 失败清单 | 没有 `autotest_run_result` → 等 30 秒再查一次 |
| 8 | `autotest_log_analyze` | 错误类型 + 可疑栈帧 + 建议 | 只在有失败时调；无失败直接进 9 |
| 9 | `autotest_report` | `report_id` + 路径 + 通过率 + `bug_ids` | — |

执行是后台线程：`autotest_run` 返回 `queued` 后，用 `autotest_run_status` 轮询，
看到 `autotest_run_result` 这一步出现即完成。失败时把 `execution_id` 传给
`autotest_log_analyze`，不要自己读日志文件。

缺陷单由后端确定性生成：`autotest_report` 会把每个失败用例映射成一条 `bug-xxxx`，
同一用例跨 run 反复失败会归并到同一张单（按脚本名 + 用例名做签名，`occurrences`
累加），同一 run 重复出报告不会重复计数。报告里多一节「缺陷清单」，带出现次数。
你不要自己编 bug id，也不要把 `bug_ids` 之外的内容补写成缺陷描述。

修复上限：同一批用例最多修两轮（改脚本 → 重跑 → 再看）。两轮后仍失败，出报告
并把失败归因留给用户，不要无限重试。

## Timing

各步预期耗时与超时/重试策略（经验值，以后端实际返回为准）：

- 步骤 0–5（知识库检索、PRD 解析、用例设计/评审、脚本生成）：单次调用通常
  数秒到一分钟量级；PRD 很大时 `autotest_prd_parse` / `autotest_case_design`
  可能到几分钟。
- 步骤 6 `autotest_run`：投递很快返回 `queued`，执行在后台线程跑；脚本数量多时
  完成时间不可预估。
- 步骤 7 轮询：`autotest_run_status` 未出现 `autotest_run_result` 时，等 30 秒
  再查一次；连续 10 次（约 5 分钟）仍无 `autotest_run_result` 且状态不是
  `running`，向用户报告疑似执行卡死，不要继续无限轮询。
- 重试策略：409（顺序错误）不重试，回到正确步骤；404（`run_id` 错误）不重试，
  重新确认 id；连接失败只提示用户检查后端，最多重发一次，仍失败就停。
- 卡点等待不算超时：`WAITING_HUMAN` 可等待任意时长，由用户审批消息唤醒。

## 先查历史

`autotest_knowledge_search` 只读项目知识库（导入文档的切分条目 + 历史运行归档的报告）：

- 出用例前查一次：模块名、错误码、故障现象都值得查（`DTC`、`0x22`、`UDS` 这类命中率最高）。
- 命中只给标题 + 120 字摘要 + `source_ref`，全文在库里。引用时用 `source_ref` 指出出处，
  不要凭印象补写没读到的内容。
- 两个字的检索词（如“诊断”）走模糊匹配，结果宽但排序不可靠；优先用型号/错误码这类 ≥3 字符的词。
- 检索是辅助不是阻塞：没命中就按 PRD 正常往下走，检索记录不要贴进回复。

## 人工卡点规则

- 卡点只有一种真源：`workflow_decisions` 行。调 `autotest_request_confirmation`
  之后本轮就结束，返回 `WAITING_HUMAN` 是正常结束，不是失败。
- 用户审批后会在新消息里带上 `run_id`。收到后先 `autotest_run_status` 确认该
  decision 已 `decided`，再继续；`answer` 是 `reject` 时不要继续，先问改什么。
- 不要用对话里的“我觉得可以了”替代审批行。没有 decision 记录就没有确认。

## 框架仓库合并

设置页的「下载/更新代码库」与「提交并推送」是用户操作，不由你代点。生成的脚本在
`target/<项目显示名>/`；`autotest-data/` 是运行数据，永远不要写合并结果进去。

当推送因远端分叉返回 `MERGE_REQUIRED` 时：

1. 调 `autotest_repo_merge_prepare`（只读）取回每个冲突文件的 base/local/remote。
2. 你自己给出每个文件的**完整合并内容**，先在回复里展示路径与关键差异；不要把
   三方全文贴进回复，完整内容留在工具 details 里。
3. 必须等用户明确回复「确认合并并推送」。没有这句就不调 `autotest_repo_merge_apply`。
4. 用户确认后，才用合并后的 `files` 调 `autotest_repo_merge_apply`，同时传
   `confirm=true` 和 `confirmationText="确认合并并推送"`。后端会写文件、提交并推送。
5. 绝不 force push，也绝不把 `autotest-data/` 里的数据库、报告、截图写进合并结果。

`REPO_MISSING` 表示用户还没下载框架仓库：停下并让用户在设置页点「下载/更新代码库」，
不要用旧 workspace 冒充仓库脚本。

## 上下文纪律

- 工具返回的是摘要 + 句柄；完整功能点和用例在数据库里。需要细节时用
  `autotest_run_status(run_id)`，不要要求工具一次吐出 200 条用例。
- 不要把整份 PRD 或全量用例贴进回复。引用功能点时用编号和名称。
- 每完成一步，用一句话汇报“跑了哪个工具、拿到什么、下一步是什么”。

## Troubleshooting

（原「常见错误」章节，按现象 → 原因 → 处理整理）

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `prd_parse` 报 400 | `text` 和 `requirement_ref` 都没给，或给的文本为空 | 补齐 PRD 文本或改用 `requirement_ref` 指向已上传文件后重试 |
| `case_design` 报 409 | 还没解析 PRD，缺少 `run_id` 上下文 | 回到步骤 1 先 `autotest_prd_parse`，不重试当前调用 |
| 404 `运行不存在` | `run_id` 属于别的项目或已被清理 | 用 `autotest_run_status` 重新确认，不要编造 run_id |
| 连接失败（`autotest ... 失败`） | 后端没起来 | 让用户确认桌面端 Autotest 服务状态，不要改用别的数据源“凑”结果 |
| `autotest_run_status` 长时间不出现 `autotest_run_result` | 执行卡死或脚本数量大 | 按「Timing」的轮询上限（约 5 分钟无进展）向用户报告，不要无限轮询 |

## Limitations

- 后端未启动时所有工具都不可用：本 skill 只能提示用户启动服务，无法代替后端
  执行任何阶段，也不会用本地数据“凑”结果。
- 只覆盖 Autotest 工作台支持的被测项目类型（桌面端已下载框架仓库的项目）；
  不在 Autotest 项目列表里、或没有对应框架仓库的目标（如任意第三方服务）不
  支持，脚本生成会依赖 `target/<项目显示名>/` 下的框架代码。
- 同一时刻一个项目只跑一轮流水线：新一轮 `autotest_run` 前建议先确认上一轮
  已结束（`autotest_run_result` 已出）；未结束时并发投递行为未定义。
- 编排逻辑在 Agent 侧，没有持久化状态机：会话中断后需要靠 `run_id` +
  `autotest_run_status` 恢复现场，无法自动续跑。
- 修复上限是硬性的：同一批用例最多修两轮，之后必须出报告交给人，不能无限
  重试。
- 缺陷单只由后端生成（`bug-xxxx`），本 skill 不创建、不修改缺陷单内容。

## Examples

最小调用示例（PRD → 用例 → 执行），假设项目 id 为 `proj-01`，PRD 文本已拿到：

```text
# 1) 先查历史（可选但推荐）
autotest_knowledge_search(project_id="proj-01", query="DTC 0x22 诊断")

# 2) PRD 解析，拿到 run_id
autotest_prd_parse(project_id="proj-01", text="<PRD 文本>")
# => data.run_id = "run-2024-001"

# 3) 用例设计
autotest_case_design(run_id="run-2024-001")
# => 检查 data.consistency.ok；false 则先修用例

# 4) 人工卡点：发起确认后本轮结束，等用户审批
autotest_request_confirmation(run_id="run-2024-001")
# => WAITING_HUMAN；用户审批后新消息带 run_id

# 5) 审批通过后：确认 decision 已 decided，再评审
autotest_run_status(run_id="run-2024-001")
autotest_case_review(run_id="run-2024-001")

# 6) 脚本 + 执行（执行是后台的，投递完立即进轮询）
autotest_script_author(run_id="run-2024-001")
autotest_run(run_id="run-2024-001")
# => 状态 queued

# 7) 轮询直到出现 autotest_run_result（每 30 秒一次）
autotest_run_status(run_id="run-2024-001")

# 8) 有失败才分析日志，然后出报告
autotest_log_analyze(run_id="run-2024-001", execution_id="exec-77")
autotest_report(run_id="run-2024-001")
# => data.report_id + 通过率 + bug_ids
```

如果只出用例不执行，到步骤 4（或 5，视用户范围）即停，并向用户说明如何继续。
