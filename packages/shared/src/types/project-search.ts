/**
 * Content search results, as `project.search` returns them.
 *
 * This is the other half of `fs.search`: that one matches file names from the
 * shell's index, this one matches lines inside the files and carries the
 * context around each hit. Paths stay relative to `root` so two sessions open
 * on two directories render distinguishable hits.
 */
export type ProjectSearchMatchRange = {
  /** UTF-16 offset of the hit start inside `lineText`. */
  start: number;
  /** UTF-16 offset of the hit end, exclusive. */
  end: number;
};

export type ProjectSearchMatch = {
  /** 1-based line number of the hit. */
  lineNumber: number;
  /** The hit line as searched: trailing CR removed, possibly truncated. */
  lineText: string;
  /** UTF-16 ranges of the hits inside `lineText`. */
  ranges: ProjectSearchMatchRange[];
  /** Up to `contextLines` lines before the hit, oldest first. */
  contextBefore: string[];
  /** Up to `contextLines` lines after the hit, in file order. */
  contextAfter: string[];
};

export type ProjectSearchFile = {
  /** Path relative to `root`, always `/`-separated. */
  path: string;
  /** The same file as a host-absolute path, for opening from the UI. */
  absolutePath: string;
  /** Hit lines, ascending. */
  matches: ProjectSearchMatch[];
};

export type ProjectSearchResult = {
  /** The search root the paths are relative to. */
  root: string;
  /** Matching files, in walk order. */
  files: ProjectSearchFile[];
  /** Matching lines across all files. */
  matchCount: number;
  /** Text files actually read; excluded and binary files are not counted. */
  filesScanned: number;
  /** True when a cap stopped the walk early, so the results are partial. */
  truncated: boolean;
};

export type ProjectSearchRequest = {
  sessionId?: string;
  /** Literal text, or a regular expression when `mode` is `"regex"`. */
  query: string;
  mode?: "text" | "regex";
  caseSensitive?: boolean;
  /** Only accept hits whose surrounding bytes are not word bytes. */
  wholeWord?: boolean;
  /** Lines of context kept on each side of a hit. Capped by the host. */
  contextLines?: number;
  /** Globs a file must match to be searched. Empty means "any file". */
  include?: string[];
  /** Globs that exclude a file, applied after `include`. */
  exclude?: string[];
  /** Caps are clamped by the host rather than refused. */
  maxFiles?: number;
  maxMatches?: number;
};
