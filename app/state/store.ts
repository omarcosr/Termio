// The UI's whole state and the actions that change it. Views read `ui` and call actions;
// actions talk to the native core and then ask for a render. Secrets never pass through here:
// the core hands back records with `has…` flags in their place.
import { onCoreEvent, type CoreEvent } from "../core/events";
import { core } from "../core/plugin";
import { setPalette } from "../ui/tokens";
import { plural, setLanguage, t, type Key, type LanguageChoice } from "../i18n";
import type { Message } from "../i18n/messages";
import { loadNameFilters } from "./filters";
import { loadCommandUse } from "./commands";
import { connected, device, noteConnected, withConnected } from "./device";
import { loadFolderHistory, noteFolder } from "./folderHistory";
import { loadShortcuts } from "./shortcuts";
import { loadMonitorSettings, monitor, parseStats, type ServerStats } from "./monitor";
import { openStartFolder } from "./folders";
import { appendLog, logLine, type SftpLogLine } from "./sftpLog";
import { keepAlive, openExternal, secureStore, toast as showToast, type KeepAlive, clipboard, signal, store, toRaw, type Signal } from "@tarve/core";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export interface VaultRecord<T = Record<string, unknown>> {
  id: string;
  kind: string;
  data: T;
  updated: number;
}

export interface HostData {
  name: string;
  address: string;
  port?: number;
  user?: string;
  group?: string;
  color?: string;
  key?: string;
  jump?: string;
  forwards?: ForwardRule[];
  /** Run the session through the Termio agent when the server has it (default on). */
  agent?: boolean;
  notes?: string;
  lastConnected?: number;
  password?: string;
  hasPassword?: boolean;
    /** Sign in with the keys the running ssh-agent holds, like ssh itself does. */
      useAgent?: boolean;
  /** Remote folders bookmarked in the file browser, in the order added. */
  bookmarks?: string[];
  /** The remote folder the file browser opens in (absolute, or from ~); empty for the home folder. */
  remoteFolder?: string;
  /** The local pane's starting folder; empty for the device's default. Read it with localStartFolder. */
  localFolder?: string;
}

export interface KeyData {
  name: string;
  algorithm: string;
  public: string;
  fingerprint: string;
}

export interface KnownHostData {
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
}

export type SessionStatus = "connecting" | "authenticating" | "connected" | "reconnecting" | "closed";

export interface ForwardRule {
  local: number;
  host: string;
  port: number;
}

/** One terminal: a pane in a tab. */
export interface SessionInfo {
  session: number;
  title: string;
  /** The host record it connects to; none for a local shell. */
  host?: string;
  status: SessionStatus;
  reason?: string;
  size?: string;
  /** Keystroke-to-echo time in ms, measured on the link. */
  latency?: number;
  /** `agent`: resumable, over QUIC; `ssh`: a plain SSH channel. */
  transport?: "agent" | "ssh";
  /**
   * Why the session runs over plain SSH instead of the agent; `install`: installing the agent
   * fixes it. `seen` is the host's install (its `at`) known then, so a later one tells apart.
   */
  agent?: { reason: string; install: boolean; seen?: number };
  forwards: { label: string; ok: boolean; message?: string }[];
  /** The server's last resource sample; kept through a reconnect. */
  stats?: ServerStats;
  /** Why the server sends no samples, when it cannot. */
  statsUnavailable?: string;
}

export interface RemoteEntry {
  name: string;
  directory: boolean;
  size: number;
  modified: number;
  /** Permission bits (`0o755`); 0 when the server does not report them. */
  mode?: number;
  /**
   * Where a symbolic link points ("" when unreadable); unset or null for anything else. A link's
   * `directory`, `size`, `modified` and `mode` are those of what it points to, which is also
   * what a `chmod` of the link changes.
   */
  link?: string | null;
  /** Owner and group: names when the server gives them, else the numeric ids. */
  owner?: string;
  group?: string;
}

export interface Transfer {
  id: number;
  /** The core request while it runs: progress and cancelling name it. */
  request?: number;
  name: string;
  direction: "up" | "down";
  total?: number;
  done: number;
  state: "queued" | "running" | "done" | "error" | "cancelled";
  message?: string;
  /** Queued in an earlier session or a closed browser: it waits until resumed, while new transfers run. */
  held?: boolean;
  /** Both ends, kept to run it again; `offset` resumes it after the bytes the target already has. */
  args: { remote: string; local: string; offset?: number };
  /** When it started and ended (ms), for its speed and time. */
  started?: number;
  finished?: number;
  /** A file downloaded to edit: its local copy and where it came from, to send it back. */
  edit?: { local: string; remote: string };
}

/** A file browser on one host, over its own SFTP connection. */
export interface FilesInfo {
  /** The remote home folder, for a typed ~. */
  home?: string;
  id: number;
  host: string;
  state: "connecting" | "ready" | "error";
  message?: string;
  path: string;
  entries: RemoteEntry[];
  loading: boolean;
  /** The folder being opened, shown in the path bar before its listing arrives. */
  target?: string;
  /** Requests on the server with no progress of their own on screen (not transfers nor searches). */
  pending?: number;
  transfers: Transfer[];
  /** The transfers panel: shown or hidden by hand; unset follows whether there are any. */
  transfersOpen?: boolean;
  /** Queued transfers wait; the running ones go on. */
  paused?: boolean;
  /** Names starting with a dot are left out of the list. */
  hideHidden?: boolean;
  /** The protocol log, oldest first, and whether its panel is shown. */
  log?: SftpLogLine[];
  logOpen?: boolean;
}

/** A tab: terminal panes side by side (or stacked), or a file browser. */
export interface Tab {
  id: number;
  kind: "terminal" | "files";
  panes: number[];
  direction: "row" | "column";
  /** The pane that receives the keyboard. */
  focus: number;
  files?: FilesInfo;
}

export interface SnippetData {
  name: string;
  command: string;
}

export interface HostKeyPrompt {
  request: number;
  session: number;
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  /** The fingerprint on record when the key changed. */
  previous: string | null;
}

export type View = "hosts" | "snippets" | "keys" | "known" | "sync" | "settings" | "forwards";
export type Phase = "locked" | "create" | "join" | "ready";

export type SyncProvider = "r2" | "s3";

export interface SyncSettings {
  provider?: SyncProvider;
  account: string;
  bucket: string;
  accessKey: string;
  endpoint?: string;
  /** AWS S3: the bucket's region. */
  region?: string;
  name?: string;
  hasSecretKey?: boolean;
}

/**
 * Everything the views draw from. A Tarve store: a change through it schedules one render, so a
 * view that only mutates `ui` needs no refresh(). Keep and mutate what `ui` hands back (a pushed
 * object is reached again through `ui`), and compare identity with toRaw.
 */
export const ui = store({
  phase: "locked" as Phase,
  busy: false,
  error: undefined as string | undefined,
  view: "hosts" as View,
  hosts: [] as VaultRecord<HostData>[],
  snippets: [] as VaultRecord<SnippetData>[],
  sessions: {} as Record<number, SessionInfo>,
  keys: [] as VaultRecord<KeyData>[],
  known: [] as VaultRecord<KnownHostData>[],
  search: "",
  /** The host being edited in the side panel (`id` undefined for a new one). */
  /** `copyOf`: a duplicate not saved yet, which takes that host's saved secrets. */
  editing: undefined as { id?: string; copyOf?: string; data: HostData } | undefined,
  tabs: [] as Tab[],
  /** `home` or a tab id. */
  active: "home" as "home" | number,
  editingSnippet: undefined as { id?: string; data: SnippetData } | undefined,
  prompts: [] as HostKeyPrompt[],
  /** A paste the core held back for the user to confirm: its line breaks would run it line by line. */
  heldPaste: undefined as { session: number; text: string } | undefined,
  sync: { configured: false, state: "idle" as "idle" | "running" | "done" | "error", message: undefined as string | undefined, at: 0 },
  /** The buckets the vault syncs with, by provider: each holds the whole vault, a backup of the other. */
  syncTargets: {} as Partial<Record<SyncProvider, SyncSettings>>,
  settingsOpen: false,
  agentInstall: {} as Record<string, AgentInstall>,
  /** The security audit: what it may run, the last report and the run in progress per host, and the host whose report is open. */
  auditSettings: { enabled: false, categories: {}, sudo: false, cve: false, probe: false } as AuditSettings,
  audits: {} as Record<string, AuditReport>,
  auditRuns: {} as Record<string, AuditRun>,
  auditOpen: undefined as string | undefined,
  appearance: { fontFamily: "Cascadia Mono", fontSize: 13, theme: "termio", cursor: "block", padding: 6, shell: "" } as Appearance,
  /** The font picker's choices: the built-in catalog and the monospace families installed here; empty until read. */
  fonts: [] as FontEntry[],
  /** Catalog fonts being installed (or whose install failed), by name. */
  fontInstall: {} as Record<string, FontInstall>,
  paletteOpen: false,
  /** An error nothing else handled, shown in a dialog instead of closing the app. */
  fault: undefined as { message: string; detail: string } | undefined,
  /** The pane or tab being dragged, and the drop zone under the pointer ("<session>:<zone>", "tab:<id>", "new"). */
  drag: undefined as DragSource | undefined,
  dropZone: undefined as string | undefined,
  /** The terminal search bar, over the pane of `session`. */
  termSearch: undefined as { session: number; query: string; count: number } | undefined,
  paletteQuery: "",
  /** Android: the vault password is sealed here and a fingerprint unlocks it. */
  fingerprint: false,
  /** Where downloads go and what opens a file to edit. */
  transferSettings: { download: "ask", folder: "", editor: "" } as TransferSettings,
  /** An upload or download whose file already exists at the target: the dialog asks what to do. */
  uploadConflict: undefined as UploadConflict | undefined,
});

/** Native file pickers, provided by the app handle once the window is up. */
export const dialogs = {
  open: async (): Promise<string[]> => [],
  save: async (_name: string): Promise<string | undefined> => undefined,
  /** One file to read, e.g. another program's export. */
  pick: async (_title: string, _filters: { name: string; extensions: string[] }[]): Promise<string | undefined> => undefined,
  /** One folder, e.g. where downloads go. */
  folder: async (_title: string): Promise<string | undefined> => undefined,
  /** Moves the keyboard focus to a node by id (on Android a text field brings up the soft keyboard). */
  focus: (_id: string): void => {},
  /** Takes the keyboard focus from node `id`, when it has it. */
  blur: (_id: string): void => {},
};

let render: () => void = () => {};
export function setRenderer(next: () => void): void {
  render = () => {
    next();
    syncKeepAlive();
  };
}

const ANDROID = (process.platform as string) === "android";

/**
 * Android freezes an app in the background, and its sessions drop. While any is open a
 * foreground service with a notification ("2 sessions open") keeps the process running.
 */
let keptText = "";
let keptAlive: KeepAlive | undefined;
function syncKeepAlive(): void {
  if (!ANDROID) return;
  const terminals = Object.values(ui.sessions).filter(info => info.status !== "closed").length;
  const files = ui.tabs.filter(tab => tab.kind === "files").length;
  const open = terminals + files;
  const text = open === 0 ? "" : t("{what} open", { what: [terminals ? plural(terminals, "{count} session", "{count} sessions") : "", files ? plural(files, "{count} file browser", "{count} file browsers") : ""].filter(Boolean).join(", ") });
  if (text === keptText) return;
  keptText = text;
  const report = (result: { error?: string }) => { if (result.error) console.warn("[termio] keepAlive", result.error); };
  if (!text) {
    void keptAlive?.release();
    keptAlive = undefined;
  } else if (keptAlive) {
    void keptAlive.update({ title: t("Termio is connected"), text }).then(report, () => {});
  } else {
    keptAlive = keepAlive({ title: t("Termio is connected"), text });
    void keptAlive.result.then(report, () => {});
  }
}

// --- Fingerprint unlock (Android) ------------------------------------------------------------

/** The password the vault was last opened with, while it is open: enabling fingerprint unlock seals it. */
let openedWith: string | undefined;

/** Where the vault password is sealed for fingerprint unlock (the Android Keystore, through Tarve). */
const UNLOCK_ALIAS = "termio.unlock";

/** Fingerprint (or device PIN) checks, provided by the app handle once the window is up. */
export const biometrics = {
  authenticate: async (_reason: string): Promise<{ supported: boolean; success: boolean; error?: string }> => ({ supported: false, success: false }),
};

function unlockSaved(): boolean {
  if (!ANDROID) return false;
  try { return secureStore.has(UNLOCK_ALIAS); } catch { return false; }
}

/** The vault password is sealed on this device and a fingerprint opens it. */
export function fingerprintEnabled(): boolean {
  return ui.fingerprint;
}

export async function unlockWithFingerprint(): Promise<void> {
  const check = await biometrics.authenticate(t("Unlock Termio"));
  if (!check.success) {
    if (check.error) { ui.error = check.error; render(); }
    return;
  }
  const sealed = await secureStore.open(UNLOCK_ALIAS).catch((error: unknown) => ({ supported: true, error: message(error), data: undefined }));
  if (!sealed.data) {
    if (sealed.error) { ui.error = sealed.error; }
    return render();
  }
  await unlockVault(new TextDecoder().decode(sealed.data));
  if (ui.phase !== "ready") {
    // The password changed elsewhere (a synced vault): the sealed one is useless now.
    await secureStore.delete(UNLOCK_ALIAS).catch(() => undefined);
    ui.fingerprint = false;
    ui.error = t("The saved password no longer opens the vault: type it once to unlock.");
    render();
  }
}

export async function setFingerprint(on: boolean): Promise<void> {
  if (!on) {
    await secureStore.delete(UNLOCK_ALIAS).catch(() => undefined);
    ui.fingerprint = false;
    return render();
  }
  if (!openedWith) return toast(t("Lock and unlock the vault with its password once, then turn this on"), "error");
  const check = await biometrics.authenticate(t("Turn on fingerprint unlock"));
  if (!check.success) return toast(check.supported ? check.error ?? t("Not confirmed") : t("This device has no fingerprint or screen lock"), "error");
  const saved = await secureStore.seal(UNLOCK_ALIAS, openedWith).catch((error: unknown) => ({ supported: true, error: message(error) }));
  if (!saved.supported || saved.error) return toast(saved.error ?? t("Could not save"), "error");
  ui.fingerprint = true;
  render();
}
export function refresh(): void {
  render();
}

/** A short note in the corner. The same text replaces itself instead of stacking; successes leave sooner. */
export function toast(text: string, tone: "ok" | "error" = "ok"): void {
  showToast(text, { tone, id: text, duration: tone === "ok" ? 2500 : 6000 });
}

const sources: Record<string, Key> = {
  render: "while drawing the window",
  "event-handler": "while handling a click or key",
  listener: "in an event listener",
  hotkey: "in a shortcut",
  "file-dialog": "in the file dialog",
  request: "in a request",
  native: "in the window",
  plugin: "in the Termio core",
  rejection: "in a background task",
  exception: "in a background task",
  process: "in a background task",
};

/**
 * Shows an error nothing else caught in a dialog: the app keeps running and the person can read,
 * copy or dismiss it. Repeats of the open error are ignored so a failing render cannot loop.
 */
export function reportFault(error: unknown, where?: string): void {
  const text = message(error) || t("Unknown error");
  const stack = error instanceof Error && error.stack ? error.stack : text;
  console.error(`[termio] ${where ?? "error"}`, error);
  if (ui.fault?.message === text) return;
  ui.fault = { message: text, detail: `${where ? `${t("Where: {place}", { place: sources[where] ? t(sources[where]!) : where })}\n` : ""}${stack}` };
  try { render(); } catch { /* the dialog shows on the next frame */ }
}

export function dismissFault(): void {
  ui.fault = undefined;
  render();
}

function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  // The core prefixes the op name; the person reading it does not need it.
  return text.replace(/^[a-z.]+: /, "");
}

/** Runs a core action, turning its failure into `ui.error` instead of an exception. */
function attempt<T>(action: () => T): T | undefined {
  try {
    ui.error = undefined;
    return action();
  } catch (error) {
    ui.error = message(error);
    return undefined;
  } finally {
    render();
  }
}

/** As `attempt`, with the request run off the UI thread (saves, bucket round trips). */
async function attemptAsync<T = Record<string, unknown>>(request: { op: string } & Record<string, unknown>): Promise<T | undefined> {
  ui.error = undefined;
  try {
    return await core().callAsync<T>(request);
  } catch (error) {
    ui.error = message(error);
    return undefined;
  } finally {
    render();
  }
}

// --- Vault ---------------------------------------------------------------------------------

export function loadStatus(): void {
  const status = core().call<{ exists: boolean; unlocked: boolean; path: string; syncConfigured: boolean }>({ op: "vault.status" });
  ui.sync.configured = status.syncConfigured;
  if (status.unlocked) {
    ui.phase = "ready";
    loadAppearance();
    reload();
    loadDevice();
  } else {
    ui.phase = status.exists ? "locked" : "create";
  }
  ui.fingerprint = unlockSaved();
}

export async function createVault(password: string, confirm: string): Promise<void> {
  if (password !== confirm) {
    ui.error = t("The two passwords differ.");
    return render();
  }
  if (await attemptAsync({ op: "vault.create", password }) !== undefined) {
    openedWith = password;
    enterVault();
  }
}

export async function unlockVault(password: string): Promise<void> {
  if (await attemptAsync({ op: "vault.unlock", password }) !== undefined) {
    openedWith = password;
    enterVault();
  }
}

export async function joinVault(password: string, r2: SyncForm): Promise<void> {
  const joined = await attemptAsync<{ pulled: number }>({ op: "vault.join", password, ...r2 });
  if (joined) {
    openedWith = password;
    enterVault();
    toast(t("Joined the synced vault: {count} items", { count: joined.pulled }));
  }
}

/** A first vault that lives in an empty bucket from the start: created here, then synced up. */
export async function createSyncedVault(password: string, confirm: string, r2: SyncForm): Promise<void> {
  await createVault(password, confirm);
  if (ui.phase === "ready") void configureSync(r2);
}

/** The vault names in a bucket; undefined when the listing failed (reason in ui.error). */
export async function listVaults(r2: SyncForm): Promise<string[] | undefined> {
  return (await attemptAsync<{ vaults: string[] }>({ op: "sync.vaults", ...r2 }))?.vaults;
}

function enterVault(): void {
  ui.phase = "ready";
  loadAppearance();
  const status = core().call<{ syncConfigured: boolean }>({ op: "vault.status" });
  ui.sync.configured = status.syncConfigured;
  reload();
  loadDevice();
}

export function lockVault(): void {
  for (const tab of [...ui.tabs]) closeTab(tab.id);
  // Sealed with the vault's key: written before the key goes.
  device.flush();
  device.forget();
  core().call({ op: "vault.lock" });
  openedWith = undefined;
  Object.assign(ui, { phase: "locked", hosts: [], keys: [], known: [], editing: undefined, active: "home", prompts: [], heldPaste: undefined, audits: {}, auditRuns: {}, auditOpen: undefined });
  render();
}

export function reload(): void {
  const list = <T,>(kind: string) => core().call<{ records: VaultRecord<T>[] }>({ op: "records.list", kind }).records;
  ui.hosts = withConnected(list<HostData>("host"));
  ui.keys = list<KeyData>("key");
  ui.known = list<KnownHostData>("known_host");
  ui.snippets = list<SnippetData>("snippet");
  loadAudit(list);
  loadTransferSettings(list);
  loadNameFilters(list);
  loadShortcuts(list);
  loadMonitorSettings(list);
  const targets = core().call<Record<SyncProvider, VaultRecord<SyncSettings> | null>>({ op: "sync.settings" });
  ui.syncTargets = {};
  for (const provider of ["r2", "s3"] as const) {
    const data = targets[provider]?.data;
    if (data) ui.syncTargets[provider] = data;
  }
  render();
}

/**
 * Reads what this device keeps apart from the vault (device.ts) once the vault is open, off the UI
 * thread; a failed read is tried again on the next change.
 */
function loadDevice(): void {
  void device.load(saved => {
    loadFolderHistory(saved.folders);
    loadCommandUse(saved.commands);
    connected.last = { ...saved.connected };
    ui.hosts = withConnected(ui.hosts);
    render();
  });
}

// --- Hosts ---------------------------------------------------------------------------------

export function newHost(prefill: Partial<HostData> = {}): void {
  ui.editing = { data: { name: "", address: "", port: 22, user: "", group: "", color: "slate", ...prefill } };
  ui.error = undefined;
  render();
}

export function editHost(id: string): void {
  const host = ui.hosts.find(record => record.id === id);
  if (host) ui.editing = { id, data: { ...host.data } };
  ui.error = undefined;
  render();
}

/** Opens the editor on an unsaved copy; saving it copies the password and passphrase in the core. */
export function duplicateHost(id: string): void {
  const host = ui.hosts.find(record => record.id === id);
  if (!host) return;
  const { lastConnected: _, ...data } = host.data;
  ui.editing = { copyOf: id, data: { ...data, name: t("{name} (copy)", { name: data.name }) } };
  ui.error = undefined;
  render();
}

export function saveHost(): void {
  const editing = ui.editing;
  if (!editing) return;
  const data = { ...editing.data, name: editing.data.name.trim(), address: editing.data.address.trim() };
  if (!data.address) {
    ui.error = t("A host needs an address.");
    return render();
  }
  if (!data.name) data.name = data.address;
  // An empty password field means "keep the stored one".
  if (!data.password) delete data.password;
  const secretsFrom = editing.id ? undefined : editing.copyOf;
  void attemptAsync<VaultRecord<HostData>>({ op: "records.put", kind: "host", id: editing.id, secretsFrom, data }).then(saved => {
    if (!saved) return;
    if (ui.editing === editing) ui.editing = undefined;
    reload();
  });
}

export function removeHost(id: string): void {
  void attemptAsync({ op: "records.remove", id }).then(removed => {
    if (removed === undefined) return;
    if (ui.editing?.id === id) ui.editing = undefined;
    reload();
  });
}

/** A server `~/.ssh/config` names, as the core parsed it. */
export interface SshConfigHost {
  name: string;
  address: string;
  user?: string;
  port?: number;
  identityFile?: string;
  jump?: string;
}

/** Where hosts can be imported from. */
export type ImportSource = "sshConfig" | "filezilla" | "termius";

/** A host another program saved, as a scan reports it: its password stays in the core. */
export interface ImportHost extends SshConfigHost {
  key: string;
  group?: string;
  hasPassword: boolean;
  /** The program keeps a private key for this host in its own store (Termius). */
  hasKey?: boolean;
  /** The vault already has a host at this address. */
  exists: boolean;
}

export interface ImportScan {
  source: string;
  path: string;
  hosts: ImportHost[];
  /** Entries left out because they are not SSH (FTP sites, Telnet rows). */
  skipped: number;
}

/** The hosts in `~/.ssh/config`; undefined when it could not be read (reason in ui.error). */
export function scanSshConfig(): SshConfigHost[] | undefined {
  return attempt(() => core().call<{ hosts: SshConfigHost[] }>({ op: "import.sshConfig" }))?.hosts;
}

/** Reads another program's hosts: `~/.ssh/config`, FileZilla's Site Manager or Termius' own data. */
export function scanImport(source: ImportSource): Promise<ImportScan | undefined> {
  return attemptAsync<ImportScan>({ op: "import.scan", source });
}

/** Saves the chosen hosts, with their keys when asked, under the "Imported" group. */
export async function importSshHosts(hosts: SshConfigHost[], importKeys: boolean): Promise<void> {
  const imported = await attemptAsync<{ imported: number }>({ op: "import.apply", hosts, importKeys });
  if (!imported) return;
  reload();
  toast(plural(imported.imported, "Imported {count} host from {from}", "Imported {count} hosts from {from}", { from: "~/.ssh/config" }));
}

/** Saves hosts of the last scan by key, with their passwords, in their own groups (or "Imported"). */
export async function importScanned(keys: string[], importKeys: boolean, from: string): Promise<void> {
  const imported = await attemptAsync<{ imported: number }>({ op: "import.apply", keys, importKeys });
  if (!imported) return;
  reload();
  toast(plural(imported.imported, "Imported {count} host from {from}", "Imported {count} hosts from {from}", { from }));
}

/** `user@host:port`, `host:port` or `host`. */
export function parseQuickConnect(text: string): Partial<HostData> | undefined {
  const match = /^\s*(?:([^@\s]+)@)?(\[[^\]]+\]|[^:\s]+)(?::(\d{1,5}))?\s*$/.exec(text);
  if (!match) return undefined;
  return { user: match[1] ?? "", address: match[2]!.replace(/^\[|\]$/g, ""), port: match[3] ? Number(match[3]) : 22 };
}

// --- Tabs and panes ------------------------------------------------------------------------

let nextTab = 1;

/**
 * The shell a local tab runs. The setting syncs with the vault, so a Windows choice
 * (pwsh.exe) reaches Android and Linux too: there it falls back to the system default.
 */
function localShell(): string | undefined {
  const shell = ui.appearance.shell;
  if (!shell) return undefined;
  return process.platform === "win32" || !/\.exe$/i.test(shell) ? shell : undefined;
}

function newSession(host: VaultRecord<HostData> | undefined): number | undefined {
  const opened = attempt(() => host ? core().call<{ id: number }>({ op: "ssh.open", host: host.id }) : core().call<{ id: number }>({ op: "session.open", kind: "local", ...(localShell() ? { program: localShell() } : {}) }));
  if (!opened) {
    toast(ui.error ?? t("Could not open the session"), "error");
    return undefined;
  }
  ui.sessions[opened.id] = { session: opened.id, title: host?.data.name ?? "Local", host: host?.id, status: host ? "connecting" : "connected", forwards: [] };
  if (host) {
    noteConnected(host.id);
    ui.hosts = withConnected(ui.hosts);
  }
  return opened.id;
}

function openTab(host: VaultRecord<HostData> | undefined): void {
  const session = newSession(host);
  if (session === undefined) return;
  const tab: Tab = { id: nextTab++, kind: "terminal", panes: [session], direction: "row", focus: session };
  ui.tabs.push(tab);
  ui.active = tab.id;
  render();
}

export function connect(hostId: string): void {
  const host = ui.hosts.find(record => record.id === hostId);
  if (host) openTab(host);
}

export function openLocal(): void {
  openTab(undefined);
}

export function activeTab(): Tab | undefined {
  return ui.tabs.find(tab => tab.id === ui.active);
}

/** The session that should get the keyboard: the focused pane of the tab on screen. */
export function focusedSession(): number | undefined {
  const tab = activeTab();
  return tab?.kind === "terminal" ? tab.focus : undefined;
}

/** Opens another pane in the current tab, on the same host as the focused one. */
export function split(direction: "row" | "column"): void {
  const tab = activeTab();
  if (!tab || tab.kind !== "terminal" || tab.panes.length >= 4) return;
  const current = ui.sessions[tab.focus];
  const host = current?.host ? ui.hosts.find(record => record.id === current.host) : undefined;
  const session = newSession(host);
  if (session === undefined) return;
  if (tab.panes.length === 1) tab.direction = direction;
  tab.panes.splice(tab.panes.indexOf(tab.focus) + 1, 0, session);
  tab.focus = session;
  render();
}

export function focusPane(session: number): void {
  const tab = ui.tabs.find(item => item.panes.includes(session));
  if (tab && tab.focus !== session) {
    tab.focus = session;
    render();
  }
}

function endSession(session: number): void {
  // A search bar outliving its pane would keep taking every key typed anywhere.
  if (ui.termSearch?.session === session) closeTermSearch();
  try { core().call({ op: "session.close", id: session }); } catch { /* already gone */ }
  delete ui.sessions[session];
  ui.prompts = ui.prompts.filter(prompt => prompt.session !== session);
  if (ui.heldPaste?.session === session) ui.heldPaste = undefined;
}

/** Closes one pane; the tab goes with its last pane. */
export function closePane(session: number): void {
  const tab = ui.tabs.find(item => item.panes.includes(session));
  endSession(session);
  if (!tab) return render();
  const index = tab.panes.indexOf(session);
  tab.panes.splice(index, 1);
  if (tab.panes.length === 0) return closeTab(tab.id);
  if (tab.focus === session) tab.focus = tab.panes[Math.max(0, index - 1)]!;
  render();
}

export function closeTab(id: number): void {
  const index = ui.tabs.findIndex(tab => tab.id === id);
  if (index < 0) return;
  const [tab] = ui.tabs.splice(index, 1);
  for (const session of tab!.panes) endSession(session);
  if (tab!.files) closeTransfers(tab!.files);
  if (tab!.files) try { core().call({ op: "sftp.close", id: tab!.files.id }); } catch { /* gone */ }
  if (tab!.files) unwatchEdits(tab!.files.id);
  if (ui.active === id) ui.active = ui.tabs[Math.min(index, ui.tabs.length - 1)]?.id ?? "home";
  render();
}

// --- Dragging panes and tabs ---------------------------------------------------------------

export type DragSource = { kind: "pane"; session: number } | { kind: "tab"; id: number };
export type DropZone = "left" | "right" | "top" | "bottom" | "center";
const MAX_PANES = 4;

export function startDrag(source: DragSource): void {
  ui.drag = source;
  ui.dropZone = undefined;
  render();
}

export function endDrag(): void {
  if (!ui.drag && !ui.dropZone) return;
  ui.drag = undefined;
  ui.dropZone = undefined;
  render();
}

export function hoverDrop(zone: string | undefined): void {
  if (ui.dropZone === zone) return;
  ui.dropZone = zone;
  render();
}

/** The sessions a drag carries: one pane, or every pane of a terminal tab. */
function carried(source: DragSource): number[] | undefined {
  if (source.kind === "pane") return ui.tabs.some(tab => tab.panes.includes(source.session)) ? [source.session] : undefined;
  const tab = ui.tabs.find(item => item.id === source.id);
  return tab?.kind === "terminal" ? [...tab.panes] : undefined;
}

/** Takes sessions out of their tabs without ending them; a tab left without panes goes. */
function lift(sessions: number[]): void {
  for (const tab of [...ui.tabs]) {
    if (tab.kind !== "terminal") continue;
    const kept = tab.panes.filter(session => !sessions.includes(session));
    if (kept.length === tab.panes.length) continue;
    tab.panes = kept;
    if (kept.length === 0) ui.tabs.splice(ui.tabs.indexOf(tab), 1);
    else if (!kept.includes(tab.focus)) tab.focus = kept[0]!;
  }
}

function takeDrag(): DragSource | undefined {
  const source = ui.drag;
  ui.drag = undefined;
  ui.dropZone = undefined;
  return source;
}

/**
 * Drops the dragged pane or tab on a pane: an edge puts it beside that pane (splitting the tab
 * that way when the pane is alone), the centre swaps two panes or adds a whole tab after it.
 */
export function dropOnPane(target: number, zone: DropZone): void {
  const source = takeDrag();
  const moving = source && carried(source);
  const tab = ui.tabs.find(item => item.panes.includes(target));
  if (!source || !moving || !tab || moving.includes(target)) return render();
  if (zone === "center" && source.kind === "pane") {
    const from = ui.tabs.find(item => item.panes.includes(source.session))!;
    from.panes[from.panes.indexOf(source.session)] = target;
    tab.panes[tab.panes.indexOf(target)] = source.session;
    if (from !== tab && from.focus === source.session) from.focus = target;
    tab.focus = source.session;
    ui.active = tab.id;
    return render();
  }
  const staying = tab.panes.filter(session => !moving.includes(session));
  if (staying.length + moving.length > MAX_PANES) {
    toast(t("A tab holds at most {count} panes", { count: MAX_PANES }), "error");
    return;
  }
  lift(moving);
  if (tab.panes.length === 1 && zone !== "center") tab.direction = zone === "left" || zone === "right" ? "row" : "column";
  const at = tab.panes.indexOf(target);
  tab.panes.splice(zone === "left" || zone === "top" ? at : at + 1, 0, ...moving);
  tab.focus = moving[0]!;
  ui.active = tab.id;
  render();
}

/** Drops on a tab button: a tab moves to that place in the bar, a pane joins that tab. */
export function dropOnTab(id: number): void {
  const source = takeDrag();
  const target = ui.tabs.find(tab => tab.id === id);
  if (!source || !target) return render();
  if (source.kind === "tab") {
    const from = ui.tabs.findIndex(tab => tab.id === source.id);
    if (from < 0 || source.id === id) return render();
    const [moved] = ui.tabs.splice(from, 1);
    ui.tabs.splice(ui.tabs.indexOf(target), 0, moved!);
    return render();
  }
  if (target.kind !== "terminal" || target.panes.includes(source.session)) return render();
  if (target.panes.length >= MAX_PANES) {
    toast(t("A tab holds at most {count} panes", { count: MAX_PANES }), "error");
    return;
  }
  lift([source.session]);
  target.panes.push(source.session);
  target.focus = source.session;
  ui.active = target.id;
  render();
}

/** Drops on the free end of the tab bar: a pane becomes a tab of its own, a tab goes last. */
export function dropOnNewTab(): void {
  const source = takeDrag();
  if (!source) return render();
  if (source.kind === "tab") {
    const from = ui.tabs.findIndex(tab => tab.id === source.id);
    if (from >= 0) ui.tabs.push(...ui.tabs.splice(from, 1));
    return render();
  }
  const owner = ui.tabs.find(tab => tab.panes.includes(source.session));
  if (!owner || owner.panes.length === 1) return render();
  lift([source.session]);
  const tab: Tab = { id: nextTab++, kind: "terminal", panes: [source.session], direction: "row", focus: source.session };
  ui.tabs.splice(ui.tabs.indexOf(owner) + 1, 0, tab);
  ui.active = tab.id;
  render();
}

/** Replaces a finished pane's session with a fresh one to the same host. */
export function reconnect(session: number): void {
  const info = ui.sessions[session];
  const tab = ui.tabs.find(item => item.panes.includes(session));
  const host = info?.host ? ui.hosts.find(record => record.id === info.host) : undefined;
  if (!tab || !host) return;
  const fresh = newSession(host);
  if (fresh === undefined) return;
  endSession(session);
  tab.panes[tab.panes.indexOf(session)] = fresh;
  if (tab.focus === session) tab.focus = fresh;
  render();
}

export function activate(target: "home" | number): void {
  // The search bar belongs to a pane: another tab on screen closes it.
  const search = ui.termSearch;
  if (search && !ui.tabs.find(tab => tab.id === target)?.panes.includes(search.session)) closeTermSearch();
  ui.active = target;
  render();
}

export function cycleTabs(step: 1 | -1): void {
  const order: ("home" | number)[] = ["home", ...ui.tabs.map(tab => tab.id)];
  const index = order.indexOf(ui.active);
  activate(order[(index + step + order.length) % order.length]!);
}

export function tabTitle(tab: Tab): string {
  if (tab.kind === "files") return t("Files · {host}", { host: ui.hosts.find(host => host.id === tab.files?.host)?.data.name ?? t("host") });
  const titles = tab.panes.map(session => {
    const info = ui.sessions[session];
    return (info?.host ? ui.hosts.find(host => host.id === info.host)?.data.name : undefined) ?? info?.title ?? "…";
  });
  return titles.length > 1 ? `${titles[0]} +${titles.length - 1}` : titles[0] ?? "…";
}

/**
 * The dialog closes at once; the answer (a vault write) and the reload block the UI thread, so
 * they run a frame later — otherwise the click shows nothing and invites a second one.
 */
export function answerHostKey(request: number, trust: boolean): void {
  if (!ui.prompts.some(prompt => prompt.request === request)) return;
  ui.prompts = ui.prompts.filter(prompt => prompt.request !== request);
  render();
  setTimeout(() => {
    try { core().call({ op: "hostkey.answer", request, trust, remember: true }); } catch { /* answered elsewhere */ }
    if (trust) reload();
  }, 50);
}

// --- Snippets ------------------------------------------------------------------------------

/** Types a snippet into the focused pane and runs it. */
export function runSnippet(id: string, session = focusedSession()): void {
  const snippet = ui.snippets.find(record => record.id === id);
  if (!snippet) return;
  if (session === undefined) return toast(t("Open a terminal first"), "error");
  const none = { shiftKey: false, altKey: false, ctrlKey: false, metaKey: false };
  // Line by line, each followed by Enter, so a multi-line snippet runs as typed.
  const lines = snippet.data.command.replace(/\r\n?/g, "\n").split("\n");
  lines.forEach((line, index) => {
    for (const ch of line) core().key(session, { ...none, phase: "down", key: ch });
    if (index < lines.length - 1 || line.length) core().key(session, { ...none, phase: "down", key: "Enter" });
  });
}

/** Runs a snippet in every pane of the current tab at once. */
export function broadcastSnippet(id: string): void {
  const tab = activeTab();
  if (!tab || tab.kind !== "terminal") return toast(t("Open a terminal first"), "error");
  for (const session of tab.panes) runSnippet(id, session);
}

export function editSnippet(id?: string): void {
  const record = id ? ui.snippets.find(snippet => snippet.id === id) : undefined;
  ui.editingSnippet = { id, data: record ? { ...record.data } : { name: "", command: "" } };
  ui.error = undefined;
  render();
}

export function saveSnippet(): void {
  const editing = ui.editingSnippet;
  if (!editing) return;
  if (!editing.data.command.trim()) {
    ui.error = t("A snippet needs a command.");
    return render();
  }
  const data = { name: editing.data.name.trim() || editing.data.command.trim().split("\n")[0]!.slice(0, 40), command: editing.data.command };
  void attemptAsync({ op: "records.put", kind: "snippet", id: editing.id, data }).then(saved => {
    if (saved === undefined) return;
    if (ui.editingSnippet === editing) ui.editingSnippet = undefined;
    reload();
  });
}

// --- Files (SFTP) --------------------------------------------------------------------------

let nextRequest = 1;
const pending = new Map<number, (event: { ok: boolean; value?: unknown; error?: string }) => void>();

/** Requests whose progress shows elsewhere: the transfers panel and the search dialog. */
const OWN_PROGRESS = new Set(["sftp.upload", "sftp.download", "sftp.search"]);

function sftpRequest<T>(op: string, args: Record<string, unknown>, request = nextRequest++): Promise<T> {
  const sent = new Promise<T>((resolve, reject) => {
    pending.set(request, event => event.ok ? resolve(event.value as T) : reject(new Error(event.error)));
    try {
      core().call({ op, request, ...args });
    } catch (error) {
      pending.delete(request);
      reject(error);
    }
  });
  const files = OWN_PROGRESS.has(op) ? undefined : filesById(args.id as number);
  if (!files) return sent;
  files.pending = (files.pending ?? 0) + 1;
  render();
  return sent.finally(() => {
    files.pending! -= 1;
    render();
  });
}

export function openFiles(hostId: string): void {
  const opened = attempt(() => core().call<{ id: number }>({ op: "sftp.open", host: hostId }));
  if (!opened) return toast(ui.error ?? t("Could not open files"), "error");
  const tab: Tab = { id: nextTab++, kind: "files", panes: [], direction: "row", focus: 0, files: { id: opened.id, host: hostId, state: "connecting", path: "", entries: [], loading: false, transfers: [] } };
  restoreTransfers(tab.files!, takeKept(hostId));
  ui.tabs.push(tab);
  ui.active = tab.id;
  keepQueue(tab.files!);
  render();
}

function filesById(id: number): FilesInfo | undefined {
  return ui.tabs.find(tab => tab.files?.id === id)?.files;
}

export function joinPath(dir: string, name: string): string {
  return name === ".." ? dir.replace(/\/[^/]+\/?$/, "") || "/" : `${dir.replace(/\/$/, "")}/${name}`;
}

/** Lists a remote folder; a failure is shown as `failure` words it, else as the error alone. */
export async function browse(files: FilesInfo, path: string, failure?: (error: string) => string): Promise<void> {
  files.loading = true;
  files.target = path;
  render();
  try {
    files.entries = await sftpRequest<RemoteEntry[]>("sftp.list", { id: files.id, path });
    if (path !== files.path) void noteFolder("remote", path);
    files.path = path;
  } catch (error) {
    toast(failure ? failure(message(error)) : message(error), "error");
  } finally {
    files.loading = false;
    // A later browse owns the target now.
    if (files.target === path) files.target = undefined;
    render();
  }
}

let nextTransfer = 1;
/** Who waits for a queued transfer's outcome: true once the file arrived. */
const waiters = new Map<number, (ok: boolean) => void>();

/** Lists a transfer in the panel and queues it; resolves once it ends, true when the file arrived. */
function enqueue(files: FilesInfo, direction: "up" | "down", name: string, args: Transfer["args"], total?: number, edit?: Transfer["edit"]): Promise<boolean> {
  const entry: Transfer = { id: nextTransfer++, name, direction, total, done: 0, state: "queued", args, edit };
  claimLocal(entry, true);
  files.transfers.unshift(entry);
  // A new transfer brings the panel back, so its progress is never hidden.
  files.transfersOpen = true;
  const outcome = new Promise<boolean>(resolve => waiters.set(entry.id, resolve));
  pump(files);
  keepQueue(files);
  render();
  return outcome;
}

/** A transfer kept across restarts: what it takes to list it and run it again. */
export interface SavedTransfer {
  name: string;
  direction: Transfer["direction"];
  total?: number;
  /** `running` was cut short by the app or its browser closing. */
  state: "queued" | "running" | "error";
  /** The bytes it had when saved: more than its offset means it wrote some of its file. */
  done: number;
  message?: string;
  args: Transfer["args"];
}

/** The transfers still to do or to retry; a download to edit is not, its copy is gone with the app. */
export function unfinishedTransfers(transfers: readonly Transfer[]): SavedTransfer[] {
  return transfers.flatMap(entry => entry.edit || (entry.state !== "queued" && entry.state !== "running" && entry.state !== "error") ? [] : [{ name: entry.name, direction: entry.direction, total: entry.total, state: entry.state, done: entry.done, message: entry.message, args: { ...entry.args } }]);
}

/** The unfinished transfers of browsers closed while another on their host stayed open, by host. */
const parked = new Map<string, SavedTransfer[]>();

/** File browsers closed: a walk that queues into one stops, and nothing more is queued there. */
const closedBrowsers = new Set<number>();

/**
 * A browser closes: its unfinished transfers are kept, as they are now, for its host's next
 * browser, and its downloads keep their local paths claimed until then; whoever waits on them,
 * or on its conflict questions, hears they will not run here.
 */
function closeTransfers(files: FilesInfo): void {
  closedBrowsers.add(files.id);
  const kept = unfinishedTransfers(files.transfers);
  if (kept.length) parked.set(files.host, [...(parked.get(files.host) ?? []), ...kept]);
  const claiming = files.transfers.filter(entry => claimants.has(entry.id));
  if (claiming.length) parkedClaims.set(files.host, [...(parkedClaims.get(files.host) ?? []), ...claiming]);
  for (const entry of files.transfers) {
    waiters.get(entry.id)?.(false);
    waiters.delete(entry.id);
  }
  dropConflicts(files.id);
  keepQueue(files);
}

/** The downloads of closed browsers still holding their claims, by host, until the host's next browser lists them. */
const parkedClaims = new Map<string, Transfer[]>();

/** Local paths downloads that are queued or running write to (as `pathKey` gives them), by how many. */
const claimedPaths = new Map<string, number>();
/** The transfers holding a claim in `claimedPaths`. */
const claimants = new Set<number>();

/** A download claims its local path while it is queued or running, so no other one is sent there. */
function claimLocal(entry: Transfer, on: boolean): void {
  if (entry.direction !== "down" || claimants.has(entry.id) === on) return;
  const key = pathKey(entry.args.local);
  const count = (claimedPaths.get(key) ?? 0) + (on ? 1 : -1);
  if (on) claimants.add(entry.id);
  else claimants.delete(entry.id);
  if (count > 0) claimedPaths.set(key, count);
  else claimedPaths.delete(key);
}

/** A local path as the disk tells paths apart: Windows and macOS ignore case. */
function pathKey(path: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path;
}

/**
 * The kept transfers a new browser on `host` lists: those its closed browsers left, else, with no
 * browser open on it, the queue saved by the last run. A browser still open keeps its own.
 */
export function takeKept(host: string, load: () => SavedTransfer[] = () => loadQueue(host)): SavedTransfer[] {
  const kept = parked.get(host);
  parked.delete(host);
  // The entries `restoreTransfers` makes of them claim the same paths again.
  for (const entry of parkedClaims.get(host) ?? []) claimLocal(entry, false);
  parkedClaims.delete(host);
  return kept ?? (ui.tabs.some(tab => tab.files?.host === host) ? [] : load());
}

/** What is saved for `host`: the unfinished transfers of its open browsers and of those closed. */
export function queueFor(host: string): SavedTransfer[] {
  return [...ui.tabs.flatMap(tab => tab.files?.host === host ? unfinishedTransfers(tab.files.transfers) : []), ...(parked.get(host) ?? [])];
}

/**
 * Kept queues are saved in the background, so a failure is logged rather than shown: `ui.error`
 * belongs to the form in front of the user, and the transfers themselves are not affected.
 */
function queueSaveFailed(error: unknown): void {
  console.error("[termio] could not save the transfer queue:", error);
}

function loadQueue(host: string): SavedTransfer[] {
  try {
    return core().call<{ transfers: SavedTransfer[] }>({ op: "sftp.queue.load", host }).transfers;
  } catch (error) {
    console.error("[termio] could not read the kept transfer queue:", error);
    return [];
  }
}

/** Hosts whose queue has a save waiting for its delay: at most one a second, however busy the queue. */
const queueSaves = new Map<string, ReturnType<typeof setTimeout>>();
const QUEUE_SAVE_DELAY = 1000;
/**
 * The last change of each host's queue not yet known to be written, numbered across hosts. The
 * number goes with the save: the core drops a save older than the last it wrote for the host.
 */
const queueChanges = new Map<string, number>();
let queueChange = 0;

function keepQueue(files: FilesInfo): void {
  const host = files.host;
  queueChanges.set(host, ++queueChange);
  if (queueSaves.has(host)) return;
  queueSaves.set(host, setTimeout(() => {
    queueSaves.delete(host);
    const change = queueChanges.get(host);
    Promise.resolve()
      .then(() => core().callAsync({ op: "sftp.queue.save", host, seq: change, transfers: queueFor(host) }))
      .then(() => { if (queueChanges.get(host) === change) queueChanges.delete(host); }, queueSaveFailed);
  }, QUEUE_SAVE_DELAY));
}

/** Saves at once every queue with a change not yet written, waiting or on its way: the app is ending. */
export function saveQueues(): void {
  for (const timer of queueSaves.values()) clearTimeout(timer);
  queueSaves.clear();
  for (const [host, change] of queueChanges) {
    try {
      core().call({ op: "sftp.queue.save", host, seq: change, transfers: queueFor(host) });
    } catch (error) {
      queueSaveFailed(error);
    }
  }
  queueChanges.clear();
}

/**
 * Lists kept transfers, newest first as they were. Those still to do wait, held, until resumed;
 * a download cut short after it wrote some of its file picks up where it stopped. A failed one
 * keeps its progress, so a retry resumes it too.
 */
export function restoreTransfers(files: FilesInfo, saved: readonly SavedTransfer[], size: (path: string) => number | undefined = localSize): void {
  for (const item of saved) {
    const entry: Transfer = { id: nextTransfer++, name: item.name, direction: item.direction, total: item.total, done: item.done ?? 0, state: item.state === "error" ? "error" : "queued", message: item.message, args: { ...item.args } };
    if (item.state === "running") entry.args.offset = resumeOffset(entry, size(entry.args.local));
    if (entry.state === "queued") Object.assign(entry, { held: true, done: entry.args.offset ?? 0 });
    claimLocal(entry, entry.state === "queued");
    files.transfers.push(entry);
  }
  if (saved.length) files.transfersOpen = true;
}

/** Lets the held transfers run. */
export function resumeHeld(files: FilesInfo): void {
  for (const entry of files.transfers) entry.held = undefined;
  pump(files);
  render();
}

/** A local file's size; none when it is not there. */
function localSize(path: string): number | undefined {
  return existsSync(path) ? statSync(path).size : undefined;
}

/**
 * Where a transfer starts when it runs again. A download that wrote some of its file goes on
 * after the bytes the file has (from the top when it is gone or bigger than the remote file);
 * anything else starts where it was planned to.
 */
export function resumeOffset(entry: Transfer, localBytes: number | undefined): number | undefined {
  if (entry.direction !== "down" || entry.done <= (entry.args.offset ?? 0)) return entry.args.offset;
  return localBytes !== undefined && localBytes <= (entry.total ?? Infinity) ? localBytes : 0;
}

function requeue(entry: Transfer): void {
  const offset = resumeOffset(entry, entry.direction === "down" ? localSize(entry.args.local) : undefined);
  Object.assign(entry, { state: "queued", done: offset ?? 0, args: { ...entry.args, offset }, message: undefined, started: undefined, finished: undefined });
  claimLocal(entry, true);
}

/** How many transfers of one browser run at once (Settings). */
export function concurrentTransfers(): number {
  return Math.max(1, ui.transferSettings.concurrent ?? DEFAULT_CONCURRENT);
}

/** Starts queued transfers, oldest first, while fewer than the limit run and the queue is not paused. */
function pump(files: FilesInfo): void {
  // Nothing starts before the connection is up (`sftp.ready` pumps), nor in a closed browser:
  // what that one still had waits, kept, for the host's next one.
  if (files.paused || files.state !== "ready" || !filesById(files.id)) return;
  let running = files.transfers.filter(item => item.state === "running").length;
  // The panel lists the newest first.
  for (const entry of [...files.transfers].reverse()) {
    if (running >= concurrentTransfers()) break;
    if (entry.state !== "queued" || entry.held) continue;
    running++;
    void run(files, entry);
  }
}

async function run(files: FilesInfo, entry: Transfer): Promise<void> {
  const request = nextRequest++;
  Object.assign(entry, { request, state: "running", done: entry.args.offset ?? 0, message: undefined, started: Date.now(), finished: undefined });
  keepQueue(files);
  render();
  try {
    const result = await sftpRequest<{ bytes: number }>(entry.direction === "up" ? "sftp.upload" : "sftp.download", { id: files.id, ...entry.args }, request);
    entry.done = result.bytes;
    entry.total = result.bytes;
    entry.state = "done";
  } catch (error) {
    const text = message(error);
    entry.state = text === "cancelled" ? "cancelled" : "error";
    entry.message = entry.state === "error" ? text : undefined;
  }
  entry.request = undefined;
  entry.finished = Date.now();
  waiters.get(entry.id)?.(entry.state === "done");
  waiters.delete(entry.id);
  // Its browser closed and parked it as it was, path claim included: this end changes nothing that is kept.
  if (closedBrowsers.has(files.id)) return;
  claimLocal(entry, false);
  // The folder shown is listed again once the last upload into it ends.
  const into = (item: Transfer) => item.direction === "up" && parentPath(item.args.remote) === files.path;
  if (entry.state === "done" && into(entry) && !files.transfers.some(item => into(item) && (item.state === "queued" || item.state === "running"))) void browse(files, files.path);
  pump(files);
  keepQueue(files);
  render();
}

/** The folder a remote path is in. */
export function parentPath(path: string): string {
  return path.replace(/\/[^/]*\/?$/, "") || "/";
}

/** Stops a running transfer or takes a queued one out of the queue. */
export function cancelTransfer(files: FilesInfo, entry: Transfer): void {
  if (entry.state === "queued") {
    entry.state = "cancelled";
    entry.finished = Date.now();
    claimLocal(entry, false);
    waiters.get(entry.id)?.(false);
    waiters.delete(entry.id);
  } else if (entry.state === "running" && entry.request !== undefined) {
    attempt(() => core().call({ op: "sftp.cancel", target: entry.request }));
  }
  keepQueue(files);
  render();
}

/** Queues a failed or cancelled transfer again; a download goes on from where it stopped. */
export function retryTransfer(files: FilesInfo, entry: Transfer): void {
  if (entry.state !== "error" && entry.state !== "cancelled") return;
  requeue(entry);
  pump(files);
  keepQueue(files);
  render();
}

export function retryFailed(files: FilesInfo): void {
  for (const entry of files.transfers) if (entry.state === "error" || entry.state === "cancelled") requeue(entry);
  pump(files);
  keepQueue(files);
  render();
}

export function cancelAll(files: FilesInfo): void {
  for (const entry of files.transfers) cancelTransfer(files, entry);
}

/** Takes finished transfers off the list: one, or every one in `states`. */
export function clearTransfers(files: FilesInfo, states: readonly Transfer["state"][], only?: Transfer): void {
  files.transfers = files.transfers.filter(entry => (only && entry !== only) || !states.includes(entry.state));
  keepQueue(files);
  render();
}

export function pauseTransfers(files: FilesInfo, paused: boolean): void {
  files.paused = paused;
  pump(files);
  render();
}

export function download(files: FilesInfo, entry: RemoteEntry, local: string): Promise<boolean> {
  return enqueue(files, "down", entry.name, { remote: joinPath(files.path, entry.name), local }, entry.size);
}

/** Sends a local file into the folder shown, or over `remote` when given. */
export function upload(files: FilesInfo, local: string, remote?: string): void {
  void enqueue(files, "up", baseName(local), { local, remote: remote ?? joinPath(files.path, baseName(local)) });
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop()!;
}

/** What a transfer does when its target already has a file of that name. */
export type ConflictAction = "overwrite" | "newer" | "size" | "sizeOrNewer" | "resume" | "rename" | "skip";

export const CONFLICT_ACTIONS: readonly ConflictAction[] = ["overwrite", "newer", "size", "sizeOrNewer", "resume", "rename", "skip"];

export interface FileFacts {
  size: number;
  /** Seconds since the epoch; 0 when unknown. */
  modified: number;
}

export interface UploadConflict {
  /** The file browser the transfer is for: closing it cancels the question. */
  browser: number;
  /** `up`: the remote file is the target; `down`: the local one. */
  direction: Transfer["direction"];
  local: string;
  remote: string;
  source: FileFacts;
  target: FileFacts;
  action: ConflictAction;
  /** The name a renamed transfer takes. */
  rename: string;
  /** Answer every later conflict the same way. */
  always: boolean;
  /** `always` lasts only for the files picked together, not for later transfers. */
  queueOnly: boolean;
}

export type ConflictAnswer = Pick<UploadConflict, "action" | "rename" | "always" | "queueOnly">;

/** Conflicts waiting for the dialog, in the order asked (other batches, other tabs); the first is shown. */
const conflicts: { conflict: UploadConflict; resolve: (answer: ConflictAnswer | undefined) => void }[] = [];

/** The setting that keeps "Always use this action" for transfers going `direction`. */
function conflictSetting(direction: Transfer["direction"]): "uploadConflict" | "downloadConflict" {
  return direction === "up" ? "uploadConflict" : "downloadConflict";
}

/**
 * Answers the dialog shown, or `undefined` to cancel the rest of its transfers; the next question
 * follows. "Always use this action", beyond the current queue, is saved here.
 */
export function answerConflict(answer: ConflictAnswer | undefined): void {
  const current = conflicts.shift();
  if (current && answer?.always && !answer.queueOnly) saveTransferSettings({ [conflictSetting(current.conflict.direction)]: answer.action });
  current?.resolve(answer);
  showNextConflict();
}

/** Shows the first waiting question; one whose direction got a saved action while it waited takes that action instead. */
function showNextConflict(): void {
  for (let next = conflicts[0]; next; next = conflicts[0]) {
    const saved = ui.transferSettings[conflictSetting(next.conflict.direction)];
    if (!saved || saved === "ask") break;
    conflicts.shift();
    next.resolve({ action: saved, rename: next.conflict.rename, always: false, queueOnly: false });
  }
  ui.uploadConflict = conflicts[0]?.conflict;
  render();
}

function askConflict(conflict: UploadConflict): Promise<ConflictAnswer | undefined> {
  return new Promise(resolve => {
    conflicts.push({ conflict, resolve });
    if (conflicts.length === 1) {
      ui.uploadConflict = conflict;
      render();
    }
  });
}

/** Cancels a closing browser's questions, shown or waiting their turn. */
function dropConflicts(browser: number): void {
  for (let index = conflicts.length - 1; index > 0; index--) {
    if (conflicts[index]!.conflict.browser === browser) conflicts.splice(index, 1)[0]!.resolve(undefined);
  }
  if (conflicts[0]?.conflict.browser === browser) answerConflict(undefined);
}

/** `name (1).ext`, `name (2).ext`… : the first that is not in `taken`. */
export function freeName(name: string, taken: ReadonlySet<string>): string {
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 1; ; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** What a transfer over an existing target does under `action`: the byte to start from, a new name, or none to skip it. */
export function planUpload(action: ConflictAction, source: FileFacts, target: FileFacts): { offset: number } | "rename" | undefined {
  const newer = source.modified > target.modified;
  const differs = source.size !== target.size;
  switch (action) {
    case "overwrite": return { offset: 0 };
    case "newer": return newer ? { offset: 0 } : undefined;
    case "size": return differs ? { offset: 0 } : undefined;
    case "sizeOrNewer": return differs || newer ? { offset: 0 } : undefined;
    // Resumes a copy that stopped short; one as big or bigger is not a part of this file.
    case "resume": return target.size < source.size ? { offset: target.size } : target.size === source.size ? undefined : { offset: 0 };
    case "rename": return "rename";
    case "skip": return undefined;
  }
}

/**
 * Sends local files into the folder shown, one after another. A file the folder already has
 * is answered by the saved choice, by the choice kept for these files, or by asking.
 */
export async function uploadFiles(files: FilesInfo, locals: string[], dir = files.path): Promise<void> {
  const batch: TransferBatch = { skipped: 0, stopped: false };
  await uploadInto(files, locals, dir, batch);
  if (batch.skipped) toast(plural(batch.skipped, "{count} file skipped", "{count} files skipped"));
}

/** The files picked together: the conflict answer kept for them, how many were skipped, and a cancel. */
export interface TransferBatch {
  kept?: ConflictAction;
  skipped: number;
  stopped: boolean;
}

/**
 * What to do with a file the target already has: the choice kept for the batch, the one saved in
 * Settings for this direction, or the dialog's answer. None when the dialog was cancelled, which
 * stops the batch.
 */
async function resolveConflict(batch: TransferBatch, conflict: Omit<UploadConflict, "action" | "always" | "queueOnly">): Promise<{ action: ConflictAction; rename: string } | undefined> {
  const saved = ui.transferSettings[conflictSetting(conflict.direction)];
  const kept = batch.kept ?? (saved && saved !== "ask" ? saved : undefined);
  if (kept) return { action: kept, rename: conflict.rename };
  const answer = await askConflict({ ...conflict, action: "overwrite", always: false, queueOnly: false });
  if (!answer) {
    batch.stopped = true;
    return undefined;
  }
  // Saved in Settings by `answerConflict` unless it is for the current queue only.
  if (answer.always) batch.kept = answer.action;
  return { action: answer.action, rename: answer.action === "rename" && answer.rename.trim() ? answer.rename.trim() : conflict.rename };
}

/** Uploads into `dir`; a local folder is made there and filled with what it holds. */
async function uploadInto(files: FilesInfo, locals: string[], dir: string, batch: TransferBatch): Promise<void> {
  if (locals.length === 0) return;
  let entries: RemoteEntry[];
  try {
    // Listed now, not taken from the screen: the folder may have changed since it was shown.
    entries = await sftpRequest<RemoteEntry[]>("sftp.list", { id: files.id, path: dir });
  } catch (error) {
    // A browser closed meanwhile fails its requests; the walk just ends.
    if (!closedBrowsers.has(files.id)) toast(message(error), "error");
    return;
  }
  const taken = new Set(entries.map(entry => entry.name));
  let made = false;
  for (const local of locals) {
    if (batch.stopped || closedBrowsers.has(files.id)) break;
    const name = baseName(local);
    const existing = entries.find(entry => entry.name === name);
    const stat = attempt(() => core().call<FileFacts & { directory?: boolean }>({ op: "file.stat", path: local }));
    if (!stat) {
      toast(ui.error ?? t("Could not read {name}", { name }), "error");
      continue;
    }
    if (stat.directory) {
      if (existing && !existing.directory) {
        toast(t("{name} is a file on the server; folder not sent", { name }), "error");
        continue;
      }
      const remote = joinPath(dir, name);
      const children = attempt(() => core().call<{ name: string }[]>({ op: "file.list", path: local }));
      if (!children) {
        toast(ui.error ?? t("Could not read {name}", { name }), "error");
        continue;
      }
      try {
        if (!existing) {
          await sftpRequest("sftp.mkdir", { id: files.id, path: remote });
          made = true;
        }
      } catch (error) {
        if (!closedBrowsers.has(files.id)) toast(message(error), "error");
        continue;
      }
      taken.add(name);
      await uploadInto(files, children.map(child => join(local, child.name)), remote, batch);
      continue;
    }
    if (!existing) {
      taken.add(name);
      void enqueue(files, "up", name, { local, remote: joinPath(dir, name) }, stat.size);
      continue;
    }
    if (existing.directory) {
      toast(t("{name} is a folder on the server; not sent", { name }), "error");
      continue;
    }
    const target: FileFacts = { size: existing.size, modified: existing.modified };
    const answer = await resolveConflict(batch, { browser: files.id, direction: "up", local, remote: joinPath(dir, name), source: stat, target, rename: freeName(name, taken) });
    if (!answer) break;
    const { action, rename } = answer;
    const plan = planUpload(action, stat, target);
    if (!plan) {
      batch.skipped++;
      continue;
    }
    const remote = plan === "rename" ? joinPath(dir, rename) : joinPath(dir, name);
    taken.add(plan === "rename" ? rename : name);
    void enqueue(files, "up", plan === "rename" ? rename : name, { local, remote, offset: plan === "rename" ? 0 : plan.offset }, stat.size);
  }
  // Folders made here show up at once, even with nothing inside to send.
  if (made && dir === files.path) void browse(files, files.path);
}

// --- Downloads and editing -------------------------------------------------------------------

/** Where a download goes and what opens a file to edit. Saved per vault, like the other settings. */
export interface TransferSettings {
  /** `ask`: a save dialog for each file; `folder`: straight into `folder`. */
  download: "ask" | "folder";
  /** The download folder; empty for the user's Downloads. */
  folder: string;
  /** The program that opens a file to edit (path, optionally with arguments); empty for the system's app. */
  editor: string;
  /** What an upload does over an existing file: `ask`, or the choice made with "Always use this action". */
  uploadConflict?: "ask" | ConflictAction;
  /** The same for a download over an existing local file. */
  downloadConflict?: "ask" | ConflictAction;
  /** Transfers of one file browser that run at once; the rest wait in the queue. */
  concurrent?: number;
}

const DEFAULT_TRANSFERS: TransferSettings = { download: "ask", folder: "", editor: "" };
const DEFAULT_CONCURRENT = 2;

function loadTransferSettings(list: <T>(kind: string) => VaultRecord<T>[]): void {
  const saved = list<Partial<TransferSettings>>("settings").find(record => record.id === "transfers")?.data;
  ui.transferSettings = { ...DEFAULT_TRANSFERS, ...saved };
}

let transfersSave: ReturnType<typeof setTimeout> | undefined;

/** Changes the transfer settings at once; typing in a field saves once it pauses (`later`). */
export function saveTransferSettings(change: Partial<TransferSettings>, later = false): void {
  ui.transferSettings = { ...ui.transferSettings, ...change };
  // A higher limit starts what was waiting at once.
  if (change.concurrent) for (const tab of ui.tabs) if (tab.files) pump(tab.files);
  clearTimeout(transfersSave);
  const save = () => { void attemptAsync({ op: "records.put", kind: "settings", id: "transfers", data: ui.transferSettings }); };
  if (later) transfersSave = setTimeout(save, 600);
  else save();
}

/** The user's Downloads folder. */
export function defaultDownloadFolder(): string {
  return join(homedir(), "Downloads");
}

export function downloadFolder(): string {
  return ui.transferSettings.folder.trim() || defaultDownloadFolder();
}

/** A remote name made safe for a local disk: Windows refuses <>:"/\|?* and a trailing dot or space. */
export function localName(name: string): string {
  return name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "") || "download";
}

/** `name` in `folder`, or `name (2).ext`, `name (3).ext`… when it is taken: the name a renamed download takes. */
export function freePath(folder: string, name: string, taken: (path: string) => boolean = existsSync): string {
  const safe = localName(name);
  const dot = safe.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ""];
  let path = join(folder, safe);
  for (let n = 2; taken(path); n++) path = join(folder, `${stem} (${n})${ext}`);
  return path;
}

/** Downloads a file as the settings say: into the download folder, or where the save dialog points. */
export async function saveDownload(files: FilesInfo, entry: RemoteEntry): Promise<void> {
  if (ui.transferSettings.download === "folder") {
    const folder = downloadFolder();
    let usable = true;
    try {
      mkdirSync(folder, { recursive: true });
    } catch (error) {
      // A folder that cannot be made (another device's path, no permission): ask instead.
      toast(t("Could not use the download folder: {error}", { error: message(error) }), "error");
      usable = false;
    }
    if (usable) {
      const batch: TransferBatch = { skipped: 0, stopped: false };
      const queued = await downloadFile(files, entry, folder, files.path, batch);
      if (batch.skipped) toast(plural(batch.skipped, "{count} file skipped", "{count} files skipped"));
      if (queued) await queued.outcome;
      return;
    }
  }
  const local = await dialogs.save(entry.name);
  if (local) void download(files, entry, local);
}

/**
 * Downloads files and folders, folders with all they hold: one file as `saveDownload` does,
 * more into the download folder or a folder picked for them. `pick` always asks for the folder.
 */
export async function saveDownloads(files: FilesInfo, entries: RemoteEntry[], pick = false): Promise<void> {
  if (entries.length === 0) return;
  if (!pick && entries.length === 1 && !entries[0]!.directory) return saveDownload(files, entries[0]!);
  let folder: string | undefined;
  if (!pick && ui.transferSettings.download === "folder") {
    folder = downloadFolder();
    try {
      mkdirSync(folder, { recursive: true });
    } catch (error) {
      toast(t("Could not use the download folder: {error}", { error: message(error) }), "error");
      folder = undefined;
    }
  }
  folder ??= await dialogs.folder(t("Download to"));
  if (folder) await downloadEntries(files, entries, folder);
}

/**
 * Queues the downloads of `entries` of the remote `dir` into a local folder, folders into the
 * local ones of the same name. A file already there is answered as for an upload: by the saved
 * choice, by the one kept for these files, or by asking.
 */
export async function downloadEntries(files: FilesInfo, entries: RemoteEntry[], folder: string, dir = files.path): Promise<void> {
  const batch: TransferBatch = { skipped: 0, stopped: false };
  await downloadBatch(files, entries, folder, dir, batch);
  if (batch.skipped) toast(plural(batch.skipped, "{count} file skipped", "{count} files skipped"));
}

async function downloadBatch(files: FilesInfo, entries: RemoteEntry[], folder: string, dir: string, batch: TransferBatch): Promise<void> {
  for (const entry of entries) {
    if (batch.stopped || closedBrowsers.has(files.id)) break;
    if (!entry.directory) {
      await downloadFile(files, entry, folder, dir, batch);
      continue;
    }
    const remote = joinPath(dir, entry.name);
    const local = join(folder, localName(entry.name));
    try {
      mkdirSync(local, { recursive: true });
      // Links to folders inside are not followed: one back up the tree would never end.
      const inside = await sftpRequest<RemoteEntry[]>("sftp.list", { id: files.id, path: remote });
      await downloadBatch(files, inside.filter(child => !(child.directory && child.link != null)), local, remote, batch);
    } catch (error) {
      // A browser closed meanwhile fails its requests; the walk just ends.
      if (!closedBrowsers.has(files.id)) toast(message(error), "error");
    }
  }
}

/** Queues one remote file of `dir` into `folder`: where it goes and its outcome, or none when it is not sent. */
async function downloadFile(files: FilesInfo, entry: RemoteEntry, folder: string, dir: string, batch: TransferBatch): Promise<{ local: string; outcome: Promise<boolean> } | undefined> {
  const remote = joinPath(dir, entry.name);
  const claimed = (path: string) => claimedPaths.has(pathKey(path));
  const taken = (path: string) => existsSync(path) || claimed(path);
  // The browser may close while the dialog asks: nothing is queued into a closed one.
  const queue = (local: string, name: string, offset?: number) => closedBrowsers.has(files.id) ? undefined : { local, outcome: enqueue(files, "down", name, offset === undefined ? { remote, local } : { remote, local, offset }, entry.size) };
  let local = join(folder, localName(entry.name));
  // Another download goes there already (this same file, or a name a local disk turns into the same one): this one takes a free name.
  if (claimed(local)) local = freePath(folder, entry.name, taken);
  if (!existsSync(local)) return queue(local, basename(local));
  const stat = statSync(local);
  if (stat.isDirectory()) {
    toast(t("{name} is a folder on this computer; not downloaded", { name: entry.name }), "error");
    return undefined;
  }
  const source: FileFacts = { size: entry.size, modified: entry.modified };
  const target: FileFacts = { size: stat.size, modified: Math.floor(stat.mtimeMs / 1000) };
  const answer = await resolveConflict(batch, { browser: files.id, direction: "down", local, remote, source, target, rename: basename(freePath(folder, entry.name, taken)) });
  if (!answer) return undefined;
  const plan = planUpload(answer.action, source, target);
  if (!plan) {
    batch.skipped++;
    return undefined;
  }
  // A typed name that is taken as well gets a number instead of overwriting what is there.
  if (plan === "rename") {
    const to = freePath(folder, answer.rename, taken);
    return queue(to, basename(to), 0);
  }
  return queue(local, basename(local), plan.offset);
}

/** Shows a downloaded file's folder in the system's file manager. */
export function revealLocal(path: string): void {
  try {
    openExternal(fileUri(dirname(path)));
  } catch (error) {
    toast(message(error), "error");
  }
}

/** Splits a command line into words; quotes keep a path with spaces in one piece. */
export function splitCommand(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(match => match[1] ?? match[2] ?? match[3]!);
}

/**
 * The program and arguments that open `path`: the editor from Settings (a bare path, or a command
 * line the file is appended to), else the system's opener. None on Android.
 */
export function editorLaunch(editor: string, path: string, platform: string = process.platform, exists: (path: string) => boolean = existsSync): { command: string; args: string[] } | undefined {
  const typed = editor.trim();
  if (typed && exists(typed)) return { command: typed, args: [path] };
  const words = splitCommand(typed);
  if (words.length) return { command: words[0]!, args: [...words.slice(1), path] };
  if (platform === "win32") return { command: "explorer.exe", args: [path] };
  if (platform === "darwin") return { command: "open", args: [path] };
  if (platform === "android") return undefined;
  return { command: "xdg-open", args: [path] };
}

/** An absolute local path as a file: URI. */
export function fileUri(path: string): string {
  const slashed = path.replace(/\\/g, "/");
  return `file://${slashed.startsWith("/") ? "" : "/"}${encodeURI(slashed).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
}

/** Opens a local file in the editor from Settings, or in the app the system has for its type. */
export function openLocalFile(path: string): void {
  const name = path.split(/[\\/]/).pop()!;
  const fail = (error: unknown) => toast(t("Could not open {name}: {error}", { name, error: message(error) }), "error");
  if (!ui.transferSettings.editor.trim()) {
    try {
      openExternal(fileUri(path));
      return;
    } catch {
      // The system's handler refused the URI: run its opener below.
    }
  }
  const plan = editorLaunch(ui.transferSettings.editor, path);
  if (!plan) return;
  try {
    const child = spawn(plan.command, plan.args, { detached: true, stdio: "ignore" });
    child.on("error", fail);
    child.unref();
  } catch (error) {
    fail(error);
  }
}

/**
 * Downloads a remote file into a fresh temporary folder and opens it to edit. The core then
 * watches the copy (the runtime has no change events): each save asks whether to upload it back.
 * Its row in the transfers panel also offers to send the edited copy back.
 */
export async function editRemote(files: FilesInfo, entry: RemoteEntry): Promise<void> {
  if (ANDROID) return;
  let local: string;
  try {
    local = join(mkdtempSync(join(tmpdir(), "termio-edit-")), localName(entry.name));
  } catch (error) {
    return toast(message(error), "error");
  }
  const remote = joinPath(files.path, entry.name);
  if (!(await enqueue(files, "down", entry.name, { remote, local }, entry.size, { local, remote }))) return;
  // The tab closed while the file came down: nothing is left to upload it into.
  if (!filesById(files.id)) return;
  watchEdit(files, entry.name, local, remote);
  openLocalFile(local);
}

/** Sends the edited copy of a file back over the original. */
export function uploadEdited(files: FilesInfo, item: Transfer): void {
  if (item.edit) sendEdited(files, item.edit.local, item.edit.remote);
}

/** Resolves once a queued or running transfer ends. */
function ended(entry: Transfer): Promise<void> {
  return new Promise(resolve => {
    const before = waiters.get(entry.id);
    waiters.set(entry.id, ok => { before?.(ok); resolve(); });
  });
}

/** The browser and remote file of each edited copy waiting for the upload before it to end. */
const editSends = new Set<string>();

/**
 * Uploads an edited copy over the original, one upload at a time: two writing the same remote
 * file at once could leave the old tail in it. The new one waits for the one under way to end
 * (cancelling it would leave the file cut short until the new one runs) and then sends the copy
 * as it is by then; a queued upload of this copy is left to send the newest save itself.
 */
function sendEdited(files: FilesInfo, local: string, remote: string): void {
  const key = `${files.id}\n${remote}`;
  if (editSends.has(key)) return;
  const active = files.transfers.find(item => item.direction === "up" && item.args.remote === remote && (item.state === "queued" || item.state === "running"));
  if (active?.state === "queued" && active.args.local === local && !active.args.offset) return;
  if (!active) return upload(files, local, remote);
  editSends.add(key);
  void ended(active).then(() => {
    editSends.delete(key);
    if (filesById(files.id)) upload(files, local, remote);
  });
}

/** A local copy opened in the editor, watched by the core for saves. */
export interface EditWatch {
  watch: number;
  /** The file browser it was downloaded from. */
  files: number;
  name: string;
  local: string;
  remote: string;
}

const editWatches = new Map<number, EditWatch>();
/** Saved copies waiting for an answer; the first is asked. */
export const editPrompts: EditWatch[] = [];

function watchEdit(files: FilesInfo, name: string, local: string, remote: string): void {
  try {
    const { watch } = core().call<{ watch: number }>({ op: "edit.watch", path: local });
    editWatches.set(watch, { watch, files: files.id, name, local, remote });
  } catch (error) {
    toast(message(error), "error");
  }
}

function unwatchEdit(watch: number): void {
  editWatches.delete(watch);
  const index = editPrompts.findIndex(item => item.watch === watch);
  if (index >= 0) editPrompts.splice(index, 1);
  try { core().call({ op: "edit.unwatch", watch }); } catch { /* the core is gone, and its watches */ }
}

/** Stops watching the copies a file browser opened, once it closes. */
function unwatchEdits(files: number): void {
  for (const item of [...editWatches.values()]) if (item.files === files) unwatchEdit(item.watch);
}

/** A watched copy was saved: asks whether to upload it, once while the question is open. */
export function editChanged(watch: number): void {
  const item = editWatches.get(watch);
  if (!item || editPrompts.includes(item)) return;
  if (!filesById(item.files)) return unwatchEdit(watch);
  editPrompts.push(item);
  render();
}

export type EditAnswer = "upload" | "ignore" | "stop";

/** Upload the saved copy over the original, leave it this time, or stop watching it. */
export function answerEdit(item: EditWatch, answer: EditAnswer): void {
  const index = editPrompts.indexOf(item);
  if (index >= 0) editPrompts.splice(index, 1);
  const files = filesById(item.files);
  if (answer === "upload" && files) sendEdited(files, item.local, item.remote);
  if (answer === "stop") unwatchEdit(item.watch);
  render();
}

/** Adds a line to a file browser's protocol log. */
function logTo(files: FilesInfo, line: SftpLogLine): void {
  if (!files.log) files.log = [];
  appendLog(files.log, line);
}

/** Makes a folder in the folder shown; `enter` opens it once made. */
export async function makeDirectory(files: FilesInfo, name: string, enter = false): Promise<void> {
  const path = joinPath(files.path, name);
  try {
    await sftpRequest("sftp.mkdir", { id: files.id, path });
    await browse(files, enter ? path : files.path);
  } catch (error) {
    toast(message(error), "error");
  }
}

/** Makes an empty file in the folder shown; an existing name is refused, not emptied. */
export async function makeFile(files: FilesInfo, name: string): Promise<void> {
  try {
    await sftpRequest("sftp.touch", { id: files.id, path: joinPath(files.path, name) });
    await browse(files, files.path);
  } catch (error) {
    toast(message(error), "error");
  }
}

/** Deletes entries of the folder shown, folders with everything inside them. */
export async function removeEntries(files: FilesInfo, entries: RemoteEntry[]): Promise<void> {
  for (const entry of entries) {
    try {
      await sftpRequest("sftp.remove", { id: files.id, path: joinPath(files.path, entry.name), directory: entry.directory, recursive: true });
    } catch (error) {
      toast(`${entry.name}: ${message(error)}`, "error");
    }
  }
  await browse(files, files.path);
}

/** The entries of `dir` that can go into `target`: not those already there, nor a folder into itself or below it. */
export function movableEntries(dir: string, entries: RemoteEntry[], target: string): RemoteEntry[] {
  return entries.filter(entry => {
    const from = joinPath(dir, entry.name);
    return dir !== target && target !== from && !target.startsWith(`${from}/`);
  });
}

/** Moves entries of the folder shown into the remote folder `target`; a folder never into itself. */
export async function moveEntries(files: FilesInfo, entries: RemoteEntry[], target: string): Promise<void> {
  const moving = movableEntries(files.path, entries, target);
  if (moving.length === 0) return;
  for (const entry of moving) {
    try {
      await sftpRequest("sftp.rename", { id: files.id, from: joinPath(files.path, entry.name), to: joinPath(target, entry.name) });
    } catch (error) {
      toast(`${entry.name}: ${message(error)}`, "error");
    }
  }
  await browse(files, files.path);
}

export async function renameEntry(files: FilesInfo, entry: RemoteEntry, name: string): Promise<void> {
  try {
    await sftpRequest("sftp.rename", { id: files.id, from: joinPath(files.path, entry.name), to: joinPath(files.path, name) });
    await browse(files, files.path);
  } catch (error) {
    toast(message(error), "error");
  }
}

/** What a recursive `chmod` changes inside a folder: its files, its folders, or everything. */
export type ChmodScope = "files" | "folders" | "all";

/**
 * The `chmod` of each picked entry. Alone, every one changes, a link's target included. With
 * `recursive`, the scope picks them too, as FileZilla does: a folder recurses (the core applies
 * the scope to it and to what it holds), a file changes unless only folders are asked, and a link
 * is not followed.
 */
export function chmodPlan(entries: RemoteEntry[], recursive?: ChmodScope): { entry: RemoteEntry; recursive?: ChmodScope }[] {
  if (!recursive) return entries.map(entry => ({ entry }));
  return entries.flatMap(entry => entry.link != null ? [] : entry.directory ? [{ entry, recursive }] : recursive === "folders" ? [] : [{ entry }]);
}

/**
 * `chmod`: sets the permission bits of entries (`0o755`), then lists the folder again; true when
 * all took it. With `recursive`, as `chmodPlan` says.
 */
export async function chmodEntries(files: FilesInfo, entries: RemoteEntry[], mode: number, recursive?: ChmodScope): Promise<boolean> {
  let ok = true;
  for (const { entry, recursive: scope } of chmodPlan(entries, recursive)) {
    try {
      await sftpRequest("sftp.chmod", { id: files.id, path: joinPath(files.path, entry.name), mode: mode & 0o7777, ...(scope ? { recursive: scope } : {}) });
    } catch (error) {
      toast(`${entry.name}: ${message(error)}`, "error");
      ok = false;
    }
  }
  await browse(files, files.path);
  return ok;
}

/** What `sftp.search` looks for: sizes in bytes, times in seconds since the epoch; it stops after `limit` matches. */
export interface SearchQuery {
  pattern: string;
  minSize?: number;
  maxSize?: number;
  after?: number;
  before?: number;
  limit?: number;
}

/** An entry a search found, and the folder it is in. */
export interface Found {
  dir: string;
  entry: RemoteEntry;
}

/**
 * Who gets the matches of a running search, by request: until its `done` event, which a
 * cancelled search sends after its result, with what it held when it stopped.
 */
const finders = new Map<number, (found: Found[]) => void>();

/**
 * Searches the tree under `root`; `found` gets the matches in batches as they arrive, a stopped
 * search's last ones after `done` rejects. `done` resolves to how many matched and whether it
 * stopped at the limit, or rejects ("cancelled" once `cancelSearch` stopped it).
 */
export function searchRemote(files: FilesInfo, root: string, query: SearchQuery, found: (found: Found[]) => void): { request: number; done: Promise<{ count: number; limited: boolean }> } {
  const request = nextRequest++;
  finders.set(request, found);
  const done = sftpRequest<{ count: number; limited?: boolean }>("sftp.search", { id: files.id, path: root, ...query }, request)
    .then(result => ({ count: result.count, limited: result.limited === true }));
  // A request refused before it ran sends no `done`.
  done.catch((error: unknown) => { if (message(error) !== "cancelled") finders.delete(request); });
  return { request, done };
}

export function cancelSearch(request: number): void {
  attempt(() => core().call({ op: "sftp.cancel", target: request }));
}

/** The matches of one `sftp.found` event. */
export function foundOf(event: Record<string, unknown>): Found[] {
  return ((event.found ?? []) as (RemoteEntry & { dir: string })[]).map(({ dir, ...entry }) => ({ dir, entry }));
}

/**
 * How found entries download, folder by folder: with `root`, each into the local folders
 * between `root` and it, so one name in two folders never collides; else all into one folder.
 * A found folder brings what it holds, so nothing found inside it comes a second time.
 */
export function foundDownloads(found: Found[], root?: string): { dir: string; entries: RemoteEntry[]; local: string[] }[] {
  const folders = found.filter(item => item.entry.directory).map(item => joinPath(item.dir, item.entry.name));
  const inside = (dir: string) => folders.some(folder => dir === folder || dir.startsWith(`${folder}/`));
  const plans = new Map<string, { dir: string; entries: RemoteEntry[]; local: string[] }>();
  for (const item of found.filter(item => !inside(item.dir))) {
    let plan = plans.get(item.dir);
    if (!plan) {
      const local = root === undefined ? [] : item.dir.slice(root.replace(/\/$/, "").length).split("/").filter(Boolean);
      plans.set(item.dir, (plan = { dir: item.dir, entries: [], local }));
    }
    plan.entries.push(item.entry);
  }
  return [...plans.values()];
}

/** Downloads found entries, as `foundDownloads` lays them out: into the download folder, or one picked. */
export async function downloadFound(files: FilesInfo, found: Found[], root?: string): Promise<void> {
  if (found.length === 0) return;
  const folder = ui.transferSettings.download === "folder" ? downloadFolder() : await dialogs.folder(t("Download to"));
  if (!folder) return;
  for (const plan of foundDownloads(found, root)) {
    const local = join(folder, ...plan.local.map(localName));
    try {
      mkdirSync(local, { recursive: true });
    } catch (error) {
      return toast(t("Could not use the download folder: {error}", { error: message(error) }), "error");
    }
    await downloadEntries(files, plan.entries, local, plan.dir);
  }
}

/** A shell's title, shortened: shells often report their own full path. */
export function shortTitle(title: string): string {
  return /^[A-Za-z]:\\|^\//.test(title) ? title.split(/[\\/]/).pop()!.replace(/\.exe$/i, "") : title;
}

// --- Keys ----------------------------------------------------------------------------------

export function generateKey(name: string): boolean {
  const created = attempt(() => core().call({ op: "keys.generate", name: name.trim() || t("Termio key") }));
  if (created) {
    reload();
    toast(t("Key created. Copy its public half to your servers."));
  }
  return created !== undefined;
}

export function importKey(name: string, privateKey: string, passphrase: string): boolean {
  const created = attempt(() => core().call({ op: "keys.import", name: name.trim() || t("Imported key"), private: privateKey, passphrase }));
  if (created) reload();
  return created !== undefined;
}

export function removeRecord(id: string): void {
  void attemptAsync({ op: "records.remove", id }).then(removed => { if (removed !== undefined) reload(); });
}

// --- Sync ----------------------------------------------------------------------------------

export interface SyncForm {
  /** "r2" (Cloudflare, the default) or "s3" (AWS). */
  provider?: SyncProvider;
  /** R2 only. */
  account?: string;
  bucket: string;
  accessKey: string;
  /** Blank keeps the saved one. */
  secretKey: string;
  endpoint?: string;
  /** S3 only: detected from the bucket when blank. */
  region?: string;
  /** The vault's name in the bucket (`<name>.vault`). */
  name?: string;
}

/** Connects a bucket and syncs with it; false when that failed (reason in ui.error). */
export async function configureSync(form: SyncForm): Promise<boolean> {
  ui.busy = true;
  render();
  const result = await attemptAsync<{ pulled: number; pushed: number }>({ op: "sync.configure", ...form });
  ui.busy = false;
  if (result) {
    ui.sync = { configured: true, state: "done", message: undefined, at: Date.now() };
    reload();
    toast(t("{provider} is on: {pushed} sent, {pulled} received", { provider: providerName(form.provider), pushed: result.pushed, pulled: result.pulled }));
  }
  return Boolean(result);
}

export function syncNow(): void {
  attempt(() => core().call({ op: "sync.run" }));
}

export function providerName(provider: SyncProvider = "r2"): string {
  return provider === "s3" ? "AWS S3" : "Cloudflare R2";
}

/** Stops syncing with one provider's bucket (every device follows); the bucket keeps its copy. */
export function disableSync(provider: SyncProvider): void {
  void attemptAsync({ op: "sync.disable", provider }).then(disabled => {
    if (disabled === undefined) return;
    reload();
    ui.sync = Object.keys(ui.syncTargets).length ? ui.sync : { configured: false, state: "idle", message: undefined, at: 0 };
    render();
  });
}

// --- Core events ---------------------------------------------------------------------------

function sessionOf(event: CoreEvent): SessionInfo | undefined {
  return typeof event.session === "number" ? ui.sessions[event.session] : undefined;
}

/** How a round trip reads in the status bar: quick, slow or bad. */
export function latencyTone(ms: number): "ok" | "warn" | "danger" {
  return ms < 80 ? "ok" : ms < 250 ? "warn" : "danger";
}

const latencyTexts = new WeakMap<SessionInfo, Signal<string>>();
/**
 * A session's last round trip as the status bar prints it. Bound to the text, so a sample, one per
 * keystroke over the agent, changes that text alone instead of rendering the app.
 */
export function latencyText(info: SessionInfo): Signal<string> {
  const raw = toRaw(info);
  let text = latencyTexts.get(raw);
  if (!text) latencyTexts.set(raw, text = signal(raw.latency === undefined ? "" : `${raw.latency} ms`));
  return text;
}

/**
 * Shows a server sample in place, through the resource bar's own signals; false when the bar has
 * to draw again for it (other metrics to show). Set by the resource bar.
 */
let showSample: (info: SessionInfo, stats: ServerStats) => boolean = () => false;
export function setSampleView(show: typeof showSample): void {
  showSample = show;
}

/** Applies core events to the state until the returned function is called. */
export function listen(): () => void {
  return onCoreEvent(event => {
    switch (event.type) {
      case "session.status": {
        const info = sessionOf(event);
        if (!info) return;
        info.status = event.status as SessionStatus;
        if (info.status === "connected") info.reason = undefined;
        break;
      }
      case "session.closed": {
        const info = sessionOf(event);
        if (!info) return;
        info.status = "closed";
        info.reason = typeof event.reason === "string" ? event.reason : undefined;
        ui.prompts = ui.prompts.filter(prompt => prompt.session !== info.session);
        if (ui.heldPaste?.session === info.session) ui.heldPaste = undefined;
        break;
      }
      case "session.title": {
        // Through the store: only a title that changed renders, and only when a view shows it.
        const info = sessionOf(event);
        if (info && typeof event.title === "string" && event.title) info.title = shortTitle(event.title);
        return;
      }
      case "session.size": {
        const info = sessionOf(event);
        if (info) info.size = `${event.columns}×${event.lines}`;
        break;
      }
      case "session.notice": {
        const info = sessionOf(event);
        if (!info) return;
        const detail = String(event.detail ?? "");
        if (event.kind === "latency") {
          const ms = Number(detail);
          latencyText(info).value = `${ms} ms`;
          // The text follows through its signal: only a first sample or another tone draws the bar again.
          if (info.latency !== undefined && latencyTone(info.latency) === latencyTone(ms)) {
            toRaw(info).latency = ms;
            return;
          }
          info.latency = ms;
        } else if (event.kind === "transport") info.transport = detail === "agent" ? "agent" : "ssh";
        else if (event.kind === "agent" || event.kind === "agent.missing") {
          const install = info.host ? ui.agentInstall[info.host] : undefined;
          info.agent = { reason: detail, install: event.kind === "agent.missing", seen: install?.state === "done" ? install.at : undefined };
        } else if (event.kind === "reconnect") info.reason = detail;
        else if (event.kind === "stats") {
          const stats = parseStats(detail);
          if (!stats) return;
          // The open detail dialog reads the sample as a whole; the bar can take one in place.
          if (info.stats && info.statsUnavailable === undefined && monitor.detail !== info.session && showSample(info, stats)) {
            toRaw(info).stats = stats;
            return;
          }
          info.stats = stats;
          info.statsUnavailable = undefined;
        } else if (event.kind === "stats.unavailable") {
          info.stats = undefined;
          info.statsUnavailable = detail;
        }
        else if (event.kind === "forward.up" || event.kind === "forward.error") {
          const label = detail.split(" ")[0]!;
          const rest = detail.slice(label.length + 1);
          info.forwards = [...info.forwards.filter(item => item.label !== label), { label, ok: event.kind === "forward.up", message: rest || undefined }];
        } else return;
        break;
      }
      case "session.openUrl":
        openExternal(String(event.url));
        return;
      case "hostkey":
        ui.prompts.push(event as unknown as HostKeyPrompt);
        break;
      case "agent.install": {
      const host = String(event.host);
      const state = String(event.state) as AgentInstall["state"];
      ui.agentInstall = { ...ui.agentInstall, [host]: { state, message: String(event.message ?? ""), at: Date.now() } };
      const name = ui.hosts.find(record => record.id === host)?.data.name ?? t("the server");
      if (state === "error") toast(t("Agent install on {name} failed", { name }), "error");
      break;
    }
    case "font.install":
      fontInstallEvent(event);
      break;
    case "audit": {
      const host = String(event.host);
      const state = String(event.state) as AuditRun["state"];
      // Older cores send only the English step.
      const step = (event.stepMessage as Message | undefined) ?? { text: String(event.step ?? "") };
      ui.auditRuns = { ...ui.auditRuns, [host]: { state, step, at: Date.now() } };
      const name = ui.hosts.find(record => record.id === host)?.data.name ?? t("the server");
      if (state === "done" && event.report) {
        ui.audits = { ...ui.audits, [host]: event.report as unknown as AuditReport };
        if (ui.auditOpen !== host) toast(t("Security audit of {name} is ready", { name }));
      } else if (state === "error" && ui.auditOpen !== host) toast(t("Security audit of {name} failed", { name }), "error");
      break;
    }
    case "sync":
        ui.sync.state = event.state as typeof ui.sync.state;
        ui.sync.message = typeof event.message === "string" ? event.message : undefined;
        if (event.state !== "running") ui.sync.at = Date.now();
        break;
      case "records.changed":
        if (ui.phase === "ready") reload();
        return;
      case "sftp.ready": {
        const files = filesById(Number(event.id));
        if (!files) return;
        files.state = "ready";
        files.home = String(event.home ?? "/");
        logTo(files, { time: Date.now(), op: "connect", state: "ok", detail: { path: files.home } });
        void openStartFolder(files);
        pump(files);
        break;
      }
      case "sftp.error": {
        const files = filesById(Number(event.id));
        if (!files) return;
        files.state = "error";
        files.message = String(event.message ?? t("Could not connect"));
        logTo(files, { time: Date.now(), op: "connect", state: "error", detail: {}, message: files.message });
        break;
      }
      case "sftp.log": {
        const files = filesById(Number(event.id));
        if (!files) return;
        logTo(files, logLine(event));
        break;
      }
      case "edit.changed":
        editChanged(Number(event.watch));
        return;
      case "sftp.result": {
        const resolve = pending.get(Number(event.request));
        pending.delete(Number(event.request));
        resolve?.(event as unknown as { ok: boolean; value?: unknown; error?: string });
        return;
      }
      case "sftp.found": {
        const request = Number(event.request);
        finders.get(request)?.(foundOf(event));
        if (event.done === true) finders.delete(request);
        break;
      }
      case "sftp.progress": {
        for (const tab of ui.tabs) {
          const entry = tab.files?.transfers.find(item => item.request === Number(event.request));
          if (entry && entry.state === "running") {
            entry.done = Number(event.done);
            // What it wrote decides whether it resumes after a restart.
            keepQueue(tab.files!);
          }
        }
        break;
      }
      // The core owns no clipboard: a session's copy and paste go through Tarve's.
      case "clipboard.copy":
        clipboard.writeText(String(event.message ?? "")).catch(() => toast(t("Could not reach the clipboard"), "error"));
        return;
      case "clipboard.paste": {
        const session = event.session;
        if (session === undefined) return;
        // A paste with line breaks the program would run line by line comes back as `session.pasteHeld`.
        clipboard.readText().then(text => { if (text) core().call({ op: "session.paste", id: session, text }); }, () => toast(t("Could not reach the clipboard"), "error"));
        return;
      }
      case "session.pasteHeld": {
        const info = sessionOf(event);
        if (!info) return;
        ui.heldPaste = { session: info.session, text: String(event.text ?? "") };
        break;
      }
      case "session.error":
      case "surface.error":
        toast(String(event.message ?? t("Something went wrong")), "error");
        return;
      default:
        return;
    }
    render();
  });
}

// --- Appearance ------------------------------------------------------------------------------

export interface Appearance {
  fontFamily: string;
  /** The weight of the family's regular text: 500 for a "Medium" catalog font; missing is 400. */
  fontWeight?: number;
  fontSize: number;
  theme: string;
  cursor: "block" | "beam" | "underline";
  padding: number;
  /** The right button copies a selection and pastes without one; missing is on. */
  rightButtonClipboard?: boolean;
  /** Plain Ctrl+C copies a selection and Ctrl+V pastes; missing is on. Off, both go to the program. */
  ctrlClipboard?: boolean;
  /** The program a new local tab runs; empty for the system default. */
  shell: string;
  /** The vault's side menu shows icons only. */
  sidebarCollapsed?: boolean;
  /** The UI language; "auto" or missing follows the system. */
  language?: LanguageChoice;
}

const DEFAULT_APPEARANCE: Appearance = { fontFamily: "Cascadia Mono", fontSize: 13, theme: "termio", cursor: "block", padding: 6, shell: "" };

function applyAppearance(): void {
  setPalette(ui.appearance.theme);
  setLanguage(ui.appearance.language);
  // The core waits for the render threads to let go of the fonts: not on the UI thread.
  void attemptAsync({ op: "terminal.appearance", ...ui.appearance });
}

/** Reads the appearance saved in the vault and applies it to the terminals. */
export function loadAppearance(): void {
  const saved = attempt(() => core().call<{ records: VaultRecord<Partial<Appearance>>[] }>({ op: "records.list", kind: "settings" }))?.records.find(record => record.id === "appearance");
  ui.appearance = { ...DEFAULT_APPEARANCE, ...saved?.data };
  applyAppearance();
  loadFonts();
}

/** One choice of the font picker (the core's `terminal.fonts`). */
export interface FontEntry {
  name: string;
  family: string;
  weight: number;
  installed: boolean;
  /** Missing here, and this device can download and install it. */
  installable: boolean;
}

export interface FontInstall {
  /** "done" lasts until the picker's list shows the font installed. */
  state: "downloading" | "installing" | "done" | "error";
  received?: number;
  total?: number;
  message?: string;
}

/** The picker's entry for a saved family and weight, if it offers one. */
export function chosenFont(family: string, weight: number | undefined, fonts: readonly FontEntry[] = ui.fonts): FontEntry | undefined {
  return fonts.find(font => font.family.toLowerCase() === family.toLowerCase() && font.weight === (weight ?? 400));
}

function loadFonts(): Promise<void> {
  return attemptAsync<{ fonts: FontEntry[] }>({ op: "terminal.fonts" }).then(found => {
    if (found) { ui.fonts = found.fonts; render(); }
  });
}

/** Downloads and installs a catalog font; `font.install` events report progress, and the font is applied once installed if it is still the chosen one. */
export function installFont(name: string): void {
  ui.fontInstall = { ...ui.fontInstall, [name]: { state: "downloading" } };
  if (attempt(() => core().call({ op: "terminal.installFont", name })) === undefined) {
    ui.fontInstall = { ...ui.fontInstall, [name]: { state: "error", message: ui.error ?? t("could not start") } };
  }
  render();
}

export function cancelFontInstall(name: string): void {
  attempt(() => core().call({ op: "terminal.cancelFontInstall", name }));
}

function forgetFontInstall(name: string): void {
  const { [name]: _, ...rest } = ui.fontInstall;
  ui.fontInstall = rest;
}

function fontInstallEvent(event: Record<string, unknown>): void {
  const name = String(event.name);
  if (event.state === "cancelled") {
    forgetFontInstall(name);
    return;
  }
  const state = String(event.state) as FontInstall["state"];
  const total = typeof event.total === "number" ? event.total : undefined;
  ui.fontInstall = { ...ui.fontInstall, [name]: { state, received: Number(event.received ?? 0), total, message: event.message === undefined ? undefined : String(event.message) } };
  if (state === "error") toast(t("Installing {name} failed", { name }), "error");
  if (state === "done") {
    // Someone may have picked another font while it downloaded: theirs stays.
    if (chosenFont(ui.appearance.fontFamily, ui.appearance.fontWeight)?.name === name) applyAppearance();
    void loadFonts().then(() => {
      if (ui.fontInstall[name]?.state === "done") forgetFontInstall(name);
      render();
    });
  }
}

/** Shows an appearance without saving it (a pinch in progress); saveAppearance keeps it. */
export function previewAppearance(change: Partial<Appearance>): void {
  ui.appearance = { ...ui.appearance, ...change };
  applyAppearance();
  render();
}

export function saveAppearance(change: Partial<Appearance>): void {
  ui.appearance = { ...ui.appearance, ...change };
  applyAppearance();
  void attemptAsync({ op: "records.put", kind: "settings", id: "appearance", data: ui.appearance });
}

/** Uploads the termio-agent binary to a host so its sessions resume over QUIC. */
export interface AgentInstall {
  state: "checking" | "uploading" | "done" | "error";
  message: string;
  at: number;
}

/**
 * What a plain-SSH session's agent chip offers: an install in progress or failed; `reconnect`
 * once one finished after the session chose SSH; `unavailable` when the agent is installed but
 * cannot be used (UDP blocked, a jump host), which no install fixes; else `offer` an install.
 */
export function agentChip(hostId: string, session: number): "running" | "error" | "reconnect" | "unavailable" | "offer" {
  const install = ui.agentInstall[hostId];
  const fallback = ui.sessions[session]?.agent;
  if (install?.state === "checking" || install?.state === "uploading") return "running";
  if (install?.state === "error") return "error";
  if (install?.state === "done" && install.at !== fallback?.seen) return "reconnect";
  return fallback && !fallback.install ? "unavailable" : "offer";
}

export function installAgent(hostId: string): void {
  ui.agentInstall = { ...ui.agentInstall, [hostId]: { state: "checking", message: t("Connecting…"), at: Date.now() } };
  if (attempt(() => core().call({ op: "agent.install", host: hostId })) === undefined) {
    ui.agentInstall = { ...ui.agentInstall, [hostId]: { state: "error", message: ui.error ?? t("could not start"), at: Date.now() } };
  }
  render();
}
// --- Security audit --------------------------------------------------------------------------

/** The groups of checks, as the core names them (crates/termio-core/src/audit.rs). */
export type AuditCategory = "system" | "packages" | "ssh" | "accounts" | "files" | "network" | "services" | "containers" | "logs" | "secrets";
export type AuditSeverity = "critical" | "high" | "medium" | "low" | "info";

/** `label` and `hint` are i18n keys: views translate them with `t()`. */
export const AUDIT_CATEGORIES: { value: AuditCategory; label: Key; hint: Key; on: boolean }[] = [
  { value: "system", label: "System", hint: "Release end of life, pending reboot, kernel, CPU flaws, sysctl hardening, SELinux/AppArmor, clock, /tmp mounts.", on: true },
  { value: "packages", label: "Packages", hint: "Pending and security updates, stale package lists, automatic updates.", on: true },
  { value: "ssh", label: "SSH server", hint: "Root and password logins, weak ciphers and key exchanges, OpenSSH version, host key permissions.", on: true },
  { value: "accounts", label: "Accounts", hint: "Extra root accounts, empty or weak passwords (only their kind is read), sudo rules, root-equivalent groups, authorized keys.", on: true },
  { value: "files", label: "Files", hint: "SUID programs, world-writable files and folders, capabilities, orphaned files. Walks the whole disk: the slowest check.", on: true },
  { value: "network", label: "Network", hint: "Listening ports, databases and admin services exposed, firewall.", on: true },
  { value: "services", label: "Services", hint: "Legacy cleartext services, failed units, outdated runtimes, writable cron jobs and units, scheduled jobs.", on: true },
  { value: "containers", label: "Containers", hint: "Docker socket, privileged containers, host mounts and capabilities, published ports, old images.", on: true },
  { value: "logs", label: "Logins and logs", hint: "Failed SSH logins and their sources, fail2ban/CrowdSec, auditd, recent logins.", on: true },
  { value: "secrets", label: "Secrets", hint: "Key and credential files, passwords in shell histories (counted, never read), repositories and dumps in web folders. Off by default.", on: false },
];

export interface AuditSettings {
  enabled: boolean;
  categories: Partial<Record<AuditCategory, boolean>>;
  /** Privileged reads through sudo -n: passwordless sudo only, never prompts. */
  sudo: boolean;
  /** Match package versions against OSV.dev. */
  cve: boolean;
  /** Try the exposed ports from this device. */
  probe: boolean;
}

export interface AuditFinding {
  id: string;
  category: string;
  /** "rule" (a check judged on this device), "osv", "osv-approx" (another distribution's data) or "vendor" (the server's own advisories). */
  source?: "rule" | "osv" | "osv-approx" | "vendor";
  severity: AuditSeverity;
  /** English; `messages` holds what the UI translates (missing in reports from older versions). */
  title: string;
  detail: string;
  evidence: string;
  fix: string;
  messages?: { title?: Message; detail?: Message; fix?: Message };
}

export interface AuditReport {
  host: string;
  started: number;
  finished: number;
  score: number;
  counts: Record<AuditSeverity, number>;
  facts: { host?: string; user?: string; root: boolean; sudo: boolean; os?: string; kernel?: string; arch?: string; virtualization?: string; packages: number; manager: string };
  categories: AuditCategory[];
  options: { sudo: boolean; cve: boolean; probe: boolean };
  cve: { status: string; ecosystem?: string; approximate?: string | null; packages?: number; affected?: number; vulnerabilities?: number; vendor?: number; truncated?: boolean; error?: string };
  findings: AuditFinding[];
}

export interface AuditRun {
  state: "running" | "done" | "error";
  step: Message;
  at: number;
}

export function auditCategoryOn(category: AuditCategory): boolean {
  return ui.auditSettings.categories[category] ?? AUDIT_CATEGORIES.find(item => item.value === category)!.on;
}

function loadAudit(list: <T>(kind: string) => VaultRecord<T>[]): void {
  const saved = list<Partial<AuditSettings>>("settings").find(record => record.id === "audit")?.data;
  ui.auditSettings = { enabled: false, categories: {}, sudo: false, cve: false, probe: false, ...saved };
  const audits: Record<string, AuditReport> = {};
  for (const record of list<AuditReport>("audit")) if (record.data.host) audits[record.data.host] = record.data;
  ui.audits = audits;
}

export function saveAuditSettings(change: Partial<AuditSettings>): void {
  ui.auditSettings = { ...ui.auditSettings, ...change };
  void attemptAsync({ op: "records.put", kind: "settings", id: "audit", data: ui.auditSettings });
}

/** Opens a host's last report (or the offer to run the first one). */
export function openAudit(hostId: string): void {
  ui.auditOpen = hostId;
  render();
}

/** Starts an audit; the core refuses when Settings turned it off. */
export function runAudit(hostId: string): void {
  ui.auditRuns = { ...ui.auditRuns, [hostId]: { state: "running", step: { text: t("Starting…") }, at: Date.now() } };
  if (attempt(() => core().call({ op: "audit.run", host: hostId })) === undefined) {
    ui.auditRuns = { ...ui.auditRuns, [hostId]: { state: "error", step: { text: ui.error ?? t("could not start") }, at: Date.now() } };
  }
  render();
}

let termSearchTimer: ReturnType<typeof setTimeout> | undefined;
/** Opens the search bar over the focused pane. */
export function openTermSearch(): void {
  const session = focusedSession();
  if (session === undefined) return;
  ui.termSearch = { session, query: "", count: 0 };
  render();
}
/** Types in the search bar; the core is asked once the typing pauses. */
export function setTermQuery(query: string): void {
  const search = ui.termSearch;
  if (!search) return;
  search.query = query;
  clearTimeout(termSearchTimer);
  termSearchTimer = setTimeout(() => {
    const current = ui.termSearch;
    if (!current) return;
    const result = attempt(() => core().call<{ count: number }>({ op: "session.search", id: current.session, query: current.query }));
    current.count = result?.count ?? 0;
    render();
  }, 120);
  render();
}
/** The next match, or the previous one when `backwards`. */
export function stepTermSearch(backwards = false): void {
  const search = ui.termSearch;
  if (!search) return;
  attempt(() => core().call({ op: "session.searchNext", id: search.session, backwards }));
  render();
}
/** Closes the bar and drops the highlight from the grid. */
export function closeTermSearch(): void {
  clearTimeout(termSearchTimer);
  const search = ui.termSearch;
  ui.termSearch = undefined;
  // Off the UI thread: the session's lock may be held by a burst of output.
  if (search) core().callAsync({ op: "session.searchClear", id: search.session }).catch(() => { /* the session is gone, and its highlight */ });
  render();
}
