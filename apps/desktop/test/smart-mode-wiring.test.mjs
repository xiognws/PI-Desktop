/**
 * Smart mode crosses four layers, and each one can be dropped without a type
 * error: a launch that never plans the tier, a prompt adapter that stops
 * forwarding the two new parameters, a kernel that ignores the delegation
 * default, or a picker that cannot leave the mode. These contracts pin the
 * wiring at each boundary, because the behavior itself is covered by
 * `packages/shared` (routing) and `crates/agent-core` (delegation default).
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [launch, prompt, ipc, router, picker, list, hook, composer, settingsIpc, register] = await Promise.all([
  read("../electron/main/runtime/session-launch.ts"),
  read("../electron/main/kernel/kernel-prompt.ts"),
  read("../electron/main/ipc/agent-ipc.ts"),
  read("../electron/main/runtime/smart-routing.ts"),
  read("../src/features/chat/composer/ComposerModelPicker.tsx"),
  read("../src/features/chat/composer/ComposerModelList.tsx"),
  read("../src/features/chat/composer/hooks/useComposerModelMenu.ts"),
  read("../src/components/Composer.tsx"),
  read("../electron/main/ipc/settings-ipc.ts"),
  read("../electron/main/ipc/register.ts"),
]);

test("a turn's tier is decided before the launch resolves its binding", () => {
  assert.match(launch, /smartRouting\.planTurn\(/);
  // The routed binding replaces the overrides; the resolver below then runs the
  // one provider path it already had, rather than a second cheaper copy.
  assert.match(launch, /smartPlan\.tier === "sub"[\s\S]{0,200}providerId: smartPlan\.binding\.providerId/);
  assert.match(launch, /delegationDefaultModel/);
  assert.match(launch, /smartTurn: \{ tier: smartPlan\.tier, reason: smartPlan\.reason \}/);
});

test("the cheap half is authorized without a second opt-in", () => {
  assert.match(launch, /const smartHalf =/);
  assert.match(launch, /if \(!binding\.availableForSubagents && !smartHalf\) continue;/);
  assert.match(launch, /const authorizeForDelegation = binding\.availableForSubagents \|\| smartHalf\?\.delegation === true;/);
});

test("the prompt adapter forwards both new parameters", () => {
  assert.match(prompt, /"delegationDefaultModel",/);
  assert.match(prompt, /"smartTurn",/);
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
  assert.match(prompt, /"escalation",/);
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
  // The bug the user hit: the settings page showed the new pair, the session kept the old
  // one, because a session's pair is a snapshot and nothing synced it. The settings write
  // now compares the four keys and pushes the pair to every smart session.
  assert.match(settingsIpc, /SMART_PAIR_KEYS/);
  assert.match(settingsIpc, /sessions\.syncSmartPair/);
  assert.match(settingsIpc, /notifySessionsChanged\(/);
  // Wired, not merely declared: the shell hears about it so the list repaints.
  assert.match(register, /notifySessionsChanged: \(reason\) => sendToRenderer\(IPC\.event\.sessionsChanged/);
});

test("a launch repairs a session whose pair predates the settings", () => {
  // The sync only runs when the settings *change*, so a pair edited while a build
  // without it was running left older sessions delegating to the old cheap model —
  // seen as "I picked the free model, the explorer still runs on changan/9554".
  // The launch is where a fresh binding is read, so it reconciles there, and the
  // settings win unconditionally: the pair the user picked is what runs.
  assert.match(launch, /const settingsPair = smartTemplateFromSettings\(/);
  assert.match(launch, /withSmartPair\(session\.smartMode, settingsPair\)/);
  assert.match(launch, /session\.smartMode = reconciled;/);
  // A pair that cannot serve is still adopted — silently running the previous
  // model is the defect — and the log names the half that cannot serve.
  assert.match(launch, /const unservable = \(/);
  assert.match(launch, /unservable\.length > 0 \? "warn" : "info"/);
  assert.match(launch, /\.\.\.\(unservable\.length > 0 \? \{ unservable \} : \{\}\)/);
  // Stored, not just used: the next launch must not have to repair it again.
  assert.match(launch, /host\s*\n?\s*\?\.call\("sessions\.syncSmartPair"/);
  assert.match(launch, /smart pair re-applied from settings/);
});

test("smart mode is on by default, and a session that picked one model stays off", () => {
  // On by default: a session nobody configured adopts the settings pair, so a
  // first turn is already supervised instead of running on whatever model the
  // session was created with.
  assert.match(launch, /if \(settingsPair && !session\.smartMode\)/);
  assert.match(launch, /session\.smartMode = snapshotFromTemplate\(settingsPair\);/);
  assert.match(launch, /smart pair adopted from settings/);
  // The stored opt-out marker is a decision: the settings pair must not overrule it.
  assert.match(launch, /!isSmartModeOptedOut\(session\.smartMode\)/);
  // And the chip reads a real pair, not merely "not null", so an opted-out session
  // does not render as if smart mode were on.
  assert.match(composer, /normalizeSmartSnapshot\(activeSession\?\.smartMode/);
});

test("the worker half becomes a delegation key, so the orchestrator delegates", () => {
  // `delegationDefaultModel` is the only thing that opens the orchestrating
  // half's delegation gate; without it the strong half keeps Bash/Read/Edit and
  // does every step itself, which looks like a working pair that never delegates.
  assert.match(launch, /import \{ ensureWorkerKey \} from "\.\/smart-worker-key"/);
  assert.match(launch, /if \(!smartDelegationKey && smartPlan\?\.snapshot\.policy\.delegateToSub\)/);
  assert.match(launch, /resolved\.entry\) subagentBindings\.providers\[resolved\.key\] = resolved\.entry/);
  assert.match(launch, /if \(!subagentModelKeys\.includes\(resolved\.key\)\) subagentModelKeys\.push\(resolved\.key\)/);
  assert.match(launch, /"smart worker delegation key"/);
});
