import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareListings, listDrives, listLocal, localParent, localState, makeFolderAndOpen, moveAlone, navigateLocal, navigateRemote, resolveLocal, syncBlock, syncTarget, joinLocal, toggleLocalPane, WINDOWS_PATHS } from "./local";
import { ui, type FilesInfo, type RemoteEntry } from "./store";

const file = (name: string, size: number, modified: number): RemoteEntry => ({ name, directory: false, size, modified });
const folder = (name: string): RemoteEntry => ({ name, directory: true, size: 0, modified: 1000 });

describe("directory comparison", () => {
  const local = [file("same.txt", 10, 5000), file("bigger.txt", 20, 5000), file("fresh.txt", 10, 9000), file("solo.txt", 1, 5000), folder("shared"), folder("kind")];
  const remote = [file("same.txt", 10, 5000), file("bigger.txt", 15, 9000), file("fresh.txt", 10, 5000), folder("shared"), file("kind", 3, 5000), file("only-remote", 1, 1)];

  test("marks entries only on one side, of another kind, of another size, and the newer file", () => {
    expect(Object.fromEntries(compareListings(local, remote))).toEqual({ "bigger.txt": "size", "fresh.txt": "newer", "solo.txt": "lonely", kind: "lonely" });
    expect(Object.fromEntries(compareListings(remote, local))).toEqual({ "bigger.txt": "size", kind: "lonely", "only-remote": "lonely" });
  });

  test("a time within the threshold or unknown is not newer", () => {
    expect(compareListings([file("a", 1, 1060)], [file("a", 1, 1000)]).size).toBe(0);
    expect(compareListings([file("a", 1, 1061)], [file("a", 1, 1000)]).get("a")).toBe("newer");
    expect(compareListings([file("a", 1, 9000)], [file("a", 1, 0)]).size).toBe(0);
  });
});

describe("synchronized browsing", () => {
  test("entering folders on one side enters the same ones on the other", () => {
    expect(syncTarget(["home", "web"], ["home", "web", "app", "src"], ["C:", "work"])).toEqual(["C:", "work", "app", "src"]);
  });

  test("leaving folders leaves as many on the other side", () => {
    expect(syncTarget(["C:", "work", "app"], ["C:", "work"], ["home", "web", "app"])).toEqual(["home", "web"]);
  });

  test("a jump to a sibling goes up to the shared folder, then down", () => {
    expect(syncTarget(["srv", "a", "b"], ["srv", "c"], ["D:", "x", "a", "b"])).toEqual(["D:", "x", "c"]);
  });

  test("no target when the other side has no folder that high", () => {
    expect(syncTarget(["C:", "a", "b"], ["D:"], ["b"])).toBeUndefined();
  });

  test("a Windows disk compares names without case", () => {
    expect(syncTarget(["C:", "Work"], ["c:", "work", "app"], ["srv"], true)).toEqual(["srv", "app"]);
    expect(syncTarget(["C:", "Work"], ["c:", "work", "app"], ["srv"], false)).toBeUndefined();
  });
});

describe("local paths", () => {
  test("Windows: drives, parents and typed paths", () => {
    expect(joinLocal("", "C:", true)).toBe("C:\\");
    expect(joinLocal("C:\\", "Users", true)).toBe("C:\\Users");
    expect(localParent("C:\\Users", true)).toBe("C:\\");
    expect(localParent("C:\\", true)).toBe("");
    expect(resolveLocal("C:\\Users\\me", "..\\you", true)).toBe("C:\\Users\\you");
    expect(resolveLocal("C:\\Users\\me", "d:/data", true)).toBe("D:\\data");
    expect(resolveLocal("D:\\x", "~\\Desktop", true, "C:\\Users\\me")).toBe("C:\\Users\\me\\Desktop");
  });

  test("Windows: a name typed over the drives is no path, never one relative to the working folder", () => {
    expect(resolveLocal("", "srv", true)).toBeUndefined();
    expect(resolveLocal("C:\\", "..\\..\\x", true)).toBeUndefined();
    expect(resolveLocal("", "c:", true)).toBe("C:\\");
  });

  test("POSIX: the root is its own parent", () => {
    expect(localParent("/home", false)).toBe("/");
    expect(localParent("/", false)).toBe("/");
    expect(resolveLocal("/home/me", "./src/../docs", false)).toBe("/home/me/docs");
    expect(resolveLocal("/home/me", "/etc", false)).toBe("/etc");
  });

  test("the drives are the letters whose root exists", () => {
    expect(listDrives(path => path === "C:\\" || path === "E:\\").map(entry => entry.name)).toEqual(["C:", "E:"]);
  });
});

const dir = mkdtempSync(join(tmpdir(), "termio-local-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the local listing", () => {
  test("lists files with their size and time, and folders", () => {
    const before = Math.floor(Date.now() / 1000);
    writeFileSync(join(dir, "notes.txt"), "hello");
    const after = Math.ceil(Date.now() / 1000);
    mkdirSync(join(dir, "sub"));
    const entries = listLocal(dir);
    const notes = entries.find(entry => entry.name === "notes.txt")!;
    expect({ ...notes, modified: 0 }).toEqual({ name: "notes.txt", directory: false, size: 5, modified: 0 });
    // Seconds, as written: the file system may round its time by a second or two.
    expect(notes.modified).toBeGreaterThanOrEqual(before - 2);
    expect(notes.modified).toBeLessThanOrEqual(after + 2);
    expect(entries.find(entry => entry.name === "sub")?.directory).toBe(true);
  });
});

describe("the local pane's start folder", () => {
  test("is the host's local folder when this machine has it, else the usual default", () => {
    const opened = (localFolder: string, id: number) => {
      ui.hosts.push({ id: `start-${id}`, kind: "host", updated: 0, data: { name: "h", address: "h", localFolder } });
      return localState({ id, host: `start-${id}`, state: "ready", path: "/", entries: [], loading: false, transfers: [] }).path;
    };
    const usual = localState({ id: 6999, host: "none", state: "ready", path: "/", entries: [], loading: false, transfers: [] }).path;
    expect(opened(` ${join(dir, "sub")} `, 6001)).toBe(join(dir, "sub"));
    expect(opened(join(dir, "missing"), 6002)).toBe(usual);
  });
});

describe("synchronized moves the other side cannot follow", () => {
  let nextId = 7000;
  const browser = (): FilesInfo => {
    const files: FilesInfo = { id: nextId++, host: "none", state: "ready", path: "/srv", entries: [folder("other")], loading: false, transfers: [] };
    Object.assign(localState(files), { open: true, sync: true, path: dir, entries: listLocal(dir) });
    return files;
  };

  test("a local folder the remote side lacks moves neither side, until opened without syncing", async () => {
    const files = browser();
    await navigateLocal(files, join(dir, "sub"));
    expect(syncBlock.current?.missing).toBe("/srv/sub");
    expect(localState(files).path).toBe(dir);
    expect(files.path).toBe("/srv");
    moveAlone();
    await Promise.resolve();
    expect(localState(files).sync).toBe(false);
    expect(localState(files).path).toBe(join(dir, "sub"));
    expect(files.path).toBe("/srv");
  });

  test("a remote folder the local side lacks moves neither side", async () => {
    const files = browser();
    await navigateRemote(files, "/srv/other");
    expect(syncBlock.current?.missing).toBe(join(dir, "other"));
    expect(files.path).toBe("/srv");
    expect(localState(files).path).toBe(dir);
    syncBlock.current = undefined;
  });

  test.skipIf(!WINDOWS_PATHS)("a drive change never maps to a remote folder, nor a remote move to a drive-less local path", async () => {
    const files = browser();
    const drive = `${dir.slice(0, 2)}\\`;
    Object.assign(localState(files), { path: "", entries: listDrives() });
    await navigateLocal(files, drive);
    expect(syncBlock.current).toMatchObject({ side: "local", missing: "" });
    expect([files.path, localState(files).path]).toEqual(["/srv", ""]);

    Object.assign(localState(files), { path: drive, entries: listLocal(drive) });
    await navigateRemote(files, "/");
    expect(syncBlock.current).toMatchObject({ side: "remote", missing: "" });
    expect([files.path, localState(files).path]).toEqual(["/srv", drive]);

    Object.assign(localState(files), { path: "", entries: listDrives() });
    await navigateRemote(files, "/srv/other");
    expect(syncBlock.current).toMatchObject({ side: "remote", missing: "" });
    expect([files.path, localState(files).path]).toEqual(["/srv", ""]);
    syncBlock.current = undefined;
  });

  test("a new folder opened after making it is a synchronized move too", async () => {
    const files = browser();
    await makeFolderAndOpen(files, "fresh", async (target, name) => { target.entries = [...target.entries, folder(name)]; });
    expect(syncBlock.current).toMatchObject({ side: "remote", path: "/srv/fresh", missing: join(dir, "fresh") });
    expect([files.path, localState(files).path]).toEqual(["/srv", dir]);
    syncBlock.current = undefined;
  });

  test("hiding the local pane turns synchronized browsing off", () => {
    const files = browser();
    toggleLocalPane(files);
    expect(localState(files).sync).toBe(false);
    toggleLocalPane(files);
    expect(localState(files).open).toBe(true);
    expect(localState(files).sync).toBe(false);
  });
});
