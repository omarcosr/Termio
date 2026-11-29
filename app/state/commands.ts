// The command palette's history: when each command was last chosen, so the palette opens with the
// ones in use on top. Saved per vault in the `commands` settings record, like the name filters.
import { store, type CommandItem } from "@tarve/core";
import { core } from "../core/plugin";
import { t } from "../i18n";
import type { Put } from "./folders";
import type { VaultRecord } from "./store";

/** How many used commands the palette lifts into its first group. */
export const RECENT_LIMIT = 8;

/** Command value → when it was last chosen (ms). */
export const commandUse = store({ last: {} as Record<string, number> });

export function loadCommandUse(list: <T>(kind: string) => VaultRecord<T>[]): void {
  commandUse.last = { ...list<{ last?: Record<string, number> }>("settings").find(record => record.id === "commands")?.data.last };
}

const corePut: Put = request => core().callAsync(request);

/** Records a choice; a failed save only loses the ordering, so it is not worth an error on screen. */
export async function noteCommand(value: string, now = Date.now(), put: Put = corePut): Promise<void> {
  commandUse.last = { ...commandUse.last, [value]: now };
  await put({ op: "records.put", kind: "settings", id: "commands", data: { last: commandUse.last } }).catch((error: unknown) => console.error("[termio] command history", error));
}

/** The commands used most recently first, under their own group; the rest as given. */
export function byUse(items: CommandItem[], last: Record<string, number> = commandUse.last): CommandItem[] {
  const used = items.filter(item => last[item.value] !== undefined).sort((a, b) => last[b.value]! - last[a.value]!).slice(0, RECENT_LIMIT);
  const lifted = new Set(used.map(item => item.value));
  return [...used.map(item => ({ ...item, group: t("Recently used") })), ...items.filter(item => !lifted.has(item.value))];
}
