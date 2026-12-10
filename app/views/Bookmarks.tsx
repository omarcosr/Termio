import { Column, Pressable, Row, Scroll, Text, toRaw } from "@tarve/core";
import { addBookmark, hostBookmarks, removeBookmark } from "../state/folders";
import { navigateRemote } from "../state/local";
import { refresh, ui, type FilesInfo } from "../state/store";
import { Glyph } from "../ui/icons";
import { Action, Dialog, dialogWidth, Hint, IconAction, mono } from "../ui/kit";
import { color, radius } from "../ui/tokens";
import { t } from "../i18n";

/** The file browser whose bookmarks dialog is open. */
let open: FilesInfo | undefined;

function close(): void {
  open = undefined;
  refresh();
}

function jump(files: FilesInfo, path: string): void {
  close();
  void navigateRemote(files, path);
}

/** The browser whose dialog is open, while its tab is the one shown; a dialog whose tab closed is forgotten. */
function shown(): FilesInfo | undefined {
  if (!open) return undefined;
  const owner = ui.tabs.find(tab => tab.files && toRaw(tab.files) === toRaw(open));
  if (!owner) open = undefined;
  return owner?.id === ui.active ? open : undefined;
}

export function openBookmarks(files: FilesInfo): void {
  open = files;
  refresh();
}

/** True while the shown file browser has its bookmarks dialog open: its list's keys then wait. */
export function bookmarksOpen(): boolean {
  return shown() !== undefined;
}

function BookmarkRow({ files, path, index }: { files: FilesInfo; path: string; index: number }) {
  const here = path === files.path;
  const name = path === "/" ? "/" : path.split("/").filter(Boolean).pop() ?? path;
  return (
    <Row gap={4} align="center" style={{ radius: radius.control, background: here ? color.accentSoft : "transparent" }}>
      <Pressable
        id={`files-bookmark-${index}`}
        focusable
        flex={1}
        control={{ role: "button", label: t("Go to {path}", { path }) }}
        onClick={() => jump(files, path)}
        onKeyDown={key => { if (key === "Enter") jump(files, path); }}
        style={{ direction: "row", align: "center", gap: 10, minWidth: 0, minHeight: 40, padding: { left: 10, right: 10 }, radius: radius.control, cursor: "pointer", hover: { background: color.hover }, focusVisible: { outlineWidth: 2, outlineColor: color.accent } }}
      >
        <Glyph name="folder" size={15} color={color.accent} />
        <Column gap={1} flex={1} style={{ minWidth: 0 }}>
          <Text size={13} weight={600} color={color.text} style={{ whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", minWidth: 0 }}>{name}</Text>
          <Text size={11.5} color={color.faint} style={{ ...mono, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", minWidth: 0 }}>{path}</Text>
        </Column>
      </Pressable>
      <IconAction icon="trash" label={t("Remove the bookmark {path}", { path })} onClick={() => void removeBookmark(files.host, path)} />
    </Row>
  );
}

function BookmarksDialog({ files }: { files: FilesInfo }) {
  const bookmarks = hostBookmarks(files.host);
  const marked = bookmarks.includes(files.path);
  return (
    <Dialog
      open={shown() !== undefined && toRaw(open) === toRaw(files)}
      onOpenChange={next => { if (!next) close(); }}
      title={t("Bookmarks")}
      width={dialogWidth(460)}
      closeOnOverlay
      closeOnEscape
      footer={
        <Row gap={8} justify="end">
          <Action label={t("Close")} onClick={close} />
          <Action tone="primary" icon="plus" label={marked ? t("This folder is bookmarked") : t("Bookmark this folder")} disabled={marked || !files.path} onClick={() => void addBookmark(files.host, files.path)} />
        </Row>
      }
    >
      <Column gap={8}>
        {bookmarks.length ? (
          <Scroll style={{ maxHeight: 320 }}>
            <Column gap={2}>{bookmarks.map((path, index) => <BookmarkRow key={path} files={files} path={path} index={index} />)}</Column>
          </Scroll>
        ) : <Hint>{t("No bookmarks on this host yet. Bookmark a folder to come back to it in one click; bookmarks sync with the host.")}</Hint>}
        <Hint>{t("This folder: {path}", { path: files.path })}</Hint>
      </Column>
    </Dialog>
  );
}

/** The files toolbar's bookmarks button and its dialog: bookmark the folder shown, go to or remove a bookmark. */
export function BookmarksButton({ files }: { files: FilesInfo }) {
  const marked = hostBookmarks(files.host).includes(files.path);
  return (
    <>
      <IconAction id={`files-${files.id}-bookmarks`} icon="bookmark" label={t("Bookmarks")} color={marked ? color.accent : undefined} onClick={() => openBookmarks(files)} />
      <BookmarksDialog files={files} />
    </>
  );
}

/** Closes the bookmarks dialog; false when none was open (Escape, Back). */
export function closeBookmarks(): boolean {
  if (!shown()) return false;
  close();
  return true;
}
