import { describe, expect, test } from "bun:test";
import { ui, type FilesInfo, type Tab } from "../state/store";
import { bookmarksOpen, closeBookmarks, openBookmarks } from "./Bookmarks";

const browser = (id: number): FilesInfo => ({ id, host: "h1", state: "ready", path: "/srv", entries: [], loading: false, transfers: [] });
const filesTab = (id: number, files: FilesInfo): Tab => ({ id, kind: "files", panes: [], direction: "row", focus: 0, files });

describe("the bookmarks dialog", () => {
  test("holds the file list's keys only in its own tab, and is forgotten when that tab closes", () => {
    ui.tabs = [filesTab(201, browser(1)), filesTab(202, browser(2))];
    ui.active = 201;
    openBookmarks(ui.tabs[0]!.files!);
    expect(bookmarksOpen()).toBe(true);
    ui.active = 202;
    expect(bookmarksOpen()).toBe(false);
    expect(closeBookmarks()).toBe(false);
    ui.active = 201;
    expect(bookmarksOpen()).toBe(true);
    ui.tabs = [ui.tabs[1]!];
    ui.active = 202;
    expect(bookmarksOpen()).toBe(false);
    // A tab opened later in the closed one's place starts without the dialog.
    ui.tabs = [...ui.tabs, filesTab(203, browser(3))];
    ui.active = 203;
    expect(bookmarksOpen()).toBe(false);
    ui.tabs = [];
    ui.active = "home";
  });
});
