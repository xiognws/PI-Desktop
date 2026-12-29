import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const desktop = resolve(process.env.PI_DESKTOP_DIR);
const pkg = resolve(process.argv[2]);
const evidence = process.env.PDF_EVIDENCE_DIR;
const require = createRequire(process.env.PDF_PLAYWRIGHT_DIR ? join(process.env.PDF_PLAYWRIGHT_DIR, 'package.json') : import.meta.url);
const { _electron } = require('playwright');
const { Host, resolveHostBinary } = await import(pathToFileURL(join(desktop, 'scripts/e2e/host.mjs')));
const { resolveElectronBinary, isolatedWindowArgs } = await import(pathToFileURL(join(desktop, 'scripts/e2e/boot.mjs')));
const { appDir, electronBinary } = resolveElectronBinary(desktop);
const binary = resolveHostBinary();
const temp = await realpath(await mkdtemp(join(tmpdir(), 'pi-directories-')));
const data = join(temp, 'data');
const home = join(temp, 'home');
const project = join(temp, 'Atlas');
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|LANG|LC_.*|SystemRoot|TEMP|TMP|TMPDIR|DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR)$/i.test(key))),
  HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), APPDATA: join(home, 'roaming'),
  LOCALAPPDATA: join(home, 'local'), PI_DESKTOP_DATA_DIR: data, PI_DESKTOP_HOST_BIN: binary,
  PI_DESKTOP_AGENTS_DIR: join(temp, 'agents'), PI_CODING_AGENT_DIR: join(temp, 'agent'),
  PI_DESKTOP_START_MAXIMIZED: '0', PI_DESKTOP_MCP_CONTROL: '0', ELECTRON_RENDERER_URL: '',
};
const host = new Host(binary, data, { quiet: true, env });
let app, shell, plugin;
const capture = async (name) => {
  if (!evidence) return;
  await mkdir(evidence, { recursive: true });
  await plugin.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await plugin.screenshot({ path: join(evidence, name + '-panel.png') });
  const screenshot = await app.evaluate(async ({ BrowserWindow, nativeImage }, urls) => {
    const win = BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === urls.shell);
    const child = win.contentView.children.find(view => view.getVisible() && view.webContents?.getURL() === urls.plugin);
    if (!child) throw new Error('The installed view must be visible in the application window');
    const deadline = Date.now() + 3000;
    let bounds, background, panel;
    do {
      bounds = child.getBounds();
      [background, panel] = await Promise.all([win.capturePage(), child.webContents.capturePage()]);
      if (bounds.width === panel.getSize().width && bounds.height === panel.getSize().height) break;
    } while (Date.now() < deadline);
    const size = background.getSize();
    const pixels = background.toBitmap({ scaleFactor: 1 });
    const layer = panel.toBitmap({ scaleFactor: 1 });
    if (pixels.length !== 4 * size.width * size.height || layer.length !== 4 * bounds.width * bounds.height) {
      throw new Error('Unexpected capture scale');
    }
    for (let row = 0; row < bounds.height; row++) {
      layer.copy(pixels, ((bounds.y + row) * size.width + bounds.x) * 4, row * bounds.width * 4, (row + 1) * bounds.width * 4);
    }
    return nativeImage.createFromBitmap(pixels, size).toPNG().toString('base64');
  }, { shell: shell.url(), plugin: plugin.url() });
  await writeFile(join(evidence, name + '.png'), Buffer.from(screenshot, 'base64'));
};
const append = async (session, role, content) => host.call('session.appendMessage', { sessionId: session.id,
  message: { id: randomUUID(), role, content, status: 'complete', createdAt: new Date().toISOString() } });
const scratchFile = async (session, name, content) => {
  const { path } = await host.call('session.getScratchPath', { sessionId: session.id });
  await mkdir(path, { recursive: true });
  await writeFile(join(path, name), content);
  return join(path, name).replaceAll('\\', '/');
};
const waitForPanel = async (selector, expected) => {
  const deadline = Date.now() + 12000;
  do {
    for (const page of app.windows().filter(page => page.url().includes('pi.file-manager'))) {
      if (await page.locator(selector).filter({ hasText: expected }).first().isVisible().catch(() => false)) {
        assert.ok(page.url().includes('plugins/installed/'));
        plugin = page;
        plugin.setDefaultTimeout(6000);
        return;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw new Error('File Manager did not show ' + expected);
};
const assertNoWorkspaceError = async () => {
  assert.equal(await plugin.locator('.fm-workbench-alert').count(), 0, 'workspace error banner must not appear');
  assert.equal(await plugin.getByText(/工作区已切换|workspace changed/i).count(), 0, 'stale workspace error must not appear');
};
const openLink = async (name, expected) => {
  await shell.getByRole('link', { name, exact: true }).click();
  console.log('Clicked', name);
  await waitForPanel('.cm-content', expected);
  await assertNoWorkspaceError();
};
try {
  await Promise.all([home, project, data].map(path => mkdir(path)));
  await host.start();
  let plain, bound, sibling, script, otherScript;
  try {
    await host.call('settings.set', { language: 'zh-CN', locale: 'zh-CN', theme: 'light', developerMode: true });
    await host.call('plugins.installFromPackage', { path: pkg, enable: true,
      grantedPermissions: ['ui.view', 'ui.contextCards', 'fs.read', 'shell.openExternal', 'session.artifacts.read', 'session.artifacts.preview'] });
    plain = (await host.call('session.create', { title: '临时数据检查' })).session;
    await host.call('workspace.set', { path: project });
    sibling = (await host.call('session.create', { title: '退款检查', projectPath: project })).session;
    otherScript = await scratchFile(sibling, 'preview.py', 'refund = 42\n');
    await append(sibling, 'assistant', `退款样例：[preview.py](<${otherScript}>)`);
    bound = (await host.call('session.create', { title: '整理订单报表', projectPath: project })).session;
    await writeFile(join(project, 'report.py'), 'from decimal import Decimal\n\n\ndef order_total(orders):\n    return sum(Decimal(order["amount"]) for order in orders)\n');
    await writeFile(join(project, 'README.md'), '# Atlas\n');
    await mkdir(join(project, 'tests'));
    await scratchFile(bound, 'notes.txt', 'original notes\n');
    script = await scratchFile(bound, 'preview.py', 'from report import order_total\n\nsample = [{"amount": "128.00"}, {"amount": "42.50"}]\nprint(order_total(sample))\n');
    const standalone = await scratchFile(plain, 'validate.py', 'from pathlib import Path\n\nrows = Path("orders.csv").read_text().splitlines()\nprint(f"{len(rows) - 1} orders")\n');
    await scratchFile(plain, 'orders.csv', 'order,amount\nA01,128.00\n');
    await append(bound, 'user', '更新订单汇总逻辑，再写一个临时脚本检查结果。');
    await append(bound, 'assistant', `已修改两个文件：\n\n- [report.py](report.py) — 项目中的订单汇总逻辑，改用 Decimal 计算金额。\n- [preview.py](<${script}>) — 会话目录中的验证脚本，用两笔样例订单检查总额。`);
    await append(plain, 'user', '帮我检查一下订单表的行数。');
    await append(plain, 'assistant', `已将 [validate.py](<${standalone}>) 和订单样例保存在本次会话目录中。`);
  } finally { await host.stop(); }
  app = await _electron.launch({ executablePath: electronBinary, cwd: appDir, args: [...isolatedWindowArgs(join(temp, 'profile')), '.'], env });
  const deadline = Date.now() + 30000;
  while (!shell) {
    for (const page of app.windows()) {
      if (await page.evaluate(() => typeof window.__PI_DESKTOP__?.selectSession === 'function').catch(() => false)) shell = page;
    }
    assert.ok(Date.now() < deadline, 'Desktop shell not ready');
    if (!shell) await new Promise(resolve => setTimeout(resolve, 50));
  }
  shell.setDefaultTimeout(15000);
  await shell.waitForFunction(() => typeof window.__PI_DESKTOP__?.selectSession === 'function');
  await shell.evaluate(() => window.__PI_DESKTOP__.skipStartupOverlays());
  await shell.locator('.app-shell:not(.app-shell-boot):not(.is-booting)').waitFor();
  await app.evaluate(({ BrowserWindow }, url) => {
    const win = BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === url);
    win.setSize(1440, 900); win.center();
  }, shell.url());
  await shell.evaluate(id => window.__PI_DESKTOP__.selectSession(id), bound.id);
  await shell.getByRole('button', { name: /^切换侧边面板/ }).first().click();
  await shell.locator('.work-panel-launcher').getByRole('button', { name: '文件管理器', exact: true }).click();
  await waitForPanel('.fm-rootchip-name', 'Atlas');
  await plugin.locator('[role=treeitem][data-path="report.py"]').waitFor();
  await assertNoWorkspaceError();
  assert.equal(await plugin.locator('.fm-root-notice').count(), 0);
  await openLink('report.py', 'def order_total');
  const resize = shell.locator('.work-panel-resize');
  const handle = await resize.boundingBox();
  assert.ok(handle);
  await shell.mouse.move(handle.x + 2, handle.y + 80);
  await shell.mouse.down();
  await shell.mouse.move(handle.x - 320, handle.y + 80, { steps: 10 });
  await shell.mouse.up();
  await plugin.waitForFunction(() => innerWidth > 525);
  await plugin.locator('.fm-rootchip-name').filter({ hasText: 'Atlas' }).waitFor();
  await plugin.locator('button.fm-rootchip').click();
  await plugin.getByRole('menuitem', { name: /会话目录/ }).waitFor();
  await capture('01-project-menu');
  await plugin.keyboard.press('Escape');
  await openLink('preview.py', 'sample =');
  await plugin.locator('.fm-rootchip[data-switched=true]').filter({ hasText: '会话目录' }).waitFor();
  await plugin.locator('.fm-root-notice').filter({ hasText: '已切换到会话目录' }).waitFor();
  await capture('02-session');
  await openLink('report.py', 'def order_total');
  await plugin.locator('.fm-root-notice').filter({ hasText: '已切换到项目目录' }).waitFor();
  await capture('03-project');
  await plugin.locator('.fm-root-notice').waitFor({ state: 'detached' });
  assert.equal(await plugin.locator('[data-switched=true]').count(), 0);
  await plugin.locator('.cm-content').click();
  await plugin.keyboard.insertText('draft');
  await plugin.locator('.fm-dirty-dot').waitFor();
  await shell.getByRole('link', { name: 'preview.py', exact: true }).click();
  await plugin.getByRole('dialog').getByRole('button', { name: '取消' }).click();
  await plugin.locator('.cm-content').filter({ hasText: 'draft' }).waitFor();
  assert.equal(await plugin.locator('.fm-rootchip-name').innerText(), 'Atlas');
  await plugin.locator('button.fm-rootchip').click();
  await plugin.getByRole('menuitem', { name: /会话目录/ }).click();
  await plugin.getByRole('dialog').getByRole('button', { name: '保存', exact: true }).click();
  await plugin.locator('[role=treeitem][data-path="preview.py"]').waitFor();
  assert.match(await readFile(join(project, 'report.py'), 'utf8'), /draft/);
  await plugin.locator('[role=treeitem][data-path="notes.txt"]').click();
  await plugin.locator('.cm-content').filter({ hasText: 'original notes' }).click();
  await plugin.keyboard.insertText('backgroundDraft');
  await plugin.locator('.fm-dirty-dot').waitFor();
  await openLink('preview.py', 'sample =');
  await plugin.locator('.cm-content').click();
  await plugin.keyboard.insertText('draftCheck');
  await plugin.locator('.fm-dirty-dot').nth(1).waitFor();
  await shell.evaluate(id => window.__PI_DESKTOP__.selectSession(id), sibling.id);
  await shell.getByText('退款样例：', { exact: false }).first().waitFor();
  await openLink('preview.py', 'refund =');
  assert.equal(await plugin.getByRole('dialog').count(), 0);
  assert.doesNotMatch(await plugin.locator('.cm-content').innerText(), /draftCheck/);
  assert.doesNotMatch(await readFile(script, 'utf8'), /draftCheck/);
  await capture('05-sibling');
  await shell.evaluate(id => window.__PI_DESKTOP__.selectSession(id), bound.id);
  await waitForPanel('.cm-content', 'draftCheck');
  await assertNoWorkspaceError();
  assert.equal(await plugin.locator('.fm-dirty-dot').count(), 2);
  await capture('06-restored-draft');
  await plugin.getByRole('button', { name: '保存', exact: true }).click();
  await plugin.locator('.fm-dirty-dot').nth(1).waitFor({ state: 'detached' });
  await plugin.locator('[role=treeitem][data-path="notes.txt"]').click();
  await plugin.locator('.cm-content').filter({ hasText: 'backgroundDraft' }).waitFor();
  await plugin.getByRole('button', { name: '保存', exact: true }).click();
  await plugin.locator('.fm-dirty-dot').waitFor({ state: 'detached' });
  assert.match(await readFile(script, 'utf8'), /draftCheck/);
  assert.equal(await readFile(otherScript, 'utf8'), 'refund = 42\n');
  await openLink('report.py', 'def order_total');
  await shell.evaluate(id => window.__PI_DESKTOP__.selectSession(id), plain.id);
  await waitForPanel('.fm-rootchip[data-static=true]', '会话目录');
  await plugin.locator('[role=treeitem][data-path="orders.csv"]').waitFor();
  await assertNoWorkspaceError();
  await openLink('validate.py', 'orders.csv');
  await plugin.locator('.fm-rootchip[data-static=true]').filter({ hasText: '会话目录' }).waitFor();
  await plugin.locator('[role=treeitem][data-path="orders.csv"]').waitFor();
  assert.doesNotMatch(await plugin.locator('body').innerText(), /已切换到项目目录/);
  await capture('04-temporary');
  console.log('PASS installed plugin: project, session, project, manual switch, repeated file, temporary session.');
} catch (error) {
  console.error(error.message);
  if (shell && evidence) await shell.screenshot({ path: join(evidence, 'debug.png') }).catch(() => {});
  for (const page of app?.windows() ?? []) {
    if (page.url().includes('pi.file-manager')) console.log('File Manager:', await page.locator('body').innerText().catch(() => 'closed'));
  }
  throw error;
} finally {
  const fallback = setTimeout(() => app?.process().kill('SIGKILL'), 5000);
  try { await app?.close(); } finally { clearTimeout(fallback); await rm(temp, { recursive: true, force: true }); }
}
