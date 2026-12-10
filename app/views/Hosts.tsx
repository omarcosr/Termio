import { Column, Pressable, Row, Scroll, Select, Text, type Style } from "@tarve/core";
import {
  activate,
  connect,
  duplicateHost,
  editHost,
  newHost,
  openFiles,
  openAudit,
  parseQuickConnect,
  removeHost,
  saveHost,
  ui,
  type HostData,
  type VaultRecord, dialogs, importScanned, refresh, scanImport, type ImportHost, type ImportScan, type ImportSource } from "../state/store";
import { AgentCard } from "./AgentCard";
import { AuditCard, AuditChip } from "./Audit";
import { copyText, openMenu, type MenuEntry } from "./Files";
import { Glyph } from "../ui/icons";
import { ANDROID, Action, compact, Dialog, dialogWidth, Field, gutter, Hint, IconAction, Label, Segments, TextField, TextLine, mono, relativeTime, touch } from "../ui/kit";
import { color, labels, radius } from "../ui/tokens";
import { compareNames, t } from "../i18n";

let quick = "";
/** Whether the title bar has room for the quick-connect field (the hosts page shows it otherwise); undefined until measured. */
export const quickBar: { shown: boolean | undefined } = { shown: undefined };

export function address(host: HostData): string {
  const user = host.user ? `${host.user}@` : "";
  const port = host.port && host.port !== 22 ? `:${host.port}` : "";
  return `${user}${host.address}${port}`;
}

export function matches(host: VaultRecord<HostData>, query: string): boolean {
  if (!query) return true;
  const haystack = `${host.data.name} ${host.data.address} ${host.data.user ?? ""} ${host.data.group ?? ""}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every(word => haystack.includes(word));
}

function quickConnect(text: string): void {
  const parsed = parseQuickConnect(text);
  if (!parsed) return;
  const existing = ui.hosts.find(host => host.data.address === parsed.address && (host.data.port ?? 22) === parsed.port && (!parsed.user || host.data.user === parsed.user));
  quick = "";
  if (existing) return connect(existing.id);
  // A new address: save it first so the password or key has somewhere to live. The editor lives
  // on the hosts page, and the field sits in the title bar over any tab.
  ui.view = "hosts";
  activate("home");
  newHost({ ...parsed, name: parsed.address });
}

/** `user@host:port` to a session: in the title bar on a desktop, atop the hosts on a phone. */
export function QuickConnect({ bar = false }: { bar?: boolean }) {
  const parsed = parseQuickConnect(quick);
  // In the title bar the field is a quiet pill on the panel: no frame until it is pointed at or
  // focused, the UI font for the hint and the monospace only for what is typed.
  const style: Style = bar
    ? { flex: 1, minWidth: 0, height: 30, radius: 15, background: color.canvas, borderColor: "transparent", padding: { left: 32, right: parsed ? 44 : 12 }, fontSize: 12.5, ...(quick ? mono : {}), hover: { borderColor: color.line }, focus: { borderColor: color.accent, outlineWidth: 0 } }
    : { flex: 1, minWidth: 0, padding: { left: 34, right: 10 }, ...mono, fontSize: 12.5 };
  return (
    <Row flex={1} align="center" style={{ position: "relative", minWidth: 0, overflow: "hidden" }}>
      <TextField id="quick-connect" value={quick} placeholder={bar ? "ssh user@host:port" : t("Connect to user@host:port")} onChange={value => { quick = value; }} onSubmit={quickConnect} style={style} />
      <Row style={{ position: "absolute", left: 11, pointerEvents: "none" }}>
        <Glyph name="terminal" size={bar ? 13 : 14} color={parsed ? color.accent : color.faint} />
      </Row>
      {bar && parsed ? (
        <Row style={{ position: "absolute", right: 6, height: 18, padding: { left: 6, right: 6 }, radius: 5, background: color.raised, align: "center", pointerEvents: "none" }}>
          <Text size={10.5} weight={600} color={color.muted}>{t("Enter")}</Text>
        </Row>
      ) : null}
    </Row>
  );
}

/** `ssh` as typed in a terminal, through the jump host when there is one. */
export function sshCommand(host: HostData): string {
  const jump = host.jump ? ui.hosts.find(other => other.id === host.jump)?.data : undefined;
  const parts = ["ssh"];
  if (jump) parts.push("-J", address(jump));
  if (host.port && host.port !== 22) parts.push("-p", String(host.port));
  parts.push(host.user ? `${host.user}@${host.address}` : host.address);
  return parts.join(" ");
}

function hostMenu(host: VaultRecord<HostData>): MenuEntry[] {
  const items: MenuEntry[] = [
    { icon: "play", label: t("Connect"), detail: "Enter", run: () => connect(host.id) },
    { icon: "folder", label: t("Files"), run: () => openFiles(host.id) },
  ];
  if (ui.auditSettings.enabled) items.push({ icon: "shield", label: t("Security audit"), run: () => openAudit(host.id) });
  items.push(
    "-",
    { icon: "pencil", label: t("Edit"), run: () => editHost(host.id) },
    { icon: "copyPlus", label: t("Duplicate"), run: () => duplicateHost(host.id) },
    "-",
    { icon: "copy", label: t("Copy address"), detail: address(host.data), run: () => copyText(address(host.data)) },
    { icon: "terminal", label: t("Copy the SSH command"), run: () => copyText(sshCommand(host.data)) },
    "-",
    { icon: "trash", label: t("Delete"), danger: true, run: () => askRemove(host.id) },
  );
  return items;
}

let removing: string | undefined;

function askRemove(id: string): void {
  removing = id;
  refresh();
}

function RemoveHostDialog() {
  const host = ui.hosts.find(record => record.id === removing);
  const close = () => { removing = undefined; refresh(); };
  return (
    <Dialog
      open={host !== undefined}
      onOpenChange={open => { if (!open) close(); }}
      title={t("Delete {name}?", { name: host?.data.name ?? "" })}
      width={dialogWidth(420)}
      closeOnOverlay
      closeOnEscape
      footer={
        <Row gap={8} justify="end">
          <Action label={t("Cancel")} onClick={close} />
          <Action tone="danger" icon="trash" label={t("Delete")} onClick={() => { if (host) removeHost(host.id); close(); }} />
        </Row>
      }
    >
      <Text size={13} color={color.muted}>{t("The host and its saved password leave the vault, on every synced device too. Open sessions stay open.")}</Text>
    </Dialog>
  );
}

function HostRow({ host }: { host: VaultRecord<HostData> }) {
  const data = host.data;
  const active = ui.editing?.id === host.id;
  const narrow = compact();
  const jump = data.jump ? ui.hosts.find(other => other.id === data.jump)?.data.name : undefined;
  const audit = ui.auditSettings.enabled;
  const context = (position: { x: number; y: number }) => openMenu(position.x, position.y, hostMenu(host));
  return (
    <Pressable
      key={host.id}
      focusable
      onClick={() => connect(host.id)}
      onContextMenu={context}
      onKeyDown={key => { if (key === "Enter") connect(host.id); }}
      style={{
        direction: "row",
        align: "center",
        gap: narrow ? 8 : 12,
        height: narrow ? 56 : 48,
        padding: { left: 14, right: 8 },
        radius: radius.control,
        background: ui.editing?.id === host.id ? color.raised : "transparent",
        hover: { background: color.raised },
        group: true,
        focusVisible: { outlineWidth: 2, outlineColor: color.accent },
      }}
    >
      <Row style={{ width: 8, height: 8, radius: 4, background: labels[data.color ?? "slate"] ?? labels.slate }} />
      <Column flex={1} gap={2} style={{ minWidth: 0 }}>
        <Text size={13.5} weight={600} color={color.text} style={{ whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{data.name}</Text>
        <TextLine height={18} size={12} gap={8} style={{ minWidth: 0, overflow: "hidden" }}>
          <Text size={12} color={color.muted} style={{ ...mono, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", shrink: 1, minWidth: 0 }}>{address(data)}</Text>
          {jump && !narrow ? (
            <TextLine height={18} size={12} gap={4} style={{ shrink: 0 }}>
              <Glyph name="route" size={12} color={color.faint} style={{ alignSelf: "center" }} />
              <Text size={12} color={color.faint} style={{ whiteSpace: "nowrap" }}>{t("via {jump}", { jump })}</Text>
            </TextLine>
          ) : null}
        </TextLine>
      </Column>
      <Row gap={6} align="center">
        {audit ? <AuditChip hostId={host.id} /> : null}
        {data.key ? <Glyph name="key" size={13} color={color.faint} /> : null}
        {narrow ? null : <Text size={11.5} color={color.faint} style={{ width: 84, textAlign: "end", whiteSpace: "nowrap" }}>{relativeTime(data.lastConnected)}</Text>}
      </Row>
      {/* A finger has no hover: the buttons stay visible, and the row itself connects. */}
      {/* The native hover state shows them, so the pointer does not wait on a re-render of the app. */}
      <Row gap={2} style={{ opacity: active || touch() ? 1 : 0, groupHover: { opacity: 1 }, width: narrow ? undefined : audit ? 128 : 96, shrink: 0, justify: "end" }}>
        {audit && !ui.audits[host.id] && ui.auditRuns[host.id]?.state !== "running" ? <IconAction id={`host-${host.id}-audit`} icon="shield" label={t("Security audit of {name}", { name: data.name })} onClick={() => openAudit(host.id)} onContextMenu={context} /> : null}
        <IconAction id={`host-${host.id}-files`} icon="folder" label={t("Files on {name}", { name: data.name })} onClick={() => openFiles(host.id)} onContextMenu={context} />
        <IconAction id={`host-${host.id}-edit`} icon="pencil" label={t("Edit {name}", { name: data.name })} onClick={() => editHost(host.id)} onContextMenu={context} />
        {narrow ? null : <IconAction id={`host-${host.id}-connect`} icon="play" label={t("Connect to {name}", { name: data.name })} color={color.accent} onClick={() => connect(host.id)} onContextMenu={context} />}
      </Row>
    </Pressable>
  );
}

let importOpen = false;
let importSource: ImportSource = "sshConfig";
let importScan: ImportScan | undefined;
let importChosen = new Set<string>();
let importKeys = true;

const sources = (): { value: ImportSource; label: string }[] => [
  { value: "sshConfig", label: "~/.ssh/config" },
  { value: "filezilla", label: "FileZilla" },
  { value: "termius", label: "Termius" },
];

/** Reads the hosts of `source` and ticks every one the vault does not have yet. */
async function scan(source: ImportSource): Promise<void> {
  importSource = source;
  importScan = undefined;
  ui.error = undefined;
  refresh();
  const scanned = await scanImport(source);
  // Another source picked meanwhile owns the list.
  if (importSource !== source) return;
  importScan = scanned;
  importChosen = new Set(importScan?.hosts.filter(host => !host.exists).map(host => host.key) ?? []);
  refresh();
}

/** Opens the import picker on `~/.ssh/config`. */
/** Closes the import dialog; false when it was not open (Android Back). */
export function closeImport(): boolean {
  if (!importOpen) return false;
  importOpen = false;
  return true;
}

function openImport(): void {
  importKeys = true;
  importOpen = true;
  void scan("sshConfig");
}

function reach(host: ImportHost): string {
  const user = host.user ? `${host.user}@` : "";
  const port = host.port && host.port !== 22 ? `:${host.port}` : "";
  return `${user}${host.address}${port}`;
}

function emptyText(): string {
  if (ui.error) return ui.error;
  if (!importScan) return t("Reading {from}…", { from: sources().find(source => source.value === importSource)!.label });
  if (importSource === "filezilla") return importScan?.skipped ? t("FileZilla has {count} sites, none of them SFTP: only SFTP sites are SSH servers.", { count: importScan.skipped }) : t("FileZilla's Site Manager has no sites.");
  if (importSource === "termius") return importScan?.skipped ? t("Termius has {count} entries that could not be read: it may have changed how it stores them.", { count: importScan.skipped }) : t("Termius has no saved hosts: log in to Termius once on this computer.");
  return t("No named hosts in ~/.ssh/config: a Host line with * or ? describes a pattern, not a server.");
}

function summary(scan: ImportScan): string {
  const skipped = scan.skipped ? ", " + t("{count} skipped (not SSH)", { count: scan.skipped }) : "";
  return t("{count} hosts{skipped}", { count: scan.hosts.length, skipped });
}

/** Hosts saved by OpenSSH, FileZilla or Termius, ticked off before they are saved into the vault. */
function ImportHosts() {
  const hosts = importScan?.hosts ?? [];
  const chosen = hosts.filter(host => importChosen.has(host.key));
  const label = chosen.length === 1 ? t("Import 1 host") : t("Import {count} hosts", { count: chosen.length });
  const from = importScan?.source ?? importSource;
  const withKeys = hosts.some(host => host.identityFile || host.hasKey);
  const allOn = hosts.length > 0 && chosen.length === hosts.length;
  return (
    <Dialog
      open={importOpen}
      onOpenChange={open => { importOpen = open; refresh(); }}
      title={t("Import hosts")}
      width={dialogWidth(620)}
      footer={
        <Row gap={8} justify="end">
          <Action label={t("Cancel")} onClick={() => { importOpen = false; refresh(); }} />
          <Action tone="primary" icon="download" label={label} disabled={chosen.length === 0} onClick={() => { importOpen = false; void importScanned(chosen.map(host => host.key), importKeys, from); }} />
        </Row>
      }
    >
      <Column gap={14}>
        <Row gap={10} align="center">
          <Segments value={importSource} options={sources()} onChange={value => { void scan(value); }} />
        </Row>
        {importScan ? <Text size={11.5} color={color.faint} style={{ ...mono, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{importScan.path}</Text> : null}
        {hosts.length === 0 ? (
          <Text size={13} color={color.muted} style={{ lineHeight: 1.45 }}>{emptyText()}</Text>
        ) : (
          <Column gap={6}>
            <Row align="center" justify="between">
              <Text size={12} color={color.muted}>{summary(importScan!)}</Text>
              <Action label={allOn ? t("Select none") : t("Select all")} onClick={() => { importChosen = new Set(allOn ? [] : hosts.map(host => host.key)); refresh(); }} />
            </Row>
            <Scroll style={{ maxHeight: 300 }}>
              <Column gap={2}>
                {hosts.map(host => {
                  const on = importChosen.has(host.key);
                  return (
                    <Pressable
                      key={host.key}
                      focusable
                      control={{ role: "checkbox", label: host.name, checked: on }}
                      onClick={() => {
                        if (on) importChosen.delete(host.key);
                        else importChosen.add(host.key);
                        refresh();
                      }}
                      style={{ direction: "row", align: "center", gap: 10, height: 42, padding: { left: 10, right: 10 }, radius: radius.control, hover: { background: color.raised } }}
                    >
                      <Row
                        align="center"
                        justify="center"
                        style={{ width: 16, height: 16, radius: 4, borderColor: on ? color.accent : color.lineStrong, borderWidth: 1, background: on ? color.accentSoft : "transparent" }}
                      >
                        {on ? <Glyph name="check" size={11} color={color.accent} strokeWidth={2.5} /> : null}
                      </Row>
                      <Column flex={1} gap={2} style={{ minWidth: 0 }}>
                        <Row gap={8} align="center">
                          <Text size={13} weight={600} color={color.text} style={{ whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{host.name}</Text>
                          {host.group ? <Text size={11} color={color.faint}>{host.group}</Text> : null}
                        </Row>
                        <Text size={11.5} color={color.faint} style={{ ...mono, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{reach(host)}</Text>
                      </Column>
                      {host.exists ? <Text size={11} color={color.warn}>{t("already saved")}</Text> : null}
                      {host.hasPassword ? <Glyph name="lock" size={13} color={color.faint} /> : null}
                      {host.identityFile || host.hasKey ? <Glyph name="key" size={13} color={color.faint} /> : null}
                    </Pressable>
                  );
                })}
              </Column>
            </Scroll>
          </Column>
        )}
        {withKeys ? (
          <Column gap={6}>
            <Label>{t("Key files")}</Label>
            <Segments
              value={importKeys ? "keys" : "hosts"}
              options={[{ value: "hosts", label: t("Hosts only") }, { value: "keys", label: t("Import keys too") }]}
              onChange={value => { importKeys = value === "keys"; refresh(); }}
            />
            <Hint>{t("Key files the hosts name are copied into the vault; encrypted ones are left where they are. Keys kept inside Termius come with their passphrase.")}</Hint>
          </Column>
        ) : null}
        <Hint>{t("Saved passwords come along, encrypted in the vault. FileZilla passwords behind its master password cannot be read: those hosts come without one. Termius has no export: its hosts are read from the app's own data.")}</Hint>
      </Column>
    </Dialog>
  );
}

function Empty() {
  return (
    <Column flex={1} align="center" justify="center" gap={10} style={{ padding: compact() ? 20 : 40 }}>
      <Text size={17} weight={650} color={color.text}>{t("No hosts yet")}</Text>
      <Text size={13} color={color.muted} style={{ textAlign: "center", maxWidth: 380, lineHeight: 1.5 }}>
        {t("Type user@server above and press Enter, or add one with its password or key. Everything you save is encrypted in your vault.")}
      </Text>
      <Row style={{ margin: { top: 8 } }} gap={8}>
        {ANDROID ? null : <Action icon="download" label={t("Import")} onClick={openImport} />}
        <Action tone="primary" icon="plus" label={t("New host")} onClick={() => newHost()} />
      </Row>
    </Column>
  );
}

function Editor() {
  const editing = ui.editing!;
  const data = editing.data;
  const usesKey = Boolean(data.key);
  const keyOptions = ui.keys.map(key => ({ value: key.id, label: `${key.data.name} · ${key.data.algorithm}` }));
  const jumpOptions = [{ value: "", label: t("Direct connection") }, ...ui.hosts.filter(host => host.id !== editing.id).map(host => ({ value: host.id, label: host.data.name }))];
  return (
    <Column style={compact()
      // A phone has no room beside the list: the editor covers it, and takes the presses over it
      // (a press on a label would otherwise focus the quick-connect field hidden behind).
      ? { position: "absolute", left: 0, top: 0, right: 0, bottom: 0, background: color.panel, pointerEvents: "block" }
      : { width: 360, shrink: 1, minWidth: 300, background: color.panel, borderColor: color.line, borderWidth: { left: 1 } }}>
      <Row align="center" justify="between" style={{ height: 56, padding: { left: 20, right: 12 } }}>
        <Text size={15} weight={650} color={color.text}>{editing.id ? t("Edit host") : editing.copyOf ? t("Duplicate host") : t("New host")}</Text>
        <IconAction icon="x" label={t("Close")} onClick={() => { ui.editing = undefined; ui.error = undefined; }} />
      </Row>
      <Scroll flex={1}>
        <Column gap={16} style={{ padding: { left: 20, right: 20, bottom: 20 } }}>
          <Field id="host-name" label={t("Name")} value={data.name} placeholder={t("Production API")} onChange={value => { data.name = value; }} />
          <Row gap={10}>
            <Field label={t("Address")} value={data.address} placeholder={t("203.0.113.10 or host.example.com")} monospace grow={3} onChange={value => { data.address = value; }} />
            {/* Empty while cleared, not a re-filled "22" that the next keystrokes append to ("22" + "121"). */}
            <Field label={t("Port")} value={data.port ? String(data.port) : ""} placeholder="22" monospace grow={1} onChange={value => { const port = Number(value.replace(/\D/g, "").slice(0, 5)); data.port = port > 0 && port <= 65535 ? port : undefined; }} />
          </Row>
          <Field label={t("User")} value={data.user ?? ""} placeholder="root" monospace onChange={value => { data.user = value; }} />
          <Column gap={8}>
            <Label>{t("Sign in with")}</Label>
            <Segments
              value={usesKey ? "key" : "password"}
              options={[{ value: "password", label: t("Password") }, { value: "key", label: t("Key") }]}
              onChange={value => { data.key = value === "key" ? (ui.keys[0]?.id ?? "") : undefined; }}
            />
            {usesKey || data.key === "" ? (
              keyOptions.length ? (
                <Select style={{ width: "100%" }} id="host-key" value={data.key || undefined} options={keyOptions} placeholder={t("Choose a key")} onValueChange={value => { data.key = value; }} />
              ) : (
                <Hint>{t("No keys yet. Create or import one under Keychain.")}</Hint>
              )
            ) : (
              <TextField
                type="password"
                value={data.password ?? ""}
                placeholder={data.hasPassword ? t("Saved. Type to replace it") : t("Password")}
                onChange={value => { data.password = value; }}
              />
            )}
          </Column>
          <Column gap={6}>
            <Label>{t("Jump host")}</Label>
            <Select style={{ width: "100%" }} id="host-jump" value={data.jump ?? ""} options={jumpOptions} onValueChange={value => { data.jump = value || undefined; }} />
            <Hint>{t("Reach this server through another one, like ProxyJump.")}</Hint>
          </Column>
          <Column gap={6}>
            <Label>{t("Session")}</Label>
            <Segments
              value={data.agent === false ? "ssh" : "agent"}
              options={[{ value: "agent", label: t("Resumable") }, { value: "ssh", label: t("Plain SSH") }]}
              onChange={value => { data.agent = value === "agent"; }}
            />
            <Hint>{data.agent === false ? t("A standard SSH channel: works everywhere, ends when the link drops.") : t("Runs through termio-agent over QUIC; plain SSH when the server lacks it.")}</Hint>
            {data.agent !== false && editing.id && !ANDROID ? <AgentCard hostId={editing.id} /> : null}
            {data.agent !== false && ANDROID ? <Hint>{t("Install the agent on the server from Termio on a computer; this phone then resumes through it.")}</Hint> : null}
            </Column>
          {ui.auditSettings.enabled && editing.id ? (
            <Column gap={6}>
              <Label>{t("Security")}</Label>
              <AuditCard hostId={editing.id} />
            </Column>
          ) : null}
          {/* No ssh-agent runs on Android. */}
          {ANDROID ? null : (
            <Column gap={6}>
              <Label>{t("ssh-agent")}</Label>
              <Segments
                value={data.useAgent ? "on" : "off"}
                options={[{ value: "off", label: t("Off") }, { value: "on", label: t("On") }]}
                onChange={value => { data.useAgent = value === "on"; }}
              />
              <Hint>{t("Sign in with the keys your ssh-agent holds, the way ssh itself does.")}</Hint>
            </Column>
          )}
          <Column gap={8}>
            <Row align="center" justify="between">
              <Label>{t("Port forwarding")}</Label>
              <IconAction icon="plus" label={t("Add a forward")} onClick={() => { data.forwards = [...(data.forwards ?? []), { local: 8080, host: "127.0.0.1", port: 80 }]; }} />
            </Row>
            {(data.forwards ?? []).map((rule, index) => (
              <Row key={String(index)} gap={6} align="center">
                <TextField value={String(rule.local || "")} placeholder={t("Local")} onChange={value => { rule.local = Number(value.replace(/\D/g, "")); }} style={{ width: 70, ...mono, fontSize: 12 }} />
                <Glyph name="route" size={13} color={color.faint} />
                <TextField value={rule.host} placeholder="127.0.0.1" onChange={value => { rule.host = value; }} style={{ flex: 1, ...mono, fontSize: 12 }} />
                <TextField value={String(rule.port || "")} placeholder={t("Port")} onChange={value => { rule.port = Number(value.replace(/\D/g, "")); }} style={{ width: 64, ...mono, fontSize: 12 }} />
                <IconAction id={`forward-rule-${index}-remove`} icon="x" label={t("Remove this forward")} onClick={() => { data.forwards = (data.forwards ?? []).filter((_, other) => other !== index); }} />
              </Row>
            ))}
            <Hint>{data.forwards?.length ? t("localhost:local on this computer reaches host:port as the server sees it, while the session is open.") : t("Reach a database or dashboard behind the server, like ssh -L.")}</Hint>
          </Column>
          <Field label={t("Default remote folder")} value={data.remoteFolder ?? ""} placeholder="~" monospace hint={t("Where the file browser opens: an absolute path or one from ~. Empty: the home folder.")} onChange={value => { data.remoteFolder = value; }} />
          {/* Android has no local pane. */}
          {ANDROID ? null : (
            <Column gap={6}>
              <Label>{t("Default local folder")}</Label>
              <Row gap={8} align="center">
                <TextField value={data.localFolder ?? ""} placeholder={t("This device's default")} onChange={value => { data.localFolder = value; }} style={{ flex: 1, ...mono, fontSize: 12.5 }} />
                <Action icon="folder" label={t("Choose…")} onClick={() => { void dialogs.folder(t("Default local folder")).then(folder => { if (folder) data.localFolder = folder; }); }} />
              </Row>
              <Hint>{t("Where the local pane of the file browser opens for this host.")}</Hint>
            </Column>
          )}
          {(() => {
            const groups = [...new Set(ui.hosts.map(host => host.data.group?.trim() ?? "").filter(Boolean))].sort(compareNames);
            const typed = data.group?.trim() ?? "";
            return (
              <Column gap={6} style={{ minWidth: 0 }}>
                <Label>{t("Group")}</Label>
                <Row gap={8} align="center">
                  <TextField value={data.group ?? ""} placeholder={t("Ungrouped")} onChange={value => { data.group = value; }} style={{ flex: 1 }} />
                  {groups.length ? <Select style={{ width: compact() ? 140 : 200 }} id="host-group" value={groups.includes(typed) ? typed : undefined} placeholder={t("Choose a group")} options={groups.map(group => ({ value: group, label: group }))} onValueChange={value => { data.group = value; }} /> : null}
                </Row>
              </Column>
            );
          })()}
          <Column gap={8}>
            <Label>{t("Label")}</Label>
            <Row gap={8}>
              {Object.entries(labels).map(([name, swatch]) => (
                <Pressable
                  key={name}
                  focusable
                  onClick={() => { data.color = name; }}
                  control={{ role: "radio", label: name, checked: (data.color ?? "slate") === name }}
                  style={{ width: 22, height: 22, radius: 11, cursor: (data.color ?? "slate") === name ? "default" : "pointer", background: swatch, borderColor: (data.color ?? "slate") === name ? color.text : "transparent", borderWidth: 2 }}
                />
              ))}
            </Row>
          </Column>
          {ui.error ? <Hint tone="danger">{ui.error}</Hint> : null}
        </Column>
      </Scroll>
      <Row gap={8} align="center" style={{ padding: 16, borderColor: color.line, borderWidth: { top: 1 } }}>
        {editing.id ? <Action tone="danger" icon="trash" label={t("Delete")} onClick={() => askRemove(editing.id!)} /> : null}
        <Row flex={1} />
        <Action label={t("Cancel")} onClick={() => { ui.editing = undefined; ui.error = undefined; }} />
        <Action tone="primary" label={t("Save")} onClick={saveHost} />
      </Row>
    </Column>
  );
}

type Order = "recent" | "name" | "group";
/** How the list is ordered: the hosts used last come first unless the user picks otherwise. */
let order: Order = "recent";
const ORDERS = (): { value: Order; label: string }[] => [
  { value: "recent", label: t("Recent") },
  { value: "name", label: t("Name") },
  { value: "group", label: t("Group") },
];

const byName = (a: VaultRecord<HostData>, b: VaultRecord<HostData>) => compareNames(a.data.name, b.data.name);
/** Most recently connected first; hosts never opened follow, by name. */
const byRecent = (a: VaultRecord<HostData>, b: VaultRecord<HostData>) => (b.data.lastConnected ?? 0) - (a.data.lastConnected ?? 0) || byName(a, b);

/** The sections of the list: one per group when grouping, else a single one. */
function sections(visible: VaultRecord<HostData>[]): [string, VaultRecord<HostData>[]][] {
  if (order !== "group") return [["", [...visible].sort(order === "recent" ? byRecent : byName)]];
  const groups = new Map<string, VaultRecord<HostData>[]>();
  for (const host of [...visible].sort(byName)) {
    const group = host.data.group?.trim() || "";
    groups.set(group, [...(groups.get(group) ?? []), host]);
  }
  return [...groups.entries()].sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : compareNames(a, b)));
}

function HostFilter() {
  return (
    <Row flex={1} style={{ maxWidth: compact() ? undefined : 480, minWidth: 0, overflow: "hidden", position: "relative" }} align="center">
      <TextField id="host-search" onEscape={() => dialogs.blur("host-search")} value={ui.search} placeholder={t("Filter")} onChange={value => { ui.search = value; }} style={{ flex: 1, minWidth: 0, padding: { left: 32, right: 10 } }} />
      <Row style={{ position: "absolute", left: 10, pointerEvents: "none" }}>
        <Glyph name="search" size={14} color={color.faint} />
      </Row>
    </Row>
  );
}

export function Hosts() {
  const visible = ui.hosts.filter(host => matches(host, ui.search));
  const ordered = sections(visible);
  const narrow = compact();
  return (
    <Row flex={1} align="stretch" style={{ position: "relative", minHeight: 0 }}>
      <Column flex={1} style={{ minWidth: 0 }}>
        <Column gap={14} style={{ padding: { top: narrow ? 14 : 22, left: gutter(), right: gutter(), bottom: 14 } }}>
          <Row align="center" justify="between">
            <Row gap={10} align="center">
              <Text size={20} weight={650} color={color.text} style={{ letterSpacing: -0.3 }}>{t("Hosts")}</Text>
              <Text size={13} color={color.faint}>{String(ui.hosts.length)}</Text>
            </Row>
            <Row gap={8} align="center">
              {/* Android has no ~/.ssh/config, FileZilla or Termius data to read. */}
              {ANDROID ? null : narrow ? <IconAction icon="download" label={t("Import")} onClick={openImport} /> : <Action icon="download" label={t("Import")} onClick={openImport} />}
              <Action tone="primary" icon="plus" label={narrow ? t("New") : t("New host")} onClick={() => newHost()} />
            </Row>
          </Row>
          {/* The title bar holds it when it has room: never on a phone, nor beside many tabs. */}
          {quickBar.shown === false ? <Row style={{ minWidth: 0 }}><QuickConnect /></Row> : null}
          <Row style={{ minWidth: 0 }}><HostFilter /></Row>
          {ui.hosts.length > 0 ? (
            <Row gap={10} align="center">
              <Text size={12} color={color.faint}>{t("Sort")}</Text>
              <Segments value={order} options={ORDERS()} onChange={value => { order = value; }} />
            </Row>
          ) : null}
        </Column>
        {ui.hosts.length === 0 ? (
          <Empty />
        ) : (
          <Scroll flex={1}>
            <Column gap={18} style={{ padding: { left: narrow ? 6 : 20, right: narrow ? 6 : 20, bottom: 24 } }}>
              {ordered.map(([group, hosts]) => (
                <Column key={group || "-"} gap={2}>
                  <Row style={{ padding: { left: 14, bottom: 6 } }}>
                    <Text size={11.5} weight={650} color={color.faint}>{order === "recent" ? t("Recently used") : order === "name" ? t("All hosts") : group || (ordered.length > 1 ? t("Ungrouped") : t("All hosts"))}</Text>
                  </Row>
                  {hosts.map(host => <HostRow key={host.id} host={host} />)}
                </Column>
              ))}
              {visible.length === 0 ? <Row style={{ padding: 14 }}><Text size={13} color={color.muted}>{t("Nothing matches \"{query}\".", { query: ui.search })}</Text></Row> : null}
            </Column>
          </Scroll>
        )}
      </Column>
      {ui.editing ? <Editor /> : null}
      <ImportHosts />
      <RemoveHostDialog />
    </Row>
  );
}
