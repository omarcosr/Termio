import { describe, expect, spyOn, test } from "bun:test";
import { addNameFilter, DEFAULT_FILTERS, hiddenByFilters, loadNameFilters, nameFilters, nameHider, removeNameFilter, toggleNameFilter, type NameFilter } from "./filters";
import { addBookmark, localStartFolder, remoteStartFolder, removeBookmark, type Put } from "./folders";
import * as store from "./store";
import { ui, type VaultRecord } from "./store";

/** A put that records every request, as the vault would receive it. */
function recorder(): { put: Put; requests: Record<string, unknown>[] } {
  const requests: Record<string, unknown>[] = [];
  return { requests, put: async request => { requests.push(JSON.parse(JSON.stringify(request))); return {}; } };
}

describe("saved name filters", () => {
  const on = (...patterns: string[]): NameFilter[] => patterns.map(pattern => ({ pattern, enabled: true }));

  test("a plain name hides only that name, whatever its case", () => {
    const hides = nameHider(on(".git", "node_modules"));
    expect(hides(".git")).toBe(true);
    expect(hides("Node_Modules")).toBe(true);
    expect(hides(".gitignore")).toBe(false);
    expect(hides("my.git")).toBe(false);
  });

  test("* and ? match any text and one character; other symbols are literal", () => {
    const hides = nameHider(on("*.log", "core.?", "a+b(1).txt"));
    expect(hides("error.log")).toBe(true);
    expect(hides("ERROR.LOG")).toBe(true);
    expect(hides(".log")).toBe(true);
    expect(hides("error.log.gz")).toBe(false);
    expect(hides("core.1")).toBe(true);
    expect(hides("core.12")).toBe(false);
    expect(hides("corex1")).toBe(false);
    expect(hides("a+b(1).txt")).toBe(true);
    expect(hides("aab(1).txt")).toBe(false);
  });

  test("filters that are off or empty hide nothing, and the hidden ones are counted", () => {
    const filters: NameFilter[] = [{ pattern: "*.log", enabled: false }, { pattern: "  ", enabled: true }, { pattern: "node_modules", enabled: true }];
    expect(nameHider(filters)("x.log")).toBe(false);
    expect(nameHider(filters)("src")).toBe(false);
    expect(hiddenByFilters([{ name: "node_modules" }, { name: "x.log" }, { name: "src" }], false, filters)).toBe(1);
  });

  test("entries already hidden as dot files are not counted again", () => {
    const filters = on(".git", "*.log");
    const entries = [{ name: ".git" }, { name: ".debug.log" }, { name: "app.log" }, { name: "src" }];
    expect(hiddenByFilters(entries, false, filters)).toBe(3);
    expect(hiddenByFilters(entries, true, filters)).toBe(1);
  });

  test("changes are saved in the vault's filters record and read back", async () => {
    const { put, requests } = recorder();
    nameFilters.list = [];
    await addNameFilter(" *.log ", put);
    await addNameFilter(".git", put);
    await toggleNameFilter(0, false, put);
    await addNameFilter("*.LOG", put);
    await removeNameFilter(1, put);
    expect(requests.at(-1)).toEqual({ op: "records.put", kind: "settings", id: "filters", data: { filters: [{ pattern: "*.log", enabled: true }] } });
    expect(requests).toHaveLength(5);
    const saved = requests.at(-1)!;
    loadNameFilters(<T,>() => [{ id: "filters", kind: "settings", data: saved.data, updated: 1 }] as VaultRecord<T>[]);
    expect(nameFilters.list).toEqual([{ pattern: "*.log", enabled: true }]);
    loadNameFilters(() => []);
    expect(nameFilters.list).toEqual(DEFAULT_FILTERS.map(filter => ({ ...filter })));
  });
});

describe("host bookmarks and default folders", () => {
  const host = (data: Record<string, unknown> = {}): VaultRecord<any> => ({ id: "h1", kind: "host", data: { name: "web", address: "10.0.0.5", hasPassword: true, ...data }, updated: 1 });

  test("bookmarks are saved with the host record, once each, and removed from it", async () => {
    ui.hosts = [host()];
    const { put, requests } = recorder();
    expect(await addBookmark("h1", "/var/www", put)).toBe(true);
    expect(await addBookmark("h1", "/etc/nginx", put)).toBe(true);
    expect(await addBookmark("h1", "/var/www", put)).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual({ op: "records.put", kind: "host", id: "h1", data: { name: "web", address: "10.0.0.5", hasPassword: true, bookmarks: ["/var/www", "/etc/nginx"] } });
    expect(ui.hosts[0]!.data.bookmarks).toEqual(["/var/www", "/etc/nginx"]);
    await removeBookmark("h1", "/var/www", put);
    expect(requests.at(-1)!.data).toMatchObject({ bookmarks: ["/etc/nginx"] });
    expect(ui.hosts[0]!.data.bookmarks).toEqual(["/etc/nginx"]);
  });

  test("an open editor of the host keeps the saved bookmarks", async () => {
    ui.hosts = [host({ bookmarks: ["/srv"] })];
    ui.editing = { id: "h1", data: { ...ui.hosts[0]!.data } };
    await addBookmark("h1", "/opt", recorder().put);
    expect(ui.editing.data.bookmarks).toEqual(["/srv", "/opt"]);
    ui.editing = undefined;
  });

  test("a bookmark removed before its save lands stays removed", async () => {
    ui.hosts = [host({ bookmarks: ["/srv"] })];
    const requests: Record<string, any>[] = [];
    const releases: (() => void)[] = [];
    const slow: Put = request => new Promise(resolve => { requests.push(JSON.parse(JSON.stringify(request))); releases.push(() => resolve({})); });
    const adding = addBookmark("h1", "/opt", slow);
    const removing = removeBookmark("h1", "/opt", slow);
    const removingOld = removeBookmark("h1", "/srv", slow);
    for (const release of releases) release();
    expect(await Promise.all([adding, removing, removingOld])).toEqual([true, true, true]);
    expect(requests.map(request => request.data.bookmarks)).toEqual([["/srv", "/opt"], ["/srv"], []]);
    expect(ui.hosts[0]!.data.bookmarks).toEqual([]);
  });

  test("a folder not listed yet cannot be bookmarked", async () => {
    ui.hosts = [host()];
    const { put, requests } = recorder();
    expect(await addBookmark("h1", "", put)).toBe(false);
    expect(requests).toHaveLength(0);
  });

  test("a failed save leaves the bookmarks as they were", async () => {
    ui.hosts = [host({ bookmarks: ["/srv"] })];
    const failing: Put = async () => { throw new Error("vault is locked"); };
    expect(await addBookmark("h1", "/opt", failing)).toBe(false);
    expect(ui.hosts[0]!.data.bookmarks).toEqual(["/srv"]);
  });

  /** A put whose saves wait to be ended one by one, in order, as the core runs them. */
  function heldPut(): { put: Put; end: (ok: boolean) => void } {
    const held: ((ok: boolean) => void)[] = [];
    return {
      put: () => new Promise((resolve, reject) => { held.push(ok => ok ? resolve({}) : reject(new Error("vault is locked"))); }),
      end: ok => held.shift()!(ok),
    };
  }

  test("when every save of a burst fails, the list goes back to what the vault holds, with one error", async () => {
    ui.hosts = [host({ bookmarks: ["/srv"] })];
    const toasts = spyOn(store, "toast").mockImplementation(() => {});
    const { put, end } = heldPut();
    const adding = addBookmark("h1", "/opt", put);
    const removing = removeBookmark("h1", "/srv", put);
    expect(ui.hosts[0]!.data.bookmarks).toEqual(["/opt"]);
    end(false);
    expect(await adding).toBe(false);
    end(false);
    expect(await removing).toBe(false);
    expect(ui.hosts[0]!.data.bookmarks).toEqual(["/srv"]);
    expect(toasts).toHaveBeenCalledTimes(1);
    toasts.mockRestore();
  });

  test("a failed save carried by a later one that succeeds keeps the list and shows no error", async () => {
    ui.hosts = [host({ bookmarks: ["/srv"] })];
    const toasts = spyOn(store, "toast").mockImplementation(() => {});
    const { put, end } = heldPut();
    const adding = addBookmark("h1", "/opt", put);
    const addingMore = addBookmark("h1", "/var", put);
    end(false);
    await adding;
    end(true);
    expect(await addingMore).toBe(true);
    expect(ui.hosts[0]!.data.bookmarks).toEqual(["/srv", "/opt", "/var"]);
    expect(toasts).not.toHaveBeenCalled();
    toasts.mockRestore();
  });

  test("the file browser opens in the host's default folder, ~ meaning home", () => {
    expect(remoteStartFolder({ name: "a", address: "b" }, "/home/me")).toBe("/home/me");
    expect(remoteStartFolder({ name: "a", address: "b", remoteFolder: "  " }, "/home/me")).toBe("/home/me");
    expect(remoteStartFolder({ name: "a", address: "b", remoteFolder: "/var/www/" }, "/home/me")).toBe("/var/www");
    expect(remoteStartFolder({ name: "a", address: "b", remoteFolder: "~/sites" }, "/home/me")).toBe("/home/me/sites");
    expect(remoteStartFolder({ name: "a", address: "b", remoteFolder: "sites/app" }, "/home/me")).toBe("/home/me/sites/app");
    expect(remoteStartFolder({ name: "a", address: "b", remoteFolder: "/" }, "/home/me")).toBe("/");
    expect(localStartFolder({ name: "a", address: "b", localFolder: " C:\\work " })).toBe("C:\\work");
    expect(localStartFolder({ name: "a", address: "b", localFolder: "" })).toBeUndefined();
  });
});
