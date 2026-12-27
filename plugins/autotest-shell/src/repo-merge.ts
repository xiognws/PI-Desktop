/** Pure helpers for the model-assisted framework repository merge. */

export type MergeFile = {
  path: string;
  base: string;
  local: string;
  remote: string;
};

export type MergeConflict = {
  detail: string;
  files: MergeFile[];
};

const CONFIRMATION_TEXT = "确认合并并推送";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Normalise the 409 MERGE_REQUIRED payload from `/api/framework/repo/commit-push`.
 * `null` means this is not a merge conflict and the caller should surface the
 * original error instead.
 */
export function normalizeMergeConflict(payload: unknown): MergeConflict | null {
  const body = record(payload);
  const code = body.code;
  const detail = typeof body.detail === "string" ? body.detail : "";
  const rawFiles = Array.isArray(body.files) ? body.files : [];
  if (code !== "MERGE_REQUIRED" && !rawFiles.length) return null;

  const files: MergeFile[] = [];
  for (const item of rawFiles) {
    const file = record(item);
    const path = typeof file.path === "string" ? file.path.trim() : "";
    if (!path) continue;
    files.push({
      path,
      base: typeof file.base === "string" ? file.base : "",
      local: typeof file.local === "string" ? file.local : "",
      remote: typeof file.remote === "string" ? file.remote : "",
    });
  }
  return {
    detail: detail || "远端仓库已更新，推送被拒绝，请先合并",
    files,
  };
}

/**
 * The second call of the two-step tool must carry the exact user phrase. This
 * is not a cryptographic proof, but it makes an accidental or model-invented
 * confirmation impossible without an explicit turn from the user.
 */
export function isApplyConfirmed(params: Record<string, unknown>): boolean {
  return (
    params.confirm === true &&
    typeof params.confirmationText === "string" &&
    params.confirmationText.trim() === CONFIRMATION_TEXT
  );
}

export function confirmationPhrase(): string {
  return CONFIRMATION_TEXT;
}
