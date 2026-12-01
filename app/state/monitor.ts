// The server monitor: samples of a remote host's resources that the core sends for SSH sessions
// (`session.notice` of kind `stats`), and the settings of the bar that shows them. The settings
// live in the vault's `monitor` settings record; the core reads `enabled` and `interval` from it
// when a session connects.
import { store } from "@tarve/core";
import { core } from "../core/plugin";
import { t } from "../i18n";
import type { Put } from "./folders";
import { toast, type VaultRecord } from "./store";

/** One sample of a server's resources. Anything the server did not report is left out. */
export interface ServerStats {
  source?: "sftp" | "exec";
  os?: string;
  hostname?: string;
  kernel?: string;
  /** Seconds since boot. */
  uptime?: number;
  /** The 1, 5 and 15 minute load averages. */
  load?: number[];
  /** Percentages, besides `cores`. */
  cpu?: { usage?: number; user?: number; system?: number; iowait?: number; steal?: number; cores?: number; perCore?: number[] };
  /** Bytes. */
  memory?: { total?: number; used?: number; available?: number; cached?: number; buffers?: number };
  swap?: { total?: number; used?: number };
  disks?: { mount: string; total?: number; used?: number }[];
  /** Bytes per second. */
  diskIo?: { read?: number; write?: number };
  network?: { rx?: number; tx?: number; interfaces?: { name: string; rx?: number; tx?: number }[] };
  processes?: { total?: number; running?: number };
  temperatures?: { name: string; celsius: number }[];
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const str = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;

/** The named numeric fields of `value` that are numbers; undefined when none is. */
function numbers<K extends string>(value: unknown, keys: readonly K[]): Partial<Record<K, number>> | undefined {
  if (!isObject(value)) return undefined;
  const out: Partial<Record<K, number>> = {};
  for (const key of keys) {
    const found = num(value[key]);
    if (found !== undefined) out[key] = found;
  }
  return Object.keys(out).length ? out : undefined;
}

/** The well-formed entries of a list; undefined when none is, so an empty group never shows. */
function list<T>(value: unknown, item: (entry: Json) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const found = value.flatMap(entry => {
    const parsed = isObject(entry) ? item(entry) : undefined;
    return parsed === undefined ? [] : [parsed];
  });
  return found.length ? found : undefined;
}

function numberList(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const found = value.filter((entry): entry is number => num(entry) !== undefined);
  return found.length ? found : undefined;
}

function withoutEmpty<T extends object>(value: T): T {
  for (const key of Object.keys(value) as (keyof T)[]) if (value[key] === undefined) delete value[key];
  return value;
}

/**
 * A `stats` notice's detail as a sample, keeping only well-formed fields: a newer core may add
 * some, an older one leave some out. Undefined when the detail is not a JSON object.
 */
export function parseStats(detail: string): ServerStats | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(detail);
  } catch {
    return undefined;
  }
  if (!isObject(raw)) return undefined;
  const cpu = isObject(raw.cpu) ? withoutEmpty({
    ...numbers(raw.cpu, ["usage", "user", "system", "iowait", "steal", "cores"] as const),
    perCore: numberList(raw.cpu.perCore),
  }) : undefined;
  const network = isObject(raw.network) ? withoutEmpty({
    ...numbers(raw.network, ["rx", "tx"] as const),
    interfaces: list(raw.network.interfaces, entry => {
      const name = str(entry.name);
      return name ? withoutEmpty({ name, rx: num(entry.rx), tx: num(entry.tx) }) : undefined;
    }),
  }) : undefined;
  return withoutEmpty<ServerStats>({
    source: raw.source === "sftp" || raw.source === "exec" ? raw.source : undefined,
    os: str(raw.os),
    hostname: str(raw.hostname),
    kernel: str(raw.kernel),
    uptime: num(raw.uptime),
    load: numberList(raw.load),
    cpu: cpu && Object.keys(cpu).length ? cpu : undefined,
    memory: numbers(raw.memory, ["total", "used", "available", "cached", "buffers"] as const),
    swap: numbers(raw.swap, ["total", "used"] as const),
    disks: list(raw.disks, entry => {
      const mount = str(entry.mount);
      return mount ? withoutEmpty({ mount, total: num(entry.total), used: num(entry.used) }) : undefined;
    }),
    diskIo: numbers(raw.diskIo, ["read", "write"] as const),
    network: network && Object.keys(network).length ? network : undefined,
    processes: numbers(raw.processes, ["total", "running"] as const),
    temperatures: list(raw.temperatures, entry => {
      const name = str(entry.name);
      const celsius = num(entry.celsius);
      return name && celsius !== undefined ? { name, celsius } : undefined;
    }),
  });
}

// --- Settings --------------------------------------------------------------------------------

/** Every metric the bar can show. */
export const METRICS = ["cpu", "memory", "swap", "load", "disk", "diskIo", "network", "processes", "temperature", "uptime", "host"] as const;
export type MetricId = (typeof METRICS)[number];

export type Amount = "percent" | "absolute";

export interface MonitorOptions {
  memory: Amount;
  swap: Amount;
  disk: Amount;
  /** The mount point the bar shows; empty for `/`, or the first disk without one. */
  diskMount: string;
  /** The interface the bar shows; empty for the total of all. */
  networkInterface: string;
  /** `1`: the 1 minute average; `all`: 1, 5 and 15. */
  load: "1" | "all";
  /** The sensor the bar shows; empty for the hottest. */
  temperatureSensor: string;
}

export interface MonitorSettings {
  enabled: boolean;
  /** Seconds between samples, 1 to 60. */
  interval: number;
  /** `status`: centred in the pane's status bar; `top`/`bottom`: a bar of its own over or under the terminal. */
  position: "status" | "top" | "bottom";
  /** The metrics the bar shows, in its order. */
  metrics: MetricId[];
  options: MonitorOptions;
}

export const DEFAULT_MONITOR: MonitorSettings = {
  enabled: true,
  interval: 3,
  position: "status",
  metrics: ["cpu", "memory", "load", "disk", "network"],
  options: { memory: "percent", swap: "percent", disk: "percent", diskMount: "", networkInterface: "", load: "1", temperatureSensor: "" },
};

const amount = (value: unknown, fallback: Amount): Amount => value === "percent" || value === "absolute" ? value : fallback;
const text = (value: unknown, fallback: string): string => typeof value === "string" ? value : fallback;

/** Saved settings over the defaults, each field checked: a record from another version or device may lack or garble any. */
export function mergeMonitorSettings(saved: unknown): MonitorSettings {
  const data = isObject(saved) ? saved : {};
  const options = isObject(data.options) ? data.options : {};
  const defaults = DEFAULT_MONITOR.options;
  const interval = num(data.interval);
  return {
    enabled: typeof data.enabled === "boolean" ? data.enabled : DEFAULT_MONITOR.enabled,
    interval: interval === undefined ? DEFAULT_MONITOR.interval : Math.min(60, Math.max(1, Math.round(interval))),
    position: data.position === "status" || data.position === "top" || data.position === "bottom" ? data.position : DEFAULT_MONITOR.position,
    metrics: Array.isArray(data.metrics)
      ? [...new Set(data.metrics.filter((metric): metric is MetricId => METRICS.includes(metric as MetricId)))]
      : [...DEFAULT_MONITOR.metrics],
    options: {
      memory: amount(options.memory, defaults.memory),
      swap: amount(options.swap, defaults.swap),
      disk: amount(options.disk, defaults.disk),
      diskMount: text(options.diskMount, defaults.diskMount),
      networkInterface: text(options.networkInterface, defaults.networkInterface),
      load: options.load === "1" || options.load === "all" ? options.load : defaults.load,
      temperatureSensor: text(options.temperatureSensor, defaults.temperatureSensor),
    },
  };
}

/** The settings, and the session whose detail view is open. */
export const monitor = store({ settings: mergeMonitorSettings(undefined), detail: undefined as number | undefined });

/**
 * The session whose detail dialog shows. A dialog that closes on its own (no sample left, the
 * session gone) forgets its session, so a later sample does not reopen it unasked.
 */
export function shownDetail(sessions: Readonly<Record<number, { stats?: ServerStats }>>): number | undefined {
  if (monitor.detail !== undefined && !sessions[monitor.detail]?.stats) monitor.detail = undefined;
  return monitor.detail;
}

export function loadMonitorSettings(records: <T>(kind: string) => VaultRecord<T>[]): void {
  monitor.settings = mergeMonitorSettings(records<unknown>("settings").find(record => record.id === "monitor")?.data);
}

const corePut: Put = request => core().callAsync(request);
let pendingSave: ReturnType<typeof setTimeout> | undefined;

/** Changes the settings at once; typing in a field saves once it pauses (`later`). */
export function saveMonitorSettings(change: Partial<Omit<MonitorSettings, "options">> & { options?: Partial<MonitorOptions> }, later = false, put: Put = corePut): Promise<void> {
  const settings = mergeMonitorSettings({ ...monitor.settings, ...change, options: { ...monitor.settings.options, ...change.options } });
  monitor.settings = settings;
  clearTimeout(pendingSave);
  const save = async () => {
    try {
      await put({ op: "records.put", kind: "settings", id: "monitor", data: settings });
    } catch (error) {
      toast(t("Could not save the monitor settings: {error}", { error: error instanceof Error ? error.message : String(error) }), "error");
    }
  };
  if (!later) return save();
  return new Promise(resolve => { pendingSave = setTimeout(() => { void save().then(resolve); }, 600); });
}

/** Shows or hides a metric; a metric turned on joins the end of the bar. */
export function toggleMetric(metric: MetricId, on: boolean, put?: Put): Promise<void> {
  const metrics = monitor.settings.metrics.filter(item => item !== metric);
  return saveMonitorSettings({ metrics: on ? [...metrics, metric] : metrics }, false, put);
}

/** Moves a shown metric one place earlier (-1) or later (1) in the bar. */
export function moveMetric(metric: MetricId, step: -1 | 1, put?: Put): Promise<void> {
  const metrics = [...monitor.settings.metrics];
  const from = metrics.indexOf(metric);
  const to = from + step;
  if (from < 0 || to < 0 || to >= metrics.length) return Promise.resolve();
  [metrics[from], metrics[to]] = [metrics[to]!, metrics[from]!];
  return saveMonitorSettings({ metrics }, false, put);
}
