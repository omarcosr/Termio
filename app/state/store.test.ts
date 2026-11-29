import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { dropOnNewTab, dropOnPane, dropOnTab, editorLaunch, fileUri, freeName, freePath, joinPath, localName, movableEntries, parseQuickConnect, planUpload, shortTitle, startDrag, ui } from "./store";
import { size, transferRate } from "../views/Files";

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

describe("downloads and the editor", () => {
  test("a download never overwrites a file and gets a name the disk accepts", () => {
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
