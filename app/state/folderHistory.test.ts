import { describe, expect, test } from "bun:test";
import { folderHistory, forgetFolder, frequentFolders, HISTORY_KEPT, HISTORY_SHOWN, loadFolderHistory, noteFolder } from "./folderHistory";

describe("folder history", () => {
  test("the most opened folders come first, the more recent on a tie, narrowed by the typed text", () => {
    const visits = { "/srv/www": { count: 3, last: 10 }, "/etc/nginx": { count: 5, last: 1 }, "/var/log": { count: 3, last: 20 }, "/home/me": { count: 1, last: 99 } };
    expect(frequentFolders(visits)).toEqual(["/etc/nginx", "/var/log", "/srv/www", "/home/me"]);
    expect(frequentFolders(visits, " WW ")).toEqual(["/srv/www"]);
    expect(frequentFolders(visits, "", "/etc/nginx")).toEqual(["/var/log", "/srv/www", "/home/me"]);
    const many = Object.fromEntries(Array.from({ length: HISTORY_SHOWN + 3 }, (_, index) => [`/d${index}`, { count: index, last: 0 }]));
    expect(frequentFolders(many)).toHaveLength(HISTORY_SHOWN);
  });

  test("opening a folder counts it and keeps the history on the device; past the limit the least recent is forgotten", () => {
    Object.assign(folderHistory, { remote: {}, local: {} });
    const kept: unknown[] = [];
    const keep = (folders: unknown) => { kept.push(folders); };
    for (let index = 0; index < HISTORY_KEPT; index++) noteFolder("remote", `/d${index}`, index, keep);
    noteFolder("remote", "/d5", 100, keep);
    noteFolder("remote", "/new", 101, keep);
    const saved = folderHistory.remote;
    expect(saved["/d5"]).toEqual({ count: 2, last: 100 });
    expect(saved["/new"]).toEqual({ count: 1, last: 101 });
    expect(saved["/d0"]).toBeUndefined();
    expect(Object.keys(saved)).toHaveLength(HISTORY_KEPT);
    expect(kept.at(-1)).toEqual({ remote: saved, local: {} });
  });

  test("local and remote folders keep apart histories, kept together", () => {
    Object.assign(folderHistory, { remote: { "/srv": { count: 1, last: 1 } }, local: {} });
    const kept: unknown[] = [];
    noteFolder("local", "C:\\work", 5, folders => { kept.push(folders); });
    expect(frequentFolders(folderHistory.local)).toEqual(["C:\\work"]);
    expect(frequentFolders(folderHistory.remote)).toEqual(["/srv"]);
    expect(kept).toEqual([{ remote: { "/srv": { count: 1, last: 1 } }, local: { "C:\\work": { count: 1, last: 5 } } }]);
  });

  test("a removed folder leaves the history and what is kept", () => {
    Object.assign(folderHistory, { remote: { "/a": { count: 1, last: 1 }, "/b": { count: 2, last: 2 } }, local: {} });
    const kept: unknown[] = [];
    forgetFolder("remote", "/a", folders => { kept.push(folders); });
    expect(frequentFolders(folderHistory.remote)).toEqual(["/b"]);
    expect(kept).toEqual([{ remote: { "/b": { count: 2, last: 2 } }, local: {} }]);
  });

  test("the history the core copied out of the vault is what the path fields offer", () => {
    loadFolderHistory({ remote: { "/srv/www": { count: 3, last: 10 } }, local: { "C:\\work": { count: 1, last: 5 } } });
    expect(frequentFolders(folderHistory.remote)).toEqual(["/srv/www"]);
    expect(frequentFolders(folderHistory.local)).toEqual(["C:\\work"]);
    loadFolderHistory(undefined);
    expect([folderHistory.remote, folderHistory.local]).toEqual([{}, {}]);
  });
});
