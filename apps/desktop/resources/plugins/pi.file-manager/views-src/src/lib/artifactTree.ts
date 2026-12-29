import { fileKey, type Artifact } from "./sessionArtifacts";

/** First retained version is A; later retained versions are M. */
export type ArtifactStatus = { glyph: "A" | "M"; kind: "added" | "modified" };

export type ArtifactTreeFile = { kind: "file"; name: string; item: Artifact };
export type ArtifactTreeFolder = {
  kind: "folder";
  name: string;
  path: string;
  children: ArtifactTreeNode[];
};
export type ArtifactTreeNode = ArtifactTreeFile | ArtifactTreeFolder;
export type ArtifactRoot = {
  key: string;
  name: string;
  path: string;
  current: boolean;
  children: ArtifactTreeNode[];
};
export type ArtifactTree = { showRoots: boolean; roots: ArtifactRoot[] };
export type ArtifactListEntry = { item: Artifact; name: string; path: string };
export type ArtifactTreeContext = {
  currentPath?: string | null;
  currentName?: string | null;
  roots?: { path: string; name: string }[];
};

export const ARTIFACT_OUTPUT_ROOT = "outputs";

type ParsedPath = { absolute: boolean; volume: string; segments: string[] };
type FolderBuilder = { name: string; path: string; folders: Map<string, FolderBuilder>; files: ArtifactTreeFile[] };
type Bucket = {
  key: string;
  name: string;
  path: string;
  current: boolean;
  order: number;
  files: { item: Artifact; rel: string[] }[];
};

function slashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function parseArtifactPath(value: string): ParsedPath {
  const raw = slashes(value.trim());
  if (/^[A-Za-z]:/.test(raw)) {
    return {
      absolute: true,
      volume: raw.slice(0, 2).toLowerCase(),
      segments: raw.slice(2).split("/").filter(part => part && part !== "."),
    };
  }
  if (raw.startsWith("//")) {
    const parts = raw.slice(2).split("/").filter(part => part && part !== ".");
    return {
      absolute: true,
      volume: `//${(parts[0] ?? "").toLowerCase()}/${(parts[1] ?? "").toLowerCase()}`,
      segments: parts.slice(2),
    };
  }
  if (raw.startsWith("/")) {
    return { absolute: true, volume: "/", segments: raw.slice(1).split("/").filter(part => part && part !== ".") };
  }
  return { absolute: false, volume: "", segments: raw.split("/").filter(part => part && part !== ".") };
}

function caseInsensitive(volume: string): boolean {
  return /^[a-z]:$/.test(volume) || volume.startsWith("//");
}

function sameSegment(left: string, right: string, insensitive: boolean): boolean {
  return insensitive ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function relativeFrom(base: ParsedPath, target: ParsedPath): string[] | null {
  if (base.volume !== target.volume || target.segments.length < base.segments.length) return null;
  const insensitive = caseInsensitive(base.volume);
  for (let index = 0; index < base.segments.length; index += 1) {
    if (!sameSegment(base.segments[index], target.segments[index], insensitive)) return null;
  }
  return target.segments.slice(base.segments.length);
}

function commonDirectory(paths: ParsedPath[], insensitive: boolean): string[] {
  if (!paths.length) return [];
  let common = paths[0].segments.slice(0, -1);
  for (const path of paths.slice(1)) {
    const directory = path.segments.slice(0, -1);
    let index = 0;
    while (
      index < common.length &&
      index < directory.length &&
      sameSegment(common[index], directory[index], insensitive)
    ) {
      index += 1;
    }
    common = common.slice(0, index);
    if (!common.length) break;
  }
  return common;
}

function volumeLabel(volume: string): string {
  if (/^[a-z]:$/.test(volume)) return volume.toUpperCase();
  if (volume.startsWith("//")) {
    const parts = volume.slice(2).split("/").filter(Boolean);
    return parts[parts.length - 1] || volume;
  }
  return volume;
}

function formatParsed(parsed: ParsedPath): string {
  if (!parsed.absolute) return parsed.segments.join("/");
  if (/^[a-z]:$/.test(parsed.volume)) {
    return `${parsed.volume.toUpperCase()}/${parsed.segments.join("/")}`;
  }
  if (parsed.volume === "/") return `/${parsed.segments.join("/")}`;
  return `${parsed.volume}/${parsed.segments.join("/")}`;
}

function rootNameFor(parsed: ParsedPath): string {
  return parsed.segments[parsed.segments.length - 1] || volumeLabel(parsed.volume);
}

function buildNodes(files: { item: Artifact; rel: string[] }[]): ArtifactTreeNode[] {
  const root: FolderBuilder = { name: "", path: "", folders: new Map(), files: [] };
  for (const entry of files) {
    const segments = entry.rel.filter(Boolean);
    if (!segments.length) continue;
    const name = segments[segments.length - 1];
    let folder = root;
    let folderPath = "";
    for (const part of segments.slice(0, -1)) {
      let child = folder.folders.get(part);
      if (!child) {
        folderPath = folderPath ? `${folderPath}/${part}` : part;
        child = { name: part, path: folderPath, folders: new Map(), files: [] };
        folder.folders.set(part, child);
      } else {
        folderPath = child.path;
      }
      folder = child;
    }
    folder.files.push({ kind: "file", name, item: entry.item });
  }
  return finalizeNodes(root);
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function finalizeNodes(builder: FolderBuilder): ArtifactTreeNode[] {
  const folders = Array.from(builder.folders.values())
    .sort((left, right) => collator.compare(left.name, right.name))
    .map<ArtifactTreeNode>(folder => ({
      kind: "folder",
      name: folder.name,
      path: folder.path,
      children: finalizeNodes(folder),
    }));
  const files = builder.files
    .slice()
    .sort((left, right) => collator.compare(left.name, right.name));
  return [...folders, ...files];
}

/**
 * Group artifact versions into one or two rooted directory trees.
 *
 * All files inside the current directory become one tree without a root header.
 * Files outside it (another workspace folder, managed command outputs under
 * `outputs`, or absolute external paths) add root headers for every tree.
 */
export function buildArtifactTree(items: Artifact[], context: ArtifactTreeContext): ArtifactTree {
  if (!items.length) return { showRoots: false, roots: [] };

  const current = context.currentPath ? parseArtifactPath(context.currentPath) : null;
  const currentParsed = current?.absolute ? current : null;
  const knownRoots = (context.roots ?? [])
    .map(root => ({ ...root, parsed: parseArtifactPath(root.path) }))
    .filter(root => root.parsed.absolute);

  const buckets = new Map<string, Bucket>();
  const bucketOf = (key: string, name: string, path: string, isCurrent: boolean, order: number) => {
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { key, name, path, current: isCurrent, order, files: [] };
      buckets.set(key, bucket);
    }
    return bucket;
  };

  const anchoredExternal = new Map<string, { volume: string; anchor: string[]; name: string; namePath: string; entries: { item: Artifact; parsed: ParsedPath }[] }>();
  const fallbackExternal = new Map<string, { volume: string; entries: { item: Artifact; parsed: ParsedPath }[] }>();

  for (const item of items) {
    const parsed = parseArtifactPath(item.path);
    if (!parsed.absolute) {
      bucketOf(ARTIFACT_OUTPUT_ROOT, ARTIFACT_OUTPUT_ROOT, ARTIFACT_OUTPUT_ROOT, false, 1000)
        .files.push({ item, rel: parsed.segments });
      continue;
    }

    if (currentParsed) {
      const rel = relativeFrom(currentParsed, parsed);
      if (rel && rel.length) {
        const name =
          context.currentName?.trim() ||
          currentParsed.segments[currentParsed.segments.length - 1] ||
          volumeLabel(currentParsed.volume);
        bucketOf("current", name, context.currentPath ?? "", true, 0)
          .files.push({ item, rel });
        continue;
      }
    }

    let matched = false;
    for (let index = 0; index < knownRoots.length; index += 1) {
      const root = knownRoots[index];
      const rel = relativeFrom(root.parsed, parsed);
      if (!rel || !rel.length) continue;
      const key = `root:${root.parsed.volume}|${root.parsed.segments.join("/")}`;
      bucketOf(key, root.name?.trim() || rootNameFor(root.parsed), root.path, false, 100 + index)
        .files.push({ item, rel });
      matched = true;
      break;
    }
    if (matched) continue;

    const parent = parsed.segments.slice(0, -1);
    if (currentParsed && currentParsed.volume === parsed.volume) {
      const insensitive = caseInsensitive(parsed.volume);
      let common = 0;
      while (
        common < currentParsed.segments.length &&
        common < parent.length &&
        sameSegment(currentParsed.segments[common], parent[common], insensitive)
      ) {
        common += 1;
      }
      if (common > 0) {
        const anchor = parent.slice(0, Math.min(parent.length, common + 1));
        const anchorPath = formatParsed({ absolute: true, volume: parsed.volume, segments: anchor });
        const name = anchor.length ? anchor[anchor.length - 1] : volumeLabel(parsed.volume);
        const key = `external:${parsed.volume}|${anchor.join("/")}`;
        let group = anchoredExternal.get(key);
        if (!group) {
          group = { volume: parsed.volume, anchor, name, namePath: anchorPath, entries: [] };
          anchoredExternal.set(key, group);
        }
        group.entries.push({ item, parsed });
        continue;
      }
    }
    const fallback = fallbackExternal.get(parsed.volume) ?? { volume: parsed.volume, entries: [] };
    fallback.entries.push({ item, parsed });
    fallbackExternal.set(parsed.volume, fallback);
  }

  for (const [key, group] of anchoredExternal) {
    const bucket = bucketOf(key, group.name, group.namePath, false, 2000);
    for (const entry of group.entries) {
      const rel = entry.parsed.segments.slice(group.anchor.length);
      if (rel.length) bucket.files.push({ item: entry.item, rel });
    }
  }
  for (const [volume, group] of fallbackExternal) {
    const insensitive = caseInsensitive(volume);
    const anchor = commonDirectory(group.entries.map(entry => entry.parsed), insensitive);
    const anchorPath = formatParsed({ absolute: true, volume, segments: anchor });
    const name = anchor.length ? anchor[anchor.length - 1] : volumeLabel(volume);
    const bucket = bucketOf(`external:${volume}|${anchor.join("/")}`, name, anchorPath, false, 2000);
    for (const entry of group.entries) {
      const rel = entry.parsed.segments.slice(anchor.length);
      if (rel.length) bucket.files.push({ item: entry.item, rel });
    }
  }

  const roots = Array.from(buckets.values())
    .filter(bucket => bucket.files.length > 0)
    .sort((left, right) => left.order - right.order || left.name.localeCompare(right.name))
    .map<ArtifactRoot>(bucket => ({
      key: bucket.key,
      name: bucket.name,
      path: bucket.path,
      current: bucket.current,
      children: buildNodes(bucket.files),
    }));

  return { showRoots: roots.some(root => !root.current), roots };
}

/** Shared collapse keys so a single control can expand or collapse every tree. */
export function artifactFolderKey(scope: string, rootKey: string, path: string): string {
  return `${scope}:${rootKey}:${path}`;
}

export function artifactRootKey(scope: string, rootKey: string): string {
  return `${scope}:root:${rootKey}`;
}

export function artifactTreeCollapseKeys(tree: ArtifactTree, scope: string): string[] {
  const keys: string[] = [];
  const collect = (nodes: ArtifactTreeNode[], rootKey: string) => {
    for (const node of nodes) {
      if (node.kind !== "folder") continue;
      keys.push(artifactFolderKey(scope, rootKey, node.path));
      collect(node.children, rootKey);
    }
  };
  for (const root of tree.roots) {
    if (tree.showRoots) keys.push(artifactRootKey(scope, root.key));
    collect(root.children, root.key);
  }
  return keys;
}

/** Flatten a tree for the list layout, keeping root names when roots are shown. */
export function flattenArtifactTree(tree: ArtifactTree): ArtifactListEntry[] {
  const entries: ArtifactListEntry[] = [];
  const walk = (nodes: ArtifactTreeNode[], rootName: string | null, directory: string) => {
    for (const node of nodes) {
      if (node.kind === "folder") {
        walk(node.children, rootName, directory ? `${directory}/${node.name}` : node.name);
        continue;
      }
      const relative = directory ? `${directory}/${node.name}` : node.name;
      entries.push({
        item: node.item,
        name: node.name,
        path: rootName ? `${rootName}/${relative}` : relative,
      });
    }
  };
  for (const root of tree.roots) {
    walk(root.children, tree.showRoots ? root.name : null, "");
  }
  return entries;
}

/** A = first retained version; M = any later retained version. */
export function artifactStatus(history: Artifact[] | number, item: Artifact): ArtifactStatus {
  const hasOlder = typeof history === "number" ? history < item.revision : history.some(entry => entry.revision < item.revision);
  return hasOlder
    ? { glyph: "M", kind: "modified" }
    : { glyph: "A", kind: "added" };
}

export type ArtifactGroup = { scope: string; turn?: number; count: number; tree: ArtifactTree };

/** The flat layout also needs the tree's root rules and directory-first order. */
export function artifactGroups(rows: Artifact[], byTurn: boolean, context: ArtifactTreeContext): ArtifactGroup[] {
  if (!byTurn) return [{ scope: "file", count: rows.length, tree: buildArtifactTree(rows, context) }];
  const groups: ArtifactGroup[] = [];
  for (let start = 0; start < rows.length;) {
    const turn = rows[start].turnNumber;
    let end = start + 1;
    while (end < rows.length && rows[end].turnNumber === turn) end++;
    groups.push({ scope: `turn:${turn}`, turn, count: end - start, tree: buildArtifactTree(rows.slice(start, end), context) });
    start = end;
  }
  return groups;
}

type Position = { key: string; parent?: ArtifactBranch; depth: number; pos: number; size: number };
export type ArtifactBranch = Position & (
  | { kind: "turn"; turn: number; count: number }
  | { kind: "root" | "folder"; name: string; title: string; current?: boolean }
);
export type ArtifactRow = ArtifactBranch | (Position & ArtifactListEntry & { kind: "file" });

/** One window across all turns. Parent links allow revealing just the selected branch. */
export function artifactRows(groups: ArtifactGroup[], layout: "tree" | "list") {
  const rows: ArtifactRow[] = [];
  const branches: string[] = [];
  const files = new Map<string, ArtifactRow>();
  function branch(row: ArtifactBranch) {
    rows.push(row);
    branches.push(row.key);
    return row;
  }
  const byTurn = groups[0]?.turn !== undefined;
  function file(entry: ArtifactListEntry, parent: ArtifactBranch | undefined, pos: number, size: number) {
    const row: ArtifactRow = { ...entry, kind: "file", key: `version:${entry.item.versionId}`, parent,
      depth: parent ? parent.depth + 1 : 0, pos, size };
    rows.push(row);
    files.set(byTurn ? entry.item.versionId : fileKey(entry.item), row);
  }
  groups.forEach(({ tree, scope, turn, count }, index) => {
    const parentTurn = turn === undefined ? undefined : branch({ kind: "turn", turn, count, key: scope,
      depth: 0, pos: index + 1, size: groups.length });
    if (layout === "list") {
      const entries = flattenArtifactTree(tree);
      entries.forEach((entry, i) => file(entry, parentTurn, i + 1, entries.length));
      return;
    }
    function visit(nodes: ArtifactTreeNode[], rootKey: string, parent?: ArtifactBranch) {
      nodes.forEach((node, i) => {
        if (node.kind === "file") {
          file({ item: node.item, name: node.name, path: node.item.path }, parent, i + 1, nodes.length);
        } else {
          visit(node.children, rootKey, branch({ kind: "folder", key: artifactFolderKey(scope, rootKey, node.path),
            name: node.name, title: node.name, parent, depth: parent ? parent.depth + 1 : 0, pos: i + 1, size: nodes.length }));
        }
      });
    }
    tree.roots.forEach((root, i) => {
      const parent = tree.showRoots ? branch({ kind: "root", key: artifactRootKey(scope, root.key),
        name: root.name, title: root.path || root.name, current: root.current, parent: parentTurn,
        depth: parentTurn ? 1 : 0, pos: i + 1, size: tree.roots.length }) : parentTurn;
      visit(root.children, root.key, parent);
    });
  });
  return { rows, branches, files };
}

export function visibleArtifactRows(rows: ArtifactRow[], collapsed: ReadonlySet<string>) {
  const positions = new Map<string, number>();
  let hiddenBelow = Infinity;
  const visible = rows.filter(row => {
    if (row.depth > hiddenBelow) return false;
    hiddenBelow = row.kind !== "file" && collapsed.has(row.key) ? row.depth : Infinity;
    positions.set(row.key, positions.size);
    return true;
  });
  return { visible, positions };
}
