import { beforeEach, describe, expect, test } from "bun:test";
import type { Put } from "./folders";
import { ui, type VaultRecord } from "./store";
import { closeSettings, openSettingsPage, settingsOpenChange, settingsPage } from "../views/Settings";
import {
  actionFor,
  capturesKeys,
  conflicts,
  worksInTabs,
  defaultBindings,
  loadShortcuts,
  recordKey,
  resetShortcut,
  resetShortcuts,
  setTerminalShift,
  shortcuts,
  shortcutText,
  startRecording,
  type ShortcutSettings,
} from "./shortcuts";

/** A key press as the window reports it. */
function press(keys: string, key: string) {
  const held = keys.split("+");
  return { key, ctrlKey: held.includes("Ctrl"), shiftKey: held.includes("Shift"), altKey: held.includes("Alt"), metaKey: held.includes("Meta") };
}

const settings = (bindings: Partial<ShortcutSettings["bindings"]> = {}, terminalShift = true): ShortcutSettings => ({ bindings: { ...defaultBindings(), ...bindings }, terminalShift });

function recorder(): { put: Put; requests: Record<string, unknown>[] } {
  const requests: Record<string, unknown>[] = [];
  return { requests, put: async request => { requests.push(JSON.parse(JSON.stringify(request))); return {}; } };
}

describe("shortcut key matching", () => {
  test("by default a Ctrl key works at home with or without Shift, inside a tab only with Shift", () => {
    const defaults = settings();
    expect(actionFor(press("Ctrl", "k"), false, defaults)).toBe("palette");
    expect(actionFor(press("Ctrl+Shift", "K"), false, defaults)).toBe("palette");
    expect(actionFor(press("Ctrl", "k"), true, defaults)).toBeUndefined();
    expect(actionFor(press("Ctrl+Shift", "K"), true, defaults)).toBe("palette");
    expect(actionFor(press("Ctrl", "w"), true, defaults)).toBeUndefined();
    expect(actionFor(press("Ctrl+Shift", "W"), true, defaults)).toBe("close");
  });

  test("the hints show the keys that work where the user is", () => {
    const defaults = settings();
    expect(shortcutText("palette", false, defaults)).toBe("Ctrl K");
    expect(shortcutText("palette", true, defaults)).toBe("Ctrl Shift K");
    expect(shortcutText("local", false, defaults)).toBe("Ctrl Shift T");
    expect(shortcutText("next-tab", true, defaults)).toBe("Ctrl Tab");
    expect(shortcutText("palette", true, settings({}, false))).toBe("Ctrl K");
    expect(shortcutText("lock", true, settings({ lock: "Alt+Q" }))).toBe("Alt Shift Q");
  });

  test("Ctrl+Tab cycles tabs inside a terminal without Shift, and Shift turns it backwards", () => {
    const defaults = settings();
    expect(actionFor(press("Ctrl", "Tab"), true, defaults)).toBe("next-tab");
    expect(actionFor(press("Ctrl+Shift", "Tab"), true, defaults)).toBe("previous-tab");
    expect(actionFor(press("Ctrl+Shift", "ArrowLeft"), true, defaults)).toBe("pane-previous");
    expect(actionFor(press("Ctrl+Shift", "ArrowDown"), false, defaults)).toBe("pane-next-alt");
    expect(actionFor(press("Ctrl", "3"), false, defaults)).toBe("tab-3");
  });

  test("extra modifiers do not trigger a shortcut", () => {
    const defaults = settings();
    expect(actionFor(press("Ctrl+Alt", "k"), false, defaults)).toBeUndefined();
    expect(actionFor(press("Ctrl+Meta", "k"), false, defaults)).toBeUndefined();
    expect(actionFor(press("", "k"), false, defaults)).toBeUndefined();
    expect(actionFor(press("Ctrl", "Control"), false, defaults)).toBeUndefined();
  });

  test("rebound keys replace the default ones, and the Shift rule can be turned off", () => {
    const custom = settings({ palette: "Alt+P" }, false);
    expect(actionFor(press("Alt", "p"), true, custom)).toBe("palette");
    expect(actionFor(press("Ctrl", "k"), false, custom)).toBeUndefined();
    expect(actionFor(press("Ctrl", "l"), true, custom)).toBe("lock");
  });
});

describe("shortcut conflicts", () => {
  test("the defaults clash nowhere", () => {
    expect(conflicts(settings())).toEqual({});
    expect(conflicts(settings({}, false))).toEqual({});
  });

  test("the same keys on two actions are flagged on both", () => {
    expect(conflicts(settings({ lock: "Ctrl+K" }))).toEqual({ palette: ["lock"], lock: ["palette"] });
  });

  test("keys that only meet once the terminal adds Shift clash while the rule is on", () => {
    const shifted = { lock: "Ctrl+Shift+K" };
    expect(conflicts(settings(shifted))).toEqual({ palette: ["lock"], lock: ["palette"] });
    expect(conflicts(settings(shifted, false))).toEqual({});
  });

  test("the terminal's copy and paste and the file list's keys count as taken inside a tab", () => {
    expect(conflicts(settings({ lock: "Ctrl+Shift+V" }))).toEqual({ lock: ["terminal-paste"] });
    expect(conflicts(settings({ lock: "Ctrl+V" }, false))).toEqual({ lock: ["terminal-paste"] });
    // Ctrl+C takes Shift in a tab, where Ctrl+Shift+C copies; without the rule it is the file list's copy.
    expect(conflicts(settings({ lock: "Ctrl+C" }))).toEqual({ lock: ["terminal-copy"] });
    expect(conflicts(settings({ lock: "Ctrl+C" }, false))).toEqual({ lock: ["files-copy"] });
    expect(conflicts(settings({ find: "F5", palette: "Ctrl+A" }, false))).toEqual({ palette: ["files-select-all"], find: ["files-refresh"] });
  });

  test("a digit or symbol binding shows no hint in a tab, where the Shift added may type another character", () => {
    const slash = settings({ lock: "Ctrl+/" });
    expect(actionFor(press("Ctrl", "/"), false, slash)).toBe("lock");
    expect(actionFor(press("Ctrl+Shift", "?"), true, slash)).toBeUndefined();
    expect(worksInTabs("lock", slash)).toBe(false);
    expect(shortcutText("lock", true, slash)).toBeUndefined();
    expect(shortcutText("lock", false, slash)).toBe("Ctrl /");
    expect(worksInTabs("lock", settings({ lock: "Ctrl+/" }, false))).toBe(true);
    expect(worksInTabs("lock", settings({ lock: "Ctrl+Shift+?" }))).toBe(true);
    expect(worksInTabs("palette", slash)).toBe(true);
  });

  test("Ctrl+digit switches tabs where the digits need Shift (AZERTY reports Ctrl+Shift+& as 1), at home and in a tab", () => {
    const defaults = settings();
    expect(actionFor(press("Ctrl+Shift", "1"), true, defaults)).toBe("tab-1");
    expect(actionFor(press("Ctrl+Shift", "4"), false, defaults)).toBe("tab-4");
    expect(actionFor(press("Ctrl", "4"), false, defaults)).toBe("tab-4");
  });
});

describe("recording ends with the Shortcuts page", () => {
  beforeEach(() => {
    loadShortcuts(() => []);
    openSettingsPage("shortcuts");
  });
  const shown = () => ui.settingsOpen && settingsPage() === "shortcuts";

  test("closing Settings with its button ends a recording: later keys are neither captured nor saved", async () => {
    const { put, requests } = recorder();
    startRecording("lock");
    closeSettings();
    expect(ui.settingsOpen).toBe(false);
    expect(capturesKeys(shown())).toBe(false);
    await recordKey(press("Ctrl", "k"), put);
    expect(requests).toEqual([]);
    expect(shortcuts.bindings.lock).toBe("Ctrl+L");
  });

  test("Settings closed or left some other way stops the capture at the next key", () => {
    startRecording("lock");
    ui.settingsOpen = false;
    expect(capturesKeys(shown())).toBe(false);
    expect(shortcuts.recording).toBeUndefined();
    openSettingsPage("shortcuts");
    startRecording("lock");
    expect(capturesKeys(shown())).toBe(true);
    openSettingsPage("appearance");
    expect(shortcuts.recording).toBeUndefined();
  });

  test("Escape while recording ends the recording and keeps Settings open; the next one closes it", async () => {
    const { put, requests } = recorder();
    startRecording("lock");
    await recordKey(press("", "Escape"), put);
    expect(shortcuts.recording).toBe("lock");
    settingsOpenChange(false);
    expect(shortcuts.recording).toBeUndefined();
    expect(ui.settingsOpen).toBe(true);
    settingsOpenChange(false);
    expect(ui.settingsOpen).toBe(false);
    expect(requests).toEqual([]);
  });
});

describe("recording and saving shortcuts", () => {
  beforeEach(() => loadShortcuts(() => []));

  test("a recorded combination is saved alone in the vault's shortcuts record and read back", async () => {
    const { put, requests } = recorder();
    startRecording("palette");
    await recordKey(press("Ctrl+Alt", "p"), put);
    expect(shortcuts.recording).toBeUndefined();
    await setTerminalShift(false, put);
    expect(requests.at(-1)).toEqual({ op: "records.put", kind: "settings", id: "shortcuts", data: { bindings: { palette: "Ctrl+Alt+P" }, terminalShift: false } });
    loadShortcuts(() => []);
    expect(actionFor(press("Ctrl", "k"), false)).toBe("palette");
    loadShortcuts(<T,>() => [{ id: "shortcuts", kind: "settings", data: requests.at(-1)!.data, updated: 1 }] as VaultRecord<T>[]);
    expect(actionFor(press("Ctrl+Alt", "P"), true)).toBe("palette");
    expect(actionFor(press("Ctrl", "k"), false)).toBeUndefined();
    expect(actionFor(press("Ctrl", "l"), true)).toBe("lock");
  });

  test("a bare key or a lone modifier is refused, leaving the binding as it was", async () => {
    const { put, requests } = recorder();
    startRecording("lock");
    await recordKey(press("Shift", "Q"), put);
    expect(shortcuts.refused).toBe(true);
    expect(shortcuts.recording).toBe("lock");
    await recordKey(press("", "Shift"), put);
    expect(shortcuts.recording).toBe("lock");
    expect(requests).toEqual([]);
    expect(actionFor(press("Ctrl", "l"), false)).toBe("lock");
  });

  test("one action or all of them go back to the defaults", async () => {
    const { put, requests } = recorder();
    startRecording("lock");
    await recordKey(press("Alt", "q"), put);
    startRecording("find");
    await recordKey(press("", "F3"), put);
    await setTerminalShift(false, put);
    await resetShortcut("lock", put);
    expect(requests.at(-1)!.data).toEqual({ bindings: { find: "F3" }, terminalShift: false });
    await resetShortcuts(put);
    expect(requests.at(-1)!.data).toEqual({ bindings: {}, terminalShift: true });
    expect(shortcuts.bindings).toEqual(defaultBindings());
  });

  test("unreadable or bare saved keys fall back to the defaults", () => {
    loadShortcuts(<T,>() => [{ id: "shortcuts", kind: "settings", data: { bindings: { palette: "Ctrl+", lock: "Q", unknown: "Ctrl+J" } }, updated: 1 }] as VaultRecord<T>[]);
    expect(shortcuts.bindings).toEqual(defaultBindings());
    expect(shortcuts.terminalShift).toBe(true);
  });
});
