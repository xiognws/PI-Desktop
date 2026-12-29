// Independent recomputation. Refuse to compare different workloads or results.
const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const dir = process.argv[2] || path.resolve(__dirname, '../../docs/performance/workbench');
const [before, after] = ['before', 'after'].map(key => JSON.parse(readFileSync(path.join(dir, key + '.json'), 'utf8')));
for (const name of ['node', 'platform', 'cpu']) assert.equal(before[name], after[name], name);
for (const name of ['electron', 'playwright', 'lastArtifact']) assert.equal(before.desktop[name], after.desktop[name], name);
const stats = values => {
  assert(values.every(x => Number.isFinite(x) && x > 0));
  const ascending = values.slice().sort((a,b) => a - b);
  return { n: ascending.length, median: ascending[Math.floor(ascending.length / 2)], p95: ascending[Math.ceil(ascending.length * .95) - 1] };
};
const rows = [];
function add(name, a, b) {
  assert(a.length && a.length === b.length);
  const x = stats(a), y = stats(b);
  rows.push({ name, before: x, after: y, factor: x.median / y.median, reductionPercent: 100 * (1 - y.median / x.median) });
}
let verified = 0;
assert.equal(before.search.length, after.search.length);
before.search.forEach((x, i) => {
  const y = after.search[i];
  assert.equal(x.count, y.count); assert.equal(x.watcher, y.watcher);
  for (const name of ['cold', 'warm', 'broad']) {
    const a = [x[name]].flat(), b = [y[name]].flat();
    for (let j = 0; j < a.length; j++) {
      for (const field of ['count', 'query', 'sha256']) assert.equal(a[j][field], b[j][field], `${x.count} ${name} ${j}: ${field}`);
      verified++;
    }
    for (const k of ['first', 'ms']) add(`${x.count}/${name}/${k}`, a.map(v => v[k]), b.map(v => v[k]));
  }
});
for (const metric of ['dom', 'frame']) {
  for (const key of ['expand', 'search']) {
    const values = input => input.desktop[key].slice(1).map(it => it[metric]);
    add(`ui/${key}/${metric}`, values(before), values(after));
  }
  for (const layout of ['list','tree']) {
    const values = input => input.desktop.layouts.slice(1).map(it => it[layout][metric]);
    add(`ui/${layout}/${metric}`, values(before), values(after));
  }
}
for (const key of ['mountedList', 'mountedTree']) {
  const values = input => input.desktop.layouts.slice(1).map(it => it[key]);
  add(`ui/${key}`, values(before), values(after));
}
console.log(JSON.stringify({ verified, rows }, null, 2));
