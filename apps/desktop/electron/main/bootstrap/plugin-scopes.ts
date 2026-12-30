import { isActiveInProject, type ActivationScope } from "@pi-desktop/shared";

/**
 * Refresh the cached plugin scopes from a `plugins.list` payload.
 *
 * Anything that changes a scope goes through host-core, so every read of the
 * list is also the moment to re-learn them.
 */
export function rememberPluginScopeList(
  scopes: Map<string, ActivationScope>,
  list: Array<{ id?: string; scope?: ActivationScope }>,
): void {
  scopes.clear();
  for (const plugin of list) {
    if (typeof plugin?.id === "string" && plugin.scope) {
      scopes.set(plugin.id, plugin.scope);
    }
  }
}

/**
 * Whether a loaded plugin's contributions apply to `projectPath`.
 *
 * `enabled` is already implied — a disabled plugin is never loaded into the
 * runtime — so only the scope is consulted here. A plugin with no cached scope
 * counts as global, which is what every plugin installed before scopes existed
 * was.
 */
export function pluginScopeAppliesToProject(
  scopes: ReadonlyMap<string, ActivationScope>,
  pluginId: string,
  projectPath: string | null | undefined,
): boolean {
  const scope = scopes.get(pluginId);
  if (!scope) return true;
  return isActiveInProject({ enabled: true, scope }, projectPath);
}
