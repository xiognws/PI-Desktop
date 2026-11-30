import i18n from "i18next";
import type {
  AskToolResolution,
  PlanResolveRequest,
} from "@pi-workspace/shared";
import { api } from "../../lib/api";
import { isHostNotReadyError } from "../../lib/host-ready-retry";
import {
  dropAskDraft as removeAskDraft,
  headAsk,
  removeAsk,
  setAskDraft as applyAskDraft,
  type AskDraft,
} from "../../lib/pending-asks";
import {
  headPermission,
  removePermission,
} from "../../lib/pending-permissions";
import type { AppState } from "../app-state";
import type { InteractionRuntime } from "../runtime/interaction-runtime";
import type { SessionRuntime } from "../runtime/session-runtime";
import { resolveSettingsTab } from "../../lib/settings-search";
import { saveSurfacePreference, saveAutotestSidebarCollapsed } from "../../lib/surface-preferences";
import type { StoreAccess } from "./types";

const PLAN_APPROVAL_TIMEOUT = "PLAN_APPROVAL_TIMEOUT";

/** The answering side no longer holds this request (already settled, expired
 * or its runtime is gone), so retrying the same card cannot succeed. */
const INTERACTION_REQUEST_GONE = new Set(["NOT_FOUND", "ASKTOOL_NOT_FOUND"]);

function interactionRequestGone(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && INTERACTION_REQUEST_GONE.has(code);
}
const TOAST_DURATION_MS = 4000;
const TOAST_ERROR_DURATION_MS = 8000;
const TOAST_STACK_LIMIT = 4;

export type InteractionSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  interactionRuntime: InteractionRuntime;
};

export function createInteractionSlice({
  get,
  set,
  runtime,
  interactionRuntime,
}: InteractionSliceDependencies): Pick<
  AppState,
  | "setPage"
  | "setSurface"
  | "setAutotestSidebarCollapsed"
  | "setAutotestService"
  | "setAutotestRoute"
  | "setSettingsTab"
  | "setSettingsAnchor"
  | "canNavBack"
  | "canNavForward"
  | "navBack"
  | "navForward"
  | "resolvePermission"
  | "resolveAsk"
  | "setAskDraft"
  | "dropAskDraft"
  | "resolvePlan"
  | "showToast"
  | "setRewindDialogOpen"
  | "setSideQuestionKind"
  | "dismissToast"
  | "noteHostLinkStarting"
  | "noteHostLinkReady"
  | "dismissAssistantErrorMessage"
> {
  return {
    dismissAssistantErrorMessage: (messageId) => {
      if (!messageId) return;
      set((state) => ({
        dismissedAssistantErrorMessages: {
          ...state.dismissedAssistantErrorMessages,
          [messageId]: true,
        },
      }));
    },

    setPage: (page, opts) => {
      runtime.beginNavigationIntent();
      const record = opts?.record !== false;
      set((state) => {
        if (!record) return { page };
        const entry = {
          page,
          sessionId: page === "chat" ? state.activeSessionId : undefined,
        };
        const stack = state.navStack.slice(0, state.navIndex + 1);
        const last = stack[stack.length - 1];
        const same =
          last?.page === entry.page && last?.sessionId === entry.sessionId;
        const nextStack = same ? stack : [...stack, entry].slice(-50);
        return {
          page,
          navStack: nextStack,
          navIndex: nextStack.length - 1,
        };
      });
    },

    /**
     * Switch the whole interface.
     *
     * Chat is the surface that owns `page`, so its destination survives the
     * switch: leaving from Artifacts and coming back returns to Artifacts.
     * Settings is a window takeover rather than a destination, so it is left
     * on the way out — the same result as pressing Back from it.
     */
    setSurface: (surface) => {
      runtime.beginNavigationIntent();
      const leavingSettings = get().page === "settings";
      set((state) =>
        state.surface === surface && !leavingSettings
          ? {}
          : {
              surface,
              ...(leavingSettings ? { page: "chat" as const } : {}),
            },
      );
      if (get().surface === surface) saveSurfacePreference(surface);
    },

    /**
     * Collapse or expand the AutoTest surface's sidebar.
     *
     * It is the surface's own column, so the chat sidebar's width, animation and
     * auto-collapse record are untouched; only the test platform's navigation
     * folds. The choice is remembered across switches and relaunches.
     */
    setAutotestSidebarCollapsed: (collapsed) => {
      if (get().autotestSidebarCollapsed === collapsed) return;
      set({ autotestSidebarCollapsed: collapsed });
      saveAutotestSidebarCollapsed(collapsed);
    },

    /**
     * Publish the AutoTest service's state to the window.
     *
     * The surface shell is what calls attach/restart, but the result is window
     * state: the status bar and the surface's own top band read this row, so the
     * two cannot disagree while the surface is being switched away from and back.
     * An unchanged answer is a no-op — attach is retried on a timer while the
     * service is down, and repainting the bar every retry buys nothing.
     */
    setAutotestService: (service) => {
      const current = get().autotestService;
      if (
        current.status === service.status &&
        current.port === service.port &&
        current.error === service.error
      ) {
        return;
      }
      set({ autotestService: { ...service } });
    },

    /**
     * Publish where the workbench page is.
     *
     * The page's route is polled, so most writes repeat what the store already
     * holds; those are dropped here rather than re-rendering the bar.
     */
    setAutotestRoute: (route) => {
      const current = get().autotestRoute;
      const next = { ...current, ...route };
      if (
        current.projectId === next.projectId &&
        current.view === next.view &&
        current.projectName === next.projectName
      ) {
        return;
      }
      set({ autotestRoute: next });
    },

    setSettingsTab: (requested) => {
      // A destination id can arrive from outside this build's index — a native
      // menu, a capture scene, or a link written before the D684 split.
      // Resolving it here lands a retired id on its successor instead of
      // rendering an empty content pane.
      const settingsTab = resolveSettingsTab(requested);
      get().setPage("settings");
      set((state) => ({
        settingsTab,
        settingsTabNonce: state.settingsTabNonce + 1,
      }));
    },
    setSettingsAnchor: (settingsAnchor) => set({ settingsAnchor }),
    canNavBack: () => get().navIndex > 0,
    canNavForward: () => get().navIndex < get().navStack.length - 1,

    navBack: () => {
      const intent = runtime.beginNavigationIntent();
      const state = get();
      if (state.navIndex <= 0) return;
      const index = state.navIndex - 1;
      const entry = state.navStack[index];
      set({ navIndex: index, page: entry.page });
      if (entry.page === "chat" && entry.sessionId) {
        void get().selectSession(entry.sessionId, {
          record: false,
          navigationIntent: intent,
        });
        set({ navIndex: index });
      }
    },

    navForward: () => {
      const intent = runtime.beginNavigationIntent();
      const state = get();
      if (state.navIndex >= state.navStack.length - 1) return;
      const index = state.navIndex + 1;
      const entry = state.navStack[index];
      set({ navIndex: index, page: entry.page });
      if (entry.page === "chat" && entry.sessionId) {
        void get().selectSession(entry.sessionId, {
          record: false,
          navigationIntent: intent,
        });
        set({ navIndex: index });
      }
    },

    resolvePermission: async (sessionId, requestId, decision) => {
      const permission = headPermission(get().pendingPermissions, sessionId);
      if (!permission || permission.requestId !== requestId) return;
      const removeCard = () => set((state) => ({
        pendingPermissions: removePermission(
          state.pendingPermissions,
          sessionId,
          requestId,
        ),
      }));
      try {
        await api.resolvePermission({ requestId, decision });
      } catch (error) {
        // A transient failure keeps the card so the user can retry. A request
        // the Host no longer holds already ended with its tool call; retrying
        // can never succeed, so the stale card is dropped without an error.
        if (!interactionRequestGone(error)) throw error;
      }
      removeCard();
    },

    resolveAsk: async (sessionId, resolution: AskToolResolution) => {
      const ask = headAsk(get().pendingAsks, sessionId);
      if (!ask || ask.requestId !== resolution.requestId) return;
      const removeCard = () => set((state) => ({
        pendingAsks: removeAsk(
          state.pendingAsks,
          sessionId,
          resolution.requestId,
        ),
        askDrafts: removeAskDraft(state.askDrafts, resolution.requestId),
      }));
      try {
        await api.resolveAskTool(resolution);
      } catch (error) {
        if (!interactionRequestGone(error)) throw error;
      }
      removeCard();
    },

    setAskDraft: (requestId: string, draft: AskDraft) => {
      set((state) => ({
        askDrafts: applyAskDraft(state.askDrafts, requestId, draft),
      }));
    },

    dropAskDraft: (requestId: string) => {
      set((state) => ({
        askDrafts: removeAskDraft(state.askDrafts, requestId),
      }));
    },

    resolvePlan: async (resolution: PlanResolveRequest) => {
      const activeRequest = interactionRuntime.planResolutionRequests.get(
        resolution.proposalId,
      );
      if (activeRequest) return activeRequest;
      const pending = get().pendingPlans[resolution.sessionId];
      if (
        !pending ||
        pending.status !== "pending" ||
        pending.id !== resolution.proposalId
      ) {
        throw new Error(i18n.t("errors.planApprovalUnavailable"));
      }
      const request = (async () => {
        try {
          const result = await api.resolvePlan(resolution);
          get().handlePlansChanged({
            sessionId: resolution.sessionId,
            state: result.state,
            proposal: result.proposal,
            proposalId: result.proposal.id,
            action: result.action,
            targetPermissionMode: result.targetPermissionMode,
          });
          return result;
        } catch (error) {
          if ((error as { code?: unknown })?.code === PLAN_APPROVAL_TIMEOUT) {
            await get().restorePendingPlan(resolution.sessionId);
          }
          throw error;
        }
      })();
      interactionRuntime.planResolutionRequests.set(
        resolution.proposalId,
        request,
      );
      try {
        return await request;
      } finally {
        if (
          interactionRuntime.planResolutionRequests.get(resolution.proposalId) ===
          request
        ) {
          interactionRuntime.planResolutionRequests.delete(resolution.proposalId);
        }
      }
    },

    showToast: (message, options) => {
      // A host that has not answered yet is not a failure to read out loud: the
      // shell raises one connecting band while this holds, and the same call is
      // retried by its caller. Without this, every restore that races the boot
      // paints an English `internal/host unavailable` toast (issue: the toast the
      // user saw on every launch).
      if (isHostNotReadyError(message)) {
        get().noteHostLinkStarting();
        return;
      }
      const variant = options?.variant ?? "info";
      const duration =
        options?.duration ??
        (variant === "error" ? TOAST_ERROR_DURATION_MS : TOAST_DURATION_MS);
      set((state) => {
        const kept = state.toasts.filter(
          (item) => item.message !== message || item.variant !== variant ||
            item.sessionId !== options?.sessionId,
        );
        const next = [
          ...kept,
          {
            id: interactionRuntime.nextToastId(),
            message,
            variant,
            duration,
            sound: options?.sound !== false,
            sessionId: options?.sessionId,
          },
        ];
        return { toasts: next.slice(-TOAST_STACK_LIMIT) };
      });
    },
    setRewindDialogOpen: (open) => {
      if (get().rewindDialogOpen !== open) set({ rewindDialogOpen: open });
    },
    setSideQuestionKind: (kind) => {
      if (get().sideQuestionKind !== kind) set({ sideQuestionKind: kind });
    },
    noteHostLinkStarting: () => {
      if (!get().hostLinkStarting) set({ hostLinkStarting: true });
    },
    noteHostLinkReady: () => {
      if (get().hostLinkStarting) set({ hostLinkStarting: false });
    },
    dismissToast: (id) =>
      set((state) => ({
        toasts: state.toasts.filter((item) => item.id !== id),
      })),
  };
}
