// Per-host folders: the bookmarks of the file browser and where its panes open. They live in the
// host record, so they sync with the vault like the rest of the host.
import { core } from "../core/plugin";
import { t } from "../i18n";
import { browse, joinPath, toast, ui, type FilesInfo, type HostData } from "./store";

export type Put = (request: { op: string } & Record<string, unknown>) => Promise<unknown>;

const corePut: Put = request => core().callAsync(request);

/** `~` and `~/…` from `home`; a path without a leading / is taken from `home` too. No trailing slash. */
export function resolveHome(path: string, home: string): string {
  const typed = path.trim();
  const full = typed === "~" ? home : typed.startsWith("~/") ? joinPath(home, typed.slice(2)) : typed.startsWith("/") ? typed : joinPath(home, typed);
  return full.replace(/(.)\/+$/, "$1");
}

/** Where the file browser opens: the host's default remote folder, else the home folder. */
export function remoteStartFolder(data: HostData | undefined, home: string): string {
  const folder = data?.remoteFolder?.trim();
  return folder ? resolveHome(folder, home) : home;
}

/** Where the local pane opens for this host; undefined for the device's default. */
export function localStartFolder(data: HostData | undefined): string | undefined {
  return data?.localFolder?.trim() || undefined;
}

/** Lists the host's default folder once the connection is up; the home folder when that fails. */
export async function openStartFolder(files: FilesInfo): Promise<void> {
  const home = files.home ?? "/";
  const start = remoteStartFolder(ui.hosts.find(record => record.id === files.host)?.data, home);
  if (start !== home) {
    const name = ui.hosts.find(record => record.id === files.host)?.data.name ?? t("the server");
    await browse(files, start, error => t("Could not open the default folder of {name}, {path}: {error}. Opening the home folder.", { name, path: start, error }));
    if (files.path === start) return;
  }
  await browse(files, home);
}

export function hostBookmarks(hostId: string): string[] {
  return ui.hosts.find(record => record.id === hostId)?.data.bookmarks ?? [];
}

function setBookmarks(hostId: string, bookmarks: string[]): HostData | undefined {
  const record = ui.hosts.find(item => item.id === hostId);
  if (!record) return undefined;
  const data: HostData = { ...record.data, bookmarks };
  ui.hosts = ui.hosts.map(item => item.id === hostId ? { ...item, data } : item);
  // An open editor of this host saves its copy later: it must not bring the old list back.
  if (ui.editing?.id === hostId) ui.editing.data.bookmarks = bookmarks;
  return data;
}

/** A host's bookmark saves in flight: the newest change, and the list the vault last stored. */
interface Saving {
  latest: number;
  saved: string[];
  savedVersion: number;
}

const saving = new Map<string, Saving>();

/**
 * Changes the host's bookmarks in memory at once, so the next change starts from this one, then
 * saves the host; the core runs saves in order and each carries the changes before it. Once the
 * newest save ends, a failure puts back the list the vault last stored. False when the host is
 * gone or this save failed.
 */
async function changeBookmarks(hostId: string, change: (bookmarks: string[]) => string[], put: Put): Promise<boolean> {
  const before = [...hostBookmarks(hostId)];
  const bookmarks = change(before);
  const data = setBookmarks(hostId, bookmarks);
  if (!data) return false;
  const state = saving.get(hostId) ?? { latest: 0, saved: before, savedVersion: 0 };
  saving.set(hostId, state);
  const version = ++state.latest;
  let failure: unknown;
  try {
    await put({ op: "records.put", kind: "host", id: hostId, data });
    if (version > state.savedVersion) Object.assign(state, { saved: bookmarks, savedVersion: version });
  } catch (error) {
    failure = error ?? new Error("failed");
  }
  if (version !== state.latest) return failure === undefined;
  saving.delete(hostId);
  if (failure === undefined) return true;
  setBookmarks(hostId, state.saved);
  toast(t("Could not save the bookmarks: {error}", { error: failure instanceof Error ? failure.message : String(failure) }), "error");
  return false;
}

/** Bookmarks a remote folder of a host; one already there stays where it is. */
export async function addBookmark(hostId: string, path: string, put: Put = corePut): Promise<boolean> {
  if (!path || hostBookmarks(hostId).includes(path)) return Boolean(path);
  return changeBookmarks(hostId, bookmarks => [...bookmarks, path], put);
}

export async function removeBookmark(hostId: string, path: string, put: Put = corePut): Promise<boolean> {
  if (!hostBookmarks(hostId).includes(path)) return true;
  return changeBookmarks(hostId, bookmarks => bookmarks.filter(item => item !== path), put);
}
