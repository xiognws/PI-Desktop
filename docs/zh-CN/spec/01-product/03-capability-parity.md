# 03. 智能体能力对齐

> **翻译说明：** 本页是与 [英文源规格](/spec/01-product/03-capability-parity) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。


> 调研时点：2026-11-30。参照版本：Claude Code v2.1.332、Codex 0.174、
> Cursor、GitHub Copilot CLI、Gemini CLI、OpenCode、Amp、Factory Droid，
> 均为当日官方文档。

## 1. 本页是什么

- 一份带日期的差异账，不是路线图。一条能力只有在实现落地、或产品决定
  拒绝它之后，才会离开本页。
- 「我们的现状」一列由在本仓库检索得出。只有当实现能从用户入口到达时才算
  `present`；链路只有一部分（通常是内核有、后续层缺）算 `partial`；
  检索零命中也算 `missing`。
- 代价是改动面估算，不是排期承诺。
- 以实际行为为准：实现与本页矛盾时，实现优先，并在同一次改动里修正本页。

## 2. 我们的现状

| 层 | 本仓已确认 | 入口 |
| --- | --- | --- |
| 回合循环、Plan/Goal 模式、飞行中 steer、asktool 提问、压缩与 /compact、会话分叉、内核 checkpoint 快照 | 回合循环、Plan/Goal 模式、飞行中 steer、asktool 提问、压缩与 /compact、会话分叉、内核 checkpoint 快照 | `crates/agent-core/src/{turn,plan,ask,compaction,checkpoint}.rs` |
| 读写编辑、bash、grep/glob、联网搜索与抓取、LSP 符号、AST 搜索与改码、Office 读写、浏览器执行与预览、图片生成、任务与定时任务工具 | 读写编辑、bash、grep/glob、联网搜索与抓取、LSP 符号、AST 搜索与改码、Office 读写、浏览器执行与预览、图片生成、任务与定时任务工具 | `crates/agent-core/src/builtin_tools.rs` |
| 自适应压缩、记忆库与召回注入、技能库与回合后自动回顾、token 台账 | 自适应压缩、记忆库与召回注入、技能库与回合后自动回顾、token 台账 | `crates/host-core/src/{memory_entries,user_skills}.rs`, `packages/agent-runtime/src/memory-agent-tool.ts` |
| 权限模式、审批策略（含无人值守）、内核内部工具钩子链、只读模式 | 权限模式、审批策略（含无人值守）、内核内部工具钩子链、只读模式 | `crates/agent-core/src/{approval,hooks}.rs` |
| 插件运行时与市场、插件贡献的 agent 命令、技能、MCP 工具与资源列举 | 插件运行时与市场、插件贡献的 agent 命令、技能、MCP 工具与资源列举 | `apps/desktop/electron/main/{plugin-runtime,mcp-control}.ts` |
| 同会话并发工人、经 SessionTask 的跨会话工人、RACP 远程宿主、后台任务、通知收件箱 | 同会话并发工人、经 SessionTask 的跨会话工人、RACP 远程宿主、后台任务、通知收件箱 | `packages/agent-runtime/src/subagent.ts`, `apps/desktop/resources/plugins/pi.session-orchestrator`, `packages/racp` |
| 内联 GenUI 可视化、逐 hunk 变更评审与回滚、用量面板、九种语言 | 内联 GenUI 可视化、逐 hunk 变更评审与回滚、用量面板、九种语言 | `crates/host-core/src/visualizations.rs`, `apps/desktop/src/components/ReviewChangeCard.tsx` |
| 主副模型智能路由、按会话绑定模型、思考档位、provider 模板 | 主副模型智能路由、按会话绑定模型、思考档位、provider 模板 | `packages/shared/src/smart-mode.ts`, `crates/agent-core/src/sidecar.rs` |

## 3. 对照矩阵

| 维度 | 行业基线 | 我们 |
| --- | --- | --- |
| Plan 模式、持久 Goal、飞行中 steer、自动压缩、checkpoint 回滚、分叉、会话内定时 | Plan 模式、持久 Goal、飞行中 steer、自动压缩、checkpoint 回滚、分叉、会话内定时 | 对齐（回滚入口见 G1） |
| shell、精确编辑、检索、LSP、联网、提问卡、任务清单、后台监视 | shell、精确编辑、检索、LSP、联网、提问卡、任务清单、后台监视 | 对齐（清单无依赖图见 G16） |
| 约定文件分层、自记忆、渐进披露、缓存复用与保温 | 约定文件分层、自记忆、渐进披露、缓存复用与保温 | 对齐（缺缓存保温，价值有限） |
| 多档模式、路径与域名粒度规则、OS 级沙箱、AI 代审层 | 多档模式、路径与域名粒度规则、OS 级沙箱、AI 代审层 | 部分（G2、G3、G4） |
| 生命周期 hooks、开放技能标准、插件市场、MCP 深度 | 生命周期 hooks、开放技能标准、插件市场、MCP 深度 | 部分（G5、G12） |
| 子代理、跨会话消息、agent teams、脚本编排、并行 worktree | 子代理、跨会话消息、agent teams、脚本编排、并行 worktree | 部分（G10、G11） |
| 侧问、recap、output styles、可编程状态栏、页面批注 | 侧问、recap、output styles、可编程状态栏、页面批注 | 部分（G6、G7、G14） |
| 无头执行与事件流、结构化输出、SDK、成本价目、审计导出 | 无头执行与事件流、结构化输出、SDK、成本价目、审计导出 | 部分（G9、G13、G17） |

## 4. 缺口台账

编号稳定：后续改动只引用 `G5` 这样的编号，不引用章节标题。

| 编号 | 能力 | 对手在哪 | 我们的现状 | 改动面 | 建议 |
| --- | --- | --- | --- | --- | --- |
| G1 | Rewind / checkpoint 入口 | Claude 四动作回滚、Gemini 三选一、Cursor 文件快照、OpenCode 快照加 redo、Codex revert | 已交付：`/rewind` 列出内核的回合起点快照，宿主用 `session.truncateFrom` 裁持久记录（ADR 0414）。快照只在内核进程内，重启后列表为空 | - | 已完成 |
| G2 | 操作系统沙箱 | Codex 的 Seatbelt/landlock+seccomp、Claude Code 的 Seatbelt/bubblewrap，两者都将其写作全自动模式成立的理由 | 已交付 | 通过工具路径交付，入口是 `设置 > 智能体 > 执行 > 工具沙箱`（关闭/容器/受限令牌），由宿主持久化、校验并归一。机制由实测决定：AppContainer 读写都拒绝，`execute_code` 与格式化用它；但它无法启动 MSYS shell（把所有加载目录都授权、并给定环境块，仍是 `0xC0000142`），MXC 同样不行，因此 shell 运行在写受限令牌之下——写入只限工作区与会话临时目录，读取仍走用户自己的 ACL——要不到这个边界的 shell 调用会被拒绝并说明原因，绝不裸跑。实测：容器内的代码片段能打印，且读不到 `%USERPROFILE%\.ssh\id_rsa`；写受限令牌下的 shell 能启动、能取回输出，且写不到工作区之外；git-bash 被按名字拒绝。审计行记录每次调用运行在哪一层边界之后。browser 工具在沙箱下被按实测原因拒绝，而不是裸跑：Chromium 在容器内以 `0xE06D3D63` 中止，其网络服务要对自身 profile 做一次 ACL 写入，而该授权不包含此权限。仍未完成：Linux 机制（阶段 3，本次不做）、逐调用授权与审计面（阶段 4）；`cargo` 不在被包含集合内，因为 rustup shim 无法在容器内运行。 | 已交付 |
| G3 | 审批代审层 | Claude auto mode 分类器、Codex auto_review、Cursor auto-review、Copilot assisted permissions | 规则层原本就有两处（`agent-core/src/approval.rs` 的危险级、`host-core/src/permissions.rs` 的风险分类）；判断层现已落在 `ApprovalGate`，且只能收窄 ask（ADR 0415）。已交付：`ProviderJudge` 跑在本回合自己的 provider 与模型上，按 `autoReview.enabled` 逐回合装载；设置页开关默认关闭 | - | 已完成 |
| G4 | 命名权限档 | Codex 命名 profile 加继承、路径 glob、域名规则；Cursor 团队级沙箱策略 | 评估层已交付：命名档案可继承另一档案，持有有序规则（`tool`/`*`、`allow`/`ask`/`deny`、路径 glob、域名模式），并在内建评估之上应用；组合是单向的，永远无法撤销契约模式的拒绝；`permissions.evaluate` 会说明是哪个档案的哪条规则作出的决定；见 ADR 0428 | 编辑档案的设置页与会话级选择尚未做；约 1 至 2 天 | 与 G3 同批设计 |
| G5 | 生命周期 hook | Claude 二十多个事件×五种 handler，Codex 十四个事件（含模型请求边界）且基于哈希信任，Cursor 兼容前者 | 已交付：`PreToolUse`、`PostToolUse`、`SessionStart`、`Stop`、`PreCompact` 五个事件可运行用户命令（JSON 走 stdin，在会话工作区里）或 POST 到 webhook；退出码 2 在还能拒绝的地方拒绝、在拒绝不了的地方只记警告；受信任的 `PreToolUse` hook 可替换调用参数——发生在权限闸门之前，审批看到的就是将要跑的。信任是事件、matcher、action 三者的 SHA-256，设置 → Agent → 工具 hook 逐条授予（ADR 0431、0432） | 会话级事件从宿主自己的回合接缝发出，不是运行时事件总线，因此流式事件与模型请求边界不在覆盖范围；只通知不等答案的 webhook 类型尚未实现 已交付 | 已交付 |
| G6 | 侧问与 recap | Claude 的 /btw 与 /recap、Codex 的 /side、Factory 的 /btw | 已交付：`/btw` 与 `/recap` 通过 `agent.sideQuestion` 向内核取侧答；请求不开启回合、不写入转录、不发出事件，工具列表为空，答案由当前对话推得，因此后续回合不再为它付费（ADR 0416） | 绕过转录的旁路回合加回合摘要复用；约 2 至 3 天 | 已交付 |
| G7 | 输出风格 | Claude 内置四种加自定义加插件分发 | 已交付：三档风格（`default`、`concise`、`explanatory`）在设置里选择，追加进已解析的自定义提示（ADR 0418）。目前还不能由插件分发风格 | 插件分发：约 1 天 | 已完成（不含插件分发） |
| G8 | 笔记本编辑 | Claude 原生支持 ipynb 单元编辑 | 单元编辑已交付：`NotebookEdit` 用 id 或序号定位单元，执行 replace / insert / delete；替换代码单元会清掉描述旧源码的输出，改动未涉及的部分原样保留；见 ADR 0429 | 会话里的输出渲染与远程工作区（其文件工具白名单尚未包含新工具）仍未做；约 1 至 2 天 | 按用户需求 |
| G9 | 结构化输出 | Codex 的 exec 输出 schema、Claude SDK 的结构化输出 | 已对 RPC 调用方交付：请求可携带 `outputSchema`；内核把最终回答当作 JSON 读取，强制执行一个具名子集（`type`、`properties`、`required`、`items`、`additionalProperties`、`enum`），点名未执行的每个关键字，回答不合格时再发一次修正请求，并把结论随回合结束事件返回；见 ADR 0427 | 桌面入口尚未做：目前的使用者是驱动 RPC 的程序 | 集成客户会要 |
| G10 | 跨会话消息 | Claude 跨会话消息与会话团队、Factory 多人会话 | 已交付：宿主拥有会话消息表、投递循环与 `session.collaboration.*` RPC（ADR 0239）；人在侧栏会话卡片里发；agent 用 `SendSessionMessage` 工具发（Agent 模式、变更类、一次调用即一条消息）；卡片里的线程显示宿主送来的每一条往来——方向、对方、状态与时间，对方会话一点即达 | 对等在这一点上无遗留：更长的线程需要分页，那是另一项改动 | 中期 |
| G11 | 脚本化编排 | Claude 可由模型脚本化驱动多子代理的动态工作流；Copilot 同类 | 已交付：工作流是 `.pi/workflows/` 下的 JSON 文档，执行前先由宿主校验；`RunWorkflow` 通过与 `Task` 同一条 `startDelegation` 接缝把步骤当真实子代理跑，按依赖顺序、并发有上限、代理预算、逐步记录，失败时依赖者跳过；每次运行记录落在 `<dataDir>/workflow-runs/`，续跑既不重复已完成的步骤也不丢它们的输出；设置 → Agent → 工作流运行记录展示跑了什么、什么时候、卡在哪一步（ADR 0433） | 对等项无遗留：面板不能取消一次运行，那需要更广的委派控制改动 |  已交付 |
| G12 | MCP 深度 | Claude 的资源与 MCP 应用界面加工具检索、Codex 的工具级审批与延迟启动 | 资源已交付：控制服务声明该能力并提供 `pi://session/<id>`（Markdown 转录）与 `pi://project/<path>`（JSON），有界且只读；畸形 URI 直接拒绝而非猜测；见 ADR 0430 | prompts、sampling、elicitation 与逐工具审批粒度仍未做；约 3 至 5 天 | 中期 |
| G13 | 成本价目 | Claude 与 Codex 的用量含金额、状态栏显示成本 | 已定价模型已交付：内核按 `provider.modelConfig` 里的目录价对每次请求计价，金额落在 `usage_json` 中（ADR 0419）。无价目表、无目录同步任务。被委派的 worker 回合同样按同一份启动载荷计价，子代理的花费是钱而不是 token | 剩余：按账号的费率覆盖，约一天 | 已交付 / 便宜 |
| G14 | 页面批注 | Cursor 的设计模式、Amp 的 Portals 批注 | 已交付：`/pick` 在实时页面上开启元素拾取；每点中一个元素就往输入框追加一段上下文（选择器、盒模型、文本、样式），指令由用户自己写；拾取在多个元素之间保持开启，同一元素只算一次，单条消息上限八个；会话会记住点过的元素，消息发出后仍可再用；见 ADR 0423 | 该列表仅存于内存：重启即失，且没有按元素的批注线程/评论 | 界面类任务收益大 |
| G15 | 调试模式 | Cursor 的调试模式（假设、插桩、复现、读日志、定点修、清插桩） | 已交付：内置 `debug` 模式（`/debug-mode`），三阶段 investigate / repair / cleanup，每阶段都以一份产物为闸门（复现、已确认的成因、清理记录）；agent 权限，工具不受限；清理闸门还会在工作区里搜索声明的 `PI_DEBUG` 标记，记录不能谎称已移除；见 ADR 0424 | 未打标记的插桩扫不到：正是这条约定让搜索成立 | 中期 |
| G16 | 任务清单依赖图 | Claude 的 TaskCreate/Update/List/Get 带依赖、Copilot 共享 todo 协作、Factory 带验收标准的里程碑 | 已交付：条目带 `id`、`dependsOn`、`acceptance`，图会被校验（未知 id、自依赖、成环、依赖未完成却标完成一律拒绝），工具结果报告 ready/blocked，停靠面板会显示被阻塞条目的依赖和条目的验收标准（ADR 0420） | 对齐无遗留；逐条创建/更新（Claude 的 `TaskCreate` 形态）是另一次改动 | 已交付 |
| G17 | 审计导出 | Codex 的工具决策事件与合规 API、Claude OTel | 记录侧已交付：`audit.export` 把 `audit_log` 写成带版本号的 JSON Lines（`pi.audit/1`），头行记录过滤条件，按 `(ts, id)` 排序，载荷再次脱敏，尾行是覆盖记录行的 SHA-256（ADR 0422）；「设置 → 关于」提供带路径选择器的入口 | 剩余：签名（需要安装级密钥）与持续推送流，二者都是独立改动 | 文件格式已交付 |
| G18 | 编辑后自动格式化 | OpenCode 在 write、edit、patch 之后运行项目格式化工具 | 已交付：host-core 对刚写入的文件运行项目自己配置的格式化工具（rustfmt、gofmt、prettier、ruff format、black），围绕格式化后的文件重建响应里的 tag，并把格式化失败记为成功写入上的一条注记（ADR 0421） | 无遗留：再加一个家族就是在同一张探测表里加一行 | 已交付 / 便宜 |

## 5. 建议顺序

1. G1 — 内核成本已付，只差链路与界面，风险最低。
2. G3 — 直接消掉全自动仍担心与半自动仍频繁被问的两头痛点，比沙箱便宜一个数量级。
3. G6、G7 — 纯粹的小改动，体验差异明显。
4. G13 — 企业采购的硬指标：答不出花了多少钱会被扣分。
5. G2、G5 — 都要 ADR 并重做执行与事件面，等前四项落地后再启动。

## 6. 本页需要拍板的事

1. 批准上表优先级顺序，或指出要前移的编号。
2. G2 与 G5 是否现在各写一条 ADR（两者都改安全边界与执行面）。
3. G17 是否有企业客户在等，决定做或不做。
4. G11 是复用内核 super-agent 还是新增运行器，影响后续 G10 与 G16 的形状。

## 7. 已由产品决定不做

- 语音输入与本地转写：已移除，产品决定不恢复。
- 云账号、多设备同步、移动端、多用户 auth、计费：见
  [02-non-goals.md](02-non-goals.md) 的第 2、6、7、8 条。
- 完整 IDE：agent 自己发起的只读符号查询在范围内，由用户驱动的编辑器面
  不在（第 3 条）。
- 桌面自动化与屏幕捕获（第 9 条），2026-11-17 已移除。
- 云端托管 agent 出 PR：与本地优先冲突；既定答案是 RACP 远程宿主。

