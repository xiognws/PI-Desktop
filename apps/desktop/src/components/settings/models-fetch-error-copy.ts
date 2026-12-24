/**
 * Toast copy for a failed model-list probe (`model-fetch-error.ts`).
 *
 * A probe failure is an event, not a state: the picker reports it once through
 * the app toast stack instead of keeping a classified box inside the dialog,
 * where it would push the panes down for as long as the failure lasts. Every
 * surface that probes the endpoint goes through here, so the same failure says
 * the same thing everywhere.
 */
import type { TFunction } from "i18next";
import { describeModelsFetchError } from "./model-fetch-error.ts";
import type { ProxyRouteInfo } from "@pi-desktop/shared";

/** Kinds where the way out of the machine is the user's next clue. */
const ROUTE_IS_NEWS = new Set(["network", "timeout"]);

/**
 * Where the request actually left, when that is the actionable part of a
 * failure.
 *
 * Only the route the request really took is reported: a direct failure never
 * mentions proxies, and a route the network stack could not name says nothing
 * either. The copy states the fact and stops there — whether the proxy caused
 * the failure is the user's call, not something this line may assert.
 */
export function proxyRouteHint(
  proxy: ProxyRouteInfo | undefined,
  t: TFunction,
): string | null {
  if (proxy?.mode !== "proxy" || !proxy.server) return null;
  return t("settings.probeWentThroughProxy", {
    scheme: (proxy.scheme ?? "proxy").toUpperCase(),
    server: proxy.server,
  });
}

/**
 * One line: the classified summary plus the short technical remainder the
 * classifier considered safe to repeat (`describeModelsFetchError`).
 *
 * The keys stay literal — the renderer's i18n contract is checked from the
 * `t("…")` call sites, and a dynamic key would leave this copy unchecked.
 */
export function modelsFetchErrorText(
  error: string | undefined,
  t: TFunction,
  proxy?: ProxyRouteInfo,
): string {
  const view = describeModelsFetchError(error);
  let summary: string;
  switch (view.kind) {
    case "unauthorized":
      summary = t("errors.PROVIDER_UNAUTHORIZED");
      break;
    case "notFound":
      summary = t("settings.modelsFetchNotFound");
      break;
    case "rateLimited":
      summary = t("errors.PROVIDER_RATE_LIMITED");
      break;
    case "timeout":
      summary = t("errors.TIMEOUT");
      break;
    case "network":
      summary = t("errors.NETWORK_ERROR");
      break;
    case "invalidResponse":
      summary = t("settings.modelsFetchInvalidResponse");
      break;
    case "http":
      summary = t("settings.modelsFetchFailedStatus", {
        status: view.summaryParams?.status ?? 0,
      });
      break;
    default:
      summary = t("settings.modelsFetchFailed");
      break;
  }
  const stated = view.detail ? `${summary} ${view.detail}` : summary;
  // Only a failure with no answer at all can be about the route; a server that
  // answered 401/404/429 has already explained itself.
  if (!ROUTE_IS_NEWS.has(view.kind)) return stated;
  const route = proxyRouteHint(proxy, t);
  return route ? `${stated} · ${route}` : stated;
}
