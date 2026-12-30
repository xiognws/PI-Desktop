const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const from = directory => directory ? createRequire(path.join(directory, 'package.json')) : require;
const { _electron } = from(process.env.PDF_PLAYWRIGHT_DIR)('playwright');
const electron = from(process.env.PDF_ELECTRON_DIR)('electron');

(async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'pifm-tab-nav-'));
  const project = path.join(temp, 'project');
  const a = 'a.txt', b = 'b.txt', nested = 'src/b.txt';
  const first = 'first.txt', pinned = 'pin.txt', draft = 'draft.txt', next = 'next.txt';
  const fixtures = {
    [a]: Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join('\n'),
    [b]: 'root B', [nested]: 'nested B', [first]: 'first preview',
    [pinned]: 'pin by double-click', [draft]: 'edit me', [next]: 'new preview',
  };
  async function unchanged() {
    for (const [file, text] of Object.entries(fixtures)) {
      assert.equal(await fs.readFile(path.join(project, file), 'utf8'), text, file);
    }
  }
  let app;
  try {
    await fs.mkdir(path.join(project, 'src'), { recursive: true });
    for (const [file, text] of Object.entries(fixtures)) await fs.writeFile(path.join(project, file), text);
    app = await _electron.launch({ executablePath: electron, args: [path.join(__dirname, 'main.cjs')], env: {
      ...process.env, PDF_FIXTURE_DIR: project, PDF_PROFILE_DIR: path.join(temp, 'profile'),
      PDF_PLUGIN_DIR: process.env.PDF_PLUGIN_DIR || path.resolve(__dirname, '../..'),
    } });
    const page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    const strip = page.locator('.fm-document-tabs');
    const tab = file => strip.locator(`[role="tab"][title="${file}"]`);
    const row = file => page.locator(`[role="treeitem"][data-path="${file}"]`);
    const editor = page.locator('.cm-content:visible');
    const line = text => editor.getByText(text, { exact: true });
    const active = async (file, text = fixtures[file]) => {
      await strip.locator(`[role="tab"][title="${file}"][aria-selected="true"]`).waitFor();
      assert.equal(await strip.getByRole('tab', { selected: true }).count(), 1);
      await line(text).waitFor();
    };
    const titles = locator => locator.evaluateAll(nodes => nodes.map(node => node.title));
    const order = async (...files) => assert.deepEqual(await titles(strip.getByRole('tab')), files);
    const previews = async (...files) => assert.deepEqual(await titles(strip.locator('[data-preview=true] [role=tab]')), files);
    const middle = file => tab(file).click({ button: 'middle' });
    const picker = page.getByRole('dialog', { name: 'Quick open' });
    const quick = async file => {
      await tab(file).press('Control+p');
      await picker.locator('[role=combobox]:focus').waitFor();
    };
    const enter = async file => {
      await picker.locator(`[role=option][title="${file}"][aria-selected=true]`).waitFor();
      await page.keyboard.press('Enter');
      await picker.waitFor({ state: 'detached' });
      await active(file);
    };

    await row(a).click(); await active(a, 'line 1');
    await row(b).click(); await active(b);
    await order(a, b); await previews();
    await quick(b);
    assert.deepEqual(await titles(picker.getByRole('option')), [b, a]);
    await page.keyboard.type(nested);
    await enter(nested);
    await order(a, b, nested);
    await quick(nested);
    assert.deepEqual(await titles(picker.getByRole('option')), [nested, b, a]);
    await page.keyboard.press('ArrowDown');
    await enter(b);
    await order(a, b, nested);

    await middle(nested);
    await tab(nested).waitFor({ state: 'detached' });
    await active(b); await order(a, b);
    await tab(b).press('Control+Shift+t'); await active(nested);
    await order(a, b, nested);
    await tab(a).dragTo(tab(nested));
    await order(b, nested, a); await active(nested);
    await unchanged();
    // The next visual tab is a, but b is the most recently visited sibling.
    await tab(nested).press('Control+Tab'); await active(b);
    // Two steps distinguish a history cursor from toggling the most recent pair.
    await tab(a).click(); await active(a, 'line 1');
    await tab(a).press('Alt+ArrowLeft'); await active(b);
    await tab(b).press('Alt+ArrowLeft'); await active(nested);
    await tab(nested).press('Alt+ArrowRight'); await active(b);
    await tab(b).press('Alt+ArrowRight'); await active(a, 'line 1');

    const toggle = page.locator('.fm-side-caption').getByRole('button', { name: 'Preview on click, pin on double-click' });
    await toggle.click();
    await row(first).click(); await active(first); await previews(first);
    await row(pinned).click(); await active(pinned); await previews(pinned);
    await order(b, nested, a, pinned);
    await row(pinned).dblclick(); await active(pinned); await previews();
    await row(draft).click(); await active(draft); await previews(draft);
    await editor.click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
    await page.keyboard.insertText('unsaved draft');
    await tab(draft).locator('.fm-dirty-dot').waitFor(); await previews();
    await row(next).click(); await active(next); await previews(next);
    await order(b, nested, a, pinned, draft, next);
    await middle(draft);
    const dialog = page.getByRole('dialog', { name: 'Unsaved changes' });
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await tab(draft).click(); await active(draft, 'unsaved draft');
    await tab(draft).locator('.fm-dirty-dot').waitFor();

    // Check viewport before refocusing, then replace the saved selection without clicking.
    await tab(a).click(); await active(a, 'line 1');
    await line('line 1').click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End');
    await page.keyboard.press('Shift+ArrowLeft');
    const scroller = page.locator('.cm-scroller:visible');
    await page.waitForFunction(() => document.querySelector('.cm-scroller').scrollTop > 1000);
    const top = await scroller.evaluate(el => el.scrollTop);
    await tab(b).click(); await active(b);
    assert.equal(await scroller.evaluate(el => el.scrollTop), 0);
    await tab(a).click(); await active(a, 'line 500');
    await page.waitForFunction(y => Math.abs(document.querySelector('.cm-scroller').scrollTop - y) <= 2, top);
    await editor.focus();
    await page.waitForFunction(() => window.getSelection()?.toString() === '0');
    await page.keyboard.insertText('X');
    await line('line 50X').waitFor();
    await unchanged();
    assert.deepEqual(errors, []);
    assert.deepEqual(await app.evaluate(() => global.blockedPdfRequests), []);
    console.log('TAB NAVIGATION PASSED: recent/path picker, reopen, reorder, MRU, history, preview pinning, draft guard, scroll and selection');
  } finally {
    try { await app?.close(); } finally { await fs.rm(temp, { recursive: true, force: true }); }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
