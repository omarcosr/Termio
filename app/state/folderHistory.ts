// The file browser's folder history: how often and when each folder was opened, remote ones on any
// host and local ones apart, so each path field offers the ones in use. Saved per vault in the
// `folders` settings record.
import { store } from "@tarve/core";
import { core } from "../core/plugin";
import type { Put } from "./folders";
import type { VaultRecord } from "./store";

/** How many folders the path field offers. */
export const HISTORY_SHOWN = 8;
/** How many folders are remembered; the least recently opened go first. */
export const HISTORY_KEPT = 100;

export interface FolderVisit {
  count: number;
  /** When it was last opened (ms). */
  last: number;
}

export type Visits = Record<string, FolderVisit>;

/** Which path field a history belongs to. */
export type HistorySide = "remote" | "local";

/** Folder path → its visits, per side. */
export const folderHistory = store({ remote: {} as Visits, local: {} as Visits });

export function loadFolderHistory(list: <T>(kind: string) => VaultRecord<T>[]): void {
  const saved = list<{ visits?: Visits; local?: Visits }>("settings").find(record => record.id === "folders")?.data;
  folderHistory.remote = { ...saved?.visits };
  folderHistory.local = { ...saved?.local };
}

// Async, so a core that is not loaded fails the save like any other error rather than throwing.
const corePut: Put = async request => core().callAsync(request);

/** A failed save only loses the ordering, so it is not worth an error on screen. */
async function save(side: HistorySide, visits: Visits, put: Put): Promise<void> {
  folderHistory[side] = visits;
  await put({ op: "records.put", kind: "settings", id: "folders", data: { visits: folderHistory.remote, local: folderHistory.local } }).catch((error: unknown) => console.error("[termio] folder history", error));
}

/** Records that a folder was opened. */
export async function noteFolder(side: HistorySide, path: string, now = Date.now(), put: Put = corePut): Promise<void> {
  const visits: Visits = { ...folderHistory[side], [path]: { count: (folderHistory[side][path]?.count ?? 0) + 1, last: now } };
  await save(side, Object.fromEntries(Object.entries(visits).sort(([, a], [, b]) => b.last - a.last).slice(0, HISTORY_KEPT)), put);
}

/** Takes a folder out of the history. */
export async function forgetFolder(side: HistorySide, path: string, put: Put = corePut): Promise<void> {
  const { [path]: _, ...rest } = folderHistory[side];
  await save(side, rest, put);
}

/** The most opened folders holding `typed`, the more recent first on a tie; `except` left out. */
export function frequentFolders(visits: Visits, typed = "", except?: string): string[] {
  const needle = typed.trim().toLowerCase();
  return Object.entries(visits)
    .filter(([path]) => path !== except && (!needle || path.toLowerCase().includes(needle)))
    .sort(([, a], [, b]) => b.count - a.count || b.last - a.last)
    .slice(0, HISTORY_SHOWN)
    .map(([path]) => path);
}
