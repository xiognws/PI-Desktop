/** Column definition for `DataTable.vue`. */
export type DataColumn = {
  /** Key into the row object; the `cell-<key>` slot can override the rendering. */
  key: string
  label: string
  align?: 'left' | 'right'
  /** CSS width for the `<col>` (e.g. '56px', '160px', '1fr'). Omit for auto. */
  width?: string
  sortable?: boolean
  class?: string
}
