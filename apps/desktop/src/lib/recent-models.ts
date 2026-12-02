import type { SmartModeSnapshot } from "@pi-workspace/shared";

/**
 * A recently selected model. `smartMode` is optional so old persisted entries
 * (written before smart mode existed) remain valid: a missing field simply
 * means "no smart mode", not a parse failure.
 */
export type RecentModel = {
  providerId: string;
  modelId: string;
  smartMode?: SmartModeSnapshot | null;
};
const KEY = "pi.desktop.recentModels";
const LIMIT = 20;

export function sameRecentModel(left: RecentModel, right: Partial<RecentModel>): boolean {
  return left.providerId === right.providerId && left.modelId.toLowerCase() === (right.modelId ?? "").toLowerCase();
}

export function rememberModelInList(
  list: readonly RecentModel[],
  model: Partial<RecentModel>,
): RecentModel[] {
  if (!model.providerId?.trim() || !model.modelId?.trim()) return [...list];
  // `smartMode` follows three-state semantics: `undefined` means "not
  // provided" (keep the pair the caller last chose for this binding), while
  // `null` is an explicit clear when the user switches back to a plain model.
  const previous = list.find((entry) => sameRecentModel(entry, model));
  const smartMode = model.smartMode !== undefined ? model.smartMode : previous?.smartMode;
  const selected: RecentModel = {
    providerId: model.providerId!,
    modelId: model.modelId!,
    ...(smartMode !== undefined ? { smartMode } : {}),
  };
  return [selected, ...list.filter(entry => !sameRecentModel(entry, selected))].slice(0, LIMIT);
}

export function loadRecentModels(): RecentModel[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is RecentModel =>
      entry !== null && typeof entry === "object" &&
      typeof entry.providerId === "string" && !!entry.providerId.trim() &&
      typeof entry.modelId === "string" && !!entry.modelId.trim(),
    ).reduceRight<RecentModel[]>((list, entry) => rememberModelInList(list, entry), []);
  } catch {
    return [];
  }
}

export function saveRecentModels(models: readonly RecentModel[]): void {
  localStorage.setItem(KEY, JSON.stringify(models));
}
