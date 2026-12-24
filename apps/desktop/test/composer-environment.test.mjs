/*
 * The composer's environment row: what it counts, and what its two menu items
 * are allowed to do.
 *
 * The row shows a project, a branch and a pair of line totals. Each of those had
 * a way to be quietly wrong: totals that include files this branch never edited,
 * a project name that looks clickable and is not, a branch that cannot be
 * switched, and a host that would move HEAD while the user's edits are still
 * uncommitted. These tests pin one seam each.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers", "ts-import-hooks.mjs")));

const repo = join(here, "..", "..", "..");
const app = join(here, "..");
const read = (relative) => readFile(join(repo, relative), "utf8");
const readApp = (relative) => readFile(join(app, relative), "utf8");
const LOCALES = ["en", "zh-CN"];

const { totalsOfDiff } = await import(
  pathToFileURL(join(app, "src", "lib", "git-line-totals.ts")).href
);

test("the row counts edits to tracked files, not files this branch never had", () => {
  const diff = {
    repo: true,
    clean: false,
    files: [
      { path: "src/a.ts", status: "modified", additions: 12, deletions: 3, hunks: [] },
      { path: "docs/new.md", status: "untracked", additions: 900, deletions: 0, hunks: [] },
      { path: "src/b.ts", status: "deleted", additions: 0, deletions: 7, hunks: [] },
    ],
  };
  assert.deepEqual(totalsOfDiff(diff), { additions: 12, deletions: 10, files: 2 });
});

test("a checkout with nothing but new files reads as no change", () => {
  const diff = {
    repo: true,
    clean: false,
    files: [{ path: "notes.md", status: "untracked", additions: 40, deletions: 0, hunks: [] }],
  };
  assert.equal(totalsOfDiff(diff), null);
});

test("a clean checkout and a non-repository have no totals at all", () => {
  assert.equal(totalsOfDiff({ repo: true, clean: true, files: [] }), null);
  assert.equal(totalsOfDiff({ repo: false, clean: true, files: [] }), null);
});

test("the project name and the branch in the row are both real controls", async () => {
  const bar = await readApp("src/features/chat/composer/ComposerEnvironmentBar.tsx");
  // The project item is the shared switcher, in its row variant.
  assert.match(bar, /<ProjectSwitcherMenu name=\{projectLabel\} path=\{projectPath\} variant="bar" \/>/);
  // The branch is a menu, and only where the host can act on it.
  assert.match(bar, /<ComposerBranchMenu sessionId=\{activeSessionId\} branch=\{branch\} onSwitched=\{afterBranchSwitch\} \/>/);
  assert.match(bar, /remote \|\| !activeSessionId \?/);
  // A switch changes both halves of the row, so both are re-read.
  assert.match(bar, /void refreshProject\(projectPath\)\.then\(\(\) => refreshStats\(\)\)/);
});

test("both triggers are buttons that announce a menu", async () => {
  const menu = await readApp("src/features/chat/composer/ComposerBranchMenu.tsx");
  assert.match(menu, /data-testid="composer-branch-switcher"/);
  assert.match(menu, /aria-haspopup="menu"/);
  assert.match(menu, /api\.gitBranches\(sessionId\)/);
  assert.match(menu, /api\.gitCheckout\(\{ sessionId, branch: target \}\)/);
  // A refusal is stated where the click happened, not only as a toast.
  assert.match(menu, /role="alert"/);
  assert.match(menu, /composer-branch-refusal/);
  const switcher = await readApp("src/components/ProjectSwitcherMenu.tsx");
  assert.match(switcher, /data-testid=\{variant === "bar" \? "composer-project-switcher" : "home-project-switcher"\}/);
  assert.match(switcher, /aria-haspopup="menu"/);
});

test("the host refuses a switch it was not asked to make safely", async () => {
  const host = await read("crates/host-core/src/rpc/git_branch_rpc.rs");
  // Only a branch that was just listed can be switched to.
  assert.match(host, /if !names\.iter\(\)\.any\(\|name\| name == requested\)/);
  // Uncommitted tracked work blocks the move; untracked files do not.
  assert.match(host, /tracked_blockers/);
  assert.match(host, /\*index != '\?'/);
  assert.match(host, /commit or discard them first/);
  // Nothing that rewrites history, and no shell.
  for (const forbidden of ["push", "reset", "rebase", "force"]) {
    assert.doesNotMatch(host, new RegExp(`"${forbidden}"`), `branch rpc must not run ${forbidden}`);
  }
  // Main stays a thin orchestrator: the methods are forwarded, not re-decided.
  const mainIpc = await readApp("electron/main/ipc/git-ipc.ts");
  assert.match(mainIpc, /forward\(IPC\.invoke\.gitBranches, "git\.branches"\)/);
  assert.match(mainIpc, /forward\(IPC\.invoke\.gitCheckout, "git\.checkout"\)/);
  // The commit channels had no handler at all until this file registered them.
  assert.match(mainIpc, /forward\(IPC\.invoke\.gitStatus, "git\.status"\)/);
  assert.match(mainIpc, /forward\(IPC\.invoke\.gitCommit, "git\.commit"\)/);
  const register = await readApp("electron/main/ipc/register.ts");
  assert.match(register, /registerGitIpc\(\{ registrar, getHost \}\)/);
});

test("both new channels are contract, api and remote-guarded", async () => {
  const protocol = await read("packages/shared/src/protocol.ts");
  assert.match(protocol, /gitBranches: "pi-desktop\/git\/branches"/);
  assert.match(protocol, /gitCheckout: "pi-desktop\/git\/checkout"/);
  const api = await readApp("src/lib/api.ts");
  assert.match(api, /invoke<GitBranchList>\(IPC\.invoke\.gitBranches/);
  assert.match(api, /invoke<GitCheckoutResult>\(IPC\.invoke\.gitCheckout/);
  const safety = await readApp("src/lib/remote-ipc-safety.ts");
  assert.match(safety, /IPC\.invoke\.gitBranches, IPC\.invoke\.gitCheckout/);
});

test("every catalog can say all of it", async () => {
  for (const locale of LOCALES) {
    const catalog = await read(`packages/i18n/src/locales/${locale}/index.ts`);
    for (const key of [
      "branchMenuTitle",
      "branchesLoading",
      "branchesEmpty",
      "branchesTruncated",
      "branchesFailed",
      "branchSwitched",
      "branchSwitchRefused",
      "branchRefusedFallback",
      "notRepo",
    ]) {
      assert.match(catalog, new RegExp(`${key}:\\s*"`), `${locale} is missing ${key}`);
    }
  }
});

test("the row keeps the hint on the left and the location and git info on the right", async () => {
  const bar = await readApp("src/features/chat/composer/ComposerEnvironmentBar.tsx");
  // One switch decides the hint's presence, so the row keeps one height in
  // both states and the transcript above never moves.
  assert.match(bar, /const hintsEnabled = useAppStore\(\(s\) => waitingHintsEnabled\(s\.settings\)\)/);
  assert.match(
    bar,
    /\{hintsEnabled \? \(\s*<div className="composer-environment-group composer-environment-hints">\s*<WaitingHints \/>/,
  );
  // The location, branch and totals sit in one right-aligned group.
  assert.match(
    bar,
    /<div className="composer-environment-group composer-environment-right">\s*\{location\}/,
  );
  assert.doesNotMatch(bar, /composer-environment-location/);
  // The hint row above the input is gone: Composer no longer mounts it.
  const composer = await readApp("src/components/Composer.tsx");
  assert.doesNotMatch(composer, /WaitingHints/);
});

test("the row's first frame puts the hint left and the location on the right end", async (t) => {
  const { createElement } = await import("react");
  const { slotSsr } = await import("./helpers/slot-ssr.mjs");
  const ssr = await slotSsr(t);
  const { ComposerEnvironmentBar } = await ssr.load(
    "/src/features/chat/composer/ComposerEnvironmentBar.tsx",
  );
  // Server rendering reads the store's initial state, where the switch is on
  // (absent means on), so the default frame is the one to read.
  const html = ssr.render(createElement(ComposerEnvironmentBar));
  const hintIndex = html.indexOf("composer-waiting-hint");
  const rightIndex = html.indexOf("composer-environment-right");
  assert.ok(hintIndex >= 0, html);
  assert.ok(rightIndex > hintIndex, html);
  assert.match(html, /composer-environment-right[^>]*>.*>Local</);
  // The hint takes the slack on the left; the right group hugs the right edge.
  const css = await readApp("src/styles/composer.css");
  assert.match(css, /\.composer-environment-hints\s*\{[^}]*flex:\s*1 1 auto/);
  assert.match(css, /\.composer-environment-right\s*\{[^}]*justify-content:\s*flex-end/);
  assert.match(css, /\.composer-environment-right\s*\{[^}]*margin-left:\s*auto/);
});
