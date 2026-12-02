/**
 * Placement for the transcript's in-place file preview card.
 *
 * The card floats over the conversation, anchored to the reference the reader
 * pressed. Pure geometry, kept apart from the component so the edge cases that
 * actually break a popover — a chip near the bottom or the right margin, a card
 * taller than the space below it — are unit-testable without a DOM.
 */

export const CARD_MAX_WIDTH = 760;
export const CARD_MIN_WIDTH = 320;
export const VIEWPORT_MARGIN = 12;
export const ANCHOR_GAP = 8;
const CARD_MAX_HEIGHT_RATIO = 0.7;

/** The parts of an anchor rect and a viewport this placement reads. */
export type CardAnchor = { top: number; bottom: number; left: number; width: number };
export type CardViewport = { width: number; height: number };

export type CardPlacement = {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
};

/**
 * Below the anchor when the card fits there, otherwise above it, clamped fully
 * inside the viewport. The card prefers the anchor's left edge but never runs
 * past the right margin; its height is capped so a tall file scrolls inside the
 * card instead of off screen.
 */
export function placePreviewCard(
  anchor: CardAnchor,
  cardHeight: number,
  viewport: CardViewport,
): CardPlacement {
  const width = Math.max(
    Math.min(CARD_MIN_WIDTH, viewport.width - VIEWPORT_MARGIN * 2),
    Math.min(CARD_MAX_WIDTH, anchor.width, viewport.width - VIEWPORT_MARGIN * 2),
  );
  const left = Math.min(
    Math.max(VIEWPORT_MARGIN, anchor.left),
    Math.max(VIEWPORT_MARGIN, viewport.width - width - VIEWPORT_MARGIN),
  );
  const roomBelow = viewport.height - anchor.bottom - ANCHOR_GAP - VIEWPORT_MARGIN;
  const roomAbove = anchor.top - ANCHOR_GAP - VIEWPORT_MARGIN;
  const maxHeight = Math.max(
    200,
    Math.min(
      viewport.height * CARD_MAX_HEIGHT_RATIO,
      Math.max(roomBelow, roomAbove),
    ),
  );
  // Open below only when the card actually fits there, or when there is more
  // room below than above; otherwise it flips up.
  const openBelow =
    roomBelow >= Math.min(cardHeight, maxHeight) || roomBelow >= roomAbove;
  const top = openBelow
    ? anchor.bottom + ANCHOR_GAP
    : Math.max(VIEWPORT_MARGIN, anchor.top - ANCHOR_GAP - Math.min(cardHeight, maxHeight));
  return { top, left, width, maxHeight };
}
