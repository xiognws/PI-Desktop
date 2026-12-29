import { useReducer, useRef } from 'react';
import type { TabEditorSnapshot } from './editor';
import type { OpenFile } from './openFile';
import type { ViewerMode } from './viewers';
import { selectionAfterClose } from './pane';

type Tab = { file: OpenFile; dirty: boolean; changed: boolean; mode?: ViewerMode; editor?: TabEditorSnapshot; preview?: boolean };
/** Visual order is independent of recent visits and of the browser-style trail. */
export function useDocumentTabs() {
  const store = useRef(new Map<string, Tab>());
  const drafts = useRef(new Map<string, { tabs: Tab[]; active: string | null }>());
  const key = useRef<string | null>(null);
  const recent = useRef<string[]>([]);
  const closed = useRef<string[]>([]);
  const trail = useRef<string[]>([]);
  const cursor = useRef(-1);
  const visit = (path: string, destination?: number) => {
    recent.current = [path, ...recent.current.filter(p => p !== path)].slice(0, 100);
    closed.current = closed.current.filter(p => p !== path);
    if (destination !== undefined && trail.current[destination] === path) cursor.current = destination;
    else if (trail.current[cursor.current] !== path) {
      trail.current = [...trail.current.slice(0, cursor.current + 1), path].slice(-100);
      cursor.current = trail.current.length - 1;
    }
  };
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const api = useRef({
    get active() { return key.current === null ? undefined : store.current.get(key.current); },
    get tabs() { return [...store.current.values()]; },
    get(path: string) { return store.current.get(path); },
    get recent() { return recent.current; },
    get lastClosed() { return closed.current.at(-1); },
    neighbor(step: number) {
      const index = cursor.current + step;
      const path = trail.current[index];
      return path ? { path, index } : undefined;
    },
    reorder(from: string, to: string) {
      if (from === to || !store.current.has(from) || !store.current.has(to)) return;
      const tabs = [...store.current];
      const target = tabs.findIndex(([p]) => p === to);
      const [moved] = tabs.splice(tabs.findIndex(([p]) => p === from), 1);
      tabs.splice(target, 0, moved);
      store.current = new Map(tabs);
      redraw();
    },
    park(directory: string) {
      const tabs = [...store.current.values()].filter(tab => tab.dirty);
      if (!tabs.length) return false;
      drafts.current.set(directory, { tabs, active: key.current });
      return true;
    },
    hasDrafts(directory: string) { return drafts.current.has(directory); },
    restore(directory: string) {
      const saved = drafts.current.get(directory);
      if (!saved) return;
      drafts.current.delete(directory);
      store.current = new Map(saved.tabs.map(tab => [tab.file.path, tab]));
      key.current = saved.active && store.current.has(saved.active) ? saved.active : saved.tabs[0].file.path;
      visit(key.current);
      redraw();
    },
    clear() {
      store.current.clear(); key.current = null; recent.current = []; closed.current = [];
      trail.current = []; cursor.current = -1; redraw();
    },
    load(file: OpenFile, preview = false, destination?: number, background = false) {
      const old = store.current.get(file.path);
      if (!old && preview) {
        // Only evict after the replacement read succeeded. Never evict a draft.
        for (const [path, tab] of store.current) if (tab.preview && !tab.dirty) store.current.delete(path);
      }
      store.current.set(file.path, { file, dirty: false, changed: false, mode: old?.mode, preview: old ? old.preview : preview });
      key.current = file.path;
      if (!background) visit(file.path, destination);
      redraw();
    },
    activate(path: string, destination?: number) {
      if (store.current.has(path)) { key.current = path; visit(path, destination); redraw(); }
    },
    patch(path: string, value: Partial<Tab>) {
      const tab = store.current.get(path);
      if (tab) { Object.assign(tab, value); if (value.dirty) tab.preview = false; redraw(); }
    },
    remove(paths: string[], remember = false) {
      if (!paths.length) return;
      const previous = key.current;
      key.current = selectionAfterClose([...store.current.keys()], previous, new Set(paths));
      for (const path of paths) {
        if (store.current.delete(path) && remember) closed.current = [...closed.current, path].slice(-20);
      }
      if (previous !== key.current && key.current) visit(key.current);
      redraw();
    },
    move(from: string, to: string) {
      const remap = (p: string) => p === from || p.startsWith(from + '/') ? to + p.slice(from.length) : p;
      recent.current = recent.current.map(remap);
      closed.current = closed.current.map(remap);
      trail.current = trail.current.map(remap);
      store.current = new Map([...store.current].map(([p, tab]) => {
        const next = remap(p); if (p !== next) tab.file = { ...tab.file, path: next };
        return [next, tab];
      }));
      if (key.current !== null) key.current = remap(key.current); redraw();
    },
    noteChanges(paths: string[], stale: boolean) {
      for (const [p, tab] of store.current) if (p !== key.current && !/^(?:[a-z]:[\\/]|[\\/])/i.test(p) && (stale || paths.includes(p))) tab.changed = true;
    },
  });
  return api.current;
}
