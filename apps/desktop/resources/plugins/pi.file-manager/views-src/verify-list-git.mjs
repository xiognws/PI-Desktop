// Hold the first Git probe's close event. A directory must be usable before
// release, but its eventual badges must be identical to those from legacy list.
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const tmp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'fm-badges-'));
const root = path.join(tmp, 'workspace');
const plugin = require('../main.js');
const spawn = cp.spawn;
let release, timer;
try {
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  cp.execFileSync('git', ['init', '--template=', '-q'], { cwd: root });
  for (let n = 0; n < 530; n += 10) await Promise.all(Array.from({ length: 10 }, (_, i) =>
    fs.writeFile(path.join(root, `item-${n + i}.ts`), 'export {};')));
  await fs.writeFile(path.join(root, 'src/inside.ts'), 'export {};');
  await fs.writeFile(path.join(root, '.netrc'), '');
  globalThis.pi = { workspace: { get: async () => ({ path: root, name: 'workspace' }) },
    plugin: { getSettings: async () => ({}), getDataPath: async () => tmp } };
  await plugin.onLoad();
  const gate = new Promise(resolve => { release = resolve; });
  let held = false;
  cp.spawn = (...args) => {
    const child = spawn(...args);
    if (child.pid && args[1].includes('--show-prefix') && !held) {
      held = true;
      const emit = child.emit.bind(child);
      child.emit = (event, ...rest) => {
        if (event !== 'close') return emit(event, ...rest);
        void gate.then(() => emit(event, ...rest)); return true;
      };
    }
    return child;
  };
  const call = (channel, payload = {}) => plugin.onPanelInvoke(channel, { expectedRoot: root, ...payload });
  const rows = [];
  let cursor, ticket;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('List waited for held Git probe')), 4000); });
  do {
    const result = await Promise.race([call('fm.list', { paged: true, path: '', deferGit: true, cursor }), timeout]);
    assert.equal(result.ok, true); rows.push(...result.entries);
    cursor = result.nextCursor; ticket ??= result.gitTicket;
  } while (cursor);
  clearTimeout(timer); assert.ok(ticket); assert.ok(held);
  assert.equal(rows.length, 531); assert(rows.every(row => !row.git && row.name !== '.netrc'));
  assert.equal((await call('fm.listGit', { path: 'src', ticket })).ok, false);
  assert.equal((await call('fm.listGit', { expectedRoot: tmp, ticket })).ok, false);
  assert.equal((await call('fm.listGit', { path: '', ticket: 'unknown' })).ok, false);
  release();
  const reply = await call('fm.listGit', { path: '', ticket });
  assert.ok(reply.ok); assert.ok(reply.git.available);
  const badges = new Map(reply.badges);
  const legacy = await call('fm.list', { path: '' });
  assert.deepEqual(reply.git, legacy.git);
  assert.deepEqual(rows.map(e => ({ ...e, git: badges.get(e.path) ?? null })), legacy.entries);
  assert.equal(badges.get('src')?.changed, 1);
  assert.equal(badges.get('item-529.ts')?.status, 'added');
  assert.equal(badges.has('.netrc'), false);
  assert.equal((await call('fm.listGit', { path: '', ticket })).ok, false);
  console.log('DEFERRED GIT PASSED: 531 rows across 2 pages before probe release; scoped, single-use badges match legacy, no denied paths.');
} finally {
  clearTimeout(timer); release?.(); cp.spawn = spawn;
  await plugin.onUnload(); await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 });
}
