import { Column, Pressable, Row, Scroll, Select, Text, viewport } from "@tarve/core";
import { applyUpdate, canSelfUpdate, checkUpdates, openPage, releasePage, updates, updatesConfigured, version } from "../state/updates";
import { AUDIT_CATEGORIES, auditCategoryOn, concurrentTransfers, defaultDownloadFolder, dialogs, cancelFontInstall, chosenFont, installFont, saveAppearance, saveAuditSettings, saveTransferSettings, setFingerprint, refresh, ui, type Appearance, type FontEntry } from "../state/store";
import { Glyph, type IconId } from "../ui/icons";
import { Action, ANDROID, compact, Dialog, dialogWidth, IconAction, mono, relativeTime, Segments, TextField, touch, WINDOWS } from "../ui/kit";
import { clashLabel, comboText, conflicts, resetShortcut, resetShortcuts, setTerminalShift, SHORTCUTS, shortcuts, startRecording, stopRecording, worksInTabs, type ShortcutAction } from "../state/shortcuts";
import { color, radius } from "../ui/tokens";
import { t, type LanguageChoice } from "../i18n";
import { CONFLICT_LABELS } from "./Files";
import { addNameFilter, nameFilters, removeNameFilter, toggleNameFilter } from "../state/filters";
import { METRICS, monitor, moveMetric, saveMonitorSettings, toggleMetric, type Amount, type MetricId } from "../state/monitor";
import { METRIC_NAMES } from "./ResourceBar";

/**
 * The catalog and the installed families, by name. A missing one would fall back to another font,
 * so it says so: installable here, or unavailable. A saved family the picker lacks stays listed, marked.
 */
export function fontOptions(current: string, weight: number | undefined, fonts: readonly FontEntry[] = ui.fonts): { value: string; label: string }[] {
  const options = fonts.map(font => ({
    value: font.name,
    label: font.installed ? font.name : font.installable ? t("{family} (not installed)", { family: font.name }) : t("{family} (unavailable)", { family: font.name }),
  }));
  if (current && !chosenFont(current, weight, fonts)) options.unshift({ value: current, label: t("{family} (not installed)", { family: current }) });
  return options;
}

function pickFont(name: string): void {
  const font = ui.fonts.find(entry => entry.name === name);
  if (font) saveAppearance({ fontFamily: font.family, fontWeight: font.weight });
}

/** Under the picker while the chosen font is missing: why, and the install with its progress. */
function FontInstallRow({ appearance }: { appearance: Appearance }) {
  const font = chosenFont(appearance.fontFamily, appearance.fontWeight);
  if (!font || font.installed) return null;
  const install = ui.fontInstall[font.name];
  if (!font.installable) return <Text size={12} color={color.faint} style={{ padding: { top: 10, bottom: 6 } }}>{t("This font cannot be installed on this device.")}</Text>;
  const installing = install?.state === "installing" || install?.state === "done";
  const status = install?.state === "downloading"
    ? install.total ? t("Downloading… {percent}%", { percent: Math.floor((install.received ?? 0) * 100 / install.total) }) : t("Downloading…")
    : installing ? t("Installing…") : install?.state === "error" ? install.message ?? t("could not start") : t("Not installed on this device.");
  return (
    <Row gap={10} align="center" style={{ padding: { top: 10, bottom: 6 } }}>
      <Text size={12} color={install?.state === "error" ? color.danger : color.faint} style={{ flex: 1, minWidth: 0 }}>{status}</Text>
      {/* Once the files go in place an install runs to its end (or rolls back): no cancelling it. */}
      {install?.state === "downloading" ? (
        <Action label={t("Cancel")} icon="x" onClick={() => cancelFontInstall(font.name)} />
      ) : (
        <Action label={install?.state === "error" ? t("Try again") : t("Install")} icon="download" busy={installing} disabled={installing} onClick={() => installFont(font.name)} />
      )}
    </Row>
  );
}

const SIZES = [11, 12, 13, 14, 15, 16, 18, 20];

/** Each scheme with the colours the preview shows: background, foreground, then red, green, yellow, blue, magenta, cyan. */
const THEMES: { value: string; label: string; colors: string[] }[] = [
  { value: "termio", label: "Termio", colors: ["#101216", "#d8dee9", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2"] },
  { value: "dracula", label: "Dracula", colors: ["#282a36", "#f8f8f2", "#ff5555", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd"] },
  { value: "solarized", label: "Solarized", colors: ["#002b36", "#93a1a1", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198"] },
  { value: "gruvbox", label: "Gruvbox", colors: ["#282828", "#ebdbb2", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a"] },
  { value: "light", label: "Light", colors: ["#ffffff", "#24292f", "#cf222e", "#116329", "#7d4e00", "#0969da", "#8250df", "#1b7c83"] },
];

const SHELLS = () => [
  { value: "", label: t("System default") },
  { value: "powershell.exe", label: "Windows PowerShell" },
  { value: "pwsh.exe", label: "PowerShell 7" },
  { value: "cmd.exe", label: t("Command Prompt") },
  { value: "wsl.exe", label: "WSL" },
];

type Page = "appearance" | "terminal" | "monitor" | "transfers" | "filters" | "shortcuts" | "security" | "about";
let page: Page = "appearance";

/** Opens Settings on a page (the UI check uses it). */
export function openSettingsPage(next: Page): void {
  page = next;
  ui.settingsOpen = true;
  stopRecording();
}

/** The page on screen while Settings is open. */
export function settingsPage(): Page {
  return page;
}

/** Closes Settings; a recording of shortcut keys ends with it. */
export function closeSettings(): void {
  stopRecording();
  ui.settingsOpen = false;
}

/** The dialog's own open and close (Escape, a click outside): while keys are recorded, a close only ends the recording. */
export function settingsOpenChange(open: boolean): void {
  if (open) ui.settingsOpen = true;
  else if (shortcuts.recording !== undefined) stopRecording();
  else closeSettings();
}

const PAGES = (): { value: Page; label: string; icon: IconId }[] => [
  { value: "appearance", label: t("Appearance"), icon: "settings" },
  { value: "terminal", label: t("Terminal"), icon: "terminal" },
  { value: "monitor", label: t("Monitor"), icon: "activity" },
  // Android saves through the system and has no editors to hand a file to.
  ...(ANDROID ? [] : [{ value: "transfers" as const, label: t("Transfers"), icon: "folder" as const }]),
  { value: "filters", label: t("Name filters"), icon: "funnel" },
  // A phone has no keyboard shortcuts.
  ...(ANDROID || touch() ? [] : [{ value: "shortcuts" as const, label: t("Shortcuts"), icon: "code" as const }]),
  { value: "security", label: t("Security"), icon: "shield" },
  { value: "about", label: t("About"), icon: "download" },
];

const LANGUAGES = (): { value: LanguageChoice; label: string }[] => [
  { value: "auto", label: t("System") },
  { value: "en", label: "English" },
  { value: "pt-BR", label: "Português (Brasil)" },
];

/** One setting: label and help on the left, the control on the right, a hairline between rows. */
function Setting(props: { label: string; hint?: string; children: unknown; stacked?: boolean }) {
  // A phone has no room for the control beside its label: it goes underneath.
  const stacked = props.stacked || compact();
  return (
    <Column gap={10} style={{ padding: { top: 16, bottom: 16 }, borderColor: color.line, borderWidth: { bottom: 1 } }}>
      <Row gap={24} align={stacked ? "start" : "center"}>
        <Column flex={1} gap={3} style={{ minWidth: 0 }}>
          <Text size={13} weight={600} color={color.text}>{props.label}</Text>
          {props.hint ? <Text size={12} color={color.faint} style={{ lineHeight: 1.45 }}>{props.hint}</Text> : null}
        </Column>
        {stacked ? null : <Row style={{ shrink: 0 }}>{props.children as never}</Row>}
      </Row>
      {stacked ? (props.children as never) : null}
    </Column>
  );
}

function ThemeSwatch({ theme, selected, narrow }: { theme: (typeof THEMES)[number]; selected: boolean; narrow?: boolean }) {
  const [background, foreground, ...accents] = theme.colors;
  return (
    <Pressable
      focusable
      onClick={() => saveAppearance({ theme: theme.value })}
      style={{ direction: "column", gap: 8, flex: narrow ? undefined : 1, width: narrow ? 96 : undefined, minWidth: 0, shrink: 0, cursor: selected ? "default" : "pointer", padding: 4, radius: 10, borderColor: selected ? color.accent : "transparent", borderWidth: 2, hover: { borderColor: selected ? color.accent : color.lineStrong } }}
    >
      <Column gap={6} style={{ height: 58, padding: 10, radius: 7, background: background!, borderColor: color.line, borderWidth: 1 }}>
        <Row style={{ width: 34, height: 4, radius: 2, background: foreground! }} />
        <Row gap={3}>{accents.slice(0, 5).map(accent => <Row key={accent} style={{ width: 9, height: 4, radius: 2, background: accent }} />)}</Row>
        <Row style={{ width: 20, height: 4, radius: 2, background: foreground!, opacity: 0.5 }} />
      </Column>
      <Row gap={6} align="center" style={{ padding: { left: 2 } }}>
        <Text size={12} weight={selected ? 650 : 500} color={selected ? color.text : color.muted}>{theme.value === "light" ? t("Light") : theme.label}</Text>
        {selected ? <Glyph name="check" size={12} color={color.accent} strokeWidth={2.5} /> : null}
      </Row>
    </Pressable>
  );
}

function Preview({ appearance, scheme }: { appearance: Appearance; scheme: (typeof THEMES)[number] }) {
  const [background, foreground, red, green, , blue] = scheme.colors;
  const line = (parts: [string, string][]) => <Row>{parts.map(([text, tint], index) => <Text key={index} size={appearance.fontSize} weight={appearance.fontWeight ?? 400} color={tint} style={{ fontFamily: appearance.fontFamily, whiteSpace: "pre" }}>{text}</Text>)}</Row>;
  return (
    <Column gap={2} style={{ padding: appearance.padding + 10, radius: 10, background: background!, borderColor: color.line, borderWidth: 1 }}>
      {line([["root@server", green!], [":", foreground!], ["~", blue!], ["$ ls -la", foreground!]])}
      {line([["drwxr-xr-x  ", foreground!], ["nginx-1.29.5", blue!], ["  error.log", red!]])}
      {line([["0O 1lI {}[] => != ", foreground!], [appearance.cursor === "beam" ? "▏" : appearance.cursor === "underline" ? "_" : "█", foreground!]])}
    </Column>
  );
}

function SettingsNav({ height }: { height: number }) {
  return (
    <Column gap={2} style={{ width: 188, height, padding: 12, radius: { topLeft: 14, bottomLeft: 14 }, background: color.canvas, borderColor: color.line, borderWidth: { right: 1 } }}>
      <Text size={11.5} weight={650} color={color.faint} style={{ padding: { left: 10, top: 6, bottom: 8 } }}>{t("SETTINGS")}</Text>
      {PAGES().map(item => {
        const active = page === item.value;
        return (
          <Pressable key={item.value} focusable onClick={() => openSettingsPage(item.value)} style={{ direction: "row", align: "center", gap: 10, height: 34, cursor: active ? "default" : "pointer", padding: { left: 10, right: 10 }, radius: 7, background: active ? color.raised : "transparent", hover: { background: active ? color.raised : color.hover } }}>
            <Glyph name={item.icon} size={15} color={active ? color.accent : color.muted} />
            <Text size={13} weight={active ? 600 : 500} color={active ? color.text : color.muted}>{item.label}</Text>
          </Pressable>
        );
      })}
      <Column flex={1} />
      <Text size={11} color={color.faint} style={{ padding: 10, lineHeight: 1.45 }}>{t("Saved in your vault and synced to your other devices.")}</Text>
    </Column>
  );
}

/** What the updates row says, from the last check. */
function updateHint(): string {
  if (!updatesConfigured()) return t("Updates are not set up in this build.");
  const update = updates.update;
  switch (updates.state) {
    case "checking": return t("Checking GitHub for a newer release…");
    case "downloading": return t("Downloading {version}: {percent}%", { version: update?.version ?? "", percent: updates.total ? Math.round(updates.received / updates.total * 100) : 0 });
    case "available": return t("Termio {version} is available.", { version: update!.version }) + (update!.notes ? " " + update!.notes : "");
    case "current": return t("Up to date, checked {when}.", { when: relativeTime(updates.checkedAt) });
    case "error": return t("The last check failed: {error}", { error: String(updates.error) });
    default: return t("Checked on launch and every few hours.");
  }
}

function Toggle({ value, onChange }: { value: boolean; onChange: (value: boolean) => void }) {
  return <Segments value={value ? "on" : "off"} options={[{ value: "off", label: t("Off") }, { value: "on", label: t("On") }] as const} onChange={next => onChange(next === "on")} />;
}

/** The security audit: off until turned on, then every group of checks and every outside contact on its own switch. */
function Security() {
  const audit = ui.auditSettings;
  return (
    <Column>
      <Setting label={t("Security audit")} hint={t("Checks a server for vulnerabilities and weak settings with one read-only script over SSH. Nothing is installed or written on the server.")}>
        <Toggle value={audit.enabled} onChange={enabled => saveAuditSettings({ enabled })} />
      </Setting>
      {audit.enabled ? (
        <Column>
          <Row gap={10} align="start" style={{ padding: 12, radius: 8, background: color.accentSoft, margin: { top: 16 } }}>
            <Glyph name="shield" size={15} color={color.accent} />
            <Text size={12.5} color={color.text} style={{ flex: 1, lineHeight: 1.5 }}>{t("To run it, point at a host in the list and pick its shield, or open the host and use its Security section. Once a host has a report, a badge next to its name shows the worst finding; pick it to open the report.")}</Text>
          </Row>
          <Text size={11.5} weight={650} color={color.faint} style={{ padding: { top: 22, bottom: 2 } }}>{t("CHECKS · WHAT THE SCRIPT READS ON THE SERVER")}</Text>
          {AUDIT_CATEGORIES.map(item => (
            <Setting key={item.value} label={t(item.label)} hint={t(item.hint)}>
              <Toggle value={auditCategoryOn(item.value)} onChange={on => saveAuditSettings({ categories: { ...audit.categories, [item.value]: on } })} />
            </Setting>
          ))}
          <Text size={11.5} weight={650} color={color.faint} style={{ padding: { top: 22, bottom: 2 } }}>{t("REACH · PRIVILEGES AND WHAT LEAVES THIS DEVICE")}</Text>
          <Setting label={t("Use sudo")} hint={t("Reads what needs root (password hash kinds, sudoers, firewall, other users' files) with sudo -n. Only passwordless sudo works: it never asks for a password. Without it those checks are partial unless you log in as root.")}>
            <Toggle value={audit.sudo} onChange={sudo => saveAuditSettings({ sudo })} />
          </Setting>
          <Setting label={t("Match packages against CVEs")} hint={t("Sends the installed package names and versions, and nothing else, from this device to OSV.dev to list known vulnerabilities. Debian, Ubuntu, Alpine, Rocky Linux and AlmaLinux.")}>
            <Toggle value={audit.cve} onChange={cve => saveAuditSettings({ cve })} />
          </Setting>
          <Setting label={t("Try open ports from here")} hint={t("Connects from this device to each port the server exposes, to tell what is really reachable. Skipped for hosts behind a jump host.")}>
            <Toggle value={audit.probe} onChange={probe => saveAuditSettings({ probe })} />
          </Setting>
        </Column>
      ) : null}
    </Column>
  );
}

async function chooseDownloadFolder(): Promise<void> {
  const folder = await dialogs.folder(t("Download folder"));
  if (folder) saveTransferSettings({ folder });
}

async function chooseEditor(): Promise<void> {
  const editor = await dialogs.pick(t("Choose the editor"), WINDOWS ? [{ name: t("Programs"), extensions: ["exe", "cmd", "bat"] }] : []);
  if (editor) saveTransferSettings({ editor });
}

/** Downloads: a save dialog each time or straight into a folder; and the editor remote files open in. */
function TransferSettingsPage() {
  const settings = ui.transferSettings;
  return (
    <Column>
      <Setting label={t("When downloading")} hint={t("Ask where to save each file, or save it straight into the download folder.")}>
        <Segments value={settings.download} options={[{ value: "ask", label: t("Always ask") }, { value: "folder", label: t("Save to the folder") }] as const} onChange={download => saveTransferSettings({ download })} />
      </Setting>
      <Setting label={t("Simultaneous transfers")} hint={t("Transfers of one file browser that run at once; the rest wait in the queue.")}>
        <Segments value={String(concurrentTransfers())} options={["1", "2", "3", "4", "5"].map(value => ({ value, label: value }))} onChange={value => saveTransferSettings({ concurrent: Number(value) })} />
      </Setting>
      <Setting label={t("Download folder")} hint={t("Empty: your Downloads folder.")} stacked>
        <Row gap={8} align="center">
          <TextField id="download-folder" value={settings.folder} placeholder={defaultDownloadFolder()} onChange={folder => saveTransferSettings({ folder }, true)} style={{ flex: 1, ...mono, fontSize: 12.5 }} />
          <Action icon="folder" label={t("Choose…")} onClick={() => { void chooseDownloadFolder(); }} />
        </Row>
      </Setting>
      <Setting label={t("If an uploaded file already exists")} hint={settings.uploadConflict && settings.uploadConflict !== "ask" ? t("Every upload over an existing file does this, as chosen with Always use this action.") : t("A dialog asks each time: overwrite, resume, rename or skip.")}>
          {settings.uploadConflict && settings.uploadConflict !== "ask" ? (
            <Row gap={8} align="center">
              <Text size={12.5} weight={600} color={color.muted}>{CONFLICT_LABELS()[settings.uploadConflict]}</Text>
              <Action label={t("Ask each time")} onClick={() => saveTransferSettings({ uploadConflict: "ask" })} />
            </Row>
          ) : (
            <Text size={12.5} weight={600} color={color.muted}>{t("Ask each time")}</Text>
          )}
        </Setting>
        <Setting label={t("If a downloaded file already exists")} hint={settings.downloadConflict && settings.downloadConflict !== "ask" ? t("Every download over an existing file does this, as chosen with Always use this action.") : t("A dialog asks each time: overwrite, resume, rename or skip.")}>
          {settings.downloadConflict && settings.downloadConflict !== "ask" ? (
            <Row gap={8} align="center">
              <Text size={12.5} weight={600} color={color.muted}>{CONFLICT_LABELS()[settings.downloadConflict]}</Text>
              <Action label={t("Ask each time")} onClick={() => saveTransferSettings({ downloadConflict: "ask" })} />
            </Row>
          ) : (
            <Text size={12.5} weight={600} color={color.muted}>{t("Ask each time")}</Text>
          )}
        </Setting>
        <Setting label={t("Default editor")} hint={t("Opens remote files picked with Open in the editor: the program's path, optionally with arguments. Empty: the system's app for the file type.")} stacked>
        <Row gap={8} align="center">
          <TextField id="default-editor" value={settings.editor} placeholder={t("System app")} onChange={editor => saveTransferSettings({ editor }, true)} style={{ flex: 1, ...mono, fontSize: 12.5 }} />
          <Action icon="file" label={t("Choose…")} onClick={() => { void chooseEditor(); }} />
        </Row>
      </Setting>
    </Column>
  );
}

const INTERVALS = [1, 2, 3, 5, 10, 15, 30, 60];

const METRIC_HINTS = (): Record<MetricId, string> => ({
  cpu: t("Share of the processor in use, across every core."),
  memory: t("Memory in use out of the total."),
  swap: t("Swap space in use out of the total."),
  load: t("Average number of tasks running or waiting for the processor."),
  disk: t("Space used on one mounted disk."),
  diskIo: t("Bytes read from and written to the disks each second."),
  network: t("Bytes received and sent each second."),
  processes: t("How many tasks the server runs (on Linux, processes and threads)."),
  temperature: t("A temperature sensor of the server."),
  uptime: t("Time since the server started."),
  host: t("The server's own name."),
});

function AmountSegments({ value, onChange }: { value: Amount; onChange: (value: Amount) => void }) {
  return <Segments value={value} options={[{ value: "percent", label: "%" }, { value: "absolute", label: t("Size") }] as const} onChange={onChange} />;
}

/** The control for a metric's own display options, when it has any. */
function MetricOptions({ metric }: { metric: MetricId }) {
  const options = monitor.settings.options;
  switch (metric) {
    case "memory":
    case "swap":
      return <AmountSegments value={options[metric]} onChange={value => { void saveMonitorSettings({ options: metric === "memory" ? { memory: value } : { swap: value } }); }} />;
    case "disk":
      return (
        <Row gap={8} align="center">
          <TextField id="monitor-disk-mount" value={options.diskMount} placeholder="/" onChange={diskMount => { void saveMonitorSettings({ options: { diskMount } }, true); }} style={{ width: 110, ...mono, fontSize: 12.5 }} />
          <AmountSegments value={options.disk} onChange={disk => { void saveMonitorSettings({ options: { disk } }); }} />
        </Row>
      );
    case "network":
      return <TextField id="monitor-interface" value={options.networkInterface} placeholder={t("All interfaces")} onChange={networkInterface => { void saveMonitorSettings({ options: { networkInterface } }, true); }} style={{ width: 140, ...mono, fontSize: 12.5 }} />;
    case "temperature":
      return <TextField id="monitor-sensor" value={options.temperatureSensor} placeholder={t("Hottest")} onChange={temperatureSensor => { void saveMonitorSettings({ options: { temperatureSensor } }, true); }} style={{ width: 140, ...mono, fontSize: 12.5 }} />;
    case "load":
      return <Segments value={options.load} options={[{ value: "1", label: t("1 min") }, { value: "all", label: t("1, 5, 15 min") }] as const} onChange={load => { void saveMonitorSettings({ options: { load } }); }} />;
    default:
      return null;
  }
}

/** The resource bar of SSH terminals: whether it shows, how often the server is sampled, where, and which metrics in which order. */
function MonitorPage() {
  const settings = monitor.settings;
  const names = METRIC_NAMES();
  const hints = METRIC_HINTS();
  const shown = settings.metrics;
  const ordered = [...shown, ...METRICS.filter(metric => !shown.includes(metric))];
  return (
    <Column>
      <Setting label={t("Show server resources")} hint={t("Shows the CPU, memory, disks and network of the server on SSH terminals; click them for every detail. Turning it on or off applies to new connections.")}>
        <Toggle value={settings.enabled} onChange={enabled => { void saveMonitorSettings({ enabled }); }} />
      </Setting>
      {settings.enabled ? (
        <Column>
          <Setting label={t("Update every")} hint={t("Seconds between samples. Changes apply to new connections.")} stacked>
            <Segments value={String(settings.interval)} options={INTERVALS.map(value => ({ value: String(value), label: `${value}s` }))} onChange={value => { void saveMonitorSettings({ interval: Number(value) }); }} />
          </Setting>
          <Setting label={t("Position")} hint={t("Centred in the status bar, or a bar of its own over or under the terminal.")} stacked>
            <Segments value={settings.position} options={[{ value: "status", label: t("Status bar") }, { value: "top", label: t("Top") }, { value: "bottom", label: t("Bottom") }] as const} onChange={position => { void saveMonitorSettings({ position }); }} />
          </Setting>
          <Text size={11.5} weight={650} color={color.faint} style={{ padding: { top: 22, bottom: 2 } }}>{t("METRICS · IN THE ORDER THE BAR SHOWS THEM")}</Text>
          {ordered.map(metric => {
            const at = shown.indexOf(metric);
            const on = at >= 0;
            return (
              <Setting key={metric} label={names[metric]} hint={hints[metric]}>
                <Row gap={8} align="center">
                  {on ? <MetricOptions metric={metric} /> : null}
                  <Toggle value={on} onChange={value => { void toggleMetric(metric, value); }} />
                  {on ? (
                    <Row gap={2} align="center">
                      {at > 0 ? <IconAction icon="up" id={`monitor-up-${metric}`} label={t("Move {name} earlier", { name: names[metric] })} onClick={() => { void moveMetric(metric, -1); }} /> : <Row style={{ width: 30, shrink: 0 }} />}
                      {at < shown.length - 1 ? <IconAction icon="down" id={`monitor-down-${metric}`} label={t("Move {name} later", { name: names[metric] })} onClick={() => { void moveMetric(metric, 1); }} /> : <Row style={{ width: 30, shrink: 0 }} />}
                    </Row>
                  ) : <Row style={{ width: 62, shrink: 0 }} />}
                </Row>
              </Setting>
            );
          })}
        </Column>
      ) : null}
    </Column>
  );
}

/** The filter being typed on the Name filters page. */
let newFilter = "";

function addTypedFilter(): void {
  if (!newFilter.trim()) return;
  void addNameFilter(newFilter);
  newFilter = "";
  refresh();
}

/** Saved name filters: each hides matching entries of the remote file list while it is on. */
function NameFiltersPage() {
  return (
    <Column>
      <Setting label={t("Add a filter")} hint={t("A name, or a pattern where * stands for any text and ? for one character; case is ignored. Filters that are on hide matching files and folders in the remote list, together with the quick filter.")} stacked>
        <Row gap={8} align="center">
          <TextField id="name-filter-new" value={newFilter} placeholder="*.log" onChange={value => { newFilter = value; refresh(); }} onSubmit={addTypedFilter} style={{ flex: 1, ...mono, fontSize: 12.5 }} />
          <Action icon="plus" label={t("Add")} disabled={!newFilter.trim()} onClick={addTypedFilter} />
        </Row>
      </Setting>
      {nameFilters.list.map((filter, index) => (
        <Setting key={`${index}-${filter.pattern}`} label={filter.pattern}>
          <Row gap={8} align="center">
            <Toggle value={filter.enabled} onChange={enabled => { void toggleNameFilter(index, enabled); }} />
            <IconAction icon="trash" label={t("Remove the filter {pattern}", { pattern: filter.pattern })} onClick={() => { void removeNameFilter(index); }} />
          </Row>
        </Setting>
      ))}
      {nameFilters.list.length ? null : <Text size={12.5} color={color.faint} style={{ padding: { top: 16 } }}>{t("No saved filters.")}</Text>}
    </Column>
  );
}

/**
 * Holds the keyboard while keys are recorded: a focusable box, not a button, so Enter and Space
 * click nothing, and Escape stays here (ending the recording) instead of closing the dialog.
 * Tab may move the focus away: it comes straight back.
 */
function Recorder({ action }: { action: ShortcutAction }) {
  const id = `shortcut-recorder-${action}`;
  return (
    <Row
      id={id}
      focusable
      autoFocus
      onEscape={stopRecording}
      onBlur={() => { if (shortcuts.recording === action && ui.settingsOpen) dialogs.focus(id); }}
      align="center"
      style={{ height: 34, shrink: 0, padding: { left: 12, right: 12 }, radius: radius.control, background: color.accent }}
    >
      <Text size={13} weight={600} color={color.accentInk} style={{ whiteSpace: "nowrap" }}>{t("Press keys…")}</Text>
    </Row>
  );
}

/** Each app action with its keys: a click records new ones, a clash with another action or a reserved key is flagged. */
function ShortcutsPage() {
  const clashes = conflicts();
  return (
    <Column>
      <Setting label={t("Shift inside a terminal")} hint={t("Shells and editors use Ctrl+W, Ctrl+L, Ctrl+K and Ctrl+N themselves, so inside a tab every shortcut also takes Shift. Off: the keys work as set everywhere, and the terminal no longer gets them.")}>
        <Toggle value={shortcuts.terminalShift} onChange={on => { void setTerminalShift(on); }} />
      </Setting>
      {SHORTCUTS.map(item => {
        const recording = shortcuts.recording === item.id;
        const clash = clashes[item.id];
        const changed = shortcuts.bindings[item.id] !== item.keys;
        // The default tab digits share the doubt, but they work on layouts with digits under Shift.
        const homeOnly = changed && !worksInTabs(item.id);
        const notes = [
          clash ? t("Also used by {actions}", { actions: clash.map(clashLabel).join(", ") }) : "",
          homeOnly ? t("Only outside a tab: with the Shift added there, {keys} types another character.", { keys: comboText(shortcuts.bindings[item.id]) }) : "",
        ].filter(Boolean).join(" ");
        const hint = recording
          ? shortcuts.refused ? t("Use Ctrl, Alt or {meta} with the key, or a function key. Escape cancels.", { meta: comboText("Meta") }) : t("Press the new combination. Escape cancels.")
          : notes || undefined;
        return (
          <Setting key={item.id} label={item.label()} hint={hint}>
            <Row gap={6} align="center">
              {(clash || homeOnly) && !recording ? <Glyph name="alert" size={15} color={color.warn} /> : null}
              {recording ? <Recorder action={item.id} /> : <Action label={comboText(shortcuts.bindings[item.id])} onClick={() => startRecording(item.id)} />}
              {changed ? <IconAction icon="refresh" id={`shortcut-reset-${item.id}`} label={t("Back to {keys}", { keys: comboText(item.keys) })} onClick={() => { void resetShortcut(item.id); }} /> : <Row style={{ width: 30, shrink: 0 }} />}
            </Row>
          </Setting>
        );
      })}
      <Setting label={t("Default shortcuts")} hint={t("Every action back to its original keys, with Shift inside a terminal.")}>
        <Action label={t("Reset all")} icon="refresh" onClick={() => { void resetShortcuts(); }} />
      </Setting>
    </Column>
  );
}

function About() {
  const busy = updates.state === "checking" || updates.state === "downloading";
  const install = canSelfUpdate() ? t("Install and restart") : ANDROID ? t("Download APK") : t("Open download page");
  return (
    <Column>
      <Setting label={t("Version")} hint={t("Termio, an SSH terminal for slow and distant links.")}>
        <Text size={13} weight={600} color={color.muted}>{version}</Text>
      </Setting>
      <Setting label={t("Updates")} hint={updateHint()}>
        <Row gap={8}>
          {updates.state === "available" ? <Action label={install} tone="primary" icon="download" onClick={() => { void applyUpdate(); }} /> : null}
          <Action label={t("Check now")} icon="refresh" disabled={busy || !updatesConfigured()} onClick={() => { void checkUpdates(); }} />
        </Row>
      </Setting>
      <Setting label={t("Release notes")} hint={t("Every version and its changes on GitHub.")}>
        <Action label={t("Open")} onClick={() => openPage(releasePage())} />
      </Setting>
    </Column>
  );
}

/** App settings in a dialog, saved in the vault so they follow it to every device. */
export function Settings() {
  const appearance: Appearance = ui.appearance;
  const scheme = THEMES.find(theme => theme.value === appearance.theme) ?? THEMES[0]!;
  const narrow = compact();
  const width = dialogWidth(820);
  const height = Math.min(560, viewport().height - 48);
  const gutter = narrow ? 16 : 28;
  // The Shortcuts page goes away when a touch screen takes over, and a recording with it.
  if (!PAGES().some(item => item.value === page)) {
    page = "appearance";
    stopRecording();
  }
  return (
    <Dialog open={ui.settingsOpen} onOpenChange={settingsOpenChange} width={width} closeOnOverlay closeOnEscape showClose={false} style={{ maxWidth: "100%", padding: 0, background: color.panel, borderColor: color.lineStrong, borderWidth: 1, radius: 14 }}>
      <Row align="stretch" style={{ width, height, radius: 14, overflow: "hidden" }}>
        {narrow ? null : <SettingsNav height={height} />}
        <Column flex={1} style={{ minWidth: 0, height }}>
          <Row align="center" justify="between" style={{ height: 58, shrink: 0, padding: { left: gutter, right: 14 }, borderColor: color.line, borderWidth: { bottom: 1 } }}>
            <Text size={16} weight={650} color={color.text}>{PAGES().find(item => item.value === page)!.label}</Text>
            <IconAction icon="x" label={t("Close settings")} onClick={closeSettings} />
          </Row>
          {narrow ? (
            // No room for the side list on a phone: the pages become a switch under the title.
            <Scroll orientation="horizontal" style={{ height: 46, shrink: 0, scrollbarWidth: "none" }}>
              <Row style={{ alignSelf: "start", padding: { left: gutter, right: gutter, top: 12 } }}>
                <Segments value={page} options={PAGES()} onChange={openSettingsPage} />
              </Row>
            </Scroll>
          ) : null}
          <Scroll flex={1} style={{ minHeight: 0 }}>
            <Column style={{ padding: { left: gutter, right: gutter, bottom: 20 } }}>
              {page === "appearance" ? (
                <Column>
                  <Setting label={t("Language")} hint={t("Following the system picks Portuguese on a Portuguese system and English elsewhere.")}>
                      <Select style={{ width: narrow ? "100%" : 220 }} id="language" value={appearance.language ?? "auto"} options={LANGUAGES()} onValueChange={value => saveAppearance({ language: value as LanguageChoice })} />
                    </Setting>
                    <Setting label={t("Color scheme")} hint={t("The whole app and every terminal follow it.")} stacked>
                    {narrow ? (
                      // Five swatches do not fit a phone: they scroll sideways.
                      <Scroll orientation="horizontal" style={{ height: 104, scrollbarWidth: "none" }}>
                        <Row gap={8}>{THEMES.map(theme => <ThemeSwatch key={theme.value} theme={theme} selected={theme.value === scheme.value} narrow />)}</Row>
                      </Scroll>
                    ) : (
                      <Row gap={8}>{THEMES.map(theme => <ThemeSwatch key={theme.value} theme={theme} selected={theme.value === scheme.value} />)}</Row>
                    )}
                  </Setting>
                  <Setting label={t("Font")} hint={t("Falls back to the next monospace font when missing here.")}>
                    <Select style={{ width: narrow ? "100%" : 220 }} id="font-family" value={chosenFont(appearance.fontFamily, appearance.fontWeight)?.name ?? appearance.fontFamily} options={fontOptions(appearance.fontFamily, appearance.fontWeight)} onValueChange={pickFont} />
                  </Setting>
                  <FontInstallRow appearance={appearance} />
                  <Setting label={t("Size")}>
                    <Segments value={String(appearance.fontSize)} options={SIZES.map(size => ({ value: String(size), label: String(size) }))} onChange={value => saveAppearance({ fontSize: Number(value) })} />
                  </Setting>
                  <Column style={{ padding: { top: 18 } }}><Preview appearance={appearance} scheme={scheme} /></Column>
                </Column>
              ) : page === "about" ? (
                <About />
                ) : page === "security" ? (
                <Security />
                ) : page === "filters" ? (
                <NameFiltersPage />
                ) : page === "shortcuts" ? (
                <ShortcutsPage />
                ) : page === "transfers" ? (
                <TransferSettingsPage />
                ) : page === "monitor" ? (
                <MonitorPage />
                ) : (
                  <Column>
                  <Setting label={t("Cursor")}>
                    <Segments value={appearance.cursor} options={[{ value: "block", label: t("Block") }, { value: "beam", label: t("Bar") }, { value: "underline", label: t("Underline") }] as const} onChange={cursor => saveAppearance({ cursor })} />
                  </Setting>
                  <Setting label={t("Padding")} hint={t("Space between the text and the edge of the pane.")}>
                    <Segments value={String(appearance.padding)} options={[0, 4, 6, 10, 16].map(padding => ({ value: String(padding), label: `${padding}` }))} onChange={value => saveAppearance({ padding: Number(value) })} />
                  </Setting>
                  <Setting label={t("Right button copies and pastes")} hint={t("With text selected it copies it; with nothing selected it pastes. In programs that use the mouse, hold Shift.")}>
                    <Segments value={appearance.rightButtonClipboard === false ? "off" : "on"} options={[{ value: "off", label: t("Off") }, { value: "on", label: t("On") }] as const} onChange={value => saveAppearance({ rightButtonClipboard: value === "on" })} />
                  </Setting>
                  <Setting label={t("Ctrl+C and Ctrl+V copy and paste")} hint={t("Ctrl+C copies only while text is selected; otherwise it interrupts the program. Off: both go to the program. Ctrl+Shift+C and Ctrl+Shift+V always copy and paste.")}>
                    <Segments value={appearance.ctrlClipboard === false ? "off" : "on"} options={[{ value: "off", label: t("Off") }, { value: "on", label: t("On") }] as const} onChange={value => saveAppearance({ ctrlClipboard: value === "on" })} />
                  </Setting>
                  {ANDROID ? (
                    <Setting label={t("Unlock with fingerprint")} hint={t("The vault password is sealed by this phone's secure hardware; your fingerprint or screen lock opens it.")}>
                      <Segments value={ui.fingerprint ? "on" : "off"} options={[{ value: "off", label: t("Off") }, { value: "on", label: t("On") }] as const} onChange={value => { void setFingerprint(value === "on"); }} />
                    </Setting>
                  ) : null}
                  {/* Only Windows offers a choice of shells; elsewhere a local tab runs the system's. */}
                  {WINDOWS ? (
                    <Setting label={t("Local shell")} hint={t("What a new local tab runs.")}>
                      <Select style={{ width: narrow ? "100%" : 220 }} id="local-shell" value={appearance.shell} options={SHELLS()} onValueChange={shell => saveAppearance({ shell })} />
                    </Setting>
                  ) : null}
                  <Column style={{ padding: { top: 18 } }}><Preview appearance={appearance} scheme={scheme} /></Column>
                </Column>
              )}
            </Column>
          </Scroll>
        </Column>
      </Row>
    </Dialog>
  );
}
