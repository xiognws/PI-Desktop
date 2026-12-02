import assert from "node:assert/strict";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

/*
 * The turn's work is inline now, so the old top-level fold row (`turn-process`,
 * hairline header, turn rail) is gone. These cases guard the replacement: the
 * narration wrapper, and the fact that no standing fold row came back.
 */

const stylesSource = await loadStyles();

test("the turn body is a narration column, not a top-level fold row", () => {
  const narration = stylesSource.match(/\.turn-narration \{([^}]*)\}/)?.[1];
  assert.ok(narration);
  assert.match(narration, /flex-direction:\s*column;/);
  assert.match(narration, /width:\s*100%;/);
  // Finished narration reads in secondary ink to stay distinct from the answer.
  assert.match(
    stylesSource,
    /\.turn-narration > \.assistant-turn-fragment \{[^}]*color:\s*var\(--ds-text-secondary\);/,
  );
  // The released top-level fold is removed, header and rail with it.
  assert.doesNotMatch(stylesSource, /\.turn-process\b/);
  assert.doesNotMatch(stylesSource, /\.turn-process-body/);
});

test("nested group headers keep their hover fill and composition label", () => {
  assert.match(
    stylesSource,
    /\.tool-activity-header:hover \{[\s\S]*?background:\s*var\(--ds-bg-hover\);/,
  );
  // A grouped body still indents its child rows by 12px.
  const groupedBody = stylesSource.match(
    /\.process-activity-group\.grouped > \.process-activity-body \{([^}]*)\}/,
  )?.[1];
  assert.ok(groupedBody);
  assert.match(groupedBody, /padding-inline-start:\s*12px;/);
});

test("the group rail stays in the 12px gutter", () => {
  const groupRail = stylesSource.match(
    /\.process-activity-body > \.disclosure-collapse-rail \{([^}]*)\}/,
  )?.[1];
  assert.ok(groupRail);
  assert.match(groupRail, /left:\s*-12px;/);
  assert.match(groupRail, /width:\s*14px;/);
});
