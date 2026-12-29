import { memo, useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties } from "react";
import type { T } from "../i18n";
import { visibleArtifactRows, type ArtifactRow, type ArtifactStatus } from "../lib/artifactTree";
import type { Artifact } from "../lib/sessionArtifacts";
import { FileIcon } from "../lib/fileIcons";
import { WindowList, type ListNavigation } from "./WindowList";
import { ArtifactFile } from "./ArtifactList";

const useLayout = typeof window === "undefined" ? useEffect : useLayoutEffect;

type Props = {
  t: T;
  rows: ArtifactRow[];
  layout: "tree" | "list";
  active?: ArtifactRow;
  statusOf: (item: Artifact) => ArtifactStatus;
  collapsed: ReadonlySet<string>;
  onToggle: (key: string) => void;
  onSelect: (item: Artifact) => void;
};

export const ArtifactTree = memo(function ArtifactTree({ t, rows, layout, active, statusOf, collapsed, onToggle, onSelect }: Props) {
  const tree = layout === "tree";
  const height = tree ? 26 : 42;
  const container = useRef<HTMLDivElement>(null);
  const navigation = useRef<ListNavigation | null>(null);
  const { visible, positions } = useMemo(() => visibleArtifactRows(rows, collapsed), [rows, collapsed]);
  const selected = active ? positions.get(active.key) ?? -1 : -1;

  function reveal(index: number, focus: boolean) {
    if (index < 0) return;
    const button = container.current?.querySelector<HTMLButtonElement>(`[data-art-index="${index}"] button`);
    if (!button) navigation.current?.reveal(index, focus);
    else {
      button.scrollIntoView({ block: "nearest" });
      if (focus) button.focus({ preventScroll: true });
    }
  }
  // Remount on layout/group changes. Do not pull the viewport back when paging or collapsing.
  useLayout(() => { reveal(selected, false); }, [active?.key, selected >= 0]);

  return (
    <div ref={container} className={tree ? "art-tree" : "art-list-view"} role={tree ? "tree" : "list"}
      aria-label={t("viewArtifacts")} data-artifact-layout={layout} style={{ "--art-height": `${height}px` } as CSSProperties}
      onKeyDown={event => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
        const index = Number((event.target as Element).closest("li")?.dataset.artIndex);
        const row = visible[index];
        if (!row) return;
        let target = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: visible.length - 1 }[event.key];
        if (tree && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
          event.preventDefault();
          const right = event.key === "ArrowRight";
          if (row.kind !== "file" && collapsed.has(row.key) === right) return onToggle(row.key);
          if (right && row.kind !== "file") target = index + 1;
          if (!right && row.parent) target = positions.get(row.parent.key);
        }
        if (target === undefined || target < 0 || target >= visible.length) return;
        event.preventDefault();
        reveal(target, true);
      }}>
      {selected >= 0 && <div className="art-selection" aria-hidden="true" style={{ transform: `translateY(${selected * height}px)` }} />}
      <WindowList items={visible} height={height} className="art-window" navigation={navigation}>
        {(row, index) => {
          const open = !collapsed.has(row.key);
          const turn = row.kind === "turn";
          const label = turn ? t("artifactRound", { count: row.turn }) : "";
          const className = turn ? `scm-group art-turn-group${open ? "" : " is-collapsed"}` :
            row.kind === "folder" ? "art-tree-folder" : row.kind === "root" ? `art-tree-root${row.current ? " is-current" : ""}` : undefined;
          return (
            <li key={row.key} data-art-index={index} role={tree ? "presentation" : "listitem"} className={className}
              aria-posinset={tree ? undefined : index + 1} aria-setsize={tree ? undefined : visible.length}
              style={{ "--art-depth": row.depth } as CSSProperties}>
              {row.kind === "file" ? (
                <ArtifactFile t={t} row={row} tree={tree} active={index === selected} status={statusOf(row.item)} onSelect={onSelect} />
              ) : (
                <button type="button" role={tree ? "treeitem" : undefined} aria-expanded={open}
                  aria-level={tree ? row.depth + 1 : undefined} aria-posinset={tree ? row.pos : undefined}
                  aria-setsize={tree ? row.size : undefined} aria-label={turn ? `${label} (${row.count})` : undefined}
                  title={turn ? undefined : row.title} onClick={() => onToggle(row.key)}
                  className={`scm-group-toggle${turn ? "" : " art-tree-toggle"}${row.kind === "root" ? " art-tree-root-toggle" : ""}`}>
                  <svg className="art-chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="m6 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" />
                  </svg>
                  {turn ? <><span>{label}</span><span className="scm-count">{row.count}</span></> : (
                    <><FileIcon name={row.name} isDirectory expanded={open} /><span className="scm-name">{row.name}</span></>
                  )}
                </button>
              )}
            </li>
          );
        }}
      </WindowList>
    </div>
  );
});
