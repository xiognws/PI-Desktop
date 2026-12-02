/**
 * G11 last slice — the run panel (ADR 0433).
 *
 * A run is over by the time anyone opens settings, so the panel is a record, not a
 * live view. These checks hold the chain: the channel exists, the shell can only read,
 * the panel distinguishes "no runs" from "could not read runs", and every locale can
 * label the states it renders.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [protocol, ipc, api, section, page, shared, hostRuns] = await Promise.all([
  read("../../../packages/shared/src/protocol.ts"),
  read("../electron/main/ipc/workflows-ipc.ts"),
  read("../src/lib/api.ts"),
  read("../src/features/settings/workflow-runs/WorkflowRunsSection.tsx"),
  read("../src/features/settings/pages/AgentBehaviorSettings.tsx"),
  read("../../../packages/shared/src/workflow-runs.ts"),
  read("../../../crates/host-core/src/workflows/runs.rs"),
]);

const LOCALES = ["en", "zh-CN", "zh-TW", "de", "es", "fr", "ko", "pt-BR", "tr"];
const KEYS = [
  "workflowRuns",
  "workflowRunsCaption",
  "workflowRunsLoading",
  "workflowRunsEmpty",
  "workflowRunsFailed",
  "workflowRunsSteps",
  "workflowRunsFailedAt",
  "workflowRunsUnreadable",
  "workflowRunsUnreadableBadge",
  "workflowRunsFailedBadge",
  "workflowRunsDoneBadge",
  "workflowRunsOpenBadge",
  "workflowRunsNote",
];

test("the shell has one read-only channel for runs", () => {
  assert.match(protocol, /workflowsRunsList: "pi-desktop\/workflows\/runs"/);
  assert.match(ipc, /host\.call\("workflows\.runs\.list", \{\}\)/);
  // Nothing in the shell writes a run: the turn that executed it does.
  assert.doesNotMatch(ipc, /run\.begin|run\.step|runs\.get/);
});

test("the renderer reads runs through the typed API", () => {
  assert.match(api, /listWorkflowRuns: \(\) =>/);
  assert.match(api, /invoke<\{ runs: WorkflowRunRow\[\] \}>\(IPC\.invoke\.workflowsRunsList\)/);
});

test("the panel separates no runs from unreadable runs", () => {
  assert.match(section, /settings\.workflowRunsFailed/);
  assert.match(section, /role="alert"/);
  assert.match(section, /settings\.workflowRunsEmpty/);
  assert.match(section, /row\.unreadable/);
  // A record that cannot be parsed is shown, not hidden.
  assert.match(section, /settings\.workflowRunsUnreadableBadge/);
  // Badges are the shared primitive, per apps/desktop/src/AGENTS.md.
  assert.match(section, /<Badge tone="error">/);
  assert.match(section, /<Badge tone="success">/);
});

test("the panel is reachable from the Agent settings page", () => {
  assert.match(page, /import \{ WorkflowRunsSection \} from "\.\.\/workflow-runs\/WorkflowRunsSection";/);
  assert.match(page, /<WorkflowRunsSection \/>/);
});

test("every shipped locale can label the states", async () => {
  for (const locale of LOCALES) {
    const source = await read(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    for (const key of KEYS) {
      assert.ok(
        source.includes(`${key}:`) || source.includes(`"${key}":`),
        `${locale} is missing settings.${key}`,
      );
    }
  }
});

test("the row type and the host agree on what a run looks like", () => {
  assert.match(shared, /export type WorkflowRunRow = \{/);
  assert.match(shared, /unreadable\?: boolean;/);
  assert.match(hostRuns, /pub const RUN_DIR: &str = "workflow-runs";/);
  assert.match(hostRuns, /pub fn completed_steps\(&self\) -> Vec<String>/);
  assert.match(hostRuns, /"unreadable": true/);
});

test("a resumed run does not repeat completed steps, and retries the rest", () => {
  // The rule the panel exists to explain: only `completed` is skipped.
  assert.match(hostRuns, /filter\(\|step\| step\.state == "completed"\)/);
});
