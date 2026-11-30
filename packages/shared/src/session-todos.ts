export const TODO_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "cancelled",
] as const;

export type TodoStatus = (typeof TODO_STATUSES)[number];
export type TodoPriority = "high" | "medium" | "low";

/**
 * One checklist row.
 *
 * `id`, `dependsOn` and `acceptance` arrived with the dependency graph (ADR 0420).
 * They are optional on purpose: a snapshot written by a build that predates the
 * graph, or an item the model wrote without naming it, is still a valid row — and
 * the renderer must not treat a missing id as a broken row.
 */
export type SessionTodo = {
  /** Name a dependency points at. Derived as `t{position+1}` when omitted. */
  id?: string;
  content: string;
  status: TodoStatus;
  priority: TodoPriority;
  /** Ids of items in this list that must be `completed` first. */
  dependsOn?: string[];
  /** What "done" means for this item, when the model wrote it down. */
  acceptance?: string;
};

export type SessionTodoSnapshot = {
  sessionId: string;
  todos: SessionTodo[];
  revision: number;
  updatedAt: number;
};

/**
 * How one row reads against the graph.
 *
 * `blockedBy` is empty for a row with no dependencies, for a row whose
 * dependencies are all `completed`, and for a row that is already finished — a
 * finished item is not "waiting" on anything. A cancelled dependency counts as
 * unresolved: cancelling work does not perform it (ADR 0420).
 */
export type TodoGraphRow = {
  index: number;
  /** Contents of the dependencies that are not `completed` yet. */
  blockedBy: string[];
  /** Ids of `blockedBy`, for a message shaped like the host's refusal. */
  blockedByIds: string[];
};

/**
 * The graph as the dock needs it: per-row blocking plus the two counts the tool
 * result also reports. One rule, so a row and the header cannot disagree.
 */
export function todoGraphState(todos: readonly SessionTodo[]): {
  rows: TodoGraphRow[];
  /** Items that can start now: `pending` with every dependency completed. */
  ready: number;
  /** Items that cannot start yet: `pending` and waiting on something. */
  blocked: number;
} {
  const byId = new Map<string, SessionTodo>();
  for (const todo of todos) {
    if (todo.id) byId.set(todo.id, todo);
  }

  const rows: TodoGraphRow[] = todos.map((todo, index) => {
    const settled = todo.status === "completed" || todo.status === "cancelled";
    const blockedByIds: string[] = [];
    const blockedBy: string[] = [];
    if (!settled) {
      for (const id of todo.dependsOn ?? []) {
        const dependency = byId.get(id);
        // An id the list no longer holds cannot be waited on; showing a ghost
        // dependency would freeze the row forever.
        if (!dependency || dependency.status === "completed") continue;
        blockedByIds.push(id);
        blockedBy.push(dependency.content);
      }
    }
    return { index, blockedBy, blockedByIds };
  });

  let ready = 0;
  let blocked = 0;
  todos.forEach((todo, index) => {
    if (todo.status !== "pending") return;
    if (rows[index].blockedByIds.length > 0) blocked += 1;
    else ready += 1;
  });

  return { rows, ready, blocked };
}
