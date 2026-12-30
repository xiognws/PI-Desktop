/**
 * Registers the `autotest://` scheme handler with Electron.
 *
 * The handler itself is Electron-free (`autotest/ui-protocol.ts`) so its asset
 * resolution and path guards are covered by `node --test`; this
 * file is the single line that hands it to the protocol registry. The scheme's
 * privileges are reserved next to the other host-owned schemes in
 * `plugin-schemes.ts`, because Electron accepts `registerSchemesAsPrivileged`
 * only once per process.
 */
import { protocol } from "electron";
import { AUTOTEST_UI_SCHEME, createUiRequestHandler, type UiRequestHandlerDeps } from "../autotest/ui-protocol";

export type AutotestUiProtocolDeps = Pick<UiRequestHandlerDeps, "resolveRoot" | "log">;

export function installAutotestUiProtocol(deps: AutotestUiProtocolDeps): void {
  protocol.handle(AUTOTEST_UI_SCHEME, createUiRequestHandler(deps));
}
