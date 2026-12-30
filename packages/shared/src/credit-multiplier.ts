/**
 * Credit multipliers a provider publishes for its models.
 *
 * A gateway reports what one call costs in its own credit currency, spelled
 * the way its model list spells it: `x0.03 credits`, `x1.29 credits`, `free`.
 * That string is the provider's statement about the model; this module turns
 * it into a number so surfaces can show it, badge it and order by it, and
 * reports "unknown" separately from "zero" — a model the provider priced at
 * nothing must not look like a model it never priced.
 *
 * Nothing here charges anything. The multiplier is descriptive evidence: the
 * provider decides what a call costs, and no local arithmetic overrides that.
 */

/**
 * What a published multiplier means, in the three states a caller must tell
 * apart.
 */
export type CreditMultiplier =
  | { kind: "known"; value: number }
  /** The provider said this model costs nothing. */
  | { kind: "free" }
  /** The provider published nothing, or something unreadable. */
  | { kind: "unknown" };

const FREE_WORDS = new Set(["free", "zero", "0"]);

/**
 * Parse a published multiplier.
 *
 * Accepts what providers actually write — `x0.03 credits`, `×1.5`, `0.29`,
 * `free` — and refuses anything else rather than guessing a number. An
 * unrecognized string is `unknown`, never `free` and never a fabricated rate.
 */
export function parseCreditMultiplier(raw?: string | null): CreditMultiplier {
  if (typeof raw !== "string") return { kind: "unknown" };
  const text = raw.trim().toLowerCase();
  if (!text) return { kind: "unknown" };
  if (FREE_WORDS.has(text)) return { kind: "free" };

  // The leading marker is decorative: `x`, the multiplication sign, or absent.
  const body = text.replace(/^[x×*]\s*/u, "");
  // Trailing unit words (`credits`, `credit`) carry no number of their own.
  const numeric = body.replace(/\s*credits?$/u, "").trim();
  if (!/^\d+(?:\.\d+)?$/u.test(numeric)) return { kind: "unknown" };

  const value = Number(numeric);
  if (!Number.isFinite(value)) return { kind: "unknown" };
  return value === 0 ? { kind: "free" } : { kind: "known", value };
}

/**
 * The number to compare and sort by, or `undefined` when the provider never
 * priced the model.
 *
 * Free is a real, knowable price (`0`), so it sorts below every paid model
 * instead of disappearing into the unknown bucket.
 */
export function creditMultiplierValue(raw?: string | null): number | undefined {
  const parsed = parseCreditMultiplier(raw);
  switch (parsed.kind) {
    case "known":
      return parsed.value;
    case "free":
      return 0;
    default:
      return undefined;
  }
}

/**
 * Compact label for a badge or a model row, e.g. `x0.03`, `x1.29`, `Free`.
 * Returns `undefined` when there is nothing honest to show.
 */
export function formatCreditMultiplier(raw?: string | null): string | undefined {
  const parsed = parseCreditMultiplier(raw);
  if (parsed.kind === "free") return "Free";
  if (parsed.kind === "unknown") return undefined;
  // Up to four decimals, with no trailing zeros: `x0.03`, `x1.5`, `x2`.
  return `x${String(Number(parsed.value.toFixed(4)))}`;
}

/**
 * Compare two published multipliers for ordering.
 *
 * Unknown multipliers sort last: a model the provider never priced should not
 * outrank a cheap one, and should not silently lead the list either.
 */
export function compareCreditMultipliers(
  a?: string | null,
  b?: string | null,
): number {
  const left = creditMultiplierValue(a);
  const right = creditMultiplierValue(b);
  if (left === undefined && right === undefined) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  return left - right;
}
