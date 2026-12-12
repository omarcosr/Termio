// How often the whole app renders for the events that come many times a second (pointer motion,
// latency and resource samples) and for switching tabs, and what hidden views leave in the tree.
// Runs the real core, as the app does: one local shell per terminal tab. Tarve starts one native
// app per process, so the terminal pane's tests that need the core (at the end) run here too.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window, createTestRenderer, darkTheme } from "@tarve/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { core, termioCore } from "../core/plugin";
import { dispatchCoreEvent, nextCoreEvent } from "../core/events";
import { setLanguage } from "../i18n";
import * as store from "../state/store";
import type { FilesInfo, HostData, RemoteEntry, VaultRecord } from "../state/store";
import { localState } from "../state/local";
import { color, font } from "../ui/tokens";
import { filesKey } from "./Files";
import { Root, handleBack } from "./Shell";
import { dropSelection, endPress, imeKey, mousePointer, pasteAsked, selectForTest, selections, touchPointer, typeText } from "./TerminalPane";

const { ui } = store;
const dir = mkdtempSync(join(tmpdir(), "termio-renders-"));
process.env.TERMIO_VAULT = join(dir, "vault.termio");

let renders = 0;
function App() {
  renders++;
  return (
    <Window title="Termio" width={1240} height={780} theme={darkTheme} style={{ background: color.canvas, fontFamily: font.ui, foreground: color.text }}>
      <Root />
    </Window>
  );
}

let renderer: Awaited<ReturnType<typeof createTestRenderer>>;
let stopListening: () => void;
let session: number;

/** Renders of the whole app while `action` runs and the app settles after it. */
async function rendersOf(action: () => unknown): Promise<number> {
  await renderer.waitForIdle();
  renders = 0;
  await action();
  await renderer.waitForIdle();
  return renders;
}

async function texts(pattern: RegExp): Promise<string[]> {
  return (await renderer.inspect()).nodes.flatMap(node => (node.text && pattern.test(node.text) ? [node.text] : []));
}

async function drawn(id: string): Promise<boolean> {
  return (await renderer.inspect()).nodes.some(node => node.id === id);
}

const listing = (count: number, prefix = "file"): RemoteEntry[] =>
  Array.from({ length: count }, (_, index) => ({ name: `${prefix}-${String(index).padStart(4, "0")}.log`, directory: false, size: index, modified: 1_700_000_000 }));

/** Runs `steps` with a files tab on screen listing `entries` in /var/log, its local pane open when `local` lists anything. */
async function onFilesTab(id: number, entries: RemoteEntry[], steps: (files: FilesInfo) => Promise<void>, local: RemoteEntry[] = []): Promise<void> {
  ui.tabs.push({ id, kind: "files", panes: [], direction: "row", focus: 0, files: { id, host: "h1", state: "ready", path: "/var/log", entries, loading: false, transfers: [] } });
  const files = ui.tabs.find(tab => tab.id === id)!.files!;
  if (local.length) Object.assign(localState(files), { open: true, path: "/home/me", entries: local });
  const focus = store.dialogs.focus;
  store.dialogs.focus = target => renderer.app.focus(target);
  try {
    store.activate(id);
    await renderer.waitForIdle();
    await steps(files);
  } finally {
    store.dialogs.focus = focus;
    localState(files).open = false;
    store.closeTab(id);
    store.activate(ui.tabs[0]!.id);
    await renderer.waitForIdle();
  }
}

/** The indexes of a list's rows on screen: those drawn inside its box. */
async function rowsInView(list: string, rowIds: string): Promise<number[]> {
  const nodes = (await renderer.inspect()).nodes;
  const box = nodes.find(node => node.id === list);
  if (!box) return [];
  return nodes
    .filter(node => node.id.startsWith(rowIds) && /^\d+$/.test(node.id.slice(rowIds.length)) && node.y + node.height > box.y && node.y < box.y + box.height)
    .map(node => Number(node.id.slice(rowIds.length)))
    .sort((a, b) => a - b);
}

/** Waits until list `id` is scrolled to `y`. */
function scrolledTo(id: string, y: number): Promise<unknown> {
  return renderer.waitFor(snapshot => snapshot.nodes.find(node => node.id === id)?.scroll === y || undefined, { timeout: 2000 });
}

beforeAll(async () => {
  setLanguage("en");
  renderer = await createTestRenderer(App, { plugins: [termioCore], renderer: "cpu", keyboardEvents: true, pointerEvents: true });
  store.setRenderer(() => renderer.app.update());
  stopListening = store.listen();
  ui.hosts = [{ id: "h1", data: { name: "Web", address: "web-01.example.com" } } as VaultRecord<HostData>];
  ui.phase = "ready";
  // Each tab shows once, so its terminal has its size before the tests switch between them.
  for (let index = 0; index < 2; index++) {
    store.openLocal();
    await renderer.waitFor(() => ui.sessions[ui.tabs[index]!.panes[0]!]?.size || undefined, { timeout: 4000 });
  }
  // The status bar shows latency and resources for a host's session: the first tab poses as one.
  session = ui.tabs[0]!.panes[0]!;
  ui.sessions[session]!.host = "h1";
  store.activate(ui.tabs[0]!.id);
  // Equal titles keep the tab strip as wide whichever tab is on screen.
  for (const tab of ui.tabs) ui.sessions[tab.panes[0]!]!.title = "shell";
  await renderer.waitForIdle();
}, 10_000);

afterAll(() => {
  stopListening();
  for (const tab of [...ui.tabs]) store.closeTab(tab.id);
  ui.hosts = [];
  ui.phase = "locked";
  renderer.close();
  rmSync(dir, { recursive: true, force: true });
});

test("moving the pointer over a terminal reaches the core without rendering the app", async () => {
  const client = core();
  const pointer = client.pointer;
  const moves: number[] = [];
  client.pointer = (target, input) => {
    if (input.phase === "move") moves.push(target);
    pointer(target, input);
  };
  try {
    const surface = renderer.getById(`terminal-${session}`);
    expect(await rendersOf(async () => {
      for (let index = 0; index < 5; index++) await surface.hover({ x: 40 + index * 10, y: 60 + index * 10 });
    })).toBe(0);
    expect(moves).toEqual([session, session, session, session, session]);
  } finally {
    client.pointer = pointer;
  }
});

test("switching between terminal tabs renders the app once", async () => {
  const [first, second] = ui.tabs.map(tab => tab.id);
  expect(await rendersOf(() => store.activate(second!))).toBe(1);
  expect(await rendersOf(() => store.activate(first!))).toBe(1);
});

test("latency samples change the status bar's text without rendering the app", async () => {
  dispatchCoreEvent({ type: "session.notice", session, kind: "latency", detail: "30" });
  await renderer.waitForIdle();
  expect(await rendersOf(() => {
    for (let ms = 31; ms <= 40; ms++) dispatchCoreEvent({ type: "session.notice", session, kind: "latency", detail: String(ms) });
  })).toBe(0);
  expect(await texts(/^\d+ ms$/)).toEqual(["40 ms"]);
});

test("resource samples with the same metrics change the bar's values without rendering the app", async () => {
  const sample = (usage: number, used: number) => dispatchCoreEvent({ type: "session.notice", session, kind: "stats", detail: JSON.stringify({ cpu: { usage }, memory: { used, total: 1000 } }) });
  sample(5, 100);
  await renderer.waitForIdle();
  expect(await texts(/^\d+%$/)).toEqual(["5%", "10%"]);
  expect(await rendersOf(() => { sample(12, 300); sample(19, 550); })).toBe(0);
  expect(await texts(/^\d+%$/)).toEqual(["19%", "55%"]);
});

test("a title the session already has renders nothing", async () => {
  expect(await rendersOf(() => dispatchCoreEvent({ type: "session.title", session, title: "shell" }))).toBe(0);
});

test("the vault's pages are not drawn while a tab covers them", async () => {
  expect(await drawn("host-search")).toBe(false);
  store.activate("home");
  await renderer.waitForIdle();
  expect(await drawn("host-search")).toBe(true);
  store.activate(ui.tabs[0]!.id);
  await renderer.waitForIdle();
});

test("a long folder draws only the rows in view and none while its tab is hidden; a row the arrows reach stays in view when the tab shows again", async () => {
  const entries: RemoteEntry[] = Array.from({ length: 1000 }, (_, index) => ({ name: `file-${String(index).padStart(4, "0")}.log`, directory: false, size: index, modified: 1_700_000_000 }));
  const files: FilesInfo = { id: 9700, host: "h1", state: "ready", path: "/var/log", entries, loading: false, transfers: [] };
  ui.tabs.push({ id: 9700, kind: "files", panes: [], direction: "row", focus: 0, files });
  const focus = store.dialogs.focus;
  store.dialogs.focus = id => renderer.app.focus(id);
  try {
    await renderer.waitForIdle();
    expect(await texts(/^file-\d{4}\.log$/)).toEqual([]);
    store.activate(9700);
    await renderer.waitForIdle();
    const rows = await texts(/^file-\d{4}\.log$/);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
    const shown = ui.tabs.find(tab => tab.id === 9700)!.files!;
    for (let press = 0; press < 40; press++) filesKey({ key: "ArrowDown", id: `files-entry-${shown.id}-0`, ctrlKey: false, metaKey: false, shiftKey: false });
    // The row reached is on screen, and still is once the tab was hidden and shown again.
    const inView = async () => {
      const nodes = (await renderer.inspect()).nodes;
      const list = nodes.find(node => node.id === `files-rows-${shown.id}`);
      const row = nodes.find(node => node.id === `files-entry-${shown.id}-39`);
      return list && row && row.y >= list.y && row.y + row.height <= list.y + list.height + 1;
    };
    await renderer.waitFor(inView, { timeout: 2000 });
    store.activate(ui.tabs[0]!.id);
    await renderer.waitForIdle();
    expect(await drawn(`files-rows-${shown.id}`)).toBe(false);
    store.activate(9700);
    await renderer.waitFor(inView, { timeout: 2000 });
  } finally {
    store.dialogs.focus = focus;
    store.closeTab(9700);
    store.activate(ui.tabs[0]!.id);
    await renderer.waitForIdle();
  }
});

test("a list scrolled down shows its rows once it was shortened and is long again", async () => {
  await onFilesTab(9701, listing(1000), async files => {
    const list = `files-rows-${files.id}`;
    renderer.app.scrollTo(list, { y: 3000 });
    await scrolledTo(list, 3000);
    // A filter down to one match, then cleared.
    expect(filesKey({ key: "f", id: `files-entry-${files.id}-81`, ctrlKey: true, metaKey: false, shiftKey: false })).toBe(true);
    await renderer.waitForIdle();
    await renderer.getById(`files-filter-${files.id}`).fill("file-0999");
    await renderer.waitForIdle();
    await renderer.getById(`files-filter-${files.id}`).fill("");
    await scrolledTo(list, 0);
    await renderer.waitForIdle();
    expect((await rowsInView(list, `files-entry-${files.id}-`))[0]).toBe(0);
  });
  await onFilesTab(9702, listing(1), async files => {
    const list = `local-rows-${files.id}`;
    const state = localState(files);
    renderer.app.scrollTo(list, { y: 3000 });
    await scrolledTo(list, 3000);
    // Listed again in the same folder with two files left, then with all of them.
    state.entries = listing(2);
    store.refresh();
    await renderer.waitForIdle();
    state.entries = listing(300);
    store.refresh();
    await scrolledTo(list, 0);
    await renderer.waitForIdle();
    expect((await rowsInView(list, `local-entry-${files.id}-`))[0]).toBe(0);
  }, listing(300));
});

test("a folder opens at its top, after an empty folder or straight after another long one", async () => {
  await onFilesTab(9703, listing(1000), async files => {
    const list = `files-rows-${files.id}`;
    const rows = `files-entry-${files.id}-`;
    renderer.app.scrollTo(list, { y: 3000 });
    await scrolledTo(list, 3000);
    Object.assign(files, { path: "/var/empty", entries: [] });
    await renderer.waitForIdle();
    Object.assign(files, { path: "/srv", entries: listing(1000, "srv") });
    await renderer.waitForIdle();
    expect(await rowsInView(list, rows)).toContain(0);
    renderer.app.scrollTo(list, { y: 3000 });
    await scrolledTo(list, 3000);
    Object.assign(files, { path: "/opt", entries: listing(1000, "opt") });
    await scrolledTo(list, 0);
    await renderer.waitForIdle();
    expect(await rowsInView(list, rows)).toContain(0);
  });
  await onFilesTab(9704, listing(1), async files => {
    const list = `local-rows-${files.id}`;
    const state = localState(files);
    renderer.app.scrollTo(list, { y: 3000 });
    await scrolledTo(list, 3000);
    Object.assign(state, { path: "/home/me/two", entries: listing(2) });
    store.refresh();
    await renderer.waitForIdle();
    Object.assign(state, { path: "/home/me", entries: listing(300) });
    store.refresh();
    await scrolledTo(list, 0);
    await renderer.waitForIdle();
    expect((await rowsInView(list, `local-entry-${files.id}-`))[0]).toBe(0);
  }, listing(300));
});

test("the list's keys still work once the focused row is scrolled out of view", async () => {
  await onFilesTab(9705, listing(1000), async files => {
    const list = `files-rows-${files.id}`;
    const row = (index: number) => `files-entry-${files.id}-${index}`;
    await renderer.getById(row(2)).click();
    await renderer.waitFor(snapshot => snapshot.focused === row(2) || undefined, { timeout: 2000 });
    for (let notch = 0; notch < 10; notch++) await renderer.getById(list).wheel({ deltaY: 300 });
    await renderer.waitForIdle();
    expect(await rowsInView(list, row(0).slice(0, -1))).not.toContain(2);
    const focused = (await renderer.inspect()).focused;
    expect(focused).toBe(row(2));
    // As main.tsx passes it: the key, and the node with the focus.
    expect(filesKey({ key: "ArrowDown", id: focused, ctrlKey: false, metaKey: false, shiftKey: false })).toBe(true);
    await renderer.waitFor(snapshot => snapshot.focused === row(3) || undefined, { timeout: 2000 });
    expect(await rowsInView(list, row(0).slice(0, -1))).toContain(3);
    expect((await renderer.inspect()).nodes.find(node => node.id === row(3))?.control?.selected).toBe(true);
  });
});

test("scrolling within the rows built renders nothing, and a long scroll renders less than once per scroll event", async () => {
  await onFilesTab(9706, listing(1000), async files => {
    const list = `files-rows-${files.id}`;
    const rows = `files-entry-${files.id}-`;
    const wheel = (deltaY: number) => rendersOf(async () => {
      for (let notch = 0; notch < 10; notch++) await renderer.getById(list).wheel({ deltaY });
    });
    expect(await wheel(15)).toBe(0);
    expect(await rowsInView(list, rows)).not.toEqual([]);
    expect(await wheel(100)).toBeLessThan(10);
    expect(await rowsInView(list, rows)).not.toEqual([]);
  });
});

// --- The terminal pane (TerminalPane.tsx) ---

const screen = (pane: number) => core().call<{ lines: string[] }>({ op: "session.text", id: pane }).lines;
// Inside bun's 5 s per test, so a condition that never holds fails as itself.
const until = (condition: () => boolean, timeout = 4000) => renderer.waitFor(() => condition() || undefined, { timeout });

/** A new tab on a shell that leaves pastes unbracketed (cmd.exe, sh), on screen at its prompt. */
async function openPlain(): Promise<number> {
  const shell = ui.appearance.shell;
  ui.appearance.shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
  try {
    store.openLocal();
  } finally {
    ui.appearance.shell = shell;
  }
  const pane = ui.tabs[ui.tabs.length - 1]!.panes[0]!;
  await until(() => Boolean(ui.sessions[pane]?.size) && screen(pane).some(line => /[>$#]\s*$/.test(line)));
  return pane;
}

let plain: number | undefined;
/** The plain shell the pane's tests share, its tab on screen. */
async function plainShell(): Promise<number> {
  plain ??= await openPlain();
  store.activate(ui.tabs.find(tab => tab.panes.includes(plain!))!.id);
  await renderer.waitForIdle();
  return plain;
}

let fills = 0;
/** Fills the pane's screen with output, its prompt on the last line. */
async function fill(pane: number): Promise<void> {
  const done = `filled-${++fills}`;
  core().text(pane, "echo fill\r".repeat(40) + `echo ${done}\r`);
  await until(() => {
    const lines = screen(pane);
    return lines.includes(done) && /[>$#]\s*$/.test(lines[lines.length - 1]!);
  });
}

const NONE = { shiftKey: false, altKey: false, ctrlKey: false, metaKey: false };
const selected = (pane: number) => core().call<{ selection: { text: string } | null }>({ op: "session.select", id: pane, action: "get" }).selection?.text;

/** The `session.paste` requests made while `action` runs. */
async function pastesDuring(action: () => Promise<void>): Promise<Record<string, unknown>[]> {
  const client = core();
  const call = client.call;
  const seen: Record<string, unknown>[] = [];
  client.call = (request => {
    if (request.op === "session.paste") seen.push(request);
    return call(request);
  }) as typeof call;
  try {
    await action();
  } finally {
    client.call = call;
  }
  return seen;
}

/** Pastes `text` as the clipboard route does and waits for the question, showing `line`. */
async function pasteHeld(pane: number, text: string, line: string): Promise<void> {
  const held = nextCoreEvent(event => event.type === "session.pasteHeld", 4000);
  expect(core().call<{ pasted: boolean }>({ op: "session.paste", id: pane, text }).pasted).toBe(false);
  await held;
  await renderer.getByText(line, { exact: true }).waitFor({ timeout: 4000 });
}

test("a paste with line breaks the shell would run waits for the user, and Paste sends it", async () => {
  const pane = await plainShell();
  await pasteHeld(pane, "echo first-pasted\necho second-pasted\n", "echo second-pasted");
  const requests = await pastesDuring(async () => {
    await renderer.getByText("Paste", { exact: true }).click();
    await until(() => ["first-pasted", "second-pasted"].every(output => screen(pane).includes(output)));
  });
  expect(requests).toEqual([{ op: "session.paste", id: pane, text: "echo first-pasted\necho second-pasted\n", confirmed: true }]);
  expect(await renderer.getByText("echo second-pasted", { exact: true }).count()).toBe(0);
}, 10_000);

test("Cancel drops a held paste", async () => {
  const pane = await plainShell();
  await pasteHeld(pane, "echo never\necho ran\n", "echo ran");
  const requests = await pastesDuring(async () => {
    await renderer.getByText("Cancel", { exact: true }).click();
    await renderer.waitFor(snapshot => !snapshot.nodes.some(node => node.text === "echo ran") || undefined, { timeout: 4000 });
  });
  expect(requests).toEqual([]);
}, 10_000);

test("the selection's handles follow the text when output scrolls it", async () => {
  const pane = await plainShell();
  selectForTest(pane, "all");
  const before = selections.get(pane);
  expect(before).toBeDefined();
  core().text(pane, "echo scrolling\r".repeat(30));
  // The text moved up (or left the screen with its selection): the handles may not stay behind.
  await until(() => {
    const now = selections.get(pane);
    return now === undefined || now.start.y < before!.start.y;
  });
  dropSelection();
}, 10_000);

test("a drag released outside the pane, or whose window loses the focus, selects no further", async () => {
  const pane = await plainShell();
  await fill(pane);
  const surface = renderer.getById(`terminal-${pane}`);
  selectForTest(pane, "all");
  const cell = selections.get(pane)!.cell;
  dropSelection();
  const rows = screen(pane).flatMap((text, row) => (text.trim() ? [row] : []));
  // What is selected once the press took hold, and after a move far away, which would reach
  // over the lines between were the pane still selecting. Each press is on a line of text of
  // its own: two on one cell are a double click.
  const pressEndMove = async (line: number, press: () => Promise<unknown> | void, end: () => void) => {
    await surface.hover({ x: ui.appearance.padding + cell.w * 1.5, y: ui.appearance.padding + (rows[line]! + 0.5) * cell.h });
    await press();
    const pressed = selected(pane);
    end();
    await surface.hover({ x: 300, y: 300 });
    const moved = selected(pane);
    core().call({ op: "session.select", id: pane, action: "clear" });
    selections.delete(pane);
    return { pressed, moved };
  };
  const mouse = () => mousePointer(pane, "down", { ...NONE, button: 0 });
  // A finger's long press selects the word under it.
  const finger = () => {
    touchPointer(pane, "down", { ...NONE, button: 0, x: 20, y: 60 });
    return until(() => selections.has(pane));
  };
  // Released over no pane (the extra keys, the bar), or never: the window lost the focus.
  const ends: [number, () => Promise<unknown> | void, () => void][] = [
    [0, mouse, () => mousePointer(undefined, "up", { ...NONE, button: 0 })],
    [1, mouse, endPress],
    [2, finger, () => touchPointer(undefined, "up", { ...NONE, button: 0, x: 20, y: 900 })],
    [3, finger, endPress],
  ];
  for (const [line, press, end] of ends) {
    const { pressed, moved } = await pressEndMove(line, press, end);
    expect(moved).toBe(pressed);
  }
}, 10_000);

test("a handle whose end of the selection left the screen is not drawn", async () => {
  const pane = await plainShell();
  const handles = async () => (await renderer.inspect()).nodes.flatMap(node => (node.control?.label?.startsWith("Selection ") ? [node.control.label] : []));
  const size = ui.sessions[pane]!.size;
  process.env.TERMIO_TOUCH = "1";
  try {
    // The extra keys take room from the pane, and a resize drops the selection: it is made after.
    store.refresh();
    await until(() => ui.sessions[pane]!.size !== size);
    await fill(pane);
    selectForTest(pane, "all");
    await renderer.waitForIdle();
    expect(await handles()).toEqual(["Selection start", "Selection end"]);
    core().text(pane, "echo moved\r");
    await until(() => selections.get(pane)!.start.y < 0);
    await renderer.waitForIdle();
    expect(await handles()).toEqual(["Selection end"]);
    // Back in the scrollback the end goes below the screen and the start comes back.
    core().pointer(pane, { ...NONE, phase: "wheel", x: 50, y: 50, deltaY: -300 });
    await until(() => selections.get(pane)!.start.y > 0);
    await renderer.waitForIdle();
    expect(await handles()).toEqual(["Selection start"]);
  } finally {
    delete process.env.TERMIO_TOUCH;
    dropSelection();
    store.refresh();
    await until(() => ui.sessions[pane]!.size === size);
  }
}, 10_000);

test("the keyboard's paste of lines asks as any paste does, where a lone line break is Enter", async () => {
  const pane = await plainShell();
  const held = nextCoreEvent(event => event.type === "session.pasteHeld", 4000);
  typeText(pane, "echo kb-one\necho kb-two\n");
  await held;
  await renderer.getByText("echo kb-two", { exact: true }).waitFor({ timeout: 4000 });
  await renderer.getByText("Cancel", { exact: true }).click();
  await renderer.waitFor(snapshot => !snapshot.nodes.some(node => node.text === "echo kb-two") || undefined, { timeout: 4000 });
  expect(await pastesDuring(async () => typeText(pane, "\n"))).toEqual([]);
}, 10_000);

test("the soft keyboard types nothing into the terminal while a paste waits for the user", async () => {
  const pane = await plainShell();
  /** What reaches the pty, as keys and as text, while `action` runs. */
  const typedDuring = (action: () => void) => {
    const client = core();
    const { key, text } = client;
    const sent: unknown[] = [];
    client.key = (id, input) => { sent.push(["key", id, input.key]); key(id, input); };
    client.text = (id, typed) => { sent.push(["text", id, typed]); text(id, typed); };
    try {
      action();
    } finally {
      client.key = key;
      client.text = text;
    }
    return sent;
  };
  const softKeyboard = () => {
    for (const key of ["Enter", "Backspace"]) imeKey(pane, { ...NONE, phase: "down", key });
    typeText(pane, "x");
  };
  await pasteHeld(pane, "echo kept-one\necho kept-two\n", "echo kept-two");
  expect(typedDuring(softKeyboard)).toEqual([]);
  await renderer.getByText("Cancel", { exact: true }).click();
  await renderer.waitFor(snapshot => !snapshot.nodes.some(node => node.text === "echo kept-two") || undefined, { timeout: 4000 });
  expect(typedDuring(softKeyboard)).toEqual([["key", pane, "Enter"], ["key", pane, "Enter"], ["key", pane, "Backspace"], ["key", pane, "Backspace"], ["text", pane, "x"]]);
  imeKey(pane, { ...NONE, phase: "down", key: "Backspace" });
}, 10_000);

test("Android Back drops a held paste and leaves the terminal on screen", async () => {
  const pane = await plainShell();
  await pasteHeld(pane, "echo back-one\necho back-two\n", "echo back-two");
  const active = store.ui.active;
  const requests = await pastesDuring(async () => {
    expect(handleBack()).toBe(true);
    await renderer.waitFor(snapshot => !snapshot.nodes.some(node => node.text === "echo back-two") || undefined, { timeout: 4000 });
  });
  expect(pasteAsked()).toBe(false);
  expect(store.ui.active).toBe(active);
  expect(requests).toEqual([]);
}, 10_000);

test("a held paste goes with its session, closed by the user or ended by its program", async () => {
  const closed = await openPlain();
  await pasteHeld(closed, "echo one\necho two\n", "echo two");
  store.closePane(closed);
  expect(pasteAsked()).toBe(false);
  await renderer.waitFor(snapshot => !snapshot.nodes.some(node => node.text === "echo two") || undefined, { timeout: 4000 });
  const ended = await openPlain();
  await pasteHeld(ended, "echo three\necho four\n", "echo four");
  core().text(ended, "exit\r");
  await renderer.waitFor(snapshot => !snapshot.nodes.some(node => node.text === "echo four") || undefined, { timeout: 4000 });
  expect(pasteAsked()).toBe(false);
  store.closePane(ended);
}, 10_000);

test("the security report opened from a terminal's bar keeps the keys while open and leaves Enter to the terminal once closed", async () => {
  store.activate(ui.tabs.find(tab => tab.panes.includes(session))!.id);
  const settings = ui.auditSettings;
  ui.auditSettings = { ...settings, enabled: true };
  ui.audits.h1 = {
    host: "h1", started: 0, finished: Date.now(), score: 85, counts: { critical: 1, high: 0, medium: 0, low: 0, info: 0 },
    facts: { root: true, sudo: false, packages: 0, manager: "dpkg" }, categories: ["accounts"], options: { sudo: false, cve: false, probe: false }, cve: { status: "off" },
    findings: [{ id: "accounts.uid0", category: "accounts", severity: "critical", title: "toor has user id 0 (root)", detail: "", evidence: "", fix: "" }],
  };
  const typed: unknown[] = [];
  const client = core();
  const text = client.text;
  client.text = (id, input) => { typed.push(input); text(id, input); };
  try {
    await renderer.getByText("1 critical", { exact: true }).click();
    await renderer.getByText("toor has user id 0 (root)", { exact: true }).waitFor({ timeout: 4000 });
    typeText(session, "x");
    expect(typed).toEqual([]);
    renderer.app.debug({ type: "input", action: "key", text: "Escape" });
    await until(() => ui.auditOpen === undefined);
    renderer.app.debug({ type: "input", action: "key", text: "Enter" });
    await renderer.waitForIdle();
    expect(ui.auditOpen).toBeUndefined();
  } finally {
    client.text = text;
    ui.auditOpen = undefined;
    delete ui.audits.h1;
    ui.auditSettings = settings;
    await renderer.waitForIdle();
  }
}, 10_000);

// Last: locking closes every tab.
test("locking the vault drops a held paste, which does not come back after unlocking", async () => {
  const pane = await plainShell();
  await pasteHeld(pane, "echo locked-one\necho locked-two\n", "echo locked-two");
  store.lockVault();
  expect(pasteAsked()).toBe(false);
  ui.phase = "ready";
  await renderer.waitForIdle();
  expect(await renderer.getByText("echo locked-two", { exact: true }).count()).toBe(0);
}, 10_000);
