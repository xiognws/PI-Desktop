import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "pi-file-tree-"));
const output = join(temp, "tree.cjs");
try {
  await build({ stdin: { contents: `
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Tree } from ${JSON.stringify(join(here, "src/components/Tree.tsx"))};
import { makeT } from ${JSON.stringify(join(here, "src/i18n.ts"))};
export function render(directories, expanded = [], props = {}) {
 return renderToStaticMarkup(React.createElement(Tree, { directories: new Map(directories), expanded: new Set(expanded),
 selected: null, showIgnored: false, t: makeT("en"), onToggle() {}, onOpen() {}, onRefreshDir() {}, onContextMenu() {}, ...props }));
}`, resolveDir: here }, platform: "node", bundle: true, format: "cjs", jsx: "automatic", outfile: output });
  const { render } = createRequire(import.meta.url)(output);
  const failed = render([["", { error: "Host disconnected — refresh to retry" }]]);
  assert.match(failed, /Host disconnected/);
  assert.match(failed, /Retry/);
  assert.match(failed, /aria-busy="false"/);
  assert.doesNotMatch(failed, /Loading/);
  const nested = render([["", { entries: [{ name: "docs", path: "docs", isDirectory: true }] }],
    ["docs", { error: "Remote directory is unavailable" }]], ["docs"]);
  assert.match(nested, /Remote directory is unavailable/);
  assert.match(render([["", { loading: true }]]), /aria-busy="true"/);
  assert.match(render([["", { entries: [] }]]), /This folder is empty/);
  console.log("TREE VERIFY PASSED: root/nested failures are visible and retryable, loading and empty remain distinct");
  const dirs = [["", { entries: [{ name: 'src', path: 'src', isDirectory: true }] }],
    ['src', { entries: [{ name: 'docs', path: 'src/docs', isDirectory: true }] }],
    ['src/docs', { entries: [{ name: 'A+[1].txt', path: 'src/docs/A+[1].txt' },
      { name: 'hidden+[1]', path: 'src/docs/hidden+[1]', ignored: true }] }]];
  const expanded = ['src', 'src/docs'];
  const hit = render(dirs, expanded, { filter: '  a+[1] ' });
  assert.match(hit, /data-path="src".*data-path="src\/docs".*<mark[^>]*>A\+\[1\]<\/mark>/);
  assert.doesNotMatch(render(dirs, expanded, { filter: '+[1]' }), /docs\/hidden/);
  const miss = render(dirs, ['src'], { filter: 'txt', onSearchProject() {}, locale: 'zh-CN' });
  assert.match(miss, /搜索整个项目/);
  assert.doesNotMatch(miss, /data-path=/);
  const inlineEdit = { kind: 'rename', label: 'Rename', initialValue: 'A+[1].txt', parent: 'src/docs' };
  const renamed = render(dirs, expanded, { inlineEdit, filter: 'miss' });
  assert.match(renamed, /data-inline-edit="rename".*<input/);
  assert.equal((renamed.match(/role="treeitem"/g) ?? []).length, 2);
  assert.match(render(dirs, expanded, { inlineEdit: { ...inlineEdit, kind: 'newFolder' } }),
    /data-path="src\/docs".*data-inline-edit="newFolder".*data-path="src\/docs\/A/);
  assert.doesNotMatch(render(dirs, expanded, { inlineEdit, remoteReadOnly: true, onOpenMany() {} }), /aria-multiselectable|data-inline-edit/);
  console.log('TREE VERIFY PASSED: nested literal filter, ignored/collapsed rows, search fallback, inline edits and remote guard');
  if (process.env.TREE_CHROME) await browserChecks(process.env.TREE_CHROME);
} finally { rmSync(temp, { recursive: true, force: true, maxRetries: 3 }); }

// Optional isolated DOM journey: TREE_CHROME=/path/to/chrome node verify-tree.mjs
async function browserChecks(chrome) {
  const html = join(temp, 'tree.html');
  await build({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { flushSync } from 'react-dom';
    import { Tree } from './src/components/Tree';
    import { makeT } from './src/i18n';
    (${journey.toString()})(React, createRoot, flushSync, Tree, makeT).catch(e => document.body.textContent = e.stack);
  `, resolveDir: here }, platform: 'browser', bundle: true, jsx: 'automatic', outfile: join(temp, 'tree.js') });
  writeFileSync(html, `<style>[role=tree]{height:180px;overflow:auto}ul{margin:0;padding:0}ul>*{height:27px;display:block;width:100%;box-sizing:border-box}</style><div id="app"></div><script src="tree.js"></script>`);
  const result = execFileSync(chrome, ['--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run',
    '--user-data-dir=' + join(temp, 'profile'), '--virtual-time-budget=3000', '--dump-dom', pathToFileURL(html).href],
    { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] });
  assert.ok(result.includes('TREE DOM PASSED'), result.slice(-800));
  console.log('TREE DOM PASSED');
}

async function journey(React, createRoot, flushSync, Tree, makeT) {
  const root = createRoot(document.getElementById('app'));
  const file = path => ({ name: path.split('/').pop(), path });
  const dir = { ...file('src'), isDirectory: true };
  const files = [dir, file('last')];
  const nested = [{ ...file('src/link'), isSymlink: true }, file('src/a.txt'), file('src/b.txt')];
  const dirs = entries => new Map([['', { entries }], ['src', { entries: nested }]]);
  let result;
  const props = { directories: dirs(files), expanded: new Set(['src']), t: makeT('en'), selected: null,
    onPreview: () => result = 'preview', onOpen: () => result = 'open', onRename: e => result = e.name,
    onOpenMany: entries => result = entries.map(e => e.path).join(','), onCopyPaths: entries => result = entries.length };
  const draw = patch => flushSync(() => root.render(React.createElement(Tree, Object.assign(props, patch))));
  const get = selector => document.querySelector(selector);
  const row = path => get('[data-path="' + path + '"]');
  const check = (ok, label) => { if (!ok) throw Error(label); };
  const key = (key, isComposing = false) => flushSync(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, isComposing, bubbles: true })));
  const click = (node, init = {}, type = 'click') => flushSync(() => node.dispatchEvent(new MouseEvent(type, { bubbles: true, ...init })));
  const wait = () => new Promise(resolve => setTimeout(resolve, 100));
  draw({});
  row('src').focus(); key('ArrowRight');
  check(document.activeElement === row('src/a.txt'), 'skip symlink');
  key('ArrowLeft'); check(document.activeElement === row('src'), 'parent');
  key('ArrowDown'); key('Enter'); check(result === 'open', 'enter');
  click(row('src/a.txt')); check(result === 'preview', 'preview');
  click(row('src/a.txt'), {}, 'dblclick'); check(result === 'open', 'double click');
  key('F2'); check(result === 'a.txt', 'F2');
  click(row('src/a.txt'), { metaKey: true }); click(row('last'), { shiftKey: true });
  click(get('[role=toolbar] button')); check(result === 3, 'copy');
  click(get('[role=toolbar] button:nth-of-type(2)')); check(result === 'src/a.txt,src/b.txt,last', 'open many');
  key('Escape'); check(!get('[role=toolbar]'), 'escape');
  click(row('src/a.txt'), { ctrlKey: true }); click(row('last'), { ctrlKey: true });
  click(get('[role=toolbar] button')); check(result === 2, 'ctrl toggle'); key('Escape');
  draw({ onPreview: undefined }); click(row('last')); check(result === 'open', 'fallback open');
  draw({ directories: new Map([['', { entries: files }], ['src', { entries: nested.slice(2) }]]) });
  check(document.activeElement === row('src/b.txt'), 'deletion focus');
  const many = Array.from({ length: 500 }, (_, i) => file(i + '.txt'));
  draw({ directories: dirs(many), selected: '350.txt' });
  await wait();
  const tree = get('[role=tree]');
  check(row('350.txt') && !row('0.txt'), 'virtual reveal');
  const y = tree.scrollTop;
  draw({ filter: '42.txt' }); draw({ filter: '' }); await wait();
  check(tree.scrollTop === y, 'restore filter');
  draw({ directories: dirs([dir, ...many]) }); await wait();
  check(tree.scrollTop === y + 4 * 27, 'refresh anchor');
  draw({ expanded: new Set() }); await wait();
  check(tree.scrollTop === y + 27, 'collapse anchor');
  draw({ inlineEdit: { kind: 'rename', parent: '', initialValue: '490.txt', label: 'Rename',
    onSubmit: value => result = value, onCancel: () => result = 'cancel' } }); await wait();
  check(document.activeElement === get('input') && get('input').selectionEnd === 3, 'virtual rename');
  key('Enter', true); check(result !== '490.txt', 'IME'); key('Enter'); check(result === '490.txt', 'submit');
  key('Escape'); check(result === 'cancel', 'cancel');
  draw({ inlineEdit: undefined, selected: '0.txt', moves: { enabled: true, dragged: file('elsewhere/a.txt'), accepts: (_, target) => !target || target.isDirectory, drop: (_, target) => result = target } });
  await wait();
  const drag = (node, type, clientY) => flushSync(() => node.dispatchEvent(new DragEvent(type, { bubbles: true, dataTransfer: new DataTransfer(), clientY })));
  drag(row('src'), 'dragover', 90); await wait(); check(get('[data-drop-target]') === row('src'), 'folder drop');
  drag(row('0.txt'), 'dragover', 182); await wait(); check(get('[data-drop-blocked]') === row('0.txt'), 'blocked drop');
  await wait(); check(tree.scrollTop > 0, 'edge scroll');
  drag(get('[data-root-drop]'), 'drop', 90); check(result === null, 'root drop');
  draw({ directories: new Map([['', { entries: files }], ['src', { entries: [] }]]), expanded: new Set(['src']),
    selected: null, onComposerFileDrag: entry => { result = entry.name; return true; },
    moves: { ...props.moves, lookup: path => path === 'src' ? dir : undefined, start: () => false } });
  drag(get('[data-note-path="src"]'), 'drop', 90); check(result === dir, 'empty folder drop');
  drag(row('last'), 'dragstart', 90); check(result === 'last', 'composer drag');
  document.body.textContent = 'TREE DOM PASSED';
}
