/**
 * Why an in-app gateway has nothing to offer — one decision, in one place.
 *
 * An empty model list has three causes and only one of them is the user's to fix,
 * so the card must not render them the same way:
 *
 * - the vendor client the bridge reads a login from is not installed, which no
 *   retry can fix and which also empties the balance;
 * - the client is installed but signed out, which a sign-in fixes;
 * - neither, and the list is simply behind.
 *
 * Free of React and of the gateway transport so a test can pin the precedence,
 * which is the part that goes wrong when each surface decides for itself.
 */

export type InAppProviderAdvice =
  | { kind: "desktop-app-missing"; searched?: "environment" | "complete" }
  | { kind: "signed-out"; reason: string; reasonCode?: string }
  | { kind: "no-models" };

export type InAppProviderAdviceInput = {
  /** The gateway answered `/healthz` and its row names its port. */
  running: boolean;
  /** Models the last successful start published. */
  models: number;
  account?: {
    state: "signed-in" | "signed-out" | "unknown";
    reasonCode?: string;
    reason?: string;
  };
  credential?: {
    desktopApp: "found" | "missing";
    searched?: "environment" | "complete";
  };
};

/**
 * The advice for this provider, or `undefined` when there is nothing to say.
 *
 * A missing desktop client wins over everything: while it is missing the gateway
 * cannot hold a credential, so `signed-out` is a symptom of it rather than a second
 * thing to fix, and an empty list is expected rather than late. `unknown` stays
 * silent — it is not a claim that anything is wrong.
 */
export function inAppProviderAdvice(
  input: InAppProviderAdviceInput,
): InAppProviderAdvice | undefined {
  if (input.credential?.desktopApp === "missing") {
    return input.credential.searched === undefined
      ? { kind: "desktop-app-missing" }
      : { kind: "desktop-app-missing", searched: input.credential.searched };
  }
  if (input.account?.state === "signed-out") {
    const reason = input.account.reason ?? input.account.reasonCode ?? "";
    return input.account.reasonCode === undefined
      ? { kind: "signed-out", reason }
      : { kind: "signed-out", reason, reasonCode: input.account.reasonCode };
  }
  if (input.running && input.models === 0) return { kind: "no-models" };
  return undefined;
}
