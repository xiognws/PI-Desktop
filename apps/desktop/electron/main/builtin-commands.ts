import type { CommandItem, ComposerCommand } from "@pi-workspace/shared";

/**
 * Single source of truth for first-party commands: the palette search list
 * and the composer "/" menu aliases both derive from it (D123, spec 04 §7).
 */
export type BuiltinCommandDef = CommandItem & {
  /** Composer slash alias, unique across the merged command namespace. */
  slash: string;
};

export const BUILTIN_COMMANDS: BuiltinCommandDef[] = [
  { id: "builtin.session.new", title: "New task", category: "Session", keywords: ["new", "chat", "task"], source: "builtin", slash: "new" },
  { id: "builtin.agent.compact", title: "Compact conversation context", category: "Session", keywords: ["compact", "context", "tokens"], source: "builtin", slash: "compact" },
  { id: "builtin.session.btw", title: "Ask beside the conversation", category: "Session", keywords: ["btw", "aside", "side", "question"], source: "builtin", slash: "btw" },
  { id: "builtin.session.recap", title: "Recap where this session stands", category: "Session", keywords: ["recap", "summary", "where", "status"], source: "builtin", slash: "recap" },
  { id: "builtin.session.rewind", title: "Rewind to an earlier turn", category: "Session", keywords: ["rewind", "checkpoint", "undo", "restore", "history"], source: "builtin", slash: "rewind" },
  { id: "builtin.mode.agent", title: "Switch to Agent mode", category: "Session", keywords: ["mode", "agent"], source: "builtin", slash: "agent-mode" },
  { id: "builtin.mode.plan", title: "Switch to Plan mode", category: "Session", keywords: ["mode", "plan", "planning"], source: "builtin", slash: "plan-mode" },
  { id: "builtin.mode.goal", title: "Switch to Goal mode", category: "Session", keywords: ["mode", "goal", "objective", "autonomous"], source: "builtin", slash: "goal-mode" },
  { id: "builtin.mode.debug", title: "Switch to Debug mode", category: "Session", keywords: ["mode", "debug", "bug", "reproduce", "diagnose", "investigate"], source: "builtin", slash: "debug-mode" },
  { id: "builtin.session.fast", title: "Toggle Fast mode", category: "Session", keywords: ["fast", "speed", "priority", "service tier"], source: "builtin", slash: "fast" },
  { id: "builtin.browser.pick", title: "Point at an element in the browser", category: "Browser", keywords: ["pick", "element", "select", "browser", "annotate", "inspect"], source: "builtin", slash: "pick" },
];

/** Palette-shaped items (no slash field leaks into the palette contract). */
export function builtinPaletteItems(): CommandItem[] {
  return BUILTIN_COMMANDS.map(({ slash: _slash, ...item }) => item);
}

/** Composer "/" menu entries for the builtin group. */
export function builtinComposerCommands(): ComposerCommand[] {
  return BUILTIN_COMMANDS.map((def) => ({
    name: def.slash,
    kind: "builtin",
    title: def.title,
    ...(def.category ? { description: def.category } : {}),
    id: def.id,
  }));
}
