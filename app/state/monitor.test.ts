import { describe, expect, test } from "bun:test";
import { dispatchCoreEvent } from "../core/events";
import { DEFAULT_MONITOR, loadMonitorSettings, mergeMonitorSettings, monitor, moveMetric, parseStats, saveMonitorSettings, shownDetail, toggleMetric, type ServerStats } from "./monitor";
import { listen, ui, type VaultRecord } from "./store";

const FULL = {
  source: "exec",
  os: "Ubuntu 24.04 LTS",
  hostname: "web-1",
  kernel: "6.8.0-45-generic",
  uptime: 273600,
  load: [0.52, 0.48, 0.4],
  cpu: { usage: 23.5, user: 15, system: 6, iowait: 2, steal: 0.5, cores: 4, perCore: [20, 30, 10, 34] },
  memory: { total: 8_000_000_000, used: 3_000_000_000, available: 4_500_000_000, cached: 1_200_000_000, buffers: 100_000_000 },
  swap: { total: 2_000_000_000, used: 0 },
  disks: [{ mount: "/", total: 100_000_000_000, used: 61_000_000_000 }, { mount: "/data", total: 500_000_000_000, used: 50_000_000_000 }],
  diskIo: { read: 1_048_576, write: 2048 },
  network: { rx: 1_258_291, tx: 34_816, interfaces: [{ name: "eth0", rx: 1_258_291, tx: 34_816 }, { name: "lo", rx: 0, tx: 0 }] },
  processes: { total: 213, running: 2 },
  temperatures: [{ name: "Package id 0", celsius: 54 }, { name: "nvme", celsius: 41 }],
};

describe("parsing a stats sample", () => {
  test("a full sample keeps every field", () => {
    expect(parseStats(JSON.stringify(FULL))).toEqual(FULL as ServerStats);
  });

  test("omitted fields stay out and a partial sample still parses", () => {
    expect(parseStats(JSON.stringify({ source: "sftp", memory: { total: 1024 }, cpu: { cores: 2 } }))).toEqual({ source: "sftp", memory: { total: 1024 }, cpu: { cores: 2 } });
    expect(parseStats("{}")).toEqual({});
  });

  test("malformed fields are dropped instead of reaching the bar", () => {
    const parsed = parseStats(JSON.stringify({
      source: "telepathy",
      uptime: "long",
      load: [1, "x", null, 2],
      cpu: { usage: "high", cores: 8, perCore: [1, "2", 3] },
      memory: "lots",
      disks: [{ mount: "/", used: 1 }, { total: 5 }, "nope"],
      network: { rx: null, interfaces: [{ rx: 1 }, { name: "eth1", tx: 9 }] },
      temperatures: [{ name: "cpu" }, { name: "gpu", celsius: 70 }],
      extra: { new: true },
    }));
    expect(parsed).toEqual({
      load: [1, 2],
      cpu: { cores: 8, perCore: [1, 3] },
      disks: [{ mount: "/", used: 1 }],
      network: { interfaces: [{ name: "eth1", tx: 9 }] },
      temperatures: [{ name: "gpu", celsius: 70 }],
    });
  });

  test("lists with nothing usable are left out, so no group shows empty", () => {
    expect(parseStats(JSON.stringify({ load: [], cpu: { perCore: [] }, network: { interfaces: [] }, disks: [], temperatures: [{ name: "x" }] }))).toEqual({});
    expect(parseStats(JSON.stringify({ cpu: { usage: 5, perCore: ["a"] }, network: { rx: 1, interfaces: [{}] } }))).toEqual({ cpu: { usage: 5 }, network: { rx: 1 } });
  });

  test("a detail that is not a JSON object is no sample", () => {
    expect(parseStats("not json")).toBeUndefined();
    expect(parseStats("[1,2]")).toBeUndefined();
    expect(parseStats("null")).toBeUndefined();
  });
});

describe("stats notices", () => {
  test("a sample lands on its SSH session, survives a reconnect, and unavailable clears it", () => {
    ui.sessions[901] = { session: 901, title: "web-1", host: "h1", status: "connected", forwards: [] };
    const off = listen();
    try {
      dispatchCoreEvent({ type: "session.notice", session: 901, kind: "stats", detail: JSON.stringify({ cpu: { usage: 12 } }) });
      expect(ui.sessions[901]!.stats).toEqual({ cpu: { usage: 12 } });
      dispatchCoreEvent({ type: "session.notice", session: 901, kind: "stats", detail: "garbage" });
      expect(ui.sessions[901]!.stats).toEqual({ cpu: { usage: 12 } });
      dispatchCoreEvent({ type: "session.status", session: 901, status: "reconnecting" });
      expect(ui.sessions[901]!.stats).toEqual({ cpu: { usage: 12 } });
      dispatchCoreEvent({ type: "session.notice", session: 901, kind: "stats.unavailable", detail: "no /proc on this server" });
      expect(ui.sessions[901]!.stats).toBeUndefined();
      expect(ui.sessions[901]!.statsUnavailable).toBe("no /proc on this server");
    } finally {
      off();
      delete ui.sessions[901];
    }
  });

  test("a detail dialog closed by losing its sample stays closed when samples return", () => {
    ui.sessions[902] = { session: 902, title: "web-2", host: "h2", status: "connected", forwards: [] };
    const off = listen();
    try {
      dispatchCoreEvent({ type: "session.notice", session: 902, kind: "stats", detail: JSON.stringify({ cpu: { usage: 12 } }) });
      monitor.detail = 902;
      expect(shownDetail(ui.sessions)).toBe(902);
      dispatchCoreEvent({ type: "session.notice", session: 902, kind: "stats.unavailable", detail: "gone" });
      expect(shownDetail(ui.sessions)).toBeUndefined();
      dispatchCoreEvent({ type: "session.notice", session: 902, kind: "stats", detail: JSON.stringify({ cpu: { usage: 15 } }) });
      expect(shownDetail(ui.sessions)).toBeUndefined();
      monitor.detail = 902;
      delete ui.sessions[902];
      expect(shownDetail(ui.sessions)).toBeUndefined();
    } finally {
      monitor.detail = undefined;
      off();
      delete ui.sessions[902];
    }
  });
});

describe("monitor settings", () => {
  test("nothing saved gives the defaults", () => {
    expect(mergeMonitorSettings(undefined)).toEqual(DEFAULT_MONITOR);
    expect(DEFAULT_MONITOR.enabled).toBe(true);
    expect(DEFAULT_MONITOR.interval).toBe(3);
    expect(DEFAULT_MONITOR.metrics).toEqual(["cpu", "memory", "load", "disk", "network"]);
  });

  test("saved fields win, missing ones fall back, garbled ones are corrected", () => {
    const merged = mergeMonitorSettings({ enabled: false, interval: 600, position: "sideways", metrics: ["temperature", "cpu", "bogus", "cpu"], options: { memory: "absolute", load: "5" } });
    expect(merged).toEqual({
      enabled: false,
      interval: 60,
      position: DEFAULT_MONITOR.position,
      metrics: ["temperature", "cpu"],
      options: { ...DEFAULT_MONITOR.options, memory: "absolute" },
    });
    expect(mergeMonitorSettings({ interval: 0.2 }).interval).toBe(1);
    expect(mergeMonitorSettings({ interval: "5" }).interval).toBe(3);
    expect(mergeMonitorSettings({ metrics: [] }).metrics).toEqual([]);
  });

  test("the vault's monitor record is loaded, others ignored", () => {
    const records = [
      { id: "transfers", kind: "settings", data: { position: "top" }, updated: 1 },
      { id: "monitor", kind: "settings", data: { position: "top", interval: 10 }, updated: 1 },
    ];
    loadMonitorSettings(<T,>() => records as unknown as VaultRecord<T>[]);
    expect(monitor.settings).toEqual({ ...DEFAULT_MONITOR, position: "top", interval: 10 });
    expect(mergeMonitorSettings({ position: "status" }).position).toBe("status");
    loadMonitorSettings(<T,>() => [] as VaultRecord<T>[]);
    expect(monitor.settings).toEqual(DEFAULT_MONITOR);
  });

  test("changes are saved as the monitor settings record, options merged", async () => {
    const puts: Record<string, unknown>[] = [];
    const put = async (request: Record<string, unknown>) => { puts.push(request); };
    await saveMonitorSettings({ interval: 5, options: { disk: "absolute" } }, false, put);
    await saveMonitorSettings({ options: { diskMount: "/data" } }, false, put);
    expect(puts.at(-1)).toEqual({ op: "records.put", kind: "settings", id: "monitor", data: { ...DEFAULT_MONITOR, interval: 5, options: { ...DEFAULT_MONITOR.options, disk: "absolute", diskMount: "/data" } } });
    await saveMonitorSettings({ ...DEFAULT_MONITOR }, false, put);
  });

  test("metrics are turned on at the end, off, and reordered within the bar", async () => {
    const put = async () => {};
    await saveMonitorSettings({ metrics: ["cpu", "memory", "load"] }, false, put);
    await toggleMetric("uptime", true, put);
    expect(monitor.settings.metrics).toEqual(["cpu", "memory", "load", "uptime"]);
    await toggleMetric("memory", false, put);
    expect(monitor.settings.metrics).toEqual(["cpu", "load", "uptime"]);
    await moveMetric("uptime", -1, put);
    expect(monitor.settings.metrics).toEqual(["cpu", "uptime", "load"]);
    await moveMetric("cpu", -1, put);
    expect(monitor.settings.metrics).toEqual(["cpu", "uptime", "load"]);
    await saveMonitorSettings({ ...DEFAULT_MONITOR }, false, put);
  });
});
