const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const from = dir => dir ? createRequire(path.join(dir, 'package.json')) : require;
const { _electron } = from(process.env.PDF_PLAYWRIGHT_DIR)('playwright');
const electron = from(process.env.PDF_ELECTRON_DIR)('electron');
const evidence = process.env.PDF_EVIDENCE_DIR;
const baseline = process.argv.includes('--baseline');
const installed = process.argv.includes('--installed');

async function exercise(page, project) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const row = name => page.locator(`[role="treeitem"][data-path="${name}"]`);
  const tabs = page.locator('.fm-document-tabs');
  const tab = name => tabs.locator(`[role="tab"][title="${name}"]`);
  const item = name => page.getByRole('menuitem', { name, exact: true });
  const menu = page.getByRole('menu').first();
  const disk = name => fs.readFile(path.join(project, name), 'utf8');
  const shot = async name => { if (evidence) await page.screenshot({ path: path.join(evidence, `${name}.png`) }); };
  const right = async target => {
    await target.click({ button: 'right' });
    await menu.waitFor();
  };
  const escape = async () => {
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
  };
  const editor = page.locator('.cm-content:visible');
  await row('src').click();
  await row('src/notes.txt').click();
  await editor.getByText('First draft').waitFor();
  await editor.press('End');
  await page.keyboard.insertText(' in progress');
  await tab('src/notes.txt').locator('.fm-dirty-dot').waitFor();
  await row('readme.txt').click();
  await editor.getByText('Overview').waitFor();
  if (installed) {
    await right(tab('src/notes.txt'));
    await item(/^(Close other tabs|关闭其他标签)$/).waitFor();
    await shot('installed-menu');
    await escape();
    await tab('src/notes.txt').dragTo(row('archive'));
    await row('archive/notes.txt').waitFor();
    await tab('archive/notes.txt').click();
    await editor.getByText('First draft in progress').waitFor();
    await page.getByRole('button', { name: /^(Save|保存)$/ }).click();
    await tab('archive/notes.txt').locator('.fm-dirty-dot').waitFor({ state: 'detached' });
    assert.equal(await disk('archive/notes.txt'), 'First draft in progress');
    await shot('installed-moved');
    await right(row('archive/notes.txt'));
    await item(/^(Cut|剪切)$/).click();
    await right(row('src'));
    await item(/^(Paste here|粘贴到此处)$/).waitFor();
    await shot('installed-paste');
    await item(/^(Paste here|粘贴到此处)$/).click();
    await row('src/notes.txt').waitFor();
    assert.equal(await disk('src/notes.txt'), 'First draft in progress');
    assert.deepEqual(errors, []);
    return;
  }
  const samples = {};
  for (const [name, target] of [['file', row('src/notes.txt')], ['folder', row('archive')], ['tab', tab('src/notes.txt')]]) {
    if (baseline && name === 'tab') break;
    samples[name] = [];
    for (let run = 0; run < 6; run++) {
      await page.evaluate(() => {
        window.addEventListener('contextmenu', () => {
          const start = performance.now();
          window.menuTime = new Promise(resolve => {
            const observer = new MutationObserver(() => {
              if (!document.querySelector('[role="menuitem"]')) return;
              observer.disconnect();
              requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - start)));
            });
            observer.observe(document.body, { subtree: true, childList: true });
          });
        }, { once: true, capture: true });
      });
      await right(target);
      samples[name].push(await page.evaluate(() => window.menuTime));
      if (!run) await shot(`${name}-menu`);
      await escape();
    }
  }
  samples.move = [];
  for (let run = 0; run < 6; run++) {
    const [source, destination] = run % 2 ? ['archive', 'src'] : ['src', 'archive'];
    const next = `${destination}/example.txt`;
    await page.evaluate(path => {
      window.moveTime = null;
      window.addEventListener('drop', () => {
        const start = performance.now();
        const observer = new MutationObserver(() => {
          if (!document.querySelector(`[data-path="${path}"]`)) return;
          observer.disconnect();
          requestAnimationFrame(() => requestAnimationFrame(() => { window.moveTime = performance.now() - start; }));
        });
        observer.observe(document.body, { subtree: true, childList: true });
      }, { once: true, capture: true });
    }, next);
    await row(`${source}/example.txt`).dragTo(row(destination));
    await row(next).waitFor();
    await page.waitForFunction(() => window.moveTime !== null);
    samples.move.push(await page.evaluate(() => window.moveTime));
    assert.equal(await disk(next), 'Example');
  }
  await row('archive').click();
  if (evidence) await fs.writeFile(path.join(evidence, 'menu-samples.json'), JSON.stringify(samples, null, 2));
  console.log(JSON.stringify(samples));
  if (baseline) {
    await tab('src/notes.txt').click({ button: 'right' });
    assert.equal(await menu.count(), 0);
    assert.equal(await tab('src/notes.txt').evaluate(node => !!node.closest('[draggable=true]')), false);
    return;
  }
  assert.equal(await tab('readme.txt').getAttribute('aria-selected'), 'true');
  await right(row('src'));
  await item('Delete').click();
  await page.getByText('Save or close the unsaved documents in this item before deleting it.').waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await right(tab('readme.txt'));
  await item('Close other tabs').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText(/src\/notes.txt/).waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await tabs.getByRole('tab').count(), 2);
  await right(tab('src/notes.txt'));
  await item('Reveal in Explorer').click();
  await page.locator('[data-path="src/notes.txt"][aria-selected=true]').waitFor();
  assert.equal(await tab('readme.txt').getAttribute('aria-selected'), 'true');
  await tab('src/notes.txt').dragTo(row('conflict'));
  await page.getByText('An entry with that name already exists.').waitFor();
  assert.equal(await disk('conflict/notes.txt'), 'Do not replace');
  assert.equal(await disk('src/notes.txt'), 'First draft');
  await tab('readme.txt').click();
  await page.getByText('An entry with that name already exists.').waitFor({ state: 'detached' });
  const origin = await tab('src/notes.txt').boundingBox();
  const target = await row('archive').boundingBox();
  await page.mouse.move(origin.x + 10, origin.y + 12);
  await page.mouse.down();
  await page.mouse.move(target.x + 52, target.y + 12, { steps: 12 });
  await page.mouse.move(target.x + 53, target.y + 12);
  await page.locator('[data-path="archive"][data-drop-target]').waitFor();
  await page.locator('[data-path="archive"][aria-expanded=true]').waitFor();
  await page.locator('[data-note-path="archive"]').waitFor();
  await shot('drag');
  await page.mouse.up();
  await row('archive/notes.txt').waitFor();
  await tab('archive/notes.txt').locator('.fm-dirty-dot').waitFor();
  await right(tab('archive/notes.txt'));
  await item('Save').click();
  await tab('archive/notes.txt').locator('.fm-dirty-dot').waitFor({ state: 'detached' });
  assert.equal(await disk('archive/notes.txt'), 'First draft in progress');
  assert.equal(await editor.innerText(), 'Overview');
  await assert.rejects(disk('src/notes.txt'), { code: 'ENOENT' });
  const moved = await row('archive/notes.txt').boundingBox();
  await page.mouse.move(moved.x + 60, moved.y + 12);
  await page.mouse.down();
  await page.mouse.move(moved.x + 62, moved.y + 36, { steps: 6 });
  const rootDrop = await page.locator('[data-root-drop]').boundingBox();
  await page.mouse.move(rootDrop.x + 40, rootDrop.y + 12, { steps: 8 });
  await page.mouse.move(rootDrop.x + 42, rootDrop.y + 12);
  await page.locator('[data-root-drop][data-drop-target]').waitFor();
  await page.mouse.up();
  await row('notes.txt').waitFor();
  await row('notes.txt').dragTo(row('src'));
  await row('src/notes.txt').waitFor();
  await right(row('src/notes.txt'));
  await item('Cut').click();
  await right(row('src/notes.txt'));
  await item('Cancel cut').click();
  await right(row('archive'));
  assert.equal(await item('Paste here').count(), 0);
  await escape();
  await right(row('src/notes.txt'));
  await item('Cut').click();
  await right(page.locator('[data-note-path="archive"]'));
  await item('Paste here').waitFor();
  await shot('paste');
  await item('Paste here').click();
  await row('archive/notes.txt').waitFor();
  await right(row('archive/notes.txt'));
  await item('Open').click();
  await editor.getByText('First draft in progress').waitFor();
  await right(tab('archive/notes.txt'));
  await item('Close tabs to the right').click();
  await tab('readme.txt').waitFor({ state: 'detached' });
  await editor.press('End');
  await page.keyboard.insertText(' again');
  await row('readme.txt').click();
  await editor.getByText('Overview').waitFor();
  await editor.press('End');
  await page.keyboard.insertText(' updated');
  await right(tab('archive/notes.txt'));
  await item('Close all tabs').click();
  await dialog.getByText(/archive\/notes.txt.*readme.txt/).waitFor();
  await shot('confirm');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await tabs.getByRole('tab').first().waitFor({ state: 'detached' });
  assert.equal(await disk('readme.txt'), 'Overview updated');
  assert.equal(await disk('archive/notes.txt'), 'First draft in progress again');
  await row('readme.txt').click();
  await editor.getByText('Overview updated').waitFor();
  await editor.press('End');
  await page.keyboard.insertText(' unsaved');
  await row('archive/notes.txt').click();
  await right(tab('readme.txt'));
  await item('Close saved tabs').click();
  await tab('archive/notes.txt').waitFor({ state: 'detached' });
  await editor.getByText('Overview updated unsaved').waitFor();
  await fs.writeFile(path.join(project, 'readme.txt'), 'External change');
  await right(tab('readme.txt'));
  await item('Close all tabs').click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.getByRole('button', { name: 'Overwrite' }).waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await editor.getByText('Overview updated unsaved').waitFor();
  assert.equal(await disk('readme.txt'), 'External change');
  await right(row('src'));
  await item('Collapse folder').click();
  await row('src/example.txt').waitFor({ state: 'detached' });
  await right(row('src'));
  await item('Expand folder').click();
  await row('src/example.txt').waitFor();
  await fs.writeFile(path.join(project, 'src/refreshed.txt'), 'New');
  await right(row('src'));
  await item('Refresh folder').click();
  await row('src/refreshed.txt').waitFor();
  await right(row('src/refreshed.txt'));
  await item('Cut').click();
  await page.keyboard.press('Escape');
  await right(row('archive'));
  assert.equal(await item('Paste here').count(), 0);
  await escape();
  await page.setViewportSize({ width: 390, height: 240 });
  await right(tab('readme.txt'));
  await page.keyboard.press('End');
  const last = await item('Close all tabs').boundingBox();
  assert.ok(last && last.y >= 0 && last.y + last.height <= 240);
  await escape();
  assert.equal(await tab('readme.txt').evaluate(node => node === document.activeElement), true);
  assert.deepEqual(errors, []);
}

async function verify() {
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'fm-menus-'));
  const project = path.join(temp, 'project');
  let app;
  try {
    if (evidence) await fs.mkdir(evidence, { recursive: true });
    for (const name of ['src', 'archive', 'conflict']) await fs.mkdir(path.join(project, name), { recursive: true });
    await fs.writeFile(path.join(project, 'src/notes.txt'), 'First draft');
    await fs.writeFile(path.join(project, 'src/example.txt'), 'Example');
    await fs.writeFile(path.join(project, 'conflict/notes.txt'), 'Do not replace');
    await fs.writeFile(path.join(project, 'readme.txt'), 'Overview');
    if (installed) {
      await require('./installed-scale.cjs')({ electron: _electron, executablePath: electron, project, temp, evidence, exercise });
    } else {
      app = await _electron.launch({ executablePath: electron, args: [path.join(__dirname, 'main.cjs')], env: {
        ...process.env, PDF_FIXTURE_DIR: project, PDF_PROFILE_DIR: path.join(temp, 'profile'), FM_WORKBENCH_TEST: '1',
        PDF_PLUGIN_DIR: process.env.PDF_PLUGIN_DIR || path.resolve(__dirname, '../..'),
      } });
      const page = await app.firstWindow();
      page.setDefaultTimeout(7000);
      await exercise(page, project);
    }
    console.log('Menu and move checks passed.');
  } finally {
    try { await app?.close(); } finally { await fs.rm(temp, { recursive: true, force: true }); }
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
