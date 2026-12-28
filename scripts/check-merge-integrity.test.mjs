import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-merge-integrity.mjs", import.meta.url));

// Keep scratch trees inside the workspace data tmp directory, not the OS temp.
const scratchRoot = process.env.PI_TMP_DIR || "D:/PiWorkspace/data/tmp";
const created = [];

function makeTree(files) {
  const dir = mkdtempSync(join(scratchRoot, "merge-integrity-"));
  created.push(dir);
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

function cleanup() {
  while (created.length > 0) rmSync(created.pop(), { recursive: true, force: true });
}

function run(dir) {
  try {
    const stdout = execFileSync(process.execPath, [script, "--cwd", dir], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (error) {
    return { code: error.status ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

test("passes when every relative specifier resolves", () => {
  try {
    const dir = makeTree({
      "src/a.ts": 'import { b } from "./b";\nexport const a = b;\n',
      "src/b.ts": "export const b = 1;\n",
      "src/dir/index.ts": "export const d = 1;\n",
      "src/uses-dir.ts": 'import { d } from "./dir";\nexport const x = d;\n',
    });
    const result = run(dir);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /passed/);
  } finally {
    cleanup();
  }
});

test("fails when an imported module was never committed", () => {
  try {
    const dir = makeTree({
      "src/a.ts": 'import { missing } from "./missing";\nexport const a = missing;\n',
    });
    const result = run(dir);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /refers to "\.\/missing"/);
    assert.match(result.stderr, /1 unresolved specifier/);
  } finally {
    cleanup();
  }
});

test("fails when a specifier names a directory without an index file", () => {
  try {
    const dir = makeTree({
      "src/a.ts": 'import { x } from "./hooks";\nexport const a = x;\n',
      "src/hooks/only.ts": "export const y = 1;\n",
    });
    const result = run(dir);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /refers to "\.\/hooks"/);
  } finally {
    cleanup();
  }
});

test("resolves an ESM .js specifier against the .ts source beside it", () => {
  try {
    const dir = makeTree({
      "src/a.ts": 'export { b } from "./b.js";\n',
      "src/b.ts": "export const b = 1;\n",
    });
    assert.equal(run(dir).code, 0);
  } finally {
    cleanup();
  }
});

test("ignores bare package specifiers and bundler virtual specifiers", () => {
  try {
    const dir = makeTree({
      "src/a.ts":
        'import { useState } from "react";\nimport raw from "./data.txt?raw";\nexport const a = [useState, raw];\n',
      "src/data.txt": "hello\n",
    });
    assert.equal(run(dir).code, 0);
  } finally {
    cleanup();
  }
});

test("fails when one interface declares a member twice", () => {
  try {
    const dir = makeTree({
      "src/settings.ts": [
        "export interface AppSettings {",
        "  toolResultElision?: boolean;",
        "  theme?: string;",
        "  toolResultElision?: boolean;",
        "}",
        "",
      ].join("\n"),
    });
    const result = run(dir);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /declares "toolResultElision" again in AppSettings/);
    assert.match(result.stderr, /first declared on line 2/);
    assert.match(result.stderr, /1 duplicated member/);
  } finally {
    cleanup();
  }
});

test("fails when one type literal declares a member twice", () => {
  try {
    const dir = makeTree({
      "src/t.ts": ["export type T = {", "  a?: string;", "  a?: string;", "};", ""].join("\n"),
    });
    const result = run(dir);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /declares "a" again in <type literal>/);
  } finally {
    cleanup();
  }
});

test("allows a member to appear once per separate interface block", () => {
  try {
    const dir = makeTree({
      "src/merge.ts": [
        "export interface AppSettings {",
        "  theme?: string;",
        "}",
        "export interface AppSettings {",
        "  locale?: string;",
        "}",
        "",
      ].join("\n"),
    });
    assert.equal(run(dir).code, 0);
  } finally {
    cleanup();
  }
});

test("allows overload signatures that repeat one member name", () => {
  try {
    const dir = makeTree({
      "src/overloads.ts": [
        "export interface Parser {",
        "  parse(input: string): string;",
        "  parse(input: Uint8Array): string;",
        "}",
        "",
      ].join("\n"),
    });
    assert.equal(run(dir).code, 0);
  } finally {
    cleanup();
  }
});

test("ignores duplicate-looking text inside comments and strings", () => {
  try {
    const dir = makeTree({
      "src/noise.ts": [
        "export interface T {",
        "  // a?: string;",
        '  label: "a?: string; a?: string;";',
        "}",
        "",
      ].join("\n"),
    });
    assert.equal(run(dir).code, 0);
  } finally {
    cleanup();
  }
});
