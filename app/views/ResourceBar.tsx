import { Column, Pressable, Row, Scroll, Text, signal, toRaw, viewport, type Bindable, type Signal } from "@tarve/core";
import { monitor, shownDetail, type MetricId, type MonitorOptions, type MonitorSettings, type ServerStats } from "../state/monitor";
import { setSampleView, ui, type SessionInfo } from "../state/store";
import { Glyph } from "../ui/icons";
import { compact, Dialog, dialogWidth, DropLead, IconAction, InfoTip, mono, TextLine } from "../ui/kit";
import { color, radius } from "../ui/tokens";
import { t } from "../i18n";
import { size } from "./Files";

export function formatPercent(value: number): string {
  return `${Math.round(value)}%`;
}

export function formatBytes(bytes: number): string {
  return size(Math.max(0, Math.round(bytes)));
}

export function formatRate(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** Seconds as the two largest units: `3d 4h`, `5h 12m`, `7m`. */
export function formatUptime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

export function formatCelsius(value: number): string {
  return `${Math.round(value)}°C`;
}

/** Part of a whole as a percentage; undefined without a positive whole. */
export function share(used: number | undefined, total: number | undefined): number | undefined {
  return used !== undefined && total ? Math.min(100, Math.max(0, used * 100 / total)) : undefined;
}

/** Memory in use: as reported, else what is not available. */
export function memoryUsed(memory: NonNullable<ServerStats["memory"]>): number | undefined {
  return memory.used ?? (memory.total !== undefined && memory.available !== undefined ? memory.total - memory.available : undefined);
}

/** The disk the bar shows: the chosen mount, else `/`, else the first one. */
export function chosenDisk(stats: ServerStats, mount: string) {
  const disks = stats.disks ?? [];
  return disks.find(disk => disk.mount === mount) ?? disks.find(disk => disk.mount === "/") ?? disks[0];
}

/** The settings' name of each metric, in the language of the moment. */
export const METRIC_NAMES = (): Record<MetricId, string> => ({
  cpu: t("CPU"),
  memory: t("Memory"),
  swap: t("Swap"),
  load: t("Load average"),
  disk: t("Disk usage"),
  diskIo: t("Disk activity"),
  network: t("Network"),
  processes: t("Tasks"),
  temperature: t("Temperature"),
  uptime: t("Uptime"),
  host: t("Host name"),
});

export interface MetricView {
  /** The short label before the value; empty for none. */
  label: string;
  value: string;
  /** For a meter and its colour. */
  percent?: number;
}

function amountView(label: string, used: number | undefined, total: number | undefined, mode: MonitorOptions["memory"]): MetricView | undefined {
  const percent = share(used, total);
  if (percent === undefined) return undefined;
  return { label, value: mode === "absolute" ? `${formatBytes(used!)} / ${formatBytes(total!)}` : formatPercent(percent), percent };
}

/** What the bar shows for one metric of a sample; undefined when the sample lacks it. */
export function metricView(metric: MetricId, stats: ServerStats, options: MonitorOptions): MetricView | undefined {
  switch (metric) {
    case "cpu": {
      const usage = stats.cpu?.usage;
      return usage === undefined ? undefined : { label: t("CPU"), value: formatPercent(usage), percent: usage };
    }
    case "memory":
      return stats.memory ? amountView(t("Mem"), memoryUsed(stats.memory), stats.memory.total, options.memory) : undefined;
    case "swap":
      return amountView(t("Swap"), stats.swap?.used, stats.swap?.total, options.swap);
    case "load": {
      const load = stats.load;
      if (!load?.length) return undefined;
      return { label: t("Load"), value: (options.load === "all" ? load.slice(0, 3) : load.slice(0, 1)).map(value => value.toFixed(2)).join(" ") };
    }
    case "disk": {
      const disk = chosenDisk(stats, options.diskMount.trim());
      const view = disk ? amountView(t("Disk"), disk.used, disk.total, options.disk) : undefined;
      return view && { ...view, value: `${disk!.mount} ${view.value}` };
    }
    case "diskIo": {
      const io = stats.diskIo;
      if (io?.read === undefined && io?.write === undefined) return undefined;
      return { label: t("I/O"), value: [io.read !== undefined ? `${t("R")} ${formatRate(io.read)}` : "", io.write !== undefined ? `${t("W")} ${formatRate(io.write)}` : ""].filter(Boolean).join(" ") };
    }
    case "network": {
      const net = stats.network;
      const wanted = options.networkInterface.trim();
      const chosen = wanted ? net?.interfaces?.find(item => item.name === wanted) : undefined;
      const source = chosen ?? net;
      if (source?.rx === undefined && source?.tx === undefined) return undefined;
      const rates = [source.rx !== undefined ? `↓${formatRate(source.rx)}` : "", source.tx !== undefined ? `↑${formatRate(source.tx)}` : ""].filter(Boolean).join(" ");
      return { label: t("Net"), value: chosen ? `${chosen.name} ${rates}` : rates };
    }
    case "processes":
      return stats.processes?.total === undefined ? undefined : { label: t("Tasks"), value: String(stats.processes.total) };
    case "temperature": {
      const sensors = stats.temperatures ?? [];
      const sensor = sensors.find(item => item.name === options.temperatureSensor.trim()) ?? [...sensors].sort((a, b) => b.celsius - a.celsius)[0];
      return sensor ? { label: t("Temp"), value: formatCelsius(sensor.celsius) } : undefined;
    }
    case "uptime":
      return stats.uptime === undefined ? undefined : { label: t("Up"), value: formatUptime(stats.uptime) };
    case "host":
      return stats.hostname ? { label: "", value: stats.hostname } : undefined;
  }
}

function tone(percent: number | undefined): string {
  return percent === undefined ? color.text : percent >= 90 ? color.danger : percent >= 75 ? color.warn : color.text;
}

type Fill = `${number}%`;
const meterFill = (percent: number): Fill => `${Math.max(0, Math.min(100, percent))}%`;
const meterTone = (percent: number): string => (percent >= 90 ? color.danger : percent >= 75 ? color.warn : color.accent);

function Meter({ fill, tone, width }: { fill: Bindable<Fill>; tone: Bindable<string>; width?: number }) {
  return (
    <Row flex={width ? undefined : 1} style={{ width, height: 4, radius: 2, overflow: "hidden", background: color.line, alignSelf: "center" }}>
      <Row style={{ width: fill, height: "100%", background: tone }} />
    </Row>
  );
}

/** One metric on a bar: its value, colours and meter, bound to the nodes that show them. */
interface Cell {
  value: Signal<string>;
  tone: Signal<string>;
  fill: Signal<Fill>;
  meter: Signal<string>;
}

/** A session's bar as last drawn: what it holds, and the cells a sample with the same metrics updates in place. */
interface Bar {
  shape: string;
  cells: Map<MetricId, Cell>;
}

const bars = new WeakMap<SessionInfo, Bar>();

function barItems(stats: ServerStats, settings: MonitorSettings) {
  return settings.enabled ? settings.metrics.flatMap(metric => {
    const view = metricView(metric, stats, settings.options);
    return view ? [{ metric, view }] : [];
  }) : [];
}

/** What decides the bar's nodes: a sample that keeps it only changes their texts and colours. */
function shapeOf(items: ReturnType<typeof barItems>, narrow: boolean): string {
  return `${narrow}|${items.map(({ metric, view }) => `${metric}:${view.label}:${view.percent !== undefined}`).join(",")}`;
}

function fillCells(bar: Bar, items: ReturnType<typeof barItems>): void {
  for (const { metric, view } of items) {
    let cell = bar.cells.get(metric);
    if (!cell) bar.cells.set(metric, cell = { value: signal(""), tone: signal(""), fill: signal<Fill>("0%"), meter: signal("") });
    cell.value.value = view.value;
    cell.tone.value = tone(view.percent);
    if (view.percent !== undefined) {
      cell.fill.value = meterFill(view.percent);
      cell.meter.value = meterTone(view.percent);
    }
  }
}

// A session with no bar drawn has nothing on screen to update: its bar reads the sample when it shows.
setSampleView((info, stats) => {
  const bar = bars.get(toRaw(info));
  if (!bar) return true;
  const items = barItems(stats, monitor.settings);
  if (shapeOf(items, compact()) !== bar.shape) return false;
  fillCells(bar, items);
  return true;
});

/** The server's resources in the status bar, or over or under a terminal: the chosen metrics of its last sample, dimmed while it is not connected. */
export function ResourceBar({ info, place }: { info: SessionInfo; place: "status" | "top" | "bottom" }) {
  const stats = info.stats;
  if (!info.host || !stats) return null;
  const items = barItems(stats, monitor.settings);
  const narrow = compact();
  const raw = toRaw(info);
  let bar = bars.get(raw);
  if (!bar) bars.set(raw, bar = { shape: "", cells: new Map() });
  bar.shape = shapeOf(items, narrow);
  fillCells(bar, items);
  if (!items.length) return null;
  const cells = bar.cells;
  const gap = narrow ? 10 : 16;
  return (
    <Pressable
      focusable={false}
      onClick={() => { monitor.detail = info.session; }}
      control={{ role: "button", label: t("Server resources: open the details") }}
      style={{
        // Metrics that do not fit wrap onto a second line its height hides: they drop whole, from
        // the end. The gap after DropLead is the left inset.
        direction: "row", align: "center", gap, wrap: true, overflow: "hidden", cursor: "pointer", opacity: info.status === "connected" ? 1 : 0.45, hover: { background: color.hover },
        padding: { left: 0, right: gap },
        ...(place === "status"
          ? { height: 22, shrink: 1, minWidth: 0, radius: radius.control }
          : { height: 23, shrink: 0, background: color.panel, borderColor: color.line, borderWidth: place === "top" ? { bottom: 1 } : { top: 1 } }),
      }}
    >
      <DropLead />
      {items.map(({ metric, view }) => {
        const cell = cells.get(metric)!;
        return (
          <TextLine key={metric} height={22} gap={5} style={{ shrink: 0 }}>
            {view.label ? <Text size={11.5} color={color.faint} style={{ whiteSpace: "nowrap" }}>{view.label}</Text> : null}
            <Text size={11.5} style={{ ...mono, whiteSpace: "nowrap", foreground: cell.tone }}>{cell.value}</Text>
            {view.percent !== undefined && !narrow ? <Meter fill={cell.fill} tone={cell.meter} width={28} /> : null}
          </TextLine>
        );
      })}
    </Pressable>
  );
}

/** In the status bar when the server sends no samples: a faint mark that says why. */
export function StatsUnavailable({ info }: { info: SessionInfo }) {
  if (!info.host || !monitor.settings.enabled || info.statsUnavailable === undefined || compact()) return null;
  return (
    <InfoTip
      id={`tip:stats-${info.session}`}
      side="top"
      style={{ alignSelf: "center" }}
      trigger={<Glyph name="activity" size={12} color={color.faint} />}
      content={info.statsUnavailable ? t("Server resources unavailable: {reason}", { reason: info.statsUnavailable }) : t("Server resources unavailable")}
    />
  );
}

function Section({ title, children }: { title: string; children: unknown }) {
  const rows = [children].flat(Infinity).filter(Boolean);
  if (!rows.length) return null;
  return (
    <Column gap={6}>
      <Text size={11.5} weight={650} color={color.faint}>{title}</Text>
      <Column gap={2} style={{ padding: { top: 6, bottom: 6, left: 12, right: 12 }, radius: radius.panel, background: color.raised }}>{rows as never}</Column>
    </Column>
  );
}

function Line({ label, value, percent }: { label: string; value: string; percent?: number }) {
  return (
    <TextLine height={26} size={12.5} gap={12}>
      <Text size={12.5} color={color.muted} style={{ width: 150, shrink: 0, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{label}</Text>
      {percent !== undefined ? <Meter fill={meterFill(percent)} tone={meterTone(percent)} /> : <Row flex={1} />}
      <Text size={12.5} color={tone(percent)} style={{ ...mono, whiteSpace: "nowrap", shrink: 0 }}>{value}</Text>
    </TextLine>
  );
}

const amountText = (used: number | undefined, total: number | undefined): string => {
  const percent = share(used, total);
  return used !== undefined && total !== undefined ? `${formatBytes(used)} / ${formatBytes(total)}${percent !== undefined ? ` · ${formatPercent(percent)}` : ""}` : used !== undefined ? formatBytes(used) : total !== undefined ? formatBytes(total) : "";
};

/** Every field of a sample, grouped; a group the server did not report is left out. */
function StatsDetails({ stats }: { stats: ServerStats }) {
  const cpu = stats.cpu;
  const memory = stats.memory;
  const used = memory ? memoryUsed(memory) : undefined;
  const optional = (label: string, value: number | undefined, format: (value: number) => string, percent?: boolean) =>
    value === undefined ? null : <Line key={label} label={label} value={format(value)} percent={percent ? value : undefined} />;
  const sourceName = stats.source === "sftp" ? t("SFTP") : stats.source === "exec" ? t("Remote command") : undefined;
  return (
    <Column gap={16}>
      {stats.hostname || stats.os || stats.kernel || stats.uptime !== undefined || stats.processes ? (
        <Section title={t("SYSTEM")}>
          {stats.hostname ? <Line label={t("Host name")} value={stats.hostname} /> : null}
          {stats.os ? <Line label={t("Operating system")} value={stats.os} /> : null}
          {stats.kernel ? <Line label={t("Kernel")} value={stats.kernel} /> : null}
          {optional(t("Uptime"), stats.uptime, formatUptime)}
          {optional(t("Tasks"), stats.processes?.total, String)}
          {optional(t("Running tasks"), stats.processes?.running, String)}
          {sourceName ? <Line label={t("Collected through")} value={sourceName} /> : null}
        </Section>
      ) : null}
      {cpu || stats.load ? (
        <Section title={t("CPU")}>
          {optional(t("Usage"), cpu?.usage, formatPercent, true)}
          {optional(t("User"), cpu?.user, formatPercent, true)}
          {optional(t("System"), cpu?.system, formatPercent, true)}
          {optional(t("I/O wait"), cpu?.iowait, formatPercent, true)}
          {optional(t("Steal"), cpu?.steal, formatPercent, true)}
          {optional(t("Cores"), cpu?.cores, String)}
          {stats.load?.length ? <Line label={t("Load average (1, 5, 15 min)")} value={stats.load.map(value => value.toFixed(2)).join("  ")} /> : null}
          {(cpu?.perCore ?? []).map((value, index) => <Line key={`core-${index}`} label={t("Core {number}", { number: index })} value={formatPercent(value)} percent={value} />)}
        </Section>
      ) : null}
      {memory || stats.swap ? (
        <Section title={t("MEMORY")}>
          {memory && (used !== undefined || memory.total !== undefined) ? <Line label={t("In use")} value={amountText(used, memory.total)} percent={share(used, memory.total)} /> : null}
          {optional(t("Available"), memory?.available, formatBytes)}
          {optional(t("Cached"), memory?.cached, formatBytes)}
          {optional(t("Buffers"), memory?.buffers, formatBytes)}
          {stats.swap ? <Line label={t("Swap")} value={amountText(stats.swap.used, stats.swap.total)} percent={share(stats.swap.used, stats.swap.total)} /> : null}
        </Section>
      ) : null}
      {stats.disks?.length || stats.diskIo ? (
        <Section title={t("DISKS")}>
          {(stats.disks ?? []).map(disk => <Line key={`disk-${disk.mount}`} label={disk.mount} value={amountText(disk.used, disk.total)} percent={share(disk.used, disk.total)} />)}
          {optional(t("Reading"), stats.diskIo?.read, formatRate)}
          {optional(t("Writing"), stats.diskIo?.write, formatRate)}
        </Section>
      ) : null}
      {stats.network ? (
        <Section title={t("NETWORK")}>
          {optional(t("Received, all interfaces"), stats.network.rx, formatRate)}
          {optional(t("Sent, all interfaces"), stats.network.tx, formatRate)}
          {(stats.network.interfaces ?? []).map(item => (
            <Line key={`if-${item.name}`} label={item.name} value={[item.rx !== undefined ? `↓${formatRate(item.rx)}` : "", item.tx !== undefined ? `↑${formatRate(item.tx)}` : ""].filter(Boolean).join("  ")} />
          ))}
        </Section>
      ) : null}
      {stats.temperatures?.length ? (
        <Section title={t("TEMPERATURES")}>
          {stats.temperatures.map((sensor, index) => <Line key={`temp-${index}-${sensor.name}`} label={sensor.name} value={formatCelsius(sensor.celsius)} />)}
        </Section>
      ) : null}
    </Column>
  );
}

/** Everything the last sample of a session holds, opened from its bar. */
export function ServerStatsDetail() {
  const detail = shownDetail(ui.sessions);
  const info = detail === undefined ? undefined : ui.sessions[detail];
  const stats = info?.stats;
  const width = dialogWidth(560);
  const height = Math.min(640, viewport().height - 48);
  const gutter = compact() ? 16 : 24;
  const host = ui.hosts.find(record => record.id === info?.host);
  const close = () => { monitor.detail = undefined; };
  return (
    <Dialog open={stats !== undefined} onOpenChange={open => { if (!open) close(); }} width={width} closeOnOverlay closeOnEscape showClose={false} style={{ maxWidth: "100%", padding: 0, background: color.panel, borderColor: color.lineStrong, borderWidth: 1, radius: 14 }}>
      <Column style={{ width, height, radius: 14, overflow: "hidden" }}>
        <Row align="center" gap={10} style={{ height: 58, shrink: 0, padding: { left: gutter, right: 14 }, borderColor: color.line, borderWidth: { bottom: 1 } }}>
          <Glyph name="activity" size={17} color={color.accent} />
          <Text size={16} weight={650} color={color.text} style={{ flex: 1, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", minWidth: 0 }}>{host ? `${t("Server resources")} · ${host.data.name}` : t("Server resources")}</Text>
          <IconAction id="stats-close" icon="x" label={t("Close")} onClick={close} />
        </Row>
        {info && info.status !== "connected" ? <Text size={12} color={color.faint} style={{ padding: { left: gutter, right: gutter, top: 12 } }}>{t("The last sample before the link was lost.")}</Text> : null}
        <Scroll flex={1} style={{ minHeight: 0 }}>
          <Column style={{ padding: { left: gutter, right: gutter, top: 16, bottom: 20 } }}>{stats ? <StatsDetails stats={stats} /> : null}</Column>
        </Scroll>
      </Column>
    </Dialog>
  );
}
