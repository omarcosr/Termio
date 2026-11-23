import { Column, Modal, Pressable, Row, Scroll, Text, clipboard, viewport } from "@tarve/core";
import { answerConflict, browse, chmodEntry, CONFLICT_ACTIONS, dialogs, editRemote, refresh, toast, joinPath, makeDirectory, openLocalFile, removeEntry, renameEntry, saveDownload, ui, uploadEdited, uploadFiles, type ConflictAction, type FileFacts, type FilesInfo, type RemoteEntry, type Transfer } from "../state/store";
import { Glyph, type IconId } from "../ui/icons";
import { compact, dialogWidth, touch, Action, ANDROID, Hint, IconAction, Label, TextField, mono } from "../ui/kit";
import { color, radius } from "../ui/tokens";
import { locale, t } from "../i18n";

const drafts = new Map<number, { newFolder?: string; renaming?: { entry: string; name: string }; selected?: string; path?: string; pressed?: boolean; epoch?: number }>();

function draft(files: FilesInfo) {
  let value = drafts.get(files.id);
  if (!value) drafts.set(files.id, (value = {}));
  return value;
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

function when(seconds: number): string {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(locale(), sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" }) + (sameYear ? ` ${date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}` : "");
}

async function pickUpload(files: FilesInfo) {
  await uploadFiles(files, await dialogs.open());
}

/** Goes to a typed path: absolute, ~ for home, or relative to the folder shown. */
function goTo(files: FilesInfo, typed: string): void {
  draft(files).path = undefined;
  draft(files).pressed = false;
  const path = typed.trim();
  if (!path) return;
  const home = files.home ?? "/";
  const absolute = path === "~" ? home : path.startsWith("~/") ? joinPath(home, path.slice(2)) : path.startsWith("/") ? path : joinPath(files.path, path);
  // Back to the crumbs only once the folder opened; a wrong path keeps the field to fix it.
  void browse(files, absolute).then(() => { if (files.path !== absolute) draft(files).path = path; });
}

/** Shows the field's text in place of the crumbs, holding the current path. */
function editPath(files: FilesInfo): void {
  draft(files).path = files.path;
  draft(files).pressed = false;
  refresh();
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
  return (
    <Row flex={1} style={{ position: "relative", minWidth: 0, height: 32 }}>
      <TextField
        key={`path-${state.epoch ?? 0}`}
        id={pathFieldId(files)}
        value={editing ? state.path! : files.path}
        placeholder="/path/to/folder"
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
        }}
        onSubmit={value => goTo(files, value)}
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
      {editing ? null : (
        <Row style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, align: "center", padding: { left: 11, right: 11 }, pointerEvents: "none", minWidth: 0 }}>
          <Crumbs files={files} />
        </Row>
      )}
    </Row>
  );
}

const pathFieldId = (files: FilesInfo) => `files-path-${files.id}`;

function Crumbs({ files }: { files: FilesInfo }) {
  const all = files.path.split("/").filter(Boolean);
  // A phone shows the last two folders; "…" stands for the rest.
  const hidden = compact() ? Math.max(0, all.length - 2) : 0;
  const parts = all.slice(hidden);
  const lead = [hidden ? "…" : "", ...parts.slice(0, -1)].join(" / ");
  return (
    <Row gap={6} align="center" style={{ minWidth: 0, overflow: "hidden" }}>
      <Text size={12.5} color={color.faint} style={{ ...mono, whiteSpace: "pre", shrink: 0 }}>{parts.length ? `${lead} /`.trimStart() : "/"}</Text>
      {parts.length ? <Text size={12.5} weight={600} color={color.text} style={{ ...mono, whiteSpace: "nowrap", textOverflow: "ellipsis", shrink: 1, minWidth: 0 }}>{parts[parts.length - 1]!}</Text> : null}
    </Row>
  );
}

function EntryRow({ files, entry }: { files: FilesInfo; entry: RemoteEntry }) {
  const state = draft(files);
  const selected = state.selected === entry.name;
  const renaming = state.renaming?.entry === entry.name ? state.renaming : undefined;
  const open = () => entry.directory ? browse(files, joinPath(files.path, entry.name)) : saveDownload(files, entry);
  // Native names the node under the pointer, not its row: the name's own Pressable needs it too.
  const context = (position: { x: number; y: number }) => { state.selected = entry.name; cancelPath(files); openFileMenu(files, entry, position.x, position.y); };
  return (
    <Pressable
      key={entry.name}
      focusable
      onClick={() => { state.selected = entry.name; cancelPath(files); }}
      onContextMenu={context}
      onKeyDown={key => { if (key === "Enter") open(); }}
      style={{ direction: "row", align: "center", gap: 12, height: 36, padding: { left: 14, right: 6 }, radius: radius.control, background: selected ? color.raised : "transparent", hover: { background: color.raised } }}
    >
      <Glyph name={entry.directory ? "folder" : "file"} size={15} color={entry.directory ? color.accent : color.muted} />
      {renaming ? (
        <Row flex={1}>
          <TextField
            value={renaming.name}
            onChange={value => { renaming.name = value; }}
            onSubmit={value => { state.renaming = undefined; if (value && value !== entry.name) void renameEntry(files, entry, value); }}
            style={{ flex: 1, height: 28 }}
          />
        </Row>
      ) : (
        <Pressable flex={1} onClick={open} onContextMenu={context} style={{ minWidth: 0 }}>
          <Text size={13} color={color.text} style={{ whiteSpace: "nowrap", textOverflow: "ellipsis" }}>{entry.name}</Text>
        </Pressable>
      )}
      {compact() && selected ? null : <Text size={12} color={color.faint} style={{ ...mono, width: 80, shrink: 0, textAlign: "end" }}>{entry.directory ? "" : size(entry.size)}</Text>}
      {compact() ? null : <Text size={12} color={color.faint} style={{ width: 130, textAlign: "end" }}>{when(entry.modified)}</Text>}
      {/* A phone shows the actions of the selected row only, where the size column was. */}
      <Row gap={2} style={compact() ? { display: selected ? "flex" : "none", shrink: 0 } : { width: ACTIONS_WIDTH, justify: "end", opacity: selected ? 1 : 0.0 }}>
        {entry.directory ? null : <IconAction icon="download" label={t("Download {name}", { name: entry.name })} onClick={() => saveDownload(files, entry)} onContextMenu={context} />}
        {/* Android has no editors to hand a file to. */}
        {entry.directory || ANDROID ? null : <IconAction icon="code" label={t("Open {name} in the editor", { name: entry.name })} onClick={() => editRemote(files, entry)} onContextMenu={context} />}
        <IconAction icon="pencil" label={t("Rename {name}", { name: entry.name })} onClick={() => { state.renaming = { entry: entry.name, name: entry.name }; }} onContextMenu={context} />
        {/* A touch screen has no right click: its permissions sit with the row's actions. */}
        {touch() ? <IconAction icon="lock" label={t("Permissions of {name}", { name: entry.name })} onClick={() => openPermissions(files, entry)} /> : null}
        <IconAction icon="trash" label={t("Delete {name}", { name: entry.name })} onClick={() => removeEntry(files, entry)} onContextMenu={context} />
      </Row>
    </Pressable>
  );
}

/** The row's action buttons: download, edit, rename, delete (edit not on Android; permissions on touch). */
const ACTIONS_WIDTH = (ANDROID ? 96 : 128) + (touch() ? 32 : 0);

function TransferRow({ files, transfer }: { files: FilesInfo; transfer: Transfer }) {
  const fraction = transfer.total ? Math.min(1, transfer.done / transfer.total) : transfer.state === "done" ? 1 : 0;
  const tone = transfer.state === "error" ? color.danger : transfer.state === "done" ? color.ok : color.accent;
  return (
    <Column gap={6} style={{ padding: { top: 8, bottom: 8 } }}>
      <Row gap={8} align="center">
        <Glyph name={transfer.direction === "up" ? "upload" : "download"} size={13} color={tone} />
        <Text size={12.5} color={color.text} style={{ flex: 1, minWidth: 0, whiteSpace: "nowrap", textOverflow: "ellipsis" }}>{transfer.name}</Text>
        {/* A file downloaded to edit: open it again, or send the edited copy back over the original. */}
        {transfer.edit && transfer.state === "done" ? (
          <Row gap={2} style={{ shrink: 0 }}>
            <IconAction icon="code" size={13} label={t("Open {name} in the editor", { name: transfer.name })} onClick={() => openLocalFile(transfer.edit!.local)} />
            <IconAction icon="upload" size={13} color={color.accent} label={t("Upload the edited {name}", { name: transfer.name })} onClick={() => uploadEdited(files, transfer)} />
          </Row>
        ) : null}
      </Row>
      <Text size={11.5} color={color.faint} style={{ ...mono, whiteSpace: "nowrap" }}>{transfer.state === "error" ? "failed" : transfer.total ? `${size(transfer.done)} / ${size(transfer.total)}` : size(transfer.done)}</Text>
      <Row style={{ height: 3, radius: 2, background: color.line }}>
        <Row style={{ width: `${Math.round(fraction * 100)}%`, height: 3, radius: 2, background: tone }} />
      </Row>
      {transfer.message ? <Text size={11.5} color={color.danger}>{transfer.message}</Text> : null}
    </Column>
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
  return (
    <Column flex={1} style={{ minHeight: 0 }}>
      <Row flex={1} align="stretch" style={{ minHeight: 0 }}>
      <Column flex={1} style={{ minWidth: 0 }}>
        <Row gap={narrow ? 4 : 8} align="center" style={{ height: 52, padding: { left: narrow ? 8 : 16, right: narrow ? 8 : 16 }, borderColor: color.line, borderWidth: { bottom: 1 } }}>
          <IconAction icon="up" label={t("Up one folder")} onClick={() => browse(files, joinPath(files.path, ".."))} />
          <PathBar files={files} />
          <IconAction icon="refresh" label={t("Refresh")} onClick={() => browse(files, files.path)} />
          {narrow ? <IconAction icon="folderPlus" label={t("New folder")} onClick={() => { state.newFolder = ""; }} /> : <Action icon="folderPlus" label={t("New folder")} onClick={() => { state.newFolder = ""; }} />}
          {narrow ? <IconAction icon="upload" label={t("Upload")} color={color.accent} onClick={() => pickUpload(files)} /> : <Action tone="primary" icon="upload" label={t("Upload")} onClick={() => pickUpload(files)} />}
          {/* The transfers panel toggles from here, even with none yet. */}
          {narrow ? null : <IconAction icon={transfersShown(files) ? "panelClose" : "panelOpen"} label={transfersShown(files) ? t("Hide transfers") : t("Show transfers")} color={transfersShown(files) ? color.accent : undefined} onClick={() => toggleTransfers(files)} />}
        </Row>
        {state.newFolder !== undefined ? (
          <Row gap={8} align="center" style={{ padding: { left: 16, right: 16, top: 10, bottom: 10 }, borderColor: color.line, borderWidth: { bottom: 1 } }}>
            <Glyph name="folder" size={15} color={color.accent} />
            <TextField
              value={state.newFolder}
              placeholder={t("Folder name")}
              onChange={value => { state.newFolder = value; }}
              onSubmit={value => { state.newFolder = undefined; if (value.trim()) void makeDirectory(files, value.trim()); }}
              style={{ flex: 1 }}
            />
            <IconAction icon="x" label={t("Cancel")} onClick={() => { state.newFolder = undefined; }} />
          </Row>
        ) : null}
        <Row gap={12} style={{ padding: { left: 30, right: narrow ? 14 : ACTIONS_WIDTH + 12, top: 10, bottom: 6 } }}>
          <Text size={11.5} weight={650} color={color.faint} style={{ flex: 1 }}>{t("Name")}</Text>
          <Text size={11.5} weight={650} color={color.faint} style={{ width: 80, textAlign: "end" }}>{t("Size")}</Text>
          {narrow ? null : <Text size={11.5} weight={650} color={color.faint} style={{ width: 130, textAlign: "end" }}>{t("Modified")}</Text>}
        </Row>
        <Scroll flex={1}>
          <Column gap={1} style={{ padding: { left: 8, right: 8, bottom: 16 }, opacity: files.loading ? 0.6 : 1 }}>
            {files.entries.map(entry => <EntryRow key={entry.name} files={files} entry={entry} />)}
            {files.entries.length === 0 && !files.loading ? <Row style={{ padding: 16 }}><Text size={13} color={color.faint}>{t("This folder is empty.")}</Text></Row> : null}
          </Column>
        </Scroll>
      </Column>
      {transfersShown(files) && !narrow ? <Transfers files={files} narrow={false} /> : null}
    </Row>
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

function Transfers({ files, narrow }: { files: FilesInfo; narrow: boolean }) {
  return (
    <Column style={narrow
      ? { height: 180, shrink: 0, overflow: "hidden", padding: 12, background: color.panel, borderColor: color.line, borderWidth: { top: 1 } }
      : { width: 280, shrink: 1, minWidth: 200, overflow: "hidden", padding: 16, background: color.panel, borderColor: color.line, borderWidth: { left: 1 } }}>
      <Row align="center" gap={8} style={{ shrink: 0 }}>
        <Text size={13} weight={650} color={color.text} style={{ flex: 1 }}>{t("Transfers")}</Text>
        <IconAction icon="x" size={26} label={t("Hide transfers")} onClick={() => toggleTransfers(files)} />
      </Row>
      {files.transfers.length === 0 ? <Row style={{ padding: { top: 8 } }}><Hint>{t("No transfers yet.")}</Hint></Row> : null}
      <Scroll flex={1}>
        <Column>{files.transfers.map(transfer => <TransferRow key={transfer.request} files={files} transfer={transfer} />)}</Column>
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

let menu: { files: FilesInfo; entry: RemoteEntry; x: number; y: number } | undefined;

function openFileMenu(files: FilesInfo, entry: RemoteEntry, x: number, y: number): void {
  menu = { files, entry, x, y };
  refresh();
}

/** Closes the right-click menu, else the permissions dialog; false when neither was open (Escape, Back). */
export function closeFileMenu(): boolean {
  if (!menu && !permissions) return false;
  if (menu) menu = undefined;
  else permissions = undefined;
  refresh();
  return true;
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
      style={{ direction: "row", align: "center", gap: 10, height: MENU_ITEM, padding: { left: 10, right: 10 }, radius: radius.control - 2, cursor: "pointer", hover: { background: color.hover }, active: { background: color.lineStrong }, focusVisible: { outlineWidth: 2, outlineColor: color.accent } }}
    >
      <Glyph name={props.icon} size={14} color={props.danger ? color.danger : color.muted} />
      <Text size={13} weight={500} color={props.danger ? color.danger : color.text} style={{ flex: 1, whiteSpace: "nowrap", textOverflow: "ellipsis", minWidth: 0 }}>{props.label}</Text>
      {props.detail ? <Text size={11.5} color={color.faint} style={{ ...mono, shrink: 0 }}>{props.detail}</Text> : null}
    </Pressable>
  );
}

/** The right-click menu of a file or folder, where the pointer was, kept inside the window. */
function FileMenu() {
  if (!menu) return null;
  const { files, entry } = menu;
  const path = joinPath(files.path, entry.name);
  const items: { icon: IconId; label: string; detail?: string; danger?: boolean; run: () => void }[] = [
    entry.directory
      ? { icon: "folder", label: t("Open"), run: () => void browse(files, path) }
      : { icon: "download", label: t("Download"), run: () => void saveDownload(files, entry) },
    ...(entry.directory || ANDROID ? [] : [{ icon: "code" as const, label: t("Open in the editor"), run: () => void editRemote(files, entry) }]),
    { icon: "pencil", label: t("Rename"), run: () => { draft(files).renaming = { entry: entry.name, name: entry.name }; } },
    { icon: "lock", label: t("Permissions…"), detail: entry.mode ? modeText(entry.mode) : undefined, run: () => openPermissions(files, entry) },
    { icon: "copy", label: t("Copy path"), run: () => { clipboard.writeText(path).then(() => toast(t("Copied")), () => toast(t("Could not reach the clipboard"), "error")); } },
    { icon: "trash", label: t("Delete"), danger: true, run: () => void removeEntry(files, entry) },
  ];
  const size = viewport();
  const height = items.length * (MENU_ITEM + 2) + 14;
  const left = Math.max(4, Math.min(menu.x, size.width - MENU_WIDTH - 4));
  // Below the pointer, or above it when the window ends first.
  const top = menu.y + height > size.height - 4 ? Math.max(4, menu.y - height) : menu.y;
  return (
    <Column
      id="file-menu"
      portal
      dismissOnOutside
      onOutsideClick={() => { menu = undefined; refresh(); }}
      style={{ position: "absolute", left, top, width: MENU_WIDTH, zIndex: 1000, padding: 6, gap: 2, radius: radius.panel, background: color.panel, borderColor: color.line, borderWidth: 1, boxShadow: "0 10px 28px #00000066" }}
    >
      {items.map((item, index) => <MenuItem key={item.label} id={`file-menu-${index}`} icon={item.icon} label={item.label} detail={item.detail} danger={item.danger} onClick={item.run} />)}
    </Column>
  );
}

let permissions: { files: FilesInfo; entry: RemoteEntry; mode: number; text: string; busy?: boolean } | undefined;

function openPermissions(files: FilesInfo, entry: RemoteEntry): void {
  const mode = currentMode(entry);
  permissions = { files, entry, mode, text: mode.toString(8).padStart(3, "0") };
  refresh();
}

export const openPermissionsForTest = openPermissions;

const WHO = () => [{ label: t("Owner"), shift: 6 }, { label: t("Group"), shift: 3 }, { label: t("Others"), shift: 0 }];
const WHAT = () => [{ label: t("Read"), bit: 4 }, { label: t("Write"), bit: 2 }, { label: t("Execute"), bit: 1 }];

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
  const ok = await chmodEntry(open.files, open.entry, open.mode);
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
  const changed = open ? mode !== currentMode(open.entry) : false;
  return (
    <Modal
      open={open !== undefined}
      onOpenChange={next => { if (!next) { permissions = undefined; refresh(); } }}
      title={open ? t("Permissions of {name}", { name: open.entry.name }) : ""}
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
                <Text size={13} color={color.text} style={{ ...mono }}>{(open.entry.directory ? "d" : "-") + modeText(mode)}</Text>
              </Row>
            </Column>
          </Row>
          {open.entry.directory ? <Hint>{t("Applies to this folder only, not to what is inside it.")}</Hint> : null}
          {open.entry.mode ? null : <Hint>{t("The server did not report the current permissions; these are the usual ones.")}</Hint>}
        </Column>
      ) : null}
    </Modal>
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
      <Text size={12.5} color={color.text} style={{ ...mono, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", minWidth: 0 }}>{path.length > 42 ? `…${path.slice(-41)}` : path}</Text>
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

/** An upload over a file the folder already has: overwrite (always or on a condition), resume, rename or skip. */
function UploadConflictDialog() {
  const open = ui.uploadConflict;
  const narrow = compact();
  const labels = CONFLICT_LABELS();
  const ok = () => { if (open) answerConflict({ action: open.action, rename: open.rename, always: open.always, queueOnly: open.queueOnly }); };
  const renameValid = !open || open.action !== "rename" || (open.rename.trim() !== "" && !/[\\/]/.test(open.rename));
  return (
    <Modal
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
            <FileFactsView label={t("Source file")} path={open.local} facts={open.source} />
            <FileFactsView label={t("Target file")} path={open.remote} facts={open.target} />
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
    </Modal>
  );
}

/** The file browser's right-click menu and dialogs, drawn over the whole window (Root). */
export function FileOverlays() {
  return (
    <>
      <FileMenu />
      <PermissionsDialog />
      <UploadConflictDialog />
    </>
  );
}
