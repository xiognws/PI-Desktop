import { Component, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FileEntry } from "../lib/rpc";
import { FileIcon } from "../lib/fileIcons";
import { Skeleton } from './Skeleton';
import { formatSize, parentOf } from "../lib/format";
import type { T } from "../i18n";
import { gitColor, gitGlyph, gitTitle } from "../lib/git";
import { canMoveTo, movableEntry } from "../lib/tree-move";
import type { useExplorerMoves } from "../lib/useExplorerMoves";
import { WindowList, type ListNavigation } from "./WindowList";

export type DirState = {
  loading?: boolean;
  entries?: FileEntry[];
  error?: string;
};

export type InlineEdit = {
  kind: 'newFile' | 'newFolder' | 'rename';
  parent: string;
  initialValue: string;
  label: string;
  onSubmit: (value: string) => void;
  onCancel: () => void;
};

type Props = {
  directories: Map<string, DirState>;
  expanded: Set<string>;
  selected: string | null;
  revealRevision?: number;
  showIgnored: boolean;
  /** Name filter for the already-loaded part of the tree (empty = no filter). */
  filter?: string;
  t: T;
  onToggle: (path: string) => void;
  onOpen: (entry: FileEntry) => void;
  locale?: string;
  remoteReadOnly?: boolean;
  onPreview?: (entry: FileEntry) => void;
  onRename?: (entry: FileEntry) => void;
  inlineEdit?: InlineEdit;
  onCopyPaths?: (entries: FileEntry[]) => void;
  onOpenMany?: (entries: FileEntry[]) => void;
  onSearchProject?: (query: string) => void;
  onRefreshDir: (path: string) => void;
  moves?: ReturnType<typeof useExplorerMoves>;
  onComposerFileDrag?: (entry: FileEntry) => boolean;
  onContextMenu: (event: React.MouseEvent<HTMLElement>, entry: FileEntry | null) => void;
};

type Row =
  | { kind: 'edit'; path: string; depth: number; folder: boolean }
  | { kind: "note"; path: string; depth: number; text: string; error: boolean }
  | { kind: "entry"; path: string; depth: number; entry: FileEntry };

/**
 * 把「已展开的目录链」摊平成一维行列表再渲染。
 * 树是懒加载的，屏幕内容完全由 directories + expanded 决定；摊平之后
 * 键盘导航只需要处理一个数组，比在 DOM 里上上下下简单得多。
 */
function buildRows(
  dirPath: string,
  depth: number,
  directories: Map<string, DirState>,
  expanded: Set<string>,
  showIgnored: boolean,
  t: T,
  filter: string,
  edit?: InlineEdit,
): Row[] {
  const state = directories.get(dirPath);
  const rows: Row[] = [];
  if (edit && edit.parent === dirPath && edit.kind !== 'rename') {
    rows.push({ kind: 'edit', path: dirPath, depth, folder: edit.kind === 'newFolder' });
  }
  if (state?.error || !state?.entries) {
    rows.push({ kind: 'note', path: dirPath, depth, text: state?.error || t('loading'), error: !!state?.error });
    return rows;
  }

  // Filtering never expands a folder or requests a page. Decide about ancestors
  // only after inspecting their already expanded descendants.
  for (const entry of state.entries) {
    if (!showIgnored && entry.ignored) continue;
    const path = entry.path;
    const children = entry.isDirectory && expanded.has(path)
      ? buildRows(path, depth + 1, directories, expanded, showIgnored, t, filter, edit) : [];
    if (edit?.kind === 'rename' && edit.parent === dirPath && edit.initialValue === entry.name) {
      rows.push({ kind: 'edit', path, depth, folder: entry.isDirectory });
    } else {
      if (filter && !entry.name.toLowerCase().includes(filter) && !children.some(child => child.kind !== 'note')) continue;
      rows.push({ kind: 'entry', path, depth, entry });
    }
    for (const child of children) rows.push(child);
  }
  if (!rows.length && (!filter || !depth)) {
    rows.push({ kind: 'note', path: dirPath, depth, text: filter ? t('filterEmpty') : t('empty'), error: false });
  }
  return rows;
}

const height = 27;
const useLayout = typeof window === 'undefined' ? useEffect : useLayoutEffect;
const regular = (entry: FileEntry) => !entry.isDirectory && !entry.outside && !entry.isSymlink;
const enabled = (row: Row) => row.kind === 'entry' && !row.entry.isSymlink && !row.entry.outside;
const buttonAt = (list: HTMLElement, index: number) => list.querySelector<HTMLElement>(`button[data-row-index="${index}"]`);

function nextRow(rows: Row[], index: number, step: number, minDepth = 0) {
  for (; rows[index] && rows[index].depth >= minDepth; index += step) {
    if (enabled(rows[index])) return index;
  }
  return -1;
}

function marked(name: string, needle: string) {
  if (!needle) return name;
  const match = new RegExp(`(${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig');
  return name.split(match).map((part, i) => i % 2
    ? <mark key={i} style={{ color: 'inherit', background: 'color-mix(in srgb, var(--accent) 32%, transparent)' }}>{part}</mark>
    : part);
}

type ViewProps = {
  list: React.RefObject<HTMLDivElement>;
  navigation: React.RefObject<ListNavigation>;
  rows: Row[];
  needle: string;
  selected: string | null;
  children: React.ReactNode;
};
type Anchor = { path?: string; offset: number; scroll: number; focus?: string };

// Read the *old* DOM before React removes focused buttons or clamps scrollTop.
// WindowList owns the virtual range; only ask it to mount off-screen targets.
class TreeViewport extends Component<ViewProps> {
  saved?: Anchor;

  getSnapshotBeforeUpdate(prev: ViewProps): Anchor | null {
    const list = prev.list.current;
    if (!list || prev.rows === this.props.rows) return null;
    const top = list.getBoundingClientRect().top;
    const first = Array.from(list.querySelectorAll<HTMLElement>('button[data-row-index]'))
      .find(node => node.getBoundingClientRect().bottom > top);
    const active = document.activeElement as HTMLElement | null;
    return { path: first?.dataset.path, offset: first ? first.getBoundingClientRect().top - top : 0,
      scroll: list.scrollTop, focus: list.contains(active) ? active?.closest<HTMLElement>('[data-path]')?.dataset.path : undefined };
  }

  componentDidUpdate(prev: ViewProps, _: unknown, snapshot: Anchor | null) {
    const { rows, needle, selected, navigation } = this.props;
    const list = this.props.list.current;
    if (!snapshot || !list) return;
    if (needle && !prev.needle) this.saved = snapshot;
    const restoring = !needle && !!prev.needle;
    const anchor = restoring && this.saved ? this.saved : snapshot;
    if (restoring) this.saved = undefined;
    if (selected && selected !== prev.selected && rows.some(row => row.path === selected)) return;
    const index = rows.findIndex(row => row.kind === 'entry' && row.path === anchor.path);
    const element = buttonAt(list, index);
    if (needle !== prev.needle && needle) list.scrollTop = 0;
    else if (element) list.scrollTop += element.getBoundingClientRect().top - list.getBoundingClientRect().top - anchor.offset;
    else list.scrollTop = index >= 0 ? index * height - anchor.offset : anchor.scroll;
    // A scroll event may arrive only after the next commit. Re-measure now so
    // clearing a short filter cannot leave the virtual window at the old range.
    if (needle !== prev.needle && needle) navigation.current?.reveal(0, false);
    else if ((restoring || !element) && index >= 0 && list.clientHeight >= height * 2) {
      navigation.current?.reveal(Math.min(index + (anchor.offset < 0 ? 1 : 0), rows.length - 1), false);
    }

    if (document.activeElement !== document.body && document.activeElement !== list) return;
    // After a context-menu deletion the confirmation dialog has already unmounted.
    // Do not take focus from a filter input, editor or any other live control.
    const removed = !needle && prev.selected && prev.rows.some(row => row.path === prev.selected)
      && !rows.some(row => row.path === prev.selected) ? prev.selected : undefined;
    const path = snapshot.focus || (restoring ? anchor.focus : removed);
    if (!path) return;
    let target = rows.findIndex(row => enabled(row) && row.path === path);
    if (target < 0) {
      const old = prev.rows.findIndex(row => row.path === path);
      const parent = parentOf(path);
      target = rows.findIndex((row, i) => enabled(row) && row.path === parent && rows[i + 1]?.depth !== row.depth + 1);
      if (target < 0) {
        // A refresh can remove several siblings (or a whole expanded subtree).
        // Prefer a surviving neighbour from the previous order over a stale index.
        const positions = new Map<string, number>();
        rows.forEach((row, i) => { if (enabled(row)) positions.set(row.path, i); });
        for (let i = old + 1; target < 0 && i < prev.rows.length; i++) {
          if (enabled(prev.rows[i])) target = positions.get(prev.rows[i].path) ?? -1;
        }
        for (let i = old - 1; target < 0 && i >= 0; i--) {
          if (enabled(prev.rows[i])) target = positions.get(prev.rows[i].path) ?? -1;
        }
        if (target < 0) target = nextRow(rows, 0, 1);
      }
    }
    if (target < 0) return;
    const button = buttonAt(list, target);
    if (button) button.focus({ preventScroll: button.dataset.path === path });
    else navigation.current?.reveal(target, true);
  }

  render() { return this.props.children; }
}

function EditRow({ edit, row, draft, zh }: { edit: InlineEdit; row: Extract<Row, { kind: 'edit' }>;
  draft: { value: string; started: boolean }; zh: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  useLayout(() => {
    const node = input.current;
    if (!node || draft.started) return;
    draft.started = true;
    node.focus({ preventScroll: true });
    const dot = node.value.lastIndexOf('.');
    node.setSelectionRange(0, !row.folder && dot > 0 ? dot : node.value.length);
  }, [draft, row.folder]);
  const submit = () => edit.onSubmit(draft.value);
  return <div className="tree-row" data-path={edit.kind === 'rename' ? row.path : undefined} data-inline-edit={edit.kind}
    style={{ paddingLeft: 6 + row.depth * 14, paddingRight: 3 }} onContextMenu={event => event.stopPropagation()}>
    <input ref={input} aria-label={edit.label} placeholder={edit.label} defaultValue={draft.value}
      style={{ flex: 1, minWidth: 0, height: 22, border: '1px solid var(--accent)', borderRadius: 4, paddingInline: 4, background: 'var(--surface)', color: 'var(--fg)' }}
      onChange={event => { draft.value = event.target.value; }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Enter' || event.key === 'Escape') {
          event.preventDefault();
          if (event.key === 'Enter') submit(); else edit.onCancel();
        }
      }} />
    <button type="button" aria-label={zh ? '确认' : 'Confirm'} onClick={submit}>✓</button>
    <button type="button" aria-label={zh ? '取消' : 'Cancel'} onClick={edit.onCancel}>×</button>
  </div>;
}

export function Tree({
  directories,
  expanded,
  selected,
  revealRevision,
  showIgnored,
  filter = "",
  t,
  onToggle,
  onOpen,
  locale, remoteReadOnly, onPreview, onRename, inlineEdit, onCopyPaths, onOpenMany, onSearchProject,
  onRefreshDir,
  moves,
  onComposerFileDrag,
  onContextMenu,
}: Props) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const navigation = useRef<ListNavigation | null>(null);
  const needle = filter.trim().toLowerCase();
  const zh = /^zh/i.test(locale ?? '');
  const edit = remoteReadOnly ? undefined : inlineEdit;
  const editKey = JSON.stringify([edit?.kind, edit?.parent, edit?.initialValue]);
  const draft = useMemo(() => ({ value: edit?.initialValue ?? '', started: false }), [editKey]);
  const rows = useMemo(
    () => buildRows('', 0, directories, expanded, showIgnored, t, needle, edit),
    [directories, expanded, showIgnored, t, needle, editKey],
  );
  const dragged = remoteReadOnly ? null : moves?.dragged;
  const [highlight, setHighlight] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [speed, setSpeed] = useState(0);
  const resetDrag = () => { setSpeed(0); setHighlight(null); setBlocked(null); };
  useEffect(() => {
    if (!dragged) resetDrag();
    if (!dragged || !highlight || speed || expanded.has(highlight)) return;
    const timer = window.setTimeout(() => onToggle(highlight), 650);
    return () => window.clearTimeout(timer);
  }, [dragged, highlight, expanded, onToggle, speed]);
  useEffect(() => {
    if (!dragged || !speed) return;
    const timer = window.setInterval(() => {
      const list = listRef.current;
      if (list) list.scrollTop += speed;
    }, 25);
    return () => window.clearInterval(timer);
  }, [speed, dragged]);

  const destination = (event: React.DragEvent<HTMLDivElement>) => {
    const node = event.target as Element;
    const index = node.closest<HTMLElement>('[data-row-index]')?.dataset.rowIndex;
    const row = index === undefined ? null : rows[Number(index)];
    const root = node === event.currentTarget || !!node.closest('[data-root-drop]');
    const note = node.closest<HTMLElement>('[data-note-path]')?.dataset.notePath;
    const target = root ? null : row?.kind === 'entry' ? row.entry : note ? moves?.lookup(note) : undefined;
    const allowed = dragged && target !== undefined && moves?.accepts(event.dataTransfer, target);
    return { target: allowed ? target : undefined, blocked: !allowed && dragged && target !== undefined ? target?.path ?? '' : null };
  };

  // Reveal a new external selection once, including one waiting for its ancestors
  // to load. A refresh changing its index is not a new locate request.
  const pending = useRef(selected);
  const revealedEdit = useRef<string>();
  useLayout(() => { pending.current = selected; }, [selected, revealRevision]);
  useLayout(() => {
    const editing = edit && rows.findIndex(row => row.kind === 'edit');
    if (!edit) revealedEdit.current = undefined;
    if (editing !== undefined && editing >= 0) {
      if (revealedEdit.current === editKey) return;
      revealedEdit.current = editKey;
      pending.current = null;
      navigation.current?.reveal(editing, false);
      listRef.current?.querySelector('[data-inline-edit]')?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (!pending.current) return;
    const index = rows.findIndex(row => row.kind === 'entry' && row.path === pending.current);
    if (index < 0) return;
    pending.current = null;
    navigation.current?.reveal(index, false);
    if (listRef.current) buttonAt(listRef.current, index)?.scrollIntoView({ block: 'nearest' });
  }, [selected, rows, revealRevision]);

  const multi = !remoteReadOnly && !!(onCopyPaths || onOpenMany);
  const [picks, setPicks] = useState(new Set<string>());
  const pivot = useRef<string | null>(null);
  const picked = useMemo(() => !multi || !picks.size ? [] : rows.flatMap(row =>
    row.kind === 'entry' && regular(row.entry) && picks.has(row.path) ? [row.entry] : []), [rows, picks, multi]);
  useEffect(() => {
    if (picked.length !== picks.size) setPicks(new Set(picked.map(entry => entry.path)));
  }, [picked, picks]);
  const clear = () => { pivot.current = null; if (picks.size) setPicks(new Set()); };
  useLayout(() => {
    if (selected !== pivot.current && selected) clear();
  }, [selected]);
  const escape = (event: React.KeyboardEvent) => {
    if (event.key !== 'Escape' || !picks.size || event.nativeEvent.isComposing) return;
    event.preventDefault(); event.stopPropagation(); clear();
  };
  const select = (index: number, range: boolean, additive: boolean) => {
    const path = rows[index].path;
    const start = rows.findIndex(row => row.path === (pivot.current ?? selected) && row.kind === 'entry' && regular(row.entry));
    const next = new Set(additive ? picks : []);
    if (!picks.size && start >= 0 && start !== index) next.add(rows[start].path);
    if (range && start >= 0) {
      pivot.current = rows[start].path;
      for (let i = Math.min(start, index); i <= Math.max(start, index); i++) {
        const row = rows[i];
        if (row.kind === 'entry' && regular(row.entry)) next.add(row.path);
      }
    } else {
      if (next.has(path)) next.delete(path); else next.add(path);
      pivot.current = path;
    }
    setPicks(next);
  };
  const focusRow = (index: number) => {
    if (index < 0 || !listRef.current) return;
    const button = buttonAt(listRef.current, index);
    if (button) button.focus();
    else navigation.current?.reveal(index, true);
  };

  const activate = (row: Row) => {
    if (row.kind !== 'entry') return;
    clear();
    if (regular(row.entry)) pivot.current = row.path;
    if (row.entry.isDirectory) onToggle(row.entry.path);
    else onOpen(row.entry);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>, index: number, row: Row) => {
    if (event.altKey || event.nativeEvent.isComposing) return;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusRow(nextRow(rows, index + 1, 1));
        return;
      case "ArrowUp":
        event.preventDefault();
        focusRow(nextRow(rows, index - 1, -1));
        return;
      case "Home":
        event.preventDefault();
        focusRow(nextRow(rows, 0, 1));
        return;
      case "End":
        event.preventDefault();
        focusRow(nextRow(rows, rows.length - 1, -1));
        return;
      case "Enter":
      case " ":
        event.preventDefault();
        activate(row);
        return;
      case 'F2':
        if (row.kind === 'entry' && onRename && !remoteReadOnly && movableEntry(row.entry)) {
          event.preventDefault(); clear(); onRename(row.entry);
        }
        return;
      case 'ArrowRight':
        event.preventDefault();
        if (row.kind === 'entry' && row.entry.isDirectory) {
          if (!expanded.has(row.path)) onToggle(row.path);
          else focusRow(nextRow(rows, index + 1, 1, row.depth + 1));
        }
        return;
      case 'ArrowLeft':
        event.preventDefault();
        if (row.kind === 'entry' && row.entry.isDirectory && expanded.has(row.path)) onToggle(row.path);
        else focusRow(rows.findIndex(item => enabled(item) && item.path === parentOf(row.path)));
        return;
      default:
    }
  };

  return (
    <>
    {!!picked.length && <div role="toolbar" aria-label={zh ? '批量操作' : 'Selection actions'} onKeyDown={escape}
      className="flex flex-wrap items-center gap-2 px-2 py-1 text-[11.5px]" style={{ color: 'var(--secondary)' }}>
      <strong>{picked.length}</strong>
      {onCopyPaths && <button type="button" onClick={() => onCopyPaths(picked)}>{zh ? '复制路径' : 'Copy paths'}</button>}
      {onOpenMany && <button type="button" onClick={() => onOpenMany(picked)}>{zh ? '打开文件' : 'Open files'}</button>}
      <button type="button" aria-label={zh ? '清空选择' : 'Clear selection'} onClick={clear}>×</button>
    </div>}
    <TreeViewport list={listRef} rows={rows} selected={selected} needle={needle} navigation={navigation}>
    <div
      ref={listRef}
      role="tree"
      aria-multiselectable={multi || undefined}
      onKeyDown={escape}
      style={{ overflowAnchor: 'none' }}
      aria-label={t("treeSection")}
      aria-busy={!directories.has("") || directories.get("")?.loading === true}
      className="min-h-0 flex-1 overflow-auto px-1.5 pb-4"
      onDragOver={(event) => {
        event.preventDefault(); // Also prevent native file/URL navigation for foreign payloads.
        const { target, blocked } = destination(event);
        event.dataTransfer.dropEffect = target === undefined ? 'none' : 'move';
        setHighlight(target === undefined ? null : target?.path ?? '');
        setBlocked(blocked);
        if (dragged) {
          const rect = event.currentTarget.getBoundingClientRect();
          const edge = Math.min(40, rect.height / 4);
          const { scrollTop, clientHeight, scrollHeight } = event.currentTarget;
          setSpeed(event.clientY < rect.top + edge && scrollTop > 0 ? -9
            : event.clientY > rect.bottom - edge && scrollTop + clientHeight < scrollHeight ? 9 : 0);
        }
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) resetDrag();
      }}
      onDrop={(event) => {
        event.preventDefault();
        const { target } = destination(event);
        resetDrag();
        if (target !== undefined) moves?.drop(event.dataTransfer, target);
      }}
      onContextMenu={(event) => {
        // 空白处右键：不带条目，菜单只提供「在此新建」与刷新。
        if ((event.target as HTMLElement).closest(".tree-row")) return;
        event.preventDefault();
        const parent = (event.target as HTMLElement).closest<HTMLElement>('[data-note-path]')?.dataset.notePath;
        onContextMenu(event, parent ? moves?.lookup(parent) ?? null : null);
      }}
    >
      <WindowList items={rows} height={height} virtualThreshold={64} navigation={navigation} className="fm-tree-window">{(row, index) => {
        if (row.kind === 'edit') return edit && <EditRow key={editKey} row={row} edit={edit} draft={draft} zh={zh} />;
        if (row.kind === "note") {
          if (!row.error && row.text === t('loading')) return <div key={`loading:${row.path}`} style={{ paddingLeft: row.depth * 14 }}><Skeleton kind="list" compact={row.depth > 0} label={t('loading')} /></div>;
          return (
            <div
              key={`note:${row.path}:${row.text}`}
              data-note-path={row.error ? undefined : row.path}
              className="flex min-h-[24px] items-center gap-1.5 py-0.5 pr-2 text-[11.5px]"
              style={{
                paddingLeft: 12 + row.depth * 14,
                color: row.error ? "var(--danger)" : "var(--muted)",
              }}
            >
              <span className="min-w-0">{row.text}</span>
              {needle && !row.depth && !row.error && row.text === t('filterEmpty') && onSearchProject && (
                <button type="button" className="underline" onClick={() => onSearchProject(filter.trim())}>
                  {zh ? '搜索整个项目' : 'Search project'}
                </button>
              )}
              {row.error ? (
                <button
                  type="button"
                  className="ml-auto border-0 bg-transparent p-0 underline underline-offset-2"
                  style={{ color: "var(--secondary)" }}
                  onClick={() => onRefreshDir(row.path)}
                >
                  {t("retry")}
                </button>
              ) : null}
            </div>
          );
        }

        const { entry } = row;
        const isSelected = picked.length ? picks.has(entry.path) && regular(entry) : selected === entry.path;
        const isExpanded = expanded.has(entry.path);
        const dimmed = entry.ignored && showIgnored;
        const canMove = !remoteReadOnly && moves?.enabled && movableEntry(entry);
        const canReference = !remoteReadOnly && !!onComposerFileDrag && regular(entry);

        return (
          <button
            key={entry.path}
            type="button"
            data-path={entry.path}
            data-drop-target={dragged && highlight === entry.path ? true : undefined}
            data-drop-blocked={dragged && blocked === entry.path || undefined}
            data-cut={moves?.pending?.path === entry.path || undefined}
            data-row-index={index}
            data-selected={isSelected ? "true" : undefined}
            data-ignored={dimmed ? "true" : undefined}
            role="treeitem"
            aria-expanded={entry.isDirectory ? isExpanded : undefined}
            aria-selected={isSelected}
            aria-level={row.depth + 1}
            // tooltip 把状态讲全：徽标只有一个字母，鼠标停上去才知道是未跟踪还是已暂存。
            title={[
              entry.path,
              entry.outside ? t("symlinkOutside") : entry.ignored ? t("ignoredBadge") : null,
              entry.git ? gitTitle(entry.git, t) : null,
            ]
              .filter(Boolean)
              .join(" — ")}
            disabled={!enabled(row)}
            draggable={canMove || canReference}
            onDragStart={(event) => {
              const reference = canReference && onComposerFileDrag?.(entry);
              if (moves?.start(event.dataTransfer, entry, reference)) return;
              if (reference) {
                event.dataTransfer.effectAllowed = "copy";
              } else {
                event.preventDefault();
              }
            }}
            onClick={event => {
              if (multi && (event.ctrlKey || event.metaKey || event.shiftKey)) {
                if (regular(entry)) select(index, event.shiftKey, event.ctrlKey || event.metaKey);
                return;
              }
              if (!onPreview || !regular(entry)) return activate(row);
              if (event.detail < 2) { clear(); pivot.current = entry.path; onPreview(entry); }
            }}
            onDoubleClick={event => {
              if (onPreview && regular(entry) && !event.ctrlKey && !event.metaKey && !event.shiftKey) activate(row);
            }}
            onKeyDown={(event) => onKeyDown(event, index, row)}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onContextMenu(event, entry);
            }}
            className="tree-row"
            style={{ paddingLeft: 6 + row.depth * 14,
              opacity: dragged === entry ? 0.55 : undefined,
              outline: dragged && blocked === entry.path ? '1px dashed var(--danger)' : undefined,
              outlineOffset: -2,
            }}
          >
            <span
              aria-hidden="true"
              className="tree-caret"
              style={{ transform: isExpanded ? "rotate(90deg)" : undefined }}
            >
              {entry.isDirectory ? (
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="m9 18 6-6-6-6" />
                </svg>
              ) : null}
            </span>

            <FileIcon name={entry.name} isDirectory={entry.isDirectory} expanded={isExpanded} />

            <span className="tree-name">{marked(entry.name, needle)}</span>
            {dragged && blocked === entry.path && <span className="fm-drop-hint" style={{ color: 'var(--danger)' }}>{zh ? '无法移至此处' : 'Cannot move here'}</span>}
            {dragged && highlight === entry.path && <span className="fm-drop-hint">{t('moveHere')}</span>}

            {entry.isSymlink ? (
              <span aria-hidden="true" className="tree-mark">
                ↪
              </span>
            ) : null}

            {/* git 状态：徽标（哪一类变化）+ 行尾的增删行数（改了多少）。
                目录上是子树的汇总，所以带一个受影响文件数而不是行数。 */}
            {entry.git ? (
              <>
                <span
                  className="git-badge"
                  style={{ color: gitColor(entry.git.status) }}
                  title={gitTitle(entry.git, t)}
                >
                  {gitGlyph(entry.git.status)}
                  {entry.isDirectory && typeof entry.git.changed === "number" ? (
                    <span className="git-badge-count">{entry.git.changed}</span>
                  ) : null}
                </span>
                {!entry.isDirectory && (entry.git.added > 0 || entry.git.deleted > 0) ? (
                  <span className="git-stats" title={gitTitle(entry.git, t)}>
                    {entry.git.added > 0 ? <span className="git-add">+{entry.git.added}</span> : null}
                    {entry.git.deleted > 0 ? <span className="git-del">−{entry.git.deleted}</span> : null}
                  </span>
                ) : null}
              </>
            ) : null}

            {entry.isDirectory ? null : (
              <span className="tree-size">{formatSize(entry.size)}</span>
            )}
          </button>
        );
      }}</WindowList>
      {dragged && canMoveTo(dragged, null) ? (
        <div data-root-drop="" data-drop-target={highlight === '' || undefined} className="fm-root-drop">
          {t("dropAtRoot")}
        </div>
      ) : null}
    </div>
    </TreeViewport>
    </>
  );
}
