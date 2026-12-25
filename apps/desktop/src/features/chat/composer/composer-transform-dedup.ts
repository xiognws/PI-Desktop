/**
 * Composer transforms are aggregated across every enabled + ready plugin, so
 * two plugins contributing the same transform id would each render a button.
 *
 * Dedup rule: the first entry per `id` wins. "First" follows input order,
 * which is the plugin iteration order of the aggregation site in Composer.
 * Titles are i18n-localized per plugin and must never be the dedup key —
 * only the stable transform `id` identifies a transform.
 */
export function dedupeComposerTransformsById<T extends { id: string }>(transforms: T[]): T[] {
  const seenIds = new Set<string>();
  const deduped: T[] = [];

  for (const transform of transforms) {
    if (seenIds.has(transform.id)) continue;
    seenIds.add(transform.id);
    deduped.push(transform);
  }

  return deduped;
}
