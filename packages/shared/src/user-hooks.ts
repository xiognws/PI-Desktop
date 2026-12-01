/**
 * A hook the user configured, as the settings page shows it (ADR 0431).
 *
 * The row carries the command because it is the user's own text and they must be
 * able to see what they are trusting; it carries the digest because trust is
 * decided on the digest, not on the command's position or name.
 */
export type UserHookRow = {
  /** `PreToolUse` or `PostToolUse`. */
  event: "PreToolUse" | "PostToolUse";
  /** Tool names the hook applies to; `*` or empty matches every tool. */
  matcher: string;
  /** Whether the hook runs a command or POSTs to an endpoint. */
  kind: "command" | "webhook";
  /** The command text, or the URL. What the trust covers, verbatim. */
  action: string;
  /** SHA-256 of `<event>|<matcher>|<command>`, hex. */
  hash: string;
  /** Whether this digest is in the trusted list. An untrusted hook never runs. */
  trusted: boolean;
};

/** The rule the host applies, restated where the UI can explain it. */
export function hookTrustIsTextual(row: Pick<UserHookRow, "hash" | "trusted">): boolean {
  return typeof row.hash === "string" && row.hash.length > 0;
}

/** A digest shortened for display; the full value stays in the row. */
export function shortHookHash(hash: string): string {
  return hash.length <= 12 ? hash : `${hash.slice(0, 12)}…`;
}
