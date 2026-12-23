/**
 * WorkBuddy as an in-app provider.
 *
 * The gateway behind this descriptor is the vendored MIT bridge in this
 * directory (`server.cjs` / `core.cjs` / `dashboard.cjs` / `home.cjs`, taken
 * from the `community.workbuddy-connect` plugin). `gateway.cjs` is our own
 * transport shim; it is the only file here we wrote.
 *
 * The bridge reads the login the WorkBuddy desktop client already made, which
 * is why no API key is ever pasted by the user: the loopback key is generated
 * here, handed to the gateway, and stored on the provider row as its secret.
 * That login (and the catalog cache beside it) is read from this app's own
 * profile directory — `.pi-workbuddy-connect/in-app`, resolved by
 * `inAppProviderDataDir` in `gateway-process.ts` — never the plugin's own, so two
 * bridges never share a token file. The first run copies what an earlier build
 * left in the shared directory into it (`migrateLegacyProviderState`).
 */
import type { InAppProvider } from "../types.ts";

export const WORKBUDDY_PRODUCT = "workbuddy";

/** `service` the bundled bridge reports on `/healthz`; other instances share it. */
export const WORKBUDDY_SERVICE = "pi-workbuddy-connect";

/**
 * The loopback port this app prefers for its own gateway.
 *
 * Deliberately **not** the plugin's `18765`. Both bridges report the same
 * `service` (`pi-workbuddy-connect`) and both answer `/healthz`, so a shared
 * default port makes two different implementations contend for one number: the
 * second one binds elsewhere, adoption cannot tell "ours that walked" from
 * "theirs", and a catalog or token file gets rewritten underneath its owner.
 * A port of its own keeps the two installations from ever meeting.
 */
export const WORKBUDDY_GATEWAY_PORT = 18795;

export const workbuddyProvider: InAppProvider = {
  id: "workbuddy",
  label: "WorkBuddy",
  defaultPort: WORKBUDDY_GATEWAY_PORT,
  healthPath: "/healthz",
  // The bridge answers `/<product>/v1/...`; omitting `/v1` answers
  // `{"message":"Unknown bridge endpoint"}`, so the base URL carries it.
  openaiBasePath: `/${WORKBUDDY_PRODUCT}/v1`,
  product: WORKBUDDY_PRODUCT,
  service: WORKBUDDY_SERVICE,
  creditsPath: `/${WORKBUDDY_PRODUCT}/v1/credits`,
  statusPath: `/${WORKBUDDY_PRODUCT}/v1/status`,
};

export default workbuddyProvider;
