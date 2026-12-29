# PDF 桌面回归检查

## Large repositories

Run `node tests/electron/verify-scale.cjs` from the repository root after
building the production view. It creates a throwaway Git repository with 108
local branches, a merge, an unmerged tip, 3,600 files in one commit, 2,100
untracked files and 6,600 search matches. The test opens the last file using
the keyboard and mouse, switches graph scope, follows history across pages,
pages through a patch and deliberately delays a competing selection. The
Electron fixture blocks HTTP requests. `PDF_EVIDENCE_DIR` saves screenshots
and `samples.json`; the first iteration is warm-up. Point `PDF_PLUGIN_DIR`
at an unchanged checkout of `ffabf50` and pass `--baseline` for comparison.

For installed-package coverage on macOS, build PI-Desktop and its Rust host,
prepare `dist/runtime`, then use the official `pi-plugin check` and `pi-plugin
pack` commands. Run the same test with `--installed`, `PI_DESKTOP_DIR` set
to the built Desktop checkout, `PI_DESKTOP_HOST_BIN` to its host executable,
and `FM_PACKAGE` to the generated `.piplug`. It installs through the Host in
a temporary profile, opens the work panel from the launcher, inspects the
unmerged tip and filters the complete 3,600-file list to open the last patch.
Use `PDF_ELECTRON_DIR` and `PDF_PLAYWRIGHT_DIR` as described below to reuse
compatible local QA dependencies. No model or remote Git account is needed.

## Tab menus and file moves

Run `node tests/electron/verify-menus.cjs` with the same Electron overrides as
the scale checks. It exercises background tabs, multi-draft close and conflict
recovery, folder hover, dragging to the root, cut/paste and same-name rejection.
Use `--baseline` with `PDF_PLUGIN_DIR` pointing at `9bdac0f` for the old behavior.
`PDF_EVIDENCE_DIR` saves interaction screenshots and `menu-samples.json`. The
first of six iterations is warm-up. The `--installed` variant uses the Host
settings above to verify the packaged plugin in a temporary Desktop profile.
The Explorer and history-location suites also check diff and commit menus.

## Loading states

`npm run verify:loading` deliberately holds individual bridge responses in a temporary profile. It checks localized tree/document skeletons, real CSS animations and reduced-motion fallback, recovery from failures, and retained data during manual and filesystem refreshes. Optional `PDF_EVIDENCE_DIR` saves the loading screenshots.

## File tree

`npm run verify:explorer` checks recursive expand/collapse, native external file creation and deletion, and moving an open dirty document's parent folder via drag-and-drop. It runs the production view and saves the draft to its new path inside a temporary project.

Set `FM_COMPOSER_DRAG_TEST=1` to also exercise the file drag with a synthetic
Composer bridge. It verifies the absolute path, project identity and the
coexistence of file-copy and tree-move gestures. Run without that flag to
exercise the same tree on a Host without the bridge method.

## Document tabs

After building `views/`, run `npm run verify:doc-tabs` from `tests/electron`.
The sandboxed Electron harness opens two `shared.txt` files from different
directories in a temporary project. It checks independent unsaved buffers,
reopening without duplication, and which file actually changed on disk.
It also checks Markdown Edit/Preview across tab switches, clean close, each
dirty-close choice (Cancel, Discard, Save), and focus on the surviving tab.
The same dependency and runtime overrides as the PDF checks apply. Set
`PDF_EVIDENCE_DIR` to retain `document-tabs-dirty.png` with both drafts visible
in the tab strip. No installed Desktop profile or user files are used.

## Workbench

`npm run verify:workbench` runs the production view against a temporary
two-folder project with real Git. It covers rail and tab navigation, resize and
wrap persistence, search, status, staged/unstaged diffs without extra requests,
independent review tabs, and a commit completing after leaving Source Control.
It checks all seven remote actions and their confirmation/lease payloads at
the bridge; remote transport is never started. `PDF_EVIDENCE_DIR` retains
`workbench-*.png` at normal and narrow widths in the dark and light palettes.

## Session directories

Build Desktop with `pi.session.getActiveDirectory()` and prepare, check and pack
the plugin as described below. Set `PI_DESKTOP_DIR` to that checkout and run
`node tests/electron/verify-session-directories.mjs <package.piplug>` from the
plugin root. `PI_DESKTOP_HOST_BIN` and `PDF_PLAYWRIGHT_DIR` can select existing
builds. The test installs the package through host-core in a disposable profile,
seeds local chat messages, clicks file links, checks the menu, temporary chat,
highlight, popup expiry and draft guard. It switches chats with an unsaved
session file, opens a same-name file in the other chat, then returns and checks
the saved bytes in both directories. It never starts a model request.
Set `PDF_EVIDENCE_DIR` to retain panel PNGs and window screenshots. Electron
captures the shell and the native plugin view separately; the test places the
unmodified view pixels at the actual child bounds in the window capture.

Run `node tests/electron/verify-session-routing.cjs` to hold the workspace
refresh reply while expanding a session folder and opening a session file; the
stale listing and read must refresh silently without leaving a
`WORKSPACE_CHANGED` banner or tree error. The earlier root-switch check also
holds a folder preference reply while opening a session file, then opens a
relative project link. The header, file tree and editor must all refer to the
primary project folder.

## Session context history

After building `views/`, run `npm run verify:history-location` from
`tests/electron`. The isolated Electron harness checks that a host location
opens Source Control → History, optionally selects a commit, and can reopen
History on successive requests, including from the session folder. Plain file
locations must still open documents.
The same Electron and Playwright overrides as the PDF checks below apply.

## Markdown images

`pnpm verify:markdown` runs the production `file://` view and `main.js` through
the same sandboxed bridge. It checks relative and encoded Chinese PNG decoding,
preview bounds, denied/missing/invalid/oversized image placeholders, document
switching, reload, external-document isolation and absence of network requests.
Fixtures and profiles are temporary; no user project or installed profile is read.
`PDF_ELECTRON_DIR`, `PDF_PLAYWRIGHT_DIR`, `PDF_PLUGIN_DIR` and `PDF_EVIDENCE_DIR`
have the same meaning as for the PDF checks below. The optional screenshot is
`markdown-preview.png`. This does not qualify the installed Desktop broker or SSH.

## Source line references

Source line references: run `node tests/electron/verify-file-lines.cjs` with the
same dependency overrides below. The production view uses synthetic Host
responses to check saved selection ranges, visible Host rejection reasons,
the unsaved hint, save recovery and Escape focus. Clipboard fallback branches
are covered by `views-src/verify-file-lines.mjs`. This isolated plugin check
does not replace installed-plugin acceptance after PI-Desktop #2129 lands.

## PDF checks

先阅读根目录 `README.md`。本检查运行 `views/` 中的生产 IIFE 和真实的 `main.js`，通过隔离的 Electron preload 桥接；窗口保持 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`。临时目录内创建项目、Git 基线和应用 profile，结束后关闭测试进程并删除临时目录，不读取或修改真实 PI-Desktop profile。测试进程会拒绝并记录 HTTP/HTTPS 请求。

```bash
cd views-src
pnpm install --frozen-lockfile
pnpm typecheck
pnpm verify
pnpm build
cd ../tests/electron
npm install
npm run verify
npm run verify:alignment
npm run verify:resources
```

以上三条桌面检查命令默认加载当前 `tests/electron` 目录安装的依赖，并在 `os.tmpdir()` 中创建项目和 profile；无需设置 `PI_SCRATCH_DIR`，也不依赖作者的临时工具目录。测试依赖只供 QA 使用，不进入运行包。`PDF_ELECTRON_DIR` 和 `PDF_PLAYWRIGHT_DIR` 可分别指向已有、包含对应 `node_modules` 的工具目录，再从仓库根目录运行 `node tests/electron/verify-pdf.cjs`、`node tests/electron/verify-pdf-alignment.cjs` 或 `node tests/electron/verify-pdf-resources.cjs`。`PDF_PLUGIN_DIR` 可指向解包后的安装包，`PDF_EVIDENCE_DIR` 可指定保留截图 / JSON 的目录（对齐结果为 `pdf-alignment-result.json`）；未指定时，证据随临时项目清理，结果仍输出到控制台。这些路径应只指向用于测试的文件与输出。

正式打包前，在仓库根目录运行 `node scripts/prepare-package.mjs`，再对 `dist/runtime` 使用官方 `PluginCheck` / `PluginPack`；该运行目录不包含 `tests/` 或 QA 依赖。可用 `PDF_PLUGIN_DIR` 指向此目录执行同一组桌面检查。

覆盖实际画布与中英文文字、页导航和三种布局、缩放、缩略图、无书签提示、元数据、全文查找（三种模式组合、无效正则恢复）及计数/高亮/键盘操作、快速切换与重新加载、Git binary diff 返回、文件自动刷新、损坏和加密文档错误、窄面板双语界面、原始 PDF 字节不变，以及 Worker / Blob URL 释放。扫描件没有文字层时不提供 OCR；本测试不覆盖所有 PDF 编码、命名/嵌套书签、跨平台或超大文档性能，不能替代完整发布验收。
`verify:alignment` 另外打开合成的嵌入字体 PDF，对常规 / 斜体 / 粗体与数学文字的文字层边界、跨词鼠标选择和资源清理做回归；夹具不包含用户文档。
`verify:resources` 另外检查连续文档开关、嵌入字体 Worker 故障、旧文档与新文档重叠清理、销毁或启动无回包、恶劣正则的界面响应 / 超时 / 取消 / 恢复，以及重复显式与命名书签导航的监听数量。字体、Worker 和 Blob URL 必须回到基线；测试脚本生成所需合成 PDF，不使用用户文件。

`fixtures/` 只含本贡献生成的小型合成文档，无聊天记录、课程材料或用户文件。`generate-fixtures.py` 给出生成过程（可选 Python 的 ReportLab 与 pypdf），常规测试直接使用已提交的夹具，无需 Python。损坏后续页的夹具由测试脚本自身生成；加密夹具密码仅用于测试，查看器应提示使用默认应用解锁。

后续修改 PDF 或 watch 行为时，应同时执行本检查，避免仅通过 Node 的纯函数测试就宣称桌面交互可用。预期损坏文档可能导致 PDF.js 控制台诊断；页面未捕获异常和任何远程请求均不应发生。

## Session artifact acceptance

Run `node tests/electron/verify-session-artifacts.cjs` with `PI_DESKTOP_DIR`
pointing at a built source checkout, `PI_DESKTOP_HOST_BIN` at the matching
Host, and `FM_PACKAGE` at the packed plugin. The test uses temporary profiles
and actual tools without a model. `--baseline` captures the previous package;
`--bundled` uses the Desktop bundle instead of installing a package. For
`--baseline --bundled`, set `PDF_PLUGIN_DIR` to the prior bundle directory.
Set `PDF_EVIDENCE_DIR` to retain the isolated panel screenshots. Save As uses a
test-selected path at the native dialog boundary; the copy is written by the
real Host and its contents are checked. The OS reveal call is intercepted to
assert its target without opening a Finder window.

## 0.16.0 feature coverage

The recent file-manager work is covered by isolated Electron journeys against
the production view, real plugin main process and a temporary PI-Desktop profile:

- `verify-session-artifacts.cjs` (installed package, real Desktop): workbench
  top bar/sidebar/content layout, conditional artifact roots, A/M-only tree
  rows, tree/list layout switch beside refresh, tree-only expand/collapse all
  for folders/roots/turns, flat list paths and selection, shared sidebar
  collapse, CSV table and Markdown preview reuse, version switching and
  comparison, reveal/missing-original, Save As, turn grouping, recent-turn
  filtering, binary handling, session isolation, all-inside trees without
  roots, output-only trees, and temporary chats.
- `verify-session-directories.mjs` (installed package, real Desktop): project
  and session folder switching, top-bar notice/highlight expiry, draft guards,
  parked/restored drafts, same-name files across chats, temporary sessions,
  and silence of stale `WORKSPACE_CHANGED` UI errors during every switch.
- `verify-session-routing.cjs` (production view + plugin main): superseded root
  switches and a held workspace refresh while expanding/opening session files
  must refresh silently without a stale error banner or tree error.
- `verify-menus.cjs --installed`: tab and tree context menus, drag tabs/rows
  into folders, hover expansion, Cut/Paste, background drafts and bulk close.
- `verify-scale.cjs --installed`: 3,600-file directory windowing, complete
  search results, 105 local branches, branch graph/history navigation, commit
  file filtering and long patch paging.
- `verify-workbench.cjs`: activity rail/sidebar docking and resize, search,
  status bar, diffs, review tabs, commit flow and remote action payloads.

Use `PDF_EVIDENCE_DIR` to retain failure screenshots. Never point these checks
at the user's real PI-Desktop profile or project files.
