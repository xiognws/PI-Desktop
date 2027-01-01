#!/usr/bin/env node
/**
 * Catch merge damage that only surfaces later as a type error.
 *
 * Two shapes kept reaching `main` while `pnpm typecheck` was already available:
 * a relative module specifier whose target file was never committed, and the
 * same member declared twice inside one interface or type literal after git
 * auto-merged two independent additions of it. Both are structural facts that
 * TypeScript's own parser exposes in about a second, so this can gate a push.
 *
 * This is a tripwire, not a type checker. It proves nothing about assignability,
 * inference or generics; `pnpm typecheck` stays authoritative. A specifier that
 * this check cannot resolve is only reported when TypeScript would also fail to
 * resolve it, so paths rewritten by a bundler or configured via `paths` do not
 * become false positives.
 *
 * Usage:
 *   node scripts/check-merge-integrity.mjs
 *   node scripts/check-merge-integrity.mjs --cwd <dir>
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const SKIP_DIRS = new Set([
  ".artifacts",
  ".git",
  "build",
  "coverage",
  "dist",
  // Runtime-injected sandbox resources: these .cjs files are loaded from a
  // staged provider bundle, so their specifiers resolve against the runtime
  // layout rather than this tree and are outside the TypeScript build.
  "resources",
  "node_modules",
  "out",
  "tmp",
  // Git worktrees for parallel tasks hold their own checkout and dependency
  // links; they are ignored by git and are not part of the tree being checked.
  "worktrees",
]);

const SOURCE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** Extensions a specifier may resolve to, mirroring TypeScript's own probing order. */
const RESOLVE_SUFFIXES = [...SOURCE_EXTS, ".d.ts", ".json"];

function parseArgs(argv) {
  const out = { cwd: repoRoot };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--cwd" && argv[i + 1]) {
      out.cwd = resolve(argv[i + 1]);
      i += 1;
    }
  }
  return out;
}

function collectSourceFiles(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    // Symlinked directories can escape the tree or loop; skip them outright.
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collectSourceFiles(full, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (SOURCE_EXTS.includes(extname(entry.name))) out.push(full);
  }
  return out;
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve a relative specifier to an existing file, allowing for the source
 * extension differing from the emitted one (`.js` specifier pointing at `.ts`).
 */
function resolveSpecifier(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base];

  if (extname(base) === "") {
    for (const ext of RESOLVE_SUFFIXES) candidates.push(`${base}${ext}`);
    for (const ext of SOURCE_EXTS) candidates.push(join(base, `index${ext}`));
  } else {
    const stem = base.replace(/\.[^./\\]+$/, "");
    const declared = base.slice(stem.length);
    // An ESM specifier can name the emitted extension; the source is elsewhere.
    const sourceStem = /^\.(js|jsx|mjs|cjs)$/.test(declared) ? stem : null;
    if (sourceStem) {
      for (const ext of [".ts", ".tsx", ".mts", ".cts", ".d.ts"]) candidates.push(`${sourceStem}${ext}`);
    }
    for (const ext of SOURCE_EXTS) candidates.push(`${stem}${ext}`);
  }

  return candidates.find(isFile) ?? null;
}

/**
 * Bundler fixtures under `scripts/e2e` are not modules of this tree: esbuild
 * compiles them with `resolveDir` pointing at `apps/desktop/src`, so their
 * `./components/...` specifiers name renderer files, not neighbours on disk.
 * TypeScript never type-checks them, and the fixture only resolves once the
 * bundler runs, so probing from the fixture's own directory is meaningless.
 */
function isBundlerFixture(fromFile) {
  return relative(repoRoot, fromFile).split(sep).join("/").startsWith("scripts/e2e/");
}

/** True when a specifier carries a bundler query/virtual suffix such as `?raw`. */
function isVirtualSpecifier(specifier) {
  return specifier.includes("?") || specifier.startsWith("\0");
}

function createSourceFile(file) {
  const text = readFileSync(file, "utf8");
  const kind = /\.tsx$/.test(file)
    ? ts.ScriptKind.TSX
    : /\.(jsx)$/.test(file)
      ? ts.ScriptKind.JSX
      : /\.(js|mjs|cjs)$/.test(file)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
}

function moduleSpecifiers(sourceFile) {
  const found = [];

  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      found.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      found.push(node.moduleReference.expression.text);
    } else if (ts.isCallExpression(node)) {
      const isRequire =
        ts.isIdentifier(node.expression) && node.expression.text === "require";
      // `import("x")` and `require("x")` both name a real module to load.
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const first = node.arguments[0];
      if ((isRequire || isDynamicImport) && first && ts.isStringLiteralLike(first)) {
        found.push(first.text);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return found;
}

/** Member names declared directly by one interface or type-literal node. */
function directMemberEntries(typeNode) {
  const members = typeNode.members ?? [];
  const seen = new Map();
  const duplicates = [];

  for (const member of members) {
    const name = memberName(member);
    if (!name) continue;
    const records = seen.get(name) ?? [];
    records.push({ line: sourceLine(member), signature: isBareSignature(member) });
    seen.set(name, records);
  }

  // An interface or type literal may legitimately declare one name several times
  // as an overload set: every arm is a bare signature with no body. Only a
  // repeated declaration that is not purely overload arms is merge damage.
  for (const [name, records] of seen) {
    if (records.length < 2) continue;
    if (records.every((record) => record.signature)) continue;
    for (let index = 1; index < records.length; index += 1) {
      duplicates.push({ name, firstLine: records[0].line, secondLine: records[index].line });
    }
  }

  return duplicates;
}

function memberName(member) {
  if (!member.name) return null;
  if (ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name)) return member.name.text;
  if (ts.isStringLiteralLike(member.name) || ts.isNumericLiteral(member.name)) return member.name.text;
  return null;
}

/** True for one arm of an overload set: a signature with no body. */
function isBareSignature(member) {
  return ts.isMethodSignature(member) && member.body === undefined;
}

let currentSourceFile = null;
function sourceLine(node) {
  if (!currentSourceFile) return 0;
  return currentSourceFile.getLineAndCharacterOfPosition(node.getStart(currentSourceFile)).line + 1;
}

function duplicateMemberProblems(sourceFile) {
  currentSourceFile = sourceFile;
  const problems = [];

  const visit = (node) => {
    if (ts.isInterfaceDeclaration(node) || ts.isTypeLiteralNode(node)) {
      for (const duplicate of directMemberEntries(node)) {
        problems.push({
          typeName: ts.isInterfaceDeclaration(node) ? node.name.text : "<type literal>",
          ...duplicate,
        });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  currentSourceFile = null;
  return problems;
}

const args = parseArgs(process.argv.slice(2));

let files;
try {
  if (!statSync(args.cwd).isDirectory()) throw new Error("not a directory");
  files = collectSourceFiles(args.cwd);
} catch (error) {
  console.error(`Merge integrity check: cannot scan ${args.cwd}: ${error.message}`);
  process.exit(1);
}

const importProblems = [];
const duplicateProblems = [];

for (const file of files) {
  let sourceFile;
  try {
    sourceFile = createSourceFile(file);
  } catch (error) {
    console.error(`Merge integrity check: cannot parse ${file}: ${error.message}`);
    process.exit(1);
  }

  for (const specifier of moduleSpecifiers(sourceFile)) {
    if (isBundlerFixture(file)) continue;
    if (!specifier.startsWith(".")) continue;
    if (isVirtualSpecifier(specifier)) continue;
    if (!resolveSpecifier(file, specifier)) importProblems.push({ file, specifier });
  }

  for (const problem of duplicateMemberProblems(sourceFile)) {
    duplicateProblems.push({ file, ...problem });
  }
}

const rel = (file) => relative(args.cwd, file).split(sep).join("/");
if (importProblems.length > 0 || duplicateProblems.length > 0) {
  for (const problem of importProblems) {
    console.error(
      `Merge integrity check failed: ${rel(problem.file)} refers to "${problem.specifier}", ` +
        "which does not resolve to a committed file. Commit the module or fix the specifier.",
    );
  }
  for (const problem of duplicateProblems) {
    console.error(
      `Merge integrity check failed: ${rel(problem.file)}:${problem.secondLine} declares ` +
        `"${problem.name}" again in ${problem.typeName} (first declared on line ` +
        `${problem.firstLine}). Two additions of the same member were merged; keep one.`,
    );
  }
  console.error(
    `Merge integrity check: ${importProblems.length} unresolved specifier(s) and ` +
      `${duplicateProblems.length} duplicated member(s) across ${files.length} files.`,
  );
  process.exit(1);
}

console.log(`Merge integrity check passed: ${files.length} source files scanned.`);
