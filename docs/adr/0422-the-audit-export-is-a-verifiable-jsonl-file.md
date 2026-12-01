# ADR 0422 — The audit export is a verifiable JSONL file

## Status

Accepted (2026-12-01).

## Context

Every security-relevant decision already writes a row to `audit_log`: approvals,
permission-mode changes, tool decisions, plugin grants. What never existed was a way
to hand that record to somebody outside the installation. An enterprise reviewer asks
three questions a support bundle cannot answer — what happened, in what order, and
was this file edited afterwards — and the parity ledger recorded the whole area as
"event mapping plus an exporter".

Turning the existing rows into a file is a format decision, and format decisions
outlive the code that writes them. Three constraints followed from that:

* The rows are already redacted and bounded when written, but an export **leaves the
  machine**, so the rules must apply again on the way out.
* Two exports of the same rows should be **identical**, otherwise a reviewer cannot
  diff two periods.
* The file must be **checkable**: a hash the reviewer can recompute is the difference
  between evidence and a text file.

## Decision

**The export is JSON Lines with a versioned envelope and a hash footer.**

1. **A schema string on every line.** `"schema": "pi.audit/1"` accompanies each
   record and the header, so a reader can refuse a format it does not know instead of
   parsing something that merely looks similar. A change to the record shape bumps
   this string.
2. **Header, records, footer.** The first line names the export time and the filters
   (including `null` for "no filter"), so a reader knows what it is looking at
   without asking the person who ran it. Each record carries `seq`, `ts`, `kind`,
   `sessionId` and the redacted `payload`. The last line names the record count and
   the SHA-256 of the record lines only — the header and the footer are excluded, and
   the footer says so, because a hash that covers itself cannot be verified.
3. **Order is `(ts, id)` ascending.** That is the log's own order; two exports of the
   same rows are byte-identical, and a diff of two periods shows only the difference.
4. **Redact twice, bound once more.** Payloads were redacted at write time; the
   exporter runs the same rules again and drops any payload over 16 KiB rather than
   emitting a line a reader cannot parse. A file that leaves the machine does not get
   to rely on a rule that was applied earlier.
5. **Write to `.partial`, then rename.** A reader never sees a half-written export,
   and a failed export leaves the previous file intact.
6. **The user picks the path, and it must be absolute.** A compliance artifact is
   kept by someone other than the person who produced it; the host does not guess a
   location. A dismissed save dialog reports `canceled`, which is not a failure.

## Alternatives

- **A zip like the diagnostics bundle.** Rejected: a bundle is for support and is
  read by a person; an audit file is for a reviewer and is read by a tool. JSONL is
  greppable, streamable and diffable, and zipping it would only hide that.
- **Export the database.** Rejected: it ships unrelated tables and their contents,
  and it hands the reviewer a mutable file.
- **Sign the file.** Deferred, not rejected: a signature needs a key the installation
  owns and a story for rotating it. The hash answers "was this edited in transit"
  today; a signature would answer "who produced it", which is a larger decision.
- **Hash the whole file including the footer.** Impossible by construction — which is
  why the footer states what the hash covers.

## Consequences

- A reviewer can verify the file with one command, and a mismatch points at the file
  rather than at the reader.
- The record shape is now a contract. Adding a field is a compatible change; removing
  or renaming one bumps `pi.audit/1` and needs a reader that understands both.
- The export is a snapshot, not a stream: a caller that wants continuous auditing
  repeats the call with `sinceMs`. That is deliberate — a push-based exporter would
  need a queue, retries and a delivery guarantee, which is its own project.
- The Settings entry sits beside the diagnostics bundle, so the two are adjacent in
  the place a support or compliance person already looks.
