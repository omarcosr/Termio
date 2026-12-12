import { Window, authenticate, createApp, darkTheme, lightTheme, type WindowCloseRequestEvent } from "@tarve/core";
import { core, termioCore, type KeyInput } from "./core/plugin";
import {
  activate,
  activeTab,
  answerHostKey,
  connect,
  reload,
  closePane,
  closeTab,
  createVault,
  cycleTabs,
  dialogs,
  focusPane,
  focusedSession,
  installAgent,
  saveAppearance,
  listen,
  loadStatus,
  lockVault,
  newHost,
  openLocal,
  saveQueues,
  setRenderer,
  split,
  ui, biometrics, closeTermSearch, openTermSearch, setTermQuery, stepTermSearch, reportFault } from "./state/store";
import { color, font, isLight } from "./ui/tokens";
import { handleBack, middleClickTab, Root } from "./views/Shell";
import { cancelPath, closeFileMenu, filesKey, pathKey, pointerModifiers, pressOutsidePath, pressPath } from "./views/Files";
import { localPathKey, pressLocalPath } from "./views/LocalPane";
import { imeKey, keysCovered, mousePointer, sessionOfIme, sessionOfNode, touchPointer } from "./views/TerminalPane";
import { touch } from "./ui/kit";
import { applyUpdate, checkUpdates, startUpdateChecks } from "./state/updates";
import { device } from "./state/device";
import { t } from "./i18n";
import { actionFor, capturesKeys, recordKey } from "./state/shortcuts";
import { settingsPage } from "./views/Settings";

/**
 * Android Back with nothing left to go back from (app.onBack below) arrives as a close request:
 * the app goes to the background instead of ending, so open sessions survive.
 */
function onCloseRequest(event: WindowCloseRequestEvent): void {
  // The transfer queue and this device's history are saved a moment after they change; the last changes must not wait for a timer that never fires.
  saveQueues();
  device.flush();
  if ((process.platform as string) !== "android") return;
  event.preventDefault();
  app.moveToBackground();
}

function App() {
  return (
    <Window title="Termio" onCloseRequest={onCloseRequest} width={1240} height={780} theme={isLight() ? lightTheme : darkTheme} style={{ background: color.canvas, fontFamily: font.ui, foreground: color.text }}>
      <Root />
    </Window>
  );
}

// Errors nothing else caught open a dialog instead of ending the process: Tarve hands onError the
// unhandled rejections and uncaught exceptions too (source "process").
const app = createApp(App, { plugins: [termioCore], keyboardEvents: true, pointerEvents: true, onError: event => reportFault(event.error, event.source) });
await app.ready;
setRenderer(() => app.update());
// Android Back: Tarve closes an open dialog, sheet or the palette first; then this steps back
// through the app. Not on desktop Escape (no `escape: true`): there Escape belongs to the terminal.
app.onBack(() => {
  if (ui.phase !== "ready" || !handleBack()) return false;
  app.update();
  return true;
});
dialogs.open = async () => (await app.openFilesDialog({ title: t("Upload files") })) ?? [];
dialogs.save = async name => (await app.saveFileDialog({ title: t("Save as"), fileName: name })) ?? undefined;
dialogs.folder = async title => (await app.openFolderDialog({ title })) ?? undefined;
dialogs.focus = id => app.focus(id);
dialogs.blur = id => app.blur(id);
biometrics.authenticate = async reason => {
  const result = await authenticate({ reason });
  return { supported: result.supported, success: result.success, error: result.code === "canceled" ? undefined : result.error };
};
dialogs.pick = async (title, filters) => (await app.openFileDialog({ title, ...(filters.length ? { filters } : {}) })) ?? undefined;
listen();
loadStatus();
if (!process.env.TERMIO_SMOKE) startUpdateChecks();
// Update smoke test: TERMIO_SMOKE_UPDATE=1 checks at once and installs what it finds.
if (process.env.TERMIO_SMOKE_UPDATE) void checkUpdates(true).then(() => applyUpdate());
// Smoke test of a built executable: TERMIO_SMOKE=1 with TERMIO_VAULT pointing at a scratch file
// creates a vault there and opens a local terminal straight away.
if (process.env.TERMIO_SMOKE) void createVault("termio-smoke-test", "termio-smoke-test").then(() => {
  if (process.env.TERMIO_SMOKE_THEME) saveAppearance({ theme: process.env.TERMIO_SMOKE_THEME });
  // TERMIO_SMOKE_UI=1 walks the screens that draw core data instead, then exits (app/smoke.ts).
  if (process.env.TERMIO_SMOKE_UI) return void import("./smoke").then(smoke => smoke.smokeScreens(app));
  // TERMIO_SMOKE_SSH="user:password@host:port" opens an SSH session instead, trusting its key.
  const ssh = /^([^:]+):([^@]+)@([^:]+):(\d+)$/.exec(process.env.TERMIO_SMOKE_SSH ?? "");
  if (ssh) {
    const agent = Boolean(process.env.TERMIO_SMOKE_AGENT);
    const id = core().call<{ id: string }>({ op: "records.put", kind: "host", data: { name: "smoke", user: ssh[1], password: ssh[2], address: ssh[3], port: Number(ssh[4]), agent } }).id;
    reload();
    if (process.env.TERMIO_SMOKE_INSTALL) installAgent(id);
    connect(id);
    setInterval(() => { for (const prompt of [...ui.prompts]) answerHostKey(prompt.request, true); }, 200);
  } else {
    openLocal();
  }
});
app.update();

/**
 * App shortcuts, from the keys set on the Shortcuts page (state/shortcuts.ts). By default inside
 * a terminal they all take Shift, because Ctrl+W, Ctrl+L, Ctrl+K and Ctrl+N already mean
 * something to shells and editors. Returns true when the key was used.
 */
function shortcut(event: KeyInput & { id: string | null }): boolean {
  // Recording new keys: the press is the binding, so nothing else may act on it.
  if (ui.phase === "ready" && capturesKeys(ui.settingsOpen && settingsPage() === "shortcuts")) {
    if (event.phase === "down") void recordKey(event);
    app.update();
    return true;
  }
  if (event.phase !== "down" || ui.phase !== "ready") return false;
  // Escape with Settings open is Settings' own (closing it, ending a recording), never the pane's behind it.
  if (ui.settingsOpen && event.key === "Escape") return true;
  const key = event.key.toLowerCase();
  const action = actionFor(event, ui.active !== "home");
  // While its field has the focus the search bar takes the keys: Enter walks the matches, Escape
  // closes it. A click on the terminal hands the keys back to the pane, the bar staying open.
  if (ui.termSearch && event.id === "term-search") {
    if (key === "enter") {
      stepTermSearch(event.shiftKey);
      app.update();
      return true;
    }
    if (key === "escape") {
      closeTermSearch();
      app.update();
      return true;
    }
    // Everything else typed here belongs to the search field, not to the pane behind it, unless it is a shortcut.
    if (!action && !event.ctrlKey && !event.metaKey) return true;
  }
  if (!action) return false;
  switch (action) {
    case "next-tab":
    case "previous-tab":
      cycleTabs(action === "next-tab" ? 1 : -1);
      return true;
    case "palette":
      ui.paletteOpen = !ui.paletteOpen;
      ui.paletteQuery = "";
      break;
    case "local":
      openLocal();
      break;
    case "close": {
      // Close the focused pane; the tab goes with its last one.
      const session = focusedSession();
      if (session !== undefined) closePane(session);
      else if (typeof ui.active === "number") closeTab(ui.active);
      else return false;
      break;
    }
    case "split-right":
      split("row");
      break;
    case "split-down":
      split("column");
      break;
    case "pane-previous":
    case "pane-next":
    case "pane-previous-alt":
    case "pane-next-alt": {
      // Move between panes of a split.
      const tab = activeTab();
      if (!tab || tab.panes.length < 2) return false;
      const step = action === "pane-previous" || action === "pane-previous-alt" ? -1 : 1;
      const index = tab.panes.indexOf(tab.focus);
      focusPane(tab.panes[(index + step + tab.panes.length) % tab.panes.length]!);
      break;
    }
    case "find":
      // Find in the focused terminal.
      openTermSearch();
      app.focus("term-search");
      break;
    case "lock":
      lockVault();
      break;
    case "new-host":
      ui.view = "hosts";
      activate("home");
      newHost();
      break;
    default: {
      // tab-1 is the vault's home tab, tab-2 the first opened one.
      const index = Number(action.slice("tab-".length)) - 1;
      activate(index === 0 ? "home" : ui.tabs[index - 1]?.id ?? ui.active);
      break;
    }
  }
  app.update();
  return true;
}

app.onEvent(event => {
  if (event.type === "keyboard") {
    // Escape closes the file browser's right-click menu before anything else sees it.
    if (event.phase === "down" && event.key === "Escape" && closeFileMenu()) {
      app.update();
      return;
    }
    if (shortcut(event)) return;
    // Escape in the Files path field puts the crumbs back. Native may blur the field first, so
    // the event can name no node: the shown Files tab is the one being edited.
    if (event.phase === "down" && event.key === "Escape" && (event.id === null || event.id.startsWith("files-path-"))) {
      const files = ui.tabs.find(tab => tab.files && (`files-path-${tab.files.id}` === event.id || (event.id === null && tab.id === ui.active)))?.files;
      if (files && cancelPath(files)) return;
      if (event.id !== null) return;
    }
    if (event.phase === "down" && (pathKey(event) || localPathKey(event) || filesKey(event))) {
      app.update();
      return;
    }
    // The soft keyboard's hidden field: its text arrives through the field (onChange), the
    // keys that type nothing (Enter, Backspace, arrows) as key events.
    const ime = sessionOfIme(event.id);
    if (ime !== undefined) {
      imeKey(ime, event);
      return;
    }
    const session = focusedSession();
    // Keys go to the focused pane unless a text field, dialog or the palette has them.
    // A terminal tab has no text field of its own, so there the keys always belong to the pane:
    // the focus can still sit on what started the session (the quick-connect field, a host row),
    // hidden behind the tab, and that swallowed every key of a fresh SSH session.
    const free = event.id === null || typeof ui.active === "number" || sessionOfNode(event.id) !== undefined;
    if (session !== undefined && free && !keysCovered()) core().key(session, event);
  } else if (event.type === "pointer") {
    if (middleClickTab(event)) return;
    // Ctrl and Shift on a press pick several rows of the file list: its click event has no modifiers.
    if (event.phase === "down") {
      pointerModifiers(event);
      pressOutsidePath(event.id);
      pressLocalPath(event.id);
    }
    // A press on a Files path field shows the path it just selected in place of the crumbs.
    if ((event.phase === "down" || event.phase === "up") && event.id?.startsWith("files-path-")) {
      pressPath(event.id, event.phase);
      app.update();
    }
    const target = sessionOfNode(event.id);
    // Clicking into a pane of a split gives it the keyboard.
    if (target !== undefined && event.phase === "down") focusPane(target);
    if (!touch()) mousePointer(target, event.phase, event);
    else touchPointer(target, event.phase, event);
  }
});

await app.closed;
// The window is gone but the update timer (setInterval), the core's threads and open sessions
// would keep the process alive, invisible and without a tray icon. There is nothing left to show.
// A native failure (GPU lost, renderer error, panic) also closes the window: app.error holds it,
// and the process must not exit 0 as if the user had closed it.
if (app.error) console.error("[termio] the window ended with an error:", app.error);
saveQueues();
device.flush();
process.exit(app.error ? 1 : 0);
