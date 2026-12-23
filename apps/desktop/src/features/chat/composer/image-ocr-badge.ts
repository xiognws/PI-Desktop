import type { ImageOcrStatusEvent } from "@pi-desktop/shared";
import type { ComposerFileReference } from "./model";

export type ImageOcrLabels = Record<ImageOcrStatusEvent["state"], string>;

/**
 * Chips are painted imperatively by editor.ts, so the badge is applied to the
 * live nodes after each draft/status update rather than through React markup.
 * A chip only ever picks up a status whose token maps to its own image path.
 */
export function applyImageOcrBadges(
  root: { querySelectorAll(selector: string): ArrayLike<HTMLElement> },
  images: readonly ComposerFileReference[],
  states: ReadonlyMap<string, ImageOcrStatusEvent["state"]>,
  labels: ImageOcrLabels,
): void {
  for (const chip of Array.from(root.querySelectorAll(".composer-chip[data-image]"))) {
    const token = chip.dataset.token ?? "";
    const reference = images.find((image) => image.token === token);
    const state = reference ? states.get(reference.path) : undefined;
    if (state) {
      chip.dataset.ocrStatus = state;
      chip.dataset.ocrLabel = labels[state];
    } else {
      delete chip.dataset.ocrStatus;
      delete chip.dataset.ocrLabel;
    }
  }
}
