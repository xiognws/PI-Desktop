import { useSyncExternalStore } from "react";
import type { WorkspaceDiff } from "@pi-workspace/shared";
import { api } from "./api";

/**
 * The working tree's line totals, read once per project.
 *
 * A checkout is a property of the project, not of the conversation that
 * happens to be open: every session under `D:/Code/app` describes the same
 * git state. Reading it per composer meant one `git` spawn per mounted bar,
 * a blank row while a freshly mounted bar waited for its own answer, and —
 * because each instance kept its own copy — two sessions of the same project
 * able to disagree. This store is the single owner of those numbers.
 *
 * One entry per project path. The entry outlives session switches, so switching
 * back to a project paints its last known totals immediately and then refreshes
 * in the background; nothing is dropped while a request is in flight. Requests
 * for the same project are coalesced, and a settled turn, window focus or a
 * visibility change invalidates the entry instead of each subscriber asking.
 *
 * Only tracked changes are counted — the same set `workspaceDiff` already
 * reports. Untracked files are deliberately left out.
 */

export type GitLineStats = { additions: number; deletions: number; files: number };

type Entry = {
  /** Identity of the project this entry describes, for remote hosts too. */
  key: string;
  stats: GitLineStats | null;
  /** The session whose host answers for this project; refreshed on demand. */
  sessionId?: string;
  inflight: Promise<void> | null;
  /** Dirty again since the last read started; refresh once it settles. */
  stale: boolean;
};

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function totalsOf(diff: WorkspaceDiff): GitLineStats | null {
  if (!diff.repo || diff.clean) return null;
  let additions = 0;
  let deletions = 0;
  for (const file of diff.files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { additions, deletions, files: diff.files.length };
}

function entryFor(key: string, sessionId?: string): Entry {
  let entry = entries.get(key);
  if (!entry) {
    entry = { key, stats: null, sessionId, inflight: null, stale: false };
    entries.set(key, entry);
  } else if (sessionId) {
    entry.sessionId = sessionId;
  }
  return entry;
}

async function read(entry: Entry): Promise<void> {
  try {
    const diff = await api.workspaceDiff(entry.sessionId);
    // A project that is no longer tracked (window closed, project removed)
    // must not resurrect its totals when a slow answer lands.
    if (!entries.has(entry.key)) return;
    entry.stats = totalsOf(diff);
  } catch {
    if (!entries.has(entry.key)) return;
    // Keep the last known totals rather than blanking the row on a transient
    // git failure; a real change arrives with the next invalidation.
  }
}

function run(entry: Entry): Promise<void> {
  if (entry.inflight) {
    entry.stale = true;
    return entry.inflight;
  }
  entry.stale = false;
  entry.inflight = read(entry).finally(() => {
    entry.inflight = null;
    emit();
    if (entry.stale && entries.has(entry.key)) void run(entry);
  });
  return entry.inflight;
}

/**
 * Mark a project's totals stale and re-read them. Idempotent: calls made while
 * a read is in flight collapse into one follow-up read.
 */
export function refreshGitStats(key: string, sessionId?: string): void {
  if (!key) return;
  const entry = entryFor(key, sessionId);
  void run(entry);
}

/** The cached totals for a project, or null when none were read yet. */
export function getGitStats(key: string): GitLineStats | null {
  return entries.get(key)?.stats ?? null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Subscribe to one project's totals.
 *
 * `key` is the project identity, not the session: two sessions of the same
 * project receive the same stored object, so they cannot drift apart. Pass an
 * empty key for a temporary chat, which has no checkout to describe.
 */
export function useGitLineStats(key: string): GitLineStats | null {
  return useSyncExternalStore(
    subscribe,
    () => getGitStats(key),
    () => null,
  );
}

/** Test seam: forget every cached project. */
export function resetGitStatsCache(): void {
  entries.clear();
  emit();
}
