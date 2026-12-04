# 03. Agent Capability Parity

> Research snapshot: 2026-11-30. Reference builds: Claude Code v2.1.332,
> Codex 0.174, Cursor, GitHub Copilot CLI, Gemini CLI, OpenCode, Amp and
> Factory Droid, read from their official documentation on that date.

## 1. What this page is

- A dated diff, not a roadmap. An entry leaves this page only when the
  capability is implemented, or when the product decision is to refuse it.
- The `Our state` column is verified by searching this repository. A row is
  `present` only when an implementation is reachable from a user entry point,
  `partial` when part of the chain exists — usually the kernel — and a later
  layer is missing, `missing` when a search returns nothing.
- Cost is a change-surface estimate, not a schedule commitment.
- Behaviour that ships, rather than intent, is authoritative: when an
  implementation contradicts this page, the implementation wins and the page
  is corrected in the same change.
- The interface half has its own dated audit:
  [ui-feature-gap-plan.md](../../project/ui-feature-gap-plan.md) (U1–U12).
  That page tracks UI surfaces and layers split across host and renderer;
  this page tracks agent behaviour. An item that appears in both is owned by
  the id on this page.

## 2. Where we stand

| Layer | Confirmed in this tree | Entry point |
| --- | --- | --- |
| Session loop | turn loop, plan/goal modes, mid-turn steering, asktool questions, compaction and `/compact`, session fork, kernel checkpoint snapshots | `crates/agent-core/src/{turn,plan,ask,compaction,checkpoint}.rs` |
| Tools | read/write/edit, bash, grep/glob, web search and fetch, LSP symbols, AST search and edit, Office read/write, browser exec and preview, image generation, task and scheduled-task tools | `crates/agent-core/src/builtin_tools.rs` |
| Context and memory | compaction with calibration, memory store and recall injection, skill library with after-turn review, token ledger | `crates/host-core/src/{memory_entries,user_skills}.rs`, `packages/agent-runtime/src/memory-agent-tool.ts` |
| Permissions | permission modes, approval policies including unattended, internal tool-hook chain, read-only mode | `crates/agent-core/src/{approval,hooks}.rs` |
| Extension | plugin runtime and market, plugin-contributed agent commands, skills, MCP tools and resource listing | `apps/desktop/electron/main/{plugin-runtime,mcp-control}.ts` |
| Collaboration | concurrent in-session workers, cross-session workers through `SessionTask`, RACP remote host, background tasks, notification inbox | `packages/agent-runtime/src/subagent.ts`, `apps/desktop/resources/plugins/pi.session-orchestrator`, `packages/racp` |
| Interface | inline GenUI visualizations, per-file change review with whole-file rollback, usage and cost panel, nine locales; editable file and Git surfaces ship as preinstalled plugins (`pi.file-manager`, `pi.gitlens`) | `crates/host-core/src/visualizations.rs`, `apps/desktop/src/components/ReviewChangeCard.tsx`, `apps/desktop/resources/plugins/` |
| Model layer | smart main/sub routing, per-session model binding, reasoning levels, provider templates | `packages/shared/src/smart-mode.ts`, `crates/agent-core/src/sidecar.rs` |

## 3. Parity matrix

| Dimension | Industry baseline | Our state |
| --- | --- | --- |
| 会话循环 / Session loop | Plan mode, persistent goal, in-flight steer, auto-compaction, checkpoint rewind, fork, in-session scheduling | aligned |
| 工具 / Tools | shell, exact edits, search, LSP, web, question cards, task list, background watching | aligned |
| 上下文与记忆 / Context and memory | layered instruction files, self-memory, progressive disclosure, cache reuse and warming | aligned |
| 权限与安全 / Permissions and safety | multiple modes, path and domain rules, OS-level sandbox, AI approval reviewer | partial |
| 扩展 / Extension | lifecycle hooks, open skill standard, plugin market, MCP depth | partial |
| 多智能体 / Multi-agent | subagents, cross-session messages, agent teams, scripted orchestration, parallel worktrees | partial |
| 界面与交互 / Interface | side question, recap, output styles, programmable status line, page annotation | partial |
| 工程化 / Engineering | headless execution and event stream, structured output, SDK, cost pricing, audit export | partial |

## 4. Gap register

Ids are stable: a later change refers to `G5`, never to a section title.

| Id | Capability | Where competitors have it | Our state | Change surface | Recommendation |
| --- | --- | --- | --- | --- | --- |
| G1 | Rewind and checkpoint entry point | Claude four-way rewind, Gemini three-way, Cursor file snapshots, OpenCode snapshots with redo, Codex revert | Delivered: `/rewind` lists the kernel's turn-start snapshots and the host cuts its durable rows through `session.truncateFrom` (ADR 0414). Snapshots live in the kernel process only, so the list is empty after a restart | - | Done / done |
| G2 | OS sandbox | Codex Seatbelt/landlock+seccomp, Claude Code Seatbelt/bubblewrap, both documented as the reason full-auto exists | delivered | Delivered through the tool path, behind `Settings > Agent > Execution > Tool sandbox` (off, container, restricted), which the host persists, validates and normalises. Measurement decided the mechanisms: AppContainer denies reads as well as writes and is what `execute_code` and the formatter use; it cannot start an MSYS shell (`0xC0000142` with every loader directory granted, and with an environment block), and neither can MXC, so the shell runs behind a write-restricted token - writes limited to the workspace and the session scratch, reads left to the user's own ACLs - and a shell call that cannot get that boundary is refused with the reason rather than run bare. Measured: a contained snippet prints and cannot read `%USERPROFILE%\.ssh\id_rsa`; a write-restricted shell starts, captures output, and cannot write outside the workspace; git-bash is refused by name. The audit row records which boundary every call ran behind. The browser tool is refused under the sandbox with a measured reason rather than run bare: Chromium aborts inside the container (`0xE06D3D63`) and its network service wants an ACL write on its profile that the grant does not permit. Still open: the Linux mechanism (phase 3, out of scope here) and the per-call grant and audit surface (phase 4); `cargo` is not in the contained set because a rustup shim cannot run inside a container. | delivered |
| G3 | AI approval reviewer | Claude auto-mode classifier, Codex auto_review, Cursor auto-review, Copilot assisted permissions | Rules already existed in two places (`agent-core/src/approval.rs` levels, `host-core/src/permissions.rs` risk); the judgement layer now sits in `ApprovalGate` and may only narrow an ask (ADR 0415). Delivered: `ProviderJudge` runs on the turn's own provider and model, armed per turn from `autoReview.enabled`; the Settings switch is off by default | - | Done / done |
| G4 | Named permission profiles | Codex named profiles with inheritance, path globs and domain rules; Cursor team-level sandbox policy | delivered for the evaluator: a named profile extends another, holds ordered rules (`tool`/`*`, `allow`/`ask`/`deny`, path globs, domain patterns), and is applied above the built-in evaluation with a one-directional composition that can never undo a contract-mode deny; `permissions.evaluate` names the profile and rule that decided; ADR 0428 | a settings page for editing profiles, and per-session selection, remain; 1 to 2 days | design with G3 |
| G5 | Lifecycle hooks | Claude twenty-plus events by five handler kinds, Codex fourteen events including model-request boundaries with hash-based trust, Cursor compatible with the former | delivered: `PreToolUse`, `PostToolUse`, `SessionStart`, `Stop` and `PreCompact` run a user's command (JSON on stdin, in the session's workspace) or POST to a webhook; exit 2 refuses where something can still be refused and is a warning where it cannot, and a trusted `PreToolUse` hook may replace the call's arguments — before the permission gate, so approval sees what will run. Trust is a SHA-256 of event, matcher and action, and Settings → Agent → Tool hooks grants it per hook with one switch (ADR 0431, 0432) | session events fire from the host's own turn seams rather than from a runtime event bus, so per-stream and model-request boundaries are not covered; a notify-only webhook kind is not built delivered | delivered |
| G6 | Side question and recap | Claude `/btw` and `/recap`, Codex `/side`, Factory `/btw` | delivered: `/btw` and `/recap` ask the kernel for a side answer through `agent.sideQuestion`; the request opens no turn, appends nothing to the transcript and emits no event, carries an empty tool list, and is answered from the conversation so far, so the answer costs nothing on later turns (ADR 0416) | a side turn that skips the transcript plus reuse of the compaction summary; 2 to 3 days | cheap, do |
| G7 | Output styles | Claude ships four built-in styles with custom and plugin-distributed ones | Delivered: three styles (`default`, `concise`, `explanatory`) chosen in Settings and appended to the resolved custom prompt (ADR 0418). Styles are not distributable by a plugin yet | Plugin-distributed styles: about a day | Done, minus plugin shipping / done |
| G8 | Notebook editing | Claude edits ipynb cells natively | delivered for cell editing: `NotebookEdit` addresses a cell by id or index and applies replace / insert / delete; a replaced code cell loses the outputs that describe its old source, and everything the edit does not name is preserved; ADR 0429 | output rendering in the transcript, and remote workspaces (whose file-tool allowlist excludes the new tool), remain; 1 to 2 days | on demand |
| G9 | Structured output | Codex `exec --output-schema`, structured output in the Claude SDK | delivered for RPC callers: a request may carry `outputSchema`; the kernel reads the final answer as JSON, enforces a named subset (`type`, `properties`, `required`, `items`, `additionalProperties`, `enum`), names every unenforced keyword, sends one corrective request when the answer misses, and reports the verdict on the turn's end event; ADR 0427 | a desktop entry remains: the audience so far is a program driving the RPC | CI integrations will ask |
| G10 | Cross-session messages | Claude cross-session messaging and agent teams, Factory multiplayer sessions | delivered: the host owns a session-message table, a delivery loop and `session.collaboration.*` RPC (ADR 0239); a person sends from the sidebar session card; an agent sends with the `SendSessionMessage` tool (Agent mode, mutating, one tool call = one message); the card's thread shows every exchange the host sends — direction, peer, state and time, with the peer one click away | Nothing outstanding for parity: longer threads would need paging, which is its own change | medium term |
| G11 | Scripted orchestration | Claude dynamic workflows scripted by the model over many subagents; Copilot dynamic workflows | delivered: a workflow is a JSON document under `.pi/workflows/`, validated in host-core before anything runs; `RunWorkflow` runs its steps as real subagents through the same `startDelegation` seam `Task` uses, in dependency order, with bounded fan-out, an agent budget, per-step records and skipped dependents on failure; each run is recorded under `<dataDir>/workflow-runs/`, a resumed run neither repeats completed steps nor loses their outputs, and Settings → Agent → Workflow runs shows what ran, when, and which step stopped it (ADR 0433) | nothing outstanding for parity: a run cannot be cancelled from the panel, which needs a wider delegation-control change |  delivered |
| G12 | MCP depth | Claude resources, MCP app surfaces and tool search; Codex per-tool approval and lazy startup | delivered for resources: the control server declares the capability and serves `pi://session/<id>` (Markdown transcript) and `pi://project/<path>` (JSON), bounded and read-only; a malformed URI is refused rather than guessed; ADR 0430 | prompts, sampling, elicitation and per-tool approval granularity remain; 3 to 5 days | medium term |
| G13 | Cost pricing | Claude and Codex usage views include cost; status lines show it | Delivered for priced models: the kernel prices each request from the catalog price in `provider.modelConfig` and the cost is durable in `usage_json` (ADR 0419). No price table, no catalog sync job. Delegated worker turns are priced from the same launch payload, so a subagent's spend is money rather than tokens | Remaining: per-account rate overrides, about a day | Delivered / cheap |
| G14 | Page annotation | Cursor design mode, Amp Portals comments | delivered: `/pick` arms element picking on the live page; each clicked element appends to the composer as context (selector, box, text, styles) while the user writes the instruction; picking stays armed across several elements, one element counts once, eight per message; the session keeps what it pointed at and offers it back after the message is sent; ADR 0423 | the list is in-memory only: it does not survive a restart, and there is no annotation thread or comment-per-element | high value for UI work |
| G15 | Debug mode | Cursor debug mode: hypotheses, instrumentation, reproduction, logs, targeted fix, cleanup | delivered: builtin `debug` mode (`/debug-mode`) with three stages — investigate, repair, cleanup — each gated on an artifact (reproduction, confirmed cause, cleanup record); agent permission, full tool set; the cleanup gate also searches the workspace for the declared `PI_DEBUG` marker, so a record cannot claim a removal that did not happen; ADR 0424 | unmarked instrumentation is invisible to the scan: the convention is what makes the search possible | medium term |
| G16 | Task list dependencies | Claude TaskCreate/Update/List/Get with dependencies, Copilot shared todos for coordination, Factory milestones with acceptance criteria | Delivered: items carry `id`, `dependsOn` and `acceptance`, the graph is validated (unknown id, self-reference, cycle, completion ahead of a dependency all refused), the tool result names what is ready and what is blocked, and the dock shows a blocked row's dependency and an item's acceptance criterion (ADR 0420) | Nothing outstanding for parity; per-item create/update (Claude's `TaskCreate` shape) would be its own change | Delivered |
| G17 | Audit export | Codex tool-decision events and its compliance API, Claude OTel | Delivered for the record: `audit.export` writes `audit_log` as versioned JSON Lines (`pi.audit/1`) with a header naming the filters, `(ts, id)` order, re-redacted payloads and a SHA-256 footer that covers the record lines (ADR 0422); Settings → About offers it behind a destination picker | Remaining: a signature (needs an installation key) and a continuous/push stream; both are their own changes | Delivered for the file format |
| G18 | Auto-format after edit | OpenCode runs the project formatter after write, edit and patch | Delivered: host-core runs the formatter the project configures (rustfmt, gofmt, prettier, ruff format, black) on the file just written, rebuilds the response tag around the formatted file, and reports a formatter failure as a note on a successful write (ADR 0421) | Nothing outstanding: another family is a row in the same detection table | Delivered / cheap |

## 5. Recommended order

1. G1 — the kernel cost is already paid; only wiring and UI remain.
2. G3 — removes both halves of the approval pain at a tenth of the sandbox cost.
3. G6, G7 — small changes with a visible difference.
4. G13 — an enterprise expectation: being unable to state cost loses points.
5. G2, G5 — both need ADRs and rework execution and event surfaces; start after the first four land.

## 6. Decisions this page asks for

1. Approve the priority order above, or name the ids that must move earlier.
2. Whether G2 and G5 each get an ADR now — both change security boundaries and the execution surface.
3. Whether an enterprise customer is waiting on G17, which decides do or refuse.
4. Whether G11 reuses the kernel super-agent or adds a runner, which shapes G10 and G16 afterwards.

## 7. Refused by product decision

- Voice input and local transcription: removed, and the product decision
  is not to restore it.
- Cloud accounts, multi-device sync, mobile clients, multi-user auth and
  billing: see [02-non-goals.md](02-non-goals.md) items 2, 6, 7 and 8.
- A full IDE: read-only symbol queries the agent performs itself are in
  scope, an editor surface driven by the user is not (item 3).
- Desktop automation and screen capture (item 9), removed on 2026-11-17.
- A hosted cloud agent that opens pull requests: this conflicts with the
  local-first stance; the RACP remote host is the intended answer.

