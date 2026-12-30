const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');

module.exports = async function installedScale({ electron, executablePath, project, temp, evidence, exercise }) {
  const root = path.resolve(process.env.PI_DESKTOP_DIR);
  const helpers = name => import(pathToFileURL(path.join(root, 'scripts/e2e', name + '.mjs')).href);
  const { Host, resolveHostBinary } = await helpers('host');
  const { createSession } = await helpers('session');
  const binary = resolveHostBinary();
  const home = path.join(temp, 'home');
  const data = path.join(temp, 'data');
  await fs.mkdir(home);
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    PI_DESKTOP_AGENTS_DIR: path.join(temp, 'agents'), PI_CODING_AGENT_DIR: path.join(temp, 'agent'),
    PI_DESKTOP_DATA_DIR: data, PI_DESKTOP_HOST_BIN: binary, ELECTRON_RENDERER_URL: '',
  };
  const host = new Host(binary, data, { quiet: true, env });
  let sessionId;
  await host.start();
  try {
    await host.call('settings.set', { locale: 'en' });
    await host.call('plugins.installFromPackage', { path: path.resolve(process.env.FM_PACKAGE), enable: true,
      grantedPermissions: ['ui.view', 'fs.read', 'ui.contextCards', 'shell.openExternal', 'session.artifacts.read', 'session.artifacts.preview'] });
    const plugin = (await host.call('plugins.list')).plugins.find(entry => entry.id === 'pi.file-manager');
    assert.equal(plugin.source, 'installed');
    sessionId = (await createSession(host, project, 'Component library')).id;
  } finally { await host.stop(); }
  const app = await electron.launch({ executablePath,
    args: [`--user-data-dir=${path.join(temp, 'profile')}`, '.'], cwd: path.join(root, 'apps/desktop'), env });
  try {
    const shell = await Promise.any([...app.windows().map(async page => {
      await page.waitForFunction(() => !!window.__PI_DESKTOP__?.selectSession, null, { timeout: 25000 });
      return page;
    }), app.waitForEvent('window', { timeout: 25000, predicate: async page => {
      await page.waitForFunction(() => !!window.__PI_DESKTOP__?.selectSession, null, { timeout: 20000 });
      return true;
    } })]);
    shell.setDefaultTimeout(20000);
    await shell.evaluate(() => window.__PI_DESKTOP__.skipStartupOverlays());
    await shell.locator('.app-shell:not(.app-shell-boot):not(.is-booting)').waitFor();
    const session = shell.locator(`[data-sidebar-session-row="${sessionId}"]`).first();
    await session.getByText('Component library', { exact: true }).click();
    await session.locator('[aria-current="page"]').waitFor();
    await shell.getByRole('button', { name: /^(Toggle side panel|切换侧边面板)/ }).first().click();
    const matches = candidate => candidate.url().includes('pi.file-manager');
    const opened = app.waitForEvent('window', { timeout: 20000, predicate: matches }).catch(() => null);
    await shell.locator('.work-panel-launcher').getByRole('button', { name: /^(File Manager|文件管理器)$/ }).click();
    let page = null;
    const openDeadline = Date.now() + 20000;
    while (!page && Date.now() < openDeadline) {
      page = app.windows().find(matches) ?? null;
      if (!page) await new Promise(resolve => setTimeout(resolve, 100));
    }
    page ??= await opened;
    assert.ok(page, 'File Manager view did not open');
    assert.ok(page.url().includes('plugins/installed/'));
    page.setDefaultTimeout(20000);
    if (exercise) return await exercise(page, project);
    await page.getByRole('tab', { name: /^(Source Control|源代码管理)$/ }).click();
    await page.getByRole('tab', { name: /^(History|历史)$/ }).click();
    await page.getByText('Restore the last visible row', { exact: true }).click();
    await page.getByRole('heading', { name: 'Restore the last visible row' }).waitFor();
    await page.getByText('Import component library', { exact: true }).click();
    const files = page.locator('.scm-commit-files');
    await files.getByText('3600', { exact: true }).waitFor();
    await files.getByRole('searchbox').fill('3599');
    await files.getByText('item-3599.ts', { exact: true }).click();
    await page.locator('.scm-commit-patch').getByText(/item3599/).waitFor();
    if (evidence) await page.screenshot({ path: path.join(evidence, 'installed.png') });
    console.log('Installed Desktop: local side branch, complete change list and last patch passed.');
  } catch (error) {
    console.error('Visible test surfaces:', app.windows().map(page => page.url().split('?')[0].split('/').slice(-3).join('/')));
    if (evidence) await Promise.all(app.windows().map((page, index) => page.screenshot({ path: path.join(evidence, `debug-${index}.png`), timeout: 2000 }).catch(() => null)));
    throw error;
  } finally {
    const fallback = setTimeout(() => { try { app.process().kill('SIGKILL'); } catch {} }, 3000);
    try {
      await Promise.race([
        app.close().catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 4000)),
      ]);
    } finally {
      clearTimeout(fallback);
      try { app.process()?.kill('SIGKILL'); } catch {}
    }
  }
};
