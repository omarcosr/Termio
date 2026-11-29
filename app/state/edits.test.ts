import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { dispatchCoreEvent } from "../core/events";

type Request = { op: string } & Record<string, unknown>;
const calls: Request[] = [];
/** The temporary folders the downloads to edit were made in. */
const folders = new Set<string>();
let nextWatch = 1;
const fake = {
  call(request: Request) {
    calls.push(request);
    if (request.op === "sftp.download") folders.add(dirname(String(request.local)));
    return request.op === "edit.watch" ? { watch: nextWatch++ } : {};
  },
  callAsync: async () => ({}),
};
/** The files handed to the editor: recorded, nothing is started. */
const launched: string[] = [];
const spawn = (_command: string, args: string[]) => {
  launched.push(args.at(-1)!);
  return { on: () => {}, unref: () => {} };
};

// The real modules come back after this file, for the test files that run later in this process.
const realPlugin = { ...(await import("../core/plugin")) };
const realChildProcess = { ...(await import("node:child_process")) };
mock.module("../core/plugin", () => ({ ...realPlugin, core: () => fake }));
mock.module("node:child_process", () => ({ ...realChildProcess, spawn }));

const { answerEdit, browse, closeTab, editPrompts, editRemote, listen, renameEntry, ui } = await import("./store");

const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const sent = (op: string) => calls.filter(call => call.op === op);
const reply = (request: unknown, ok: boolean, rest: Record<string, unknown> = {}) => dispatchCoreEvent({ type: "sftp.result", request, ok, ...rest });
const changed = (watch: number) => dispatchCoreEvent({ type: "edit.changed", watch });

/** Ids no other test file uses for its browsers. */
let nextTab = 8100;
const opened: number[] = [];
function openTab() {
  const id = nextTab++;
  ui.tabs.push({ id, kind: "files", panes: [], direction: "row", focus: 0, files: { id, host: "h", state: "ready", path: "/srv", entries: [], loading: false, transfers: [] } });
  opened.push(id);
  return { tab: id, files: ui.tabs.find(tab => tab.id === id)!.files! };
}

/** Opens `/srv/a.txt` in the editor and finishes its download; answers the watch id. */
async function edited(files: ReturnType<typeof openTab>["files"]): Promise<number> {
  const editing = editRemote(files, { name: "a.txt", directory: false, size: 3, modified: 0 });
  reply(sent("sftp.download").at(-1)!.request, true, { value: { bytes: 3 } });
  await editing;
  return sent("edit.watch").at(-1) ? nextWatch - 1 : 0;
}

let unlisten = () => {};
let editor = "";
beforeEach(() => {
  calls.length = 0;
  launched.length = 0;
  editPrompts.length = 0;
  unlisten = listen();
  editor = ui.transferSettings.editor;
  ui.transferSettings.editor = "editor";
});

afterEach(() => {
  for (const id of opened.splice(0)) closeTab(id);
  unlisten();
  ui.transferSettings.editor = editor;
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  folders.clear();
});

afterAll(() => {
  mock.module("../core/plugin", () => realPlugin);
  mock.module("node:child_process", () => realChildProcess);
});

describe("files opened in the editor", () => {
  test("each save asks once while the question is open; Ignore asks again, Stop watching does not", async () => {
    const { files } = openTab();
    const watch = await edited(files);
    expect(watch).toBeGreaterThan(0);
    changed(watch);
    changed(watch);
    expect(editPrompts.map(item => item.watch)).toEqual([watch]);

    answerEdit(editPrompts[0]!, "ignore");
    expect(editPrompts).toEqual([]);
    expect(sent("sftp.upload")).toEqual([]);
    changed(watch);
    expect(editPrompts.length).toBe(1);

    answerEdit(editPrompts[0]!, "stop");
    expect(sent("edit.unwatch").map(call => call.watch)).toEqual([watch]);
    changed(watch);
    expect(editPrompts).toEqual([]);
  });

  test("Upload sends the copy over the original", async () => {
    const { files } = openTab();
    const watch = await edited(files);
    changed(watch);
    answerEdit(editPrompts[0]!, "upload");
    const [upload] = sent("sftp.upload");
    expect(upload).toMatchObject({ id: files.id, remote: "/srv/a.txt" });
    expect(String(upload!.local)).toEndWith("a.txt");
    expect(launched).toEqual([String(upload!.local)]);
  });

  test("closing the tab stops watching its files and drops their questions", async () => {
    const { tab, files } = openTab();
    const watch = await edited(files);
    changed(watch);
    closeTab(tab);
    expect(sent("edit.unwatch").map(call => call.watch)).toEqual([watch]);
    expect(editPrompts).toEqual([]);
    changed(watch);
    expect(editPrompts).toEqual([]);
  });

  test("a tab closed during the download neither watches nor opens the copy", async () => {
    const { tab, files } = openTab();
    const editing = editRemote(files, { name: "a.txt", directory: false, size: 3, modified: 0 });
    const download = sent("sftp.download").at(-1)!;
    closeTab(tab);
    reply(download.request, true, { value: { bytes: 3 } });
    await editing;
    expect(sent("edit.watch")).toEqual([]);
    expect(launched).toEqual([]);
  });

  test("a second Upload waits for the first to end instead of writing the file alongside it", async () => {
    const { files } = openTab();
    const watch = await edited(files);
    changed(watch);
    answerEdit(editPrompts[0]!, "upload");
    const first = sent("sftp.upload")[0]!;

    changed(watch);
    answerEdit(editPrompts[0]!, "upload");
    expect(sent("sftp.cancel")).toEqual([]);
    expect(sent("sftp.upload").length).toBe(1);

    reply(first.request, true, { value: { bytes: 3 } });
    await settle();
    const uploads = sent("sftp.upload");
    expect(uploads.length).toBe(2);
    expect(uploads[1]).toMatchObject({ remote: "/srv/a.txt", local: first.local });
  });

  test("an Upload waiting in one browser does not hold back another browser's copy of the same path", async () => {
    const one = openTab();
    const two = openTab();
    const first = await edited(one.files);
    const second = await edited(two.files);
    changed(first);
    answerEdit(editPrompts[0]!, "upload");
    changed(first);
    answerEdit(editPrompts[0]!, "upload");
    expect(sent("sftp.upload").map(call => call.id)).toEqual([one.files.id]);

    changed(second);
    answerEdit(editPrompts[0]!, "upload");
    expect(sent("sftp.upload").map(call => call.id)).toEqual([one.files.id, two.files.id]);
  });
});

describe("feedback while the server answers", () => {
  test("the folder being opened and the requests in flight show until the server replies", async () => {
    const { files } = openTab();
    const opening = browse(files, "/srv/slow");
    expect(files.target).toBe("/srv/slow");
    expect(files.pending).toBe(1);
    reply(sent("sftp.list").at(-1)!.request, true, { value: [] });
    await opening;
    expect([files.path, files.target, files.pending]).toEqual(["/srv/slow", undefined, 0]);

    const renaming = renameEntry(files, { name: "a", directory: false, size: 0, modified: 0 }, "b");
    expect(files.pending).toBe(1);
    reply(sent("sftp.rename").at(-1)!.request, false, { error: "denied" });
    await renaming;
    expect(files.pending).toBe(0);
  });

  test("a transfer shows its progress in its panel, not as a request in flight", async () => {
    const { files } = openTab();
    await edited(files);
    expect(sent("sftp.download").length).toBe(1);
    expect(files.pending ?? 0).toBe(0);
  });
});
