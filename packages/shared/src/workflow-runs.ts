/**
 * One recorded workflow run, as the settings panel shows it (ADR 0433).
 *
 * A run is the only place the answer to "which step failed" survives the turn that
 * produced it, so the panel shows the record rather than a live view: the run is
 * already over by the time anyone goes looking.
 */
export type WorkflowRunRow = {
  runId: string;
  workflowId?: string;
  sessionId?: string;
  finished?: boolean;
  failedStep?: string | null;
  startedAt?: number;
  updatedAt?: number;
  steps?: number;
  /** True when the record exists but could not be parsed; it is not hidden. */
  unreadable?: boolean;
};

/** Short, sortable timestamp for a run row: `12-02 11:44`. */
export function formatRunTime(value: number | undefined): string {
  if (!value || !Number.isFinite(value)) return "-";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "-";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
