import type { CSSProperties } from "react";
import type { T } from "../i18n";
import type { ArtifactRow, ArtifactStatus } from "../lib/artifactTree";
import type { Artifact } from "../lib/sessionArtifacts";
import { FileIcon } from "../lib/fileIcons";
import { gitColor } from "../lib/git";

type Props = {
  t: T;
  row: Extract<ArtifactRow, { kind: "file" }>;
  tree: boolean;
  active: boolean;
  status: ArtifactStatus;
  onSelect: (item: Artifact) => void;
};

/** Both layouts use the same snapshot action, status and selection semantics. */
export function ArtifactFile({ t, row, tree, active, status, onSelect }: Props) {
  return (
    <button
      type="button"
      role={tree ? "treeitem" : undefined}
      aria-level={tree ? row.depth + 1 : undefined}
      aria-posinset={tree ? row.pos : undefined}
      aria-setsize={tree ? row.size : undefined}
      aria-selected={tree ? active : undefined}
      className={tree ? "art-tree-file" : "art-list-file"}
      data-selected={active ? "true" : undefined}
      aria-current={active ? "true" : undefined}
      data-artifact-path={tree ? undefined : row.path}
      title={row.item.path}
      style={{ "--scm-file-color": gitColor(status.kind) } as CSSProperties}
      onClick={() => onSelect(row.item)}
    >
      <FileIcon name={row.name} isDirectory={false} />
      {tree ? <span className="scm-name">{row.name}</span> : (
        <span className="art-list-text">
          <span className="scm-name">{row.name}</span>
          {row.path !== row.name && <span className="art-list-path">{row.path}</span>}
        </span>
      )}
      <span className="scm-status" aria-label={t(status.kind === "added" ? "gitAdded" : "gitModified")}>
        {status.glyph}
      </span>
    </button>
  );
}
