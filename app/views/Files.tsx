import { Column, Pressable, Row, Scroll, Text, clipboard, viewport, type Style } from "@tarve/core";
import { answerConflict, browse, cancelAll, cancelTransfer, chmodEntries, clearTransfers, CONFLICT_ACTIONS, dialogs, editRemote, refresh, toast, joinPath, makeDirectory, makeFile, moveEntries, openLocalFile, parentPath, pauseTransfers, removeEntries, resumeHeld, renameEntry, retryFailed, retryTransfer, revealLocal, saveDownloads, ui, uploadEdited, uploadFiles, type ChmodScope, type ConflictAction, type FileFacts, type FilesInfo, type RemoteEntry, type Transfer } from "../state/store";
import { Glyph, type IconId } from "../ui/icons";
import { compact, Dialog, dialogWidth, touch, Action, ANDROID, Hint, IconAction, Label, TextField, TextLine, mono } from "../ui/kit";
import { color, radius, shadow } from "../ui/tokens";
import { compareNames, locale, plural, t } from "../i18n";
import { hiddenByFilters, nameFilters, nameHider } from "../state/filters";
import { FileRows, revealRow } from "./FileRows";
import { BookmarksButton, bookmarksOpen } from "./Bookmarks";
import { SftpLog, toggleLog } from "./SftpLog";
import { EditedFileDialog } from "./EditedFile";
import { differences, downloadInto, localDrag, localState, makeFolderAndOpen, navigateRemote, paneShown, syncBlock, toggleLocalPane } from "../state/local";
import { differenceStyle, LocalOverlays, LocalPane } from "./LocalPane";
import { closeSearch, openSearch, RemoteSearchDialog, searchOpen } from "./RemoteSearch";
import { folderHistory, forgetFolder, frequentFolders } from "../state/folderHistory";
import { HistoryList, nextPick, pressedInside } from "./FolderHistory";

type SortKey = "name" | "size" | "modified" | "type" | "permissions" | "owner";
type TransferFilter = "all" | "active" | "failed" | "done";

interface Draft {
  renaming?: { entry: string; name: string };
  /** The names picked in the folder shown, and where a Shift+click range starts. */
  selection: Set<string>;
  anchor?: string;
  /** The folder the selection belongs to: another one starts with none. */
  shownPath?: string;
  lastClick?: { name: string; at: number };
  path?: string;
  pressed?: boolean;
  epoch?: number;
  /** The history folder the arrows picked under the path field. */
  pick?: number;
  /** The quick filter's text; undefined while its field is hidden. */
  filter?: string;
  sort: { key: SortKey; desc: boolean };
  /** What a drag is over: a folder's name, ".." for the parent, "" for the list. */
  dropOver?: string;
  transfers: TransferFilter;
  /** The entries as last listed, and what they were listed from. */
  listed?: { entries: RemoteEntry[]; by: string; shown: RemoteEntry[] };
}

const drafts = new Map<number, Draft>();

function draft(files: FilesInfo): Draft {
  let value = drafts.get(files.id);
  if (!value) drafts.set(files.id, (value = { selection: new Set(), sort: { key: "name", desc: false }, transfers: "all" }));
  return value;
}

const rowsId = (files: FilesInfo) => `files-rows-${files.id}`;

const DOUBLE_CLICK_MS = 450;

/** The modifier keys held at the last press (raw pointer event, from main.tsx): Ctrl and Shift pick several rows. */
let held = { ctrl: false, shift: false };

export function heldModifiers(): { ctrl: boolean; shift: boolean } {
  return held;
}

export function pointerModifiers(event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): void {
  held = { ctrl: event.ctrlKey || event.metaKey, shift: event.shiftKey };
}

/** The entries as listed: hidden ones left out when asked, the filter applied, folders first, then by the sort column. */
export function visibleEntries(files: FilesInfo): RemoteEntry[] {
  const state = draft(files);
  const filter = state.filter?.trim().toLowerCase();
  const { key, desc } = state.sort;
  // Listed again only when one of these changes, not on every render that draws the list.
  const by = [files.hideHidden, filter, key, desc, locale(), ...nameFilters.list.map(saved => `${saved.enabled} ${saved.pattern}`)].join("\n");
  if (state.listed?.entries === files.entries && state.listed.by === by) return state.listed.shown;
  const saved = nameHider();
  const order = entryOrder(key);
  const shown = files.entries
    .filter(entry => !(files.hideHidden && entry.name.startsWith(".")) && !saved(entry.name) && (!filter || entry.name.toLowerCase().includes(filter)))
    .sort((a, b) => Number(b.directory) - Number(a.directory) || (desc ? -order(a, b) : order(a, b)));
  state.listed = { entries: files.entries, by, shown };
  return shown;
}

/** How a column sorts, ascending; ties go by name. */
export function entryOrder(key: SortKey): (a: RemoteEntry, b: RemoteEntry) => number {
  const byName = (a: RemoteEntry, b: RemoteEntry) => compareNames(a.name, b.name);
  const by = <T,>(value: (entry: RemoteEntry) => T, compare: (x: T, y: T) => number) => (a: RemoteEntry, b: RemoteEntry) => compare(value(a), value(b)) || byName(a, b);
  const text = compareNames;
  const number = (x: number, y: number) => x - y;
  switch (key) {
    case "size": return by(entry => entry.size, number);
    case "modified": return by(entry => entry.modified, number);
    case "type": return by(entryType, text);
    case "permissions": return by(entry => entry.mode ?? 0, number);
    case "owner": return by(ownerText, text);
    case "name": return byName;
  }
}

/** The type column: folder, link, or the extension's kind of file. */
export function entryType(entry: RemoteEntry): string {
  if (entry.link != null) return entry.directory ? t("Link to folder") : t("Link");
  if (entry.directory) return t("Folder");
  const dot = entry.name.lastIndexOf(".");
  return dot > 0 && dot < entry.name.length - 1 ? t("{ext} file", { ext: entry.name.slice(dot + 1).toUpperCase() }) : t("File");
}

/** `drwxr-xr-x`; a link `l` with its target's bits, `lrwxr-x---`; empty when the server reported no permissions. */
export function permissionsText(entry: RemoteEntry): string {
  if (!entry.mode && entry.link == null) return "";
  return (entry.link != null ? "l" : entry.directory ? "d" : "-") + modeText(entry.mode ?? 0);
}

/** `owner group`, as `ls -l` shows them. */
export function ownerText(entry: RemoteEntry): string {
  return [entry.owner, entry.group].filter(Boolean).join(" ");
}

/** Type, permissions and owner need room: a phone, or a list sharing a narrow window, leaves them out. */
function extraColumns(files: FilesInfo): boolean {
  return !compact() && viewport().width >= (localState(files).open ? 1700 : 1100);
}

function selectedEntries(files: FilesInfo): RemoteEntry[] {
  const selection = draft(files).selection;
  return visibleEntries(files).filter(entry => selection.has(entry.name));
}

function selectOnly(files: FilesInfo, name: string): void {
  const state = draft(files);
  state.selection = new Set([name]);
  state.anchor = name;
}

function openEntry(files: FilesInfo, entry: RemoteEntry): void {
  if (files.loading) return;
  if (entry.directory) void navigateRemote(files, joinPath(files.path, entry.name));
  // Beside the local pane a file goes into the local folder shown, as in FileZilla.
  else if (paneShown(files) && localState(files).path) void downloadInto(files, [entry], localState(files).path);
  else void saveDownloads(files, [entry]);
}

/** A click: Ctrl toggles the row, Shift picks the range from the last one, a plain click picks it alone. A second click opens it (one on a touch screen). */
function clickRow(files: FilesInfo, entry: RemoteEntry): void {
  const state = draft(files);
  cancelPath(files);
  const names = visibleEntries(files).map(item => item.name);
  if (held.shift && state.anchor !== undefined && names.includes(state.anchor)) {
    const ends = [names.indexOf(state.anchor), names.indexOf(entry.name)];
    const range = names.slice(Math.min(...ends), Math.max(...ends) + 1);
    state.selection = new Set(held.ctrl ? [...state.selection, ...range] : range);
  } else if (held.ctrl) {
    if (state.selection.has(entry.name)) state.selection.delete(entry.name);
    else state.selection.add(entry.name);
    state.anchor = entry.name;
  } else {
    const now = Date.now();
    const again = state.lastClick?.name === entry.name && now - state.lastClick.at < DOUBLE_CLICK_MS;
    selectOnly(files, entry.name);
    state.lastClick = again ? undefined : { name: entry.name, at: now };
    if (again || touch()) openEntry(files, entry);
  }
  refresh();
}

function startRename(files: FilesInfo, entry: RemoteEntry): void {
  draft(files).renaming = { entry: entry.name, name: entry.name };
  refresh();
}

export function copyText(text: string): void {
  clipboard.writeText(text).then(() => toast(t("Copied")), () => toast(t("Could not reach the clipboard"), "error"));
}

/** `sftp://user@host:port/path`, as FileZilla copies it. */
function remoteUrl(files: FilesInfo, path: string): string {
  const host = ui.hosts.find(record => record.id === files.host)?.data;
  if (!host) return path;
  const user = host.user ? `${encodeURIComponent(host.user)}@` : "";
  const port = host.port && host.port !== 22 ? `:${host.port}` : "";
  return `sftp://${user}${host.address}${port}${encodeURI(path)}`;
}

/** A typed path made absolute: `~` for home, `/…` as is, anything else from the folder shown. */
function resolvePath(files: FilesInfo, typed: string): string {
  const path = typed.trim().replace(/(.)\/+$/, "$1");
  const home = files.home ?? "/";
  return path === "~" ? home : path.startsWith("~/") ? joinPath(home, path.slice(2)) : path.startsWith("/") ? path : joinPath(files.path, path);
}

export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

let dateFormats: { locale: string; day: Intl.DateTimeFormat; year: Intl.DateTimeFormat; time: Intl.DateTimeFormat } | undefined;

export function when(seconds: number): string {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  // Made once per language, not once per row drawn.
  const tag = locale();
  if (dateFormats?.locale !== tag) {
    dateFormats = {
      locale: tag,
      day: new Intl.DateTimeFormat(tag, { day: "numeric", month: "short" }),
      year: new Intl.DateTimeFormat(tag, { day: "numeric", month: "short", year: "numeric" }),
      time: new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }),
    };
  }
  return date.getFullYear() === new Date().getFullYear() ? `${dateFormats.day.format(date)} ${dateFormats.time.format(date)}` : dateFormats.year.format(date);
}

async function pickUpload(files: FilesInfo) {
  await uploadFiles(files, await dialogs.open());
}

async function pickUploadFolder(files: FilesInfo) {
  const folder = await dialogs.folder(t("Upload a folder"));
  if (folder) await uploadFiles(files, [folder]);
}

/** Goes to a typed path: absolute, ~ for home, or relative to the folder shown. */
function goTo(files: FilesInfo, typed: string): void {
  draft(files).path = undefined;
  draft(files).pressed = false;
  draft(files).pick = undefined;
  const path = typed.trim();
  if (!path) return;
  const absolute = resolvePath(files, path);
  // Back to the crumbs only once the folder opened; a wrong path keeps the field to fix it.
  void navigateRemote(files, absolute).then(() => { if (files.path !== absolute) draft(files).path = path; });
}

/** Shows the field's text in place of the crumbs, holding the current path. */
function editPath(files: FilesInfo): void {
  draft(files).path = files.path;
  draft(files).pressed = false;
  draft(files).pick = undefined;
  refresh();
}

/** The history the edited path field offers: all of it until something is typed, then what holds it. */
function historyFolders(files: FilesInfo): string[] {
  const typed = draft(files).path;
  return typed === undefined ? [] : frequentFolders(folderHistory.remote, typed === files.path ? "" : typed, files.path);
}

/** The arrows in a path field (raw key event, from main.tsx) move through its history; Enter then goes to the one picked. True when used. */
export function pathKey(event: { key: string; id: string | null }): boolean {
  const files = ui.tabs.find(tab => tab.files && pathFieldId(tab.files) === event.id)?.files;
  if (!files) return false;
  const pick = nextPick(event.key, draft(files).pick, historyFolders(files).length);
  if (pick === undefined) return false;
  draft(files).pick = pick;
  refresh();
  return true;
}

/** A press anywhere (raw pointer event, from main.tsx): outside the shown path field and its history, it puts the crumbs back. */
export function pressOutsidePath(id: string | null): void {
  const files = ui.tabs.find(tab => tab.id === ui.active)?.files;
  if (files && !pressedInside(id, pathFieldId(files), historyId(files))) cancelPath(files);
}

/**
 * A press on a path field (raw pointer event, from main.tsx). While the crumbs show, the field
 * selects all of its text on a press (userSelect "all"): the press swaps the crumbs for the text,
 * and its release, once native has made the selection, lets later presses place the caret.
 * Typing then replaces the whole selection, as in an address bar.
 */
export function pressPath(id: string | null, phase: "down" | "up"): void {
  const files = ui.tabs.find(tab => tab.files && pathFieldId(tab.files) === id)?.files;
  if (!files) return;
  const state = draft(files);
  if (phase === "down" && state.path === undefined) editPath(files);
  else if (phase === "up" && state.path !== undefined && !state.pressed) {
    state.pressed = true;
    refresh();
  }
}

export const editPathForTest = editPath;

/** Leaves the field without going anywhere (Escape, or a tap on the list). */
export function cancelPath(files: FilesInfo): boolean {
  if (draft(files).path === undefined) return false;
  draft(files).path = undefined;
  draft(files).pressed = false;
  draft(files).pick = undefined;
  refresh();
  return true;
}

/**
 * The path bar: a field that shows the folders as crumbs until it is pressed. The press selects
 * the whole path, as an address bar does, so typing replaces it; Enter goes there.
 */
function PathBar({ files }: { files: FilesInfo }) {
  const state = draft(files);
  const editing = state.path !== undefined;
  const busy = (files.pending ?? 0) > 0;
  return (
    <Row flex={1} style={{ position: "relative", minWidth: 0, height: 32 }}>
      <TextField
        key={`path-${state.epoch ?? 0}`}
        id={pathFieldId(files)}
        value={editing ? state.path! : files.path}
        // Only while editing: behind the crumbs it would flash while the first folder loads.
        placeholder={editing ? "/path/to/folder" : undefined}
        onChange={value => {
          // Escape empties the field after it put the crumbs back: a new field shows the path again.
          // The live state, not this render's: the change can reach a handler from before the Escape.
          if (state.path === undefined && value === "") {
            state.epoch = (state.epoch ?? 0) + 1;
            refresh();
            return;
          }
          state.path = value;
          state.pressed = true;
          state.pick = undefined;
        }}
        onSubmit={value => goTo(files, (state.pick !== undefined ? historyFolders(files)[state.pick] : undefined) ?? value)}
        style={{
          flex: 1,
          minWidth: 0,
          height: 32,
          ...mono,
          fontSize: 12.5,
          // The first press selects all of it; after that presses place the caret.
          userSelect: editing && state.pressed ? "auto" : "all",
          ...(editing ? {} : { foreground: "transparent", caretColor: "transparent", background: "transparent", borderColor: "transparent", hover: { background: color.hover, borderColor: color.line } }),
        }}
      />
      {editing ? <FolderHistory files={files} /> : (
        <Row style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, align: "center", padding: { left: 11, right: busy ? 34 : 11 }, pointerEvents: "none", minWidth: 0 }}>
          <Crumbs files={files} />
        </Row>
      )}
      {busy && !editing ? (
        <Row style={{ position: "absolute", right: 10, top: 0, bottom: 0, align: "center", pointerEvents: "none" }}>
          <Row style={{ width: 15, height: 15, spin: 800 }}><Glyph name="loader" size={15} color={color.accent} strokeWidth={2.25} /></Row>
        </Row>
      ) : null}
    </Row>
  );
}

/** Under the path field while it is edited: the most opened remote folders of any host. */
function FolderHistory({ files }: { files: FilesInfo }) {
  return <HistoryList id={historyId(files)} folders={historyFolders(files)} pick={draft(files).pick} onGo={path => goTo(files, path)} onForget={path => void forgetFolder("remote", path)} />;
}

const pathFieldId = (files: FilesInfo) => `files-path-${files.id}`;
const historyId = (files: FilesInfo) => `files-history-${files.id}`;

function Crumbs({ files }: { files: FilesInfo }) {
  // The folder being opened shows at once, so a click on a slow server is seen to have landed.
  const all = (files.target ?? files.path).split("/").filter(Boolean);
  // A phone shows the last two folders; "…" stands for the rest.
  const hidden = compact() ? Math.max(0, all.length - 2) : 0;
  const parts = all.slice(hidden);
  const lead = [hidden ? "…" : "", ...parts.slice(0, -1)].join(" / ");
  return (
    <Row gap={6} align="center" style={{ minWidth: 0, overflow: "hidden" }}>
      <Text size={12.5} color={color.faint} style={{ ...mono, whiteSpace: "pre", textOverflow: "ellipsis", overflow: "hidden", shrink: 4, minWidth: 0 }}>{parts.length ? `${lead} /`.trimStart() : "/"}</Text>
      {parts.length ? <Text size={12.5} weight={600} color={color.text} style={{ ...mono, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", shrink: 1, minWidth: 0 }}>{parts[parts.length - 1]!}</Text> : null}
    </Row>
  );
}

/** The node being dragged: rows of one browser, by name. */
let dragging: { files: FilesInfo; names: string[] } | undefined;

/** The remote rows of `files` being dragged, for the local pane to download. */
export function draggedEntries(files: FilesInfo): RemoteEntry[] | undefined {
  const moving = dragging;
  return moving?.files === files ? files.entries.filter(entry => moving.names.includes(entry.name)) : undefined;
}

/**
 * What makes a node take a drag: rows dragged from the list move into `target`, files dragged in
 * from the system upload into it. `key` names the node in `dropOver`, for its highlight.
 */
function dropProps(files: FilesInfo, key: string, target: string) {
  const state = draft(files);
  const over = (on: boolean) => {
    if (on) state.dropOver = key;
    else if (state.dropOver === key) state.dropOver = undefined;
    refresh();
  };
  return {
    onDragEnter: () => { if ((dragging?.files === files && !dragging.names.includes(key)) || localDrag.current?.files === files) over(true); },
    onDragLeave: () => over(false),
    onDrop: () => {
      const moving = dragging;
      over(false);
      if (moving?.files === files) void moveEntries(files, files.entries.filter(entry => moving.names.includes(entry.name)), target);
      else if (localDrag.current?.files === files) void uploadFiles(files, localDrag.current.paths, target);
    },
    onFileDragEnter: () => over(true),
    onFileDragLeave: () => over(false),
    onFileDrop: (event: { paths: string[] }) => {
      over(false);
      void uploadFiles(files, event.paths, target);
    },
  };
}

export const dropHighlight = { background: color.accentSoft, borderColor: color.accent, borderWidth: 1 } as const;

function EntryRow({ files, entry, index }: { files: FilesInfo; entry: RemoteEntry; index: number }) {
  const state = draft(files);
  const selected = state.selection.has(entry.name);
  const renaming = state.renaming?.entry === entry.name ? state.renaming : undefined;
  // Native names the node under the pointer, not its row: the row's buttons need it too.
  const context = (position: { x: number; y: number }) => {
    if (!state.selection.has(entry.name)) selectOnly(files, entry.name);
    cancelPath(files);
    openMenu(position.x, position.y, entryMenu(files));
  };
  const over = state.dropOver === entry.name;
  return (
    <Pressable
      key={entry.name}
      id={`files-entry-${files.id}-${index}`}
      focusable
      onClick={() => clickRow(files, entry)}
      onContextMenu={context}
      onKeyDown={key => { if (key === "Enter") openEntry(files, entry); }}
      draggable={!touch() && !renaming}
      onDragStart={() => {
        if (!state.selection.has(entry.name)) selectOnly(files, entry.name);
        dragging = { files, names: [...state.selection] };
        refresh();
      }}
      onDragEnd={() => { dragging = undefined; state.dropOver = undefined; refresh(); }}
      {...(entry.directory ? dropProps(files, entry.name, joinPath(files.path, entry.name)) : {})}
      control={{ role: "option", label: entry.name, selected }}
      style={{ direction: "row", align: "center", gap: 12, height: 36, padding: { left: 14, right: 6 }, radius: radius.control, borderWidth: 1, borderColor: "transparent", background: selected ? color.raised : "transparent", hover: { background: color.raised }, ...(selected ? {} : differenceStyle(differences(files)?.remote.get(entry.name))), ...(over ? dropHighlight : {}) }}
    >
      <TextLine flex={1} height={36} size={13} gap={12} style={{ minWidth: 0 }}>
      <Glyph name={entry.directory ? "folder" : "file"} size={15} color={entry.directory ? color.accent : color.muted} style={{ alignSelf: "center" }} />
      {renaming ? (
        <Row flex={1} style={{ alignSelf: "center" }}>
          <TextField
            id="files-rename"
            autoFocus
            value={renaming.name}
            onChange={value => { renaming.name = value; }}
            onSubmit={value => { state.renaming = undefined; if (value && value !== entry.name && !value.includes("/")) void renameEntry(files, entry, value); refresh(); }}
            onEscape={() => { state.renaming = undefined; refresh(); }}
            style={{ flex: 1, height: 28 }}
          />
        </Row>
      ) : (
        <TextLine flex={1} height={36} size={13} gap={6} style={{ minWidth: 0 }}>
          <Text size={13} color={color.text} style={{ shrink: 1, minWidth: 0, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", opacity: entry.name.startsWith(".") ? 0.7 : 1 }}>{entry.name}</Text>
          {entry.link != null ? <Row style={{ shrink: 0, alignSelf: "center" }}><Glyph name="link" size={12} color={color.faint} /></Row> : null}
          {entry.link != null && !compact() ? <Text size={12} color={color.faint} style={{ ...mono, shrink: 4, minWidth: 0, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{`→ ${entry.link || "?"}`}</Text> : null}
        </TextLine>
      )}
      {compact() && selected ? null : <Text size={12} color={color.faint} style={{ ...mono, width: 80, shrink: 0, textAlign: "end" }}>{entry.directory ? "" : size(entry.size)}</Text>}
      {compact() ? null : <Text size={12} color={color.faint} style={{ width: 130, textAlign: "end" }}>{when(entry.modified)}</Text>}
      {extraColumns(files) ? <Text size={12} color={color.faint} style={{ width: 100, shrink: 0, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{entryType(entry)}</Text> : null}
      {extraColumns(files) ? <Text size={12} color={color.faint} style={{ ...mono, width: 92, shrink: 0 }}>{permissionsText(entry)}</Text> : null}
      {extraColumns(files) ? <Text size={12} color={color.faint} style={{ width: 120, shrink: 0, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{ownerText(entry)}</Text> : null}
      </TextLine>
      {/* A phone shows the actions of the selected row only, where the size column was. */}
      {/* Beside the local pane the name needs the room: the actions show on the selected row only. */}
      <Row gap={2} style={compact() || paneShown(files) ? { display: selected ? "flex" : "none", shrink: 0 } : { width: ACTIONS_WIDTH, justify: "end", opacity: selected ? 1 : 0.0 }}>
        {entry.directory ? null : <IconAction id={`files-entry-${files.id}-${index}-download`} icon="download" label={t("Download {name}", { name: entry.name })} onClick={() => saveDownloads(files, [entry])} onContextMenu={context} />}
        {/* Android has no editors to hand a file to. */}
        {entry.directory || ANDROID ? null : <IconAction id={`files-entry-${files.id}-${index}-edit`} icon="code" label={t("Open {name} in the editor", { name: entry.name })} onClick={() => editRemote(files, entry)} onContextMenu={context} />}
        <IconAction id={`files-entry-${files.id}-${index}-rename`} icon="pencil" label={t("Rename {name}", { name: entry.name })} onClick={() => startRename(files, entry)} onContextMenu={context} />
        {/* A touch screen has no right click: its permissions sit with the row's actions. */}
        {touch() ? <IconAction id={`files-entry-${files.id}-${index}-permissions`} icon="lock" label={t("Permissions of {name}", { name: entry.name })} onClick={() => openPermissions(files, [entry])} /> : null}
        <IconAction id={`files-entry-${files.id}-${index}-delete`} icon="trash" label={t("Delete {name}", { name: entry.name })} onClick={() => confirmDelete(files, [entry])} onContextMenu={context} />
      </Row>
    </Pressable>
  );
}

/** The row's action buttons: download, edit, rename, delete (edit not on Android; permissions on touch). */
const ACTIONS_WIDTH = (ANDROID ? 96 : 128) + (touch() ? 32 : 0);

/** Bytes per second since it started, counting only what this run sent (a resumed upload starts past 0). */
export function transferRate(transfer: Pick<Transfer, "done" | "started" | "finished" | "args">, now: number): number {
  const seconds = ((transfer.finished ?? now) - (transfer.started ?? now)) / 1000;
  return seconds > 0 ? Math.max(0, transfer.done - (transfer.args.offset ?? 0)) / seconds : 0;
}

/** `0:42`, `12:05`, `1:02:03`. */
export function clock(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const [h, m, s] = [Math.floor(whole / 3600), Math.floor((whole % 3600) / 60), whole % 60];
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function transferStatus(transfer: Transfer): string {
  const rate = transferRate(transfer, Date.now());
  switch (transfer.state) {
    case "queued": return transfer.held ? t("Waiting to be resumed") : t("Queued");
    case "cancelled": return t("Cancelled");
    case "error": return t("Failed");
    case "done": return [size(transfer.total ?? transfer.done), transfer.started && transfer.finished ? clock((transfer.finished - transfer.started) / 1000) : "", rate ? `${size(rate)}/s` : ""].filter(Boolean).join(" · ");
    case "running": {
      const parts = [transfer.total ? `${Math.floor((transfer.done / transfer.total) * 100)}%` : "", transfer.total ? `${size(transfer.done)} / ${size(transfer.total)}` : size(transfer.done)];
      if (rate) parts.push(`${size(rate)}/s`);
      if (rate && transfer.total) parts.push(t("{time} left", { time: clock((transfer.total - transfer.done) / rate) }));
      return parts.filter(Boolean).join(" · ");
    }
  }
}

const isActive = (transfer: Transfer) => transfer.state === "queued" || transfer.state === "running";
const isFailed = (transfer: Transfer) => transfer.state === "error" || transfer.state === "cancelled";
const FINISHED: readonly Transfer["state"][] = ["done", "error", "cancelled"];

/** The right-click menu of a transfer: its own actions, then the queue's. */
function transferMenu(files: FilesInfo, transfer: Transfer): MenuEntry[] {
  const items: MenuEntry[] = [];
  if (isActive(transfer)) items.push({ icon: "x", label: t("Cancel"), run: () => cancelTransfer(files, transfer) });
  if (isFailed(transfer)) items.push({ icon: "refresh", label: t("Retry"), run: () => retryTransfer(files, transfer) });
  if (transfer.state === "done" && transfer.direction === "down") {
    items.push({ icon: "file", label: t("Open file"), run: () => openLocalFile(transfer.args.local) });
    items.push({ icon: "folder", label: t("Show in folder"), run: () => revealLocal(transfer.args.local) });
  }
  items.push({ icon: "copy", label: t("Copy remote path"), run: () => copyText(transfer.args.remote) });
  items.push({ icon: "copy", label: t("Copy local path"), run: () => copyText(transfer.args.local) });
  if (!isActive(transfer)) items.push({ icon: "x", label: t("Remove from list"), run: () => clearTransfers(files, FINISHED, transfer) });
  items.push("-", ...queueMenu(files));
  return items;
}

function queueMenu(files: FilesInfo): MenuEntry[] {
  const items: MenuEntry[] = [files.paused
    ? { icon: "play", label: t("Resume the queue"), run: () => pauseTransfers(files, false) }
    : { icon: "pause", label: t("Pause the queue"), run: () => pauseTransfers(files, true) }];
  if (files.transfers.some(item => item.held)) items.push({ icon: "play", label: t("Resume kept transfers"), run: () => resumeHeld(files) });
  if (files.transfers.some(isFailed)) items.push({ icon: "refresh", label: t("Retry failed"), run: () => retryFailed(files) });
  if (files.transfers.some(item => item.state === "done")) items.push({ icon: "check", label: t("Clear finished"), run: () => clearTransfers(files, ["done"]) });
  if (files.transfers.some(item => !isActive(item))) items.push({ icon: "x", label: t("Clear all finished and failed"), run: () => clearTransfers(files, FINISHED) });
  if (files.transfers.some(isActive)) items.push({ icon: "x", label: t("Cancel all"), danger: true, run: () => cancelAll(files) });
  return items;
}

function TransferRow({ files, transfer }: { files: FilesInfo; transfer: Transfer }) {
  const fraction = transfer.total ? Math.min(1, transfer.done / transfer.total) : transfer.state === "done" ? 1 : 0;
  const tone = transfer.state === "error" ? color.danger : transfer.state === "done" ? color.ok : transfer.state === "running" ? color.accent : color.faint;
  const name = transfer.name;
  return (
    <Pressable
      focusable={false}
      onContextMenu={position => openMenu(position.x, position.y, transferMenu(files, transfer))}
      style={{ direction: "column", gap: 6, padding: { top: 8, bottom: 8 }, cursor: "default" }}
    >
      <Row gap={8} align="center">
        <Glyph name={transfer.direction === "up" ? "upload" : "download"} size={13} color={tone} />
        <Text size={12.5} color={color.text} style={{ flex: 1, minWidth: 0, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{name}</Text>
        <Row gap={2} style={{ shrink: 0 }}>
          {/* A file downloaded to edit: open it again, or send the edited copy back over the original. */}
          {transfer.edit && transfer.state === "done" ? <IconAction id={`transfer-${transfer.id}-edit`} icon="code" size={22} label={t("Open {name} in the editor", { name })} onClick={() => openLocalFile(transfer.edit!.local)} /> : null}
          {transfer.edit && transfer.state === "done" ? <IconAction id={`transfer-${transfer.id}-send`} icon="upload" size={22} color={color.accent} label={t("Upload the edited {name}", { name })} onClick={() => uploadEdited(files, transfer)} /> : null}
          {!transfer.edit && transfer.state === "done" && transfer.direction === "down" ? <IconAction id={`transfer-${transfer.id}-reveal`} icon="folder" size={22} label={t("Show in folder")} onClick={() => revealLocal(transfer.args.local)} /> : null}
          {isFailed(transfer) ? <IconAction id={`transfer-${transfer.id}-retry`} icon="refresh" size={22} label={t("Retry")} onClick={() => retryTransfer(files, transfer)} /> : null}
          <IconAction
            id={`transfer-${transfer.id}-close`}
            icon="x"
            size={22}
            label={isActive(transfer) ? t("Cancel") : t("Remove from list")}
            onClick={() => isActive(transfer) ? cancelTransfer(files, transfer) : clearTransfers(files, FINISHED, transfer)}
          />
        </Row>
      </Row>
      <Text size={11.5} color={transfer.state === "error" ? color.danger : color.faint} style={{ ...mono, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", minWidth: 0 }}>{transferStatus(transfer)}</Text>
      <Row style={{ height: 3, radius: 2, background: color.line }}>
        <Row style={{ width: `${Math.round(fraction * 100)}%`, height: 3, radius: 2, background: tone }} />
      </Row>
      {transfer.message ? <Text size={11.5} color={color.danger}>{transfer.message}</Text> : null}
    </Pressable>
  );
}

export function Files({ files }: { files: FilesInfo }) {
  const host = ui.hosts.find(record => record.id === files.host);
  const state = draft(files);
  if (files.state !== "ready") {
    return (
      <Column flex={1} align="center" justify="center" gap={10}>
        <Text size={15} weight={650} color={color.text}>{files.state === "error" ? t("Could not open files") : t("Opening files on {name}…", { name: host?.data.name ?? t("host") })}</Text>
        {files.message ? <Text size={12.5} color={color.danger} style={{ maxWidth: 420, textAlign: "center" }}>{files.message}</Text> : null}
      </Column>
    );
  }
  const narrow = compact();
  // Another folder starts with nothing picked.
  if (state.shownPath !== files.path) {
    state.shownPath = files.path;
    state.selection = new Set();
    state.anchor = undefined;
    state.lastClick = undefined;
  }
  const shown = visibleEntries(files);
  const up = parentPath(files.path);
  const listOver = state.dropOver === "";
  // The local pane is for a desktop window wide enough for two lists; beside it the toolbar keeps to icons.
  const localOpen = paneShown(files);
  const tight = narrow || localOpen;
  return (
    <Column flex={1} style={{ minHeight: 0 }}>
      <Row flex={1} align="stretch" style={{ minHeight: 0 }}>
      {localOpen ? <LocalPane files={files} /> : null}
      <Column flex={localOpen ? 1.2 : 1} style={{ minWidth: 0 }}>
        <Row gap={narrow ? 4 : 8} align="center" style={{ height: 52, padding: { left: narrow ? 8 : 16, right: narrow ? 8 : 16 }, borderColor: color.line, borderWidth: { bottom: 1 } }}>
          {/* Rows dropped on the up button move into the parent folder. */}
          <Row {...(files.path === "/" ? {} : dropProps(files, "..", up))} style={{ radius: radius.control, borderWidth: 1, borderColor: "transparent", ...(state.dropOver === ".." ? dropHighlight : {}) }}>
            <IconAction id={`files-${files.id}-up`} icon="up" label={t("Up one folder")} onClick={() => navigateRemote(files, up)} />
          </Row>
          <PathBar files={files} />
          <IconAction id={`files-${files.id}-refresh`} icon="refresh" label={t("Refresh")} onClick={() => browse(files, files.path)} />
          <BookmarksButton files={files} />
          <IconAction id={`files-${files.id}-filter`} icon="search" label={t("Filter")} color={state.filter !== undefined ? color.accent : undefined} onClick={() => toggleFilter(files)} />
          <IconAction id={`files-${files.id}-find`} icon="folderSearch" label={t("Find files…")} onClick={() => openSearch(files)} />
          {tight ? <IconAction id={`files-${files.id}-folder`} icon="folderPlus" label={t("New folder")} onClick={() => openPrompt(files, "folder")} /> : <Action icon="folderPlus" label={t("New folder")} onClick={() => openPrompt(files, "folder")} />}
          {tight ? <IconAction id={`files-${files.id}-upload`} icon="upload" label={t("Upload")} color={color.accent} onClick={() => pickUpload(files)} /> : <Action tone="primary" icon="upload" label={t("Upload")} onClick={() => pickUpload(files)} />}
          {narrow || ANDROID ? null : <IconAction id={`files-${files.id}-local`} icon="monitor" label={localOpen ? t("Hide local files") : t("Show local files")} color={localOpen ? color.accent : undefined} onClick={() => toggleLocalPane(files)} />}
          {/* The transfers panel toggles from here, even with none yet. */}
          {narrow ? null : <IconAction id={`files-${files.id}-transfers`} icon={transfersShown(files) ? "panelClose" : "panelOpen"} label={transfersShown(files) ? t("Hide transfers") : t("Show transfers")} color={transfersShown(files) ? color.accent : undefined} onClick={() => toggleTransfers(files)} />}
          <IconAction id={`files-${files.id}-log`} icon="terminal" label={files.logOpen ? t("Hide the log") : t("Show the log")} color={files.logOpen ? color.accent : undefined} onClick={() => toggleLog(files)} />
        </Row>
        {state.filter !== undefined ? (
          <Row gap={8} align="center" style={{ padding: { left: 16, right: 16, top: 8, bottom: 8 }, borderColor: color.line, borderWidth: { bottom: 1 } }}>
            <Glyph name="search" size={14} color={color.muted} />
            <TextField
              id={`files-filter-${files.id}`}
              autoFocus
              value={state.filter}
              placeholder={t("Filter by name")}
              onChange={value => { state.filter = value; refresh(); }}
              onEscape={() => toggleFilter(files)}
              style={{ flex: 1, height: 30 }}
            />
            <IconAction id={`files-filter-${files.id}-close`} icon="x" label={t("Close the filter")} onClick={() => toggleFilter(files)} />
          </Row>
        ) : null}
        <Row gap={12} style={{ padding: { left: 30, right: narrow || localOpen ? 14 : ACTIONS_WIDTH + 12, top: 10, bottom: 6 } }}>
          <SortHeader files={files} column="name" label={t("Name")} style={{ flex: 1 }} />
          <SortHeader files={files} column="size" label={t("Size")} style={{ width: 80, justify: "end" }} />
          {narrow ? null : <SortHeader files={files} column="modified" label={t("Modified")} style={{ width: 130, justify: "end" }} />}
          {extraColumns(files) ? <SortHeader files={files} column="type" label={t("Type")} style={{ width: 100, shrink: 0 }} /> : null}
          {extraColumns(files) ? <SortHeader files={files} column="permissions" label={t("Permissions")} style={{ width: 92, shrink: 0 }} /> : null}
          {extraColumns(files) ? <SortHeader files={files} column="owner" label={t("Owner/Group")} style={{ width: 120, shrink: 0 }} /> : null}
        </Row>
        {/* The list's empty space: its own right-click menu, a click that clears the selection, and files dropped from the system. */}
        <Pressable
          flex={1}
          id={`files-list-${files.id}`}
          focusable={false}
          onClick={() => { state.selection = new Set(); cancelPath(files); refresh(); }}
          onContextMenu={position => { state.selection = new Set(); cancelPath(files); openMenu(position.x, position.y, folderMenu(files)); }}
          onFileDragEnter={() => { state.dropOver = ""; refresh(); }}
          onFileDragLeave={() => { if (state.dropOver === "") state.dropOver = undefined; refresh(); }}
          onFileDrop={event => { state.dropOver = undefined; void uploadFiles(files, event.paths); refresh(); }}
          onDragEnter={() => { if (localDrag.current?.files === files) { state.dropOver = ""; refresh(); } }}
          onDragLeave={() => { if (state.dropOver === "") state.dropOver = undefined; refresh(); }}
          onDrop={() => { state.dropOver = undefined; if (localDrag.current?.files === files) void uploadFiles(files, localDrag.current.paths); refresh(); }}
          style={{ minHeight: 0, margin: 4, cursor: "default", radius: radius.control, borderWidth: 1, borderColor: listOver ? color.accent : "transparent", background: listOver ? color.accentSoft : "transparent" }}
        >
          {/* While a folder loads its rows are stale: they take no clicks, drags nor hover. */}
          <FileRows
            id={rowsId(files)}
            folder={files.path}
            items={shown}
            keyOf={entry => entry.name}
            rowIds={`files-entry-${files.id}-`}
            row={(entry, index) => <EntryRow files={files} entry={entry} index={index} />}
            empty={files.loading ? null : <Row style={{ padding: { left: 20, right: 20, top: 16, bottom: 16 } }}><Text size={13} color={color.faint}>{files.entries.length ? t("Nothing matches the filter.") : t("This folder is empty.")}</Text></Row>}
            style={{ opacity: files.loading ? 0.6 : 1, pointerEvents: files.loading ? "none" : "auto" }}
          />
        </Pressable>
        <StatusBar files={files} shown={shown} />
      </Column>
      {transfersShown(files) && !narrow ? <Transfers files={files} narrow={false} /> : null}
    </Row>
    {files.logOpen ? <SftpLog files={files} narrow={narrow} /> : null}
    {/* A phone has no room beside the list: the transfers sit under it. */}
    {transfersShown(files) && narrow ? <Transfers files={files} narrow /> : null}
    {/* A phone has no room for the toggle in the toolbar: a thin bar under the list brings the panel back. */}
    {narrow && !transfersShown(files) && files.transfers.length > 0 ? (
      <Pressable onClick={() => toggleTransfers(files)} control={{ role: "button", label: t("Show transfers") }} style={{ direction: "row", align: "center", gap: 8, height: 40, padding: { left: 14, right: 14 }, background: color.panel, borderColor: color.line, borderWidth: { top: 1 } }}>
        <Glyph name="panelOpen" size={14} color={color.muted} />
        <Text size={12.5} color={color.muted}>{`${t("Transfers")} · ${files.transfers.length}`}</Text>
      </Pressable>
    ) : null}
    </Column>
  );
}

function SortHeader({ files, column, label, style }: { files: FilesInfo; column: SortKey; label: string; style: Style }) {
  const sort = draft(files).sort;
  const on = sort.key === column;
  return (
    <Pressable
      focusable
      control={{ role: "button", label: t("Sort by {column}", { column: label }) }}
      onClick={() => { draft(files).sort = { key: column, desc: on ? !sort.desc : false }; refresh(); }}
      style={{ direction: "row", align: "center", gap: 4, cursor: "pointer", ...style }}
    >
      <Text size={11.5} weight={650} color={on ? color.muted : color.faint}>{on ? `${label} ${sort.desc ? "↓" : "↑"}` : label}</Text>
    </Pressable>
  );
}

/** Under the list: how many folders and files, their size, and what is selected. */
function StatusBar({ files, shown }: { files: FilesInfo; shown: RemoteEntry[] }) {
  const selection = draft(files).selection;
  const picked = shown.filter(entry => selection.has(entry.name));
  const filtered = hiddenByFilters(files.entries, files.hideHidden);
  const total = (entries: RemoteEntry[]) => entries.reduce((sum, entry) => sum + (entry.directory ? 0 : entry.size), 0);
  const folders = shown.filter(entry => entry.directory).length;
  const text = picked.length
    ? `${plural(picked.length, "{count} selected", "{count} selected")} · ${size(total(picked))}`
    : `${plural(folders, "{count} folder", "{count} folders")}, ${plural(shown.length - folders, "{count} file", "{count} files")} · ${size(total(shown))}`;
  return (
    <Row align="center" gap={8} style={{ height: 28, shrink: 0, padding: { left: 16, right: 16 }, borderColor: color.line, borderWidth: { top: 1 } }}>
      <Text size={11.5} color={color.faint} style={{ flex: 1, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", minWidth: 0 }}>{text}</Text>
      {files.hideHidden ? <Text size={11.5} color={color.faint} style={{ shrink: 0 }}>{t("Hidden files not shown")}</Text> : null}
      {filtered ? <Text size={11.5} color={color.faint} style={{ shrink: 0 }}>{plural(filtered, "{count} hidden by name filters", "{count} hidden by name filters")}</Text> : null}
    </Row>
  );
}

function toggleFilter(files: FilesInfo): void {
  const state = draft(files);
  state.filter = state.filter === undefined ? "" : undefined;
  refresh();
}

function FilterChip({ files, value, label, count }: { files: FilesInfo; value: TransferFilter; label: string; count: number }) {
  const state = draft(files);
  const on = state.transfers === value;
  return (
    <Pressable
      focusable
      control={{ role: "tab", label, selected: on }}
      onClick={() => { state.transfers = value; refresh(); }}
      style={{ direction: "row", align: "center", height: 24, padding: { left: 7, right: 7 }, radius: radius.control - 2, cursor: "pointer", background: on ? color.raised : "transparent", hover: { background: on ? color.raised : color.hover } }}
    >
      <TextLine height={24} gap={4}>
        <Text size={11.5} weight={600} color={on ? color.text : color.muted} style={{ whiteSpace: "nowrap" }}>{label}</Text>
        <Text size={11.5} color={color.faint} style={mono}>{String(count)}</Text>
      </TextLine>
    </Pressable>
  );
}

function Transfers({ files, narrow }: { files: FilesInfo; narrow: boolean }) {
  const state = draft(files);
  const filters: Record<TransferFilter, (transfer: Transfer) => boolean> = { all: () => true, active: isActive, failed: isFailed, done: transfer => transfer.state === "done" };
  const shown = files.transfers.filter(filters[state.transfers]);
  const running = files.transfers.filter(transfer => transfer.state === "running");
  const speed = running.reduce((sum, transfer) => sum + transferRate(transfer, Date.now()), 0);
  return (
    <Column style={narrow
      ? { height: 220, shrink: 0, overflow: "hidden", padding: 12, background: color.panel, borderColor: color.line, borderWidth: { top: 1 } }
      : { width: 320, shrink: 1, minWidth: 220, overflow: "hidden", padding: 16, background: color.panel, borderColor: color.line, borderWidth: { left: 1 } }}>
      <Row align="center" gap={2} style={{ shrink: 0 }}>
        <Text size={13} weight={650} color={color.text} style={{ flex: 1, minWidth: 0, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{t("Transfers")}</Text>
        {files.paused
          ? <IconAction id={`transfers-${files.id}-resume`} icon="play" size={26} color={color.accent} label={t("Resume the queue")} onClick={() => pauseTransfers(files, false)} />
          : <IconAction id={`transfers-${files.id}-pause`} icon="pause" size={26} label={t("Pause the queue")} onClick={() => pauseTransfers(files, true)} />}
        {files.transfers.some(isFailed) ? <IconAction id={`transfers-${files.id}-retry`} icon="refresh" size={26} label={t("Retry failed")} onClick={() => retryFailed(files)} /> : null}
        {files.transfers.some(transfer => !isActive(transfer)) ? <IconAction id={`transfers-${files.id}-clear`} icon="check" size={26} label={t("Clear all finished and failed")} onClick={() => clearTransfers(files, FINISHED)} /> : null}
        {files.transfers.some(isActive) ? <IconAction id={`transfers-${files.id}-cancel`} icon="trash" size={26} label={t("Cancel all")} onClick={() => cancelAll(files)} /> : null}
        <IconAction id={`transfers-${files.id}-hide`} icon="x" size={26} label={t("Hide transfers")} onClick={() => toggleTransfers(files)} />
      </Row>
      {files.transfers.length ? (
        <Row gap={2} style={{ shrink: 0, padding: { top: 8, bottom: 4 } }}>
          <FilterChip files={files} value="all" label={t("All")} count={files.transfers.length} />
          <FilterChip files={files} value="active" label={t("Queue")} count={files.transfers.filter(isActive).length} />
          <FilterChip files={files} value="failed" label={t("Errors")} count={files.transfers.filter(isFailed).length} />
          <FilterChip files={files} value="done" label={t("Done")} count={files.transfers.filter(transfer => transfer.state === "done").length} />
        </Row>
      ) : null}
      {files.paused ? <Row style={{ padding: { top: 4 } }}><Hint>{t("Queue paused: new transfers wait until it resumes.")}</Hint></Row> : null}
      {files.transfers.some(item => item.held) ? (
        <Row gap={8} align="center" style={{ padding: { top: 4 } }}>
          <Column flex={1} style={{ minWidth: 0 }}><Hint>{t("Transfers left unfinished last time wait here; new ones run meanwhile.")}</Hint></Column>
          <Action icon="play" label={t("Resume")} onClick={() => resumeHeld(files)} />
        </Row>
      ) : null}
      {running.length ? <Row style={{ padding: { top: 4 } }}><Text size={11.5} color={color.faint} style={mono}>{`${plural(running.length, "{count} running", "{count} running")} · ${size(speed)}/s`}</Text></Row> : null}
      {files.transfers.length === 0 ? <Row style={{ padding: { top: 8 } }}><Hint>{t("No transfers yet.")}</Hint></Row> : null}
      <Scroll flex={1}>
        <Column>{shown.map(transfer => <TransferRow key={transfer.id} files={files} transfer={transfer} />)}</Column>
      </Scroll>
    </Column>
  );
}

/** Unset: the panel shows once there is a transfer to show. */
function transfersShown(files: FilesInfo): boolean {
  return files.transfersOpen ?? files.transfers.length > 0;
}

function toggleTransfers(files: FilesInfo): void {
  files.transfersOpen = !transfersShown(files);
  refresh();
}

// --- The right-click menu and the permissions dialog --------------------------------------------

interface MenuAction {
  icon: IconId;
  label: string;
  detail?: string;
  danger?: boolean;
  run: () => void;
}

/** A menu line, or "-" for a separator. */
export type MenuEntry = MenuAction | "-";

let menu: { x: number; y: number; items: MenuEntry[] } | undefined;

export function openMenu(x: number, y: number, items: MenuEntry[]): void {
  menu = { x, y, items };
  refresh();
}

/** Closes the right-click menu, else an open dialog; false when none was open (Escape, Back). */
export function closeFileMenu(): boolean {
  if (menu) menu = undefined;
  else if (permissions) permissions = undefined;
  else if (prompt) prompt = undefined;
  else if (deleting) deleting = undefined;
  else if (syncBlock.current) syncBlock.current = undefined;
  else if (!closeSearch()) return false;
  refresh();
  return true;
}

/** The menu of the selected files and folders: one gets its own actions, several the shared ones. */
function entryMenu(files: FilesInfo): MenuEntry[] {
  const chosen = selectedEntries(files);
  const count = chosen.length;
  const one = count === 1 ? chosen[0] : undefined;
  const paths = chosen.map(entry => joinPath(files.path, entry.name));
  const items: MenuEntry[] = [];
  if (one?.directory) items.push({ icon: "folder", label: t("Open"), detail: "Enter", run: () => void navigateRemote(files, paths[0]!) });
  items.push({ icon: "download", label: count > 1 ? t("Download {count} items", { count }) : t("Download"), run: () => void saveDownloads(files, chosen) });
  items.push({ icon: "folderDown", label: t("Download to…"), run: () => void saveDownloads(files, chosen, true) });
  const local = localState(files);
  if (paneShown(files) && local.path) items.push({ icon: "download", label: t("Download into the local folder"), detail: local.path.split(/[\\/]/).filter(Boolean).pop(), run: () => void downloadInto(files, chosen, local.path) });
  if (one && !one.directory && !ANDROID) items.push({ icon: "code", label: t("Open in the editor"), run: () => void editRemote(files, one) });
  items.push("-");
  if (one) items.push({ icon: "pencil", label: t("Rename"), detail: "F2", run: () => startRename(files, one) });
  items.push({ icon: "folderInput", label: t("Move to…"), run: () => openPrompt(files, "move", chosen) });
  items.push({ icon: "lock", label: t("Permissions…"), detail: one?.mode ? modeText(one.mode) : undefined, run: () => openPermissions(files, chosen) });
  items.push("-");
  items.push({ icon: "copy", label: count > 1 ? t("Copy paths") : t("Copy path"), detail: "Ctrl+C", run: () => copyText(paths.join("\n")) });
  items.push({ icon: "copy", label: count > 1 ? t("Copy names") : t("Copy name"), run: () => copyText(chosen.map(entry => entry.name).join("\n")) });
  items.push({ icon: "link", label: t("Copy URL"), run: () => copyText(paths.map(path => remoteUrl(files, path)).join("\n")) });
  items.push("-");
  items.push({ icon: "folderPlus", label: t("New folder…"), run: () => openPrompt(files, "folder") });
  items.push({ icon: "trash", label: count > 1 ? t("Delete {count} items", { count }) : t("Delete"), detail: "Del", danger: true, run: () => confirmDelete(files, chosen) });
  return items;
}

/** The menu of the folder shown, from a right click on the list's empty space. */
function folderMenu(files: FilesInfo): MenuEntry[] {
  const items: MenuEntry[] = [
    { icon: "upload", label: t("Upload files…"), run: () => void pickUpload(files) },
    ...(ANDROID ? [] : [{ icon: "folderUp" as const, label: t("Upload a folder…"), run: () => void pickUploadFolder(files) }]),
    "-",
    { icon: "folderPlus", label: t("New folder…"), run: () => openPrompt(files, "folder") },
    { icon: "folderInput", label: t("New folder and open it…"), run: () => openPrompt(files, "folderOpen") },
    { icon: "filePlus", label: t("New file…"), run: () => openPrompt(files, "file") },
    "-",
    { icon: "refresh", label: t("Refresh"), detail: "F5", run: () => void browse(files, files.path) },
    { icon: "check", label: t("Select all"), detail: "Ctrl+A", run: () => selectAll(files) },
    { icon: "search", label: t("Filter"), detail: "Ctrl+F", run: () => toggleFilter(files) },
    { icon: "folderSearch", label: t("Find files…"), run: () => openSearch(files) },
    { icon: "eye", label: files.hideHidden ? t("Show hidden files") : t("Hide hidden files"), run: () => { files.hideHidden = !files.hideHidden; } },
    "-",
    { icon: "copy", label: t("Copy the folder's path"), run: () => copyText(files.path) },
    { icon: "link", label: t("Copy URL"), run: () => copyText(remoteUrl(files, files.path)) },
    { icon: "home", label: t("Go to the home folder"), run: () => void navigateRemote(files, files.home ?? "/") },
  ];
  return items;
}

function selectAll(files: FilesInfo): void {
  draft(files).selection = new Set(visibleEntries(files).map(entry => entry.name));
  refresh();
}

/**
 * The file list's keys (from main.tsx), while one of its rows has the focus: Delete, F2, F5,
 * Backspace, the arrows, Escape, Ctrl+A, Ctrl+C and Ctrl+F. F5 also works with nothing focused.
 * True when the key was used.
 */
export function filesKey(event: { key: string; id: string | null; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): boolean {
  const files = ui.tabs.find(tab => tab.id === ui.active)?.files;
  if (!files || files.state !== "ready" || menu || permissions || prompt || deleting || syncBlock.current || searchOpen() || bookmarksOpen() || ui.uploadConflict) return false;
  const key = event.key.toLowerCase();
  const onRow = event.id?.startsWith(`files-entry-${files.id}-`) ?? false;
  if (key === "f5" && (onRow || event.id === null)) {
    void browse(files, files.path);
    return true;
  }
  if (!onRow) return false;
  const state = draft(files);
  const ctrl = event.ctrlKey || event.metaKey;
  const chosen = selectedEntries(files);
  const shown = visibleEntries(files);
  switch (key) {
    case "delete":
      confirmDelete(files, chosen);
      return true;
    case "f2":
      if (chosen.length === 1) startRename(files, chosen[0]!);
      return true;
    case "backspace":
      if (!files.loading) void navigateRemote(files, parentPath(files.path));
      return true;
    case "escape":
      state.selection = new Set();
      refresh();
      return true;
    case "arrowup":
    case "arrowdown": {
      const at = shown.findIndex(entry => entry.name === state.anchor);
      const next = Math.max(0, Math.min(shown.length - 1, at + (key === "arrowup" ? -1 : 1)));
      if (!shown[next]) return true;
      if (event.shiftKey && state.anchor !== undefined) state.selection.add(shown[next]!.name);
      else state.selection = new Set([shown[next]!.name]);
      state.anchor = shown[next]!.name;
      // Rendered first, so the row is drawn by the time the focus moves to it.
      revealRow(rowsId(files), next);
      refresh();
      dialogs.focus(`files-entry-${files.id}-${next}`);
      return true;
    }
  }
  if (!ctrl) return false;
  switch (key) {
    case "a":
      selectAll(files);
      return true;
    case "c":
      if (chosen.length) copyText(chosen.map(entry => joinPath(files.path, entry.name)).join("\n"));
      return true;
    case "f":
      if (state.filter === undefined) toggleFilter(files);
      else dialogs.focus(`files-filter-${files.id}`);
      return true;
  }
  return false;
}

/** `rwxr-xr-x` for `0o755`. */
export function modeText(mode: number): string {
  return [6, 3, 0].map(shift => (mode >> shift) & 7).map(bits => (bits & 4 ? "r" : "-") + (bits & 2 ? "w" : "-") + (bits & 1 ? "x" : "-")).join("");
}

const currentMode = (entry: RemoteEntry) => entry.mode || (entry.directory ? 0o755 : 0o644);

const MENU_WIDTH = 230;
const MENU_ITEM = 34;

function MenuItem(props: { id: string; icon: IconId; label: string; detail?: string; danger?: boolean; onClick: () => void }) {
  const run = () => { menu = undefined; props.onClick(); refresh(); };
  return (
    <Pressable
      id={props.id}
      focusable
      onClick={run}
      onKeyDown={key => { if (key === "Enter") run(); }}
      control={{ role: "menuitem", label: props.label }}
      style={{ direction: "row", align: "center", height: MENU_ITEM, padding: { left: 10, right: 10 }, radius: radius.control - 2, cursor: "pointer", hover: { background: color.hover }, active: { background: color.lineStrong }, focusVisible: { outlineWidth: 2, outlineColor: color.accent } }}
    >
      <TextLine flex={1} height={MENU_ITEM} size={13} gap={10}>
        <Glyph name={props.icon} size={14} color={props.danger ? color.danger : color.muted} style={{ alignSelf: "center" }} />
        <Text size={13} weight={500} color={props.danger ? color.danger : color.text} style={{ shrink: 1, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", minWidth: 0 }}>{props.label}</Text>
        {/* The detail (a shortcut, an address) gets the room the label leaves, never the label's. */}
        {props.detail ? <Text size={11.5} color={color.faint} style={{ ...mono, width: 0, grow: 1, minWidth: 0, textAlign: "end", whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{props.detail}</Text> : null}
      </TextLine>
    </Pressable>
  );
}

const SEPARATOR = 9;

/** The right-click menu, where the pointer was, kept inside the window. */
function FileMenu() {
  if (!menu) return null;
  const items = menu.items;
  const lines = items.filter(item => item !== "-").length;
  const size = viewport();
  const height = lines * (MENU_ITEM + 2) + (items.length - lines) * SEPARATOR + 14;
  const left = Math.max(4, Math.min(menu.x, size.width - MENU_WIDTH - 4));
  // Below the pointer, or above it when the window ends first.
  const top = menu.y + height > size.height - 4 ? Math.max(4, menu.y - height) : menu.y;
  return (
    <Column
      id="file-menu"
      portal
      dismissOnOutside
      onOutsideClick={() => { menu = undefined; refresh(); }}
      style={{ position: "absolute", left, top, width: MENU_WIDTH, zIndex: 1000, padding: 6, gap: 2, radius: radius.panel, background: color.panel, borderColor: color.line, borderWidth: 1, boxShadow: shadow }}
    >
      {items.map((item, index) => item === "-"
        ? <Row key={`separator-${index}`} style={{ height: SEPARATOR - 2, align: "center" }}><Row style={{ flex: 1, height: 1, background: color.line }} /></Row>
        : <MenuItem key={`${index}-${item.label}`} id={`file-menu-${index}`} icon={item.icon} label={item.label} detail={item.detail} danger={item.danger} onClick={item.run} />)}
    </Column>
  );
}

// --- The name prompt (new folder, new file, move) and the delete confirmation --------------------

type PromptKind = "folder" | "folderOpen" | "file" | "move";

let prompt: { files: FilesInfo; kind: PromptKind; value: string; entries: RemoteEntry[] } | undefined;

function openPrompt(files: FilesInfo, kind: PromptKind, entries: RemoteEntry[] = []): void {
  prompt = { files, kind, value: kind === "move" ? files.path : "", entries };
  refresh();
}

/** What is wrong with the typed text, or nothing. */
function promptProblem(open: NonNullable<typeof prompt>): string | undefined {
  const value = open.value.trim();
  if (!value) return undefined;
  if (open.kind === "move") return undefined;
  if (value.includes("/") || value === "." || value === "..") return t("A name cannot hold / nor be . or ..");
  if (open.files.entries.some(entry => entry.name === value)) return t("This folder already has {name}.", { name: value });
  return undefined;
}

function submitPrompt(): void {
  const open = prompt;
  if (!open || !open.value.trim() || promptProblem(open)) return;
  prompt = undefined;
  const value = open.value.trim();
  if (open.kind === "move") void moveEntries(open.files, open.entries, resolvePath(open.files, value));
  else if (open.kind === "file") void makeFile(open.files, value);
  else if (open.kind === "folderOpen") void makeFolderAndOpen(open.files, value);
  else void makeDirectory(open.files, value);
  refresh();
}

function PromptDialog() {
  const open = prompt;
  const one = open?.entries.length === 1 ? open.entries[0] : undefined;
  const titles: Record<PromptKind, () => string> = {
    folder: () => t("New folder"),
    folderOpen: () => t("New folder"),
    file: () => t("New file"),
    move: () => one ? t("Move {name}", { name: one.name }) : t("Move {count} items", { count: open?.entries.length ?? 0 }),
  };
  const problem = open ? promptProblem(open) : undefined;
  return (
    <Dialog
      open={open !== undefined}
      onOpenChange={next => { if (!next) { prompt = undefined; refresh(); } }}
      title={open ? titles[open.kind]() : ""}
      width={dialogWidth(420)}
      closeOnOverlay
      closeOnEscape
      footer={
        <Row gap={8} justify="end">
          <Action label={t("Cancel")} onClick={() => { prompt = undefined; refresh(); }} />
          <Action tone="primary" icon={open?.kind === "move" ? "folderInput" : "check"} label={open?.kind === "move" ? t("Move") : t("Create")} disabled={!open?.value.trim() || problem !== undefined} onClick={submitPrompt} />
        </Row>
      }
    >
      {open ? (
        <Column gap={8}>
          <Label>{open.kind === "move" ? t("Destination folder") : open.kind === "file" ? t("File name") : t("Folder name")}</Label>
          <TextField
            id="files-prompt"
            autoFocus
            value={open.value}
            placeholder={open.kind === "move" ? "/path/to/folder" : open.kind === "file" ? "index.html" : t("Folder name")}
            onChange={value => { open.value = value; refresh(); }}
            onSubmit={submitPrompt}
            style={open.kind === "move" ? { ...mono, fontSize: 12.5 } : undefined}
          />
          {problem ? <Hint tone="danger">{problem}</Hint> : null}
          {open.kind === "move" ? <Hint>{t("An absolute path, ~ for the home folder, or a path from this folder. Rows can also be dragged onto a folder.")}</Hint> : null}
          {open.kind === "folder" ? <Hint>{t("In {path}", { path: open.files.path })}</Hint> : null}
          {open.kind === "folderOpen" ? <Hint>{t("In {path}; it opens once made.", { path: open.files.path })}</Hint> : null}
          {open.kind === "file" ? <Hint>{t("An empty file in {path}.", { path: open.files.path })}</Hint> : null}
        </Column>
      ) : null}
    </Dialog>
  );
}

let deleting: { files: FilesInfo; entries: RemoteEntry[]; busy?: boolean } | undefined;

function confirmDelete(files: FilesInfo, entries: RemoteEntry[]): void {
  if (entries.length === 0) return;
  deleting = { files, entries };
  refresh();
}

async function runDelete(): Promise<void> {
  const open = deleting;
  if (!open || open.busy) return;
  open.busy = true;
  refresh();
  await removeEntries(open.files, open.entries);
  if (deleting === open) deleting = undefined;
  refresh();
}

const LISTED = 6;

function DeleteDialog() {
  const open = deleting;
  const count = open?.entries.length ?? 0;
  return (
    <Dialog
      open={open !== undefined}
      onOpenChange={next => { if (!next && !open?.busy) { deleting = undefined; refresh(); } }}
      title={count === 1 ? t("Delete {name}?", { name: open!.entries[0]!.name }) : t("Delete {count} items?", { count })}
      width={dialogWidth(420)}
      closeOnOverlay
      closeOnEscape
      footer={
        <Row gap={8} justify="end">
          <Action label={t("Cancel")} disabled={open?.busy} onClick={() => { deleting = undefined; refresh(); }} />
          <Action tone="danger" icon="trash" label={t("Delete")} busy={open?.busy} onClick={() => void runDelete()} />
        </Row>
      }
    >
      {open ? (
        <Column gap={10}>
          <Column gap={4}>
            {open.entries.slice(0, LISTED).map(entry => (
              <Row key={entry.name} gap={8} align="center">
                <Glyph name={entry.directory ? "folder" : "file"} size={14} color={entry.directory ? color.accent : color.muted} />
                <Text size={13} color={color.text} style={{ ...mono, fontSize: 12.5, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", minWidth: 0 }}>{entry.name}</Text>
              </Row>
            ))}
            {count > LISTED ? <Hint>{t("and {count} more", { count: count - LISTED })}</Hint> : null}
          </Column>
          {open.entries.some(entry => entry.directory) ? <Hint tone="danger">{t("Folders are deleted with everything inside them.")}</Hint> : null}
          <Hint>{t("This cannot be undone.")}</Hint>
        </Column>
      ) : null}
    </Dialog>
  );
}

/** `recursive`: what changes inside the folders too; unset for the picked items alone. */
let permissions: { files: FilesInfo; entries: RemoteEntry[]; mode: number; text: string; busy?: boolean; recursive?: ChmodScope } | undefined;

function openPermissions(files: FilesInfo, entries: RemoteEntry[]): void {
  if (entries.length === 0) return;
  const mode = currentMode(entries[0]!);
  permissions = { files, entries, mode, text: mode.toString(8).padStart(3, "0") };
  refresh();
}

export const openPermissionsForTest = openPermissions;

const WHO = () => [{ label: t("Owner"), shift: 6 }, { label: t("Group"), shift: 3 }, { label: t("Others"), shift: 0 }];
const WHAT = () => [{ label: t("Read"), bit: 4 }, { label: t("Write"), bit: 2 }, { label: t("Execute"), bit: 1 }];
const CHMOD_SCOPES = (): { value: ChmodScope; label: string }[] => [
  { value: "all", label: t("All files and folders") },
  { value: "files", label: t("Files only") },
  { value: "folders", label: t("Folders only") },
];

/** A folder a recursive change walks into: links are not followed. */
const isRealFolder = (entry: RemoteEntry) => entry.directory && entry.link == null;

function setMode(mode: number): void {
  if (!permissions) return;
  permissions.mode = mode;
  permissions.text = mode.toString(8).padStart(3, "0");
  refresh();
}

async function applyPermissions(): Promise<void> {
  const open = permissions;
  if (!open || open.busy) return;
  open.busy = true;
  refresh();
  const ok = await chmodEntries(open.files, open.entries, open.mode, open.recursive);
  open.busy = false;
  if (ok && permissions === open) permissions = undefined;
  refresh();
}

function Check({ on, label, onToggle }: { on: boolean; label: string; onToggle: () => void }) {
  return (
    <Pressable
      focusable
      control={{ role: "checkbox", label, checked: on }}
      onClick={onToggle}
      onKeyDown={key => { if (key === " " || key === "Enter") onToggle(); }}
      style={{ flex: 1, height: 34, align: "center", justify: "center", radius: radius.control, cursor: "pointer", hover: { background: color.raised } }}
    >
      <Row align="center" justify="center" style={{ width: 18, height: 18, radius: 4, borderColor: on ? color.accent : color.lineStrong, borderWidth: 1, background: on ? color.accentSoft : "transparent" }}>
        {on ? <Glyph name="check" size={12} color={color.accent} strokeWidth={2.5} /> : null}
      </Row>
    </Pressable>
  );
}

/** `chmod` of one file or folder: read, write and execute for owner, group and others, or the octal number. */
function PermissionsDialog() {
  const open = permissions;
  const mode = open?.mode ?? 0;
  const valid = open ? /^[0-7]{3,4}$/.test(open.text.trim()) : false;
  // What the folders hold may differ from what is shown: a recursive change is always worth applying.
  const changed = open ? open.recursive !== undefined || open.entries.some(entry => mode !== currentMode(entry)) : false;
  const folders = open?.entries.some(isRealFolder) ?? false;
  const first = open?.entries[0];
  return (
    <Dialog
      open={open !== undefined}
      onOpenChange={next => { if (!next) { permissions = undefined; refresh(); } }}
      title={open ? (open.entries.length === 1 ? t("Permissions of {name}", { name: first!.name }) : t("Permissions of {count} items", { count: open.entries.length })) : ""}
      width={dialogWidth(400)}
      closeOnOverlay
      closeOnEscape
      footer={
        <Row gap={8} justify="end">
          <Action label={t("Cancel")} onClick={() => { permissions = undefined; refresh(); }} />
          <Action tone="primary" icon="check" label={t("Apply")} busy={open?.busy} disabled={!valid || !changed} onClick={() => void applyPermissions()} />
        </Row>
      }
    >
      {open ? (
        <Column gap={14}>
          <Column gap={2}>
            <Row align="center" style={{ height: 24 }}>
              <Row style={{ width: 84, shrink: 0 }} />
              {WHAT().map(what => <Text key={what.label} size={11.5} weight={650} color={color.faint} style={{ flex: 1, textAlign: "center" }}>{what.label}</Text>)}
            </Row>
            {WHO().map(who => (
              <Row key={who.label} align="center">
                <Text size={13} color={color.text} style={{ width: 84, shrink: 0 }}>{who.label}</Text>
                {WHAT().map(what => {
                  const bit = what.bit << who.shift;
                  return <Check key={what.label} on={(mode & bit) !== 0} label={`${who.label}: ${what.label}`} onToggle={() => setMode(mode ^ bit)} />;
                })}
              </Row>
            ))}
          </Column>
          <Row gap={12} align="end">
            <Column gap={6} style={{ width: 110, shrink: 0 }}>
              <Label>{t("Octal")}</Label>
              <TextField
                id="files-permissions-octal"
                value={open.text}
                onChange={value => {
                  open.text = value;
                  if (/^[0-7]{3,4}$/.test(value.trim())) open.mode = parseInt(value.trim(), 8);
                  refresh();
                }}
                onSubmit={() => { if (valid && changed) void applyPermissions(); }}
                style={{ ...mono, fontSize: 13 }}
              />
            </Column>
            <Column gap={6} flex={1} style={{ minWidth: 0 }}>
              <Label>{t("Symbolic")}</Label>
              <Row align="center" style={{ height: 34 }}>
                <Text size={13} color={color.text} style={{ ...mono }}>{(first!.directory ? "d" : "-") + modeText(mode)}</Text>
              </Row>
            </Column>
          </Row>
          {folders ? (
            <Column gap={2}>
              <CheckRow id="files-permissions-recursive" on={open.recursive !== undefined} label={t("Apply to subfolders and their contents")} onToggle={() => { open.recursive = open.recursive ? undefined : "all"; refresh(); }} />
              {open.recursive ? (
                <Column style={{ padding: { left: 24 } }}>
                  {CHMOD_SCOPES().map(scope => <Radio key={scope.value} id={`files-permissions-${scope.value}`} on={open.recursive === scope.value} label={scope.label} onPick={() => { open.recursive = scope.value; refresh(); }} />)}
                </Column>
              ) : <Hint>{t("Applies to this folder only, not to what is inside it.")}</Hint>}
            </Column>
          ) : null}
          {open.entries.some(entry => entry.link != null) ? <Hint>{open.recursive ? t("Links are not followed: they stay as they are.") : t("For a link, this changes what it points to.")}</Hint> : null}
          {first!.mode ? null : <Hint>{t("The server did not report the current permissions; these are the usual ones.")}</Hint>}
        </Column>
      ) : null}
    </Dialog>
  );
}

export const CONFLICT_LABELS = (): Record<ConflictAction, string> => ({
  overwrite: t("Overwrite"),
  newer: t("Overwrite if newer"),
  size: t("Overwrite if the size is different"),
  sizeOrNewer: t("Overwrite if the size is different or the source is newer"),
  resume: t("Resume"),
  rename: t("Rename"),
  skip: t("Skip"),
});

function Radio({ id, on, label, onPick }: { id: string; on: boolean; label: string; onPick: () => void }) {
  return (
    <Pressable
      id={id}
      focusable
      control={{ role: "radio", label, checked: on }}
      onClick={onPick}
      onKeyDown={key => { if (key === " " || key === "Enter") onPick(); }}
      style={{ direction: "row", align: "center", gap: 10, minHeight: touch() ? 40 : 30, padding: { left: 8, right: 8 }, radius: radius.control, cursor: "pointer", hover: { background: color.raised } }}
    >
      <Row align="center" justify="center" style={{ width: 16, height: 16, radius: 8, shrink: 0, borderColor: on ? color.accent : color.lineStrong, borderWidth: on ? 5 : 1 }} />
      <Text size={13} color={color.text} style={{ flex: 1, minWidth: 0 }}>{label}</Text>
    </Pressable>
  );
}

function CheckRow({ id, on, label, disabled, onToggle }: { id: string; on: boolean; label: string; disabled?: boolean; onToggle: () => void }) {
  const toggle = () => { if (!disabled) onToggle(); };
  return (
    <Pressable
      id={id}
      focusable={!disabled}
      control={{ role: "checkbox", label, checked: on }}
      onClick={toggle}
      onKeyDown={key => { if (key === " " || key === "Enter") toggle(); }}
      style={{ direction: "row", align: "center", gap: 10, minHeight: touch() ? 40 : 30, padding: { left: 8, right: 8 }, radius: radius.control, cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.45 : 1, hover: { background: disabled ? "transparent" : color.raised } }}
    >
      <Row align="center" justify="center" style={{ width: 16, height: 16, radius: 4, shrink: 0, borderColor: on ? color.accent : color.lineStrong, borderWidth: 1, background: on ? color.accentSoft : "transparent" }}>
        {on ? <Glyph name="check" size={11} color={color.accent} strokeWidth={2.5} /> : null}
      </Row>
      <Text size={13} color={color.text} style={{ flex: 1, minWidth: 0 }}>{label}</Text>
    </Pressable>
  );
}

function FileFactsView({ label, path, facts }: { label: string; path: string; facts: FileFacts }) {
  return (
    <Column gap={6}>
      <Label>{label}</Label>
      {/* A long path keeps its end, where the file and its folder are. */}
      <Text size={12.5} color={color.text} style={{ ...mono, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", minWidth: 0 }}>{path.length > 42 ? `…${path.slice(-41)}` : path}</Text>
      <Row gap={10} align="center">
        <Glyph name="file" size={22} color={color.muted} />
        <Column gap={2}>
          <Text size={12.5} color={color.text}>{facts.size < 1024 ? size(facts.size) : `${facts.size.toLocaleString(locale())} B · ${size(facts.size)}`}</Text>
          <Text size={12.5} color={color.muted}>{facts.modified ? new Date(facts.modified * 1000).toLocaleString(locale()) : t("Unknown date")}</Text>
        </Column>
      </Row>
    </Column>
  );
}

/** An upload or download over a file the target already has: overwrite (always or on a condition), resume, rename or skip. */
function UploadConflictDialog() {
  const open = ui.uploadConflict;
  const narrow = compact();
  const labels = CONFLICT_LABELS();
  const ok = () => { if (open) answerConflict({ action: open.action, rename: open.rename, always: open.always, queueOnly: open.queueOnly }); };
  const renameValid = !open || open.action !== "rename" || (open.rename.trim() !== "" && !/[\\/]/.test(open.rename));
  return (
    <Dialog
      open={open !== undefined}
      onOpenChange={next => { if (!next) answerConflict(undefined); }}
      title={t("The file already exists")}
      width={dialogWidth(820)}
      closeOnEscape
      footer={
        <Row gap={8} justify="end">
          <Action label={t("Cancel")} onClick={() => answerConflict(undefined)} />
          <Action tone="primary" label={t("OK")} disabled={!renameValid} onClick={ok} />
        </Row>
      }
    >
      {open ? (
        <Row gap={20} align="start" style={{ direction: narrow ? "column" : "row" }}>
          <Column gap={14} flex={1} style={{ minWidth: 0 }}>
            <Text size={13} color={color.text}>{t("The file already exists. Choose an action.")}</Text>
            <FileFactsView label={t("Source file")} path={open.direction === "up" ? open.local : open.remote} facts={open.source} />
            <FileFactsView label={t("Target file")} path={open.direction === "up" ? open.remote : open.local} facts={open.target} />
          </Column>
          <Column gap={8} flex={1.3} style={{ minWidth: 0 }}>
            <Column gap={2} style={{ padding: 6, radius: radius.panel, borderColor: color.line, borderWidth: 1 }}>
              <Row style={{ padding: { left: 8, top: 2, bottom: 4 } }}><Label>{t("Action")}</Label></Row>
              {CONFLICT_ACTIONS.map(action => (
                <Column key={action}>
                  <Radio id={`upload-conflict-${action}`} on={open.action === action} label={labels[action]} onPick={() => { open.action = action; refresh(); }} />
                  {/* The new name goes right under its choice. */}
                  {action === "rename" && open.action === "rename" ? (
                    <Row style={{ padding: { left: 34, right: 8, top: 2, bottom: 4 } }}>
                      <TextField id="upload-conflict-name" value={open.rename} onChange={value => { open.rename = value; refresh(); }} onSubmit={() => { if (renameValid) ok(); }} style={{ flex: 1, ...mono, fontSize: 12.5 }} />
                    </Row>
                  ) : null}
                </Column>
              ))}
            </Column>
            <CheckRow id="upload-conflict-always" on={open.always} label={t("Always use this action")} onToggle={() => { open.always = !open.always; refresh(); }} />
            <Row style={{ padding: { left: 24 } }}>
              <Column flex={1}>
                <CheckRow id="upload-conflict-queue" on={open.queueOnly} disabled={!open.always} label={t("Apply only to the current queue")} onToggle={() => { open.queueOnly = !open.queueOnly; refresh(); }} />
              </Column>
            </Row>
            {open.always && !open.queueOnly ? <Hint>{t("Saved in Settings, under Transfers, where it can be set back to asking.")}</Hint> : null}
          </Column>
        </Row>
      ) : null}
    </Dialog>
  );
}

/** The file browser's right-click menu and dialogs, drawn over the whole window (Root). */
export function FileOverlays() {
  return (
    <>
      <FileMenu />
      <PermissionsDialog />
      <RemoteSearchDialog />
      <PromptDialog />
      <DeleteDialog />
      <UploadConflictDialog />
      <LocalOverlays />
      <EditedFileDialog />
    </>
  );
}
