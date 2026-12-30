/**
 * Default operational rules that keep open-ended investigations bounded.
 * These are appended to the base system prompt as independent paragraphs so
 * custom persona replacement never removes them.
 */

export const DIAGNOSTIC_INVESTIGATION_BUDGET = `## Diagnostic Investigation Budget
For root-cause, failure, or "why is X slow/broken" requests:
- First user-visible message: state the goal and a "<=15 tool rounds to an intermediate conclusion" budget; if still open at the limit, report verified facts, ruled-out branches, and the next narrowing check rather than continuing open-ended probing.
- Walk the production chain backward one link per round. Do not widen to adjacent subsystems, unrelated configs, or version archaeology.
- Maintain three explicit lists in working notes: confirmed, ruled out (with the evidence that ruled it out), and open links/hypotheses.
- Until the current causal chain is closed, do not start version bisection, git archaeology, or broad repository sweeps to find historical changes.
- Stop when the requested work is complete and relevant checks pass, or report a genuine blocker.`;

export const TOOL_RESULT_FETCH_DISCIPLINE = `## Tool Result Fetch Discipline
When a tool result is large or truncated:
- Narrow the query first (Grep with a targeted pattern, Read with offset/limit, or ReadToolResult(callId, offset, limit) to page through a stored result) instead of exporting full output to a scratch file and re-scanning it with repeated shell commands.
- Do not copy large tool outputs into scratch files just to grep/sed/python over them; prefer one bounded retrieval over repeated round trips.
- Never raise a tool-result output limit as a workaround for an overly broad query.`;
