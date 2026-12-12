// The file browser's folder history: how often and when each folder was opened, remote ones on any
// host and local ones apart, so each path field offers the ones in use. Kept on this device only
// (device.ts), never in the vault.
import { store } from "@tarve/core";
import { device, type DeviceState } from "./device";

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

export function loadFolderHistory(saved: DeviceState["folders"]): void {
  folderHistory.remote = { ...saved?.remote };
  folderHistory.local = { ...saved?.local };
}

/** Where both histories go once one changes. */
export type KeepFolders = (folders: { remote: Visits; local: Visits }) => void;

const keepFolders: KeepFolders = folders => device.keep("folders", folders);

function save(side: HistorySide, visits: Visits, keep: KeepFolders): void {
  folderHistory[side] = visits;
  keep({ remote: folderHistory.remote, local: folderHistory.local });
}

/** Records that a folder was opened. */
export function noteFolder(side: HistorySide, path: string, now = Date.now(), keep = keepFolders): void {
  const visits: Visits = { ...folderHistory[side], [path]: { count: (folderHistory[side][path]?.count ?? 0) + 1, last: now } };
  save(side, Object.fromEntries(Object.entries(visits).sort(([, a], [, b]) => b.last - a.last).slice(0, HISTORY_KEPT)), keep);
}

/** Takes a folder out of the history. */
export function forgetFolder(side: HistorySide, path: string, keep = keepFolders): void {
  const { [path]: _, ...rest } = folderHistory[side];
  save(side, rest, keep);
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
