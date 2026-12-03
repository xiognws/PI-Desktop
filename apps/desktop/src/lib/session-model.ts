/** Resolve the provider/model a session should keep after first selection. */
import type { RecentModel } from "./recent-models";
import type { SmartModeSnapshot } from "@pi-workspace/shared";

export type SessionModelRef = {
  providerId?: string;
  modelId?: string;
};

export type SessionModelProvider = {
  id: string;
  defaultModelId?: string;
  models?: Array<{ id: string }>;
  enabled?: boolean;
  hasSecret?: boolean;
  authKind?: string;
};

export type SessionModelSettings = {
  defaultProviderId?: string;
  defaultModelId?: string;
  imageGeneration?: SessionModelRef | null;
  imageGenerationModels?: SessionModelRef[] | null;
};

/** Only configured, runnable chat bindings can be inherited by a new chat. */
export function availableRecentModels(
  recentModels: readonly RecentModel[],
  providers: readonly SessionModelProvider[],
  settings?: SessionModelSettings | null,
): RecentModel[] {
  const images = [
    ...(settings?.imageGenerationModels ?? []),
    ...(settings?.imageGeneration ? [settings.imageGeneration] : []),
  ];
  return recentModels.filter(entry => {
    const provider = providers.find(item => item.id === entry.providerId);
    const ids = provider?.models?.length ? provider.models.map(model => model.id) : [provider?.defaultModelId];
    return provider && provider.enabled !== false &&
      (provider.authKind === undefined || provider.authKind === "none" || provider.hasSecret) &&
      ids.some(id => id?.toLowerCase() === entry.modelId.toLowerCase()) &&
      !images.some(image => image.providerId === entry.providerId && image.modelId?.toLowerCase() === entry.modelId.toLowerCase());
  });
}

/**
 * Snapshot the most recent available binding when a chat is created.
 * Explicit drafts and existing session bindings keep their own selection.
 */
export function inheritedSessionModelBinding({
  draft,
  settings,
  providers,
  recentModels = [],
}: {
  draft?: (SessionModelRef & { smartMode?: SmartModeSnapshot | null }) | null;
  settings?: SessionModelSettings | null;
  providers: readonly SessionModelProvider[];
  recentModels?: readonly RecentModel[];
}): SessionModelRef & { smartMode?: SmartModeSnapshot | null } {
  if (draft?.providerId && draft.modelId) {
    return {
      providerId: draft.providerId,
      modelId: draft.modelId,
      ...(draft.smartMode ? { smartMode: draft.smartMode } : {}),
    };
  }
  const fallbackCandidates = providers.flatMap(provider =>
    (provider.models?.length ? provider.models.map(model => model.id) : [provider.defaultModelId])
      .filter((modelId): modelId is string => !!modelId)
      .map(modelId => ({ providerId: provider.id, modelId })),
  );
  const legacy = settings?.defaultProviderId && settings.defaultModelId
    ? [{ providerId: settings.defaultProviderId, modelId: settings.defaultModelId }]
    : [];
  const inherited: RecentModel | undefined = [...recentModels, ...legacy, ...fallbackCandidates].find(entry =>
    availableRecentModels([entry], providers, settings).length > 0,
  );
  // Smart mode is carried only when the selection came straight from the most
  // recent available entry (the composer's last pick). Inheriting through the
  // settings/provider-default fallbacks means no smart pair was selected last.
  const fromMostRecent =
    recentModels.length > 0 &&
    inherited === recentModels[0];
  const providerId = draft?.providerId ?? inherited?.providerId;
  const provider = providers.find((item) => item.id === providerId);
  const modelId =
    draft?.modelId ??
    (providerId === inherited?.providerId ? inherited?.modelId : undefined) ??
    provider?.defaultModelId ??
    provider?.models?.[0]?.id;
  return {
    ...(providerId ? { providerId } : {}),
    ...(modelId ? { modelId } : {}),
    // Only carry the smart-mode pair when it was actually inherited from the
    // most recent selection; otherwise omit it so the main-process default
    // (or a plain single-model session) applies.
    ...(fromMostRecent && inherited!.smartMode ? { smartMode: inherited!.smartMode } : {}),
  };
}

/** Newest transcript turn that already recorded a provider/model. */
export function lastUsedSessionModel(
  messages: readonly SessionModelRef[],
): SessionModelRef {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.modelId || message.providerId) {
      return {
        ...(message.providerId ? { providerId: message.providerId } : {}),
        ...(message.modelId ? { modelId: message.modelId } : {}),
      };
    }
  }
  return {};
}

export function sessionNeedsModelPin(
  session: SessionModelRef & { source?: string },
): boolean {
  if (session.source === "pi-native" || session.source === "remote") return false;
  return !session.providerId || !session.modelId;
}

/**
 * Durable snapshot for an unpinned session: last used turn, else the current
 * recent available model. Callers persist this so later selections cannot
 * rewrite an existing chat's binding.
 */
export function pinnedSessionModelBinding({
  session,
  messages,
  settings,
  providers,
  recentModels,
}: {
  session: SessionModelRef;
  messages?: readonly SessionModelRef[];
  settings?: SessionModelSettings | null;
  providers: readonly SessionModelProvider[];
  recentModels?: readonly RecentModel[];
}): SessionModelRef {
  const used = lastUsedSessionModel(messages ?? []);
  return inheritedSessionModelBinding({
    draft: {
      providerId: session.providerId ?? used.providerId,
      modelId: session.modelId ?? used.modelId,
    },
    settings,
    providers,
    recentModels,
  });
}
