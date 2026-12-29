const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

const from = dir => dir ? createRequire(path.join(dir, 'package.json')) : require;
const { _electron } = from(process.env.PDF_PLAYWRIGHT_DIR)('playwright');
const executablePath = from(process.env.PDF_ELECTRON_DIR)('electron');
const root = path.resolve(process.env.PI_DESKTOP_DIR);
const helper = name => import(pathToFileURL(path.join(root, 'scripts/e2e', name + '.mjs')).href);
const evidence = process.env.PDF_EVIDENCE_DIR;
const baseline = process.argv.includes('--baseline');
const bundled = process.argv.includes('--bundled');

async function openManager(app, shell) {
  const launcher = shell.locator('.work-panel-launcher').getByRole('button', { name: /^(File Manager|文件管理器)$/ });
  await launcher.click();
  const manager = /pi\.file-manager\/.*views\//;
  const match = async page => {
    await page.waitForURL(manager, { timeout: 18000 });
    return page;
  };
  return Promise.any([
    app.waitForEvent('window', { timeout: 18000, predicate: match }),
    ...app.windows().map(match),
  ]);
}

async function seed(env, project) {
  const { Host } = await helper('host');
  const { beginTurn, endTurn, createSession, configureSession } = await helper('session');
  const host = new Host(env.PI_DESKTOP_HOST_BIN, env.PI_DESKTOP_DATA_DIR, { quiet: true, env });
  await host.start();
  try {
    await host.call('settings.set', { locale: 'zh-CN' });
    if (!bundled) await host.call('plugins.installFromPackage', {
      path: path.resolve(process.env.FM_PACKAGE), enable: true,
      grantedPermissions: ['ui.view', 'fs.read', 'ui.contextCards', 'shell.openExternal',
        ...baseline ? [] : ['session.artifacts.read', 'session.artifacts.preview']],
    });
    const { effective: shell } = await host.call('commandShells.list');
    const generator = path.join(path.dirname(project), 'generate-artifacts.cjs');
    await fs.writeFile(generator, `const fs = require('fs'), path = require('path');
const files = JSON.parse(Buffer.from(process.argv[2], 'base64').toString('utf8'));
for (const [name, data] of files) fs.writeFileSync(path.join(process.env.PI_OUTPUT_DIR, name), Buffer.from(data, 'base64'));
`);
    const runner = shell.dialect === 'powershell' ? '& ' : '';
    const make = async (title, directory = project) => {
      const session = await createSession(host, directory, title);
      await configureSession(host, session, 'agent', 'auto');
      return session.id;
    };
    const first = await make('门店销售日报');
    const other = await make('库存盘点');
    const loose = await make('临时报表', null);
    const inside = await make('仅项目产物');
    const turn = async (sessionId, content, actions) => {
      const turnId = await beginTurn(host, sessionId);
      await host.call('session.appendMessage', { sessionId, turnId,
        message: { id: randomUUID(), role: 'user', content, createdAt: new Date().toISOString() } });
      for (const [toolName, args] of actions) {
        const response = await host.call('tools.execute', { sessionId, turnId, toolCallId: randomUUID(), toolName,
          args, mode: 'agent', expectedCommandShellId: shell.id, expectedCommandShellDialect: shell.dialect });
        assert.equal(response.ok, true, JSON.stringify(response.content));
        if (toolName === 'Bash') assert.equal(response.content.exitCode, 0, JSON.stringify(response.content));
      }
      await endTurn(host, turnId);
    };
    const generate = (content, binary = false) => {
      const files = [['daily.csv', content], ...(binary ? [['data.bin', Buffer.from([0, 255, 2])]] : [])];
      const args = Buffer.from(JSON.stringify(files.map(([name, value]) => [name, Buffer.from(value).toString('base64')]))).toString('base64');
      return ['Bash', { command: `${runner}"${process.execPath}" "${generator}" "${args}"` }];
    };
    const csv = '门店,订单量,销售额（元）\n东区,126,18420\n西区,98,13600\n';
    const updated = csv.replace('98,13600', '105,14350') + '南区,83,12060\n';
    await turn(first, '整理门店订单，生成销售日报和汇总说明。', [
      ['Write', { path: 'summary.md', content: '# 门店销售日报\n\n按门店汇总订单量和销售额。\n' }],
      ['Write', { path: 'reports/detail.md', content: '# 门店明细\n\n按门店列出的明细说明。\n' }],
      generate(csv, true),
    ]);
    await turn(first, '核对统计口径，暂不改动文件。', []);
    await turn(first, '更正西区数据，补上南区，再生成一次日报。', [generate(updated)]);
    await turn(other, '生成库存报表。', [generate('商品,库存\n咖啡,418\n')]);
    await turn(loose, '不要创建项目，直接导出临时报表。', [generate('日期,临时统计\n12-20,320\n')]);
    await turn(inside, '写一份仅位于项目内的说明。', [
      ['Write', { path: 'inside-note.md', content: '# 项目内说明\n\n仅在当前项目目录。\n' }],
    ]);
    return { first, other, loose, inside, updated };
  } finally { await host.stop(); }
}

async function verify() {
  const { resolveHostBinary } = await helper('host');
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'fm-artifacts-'));
  const project = path.join(temp, 'sales');
  const home = path.join(temp, 'home');
  let app;
  try {
    await fs.mkdir(project);
    await fs.mkdir(home);
    if (evidence) await fs.mkdir(evidence, { recursive: true });
    const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
      PI_DESKTOP_AGENTS_DIR: path.join(temp, 'agents'), PI_CODING_AGENT_DIR: path.join(temp, 'agent'),
      PI_DESKTOP_DATA_DIR: path.join(temp, 'data'), PI_DESKTOP_HOST_BIN: resolveHostBinary(), ELECTRON_RENDERER_URL: '' };
    const { first, other, loose, inside, updated } = await seed(env, project);
    const desktop = path.join(root, 'apps/desktop');
    const cwd = baseline ? path.join(temp, 'apps/desktop') : desktop;
    if (baseline) {
      await fs.mkdir(cwd, { recursive: true });
      await fs.symlink(path.join(root, 'packages'), path.join(temp, 'packages'), 'junction');
      await fs.cp(path.join(desktop, 'out'), path.join(cwd, 'out'), { recursive: true });
      await fs.copyFile(path.join(desktop, 'package.json'), path.join(cwd, 'package.json'));
      await fs.symlink(path.join(desktop, 'node_modules'), path.join(cwd, 'node_modules'), 'junction');
      await fs.cp(path.join(desktop, 'resources'), path.join(cwd, 'resources'), {
        recursive: true, filter: source => path.basename(source) !== 'pi.file-manager',
      });
      if (bundled) await fs.cp(path.resolve(process.env.PDF_PLUGIN_DIR), path.join(cwd, 'resources/plugins/pi.file-manager'), { recursive: true });
    }
    app = await _electron.launch({ executablePath, cwd,
      args: [`--user-data-dir=${path.join(temp, 'profile')}`, '.'], env });
    const ready = page => page.waitForFunction(() => !!window.__PI_DESKTOP__?.selectSession, null, { timeout: 20000 }).then(() => page);
    const shell = await Promise.any([...app.windows().map(ready), app.waitForEvent('window', { timeout: 25000, predicate: ready })]);
    shell.setDefaultTimeout(15000);
    await shell.evaluate(() => window.__PI_DESKTOP__.skipStartupOverlays());
    await shell.locator('.app-shell:not(.app-shell-boot):not(.is-booting)').waitFor();
    await app.evaluate(({ BrowserWindow }, url) => {
      const win = BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === url);
      win.setSize(1440, 900); win.center();
    }, shell.url());
    const select = async id => {
      await shell.evaluate(session => window.__PI_DESKTOP__.selectSession(session), id);
      await shell.locator(`[data-sidebar-session-row="${id}"] [aria-current="page"]`).first().waitFor();
    };
    await select(first);
    await shell.getByRole('button', { name: /^(Toggle side panel|切换侧边面板)/ }).first().click();
    let page = await openManager(app, shell);
    const activeManager = async (preferNew = false) => {
      const previous = page;
      const deadline = Date.now() + 10000;
      const preferDeadline = Date.now() + 1200;
      let fallback = null;
      do {
        for (const candidate of [...app.windows()].reverse()) {
          if (!candidate.url().includes('pi.file-manager')) continue;
          const visible = await candidate.evaluate(() => innerWidth > 150 && document.visibilityState === 'visible').catch(() => false);
          if (!visible) continue;
          if (!preferNew || candidate !== previous) return candidate;
          fallback ??= candidate;
        }
        if (fallback && Date.now() > preferDeadline) return fallback;
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      return fallback ?? previous;
    };
    page.setDefaultTimeout(10000);
    assert.ok(page.url().includes(bundled ? 'resources/plugins/' : 'plugins/installed/'));
    const shot = async name => { if (evidence) await page.screenshot({ path: path.join(evidence, name + '.png'), timeout: 4000 }).catch(() => {}); };
    await page.locator('[data-path="summary.md"]').first().waitFor();
    const maximize = async () => {
      const button = shell.locator('.work-panel-maximize');
      await button.waitFor();
      await button.evaluate(el => el.click());
      await page.waitForFunction(() => window.innerWidth > 540);
    };
    if (baseline) {
      await maximize();
      assert.equal(await page.locator('[data-view="artifacts"]').count(), 0);
      await shot('before');
      console.log('Session artifacts: previous File Manager view captured.');
      return;
    }
    const enter = async () => {
      const tab = page.locator('[data-view="artifacts"]');
      if (await tab.getAttribute('aria-selected') !== 'true') await tab.click();
    };
    const assertNoWorkspaceError = async () => {
      assert.equal(await page.locator('.fm-workbench-alert').count(), 0, 'workspace error banner must not appear');
      assert.equal(await page.getByText(/The workspace changed|工作区已切换/).count(), 0, 'stale workspace error must not appear');
    };
    const fileRow = name => page.locator('.art-tree-file').filter({ hasText: name }).first();
    const sidebarActions = () => page.locator('#fm-sidebar .fm-side-actions');
    const treeModeButton = () => sidebarActions().getByRole('button', { name: /树形|Tree/ });
    const listModeButton = () => sidebarActions().getByRole('button', { name: /列表|List/ });
    const expandToggle = () => sidebarActions().locator('.art-expand-toggle');
    const listRow = name => page.locator('.art-list-file').filter({ hasText: name }).first();
    const csvTable = () => page.locator('.art-preview-stage table.dt-table');
    const csvCell = value => csvTable().locator('td').filter({ hasText: value }).first();
    const waitCsv = async (...cells) => {
      await csvTable().waitFor();
      for (const cell of cells) await csvCell(cell).waitFor();
    };
    const previewMessage = value => page.locator('.art-preview-stage .art-preview-message').filter({ hasText: value }).waitFor();

    await assertNoWorkspaceError();
    assert.equal(await page.locator('.fm-topbar').isVisible(), true, 'artifacts must share the workbench top bar');
    assert.equal(await page.locator('#fm-sidebar').isVisible(), true, 'artifacts must render the shared sidebar');
    await enter();
    await assertNoWorkspaceError();
    assert.equal(await page.locator('#fm-sidebar').isVisible(), true);
    assert.equal(await page.locator('.fm-content .art-preview-stage').isVisible(), true, 'artifacts must render inside the workbench content area');
    assert.match(await page.locator('#fm-sidebar').innerText(), /会话产物|Session artifacts/);

    // Tree: outside artifacts add roots; status is only A/M; no row-level source/outcome/turn text.
    const rootToggles = page.locator('.art-tree-root-toggle');
    await rootToggles.first().waitFor();
    const roots = await rootToggles.locator('.scm-name').allInnerTexts();
    assert.ok(roots.some(name => /sales/i.test(name)), 'current project root missing: ' + roots);
    assert.ok(roots.includes('outputs'), 'managed outputs root missing: ' + roots);
    for (const [name, status] of [['summary.md', 'A'], ['daily.csv', 'M'], ['data.bin', 'A']]) {
      const row = fileRow(name);
      await row.waitFor();
      assert.equal(await row.locator('.scm-status').innerText(), status, `${name} status`);
    }
    const treeText = await page.locator('#fm-sidebar').innerText();
    assert.doesNotMatch(treeText, /文件变动|命令产物|File change|Command output/);
    await shot('tree-roots');

    // Header controls: layout switch next to refresh; expand/collapse all only in tree layout.
    const layoutAdjacentToRefresh = await sidebarActions().evaluate(el => {
      const refresh = [...el.querySelectorAll('button')].find(button => /刷新|Refresh/.test(button.getAttribute('aria-label') || ''));
      return !!refresh && refresh.previousElementSibling?.classList.contains('art-layout-switch');
    });
    assert.equal(layoutAdjacentToRefresh, true, 'tree/list switch must sit next to refresh');
    await treeModeButton().waitFor();
    await listModeButton().waitFor();
    await expandToggle().waitFor();
    assert.equal(await treeModeButton().getAttribute('aria-pressed'), 'true', 'tree layout is active by default');
    assert.equal(await listModeButton().getAttribute('aria-pressed'), 'false', 'list layout is inactive by default');
    assert.match(await expandToggle().getAttribute('aria-label'), /全部收起|Collapse all/);

    const reportsToggle = page.locator('.art-tree-folder > .art-tree-toggle').filter({ hasText: 'reports' }).first();
    await reportsToggle.waitFor();
    assert.equal(await reportsToggle.getAttribute('aria-expanded'), 'true');
    await reportsToggle.click();
    await page.locator('.art-tree-folder > .art-tree-toggle[aria-expanded="false"]').filter({ hasText: 'reports' }).waitFor();
    assert.equal(await fileRow('detail.md').count(), 0, 'collapsed folder hides its artifact row');
    assert.match(await expandToggle().getAttribute('aria-label'), /全部展开|Expand all/);
    await expandToggle().click();
    await fileRow('detail.md').waitFor();
    assert.match(await expandToggle().getAttribute('aria-label'), /全部收起|Collapse all/);

    await expandToggle().click();
    await page.locator('.art-tree-root-toggle[aria-expanded="false"]').first().waitFor();
    assert.equal(await page.locator('.art-tree-file').count(), 0, 'collapse all hides every tree file row');
    assert.match(await expandToggle().getAttribute('aria-label'), /全部展开|Expand all/);
    await expandToggle().click();
    await fileRow('summary.md').waitFor();
    await fileRow('daily.csv').waitFor();
    await fileRow('detail.md').waitFor();
    assert.match(await expandToggle().getAttribute('aria-label'), /全部收起|Collapse all/);

    // List layout: flat paths, A/M status, selection and preview.
    await listModeButton().click();
    await page.locator('.art-list-view').waitFor();
    assert.equal(await treeModeButton().getAttribute('aria-pressed'), 'false');
    assert.equal(await listModeButton().getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.art-tree').count(), 0, 'list layout replaces the tree');
    assert.equal(await page.locator('.art-tree-root-toggle').count(), 0);
    assert.equal(await expandToggle().count(), 0, 'expand/collapse all is shown only in tree layout');
    await listRow('detail.md').waitFor();
    assert.equal(await listRow('summary.md').locator('.scm-status').innerText(), 'A');
    assert.equal(await listRow('daily.csv').locator('.scm-status').innerText(), 'M');
    assert.equal(await listRow('detail.md').locator('.art-list-path').innerText(), 'sales/reports/detail.md');
    assert.equal(await listRow('daily.csv').locator('.art-list-path').innerText(), 'outputs/daily.csv');
    await shot('list');
    await listRow('detail.md').click();
    await page.locator('.art-preview-stage .md-body').filter({ hasText: '门店明细' }).waitFor();
    await listRow('daily.csv').click();
    await waitCsv('南区', '105', '12060');
    assert.equal(await listRow('daily.csv').getAttribute('data-selected'), 'true', 'list marks the selected artifact');
    await treeModeButton().click();
    await page.locator('.art-tree').waitFor();
    assert.equal(await page.locator('.art-list-view').count(), 0, 'tree layout replaces the list');
    await fileRow('daily.csv').waitFor();
    assert.equal(await fileRow('daily.csv').getAttribute('data-selected'), 'true', 'selection survives switching back to tree');

    // Preview reuses the file-manager CSV table and Markdown viewer.
    await waitCsv('南区', '105', '12060');
    await assertNoWorkspaceError();
    await fileRow('summary.md').click();
    await page.locator('.art-preview-stage .md-body').filter({ hasText: '门店销售日报' }).waitFor();
    await page.locator('.fm-content-bar').getByRole('tab', { name: /源码|Source/ }).click();
    await page.locator('.art-preview-stage .art-source-host').waitFor();
    await page.locator('.fm-content-bar').getByRole('tab', { name: /预览|Preview/ }).click();
    await page.locator('.art-preview-stage .md-body').filter({ hasText: '按门店汇总' }).waitFor();
    await fileRow('daily.csv').click();
    await waitCsv('南区', '105', '12060');

    // Compact, maximize and shared sidebar collapse behavior.
    await page.waitForFunction(() => window.innerWidth > 150 && window.innerWidth <= 390);
    await shot('compact');
    await maximize();
    await page.locator('.fm-topbar button').first().focus();
    await page.keyboard.press('Control+b');
    await page.locator('#fm-sidebar').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.art-preview-stage').isVisible(), true, 'collapsing the sidebar must keep artifact content');
    await page.locator('.fm-topbar button').first().focus();
    await page.keyboard.press('Control+b');
    await page.locator('#fm-sidebar').waitFor({ state: 'visible' });
    await shot('artifacts');

    await app.evaluate(({ shell: system }) => {
      system.showItemInFolder = target => { globalThis.revealedArtifact = target; };
    });
    await page.getByRole('button', { name: /定位原文件|Reveal original/ }).click();
    await page.getByRole('button', { name: /定位原文件|Reveal original/, disabled: false }).waitFor();
    const original = await app.evaluate(() => globalThis.revealedArtifact);
    assert.ok(original.startsWith(path.join(env.PI_DESKTOP_DATA_DIR, 'session-artifacts', first, 'outputs') + path.sep));
    assert.equal(await fs.readFile(original, 'utf8'), updated);
    await fs.unlink(original);
    await page.getByRole('button', { name: /定位原文件|Reveal original/ }).click();
    await page.locator('.art-notice').filter({ hasText: /原文件已不存在|original file is no longer available/ }).waitFor();
    await shot('missing-original');

    await page.locator('.art-version-select').selectOption({ index: 1 });
    await waitCsv('西区', '98', '13600');
    assert.equal(await csvCell('南区').count(), 0, 'older version must not show the current 南区 row');
    await page.locator('.art-version-select').selectOption({ index: 0 });
    await waitCsv('南区', '105', '12060');
    await page.getByRole('tab', { name: /上一版|Compare/ }).click();
    await page.locator('.art-diff-pane').waitFor();
    await page.locator('.art-diff-pane .diff-line-del').filter({ hasText: '98,13600' }).waitFor();
    await page.locator('.art-diff-pane .diff-line-add').filter({ hasText: '105,14350' }).waitFor();
    await shot('compare');

    // Turn grouping and recent-turn filter.
    await page.getByRole('tab', { name: /按轮次|Turns/ }).click();
    await page.locator('.art-turn-group').first().waitFor();
    assert.match(await page.locator('.art-turn-group').first().innerText(), /第 \d+ 轮|Turn \d+/);
    await page.locator('.art-recent input').fill('2');
    await fileRow('daily.csv').waitFor();
    await page.locator('.art-recent input').fill('');
    await fileRow('data.bin').waitFor();
    await fileRow('data.bin').click();
    await previewMessage(/二进制|Binary/);
    await shot('turns');
    await fileRow('daily.csv').click();
    await waitCsv('南区', '105', '12060');

    // Turn grouping also works in list layout, including the recent-turn filter.
    await listModeButton().click();
    await page.locator('.art-list-view').first().waitFor();
    assert.equal(await page.locator('.art-tree').count(), 0, 'turn list replaces turn trees');
    assert.ok(await page.locator('.art-turn-group').count() > 0, 'turn groups remain in list layout');
    await page.locator('.art-recent input').fill('2');
    await listRow('daily.csv').waitFor();
    await page.locator('.art-recent input').fill('');
    await listRow('data.bin').waitFor();
    await listRow('data.bin').click();
    await previewMessage(/二进制|Binary/);
    await listRow('daily.csv').click();
    await waitCsv('南区', '105', '12060');
    assert.equal(await listRow('daily.csv').getAttribute('data-selected'), 'true');
    await shot('turns-list');
    await treeModeButton().click();
    await page.locator('.art-tree').first().waitFor();

    // Save As and version toggle in turns mode.
    const copy = path.join(temp, 'export.csv');
    await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }); }, copy);
    await page.getByRole('button', { name: /另存为|Save as/ }).click();
    await page.locator('.art-notice').filter({ hasText: /已保存副本|Copy saved/ }).waitFor();
    assert.equal(await fs.readFile(copy, 'utf8'), updated);
    await page.locator('.art-version-select').selectOption({ index: 1 });
    await waitCsv('西区', '98', '13600');

    // Session isolation, all-inside tree (no roots), and temporary chat.
    await select(other);
    await waitCsv('咖啡', '418');
    assert.equal(await page.locator('.fm-app').getByText(/南区|summary.md/).count(), 0);
    const otherRoots = await page.locator('.art-tree-root-toggle .scm-name').allInnerTexts();
    assert.deepEqual(otherRoots, ['outputs'], 'output-only session should show only the outputs root');
    await shot('other-session');

    await select(first);
    await waitCsv('南区', '105', '12060');
    const resize = shell.locator('.work-panel-maximize');
    if (await resize.getAttribute('aria-pressed') === 'true') await resize.evaluate(el => el.click());
    await shell.locator('.app-shell:not(.work-panel-maximized)').waitFor();
    await select(inside);
    await fileRow('inside-note.md').waitFor();
    assert.equal(await page.locator('.art-tree-root-toggle').count(), 0, 'all-inside tree must omit root headers');
    await page.locator('.art-preview-stage').filter({ hasText: '项目内说明' }).waitFor();
    assert.equal(await expandToggle().isDisabled(), true, 'expand/collapse all disables when no tree node can collapse');
    await shot('inside-only');

    await select(loose);
    await shell.getByRole('button', { name: /^(Toggle side panel|切换侧边面板)/ }).first().click();
    const launcher = shell.locator('.work-panel-launcher').getByRole('button', { name: /^(File Manager|文件管理器)$/ });
    if (await launcher.isVisible()) await launcher.click();
    await page.waitForTimeout(300);
    page = await activeManager(true);
    page.setDefaultTimeout(10000);
    await enter();
    await waitCsv('12-20', '320');
    assert.match(await csvTable().innerText(), /临时统计/);
    const looseRoots = await page.locator('.art-tree-root-toggle .scm-name').allInnerTexts();
    assert.deepEqual(looseRoots, ['outputs']);
    await assertNoWorkspaceError();
    await shot('no-project');
    console.log(`Session artifacts: ${bundled ? 'bundled' : 'installed'} workbench layout, tree roots/A-M, tree/list toggle, expand/collapse all, shared sidebar/viewers, snapshots, diff, real turns, binary, reveal, export, root rules and isolation passed.`);
  } catch (error) {
    console.error('Session artifact E2E failed:', error);
    if (app && evidence) await Promise.all(app.windows().map((page, index) => page.screenshot({ path: path.join(evidence, `debug-${index}.png`), timeout: 2500 }).catch(() => null)));
    throw error;
  } finally {
    // Playwright may dispose the ElectronApplication channel during close().
    // Retain only this fixture's child handle for the timeout fallback.
    const child = app?.process();
    const fallback = setTimeout(() => { if (child?.exitCode === null) child.kill('SIGKILL'); }, 2500);
    try {
      await Promise.race([
        app?.close().catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 3500)),
      ]);
    } finally {
      clearTimeout(fallback);
      if (child?.exitCode === null && !child.killed) child.kill('SIGKILL');
      await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  }
}

verify().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
