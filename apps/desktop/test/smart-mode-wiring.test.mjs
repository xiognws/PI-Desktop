/**
 * Smart mode crosses several layers, and each one can be dropped without a
 * type error: a launch that never plans the tier, a runtime that ignores the
 * delegation default, or a picker that cannot enter or leave the mode. These
 * contracts pin the wiring at each boundary; the routing behavior itself is
 * covered by `packages/shared` (`smart-mode.test.ts`).
 *
 * This suite intentionally reads the target project's files by name rather
 * than mirroring the source project's file layout.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [launch, ipc, router, picker, list, hook, composer, settingsIpc, sidecar, runtime, composerModelModule] = await Promise.all([
  read("../electron/main/runtime/session-launch.ts"),
  read("../electron/main/ipc/agent-ipc.ts"),
  read("../electron/main/runtime/smart-routing.ts"),
  read("../src/features/chat/composer/ComposerModelPicker.tsx"),
  read("../src/features/chat/composer/ComposerModelList.tsx"),
  read("../src/features/chat/composer/hooks/useComposerModelMenu.ts"),
  read("../src/components/Composer.tsx"),
  read("../electron/main/ipc/settings-ipc.ts"),
  read("../../../packages/agent-runtime/src/sidecar.ts"),
  read("../../../packages/agent-runtime/src/runtime.ts"),
  read("../src/features/chat/composer/model.ts"),
]);

test("a turn's tier is decided before the session model is resolved", () => {
  assert.match(launch, /smartRouting\.planTurn\(/);
  assert.match(launch, /smartPlan\.tier === "sub"[\s\S]{0,200}providerId: smartPlan\.binding\.providerId/);
  assert.match(launch, /delegationDefaultModel/);
  assert.match(launch, /smartTurn: \{ tier: smartPlan\.tier, reason: smartPlan\.reason \}/);
});

test("the cheap half is authorized without a second opt-in", () => {
  assert.match(launch, /const smartHalf =/);
  assert.match(launch, /if \(!binding\.availableForSubagents && !smartHalf\) continue;/);
  assert.match(launch, /const authorizeForDelegation =\s*binding\.availableForSubagents \|\| smartHalf\?\.delegation === true;/);
});

test("the sidecar forwards the smart parameters and the runtime consumes them", () => {
  assert.match(sidecar, /params\.delegationDefaultModel/);
  assert.match(sidecar, /params\.smartTurn/);
  assert.match(sidecar, /params\.escalation/);
  assert.match(runtime, /this\.delegationDefaultModel = opts\.delegationDefaultModel/);
  assert.match(runtime, /delegationDefaultModel/);
});

test("the router reads turn events instead of stored state", () => {
  assert.match(router, /observeEvent/);
  assert.match(router, /case "turn_end":/);
  // A delegate's events belong to the delegate, not to the session's turn.
  assert.match(router, /envelope\.parentToolCallId/);
  assert.match(router, /downgraded/);
});

test("a stuck cheap turn has a strong half to continue on", () => {
  // Both halves resolve through the one catalog loop; only the cheap one becomes
  // a delegation key, because the orchestrator is not a delegate.
  assert.match(launch, /const smartHalves:/);
  assert.match(launch, /delegation: false,/);
  assert.match(launch, /const smartEscalationKey =/);
  assert.match(launch, /escalation: \{\s*provider: subagentBindings\.providers\[smartEscalationKey\]/);
  assert.match(sidecar, /params\.escalation/);
});

test("the composer can enter the mode and leave it", () => {
  // The row heads the recent group in the list; the picker only forwards the pair.
  assert.match(list, /chat\.smartModeEntry/);
  assert.match(list, /recentEntries\.length > 0 \|\| smartMode/);
  assert.match(picker, /smartMode=\{smartMode\}/);
  assert.match(composer, /snapshotFromTemplate\(smartTemplate\)/);
  // Picking one model is picking one model: the mode must clear.
  assert.match(hook, /smartMode: null/);
});

test("the chip names the mode rather than one of its models", () => {
  assert.match(composer, /const smartPairActive = /);
  assert.match(composer, /const modelLabel = smartPairActive[\s\S]{0,120}chat\.smartModeEntry/);
  // A pair may cross providers, so the row carries both labels.
  assert.match(composer, /mainProvider: providerLabelOf\(smartTemplate\.main\.providerId\)/);
  assert.match(composer, /subProvider: providerLabelOf\(smartTemplate\.sub\.providerId\)/);
});

test("editing the pair in settings reaches the sessions that already run on it", () => {
  assert.match(settingsIpc, /SMART_PAIR_KEYS/);
  assert.match(settingsIpc, /sessions\.syncSmartPair/);
  assert.match(settingsIpc, /sessionsChanged/);
});

test("a launch repairs a session whose pair predates the settings", () => {
  assert.match(launch, /const settingsPair = smartTemplateFromSettings\(/);
  assert.match(launch, /withSmartPair\(session\.smartMode, settingsPair\)/);
  assert.match(launch, /session\.smartMode = reconciled;/);
  assert.match(launch, /sessions\.syncSmartPair/);
});

test("smart mode is off until the session picks it, not on by default", () => {
  // The settings pair defines the mode; it never turns the mode on for a chat
  // that did not choose it. A session nobody configured keeps its one model,
  // and a settings edit cannot create a pair for a session that has none.
  assert.doesNotMatch(launch, /if \(settingsPair && !session\.smartMode\)/);
  assert.doesNotMatch(launch, /snapshotFromTemplate\(settingsPair\)/);
  // The stored opt-out marker is a decision: the settings pair must not overrule it.
  assert.match(launch, /!isSmartModeOptedOut\(session\.smartMode\)/);
  // And the chip reads a real pair, not merely "not null". The pair resolves
  // through the composer helper: a session's snapshot wins, and a draft with no
  // session falls back to `draftConfiguration.smartMode` so the chip reflects a
  // smart pick immediately, before `session.create` returns.
  assert.match(
    composer,
    /const smartPairActive = composerSmartModeActive\(activeSession, draftConfiguration\);/,
  );
  assert.match(
    composerModelModule,
    /if \(activeSession\) return normalizeSmartSnapshot\(activeSession\.smartMode \?\? null\) !== null;\s*\n\s*return normalizeSmartSnapshot\(draftConfiguration\?\.smartMode \?\? null\) !== null;/,
  );
});

test("the worker half becomes a delegation key, so the orchestrator delegates", () => {
  assert.match(launch, /import \{ ensureWorkerKey \} from "\.\/smart-worker-key"/);
  assert.match(launch, /if \(!smartDelegationKey && smartPlan\?\.snapshot\.policy\.delegateToSub\)/);
  assert.match(launch, /resolved\.entry\) subagentBindings\.providers\[resolved\.key\] = resolved\.entry/);
  assert.match(launch, /if \(!subagentModelKeys\.includes\(resolved\.key\)\) subagentModelKeys\.push\(resolved\.key\)/);
  assert.match(launch, /"smart worker delegation key"/);
});

test("the renderer passes smart routing inputs from the send path", () => {
  assert.match(ipc, /smart: \{/);
  assert.match(ipc, /prompt: req\.content/);
  assert.match(ipc, /attachments: req\.attachments\?\.length/);
});
