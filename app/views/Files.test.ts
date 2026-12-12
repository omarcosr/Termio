import { describe, expect, test } from "bun:test";
import { folderHistory } from "../state/folderHistory";
import { localPathKey, pressLocalPath } from "./LocalPane";
import { ui, type FilesInfo, type RemoteEntry, type Tab } from "../state/store";
import { cancelPath, editPathForTest, entryOrder, entryType, filesKey, ownerText, pathKey, permissionsText, pressOutsidePath, visibleEntries } from "./Files";

const entry = (name: string, fields: Partial<RemoteEntry> = {}): RemoteEntry => ({ name, directory: false, size: 0, modified: 0, ...fields });

const entries = [
  entry("a.txt", { mode: 0o644, owner: "ana", group: "staff" }),
  entry("b", { directory: true, mode: 0o755, owner: "root", group: "root" }),
  // A link's mode is its target's, which a chmod of it changes.
  entry("www", { directory: true, link: "/srv/www", mode: 0o750, owner: "1000", group: "50" }),
  entry("c.tar.gz", { mode: 0o600, owner: "bob" }),
];

const sorted = (key: Parameters<typeof entryOrder>[0]) => [...entries].sort(entryOrder(key)).map(item => item.name);

describe("file list columns", () => {
  test("permissions read as ls shows them, links with an l", () => {
    expect(entries.map(permissionsText)).toEqual(["-rw-r--r--", "drwxr-xr-x", "lrwxr-x---", "-rw-------"]);
    expect(permissionsText(entry("unknown"))).toBe("");
  });

  test("the type names links, folders and the extension", () => {
    expect(entries.map(entryType)).toEqual(["TXT file", "Folder", "Link to folder", "GZ file"]);
    expect(entryType(entry("latest", { link: "/var/log/app.log" }))).toBe("Link");
    expect(entryType(entry(".bashrc"))).toBe("File");
    expect(entryType(entry("README"))).toBe("File");
  });

  test("owner and group show together, without a missing one", () => {
    expect(entries.map(ownerText)).toEqual(["ana staff", "root root", "1000 50", "bob"]);
  });

  test("the new columns sort the list", () => {
    expect(sorted("permissions")).toEqual(["c.tar.gz", "a.txt", "www", "b"]);
    expect(sorted("owner")).toEqual(["www", "a.txt", "c.tar.gz", "b"]);
    expect(sorted("type")).toEqual(["b", "c.tar.gz", "www", "a.txt"]);
  });
});

test("the list is sorted again only once its entries, filters or order change", () => {
  const files: FilesInfo = { id: 9101, host: "h1", state: "ready", path: "/srv", entries: [...entries], loading: false, transfers: [] };
  const listed = visibleEntries(files);
  expect(visibleEntries(files)).toBe(listed);
  files.entries = [...entries, entry(".profile")];
  expect(visibleEntries(files).map(item => item.name)).toContain(".profile");
  files.hideHidden = true;
  expect(visibleEntries(files).map(item => item.name)).not.toContain(".profile");
});

describe("path field history", () => {
  const files: FilesInfo = { id: 9100, host: "h1", state: "ready", path: "/srv", entries: [], loading: false, transfers: [] };
  const tab = { id: 9100, kind: "files", panes: [], direction: "row", focus: 0, files } as unknown as Tab;

  test("a press inside the field or its history keeps it open; a press anywhere else closes it", () => {
    ui.tabs.push(tab);
    ui.active = tab.id;
    folderHistory.remote = { "/etc": { count: 2, last: 1 } };
    editPathForTest(files);
    pressOutsidePath("files-path-9100");
    pressOutsidePath("files-history-9100-0");
    pressOutsidePath("files-history-9100-remove-0");
    expect(cancelPath(files)).toBe(true);
    editPathForTest(files);
    pressOutsidePath("files-entry-9100-a");
    expect(cancelPath(files)).toBe(false);
    ui.tabs.splice(ui.tabs.indexOf(tab), 1);
  });

  test("while a folder loads, Backspace on a row does not open the parent", () => {
    ui.tabs.push(tab);
    ui.active = tab.id;
    files.loading = true;
    const key = { key: "Backspace", id: "files-entry-9100-0", ctrlKey: false, metaKey: false, shiftKey: false };
    expect(filesKey(key)).toBe(true);
    expect(files.target).toBeUndefined();
    files.loading = false;
    ui.tabs.splice(ui.tabs.indexOf(tab), 1);
  });

  test("the local path field offers its own history once pressed, until a press elsewhere", () => {
    ui.tabs.push(tab);
    ui.active = tab.id;
    folderHistory.local = { "/home/me/work": { count: 3, last: 1 } };
    const arrow = { key: "ArrowDown", id: "local-path-9100" };
    expect(localPathKey(arrow)).toBe(false);
    pressLocalPath("local-path-9100");
    expect(localPathKey(arrow)).toBe(true);
    pressLocalPath("local-history-9100-remove-0");
    expect(localPathKey(arrow)).toBe(true);
    pressLocalPath("files-entry-9100-0");
    expect(localPathKey(arrow)).toBe(false);
    ui.tabs.splice(ui.tabs.indexOf(tab), 1);
  });

  test("the arrows are taken only while the edited field offers folders", () => {
    ui.tabs.push(tab);
    folderHistory.remote = { "/etc": { count: 2, last: 1 } };
    expect(pathKey({ key: "ArrowDown", id: "files-path-9100" })).toBe(false);
    editPathForTest(files);
    expect(pathKey({ key: "ArrowDown", id: "files-path-9100" })).toBe(true);
    folderHistory.remote = {};
    expect(pathKey({ key: "ArrowDown", id: "files-path-9100" })).toBe(false);
    cancelPath(files);
    ui.tabs.splice(ui.tabs.indexOf(tab), 1);
  });
});
