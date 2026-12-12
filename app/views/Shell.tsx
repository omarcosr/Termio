import { Column, CommandPalette, Pressable, Row, Scroll, Text, TitleBar, type CommandItem, clipboard, viewport, Flyout } from "@tarve/core";
import {
  activate,
  closePane,
  closeTab,
  connect,
  editHost,
  focusPane,
  agentChip,
  installAgent,
  toast,
  lockVault,
  newHost,
  openFiles,
  openLocal,
  reconnect,
  runSnippet,
  broadcastSnippet,
  split,
  syncNow,
  tabTitle,
  ui,
  openAudit,
  runAudit,
  type SessionInfo,
  type SessionStatus,
  type Tab,
  type View, closeTermSearch, setTermQuery,
  dropOnNewTab,
  dropOnPane,
  dropOnTab,
  endDrag,
  hoverDrop,
  latencyText,
  latencyTone,
  startDrag,
  type DropZone,
  dismissFault, refresh, saveAppearance } from "../state/store";
import type { DragEndEvent } from "@tarve/core";
import { Glyph, type IconId } from "../ui/icons";
import { ANDROID, touch, Action, compact, Dialog, dialogWidth, IconAction, InfoTip, mono, TextField, TextLine, Hint, Label } from "../ui/kit";
import { byUse, noteCommand } from "../state/commands";
import { shortcutText, type ShortcutAction } from "../state/shortcuts";
import { color, font, radius, labels, shadow } from "../ui/tokens";
import { cancelPath, closeFileMenu, copyText, FileOverlays, Files, openMenu, type MenuEntry } from "./Files";
import { closeBookmarks } from "./Bookmarks";
import { HostKeyPrompt } from "./HostKeyPrompt";
import { closeImport, Hosts, QuickConnect, quickBar, address as hostAddress, matches as hostMatches, sshCommand } from "./Hosts";
import { closeNewKey, Keychain, KnownHosts } from "./Keychain";
import { Snippets } from "./Snippets";
import { Sync } from "./Sync";
import { dropSelection, openKeyboard, tapOpensKeyboard, pinchFont, PasteDialog, SelectionOverlay, SoftKeyboard, TerminalPane } from "./TerminalPane";
import { Unlock } from "./Unlock";
import { Settings } from "./Settings";
import { Audit, AuditButton } from "./Audit";
import { Forwards } from "./Forwards";
import { ResourceBar, ServerStatsDetail, StatsUnavailable } from "./ResourceBar";
import { monitor } from "../state/monitor";
import { compareNames, t } from "../i18n";

/** The keys of an action as `shortcut()` in main.tsx reads them here, from the configured bindings; none where they cannot fire. */
export function chord(action: ShortcutAction): string | undefined {
  return shortcutText(action, ui.active !== "home");
}

const statusTone: Record<SessionStatus, string> = {
  connecting: color.warn,
  authenticating: color.warn,
  reconnecting: color.warn,
  connected: color.ok,
  closed: color.faint,
};

/** The worst state among a tab's panes, for its dot. */
function tabTone(tab: Tab): string {
  if (tab.kind === "files") return tab.files?.state === "ready" ? color.ok : tab.files?.state === "error" ? color.danger : color.warn;
  const states = tab.panes.map(session => ui.sessions[session]?.status ?? "closed");
  const worst = (["closed", "reconnecting", "authenticating", "connecting"] as const).find(state => states.includes(state));
  return statusTone[worst ?? "connected"];
}

/** The node ids of a tab button and of its parts: the raw pointer event names the deepest one. */
const tabNodeId = (tab: number, part?: string) => part ? `tab-${tab}-${part}` : `tab-${tab}`;

function tabOfNode(id: string | null): number | undefined {
  const match = id ? /^tab-(\d+)(?:-(?:mark|title))?$/.exec(id) : null;
  return match ? Number(match[1]) : undefined;
}

/** The tab a middle button went down on: it closes when the button comes up over the same tab. */
let middlePressed: number | undefined;

/**
 * Middle click on a tab closes it, as in browsers. Pressable reports only the primary button
 * (onClick), so this reads the app's raw `pointer` events (`pointerEvents: true` in main.tsx).
 * True when the event was a middle press or release over a tab.
 */
export function middleClickTab(event: { phase: "down" | "up" | "wheel"; id: string | null; button?: number }): boolean {
  if (event.button !== 1 || event.phase === "wheel") return false;
  const tab = tabOfNode(event.id);
  if (event.phase === "down") {
    middlePressed = tab;
    return tab !== undefined;
  }
  const pressed = middlePressed;
  middlePressed = undefined;
  if (tab === undefined || tab !== pressed) return false;
  if (ui.tabs.some(item => item.id === tab)) closeTab(tab);
  return true;
}

/** A tab's right-click menu: its panes, its host's actions, and closing tabs. */
export function tabMenu(tab: Tab): MenuEntry[] {
  const hostId = tab.kind === "files" ? tab.files?.host : ui.sessions[tab.focus]?.host;
  const host = hostId ? ui.hosts.find(record => record.id === hostId) : undefined;
  const items: MenuEntry[] = host ? [{ icon: "terminal", label: t("New session"), run: () => connect(host.id) }] : [];
  if (tab.kind === "terminal") {
    if (host) items.push({ icon: "refresh", label: t("Reconnect"), run: () => reconnect(tab.focus) });
    if (tab.panes.length < 4 && !compact()) {
      items.push(
        { icon: "columns", label: t("Split right"), run: () => { activate(tab.id); split("row"); } },
        { icon: "rows", label: t("Split down"), run: () => { activate(tab.id); split("column"); } },
      );
    }
  }
  if (host) {
    items.push("-");
    if (tab.kind === "terminal") items.push({ icon: "folder", label: t("Files"), run: () => openFiles(host.id) });
    if (ui.auditSettings.enabled) items.push({ icon: "shield", label: t("Security audit"), run: () => openAudit(host.id) });
    items.push(
      "-",
      // The editor lives beside the host list, which a tab covers.
      { icon: "pencil", label: t("Edit host"), run: () => { ui.view = "hosts"; activate("home"); editHost(host.id); } },
      { icon: "copy", label: t("Copy address"), detail: hostAddress(host.data), run: () => copyText(hostAddress(host.data)) },
      { icon: "terminal", label: t("Copy the SSH command"), run: () => copyText(sshCommand(host.data)) },
    );
  }
  const others = ui.tabs.filter(item => item.id !== tab.id);
  const right = ui.tabs.slice(ui.tabs.findIndex(item => item.id === tab.id) + 1);
  if (items.length) items.push("-");
  items.push({ icon: "x", label: t("Close tab"), run: () => closeTab(tab.id) });
  if (others.length) items.push({ icon: "x", label: t("Close other tabs"), run: () => { for (const other of others) closeTab(other.id); activate(tab.id); } });
  if (right.length) items.push({ icon: "x", label: t("Close tabs to the right"), run: () => { for (const other of right) closeTab(other.id); } });
  return items;
}

function TabButton({ tab }: { tab: Tab }) {
  const active = ui.active === tab.id;
  const title = tabTitle(tab);
  const target = ui.drag !== undefined && ui.dropZone === `tab:${tab.id}`;
  const dragged = ui.drag?.kind === "tab" && ui.drag.id === tab.id;
  const context = (position: { x: number; y: number }) => openMenu(position.x, position.y, tabMenu(tab));
  return (
    <Pressable
      key={tab.id}
      id={tabNodeId(tab.id)}
      focusable={false}
      onContextMenu={context}
      // A middle press closes the tab: it neither selects it nor drags it, and a closed tab is not activated.
      onClick={() => { if (middlePressed !== tab.id && ui.tabs.some(item => item.id === tab.id)) activate(tab.id); }}
      draggable
      onDragStart={() => { if (middlePressed !== tab.id) startDrag({ kind: "tab", id: tab.id }); }}
      onDragEnd={finishDrag}
      onDragEnter={() => hoverDrop(`tab:${tab.id}`)}
      onDragLeave={() => { if (ui.dropZone === `tab:${tab.id}`) hoverDrop(undefined); }}
      onDrop={() => dropOnTab(tab.id)}
      control={{ role: "tab", label: title, selected: active }}
      style={{
        direction: "row",
        align: "center",
        gap: 8,
        height: 30,
        padding: { left: 12, right: 4 },
        maxWidth: compact() ? 160 : 230,
        shrink: 0,
        radius: radius.control,
        background: target ? color.accentSoft : active ? color.raised : "transparent",
        borderColor: target ? color.accent : active ? color.line : "transparent",
        borderWidth: 1,
        opacity: dragged ? 0.5 : 1,
        focusVisible: { outlineWidth: 0 },
        hover: { background: active ? color.raised : color.hover },
      }}
    >
      <Row id={tabNodeId(tab.id, "mark")} style={{ align: "center", justify: "center", shrink: 0, pointerEvents: "none" }}>
        {tab.kind === "files" ? <Glyph name="folder" size={13} color={active ? color.accent : color.muted} /> : <Row style={{ width: 6, height: 6, radius: 3, background: tabTone(tab) }} />}
      </Row>
      <Text id={tabNodeId(tab.id, "title")} size={12.5} weight={active ? 600 : 500} color={active ? color.text : color.muted} style={{ whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", shrink: 1, minWidth: 0 }}>{title}</Text>
      <IconAction id={`tab-${tab.id}-close`} icon="x" size={22} label={t("Close {title}", { title })} focusable={false} onClick={() => closeTab(tab.id)} onContextMenu={context} />
    </Pressable>
  );
}

/** Title bar widths, measured: the whole tab area and the tabs it currently holds. */
const titleSizes = { title: 0, home: 0, tabs: 0 };

function measure(which: keyof typeof titleSizes, width: number): void {
  if (Math.abs(titleSizes[which] - width) < 1) return;
  titleSizes[which] = width;
  refresh();
}

/**
 * Where the quick-connect field goes: centred on the window, as wide as it can be up to 520 px,
 * clear of the tabs on its left and of the window controls on its right. Undefined when it would
 * have less than 280 px: it then waits on the hosts page.
 */
function quickSlot(): { left: number; width: number } | undefined {
  const { title, home, tabs } = titleSizes;
  if (!title) return undefined;
  const centre = viewport().width / 2;
  const gap = 16;
  const width = Math.min(520, 2 * (centre - (6 + home + 4 + 4 + tabs) - gap), 2 * (title - centre - gap));
  return width >= 280 ? { left: centre - width / 2, width } : undefined;
}

function Tabs() {
  const home = ui.active === "home";
  const narrow = compact();
  const quick = narrow ? undefined : quickSlot();
  // Until the title bar is measured nobody knows where the field goes; guessing the hosts page
  // drew it there for a frame and then took it away.
  const shown = narrow || titleSizes.title ? quick !== undefined : undefined;
  if (quickBar.shown !== shown) {
    quickBar.shown = shown;
    queueMicrotask(refresh);
  }
  const strip = [
    ui.tabs.length ? <Row key="sep" style={{ width: 1, height: 16, shrink: 0, background: color.line, margin: { left: 4, right: 4 } }} /> : null,
    ...ui.tabs.map(tab => <TabButton key={tab.id} tab={tab} />),
    <NewTabMenu key="new" id="new-tab-menu" />,
    ui.drag ? <NewTabZone key="zone" /> : null,
  ];
  return (
    <Row gap={4} align="center" flex={1} style={{ padding: { left: 6 }, minWidth: 0, position: "relative" }} onSize={size => measure("title", size.borderBox.width)}>
      <Pressable
        focusable={false}
        onClick={() => activate("home")}
        onSize={size => measure("home", size.borderBox.width)}
        control={{ role: "tab", label: t("Vault"), selected: home }}
        style={{ direction: "row", align: "center", gap: 8, height: 30, shrink: 0, cursor: home ? "default" : "pointer", padding: narrow ? { left: 6, right: 6 } : { left: 10, right: 12 }, radius: radius.control, background: home ? color.raised : "transparent", borderColor: home ? color.line : "transparent", borderWidth: 1, hover: { background: home ? color.raised : color.hover } }}
      >
        <Row style={{ width: 18, height: 18, radius: 5, background: color.accent, align: "center", justify: "center" }}>
          <Glyph name="terminal" size={11} color={color.accentInk} strokeWidth={2.5} />
        </Row>
        {narrow ? null : <Text size={12.5} weight={600} color={home ? color.text : color.muted}>Termio</Text>}
      </Pressable>
      {narrow ? (
        // A phone shows one tab: the open one, with how many there are. A tap lists them all.
        <Row gap={4} align="center" flex={1} style={{ minWidth: 0, padding: { right: 4 } }}>
          {ui.tabs.length ? <TabSwitch /> : <Row flex={1} />}
          <NewTabMenu id="new-tab-menu-compact" />
        </Row>
      ) : (
        <Row gap={4} align="center" flex={1} style={{ minWidth: 0 }}>
          <Row gap={4} align="center" style={{ shrink: 1, minWidth: 0, overflow: "hidden" }} onSize={size => measure("tabs", size.borderBox.width)}>
            {strip}
          </Row>
          <Row flex={1} dragRegion style={{ height: 30 }} />
        </Row>
      )}
      {quick ? (
        <Row align="center" style={{ position: "absolute", top: 0, bottom: 0, left: quick.left, width: quick.width }}>
          <QuickConnect bar />
        </Row>
      ) : null}
    </Row>
  );
}

let newMenuOpen = false;
let newMenuQuery = "";

function setNewMenu(open: boolean): void {
  newMenuOpen = open;
  if (!open) newMenuQuery = "";
  refresh();
}

/** Closes the menu, then runs what was picked in it. */
function pickNew(run: () => void): void {
  newMenuOpen = false;
  newMenuQuery = "";
  run();
  refresh();
}

function createHost(): void {
  ui.view = "hosts";
  activate("home");
  newHost();
}

/** One line of the "+" menu: a mark, a name, and an optional detail in monospace. */
function NewMenuItem(props: { id: string; mark: unknown; title: string; detail?: string; onClick: () => void }) {
  return (
    <Pressable
      id={props.id}
      focusable
      onClick={props.onClick}
      onKeyDown={key => { if (key === "Enter") props.onClick(); }}
      control={{ role: "menuitem", label: props.title }}
      style={{ direction: "row", align: "center", height: touch() ? 44 : 36, padding: { left: 10, right: 10 }, radius: radius.control - 2, cursor: "pointer", hover: { background: color.hover }, active: { background: color.lineStrong }, focusVisible: { outlineWidth: 2, outlineColor: color.accent } }}
    >
      <TextLine flex={1} height={touch() ? 44 : 36} size={13} gap={10}>
        <Row style={{ width: 16, align: "center", justify: "center", shrink: 0, alignSelf: "center" }}>{props.mark as never}</Row>
        <Text size={13} weight={550} color={color.text} style={{ whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", shrink: 1, minWidth: 0 }}>{props.title}</Text>
        {props.detail ? <Text size={11.5} color={color.faint} style={{ ...mono, flex: 1, textAlign: "end", whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", minWidth: 0 }}>{props.detail}</Text> : null}
      </TextLine>
    </Pressable>
  );
}

/** "+" in the title bar: a local terminal or a session on any saved host, from one menu. */
function NewTabMenu({ id }: { id: string }) {
  const hosts = ui.hosts;
  // A filter only pays off once the list no longer fits at a glance.
  const filtered = hosts.length > 6;
  const shown = hosts
    .filter(host => hostMatches(host, filtered ? newMenuQuery.trim() : ""))
    .sort((a, b) => (b.data.lastConnected ?? 0) - (a.data.lastConnected ?? 0) || compareNames(a.data.name, b.data.name));
  return (
    <Flyout
      id={id}
      open={newMenuOpen}
      onOpenChange={setNewMenu}
      placement="bottom-start"
      label={t("New tab")}
      anchor={
        <Pressable
          focusable={false}
          control={{ role: "button", label: t("New tab"), expanded: newMenuOpen }}
          style={{ width: 30, height: 30, shrink: 0, radius: radius.control, align: "center", justify: "center", cursor: "pointer", background: newMenuOpen ? color.hover : "transparent", hover: { background: color.hover }, active: { background: color.lineStrong } }}
        >
          <Glyph name="plus" size={15} color={newMenuOpen ? color.text : color.muted} />
        </Pressable>
      }
      contentStyle={{ width: Math.min(320, viewport().width - 16), padding: 6, gap: 2, radius: radius.panel, background: color.panel, borderColor: color.line, borderWidth: 1, boxShadow: shadow }}
    >
      <NewMenuItem id={`${id}-local`} mark={<Glyph name="terminal" size={14} color={color.accent} />} title={t("Local terminal")} detail={t("local shell")} onClick={() => pickNew(openLocal)} />
      <Row style={{ height: 1, background: color.line, margin: { top: 4, bottom: 4, left: 4, right: 4 } }} />
      <Row style={{ padding: { left: 10, right: 10, top: 2, bottom: 4 } }}>
        <Label>{t("Saved hosts")}</Label>
      </Row>
      {filtered ? (
        <Row style={{ padding: { left: 4, right: 4, bottom: 4 } }}>
          <TextField
            id={`${id}-filter`}
            autoFocus={!touch()}
            value={newMenuQuery}
            placeholder={t("Filter hosts")}
            onChange={value => { newMenuQuery = value; refresh(); }}
            onSubmit={() => { const first = shown[0]; if (first) pickNew(() => connect(first.id)); }}
            style={{ flex: 1, height: 30, fontSize: 12.5 }}
          />
        </Row>
      ) : null}
      {hosts.length === 0 ? (
        <Column gap={8} style={{ padding: { left: 10, right: 10, top: 2, bottom: 6 } }}>
          <Hint>{t("No saved hosts yet.")}</Hint>
          <Action icon="plus" label={t("New host")} onClick={() => pickNew(createHost)} />
        </Column>
      ) : shown.length === 0 ? (
        <Row style={{ padding: { left: 10, right: 10, top: 2, bottom: 6 } }}>
          <Hint>{t("Nothing matches \"{query}\".", { query: newMenuQuery.trim() })}</Hint>
        </Row>
      ) : (
        <Scroll style={{ maxHeight: 300 }}>
          <Column gap={2}>
            {shown.map(host => (
              <NewMenuItem
                key={host.id}
                id={`${id}-host-${host.id}`}
                mark={<Row style={{ width: 8, height: 8, radius: 4, background: labels[host.data.color ?? "slate"] ?? labels.slate }} />}
                title={host.data.name || host.data.address}
                detail={hostAddress(host.data)}
                onClick={() => pickNew(() => connect(host.id))}
              />
            ))}
          </Column>
        </Scroll>
      )}
    </Flyout>
  );
}

let switcherOpen = false;

/** Phones: the open tab (or "N open" from the vault), with the count; a tap opens the list. */
function TabSwitch() {
  const tab = ui.tabs.find(item => item.id === ui.active);
  const count = ui.tabs.length;
  return (
    <Pressable
      flex={1}
      focusable={false}
      onClick={() => { switcherOpen = true; refresh(); }}
      control={{ role: "button", label: t("{count} open tabs. Switch", { count }) }}
      style={{ direction: "row", align: "center", gap: 8, height: 32, minWidth: 0, padding: { left: 10, right: 6 }, radius: radius.control, background: tab ? color.raised : "transparent", borderColor: color.line, borderWidth: 1 }}
    >
      {tab ? (tab.kind === "files" ? <Glyph name="folder" size={13} color={color.accent} /> : <Row style={{ width: 6, height: 6, radius: 3, background: tabTone(tab), shrink: 0 }} />) : null}
      <Row flex={1} style={{ minWidth: 0, overflow: "hidden" }}>
        <Text size={12.5} weight={600} color={tab ? color.text : color.muted} style={{ minWidth: 0, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{tab ? tabTitle(tab) : count === 1 ? t("1 open") : t("{count} open", { count })}</Text>
      </Row>
      <Row style={{ minWidth: 20, height: 20, padding: { left: 6, right: 6 }, radius: 10, background: color.accentSoft, align: "center", justify: "center", shrink: 0 }}>
        <Text size={11} weight={700} color={color.accent}>{String(count)}</Text>
      </Row>
    </Pressable>
  );
}

/** The open tabs as a list on a phone: tap one to go there, ✕ to close it. */
function TabSwitcher() {
  if (!compact()) return null;
  const close = () => { switcherOpen = false; refresh(); };
  const go = (target: "home" | number) => { switcherOpen = false; activate(target); };
  const row = (key: string, active: boolean, icon: unknown, title: string, detail: string, onOpen: () => void, onClose?: () => void) => (
    <Pressable
      key={key}
      focusable
      onClick={onOpen}
      control={{ role: "tab", label: title, selected: active }}
      style={{ direction: "row", align: "center", gap: 12, height: 52, padding: { left: 12, right: 4 }, radius: radius.control, background: active ? color.raised : "transparent", borderColor: active ? color.line : "transparent", borderWidth: 1 }}
    >
      <Row style={{ width: 18, align: "center", justify: "center", shrink: 0 }}>{icon as never}</Row>
      <Column flex={1} gap={2} style={{ minWidth: 0 }}>
        <Text size={13.5} weight={active ? 650 : 500} color={color.text} style={{ whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{title}</Text>
        {detail ? <Text size={11.5} color={color.faint} style={{ ...mono, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{detail}</Text> : null}
      </Column>
      {onClose ? <IconAction id={`switcher-close-${key}`} icon="x" size={40} label={t("Close {title}", { title })} onClick={onClose} /> : null}
    </Pressable>
  );
  const where = (tab: Tab) => {
    const session = tab.kind === "terminal" ? ui.sessions[tab.focus] : undefined;
    const host = ui.hosts.find(record => record.id === (tab.files?.host ?? session?.host));
    const address = host ? `${host.data.user || "root"}@${host.data.address}` : t("local shell");
    return tab.kind === "files" ? `${address} · ${tab.files?.path ?? ""}` : `${address}${tab.panes.length > 1 ? ` · ${tab.panes.length} panes` : ""}`;
  };
  return (
    <Dialog open={switcherOpen} onOpenChange={open => { if (!open) close(); }} title={t("Open tabs · {count}", { count: ui.tabs.length })} width={dialogWidth(420)} style={{ padding: 16, gap: 12 }}>
      <Scroll style={{ maxHeight: 420 }}>
        <Column gap={2}>
          {row("home", ui.active === "home", <Glyph name="server" size={16} color={ui.active === "home" ? color.accent : color.muted} />, "Vault", t("Hosts, keys, snippets"), () => go("home"))}
          {ui.tabs.map(tab => row(
            String(tab.id),
            ui.active === tab.id,
            tab.kind === "files" ? <Glyph name="folder" size={16} color={color.accent} /> : <Row style={{ width: 8, height: 8, radius: 4, background: tabTone(tab) }} />,
            tabTitle(tab),
            where(tab),
            () => go(tab.id),
            () => { closeTab(tab.id); if (!ui.tabs.length) close(); },
          ))}
        </Column>
      </Scroll>
      <Action icon="plus" label={t("New local terminal")} onClick={() => { switcherOpen = false; openLocal(); }} />
    </Dialog>
  );
}

/** A drag ends without a drop (outside every target, or Escape): nothing moves. */
function finishDrag(event: DragEndEvent): void {
  if (event.cancelled || !event.target) endDrag();
}

/** Where a dragged pane becomes a tab of its own, or a dragged tab goes last. */
function NewTabZone() {
  const over = ui.dropZone === "new";
  const label = ui.drag?.kind === "pane" ? t("Drop here: own tab") : t("Drop here: last");
  return (
    <Row
      align="center"
      gap={6}
      dropTarget
      onDragEnter={() => hoverDrop("new")}
      onDragLeave={() => { if (ui.dropZone === "new") hoverDrop(undefined); }}
      onDrop={dropOnNewTab}
      style={{ height: 30, padding: { left: 10, right: 12 }, radius: radius.control, borderWidth: 1, borderColor: over ? color.accent : color.lineStrong, background: over ? color.accentSoft : "transparent" }}
    >
      <Glyph name="plus" size={12} color={over ? color.accent : color.muted} />
      <Text size={12} color={over ? color.accent : color.muted} style={{ whiteSpace: "nowrap" }}>{label}</Text>
    </Row>
  );
}

/** One edge (or the centre) of a pane while something is dragged over the terminals. */
function Zone({ session, zone, flex }: { session: number; zone: DropZone; flex: number }) {
  const id = `${session}:${zone}`;
  const over = ui.dropZone === id;
  return (
    <Column
      flex={flex}
      dropTarget
      onDragEnter={() => hoverDrop(id)}
      onDragLeave={() => { if (ui.dropZone === id) hoverDrop(undefined); }}
      onDrop={() => dropOnPane(session, zone)}
      style={{ minWidth: 0, minHeight: 0, margin: 3, radius: radius.control, background: over ? color.accentSoft : "transparent", borderWidth: over ? 2 : 0, borderColor: color.accent }}
    />
  );
}

/** Drop targets over a pane: the four edges place the dragged pane beside it, the centre swaps. */
function DropZones({ session }: { session: number }) {
  return (
    <Column style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, background: "#0d0f1259" }}>
      <Row flex={1} align="stretch"><Zone session={session} zone="top" flex={1} /></Row>
      <Row flex={2} align="stretch">
        <Zone session={session} zone="left" flex={1} />
        <Zone session={session} zone="center" flex={2} />
        <Zone session={session} zone="right" flex={1} />
      </Row>
      <Row flex={1} align="stretch"><Zone session={session} zone="bottom" flex={1} /></Row>
    </Column>
  );
}

/** The sessions the current drag carries, which cannot be dropped on themselves. */
function draggedSessions(): number[] {
  const drag = ui.drag;
  if (!drag) return [];
  if (drag.kind === "pane") return [drag.session];
  return ui.tabs.find(tab => tab.id === drag.id)?.panes ?? [];
}

function NavItem({ view, icon, label, count, collapsed }: { view: View; icon: IconId; label: string; count?: number; collapsed?: boolean }) {
  const active = ui.view === view;
  return (
    <Pressable
      focusable
      onClick={() => { ui.view = view; ui.error = undefined; }}
      control={{ role: "tab", label, selected: active }}
      style={{
        direction: "row",
        align: "center",
        justify: collapsed ? "center" : "start",
        gap: 10,
        height: 34,
        cursor: active ? "default" : "pointer",
        padding: collapsed ? 0 : { left: 10, right: 10 },
        radius: radius.control,
        background: active ? color.raised : "transparent",
        hover: { background: active ? color.raised : color.hover },
        focusVisible: { outlineWidth: 2, outlineColor: color.accent },
      }}
    >
      <Glyph name={icon} size={16} color={active ? color.accent : color.muted} />
      {collapsed ? null : <Text size={13} weight={active ? 600 : 500} color={active ? color.text : color.muted} style={{ flex: 1 }}>{label}</Text>}
      {collapsed || count === undefined ? null : <Text size={11.5} color={color.faint}>{String(count)}</Text>}
    </Pressable>
  );
}

function SyncBadge() {
  const { configured, state } = ui.sync;
  const [tone, text] = !configured ? [color.faint, t("Sync off")] : state === "running" ? [color.accent, t("Syncing")] : state === "error" ? [color.danger, t("Sync failed")] : [color.ok, t("Synced")];
  return (
    <Pressable focusable onClick={() => { ui.view = "sync"; activate("home"); }} style={{ direction: "row", align: "center", gap: 8, height: 30, padding: { left: 10, right: 10 }, radius: radius.control, hover: { background: color.hover } }}>
      <Row style={{ width: 6, height: 6, radius: 3, background: tone }} />
      <Text size={12} color={color.muted}>{text}</Text>
    </Pressable>
  );
}

/** A plain row of the sidebar's foot: an icon, and its label unless the sidebar is collapsed. */
function SideAction({ icon, label, hint, collapsed, onClick }: { icon: IconId; label: string; hint?: string; collapsed: boolean; onClick: () => void }) {
  return (
    <Pressable focusable onClick={onClick} control={{ role: "button", label }} style={{ direction: "row", align: "center", justify: collapsed ? "center" : "start", height: 34, cursor: "pointer", padding: collapsed ? 0 : { left: 10, right: 10 }, radius: radius.control, hover: { background: color.hover }, focusVisible: { outlineWidth: 2, outlineColor: color.accent } }}>
      <TextLine flex={collapsed ? undefined : 1} height={34} size={13} gap={10}>
        <Glyph name={icon} size={15} color={color.muted} style={{ alignSelf: "center" }} />
        {collapsed ? null : <Text size={13} color={color.muted} style={{ flex: 1 }}>{label}</Text>}
        {collapsed || !hint ? null : <Text size={11} color={color.faint} style={mono}>{hint}</Text>}
      </TextLine>
    </Pressable>
  );
}

function Sidebar() {
  const collapsed = ui.appearance.sidebarCollapsed === true;
  return (
    <Column style={{ width: collapsed ? 56 : 216, shrink: 0, background: color.panel, borderColor: color.line, borderWidth: { right: 1 }, padding: { top: 14, left: 10, right: 10, bottom: 12 } }} gap={2}>
      <NavItem view="hosts" icon="server" label={t("Hosts")} count={ui.hosts.length} collapsed={collapsed} />
      <NavItem view="snippets" icon="code" label={t("Snippets")} count={ui.snippets.length} collapsed={collapsed} />
      <NavItem view="keys" icon="key" label={t("Keychain")} count={ui.keys.length} collapsed={collapsed} />
      <NavItem view="known" icon="shield" label={t("Known hosts")} count={ui.known.length} collapsed={collapsed} />
      <NavItem view="forwards" icon="route" label={t("Forwarding")} count={ui.hosts.reduce((sum, host) => sum + (host.data.forwards?.length ?? 0), 0)} collapsed={collapsed} />
      <NavItem view="sync" icon="cloud" label={t("Sync")} collapsed={collapsed} />
      <Column flex={1} />
      <SideAction icon="search" label={t("Commands")} hint={chord("palette")} collapsed={collapsed} onClick={() => { ui.paletteOpen = true; ui.paletteQuery = ""; }} />
      <SideAction icon="lock" label={t("Lock vault")} collapsed={collapsed} onClick={lockVault} />
      <SideAction icon={collapsed ? "panelOpen" : "panelClose"} label={collapsed ? t("Expand sidebar") : t("Collapse sidebar")} collapsed={collapsed} onClick={toggleSidebar} />
    </Column>
  );
}

function toggleSidebar(): void {
  saveAppearance({ sidebarCollapsed: !ui.appearance.sidebarCollapsed });
}


/** The vault's sections as short labels for the bottom bar of a phone. */
const SECTIONS = (): { view: View; icon: IconId; label: string }[] => [
  { view: "hosts", icon: "server", label: t("Hosts") },
  { view: "snippets", icon: "code", label: t("Snippets") },
  { view: "keys", icon: "key", label: t("Keys") },
  { view: "known", icon: "shield", label: t("Known") },
  { view: "forwards", icon: "route", label: t("Ports") },
  { view: "sync", icon: "cloud", label: t("Sync") },
];

/** The sidebar of a narrow screen: the sections along the bottom, within reach of a thumb. */
function BottomNav() {
  return (
    <Row align="stretch" style={{ height: 58, shrink: 0, padding: { left: 4, right: 4 }, background: color.panel, borderColor: color.line, borderWidth: { top: 1 } }}>
      {SECTIONS().map(item => {
        const active = ui.view === item.view;
        return (
          <Pressable
            key={item.view}
            flex={1}
            focusable
            onClick={() => { ui.view = item.view; ui.error = undefined; }}
            control={{ role: "tab", label: item.label, selected: active }}
            style={{ direction: "column", align: "center", justify: "center", gap: 4, minWidth: 0, cursor: active ? "default" : "pointer", radius: radius.control, focusVisible: { outlineWidth: 2, outlineColor: color.accent } }}
          >
            <Glyph name={item.icon} size={19} color={active ? color.accent : color.muted} />
            <Text size={10.5} weight={active ? 650 : 500} color={active ? color.text : color.muted} style={{ maxWidth: "100%", whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{item.label}</Text>
          </Pressable>
        );
      })}
    </Row>
  );
}

/** When each session was first seen still connecting: the card waits a moment before it shows. */
const connectingSince = new Map<number, number>();
/** One wake-up per waiting session: the overlay renders often, and each render used to add a timer. */
const overlayTimers = new Set<number>();
const OVERLAY_DELAY = 450;

function SessionOverlay({ info }: { info: SessionInfo }) {
  if (info.status === "connected") {
    connectingSince.delete(info.session);
    return null;
  }
  // A fast login goes connecting, signing in, connected within a few hundred ms: a card that pops
  // in and out over the terminal for that reads as a flicker, so it only shows for a slow one.
  if (info.status === "connecting" || info.status === "authenticating") {
    const since = connectingSince.get(info.session) ?? Date.now();
    connectingSince.set(info.session, since);
    const wait = since + OVERLAY_DELAY - Date.now();
    if (wait > 0) {
      if (!overlayTimers.has(info.session)) {
        overlayTimers.add(info.session);
        setTimeout(() => { overlayTimers.delete(info.session); refresh(); }, wait + 10);
      }
      return null;
    }
  } else connectingSince.delete(info.session);
  const host = ui.hosts.find(record => record.id === info.host);
  const closed = info.status === "closed";
  const reconnecting = info.status === "reconnecting";
  const title = closed ? (info.reason ? t("Disconnected") : t("Session ended")) : reconnecting ? t("Link lost, reconnecting") : info.status === "authenticating" ? t("Signing in")  : t("Connecting");
  return (
    <Column align="center" justify="center" style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, background: closed || reconnecting ? "#0d0f12b3" : "transparent" }}>
      <Column gap={12} align="center" style={{ padding: { top: 22, bottom: 22, left: 28, right: 28 }, minWidth: dialogWidth(300), maxWidth: dialogWidth(420), background: color.panel, radius: radius.panel, borderColor: color.line, borderWidth: 1 }}>
        <Text size={15} weight={650} color={color.text}>{title}</Text>
        {host ? <Text size={12.5} color={color.muted} style={mono}>{`${host.data.user || "root"}@${host.data.address}${host.data.port && host.data.port !== 22 ? `:${host.data.port}` : ""}`}</Text> : null}
        {info.reason ? <Text size={12.5} color={reconnecting ? color.muted : color.danger} style={{ textAlign: "center", maxWidth: dialogWidth(360) - 56 }}>{info.reason}</Text> : null}
        {closed ? (
          <Row gap={8} style={{ margin: { top: 4 } }}>
            <Action label={t("Close")} onClick={() => closePane(info.session)} />
            {info.host ? <Action tone="primary" icon="refresh" label={t("Reconnect")} onClick={() => reconnect(info.session)} /> : null}
          </Row>
        ) : reconnecting ? (
          <Action label={t("Stop")} onClick={() => closePane(info.session)} />
        ) : null}
      </Column>
    </Column>
  );
}

function StatusBar({ info, panes, width }: { info: SessionInfo; panes: number; width: number }) {
  const host = ui.hosts.find(record => record.id === info.host);
  const narrow = compact();
  // Split panes share the window: below these widths the optional pieces go, so the rest keeps its size.
  const tight = narrow || width < 760;
  const cramped = width < 480;
  const gap = tight ? 8 : 14;
  const where = host ? `${host.data.user || "root"}@${host.data.address}${host.data.port && host.data.port !== 22 ? `:${host.data.port}` : ""}` : t("local shell");
  return (
    <Row gap={gap} align="center" style={{ height: narrow ? 34 : 28, padding: { left: 4, right: 6 }, background: color.panel, borderColor: color.line, borderWidth: { top: 1 } }}>
      {/* Equal flexible sides keep the server's resources centred on the bar. The sides keep their
          items whole, so when room runs out the resources give way first, dropping whole metrics. */}
      <TextLine flex={1} height={22} gap={gap}>
      <Pressable
        focusable={false}
        draggable
        onDragStart={() => startDrag({ kind: "pane", session: info.session })}
        onDragEnd={finishDrag}
        onClick={() => focusPane(info.session)}
        control={{ role: "button", label: t("Drag to move this terminal") }}
        style={{ direction: "row", align: "center", height: 22, shrink: 0, cursor: "grab", padding: { left: 4, right: 8 }, radius: radius.control, hover: { background: color.hover } }}
      >
        <TextLine height={22} gap={8}>
          <Glyph name="grip" size={12} color={color.faint} style={{ alignSelf: "center" }} />
          <Row style={{ width: 6, height: 6, radius: 3, margin: { right: -2 }, background: statusTone[info.status], alignSelf: "center" }} />
          {cramped ? null : <Text size={11.5} color={color.muted} style={{ whiteSpace: "nowrap" }}>{t(info.status)}</Text>}
        </TextLine>
      </Pressable>
      {info.transport === "agent" && !narrow ? (
        <TextLine height={22} gap={5} style={{ shrink: 0 }}>
          <Glyph name="shield" size={12} color={color.accent} style={{ alignSelf: "center" }} />
          {tight ? null : <Text size={11.5} color={color.muted} style={{ whiteSpace: "nowrap" }}>{t("resumable")}</Text>}
        </TextLine>
      ) : null}
      {info.latency !== undefined && info.host ? (
        <TextLine height={22} gap={6} style={{ shrink: 0 }}>
          <Glyph name="activity" size={12} color={color[latencyTone(info.latency)]} style={{ alignSelf: "center" }} />
          <Text size={11.5} color={color.muted} style={{ ...mono, whiteSpace: "nowrap" }}>{latencyText(info)}</Text>
        </TextLine>
      ) : null}
      {tight ? null : info.forwards.map(forward => (
        <InfoTip
          key={forward.label}
          id={`tip:forward-${info.session}-${forward.label}`}
          side="top"
          trigger={
            <TextLine height={22} gap={5} style={{ shrink: 0 }}>
              <Glyph name="route" size={12} color={forward.ok ? color.ok : color.danger} style={{ alignSelf: "center" }} />
              <Text size={11.5} color={color.faint} style={{ ...mono, whiteSpace: "nowrap" }}>{forward.label.split(":")[0]!}</Text>
            </TextLine>
          }
          content={forward.ok ? t("Port forward {label} is active", { label: forward.label }) : t("Port forward {label} failed: {error}", { label: forward.label, error: forward.message ?? "" })}
        />
      ))}
      <StatsUnavailable info={info} />
      {/* No width of its own: the address takes only the room left, the first thing to give way. */}
      <Text size={11.5} color={color.faint} style={{ ...mono, width: 0, grow: 1, minWidth: 0, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{where}</Text>
      </TextLine>
      {resourcePlace() === "status" ? <ResourceBar info={info} place="status" /> : null}
      <Row flex={1} gap={gap} align="center" justify="end">
      {info.size && !tight ? (
        <TextLine height={22} style={{ shrink: 0 }}>
          <Text size={11.5} color={color.faint} style={{ ...mono, whiteSpace: "nowrap" }}>{info.size}</Text>
        </TextLine>
      ) : null}
      {/* The terminal takes no focus of its own: a control here that kept it would act again on every Enter typed into the pane. */}
      {narrow || cramped ? null : <IconAction id={`pane-${info.session}-split-right`} icon="columns" size={24} focusable={false} label={t("Split right")} onClick={() => split("row")} />}
      {narrow || cramped ? null : <IconAction id={`pane-${info.session}-split-down`} icon="rows" size={24} focusable={false} label={t("Split down")} onClick={() => split("column")} />}
      {info.host && info.transport === "ssh" && !ANDROID ? <AgentChip hostId={info.host} session={info.session} iconOnly={tight} /> : null}
      {info.host ? <AuditButton id={`pane-${info.session}-audit`} hostId={info.host} /> : null}
      {info.host ? <IconAction id={`pane-${info.session}-files`} icon="folder" size={24} focusable={false} label={t("Open files")} onClick={() => openFiles(info.host!)} /> : null}
      {panes > 1 ? <IconAction id={`pane-${info.session}-close`} icon="x" size={24} focusable={false} label={t("Close pane")} onClick={() => closePane(info.session)} /> : null}
      </Row>
    </Row>
  );
}

/** Where the server's resources go; a phone's status bar has no room for them, so they take a bar under the terminal. */
function resourcePlace(): "status" | "top" | "bottom" {
  const position = monitor.settings.position;
  return position === "status" && compact() ? "bottom" : position;
}

/** Plain-SSH sessions offer the agent; once asked, the chip shows each step and the outcome. */
function AgentChip({ hostId, session, iconOnly }: { hostId: string; session: number; iconOnly: boolean }) {
  const install = ui.agentInstall[hostId];
  const state = agentChip(hostId, session);
  const reason = ui.sessions[session]?.agent?.reason ?? "";
  const [icon, tone, label]: [IconId, string, string] =
    state === "reconnect" ? ["check", color.ok, t("Agent ready: reconnect to resume")]
    : state === "error" ? ["alert", color.danger, t("Agent install failed: {message}", { message: install!.message })]
    : state === "running" ? ["refresh", color.accent, install!.message]
    : state === "unavailable" ? ["alert", color.warn, t("Agent unavailable")]
    : ["download", color.accent, t("Make this session resumable")];
  const click = state === "running" ? undefined
    : state === "reconnect" ? () => reconnect(session)
    : state === "unavailable" ? () => toast(t("The agent is installed but this session could not use it: {reason}", { reason }), "error")
    : () => installAgent(hostId);
  return (
    <Pressable
      focusable={false}
      onClick={click}
      control={{ role: "button", label: state === "unavailable" ? `${label}: ${reason}` : label }}
      style={{ direction: "row", align: "center", gap: 6, height: 22, shrink: 0, cursor: click ? "pointer" : "default", padding: { left: 8, right: 8 }, radius: 11, background: color.accentSoft, maxWidth: 240, hover: { background: color.hover } }}
    >
      <Glyph name={icon} size={12} color={tone} />
      {/* A failure's message has no length limit: it stays in the label and the notice, not the bar. */}
      {iconOnly || state === "error" ? null : <Text size={11.5} weight={600} color={tone} style={{ minWidth: 0, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{label}</Text>}
    </Pressable>
  );
}

function TerminalTab({ tab, visible }: { tab: Tab; visible: boolean }) {
  const carried = visible ? draggedSessions() : [];
  return (
    <Column flex={1} style={{ display: visible ? "flex" : "none", minWidth: 0 }}>
      {/* Side by side, two panes of a phone are a few columns each: they stack instead. */}
      <View direction={compact() ? "column" : tab.direction}>
        {tab.panes.map((session, index) => {
          const info = ui.sessions[session];
          if (!info) return null;
          const focused = tab.focus === session && tab.panes.length > 1;
          return (
            <Column
              key={session}
              flex={1}
              style={{
                minWidth: 0,
                minHeight: 0,
                borderColor: focused ? color.accent : color.line,
                borderWidth: tab.panes.length > 1 ? (index === 0 ? 0 : tab.direction === "row" ? { left: 1 } : { top: 1 }) : 0,
              }}
            >
              {/* The window has a 1 px frame, so a surface at its edge starts at 1.25 device px at
                  125% scale and the compositor resamples every glyph across two pixels (blurry
                  text). 3 px more puts it 4 px in: whole device pixels at 100/125/150/175/200%. The
                  title bar is 43 + 1 and a resource bar on top 23 + 1 for the same reason. */}
              {/* Not focusable: the keys belong to the terminal, and a focused Pressable would take
                  Enter and Space as clicks (and show its ring for them). Splits mark the focused
                  pane with the border above instead. */}
              {/* A hidden tab keeps only its surfaces: its bars and overlays are drawn once it shows. */}
              {visible && resourcePlace() === "top" ? <ResourceBar info={info} place="top" /> : null}
              <Pressable flex={1} focusable={false} onClick={() => { focusPane(session); if (touch() && tapOpensKeyboard(session)) openKeyboard(session); }} onPinch={pinchFont} style={{ position: "relative", cursor: "default", padding: { left: index === 0 ? 3 : 0 }, background: color.terminal, radius: 0 }}>
                <TerminalPane session={session} />
                {visible ? <SessionOverlay info={info} /> : null}
                {touch() ? <SelectionOverlay session={session} /> : null}
                {visible && ui.termSearch?.session === session ? <TermSearch /> : null}
                {ui.drag && visible && !carried.includes(session) ? <DropZones session={session} /> : null}
              </Pressable>
              {visible && resourcePlace() === "bottom" ? <ResourceBar info={info} place="bottom" /> : null}
              {visible ? <StatusBar info={info} panes={tab.panes.length} width={!compact() && tab.direction === "row" ? viewport().width / tab.panes.length : viewport().width} /> : null}
              {/* A phone has no keyboard until a text field asks for one: this row holds it. */}
              {touch() && tab.focus === session ? <SoftKeyboard session={session} /> : null}
            </Column>
          );
        })}
      </View>
    </Column>
  );
}

function View({ direction, children }: { direction: "row" | "column"; children: unknown }) {
  return direction === "row"
    ? <Row flex={1} align="stretch" style={{ minHeight: 0 }}>{children as never}</Row>
    : <Column flex={1} style={{ minHeight: 0 }}>{children as never}</Column>;
}

function Palette() {
  const active = ui.tabs.find(tab => tab.id === ui.active);
  const terminal = active?.kind === "terminal";
  // The server of the focused pane comes first: audit it without going back to the hosts.
  const here = terminal ? ui.hosts.find(host => host.id === ui.sessions[active.focus]?.host) : undefined;
  const audit = ui.auditSettings.enabled;
  const items: CommandItem[] = [
    ...(audit && here ? [{ value: `audit-run:${here.id}`, label: t("Run a security audit of {name}", { name: here.data.name }), keywords: ["security", "scan", "vulnerabilities", "cve"], group: t("This server") }] : []),
    ...(audit && here && ui.audits[here.id] ? [{ value: `audit:${here.id}`, label: t("Security report of {name}", { name: here.data.name }), keywords: ["security", "scan", "vulnerabilities", "cve"], group: t("This server") }] : []),
    ...ui.hosts.map(host => ({ value: `connect:${host.id}`, label: t("Connect to {name}", { name: host.data.name }), keywords: [host.data.address, host.data.user ?? "", host.data.group ?? ""], group: t("Hosts") })),
    ...ui.hosts.map(host => ({ value: `files:${host.id}`, label: t("Files on {name}", { name: host.data.name }), keywords: [host.data.address, "sftp"], group: t("Files") })),
    ...(audit ? ui.hosts.filter(host => host !== here).map(host => ({ value: `audit:${host.id}`, label: t("Security audit of {name}", { name: host.data.name }), keywords: [host.data.address, "security", "scan", "cve"], group: t("Security") })) : []),
    ...(terminal ? ui.snippets.map(snippet => ({ value: `snippet:${snippet.id}`, label: t("Run {name}", { name: snippet.data.name }), keywords: [snippet.data.command], group: t("Snippets") })) : []),
    ...(terminal ? ui.snippets.map(snippet => ({ value: `broadcast:${snippet.id}`, label: t("Run {name} in every pane", { name: snippet.data.name }), keywords: [snippet.data.command, "broadcast"], group: t("Snippets") })) : []),
    { value: "new-host", label: t("New host"), group: t("Actions"), shortcut: chord("new-host") },
    { value: "local", label: t("New local terminal"), group: t("Actions"), shortcut: chord("local") },
    ...(terminal ? [{ value: "split-right", label: t("Split right"), group: t("Actions"), shortcut: chord("split-right") }, { value: "split-down", label: t("Split down"), group: t("Actions"), shortcut: chord("split-down") }] : []),
    { value: "sync", label: t("Sync now"), group: t("Actions") },
    ...(compact() ? [] : [{ value: "sidebar", label: ui.appearance.sidebarCollapsed ? t("Expand sidebar") : t("Collapse sidebar"), group: t("Actions") }]),
    { value: "lock", label: t("Lock vault"), group: t("Actions"), shortcut: chord("lock") },
  ];
  // Keyboard shortcuts mean nothing on a phone.
  if (touch()) for (const item of items) delete item.shortcut;
  return (
    <CommandPalette
      id="palette"
      open={ui.paletteOpen}
      query={ui.paletteQuery}
      items={byUse(items)}
      placeholder={t("Connect, open files, run a snippet")}
      emptyText={t("Nothing found")}
      width={dialogWidth(540)}
      onOpenChange={open => { ui.paletteOpen = open; }}
      onQueryChange={query => { ui.paletteQuery = query; }}
      onSelect={value => {
        ui.paletteOpen = false;
        void noteCommand(value);
        const [kind, id] = value.split(/:(.*)/s) as [string, string | undefined];
        if (kind === "connect") return connect(id!);
        if (kind === "files") return openFiles(id!);
        if (kind === "audit") return openAudit(id!);
        if (kind === "audit-run") { runAudit(id!); return openAudit(id!); }
        if (kind === "snippet") return runSnippet(id!);
        if (kind === "broadcast") return broadcastSnippet(id!);
        if (value === "new-host") { ui.view = "hosts"; activate("home"); return newHost(); }
        if (value === "local") return openLocal();
        if (value === "split-right") return split("row");
        if (value === "split-down") return split("column");
        if (value === "sync") return syncNow();
        if (value === "sidebar") return toggleSidebar();
        if (value === "lock") return lockVault();
      }}
    />
  );
}

/**
 * The window's whole content. The title bar stays mounted through lock and unlock: Tarve
 * cannot add or remove it once the window exists.
 */
/** The title bar's right end. A phone has no sidebar, so the palette and the lock move up here. */
function TitleActions() {
      const settings = <IconAction icon="settings" label={t("Settings")} focusable={false} color={ui.settingsOpen ? color.accent : color.muted} onClick={() => { ui.settingsOpen = true; }} />;
      if (!compact()) return <Row gap={2} align="center"><SyncBadge />{settings}</Row>;
      return (
        <Row gap={0} align="center" style={{ shrink: 0 }}>
          <IconAction icon="search" label={t("Commands")} focusable={false} onClick={() => { ui.paletteOpen = true; ui.paletteQuery = ""; }} />
          {settings}
        </Row>
      );
}

/**
 * Android Back: closes what sits on top (a dialog, a form, the search bar), then leaves a tab
 * for the vault, then a section for Hosts. Returns false when there is nothing left to go back
 * from: the app then goes to the background, keeping its sessions.
 */
export function handleBack(): boolean {
  if (ui.fault) { dismissFault(); return true; }
  if (ui.heldPaste) { ui.heldPaste = undefined; return true; }
  if (closeFileMenu()) return true;
  if (closeBookmarks()) return true;
  if (switcherOpen) { switcherOpen = false; return true; }
  if (newMenuOpen) { newMenuOpen = false; newMenuQuery = ""; return true; }
  if (ui.paletteOpen) { ui.paletteOpen = false; return true; }
  if (ui.settingsOpen) { ui.settingsOpen = false; return true; }
  if (closeImport()) return true;
  if (ui.termSearch) { closeTermSearch(); return true; }
  if (dropSelection()) return true;
  const tab = ui.tabs.find(item => item.id === ui.active);
  if (tab?.files && cancelPath(tab.files)) return true;
  if (tab) { activate("home"); return true; }
  if (ui.editing) { ui.editing = undefined; ui.error = undefined; return true; }
  if (ui.editingSnippet) { ui.editingSnippet = undefined; ui.error = undefined; return true; }
  if (closeNewKey()) return true;
  if (ui.view !== "hosts") { ui.view = "hosts"; ui.error = undefined; return true; }
  return false;
}

export function Root() {
  const ready = ui.phase === "ready";
  return (
    <Column flex={1} style={{ background: color.canvas, fontFamily: font.ui }}>
      <TitleBar height={43} showMinimize={!compact()} showMaximize={!compact()} style={{ background: color.panel, borderColor: color.line, borderWidth: { bottom: 1 } }} buttonStyle={{ foreground: color.muted }} actions={ready ? <TitleActions /> : null}>
        {ready ? <Tabs /> : <Row flex={1} dragRegion style={{ height: 30 }} />}
      </TitleBar>
      {ready ? (
        <Column flex={1} motionFrom={{ opacity: 0 }} style={{ minHeight: 0, opacity: 1, transition: { opacity: { duration: 260, easing: "easeOut" } } }}>
          <Shell />
        </Column>
      ) : <Unlock />}
      {ready ? <FileOverlays /> : null}
      {ready ? <PasteDialog /> : null}
      <FaultDialog />
    </Column>
  );
}

/** An error nothing handled: told in a dialog, with details to copy, while the app keeps running. */
function FaultDialog() {
  const fault = ui.fault;
  return (
    <Dialog
      open={fault !== undefined}
      onOpenChange={open => { if (!open) dismissFault(); }}
      title={t("Something went wrong")}
      width={dialogWidth(520)}
      footer={
        <Row gap={8} justify="end">
          <Action icon="copy" label={t("Copy details")} onClick={() => {
            void clipboard.writeText(`${fault?.message}\n\n${fault?.detail}`).catch(() => { /* nothing to copy into */ });
          }} />
          <Action tone="primary" label={t("Close")} onClick={dismissFault} />
        </Row>
      }
    >
      <Column gap={12}>
        <Row gap={10} align="start">
          <Glyph name="alert" size={18} color={color.danger} />
          <Text size={13.5} color={color.text} style={{ flex: 1, lineHeight: 1.45 }}>{fault?.message ?? ""}</Text>
        </Row>
        <Text size={12} color={color.muted} style={{ lineHeight: 1.45 }}>{t("Termio kept running; what you were doing may not have finished. Your vault and open sessions are unaffected.")}</Text>
        <Scroll style={{ maxHeight: 180, background: color.canvas, radius: radius.control, borderColor: color.line, borderWidth: 1, padding: 10 }}>
          <Text size={11} color={color.faint} style={{ ...mono, whiteSpace: "pre-wrap" }}>{fault?.detail ?? ""}</Text>
        </Scroll>
      </Column>
    </Dialog>
  );
}

function Shell() {
  const tab = ui.tabs.find(item => item.id === ui.active);
  const narrow = compact();
  return (
    <Column flex={1} style={{ minHeight: 0 }}>
      <Row flex={1} align="stretch" style={{ minHeight: 0 }}>
        {tab || narrow ? null : <Sidebar />}
        {/* What a tab covers is not drawn: every render would otherwise build it again. */}
        {tab ? null : (
          <Column flex={1} style={{ minWidth: 0 }}>
            {ui.view === "hosts" ? <Hosts /> : ui.view === "snippets" ? <Snippets /> : ui.view === "keys" ? <Keychain /> : ui.view === "known" ? <KnownHosts /> : ui.view === "forwards" ? <Forwards /> : <Sync />}
          </Column>
        )}
        {ui.tabs.map(item =>
          // Every terminal tab keeps its surfaces mounted, so switching costs no reconnect or repaint.
          item.kind === "terminal"
            ? <TerminalTab key={item.id} tab={item} visible={item.id === ui.active} />
            : item.id === ui.active && item.files ? <Column key={item.id} flex={1} style={{ minWidth: 0 }}><Files files={item.files} /></Column> : null,
        )}
      </Row>
      {narrow && !tab ? <BottomNav /> : null}
      <Settings />
      <Audit />
      <ServerStatsDetail />
      <TabSwitcher />
      <HostKeyPrompt />
      <Palette />
      
    </Column>
  );
}
/** The find bar over a terminal pane: Enter walks the matches, Escape closes it. */
function TermSearch() {
  const search = ui.termSearch;
  if (!search) return null;
  return (
    <Row
      align="center"
      gap={8}
      style={{
        position: "absolute",
        top: 8,
        right: compact() ? 6 : 12,
        padding: { left: 10, right: 4, top: 4, bottom: 4 },
        background: color.panel,
        borderColor: color.line,
        borderWidth: 1,
        radius: 8,
      }}
    >
      <TextField id="term-search" value={search.query} onChange={setTermQuery} placeholder={t("Find")} style={{ width: compact() ? 140 : 240, height: 28 }} />
      <Text size={11} color={color.faint} style={{ whiteSpace: "nowrap" }}>{t("{count} matches", { count: search.count })}</Text>
      <IconAction icon="x" label={t("Close search")} size={24} onClick={closeTermSearch} />
    </Row>
  );
}
