import { CANVAS_SCHEME } from "./theme-canvas-protocol";
import { protocol } from "electron";
import { AUTOTEST_UI_SCHEME_PRIVILEGES } from "../autotest/ui-protocol";
import { GEN_UI_SCHEME_PRIVILEGES } from "./gen-ui-protocol";
import { PLUGIN_ASSET_SCHEME_PRIVILEGES } from "./plugin-asset-protocol";
import { PLUGIN_RENDERER_SCHEME_PRIVILEGES } from "./plugin-renderer-protocol";

/**
 * Reserve every host-owned scheme before the app is ready: the plugin schemes,
 * the GenUI visualization scheme, and the AutoTest workbench scheme.
 *
 * Electron accepts `registerSchemesAsPrivileged` once per process: a second
 * call replaces the secure/fetch/CORS scheme lists that child processes
 * inherit, so the renderer would quietly lose the privileges of whichever
 * scheme registered first. Each protocol module owns its privileges; this is
 * the one place that registers them, together.
 */
let registered = false;

export function registerPluginSchemes(): void {
  // Entry reserves the schemes before the launch mark paints; the composition
  // root calls again once it is imported after ready. Electron rejects a call
  // after `ready`, and a second registration would replace the privilege lists.
  if (registered) return;
  registered = true;
  protocol.registerSchemesAsPrivileged([
    CANVAS_SCHEME,
    AUTOTEST_UI_SCHEME_PRIVILEGES,
    PLUGIN_ASSET_SCHEME_PRIVILEGES,
    PLUGIN_RENDERER_SCHEME_PRIVILEGES,
    GEN_UI_SCHEME_PRIVILEGES,
  ]);
}
