// The command palette's history: when each command was last chosen, so the palette opens with the
// ones in use on top. Kept on this device only (device.ts), never in the vault.
import { store, type CommandItem } from "@tarve/core";
import { t } from "../i18n";
import { device } from "./device";

/** How many used commands the palette lifts into its first group. */
export const RECENT_LIMIT = 8;

/** Command value → when it was last chosen (ms). */
export const commandUse = store({ last: {} as Record<string, number> });

export function loadCommandUse(saved: Record<string, number> | undefined): void {
  commandUse.last = { ...saved };
}

/** Records a choice. */
export function noteCommand(value: string, now = Date.now(), keep = (last: Record<string, number>) => device.keep("commands", last)): void {
  commandUse.last = { ...commandUse.last, [value]: now };
  keep(commandUse.last);
}

/** The commands used most recently first, under their own group; the rest as given. */
export function byUse(items: CommandItem[], last: Record<string, number> = commandUse.last): CommandItem[] {
  const used = items.filter(item => last[item.value] !== undefined).sort((a, b) => last[b.value]! - last[a.value]!).slice(0, RECENT_LIMIT);
  const lifted = new Set(used.map(item => item.value));
  return [...used.map(item => ({ ...item, group: t("Recently used") })), ...items.filter(item => !lifted.has(item.value))];
}
