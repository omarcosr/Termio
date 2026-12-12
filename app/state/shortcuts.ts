// Keyboard shortcuts: the keys of each app action, set by the user on the Shortcuts page of
// Settings. Saved per vault in the `shortcuts` settings record, only where they differ from the
// defaults, so a later change of a default still reaches the actions nobody rebound.
import { store } from "@tarve/core";
import { core, type Modifiers } from "../core/plugin";
import { t } from "../i18n";
import type { Put } from "./folders";
import { toast, type VaultRecord } from "./store";

type Digit = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
export type ShortcutAction =
  | "palette" | "new-host" | "local" | "close" | "split-right" | "split-down" | "find"
  | "pane-previous" | "pane-next" | "pane-previous-alt" | "pane-next-alt"
  | "lock" | "next-tab" | "previous-tab" | `tab-${Digit}`;

export interface ShortcutInfo {
  id: ShortcutAction;
  label: () => string;
  /** The default keys, as `formatCombo` writes them. */
  keys: string;
  /** Free of the terminal Shift rule: Ctrl+Tab means nothing to shells, and Shift turns it backwards. */
  anywhere?: boolean;
}

const DIGITS: Digit[] = [1, 2, 3, 4, 5, 6, 7, 8, 9];

export const SHORTCUTS: readonly ShortcutInfo[] = [
  { id: "palette", label: () => t("Command palette"), keys: "Ctrl+K" },
  { id: "new-host", label: () => t("New host"), keys: "Ctrl+N" },
  { id: "local", label: () => t("New local terminal"), keys: "Ctrl+Shift+T" },
  { id: "close", label: () => t("Close pane or tab"), keys: "Ctrl+W" },
  { id: "split-right", label: () => t("Split right"), keys: "Ctrl+Shift+D" },
  { id: "split-down", label: () => t("Split down"), keys: "Ctrl+Shift+E" },
  { id: "find", label: () => t("Find in the terminal"), keys: "Ctrl+Shift+F" },
  { id: "pane-previous", label: () => t("Previous pane"), keys: "Ctrl+Shift+ArrowLeft" },
  { id: "pane-next", label: () => t("Next pane"), keys: "Ctrl+Shift+ArrowRight" },
  { id: "pane-previous-alt", label: () => t("Previous pane (second keys)"), keys: "Ctrl+Shift+ArrowUp" },
  { id: "pane-next-alt", label: () => t("Next pane (second keys)"), keys: "Ctrl+Shift+ArrowDown" },
  { id: "lock", label: () => t("Lock vault"), keys: "Ctrl+L" },
  { id: "next-tab", label: () => t("Next tab"), keys: "Ctrl+Tab", anywhere: true },
  { id: "previous-tab", label: () => t("Previous tab"), keys: "Ctrl+Shift+Tab", anywhere: true },
  ...DIGITS.map(digit => ({ id: `tab-${digit}` as const, label: () => t("Go to tab {number}", { number: digit }), keys: `Ctrl+${digit}` })),
];

const info = (action: ShortcutAction) => SHORTCUTS.find(item => item.id === action)!;

export type Bindings = Record<ShortcutAction, string>;

export function defaultBindings(): Bindings {
  return Object.fromEntries(SHORTCUTS.map(item => [item.id, item.keys])) as Bindings;
}

export interface ShortcutSettings {
  bindings: Bindings;
  /** Inside a tab every shortcut also takes Shift, so Ctrl+W, Ctrl+L, Ctrl+K and Ctrl+N stay the shell's. */
  terminalShift: boolean;
}

export const shortcuts = store({
  bindings: defaultBindings(),
  terminalShift: true,
  /** The action whose keys the next key press sets. */
  recording: undefined as ShortcutAction | undefined,
  /** The last press while recording was refused: a bare key would steal typing. */
  refused: false,
});

export interface Combo {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  key: string;
}

/** Keys that only modify another: pressed alone they are not a shortcut yet. */
const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "AltGraph", "Meta", "OS", "Super", "Hyper", "CapsLock", "NumLock", "Fn"]);

/** A DOM `key` as bindings write it: letters upper case whatever Shift does to them. */
function normalKey(key: string): string {
  if (key === " ") return "Space";
  return key.length === 1 ? key.toUpperCase() : key;
}

export function parseCombo(text: string): Combo | undefined {
  const match = /^((?:(?:Ctrl|Alt|Shift|Meta)\+)*)(.+)$/.exec(text);
  if (!match || MODIFIER_KEYS.has(match[2]!)) return undefined;
  const modifiers = match[1]!.split("+");
  return { ctrl: modifiers.includes("Ctrl"), alt: modifiers.includes("Alt"), shift: modifiers.includes("Shift"), meta: modifiers.includes("Meta"), key: normalKey(match[2]!) };
}

/** The one text of a combination: the same keys always give the same text. */
export function formatCombo(combo: Combo): string {
  return [combo.ctrl && "Ctrl", combo.alt && "Alt", combo.shift && "Shift", combo.meta && "Meta", combo.key].filter(Boolean).join("+");
}

/** The combination of a key press; none for a modifier pressed alone. */
export function comboOf(event: Modifiers & { key: string }): Combo | undefined {
  if (MODIFIER_KEYS.has(event.key)) return undefined;
  return { ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey, key: normalKey(event.key) };
}

/** A combination that cannot be typed text: with Ctrl, Alt or Meta, or a function key. */
export function usable(combo: Combo): boolean {
  return combo.ctrl || combo.alt || combo.meta || /^F\d{1,2}$/.test(combo.key);
}

const takesShift = (action: ShortcutAction, settings: ShortcutSettings) => settings.terminalShift && !info(action).anywhere;

/**
 * A digit or symbol: whether Shift changes the character the window reports depends on the layout
 * (US Ctrl+Shift+/ arrives as `?`, AZERTY Ctrl+Shift+& as `1`).
 */
const shiftChanges = (key: string) => key.length === 1 && key.toLowerCase() === key.toUpperCase();

/**
 * The key presses that trigger an action, as `formatCombo` texts. With the Shift rule a binding
 * without Shift also works with it at home, and only with it inside a tab.
 */
export function accepted(action: ShortcutAction, inTerminal: boolean, settings: ShortcutSettings = shortcuts): string[] {
  const combo = parseCombo(settings.bindings[action])!;
  if (combo.shift || !takesShift(action, settings)) return [formatCombo(combo)];
  const shifted = formatCombo({ ...combo, shift: true });
  return inTerminal ? [shifted] : [formatCombo(combo), shifted];
}

/**
 * The presses of `accepted` the app may name: a digit or symbol with the Shift the rule adds
 * types another character on many layouts, so no hint promises it.
 */
function shownKeys(action: ShortcutAction, inTerminal: boolean, settings: ShortcutSettings): string[] {
  const combo = parseCombo(settings.bindings[action])!;
  const keys = accepted(action, inTerminal, settings);
  return combo.shift || !shiftChanges(combo.key) ? keys : keys.filter(text => text === formatCombo(combo));
}

/** Whether an action's keys surely fire inside a tab, whatever the keyboard layout. */
export function worksInTabs(action: ShortcutAction, settings: ShortcutSettings = shortcuts): boolean {
  return shownKeys(action, true, settings).length > 0;
}

export type ReservedKey = "terminal-copy" | "terminal-paste" | "files-select-all" | "files-copy" | "files-filter" | "files-refresh" | "files-rename";

/**
 * Keys something else inside a tab already answers: the terminal's copy and paste
 * (termio-core terminal.rs) and the file list's (filesKey in Files.tsx). A shortcut runs first
 * and would take them away.
 */
const RESERVED: readonly { id: ReservedKey; label: () => string; keys: string[] }[] = [
  { id: "terminal-copy", label: () => t("Copy in the terminal"), keys: ["Ctrl+Shift+C"] },
  { id: "terminal-paste", label: () => t("Paste in the terminal"), keys: ["Ctrl+Shift+V", "Ctrl+V"] },
  { id: "files-select-all", label: () => t("Select all files"), keys: ["Ctrl+A", "Meta+A"] },
  { id: "files-copy", label: () => t("Copy file paths"), keys: ["Ctrl+C", "Meta+C"] },
  { id: "files-filter", label: () => t("Filter the file list"), keys: ["Ctrl+F", "Meta+F"] },
  { id: "files-refresh", label: () => t("Refresh the file list"), keys: ["F5"] },
  { id: "files-rename", label: () => t("Rename a file"), keys: ["F2"] },
];

export type Clash = ShortcutAction | ReservedKey;

export function clashLabel(id: Clash): string {
  return (SHORTCUTS.find(item => item.id === id) ?? RESERVED.find(item => item.id === id)!).label();
}

/** The action a key press triggers here, if any; with a conflict, the first listed wins. */
export function actionFor(event: Modifiers & { key: string }, inTerminal: boolean, settings: ShortcutSettings = shortcuts): ShortcutAction | undefined {
  const combo = comboOf(event);
  if (!combo) return undefined;
  const text = formatCombo(combo);
  return SHORTCUTS.find(item => accepted(item.id, inTerminal, settings).includes(text))?.id;
}

/** Each action that shares a key press with other actions or reserved keys, at home or inside a tab, with those others. */
export function conflicts(settings: ShortcutSettings = shortcuts): Partial<Record<ShortcutAction, Clash[]>> {
  const found: Partial<Record<ShortcutAction, Clash[]>> = {};
  const order: Clash[] = [...SHORTCUTS.map(item => item.id), ...RESERVED.map(item => item.id)];
  for (const inTerminal of [false, true]) {
    const owners = new Map<string, Clash[]>();
    const own = (text: string, id: Clash) => owners.set(text, [...(owners.get(text) ?? []), id]);
    for (const item of SHORTCUTS) for (const text of accepted(item.id, inTerminal, settings)) own(text, item.id);
    if (inTerminal) for (const item of RESERVED) for (const text of item.keys) own(text, item.id);
    for (const ids of owners.values()) {
      if (ids.length < 2) continue;
      for (const id of ids) {
        if (!SHORTCUTS.some(item => item.id === id)) continue;
        const action = id as ShortcutAction;
        const others = new Set([...(found[action] ?? []), ...ids.filter(other => other !== action)]);
        found[action] = order.filter(other => others.has(other));
      }
    }
  }
  return found;
}

const KEY_NAMES: Record<string, string> = { ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓" };
const META_NAME = process.platform === "win32" ? "Win" : process.platform === "darwin" ? "Cmd" : "Meta";

/** A binding as the app shows it: `Ctrl Shift ←`. */
export function comboText(text: string): string {
  return text.replace(/\+(?!$)/g, " ").split(" ").map(part => part === "Meta" ? META_NAME : KEY_NAMES[part] ?? part).join(" ");
}

/** The keys of an action as they work here: inside a tab with the Shift they take there; none where they cannot fire. */
export function shortcutText(action: ShortcutAction, inTerminal: boolean, settings: ShortcutSettings = shortcuts): string | undefined {
  const keys = shownKeys(action, inTerminal, settings)[0];
  return keys === undefined ? undefined : comboText(keys);
}

export function loadShortcuts(list: <T>(kind: string) => VaultRecord<T>[]): void {
  const saved = list<{ bindings?: Record<string, string>; terminalShift?: boolean }>("settings").find(record => record.id === "shortcuts")?.data;
  const bindings = defaultBindings();
  for (const item of SHORTCUTS) {
    const text = saved?.bindings?.[item.id];
    const combo = text === undefined ? undefined : parseCombo(String(text));
    if (combo && usable(combo)) bindings[item.id] = formatCombo(combo);
  }
  Object.assign(shortcuts, { bindings, terminalShift: saved?.terminalShift ?? true, recording: undefined, refused: false });
}

const corePut: Put = request => core().callAsync(request);

export async function saveShortcuts(settings: ShortcutSettings, put: Put = corePut): Promise<void> {
  shortcuts.bindings = { ...settings.bindings };
  shortcuts.terminalShift = settings.terminalShift;
  const changed = Object.fromEntries(SHORTCUTS.filter(item => settings.bindings[item.id] !== item.keys).map(item => [item.id, settings.bindings[item.id]]));
  try {
    await put({ op: "records.put", kind: "settings", id: "shortcuts", data: { bindings: changed, terminalShift: settings.terminalShift } });
  } catch (error) {
    toast(t("Could not save the shortcuts: {error}", { error: error instanceof Error ? error.message : String(error) }), "error");
  }
}

export function setShortcut(action: ShortcutAction, combo: Combo, put: Put = corePut): Promise<void> {
  return saveShortcuts({ bindings: { ...shortcuts.bindings, [action]: formatCombo(combo) }, terminalShift: shortcuts.terminalShift }, put);
}

export function resetShortcut(action: ShortcutAction, put: Put = corePut): Promise<void> {
  return saveShortcuts({ bindings: { ...shortcuts.bindings, [action]: info(action).keys }, terminalShift: shortcuts.terminalShift }, put);
}

export function resetShortcuts(put: Put = corePut): Promise<void> {
  return saveShortcuts({ bindings: defaultBindings(), terminalShift: true }, put);
}

export function setTerminalShift(terminalShift: boolean, put: Put = corePut): Promise<void> {
  return saveShortcuts({ bindings: shortcuts.bindings, terminalShift }, put);
}

export function startRecording(action: ShortcutAction): void {
  shortcuts.recording = action;
  shortcuts.refused = false;
}

export function stopRecording(): void {
  if (shortcuts.recording !== undefined) shortcuts.recording = undefined;
  if (shortcuts.refused) shortcuts.refused = false;
}

/**
 * Whether key presses go to the recorder. Only while its page is on screen: Settings closed or
 * left any way at all ends the recording, so no later key is swallowed or saved as a binding.
 */
export function capturesKeys(pageShown: boolean): boolean {
  if (!pageShown) stopRecording();
  return shortcuts.recording !== undefined;
}

/**
 * A key pressed while recording: a usable combination becomes the action's keys. Bare Escape is
 * left alone: Settings ends the recording on it (the recorder's or the dialog's Escape), and
 * ending it here first would let that same Escape close the dialog.
 */
export function recordKey(event: Modifiers & { key: string }, put: Put = corePut): Promise<void> {
  const action = shortcuts.recording;
  const combo = comboOf(event);
  if (!action || !combo || formatCombo(combo) === "Escape") return Promise.resolve();
  if (!usable(combo)) {
    shortcuts.refused = true;
    return Promise.resolve();
  }
  stopRecording();
  return setShortcut(action, combo, put);
}
