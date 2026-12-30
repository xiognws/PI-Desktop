/**
 * Bundled plugins, as a launch hands them to host-core.
 *
 * A bundled plugin is not a fixture: it is a row the app reconciles from the
 * directory this build ships, enabled through Settings. Suites that need one
 * should say so the same way in every place — point host-core at that directory
 * and turn the plugin on — instead of copying the plugin somewhere else and
 * dev-loading it, which exercises a path no user takes.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** The directory a launch tells host-core about: `PI_DESKTOP_BUILTIN_PLUGINS_DIR`. */
export function bundledPluginsDir(root) {
  return join(root, "apps", "desktop", "resources", "plugins");
}

/** Ids of every plugin this build ships, in directory order. */
export function bundledPluginIds(dir) {
  const ids = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const manifest = JSON.parse(readFileSync(join(dir, entry.name, "manifest.json"), "utf8"));
      if (typeof manifest?.id === "string" && manifest.id.length > 0) ids.push(manifest.id);
    } catch {
      // A directory without a readable manifest is not a plugin this build ships.
    }
  }
  return ids;
}

/**
 * Turn a bundled plugin on the way a user does: answer its permission prompt,
 * then enable it. Permissions are the ones its manifest declares.
 */
export async function enableBundledPlugin(host, id, permissions) {
  if (permissions && permissions.length > 0) {
    await host.call("plugins.grantPermissions", { id, permissions });
  }
  return host.call("plugins.enable", { id });
}
