import { useEffect, useState } from "react";
import type { AppFeatures } from "@pi-desktop/shared";
import { api } from "./api";

/**
 * Whether an optional feature is present in this build.
 *
 * `AppFeatures` is resolved by main from the shipped payload (the Autotest
 * workbench only exists when its service is bundled), so it is not a build-time
 * flag the renderer can evaluate itself. Every navigation surface must read the
 * same answer: one cached request per window, shared by the sidebar entry and
 * the page that gates on it. An unresolved read is `undefined` — callers hide
 * the surface rather than flashing an entry that may not exist.
 */
let cached: Promise<AppFeatures> | null = null;
let resolved: AppFeatures | null = null;
const listeners = new Set<(features: AppFeatures) => void>();

function loadFeatures(): Promise<AppFeatures> {
  if (!cached) {
    cached = api
      .getFeatures()
      .then((features) => {
        resolved = features;
        for (const listener of listeners) listener(features);
        return features;
      })
      .catch((error: unknown) => {
        // Allow a later mount to retry instead of caching a transient failure.
        cached = null;
        throw error;
      });
  }
  return cached;
}

/** Subscribe to the build's `AppFeatures`; `null` while unknown. */
export function useAppFeatures(): AppFeatures | null {
  const [features, setFeatures] = useState<AppFeatures | null>(resolved);

  useEffect(() => {
    if (resolved) {
      setFeatures(resolved);
      return;
    }
    listeners.add(setFeatures);
    void loadFeatures().catch(() => undefined);
    return () => {
      listeners.delete(setFeatures);
    };
  }, []);

  return features;
}

/** Test seam: drop the cached read so the next mount refetches. */
export function resetAppFeaturesCache(): void {
  cached = null;
  resolved = null;
  listeners.clear();
}
