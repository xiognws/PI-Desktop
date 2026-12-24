import { Type } from "typebox";

export const READ_TOOL_RESULT_TOOL_NAME = "ReadToolResult";

export const readToolResultDescription =
  "Read a stored tool result back by its callId. The provider view bounds oversized " +
  "results and clears stale ones; the session transcript keeps the full body. " +
  "Pass the callId named in a `[bounded tool output: ...]` or `[stale tool output cleared: ...]` " +
  "marker. Returns one page from `offset` (default 0) up to `limit` characters " +
  "(default 8000, max 200000), with `chars` (whole stored result), `nextOffset`, and " +
  "`truncated` so you can request the next page. callIds are scoped to this session.";

export const readToolResultParameters = {
  callId: Type.String({
    description: "Tool call id named in the elided or bounded tool-output marker.",
  }),
  offset: Type.Optional(
    Type.Number({ minimum: 0, description: "0-based character offset; defaults to 0." }),
  ),
  limit: Type.Optional(
    Type.Number({
      minimum: 1,
      description: "Maximum characters to return; defaults to 8000, max 200000.",
    }),
  ),
};
