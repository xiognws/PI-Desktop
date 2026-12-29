# 文件管理器 0.16.0 → 0.17.0：性能与交互对比报告

**结论：同一台 Windows 机器上，10 万文件项目里，第二次起换词搜索的插件处理耗时中位数从 731.16 ms 降到 4.45 ms（164.49 倍）。1 万文件项目里，从搜索框输入到首条结果出现并经过两帧，从 323.5 ms 降到 28.5 ms（11.35 倍）。** 两者不是同一个指标。没有证据表明整个文件管理器快了 100 倍。

第一轮测量发现重复展开略慢，保留了该轮数据，并对中等规模目录做了第二次优化。最终版重复展开变快，但**首次展开的单次观测仍比原版慢 8.0 ms**。所有倍数用未四舍五入的中位数相除。

[交付与任务清单](TODO.md) · [原版样本](before.json) · [首轮样本](first-pass.json) · [首轮汇总](first-pass-summary.json) · [最终样本](after.json) · [复算汇总](summary.json) · [菜单与移动](menus.json) · [回归记录](checks.json) · [真实监听压力测试](stress.json)

## 1. 用户看得见的变化

下表为隔离 Electron 运行**生产视图**的计时，单位 ms。事件起点到指定 DOM 条件成立，再等两次 `requestAnimationFrame`，是估计可见时间，不是物理显示时间。每个版本各执行 10 次，第一次另列，以下使用后 9 次；P95 按最近秩计算，这个样本量下等于最大值，不是线上尾延迟保证。

| 操作 | 原版中位数 → 最终中位数 | P95 原 → 新 | 加速 | 耗时减少 |
|---|---:|---:|---:|---:|
| 1 万文件，输入关键词到首条匹配可见 | 323.5 → 28.5 | 323.6 → 30.6 | 11.35× | 91.2% |
| 重新展开含 100 个子目录的 `src`，到首个子项可见 | 17.7 → 11.9 | 23.8 → 17.1 | 1.49× | 32.8% |
| 2,000 条产物，树形 → 列表 | 121.3 → 11.6 | 150.6 → 11.9 | 10.46× | 90.4% |
| 2,000 条产物，列表 → 树形 | 110.1 → 11.8 | 118.0 → 12.0 | 9.33× | 89.3% |

- **首次操作，单次样本，未混入上述中位数**：搜索 340.2 → 81.3 ms；展开 35.4 → 43.4 ms。首次展开的 DOM 条件也从 19.8 变为 22.0 ms。一次观测不足以判断持续退化；此处不宣称首次展开变快。
- **为什么又做了一轮**：首轮重复展开两帧中位数 18.4 ms，原版 17.7 ms。该目录约 100 行，原有 150 行门槛下会一次挂载全部行。只将资源树窗口化门槛改为 64 行后复测，DOM 中位数 9.2 → 4.4 ms，两帧 17.7 → 11.9 ms。其余列表门槛未改。9 次有 8 次在 16 ms 内，最慢 17.1 ms。
- **产物节点数量**：列表实际挂载文件按钮 2,000 → 28，减少 98.6%；树形 2,000 → 37，减少 98.15%。两个版本都能滚到 `note-2000.txt`。这不是内存节省比例。计时用模拟 Host 的 10 页产物，测切换，不含首次拉取；另有真实宿主安装测试验功能。
- **右键菜单和拖放**：另用真实指针跑 [菜单脚本](../../../tests/electron/verify-menus.cjs)，关闭监听，各预热 1 次、计 5 次。文件菜单 8.4 → 7.8 ms、目录菜单 8.1 → 7.4 ms、标签菜单 8.4 → 8.1 ms，差异小且文件菜单最大值从 8.4 增至 9.5 ms，不作显著提速结论。单个 7 字节文件在两个本地目录间移动，从 `drop` 到目标行出现再经两帧为 42.0 → 24.4 ms，减少 41.9%；每次核对文件内容。不是大文件吞吐或跨盘测试。

## 2. 搜索到底快了多少

使用真实 `main.js` 的 `onPanelInvoke('fm.search', …)`，测试项目和目录在本地磁盘创建。计时包含遍历、匹配、全部分页、调用方收集路径，不含 IPC、界面、生成夹具和排序计算摘要。`fm.watch` 已启动。首次指该项目没有插件索引，不代表清空了 OS 文件缓存。

| 规模 | 场景 | 原版 → 最终，ms | P95 原 → 新，ms | 加速 |
|---:|---|---:|---:|---:|
| 1,000 | 首次完整查询，1 次 | 18.801 → 13.852 | — | 1.36× |
| 1,000 | 换词查询，9 次中位数 | 8.950 → 0.266 | 11.774 → 8.438 | 33.63× |
| 1,000 | 返回全部 1,000 条，5 次中位数 | 9.397 → 0.374 | 9.562 → 0.652 | 25.14× |
| 10,000 | 首次完整查询，1 次 | 101.117 → 60.776 | — | 1.66× |
| 10,000 | 换词查询，9 次中位数 | 69.001 → 0.424 | 78.187 → 39.107 | 162.62× |
| 10,000 | 返回全部 10,000 条，5 次中位数 | 69.987 → 0.951 | 76.203 → 1.666 | 73.59× |
| 100,000 | 首次完整查询，1 次 | 1,112.086 → 607.196 | — | 1.83× |
| 100,000 | 换词查询，9 次中位数 | 731.156 → 4.445 | 835.542 → 414.374 | 164.49× |
| 100,000 | 返回全部 100,000 条，5 次中位数 | 732.950 → 15.916 | 744.757 → 19.497 | 46.05× |

**不能只看中位数。** 10 万文件的 9 次换词有 8 次在 10 ms 内，另一次为 414.37 ms；1 万文件也有一次 39.11 ms。首个换词样本没有被剔除。计时没有记录每次缓存命中原因，因此不能把所有换词都称为纯缓存命中。10 万文件第一次扫描的**首个响应**从 100.68 到 101.00 ms，基本持平，首个分页响应也可能没有匹配项。完整扫描则从 12 次请求减至 7 次。

**结果校验**：每 100 个测试文件一个目录，额外放入 `.gitignore`、应被忽略的文件和拒绝读取的 `.netrc`。查询 `item-0000.ts` 一次，再查 `item-0001.ts` 至 `item-0009.ts`，最后查 `item-` 五次，每次最多 200 条。三档共 `3 × (1 + 9 + 5) = 45` 对。每次断言预期条目数、无重复；新旧再逐对核对关键词、计数和排序后路径的 SHA-256，**45/45 一致**。10 万条全量结果确实读完 500 页。摘要验证的是集合，不单独证明展示顺序。另有小样本回归逐项核对顺序。

## 3. 做了哪些改动

| 区域 | 之前 | 最终版 | 如何核验 |
|---|---|---|---|
| 搜索 | 新词重新扫盘，各级反复读祖先规则，输入固定等 220 ms | 搜索时继承规则，完整扫描后建立有界内存索引；长词等 16 ms、单字符等 80 ms。首批立即显示，后续合并发布 | [搜索实现](../../../main.js)、[索引回归](../../../views-src/verify-search.mjs)、[实测](after.json) |
| 目录与 Git | 可见目录串行刷新；列表响应等待 Git | 同路径读取可共用请求，手动刷新最多 4 路并发，复用未变行；Git 探测未完成时先显示目录，单次票据补回已验证条目的徽标 | [目录读取](../../../views-src/src/lib/directoryLoad.ts)、[暂停 Git 探测测试](../../../views-src/verify-list-git.mjs) |
| 文件树 | 父目录不匹配会挡住已展开的匹配子项；新建和重命名弹窗 | 保留命中祖先、高亮、转项目搜索、F2/行内创建、方向键、滚动锚点、删除后相邻选中、拖拽边缘滚动与禁止落点、Ctrl/Cmd 或 Shift 多选复制路径和打开 | [资源树](../../../views-src/src/components/Tree.tsx)、[500 行 DOM 验证](../../../views-src/verify-tree.mjs)、[桌面流程](../../../tests/electron/verify-workflow.cjs) |
| 标签操作 | 无快速打开、拖拽排序和最近关闭恢复 | Ctrl/Cmd+P 查找，Ctrl/Cmd+Tab 回最近文档，Ctrl/Cmd+Shift+T 重开文件，Alt+方向键前后导航；中键关闭、文档拖动排序。预览默认关闭，可单击预览、双击或编辑固定。补上切换产物前的编辑快照 | [标签状态](../../../views-src/src/lib/documentTabs.ts)、[快捷操作用例](../../../tests/electron/verify-tab-navigation.cjs) |
| 动效 | 箭头旋转，但文件夹图形直接替换 | 固定图形，前盖与箭头 140 ms 同步；眼睛斜线变化、按钮按压、底栏指示条与布局背景平移；刷新超过 120 ms 才旋转，完成/失败有独立状态。减少动态效果时保留静态反馈 | [按钮](../../../views-src/src/components/IconButton.tsx)、[样式](../../../views-src/src/styles/index.css)、[产物样式](../../../views-src/src/styles/artifacts.css) |
| 会话产物 | 两套分组重复构建，展开的行全部挂载 | 仅计算当前分组，复用排序器、版本索引及未变化数据；扁平窗口跨轮次，切换时定位选中快照；刷新保留已加载范围，失败不覆盖已有预览 | [产物视图](../../../views-src/src/components/SessionArtifacts.tsx)、[模型与回归](../../../views-src/verify-artifacts.mjs) |

### 使用边界与成本

- 没有对所有项目启动后台扫描。首次完整查询才建索引，仅在本地监听有效时复用，不保存正文、不写入磁盘。单个监听作用域，最多 15 万条、累计 800 万路径字符，复用期限 30 秒。规则简单且可判定的单个小叶目录才局部修复，不确定时重新扫描。关闭监听、索引过期、目录切换和事件失效均可能回到扫描速度。目录分页仍会读到末尾，不是仅按需读取可视区磁盘元数据。
- 产物刷新会核对已经加载的范围，新增和淘汰可能需要重新取多页，未实现任意更新都只增量插入一个节点。长列表减少挂载数量，不等于不持有其余数据。生产视图文件从 6,930,158 到 6,954,685 字节，增加 24,527 字节，约 0.35%。没有测量常驻内存或长期泄漏趋势。
- 批量操作限本地普通文件的打开和复制路径，不新增批量删除。重开读取磁盘，不恢复已明确放弃的草稿。快捷打开最多 40 个候选，不截断普通搜索。Alt+左右在文本输入区让给编辑操作。按键须由宿主转发。
- 数据只适用于此 Windows 环境、合成项目和本次样本，不承诺所有机器、冷启动、网络盘、SSH、实际渲染帧率或每次都能达到这些数字。未测持续 60 FPS、打字到显示的物理延迟、内存峰值、长时间老化或全部文件类型的标签切换耗时。未对真实 SSH 服务器、远端 Git 传输、macOS/Linux 进行实机测试。

## 4. 正确性与安装验收

- [构建及回归记录](checks.json)：`pnpm typecheck`、`pnpm build`、`pnpm verify` 的 22 个脚本通过，含额外开启的 Chrome DOM 检查。文件名回归记录 213 个命中，首次 5 次目录读取，之后复用时零次目录读取。暂停 Git 探测的回归在释放探测前已读两页 531 项，随后逐项核对旧接口的徽标、目录汇总、路径拒绝与票据不可重用。
- [真实监听压力检查](stress.json)：24 层深目录，同时新增 320 个文件，再改名 160 个、删除 160 个；加入忽略规则后剩 110 个可见结果，按 37 条分页，连续 20 次与预期路径逐条一致。使用实际 `fs.watch` 事件，不是原始耗时基准。
- **13 组隔离 Electron**：`workflow`、`tab-navigation`、`explorer`、`loading`、`menus`、`doc-tabs`、`session-routing`、`markdown`、`file-lines`、`history-location`、`workbench`、`scale`、`pdf` 均退出 0。覆盖 3,600 文件目录末项、6,600 条搜索、2,100 条 Git 变更、文件移动后保存、草稿冲突、外部改动、编辑选区和滚动、PDF 清理、400 条产物跨页定位。批量复制用测试剪贴板，不覆盖用户剪贴板。
- **2 组安装验收**：临时 Desktop 配置和真实 Rust Host 安装最终 `.piplug`，分别通过项目/会话切换、临时会话、真实回合产物、树形/列表、版本比较、另存副本、根目录隔离。没有安装到日常使用环境。安装测试用本机已构建的 Desktop `0.25.2-beta.6`；宿主工作区 HEAD `c2590a253`，含既有本地改动，不把它当成纯净发行版。
- **排错留痕**：修正了 Windows 临时 Git 配置中路径反斜杠的写入、加载用例启动时序、关闭 Electron 后再次取进程句柄的问题。原版也能复现活动栏 `End` 错误断言：已有第四项“会话产物”，现先验证最后一项，再按左键验证 Git；新建改为点击行内确认。所有相关测试重新运行，无跳过原有功能检查。
- 官方 `PluginCheck` 和 `PluginPack` 通过，11 个运行时文件，不含测试。唯一提示：已有 `session.artifacts.read` 和 `session.artifacts.preview` 需用户明确授权；与旧版权限列表一致。包名 `pi.file-manager-0.17.0.piplug`，7,349,314 字节，SHA-256：`962e5a4843ea8cb4467ab0bfa52b882bf25551c04c68ac4a4847a74b1f33ad7b`。主进程及视图摘要见 [checks.json](checks.json)，与 [after.json](after.json) 一致。

### 界面证据

| 安装版：树形 | 安装版：列表 |
|---|---|
| ![真实安装插件的产物树](installed-tree-roots.png) | ![真实安装插件的产物列表](installed-list.png) |

[安装版快照对比](installed-compare.png) · [生产视图行内新建](inline.png) · [400 条产物选择与定位](artifacts.png)

## 5. 复核与复现

测试日期 2026-12-27（UTC，详细开始时间在各 JSON），Intel i5-12400F、Windows 10.0.26300、Node 22.19.0、Git 2.56.0.windows.2、Electron 43.6.0、Playwright 1.66.1。原版为 `cba5f0b8021e52dfa26c83698fcc37a4b01f4743` 的 Git 归档，视图 blob 核对过；候选为工作区构建的 `dist/runtime`。两版采用相同脚本和数据生成方式，分别新建项目及配置；非交错随机试验。工作区之外的桌面 QA 依赖通过环境变量复用，不进入插件包。

只复算原始数据，无需安装依赖，在插件仓库根运行：

```sh
node tests/electron/compare-workbench.cjs > "$PI_SCRATCH_DIR/recomputed.json"
cmp "$PI_SCRATCH_DIR/recomputed.json" docs/performance/workbench/summary.json
sha256sum dist/pi.file-manager-0.17.0.piplug
```

重新测量（Git Bash；先设 `PI_SCRATCH_DIR` 为可写临时目录，`PDF_ELECTRON_DIR`、`PDF_PLAYWRIGHT_DIR` 指向能解析相应包的 QA 目录，已安装 `views-src` 依赖）。不要覆盖本次原始样本：

```sh
set -e
export TEMP="$PI_SCRATCH_DIR" TMP="$PI_SCRATCH_DIR" TMPDIR="$PI_SCRATCH_DIR"
export COREPACK_ENABLE_AUTO_PIN=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
unset ELECTRON_RUN_AS_NODE
trial=$(mktemp -d "$PI_SCRATCH_DIR/compare.XXXXXX")
mkdir "$trial/base"
git -c core.autocrlf=false archive cba5f0b8021e52dfa26c83698fcc37a4b01f4743 | tar -xf - -C "$trial/base"
(cd views-src && pnpm --config.verify-deps-before-run=false typecheck && pnpm --config.verify-deps-before-run=false build && pnpm --config.verify-deps-before-run=false verify)
node scripts/prepare-package.mjs
node tests/electron/bench-workbench.cjs "$trial/base" "$trial/before.json"
node tests/electron/bench-workbench.cjs dist/runtime "$trial/after.json"
node tests/electron/compare-workbench.cjs "$trial" > "$trial/summary.json"
node tests/electron/verify-search-stress.cjs dist/runtime
export PDF_PLUGIN_DIR="$(pwd -W)/dist/runtime"
for suite in workflow tab-navigation explorer loading menus doc-tabs session-routing markdown file-lines history-location workbench scale pdf; do
  node "tests/electron/verify-$suite.cjs"
done
```

可设 `TREE_CHROME` 为 Chrome 可执行文件以开启 `verify-tree.mjs` 的 DOM 部分。两版菜单测试分别把 `PDF_PLUGIN_DIR` 指向原版和候选，运行 `node tests/electron/verify-menus.cjs`，不传历史脚本的 `--baseline`（该标志适用于更早、没有标签菜单的版本）。[测量脚本](../../../tests/electron/bench-workbench.cjs) 和 [复算脚本](../../../tests/electron/compare-workbench.cjs) 均在仓库内。需要安装验收时，用官方工具对 `dist/runtime` 做 `PluginCheck` / `PluginPack`，再按 [桌面测试说明](../../../tests/electron/README.md) 设置 `PI_DESKTOP_DIR`、`PI_DESKTOP_HOST_BIN` 和 `FM_PACKAGE`，运行 `node tests/electron/verify-session-directories.mjs "$FM_PACKAGE"` 及 `node tests/electron/verify-session-artifacts.cjs`。
