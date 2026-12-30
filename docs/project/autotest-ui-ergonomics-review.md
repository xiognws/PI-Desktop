# AutoTest 界面人机工程梳理（调研 + 逐页审计 + 改版计划）

状态：方案（待批）｜日期：2026-12-15｜基线 main @ `23c558c14`

相关文档：`docs/project/autotest-framework-adoption.md`（功能/流程侧）、
`docs/project/autotest-agent-native-tools.md`（Agent 侧）。
界面代码：`services/autotest/ui/src`（Vue 3 + Tailwind，17 个页面，7,097 行 views）。

注：文中的「方案 0413」是上游方案编号，本仓库没有为它落成 ADR 记录。

---

## 1. 证据怎么来的（可复跑）

| 材料 | 怎么复现 |
|---|---|
| 各页面截图（先播种一份沙箱项目：3 条用例 / 3 个脚本 / 1 个计划 / 1 台架 / 1 条待审批 / 1 份资料 / 1 次执行） | `node scripts/autotest-ui-shots.mjs`（`--theme dark` 换暗色，`--out <dir>` 指定输出，`--compare <dirA> <dirB>` 对比两次）→ `<tmp>/autotest-ui-shots/<theme>/*.png` + `manifest.json`；自带沙箱 `pi-autotest`（独立端口/数据目录）与一次性 profile，不碰已安装实例 |
| 亮/暗主题色对比度（WCAG 相对亮度公式） | `node scripts/autotest-ui-contrast.mjs`（读 `style.css` 的 `:root` / `.dark` token，按组件真实组合核对 54 对，失败退出码 1）—— 同一份规则也被 `apps/desktop/test/autotest-workbench-contrast.test.mjs` 跑，所以 `node --test` 会拦住掉到 AA 以下的改色 |
| 代码级指标（字号/高度/语义/aria/焦点/禁用） | `grep -rho "text-\[[0-9]*px\]" views components \| sort \| uniq -c` 等，见 §4 |
| 浏览器走查（45 项：导航 14 页无报错/无溢出 + 关键交互） | `node scripts/autotest-ui-check.mjs`（`ok` 时只证明**能用**，不证明**好用**，本文件补的是后者） |

---

## 2. 把“人机工程学”落成可检验的条款

### 2.1 标准层（职责/性质）

| 来源 | 条款 | 对 AutoTest 的验收含义 |
|---|---|---|
| ISO 9241-110:2020 | §5.1 适宜性 | 侧栏按工作流（接入→计划→执行→审批→报告→缺陷）排，首屏服务当下主任务，高频动作不进二级页 |
| | §5.2 自描述性 | 每个屏幕自述：我在哪（面包屑/高亮）、发生了什么（忙/成/败）、现在能做什么；**禁用必须给原因**；按钮写动词+对象 |
| | §5.3 符合预期 | 侧栏名 = 页 h1 = 面包屑末级；主操作固定位置；筛选/排序/返回保留用户上下文；Esc 关浮层 |
| | §5.4 可学习性 | 渐进披露；字段带示例与格式说明；不要求先背内部 ID 或脚本语法才能完成首次操作 |
| | §5.5 可控性 | 长任务可取消；破坏性操作优先撤销；批量/筛选/列显隐可调；自动刷新不夺焦点/滚动 |
| | §5.6 错误容限 | 预防（校验/影响预览/不可逆确认）→ 容忍（撤销/保留已填）→ 恢复（字段级原因+修正建议+重试+可复制诊断） |
| | §5.7 用户参与 | 长跑场景有阶段反馈与耗时；动效克制；不用动画代替状态文字 |
| ISO 9241-112:2025 | 信息呈现原则 | 可检测、可读、可理解、分组清晰、强调一致；同一含义在亮/暗主题同一方式呈现 |
| ISO 14915-3 | 媒体选择 | 结构化对比用表格/文本；密集数据优先静态而非动画 |
| ISO 9241-11:2018 / ISO/IEC 25010 | 可用性三指标 | 有效性（完成率/错误率）、效率（时间/点击数）、满意度；本文件每批改完按同一任务脚本量一次 |
| WCAG 2.2 AA | 1.4.1 不靠颜色 | 状态=颜色+文字（+图标/形状） |
| | 1.4.3 / 1.4.11 | 正文 ≥4.5:1；大字号 ≥3:1；控件边界/图标/焦点环 ≥3:1 |
| | 1.4.4 / 1.4.10 / 1.4.12 | 200% 缩放不丢内容；320 CSS px 级窄宽不出现页面级横向滚动；文本间距调整不裁剪 |
| | 1.3.1 | 数据表用 `table/th/scope`（或等价 ARIA grid）；标题层级连续 |
| | 2.1.1 / 2.1.2 / 2.4.3 / 2.4.7 / 2.4.11 | 全键盘可达；无陷阱；焦点顺序=视觉顺序；焦点可见；焦点不被粘性头/浮层遮挡 |
| | 2.5.8 | 指针目标 ≥24×24 CSS px（或 24px 圆距例外） |
| | 2.5.3 / 4.1.2 | 图标按钮的可见文字/提示要包含在无障碍名内；自定义控件暴露 role/name/state（`aria-sort`/`aria-expanded`/`aria-selected`） |
| | 3.3.1 / 3.3.2 / 3.3.3 | 错误文本指明字段与原因；可见标签（不用 placeholder 当标签）；给修正建议 |
| | 4.1.3 / 2.2.1 | 状态消息用 `role=status`（polite）/ `role=alert`；含撤销的 toast 不得 3 秒消失 |
| WAI-ARIA APG | Dialog / Grid | 模态：`role=dialog aria-modal` + 焦点移入 + 循环 + Esc + 归还触发元素；数据网格方向键/Home/End/空格选择、整个 grid 只占一个 Tab 停靠点 |
| Material Design 3 | 间距/目标/行高 | 8px 网格（4 的倍数）；触摸 48dp；数据表默认 52dp、密集可下调但 ≥32px 且行内目标 ≥24px；toast 4–10s |
| Nielsen 10 启发式 | 全部 | 作为 ISO 9241-110 的实践解释（状态可见、贴近真实世界、用户可控、一致、防错、识别优于回忆、高效、极简、诊断恢复、帮助） |
| 纠偏 | ISO/IEC TS 25058:2024 | 是“AI 系统质量评价指南”，**不是**可用性标准；UI 验收别引它 |

### 2.2 定量阈值（桌面工具口径，px=CSS px @100%）

| 项 | 阈值 | 出处 |
|---|---|---|
| 最小目标 | ≥24×24；推荐主按钮/输入 32–36 高；触摸 44–48 | WCAG 2.5.8 / MD3 |
| 行内图标按钮 | 图标 16–20，热区 ≥28×28，相邻间距 ≥8，所在行高 ≥32 | WCAG 2.5.8 + MD 数据表 |
| Fitts | 高频主操作必须近且大；**工具栏最右既非边缘也非角落是最差落点之一**；边/角等效宽度趋近无穷 | Fitts 1954；MacKenzie 1992；NN/g Fitts |
| Steering | 级联菜单 ≤2 级、子菜单与父菜单贴边重叠留三角容错；菜单项高 ≥32、宽 ≥200 | Accot & Zhai CHI 1997 |
| Hick | 同屏主按钮 = 1；一级工具栏 ≤7；下拉 ≤12，超过改可搜索 combobox；>15 个目的地给 Ctrl+K 命令面板 | Hick 1952 |
| 分组 | 顶层导航 5–7（上限 9）；侧栏每组 ≤7；表单每组 ≤7；面包屑 ≤4 层 | Miller 1956 / Cowan 2001 |
| 间距 | 4 的倍数，布局节奏 8；卡片内边距 16/24；页面边距 ≥24 | MD3 Spacing |
| 字号 | 正文 13–14（绝对下限 12）；元数据 11–12 且 ≥4.5:1；H1 20–24；区块标题 14–16；禁止 <11 | MD type scale / WCAG 1.4.3 |
| 行高 | 正文 1.5；表格行 1.35–1.45；日志 1.4–1.5 | WCAG 1.4.12 |
| 表格行高 | 密集 32–36；默认 40–44；舒适 48–52；表头 sticky | MD 数据表 |
| 对比 | 正文 ≥4.5:1；大字号 ≥3:1；控件/图标/焦点环 ≥3:1 | WCAG 1.4.3 / 1.4.11 |
| 焦点环 | ≥2px 实线或等效面积，外偏移 2px，与相邻背景 ≥3:1；**禁 outline:none 无替代** | WCAG 2.4.7 / 2.4.13 |
| 粘性遮挡 | `scroll-padding-top ≥ 粘性头高 + 8`；底部预留操作条/toast 高 | WCAG 2.4.11 |
| 响应时间 | 0.1s 即时；1s 内不打断（超 1s 必给忙态）；10s 极限（超 10s 必给进度+取消+已耗时） | Nielsen 1993 |
| 骨架 | 动作 >200–300ms 才出加载；骨架延迟 300ms 显示、最短 400–500ms；骨架尺寸误差 ≤10% | NN/g Skeleton Screens |
| Toast | 成功 3–5s；含撤销 8–10s；错误不自动消失或 ≥10s；同屏 ≤1–2 条；右下或顶部居中不遮主操作 | MD Snackbars；WCAG 4.1.3 / 2.2.1 |
| 确认框 | 仅不可逆/高成本/影响他人；标题动词化并复述对象名与数量；按钮写动作（「删除 12 条用例」）；默认焦点取消 | NN/g Confirmation Dialogs |
| 数字列 | 数值/ID/耗时/时间右对齐 + `tabular-nums`；文本左对齐 | MDN；ISO 14915-3 |
| 默认列 | 主列 ≤7；>10 列必须可配置显隐并持久化；长文本两行截断 + tooltip | Miller；WCAG 4.1.2 |
| 分页 | 默认 25–50 行（≤100）；>1000 行服务端分页；分页器显示总数与当前范围 | NN/g + 内部实践 |
| 撤销窗口 | ≥5s，建议 8–10s；撤销后恢复滚动/筛选/选择 | NN/g |

---

## 3. 同类产品怎么做（带出处，可对照抄做法）

| 模式 | 做法 | 出处 |
|---|---|---|
| 运行详情头部固定重跑 | GitHub Actions 在 run 页右上角给 `Re-run all jobs` / `Re-run failed jobs`；有失败时默认给「重跑失败 job」；重跑生成新 attempt，用原触发者权限与原 SHA | docs.github.com/actions/manage-workflow-runs/re-run-workflows-and-jobs |
| 单 job 行内再次运行 + 批量重试 | GitLab：job 行内 `Run again`；头部 `Retry all failed or canceled`；新 job 归属发起人，被跳过后续 job 重新分配 | docs.gitlab.com/ci/jobs |
| 失败优先排序 | GitLab 按 status severity 排（failed 在前），可按 status/source/name/kind 过滤；分组折叠显示聚合状态 | 同上 |
| 三栏执行详情 + 失败循环 | Buildkite：侧栏步骤树（可按 state 分组：等待输入/失败置顶且记住选择）+ 主内容 + 可拖拽 step panel；`f` 键循环失败；尝试切换器；跳过原因悬停即见 | buildkite.com/docs/pipelines/build-page |
| 日志锚点/错误高亮 | Vercel 构建日志：时间戳可点产生 `#L6` 锚点高亮；warning 黄、error 红 | vercel.com/docs/deployments/logs |
| 报告按结果过滤 + Trace 直达 | Playwright HTML report：Passed/Failed/Flaky/Skipped 计数即筛选 + 搜索；行内 trace/截图图标；`onlyFailures` 导出 | playwright.dev/docs/test-reporters、/trace-viewer-intro |
| 失败归因 | ReportPortal `Make decision` 模态：To investigate（默认）/Product bug/Automation bug/System issue/No defect + 评论 + 关联缺陷；归因回写统计 | reportportal.io/docs/work-reports/InvestigationOfFailure → 已落地：见 §9「第二十轮」（四项词表 + 备注，一条执行一条结论）；「关联缺陷」与「归因回写统计」仍只做到概览的未归因计数 |
| Flaky 可行动指标 | Datadog：首次/最近 flaky 日期+commit SHA、涉及提交数、失败率、趋势、平均耗时，点击跳最近失败；30 天未复现自动移出 | docs.datadoghq.com/tests/flaky_tests |
| History / Retries 双视图 | Allure：同一用例跨 launch 的 History 与本次 Retries 分开展示，可跳上次通过 | allurereport.org/docs/history-and-retries |
| 用例批量编辑 | TestRail：Bulk editing 批量改用例/步骤；Filter 对话框支持 `Match all / Match any`（AND/OR）与独立 Sort | support.testrail.com `Filtering-and-sorting`、`Best-Practices-Guide-Test-Cases` |
| 行内展开执行 + 批量条 | Kiwi TCMS：Test Run 行内展开填 Comment/Status；批量菜单 New TestRun / bulk-update | kiwitcms.readthedocs.io `testrun.html`、`testplan.html` |
| 自动化运行默认“失败或中止” | Azure DevOps Test Run Hub：自动化运行 Outcome 默认失败/中止；筛选与列宽跨会话持久；Run ID 搜索覆盖其他过滤 | learn.microsoft.com/azure/devops/test/test-runs |
| 命令面板 + 序列键 + `?` | Linear：Ctrl/Cmd+K 面板、`/` 搜索、`g` 后接字母跳转、`?` 快捷键表 | linear.app/enablement/guide/navigating-linear |
| 筛选进 URL + 保存视图 | Linear：主筛选写 URL；高级 AND/OR 条件；任意筛选存 Custom View、可共享、收藏侧栏 | linear.app/docs/filters、/custom-views |
| 显示选项 ≠ 筛选 | Linear Display options：分组/排序/布局/属性列显隐，与筛选互相独立，按视图记忆 | linear.app/docs/display-options |
| 列级筛选 + 激活可见 | Grafana Table：列头漏斗按值过滤，已过滤列高亮漏斗可 `Clear filter`；列头点击循环默认/降/升序 | grafana docs table panel |
| 保存视图 + 批量 triage | Sentry Issues：保存查询为 Issue Views 挂侧栏；勾选多行出现批量条（resolve/delete/merge/指派） | docs.sentry.io/product/issues |
| 测试树 + 状态过滤 + gutter 运行 | VS Code Test Explorer：树可按状态/当前文件过滤、搜索支持 `@status`；树/gutter 运行；失败内联 overlay + 结果面板 | code.visualstudio.com/docs/debugtest/testing |
| ARIA grid 键盘模型 | 方向键/Home/End/空格/Shift+扩展选择；整表只占一个 Tab 停靠点 | w3.org/WAI/ARIA/apg/patterns/grid |
| **反例** 平行 UI | Jenkins Blue Ocean 因难扩展、报告能力缺、用户要在两套界面切换而 deprecated；教训：不要为同一能力再建一套平行视图 | github.com/jenkinsci/blueocean-plugin/issues/5203；cd.foundation 2021 博文 |
| **反例** 把常用动作移出概览行 | CircleCI 新 pipeline 视图：重跑从 1 击变 3 击，用户要求把 duration/trigger reason/rerun 放回 overview row | discuss.circleci.com/t/new-pipeline-view-feedback/54483 |

---

## 4. 现状实测（AutoTest，2026-12-15 @ `23c558c14`）

### 4.1 代码级计数（grep，可复跑）

| 指标 | 实测 |
|---|---|
| 规模 | views 7,097 行 / 17 个页面；组件 6 个（Badge、EmptyState、MarkdownBlock、theme-switch、backend-guard、ui/*） |
| 字号分布 | `text-[12px]` **272**、`text-[13px]` 163、`text-[24px]` 16、`text-[20px]` 15、`text-[15px]` 6、`text-[14px]` 4、`text-[11px]` 1、`text-[10px]` 1 |
| 控件高度 | `h-8`(32px) 61、`h-9`(36px) 45、`h-7`(28px) 14、`h-6`(24px) 3 |
| 表格语义 | views 里 `<table>` **0** 个、`<th>` **0** 个（列表全是 div/grid）|
| 可访问名 | 全 UI `aria-label` **1** 处；131 个 `<button>` 里 3 个无文字图标按钮既无 `aria-label` 也无 `title` |
| 焦点样式 | `focus-visible:*` 全库约 **10** 处 |
| 状态播报 | `aria-live` / `role="status"` / `role="alert"` **0** 处 |
| 禁用说明 | `:disabled=` **47** 处，`:title=` **13** 处（多数禁用按钮无原因） |
| 破坏性交互 | 原生 `alert()`/`confirm()` 集中在 `Cases.vue` **8** 处（`确定要删除这条用例吗？` 不复述对象） |
| 快捷键 | 仅 `Cases.vue` 1 个 `keydown`（Esc 关抽屉）；无命令面板、无 `?` 帮助 |
| 筛选进 URL | 仅 `Knowledge.vue` 读 `route.query.q/module`（`Runs.vue` 读了 `run` 深链）；Cases/Executions/Runs/Defects/Plans 的筛选只活在内存 |
| 重跑入口 | `ExecutionDetail.vue` / `Executions.vue` / `Runs.vue` grep「重跑/retry/重新执行」**0** 命中 |
| 反馈 | 无全局 toast；10 个 view 各自维护一行 `message.value` 文案 |
| 空状态 | 已有统一 `EmptyState.vue`（title + hint + action 插槽），未发现「暂无数据」式空话 |

### 4.2 亮/暗主题对比度（实测比值，WCAG 公式）

**改前（2026-12-15 基线，`main @ 23c558c14`）**

| 组合 | 亮色 | 判定 | 暗色 | 判定 |
|---|---|---|---|---|
| 正文 `fg` on `surface` | 17.74:1 | ✅ | 14.61:1 | ✅ |
| 次要正文 `fg-3` / `muted` | 7.56 / 4.83:1 | ✅ | 7.5+ / 6.88:1 | ✅ |
| 元数据 `muted-2` on `surface` | **2.54:1** | ❌ (<3) | 4.74:1 | ✅ |
| 元数据 `muted-2` on `surface-2` | **2.43:1** | ❌ | 4.42:1 | ❌ (<4.5) |
| **主按钮** 白字 on `--accent-solid` | **2.10:1** | ❌❌ | 5.44:1 | ✅ |
| `--accent` 当文本 on `surface` | **2.79:1** | ❌ | 8.70:1 | ✅ |
| `--success` 当文本 on `surface` | **3.30:1** | ❌ (<4.5，仅够大字号) | — | 待测（暗色 success 未取值）|
| `--danger` / `--warn` 文本 | 4.83 / 5.02:1 | ✅ | — | — |
| 输入框边框 `line-strong` on `surface` | **1.47:1** | ❌ (<3 非文本) | **1.71:1** | ❌ |
| 分隔线 `line` on `surface` | 1.24:1 | ⚠️（装饰线可豁免，但控件边界不行） | 1.33:1 | ⚠️ |

> 结论：**亮色主题的主按钮（白字/浅蓝底 2.10:1）、`muted-2` 元数据（2.4–2.5:1）、`accent` 文本（2.79:1）、`success` 文本（3.30:1）、两主题的输入框/控件边框（1.5–1.7:1）**都低于 WCAG AA。这是本次最硬的一批问题，改 token 值即可，不动结构。

**改后（现行 `style.css`，`node scripts/autotest-ui-contrast.mjs` 的输出，54 对全绿）**

| 组合 | 亮色 | 判定 | 暗色 | 判定 |
|---|---|---|---|---|
| 正文 `fg` on `surface` | 17.74:1 | ✅ | 14.61:1 | ✅ |
| 次要正文 `fg-3` / `muted` | 7.56 / 5.64:1 | ✅ | 8.90 / 6.88:1 | ✅ |
| 元数据 `muted-2` on `surface` | 4.83:1 | ✅ | 5.71:1 | ✅ |
| 元数据 `muted-2` on `surface-2` | 4.63:1 | ✅ | 5.32:1 | ✅ |
| 主按钮 白字 on `--accent-solid` | 4.65:1 | ✅ | 5.44:1 | ✅ |
| `--accent` 当文本 on `surface` | 5.20:1 | ✅ | 8.70:1 | ✅ |
| `--success` 当文本 on `surface` | 5.02:1 | ✅ | 10.29:1 | ✅ |
| `--danger` / `--warn` 文本 on `surface` | 5.37 / 5.02:1 | ✅ | 6.48 / 11.71:1 | ✅ |
| 输入框边框 `line-strong` on `surface` | 3.43:1 | ✅ | 3.68:1 | ✅ |
| 控件边框 `line-strong` on `surface-3`（激活筛选项） | 3.12:1 | ✅ | 3.07:1 | ✅ |
| 危险徽标 `danger` on `danger-soft` | 4.91:1 | ✅ | 6.01:1 | ✅ |
| 分隔线 `line` on `surface` | 1.24:1 | ⚠️ 装饰，豁免 | 1.33:1 | ⚠️ 装饰，豁免 |

> 两处要注意读法：① `--line` / `--line-soft` 是**装饰性**分隔线，WCAG 1.4.11 不要求比值，脚本只报告不评分（控件边框由 `--line-strong` 负责，见上）；
> ② 改后的 token 值有三次微调（§9「A」「第十二轮」）：`--muted-2 #6b7280`、`--accent #2f6fb2`、`--accent-solid #3377bd`、`--success #15803d`、`--danger #d02020`、`--line-strong` 亮 `#848b96` / 暗 `#687280`。
> 这张表**不是**人手抄写的：数字来自脚本，且脚本单测第 5 条会拿表里每个比值去对当前 token 计算出的结果 —— 改了 token 忘了改表就红。

### 4.3 视审印象（截图 + `vision_analyze`，按页）

- **plans**：`刷新` 与 `建计划` 权重接近，主操作不唯一；计划卡片 7 项信息平铺一行，扫视成本高；状态只写文字 `fail`，没有色/图标编码；cron 输入无格式示例。
- **pipeline**：7 步卡片结构清楚，但**禁用「执行」没有任何原因说明**（前置未完成？先选资料？）；步骤状态文字为弱色小字。
- **execution-detail**：有计数（通过/失败/跳过/覆盖率）与 6 条事件、`只看失败` 筛选；**没有重跑入口**；失败 0 时下方大片空白；`replay 命中 否 · 模型调用 0` 这类白名单信息无解释。
- **cases**：操作列 5 个按钮（详情/执行/复制/编辑/删除）挤在一行 12px 文字里，**「执行」措辞与别处「运行」不一致**；统计条（真断言/骨架/无脚本）看着像可点的筛选但未做；行首颜色竖条（骨架标记）无图例。→ 三处均已解决：见 §9「第四轮」。
- **侧栏**：分组合理（流程/产物/结果/资料/其他），但组内条目 3–5 个中 `pipeline` 与 `plans`/`runs` 的口径重叠，新用户需要先读说明文字才知道「流水线」是七步向导。

---

## 5. 编号问题清单（按优先级）

### P0 — 合规/可读性阻断（改 token + 小结构，风险低、收益最高）

**1. 亮色主题下半数控件对比度不达标**
现象：主按钮白字 2.10:1；`muted-2` 元数据 2.43–2.54:1；`accent` 文本 2.79:1；`success` 文本 3.30:1；输入框/控件边框 1.47:1（亮）/1.71:1（暗）。
依据：WCAG 2.2 1.4.3、1.4.11；ISO 9241-112 可读。
改法：只调 `style.css` 的 token（`--accent-solid` 亮色压到 4.5:1 档（如 `#2f6fb2`）；`--muted-2` 提到 `#6b7280` 级并保留 `muted` 区分；`--success` 文本用 `#15803d` 档；`--line-strong` 提到 ≥3:1（#9ca3af 附近）；暗色 `muted-2` 提亮）。改完用 §1 的对比度脚本回归，表里每一对都要达到 4.5/3。
代价：S（1 个文件 + 复跑脚本），可能让界面略“重”，但这是 AA 下限。→ 已解决：见 §9「A」（token 调整 + 对比度脚本全绿）。

**2. 列表没有表格语义**
现象：17 个页面 0 个 `<table>/<th>`，全部 div/grid；没有 `aria-sort`、没有 caption、排序方向无读屏可达；状态变化无 `aria-live`（0 处）。
依据：WCAG 1.3.1、4.1.2、4.1.3；APG Grid。
改法：新增统一 `DataList.vue`（语义 `table` + `th scope=col` + 排序按钮 `aria-sort` + 行按钮 stopPropagation + 行高密度档 32/40/48）并先替换 3 个最高频列表（用例、执行、运行记录），其余分批；补一个全局 `<LiveRegion>`（`role=status` polite）给保存/触发/完成等里程碑。
代价：M（新组件 + 3 页替换），视觉不变，DOM/语义变。→ 已解决：见 §9「A」与「第二轮收尾」（`DataTable` 覆盖用例/执行/运行记录/脚本/缺陷五页 + 全局 `LiveRegion`）。

**3. 重跑入口缺失**
现象：执行详情、执行列表、运行记录三个页面 grep「重跑/retry」= 0；失败后唯一路径是回用例页再点执行或重建计划。
依据：ISO 9241-110 §5.1/§5.5；GitHub Actions / GitLab / Buildkite 的通行模式（§3 前 3 行）。
改法：执行详情头部加一级按钮「重跑此脚本」（`POST /scripts/:id/run` 复用），失败时副按钮「重跑失败用例」；执行列表/运行记录行内加「重跑」；触发后 toast，新执行行高亮。**先在接口层确认按用例/按执行重跑的现有 endpoint**（`/api/projects/:pid/executions/:eid/...` 或 `/scripts/:sid/run`），没有就补一个薄的 `POST /executions/:eid/rerun`（只在 autotest-core 层，无新概念）。
代价：M（接口可能有小改）+ UI S。→ 已解决：见 §9「第八轮」（详情页、执行列表两处入口；按用例重跑复用已有的 `/cases/:id/run`，没有新增接口，运行记录页的「重跑」不适用——一次工作流运行不是可重放的执行单元，改为在步骤卡上提供「重跑」）。

**4. 破坏性操作仍是原生 `alert()/confirm()`**
现象：`Cases.vue` 8 处原生对话框；删除确认文案不复述对象名（「确定要删除这条用例吗？」）；无撤销。
依据：ISO 9241-110 §5.6；WCAG 2.2 4.1.3/2.2.1；NN/g Confirmation Dialogs。
改法：新增 `ConfirmDialog.vue`（`role=dialog aria-modal`、标题动词化并复述对象名+数量、主按钮写「删除 N 条用例」、默认焦点取消、Esc 关闭归还焦点）与全局 toast（成功 3–5s、含撤销 8–10s）；删除优先给「撤销」而非先弹确认（能撤销就不弹）。替换 Cases 的 8 处，其余页面上线新 API。
代价：M（新组件 + 8 处替换 + 全局 toast）。→ 已解决：见 §9「B」与「第二轮收尾」（`ConfirmDialog` + 全局 toast；全仓 `alert()/confirm()` 归零）。

**5. 筛选/排序/分页不进 URL**
现象：只有 `Knowledge.vue` 用 `route.query`（与 `Runs.vue` 的 `run` 深链）；用例/执行/运行/缺陷的筛选刷新即丢、不能复制链接。
依据：ISO 9241-110 §5.3/§5.5；Linear/Grafana/ADOps 模式。
改法：抽 `useListQuery`（filter/sort/page ⇄ `route.query`，惰性 `router.replace`），先接用例与执行两页；筛选生效时页面顶部显示 `已按「失败」筛选 · 清除`。
代价：S–M。→ 已解决：见 §9「B」与「第二轮收尾」（`useListQuery` 接用例/执行/缺陷/运行四页）。

### P1 — 效率与容错（做完 P0 再做）

**6. 字号与行高整体偏小**
现象：12px 272 处（列表主体/元数据混用同一档）、13px 163 处、10/11px 各 1 处；没有 type scale 约束。
依据：阈值表「字号」；ISO 9241-110 §5.4。
改法：定 4 档 `text-2xs(11) / text-xs(12, 仅元数据) / text-sm(13, 正文) / text-base(14)` + 标题 16/20；把列表**主列**从 12px 提 13px、元数据保持 12px 但只用于真有次要信息处。
代价：M（全局替换，需逐页看换行）。→ 已解决：见 §9「收尾三项」（三档 `--text-body/meta/micro`）。

**7. 禁用按钮不说原因**
现象：47 处 `:disabled`，13 处有 `title`。
依据：ISO 9241-110 §5.2；WCAG 3.3.2；pipeline 页 7 个「执行」全灰无解释。
改法：本项目 `title` + `aria-describedby` 双写，文案如「先完成 01 资料入库」；pipeline 步骤卡禁用时下方直接写一行灰字原因。
代价：S。→ 已解决：见 §9「C」与「第二轮收尾」（51 个 `:disabled` 按钮 46 个带 `title`，走查 `stages_disabled_buttons_say_why`）；余下 11 个（含 input/select 与最后 5 个按钮）见 §9「第九轮」已全部补齐，并加静态守卫禁止新增没 `title` 的 `:disabled` 控件。

**8. 反馈不统一（无全局 toast / 错误不可复制）**
现象：10 个视图各自 `message.value` 一行文案，位置不一（有的顶部有的底部）；失败只有一句话，无复制按钮。
依据：WCAG 4.1.3；Nielsen 响应时间；MD Snackbar。
改法：全局 `useToast()`（右下堆叠，最多 2 条，成功 4s / 含撤销 9s / 错误常驻 + 「复制错误」）；各页面局部行内提示保留用于表单字段错误。
代价：M。→ 已解决：见 §9「B」与「第二轮收尾」（`useToast`/`ToastHost` + `useFeedbackRef`，14 个视图的页内提示条撤掉）。

**9. 批量操作与「已选 N 项」缺失（用例有、其余没有）**
现象：`Cases.vue`/`Defects.vue` 有 `selectedIds`；脚本/审批/执行无批量；有选择时无固定批量条。
依据：TestRail Bulk editing、Kiwi bulk-update、Sentry/Sentry8 批量 triage。
改法：`DataList` 内置可选的 checkbox 列 + 顶部「已选 N 项 — [批量操作] — 清除」条；先给脚本、缺陷、审批三页接上。
代价：M。→ 已解决：见 §9「收尾三项」（脚本/审批批量条补齐）、「第十一轮」（执行列表批量条：勾选框列 + 已选 N 个 / 批量重跑 / 清空选择）与「第十五轮」（运行记录页：批量执行用例 / 批量生成报告）；用例/缺陷的批量条此前已在。

**10. 状态编码不统一 / `Badge` 只靠左侧色条区分**
现象：`Badge.vue` 有文字（好）但 tone 只体现在左色条；执行详情计数（通过=绿数字、失败=红数字）是纯颜色语义；`fail` 状态在计划卡片里纯文字无编码。
依据：WCAG 1.4.1；阈值表状态三重编码。
改法：`Badge` 增加 `icon` 槽（pass ✓ / fail ✗ / skip ⊘ / unavailable ? / running ◐），不留文字以外的唯一色差；执行详情计数卡同样加图标。
代价：S。→ 已解决：见 §9「第七轮」（图标早几轮已加，这一轮收拢成全站唯一一份状态词典）。

**11. 执行详情信息密度失衡、缺少上下文**
现象：一次 1 条用例的执行下方只剩大片空白；`replay 命中 否 · 模型调用 0` 无解释；无「文件路径/所属用例/所属计划」链接。
依据：ISO 9241-110 §5.2；Buildkite/Vercel 详情模式。
改法：详情头部固定一行（脚本名/所属用例/所属计划/耗时/结果/重跑），下面左计数右事件；空白区补「本次执行没有失败项」正向空态；解释 replay/模型调用 语义或折叠到「技术详情」。
代价：S。→ 已解决：见 §9「第五轮」（顺带修掉引擎把适配器说明写进 `case.end.failure` 的缺陷）。

### P2 — 打磨（可排后）

**12. 快捷键与命令面板**：Ctrl/Cmd+K 面板（跳页+触发「立即执行」「重跑」）、`?` 快捷键表、`g` 序列跳转、执行详情 `f` 循环失败 —— 依据 Linear/GitHub/Buildkite；代价 M。→ 已完成：见 §9「D」「第三轮」「第十轮」（Ctrl+K 面板、`Shift+?` 快捷键表、`g c` 序列跳转、执行详情 `f` 循环失败均在）。
**13. 表格显示选项**：列显隐/密度（32/40/48）/排序循环 + 记住用户选择（Linear Display options、Grafana 列头漏斗）；代价 M。→ 已解决：见 §9「收尾三项」（`TableDisplayOptions` + `useTablePrefs`，列显隐/行距持久化，五页表格接上）。
**14. 空状态补 CTA 文案核对**：`EmptyState` 组件已有 action 槽，逐页检查 14 页是否都给了下一步（pipeline 01 步、知识库、报告页）；代价 S。→ 已解决：见 §9「第六轮」。
**15. 图标按钮 tooltip 全覆盖**：icon-only 按钮统一 `aria-label` + `title`（当前 3 个无名、13 个 title）；代价 S。→ 已解决：见 §9「第六轮」。
**16. pipeline 步骤卡口径**：`流水线` 与 `测试计划`/`运行记录` 的边界用一句副标题说清（「一次性走完 7 步，产物落库」）；代价 S。→ 已解决：见 §9「第六轮」。

---

## 6. 分批计划（每批一个交付单元，既有 45 项走查全程回归）

| 批 | 内容 | 预计改动面 | 验收 |
|---|---|---|---|
| **A（P0-1/2/3）** | 对比度 token 修正 + `DataList` 语义组件替换用例/执行/运行三页 + 执行页重跑入口 + 全局 `LiveRegion` | `style.css`、`components/DataList.vue`（新）、`Executions.vue`、`ExecutionDetail.vue`、`Runs.vue`、`Cases.vue`，如需 `crates/autotest-core/src/api/executions.rs` 的 rerun | 对比度脚本全绿（正文≥4.5、控件≥3）；`autotest-ui-check.mjs` 45 项仍绿；新增断言：`<table>` 语义、`aria-sort`、`aria-live` 节点存在、重跑按钮存在且点击后出现新执行行 |
| **B（P0-4/5）** | `ConfirmDialog` + 全局 `useToast`（撤销）+ `useListQuery` 接用例/执行 | `components/{ConfirmDialog,ToastHost}.vue`、`composables/{useToast,useListQuery}.ts`、Cases/Executions | 点删除出现应用内对话框（复述标题）、无 `alert/confirm` 调用（grep 0）、刷新后筛选仍在 |
| **C（P1）** | 字号 type scale、禁用原因、状态徽标加图标、批量条、执行详情头部/空态、反馈统一 | 多页；`Badge.vue`、`EmptyState.vue` 用法 | 字号 grep 表更新；走查新增：禁用按钮 title 文案、Badge 含 icon、`已选 N 项` 条 |
| **D（P2）** | 命令面板/快捷键、表显选项、tooltip 补齐、pipeline 副标题 | 新增 `CommandPalette.vue` 等 | 键盘手动走查脚本（Playwright `keyboard.press`） |

**推进顺序建议**：A → B → C → D。A 的收益/风险比最高（只调 token + 加语义层，不改布局）；D 的收益最依赖用户习惯，放在最后。

---

## 7. 验收与回归（每批都跑）

1. `node scripts/autotest-ui-contrast.mjs` → 54 对全部达标（正文 ≥4.5、控件 ≥3），最后一行 `CONTRAST OK (54 pairs)`；改过颜色 token 才需要跑，平时由 `node --test` 兜底。
2. `node scripts/autotest-ui-check.mjs` → 当前 **163 项**必须仍绿；每批按 §6 表增加 2–4 条新断言（语义表、aria-live、重跑、对话框、URL 筛选）。项数以脚本最后一行 `UI CHECK OK (N checks)` 为准。
3. `node scripts/autotest-ui-shots.mjs` → 改前/改后的同机同视口（1440×900）截图对照：改前跑一次 `--out <dirA>`，改后跑一次 `--out <dirB>`，再 `--compare <dirA> <dirB>` 看哪几页真的动了像素；当前 19 页（`SHOTS OK (19 pages)`），每页还会记 `chars` 与「是否报错/空白」，页面报错即退出码 1。
4. ~~键盘走查（新脚本，Playwright `keyboard.press('Tab')…`）~~ → 已并进 `scripts/autotest-ui-check.mjs`（见 §9 第三轮）：Tab 顺序（无正 tabindex）、焦点环可见、Esc 关浮层并归还焦点；200% 缩放（640 CSS px）与 1024 宽无横向滚动。
5. ~~亮/暗两主题各截一遍~~ → 已并进同一脚本（`dark_theme_applies` / `theme_screenshots` / `light_theme_restores`），截图落在走查输出目录的 `cases-light.png` / `cases-dark.png`。

## 8. 不做的事（边界）

- 不换 UI 框架、不引入新组件库（现有 Vue+Tailwind+token 足够）。
- 不为“现代”而重排信息架构：侧栏分组保留，只改命名/副标题/顺序（Blue Ocean 的教训：平行 UI 会被弃用）。
- 不复制任何 GPL/AGPL 代码；模式只吸收概念与交互约定。
- 不把样式改动混进功能批次提交；每批独立 commit，便于回滚。
- 不跑 `verify:ui:*`、不启动/重启用户已安装的桌面应用。

---

## 9. 实施记录（按批）

### A（2026-12-15）— 对比度 token、语义表格、重跑入口、状态播报

* `services/autotest/ui/src/style.css`：亮色 `--muted #5f6875`（5.64）、`--muted-2 #6b7280`（4.83）、
  `--accent-solid #3377bd`（白字 4.65，hover `--accent #2f6fb2` 5.20）、`--accent #2f6fb2`（文本 5.20）、
  `--success #15803d`（5.02）、`--line-strong #8a919c`（3.18）；暗色 `--muted-2 #8b929c`（5.71/5.32）、
  `--line-strong #626b77`（3.32）。新增全站 `:focus-visible` 焦点环与 `tr.state-row` 首格状态条。
  `--line` 仍是装饰性分隔线（1.24:1），不用于控件边界——92 处控件边框已从 `border-line` 换成 `border-line-strong`。
* 新组件 `components/DataTable.vue`（`th scope="col"`、排序按钮 `aria-sort`、`caption`、`#cell-<key>`/`#sub-row` 插槽）
  与 `components/dataTable.ts`；**用例 / 执行 / 运行记录**三页列表全部换成真表格（原 div/grid 与整行 `<button>` 退休）。
* `composables/useAnnounce.ts` + `components/LiveRegion.vue`（`role=status aria-live=polite`，挂 `App.vue`）；
  执行列表刷新、重跑、执行结束、运行审批/投递均调用 `announce()`。
* **重跑入口**：执行详情头部「重跑此用例」（`POST /cases/:case_id/run`，跳转到新执行），并补
  「所属用例 / 所属计划 / 通道」上下文行；执行列表保持行内链接进详情。
* 术语：「执行」按钮（用例页）统一改叫「运行」，与脚本页一致。
* 验收：对比度脚本全部达标；`node scripts/autotest-ui-check.mjs` **49 项**全绿（新增：`semantic_table_executions`、
  `live_region_present`、`header_click_sorts`、`rerun_from_detail`）；17 页截图已重拍。

### B（2026-12-15）— 应用内确认框、全局轻提示、筛选进 URL

* 新 `composables/useToast.ts` + `components/ToastHost.vue`（右下角堆叠最多 3 条；成功 4s，带撤销 9s，
  错误不自动消失并给「复制」按钮）；`App.vue` 挂载。
* 新 `components/ConfirmDialog.vue`（`role=dialog aria-modal`、标题动词化并复述对象名/数量、危险操作默认焦点「取消」、
  Tab 在按钮间循环、Esc 关闭并把焦点还给触发元素）。
* `Cases.vue` 的 14 处原生 `alert()`/`confirm()` 全部替换（grep 归零）：删除走确认框（「删除用例「待删用例」？」/
  「删除 N 条用例」），其余改轻提示；`Ctrl+N` 从只弹 alert 的占位改成真的打开新建对话框。
* 新 `composables/useListQuery.ts`（筛选 ⇄ `route.query`，150ms 防抖写回，默认值不进 URL，其他 query 保留，后退/前进回填）；
  用例筛选（module/priority/status/type）与执行列表（status/q）已接；刷新后筛选仍在。
* 验收：走查 **54 项**全绿（新增 `confirm_dialog_names_the_case`、`confirm_dialog_escape_cancels`、
  `confirm_dialog_deletes_and_toasts`、`filter_written_to_url`、`filter_restored_after_reload`）。
* 走查稳定性：脚本编辑器的 Python LSP websocket 在本构建里没有服务端（包里没 basedpyright），浏览器控制台会报一条
  `/ws/lsp/` 握手 404；编辑器本身已降级为「无 LSP」提示，走查把这条已知噪音从 console error 过滤掉。

### C（2026-12-15）— 状态三重编码、禁用原因、执行详情读数

* `Badge.vue`：左侧色条之外再加图标（success ✓ / danger ✕ / warn ⚠ / accent ● / neutral −），颜色不再是唯一载体；
  新增 `data-tone` 供走查与样式取用。
* 禁用按钮补原因（`:title`）：25 处「忙」态按钮统一成「处理中，请稍候」；流水线步骤按钮用
  `blocker(step.key) || (busy ? … : '执行这一步')` 说明前置步骤；`Knowledge/Cases/ProjectLayout` 三个无文字图标按钮
  补 `aria-label`/`title`（刷新文档、关闭用例详情、运行时信息）。
* 执行详情读数：通过/失败/跳过三块加图标（✓/✕/−），并在没有失败项时加一行「本次执行没有失败项。」
* 流水线副标题写清与「测试计划 / 运行记录」的分工。
* 走查新增：`badges_carry_icons`、`disabled_buttons_say_why`（流水线页 7 个禁用按钮全部有 title）。

### D（2026-12-15）— 命令面板与快捷键

* 新 `components/ProjectNavPalette.vue`（挂 `ProjectLayout.vue`）：`Ctrl/⌘+K` 打开跳转面板（输入过滤、↑↓ 选择、
  回车跳转、Esc 关闭），`?` 打开快捷键表，`g` + 字母（p/s/l/r/a/c/t/e/b/k/d/n）跳转；输入框/文本域内不触发。
  浏览器（Chromium）会把 Ctrl+K 当自己的搜索栏吃掉，走查用 `window.dispatchEvent` 验证，桌面端按键正常到达页面。
* 走查新增：`command_palette_jumps`、`shortcut_help_opens`、`g_sequence_navigates`；同时把两处时间相关的脆点修稳
  （同分钟重复触发若跨分钟则再点一次；`已删除 1 条用例` 同时出现在 sr-only 播报区与 toast，用 `.last()`）。
* 走查合计 **59 项**。
* ~~未做~~ → 已由下面「收尾三项」完成：列表「显示选项」、脚本/审批批量条、全站三档字号。

### 收尾三项（2026-12-15）— 显示选项、三档字号、脚本/审批批量条

* **列表「显示选项」**：新 `composables/useTablePrefs.ts`（按视图存 localStorage：`autotest:table:<view>`，
  存坏了退回默认，旧列 key 自动忽略，至少保留一列）+ `components/TableDisplayOptions.vue`
  （右上角「显示」按钮 → 行距 舒适/紧凑 + 每列复选 + Esc/点外部关闭）；`DataTable` 加 `density`
  （舒适 `py-2`、紧凑 `py-1`，表头 `py-2`/`py-1.5`）。执行页、运行记录、用例页三张表都接上。
* **三档字号**：`style.css` 定义 `--text-body: 13px / --text-meta: 12px / --text-micro: 11px`
  （不设 line-height，行高仍由各处的 `leading-*` 决定），26 个文件 475 处 `text-[13px]/[12px]/[11px]`
  换成 `text-body/text-meta/text-micro`（像素值不变，字号从此只有一处定义）；
  `body` 基准字号设为 `text-body`（只放 body，不放 html —— html 的字号是 rem 基准，改了会把全站
  padding/圆角一起缩 19%，走查实测 `py-1` 从 4px 变 3.25px 就是它）；`DataTable` 单元格补 `text-body`。
* **脚本 / 审批批量条**：`Scripts.vue` 加表头全选 + 每行复选 + 批量条（批量运行按单条的同一道门禁跳过
  未过门禁的；批量校验逐个 `check` 后 toast 汇总）；`Approvals.vue` 加卡片复选 + 全选 + 批量条，
  批量通过/驳回先过 `ConfirmDialog`（标题复述「通过 N 个卡点？」），逐条写回后 toast 汇总；
  轮询把已处理的条拿掉时，选择集合跟着清理。
* 验收：浏览器走查 **68 项**全绿，新增 `hide_column_removes_it`、`column_pref_persists`、
  `density_pref_persists`、`type_scale_three_steps`、`scripts_batch_bar_check/_clears`、
  `approval_fixture_run_created`、`approvals_batch_asks_first`、`approvals_batch_applied`。
* 另注：同 checkout 另一会话在 `Pipeline.vue` 有进行中改动，该文件的字号类名替换留在工作区未随本次提交。

### 第二轮收尾（2026-12-15）— 剩余清单逐条清掉

* **最后一处原生 `alert()`**：`Home.vue` 创建项目失败改走 `toast.error`（带原因），全仓 `alert()/confirm()` 归零。
* **禁用原因补齐**：执行详情「取消执行」、Home 确认删除（说明要先输入项目 id）、知识库分块翻页（首/末页）、
  脚本编辑器「校验」、阶段页提示词「查看/编辑」「保存本项目规则」「恢复内置」（内置态下说清为什么不能恢复），
  走查在阶段页展开提示词块后实测 1 个禁用按钮、0 个缺 title。
* **筛选进 URL**：`Defects.vue` 状态筛选改走 `useListQuery`（服务端过滤 + URL 还原）；
  `Runs.vue` 新增状态分段筛选（全部/进行中/待审批/已完成/失败）并写进 `?status=`，与 `?run=` 深链互不干扰。
* **反馈统一**：新 `composables/useFeedbackRef.ts` —— 视图里原有的 `message` / `error` ref 仍可读写
  （`announce(message.value)` 不受影响），但每次赋值就弹一条全局 toast；文案含「失败/错误/无法/未通过…」自动按失败处理
  （常驻 + 可复制）。**14 个视图**（Approvals/Defects/DutContract/Pipeline/Plans/Reports/RequirementUpload/Runs/Scripts/
  Stages/ExecutionDetail/Executions/Overview）的页内提示条全部撤掉，表单字段级校验仍留在字段旁边。
  计划页把「名称为空」「这一分钟已触发」两条从成功条改判为失败/拒绝提示。
* **语义表格再扩两页**：`Scripts.vue`（选择/脚本/断言/门禁/关联用例/操作）与 `Defects.vue`
  （选择/缺陷/严重度/状态/最近/操作 + 展开摘要与复现的 `#sub-row`）改用 `DataTable`；
  `DataTable` 新增 `#head-<key>` 表头槽（用来把表头换成全选复选框）；两页都接了显示选项（列显隐/行距）。
  现在语义表格覆盖 5 页：用例、执行、运行记录、脚本、缺陷。
* **保留卡片/表单布局的页面**（不强行换表）：审批（人工卡点要读整段 prompt）、测试计划、知识库、被测件契约、
  需求上传、设置 —— 它们不是表格型数据，结构本身已有标题与按钮语义。
* 验收：浏览器走查 **75 项**全绿（新增 `defects_use_semantic_table`、`defects_filter_in_url`、
  `defects_filter_restored`、`runs_filter_in_url`、`runs_filter_restored`、`scripts_use_semantic_table`、
  `stages_disabled_buttons_say_why`）。

### 第三轮（2026-12-21）— 键盘 / 缩放 / 主题走查接上（§7.4、§7.5）

* **走查新增 12 项**（`scripts/autotest-ui-check.mjs`，总共 **87 项**）：
  `no_positive_tabindex`、`keyboard_tab_reaches_controls`（连按 12 次 Tab，全部可见控件）、
  `keyboard_focus_ring_visible`（12/12 有 2px 焦点环）、`palette_opens_with_focus`、
  `palette_escape_restores_focus`、`help_opens_with_focus_inside`、`help_escape_restores_focus`、
  `no_horizontal_scroll_1024`、`no_horizontal_scroll_640`（200% 缩放等效视口，查总览/用例/执行/运行四页）、
  `dark_theme_applies`、`theme_screenshots`、`light_theme_restores`。
  Ctrl+K / `?` 走 `window.dispatchEvent(new KeyboardEvent(...))`：Chromium 把 Ctrl+K 当自己的快捷键，
  真按键到不了页面监听器。
* **走查抓出的两个真缺陷（已修）**：
  1. **200% 缩放时每页都被撑宽**：640 CSS px 视口下 `document.documentElement.scrollWidth = 740`；
     元凶是底部环境状态栏（`h-7 … flex items-center px-4 gap-4`，`flex-shrink-0`）不换行也不收缩，
     最小内容宽 740。改 `min-h-7 … flex-wrap … gap-x-4 gap-y-1 py-1`，单行时高度不变，窄宽换行。
     修前 `no_horizontal_scroll_640` 红（`overview 740>640, cases 740>640, executions 740>640, runs 740>640`），修后绿。
  2. **浮层关闭后焦点掉到 body**：`ProjectNavPalette.vue` 的 Ctrl+K 面板与 `?` 快捷键表打开时记不住
     打开前的焦点元素，关闭后（Esc / 点遮罩 / 关闭按钮）焦点没了落点；`?` 表打开时也不把焦点收进弹层。
     改为记 opener（`rememberFocus`）、`?` 表打开时把「关闭」按钮聚焦、关闭时 `restoreFocus` 还回去。
* 验收：`AUTOTEST_UI_CHECK_BIN=C:/Pi/build/target-dev/debug/pi-autotest.exe node scripts/autotest-ui-check.mjs`
  → `UI CHECK OK (87 checks)`；`vue-tsc -b` + `vite build` rc=0；深色用例页截图人眼复核（读得出、无白块、无裁切）。

### 第四轮（2026-12-21）— 用例页 §4.3 的遗留三处

* **统计条变成真筛选**：`真断言 / 骨架 / 无脚本` 三档由 `<span>` 改成带色块的 `button`
  （`aria-pressed` + `title` 说明再点一次取消），新增 `filters.script`（`useListQuery` 末尾加，
  不动四个下拉的次序），点击写入 `?script=asserted|skeleton|none`，刷新/深链还原；
  后端的 `missing` / `none` 两态在界面上都归「无脚本」。
* **行首 3px 色条有图例**：三档按钮自带同色色块，紧跟一句 `行首色条＝断言状态`（带 `title` 写清三色对应）。
* **措辞统一**：详情抽屉里跑用例的按钮 `执行` → `运行`（行内的按钮此前已是「运行」，只有抽屉没跟上）。
* 走查新增 6 项（共 **93 项**）：`cases_state_filter_applies`（点「骨架」后行数＝计数、行内断言都是骨架、
  只有这一个按钮 `aria-pressed`）、`cases_state_filter_in_url`、`cases_state_filter_restored`、
  `cases_state_filter_toggles_off`、`cases_row_tone_bar`（图例文案 + 每条 `tr.state-row` 首列确有 inset 色条）、
  `cases_detail_says_run`（抽屉里有「运行」、没有「执行」）。为了三档都有数据可分，走查在检查前
  额外 POST 一条无脚本用例——原先只有一条骨架用例，`0/2` 或 `1/1` 都筛不出差异。
  踩坑：`button[aria-pressed="true"]` 会连右上角主题切换（「跟随系统」）一起数进去，断言只认三档标签。
* 验收：`UI CHECK OK (93 checks)`；`vue-tsc -b` + `vite build` rc=0；用例页浅色截图人眼复核（三档按钮 +
  图例在一行、不挤不折）。

### 第五轮（2026-12-21）— 执行详情 P0 #11（顺带修一个引擎缺陷）

* **头部说人话**：所属用例从编号 `case_…` 换成用例名（`autotest.cases.list` 映射，要不到退回编号，
  `title` 保留编号）；执行器与通道从头部移进「技术详情」。
* **技术词收进折叠区**：`replay 命中 · 模型调用` 原本挂在主界面上只有 `title` 提示，现在进
  `<details>`「技术详情」（默认收起）：执行编号 / 执行器 / 通道 / 开始 / 结束 / 耗时 / replay 命中（次数）/
  模型调用 / 事件数，底部一句白话解释两者含义。
* **正向收尾**：步骤区下方加 `EmptyState`「本次执行没有失败项」+ 通过/跳过计数 + 两个下一步
  （重跑此用例、打开用例列表）。**只在 `runStatus === 'pass'` 时出现**——最初写成 `counts.fail === 0`，
  结果「无法执行」（fail 也是 0）的执行也显示这句话，自相矛盾，截图复核时抓到后改掉。
* **状态词统一**：头部徽标补 `无法执行`（原先落到 `runStatus` 显示英文 `error`）；步骤徽标 `pass/fail/skip/running/unavailable`
  全部译成 通过/失败/跳过/运行中/无法执行。
* **引擎缺陷（根因）**：适配器通道把适配器的 `message`（「http 适配器看到脚本 …」）无视状态写进
  `case.end.failure`，于是**绿灯的执行详情页下方多出一条红色「失败原因」横幅**。
  `crates/autotest-core/src/exec/adapter.rs` 改为 pass 时 `case.end.failure = null`
  （说明仍留在 `step.end.detail.message`，`execution_cases.error_message` 行为不变，command/python 通道本来就这么做）。
  页面也加了防线：`failure` 只在 `fail/error/unavailable/cancelled` 时取，旧数据同样不画红条；
  「无法执行」的横幅文案改为「未能执行的原因」。
  新增 Rust 回归：`flow_tests.rs` 的 `case_end_failure` 助手，suite_2（command 适配器通过）与
  suite_3（http 适配器通过）各断言 `case.end.failure == None`。
* 走查新增 8 项（共 **101 项**）：`execution_detail_names_case`、`execution_detail_tech_details_folded`、
  `execution_detail_tech_details_explains`、`execution_detail_step_badges_chinese`、
  `execution_detail_positive_only_when_passed`、`execution_detail_positive_closing`、
  `execution_detail_unavailable_explained`、`execution_passed_fixture_exists`。
  踩坑：走查在详情页点「重跑」时，前面的步骤接入检查已经把 exec 适配器指向不可达的 mcp 目标，
  所以重跑结果常常是「无法执行」而不是「已完成」——断言必须按状态分支，正向收尾那条另找一条真正的
  已完成执行（`passed > 0`）去验。
* 验收：`UI CHECK OK (101 checks)`；`cargo fmt --check -p autotest-core` 干净（顺带把 `exec/mod.rs` 一处
  陈旧换行格式化）；`cargo test -p autotest-core` 的 `a_command_exec_adapter_reads_the_script_and_answers_with_json`
  与 `http_and_mcp_adapters_can_take_a_step_over` 通过；`cargo clippy -p autotest-core --all-targets` 无 error；
  执行详情三态（已完成 / 失败 / 无法执行）逐页截图人眼复核。

### 第六轮（2026-12-21）— P2 打磨三件（#14 空状态 CTA、#15 图标按钮、#16 流水线口径）

* **#14 空状态都给下一步**：18 处 `<EmptyState>` 里原本只有 1 处带 action 槽。逐页补上真动作（都接已有
  处理器/路由，没有新接口）：
  - `Home` 新建项目 → `createDialogOpen`；`Cases` 有筛选时「清空筛选」、空库时「新建用例」；
    `Scripts`「新建脚本」→ `createScript`（顺手加了 `creating` 重入锁，按钮转「新建中…」）；
  - `Knowledge`「导入文件」、`RequirementUpload`「选择文件」→ `fileInput.click()`；
  - `Executions` 有筛选时「清空筛选」（新增 `clearExecFilters`，状态回「全部」并清搜索词）、空库时「去流水线第 ⑥ 步」；
    `Defects` 有筛选时「看全部缺陷」、无筛选时「看执行记录」；
  - `Approvals`「看运行记录」、`Reports`「去运行记录」、`Runs`/`DutContract`/`Overview` 两处「去流水线第 ①/⑥ 步」；
  - `ExecutionDetail` 只看失败时「关掉「只看失败」」；`Plans` 空态「填写计划名称」把光标送到上面的名称输入框。
  - 两处**报告型面板**故意不给动作（`Overview`「没有未关闭的缺陷」、`Plans`「没有 flaky 用例」），写进
    `apps/desktop/test/autotest-workbench-empty-states.test.mjs` 的白名单并写明理由（白名单失效会红）。
    该测试是机械守卫：每个 `<EmptyState>` 必须有 `hint`，且要么带 `#action` 要么在白名单。
* **#15 图标按钮两个都要**：运行时扫描 14 页，未命名图标按钮 0 个，但有两个只带一半——
  `ProjectLayout` 通知铃铛只有 `title`（补 `aria-label="待审批的运行"`）、`ToastHost` 关闭按钮只有
  `aria-label`（补 `title="关闭通知"`）。走查新增 `icon_only_buttons_named`：每页把无文字、含 svg 的
  `button` 挑出来，要求 `aria-label` 与 `title` 都在。
* **#16 流水线页头**：副标题改成「一次性走完 7 步：资料入库 → 解析需求 → 设计用例 → 评审用例 → 生成脚本 →
  执行 → 出报告……产物落库；定时或单条触发去「测试计划」，历史记录在「运行记录」」（原先只列了 6 个阶段名，
  漏了「评审用例」）。走查新增 `pipeline_subtitle_explains_scope` 钉住「7 步 / 测试计划 / 运行记录」三词。
* 验收：`UI CHECK OK (103 checks)`；`node --test` autotest 全组 **140**（新增空状态 3 条）；`vue-tsc -b` +
  `vite build` rc=0；新项目空态探针（cases / plans / runs / scripts / bugs / knowledge / reports 七页）
  逐页读到动作按钮：`["新建用例"]`、`["填写计划名称"]`、`["去流水线第 ① 步"]`、`["新建脚本"]`、
  `["看执行记录"]`、`["导入文件"]`、`["去运行记录"]`。

### 第七轮（2026-12-21）— P1 #10 状态编码统一：全站一份状态词典

* 新增 `services/autotest/ui/src/lib/status.ts`：十张表（`RUN_STATUS`、`RUN_STEP_STATUS`、`RUN_RESULT`、
  `EXECUTION_STATUS`、`CASE_STATUS`、`REVIEW_STATUS`、`BUG_STATUS`、`BUG_SEVERITY`、`SCRIPT_STATE`、
  `PLAN_STATUS`），每项 `{ label, tone }`；`styleOf()` / `labelOf()` 查不到时退回原词 + `neutral`。
  徽标图标由 `Badge.vue` 按 tone 给，所以「颜色永远不是唯一载体」在词典层面就成立了。
* 收掉的页面私有方言（都是删掉、改成查词典，不是包一层新表）：
  - `Runs.vue` 的 `STATUS_LABELS` / `STEP_LABELS` / `statusLabel` / `statusTone` / `stepTone`；
  - `Overview.vue` 的 `RUN_LABEL` / `runTone` / `bugTone`；`Reports.vue` 的 `STATUS_LABELS` 与行内三目；
  - `Defects.vue` 的 `STATUS_LABELS` / `SEVERITY_LABEL` / `statusTone` / `severityTone` / `severityLabel`；
  - `Executions.vue` 的 `statusTone`；`ExecutionDetail.vue` 的 `statusLabel` / `stepStatusLabel` / `toneName`；
  - `Cases.vue` 的三处 `script_state` 行内三目与 `reviewStatusMap`（评审结论改用 `Badge`）；
  - `Scripts.vue` 的 `assertionTone` / `assertionLabel`；`Plans.vue` 的计划状态徽标与 flaky 运行小标签（后者
    原先是纯色 span，改成带图标的 `Badge`）；`Pipeline.vue` 的 `statusLabel` 兜底原样返回英文枚举。
* **同一状态两套说法被合并**：`waiting_human` 在「运行记录」是「待审批」、在总览是「待人工确认」，统一取
  运行记录侧的「待审批」（和侧栏「待审批」页一致）；运行中步骤 `running` 统一叫「执行中」（执行详情原先叫「运行中」）。
* 机械守卫：`apps/desktop/test/autotest-workbench-status-vocabulary.test.mjs`（4 条）——词典表齐全、每条
  label 是中文且 tone 合法、页面不许再定义 `STATUS_LABELS`/`RUN_LABEL`/… 之类私有表、凡 `:tone` 绑定到
  `.status`/`.severity`/`.assertion_state`/`.verdict` 的 `Badge` 必须引 `@/lib/status`。走查新增
  `status_badges_encoded`：14 页里每个 `span[data-tone]` 都要有 svg 图标且文案不是裸英文枚举。
* 验收：`UI CHECK OK (104 checks)`；`node --test` autotest 全组 **144**（新增 4 条）；`vue-tsc -b` + `vite build` rc=0。

### 第八轮（2026-12-21）— P0 #3 重跑入口补齐：执行列表行内「重跑」

* **新 `lib/rerunRules.ts`（纯规则）+ `lib/rerun.ts`（IO）**：一次执行覆盖哪条用例只记在事件里
  （`run.start.caseIds`，旧记录退回事件上的 `caseId`），所以「重跑」= 取事件里的用例编号 → 调已有的
  `POST /cases/:id/run`。运行在 `lib` 里收成一份 host/HTTP 双通道，执行详情、执行列表、用例页三处共用
  —— 用例页原先自己写的那份发布请求也改走这里。**没有新增接口、没有改数据库**。
* **执行列表加「操作」列**：每行一个带图标的「重跑」按钮（`title` 写清「把执行 #N 里的用例再跑一遍」），
  跑的时候变「重跑中…」并禁用防重投；跑完刷新列表、toast `已重跑用例：通过（新执行 #5）`、读屏同步播报，
  新生成的执行行 `data-fresh="true"` 闪一次底色（3.6s，`prefers-reduced-motion` 下不闪）。若新行被排序/翻页
  挡住，视图自动拨回能看见它的位置。`DataTable` 为这加了一个 `fresh` 行标记 prop。
* **执行详情**：原来的「重跑此用例」不再自己拼请求，改走同一个 helper；事件里有几条用例就依次重跑几条。
* **运行记录页不加重跑**：一次工作流运行由 7 步产物组成，没有「再跑一遍这次运行」的接口语义（要重跑是去重跑
  某一步，已在流水线步骤卡上）；照实写进文档而不是给个点了会错的按钮。
* 机械守卫：`apps/desktop/test/autotest-workbench-rerun.test.mjs`（6 条）——直接 import `rerunRules.ts`
  测规则（`caseIds` 优先、旧记录回退、去重保序、无用例返回空、新执行号过滤非数字、判定词），并禁止任一
  `.vue` 自己 POST `/cases/:id/run`。原 `autotest-workbench-host-reads.test.mjs` 里三处「页面源码含
  `/cases/.../run`」的断言随请求下沉到 lib 改为断言 `lib/rerun.ts` 保留 host+route 双通道。
* 验收：`UI CHECK OK (105 checks)`（新增 `executions_row_rerun`：点行内重跑 → 新执行行出现且
  `data-fresh` 只有一行 + toast 含「已重跑用例」）；`node --test` autotest 全组 **150**；`vue-tsc -b` +
  `vite build` rc=0。
* 踩坑：`node scripts/autotest-ui-check.mjs` 被终端工具提升为「后台进程」时（超 600s 上限）会立刻以
  `stdin is not a tty` 退出——走查必须在前台 600s 内跑完，日志写到 scratch 而不是 `$TMPDIR`。
  另：本批没有改任何颜色 token，对比度脚本不再存在于 scratch（已被清理），改用「沿用 toast 同款
  `bg-accent-soft + text-fg` 组合」作为依据。

### 第九轮（2026-12-21）— P1 #7 收尾：灰按钮说清原因，流水线把原因写在卡片上

* **静态扫描先量一遍**：`node` 脚本按「引号感知」的 tag 解析数全仓 `:disabled` 控件 —— 57 个，
  12 个没有 `title`（其中 2 个是假阳性：`:title="page <= 1 ? …"` 里的 `<=` 会被普通正则截断，
  所以守卫测试也按引号走）。
* **11 个缺 `title` 的控件补齐**（都写着「什么时候灰、为什么」两态文案）：后端遮罩「重启后端」、
  表格显示选项最后一列的复选框、用例页批量改优先级下拉与导入文件选择、缺陷/脚本页全选复选框、
  执行详情「重跑此用例」、脚本页「新建脚本」、阶段页的「命令 / 服务地址」与「超时」两个输入框。
* **流水线步骤卡加可见原因行**：`还不能执行：` 接 `blocker(step.key)` 的返回值（带 `Lock` 图标），跟着
  `stepSummary` 在同一张卡里 —— 之前原因只写在按钮 `title` 里，读屏和触屏都读不到（#7 原话要的
  就是这行可见文字）。禁用条件与文案仍是同一个 `blocker()`，不会分叉。
* **守卫**：`apps/desktop/test/autotest-workbench-disabled-reasons.test.mjs`（3 条）——① 全仓 `.vue`
  模板里任何带 `disabled`/`:disabled` 的元素必须有 `title`/`:title`（脚本自己按引号切标签，避免
  `<=` 截断误报）；② `Pipeline.vue` 真的渲染了可见原因行，且按钮禁用与原因同源；③ 走查脚本里存在
  对应断言名。走查新增 `pipeline_blocked_steps_show_reason`：新项目 7 张步骤卡全部被 `blocker()`
  拦住，断言 7/7 卡片的可见文本里都有 `还不能执行：…`。
* 验收：`UI CHECK OK (106 checks)`（新断言 detail `{"blocked":7,"explained":7,"sample":"01 资料入库 … 还不能执行：先上传项目资料"}`）；
  `node --test` autotest 全组 **153**（150 → 153）；`vue-tsc -b` + `vite build` rc=0。

### 第十轮（2026-12-21）— P2 #12 收尾：执行详情按 `f` 循环跳失败步骤

* **新 `lib/failJump.ts`**：`failedSteps(steps)`（口径与「只看失败」筛选一致：`status !== 'pass'`，
  跳过 / 无法执行 / 还没跑完都算"得看一眼"）与 `cycleIndex(current, total)`（环形，末条再按回第一条；
  空集合 -1；游标越界归 0，因为重跑后步骤列表会换掉）。
* **`ExecutionDetail.vue`**：全局 keydown 认 `f`（不带 Ctrl/⌘/Alt、焦点不在 input/textarea/select/
  contenteditable、没有 `role=dialog[aria-modal=true]` 浮层开着）；命中后把目标步骤从折叠区展开、
  `scrollIntoView({block:'center'})`、把焦点交给步骤头按钮，并 `announce('失败步骤 2/2：…（跳过）')`。
  步骤行加 `data-step-id` / `data-failed` 两个稳定把手（避免用标签文本定位）。步骤区头部在有失败时
  显示「按 f 跳下一个失败（N 个）」，`?` 快捷键表也补了这行（不然没人知道有这个键）。
* **走查夹具**：引擎是「一个脚本一条执行、一条执行一个步骤」，所以走查里按 `execution_events` 的结构
  直接写一条三步骤执行（通过 / 失败 / 跳过）当夹具（和 scripts 行一样，写的是引擎留下的同一个库）；
  断言 `execution_detail_f_cycles_failures` 连按三次 `f`：`step_b 1/2 → step_c 2/2 → step_b 1/2`，
  每次都落在一个 `data-failed` 行里、live region 报出序号、页面有那条提示。
* 踩坑：中途改用例夹具（为凑两次失败挂两个脚本）后，`case_edited_from_ui` 红了 —— 用例列表按新建在前
  排，`getByRole('button', { name: '编辑' }).first()` 点到的是新用例。结论：**别往走查库里多插用例**，
  多步骤执行直接写事件夹具；真要改那条断言得把它收窄到行内（`tr` 过滤）。
* 验收：`UI CHECK OK (108 checks)`（原 106 + 夹具记录 + 新断言；detail 见上）；
  `node --test` autotest 全组 **157**（153 → 157）；`vue-tsc -b` + `vite build` rc=0。

### 第十一轮（2026-12-21）— P1 #9 最后一块：执行列表批量条（批量重跑）

* 之前只有用例/缺陷/脚本/审批有批量条，执行页「一次一条」，失败清单挨个点重跑。
  现在执行列表加上和脚本页同一套：**勾选框列**（表头「选择本页的执行记录」= 当前页全选，
  半选有 indeterminate）、选中后出现 `已选 N 个 · 批量重跑 · 清空选择` 条。
* **为什么按当前页全选**：跨页全选会把看不见的记录也重跑一遍，用户没法核对。
  换筛选/搜词就清空选择（`watch(listQuery)`），否则筛掉的记录会被悄悄重跑。
* `rerunRow` 拆成 `rerunOne`（单条，抛错给调用方）+ `afterRerun`（刷新列表 / 新行闪一次 /
  必要时拨回能看见它的页）：单条与批量共用，批量串行跑、逐条捕获异常，最后用
  `batchRerunSummary(total, created, failed)`（在 `lib/rerunRules.ts`，有单测）给一句汇总 ——
  只要有一条没成功就按错误提示报，不写「已重跑 3 次」让人以为全成。
* 走查：新增 `executions_batch_rerun`（勾一行 → 批量重跑 → 服务端真出现更大的执行号 →
  live region 有 `已重跑 1 次执行，新生成 #7` → 批量条消失）。顺带修了既有断言
  `executions_row_rerun` 的一个脆弱点：它读 `tbody tr td:first-child` 当执行号，加了勾选列后
  第一列不再是执行号 → 改成从行内 `/executions/<id>` 链接读 id。
* 自己踩的坑（修掉了，也加了守卫）：拆 `rerunOne/afterRerun` 时把 `loadExecutions(true)` 只挪进
  批量分支，单条重跑不再刷新列表 —— 走查 `executions_row_rerun` 超时 45s 抓出来的。守卫：
  `autotest-workbench-rerun.test.mjs` 新增两条断言，`rerunRow` 与 `rerunSelected` 都必须经过
  `afterRerun(`。
* 验收：`UI CHECK OK (109 checks)`（新 detail `{"beforeBatch":6,"batchCreated":[7],"live":["","已重跑 1 次执行，新生成 #7"],"batchButton":false}`）；
  `node --test` autotest 全组 **159**（157 → 159）；`vue-tsc -b` + `vite build` rc=0。

### 第十二轮（2026-12-21）— 对比度验收从 scratch 脚本变成仓内规则（顺带补三处掉到 AA 以下的 token）

* 起因：§7 第 1 条要跑的 `autotest_contrast.py` 早被 scratch 清理，验收清单指向一个不存在
  的文件 —— 等于"对比度这条回归其实没人守"。现在规则在 `scripts/autotest-ui-contrast.mjs`
  （读 `style.css` 的 `:root` / `.dark`，按组件真实组合核对 **54 对**，任一不达标退出码 1），
  并被 `apps/desktop/test/autotest-workbench-contrast.test.mjs` 4 条代入 `node --test`。
* 新脚本一跑就抓到 **3 处真的低于 AA**（都是改前基线没覆盖到的组合）：
  - `--danger` 亮色 `#dc2626` on `--danger-soft #fef2f2` = **4.41:1**（危险徽标 / 批量条）→ 改 `#d02020`，4.91:1；
  - `--line-strong` 亮色 on `--surface-3` = **2.89:1**（用例页激活筛选项 `bg-surface-3 ring-line-strong`）→ 改 `#848b96`，3.12:1；
  - `--line-strong` 暗色 on `--surface-3` = **2.77:1** → 改 `#687280`，3.07:1。
  三处都是小步挪色，不动结构、不动语义；改完 54 对全绿。
* 豁免项只报告不评分：`--line` 1.24:1、`--line-soft` 1.10:1 —— 装饰性分隔线不归 WCAG 1.4.11 管，
  控件边框（`--line-strong`）才要 ≥3。
* 守卫的防作弊那一半：单测要求每个 pair 的门槛只能是 4.5 或 3（不许悄悄调低），并点名要求
  这次真出过问题的 5 个组合必须在表里（正文/主按钮/元数据 on surface-2/控件边框 on surface-3/危险徽标），
  否则"删掉最难的几对让它变绿"也算通过。
* 验收：`CONTRAST OK (54 pairs)`；`UI CHECK OK (109 checks)`（token 改了，走查重跑确认无回归）；
  `node --test` autotest 全组 **163**（159 → 163）；`vue-tsc -b` + `vite build` rc=0。

### 第十三轮（2026-12-21）— 截图对照也收回仓内（`scripts/autotest-ui-shots.mjs`）

* 上轮把对比度收回仓内后，§7 里还剩一条指向 scratch：`autotest_ui_shots.mjs` 同样已被清理。
  现在 `scripts/autotest-ui-shots.mjs` 在仓内：自带沙箱 `pi-autotest`（独立端口 4211 + 独立数据目录，
  不碰已装实例），按公开 API + `data.db` 脚本夹具播一份项目（3 用例 / 3 命令脚本 / 1 计划 / 1 台架 /
  1 条待审批 / 1 份 md 资料 / 1 次执行），在 1440×900 下设 `autotest-theme` 逐页截图，产出
  `*.png` + `manifest.json`（页名、路由、字数、字节、sha256）；`--theme dark` 换暗色，
  `--out <dir>` 指定输出，`--compare <dirA> <dirB>` 列出两次之间真的变了的页。
* **截图不是「拍完就完」**：每页记 `chars` 与是否含 `接口不存在/加载失败/…`，并监听 pageerror /
  console error（忽略编辑器那条良性的 `/ws/lsp/` 连接失败）——任何一页报错或空白就整轮退出码 1，
  避免「截了一张报错页当对照组」。
* 守卫：`apps/desktop/test/autotest-workbench-shots-script.test.mjs`（3 条）——路由表里每个页面
  都必须在截图清单里（新增页面忘了加截图会红）、必须保留 manifest / pageerror / `--compare` /
  沙箱数据目录、以及 review 里不能再出现 scratch 路径。
* 踩坑：默认端口一开始取 4190，本机上服务日志写着 `backend ready on 127.0.0.1:4190` 但 `fetch` 一直
  `TypeError: fetch failed`（同参数换 4192/4193/4195 立即 200）——端口 4190 在这台机器上不可用，
  换成 4211 正常；以后再遇到「日志说 ready 但连不上」，先换端口复现一次再查代码。
* 验收：`node scripts/autotest-ui-shots.mjs` → `SHOTS OK (18 pages)`（18 页，0 报错，最短 141 字）；
  `--theme dark` 同样 18 页；`--compare light dark` 正确列出 18 页 bytes 变化；
  `node --test` autotest 全组 **166**（163 → 166）。

### 第十四轮（2026-12-21）— §4.2 补「改后实测」对照表，并把它钉在测试上

* 之前 §4.2 只有 2026-12-15 的**改前基线**，读者要翻到 §9 才知道改完到底是多少。
  现在同一节里并排两张表：改前基线 + **改后现行值**（从 `node scripts/autotest-ui-contrast.mjs`
  的输出抄的 12 行，亮/暗各一列，含「装饰线豁免」的说明与三处 token 微调出处）。
* 为了不让这张表重演「文档写了、代码变了、没人发现」：`autotest-workbench-contrast.test.mjs`
  新增第 5 条，把表里每个 `x.xx:1` 拿去对脚本当前算出的比值集合（豁免项也算，所以 1.24/1.33
  这两个装饰线数字同样要对得上），对不上就报「§4.2 quotes ratios the current tokens no longer produce」。
* 顺带把脚本的豁免项输出改成**分亮/暗两行**（之前只算了亮色，暗色 `--line` 的 1.33:1 表里有、脚本
  没算，测试就卡在这一条上）。
* 验收：`CONTRAST OK (54 pairs)`；`node --test` autotest 全组 **167**（166 → 167）。

### 第十五轮（2026-12-21）— 运行记录页补批量动作（先把语义说清：这里没有「重跑」）

* **语义先定**：一次「运行记录」是流水线七步的产物，不是可重放单元（§9「第八轮」已按这条给流水线
  步骤卡加重跑、没给运行记录加重跑）。所以运行记录页这一轮加的**不是**「重跑」，而是把它的两个既有
  单条动作 ——「执行用例」（`POST /workflow/runs/:id/execute`）与「生成报告」（`.../report`）——
  做成可批量：勾选列（表头全选 = 当前列表全部可见行，运行页一次取 50 条、本来就没有分页）+
  `已选 N 个 · 批量执行用例 · 批量生成报告 · 清空选择` 条；换状态筛选就清空选择。
* **单条与批量共用一条路**：把原来内联在 `startExecution` / `generateReport` 里的请求提成
  `executeRunCore` / `generateReportCore`（返回摘要、失败往上抛），单条按钮与批量循环都调它们；
  批量串行跑、逐条 catch，最后用 `batchOutcomeSummary(kind, total, failed)`（新文件
  `lib/batchOutcome.ts`）给一句汇总 —— 只要有一条没成功就按错误提示报（如「已投递执行 2 个，
  1 个没成功」），全失败则报「选中的 N 个运行都没能投递」。
* **走查**：新增 `runs_batch_action_reports_outcome`（勾一条 → 批量执行用例 → live region 报出
  「选中的 1 个运行都没能投递…」——走查里那条 run 只跑过 prd-parse、没有脚本，所以走的是失败分支，
  正好证明失败分支也会被如实报出来；随后批量条消失 = 选择已清空）。
* **单测**：`apps/desktop/test/autotest-workbench-batch-runs.test.mjs`（4 条）——三种汇总
  （全成/部分/全败）各两条动作，加页面接线守卫（有勾选列与两个批量按钮、换筛选清空选择、单条与批量
  都经过 `*Core`）。
* 验收：`UI CHECK OK (110 checks)`；`node --test` autotest 全组 **171**（167 → 171）；
  `vue-tsc -b` + `vite build` rc=0。

### 第十六轮（2026-12-21）— 重试账本可见：执行列表/详情说得出「第几次尝试」

* 起因是一条**跨到产品语义**的缺口（所以同时记在 `autotest-framework-adoption.md` §16）：A5 早已把
  「第几次尝试」写进 `execution_cases.attempt`，JUnit 也带 `attempt="3"`，但界面读不到 —— 重试出来的
  兄弟执行在列表里长得一模一样，计划页的 flaky 名单说「这条偶尔坏」，却没有地方能看出它是第几次才过的。
* 读侧收成一份：`crates/autotest-db/src/attempts.rs`（`attempts_by_execution` / `attach`，取
  `MAX(attempt) GROUP BY execution_id`，默认 1；库里没有该列时返回空表不报错），引擎两条读
  （`GET …/executions`、`exec::execution_with_events`）与 host 两条读（`autotest.executions.list/get`）
  都调它 —— 桌面与引擎自托管页形状一致。
* 界面：执行列表「执行号」后 `第 N 次` 小牌、执行详情头部 `第 N 次尝试`，**只在 `attempt > 1` 时出现**。
* 覆盖：`autotest-db` 2 条、`host-core` 1 条、engine flow 1 条（`?max_attempts=2` → 列表 1/2、详情 2）、
  走查 `execution_attempt_visible`（detail 实测 `attemptsOnWire=[1,2]`，列表行文本含「第 2 次」）。
* 验收：`UI CHECK OK (111 checks)`；`node --test` autotest 全组 **173**（171 → 173）；
  `cargo-dev test -p autotest-core --locked a_retried_run_reports_its_attempt` 1 passed；
  `cargo-dev test -p autotest-db --locked attempts` 2 passed；`cargo-dev test -p host-core --locked
  autotest::executions` 1 passed；`vue-tsc -b` + `vite build` rc=0。

### 第十七轮（2026-12-22）— 重试预算从计划下到单条用例运行

* 起因：重试此前只在**计划触发**（`plan.max_attempts`）与脚本跳转接口
  （`POST /scripts/:id/run?max_attempts=N`）上有，用例页的「运行」只跑一次 —— 一条
  偶发失败的命令用例只能手动连点。产品侧记在 `autotest-framework-adoption.md` §16。
* 规则收成一份：`crates/autotest-db/src/attempts.rs` 增 `should_retry(status, attempt, budget)`
  与 `stamp(conn, execution_id, attempt)`，并把上限 `MAX_ATTEMPTS_CEILING = 5` 放这里；
  引擎 `workflow::retry` 与 host `autotest::executor::run_case` 都调它 —— 一条循环、一处写入，
  「第 N 次尝试」在计划触发与用例运行里含义相同（只重试 `fail`/`error`，pass/skip/unavailable 不再重试）。
* 通道：引擎 `POST /cases/:id/run?max_attempts=N`（返回 `max_attempts` 与 `runs[].attempt/attempts_used`）；
  host RPC `autotest.cases.run` 收 `maxAttempts`（默认 1，老行为不变）。
* 界面：用例页工具栏「失败重试」下拉（1/2/3 次，存在 `autotest:case-retry-attempts`，夹到 1..3），
  运行后若真重试过则在提示里带「（第 2 次尝试才出结果）」；执行页的重跑与详情的「重跑此用例」
  共用同一个偏好，避免「运行」与「重跑」两条读心不一的预算。
* 覆盖：`autotest-db` +2 条（`stamp` 补列、`should_retry`）、engine flow 1 条
  （`a_case_run_can_budget_retries_and_reports_the_attempt`）、host 1 条（预算 2 时通过脚本不重跑、
  失败脚本 attempt=2 且账本 1/2）、`autotest-workbench-retry-budget.test.mjs` 4 条、走查
  `cases_retry_budget_applies`（选 2 次 → 新执行 attempt=2、提示含「第 2 次尝试」、localStorage=2）。
* 顺带修了走查里 `select` 下标依赖：工具栏多一个下拉后 `page.locator('select').nth(1)` 指向了模块而不是
  优先级，改成按 「优先级」标签定位（`filter_written_to_url` / `filter_restored_after_reload` 仍绿）。
* 验收：`UI CHECK OK (112 checks)`；`node --test` autotest 全组 **177**（173 → 177）；
  `cargo-dev test -p autotest-db --locked attempts` 4 passed；`cargo-dev test -p autotest-core --locked
  a_case_run_can_budget_retries` 1 passed；`cargo-dev test -p host-core --locked autotest::executor` 6 passed；
  `vue-tsc -b` + `vite build` rc=0。

### 第十八轮（2026-12-22）— flaky 名单从「结论」变成「能点开的证据」

* 起因：§2 的 Datadog 对照（「点击跳最近失败」）此前只做到半个 —— 计划页的 flaky 名单
  每条只印 `#12 · 失败`，点不动；读者想知道「哪次坏、哪次好」得自己记执行号去执行页翻。
  名单本身也只给 `case_id`（`case_ab12`），看不出是哪条用例。
* 后端：`workflow::flaky::verdicts` 每条带 `case_title`（一次 `SELECT id, title FROM test_cases`
  查表；表缺/空时回落空串，名单照常渲染）；`runs[]` 原有的 `attempt` 一并被界面用上。
* 界面：每条 flaky 用例的每个运行徽章都变成 `RouterLink` → 该次执行详情（事件流 / 每条用例
  结果 / 尝试次数）；卡片头加「最近失败 #N →」直达**最近一次失败**（`lastFailedRun`
  取最后一个 fail，不是最后一个 run）；标题优先显示 `case_title`，id 降级为小字 mono。
* 规则落 `lib/flakyEvidence.ts`（`executionHref` / `lastFailedRun` / `verdictTone` /
  `runBadgeText` / `caseLabel`），徽章文字在重试过的运行后补「（第 2 次尝试）」，与执行页同一说法。
* 覆盖：`autotest-core` `flaky` 单测 +1（7 条，含「没有 test_cases 表时退回 id」）、flow 1 条
  （`the_flaky_report_names_the_case_it_flags`：先通过再失败 → 报告带标题且两种 verdict 都在）、
  `autotest-workbench-flaky-evidence.test.mjs` 5 条、走查 4 条（`flaky_seed_passed` /
  `flaky_seed_failed` / `plans_flaky_evidence_links` / `plans_flaky_link_opens_execution`
  —— 真点一次「最近失败」并发起跳转到 `/executions/N`）。
* 验收：`UI CHECK OK (116 checks)`；`node --test` autotest 全组 **182**（177 → 182）；
  `cargo-dev test -p autotest-core --locked flaky` 7 passed；`vue-tsc -b` + `vite build` rc=0；
  `rustfmt --edition 2021 --check` 两份 Rust 文件绿。

### 第十九轮（2026-12-22）— 走查改走「真数据」路径 + 详情页加载中不显示 0

* 之前走查为了造脚本直接往 `data.db` 插 `scripts` 行：干净工作区里没有框架仓库，`POST /scripts`
  会回 409 `REPO_MISSING`，只好手工插。现在走查在起服务前先 `git init` 出
  `DATA/AutoTest/frameworks`（`config.rs` 用 `repo_dir/.git` 判 `repo_ready`），随后项目 / 用例 /
  脚本 / 改脚本内容**全走产品接口**（`POST /scripts`、`PUT /scripts/:id/content`），脚本 id 由产品
  生成（断言改用返回值，不再写死 `script_cmd01` / `script_retry01` / `script_flaky01`）。
  仅剩一条键盘夹具（多步骤执行）仍按 `execution_events` 结构直接写库——引擎一条脚本只产一步，
  那条形状造不出来。
* 用真数据复核时发现的显示问题：进执行详情页、请求还没回来时读数先按 `passed/failed/skipped=0`
  渲染，一条失败的执行会先闪一下「失败 0」。现在 `countsReady` 之前显示「—」（`shownCounts`），
  读到执行行或 `run.end` 之后才出数字；守卫 `autotest-workbench-counts-loading.test.mjs`。
* 真数据走查（临时数据目录，非用户数据）：`POST /projects` → `POST /cases` → `POST /scripts`
  → 跑成 pass → `PUT /scripts/:id/content` 改 `exit 3` → 跑成 fail → `GET /workflow/flaky`
  带 `case_title` 与 pass/fail 两条 run → 计划页徽章连到 `/executions/1`、`/executions/2`，
  「最近失败 #2 →」点进去落在详情页（页面无 console/page error）。
* 验收：`UI CHECK OK (116 checks)`；`node --test` autotest 全组 **183**（182 → 183）。

### 第二十轮（2026-12-22）— P0 之后的产品缺口：失败归因（triage）落库并出现在列表与详情

* 起因：§3 第 8 行那条「失败归因」（ReportPortal `Make decision`）是本文件吸收的模式里唯一没有落地的产品能力 —— 一次失败只说得清「红了」，「为什么红」（产品缺陷 / 自动化缺陷 / 环境问题 / 非缺陷）只留在对话和脑子里，第二天就没了；计划页的 flaky 名单与重试账本都建立在这个判断之上，却没有地方记它。
* **数据**：`crates/autotest-db/src/verdicts.rs`（新）+ `schema.rs::VERDICT_SCHEMA`，表 `execution_verdicts`（`UNIQUE(execution_id)`，每单位置一条：本引擎一次执行就是一条用例的一次脚本运行）。`SCHEMA_VERSION` 2 → 3，`ensure_project` 加 v3 步（只加表，比 v2 老的文件只跑 v3）；路由另调 `verdicts::ensure`，所以老库不用等迁移也能写。词汇表 `KINDS = ["product_bug","automation_bug","environment","not_a_defect"]` 只在这里写一份。
* **读**：`verdicts::attach` 与 `attempts::attach` 并排，挂在四条读路径 —— 引擎 `GET …/executions`、`exec::execution_with_events`（详情）、host `autotest.executions.list` / `.get`（桌面壳）——所以桌面与引擎自托管页看到同一个 `verdict` 字段（无结论是 `null`）。无表的旧库返回空表而不是报错。
* **写**：`PUT /api/projects/:id/executions/:eid/verdict`（`api/verdicts.rs`）——`kind` 不在词表内 400（消息里列可选值）、`note` 超 500 字 400、执行不存在 404、`kind: ""` 表示撤销归因（同一路由，不另开一个）。写仍留在引擎路由，和取消执行 / 计划触发同一阶段（方案 0413 step D 之后再说）。
* **界面**：执行详情在读数行下方加「失败归因」卡片（只有真失败 / 异常 / 无法执行，或已经归因过的执行才出现）：四个单选 + 备注框 + 「保存归因」/「撤销归因」，头部加归因徽标；执行列表加「归因」列（有结论给徽标，失败且无结论写「未归因」，通过的写「—」）、工具条「未归因 N」按钮与「归因」下拉（`?verdict=` 进 URL，`unattributed` 只看未归因的失败）；概览的通过率读数补一个「· 未归因 N」直达该筛选。中文只在 `lib/status.ts` 的 `FAILURE_VERDICT` 写一份，选项由 `Object.keys(FAILURE_VERDICT)` 出，页面不再抄一份 id 列表。
* 覆盖：`autotest-db` 5 条（词表、二次保存保留首次时间、撤销有无行、attach null、无表不报错）+ schema 2 条（新库带表、v2 文件只跑 v3）；引擎 flow 1 条（400/404、写入→详情→列表、替换只留一条、撤销回 null）；host 1 条（桌面读路径同形状）；`autotest-workbench-verdict.test.mjs` 8 条（词表与后端 `KINDS` 逐项对齐、只对失败的执行算未归因、筛选口径、三页接线）；走查 4 条（`failure_verdict_card_offers_the_four_answers` / `failure_verdict_is_recorded` / `failure_verdict_shows_on_the_list_and_filters` / `failure_verdict_can_be_cleared`，用的是前一段真造出来的 flaky 失败执行）。
* 验收：`UI CHECK OK (120 checks)`（116 → 120）；`node --test` autotest 全组 **191**（183 → 191，含 electron/test）；`cargo-dev test -p autotest-db --locked` 37 passed；`cargo-dev test -p autotest-core --locked a_failed_execution_can_be_triaged` 1 passed；`cargo-dev test -p host-core --locked autotest::executions` 2 passed；`vue-tsc -b` + `vite build` rc=0；`rustfmt --edition 2021 --check` 十份改过的 `.rs` 干净。

### 第二十一轮（2026-12-22）— 归因回写：概览的失败分布 + flaky 卡片说出「最近失败被归成什么」

* 起因：第二十轮把归因落库并让它出现在执行页，但结论是**孤岛** —— 概览只报「未归因 N」，计划页的 flaky 名单仍只说「这条偶尔坏」，读者看不出这条红是台架抖动还是产品缺陷。
* **后端**：`workflow::flaky::verdicts` 每条 `runs[]` 加 `failure_verdict`（该次执行的 `execution_verdicts.kind`，没归因 `null`），每条用例加 `last_failure_verdict`（**最近一次失败**的归因，不是最近一次执行）；读的是 `autotest_db::verdicts::by_execution`，归因表不存在时整份为空、名单照常渲染。
* **界面**：概览在读数行下方加「失败归因」条（`data-verdict-breakdown`）：四档徽标 + 条数 + 「未归因 N →」，每一档都能点进 `executions?verdict=<kind|unattributed>`；原来挂在通过率格子里那个「未归因」链接收进这一条（不再两处说同一件事）。计划页的 flaky 卡片在「最近失败 #N →」后面显示归因徽标，中文仍取 `FAILURE_VERDICT`。
* 规则：`lib/verdictRules.ts::verdictBreakdown(rows)`（只数失败状态的行，通过/执行中不算）；`lib/flakyEvidence.ts::failureVerdictOf / lastFailureVerdict`（字段可能缺席，按可选读）。
* **走查踩坑**：新增两次导航后 `failure_verdict_can_be_cleared` 红了 —— 撤销后 900ms 读页面，卡片还停在「撤销中…」（接口已回 null，浏览器渲染还没跟上）。固定 sleep 换成 `waitForFunction` 等卡片自己变成「还未归因」/「已归因」，保存那步同样处理。
* 覆盖：`autotest-core` flaky 单测 +1（9 条：三条红各自带归因、`last_failure_verdict` 取最后一次失败而不是第一次、撤销后回落 null）；`autotest-workbench-verdict.test.mjs` +1（分布只数失败行，空表全 0）；`autotest-workbench-flaky-evidence.test.mjs` +1（字段缺席/为 null 都给空串 + 页面与后端的接线）；走查 2 条（`plans_flaky_card_shows_the_attribution`、`overview_breaks_failures_down_by_verdict`）。
* 验收：`UI CHECK OK (122 checks)`（120 → 122）；`node --test` autotest 全组 **193**（191 → 193）；`cargo-dev test -p autotest-core --locked flaky` 9 passed；`vue-tsc -b` + `vite build` rc=0；`rustfmt --edition 2021 --check` 干净。

### 第二十二轮（2026-12-22）— 保存的筛选视图：常看的那个口径，点一下套回来

* 起因：筛选进 URL（第二轮）解决的是「刷新/分享」，但没解决「常看的那几组每次都得重新选」—— 归因筛选落地后，「未归因的失败」正好是第一组想固定下来的口径。把 Linear 的 Custom View 那一档做小做对：命名 + 存「非默认的那几个键」+ 点击套用 + 删除。
* **存哪儿**：localStorage，键 `autotest:views:<视图>:<项目>`（执行列表 / 用例列表各一套，按项目分键）—— 这是个人习惯不是团队配置，所以不进服务端；坏 JSON / 缺字段 / 非字符串 / 空筛选 / 超过 8 条都在读入时修剪，存储不可用就退化成「这次会话能用」。
* **规则**（`lib/savedViews.ts`，纯函数）：`snapshotQuery`（默认值与空值不进视图，与写回 URL 同一口径）、`addView`（空名 / 空筛选 / 重名 / 满 8 条各自一句错误，不悄悄改写用户的东西）、`removeView`、`parseViews`（修剪）、`sameQuery`（键序无关，用于「当前筛选是不是正好等于某个视图」）。
* **界面**：`components/SavedViews.vue` 一排标签 + 「保存当前筛选」（就地输入 + 保存/取消，错误写在输入框下面 `role=alert`，删标签按钮带 `aria-label`）；当前的筛选正好等于某个视图时那个标签高亮（`aria-pressed`）。执行列表挂在筛选工具条里，用例页挂在筛选面板里。
* 覆盖：`autotest-workbench-saved-views.test.mjs` 7 条（快照只留差异、四种拒绝、删除、读入修剪、键序无关、两页接线、错误与存储键）；走查 `saved_view_round_trip`（存 → 切回全部标签取消高亮 → 刷新仍在 → 点标签恢复 `verdict=unattributed` 且 select 与 URL 同步 → 删除后标签消失）。
* 验收：`UI CHECK OK (123 checks)`（122 → 123）；`node --test` autotest 全组 **200**（193 → 200）；`vue-tsc -b` + `vite build` rc=0。本轮不动 Rust，`ui-check` 用的 pi-autotest 沿用上一轮构建。

### 第二十三轮（2026-12-22）— 归因回写进规则：台架 / 预期问题的红不算 flaky

* 起因：第二十一轮把归因挂到了 flaky 卡片上，但**规则本身没读它** —— 一条「通过 → 失败（环境问题）」的用例照样被扣上 flaky 的帽子，卡片上一句「环境问题」、一句「flaky」，两句话说同一件事却在互相打架。
* **规则**：`workflow::flaky::DISMISSIVE_KINDS = ["environment", "not_a_defect"]` + `dismissed()`；`verdicts()` 的判定改为只读**证据**（通过 + 未被免责的失败）。被归因为环境问题 / 非缺陷的红仍留在 `runs[]` 里（读者照样看得见那次红、以及它被归成了什么），但不进窗口。未归因的红照算 —— 撤销归因不是免责；`product_bug` / `automation_bug` 照算（偶发的产品缺陷、偶发失灵的脚本，正是这个名单要抓的）。
* **响应**：每条多一个 `dismissed_failures`（窗口里有几次红被免责、却仍列在卡片上）；`rules.dismissive_kinds` 让页面用后端的词表写规则句，页面不再抄一份 id。
* **界面**：计划页规则句补「归因为「环境问题」「非缺陷」的失败不计入（仍在下面的证据里列出）」（标签取 `FAILURE_VERDICT`）；卡片头在归因徽标后补「其中 N 次已归因，未计入」。
* 覆盖：`autotest-core` flaky 模块单测 11 条（+3：免责词表不越出 `verdicts::KINDS`、台架红不成 flaky、卡片数得清被免责的红；「最近失败归因」那条补断言：撤销归因≠免责）；引擎 flow +1（`a_bench_attributed_failure_takes_the_case_off_the_flaky_list`：同一条 red 依次归 environment → not_a_defect → product_bug，名单 1 → 0 → 1，`rules.dismissive_kinds` 随响应走）；UI 单测 +1（`dismissedFailures` 的四类输入 + 三处接线）；走查 +2（`plans_flaky_rule_excuses_the_bench`、`plans_flaky_card_counts_the_dismissed_failures` —— 后者真再跑一次红并归因，读卡片上的「其中 1 次已归因，未计入」）。
* 验收：`UI CHECK OK (125 checks)`（123 → 125）；`node --test` autotest 全组 **201**（200 → 201）；`cargo-dev test -p autotest-core --locked flaky` **13 passed**（11 单测 + 2 flow，9 → 13）；`rustfmt --edition 2021 --check` 三份 Rust 文件干净；`vue-tsc -b` + `vite build` rc=0。

### 第二十四轮（2026-12-22）— 归因为「产品缺陷」之后，真开一张缺陷单

* 起因：归因落地后还差最后一步 —— 「这是产品缺陷」只是句结论，没人接；缺陷页里那些单子仍然只有工作流运行才产生。这一轮把结论接上单据，同时补一个一直指错路的链接。
* **接口**：`POST /api/projects/:id/executions/:id/defect`。只有归因为 `product_bug` 的执行才能开单（没归因或归成别的都是 409，并说明该先做什么）；已经开过的再点一次回同一张单（`created: false`），忘点/连点都不会多出一张。单号写回归因（`execution_verdicts.defect_id`）。
* **数据**：缺陷单以 `run_id = execution:<id>` 落在 `bugs` 表（`workflow::bugs::bug_from_execution`），签名仍是 (脚本, 用例)，所以同一条用例再失败并进同一张单；`repro` 记执行号（缺陷页里显示成「执行 #13」）。`BUG_IN_PROJECT` 原先只认「occurrence 指向的 run 属于本项目」，这类单没有 run，会被门槛悄悄挡住，因此加了 `execution:` 前缀分支 —— run 分支原样保留，单测钉住「别的项目的 run 仍然不出现」。
* **迁移**：`defect_id` 是归因表发出之后才加的列，两份入口都补：`SCHEMA_VERSION` 3 → 4（v4 步骤就地 `ALTER TABLE`，v3 文件里已有的判断原样保留）与 `verdicts::ensure`（路由路径自己兜底）。`save` 不碰这一列，所以改归因不会把已开的单抹掉。
* **界面**：执行详情的归因卡片下方多一条 `data-defect-link`：归因为产品缺陷且还没开单时是「记为缺陷单」按钮，开完变成「缺陷单 bug-xxxx →」链到缺陷页；规则在 `verdictRules.ts`（`defectIdOf` / `canFileDefect`）。
* **顺手修的既有缺陷**：概览「全部缺陷 →」链到 `/project/:id/defects`，而路由是 `bugs` —— 点过去是空页。这一轮两处链接（概览 + 新加的缺陷单链接）都改到 `/bugs`，走查里真跳过去看单子在不在。
* 覆盖：`autotest-workbench-defect.test.mjs` 4 条；`workflow::bugs` 3 条（执行单可见 / 同用例合并 / run 门槛不变）；`autotest-db` 3 条（缺陷列迁移、`link_defect` 不被 `save` 抹掉、旧表自动加列）；流程测试 `a_product_bug_verdict_can_become_a_defect_ticket`（409 两种情况 → 开单 → 详情带回单号 → 缺陷列表里有它 → 再点回同一张 → 404）；走查 `failure_verdict_files_a_defect`（详情点「记为缺陷单」→ 出现单号链接 → 缺陷页上真能看到）。
* 验收：`UI CHECK OK (126 checks)`（123 → 126）；autotest 单测全组 **205 passed**；`cargo test -p autotest-db` 40 passed；`autotest-core` 相关 5 条全绿；`cargo fmt --check` 干净；`vue-tsc -b` + `vite build` rc=0。

### 第二十五轮（2026-12-22）— 批量归因：十几条红一起记

* 起因：归因是一次一条地点的，可现实是一次回归跑出十几条红的，绝大多数是一类原因（台架掉线 / 环境没起来）。执行页已经有批量条（批量重跑），缺的正是「一起记」。
* **规则**：批量归因只认失败的执行 —— 勾进去的绿行不归因（归因回答的是「为什么红」），所以候选先按 `isFailureStatus` 筛，筛完 0 条时按钮禁用并在 title 里说明原因，而不是给绿行发一堆没意义的 PUT。结果一句话由 `batchTriageSummary(total, failed, word)` 给（全成 = 成功消息，部分/全败 = 失败消息）。
* **界面**：批量条多一个「批量归因」（`aria-expanded`），点开在条下出现 `data-batch-triage` 表单：四个选项（`FAILURE_VERDICT` 的键，不在页面另写一份）+ 可选备注 + 确认/取消；`watch(selectedIds)` 在清空选择时收起表单，避免留下一个能提交的旧表单。逐条走 `PUT /executions/:id/verdict`（和详情页同一条路），成功后重新拉列表而不是本地改行。
* 覆盖：`autotest-workbench-batch-triage.test.mjs` 3 条（三档汇总文案、只看失败候选 + 表单接线、逐条 PUT 同一路由 + 服务端重拉）；走查 `batch_triage_records_many_failures`（真跑两条红 → 勾选两条 → 批量归因 → 环境问题 + 备注 → 表单收起 → 接口两条都带上归因与备注 → 未归因列表里那两条消失）。
* 验收：`UI CHECK OK (127 checks)`（126 → 127）；`node --test` autotest 全组 **208 passed**（205 → 208）；`vue-tsc -b` + `vite build` rc=0。本轮不动 Rust。

### 第二十六轮（2026-12-22）— JUnit 导出：把执行结果给 CI 用

* 起因：`GET /api/projects/:id/executions/:id/junit` 与 host 的 `junit_artifact` 监听器早就写出同一份 `autotest_db::junit::document`，但工作台没有入口，用户只能去项目目录里翻 `reports/executions/<id>.junit.xml`。
* **host 读通道**：`autotest.executions.junit`（`{projectId, executionId}` → `{executionId, xml}`），加进 `AUTOTEST_HOST_READ_METHODS` 白名单。host 侧调用 `autotest_db::junit::document`，不是第二套 XML 写入器；单测把 host 返回的字节与引擎文档比对成同一份，并保留引擎那两条 not-found 文案。
* **界面**：执行详情头部「导出 JUnit」；桌面壳里走 host 桥，引擎自托管页 / 走查没有桥则落到 `/junit` 路由。两条路都只读一次响应体（先 `text()` 再判 ok，避免把 body 消费两遍），空 XML 报错，以 `<executionId>.junit.xml` 下载并释放 Blob URL。
* 覆盖：`autotest-workbench-junit.test.mjs` 4 条（头部入口、双读通道与一次性读 body、文件名/XML 类型/URL 释放、host 与白名单）；`autotest-workbench-ipc.test.mjs` 白名单补方法；`host-core` 单测 `an_execution_can_be_exported_as_junit_xml_through_the_host`；走查 `junit_export_downloads_the_execution`（真触发 Playwright download 事件，读下载文件，断言文件名、`tests="1"`、与引擎 `/junit` 字节完全相同）。
* 验收：`UI CHECK OK (128 checks)`（127 → 128）；autotest 单测全组 **212 passed**（208 → 212）；`cargo-dev test -p host-core` 该条 **ok**（2174 filtered）；`cargo fmt --check` 干净；`vue-tsc -b` + `vite build` rc=0。

### 第二十七轮（2026-12-22）— 缺陷单跳回执行，并补齐 host 侧的项目门槛

* 起因：上一轮「归因 → 缺陷单」让缺陷页出现了执行来源的单子，但那行显示的是 `execution:13` 按钮，点过去会跳 `/runs?run=execution:13` —— 那个运行根本不存在；展开的「复现：执行 #13」也只是纯文本。更关键的是排查时发现：**host 侧 `autotest.bugs` 自己还有一份 `BUG_IN_PROJECT` 门槛，只认 `workflow_runs`**，所以桌面壳里根本看不到这些单，也改不了状态 —— 引擎侧已修、host 侧漏了。
* **host 门槛**：`crates/host-core/src/autotest/bugs.rs` 的列表和状态更新两处共用 `BUG_IN_PROJECT`，与引擎一致地加上 `o.run_id LIKE 'execution:%'` 分支；run 分支原样保留。新增 `host-core` 单测 `a_ticket_filed_from_an_execution_is_visible_and_updatable_in_the_host`（列表可见 + 状态可流转）。
* **纯规则**：`lib/bugOrigin.ts` 的 `executionIdOfBug` / `isExecutionBug` 读 `last_run_id`、`run_id` 的 `execution:` 前缀；合并后的单子 `repro` 更新成最新执行号时也能认出来；但运行来源的单子即使有数字 `repro` 也返回 0，绝不把行号误认成执行 id。
* **界面**：`Defects.vue` 的执行来源单子显示「执行 #13 →」链到 `/project/:id/executions/13`（标题列与展开的复现行都是链接），运行来源单子仍走原来的「跳到运行」按钮，两分支互斥。
* 覆盖：`autotest-workbench-bug-origin.test.mjs` 3 条（纯规则七种输入、页面接线、引擎/host 门槛对称）；走查 `defect_links_back_to_the_execution`（在缺陷页点那张单的执行链接，真跳到对应执行详情）。
* 验收：`UI CHECK OK (129 checks)`（128 → 129）；autotest 单测全组 **215 passed**（212 → 215）；`cargo-dev test -p host-core` 新增条 **ok**（2174 filtered）；`cargo fmt --check` 干净；`vue-tsc -b` + `vite build` rc=0。

### 第二十八轮（2026-12-22）— 两次执行对比：修完重跑，看哪些红转绿了

* 起因：修完一个缺陷重跑之后，人问的是「哪些红转绿了、哪些本来绿现在红了、哪些还是红」。执行列表一次回归十几条，肉眼逐条对不行；批量条已有「勾两条」的形态，缺的只是那个动作。
* **数据**：`GET /api/projects/:id/executions/:id/cases`（引擎）与 `autotest.executions.cases`（host 读通道，同一个 `{execution_id, cases}` 形状、同两条 not-found 文案），返回一条执行的用例级结果（case_id / result / duration_ms / error_message / attempt）。host 与引擎都补了单测；引擎另有 flow 测试覆盖 404。
* **纯规则**：`lib/executionCompare.ts` 按 case_id 对齐两次结果，分五类：转绿 / 新增失败 / 仍然失败 / 仅前一次 / 仅后一次（加上仍然通过共六种）；结果列中文标签与英文枚举都认。不把执行顺序或行号当身份。
* **界面**：批量条在恰好勾了两条时出现「对比这两次」，跳 `/project/:id/compare?a=&b=`；对比页顶部四个读数（转绿 / 新增失败 / 仍红 / 两次都有，新增失败>0 时红色示警）+ 按用例的对照表（前一次 / 后一次徽标 + 变化徽标），A/B 编号链回各自详情。桌面壳走 host 桥，引擎自托管页落 `/cases` 路由。
* **守门单测各补一处**：新页面进了路由，截图对照清单（`autotest-ui-shots.mjs`）补 `08b-execution-compare`（18 → 19 页），EmptyState 守门要求空态带动作 —— 补「去执行列表重新选两次」。
* 覆盖：`autotest-workbench-execution-compare.test.mjs` 4 条（五类变化 + 汇总、批量条只在勾两条时出现、双读通道与表头、引擎/host 同形状）；走查 `two_executions_compare_their_case_results`（勾最近两条失败 → 点「对比这两次」→ 对比页汇总「仍然失败 1」、表内两列徽标）。
* 验收：`UI CHECK OK (130 checks)`（129 → 130）；autotest 单测全组 **219 passed**；`cargo-dev test`：host-core `case_results_of_one_execution_can_be_read_through_the_host` ok（2175 filtered）、autotest-core flow `case_results_of_one_execution_are_readable_for_comparison` ok（359 filtered）；`cargo fmt --check` 干净；`vue-tsc -b` + `vite build` rc=0。走查首跑在「手工结果保存」一步超时（既有断言，与本轮改动无关），复跑全绿。

### 第二十九轮（2026-12-22）— 对比页就地给「后一次」下结论：记为产品缺陷再开单

* 起因：对比页看完「新增失败 1 条」之后，人手上做的下一件事是——点进后一次的详情、滚到归因卡片、再选一项。三跳只为做一件事，而对比页已经知道后一次的执行号。
* **读**：对比页多读两条执行行（`autotest.executions.get` / `GET /api/projects/:id/executions/:id`，同 `{execution}` 形状），头部给前一次/后一次各挂状态徽标与（已归因的）归因徽标，后一次挂的是实时那枚。
* **写**：复用详情页同一套引擎路由（`PUT …/executions/:id/verdict`、`POST …/executions/:id/defect`），只是执行号固定为 `?b=`。卡片只在「后一次是失败状态，或已经有人给它下过结论」时出现；两次都绿不追问。归因为「产品缺陷」后同样出现「记为缺陷单」/ 已开单号的链接。
* **纯规则**：`executionCompare.ts` 加 `compareFailureLine(summary)` → 「新增失败 1 条、仍然失败 3 条」这类一句话；没有可解释的失败返回空串（页面退回「后一次 #N 没跑绿」）。
* 覆盖：`autotest-workbench-execution-compare.test.mjs` 6 条（新增「对比页就地归因」「提示语只写真实发生的失败」两条，原 `Promise.all` 断言随读法更新）；走查 `compare_page_triages_the_new_failure`（对比页选「产品缺陷」+ 备注 → 头部徽标出现 → GET 执行复核 kind/note → 点「记为缺陷单」→ `[data-defect-link]` 出现单号链接且与接口 `verdict.defect_id` 一致：`bug-db7b7145`）。
* 验收：`UI CHECK OK (131 checks)`（130 → 131）；autotest 单测全组 **221 passed**；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第三十轮（2026-12-22）— 对比页「只看有变化」：把两次结果一样的行收起来

* 起因：一次回归十几条用例时，对比表里大多数是「仍然通过」——它们不提供信息，却把真正要看的「转绿 / 新增失败」挤到屏幕外。
* **纯规则**：`executionCompare.ts` 加 `isChangedRow` / `changedCount` / `filterCompareRows`：转绿、新增失败、仅前一次、仅后一次算「有变化」；仍然通过、仍然失败不算（读数卡已给出条数）。
* **界面**：表头工具条右边一枚开关，未开后写「只看有变化（N）」，开后写「看全部 N 条」并带 `aria-pressed`；口径写进 URL（`?changed=1`），刷新、返回、转发链接都不丢。过滤后没有行时明说「这两次执行的结果逐条一样，没有变化。」，不留一张空表。
* 覆盖：`autotest-workbench-execution-compare.test.mjs` 8 条（新增「只留有变化且行序不变」「开关口径进 URL」两条）；走查 `compare_filter_keeps_only_the_changed_rows`（对比页点开关 → URL `changed=1` → 0 行 + 空提示 → 刷新仍 0 行且按钮 `aria-pressed=true` → 点「看全部」回到 1 行且 URL 干净）。
* 验收：`UI CHECK OK (132 checks)`（131 → 132）；autotest 单测全组 **223 passed**；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第三十一轮（2026-12-22）— 对比报告导出：把两次执行的差异写成能贴出去的 Markdown

* 起因：对比页只在屏幕里——想把它贴进缺陷单、周报或群里，得人肉抄表和抄数字；执行详情已有 JUnit 导出（给 CI 用），对比缺的是「给人看」的那一份。
* **纯规则**：`executionCompare.ts` 加 `compareReportMarkdown({ beforeId, afterId, rows, summary })` → 一级标题「# 执行对比 #a → #b」、四条读数（转绿 / 新增失败 / 仍然失败 / 两次都有）、四列对照表（用例 / 前一次 / 后一次 / 变化）；空结果写 `—`，表头里的 `|` 与换行转义，末尾换行。另有 `compareReportName(beforeId, afterId)` → `compare-a-b.md`。报告始终写全量行——页面上「只看有变化」是视图口径，聊天里拿到的是全貌。
* **界面**：头部右上「导出 Markdown」按钮（`data-compare-export`），读中 / 没有结果 / 正在导出时禁用并在 title 说明原因；点击从页面现成数据生成 Blob 下载（不依赖服务端，桌面壳与引擎自托管页同一份字节），toast + aria-live 报出文件名。
* 覆盖：`autotest-workbench-execution-compare.test.mjs` 10 条（新增「报告是能贴出去的 Markdown」「对比页把报告下载成 Markdown」两条：读数、表头、空单元格 `—`、竖线转义、行数、文件名、空表兜底、按钮接线）；走查 `compare_report_downloads_as_markdown`（点导出 → 下载 `compare-15-16.md` → 首行 `# 执行对比 #15 → #16` → 表头一致 → 报告行数与表格 `tbody tr` 一致 → 文件名与 URL 的 a/b 参数一致）。
* 验收：`UI CHECK OK (133 checks)`（132 → 133）；autotest 单测全组 **225 passed**；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第三十二轮（2026-12-22）— 对比表里的用例号能点开：一条链接落到那条用例的抽屉

* 起因：对比页只说到「这一行是哪条用例」，接着说「它到底测什么、上次怎么跑的」得人自己切到用例页再搜一遍；对比表的用例号原本是死文本。
* **界面**：对比表第一列改成 `router-link`，指向 `/project/:id/cases?case=<case_id>`（`title` 写明「打开用例 X 的详情」）。
* **用例页**：`loadCases()` 读到 `?case=case_xxx` 时在本次挂载里认一次并直接 `openDetail(found)`；找不到就说「找不到用例 X（可能已被删除）」（`toast.error`）而不是静默。只在挂载时认一次（`queryCaseHandled` 守卫），免得后来刷新列表把抽屉又弹开；口径与运行记录页的 `?run=` 一致（只读，不把参数写回/抹掉）。
* 覆盖：`autotest-workbench-execution-compare.test.mjs` 11 条（新增「对比行的用例号链到用例页抽屉」一条：两边接线 + 一次认 + 找不到的提示）；走查 `compare_row_opens_that_case`（点对比表第一列 → URL 含 `/cases?case=case_18b32c49` → 「用例详情」抽屉出现 → 抽屉里能看到该用例名「掉线重连走查」→ 关掉抽屉）。
* 验收：`UI CHECK OK (134 checks)`（133 → 134）；autotest 单测全组 **226 passed**；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第三十三轮（2026-12-22）— 读数卡也是筛子：点「新增失败」就只看那几条

* 起因：顶部四张读数卡（转绿 / 新增失败 / 仍然失败 / 两次都有）只报数不接动作；看到「新增失败 2」想知道是哪两条，只能自己扫表。
* **纯规则**：`executionCompare.ts` 加 `parseChangeFilter`（只认 `fixed / regressed / still-failing / only-before / only-after / both`，其它值当没筛）、`changeFilterLabel`（`both` → 「两次都有」）、`filterByChange(rows, filter)`（`both` = 不是仅一侧的行）。行序不变。
* **界面**：四张卡由 `<div>` 变成 `<button>`，带 `data-change-filter` 与 `aria-pressed`；点一下把口径写进 URL（`?change=regressed`），再点一下取消。单类筛选比「只看有变化」细，所以选卡时顺手把 `?changed=1` 收掉，免得叠出 0 行；有 `?change=` 时工具条把「只看有变化」换成「清除筛选（仍然失败）」，读数行写「共 1 条用例，只看「仍然失败」1 条」；该类一条都没有时明说「这两次执行里没有「新增失败」的用例。」而不是空表。
* 覆盖：`autotest-workbench-execution-compare.test.mjs` 13 条（新增「读数卡按类筛表」「对比页把选中类留在 URL」两条：六类过滤 + 非法值 + 标签 + 接线）；走查 `summary_cards_filter_the_compare_rows`（点「新增失败」→ URL `change=regressed` → 0 行 + 「没有「新增失败」」提示 + `aria-pressed=true` → 点「仍然失败」→ 1 行 + 「只看「仍然失败」1 条」→ 「清除筛选」→ 回到 1 行且 URL 无 `change`）。
* 验收：`UI CHECK OK (135 checks)`（134 → 135）；autotest 单测全组 **228 passed**；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第三十四轮（2026-12-22）— 用例抽屉的「对比这两次」：最近两次直接进对比页

* 起因：用例抽屉里「执行历史」只列单条、点进去看单次；想知道「这条用例是不是 flaky、上一次是不是也这样」得自己记两个执行号再回执行列表勾。
* **纯规则**：`executionCompare.ts` 加 `lastTwoExecutionIds(history)`：历史按新→旧（`ORDER BY started_at DESC`），返回 `{ before: ids[1], after: ids[0] }`；不足两条或 `execution_id` 为空返回 `null`。
* **界面**：抽屉「执行历史」标题行右侧多一枚 `对比这两次`（`data-case-compare`，title 写「对比最近两次执行 #a → #b」），只在两条以上时出现；点击走批量条同一个目标页 `/project/:id/compare?a=&b=`。
* 覆盖：`autotest-workbench-execution-compare.test.mjs` 15 条（新增「抽屉比最近两次」「链接接进对比页」两条：空/一条/空 id → null、新→旧取前两条、接线断言）；走查 `case_history_compares_the_last_two_runs`（`/cases?case=<flaky>` 重开抽屉 → API 读该用例历史 5 条 → 链接 href `…/compare?a=16&b=17` 与历史前两条一致 → 点进对比页 URL `a=16&b=17`）。
* 验收：`UI CHECK OK (136 checks)`（135 → 136）；autotest 单测全组 **230 passed**；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第三十五轮（2026-12-22）— 收尾：截图线补跑，对比页进窄屏守门

* 起因：第 29–34 轮把对比页从「四读数 + 一表」扩到「可点读数卡 / 就地归因 / 导出报告 / 用例号链出」，136 项走查每次都在跑，但**截图清单**（§7.3）与**窄屏无横向滚动**（§7.4）两条线自对比页大改后没再验。
* **截图线**：`AUTOTEST_UI_SHOTS_BIN=…/pi-autotest.exe node scripts/autotest-ui-shots.mjs --out <scratch>/shots-r35` → `SHOTS OK (19 pages)`，退出码 0；`08b-execution-compare`（`/compare?a=1&b=1`）473 chars、无 `pageerror`、无「接口不存在/加载失败」字样；`manifest.json` 19 条齐全。**注**：本会话的看图模型不可用（`vision_analyze` 400），对比页截图的像素级人眼复核没做，只按脚本自带的 chars/报错/空白三条机械口径过。
* **窄屏线**：`no_horizontal_scroll_1024` / `no_horizontal_scroll_640` 的页面清单从 `''/cases/executions/runs` 补到加 `compare?a=&b=`（同一条断言，项数不变 136）；1024 与 640 两个宽度都 `ok` —— 读数卡变按钮、工具条加「清除筛选」之后没有把页面挤出去。
* 本轮不改 UI 代码，也不改单测（走查脚本里只加了一个页面清单项）。
* 验收：`UI CHECK OK (136 checks)`；`SHOTS OK (19 pages)`；`vue-tsc -b` + `vite build` rc=0（复跑）；autotest 单测全组 **230 passed**（无新增，复跑确认）。

### 第三十六轮（2026-12-22）— 对比页列出「后一次失败的步骤」：不用点进详情也知道停在哪一步

* 起因：对比页只到用例级（「这一条仍然失败」），要看出停在哪一步还得点进后一次的详情、翻到步骤区；而这几轮已经把后一次的状态/归因都读进对比页了，缺的只是事件流。
* **先抽共享规则**：步骤行的构造原本写在 `ExecutionDetail.vue` 的 `steps` computed 里（`step.start` 开行、`step.end` 收状态/耗时/说明、只有 end 没有 start 的补一行、说明取 `stderr` 再取 `error`）。对比页也要用同一口径，直接复制就是第二份真相 → 抽到 `lib/executionSteps.ts` 的 `stepsFromEvents(events)`，`ExecutionDetail` 改为 `computed(() => stepsFromEvents(events.value))`（行为等价，`started.set` 那套就地删掉）。
* **界面**：`loadOneMeta` 从 `autotest.executions.get` / `GET …/executions/:id` 连 `events` 一起带回（同一份 `{execution, events}` 形状，无后端改动）；`afterFailedSteps = failedSteps(stepsFromEvents(afterEvents))`（失败口径与「只看失败」「`f` 跳步」同源）。表下新增「后一次失败的步骤」区（`data-compare-failed-steps`），每步一行：标签、状态徽标（走 `RUN_RESULT` 词典）、耗时、说明（等宽红字，保留换行）；没有失败步骤就不出现。
* 覆盖：`autotest-workbench-execution-compare.test.mjs` 17 条（新增「步骤归一行规则」「两页共用 executionSteps」两条：成对 start/end、只有 end、只有 start 仍在跑、stderr 优先且 trim、空说明不写、`failedSteps` 口径；详情页不再有 `started.set(`）；走查 `compare_page_lists_the_failed_steps`（对比页 `?b=16` → API 读事件、按 start/end 对齐取非通过步 → 区块 1 行、文本含 `command flaky_case.txt`、`失败`、`350 ms`）。
* 验收：`UI CHECK OK (137 checks)`（136 → 137）；autotest 单测全组 **232 passed**（230 → 232）；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第三十七轮（2026-12-22）— 失败的步骤标出「上次也失败」：分清老毛病和新引入

* 起因：上一轮列出后一次失败的步骤，但没回答「这是这次重跑才坏的，还是老样子」——同一段红，两次都停在同一动作上，和只有这次停在新动作上，处理方式完全不同。
* **纯规则**：`executionSteps.ts` 加 `markFailedBefore(steps, beforeFailedIds)` —— 只做集合判定（stepId 相同即同一动作），不 import 兄弟 lib（保持 lib 单文件可被 `node --test` 直接加载）；`beforeFailedIds` 由调用方用同一份 `failedSteps(stepsFromEvents(beforeEvents))` 算，失败口径与「只看失败」「`f` 跳步」同源。
* **界面**：`loadOneMeta` 把前一次的事件也留下（`beforeEvents`）；每个失败步骤行：前一次也停在这里 → warn 徽标「上次也失败」（title 说明不是这次带出来的），否则灰字「上次没失败」；行带 `data-step-failed-before`，区头补一句「其中 N 步前一次也失败。」。
* 覆盖：`autotest-workbench-execution-compare.test.mjs` 18 条（新增「失败的步骤说出上次是否也停在这」一条：同 id → true、只后一次 → false、前一次为空全 false、后一次空为空数组；接线断言 + lib 不 import 兄弟）；走查 `compare_marks_steps_that_failed_before`（读前一次事件取非通过 stepId → 与后一次取交 → 页面 `li[data-step-failed-before]` 数量与标 `true` 的行数都等于交集数、文本含「上次也失败」）。
* 验收：`UI CHECK OK (138 checks)`（137 → 138）；autotest 单测全组 **233 passed**（232 → 233）；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第三十八轮（2026-12-22）— 对比报告带上失败的步骤：导出的那份 Markdown 自己说得清

* 起因：第 36/37 轮把「后一次失败的步骤」和「上次也失败」放到了对比页上，但导出的 Markdown 报告只有读数与用例表——把报告贴进缺陷单/群里，看的人还是不知道停在哪一步。原本这轮想做「表格里给两次都失败的行加标记」，但**变化列已经写着「仍然失败」**（就是两次都失败），再做一枚标记是重复信息，于是改成把步骤补进报告，把 36/37 轮的数据闭环。
* **纯规则**：`compareReportMarkdown` 收可选 `failedSteps`（label / status / durationMs / detail / failedBefore）；给了就多写一节 `## 后一次失败的步骤`，每步一行 `- 标签（状态，耗时） — 上次也失败|上次没失败`，有说明再缩进一行 `  - 说明：…`（换行压成空格、竖线转义走同一个 `mdCell`）。空数组或没给就**不写这一节**（老调用方与既有断言不受影响）。
* **界面**：`exportMarkdown()` 把 `afterFailedSteps` 一起传给报告；其余不变。
* 覆盖：`autotest-workbench-execution-compare.test.mjs` 18 条（在「报告是能贴出去的 Markdown」里补步骤节断言：标题、两步不同历史标注、耗时取整、说明里的换行压平、以及**没给/空数组时不出现该节**；页面接线补 `failedSteps: afterFailedSteps.value`）；走查 `compare_report_downloads_as_markdown` 加大两条：报告含 `## 后一次失败的步骤` 与 `/（fail…） — 上次(也|没)失败/` 文案（项数不变 138）。
* 验收：`UI CHECK OK (138 checks)`；autotest 单测全组 **233 passed**（无新增用例，既有用例扩展）；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第三十九轮（2026-12-22）— 对比报告带上「后一次归因」：结论跟事实一起贴出去

* 起因：报告里有读数、用例表、失败步骤，但第 29 轮在对比页上就地写下的归因（「产品缺陷 / 环境问题」+ 备注）没进报告 —— 贴进缺陷单时，看的人只看到「红」，看不到「已经判断过是什么原因」。
* **纯规则**：`compareReportMarkdown` 收可选 `verdict: { label, note }`（中文标签由页面渲染好传入，lib 不 import 兄弟模块）：给了就在四条读数之后写一行 `- 后一次归因：产品缺陷 — 备注`；标签为空写 `- 后一次归因：未归因`（让收件人知道「没人下过结论」而不是「没提」）；备注走同一个 `mdCell`（换行压平、竖线转义）。`verdict` 整个不给 → 不写这行（老调用方输出逐字不变）。
* **界面**：`exportMarkdown()` 把 `{ label: styleOf(FAILURE_VERDICT, afterKind).label, note }` 传进去。
* 覆盖：`autotest-workbench-execution-compare.test.mjs` 18 条（在「报告是能贴出去的 Markdown」里补归因行断言：有归因带备注、备注换行压平、位置在表格之前、空标签 → 「未归因」、没给 verdict → 不出现该行；页面接线两条正则）；走查 `compare_report_downloads_as_markdown` 加断言：报告含 `- 后一次归因：产品缺陷 — 对比后确认是产品缺陷`（项数不变 138）。
* 验收：`UI CHECK OK (138 checks)`；autotest 单测全组 **233 passed**（无新增用例，既有用例扩展）；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第四十轮（2026-12-22）— 用例抽屉的执行历史行说出「这次红归过因没有」

* 起因：第 29–39 轮把归因、对比都接通了，但用例抽屉里的「执行历史」还只显示通过/失败与耗时 —— 想知道「上周那次红我当时判的是环境问题吗」，得点进每次执行详情。数据本来就在 `execution_verdicts`，只是历史查询没带出来。
* **先给共享规则补一把键**：`autotest_db::verdicts::attach` 只认 `id` 字段；历史行（`execution_cases JOIN executions`）的执行号在 `execution_id` 里。加 `attach_by(conn, rows, id_key)`，`attach` 改为委托 `attach_by(conn, executions, "id")`（行为不变），没有该键的行不插 `verdict`（不是给它 `null`）。
* **Rust 两处读**：引擎 `GET /cases/:id/executions`（`crates/autotest-core/src/api/cases.rs`）与 host 读 `autotest.cases.history`（`crates/host-core/src/autotest/cases.rs`）在查完历史后 `attach_by(&conn, &mut history, "execution_id")` —— 与执行列表/详情同一份 verdict 对象（`{kind, note, defect_id, created_at, updated_at}` 或 `null`）。
* **界面**：用例抽屉执行历史每行，若 `verdict.kind` 有值就挂一枚 Badge（`data-history-verdict`，文字/配色走 `lib/status` 的 `FAILURE_VERDICT`，与执行列表同一份词表；title 带备注）。
* 覆盖：`autotest-workbench-case-history-verdict.test.mjs` 2 条（新增文件：两处读都 `attach_by(..., "execution_id")` + `attach` 委托；抽屉接线 `historyVerdict`/`data-history-verdict`/备注）；Rust：`autotest-db` `attach_by_reads_the_id_under_another_key` ok、`autotest-core` flow `case_history_rows_carry_their_verdict` ok（跑两次、只归因其中一次 → 新在前、归因那条带 environment+备注、另一条 null）、host-core `case_history_joins_executions_and_counts_totals` ok（补归因断言）；走查 `case_history_rows_show_their_verdict`（抽屉里 4 行有徽标 = API 历史里归过因的 4 条，文字 `产品缺陷|环境问题|产品缺陷|环境问题`）。
* 验收：`UI CHECK OK (139 checks)`（138 → 139）；autotest 单测全组 **235 passed**（233 → 235）；`cargo fmt --check` 0 diff；`cargo-dev build -p autotest-core` rc=0（走查用的 exe 已重编）；`vue-tsc -b` + `vite build` rc=0。

### 第四十一轮（2026-12-22）— flaky 卡片的用例名点得开：名单说「它 flaky」，点过去看这条用例

* 起因：计划页的 flaky 判定卡片上，用例名是死文本（`<span>`），证据徽标只能点进「某次执行」；想知道「这条到底断言了什么、最近这些红是怎么翻的」还得自己切到用例页再找。第 32 轮已经把 `/cases?case=<id>` 深链接通了，缺的只是入口。
* **纯规则**：`flakyEvidence.ts` 加 `caseHref(projectId, caseId)` → `/project/<enc>/cases?case=<enc>`（与 `executionHref` 同一个拼法，编码走 `encodeURIComponent`）。
* **界面**：卡片里的用例名由 `<span>` 改成 `RouterLink`（`data-flaky-case-link`，title 写「打开用例 X 的详情：断言、执行历史与版本」），点过去落在用例抽屉里；其余徽标、归因标签、dismissed 计数不动。
* 覆盖：`autotest-workbench-flaky-evidence.test.mjs` 8 条（新增「flaky 卡片的用例名打开用例抽屉」一条：href 拼法与编码、Plans.vue 接线三项）；走查 `flaky_card_opens_that_case`（计划页点第一张卡片的用例名 `掉线重连走查` → href `/cases?case=case_ff327240` → 落地 URL 一致 + 抽屉可见且含该用例名）。
* 验收：`UI CHECK OK (140 checks)`（139 → 140）；autotest 单测全组 **236 passed**（235 → 236）；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。走查首跑在既有断言「建计划的 toast（已建计划：夜间回归）」处超时（10s 内没出现，与本轮改动无交集——那一步在 flaky 列表渲染之前），复跑全绿；与第 28 轮记录的那次走查早段超时同类，按「复跑确认」处理并在此记一笔。

### 第四十二轮（2026-12-22）— 用例列表工具条上的「未归因 N」：哪条用例最近一次还是红的、没人说过为什么

* 起因：第 40 轮给抽屉历史行挂了归因徽标、执行列表也有「未归因 N」读数，但用例列表本身不知道任何一条用例的最近结果 —— 扫一遍用例表看不出「哪几条还欠着说法」。用例行（`test_cases`）只有静态字段，最近一次执行的结果和归因都不在里面。
* **共享读**：新模块 `crates/autotest-db/src/case_last_run.rs` —— `by_case(conn)` 一条窗口查询（`ROW_NUMBER() OVER (PARTITION BY case_id ORDER BY started_at DESC, execution_id DESC)`，与抽屉历史同一套排序）取每条的最近结果，再用 `verdicts::by_execution` 补那次执行的归因 kind（分开读，所以没有 verdict 表的老库照样有最近结果）。行字段 `last_result` / `last_verdict_kind`，**从未跑过是 `null`**（不是空串）。
* **Rust 两处读**：引擎 `GET /cases`（`crates/autotest-core/src/api/cases.rs`）与 host 读 `autotest.cases.list`（`crates/host-core/src/autotest/cases.rs`）都给每行插这两个字段；顺带确认了 `execution_verdicts` 在 `execution_id` 上有唯一索引（一条执行一份归因）。
* **纯规则**：`verdictRules.ts` 加 `caseNeedsTriage(row)`（最近结果在 `失败/异常/错误/fail/failed/error` 里且 `last_verdict_kind` 为空，与 Rust `flaky::verdict_of` 的 Fail 分支同一份词表）与 `unattributedCases(rows)`。
* **界面**：用例列表工具条异常计数旁加 `RouterLink`「未归因 N →」（`data-cases-unattributed`，仅 N>0 时出现），点击直达 `/executions?verdict=unattributed`（第 21 轮接通的筛选）；读数看全量用例，不随筛选变化。
* 覆盖：`autotest-db` 4 条（最新一次胜出 / 归因按执行带过来 / 未归因为空串 / 没有执行表时为空）；`autotest-core` flow `case_list_rows_report_last_result_and_verdict`（两次执行只归因后一次 → `last_result=失败`、`last_verdict_kind=environment`；没脚本没跑过的用例两项为 null）；host-core `the_case_list_carries_each_cases_last_run_and_verdict_kind`；`autotest-workbench-verdict.test.mjs` 11 条（新增 2 条：规则矩阵 + 页面/两处读的接线）；走查 `cases_toolbar_counts_unattributed_last_runs`（API 算得 1 条未归因 → 工具条「未归因 1 →」→ 点进 `?verdict=unattributed`）。
* 验收：`UI CHECK OK (141 checks)`（140 → 141）；autotest 单测全组 **238 passed**（236 → 238）；`cargo fmt --check` 0 diff；`cargo-dev build -p autotest-core` rc=0；`vue-tsc -b` + `vite build` rc=0。
* 过程中修掉一处自己第 40 轮留下的脆弱断言：`import { verdictKind }` 精确匹配在本轮 import 增加 `unattributedCases` 后失败 → 改成 `import \{[^}]*verdictKind[^}]*\}`。另：`command_case` 辅助函数把脚本写到同一路径 `cmd_case.txt`，一个测试里建两条命令行用例会互相覆盖 → 第二条改用 `POST /cases` 不带脚本。

### 第四十三轮（2026-12-22）— 执行详情页头部「对比上一次」：把这一次和列表里前一条并排看

* 起因：对比页、抽屉里的「对比这两次」（第 34 轮）都有了，但站在一条执行详情上想问「比上次好还是坏」，得自己回列表勾两条再点对比。详情页拿不到「上一次」是哪条 —— 那个只是执行列表（新 → 旧）里的邻居。
* **纯规则**：`executionCompare.ts` 加 `previousExecutionId(rows, currentId)`（在列表里找当前这条，取后一条；当前已是最早/找不到/空 id → `null`；行的编号 `id` 或 `execution_id` 都认）与 `compareHref(projectId, beforeId, afterId)`（`/project/<enc>/compare?a=&b=`，与对比页 URL 约定同一份）。
* **界面**：`ExecutionDetail.vue` 头部元信息行加 `router-link`「对比上一次 #N →」（`data-compare-previous`，仅存在上一次时出现），`loadPrevious()` 读 `autotest.executions.list`（缺 host 时退 `/api/projects/:id/executions`）；只在挂载与换执行时各读一次，不随 2 秒轮询重复读列表。
* 覆盖：`autotest-workbench-execution-compare.test.mjs` 19 条（新增 1 条：邻居选择、最早/未知/空 id → null、`execution_id` 行、`compareHref` 拼法、详情页接线五项）；走查 `execution_detail_links_compare_with_previous`（flaky 红执行 #13 头部链接「对比上一次 #12 →」→ `/compare?a=12&b=13` → 落地 URL 一致）。
* 验收：`UI CHECK OK (142 checks)`（141 → 142）；autotest 单测全组 **239 passed**（238 → 239）；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。走查首跑超时在 `[data-compare-previous]` —— 我把断言放在夹具一（最早那条执行，列表里没有邻居），链接本来就不该出现；挪到 flaky 红执行（有前一条）后通过，并留作单元测试里的「最早一条 → null」。

### 第四十四轮（2026-12-22）— 用例列表行加「最近一次」列：扫一眼就知道哪条还红着

* 起因：第 42 轮把 `last_result` / `last_verdict_kind` 读进了用例列表行，但只用于工具条上的「未归因 N」读数；表格里还是看不到哪条用例最近一次是红的 —— 非要把每一行都点开或去执行列表对照。数据已经随列表回来，缺的只是列。
* **界面**：`Cases.vue` 列定义在「状态」与「操作」之间插 `{ key: 'last', label: '最近一次', width: '132px' }` + `#cell-last` 模板：有 `last_result` 时按 `resultClass(row.last_result)` 上色显示结果，`last_verdict_kind` 有值再挂一枚 `FAILURE_VERDICT` 徽标（`data-case-last-verdict`），title 写「最近一次执行：失败 · 归因：产品缺陷」；从没跑过显示「—」（title「这条用例还没有执行过」）。不额外发请求，纯读列表已返回的字段；不改 Rust。
* 覆盖：`autotest-workbench-verdict.test.mjs` 11 条（第 42 轮那条加 7 个接线断言：列定义、`#cell-last`、`data-case-last`、`resultClass(row.last_result)`、归因徽标、`styleOf(FAILURE_VERDICT, kind)`、title 模板）；走查 `case_rows_show_their_last_result`（按接口 `last_result` 逐行核对表格单元格：`checked:4`、`sample[0] = 掉线重连走查 → "失败 产品缺陷"`，全部一致）。
* 验收：`UI CHECK OK (143 checks)`（142 → 143）；autotest 单测全组 **239 passed**；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。
* 走查跑法记一笔：本轮第一次跑用了默认 `OUT`/端口（scratch 下 `autotest-plans-ui` + 4181），在既有断言「`「assert」回到内置实现`」处 10s 超时（与本轮改动无交集：那一步在计划页的内置适配器，用例表列渲染在另一页），且失败后进程没在 590s 内退出（`service.kill()` 在 Windows 上没带走子树的旧问题）。改用独立 `AUTOTEST_UI_CHECK_OUT=…/ui-check-r44` + `AUTOTEST_UI_CHECK_PORT=4183` 后连跑两次全绿（143 checks）。失败挂住不退出这件事仍未修，留给走查脚本自己的健壮性一轮。

### 第四十五轮（2026-12-22）— 走查脚本收尾：失败也一定会退出，服务整棵树关掉

* 起因：第 44 轮走查在某条既有断言上早挂之后，日志已经打出 `UI CHECK FAILED` 却直到 590s 超时都没退出。根因在收尾：两个走查脚本（`autotest-ui-check.mjs` / `autotest-ui-shots.mjs`）都是 `service.kill()` —— Windows 上只结束直接子进程、Node 仍攥着 child handle，加上 `openSync` 打开的日志 fd 从未 `closeSync`；而脚本只设 `process.exitCode` 不显式退出，任何残留 handle 都会把「已经跑完」的进程钉住。
* **共享收尾**：新文件 `scripts/autotest-service.mjs` —— `startService({bin, port, cwd, env, logPath})` 负责开日志与 spawn，返回的 `stop()` 在 Windows 走 `taskkill /pid <pid> /T /F`（整棵进程树，按 pid 不按进程名）、其它平台 `SIGKILL`；随后 `closeSync(logFd)`；全程 `try/catch`，已死的子进程或已关的 fd 都不抛。
* **两个脚本**：都改成 `startService` + `finally { started.stop() }`；`check` 的 `summary()` 改为返回退出码并在末尾 `process.exit(summary())`，`shots` 的失败分支直接 `process.exit(1)`。顺带去掉不再使用的 `spawn` import。
* 覆盖：新增 `autotest-ui-walkthrough-exit.test.mjs` 4 条（两脚本都走共享 helper、脚本里不得再出现 `spawn(` 与 `service.kill()`；helper 用 `taskkill /pid … /T /F` + `closeSync` + 两处不抛的 catch；`check` 的 `process.exit(summary())` 与 `shots` 的 `process.exit(1)` 且不再用 `exitCode`；helper 可 import 且 `stopService(undefined, undefined)` 不抛）。
* 实测：把 `AUTOTEST_UI_CHECK_UI_DIST` 指到一个只有一行残页 `index.html` 的目录，走查在「测试计划」标题等待处超时 → **53.2s 退出、rc=1**、日志末行 `UI CHECK FAILED (1 of 6 checks)`、事后 `tasklist` 无 `pi-autotest` 残留（这是本轮修的东西：以前会挂住）。
* 回归：正常走查 `UI CHECK OK (143 checks)`（独立 OUT/端口 4185）；截图线 `SHOTS OK (19 pages)`（`--out …/shots-r45`）；autotest 单测全组 **239 → 243 passed**；脚本自身跑了真实服务，证明 `startService`/`stop` 在成功路径也没问题。

### 第四十六轮（2026-12-22）— 用例抽屉执行历史：失败摘要跟着自己那一行走

* 起因：抽屉执行历史的失败摘要原本另起一块列表挂在行下面（`#<id>: <error_message>`），行上只有结果与耗时 —— 历史一长，哪行对应哪条错误得靠编号对；而且新加的归因徽标、耗时都在行里，错误却在行外。
* **界面**：行按钮改成两行：第一行维持原样（结果 / 归因徽标 / 用例名 / 耗时 ms / 时间），第二行 `data-history-error` 单行截断显示 `error_message`（全文进 `title`）；新增 `historyError(row)` 把空白压成空格并去掉首尾空白（多行报错不会把行撑开）。删掉行下面那块独立的错误列表。行按钮整块仍是一个点击目标（`data-history-row`）。
* 覆盖：`autotest-workbench-case-history-verdict.test.mjs` 3 条（新增 1 条：`historyError` 与空白压缩、`data-history-error`/`title`、`data-history-row`、旧 `#id: error` 列表不再出现）；走查 `case_history_rows_carry_their_error`（flaky 用例抽屉里 4 条带 `error_message` 的历史 → 4 个行内错误摘要，第一条文字 `命令退出码 3` 与接口一致、确实在行按钮内、独立错误列表 0 条）。
* 验收：`UI CHECK OK (144 checks)`（143 → 144）；autotest 单测全组 **244 passed**（243 → 244）；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第四十七轮（2026-12-22）— 执行列表行内「对比」：不用进详情就能跟上次并排看

* 起因：第 43 轮给详情页头部加了「对比上一次」，但从列表里扫红行时还得先点进详情才能对比。列表行本来就带着 id，后端给的执行列表就是新 → 旧，上一条就是隔壁行。
* **纯规则**：`executionCompare.ts` 加 `previousExecutionMap(rows)` —— 返回 `当前 id → 上一条 id`（同一份 `id`/`execution_id` 宽容解析，最早一条不在表里）；与详情页用的 `previousExecutionId` 同一口径（单测里互相核对）。
* **界面**：`Executions.vue` 操作列加 `router-link`「对比」（`data-row-compare`，title「把这一次和上一次执行 #N 并排看」），`previousOf = computed(() => previousExecutionMap(executions.value))` 用**未筛选**的 `executions`（不是排序/筛选后的 `visible`），所以筛选后「上一次」仍是真实的上一条；提前没有就这一条没有链接。操作列宽 96 → 128px 容两枚控件。**要点**：`@click.stop` —— 行本身点击会跳详情，不加这个链接的跳转会被行点击盖掉（首跑走查就撞在这：href 对，点完落到 `/executions/13`）。
* 覆盖：`autotest-workbench-execution-compare.test.mjs` 20 条（新增 1 条：映射矩阵、与 `previousExecutionId` 一致、列表接线含 `@click.stop`）；走查 `executions_list_rows_link_compare_with_previous`（首屏 13 行全部与 API 新→旧邻接一致、`problems:[]`，样例 `#13 → compare?a=11&b=13`）与 `executions_list_row_compare_opens_compare_page`（点第一枚对比 → 落地 URL 与 href 一致）。
* 验收：`UI CHECK OK (146 checks)`（144 → 146）；autotest 单测全组 **245 passed**（244 → 245）；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第四十八轮（2026-12-22）— 对比页归因卡的引子：走查把 `compareFailureLine` 两支都走一遍

* 起因：第 29 轮加的 `compareFailureLine`（「新增失败 N 条 / 仍然失败 N 条」）此前只有单测覆盖；走查一直只过对比表与筛表，没核对归因卡上那句到底说了什么、数字对不对。本轮不加功能，只补走查断言。
* **断言 1** `compare_triage_card_counts_what_changed`（既有批量对比那一对，0 新增 / 1 仍然失败）：拿对比表里含「新增失败」「仍然失败」的行数反推应得文案（`仍然失败 1 条`），核对归因卡引子是 `后一次 #16 仍然失败 1 条。`——规则 → 表格 → 卡片同一份数据，三处对得上。
* **断言 2** `compare_triage_card_names_the_new_failure`（新增）：用 flaky 用例「刚变红」那一对（绿 #12 → 红 #13，`flakyGreenId` 从 `POST …/run` 的 `runs[0].execution_id` 取）打开对比页，表里 1 行「新增失败」，归因卡写 `后一次 #13 新增失败 1 条。` —— 补上「新增失败」这一支（第一支里 regressed=0 走不到）。
* 验收：`UI CHECK OK (148 checks)`（146 → 148）；autotest 单测全组 **245 passed**（本轮无代码改动）；无 Rust 改动；走查用独立 OUT/端口 4188。

### 第四十九轮（2026-12-22）— 用例抽屉执行历史：↑/↓ 在行间移动焦点，Enter 打开

* 起因：历史行是普通 `<button>`，Tab 能到但要按很多次；一屏十条执行时想扫某一条的耗时/报错只能靠鼠标。
* **纯规则**：新文件 `lib/historyNav.ts` —— `neighborIndex(current, count, step)`：`count<=0` 原样返回、`current<0` 给 0、其余 clamp 到 `[0, count-1]`（两端停住，不绕回）。
* **界面**：`Cases.vue` 历史容器加 `data-history-list`，行上加 `@keydown.up.prevent="moveHistoryFocus($event, -1)"` / `@keydown.down.prevent="moveHistoryFocus($event, 1)"`；`moveHistoryFocus` 只在最近的 `[data-history-list]` 里按索引取行并 `.focus()`（不触发点击、不关抽屉）；旁白 title 写「按 ↑/↓ 在历史行间移动，Enter 打开 #N」。Enter 不另加处理器，交给按钮原生 click（避免重复触发）。
* 覆盖：`autotest-workbench-case-history-verdict.test.mjs` 4 条（新增 1 条：`neighborIndex` 两端 clamp / 空表 / 负索引，以及页面接线含两个 `.prevent` 与「没有 `@keydown.enter`」）；走查 `case_history_rows_move_focus_with_arrows`：抽屉 5 行，轨迹 `[0,1,2,1,0]`（↓↓↑↑↑，最后两下停在 0），Enter 打开焦点那条 → `/executions/16`（= 最近一条 `latestTwo[0]`），随后回抽屉继续后面的对比断言。
* 验收：`UI CHECK OK (149 checks)`（148 → 149）；autotest 单测全组 **246 passed**（245 → 246）；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第五十轮（2026-12-22）— 批量归因后列表行徽标就地在位变化（顺带修掉一条走查竞态）

* 起因：批量归因的走查只看 API 与「未归因筛选下行消失」，没直接断言列表行从「未归因」变成归因徽标。因为在未归因筛选下那一行本来就该消失，看不到徽标变化。
* **断言** `batch_triage_badge_updates_in_place`：本轮现场建一条必红用例（`POST /cases` + `POST /scripts` `exit 3`，名叫「归因徽标即时变化夹具」）、跑一次得未归因的失败执行 #17，在**全量**执行列表里定位该行 → 归因前文字含「未归因」→ 行内勾选 → 批量归因选「环境问题」+ 备注「走查：行内徽标即时变化」→ 不刷新页面等该行文字变成「环境问题」（`waitForFunction`）→ 行仍在、徽标 `title` 等于备注、接口读回 `kind=environment` + 同备注。实测 `before:"#17 badge_case.txt 失败 … 未归因 …"` → `after:"… 环境问题 …"`、`badgeRowStillThere:true`、`badgeNoteTitle:1`。
* 用例故意不在夹具阶段建、也不用 flaky 那条：更早的用例页断言靠「第一行是夹具一」（首跑就撞了：新用例抢了首行，`case_edited_from_ui` 把新用例改掉、夹具一没进位），而 flaky 那条的失败次数被后面的 flaky 规则断言钉着。
* **顺手修掉一条走查竞态**（既有失败「`「assert」回到内置实现` 超时」本次又复现）：`Stages.vue` 保存接入方式后还会 `load(true)` 重读阶段列表，busy 到重读结束才清；走查在第一次保存的 toast 一出就切下拉回内置，重读落地把下拉重置回 `http`，于是第二次保存又发 http、toast 永远等不到。`waitAdapterIdle(阶段名)` 等该卡保存按钮重新可用再切下拉（两次保存后各等一次）。产品侧同一窗口的竞态（保存后重读覆盖用户刚改的下拉）仍在，本轮只改走查时序，记作残留。
* 验收：`UI CHECK OK (151 checks)`（149 → 151：新增夹具 1 条 + 断言 1 条）；两次连跑均绿（端口 4193/4194）；autotest 单测全组 **246 passed**（本轮无代码改动）；无 Rust 改动。另：首跑 `pi-autotest did not become healthy`（20s 内 `/api/health` 未通、service.log 却已打印 ready），重试即过，未见规律。

### 第五十一轮（2026-12-22）— 保存接入方式后的静默重读不再冲掉用户刚改的下拉

* 起因：第五十轮走查里那条竞态定位到产品侧：`Stages.vue` 的 `saveAdapter` 成功后 `await load(true)` 整表重建 `drafts.value`；用户若在这次重读落地前改了同一张卡的接入方式（下拉/地址），选择会被服务端旧值覆盖 → 再点保存就把错的值提交了。这是 stale async 结果覆盖用户输入，不只是走查时序问题。
* **纯规则**：新文件 `lib/stageDrafts.ts` —— `sameDraft(a, b)`（5 个字段全比）与 `mergeDrafts(current, baseline, fresh)`：当前 == 基线（没动过）取服务端 `fresh`；当前 != 基线（改过未保存）保留 `current`；`fresh` 里没有的阶段丢弃；没基线（首次加载）取 `fresh`。
* **界面**：`Stages.vue` 记录 `baselineDrafts`（每次读完服务端后的原样）；`load(quiet)` 改为 `drafts.value = quiet ? mergeDrafts(drafts.value, baselineDrafts.value, fresh) : fresh` —— **只有保存后的静默重读**保留手改草稿；显式点「刷新」仍按服务端原样重置（用户点它就是要重读）。原 `drafts.value = next` 整表覆盖已删。
* 覆盖：新测试 `apps/desktop/test/autotest-stage-drafts.test.mjs` 5 条（没动过取新值 / 改过保留手改 / 服务端删掉的阶段消失、无基线取新值 / 5 个字段任一变动都算脏 / 页面接线：`mergeDrafts` 仅 quiet 分支、`baselineDrafts.value = fresh`、无 `drafts.value = next`、保存走 `load(true)`）。
* 验收：autotest 单测全组 **251 passed**（246 → 251）；走查 `UI CHECK OK (151 checks)` 仍绿（含接入方式两次保存的 toast）；`vue-tsc -b` + `vite build` rc=0。竞态本身在真实页面上难以稳定复现，此处以纯规则单测 + 接线断言证明，未加走查断言。

### 第五十二轮（2026-12-22）— 走查钉住「显式刷新按服务端重置草稿」这条分支

* 起因：第五十一轮把 `load(quiet)` 的静默重读改成保留手改草稿，但显式「刷新」仍按服务端重置 —— 这一对分支容易在后续改动里被顺手合成一个，走查里没有任何东西拦着。
* **断言** `stage_refresh_resets_unsaved_draft`：承接「assert 卡切回内置」之后（该卡 idle、状态 `builtin`）→ 把下拉改成 `command`（不保存，`dirtyBeforeRefresh: "command"`）→ 点页面「刷新」→ 等该卡下拉回到 `builtin` → 从接口读回 `assert.adapter.kind === 'builtin'`。实测 `{"dirtyBeforeRefresh":"command","selectAfterRefresh":"builtin","server":"builtin"}`。放在这里是因为同一张卡刚做完保存、下拉与 `waitAdapterIdle` 都在状态里，不额外开页面。
* 验收：`UI CHECK OK (152 checks)`（151 → 152）；autotest 单测全组 **251 passed**（本轮无代码改动）；无 Rust 改动。

### 第五十三轮（2026-12-22）— 执行列表操作列：「对比」与「重跑」在 1024 宽仍并排一行

* 起因：执行列表操作列现在并排放「对比」链接（`data-row-compare`）与「重跑」按钮，此前没有任何宽度断言；1024 宽下最容易被挤成两行或顶出视口。
* **断言** `execution_row_actions_sit_on_one_line`：视口 1024×900 打开执行列表，取前 6 条带「对比」的行，逐行量两个控件的 `getBoundingClientRect()`：垂直中心差 ≤2px（同一行）、对比右边不越过重跑左边（不重叠）、两端都在视口内、两个控件高 ≥24px，且至少量到 3 行。实测 `rows: 6`、`heights: [28, 28]`、`gap: 6`、`sameLine/noOverlap/insideViewport` 全 true。量完把视口还原 1280 再进主题段。
* 验收：`UI CHECK OK (153 checks)`（152 → 153）；autotest 单测全组 **251 passed**（本轮无代码改动）；无 Rust 改动。

### 第五十四轮（2026-12-22）— 用例抽屉执行历史：Home / End 跳到首尾

* 起因：第五十轮的 ↑/↓ 一屏十条要点很多下才到最早那条，缺首尾直达。
* **纯规则**：`lib/historyNav.ts` 增 `edgeIndex(count, edge)`：`first` → 0、`last` → `count-1`，空表给 -1（调用方据此不动）。`Cases.vue` 把取行逻辑抽成 `historyRowsIn(event)`（↑/↓ 与 Home/End 共用），新增 `moveHistoryEdge($event, 'first'|'last')` 绑到 `@keydown.home.prevent` / `@keydown.end.prevent`；行 `title` 改为「按 ↑/↓ 在历史行间移动（Home/End 到首尾），Enter 打开 #N」。
* 覆盖：`autotest-workbench-case-history-verdict.test.mjs` 6 条（新增 1 条：`edgeIndex` 首/末/单条/空表 + 页面接线两键位与 title 字样）；走查 `case_history_rows_jump_to_ends`：5 行时 `End → 4`、`Home → 0`（接着原有的 Enter 打开验证照旧）。
* 验收：`UI CHECK OK (154 checks)`（153 → 154）；autotest 单测全组 **252 passed**（251 → 252）；`vue-tsc -b` + `vite build` rc=0。

### 第五十五轮（2026-12-22）— 用例抽屉：Esc 关闭并把焦点还给「详情」按钮

* 起因：右侧用例抽屉只有鼠标能关（X / 底部「关闭」），键盘用户打开后要一路 Tab 过去；而全局「Esc 关浮层并归还焦点」只覆盖了帮助弹层。抽屉本身是 `v-if` 侧栏，不是对话框，没有任何键位。
* **界面 `Cases.vue`**：`drawerOpener` 记住打开抽屉前聚焦的元素（只在抽屉由关变开时记，抽屉里换用例不覆盖，否则焦点会还给抽屉里的按钮）；`closeDrawer(restoreFocus = true)` 统一收口 —— 关掉后 `nextTick` 把焦点还给仍在文档里的 opener；`handleKeydown` 增 `Escape && drawerOpen && !editOpen && !createDialogOpen` 分支（编辑/新建对话框开着时 Esc 归它们）。两处关闭按钮改调 `closeDrawer()`；`openExecution` 导航走 `closeDrawer(false)`（不还焦点）。抽屉根加 `data-case-drawer`。
* 覆盖：新测试 `apps/desktop/test/autotest-case-drawer-escape.test.mjs`（wiring 检查：opener 只在未开时记、`closeDrawer` 的还原条件、Esc 分支守卫、两处按钮都走 helper、页面里再无 `drawerOpen = false`、`openExecution` 走 `closeDrawer(false)`）；走查 `case_drawer_closes_on_escape_and_returns_focus`：点首行「详情」→ 抽屉出现（1）→ Esc → 抽屉消失（0）且 `document.activeElement` 文本是「详情」。
* 验收：`UI CHECK OK (155 checks)`（154 → 155）；autotest 单测全组 **253 passed**（252 → 253）；`vue-tsc -b` + `vite build` rc=0。已知边界：抽屉开着时若焦点在抽屉内输入框（本抽屉无可输入控件）Esc 也关；将来到抽屉里加表单时要重新看这条守卫。

### 第五十六轮（2026-12-22）— 用例页对话框 Esc 关闭 + 快捷键首次走查（顺手删掉失效的 Ctrl+F）

* 起因：快捷键只有帮助表在说、走查一条都没按过；同时 `handleKeydown` 里的 Esc 只管抽屉，**新建/编辑对话框按 Esc 没反应**（`ConfirmDialog` 倒是支持）。另外发现 `Ctrl+F` 的处理指向 `input[placeholder*="搜索"]`，而用例页现在根本没有搜索框 —— 这条键位一直是死的。
* **界面 `Cases.vue`**：Esc 先关最上层——`editOpen || createDialogOpen` → `closeDialogs()`，再 `drawerOpen` → `closeDrawer()`；`dialogOpener` 记下是谁打开的（`openCreateDialog()` / `openEdit` 开头 `rememberDialogOpener()`，Ctrl+N 也走 `openCreateDialog()`），`closeDialogs()` 关两者并把焦点还给 opener；两处「取消」按钮改调 `closeDialogs()`；创建成功后清 `dialogOpener`。**删掉死的 Ctrl+F 分支**（不改帮助表，也不在帮助里宣称它）。
* **帮助表 `ProjectNavPalette.vue`**：加一行「关掉浮层 / 对话框 Esc」（现在真的是这样）。
* 覆盖：新测试 `autotest-case-shortcuts.test.mjs` 2 条（Esc 分支先对话框后抽屉、`dialogOpener`/`closeDialogs` 接线、两处入口 `@click="openCreateDialog"` 与两处「取消」各 2 个、`e.key === 'f'` 与帮助表 `Ctrl + F` 都没了、帮助表列出的键位在页面里确有实现）；原 `autotest-case-drawer-escape.test.mjs` 的 Esc 正则跟着更新。走查两条：`case_shortcuts_ctrl_n_and_ctrl_slash`（`{"createDialogShown":1,"createDialogGone":true,"treeShown":1,"listBackRows":5}`：Ctrl+N 开新建、Esc 关；Ctrl+/ 切到脑图 `#jsmind_container`，再按回列表仍有 5 行）；`case_edit_dialog_closes_on_escape`（`{"editDialogShown":1,"editDialogGone":true,"focusAfterEditEsc":"编辑"}`：点首行「编辑」→ Esc 关掉且焦点回到那颗「编辑」按钮）。
* 验收：`UI CHECK OK (157 checks)`（155 → 157）；autotest 单测全组 **255 passed**（253 → 255）；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第五十七轮（2026-12-22）— 用例列表加文本搜索框，Ctrl+F 真的有东西可聚焦了

* 起因：上一轮删掉了指向不存在输入框的 Ctrl+F。用例列表本身也一直只能靠模块/优先级/状态/类型下拉与断言状态三档来筛，几百条时想按名字找一条得拉完整个表。
* **纯规则**：新文件 `lib/caseSearch.ts` —— `matchesCaseQuery(c, query)`：名称 / `title` / 模块 / 标签（数组或字符串）/ 前置条件 / 用例号拼成一个小写干草堆，查询按空白切词、**每个词都要命中**（AND，可落在不同字段），空串或全空白不过滤。
* **界面 `Cases.vue`**：`FILTER_DEFAULTS` 加 `q: ''`（因此进 URL query 与保存视图，`clearFilters` 同步补 `q`）；`visibleCases` 先过 `matchesCaseQuery(c, filters.value.q)`（脑图视图用的是同一份可见列表）；工具行在「筛选」前加 `input type="search" data-case-search aria-label="搜索用例" placeholder="搜索用例：名称 / 模块 / 标签"`，`v-model="filters.q"` 边打边筛（useListQuery 已有 150ms 防抖写 URL）。恢复 Ctrl+F：聚焦 `[data-case-search]`。
* **帮助表 `ProjectNavPalette.vue`**：重新加「搜索用例（用例页）Ctrl + F」一行，现在它指向真实存在的输入框。
* 覆盖：新测试 `apps/desktop/test/autotest-case-search.test.mjs` 4 条（空查询保留全部 / 名称·模块·标签·前置·title·用例号·大小写不敏感·不命中 / 多词 AND 跨字段 / 页面接线：导入、`q: ''`、过滤调用、清空含 q、搜索框属性）；`autotest-case-shortcuts.test.mjs` 的第 2 条改为「帮助表只列真的实现的键位」（Ctrl+F 指向 `[data-case-search]`、帮助表有该行，其余键位仍核）。走查两条：`case_search_narrows_the_list`（`{"rowsBeforeSearch":5,"rowsAfterSearch":1,"rowsAfterClear":5,"row":"命令退出码为 0 时通过 …"}`：填「命令退出码」只剩 1 行且是夹具一，清空回到 5 行）；`case_shortcut_ctrl_f_focuses_search`（`focused=true`：先 blur，再 Ctrl+F，焦点落在搜索框）。
* 验收：`UI CHECK OK (159 checks)`（157 → 159）；autotest 单测全组 **259 passed**（255 → 259）；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第五十八轮（2026-12-22）— 搜不到时：空态点名搜的词，并给一颗「清空搜索」

* 起因：上一轮加了搜索框，但搜不到时表格里还是那句「当前筛选下没有用例」—— 看不出是搜索词造成的，也没有一键清掉搜索的入口（只能自己去清空输入框，或连模块/优先级一起清）。
* **界面 `Cases.vue`**：`searchQuery = computed(() => filters.value.q.trim())`；`clearSearch()` 只清 `q`（保留其它筛选）并 `announce('已清空搜索词')`。空态标题三分支：没用例 → 「还没有用例」；有搜索词 → `没有用例匹配「<词>」`；否则 → 「当前筛选下没有用例」。hint 在搜索分支写「换个词试试，或清掉搜索看全部（一共 N 条）」——把总数带上，读者知道不是真的没数据。动作区：搜索分支出 `data-clear-search` 「清空搜索」（主）+「清空全部筛选」（次），非搜索分支仍是原来的「清空筛选」/「新建用例」。
* 覆盖：`autotest-case-search.test.mjs` 加第 5 条（`searchQuery`、`clearSearch` 只清 q、标题三分支、hint 带总数、`data-clear-search` 绑 `clearSearch`、「清空全部筛选」独立保留）；走查 `case_search_empty_state_offers_clear`：填「绝不存在的词zzz」→ 空态标题含 `没有用例匹配「绝不存在的词zzz」`、`[data-clear-search]` 恰好 1 颗 → 点它 → 行数回到 5、输入框为空。实测 `{"hasTitle":true,"clearSearchBtn":1,"rowsAfterClearSearch":5,"searchValueAfterClear":""}`。
* 验收：`UI CHECK OK (160 checks)`（159 → 160）；autotest 单测全组 **260 passed**（259 → 260）；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第五十九轮（2026-12-22）— 脑图两个真 bug：切走再切回一片空白、搜索词不作用到脑图

* 起因：上轮只断言了 `#jsmind_container` 存在。动这条时发现两处真问题：
  1. `initMindMap()` 开头 `if (jm) return` —— 容器是 `v-if` 出来的，切回列表再切回脑图拿到的是**新 div**，实例绑在旧 div 上，于是第二次进来完全不画（一片空白）。另外实例里是首次打开时的 `cases.value` 快照。
  2. `buildMindMap()` 遍历 `cases.value`（全部），搜索词/筛选在脑图里不生效。
* **界面 `Cases.vue`**：`disposeMindMap()`（清掉 100ms 防抖计时器、`jm = null`）+ `initMindMap()` 先 dispose 再新建 `new jsMind(options)`、`jm.show(mindData)`（不再用已弃用的 `jsMind.show(...)` 静态方法），每次渲染前 `holder.innerHTML = ''`；`watch(viewMode)` 进脑图 init、离开 dispose；新增 `watch(visibleCases, …)` 在脑图里改搜索词/筛选/用例列表变了时重画。`buildMindMap()` 改走 `visibleCases.value`（根节点 topic 也是可见条数）。
* 覆盖：新测试 `apps/desktop/test/autotest-case-mindmap.test.mjs`（接线：`mindTimer`/`disposeMindMap`、`initMindMap` 先 dispose 并守 `viewMode`、`new jsMind` + `jm.show`、真代码里不再有 `if (jm) return`（注释不算）、`watch(viewMode)` 两分支、`buildMindMap` 走 `visibleCases`、`watch(visibleCases)` 重画）；走查 `mind_map_renders_nodes_and_follows_the_search`：整树 7 个 `jmnode`（1 根 + 模块 + 5 条用例，含夹具一）→ 切列表再切回仍 **7**（旧代码这里会是 0）→ 在里面搜「命令退出码」→ **3** 个节点且 topics 为 `["用例 (1)","未分组 (1)","命令退出码为 0 时通过"]`、不含「归因徽标」→ 清空搜索回到 7；随后切回列表（后面的编辑对话框断言要用表格行）。
* 验收：`UI CHECK OK (161 checks)`（160 → 161）；autotest 单测全组 **261 passed**（260 → 261）；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第六十轮（2026-12-22）— 脑图叶子顺序跟列表当前排序一致

* 起因：上一轮把脑图接上 `visibleCases`（搜索/筛选生效），但叶子顺序仍是后端返回顺序：列表点表头「用例」切成倒序，切到脑图还是正序 —— 同一批用例两套顺序。
* **界面 `Cases.vue`**：`buildMindMap()` 改遍历 `sortedCases.value`（可见集 + 当前排序键/方向；根节点 topic 仍是可见条数）；重画 watch 改盯 `sortedCases`（它依赖 `visibleCases`，所以搜索/筛选/排序/用例变化都覆盖）。
* 走查 `mind_map_leaves_follow_list_sort`：点表头「用例」切到倒序（`th[aria-sort="descending"]`）→ 从表格读每行（用例名 + 模块）→ 切脑图按 `nodeid` 前缀（`root` / `mod-*` / 叶子）还原分组与叶子顺序 → 逐模块与表格顺序逐项比对；实测 5 条全在「未分组」，表格与脑图叶子同为 `["重试预算走查","无脚本用例","命令退出码为 0 时通过","归因徽标即时变化夹具","掉线重连走查"]`（倒序）。比完切回列表并把排序拨回「用例」升序，后面断言不依赖倒序。
* 覆盖：`autotest-case-mindmap.test.mjs` 更新为 `sortedCases` + `watch(sortedCases, …)` + 走查新断言名。
* 验收：`UI CHECK OK (162 checks)`（161 → 162）；autotest 单测全组 **261 passed**（本轮无新增测试条数）；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 第六十一轮（2026-12-22）— 保存视图带搜索词往返 + 脑图容器写明只读

* 起因：搜索词进了 `FILTER_DEFAULTS`（因此会进保存视图），但保存视图此前在走查里一条都没覆盖 —— 「存含搜索词的视图 → 清空 → 点视图 → 搜索词与行数一起回来」这条往返没断言。另把脑图容器加了一句只读说明（上一轮候选 ②）。
* **界面 `Cases.vue`**：`#jsmind_container` 加 `title="用例脑图（只读）：按模块分组，组内顺序跟列表当前排序一致；搜索与筛选同样作用到它"`。
* 走查 `saved_view_keeps_the_search_term`：开「筛选」面板 → 搜索框填「命令退出码」（剩 1 行）→ 点「保存当前筛选」→ 视图名填「只搜命令退出码」→ 保存 → 视图标签出现（`[data-saved-view="只搜命令退出码"]`）→ 清空搜索（回到 5 行）→ 点视图名 → 搜索框变回 `命令退出码`、表格回到 1 行 → 删掉该视图（面板还开着时确认 `[data-saved-view]` 为 0）→ 清空搜索、收起面板（后续断言不受影响）。实测 `{"savedViewChip":1,"rowsBeforeApply":5,"searchAfterApply":"命令退出码","rowsAfterApply":1,"viewsLeft":0}`。纯规则侧（`snapshotQuery`/`parseViews` 含 `q` 键）早由 `autotest-workbench-saved-views.test.mjs` 覆盖，本轮不动它。
* 覆盖：`autotest-case-mindmap.test.mjs` 加一条断言脑图容器 `title` 字样。
* 验收：`UI CHECK OK (163 checks)`（162 → 163）；autotest 单测全组 **261 passed**；`vue-tsc -b` + `vite build` rc=0；无 Rust 改动。

### 仍开着

**无。** review 的 16 条问题全部有结论：15 条已解决、1 条（#9）走查/批量条全覆盖；产品侧第 16–61 轮（重试账本可见 → 单条运行重试预算 → flaky 证据链 → 真数据走查 → 失败归因 → 归因回写 → 保存视图 → 按归因改写判定 → 归因 → 缺陷单 → 批量归因 → JUnit 导出 → 缺陷单跳回执行 → 两次执行对比 → 对比页就地归因开单 → 只看有变化 → 对比报告导出 → 对比行的用例号链到用例抽屉 → 读数卡按类筛表 → 抽屉里的对比这两次 → 截图线补跑 + 对比页进窄屏守门 → 对比页列后一次失败步骤 → 失败步骤标上次也失败 → 对比报告带上失败的步骤 → 对比报告带上后一次归因 → 抽屉执行历史带归因徽标 → flaky 卡片用例名直链用例抽屉 → 用例列表工具条「未归因 N」→ 详情页头部「对比上一次」→ 用例行「最近一次」列 → 走查脚本收尾（失败也退出、服务整棵树关）→ 抽屉历史失败摘要进行 → 执行列表行内「对比」→ 对比页归因卡引子两支走查 → 抽屉历史 ↑/↓ 行间移动 → 批量归因行内徽标就地变化 + 走查保存竞态 → 保存后静默重读保留手改草稿 → 显式刷新重置草稿走查 → 执行列表操作列并排一行 → 抽屉历史 Home/End → 抽屉 Esc 关闭还焦点 → 对话框 Esc 关闭 + 快捷键走查 + 删死 Ctrl+F → 用例列表文本搜索 + Ctrl+F 回位 → 搜不到的空态与「清空搜索」→ 脑图重画 + 跟随搜索 → 脑图叶子跟列表排序 → 保存视图带搜索词往返 + 脑图只读说明）也各自有结论。走查 163 项全绿。
批量条现已覆盖五个页面：用例 / 缺陷 / 脚本 / 执行 / 运行记录（审批那页用的是确认框式批量）。
