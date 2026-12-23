import type { WorkspaceDiff } from "@pi-desktop/shared";

/** The checkout's line totals, ready to paint. */
export type GitLineStats = { additions: number; deletions: number; files: number };

/**
 * Turn one workspace diff into the row's totals.
 *
 * Only tracked changes count. `workspaceDiff` also lists untracked files (each
 * read with `--no-index`), and those are deliberately left out here: a new file
 * is not an edit of this branch, and counting them would report a fresh module
 * as thousands of added lines that no review round contains. The row answers the
 * same question `git diff` does, so the two can be compared.
 *
 * Pure on purpose: the store around it owns caching and in-flight coalescing,
 * which is a different question and a different test.
 */
export function totalsOfDiff(diff: WorkspaceDiff): GitLineStats | null {
  if (!diff.repo || diff.clean) return null;
  let additions = 0;
  let deletions = 0;
  let files = 0;
  for (const file of diff.files) {
    if (file.status === "untracked") continue;
    additions += file.additions;
    deletions += file.deletions;
    files += 1;
  }
  return files > 0 ? { additions, deletions, files } : null;
}
