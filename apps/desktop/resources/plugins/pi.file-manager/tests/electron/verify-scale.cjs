const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const from = dir => dir ? createRequire(path.join(dir, 'package.json')) : require;
const { _electron } = from(process.env.PDF_PLAYWRIGHT_DIR)('playwright');
const electron = from(process.env.PDF_ELECTRON_DIR)('electron');
const evidence = process.env.PDF_EVIDENCE_DIR;
const baseline = process.argv.includes('--baseline');

async function verify() {
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'fm-scale-'));
  const project = path.join(temp, 'project');
  const env = { ...process.env, HOME: temp, USERPROFILE: temp, XDG_CONFIG_HOME: temp, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: project, env, encoding: 'utf8' }).trim();
  const populate = async (folder, count) => {
    await fs.mkdir(path.join(project, folder));
    for (let start = 0; start < count; start += 32) {
      await Promise.all(Array.from({ length: Math.min(count - start, 32) }, (_, offset) => {
        const id = String(start + offset).padStart(4, '0');
        const text = id === '3599' ? `export const item${id} = {\n  name: 'Directory tree',\n  group: 'Explorer',\n  searchable: true,\n};\n` : `export const item${id} = ${start + offset};\n`;
        return fs.writeFile(path.join(project, folder, `item-${id}.ts`), text);
      }));
    }
  };
  let app;
  try {
    if (evidence) await fs.mkdir(evidence, { recursive: true });
    await fs.mkdir(project);
    git('init', '--template=', '-q', '-b', 'main');
    git('config', 'user.name', 'Avery Chen');
    git('config', 'user.email', 'fixture@example.invalid');
    await populate('docs', 900);
    git('add', '.'); git('commit', '-qm', 'Create documentation examples');
    const tree = git('rev-parse', 'HEAD^{tree}');
    let tip = git('rev-parse', 'HEAD');
    for (let index = 1; index <= 55; index++) tip = git('commit-tree', tree, '-p', tip, '-m', `Update example ${index}`);
    git('update-ref', 'refs/heads/main', tip);
    for (let index = 0; index < 105; index++) git('branch', `release/v${index}`, 'HEAD~4');
    const commit = async (filename, message) => {
      await fs.writeFile(path.join(project, filename), `${message}\n`);
      git('add', '--', filename); git('commit', '-qm', message);
    };
    git('switch', '-qc', 'feat/search');
    await commit('search.ts', 'Index names in the background');
    await commit('filter.ts', 'Keep filters during refresh');
    git('switch', '-q', 'main');
    await commit('theme.ts', 'Tune contrast in the sidebar');
    git('merge', '-q', '--no-ff', 'feat/search', '-m', 'Merge search improvements');
    git('switch', '-qc', 'fix/scroll');
    await commit('scroll.ts', 'Restore the last visible row');
    git('switch', '-q', 'main');
    await populate('library', 3600);
    await fs.writeFile(path.join(project, 'library/item-3598.ts'), 'export {};\n'.repeat(2400) + 'export const tail = true;\n');
    git('add', 'library'); git('commit', '-qm', 'Import component library');
    const oid = git('rev-parse', 'HEAD');
    const historyCount = Number(git('rev-list', '--branches', '--count'));
    await populate('pending', 2100);
    if (process.argv.includes('--installed')) {
      await require('./installed-scale.cjs')({ electron: _electron, executablePath: electron, project, temp, evidence });
      return;
    }
    app = await _electron.launch({ executablePath: electron, args: [path.join(__dirname, 'main.cjs')], env: {
      ...env, PDF_FIXTURE_DIR: project, PDF_PROFILE_DIR: path.join(temp, 'profile'), FM_WORKBENCH_TEST: '1',
      PDF_PLUGIN_DIR: process.env.PDF_PLUGIN_DIR || path.resolve(__dirname, '../..'),
    } });
    const page = await app.firstWindow();
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    const treeItem = name => page.locator(`[role="treeitem"][data-path="${name}"]`);
    const shot = async name => { if (evidence) await page.screenshot({ path: path.join(evidence, `${name}.png`) }); };
    await treeItem('library').waitFor();
    const metrics = await page.evaluate(async ({ project, oid }) => {
      const call = (channel, payload) => window.pluginBridge.invoke(`fm.${channel}`, { workspacePath: project, rootPath: project, ...payload });
      async function timed(channel, payload, field) {
        const start = performance.now();
        let result = await call(channel, payload);
        const first = performance.now() - start;
        if (!result.ok) return { error: result.code };
        if (payload.patchOnly && !result.patch?.text.includes('item0099')) throw Error('Wrong selected patch');
        const initial = result[field].length;
        let count = initial;
        while (result.nextCursor) {
          result = await call(channel, { ...payload, cursor: result.nextCursor });
          if (!result.ok) throw Error(result.code);
          count += result[field].length;
        }
        return { first, total: performance.now() - start, initial, count };
      }
      const samples = [];
      for (let run = 0; run < 6; run++) samples.push({
        small: await timed('list', { path: 'docs', paged: true }, 'entries'),
        large: await timed('list', { path: 'library', paged: true }, 'entries'),
        detail: await timed('git.commitDetail', { oid, graph: true, paged: true }, 'files'),
        select: await timed('git.commitDetail', { oid, graph: true, path: 'library/item-0099.ts', patchOnly: true }, 'files'),
        changes: await timed('git.changes', {}, 'entries'),
      });
      return samples;
    }, { project, oid });
    for (const sample of metrics) {
      sample.expand = await page.evaluate(async () => {
        const root = document.querySelector('[data-path="library"]');
        const start = performance.now();
        root.click();
        await new Promise((resolve, reject) => {
          const deadline = setTimeout(() => {
            observer.disconnect();
            reject(Error('First directory row did not appear'));
          }, 20000);
          const observer = new MutationObserver(() => {
            if (!document.querySelector('[data-path="library/item-0000.ts"]')) return;
            observer.disconnect();
            clearTimeout(deadline);
            requestAnimationFrame(() => requestAnimationFrame(resolve));
          });
          observer.observe(document.querySelector('[role="tree"]'), { childList: true, subtree: true });
        });
        return { frame: performance.now() - start, mounted: document.querySelectorAll('[role="treeitem"]').length };
      });
      if (!baseline) await page.waitForFunction(() => document.querySelector('[role=tree]').scrollHeight > 3600 * 24);
      await treeItem('library').click();
      await treeItem('library/item-0000.ts').waitFor({ state: 'detached' });
    }
    console.log(JSON.stringify(metrics));
    if (evidence) await fs.writeFile(path.join(evidence, 'samples.json'), JSON.stringify(metrics, null, 2));
    if (baseline) {
      assert.equal(metrics[0].large.count, 3000);
      assert.equal(metrics[0].detail.count, 100);
      assert.equal(metrics[0].changes.error, 'GIT_LIMIT');
      return;
    }
    for (const sample of metrics) {
      assert.equal(sample.small.count, 900); assert.equal(sample.large.count, 3600);
      assert.equal(sample.detail.count, 3600); assert.equal(sample.changes.count, 2100);
    }
    await treeItem('library').click();
    const explorer = page.getByRole('tree');
    await page.waitForFunction(() => document.querySelector('[role=tree]').scrollHeight > 3600 * 24);
    await treeItem('library').press('End');
    await page.waitForFunction(() => document.activeElement?.dataset.path === 'theme.ts');
    await explorer.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await treeItem('library/item-3599.ts').click();
    await page.locator('.cm-content').getByText(/item3599/).waitFor();
    await shot('explorer');
    const tab = name => page.getByRole('tab', { name, exact: true });
    await tab('Search').click();
    await page.getByRole('textbox', { name: 'Search files' }).fill('item-');
    await page.getByText('6600 results', { exact: true }).waitFor();
    const hits = page.locator('.fm-search-results');
    await hits.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await hits.locator('button[title="docs/item-0899.ts"]').waitFor();
    assert.ok(await hits.locator('button').count() < 100);
    await shot('search');
    await tab('Source Control').click();
    await page.getByRole('button', { name: /Untracked.*2100/ }).waitFor();
    const scrollEnd = locator => locator.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await scrollEnd(page.locator('.scm-list'));
    await page.getByRole('button', { name: 'pending/item-2099.ts', exact: true }).waitFor();
    await shot('changes');
    await tab('Branches').click();
    await page.getByRole('searchbox', { name: 'Filter local branches' }).fill('release/v99');
    await page.getByText('release/v99', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Branch graph' }).click();
    const history = page.locator('.scm-commits');
    const scope = page.getByRole('combobox', { name: 'Branch graph' });
    await scope.selectOption('head');
    await history.getByText('Import component library').waitFor();
    assert.equal(await history.getByText('Restore the last visible row').count(), 0);
    await scope.selectOption('all');
    await history.getByText('Restore the last visible row').click();
    await page.getByRole('heading', { name: 'Restore the last visible row' }).waitFor();
    await history.getByText('Import component library').click();
    const files = page.locator('.scm-commit-files');
    await files.getByText('3600', { exact: true }).waitFor();
    await scrollEnd(files);
    await files.getByText('item-3598.ts', { exact: true }).click();
    await page.getByRole('button', { name: 'Next page', exact: true }).click();
    await page.locator('.scm-commit-patch').getByText(/const tail/).waitFor();
    await files.getByText('item-3599.ts', { exact: true }).click();
    await page.locator('.scm-commit-patch').getByText(/item3599/).waitFor();
    assert.ok(await files.locator('button').count() < 100);
    await shot('graph');
    await files.getByRole('searchbox').fill('item-0099');
    const gate = await app.evaluate(() => global.loadingGate.hold('fm.git.commitDetail', 'library/item-0099.ts'));
    await files.getByText('item-0099.ts', { exact: true }).click();
    await app.evaluate(async (_, key) => {
      const deadline = Date.now() + 10000;
      while (!global.loadingGate.entered(key)) {
        if (Date.now() > deadline) throw Error('Patch did not reach the bridge');
        await new Promise(resolve => setImmediate(resolve));
      }
    }, gate);
    await files.getByRole('searchbox').fill('item-0100');
    await files.getByText('item-0100.ts', { exact: true }).click();
    await page.locator('.scm-commit-patch').getByText(/item0100/).waitFor();
    await app.evaluate((_, key) => global.loadingGate.release(key), gate);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.match(await page.locator('.scm-commit-patch').innerText(), /item0100/);
    await scrollEnd(page.locator('.scm-list'));
    await page.waitForFunction(count => document.querySelector('.scm-commits')?.dataset.count === String(count), historyCount);
    await scrollEnd(page.locator('.scm-list'));
    await history.getByText('Create documentation examples').click();
    await files.getByText('900', { exact: true }).waitFor();
    await app.evaluate(() => { global.testAppearance = { base: 'light', locale: 'zh' }; });
    await page.getByRole('tab', { name: '历史', exact: true }).waitFor();
    await page.locator('.scm-list').evaluate(element => { element.scrollTop = 0; });
    await shot('history');
    assert.deepEqual(errors, []);
    assert.deepEqual(await app.evaluate(() => global.blockedPdfRequests), []);
    console.log('Scale checks passed.');
  } finally {
    try { await app?.close(); } finally { await fs.rm(temp, { recursive: true, force: true }); }
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
