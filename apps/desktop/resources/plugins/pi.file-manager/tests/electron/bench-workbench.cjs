// Same harness and generated workspace for both versions. No PI profile or network.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { createHash } = require('node:crypto');
const from = dir => dir ? createRequire(path.join(dir, 'package.json')) : require;
const hash = data => createHash('sha256').update(data).digest('hex');
const rounds = 9;
const padded = n => String(n).padStart(4, '0');
async function fixture(root, count) {
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, '.gitignore'), '*.ignored\n');
  for (let i = 0; i < count / 100; i++) {
    const dir = path.join(root, 'src', `group-${padded(i)}`);
    await fs.mkdir(dir, { recursive: true });
    await Promise.all(Array.from({ length: 100 }, (_, j) => fs.writeFile(path.join(dir, `item-${padded(j)}.ts`), 'export {};')));
  }
  await fs.writeFile(path.join(root, 'item-0000.ts.ignored'), '');
  await fs.writeFile(path.join(root, '.netrc'), '');
}
async function searchBench(plugin, root, count) {
  global.pi = { workspace: { get: async () => ({ path: root, name: 'bench' }) },
    plugin: { getSettings: async () => ({}), getDataPath: async () => null } };
  await plugin.onLoad();
  const watch = await plugin.onPanelInvoke('fm.watch', { expectedRoot: root, since: 0 });
  assert.ok(watch.ok);
  async function run(query, target) {
    const start = performance.now();
    const hits = [];
    let cursor = null, pages = 0, first;
    do {
      const result = await plugin.onPanelInvoke('fm.search', { expectedRoot: root, cursor, limit: 200, query });
      if (!result.ok) throw new Error(JSON.stringify(result));
      hits.push(...result.matches.map(x => x.path));
      if (!pages++) first = performance.now() - start;
      cursor = result.nextCursor;
    } while (cursor);
    const ms = performance.now() - start;
    assert.equal(hits.length, target); assert.equal(new Set(hits).size, target);
    return { query, ms, first, pages, count: hits.length, sha256: hash(hits.sort().join('\n')) };
  }
  try {
    const cold = await run('item-0000.ts', count / 100);
    const warm = [], broad = [];
    for (let i = 1; i <= rounds; i++) warm.push(await run(`item-${padded(i)}.ts`, count / 100));
    for (let i = 0; i < 5; i++) broad.push(await run('item-', count));
    return { count, watcher: watch.available, cold, warm, broad };
  } finally { await plugin.onUnload(); }
}
async function desktop(runtime, temp, root) {
  const { _electron } = from(process.env.PDF_PLAYWRIGHT_DIR)('playwright');
  const app = await _electron.launch({ executablePath: from(process.env.PDF_ELECTRON_DIR)('electron'),
    args: [path.join(__dirname, 'main.cjs')], env: { ...process.env, PDF_PROFILE_DIR: path.join(temp, 'profile'),
      PDF_FIXTURE_DIR: root, PDF_PLUGIN_DIR: runtime, FM_BENCH_ARTIFACTS: '1' } });
  try {
    const page = await app.firstWindow(); page.setDefaultTimeout(15000);
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.locator('[data-path="src"]').waitFor();
    const timings = await page.evaluate(async rounds => {
      const $ = s => document.querySelector(s);
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      async function measure(action, ready) {
        const start = performance.now();
        await new Promise((resolve, reject) => {
          const observer = new MutationObserver(check);
          const timeout = setTimeout(() => { observer.disconnect(); reject(Error(`Not ready: ${ready}`)); }, 12000);
          function check() { if (ready()) { clearTimeout(timeout); observer.disconnect(); resolve(); } }
          observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
          action(); check();
        });
        const dom = performance.now() - start; await frame(); await frame();
        return { dom, frame: performance.now() - start };
      }
      const expand = [], search = [], layouts = [];
      for (let i = 0; i <= rounds; i++) {
        expand.push(await measure(() => $('[data-path="src"]').click(), () => $('[data-path="src/group-0000"]')));
        await measure(() => $('[data-path="src"]').click(), () => !$('[data-path="src/group-0000"]'));
      }
      await measure(() => $('.fm-rail-btn[data-view="search"]').click(), () => $('.fm-search input'));
      const input = $('.fm-search input');
      for (let i = 0; i <= rounds; i++) {
        const query = `item-${String(i).padStart(4, '0')}.ts`;
        search.push(await measure(() => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, query);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }, () => $('.fm-search-hit-name')?.textContent === query));
      }
      await measure(() => $('.fm-rail-btn[data-view="artifacts"]').click(), () => $('.art-tree-file'));
      for (let i = 0; i < 9; i++) {
        const btn = $('.art-more-wrap button'); if (!btn) throw Error(`Missing page ${i}`);
        const deadline = performance.now() + 12000;
        btn.click(); await frame(); await frame();
        while (btn.isConnected && btn.disabled) { if (performance.now() > deadline) throw Error('Timeout'); await frame(); }
      }
      if ($('.art-more-wrap button')) throw Error('Missing last page');
      for (let i = 0; i <= rounds; i++) {
        const list = await measure(() => $('.art-layout-list').click(), () => $('.art-list-file'));
        const mountedList = document.querySelectorAll('.art-list-file').length;
        const tree = await measure(() => $('.art-layout-tree').click(), () => $('.art-tree-file'));
        const mountedTree = document.querySelectorAll('.art-tree-file').length;
        layouts.push({ list, tree, mountedList, mountedTree });
      }
      return { expand, search, layouts };
    }, rounds);
    const scroller = page.locator('.art-tree-file').first();
    await scroller.evaluate(el => { let n = el.parentElement; while (n && !/auto|scroll/.test(getComputedStyle(n).overflowY)) n = n.parentElement; n.scrollTop = n.scrollHeight; });
    await page.locator('.art-tree-file').filter({ hasText: 'note-2000.txt' }).waitFor();
    assert.deepEqual(errors, []);
    return { electron: await app.evaluate(() => process.versions.electron), playwright: from(process.env.PDF_PLAYWRIGHT_DIR)('playwright/package.json').version, lastArtifact: true, ...timings };
  } finally { await app.close(); }
}
async function main() {
  const runtime = path.resolve(process.argv[2]), out = path.resolve(process.argv[3]);
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'fm-compare-'));
  const plugin = require(path.join(runtime, 'main.js'));
  const data = { utc: new Date().toISOString(), node: process.version, platform: `${os.platform()} ${os.release()}`, cpu: os.cpus()[0].model,
    main: hash(await fs.readFile(path.join(runtime, 'main.js'))), bundle: hash(await fs.readFile(path.join(runtime, 'views/assets/index.js'))), search: [] };
  try {
    for (const count of [1000, 10000, 100000]) {
      const root = path.join(temp, `project-${count}`); await fixture(root, count);
      const result = await searchBench(plugin, root, count); data.search.push(result);
      console.log(count, 'cold', result.cold.ms, 'warm', result.warm.map(s => s.ms));
      if (count === 10000) data.desktop = await desktop(runtime, temp, root);
    }
    await fs.writeFile(out, JSON.stringify(data, null, 2) + '\n');
    console.log('WORKBENCH BENCH PASSED', out);
  } finally { await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 }); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
