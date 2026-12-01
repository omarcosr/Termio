import { beforeAll, describe, expect, test } from "bun:test";
import { setLanguage } from "../i18n";
import { DEFAULT_MONITOR, parseStats, type ServerStats } from "../state/monitor";
import { formatBytes, formatRate, formatUptime, metricView } from "./ResourceBar";

const stats = parseStats(JSON.stringify({
  hostname: "web-1",
  uptime: 273600,
  load: [0.52, 0.48, 0.4],
  cpu: { usage: 23.5 },
  memory: { total: 8_000_000_000, used: 3_000_000_000 },
  swap: { total: 2_000_000_000, used: 0 },
  disks: [{ mount: "/boot", total: 1000, used: 500 }, { mount: "/", total: 100_000_000_000, used: 61_000_000_000 }, { mount: "/data", total: 500_000_000_000, used: 50_000_000_000 }],
  diskIo: { read: 1_048_576, write: 2048 },
  network: { rx: 1_258_291, tx: 34_816, interfaces: [{ name: "eth0", rx: 2048, tx: 1024 }] },
  processes: { total: 213, running: 2 },
  temperatures: [{ name: "nvme", celsius: 41 }, { name: "Package id 0", celsius: 54.4 }],
}))!;

const options = DEFAULT_MONITOR.options;
const value = (metric: Parameters<typeof metricView>[0], sample: ServerStats = stats, chosen = options) => metricView(metric, sample, chosen)?.value;

describe("formatting server resources", () => {
  beforeAll(() => setLanguage("en"));

  test("sizes, rates and uptime", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1_048_576)).toBe("1.0 MB");
    expect(formatRate(2048)).toBe("2.0 KB/s");
    expect(formatRate(100.6)).toBe("101 B/s");
    expect(formatUptime(273600)).toBe("3d 4h");
    expect(formatUptime(3720)).toBe("1h 2m");
    expect(formatUptime(59)).toBe("0m");
  });

  test("each metric of a sample as the bar shows it", () => {
    expect(metricView("cpu", stats, options)).toEqual({ label: "CPU", value: "24%", percent: 23.5 });
    expect(metricView("memory", stats, options)).toEqual({ label: "Mem", value: "38%", percent: 37.5 });
    expect(value("swap")).toBe("0%");
    expect(value("load")).toBe("0.52");
    expect(value("disk")).toBe("/ 61%");
    expect(value("diskIo")).toBe("R 1.0 MB/s W 2.0 KB/s");
    expect(value("network")).toBe("↓1.2 MB/s ↑34 KB/s");
    expect(value("processes")).toBe("213");
    expect(value("temperature")).toBe("54°C");
    expect(value("uptime")).toBe("3d 4h");
    expect(metricView("host", stats, options)).toEqual({ label: "", value: "web-1" });
  });

  test("display options pick the form, the disk, the interface and the sensor", () => {
    expect(value("memory", stats, { ...options, memory: "absolute" })).toBe("2.8 GB / 7.5 GB");
    expect(value("disk", stats, { ...options, diskMount: "/data" })).toBe("/data 10%");
    expect(value("disk", stats, { ...options, diskMount: "/gone" })).toBe("/ 61%");
    expect(value("network", stats, { ...options, networkInterface: "eth0" })).toBe("eth0 ↓2.0 KB/s ↑1.0 KB/s");
    expect(value("network", stats, { ...options, networkInterface: "wlan9" })).toBe("↓1.2 MB/s ↑34 KB/s");
    expect(value("load", stats, { ...options, load: "all" })).toBe("0.52 0.48 0.40");
    expect(value("temperature", stats, { ...options, temperatureSensor: "nvme" })).toBe("41°C");
  });

  test("memory without a used figure counts what is not available", () => {
    expect(value("memory", { memory: { total: 8_000_000_000, available: 4_500_000_000 } })).toBe("44%");
  });

  test("a metric the sample lacks is left off the bar", () => {
    for (const metric of ["cpu", "memory", "swap", "load", "disk", "diskIo", "network", "processes", "temperature", "uptime", "host"] as const) expect(metricView(metric, {}, options)).toBeUndefined();
    expect(metricView("swap", { swap: { total: 0, used: 0 } }, options)).toBeUndefined();
    expect(value("disk", { disks: [{ mount: "/srv", total: 200, used: 50 }] })).toBe("/srv 25%");
  });
});
