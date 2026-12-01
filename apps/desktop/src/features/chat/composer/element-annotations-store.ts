import { create } from "zustand";
import type { Annotation } from "@pi-workspace/shared";

/**
 * Elements the user pointed at in this session (G14, ADR 0423).
 *
 * Kept out of the central app store on purpose: this is one feature's scratch
 * state, not application state. It lives per session and survives sending a
 * message — that is the point, since the same button usually gets fixed, then
 * checked, then asked about again. It does not survive a restart; a pick that
 * outlives the page it came from addresses a selector that may no longer exist.
 */

/** Elements kept per session before the oldest is dropped. */
export const MAX_ELEMENTS_PER_SESSION = 20;

const sameElement = (a: Annotation, b: Annotation): boolean =>
  a.url === b.url && a.selector === b.selector;

type ElementAnnotationState = {
  bySession: Record<string, Annotation[]>;
  /** Most recent first; the same element on the same page moves to the front. */
  record: (sessionId: string, annotation: Annotation) => void;
  forget: (sessionId: string, annotation: Annotation) => void;
  clear: (sessionId: string) => void;
};

export const useElementAnnotations = create<ElementAnnotationState>((set) => ({
  bySession: {},
  record: (sessionId, annotation) =>
    set((state) => {
      const existing = state.bySession[sessionId] ?? [];
      const without = existing.filter((entry) => !sameElement(entry, annotation));
      const next = [annotation, ...without].slice(0, MAX_ELEMENTS_PER_SESSION);
      if (next.length === existing.length && sameElement(existing[0] ?? annotation, annotation)) {
        return state;
      }
      return { bySession: { ...state.bySession, [sessionId]: next } };
    }),
  forget: (sessionId, annotation) =>
    set((state) => {
      const existing = state.bySession[sessionId];
      if (!existing) return state;
      const next = existing.filter((entry) => !sameElement(entry, annotation));
      if (next.length === existing.length) return state;
      return { bySession: { ...state.bySession, [sessionId]: next } };
    }),
  clear: (sessionId) =>
    set((state) => {
      if (!(sessionId in state.bySession)) return state;
      const bySession = { ...state.bySession };
      delete bySession[sessionId];
      return { bySession };
    }),
}));

/**
 * One empty list, shared.
 *
 * A selector that returns a fresh `[]` hands `useSyncExternalStore` a new snapshot on
 * every read, so React re-renders forever and dies with "Maximum update depth exceeded"
 * (minified #185). That is exactly what happened when this feature first shipped: the
 * composer mounts at boot, asked for the elements of a session that had none, and got a
 * new array each time.
 */
const NO_ELEMENTS: readonly Annotation[] = Object.freeze([]);

/** The elements recorded for a session, most recent first. */
export function elementsForSession(
  state: ElementAnnotationState,
  sessionId: string | undefined,
): Annotation[] {
  if (!sessionId) return NO_ELEMENTS as Annotation[];
  return (state.bySession[sessionId] ?? NO_ELEMENTS) as Annotation[];
}
