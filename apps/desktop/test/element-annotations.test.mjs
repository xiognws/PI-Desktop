/**
 * The elements a session keeps (G14, ADR 0423).
 *
 * The list outlives the message on purpose: the same element comes back — fixed,
 * then checked, then asked about again. What it must not do is grow without bound,
 * or hold the same element twice.
 */
import assert from "node:assert/strict";
import test from "node:test";

const { useElementAnnotations, elementsForSession, MAX_ELEMENTS_PER_SESSION } = await import(
  "../src/features/chat/composer/element-annotations-store.ts"
);

const annotation = (selector, url = "http://localhost:5173/app") => ({
  selector,
  tag: "button",
  label: selector,
  text: "Save",
  box: { x: 0, y: 0, width: 10, height: 10 },
  style: {},
  url,
});

const session = (state, id) => elementsForSession(state, id).map((entry) => entry.selector);

test("an element is recorded once, most recent first", () => {
  const store = useElementAnnotations.getState();
  store.clear("s1");
  store.record("s1", annotation("button.a"));
  store.record("s1", annotation("button.b"));
  assert.deepEqual(session(useElementAnnotations.getState(), "s1"), ["button.b", "button.a"]);

  // Picking the first one again moves it to the front rather than duplicating it.
  useElementAnnotations.getState().record("s1", annotation("button.a"));
  assert.deepEqual(session(useElementAnnotations.getState(), "s1"), ["button.a", "button.b"]);
});

test("the same selector on another page is another element", () => {
  const store = useElementAnnotations.getState();
  store.clear("s2");
  store.record("s2", annotation("button.a"));
  store.record("s2", annotation("button.a", "http://localhost:5173/other"));
  assert.equal(elementsForSession(useElementAnnotations.getState(), "s2").length, 2);
});

test("a session keeps a bounded list, dropping the oldest", () => {
  const store = useElementAnnotations.getState();
  store.clear("s3");
  for (let index = 0; index < MAX_ELEMENTS_PER_SESSION + 5; index += 1) {
    useElementAnnotations.getState().record("s3", annotation(`button.row-${index}`));
  }
  const kept = elementsForSession(useElementAnnotations.getState(), "s3");
  assert.equal(kept.length, MAX_ELEMENTS_PER_SESSION);
  assert.equal(kept[0].selector, `button.row-${MAX_ELEMENTS_PER_SESSION + 4}`);
  assert.equal(kept.some((entry) => entry.selector === "button.row-0"), false);
});

test("forgetting and clearing touch only the session named", () => {
  const store = useElementAnnotations.getState();
  store.clear("s4");
  store.clear("s5");
  store.record("s4", annotation("button.a"));
  store.record("s4", annotation("button.b"));
  store.record("s5", annotation("button.c"));

  useElementAnnotations.getState().forget("s4", annotation("button.a"));
  assert.deepEqual(session(useElementAnnotations.getState(), "s4"), ["button.b"]);
  assert.deepEqual(session(useElementAnnotations.getState(), "s5"), ["button.c"]);

  useElementAnnotations.getState().clear("s4");
  assert.deepEqual(session(useElementAnnotations.getState(), "s4"), []);
  assert.deepEqual(session(useElementAnnotations.getState(), "s5"), ["button.c"]);
  assert.deepEqual(elementsForSession(useElementAnnotations.getState(), undefined), []);
});
