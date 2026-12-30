/**
 * One-shot migration of the `axc00.project-knowledge` plugin's store into the
 * host knowledge base.
 *
 * The plugin keeps project notes as markdown under `<project>/.workflow/knowhow`.
 * The knowledge page reads the host's SQLite tables instead, so without this
 * step a project that had notes in the plugin would look empty — and the two
 * stores would silently drift. The import runs once per project scope:
 *
 *   1. ask the host to ingest every `.workflow/knowhow/*.md` (idempotent: the
 *      content digest makes a re-run skip rather than duplicate);
 *   2. verify the books agree — the number of entries the scope now holds must
 *      account for every file, imported or already present;
 *   3. only after that verification passes, disable the plugin so there is one
 *      writer again.
 *
 * Step 3 never runs on a partial import: leaving the plugin enabled is the safe
 * failure, because the notes are still readable there. `state` is persisted so a
 * finished migration is not retried on every page open.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "../../lib/api";

const PLUGIN_ID = "axc00.project-knowledge";
const STORAGE_PREFIX = "knowledge.knowhowMigration.";

export type KnowhowMigrationState =
  | { status: "idle" }
  | { status: "running" }
  | { status: "done"; imported: number; skipped: number }
  | { status: "partial"; imported: number; skipped: number; failed: string[] }
  | { status: "absent" }
  | { status: "failed"; reason: string };

/** Import summary as the host reports it. */
type ImportSummary = {
  imported?: number;
  skipped?: number;
  failed?: string[];
  missing?: boolean;
};

function readDone(projectId: string): boolean {
  try {
    return window.localStorage.getItem(STORAGE_PREFIX + projectId) === "done";
  } catch {
    // A blocked storage API must not break the page; treat it as not migrated
    // and let the host's digest dedupe make the repeat import harmless.
    return false;
  }
}

export function useKnowhowMigration(projectId: string, projectPath: string) {
  const [state, setState] = useState<KnowhowMigrationState>({ status: "idle" });
  // Guards against the effect re-entering while an import is in flight.
  const running = useRef(false);

  const run = useCallback(async () => {
    if (!projectId || !projectPath || running.current) return;
    if (readDone(projectId)) {
      setState({ status: "idle" });
      return;
    }
    running.current = true;
    setState({ status: "running" });
    try {
      const summary = (await api.knowledgeCall("knowledge.import.knowhow", {
        scope: "project",
        projectId,
        projectPath,
      })) as ImportSummary;

      if (summary.missing) {
        // No plugin store for this project: nothing to migrate, and the plugin
        // has nothing to show either, so it can go.
        await disablePluginOnce(projectId);
        setState({ status: "absent" });
        return;
      }

      const imported = summary.imported ?? 0;
      const skipped = summary.skipped ?? 0;
      const failed = summary.failed ?? [];
      if (failed.length > 0) {
        // Keep the plugin enabled: some notes exist only there.
        setState({ status: "partial", imported, skipped, failed });
        return;
      }

      await disablePluginOnce(projectId);
      setState({ status: "done", imported, skipped });
    } catch (cause) {
      setState({
        status: "failed",
        reason: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      running.current = false;
    }
  }, [projectId, projectPath]);

  useEffect(() => {
    void run();
  }, [run]);

  return { state, retry: run };
}

/**
 * Disable the plugin once its notes are safely in the knowledge base.
 *
 * Disabling an already-disabled plugin is not an error the user needs to see, so
 * a failure here only means the plugin stays visible — the data is correct
 * either way.
 */
async function disablePluginOnce(projectId: string) {
  try {
    await api.disablePlugin(PLUGIN_ID);
  } catch {
    // Leave the plugin enabled; the import itself already succeeded.
  }
  try {
    window.localStorage.setItem(STORAGE_PREFIX + projectId, "done");
  } catch {
    // Non-fatal.
  }
}
