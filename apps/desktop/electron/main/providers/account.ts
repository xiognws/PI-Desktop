/**
 * Whether the machine's WorkBuddy client is signed in — as the gateway sees it.
 *
 * The gateway owns the credential, so it owns this answer; Main only relays it.
 * It exists because "not signed in" was the one thing a user could not check
 * anywhere: the settings card showed the port and the model count, and the
 * failure surfaced only inside a turn, as an error with no cause.
 *
 * Never throws. A gateway that cannot be asked is `unknown`, which is not the
 * same claim as `signed-out` and must not be rendered as one.
 */

export type InAppProviderAccountState = "signed-in" | "signed-out" | "unknown";

export type InAppProviderAccount = {
  state: InAppProviderAccountState;
  /** Stable machine-readable cause from the gateway (`no-credential`, ...). */
  reasonCode?: string;
  /** The gateway's own sentence, when it gave one. */
  reason?: string;
  /** Epoch ms of the read that produced this state. */
  checkedAt: number;
};

export type ReadAccountInput = {
  /** Loopback origin, e.g. `http://127.0.0.1:18765`. */
  origin: string;
  /** Descriptor's status route, e.g. `/workbuddy/v1/status`. */
  path: string;
  /** The local API key the gateway was started with. */
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** Map one gateway answer to an account state; never throws. */
export async function readAccount(input: ReadAccountInput): Promise<InAppProviderAccount> {
  const request = input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 5_000);
  const checkedAt = Date.now();
  let response: Response;
  try {
    response = await request(`${input.origin}${input.path}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${input.apiKey}`, Accept: "application/json" },
      signal: controller.signal,
    });
  } catch {
    return { state: "unknown", reasonCode: "unreachable", checkedAt };
  } finally {
    clearTimeout(timer);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }
  if (!response.ok) {
    return { state: "unknown", reasonCode: `http-${response.status}`, checkedAt };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { state: "unknown", reasonCode: "unreadable-answer", checkedAt };
  }
  const body = payload as { state?: unknown; reasonCode?: unknown; reason?: unknown };
  const state = body.state === "signed-in" || body.state === "signed-out" ? body.state : "unknown";
  const reasonCode = optionalText(body.reasonCode);
  const reason = optionalText(body.reason);
  return {
    state,
    ...(reasonCode === undefined ? {} : { reasonCode }),
    ...(reason === undefined ? {} : { reason }),
    checkedAt,
  };
}
