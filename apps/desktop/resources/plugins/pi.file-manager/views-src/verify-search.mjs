// Run with node verify-search.mjs. All fixtures live in a disposable scratch root.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import native from 'node:fs';

const require = createRequire(import.meta.url);
const scratch = await fs.mkdtemp(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), 'fm-search-'));
const a = path.join(scratch, 'a'), b = path.join(scratch, 'b');
const workspace = { path: a, projectId: 'p', roots: [{ path: a, primary: true }, { path: b }] };
let active = { path: a, projectPath: a, sessionId: 's1' };
globalThis.pi = {
  workspace: { get: async () => workspace }, session: { getActiveDirectory: async () => active },
  plugin: { getSettings: async () => ({}), setSettings: async () => {}, getDataPath: async () => scratch },
};
const plugin = require('../main.js');
const invoke = plugin.onPanelInvoke;
async function call(channel, params = {}) {
  const result = await invoke('fm.' + channel, params);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}
const { readdir, readFile } = fs, { watch } = native, now = Date.now;
let reads = 0, rules = 0, event, handle, blocked;
fs.readdir = async (dir, options) => {
  reads++;
  if (dir === blocked) throw Object.assign(new Error('blocked'), { code: 'EACCES' });
  return readdir(dir, options);
};
fs.readFile = async (...args) => {
  assert.match(path.basename(args[0]), /^\.(gitignore|ignore)$/);
  rules++;
  return readFile(...args);
};
// Deliver events explicitly, including before the UI debounce and without a filename.
native.watch = (_, options, callback) => {
  assert.equal(options.recursive, true);
  event = callback;
  handle = new EventEmitter();
  handle.close = () => { handle.closed = true; };
  return handle;
};
const project = { expectedRoot: a };
async function search(query, context = project, limit = 200) {
  const hits = [];
  let cursor, scanned = 0;
  do {
    const page = await call('search', { ...context, query, limit, cursor });
    assert.ok(page.scanned >= scanned && page.matches.length <= Math.min(limit, 200));
    assert.equal(page.done, page.nextCursor === null);
    scanned = page.scanned;
    hits.push(...page.matches.map(hit => hit.path));
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(new Set(hits).size, hits.length);
  return hits;
}
async function put(file, text = '') {
  const target = path.join(a, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, text);
}
try {
  await plugin.onLoad();
  await fs.mkdir(b);
  await fs.writeFile(path.join(b, 'other.txt'), '');
  await put('.gitignore', '*.tmp\nexcluded/\n');
  await put('tree/.ignore', '!keep.tmp\n');
  for (const file of ['tree/deep/keep.tmp', 'tree/deep/skip.tmp', 'excluded/hidden.txt', '.ssh/key.txt',
    '.git/hidden.txt', 'tree/secret.pem', 'node_modules/pkg/mod.txt', 'tree/visible.txt']) await put(file);
  await fs.symlink(b, path.join(a, 'outside'), 'junction');
  for (let n = 0; n < 211; n++) await put(`item-${n}.txt`);
  assert.deepEqual(await search('  '), []);
  assert.equal(reads, 0);
  const baseline = await search('.txt', {}, 3);
  assert.equal(baseline.length, 213);
  reads = rules = 0;
  assert.ok((await call('watch', project)).available);
  assert.deepEqual(await search('.TXT', project, 3), baseline);
  assert.equal(rules, 2, 'ancestor rules should be read once');
  const coldReads = reads;
  assert.deepEqual(await search('.txt', project, 3), baseline);
  assert.deepEqual(await search('TREE/DEEP'), ['tree/deep', 'tree/deep/keep.tmp']);
  assert.deepEqual(await search('other'), []);
  assert.deepEqual(await search('.pem'), []);
  assert.equal(reads, coldReads);
  assert.equal(rules, 2);
  const first = await call('search', { ...project, query: 'item', limit: 1000 });
  assert.equal(first.matches.length, 200);
  const cursor = first.nextCursor;
  assert.equal((await invoke('fm.search', { query: 'other', cursor })).code, 'WORKSPACE_CHANGED');
  await put('node_modules/pkg/new.txt');
  event('rename', 'node_modules/pkg/new.txt');
  assert.equal((await invoke('fm.search', { query: 'item', cursor })).code, 'WORKSPACE_CHANGED');
  assert.deepEqual(await search('new.txt'), ['node_modules/pkg/new.txt']);
  await fs.rm(path.join(a, 'node_modules/pkg/new.txt'));
  event('rename', null);
  assert.deepEqual(await search('new.txt'), []);
  await put('tree/.ignore', 'visible.txt\n');
  event('change', 'tree/.ignore');
  assert.deepEqual(await search('visible'), []);
  assert.deepEqual(await search('.tmp'), []);
  await call('write', { ...project, path: 'tree/.ignore', text: '' });
  assert.deepEqual(await search('visible'), ['tree/visible.txt']);
  await call('create', { ...project, name: 'local.txt' });
  assert.deepEqual(await search('local'), ['local.txt']);
  await call('rename', { ...project, path: 'local.txt', newName: 'local2.txt' });
  assert.deepEqual(await search('local'), ['local2.txt']);
  await call('move', { ...project, from: 'local2.txt', toDir: 'tree' });
  assert.deepEqual(await search('local'), ['tree/local2.txt']);
  await call('delete', { ...project, path: 'tree/local2.txt' });
  assert.deepEqual(await search('local'), []);
  blocked = path.join(a, 'tree');
  event('change', null);
  assert.deepEqual(await search('visible'), []);
  blocked = null;
  assert.deepEqual(await search('visible'), ['tree/visible.txt'], 'failed scans may not publish');
  Date.now = () => now() + 60000;
  await put('expired.txt');
  assert.deepEqual(await search('expired'), ['expired.txt']);
  Date.now = now;
  const session = () => ({ ...project, sessionDirectory: active });
  await call('watch', session());
  await search('item', session());
  const page = await call('search', { ...session(), query: 'item', limit: 1 });
  active = { ...active, sessionId: 's2' };
  assert.equal((await invoke('fm.search', { ...session(), query: 'item', cursor: page.nextCursor })).code, 'WORKSPACE_CHANGED');
  await put('session.txt');
  assert.deepEqual(await search('session', session()), ['session.txt']);
  await call('prefs.set', { partial: { projectRoots: { 'p:p': b } } });
  assert.equal((await invoke('fm.search', { ...project, query: 'item' })).code, 'WORKSPACE_CHANGED');
  const second = { expectedRoot: b };
  await call('watch', second);
  assert.deepEqual(await search('.txt', second), ['other.txt']);
  await fs.writeFile(path.join(b, 'added.txt'), '');
  event('rename', 'added.txt');
  assert.deepEqual(await search('added', second), ['added.txt']);
  await fs.mkdir(path.join(b, 'leaf'));
  event('rename', 'leaf');
  assert.deepEqual(await search('leaf', second), ['leaf']);
  const beforeLeaf = reads;
  await fs.writeFile(path.join(b, 'leaf/child.txt'), '');
  event('change', 'leaf/child.txt');
  assert.deepEqual(await search('child', second), ['leaf/child.txt']);
  assert.equal(reads - beforeLeaf, 1, 'only the affected leaf was re-read');
  await plugin.onUnload();
  assert.ok(handle.closed);
  await plugin.onLoad();
  await call('watch', second);
  const beforeReload = reads;
  await search('child', second);
  assert.ok(reads > beforeReload);
  handle.emit('error', new Error('watch stopped'));
  assert.ok(handle.closed);
  assert.equal((await call('watch', second)).available, false);
  await search('other', second);
  await fs.rm(path.join(b, 'other.txt'));
  assert.deepEqual(await search('other', second), []);
  console.log(`search checks passed: ${baseline.length} hits, ${coldReads} cold directory reads, zero hot reads`);
} finally {
  Date.now = now;
  await plugin.onUnload();
  Object.assign(fs, { readdir, readFile });
  native.watch = watch;
  delete globalThis.pi;
  await fs.rm(scratch, { recursive: true, force: true });
}
