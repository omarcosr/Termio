import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentChip, answerConflict, closeTab, downloadEntries, dropOnNewTab, dropOnPane, dropOnTab, editorLaunch, fileUri, freeName, freePath, joinPath, localName, movableEntries, parseQuickConnect, planUpload, queueFor, restoreTransfers, resumeOffset, retryTransfer, saveDownload, saveQueues, shortTitle, startDrag, takeKept, ui, unfinishedTransfers, type FilesInfo, type Transfer } from "./store";
import { size, transferRate } from "../views/Files";
import { listen } from "./store";
import { dispatchCoreEvent } from "../core/events";

describe("quick connect", () => {
  test("reads user, host and port", () => {
    expect(parseQuickConnect("deploy@10.0.0.5:2222")).toEqual({ user: "deploy", address: "10.0.0.5", port: 2222 });
    expect(parseQuickConnect("host.example.com")).toEqual({ user: "", address: "host.example.com", port: 22 });
    expect(parseQuickConnect("root@[2001:db8::1]:22")).toEqual({ user: "root", address: "2001:db8::1", port: 22 });
  });

  test("refuses text that is not an address", () => {
    expect(parseQuickConnect("two words")).toBeUndefined();
    expect(parseQuickConnect("")).toBeUndefined();
  });
});

describe("uploading over an existing file", () => {
  const older = { size: 100, modified: 1000 };
  const same = { size: 100, modified: 2000 };
  const bigger = { size: 250, modified: 2000 };
  test("each action overwrites, resumes, renames or skips", () => {
    expect(planUpload("overwrite", same, same)).toEqual({ offset: 0 });
    expect(planUpload("newer", same, older)).toEqual({ offset: 0 });
    expect(planUpload("newer", older, same)).toBeUndefined();
    expect(planUpload("size", same, older)).toBeUndefined();
    expect(planUpload("size", bigger, same)).toEqual({ offset: 0 });
    expect(planUpload("sizeOrNewer", same, older)).toEqual({ offset: 0 });
    expect(planUpload("sizeOrNewer", same, same)).toBeUndefined();
    expect(planUpload("resume", bigger, same)).toEqual({ offset: 100 });
    expect(planUpload("resume", same, same)).toBeUndefined();
    expect(planUpload("resume", same, bigger)).toEqual({ offset: 0 });
    expect(planUpload("rename", same, same)).toBe("rename");
    expect(planUpload("skip", bigger, same)).toBeUndefined();
  });

  test("a renamed upload takes the first free numbered name", () => {
    expect(freeName("main.go", new Set(["main.go"]))).toBe("main (1).go");
    expect(freeName("main.go", new Set(["main.go", "main (1).go"]))).toBe("main (2).go");
    expect(freeName("Makefile", new Set())).toBe("Makefile (1)");
    expect(freeName(".bashrc", new Set())).toBe(".bashrc (1)");
  });
});

describe("dragging terminals", () => {
  const layout = () => ui.tabs.map(tab => `${tab.id}:${tab.direction}:${tab.panes.join(",")}`);
  const reset = () => {
    ui.tabs = [
      { id: 101, kind: "terminal", panes: [10, 11], direction: "row", focus: 10 },
      { id: 102, kind: "terminal", panes: [20], direction: "row", focus: 20 },
    ];
    ui.active = 101;
  };

  test("a pane dropped on an edge goes beside that pane, and its old tab closes when empty", () => {
    reset();
    startDrag({ kind: "pane", session: 20 });
    dropOnPane(11, "left");
    expect(layout()).toEqual(["101:row:10,20,11"]);
    startDrag({ kind: "pane", session: 10 });
    dropOnNewTab();
    startDrag({ kind: "pane", session: 11 });
    dropOnPane(20, "bottom");
    expect(layout()).toEqual(["101:column:20,11", `${ui.tabs[1]!.id}:row:10`]);
  });

  test("the centre swaps two panes and tabs reorder on the bar", () => {
    reset();
    startDrag({ kind: "pane", session: 10 });
    dropOnPane(20, "center");
    expect(layout()).toEqual(["101:row:20,11", "102:row:10"]);
    startDrag({ kind: "tab", id: 102 });
    dropOnTab(101);
    expect(layout()).toEqual(["102:row:10", "101:row:20,11"]);
    startDrag({ kind: "tab", id: 102 });
    dropOnPane(11, "right");
    expect(layout()).toEqual(["101:row:20,11,10"]);
    expect(ui.active).toBe(101);
  });
});

describe("remote paths", () => {
  test("go into and out of folders", () => {
    expect(joinPath("/home/ops", "logs")).toBe("/home/ops/logs");
    expect(joinPath("/home/ops/", "logs")).toBe("/home/ops/logs");
    expect(joinPath("/home/ops", "..")).toBe("/home");
    expect(joinPath("/home", "..")).toBe("/");
    expect(joinPath("/", "..")).toBe("/");
  });

  test("a drag never moves a folder into itself or below it, nor rows into the folder they are in", () => {
    const entry = (name: string, directory = true) => ({ name, directory, size: 0, modified: 0 });
    const names = (target: string) => movableEntries("/srv", [entry("site"), entry("logs"), entry("a.txt", false)], target).map(item => item.name);
    expect(names("/srv/site")).toEqual(["logs", "a.txt"]);
    expect(names("/srv/site/assets")).toEqual(["logs", "a.txt"]);
    expect(names("/srv/sites")).toEqual(["site", "logs", "a.txt"]);
    expect(names("/srv")).toEqual([]);
    expect(names("/")).toEqual(["site", "logs", "a.txt"]);
  });
});

describe("the transfer queue", () => {
  test("a resumed upload's speed counts only the bytes this run sent", () => {
    const args = { remote: "/srv/big.iso", local: "big.iso", offset: 900_000 };
    expect(transferRate({ done: 1_000_000, started: 10_000, finished: 12_000, args }, 0)).toBe(50_000);
    expect(transferRate({ done: 0, started: 5_000, args: { remote: "/a", local: "a" } }, 5_000)).toBe(0);
  });
});

describe("downloading over local files, resuming and the kept queue", () => {
  // A browser that is not on a tab: its queue lists transfers but starts none.
  const browser = (): FilesInfo => ({ id: 9000, host: "web", state: "ready", path: "/srv", entries: [], loading: false, transfers: [] });
  const remoteFile = (name: string, size: number) => ({ name, directory: false, size, modified: 2_000_000_000 });
  /** Lets the downloads go on as far as they can without an answer. */
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));

  test("a file already there is asked about, and the answer kept for the queue answers the rest", async () => {
    const folder = mkdtempSync(join(tmpdir(), "termio-dl-"));
    writeFileSync(join(folder, "a.bin"), "abc");
    writeFileSync(join(folder, "b.bin"), "abcdef");
    const files = browser();
    const done = downloadEntries(files, [remoteFile("a.bin", 10), remoteFile("b.bin", 10), remoteFile("c.bin", 10)], folder);
    await settle();
    expect(ui.uploadConflict).toMatchObject({ direction: "down", local: join(folder, "a.bin"), remote: "/srv/a.bin", source: { size: 10 }, target: { size: 3 } });
    answerConflict({ action: "resume", rename: "", always: true, queueOnly: true });
    await settle();
    const askedAgain = ui.uploadConflict !== undefined;
    answerConflict(undefined);
    await done;
    expect(askedAgain).toBe(false);
    expect(files.transfers.map(entry => [entry.name, entry.args.local, entry.args.offset ?? 0])).toEqual([
      ["c.bin", join(folder, "c.bin"), 0],
      ["b.bin", join(folder, "b.bin"), 6],
      ["a.bin", join(folder, "a.bin"), 3],
    ]);
    expect(ui.transferSettings.downloadConflict).toBeUndefined();
    rmSync(folder, { recursive: true, force: true });
  });

  test("a renamed download takes a free name, and Always use this action is saved for later downloads only", async () => {
    const folder = mkdtempSync(join(tmpdir(), "termio-dl-"));
    writeFileSync(join(folder, "report.txt"), "old");
    const files = browser();
    const first = downloadEntries(files, [remoteFile("report.txt", 10)], folder);
    await settle();
    expect(ui.uploadConflict?.rename).toBe("report (2).txt");
    answerConflict({ action: "rename", rename: "report (2).txt", always: true, queueOnly: false });
    await first;
    expect(files.transfers[0]!.args).toEqual({ remote: "/srv/report.txt", local: join(folder, "report (2).txt"), offset: 0 });
    expect(ui.transferSettings.downloadConflict).toBe("rename");
    expect(ui.transferSettings.uploadConflict).toBeUndefined();
    const second = downloadEntries(files, [remoteFile("report.txt", 10)], folder);
    await settle();
    const asked = ui.uploadConflict !== undefined;
    answerConflict(undefined);
    await second;
    expect(asked).toBe(false);
    expect(files.transfers).toHaveLength(2);
    ui.transferSettings = { download: "ask", folder: "", editor: "" };
    rmSync(folder, { recursive: true, force: true });
  });

  test("a retried download goes on after the bytes its file already has", () => {
    const folder = mkdtempSync(join(tmpdir(), "termio-dl-"));
    const local = join(folder, "big.iso");
    writeFileSync(local, "12345");
    const entry: Transfer = { id: 1, name: "big.iso", direction: "down", total: 10, done: 7, state: "error", message: "link dropped", args: { remote: "/srv/big.iso", local } };
    const files = browser();
    files.transfers.push(entry);
    retryTransfer(files, entry);
    expect(entry).toMatchObject({ state: "queued", done: 5, message: undefined, args: { offset: 5 } });
    rmSync(folder, { recursive: true, force: true });
  });

  test("only a download that wrote some of its file resumes, and never past the remote size", () => {
    const down = (done: number, offset?: number): Transfer => ({ id: 1, name: "f", direction: "down", total: 10, done, state: "error", args: { remote: "/f", local: "f", offset } });
    expect(resumeOffset(down(0), 4)).toBeUndefined();
    expect(resumeOffset(down(3), 4)).toBe(4);
    expect(resumeOffset(down(3, 3), 8)).toBe(3);
    expect(resumeOffset(down(9, 3), 8)).toBe(8);
    expect(resumeOffset(down(3), 12)).toBe(0);
    expect(resumeOffset(down(3), undefined)).toBe(0);
    expect(resumeOffset({ ...down(3), direction: "up", args: { remote: "/f", local: "f", offset: 2 } }, 9)).toBe(2);
  });

  test("unfinished transfers come back after a restart, held, and a download cut after it wrote resumes", () => {
    const args = (name: string) => ({ remote: `/srv/${name}`, local: join("/dl", name) });
    const transfers: Transfer[] = [
      { id: 1, name: "new.txt", direction: "up", done: 0, state: "queued", args: args("new.txt") },
      { id: 2, name: "big.iso", direction: "down", total: 10, done: 4, state: "running", request: 7, started: 1, args: args("big.iso") },
      // Saved as it started, before the core emptied the old local file it replaces.
      { id: 3, name: "fresh.iso", direction: "down", total: 10, done: 0, state: "running", request: 8, started: 1, args: args("fresh.iso") },
      { id: 4, name: "denied.log", direction: "down", total: 5, done: 3, state: "error", message: "permission denied", args: args("denied.log") },
      { id: 5, name: "done.txt", direction: "down", done: 5, state: "done", args: args("done.txt") },
      { id: 6, name: "stopped.txt", direction: "up", done: 0, state: "cancelled", args: args("stopped.txt") },
      { id: 7, name: "edit.conf", direction: "down", done: 0, state: "queued", args: args("edit.conf"), edit: args("edit.conf") },
    ];
    // As read back from the core's file.
    const saved = JSON.parse(JSON.stringify(unfinishedTransfers(transfers)));
    const sizes: Record<string, number> = { [join("/dl", "big.iso")]: 6, [join("/dl", "fresh.iso")]: 9, [join("/dl", "denied.log")]: 3 };
    const files = browser();
    restoreTransfers(files, saved, path => sizes[path]);
    expect(files.paused).toBeUndefined();
    expect(files.transfers.map(entry => [entry.name, entry.state, entry.held, entry.message, entry.args.offset])).toEqual([
      ["new.txt", "queued", true, undefined, undefined],
      ["big.iso", "queued", true, undefined, 6],
      ["fresh.iso", "queued", true, undefined, undefined],
      ["denied.log", "error", undefined, "permission denied", undefined],
    ]);
    // A failed download keeps what it wrote: its retry resumes after a restart as well.
    expect(resumeOffset(files.transfers[3]!, 3)).toBe(3);
  });

  test("closing one of two browsers on a host keeps its queue as it was, for the host's next browser", () => {
    const saved = ui.tabs;
    const transfer = (id: number, name: string, state: Transfer["state"], done = 0): Transfer => ({ id, name, direction: "down", total: 10, done, state, args: { remote: `/srv/${name}`, local: join("/dl", name) } });
    const closing: FilesInfo = { ...browser(), id: 9101, host: "db", transfers: [transfer(1, "a.bin", "running", 4), transfer(2, "b.bin", "queued")] };
    const staying: FilesInfo = { ...browser(), id: 9102, host: "db", transfers: [transfer(3, "c.bin", "queued")] };
    ui.tabs = [
      { id: 9201, kind: "files", panes: [], direction: "row", focus: 0, files: closing },
      { id: 9202, kind: "files", panes: [], direction: "row", focus: 0, files: staying },
    ];
    closeTab(9201);
    // The running one's own end arrives later (the core cancels it): what was kept does not change.
    closing.transfers[0]!.state = "cancelled";
    expect(queueFor("db").map(item => [item.name, item.state, item.done])).toEqual([["c.bin", "queued", 0], ["a.bin", "running", 4], ["b.bin", "queued", 0]]);
    let loaded = false;
    const kept = takeKept("db", () => { loaded = true; return []; });
    expect(loaded).toBe(false);
    expect(kept.map(item => item.name)).toEqual(["a.bin", "b.bin"]);
    expect(takeKept("db", () => { loaded = true; return []; })).toEqual([]);
    expect(loaded).toBe(false);
    ui.tabs = saved;
  });

  test("a typed name already taken, or two remote names that become one on disk, never overwrite", async () => {
    const folder = mkdtempSync(join(tmpdir(), "termio-dl-"));
    writeFileSync(join(folder, "report.txt"), "old");
    writeFileSync(join(folder, "taken.txt"), "keep me");
    const files = browser();
    const done = downloadEntries(files, [remoteFile("report.txt", 10), remoteFile("a:b.txt", 10), remoteFile("a?b.txt", 10)], folder);
    await settle();
    answerConflict({ action: "rename", rename: "taken.txt", always: false, queueOnly: false });
    await settle();
    const askedAgain = ui.uploadConflict !== undefined;
    answerConflict(undefined);
    await done;
    expect(askedAgain).toBe(false);
    expect(files.transfers.map(entry => entry.args.local)).toEqual([join(folder, "a_b (2).txt"), join(folder, "a_b.txt"), join(folder, "taken (2).txt")]);
    rmSync(folder, { recursive: true, force: true });
  });

  test("a second Download of a file still queued goes to a free name, not over the first", async () => {
    const folder = mkdtempSync(join(tmpdir(), "termio-dl-"));
    const files = browser();
    await downloadEntries(files, [remoteFile("site.tar", 10)], folder);
    await downloadEntries(files, [remoteFile("site.tar", 10)], folder);
    expect(files.transfers.map(entry => [entry.args.local, entry.args.offset ?? 0])).toEqual([[join(folder, "site (2).tar"), 0], [join(folder, "site.tar"), 0]]);
    rmSync(folder, { recursive: true, force: true });
  });

  test("closing a browser stops a folder download walking into it, closes its question and ends its waits", async () => {
    const tabs = ui.tabs;
    const settings = ui.transferSettings;
    const folder = mkdtempSync(join(tmpdir(), "termio-dl-"));
    writeFileSync(join(folder, "b.bin"), "old");
    // Connecting: on its tab, but nothing runs yet.
    const files: FilesInfo = { ...browser(), id: 9301, host: "walk", state: "connecting" };
    ui.tabs = [{ id: 9401, kind: "files", panes: [], direction: "row", focus: 0, files }];
    ui.transferSettings = { download: "folder", folder, editor: "" };
    const saved = saveDownload(files, remoteFile("a.bin", 10));
    const walk = downloadEntries(files, [remoteFile("b.bin", 10), remoteFile("c.bin", 10)], folder);
    await settle();
    expect(ui.uploadConflict?.browser).toBe(9301);
    closeTab(9401);
    await settle();
    expect(ui.uploadConflict).toBeUndefined();
    await walk;
    await saved;
    // A walk still going (its folder listing came back late) queues nothing more.
    await downloadEntries(files, [remoteFile("d.bin", 10)], folder);
    expect(files.transfers.map(entry => entry.name)).toEqual(["a.bin"]);
    ui.tabs = tabs;
    ui.transferSettings = settings;
    rmSync(folder, { recursive: true, force: true });
  });

  test("a second conflict waits its turn instead of stopping the first folder's transfers", async () => {
    const first = mkdtempSync(join(tmpdir(), "termio-dl-"));
    const second = mkdtempSync(join(tmpdir(), "termio-dl-"));
    for (const name of ["one.bin", "two.bin"]) writeFileSync(join(first, name), "old");
    writeFileSync(join(second, "other.bin"), "old");
    const files = browser();
    const overwrite = { action: "overwrite" as const, rename: "", always: false, queueOnly: false };
    const a = downloadEntries(files, [remoteFile("one.bin", 10), remoteFile("two.bin", 10)], first);
    await settle();
    const b = downloadEntries(files, [remoteFile("other.bin", 10)], second);
    await settle();
    const shown: (string | undefined)[] = [ui.uploadConflict?.local];
    for (let turn = 0; turn < 3; turn++) {
      answerConflict(overwrite);
      await settle();
      shown.push(ui.uploadConflict?.local);
    }
    await Promise.all([a, b]);
    expect(shown).toEqual([join(first, "one.bin"), join(second, "other.bin"), join(first, "two.bin"), undefined]);
    expect(files.transfers.map(entry => entry.args.local).sort()).toEqual([join(first, "one.bin"), join(first, "two.bin"), join(second, "other.bin")].sort());
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  });

  test("Always use this action answers the questions of that direction already waiting their turn", async () => {
    const settings = ui.transferSettings;
    const first = mkdtempSync(join(tmpdir(), "termio-dl-"));
    const second = mkdtempSync(join(tmpdir(), "termio-dl-"));
    writeFileSync(join(first, "one.bin"), "old");
    writeFileSync(join(second, "other.bin"), "old");
    const files = browser();
    const a = downloadEntries(files, [remoteFile("one.bin", 10)], first);
    await settle();
    const b = downloadEntries(files, [remoteFile("other.bin", 10)], second);
    await settle();
    answerConflict({ action: "rename", rename: "one (2).bin", always: true, queueOnly: false });
    await settle();
    const stillAsked = ui.uploadConflict?.local;
    answerConflict(undefined);
    await Promise.all([a, b]);
    expect(stillAsked).toBeUndefined();
    expect(ui.transferSettings.downloadConflict).toBe("rename");
    expect(files.transfers.map(entry => entry.args.local).sort()).toEqual([join(first, "one (2).bin"), join(second, "other (2).bin")].sort());
    ui.transferSettings = settings;
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  });

  test("a closed browser's queued download keeps its path claimed until the host's next browser lists it", async () => {
    const tabs = ui.tabs;
    const folder = mkdtempSync(join(tmpdir(), "termio-dl-"));
    const closing: FilesInfo = { ...browser(), id: 9501, host: "parked", state: "connecting" };
    ui.tabs = [{ id: 9601, kind: "files", panes: [], direction: "row", focus: 0, files: closing }];
    await downloadEntries(closing, [remoteFile("big.iso", 10)], folder);
    closeTab(9601);
    const other = browser();
    await downloadEntries(other, [remoteFile("big.iso", 10)], folder);
    expect(other.transfers.map(entry => entry.args.local)).toEqual([join(folder, "big (2).iso")]);
    // Listed again in a new browser, it still holds the path: no third one is sent there either.
    const reopened = { ...browser(), id: 9502, host: "parked" };
    restoreTransfers(reopened, takeKept("parked", () => []));
    expect(reopened.transfers.map(entry => entry.args.local)).toEqual([join(folder, "big.iso")]);
    await downloadEntries(other, [remoteFile("big.iso", 10)], folder);
    expect(other.transfers.map(entry => entry.args.local)).toEqual([join(folder, "big (3).iso"), join(folder, "big (2).iso")]);
    ui.tabs = tabs;
    rmSync(folder, { recursive: true, force: true });
  });

  test("a queue save that fails leaves the form's error alone", () => {
    ui.error = "That address is already in the vault";
    saveQueues();
    expect(ui.error).toBe("That address is already in the vault");
    ui.error = undefined;
  });
});

describe("downloads and the editor", () => {
  test("a renamed download takes a free name the disk accepts", () => {
    const taken = new Set([join("/dl", "report.txt"), join("/dl", "report (2).txt"), join("/dl", "Makefile")]);
    expect(freePath("/dl", "report.txt", path => taken.has(path))).toBe(join("/dl", "report (3).txt"));
    expect(freePath("/dl", "Makefile", path => taken.has(path))).toBe(join("/dl", "Makefile (2)"));
    expect(freePath("/dl", "new.log", path => taken.has(path))).toBe(join("/dl", "new.log"));
    expect(localName('a:b*c?.txt')).toBe("a_b_c_.txt");
    expect(localName("trailing. ")).toBe("trailing");
    expect(localName("..")).toBe("download");
  });

  test("the editor runs with the file; empty falls back to the system's opener", () => {
    const none = () => false;
    expect(editorLaunch("", "C:\\t\\a.txt", "win32", none)).toEqual({ command: "explorer.exe", args: ["C:\\t\\a.txt"] });
    expect(editorLaunch("", "/t/a.txt", "linux", none)).toEqual({ command: "xdg-open", args: ["/t/a.txt"] });
    expect(editorLaunch("", "/t/a.txt", "android", none)).toBeUndefined();
    expect(editorLaunch('"C:\\Program Files\\Notepad++\\notepad++.exe" -multiInst', "a.txt", "win32", none)).toEqual({ command: "C:\\Program Files\\Notepad++\\notepad++.exe", args: ["-multiInst", "a.txt"] });
    expect(editorLaunch("C:\\Program Files\\Sublime\\subl.exe", "a.txt", "win32", path => path.endsWith("subl.exe"))).toEqual({ command: "C:\\Program Files\\Sublime\\subl.exe", args: ["a.txt"] });
    expect(editorLaunch("code --wait", "/t/a.txt", "linux", none)).toEqual({ command: "code", args: ["--wait", "/t/a.txt"] });
  });

  test("local paths become file URIs", () => {
    expect(fileUri("C:\\Users\\me\\a b#1.txt")).toBe("file:///C:/Users/me/a%20b%231.txt");
    expect(fileUri("/tmp/x.txt")).toBe("file:///tmp/x.txt");
  });
});

describe("labels", () => {
  test("tab titles drop a shell's full path", () => {
    expect(shortTitle("C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")).toBe("powershell");
    expect(shortTitle("/usr/bin/zsh")).toBe("zsh");
    expect(shortTitle("vim notes.md")).toBe("vim notes.md");
  });

  test("file sizes read at a glance", () => {
    expect(size(412)).toBe("412 B");
    expect(size(2310)).toBe("2.3 KB");
    expect(size(21_004_288)).toBe("20 MB");
    expect(size(5 * 1024 ** 4)).toBe("5.0 TB");
  });
});

describe("installing a font", () => {
  test("a finished install leaves the font picked meanwhile in place, and stays busy until the list catches up", () => {
    ui.fonts = [
      { name: "Consolas", family: "Consolas", weight: 400, installed: true, installable: false },
      { name: "Fira Mono Medium", family: "Fira Mono", weight: 500, installed: false, installable: true },
    ];
    ui.appearance = { ...ui.appearance, fontFamily: "Consolas", fontWeight: 400 };
    const off = listen();
    dispatchCoreEvent({ type: "font.install", name: "Fira Mono Medium", state: "done" });
    off();
    expect([ui.appearance.fontFamily, ui.appearance.fontWeight]).toEqual(["Consolas", 400]);
    expect(ui.fontInstall["Fira Mono Medium"]?.state).toBe("done");
  });

  test("a cancelled install is forgotten", () => {
    ui.fontInstall = { "Fira Code": { state: "downloading", received: 10, total: 100 } };
    const off = listen();
    dispatchCoreEvent({ type: "font.install", name: "Fira Code", state: "cancelled" });
    off();
    expect(ui.fontInstall["Fira Code"]).toBeUndefined();
  });
});

describe("the agent chip of a plain-SSH session", () => {
  test("after an install it asks for a reconnect once, then says why a reconnected session still runs over SSH", () => {
    const fellBack = (session: number, kind: "agent" | "agent.missing", detail: string) => {
      ui.sessions[session] = { session, title: "web", host: "h-agent", status: "connected", forwards: [] };
      dispatchCoreEvent({ type: "session.notice", session, kind, detail });
      dispatchCoreEvent({ type: "session.notice", session, kind: "transport", detail: "ssh" });
    };
    const off = listen();
    try {
      fellBack(911, "agent.missing", "termio-agent is not installed on this server; using plain SSH");
      expect(agentChip("h-agent", 911)).toBe("offer");
      dispatchCoreEvent({ type: "agent.install", host: "h-agent", state: "done", message: "Installed termio-agent 0.1.0" });
      expect(agentChip("h-agent", 911)).toBe("reconnect");
      fellBack(912, "agent", "the agent's UDP port 41234 is unreachable at 203.0.113.7; using plain SSH");
      expect(agentChip("h-agent", 912)).toBe("unavailable");
      expect(ui.sessions[912]!.agent?.reason).toContain("UDP port 41234");
      fellBack(913, "agent.missing", "the agent on this server is outdated; install the agent again. Using plain SSH");
      expect(agentChip("h-agent", 913)).toBe("offer");
    } finally {
      off();
      for (const session of [911, 912, 913]) delete ui.sessions[session];
      delete ui.agentInstall["h-agent"];
    }
  });
});
