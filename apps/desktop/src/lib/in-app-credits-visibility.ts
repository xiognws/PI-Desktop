/**
 * The one "should the credit chip exist" decision.
 *
 * Kept free of React and transport so Main's tests and every renderer surface
 * can call the same function: the composer chip, its popover, the model-picker
 * group header and the settings card must not answer it differently.
 */

export type CreditsFailureReason =
  | "hard_credit"
  | "session_dead"
  | "signed_out"
  | "unavailable"
  | "no_credits_path"
  | "not_running";

/**
 * The chip exists only for a metered account with credit left.
 *
 * No credit surface, an unmetered plan (`free`), a failed read and a zero or
 * unknown balance all hide it — and a hidden chip takes no layout space. The
 * settings card still explains every one of those states, which is how a user
 * finds out why it is absent.
 */
export function creditsVisibility(input: {
  hasCreditsPath: boolean;
  free?: boolean;
  total?: number | null;
  reason?: CreditsFailureReason;
}): "show" | "hide" {
  if (!input.hasCreditsPath) return "hide";
  if (input.reason !== undefined) return "hide";
  if (input.free === true) return "hide";
  const total = input.total;
  if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) return "hide";
  return "show";
}

/**
 * How often a balance is re-read while an in-app model is in use.
 *
 * One read is not one request: the gateway answers it with a billing call plus,
 * on a cold catalog, a model-list call. At five seconds that is roughly 1 400
 * upstream requests an hour from one idle window, which is both pointless (a
 * balance moves when a message is sent, and the send path already refreshes it)
 * and unlike any client the vendor ships — theirs re-reads its balance on its
 * own much slower clock. A minute keeps the chip honest after a send and stays
 * inside what a signed-in client looks like.
 */
export const CREDITS_POLL_INTERVAL_MS = 60_000;

/** The minimum an in-app surface has to say for the polling decision. */
export type InAppPollSurface = { providerId: string | null };

/** The parts of a surface the composer balance chip reads. */
export type CreditsChipSurface = InAppPollSurface & {
  running: boolean;
  creditsPath?: string;
};

export type CreditsChipView = {
  total: number;
  accounts: readonly { name: string; remain: number; size: number }[];
};

/**
 * The balance the composer chip may show for the selected model's provider.
 *
 * A balance belongs to the built-in gateway account, so the chip exists only
 * while the selected model is served by a running gateway row that exposes a
 * credit route of its own. Another provider, a stopped gateway, an unmetered
 * plan, a failed read and a zero balance all render nothing.
 */
export function creditsChipView(input: {
  providerId?: string;
  surface?: CreditsChipSurface;
  result?: {
    ok: boolean;
    credits?: {
      free?: boolean;
      total: number;
      accounts: readonly { name: string; remain: number; size: number }[];
    };
  } | null;
}): CreditsChipView | null {
  const surface = input.surface;
  if (!surface || !input.providerId || surface.providerId !== input.providerId) return null;
  if (!surface.running || !surface.creditsPath) return null;
  const result = input.result;
  if (!result?.ok || !result.credits) return null;
  const { free, total, accounts } = result.credits;
  if (creditsVisibility({ hasCreditsPath: true, free, total }) !== "show") return null;
  return { total, accounts };
}

/** Whole credit amounts stay bare; fractions keep at most two decimals. */
export function formatCreditsAmount(amount: number): string {
  if (Number.isInteger(amount)) return String(amount);
  return String(Math.round(amount * 100) / 100);
}

/**
 * Whether a balance should be polled right now.
 *
 * One rule, and it is the user's own situation: the model selected for this
 * session (or for the draft) is served by an in-app gateway. A balance nobody is
 * spending is read once per cache window instead of once per poll interval.
 */
export function shouldPollCredits(
  surfaces: readonly InAppPollSurface[],
  providerId: string | undefined,
): boolean {
  if (typeof providerId !== "string" || providerId === "") return false;
  return surfaces.some((surface) => surface.providerId === providerId);
}
