import assert from "node:assert/strict";
import test from "node:test";
import {
  ANCHOR_GAP,
  VIEWPORT_MARGIN,
  placePreviewCard,
} from "../src/lib/preview-card-placement.ts";

const viewport = { width: 1280, height: 900 };

test("a reference with room below opens the card under it", () => {
  const anchor = { top: 200, bottom: 220, left: 100, width: 160 };
  const placement = placePreviewCard(anchor, 300, viewport);
  assert.equal(placement.top, anchor.bottom + ANCHOR_GAP);
  assert.equal(placement.left, anchor.left);
  // Never wider than the max card or the viewport minus its margins.
  assert.ok(placement.width <= 760);
});

test("a reference near the bottom flips the card above it", () => {
  const anchor = { top: 820, bottom: 860, left: 400, width: 160 };
  const placement = placePreviewCard(anchor, 300, viewport);
  assert.ok(placement.top < anchor.top, "card must sit above the anchor");
  assert.ok(placement.top >= VIEWPORT_MARGIN);
});

test("a reference near the right margin keeps the card on screen", () => {
  const anchor = { top: 300, bottom: 320, left: 1240, width: 30 };
  const placement = placePreviewCard(anchor, 240, viewport);
  assert.ok(
    placement.left + placement.width <= viewport.width - VIEWPORT_MARGIN,
    "the right edge must stay inside the viewport",
  );
  assert.ok(placement.left >= VIEWPORT_MARGIN);
});

test("a tall file is capped so it scrolls inside the card, not off screen", () => {
  const anchor = { top: 120, bottom: 140, left: 200, width: 200 };
  const placement = placePreviewCard(anchor, 5000, viewport);
  assert.ok(placement.maxHeight <= viewport.height * 0.7);
  assert.ok(placement.maxHeight >= 200);
});

test("a very narrow viewport still yields a usable card width", () => {
  const anchor = { top: 100, bottom: 120, left: 10, width: 20 };
  const placement = placePreviewCard(anchor, 200, { width: 360, height: 640 });
  assert.ok(placement.width >= 0);
  assert.ok(
    placement.left + placement.width <= 360 - VIEWPORT_MARGIN,
    "card stays inside a narrow phone-width viewport",
  );
});
