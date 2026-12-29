import { useEffect, useRef, useState } from 'react';
import { parentOf } from './format';
import type { FileEntry } from './rpc';
import { canMoveTo, movableEntry } from './tree-move';

const dragType = 'application/x-pi-file-manager-tree-move';
type Source = { entry: FileEntry; revision: number };

export function useExplorerMoves(directories: ReadonlyMap<string, { entries?: FileEntry[] }>, revision: number, enabled: boolean,
  move: (entry: FileEntry, directory: string) => Promise<boolean>) {
  const [drag, setDrag] = useState<(Source & { token: string }) | null>(null);
  const [cut, setCut] = useState<Source | null>(null);
  const indexes = useRef(new WeakMap<FileEntry[], Map<string, FileEntry>>());
  const lookup = (path: string) => {
    const entries = directories.get(parentOf(path))?.entries;
    if (!entries) return undefined;
    let index = indexes.current.get(entries);
    if (!index) {
      index = new Map(entries.map(entry => [entry.path, entry]));
      indexes.current.set(entries, index);
    }
    return index.get(path);
  };
  const current = (source: Source | null) => {
    if (!source || source.revision !== revision) return null;
    const entry = lookup(source.entry.path);
    if (!entry || !movableEntry(entry) || entry.isDirectory !== source.entry.isDirectory) return null;
    if (entry.isDirectory) return entry.directoryId === source.entry.directoryId ? entry : null;
    return entry.mtimeMs === source.entry.mtimeMs && entry.size === source.entry.size ? entry : null;
  };
  const dragged = enabled ? current(drag) : null;
  const pending = current(cut);
  useEffect(() => {
    if (drag && !dragged) setDrag(null);
    if (cut && !pending) setCut(null);
  }, [drag, dragged, cut, pending]);
  useEffect(() => {
    if (!drag) return;
    const end = () => setDrag(null);
    window.addEventListener('dragend', end, true);
    window.addEventListener('drop', end);
    return () => {
      window.removeEventListener('dragend', end, true);
      window.removeEventListener('drop', end);
    };
  }, [drag]);
  const canPaste = (target: FileEntry | null) => enabled && !!pending && canMoveTo(pending, target);
  return {
    enabled, dragged, pending, lookup, canPaste,
    toggleCut(entry: FileEntry) {
      if (enabled && movableEntry(entry)) setCut(pending?.path === entry.path ? null : { entry, revision });
    },
    cancelCut() { setCut(null); },
    async paste(target: FileEntry | null) {
      if (pending && canPaste(target) && await move(pending, target?.path ?? '')) {
        setCut(latest => latest === cut ? null : latest);
      }
    },
    start(transfer: DataTransfer, entry: FileEntry, reference = false) {
      if (!enabled || !movableEntry(entry)) return false;
      const token = crypto.randomUUID();
      transfer.effectAllowed = reference ? 'copyMove' : 'move';
      transfer.setData(dragType, token);
      setDrag({ entry, revision, token });
      return true;
    },
    accepts(transfer: DataTransfer, target: FileEntry | null) {
      return !!dragged && transfer.types.includes(dragType) && canMoveTo(dragged, target);
    },
    drop(transfer: DataTransfer, target: FileEntry | null) {
      setDrag(null);
      if (dragged && transfer.getData(dragType) === drag?.token && canMoveTo(dragged, target)) {
        void move(dragged, target?.path ?? '');
      }
    },
  };
}
