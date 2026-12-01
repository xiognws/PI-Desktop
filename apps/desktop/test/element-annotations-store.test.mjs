/**
 * The crash this pins: a zustand selector that returns a fresh `[]` on every read makes
 * `useSyncExternalStore` see a new snapshot each time, so React re-renders until it throws
 * "Maximum update depth exceeded" — minified as React #185, and the whole window becomes a
 * crash screen. It happened at boot, because the composer mounts immediately and asked for
 * the picked elements of a session that had none.
 */
import assert from "node:assert/strict";
import test from "node:test";

const { elementsForSession, useElementAnnotations } = await import(
  "../src/features/chat/composer/element-annotations-store.ts"
);

test("an empty element list is one shared reference, not a new array per read", () => {
  const state = useElementAnnotations.getState();

  // No session yet: the boot case that crashed.
  assert.equal(elementsForSession(state, undefined), elementsForSession(state, undefined));
  // A session with nothing recorded: same requirement.
  assert.equal(elementsForSession(state, "s-none"), elementsForSession(state, "s-none"));
  // The two fallbacks must not allocate either.
  assert.equal(
    elementsForSession(state, undefined),
    elementsForSession(state, "s-none"),
    "both empty cases share the same list",
  );
});

test("a session with elements keeps that array's identity between reads", () => {
  const annotation = { url: "https://x.test", selector: "#a", tag: "button", label: "A", text: "" };
  useElementAnnotations.getState().record("s-elements", annotation);
  const state = useElementAnnotations.getState();
  assert.equal(elementsForSession(state, "s-elements"), elementsForSession(state, "s-elements"));
  assert.equal(elementsForSession(state, "s-elements").length, 1);
  useElementAnnotations.getState().clear("s-elements");
});
