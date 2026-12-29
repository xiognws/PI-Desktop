// Run on the production bundle with a disposable project. No user's clipboard or profile.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createRequire } = require('node:module');
const from = dir => dir ? createRequire(path.join(dir, 'package.json')) : require;
const { _electron } = from(process.env.PDF_PLAYWRIGHT_DIR)('playwright');
const executablePath = from(process.env.PDF_ELECTRON_DIR)('electron');

async function verify() {
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'fm-workflow-'));
  const project = path.join(temp, 'sample');
  const evidence = process.env.PDF_EVIDENCE_DIR;
  let app;
  try {
    const dir = path.join(project, 'src');
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(path.join(project, 'hidden'));
    const files = ['App.tsx', 'Tree.tsx', 'Workbench.tsx'];
    for (const file of files) await fs.writeFile(path.join(dir, file), `// ${file}`);
    await fs.writeFile(path.join(project, 'hidden/Outside.tsx'), '// hidden branch');
    await fs.writeFile(path.join(project, '.gitignore'), '*.log\n');
    await fs.writeFile(path.join(project, 'ignored.log'), 'ignored');
    app = await _electron.launch({ executablePath, args: [path.join(__dirname, 'main.cjs')], env: {
      ...process.env, PDF_FIXTURE_DIR: project, PDF_PROFILE_DIR: path.join(temp, 'profile'),
      PDF_PLUGIN_DIR: process.env.PDF_PLUGIN_DIR || path.resolve(__dirname, '../..'),
      FM_BENCH_ARTIFACTS: '1', FM_WORKBENCH_TEST: '1',
    } });
    const page = await app.firstWindow(); page.setDefaultTimeout(10000);
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    const button = name => page.getByRole('button', { name, exact: true });
    const row = p => page.locator(`button[data-path="${p}"]`);
    const edit = page.locator('[data-inline-edit] input');
    const filter = page.getByRole('textbox', { name: 'Filter files' });
    const shot = async name => { if (evidence) { await fs.mkdir(evidence, { recursive: true }); await page.screenshot({ path: path.join(evidence, name + '.png') }); } };
    await row('src').waitFor();
    await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text; } } }); });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await row('src').click(); await row('src/App.tsx').waitFor();
    const flap = row('src').locator('.fm-folder-flap');
    assert.equal(await flap.evaluate(el => getComputedStyle(el).transitionDuration), '0.14s');
    await row('src').press('ArrowRight');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.path), 'src/App.tsx');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.path), 'src');
    await filter.fill('App.tsx'); await row('src/App.tsx').locator('mark').waitFor();
    assert.equal(await row('src/Tree.tsx').count(), 0);
    await filter.fill('Outside.tsx'); await button('Search project').click();
    await page.locator('.fm-search-hit[title="hidden/Outside.tsx"] mark').waitFor();
    await page.locator('.fm-search-hit').first().click(); await row('hidden/Outside.tsx').waitFor();
    await row('src/App.tsx').click(); await row('src/Workbench.tsx').click({ modifiers: ['Shift'] });
    assert.equal(await page.locator('[role=treeitem][aria-selected=true]').count(), 3);
    await button('Copy paths').click(); await page.locator('.fm-copy-notice').waitFor();
    assert.equal(await page.evaluate(() => window.copied), files.map(file => `src/${file}`).join('\n'));
    await button('Open files').click();
    await page.locator('.fm-file-tab [title="src/Workbench.tsx"][aria-selected=true]').waitFor();
    assert.equal(await page.locator('.fm-file-tab').count(), 4);
    await row('src/Tree.tsx').press('F2'); await edit.waitFor();
    assert.deepEqual(await edit.evaluate(input => [input.selectionStart, input.selectionEnd]), [0, 4]);
    await edit.fill('Canceled.tsx'); await edit.press('Escape'); await row('src/Tree.tsx').waitFor();
    await row('src/Tree.tsx').press('F2'); await edit.fill('Renamed.tsx'); await edit.press('Enter');
    await row('src/Renamed.tsx').waitFor(); await page.locator('.fm-file-tab [title="src/Renamed.tsx"]').waitFor();
    assert.equal(await fs.readFile(path.join(dir, 'Renamed.tsx'), 'utf8'), '// Tree.tsx');
    await button('New file').click(); await edit.fill('Notes.md'); await shot('inline'); await edit.press('Enter');
    await row('src/Notes.md').waitFor(); assert.equal(await fs.readFile(path.join(dir, 'Notes.md'), 'utf8'), '');
    await row('src/Notes.md').click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await row('src/Notes.md').waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.querySelector('[data-selected=true][role=treeitem]')?.dataset.path === 'src/Renamed.tsx');
    await button('Show ignored').click(); await row('ignored.log').waitFor(); await button('Hide ignored').click();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await flap.evaluate(el => getComputedStyle(el).transitionDuration), '0s');
    const key = await app.evaluate(() => global.loadingGate.hold('fm.list', ''));
    await button('Refresh').click(); await page.locator('header [data-feedback=spin]').waitFor();
    await app.evaluate((_, key) => global.loadingGate.release(key), key);
    await page.locator('header [data-feedback=done]').waitFor();
    await row('src/App.tsx').click();
    const editor = page.locator('.cm-content:visible'); await editor.click();
    await editor.press('Control+a'); await page.keyboard.insertText('keep this unsaved draft');
    await page.keyboard.press('Shift+ArrowLeft');
    await page.locator('.fm-file-tab[data-active=true] .fm-dirty-dot').waitFor();
    await page.locator('[data-view=artifacts]').click();
    await page.locator('.art-tree-file').first().waitFor();
    await button('Load earlier versions').click();
    await page.locator('.art-window[data-count="401"]').waitFor();
    await page.locator('.art-tree-file').first().press('End');
    const tail = page.locator('.art-tree-file').filter({ hasText: 'note-0400.txt' });
    await tail.click(); await page.locator('.art-layout-list').click();
    const selected = page.locator('.art-list-file[data-selected=true]');
    await selected.waitFor(); assert.match(await selected.innerText(), /note-0400/);
    assert.ok(await page.locator('.art-list-file').count() < 80);
    await page.locator('.art-refresh').click(); await page.locator('.art-refresh[data-feedback=done]').waitFor();
    assert.match(await selected.innerText(), /note-0400/);
    await page.locator('.art-mode [role=tab]').last().click();
    await page.locator('.art-turn-group').first().waitFor(); await selected.waitFor();
    await page.locator('.art-layout-tree').click(); await tail.waitFor(); await shot('artifacts');
    await page.locator('.art-expand-toggle').click(); assert.equal(await page.locator('.art-tree-file').count(), 0);
    await page.locator('.art-expand-toggle').click(); await tail.waitFor();
    await page.locator('[data-view=files]').click();
    await editor.getByText('keep this unsaved draft', { exact: true }).waitFor();
    await editor.focus(); await page.keyboard.insertText('!');
    await editor.getByText('keep this unsaved draf!', { exact: true }).waitFor();
    assert.equal(await fs.readFile(path.join(dir, 'App.tsx'), 'utf8'), '// App.tsx');
    assert.deepEqual(errors, []);
    console.log('WORKFLOW PASSED: nested filter, project search, arrows, Shift range, clipboard stub, batch open, inline F2/escape/create/delete + disk, reduced motion, delayed refresh, 400 artifacts paging/End/selection/refresh/grouping/layout/fold, draft and text selection survive artifacts.');
  } finally { try { await app?.close(); } finally { await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 }); } }
}
verify().catch(error => { console.error(error); process.exitCode = 1; });
