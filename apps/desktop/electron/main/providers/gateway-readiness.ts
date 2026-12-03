/**
 * Bounded wait for the in-app gateways before a turn resolves its provider.
 *
 * A turn does not dial a provider row on every request: the launch resolves the
 * row once, and the endpoint it reads is frozen into the turn. That is fine
 * while the row is current, and wrong for exactly one window — the boot, where
 * the row still names the loopback port a previous run used until this run's
 * gateway has answered and been published. A turn started in that window sends
 * every attempt to a port nothing is listening on and fails as
 * `provider error (transport)`, even though the gateway it wanted was starting
 * the whole time.
 *
 * So the prompt path waits here first. Waiting is cheap and idempotent in the
 * steady state — the supervisor answers immediately when every enabled gateway
 * is already serving — and the wait is bounded, because a gateway that cannot
 * start must fail the turn with its own error rather than hold the composer.
 */

/** How long a turn may wait for a gateway that is still starting. */
export const IN_APP_GATEWAY_READY_TIMEOUT_MS = 30_000;

export type GatewayReadinessLogger = (
  level: "info" | "warn",
  message: string,
  data?: Record<string, unknown>,
) => void;

export type GatewayReadinessResult = {
  /** The supervisor finished bringing the gateways up inside the budget. */
  served: boolean;
  /** How long the wait actually took, in milliseconds. */
  waitedMs: number;
};

/**
 * Await {@link ensure}, or give up after `timeoutMs`. Never throws.
 *
 * A rejection is reported and treated as "not served": the supervisor already
 * logs the reason it could not start, and a turn must not be aborted here — the
 * provider's own error is the one the user needs to see.
 */
export async function awaitInAppGateways(input: {
  ensure: () => Promise<void>;
  log: GatewayReadinessLogger;
  timeoutMs?: number;
  now?: () => number;
}): Promise<GatewayReadinessResult> {
  const now = input.now ?? (() => Date.now());
  const timeoutMs = input.timeoutMs ?? IN_APP_GATEWAY_READY_TIMEOUT_MS;
  const startedAt = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Referenced on purpose: a request handler is awaiting this wait, so the
  // process must stay alive until the budget expires. (The supervisor's own
  // restart timers are unref'd because nobody awaits them.)
  const expired = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const outcome = await Promise.race([
      input.ensure().then(
        () => "served" as const,
        (error: unknown) => {
          input.log("warn", "in-app provider startup failed", { error: String(error) });
          return "failed" as const;
        },
      ),
      expired,
    ]);
    const waitedMs = now() - startedAt;
    if (outcome === "timeout") {
      input.log("warn", "in-app gateway still starting; the turn continues without waiting", {
        waitedMs,
        timeoutMs,
      });
      return { served: false, waitedMs };
    }
    if (waitedMs >= 1_000) {
      // Only worth a line when the wait was long enough to be the reason the
      // turn felt slow; the steady-state path must stay silent.
      input.log("info", "waited for the in-app gateway before starting the turn", { waitedMs });
    }
    return { served: outcome === "served", waitedMs };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
