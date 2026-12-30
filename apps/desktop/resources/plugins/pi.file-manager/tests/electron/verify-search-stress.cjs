// Integration check for a real filesystem watcher. No user files, sleeps or UI timing.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const native = require('node:fs');

async function check() {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'fm-stress-'));
  const plugin = require(path.resolve(process.argv[2], 'main.js'));
  const sub = Array(24).fill('d').join('/');
  const dir = path.join(root, sub);
  const realWatch = native.watch;
  let handle;
  native.watch = (...args) => { handle = realWatch(...args); return handle; };
  global.pi = { workspace: { get: async () => ({ path: root, name: 'stress' }) },
    plugin: { getSettings: async () => ({}), getDataPath: async () => null } };
  const call = (key, input) => plugin.onPanelInvoke(`fm.${key}`, { expectedRoot: root, ...input });
  async function scan(query) {
    const result = [];
    let cursor = null;
    do {
      const page = await call('search', { query, cursor, limit: 37 });
      assert.ok(page.ok, JSON.stringify(page));
      result.push(...page.matches.map(m => m.path)); cursor = page.nextCursor;
    } while (cursor);
    return result.sort();
  }
  async function burst(action) {
    const signal = AbortSignal.timeout(5000);
    const event = once(handle, 'change', { signal });
    await Promise.all([action(), event]);
    await call('watch', { since: 0 });
  }
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(root, '.gitignore'), '*.ignored\n');
    await fs.writeFile(path.join(dir, 'case.ignored'), 'ignored');
    await plugin.onLoad();
    assert.ok((await call('watch', { since: 0 })).available, 'Native watcher unavailable');
    assert.deepEqual(await scan('case'), []);
    const names = Array.from({ length: 320 }, (_, i) => `case-${String(i).padStart(3, '0')}.txt`);
    const expected = names => names.map(name => `${sub}/${name}`).sort();
    await burst(() => Promise.all(names.map(name => fs.writeFile(path.join(dir, name), 'text'))));
    assert.deepEqual(await scan('case'), expected(names));
    await burst(() => Promise.all(names.map((name, i) => i % 2 ? fs.unlink(path.join(dir, name)) :
      fs.rename(path.join(dir, name), path.join(dir, `moved-${name}`)))));
    const remaining = names.filter((_, i) => !(i % 2)).map(name => `moved-${name}`);
    assert.deepEqual(await scan('case'), expected(remaining));
    await burst(() => fs.writeFile(path.join(dir, '.ignore'), 'moved-case-0*\n'));
    const allowed = remaining.filter(s => !s.startsWith('moved-case-0'));
    for (let n = 0; n < 20; n++) assert.deepEqual(await scan('case'), expected(allowed));
    console.log(JSON.stringify({ depth: 24, watcher: true, created: names.length, renamed: 160, removed: 160,
      afterIgnore: allowed.length, consecutiveFullMatches: 20, pageSize: 37 }));
  } finally {
    await plugin.onUnload(); native.watch = realWatch;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
check().catch(e => { console.error(e); process.exitCode = 1; });
