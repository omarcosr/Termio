// The file browser's local side: the folder of this computer shown beside the remote one, how the
// two folders compare, and synchronized browsing, where a move on one side is made on the other.
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { browse, downloadEntries, joinPath, makeDirectory, refresh, toast, ui, type FilesInfo, type RemoteEntry } from "./store";
import { localStartFolder } from "./folders";
import { noteFolder } from "./folderHistory";
import { t } from "../i18n";
import { ANDROID, compact } from "../ui/kit";

export const WINDOWS_PATHS = process.platform === "win32";

export type SortKey = "name" | "size" | "modified";

/** One browser's local side. Entries have the remote shape, so both sides list and compare alike. */
export interface LocalState {
  open: boolean;
  /** Directory comparison: entries that differ between the two folders are highlighted. */
  compare: boolean;
  /** Synchronized browsing: opening or leaving a folder on one side does the same on the other. */
  sync: boolean;
  /** The folder shown; "" is the list of drives on Windows. */
  path: string;
  entries: RemoteEntry[];
  error?: string;
  hideHidden: boolean;
  sort: { key: SortKey; desc: boolean };
  selection: Set<string>;
  anchor?: string;
  lastClick?: { name: string; at: number };
  /** The path field's text while it is edited. */
  typed?: string;
  /** The path field was pressed: its history shows under it. */
  editing?: boolean;
  /** The history folder the arrows picked under the path field. */
  pick?: number;
  /** What a drag is over: a folder's name, ".." for the parent, "" for the list. */
  dropOver?: string;
  /** Finished downloads into the folder shown, last counted: one more lists it again. */
  arrived?: number;
}

/** What a new browser starts with: the last choices made in another. */
const remembered = { open: true, path: homedir(), hideHidden: false };

const states = new Map<number, LocalState>();

/** The host's own local folder when this machine has it, else the last one shown. */
function startFolder(files: FilesInfo): string {
  const folder = localStartFolder(ui.hosts.find(record => record.id === files.host)?.data);
  const path = folder ? resolveLocal(homedir(), folder) : undefined;
  if (!path) return remembered.path;
  try {
    return statSync(path).isDirectory() ? path : remembered.path;
  } catch {
    return remembered.path;
  }
}

export function localState(files: FilesInfo): LocalState {
  let state = states.get(files.id);
  if (!state) {
    state = { open: remembered.open, compare: false, sync: false, path: startFolder(files), entries: [], hideHidden: remembered.hideHidden, sort: { key: "name", desc: false }, selection: new Set() };
    states.set(files.id, state);
    if (state.open) load(state);
  }
  return state;
}

/** The pane is drawn: open, on a desktop window wide enough for two lists. */
export function paneShown(files: FilesInfo): boolean {
  return !ANDROID && !compact() && localState(files).open;
}

/** Local rows being dragged, toward the remote side. */
export const localDrag: { current?: { files: FilesInfo; paths: string[] } } = {};

// --- Local paths ---------------------------------------------------------------------------------

/** `C:\a\b` → `["C:", "a", "b"]` on Windows; `/a/b` → `["a", "b"]` elsewhere. */
export function localSegments(path: string, windows = WINDOWS_PATHS): string[] {
  return path.split(windows ? /[\\/]/ : "/").filter(Boolean);
}

/** The drive of Windows segments, upper case ("" for the list of drives); "" elsewhere. */
export function driveOf(segments: readonly string[], windows = WINDOWS_PATHS): string {
  return windows ? (segments[0] ?? "").toUpperCase() : "";
}

/** Segments that make an absolute path: on Windows, none (the drives) or a drive first. */
export function absoluteSegments(segments: readonly string[], windows = WINDOWS_PATHS): boolean {
  return !windows || segments.length === 0 || /^[A-Za-z]:$/.test(segments[0]!);
}

/** The inverse of `localSegments` for absolute segments; no segments on Windows is the list of drives (""). */
export function localPath(segments: string[], windows = WINDOWS_PATHS): string {
  if (!windows) return `/${segments.join("/")}`;
  if (segments.length === 0) return "";
  return `${segments[0]}\\${segments.slice(1).join("\\")}`;
}

export function joinLocal(dir: string, name: string, windows = WINDOWS_PATHS): string {
  return localPath([...localSegments(dir, windows), name], windows);
}

/** The folder above; above a drive is the list of drives, above / is / itself. */
export function localParent(path: string, windows = WINDOWS_PATHS): string {
  return localPath(localSegments(path, windows).slice(0, -1), windows);
}

/**
 * A typed path made absolute: `~` for home, a drive or `/` as is, anything else from `current`;
 * `.` and `..` resolved. None when it names no drive (a relative name typed over the drives).
 */
export function resolveLocal(current: string, typed: string, windows = WINDOWS_PATHS, home = homedir()): string | undefined {
  let text = typed.trim();
  let base = current;
  if (text === "~" || /^~[\\/]/.test(text)) {
    base = home;
    text = text.slice(1);
  } else if (windows ? /^[A-Za-z]:/.test(text) : text.startsWith("/")) base = windows ? "" : "/";
  const segments = localSegments(base, windows);
  for (const part of localSegments(text, windows)) {
    if (part === "..") segments.pop();
    else if (part !== ".") segments.push(windows && segments.length === 0 ? part.toUpperCase() : part);
  }
  return absoluteSegments(segments, windows) ? localPath(segments, windows) : undefined;
}

export function remoteSegments(path: string): string[] {
  return path.split("/").filter(Boolean);
}

export function remotePath(segments: string[]): string {
  return `/${segments.join("/")}`;
}

// --- Listing ---------------------------------------------------------------------------------------

/** The drives of a Windows machine, as folders named `C:`. */
export function listDrives(exists: (path: string) => boolean = existsSync): RemoteEntry[] {
  const drives: RemoteEntry[] = [];
  for (let code = 65; code <= 90; code++) {
    const name = `${String.fromCharCode(code)}:`;
    if (exists(`${name}\\`)) drives.push({ name, directory: true, size: 0, modified: 0 });
  }
  return drives;
}

/** A local folder's entries with their size and modification time (seconds); throws when it cannot be read. */
export function listLocal(path: string, windows = WINDOWS_PATHS): RemoteEntry[] {
  if (windows && path === "") return listDrives();
  return readdirSync(path, { withFileTypes: true }).map(entry => {
    try {
      const stat = statSync(join(path, entry.name));
      return { name: entry.name, directory: stat.isDirectory(), size: stat.isDirectory() ? 0 : stat.size, modified: Math.floor(stat.mtimeMs / 1000) };
    } catch {
      // Locked or a broken link: listed without facts.
      return { name: entry.name, directory: entry.isDirectory(), size: 0, modified: 0 };
    }
  });
}

// --- Directory comparison ------------------------------------------------------------------------

/**
 * How an entry differs from the other side, as FileZilla marks it: `lonely` when the other folder
 * has no entry of that name (or one of the other kind), `size` when the files' sizes differ,
 * `newer` when they match in size but this side's is newer by more than `threshold` seconds.
 * Folders on both sides are not compared further.
 */
export type Difference = "lonely" | "size" | "newer";

export function compareListings(mine: readonly RemoteEntry[], theirs: readonly RemoteEntry[], threshold = 60): Map<string, Difference> {
  const other = new Map(theirs.map(entry => [entry.name, entry]));
  const result = new Map<string, Difference>();
  for (const entry of mine) {
    const match = other.get(entry.name);
    if (!match || match.directory !== entry.directory) result.set(entry.name, "lonely");
    else if (entry.directory) continue;
    else if (entry.size !== match.size) result.set(entry.name, "size");
    else if (entry.modified && match.modified && entry.modified - match.modified > threshold) result.set(entry.name, "newer");
  }
  return result;
}

let compared: { local: RemoteEntry[]; remote: RemoteEntry[]; result: { local: Map<string, Difference>; remote: Map<string, Difference> } } | undefined;

/** Both sides' differences while comparison is on, else none. */
export function differences(files: FilesInfo): { local: Map<string, Difference>; remote: Map<string, Difference> } | undefined {
  const state = states.get(files.id);
  if (!state || !paneShown(files) || !state.compare || state.path === "" || state.error) return undefined;
  if (compared?.local !== state.entries || compared.remote !== files.entries) {
    compared = { local: state.entries, remote: files.entries, result: { local: compareListings(state.entries, files.entries), remote: compareListings(files.entries, state.entries) } };
  }
  return compared.result;
}

// --- Synchronized browsing -----------------------------------------------------------------------

/**
 * Where the other side goes when this side moves from `from` to `to`: up as many folders as this
 * side left, then down the ones it entered. None when the other side has no folder that high.
 * `fold` compares this side's names without case (a Windows disk).
 */
export function syncTarget(from: readonly string[], to: readonly string[], other: readonly string[], fold = false): string[] | undefined {
  const same = (a: string, b: string) => (fold ? a.toLowerCase() === b.toLowerCase() : a === b);
  let common = 0;
  while (common < from.length && common < to.length && same(from[common]!, to[common]!)) common++;
  const up = from.length - common;
  if (up > other.length) return undefined;
  return [...other.slice(0, other.length - up), ...to.slice(common)];
}

/**
 * A move synchronized browsing could not make: the other side lacks `missing` ("" when no folder
 * there matches: too high, or another drive), or could not read it (`error`).
 */
export const syncBlock: { current?: { files: FilesInfo; side: "local" | "remote"; path: string; missing: string; error?: string } } = {};

/** Synchronized browsing is on; a pane no longer shown turns it off, so the sides never drift apart. */
function syncing(files: FilesInfo): boolean {
  const state = localState(files);
  if (state.sync && !paneShown(files)) state.sync = false;
  return state.sync;
}

function show(files: FilesInfo, path: string, entries: RemoteEntry[]): void {
  const state = localState(files);
  if (state.path !== path) {
    state.selection = new Set();
    state.anchor = undefined;
    state.lastClick = undefined;
    state.arrived = undefined;
    // The list of drives is no folder to come back to.
    if (path) void noteFolder("local", path);
  }
  state.path = path;
  state.entries = entries;
  state.error = undefined;
  state.typed = undefined;
  state.editing = false;
  state.pick = undefined;
  remembered.path = path;
  refresh();
}

function tryList(path: string): RemoteEntry[] | Error {
  try {
    return listLocal(path);
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/** Lists the folder shown into `state`; a folder gone shows its error in the list. No render: views call it while drawing. */
function load(state: LocalState): void {
  const listed = tryList(state.path);
  state.entries = listed instanceof Error ? [] : listed;
  state.error = listed instanceof Error ? listed.message : undefined;
}

export function relistLocal(files: FilesInfo): void {
  load(localState(files));
  refresh();
}

function blocked(files: FilesInfo, side: "local" | "remote", path: string, missing: string, error?: string): void {
  syncBlock.current = { files, side, path, missing, error };
  refresh();
}

/** Opens a local folder; with synchronized browsing the remote side follows, or neither moves. */
export async function navigateLocal(files: FilesInfo, path: string): Promise<void> {
  const state = localState(files);
  const segments = localSegments(path);
  if (!absoluteSegments(segments)) return toast(t("Type a full path, such as {example}", { example: "C:\\Users" }), "error");
  const listed = tryList(path);
  if (listed instanceof Error) return toast(listed.message, "error");
  if (!syncing(files) || path === state.path) return show(files, path, listed);
  const from = localSegments(state.path);
  // Another drive, or the list of drives, has no remote counterpart.
  if (WINDOWS_PATHS && (driveOf(from) !== driveOf(segments) || segments.length === 0)) return blocked(files, "local", path, "");
  const target = syncTarget(from, segments, remoteSegments(files.path), WINDOWS_PATHS);
  if (!target) return blocked(files, "local", path, "");
  const remote = remotePath(target);
  // One folder down is known from the remote listing shown; any other move is tried, and its failure reported by browse.
  const base = files.path.replace(/\/$/, "");
  const into = remote.startsWith(`${base}/`) ? remote.slice(base.length + 1) : undefined;
  if (into !== undefined && !into.includes("/") && !files.entries.some(entry => entry.directory && entry.name === into)) return blocked(files, "local", path, remote);
  if (remote !== files.path) await browse(files, remote);
  if (files.path === remote) show(files, path, listed);
}

/** Opens a remote folder; with synchronized browsing the local side follows, or neither moves. */
export async function navigateRemote(files: FilesInfo, path: string): Promise<void> {
  if (!syncing(files) || path === files.path) return browse(files, path);
  const state = localState(files);
  const from = localSegments(state.path);
  const target = syncTarget(remoteSegments(files.path), remoteSegments(path), from);
  // The local side stays on its drive: a remote move never leads to another drive or the list of drives.
  if (!target || (WINDOWS_PATHS && (target.length === 0 || driveOf(target) !== driveOf(from)))) return blocked(files, "remote", path, "");
  const local = localPath(target);
  const listed = tryList(local);
  if (listed instanceof Error) return blocked(files, "remote", path, local, (listed as Error & { code?: string }).code === "ENOENT" ? undefined : listed.message);
  await browse(files, path);
  if (files.path === path) show(files, local, listed);
}

/** Makes a remote folder and opens it the way a click would, so synchronized browsing follows or warns. */
export async function makeFolderAndOpen(files: FilesInfo, name: string, make: (files: FilesInfo, name: string) => Promise<void> = makeDirectory): Promise<void> {
  const dir = files.path;
  await make(files, name);
  if (files.path === dir && files.entries.some(entry => entry.directory && entry.name === name)) await navigateRemote(files, joinPath(dir, name));
}

/** Turns synchronized browsing off and makes the blocked move on its own side only. */
export function moveAlone(): void {
  const block = syncBlock.current;
  syncBlock.current = undefined;
  if (!block) return;
  localState(block.files).sync = false;
  if (block.side === "local") void navigateLocal(block.files, block.path);
  else void navigateRemote(block.files, block.path);
}

export function dismissSyncBlock(): void {
  syncBlock.current = undefined;
  refresh();
}

// --- Toggles and transfers -----------------------------------------------------------------------

export function toggleLocalPane(files: FilesInfo): void {
  const state = localState(files);
  state.open = remembered.open = !state.open;
  // Hidden, the local side cannot follow: synchronized browsing would drift.
  if (!state.open) state.sync = false;
  if (state.open) relistLocal(files);
  refresh();
}

export function toggleCompare(files: FilesInfo): void {
  const state = localState(files);
  state.compare = !state.compare;
  refresh();
}

export function toggleSync(files: FilesInfo): void {
  const state = localState(files);
  state.sync = !state.sync;
  refresh();
}

export function toggleLocalHidden(files: FilesInfo): void {
  const state = localState(files);
  state.hideHidden = remembered.hideHidden = !state.hideHidden;
  refresh();
}

/** Queues remote entries' downloads into a local folder, then shows what arrived. */
export async function downloadInto(files: FilesInfo, entries: RemoteEntry[], folder: string): Promise<void> {
  if (entries.length === 0 || folder === "") return;
  await downloadEntries(files, entries, folder);
  if (folder === localState(files).path) relistLocal(files);
}

/** Lists the folder shown again once another download into it has finished (called while drawing). */
export function noteArrivals(files: FilesInfo): void {
  const state = localState(files);
  if (!paneShown(files) || state.path === "") return;
  const arrived = files.transfers.filter(item => item.direction === "down" && item.state === "done" && !item.edit && localParent(item.args.local) === state.path).length;
  if (state.arrived !== undefined && arrived !== state.arrived) load(state);
  state.arrived = arrived;
}
