import type { IconKey } from "./icons";

export const PALETTE_GROUP_ORDER = ["Build", "Projects", "Runs", "Settings", "Advanced"] as const;
export type PaletteGroup = (typeof PALETTE_GROUP_ORDER)[number];

export interface PaletteCommand {
  id: string;
  label: string;
  hint?: string;
  group: PaletteGroup;
  keywords: string;
  icon: IconKey;
  perform: () => void | Promise<void>;
}

/** Commands whose label or keywords contain the query (case-insensitive). */
export function filterPaletteCommands<T extends Pick<PaletteCommand, "label" | "keywords">>(
  commands: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...commands];
  return commands.filter(
    (c) => c.label.toLowerCase().includes(q) || c.keywords.toLowerCase().includes(q),
  );
}

/**
 * Group commands in the fixed visual order. The flattened `ordered` list is
 * the keyboard order, so ArrowUp/ArrowDown always follow what is on screen.
 */
export function groupPaletteCommands<T extends Pick<PaletteCommand, "group">>(
  commands: readonly T[],
): { groups: Array<{ group: PaletteGroup; commands: T[] }>; ordered: T[] } {
  const groups = PALETTE_GROUP_ORDER.map((group) => ({
    group,
    commands: commands.filter((c) => c.group === group),
  })).filter((entry) => entry.commands.length > 0);
  return { groups, ordered: groups.flatMap((entry) => entry.commands) };
}

/** Next active index for a navigation key, wrapping at both ends. */
export function nextPaletteIndex(current: number, key: string, count: number): number {
  if (count <= 0) return 0;
  if (key === "ArrowDown") return (current + 1) % count;
  if (key === "ArrowUp") return (current - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return current;
}
