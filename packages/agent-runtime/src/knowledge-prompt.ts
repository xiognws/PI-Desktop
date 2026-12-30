/**
 * What an agent session needs to know about the project knowledge base
 * (ADR 0478).
 *
 * The write half is the `knowledge` tool and the read half is
 * `knowledge_search`; this text is the only place that says when either is
 * worth calling. Tool descriptions should describe the tool, not restate the
 * policy, or the two drift.
 */

export const KNOWLEDGE_RECALL_RULES = [
  "## Project knowledge base",
  "",
  "Durable knowledge about this project — conventions, gotchas, decisions, and the",
  "reasons behind surprising choices — lives in a database the Knowledge page",
  "manages. It survives across sessions: treat it as written-down project history,",
  "not as scratch notes.",
  "",
  "Search it (`knowledge_search`) before you act on a convention you did not just",
  "read from the source: build and test commands, \"we always ...\" rules, a tool that",
  "behaves unexpectedly on this platform, or the reason a file looks the way it",
  "does. Search before recording as well — the answer may already be there.",
  "",
  "A hit is a hint, not proof. When it contradicts the current source the source",
  "wins and the record is stale; correct it instead of duplicating it.",
  "",
  "Record (`knowledge`) what will still be true next week and cannot be read off",
  "the source quickly: a non-obvious constraint, a command that only works one way,",
  "the reason for an unusual decision. Do not record what the code already states",
  "plainly, what you have not verified, or transient task state.",
  "",
  "When a record is wrong rather than incomplete, save the correction and pass the",
  "stale id in `supersedes`. The old record is retired, not deleted, so the record",
  "of what the project believed stays intact.",
].join("\n");
