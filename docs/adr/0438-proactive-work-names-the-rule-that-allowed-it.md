# ADR 0438 — Proactive work must name the rule that allowed it

- Status: Accepted
- Date: 2026-12-04
- Related: 0435 (the supervisor is a setting, off by default), 0437 (the work item is
  the unit), 0417 (the router model)

## Context

The supervisor's two-level filter decides whether an event nobody addressed becomes
work. Level one is program rules (`RoutePolicy`): source, channel, actor, and the
written rules that name thread keys. Level two is the router's own judgement.

Until this ADR, level one answered a boolean. `Classification::Accept { provisional:
bool }` said "a rule allowed this" without saying *which* rule, and a recorded action
said what it would have done (`reason`) but not what permitted it. Two consequences:

- a person reviewing why the agent acted on its own had a claim ("a rule matched")
  and no evidence, which is exactly the state that makes people turn an autonomous
  feature off for good;
- the same boolean was carried in three places (`Classification`, `WorkerRecord`,
  `WorkerView`) while the rule itself existed nowhere, so the only way to explain a
  dispatch after the fact was to re-read the policy and guess.

The integration plan's gate for P3 is explicit: "the recorded decision must name the
rule that allowed it". A boolean cannot meet it.

## Decision

1. **The classification carries the rule, not a flag.** `Classification::Accept { rule:
   Option<String> }` — `None` means a person addressed the agent, `Some(rule)` means a
   written rule covered the thread. `Classification::Record { reason, rule }` — a
   recorded action always came from a rule, so it always has one. A `provisional()`
   helper answers the old question when a caller only needs the flag, so the flag is
   derived rather than stored beside its own cause.

2. **The dispatch records the rule on the worker.** `WorkerRecord::provisional_rule`
   (additive, `#[serde(default)]`) and `WorkerView::rule` travel to `superagent.status`,
   the work item's card, and the snapshot. A worker started from a request gets `None`.

3. **The recorded action keeps the rule.** `RecordedAction::rule` is what makes
   `record_only` calibration possible: the list of "what it would have done" now says
   which written rule produced each entry.

4. **The app's own completed commands are the first real source.** A background
   command that reaches `exited` or `failed` becomes an `internal` trigger on the
   session's own thread (`supervisor-task-events.ts`, wired from the host's
   `backgroundTasks.changed` notification through a diff against the last seen states).
   `internal` traffic is never filtered — it continues work a person already asked
   for — so this path spends no rule and no model call on the decision to continue.
   `stopped` is deliberately not a source: a person killed that command.

## Consequences

- Every proactive dispatch and every recorded action can be attributed. A rule that
  turns out to be too broad is visible in the record instead of inferred from
  behaviour.
- The rule is text, not a schema (upstream's choice): the id in the record is the rule
  string, so editing a rule changes future records without a migration.
- Serialized shapes grew by additive fields (`WorkerRecord.provisional_rule`,
  `WorkerView.rule`, `RecordedAction.rule`, `SuperAgentSnapshot.rules`,
  `WorkItemView.rule`). Old documents and old renderers keep working: every field is
  optional on read and skipped when absent.
- The completed-command source is one direction only. It cannot start work in a
  session that never ran a background command, and it does not exist for a command
  that finishes while the app is closed — the registry is in-memory per host process.
- Watchdog verdicts and scheduled-automation results are still not sources; both are
  recorded in the integration plan as the rest of P3.

## Alternatives considered

- **Keep the boolean and log the rule.** Rejected: a log line is not part of the
  record a panel or a review reads, and it is the first thing to be dropped when log
  volume is trimmed.
- **Make `provisional` an `Option<String>` everywhere.** Rejected: it renames the
  meaning of an existing field for every consumer, and a stale `provisional: true`
  without a rule would have to be invented on read.
- **Emit a trigger for `stopped` too.** Rejected: the person just decided that work
  should not continue; waking the supervisor would produce a suggestion they have
  already refused.
