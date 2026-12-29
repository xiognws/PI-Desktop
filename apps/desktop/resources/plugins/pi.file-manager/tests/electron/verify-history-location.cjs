const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');

const from = directory => directory ? createRequire(path.join(directory, 'package.json')) : require;
const { _electron } = from(process.env.PDF_PLAYWRIGHT_DIR)('playwright');
const electron = from(process.env.PDF_ELECTRON_DIR)('electron');

// PI-Desktop's session context card reveals Source Control → History through the
// view location. Runs the production view and main.js against a temporary repo.
async function verify() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'pifm-history-location-'));
  const project = path.join(temp, 'project');
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: project, encoding: 'utf8' }).trim();
  let app;
  try {
    await fs.mkdir(project);
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Location Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    await fs.writeFile(path.join(project, 'notes.txt'), 'first\n');
    git('add', '.'); git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'First fixture commit');
    const first = git('rev-parse', 'HEAD');
    await fs.writeFile(path.join(project, 'notes.txt'), 'second\n');
    git('add', '.'); git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'Second fixture commit');

    app = await _electron.launch({ executablePath: electron, args: [path.join(__dirname, 'main.cjs')], env: {
      ...process.env, PDF_FIXTURE_DIR: project, PDF_PROFILE_DIR: path.join(temp, 'profile'),
      PDF_PLUGIN_DIR: process.env.PDF_PLUGIN_DIR || path.resolve(__dirname, '../..'),
    } });
    const page = await app.firstWindow();
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    const select = locator => locator.and(page.locator('[aria-selected="true"]')).waitFor();
    const rail = page.getByRole('tablist', { name: 'Sidebar views' });
    const sidebar = page.locator('#fm-sidebar');
    const strip = page.getByRole('tablist', { name: 'Open documents' });
    const detail = page.getByRole('article', { name: 'Commit details' });
    const reveal = location => app.evaluate(({ BrowserWindow }, value) =>
      BrowserWindow.getAllWindows()[0].webContents.send('test:view:open', { path: value }), location);

    await page.locator('[role="treeitem"][data-path="notes.txt"]').waitFor();
    await select(rail.getByRole('tab', { name: 'Explorer', exact: true }));
    await reveal('pi-file-manager:git/history?request=card.1');
    await select(rail.getByRole('tab', { name: 'Source Control', exact: true }));
    await select(sidebar.getByRole('tab', { name: 'History', exact: true }));
    await sidebar.getByRole('button', { name: /Second fixture commit/ }).waitFor();
    assert.equal(await strip.getByRole('tab').count(), 0, 'opening History alone opens no document');

    await reveal(`pi-file-manager:git/history?request=card.2&commit=${first}`);
    await select(strip.getByRole('tab', { name: `${first.slice(0, 7)} · Commit details`, exact: true }));
    await detail.getByRole('heading', { name: 'First fixture commit' }).waitFor();

    await rail.getByRole('tab', { name: 'Explorer', exact: true }).click();
    await reveal('pi-file-manager:git/history?request=card.3');
    await select(rail.getByRole('tab', { name: 'Source Control', exact: true }));

    // A plain file location still opens the document; it collapses the sidebar
    // (upstream behavior), so no rail tab stays selected.
    await reveal('notes.txt');
    await select(strip.getByRole('tab', { name: 'notes.txt', exact: true }));
    assert.equal(await rail.getByRole('tab', { name: 'Source Control', exact: true }).getAttribute('aria-selected'), 'false');
    const commitTab = strip.getByRole('tab', { name: `${first.slice(0, 7)} · Commit details`, exact: true });
    await commitTab.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Copy commit SHA' }).waitFor();
    assert.equal(await page.getByRole('menuitem', { name: 'Copy absolute path' }).count(), 0);
    await page.getByRole('menuitem', { name: 'Close other tabs' }).click();
    await select(commitTab);
    assert.equal(await strip.getByRole('tab').count(), 1);
    await detail.getByRole('heading', { name: 'First fixture commit' }).waitFor();
    const scratch = path.join(temp, 'scratch');
    await fs.mkdir(scratch);
    await fs.writeFile(path.join(scratch, 'draft.txt'), 'keep this');
    await app.evaluate(({ BrowserWindow }, directory) => {
      global.pi.session = { getActiveDirectory: async () => directory };
      BrowserWindow.getAllWindows()[0].webContents.send('test:session:activated', directory);
    }, { sessionId: 'fixture', path: scratch, projectPath: project });
    await page.locator('button.fm-rootchip').click();
    await page.getByRole('menuitem', { name: 'Session folder' }).click();
    await page.locator('.fm-rootchip-name').filter({ hasText: 'Session folder' }).waitFor();
    await reveal(path.join(scratch, 'draft.txt'));
    await page.locator('.cm-content').filter({ hasText: 'keep this' }).click();
    await page.keyboard.insertText('unsaved');
    await page.locator('.fm-dirty-dot').waitFor();
    await reveal('pi-file-manager:git/history?request=card.cancel');
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
    await page.locator('.cm-content').filter({ hasText: 'unsaved' }).waitFor();
    await reveal(`pi-file-manager:git/history?request=card.4&commit=${first}`);
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await page.locator('.fm-rootchip-name').filter({ hasText: 'Synthetic PDF project' }).waitFor();
    assert.match(await fs.readFile(path.join(scratch, 'draft.txt'), 'utf8'), /unsaved/);
    await select(sidebar.getByRole('tab', { name: 'History', exact: true }));
    await detail.getByRole('heading', { name: 'First fixture commit' }).waitFor();
    assert.deepEqual(errors, []);
    assert.deepEqual(await app.evaluate(() => global.blockedPdfRequests), []);
    console.log('HISTORY LOCATION PASSED: history page, commit selection, repeated requests and file locations.');
  } finally {
    try { await app?.close(); } finally { await fs.rm(temp, { recursive: true, force: true }); }
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
