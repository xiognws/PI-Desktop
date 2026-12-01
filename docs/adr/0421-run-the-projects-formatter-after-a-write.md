# ADR 0421 — Run the project's formatter after a write, and never fail the write

## Status

Accepted (2026-11-30).

## Context

A model writes code in the shape it was trained on — two-space indent, single
quotes, one-line functions — and every project already has an opinion about that
shape. Without a formatter, the diff a user reviews is a mix of the change they
asked for and a hundred lines of style the agent did not intend. OpenCode solves it
by running the project's formatter after `write`, `edit` and `patch`; the parity
ledger recorded the gap as "a post-edit hook plus project detection".

Two facts decide the design:

* **The file tools live in host-core**, and they already compute a `tag` that the
  model's *next* `Edit` must present. Formatting after the tag was computed would
  make that tag stale on the very next call — the agent would be told its edit
  failed for a reason it cannot see.
* **A formatter is the project's choice, not ours.** A repository with no
  `rustfmt.toml`, no `prettier` and no `go.mod` has not asked for anything.

## Decision

**After a successful `Write` or `Edit`, host-core runs the formatter the project
configures for that file, then rebuilds the response around the formatted file.**

1. **Only a configured formatter, only the file just written.** Detection walks
   from the file's directory up to the workspace root and looks for the project's
   own marker: `rustfmt.toml`/`.rustfmt.toml` for `.rs`, `go.mod` for `.go`, and any
   Prettier config (a `.prettierrc*`, `prettier.config.*`, `.prettierignore`, or a
   `"prettier"` key in `package.json`) for the web/document extensions. A file type
   with no formatter in the table is left alone even when the repository has a
   config, and a path outside the workspace has no project to speak for it.
2. **The tag is recomputed from what is now on disk.** The response's `tag`,
   `header` and `bytes` describe the formatted file, and the hashline store is
   re-recorded, because that is the file the next `Edit` will address. A formatter
   that changes line count would otherwise break the model's next call.
3. **A failure is a note on a successful write.** Missing binary, non-zero exit,
   diagnostic output and a ten-second ceiling all end as `formatNote` — the write
   already happened, and turning it into a failed tool call would invite the model
   to write the file again and again.
4. **The project's own binary wins.** `node_modules/.bin/prettier` from the
   workspace is preferred over whatever is on `PATH`, so the version that formats is
   the version the project installed.
5. **The setting is on by default, per installation.** `formatAfterEdit: false`
   turns it off; absent means on, because a project that configures a formatter has
   already answered the question. The decision is read host-side at call time, so
   the kernel — which issues the call — needs no knowledge of user preferences.

## Alternatives

- **Format inside `tool_write`/`tool_edit`.** Rejected as the primary seam: both
  would need the same block, and the tag is computed in different places in each.
  One seam after the tool body covers both and is the only place where "the write
  happened, now fix the shape" is true for both tools.
- **Format the whole project after a turn.** Rejected: it rewrites files the agent
  never touched, which is a large, unreviewable diff and a real data-loss risk.
- **Ask the model to run the formatter.** Rejected: it costs a tool round-trip, it
  is often forgotten, and the model cannot know which formatter the project uses.
- **Detect formatters by heuristics (file type only, no config).** Rejected: running
  `prettier` on a repository that never configured it is a change the user did not
  ask for.

## Consequences

- The diff a user reviews is the change they asked for, in their project's style.
- A formatter that rewrites more than expected is now attributed to the project's
  configuration rather than to the agent, which is where the fix belongs.
- Formatting costs one child process per write, capped at ten seconds; a formatter
  that is slow on one file makes that one tool call slower, not the session.
- Python is covered since the amendment below: `.py`/`.pyi` files are formatted
  by `ruff format` when the project configures ruff, else by `black` when it
  configures black, and left alone otherwise.

## Amendment — Python joins the table, with its own marker rule

Python's formatters disagree about discovery, so the rule that keeps this safe is
the same one the other families follow, applied strictly: **a configuration is a
configuration, an install is not.**

- **The markers.** `ruff.toml`, `.ruff.toml`, or a `[tool.ruff]` table in
  `pyproject.toml`; `[tool.black]` in `pyproject.toml`. A `black` line in
  `requirements.txt` is an install, says nothing about how the project wants its
  code shaped, and is deliberately not a marker — the test file pins that.
- **Ruff wins when a project configures both**: it has already chosen ruff, and
  running black over it would be a second opinion the project did not ask for.
- **The interpreter decides the binary.** `.venv/bin/ruff`, `venv/bin/ruff`, or
  the Windows `Scriptsuff.exe` equivalents inside the project come first, then
  whatever is on `PATH`, so the version that formats is the one the project
  installed.
- **The flags are the quiet ones.** `ruff format --quiet` and `black --quiet`: the
  formatter writing the file is the point, and its summary is noise on a tool
  result that already says the write succeeded.
