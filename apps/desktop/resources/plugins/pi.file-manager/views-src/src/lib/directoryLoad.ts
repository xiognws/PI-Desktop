import { invoke } from './bridge';
import { channels, type Failure, type FileEntry, type ListingBadges, type ListResponse } from './rpc';

/** Keep stable row identities on reconciliation. Include every field consumed by
 * drag safety, display and Git (including changes disappearing after a commit). */
export function reconcileEntries(old: FileEntry[] | undefined, next: FileEntry[]) {
  if (!old) return next;
  let same = old.length === next.length;
  for (let i = 0; i < next.length; i++) {
    const a = old[i], b = next[i];
    if (a && a.name === b.name && a.path === b.path && a.size === b.size && a.mtimeMs === b.mtimeMs &&
        a.isDirectory === b.isDirectory && a.directoryId === b.directoryId && a.isSymlink === b.isSymlink &&
        a.ignored === b.ignored && a.outside === b.outside &&
        (a.git === b.git || (a.git && b.git && a.git.status === b.git.status && a.git.staged === b.git.staged &&
        a.git.untracked === b.git.untracked && a.git.added === b.git.added && a.git.deleted === b.git.deleted &&
        a.git.changed === b.git.changed))) next[i] = a;
    else same = false;
  }
  return same ? old : next;
}

export async function readDirectory(path: string, workspacePath: string | undefined, previous: FileEntry[] | undefined,
  current: () => boolean, publish: (entries: FileEntry[], loading: boolean) => void) {
  const entries: FileEntry[] = [];
  let cursor: string | null = null;
  let response: ListResponse | Failure;
  let ticket: string | undefined;
  do {
    response = await invoke<ListResponse | Failure>(channels.list, { path, workspacePath, paged: true, cursor, deferGit: true });
    if (!current()) return;
    if (!response.ok) return response;
    ticket ??= response.gitTicket;
    for (const entry of response.entries) entries.push(entry);
    cursor = response.nextCursor ?? null;
    if (cursor && !previous && entries.length === response.entries.length) publish(entries.slice(), true);
  } while (cursor);
  // Keep existing badges visible while a previous snapshot is being revalidated.
  if (ticket && previous) {
    const known = new Map(previous.filter(e => e.git).map(e => [e.path, e.git]));
    for (const e of entries) e.git = known.get(e.path) ?? null;
  }
  const stable = reconcileEntries(previous, entries);
  publish(stable, false);
  return { ok: true as const, entries: stable, ignoreActive: response.ignoreActive, git: response.git,
    pending: ticket ? invoke<ListingBadges | Failure>(channels.listGit, { path, workspacePath, ticket }).catch(() => null) : null };
}

export function applyBadges(entries: FileEntry[], badges: ListingBadges['badges']) {
  const changes = new Map(badges);
  return reconcileEntries(entries, entries.map(entry => {
    const git = changes.get(entry.path) ?? null;
    return entry.git === git ? entry : { ...entry, git };
  }));
}
