import { Column, Pressable, Row, Text, type Style } from "@tarve/core";
import { homedir } from "node:os";
import { openLocalFile, refresh, revealLocal, ui, uploadFiles, type FilesInfo, type RemoteEntry } from "../state/store";
import { folderHistory, forgetFolder, frequentFolders } from "../state/folderHistory";
import { HistoryList, nextPick, pressedInside } from "./FolderHistory";
import { differences, dismissSyncBlock, downloadInto, joinLocal, localDrag, localParent, localState, moveAlone, navigateLocal, noteArrivals, relistLocal, resolveLocal, syncBlock, toggleCompare, toggleLocalHidden, toggleSync, WINDOWS_PATHS, type Difference, type LocalState, type SortKey } from "../state/local";
import { Glyph } from "../ui/icons";
import { Action, Dialog, Hint, IconAction, TextField, TextLine, dialogWidth, mono } from "../ui/kit";
import { color, radius } from "../ui/tokens";
import { compareNames, plural, t } from "../i18n";
import { copyText, draggedEntries, dropHighlight, heldModifiers, openMenu, size, when, type MenuEntry } from "./Files";
import { FileRows } from "./FileRows";

const DOUBLE_CLICK_MS = 450;

/** FileZilla's colours: yellow for an entry only on one side, red for another size, green for the newer file. */
export function differenceStyle(difference: Difference | undefined): Style {
  if (!difference) return {};
  const tone = difference === "lonely" ? color.warn : difference === "newer" ? color.ok : color.danger;
  return { background: `${tone}26` };
}

const listedLocal = new WeakMap<LocalState, { entries: RemoteEntry[]; by: string; shown: RemoteEntry[] }>();

/** The local entries as listed: hidden ones left out when asked, folders first, then by the sort column. */
export function shownLocal(state: LocalState): RemoteEntry[] {
  const { key, desc } = state.sort;
  // Listed again only when one of these changes, not on every render that draws the list.
  const by = `${state.hideHidden} ${key} ${desc}`;
  const last = listedLocal.get(state);
  if (last?.entries === state.entries && last.by === by) return last.shown;
  const order = (a: RemoteEntry, b: RemoteEntry) =>
    key === "size" ? a.size - b.size : key === "modified" ? a.modified - b.modified : compareNames(a.name, b.name);
  const shown = state.entries
    .filter(entry => !(state.hideHidden && entry.name.startsWith(".")))
    .sort((a, b) => Number(b.directory) - Number(a.directory) || (desc ? -order(a, b) : order(a, b)));
  listedLocal.set(state, { entries: state.entries, by, shown });
  return shown;
}

function selected(state: LocalState): RemoteEntry[] {
  return shownLocal(state).filter(entry => state.selection.has(entry.name));
}

function selectOnly(state: LocalState, name: string): void {
  state.selection = new Set([name]);
  state.anchor = name;
}

/** A folder opens; a file is uploaded into the remote folder shown, as FileZilla does on a double click. */
function openEntry(files: FilesInfo, entry: RemoteEntry): void {
  const path = joinLocal(localState(files).path, entry.name);
  if (entry.directory) void navigateLocal(files, path);
  else void uploadFiles(files, [path]);
}

function clickRow(files: FilesInfo, entry: RemoteEntry): void {
  const state = localState(files);
  const held = heldModifiers();
  const names = shownLocal(state).map(item => item.name);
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
    selectOnly(state, entry.name);
    state.lastClick = again ? undefined : { name: entry.name, at: now };
    if (again) openEntry(files, entry);
  }
  refresh();
}

function goUp(files: FilesInfo): void {
  const state = localState(files);
  if (state.path !== localParent(state.path)) void navigateLocal(files, localParent(state.path));
}

function entryMenu(files: FilesInfo): MenuEntry[] {
  const state = localState(files);
  const chosen = selected(state);
  const count = chosen.length;
  const one = count === 1 ? chosen[0] : undefined;
  const paths = chosen.map(entry => joinLocal(state.path, entry.name));
  const items: MenuEntry[] = [];
  if (one?.directory) items.push({ icon: "folder", label: t("Open"), detail: "Enter", run: () => void navigateLocal(files, paths[0]!) });
  if (state.path !== "") items.push({ icon: "upload", label: count > 1 ? t("Upload {count} items", { count }) : t("Upload"), run: () => void uploadFiles(files, paths) });
  if (one && !one.directory) items.push({ icon: "file", label: t("Open file"), run: () => openLocalFile(paths[0]!) });
  if (one && state.path !== "") items.push({ icon: "folder", label: t("Show in folder"), run: () => revealLocal(paths[0]!) });
  items.push("-");
  items.push({ icon: "copy", label: count > 1 ? t("Copy paths") : t("Copy path"), run: () => copyText(paths.join("\n")) });
  items.push({ icon: "copy", label: count > 1 ? t("Copy names") : t("Copy name"), run: () => copyText(chosen.map(entry => entry.name).join("\n")) });
  return items;
}

function folderMenu(files: FilesInfo): MenuEntry[] {
  const state = localState(files);
  return [
    { icon: "refresh", label: t("Refresh"), run: () => relistLocal(files) },
    { icon: "check", label: t("Select all"), run: () => { state.selection = new Set(shownLocal(state).map(entry => entry.name)); } },
    { icon: "eye", label: state.hideHidden ? t("Show hidden files") : t("Hide hidden files"), run: () => toggleLocalHidden(files) },
    "-",
    ...(state.path ? [{ icon: "copy" as const, label: t("Copy the folder's path"), run: () => copyText(state.path) }] : []),
    { icon: "home", label: t("Go to the home folder"), run: () => void navigateLocal(files, homedir()) },
  ];
}

/** Remote rows dropped here download into `folder`. `key` names the node in `dropOver`, for its highlight. */
function dropProps(files: FilesInfo, key: string, folder: string) {
  const state = localState(files);
  const over = (on: boolean) => {
    if (on) state.dropOver = key;
    else if (state.dropOver === key) state.dropOver = undefined;
    refresh();
  };
  return {
    onDragEnter: () => { if (draggedEntries(files)) over(true); },
    onDragLeave: () => over(false),
    onDrop: () => {
      const entries = draggedEntries(files);
      over(false);
      if (entries) void downloadInto(files, entries, folder);
    },
  };
}

function LocalRow({ files, entry, index, difference }: { files: FilesInfo; entry: RemoteEntry; index: number; difference?: Difference }) {
  const state = localState(files);
  const isSelected = state.selection.has(entry.name);
  const drive = state.path === "";
  const context = (position: { x: number; y: number }) => {
    if (!state.selection.has(entry.name)) selectOnly(state, entry.name);
    openMenu(position.x, position.y, entryMenu(files));
  };
  return (
    <Pressable
      id={`local-entry-${files.id}-${index}`}
      focusable
      onClick={() => clickRow(files, entry)}
      onContextMenu={context}
      onKeyDown={key => {
        if (key === "Enter") openEntry(files, entry);
        else if (key === "Backspace") goUp(files);
      }}
      draggable={!drive}
      onDragStart={() => {
        if (!state.selection.has(entry.name)) selectOnly(state, entry.name);
        localDrag.current = { files, paths: [...state.selection].map(name => joinLocal(state.path, name)) };
        refresh();
      }}
      onDragEnd={() => { localDrag.current = undefined; state.dropOver = undefined; refresh(); }}
      {...(entry.directory ? dropProps(files, entry.name, joinLocal(state.path, entry.name)) : {})}
      control={{ role: "option", label: entry.name, selected: isSelected }}
      style={{ direction: "row", align: "center", height: 36, padding: { left: 12, right: 12 }, radius: radius.control, borderWidth: 1, borderColor: "transparent", background: isSelected ? color.raised : "transparent", hover: { background: color.raised }, ...(isSelected ? {} : differenceStyle(difference)), ...(state.dropOver === entry.name ? dropHighlight : {}) }}
    >
      <TextLine flex={1} height={36} size={13} gap={10} style={{ minWidth: 0 }}>
        <Glyph name={drive ? "hardDrive" : entry.directory ? "folder" : "file"} size={15} color={entry.directory ? color.accent : color.muted} style={{ alignSelf: "center" }} />
        <Text size={13} color={color.text} style={{ flex: 1, minWidth: 0, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", opacity: entry.name.startsWith(".") ? 0.7 : 1 }}>{entry.name}</Text>
        <Text size={12} color={color.faint} style={{ ...mono, width: 72, shrink: 0, textAlign: "end" }}>{entry.directory ? "" : size(entry.size)}</Text>
        <Text size={12} color={color.faint} style={{ width: 120, shrink: 0, textAlign: "end" }}>{when(entry.modified)}</Text>
      </TextLine>
    </Pressable>
  );
}

function SortHeader({ state, column, label, style }: { state: LocalState; column: SortKey; label: string; style: Style }) {
  const on = state.sort.key === column;
  return (
    <Pressable
      focusable
      control={{ role: "button", label: t("Sort by {column}", { column: label }) }}
      onClick={() => { state.sort = { key: column, desc: on ? !state.sort.desc : false }; refresh(); }}
      style={{ direction: "row", align: "center", gap: 4, cursor: "pointer", ...style }}
    >
      <Text size={11.5} weight={650} color={on ? color.muted : color.faint}>{on ? `${label} ${state.sort.desc ? "↓" : "↑"}` : label}</Text>
    </Pressable>
  );
}

function Legend({ difference, label }: { difference: Difference; label: string }) {
  return (
    <Row gap={5} align="center" style={{ shrink: 0 }}>
      <Row style={{ width: 9, height: 9, radius: 2, ...differenceStyle(difference) }} />
      <Text size={11.5} color={color.faint} style={{ whiteSpace: "nowrap" }}>{label}</Text>
    </Row>
  );
}

const localFieldId = (files: FilesInfo) => `local-path-${files.id}`;
const localHistoryId = (files: FilesInfo) => `local-history-${files.id}`;

/** The history the pressed local path field offers: all of it until something is typed, then what holds it. */
function localHistory(files: FilesInfo): string[] {
  const state = localState(files);
  return state.editing ? frequentFolders(folderHistory.local, state.typed ?? "", state.path) : [];
}

function closeLocalHistory(state: LocalState): void {
  state.editing = false;
  state.pick = undefined;
}

/** Goes to a typed or picked local path: absolute, or from the folder shown. */
function goLocal(files: FilesInfo, typed: string): void {
  const state = localState(files);
  closeLocalHistory(state);
  void navigateLocal(files, resolveLocal(state.path, typed) ?? typed);
}

/** A press anywhere (raw pointer event, from main.tsx): the local path field opens its history, a press elsewhere closes it. */
export function pressLocalPath(id: string | null): void {
  const files = ui.tabs.find(tab => tab.id === ui.active)?.files;
  if (!files) return;
  const state = localState(files);
  if (id === localFieldId(files)) {
    if (!state.editing) {
      state.editing = true;
      refresh();
    }
  } else if (state.editing && !pressedInside(id, localFieldId(files), localHistoryId(files))) {
    closeLocalHistory(state);
    refresh();
  }
}

/** The arrows in the local path field (raw key event, from main.tsx) move through its history; Enter then goes to the one picked. True when used. */
export function localPathKey(event: { key: string; id: string | null }): boolean {
  const files = ui.tabs.find(tab => tab.files && localFieldId(tab.files) === event.id)?.files;
  if (!files) return false;
  const state = localState(files);
  const pick = nextPick(event.key, state.pick, localHistory(files).length);
  if (pick === undefined) return false;
  state.pick = pick;
  refresh();
  return true;
}

/** The local folder beside the remote list, FileZilla-style: rows drag across to upload, remote rows dropped here download. */
export function LocalPane({ files }: { files: FilesInfo }) {
  const state = localState(files);
  noteArrivals(files);
  const shown = shownLocal(state);
  const marks = differences(files)?.local;
  const listOver = state.dropOver === "";
  const parent = localParent(state.path);
  const picked = selected(state);
  const folders = shown.filter(entry => entry.directory).length;
  const total = (entries: RemoteEntry[]) => entries.reduce((sum, entry) => sum + (entry.directory ? 0 : entry.size), 0);
  const status = picked.length
    ? `${plural(picked.length, "{count} selected", "{count} selected")} · ${size(total(picked))}`
    : `${plural(folders, "{count} folder", "{count} folders")}, ${plural(shown.length - folders, "{count} file", "{count} files")} · ${size(total(shown))}`;
  return (
    <Column flex={1} style={{ minWidth: 0, borderColor: color.line, borderWidth: { right: 1 } }}>
      <Row gap={6} align="center" style={{ height: 52, shrink: 0, padding: { left: 12, right: 12 }, borderColor: color.line, borderWidth: { bottom: 1 } }}>
        {/* Remote rows dropped on Up download into the parent folder; the list of drives takes none. */}
        <Row {...(parent === state.path || parent === "" ? {} : dropProps(files, "..", parent))} style={{ radius: radius.control, borderWidth: 1, borderColor: "transparent", ...(state.dropOver === ".." ? dropHighlight : {}) }}>
          <IconAction id={`local-${files.id}-up`} icon="up" label={t("Up one local folder")} onClick={() => goUp(files)} />
        </Row>
        {WINDOWS_PATHS ? <IconAction id={`local-${files.id}-drives`} icon="hardDrive" label={t("Drives")} color={state.path === "" ? color.accent : undefined} onClick={() => void navigateLocal(files, "")} /> : null}
        <Row flex={1} style={{ position: "relative", minWidth: 0, height: 32 }}>
          <TextField
            id={localFieldId(files)}
            value={state.typed ?? state.path}
            placeholder={WINDOWS_PATHS ? t("Drives") : "/"}
            onChange={value => { state.typed = value; state.editing = true; state.pick = undefined; }}
            onSubmit={value => goLocal(files, (state.pick !== undefined ? localHistory(files)[state.pick] : undefined) ?? value)}
            onEscape={() => { state.typed = undefined; closeLocalHistory(state); refresh(); }}
            style={{ flex: 1, minWidth: 0, height: 32, ...mono, fontSize: 12.5 }}
          />
          <HistoryList id={localHistoryId(files)} folders={localHistory(files)} pick={state.pick} onGo={path => goLocal(files, path)} onForget={path => void forgetFolder("local", path)} />
        </Row>
        <IconAction id={`local-${files.id}-refresh`} icon="refresh" label={t("Refresh local files")} onClick={() => relistLocal(files)} />
        <IconAction id={`local-${files.id}-hidden`} icon="eye" label={state.hideHidden ? t("Show hidden files") : t("Hide hidden files")} color={state.hideHidden ? undefined : color.accent} onClick={() => toggleLocalHidden(files)} />
        <IconAction id={`local-${files.id}-compare`} icon="compare" label={state.compare ? t("Stop comparing folders") : t("Compare folders")} color={state.compare ? color.accent : undefined} onClick={() => toggleCompare(files)} />
        <IconAction id={`local-${files.id}-sync`} icon="link" label={state.sync ? t("Stop synchronized browsing") : t("Synchronized browsing")} color={state.sync ? color.accent : undefined} onClick={() => toggleSync(files)} />
      </Row>
      <Row gap={10} style={{ shrink: 0, padding: { left: 41, right: 16, top: 10, bottom: 6 } }}>
        <SortHeader state={state} column="name" label={t("Name")} style={{ flex: 1 }} />
        <SortHeader state={state} column="size" label={t("Size")} style={{ width: 72, justify: "end" }} />
        <SortHeader state={state} column="modified" label={t("Modified")} style={{ width: 120, justify: "end" }} />
      </Row>
      <Pressable
        flex={1}
        id={`local-list-${files.id}`}
        focusable={false}
        onClick={() => { state.selection = new Set(); refresh(); }}
        onContextMenu={position => { state.selection = new Set(); openMenu(position.x, position.y, folderMenu(files)); }}
        {...(state.path === "" ? {} : dropProps(files, "", state.path))}
        style={{ minHeight: 0, margin: 4, cursor: "default", radius: radius.control, borderWidth: 1, borderColor: listOver ? color.accent : "transparent", background: listOver ? color.accentSoft : "transparent" }}
      >
        {state.error ? <Row style={{ padding: { left: 20, right: 20, top: 16, bottom: 16 } }}><Hint tone="danger">{state.error}</Hint></Row> : null}
        <FileRows
          id={`local-rows-${files.id}`}
          folder={state.path}
          items={shown}
          keyOf={entry => entry.name}
          rowIds={`local-entry-${files.id}-`}
          row={(entry, index) => <LocalRow files={files} entry={entry} index={index} difference={marks?.get(entry.name)} />}
          empty={state.error ? null : <Row style={{ padding: { left: 20, right: 20, top: 16, bottom: 16 } }}><Text size={13} color={color.faint}>{t("This folder is empty.")}</Text></Row>}
        />
      </Pressable>
      <Row align="center" gap={10} style={{ height: 28, shrink: 0, padding: { left: 16, right: 16 }, borderColor: color.line, borderWidth: { top: 1 } }}>
        <Text size={11.5} color={color.faint} style={{ flex: 1, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", minWidth: 0 }}>{status}</Text>
        {marks ? <Legend difference="lonely" label={t("Only here")} /> : null}
        {marks ? <Legend difference="size" label={t("Other size")} /> : null}
        {marks ? <Legend difference="newer" label={t("Newer")} /> : null}
      </Row>
    </Column>
  );
}

/** Synchronized browsing could not follow a move: open it on that side only, or stay. */
export function LocalOverlays() {
  const block = syncBlock.current;
  const text = !block
    ? ""
    : block.missing === ""
      ? t("The other side has no folder to match {path}.", { path: block.path || t("Drives") })
      : block.error
        ? t("Could not open {name}: {error}", { name: block.missing, error: block.error })
        : block.side === "local"
        ? t("The remote folder {path} does not exist.", { path: block.missing })
        : t("The local folder {path} does not exist.", { path: block.missing });
  return (
    <Dialog
      open={block !== undefined}
      onOpenChange={next => { if (!next) dismissSyncBlock(); }}
      title={t("Synchronized browsing")}
      width={dialogWidth(440)}
      closeOnOverlay
      closeOnEscape
      footer={
        <Row gap={8} justify="end">
          <Action label={t("Cancel")} onClick={dismissSyncBlock} />
          <Action tone="primary" label={t("Open without syncing")} onClick={moveAlone} />
        </Row>
      }
    >
      {block ? (
        <Column gap={8}>
          <Text size={13} color={color.text}>{text}</Text>
          <Hint>{t("Synchronized browsing turns off and only this side opens {path}.", { path: block.path || t("Drives") })}</Hint>
        </Column>
      ) : null}
    </Dialog>
  );
}
