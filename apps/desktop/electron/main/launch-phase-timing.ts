import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Launch phase timing, written before the composition root exists.
 *
 * The launch mark goes up long before `./index` is imported, and the logger
 * itself is only constructed inside that module, so every phase ahead of it —
 * Electron readiness, storage preparation, the module graph — was invisible:
 * a slow launch had no record of where the time went. These rows land in the
 * lifecycle log with the same NDJSON shape the logger writes, so they read as
 * one timeline with `app.boot`.
 *
 * Timing only: no behaviour depends on these calls, and a failure to write is
 * swallowed — a launch must never fail because a diagnostic row could not be
 * appended.
 */
export type LaunchPhaseClock = {
  /** Milliseconds since this clock started, i.e. since the main entry ran. */
  elapsed(): number;
  /** Record one phase. `since` is the elapsed ms of the phase's start. */
  mark(phase: string, since?: number): void;
};

const startedAt = Date.now();

/**
 * Create the clock that appends to `<dataDir>/logs/app/lifecycle.log`.
 *
 * `dataDir` is resolved during the import of `./installation`, so the caller
 * must pass it in rather than let this module import it — importing anything
 * here would add to the very module graph being measured.
 */
export function createLaunchPhaseClock(dataDir: string): LaunchPhaseClock {
  const file = join(dataDir, "logs", "app", "lifecycle.log");
  const dir = join(dataDir, "logs", "app");
  let previous = 0;
  return {
    elapsed: () => Date.now() - startedAt,
    mark(phase: string, since?: number) {
      const now = Date.now() - startedAt;
      const from = since ?? previous;
      previous = now;
      const row = {
        ts: new Date().toISOString(),
        level: "info",
        channel: "app",
        category: "lifecycle",
        event: phase,
        message: phase,
        data: { elapsedMs: now, phaseMs: now - from },
      };
      try {
        mkdirSync(dir, { recursive: true });
        appendFileSync(file, `${JSON.stringify(row)}\n`, "utf8");
      } catch {
        /* A diagnostic row that cannot be written must not fail the launch. */
      }
    },
  };
}
