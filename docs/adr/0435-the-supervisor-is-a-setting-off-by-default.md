# ADR 0435 — The supervisor is a setting, off by default

- Status: Accepted
- Date: 2026-12-04
- Related: 0417 (local small model for high-frequency judgements), 0403 (Rust kernel
  as the agent runtime), 0308 (pull-request destination removed), 0213 (persisted turn
  queue), 0089 (proactive delegation), 0329 (worktree isolation)
- Supersedes nothing. Amends the delivery claim in ADR 0417's amendment: the router
  existed and was reachable, but the desktop-side bridge never successfully submitted
  an event (see Context).

## Context

The kernel carries a complete router/worker supervisor:
`crates/agent-core/src/super_agent/` (5,616 lines: router, worker, trigger, recall,
async task, watchdog), thirteen `superagent.*` RPC methods, and
`crates/agent-core/tests/superagent_rpc.rs` covering them. ADR 0417 then put a local
1.7B model behind the router's decision, so a batch costs no remote tokens.

`apps/desktop/electron/main/super-agent-bridge.ts` was written to feed it from the
app's own `turn_end` events, and wired unconditionally at
`apps/desktop/electron/main/index.ts:1013,1031,1081`. Two defects made that wiring
inert in a way nobody saw:

1. **The trigger was in the wrong shape.** `Trigger::from_value`
   (`crates/agent-core/src/super_agent/trigger.rs`) reads `source` as an object
   `{kind, channel}` and `threadKey` as a string. The bridge sent `source: "chat"`
   and a thread-key object, so every `superagent.trigger` answered
   `invalid_params`; the bridge logged a warning and dropped the event.
2. **The submit outcome was read with the wrong spelling.** `SubmitOutcome.route` is
   snake_case on the wire (`queued`, `delivered`, `recorded`, `dropped`); the bridge
   compared against `"Queued"`, so even an accepted trigger never drove a pump.

Both are the same class of failure: a contract that is only written down in a Rust
parser and a `serde` attribute. Neither was caught because the only end-to-end script
(`scripts/e2e-superagent-bridge.mjs`) accepted "pump attempted and failed" as a pass.

Meanwhile the feature had no owner in the product: no setting, no visible result, no
persistence, and it ran on every meaningful turn for every user — spending a
local-model decision with nothing to show for it. `docs/notes/super-agent-mapping.md`
still described the router as dormant, which is what "no visible caller" looks like
from the outside.

## Decision

**The supervisor runs only in the mode a person chose, and the default is `off`.**

1. **One setting, three modes.** `AppSettings.supervisor`: `off` | `observe` |
   `active`, resolved by `resolveSupervisorMode` in `packages/shared/src/supervisor.ts`.
   Absent, unreadable or misspelled resolves to `off` — settings are read on every
   startup and a supervisor must never be why the app fails to boot. The value is
   normalised on read and rejected on write (`provider-catalog.ts`), like the other
   enums there.
2. **Mode → kernel policy**, in `supervisorPolicyFor`:
   - `off`: the bridge configures nothing and submits nothing.
   - `observe`: `autonomy: "record_only"` plus the rule `desktop:*`. `RoutePolicy`
     records what it would have done and never builds a batch, so observing costs no
     inference. That the recording happens at intake rather than after a model call is
     the kernel's design, and it is the cheap half of "calibrate before acting".
   - `active`: `autonomy: "rule_allowlist"` plus the same rule. This is the only
     autonomy that turns an unaddressed event into a dispatch; the worker it starts is
     `provisional`, so its report reads as a proposal.
   The rule is a prefix over the bridge's own thread keys (`desktop:<session>:turns`),
   which is why it cannot cover an event from anywhere else.
3. **Triggers are in the kernel's wire shape.** `triggerFor` builds
   `{id, source:{kind,channel}, threadKey, summary, body, actor, addressedToAgent:false, urgency}`
   and the id is `turn:<session>:<turn>`, so a replay is `dropped` as a duplicate
   instead of queueing twice. `addressedToAgent` stays false on purpose: whether an
   unrequested event deserves work is the question the supervisor exists to answer,
   and `RoutePolicy::classify` short-circuits on an addressed trigger.
4. **The outcome is read as the kernel spells it.** The bridge pumps only for
   `queued` and `delivered`; `recorded` and `dropped` are finished at intake and a
   pump would only cost a round trip.
5. **A dispatch is visible.** A pump that starts a worker sends one localized toast
   (`settings.supervisorStarted`, from the catalogs in main — the same path as
   `announceSkillReview`). A batch that only ignored or recorded stays silent, and the
   runtime log line now carries `ms` plus the router's input/output tokens, which is
   P0's baseline for "is the router the new bottleneck".
6. **A mode change reaches a running bridge.** `settings/set` hands the saved value to
   the bridge (`applySupervisorSetting`); startup reads it once the host can answer
   (`afterSidecarReady`). `superagent.configure` builds a fresh router, so applying a
   mode is a reconfigure, serialised so a fast `off → observe → active` settles on the
   last value.
7. **`scripts/e2e-superagent-bridge.mjs` proves the three modes** in a real Electron
   app through the real settings IPC: nothing configured while `off`, `record_only`
   configured and a turn recorded with no pump in `observe`, and a decision attempted
   in `active`. It is tracked and has a `test:e2e:superagent` entry.

## Consequences

**Positive**

- A user who never asked for a supervisor spends nothing: no trigger, no configure, no
  model call. The setting is the whole cost model.
- The feature is now removable by evidence: `off` is the shipped default, and the E2E
  asserts that a fully booted app writes no supervisor line.
- Two silent contract failures are pinned by tests (`super-agent-bridge.test.mjs`), so
  the next person to touch the wire shape finds out immediately instead of never.

**Negative / accepted**

- `active` can start a worker that runs real tools in the user's workspace. It is
  opt-in, its description says so, and the work is provisional — but until P2 gives a
  work item a visible card and its own directory, "a worker started" is only visible as
  a toast and a log line. That is the next phase, not this one.
- The supervisor's state is in memory: `superagent.configure` replaces the instance, so
  a restart, a sidecar crash or a mode change loses queued triggers, worker records and
  the decision log. Persistence is P1 and needs its own ADR (host-core owns SQLite).
- The eight strings exist in all nine shipped catalogs (`catalogs` is typed
  `Record<AppLocale, EnglishCatalog>`, so a partial locale does not compile). Non-English
  wording was written by this change, not reviewed by a native speaker of each language.
- The bridge still only sees `turn_end`, which carries no description of what the turn
  did. The router's model therefore judges an event summary that names the session, the
  turn and a fingerprint — nothing more. Richer internal sources are P3.

## Alternatives considered

- **Keep it always on and just fix the wire shape.** Rejected: that is a background
  supervisor spending a decision per turn on every installation with nothing visible to
  justify it.
- **Default `observe` instead of `off`.** Rejected for the first landing: `observe`
  still submits a trigger per turn and writes records nobody asked for. If dogfooding
  shows the records are useful, the default can move — the setting makes that a
  one-line change, not an architecture change.
- **Delete the bridge, keep the kernel module dormant.** Still available: `off` is the
  default, and removing the three call sites in `index.ts` returns the tree to that
  state. The kernel tests keep passing either way.
- **Let `active` dispatch without the rule.** Not possible without changing
  `RoutePolicy::classify`, and bypassing its rule gate would make the policy surface
  (P4) meaningless before it exists.
