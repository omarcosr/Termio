//! The server's resources, sampled over an SSH session's own connection: nothing is typed into
//! the shell and nothing is installed. On Linux the samples come over SFTP from /proc and /sys,
//! so no command runs at all; otherwise one long-lived `sh -c` channel prints the same files, or
//! on macOS and the BSDs what sysctl, vm_stat, netstat and df report. Each sample reaches the sink
//! as a `stats` notice holding a JSON object; CPU, network and disk rates come from the difference
//! with the sample before.

use crate::Sink;
use futures_util::future::join_all;
use russh::ChannelMsg;
use russh::client::{Handle, Handler, Msg};
use russh_sftp::client::SftpSession;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;

/// Whether a session samples its server, and how often.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Monitor {
    pub enabled: bool,
    pub interval: Duration,
}

impl Default for Monitor {
    fn default() -> Self {
        Self { enabled: true, interval: Duration::from_secs(3) }
    }
}

impl Monitor {
    /// `interval` in seconds, kept within 1–60.
    pub fn new(enabled: bool, interval: f64) -> Self {
        Self { enabled, interval: Duration::from_secs(interval.round().clamp(1.0, 60.0) as u64) }
    }
}

/// What one sample read: a file path or command name to its text; a folder's listing is one
/// name a line.
type Files = HashMap<String, String>;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct CpuTimes {
    total: u64,
    idle: u64,
    user: u64,
    system: u64,
    iowait: Option<u64>,
    steal: Option<u64>,
}

impl CpuTimes {
    /// A `cpu` line of /proc/stat: user nice system idle iowait irq softirq steal; guest time is
    /// already counted in user.
    fn linux(ticks: &[u64]) -> Option<Self> {
        let at = |index: usize| ticks.get(index).copied();
        Some(Self {
            total: ticks.iter().take(8).sum(),
            idle: at(3)?,
            user: at(0)? + at(1)?,
            system: at(2)? + at(5).unwrap_or(0) + at(6).unwrap_or(0),
            iowait: at(4),
            steal: at(7),
        })
    }

    /// `kern.cp_time`: user nice system interrupt idle.
    fn bsd(ticks: &[u64]) -> Option<Self> {
        let &[user, nice, system, interrupt, idle] = ticks else { return None };
        Some(Self { total: user + nice + system + interrupt + idle, idle, user: user + nice, system: system + interrupt, iowait: None, steal: None })
    }
}

/// Running totals, which only mean something as the difference between two samples.
#[derive(Clone, Debug, Default, PartialEq)]
struct Counters {
    /// The server's uptime: the clock rates are measured with when the server reports one.
    clock: Option<f64>,
    cpu: Option<CpuTimes>,
    cores: Vec<CpuTimes>,
    /// Bytes received and sent so far, per counted interface.
    net: Vec<(String, u64, u64)>,
    /// Bytes read and written so far by the physical disks.
    disk: Option<(u64, u64)>,
}

struct Sample {
    fields: Map<String, Value>,
    counters: Counters,
}

#[derive(Clone, Debug, PartialEq)]
struct Disk {
    mount: String,
    total: u64,
    used: u64,
}

fn text<'a>(files: &'a Files, key: &str) -> &'a str {
    files.get(key).map_or("", String::as_str)
}

fn first_line(text: &str) -> Option<&str> {
    text.lines().map(str::trim).find(|line| !line.is_empty())
}

fn numbers<T: FromStr>(text: &str) -> Vec<T> {
    text.split_whitespace().filter_map(|word| word.parse().ok()).collect()
}

fn names(listing: &str) -> HashSet<&str> {
    listing.lines().map(str::trim).filter(|name| !name.is_empty()).collect()
}

fn tenth(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn object<'a>(fields: &'a mut Map<String, Value>, key: &str) -> &'a mut Map<String, Value> {
    fields.entry(key).or_insert_with(|| Value::Object(Map::new())).as_object_mut().expect("only objects are put here")
}

fn memory(fields: &mut Map<String, Value>, total: u64, available: u64, cached: Option<u64>, buffers: Option<u64>) {
    let mut memory = json!({ "total": total, "used": total.saturating_sub(available), "available": available });
    if let Some(cached) = cached {
        memory["cached"] = json!(cached);
    }
    if let Some(buffers) = buffers {
        memory["buffers"] = json!(buffers);
    }
    fields.insert("memory".into(), memory);
}

fn processes(fields: &mut Map<String, Value>, total: Option<u64>, running: Option<u64>) {
    let mut processes = Map::new();
    if let Some(total) = total {
        processes.insert("total".into(), json!(total));
    }
    if let Some(running) = running {
        processes.insert("running".into(), json!(running));
    }
    if !processes.is_empty() {
        fields.insert("processes".into(), Value::Object(processes));
    }
}

fn disks(fields: &mut Map<String, Value>, disks: &[Disk]) {
    if !disks.is_empty() {
        fields.insert("disks".into(), disks.iter().map(|disk| json!({ "mount": disk.mount, "total": disk.total, "used": disk.used })).collect());
    }
}

/// Mount points of real file systems in /proc/mounts, the first one of each device: block
/// devices and ZFS datasets, without squashfs (snap packages, always full).
fn real_mounts(mounts: &str) -> Vec<String> {
    let mut devices = HashSet::new();
    mounts
        .lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            let (device, mount, kind) = (words.next()?, words.next()?, words.next()?);
            let real = (device.starts_with("/dev/") && kind != "squashfs") || kind == "zfs";
            (real && devices.insert(device)).then(|| unescape_mount(mount))
        })
        .collect()
}

/// /proc/mounts writes a space, tab, newline or backslash in a path as an octal escape.
fn unescape_mount(mount: &str) -> String {
    let bytes = mount.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let code = bytes.get(index + 1..index + 4).and_then(|digits| u8::from_str_radix(std::str::from_utf8(digits).ok()?, 8).ok());
        match code {
            Some(code) if bytes[index] == b'\\' => {
                out.push(code);
                index += 4;
            }
            _ => {
                out.push(bytes[index]);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `df -kP`: each file system's device and size.
fn parse_df(df: &str) -> Vec<(String, Disk)> {
    df.lines()
        .skip(1)
        .filter_map(|line| {
            let words: Vec<&str> = line.split_whitespace().collect();
            let total: u64 = words.get(1)?.parse().ok()?;
            let used: u64 = words.get(2)?.parse().ok()?;
            (words.len() >= 6).then(|| (words[0].to_owned(), Disk { mount: words[5..].join(" "), total: total * 1024, used: used * 1024 }))
        })
        .collect()
}

/// Bytes received and sent per interface in /proc/net/dev, without loopback and the interfaces
/// listed in /sys/devices/virtual/net (bridges, veths, tunnels).
fn net_dev(dev: &str, virtual_net: &str) -> Vec<(String, u64, u64)> {
    let all: Vec<(String, u64, u64)> = dev
        .lines()
        .filter_map(|line| {
            let (name, counters) = line.split_once(':')?;
            let counters: Vec<u64> = numbers(counters);
            let name = name.trim();
            (name != "lo" && counters.len() >= 9).then(|| (name.to_owned(), counters[0], counters[8]))
        })
        .collect();
    let virtual_net = names(virtual_net);
    let physical: Vec<_> = all.iter().filter(|(name, ..)| !virtual_net.contains(name.as_str())).cloned().collect();
    // A container sees only virtual interfaces: they carry its traffic then.
    if physical.is_empty() { all } else { physical }
}

/// Bytes read and written so far by the disks in /sys/block that are not virtual (loop, ram,
/// device-mapper and md devices sit on top of real ones and would count their traffic twice).
fn disk_io(diskstats: &str, block: Option<&str>, virtual_block: &str) -> Option<(u64, u64)> {
    let block = names(block?);
    let virtual_block = names(virtual_block);
    let mut total = None;
    for line in diskstats.lines() {
        let words: Vec<&str> = line.split_whitespace().collect();
        if words.len() < 10 || !block.contains(words[2]) || virtual_block.contains(words[2]) {
            continue;
        }
        let sectors = |index: usize| words[index].parse::<u64>().unwrap_or(0) * 512;
        let (read, written) = total.unwrap_or((0, 0));
        total = Some((read + sectors(5), written + sectors(9)));
    }
    total
}

/// `name<TAB>millidegrees` lines.
fn temperatures(fields: &mut Map<String, Value>, sensors: &str) {
    let found: Vec<Value> = sensors
        .lines()
        .filter_map(|line| {
            let (name, value) = line.rsplit_once('\t')?;
            let milli: f64 = value.trim().parse().ok()?;
            Some(json!({ "name": name.trim(), "celsius": tenth(milli / 1000.0) }))
        })
        .collect();
    if !found.is_empty() {
        fields.insert("temperatures".into(), Value::Array(found));
    }
}

fn linux(files: &Files, disk_usage: Vec<Disk>) -> Sample {
    let mut fields = Map::new();
    let os = text(files, "/etc/os-release").lines().find_map(|line| line.strip_prefix("PRETTY_NAME=")).map(|value| value.trim().trim_matches(['"', '\''])).filter(|value| !value.is_empty());
    fields.insert("os".into(), json!(os.unwrap_or("Linux")));
    for (key, path) in [("hostname", "/proc/sys/kernel/hostname"), ("kernel", "/proc/sys/kernel/osrelease")] {
        if let Some(value) = first_line(text(files, path)) {
            fields.insert(key.into(), json!(value));
        }
    }
    let clock = text(files, "/proc/uptime").split_whitespace().next().and_then(|value| value.parse::<f64>().ok());
    if let Some(uptime) = clock {
        fields.insert("uptime".into(), json!(uptime as u64));
    }
    let loadavg: Vec<&str> = text(files, "/proc/loadavg").split_whitespace().collect();
    if let Some(load) = loadavg.iter().take(3).map(|value| value.parse::<f64>().ok()).collect::<Option<Vec<_>>>().filter(|load| load.len() == 3) {
        fields.insert("load".into(), json!(load));
    }
    // Runnable and existing tasks, counted by the kernel: no listing of /proc to send each time.
    if let Some((running, total)) = loadavg.get(3).and_then(|tasks| tasks.split_once('/')) {
        processes(&mut fields, total.parse().ok(), running.parse().ok());
    }
    let (mut cpu, mut cores) = (None, Vec::new());
    for line in text(files, "/proc/stat").lines() {
        let (name, rest) = line.split_once(' ').unwrap_or((line, ""));
        let ticks: Vec<u64> = numbers(rest);
        match name {
            "cpu" => cpu = CpuTimes::linux(&ticks),
            _ if name.starts_with("cpu") => cores.extend(CpuTimes::linux(&ticks)),
            _ => {}
        }
    }
    if !cores.is_empty() {
        object(&mut fields, "cpu").insert("cores".into(), json!(cores.len()));
    }
    let kb: HashMap<&str, u64> = text(files, "/proc/meminfo")
        .lines()
        .filter_map(|line| {
            let (key, rest) = line.split_once(':')?;
            Some((key.trim(), rest.split_whitespace().next()?.parse::<u64>().ok()? * 1024))
        })
        .collect();
    if let Some(&total) = kb.get("MemTotal") {
        let available = kb.get("MemAvailable").copied().unwrap_or_else(|| ["MemFree", "Buffers", "Cached"].iter().filter_map(|key| kb.get(key)).sum());
        memory(&mut fields, total, available, kb.get("Cached").copied(), kb.get("Buffers").copied());
    }
    if let (Some(&total), Some(&free)) = (kb.get("SwapTotal"), kb.get("SwapFree")) {
        fields.insert("swap".into(), json!({ "total": total, "used": total.saturating_sub(free) }));
    }
    disks(&mut fields, &disk_usage);
    temperatures(&mut fields, text(files, "sensors"));
    let counters = Counters {
        clock,
        cpu,
        cores,
        net: net_dev(text(files, "/proc/net/dev"), text(files, "/sys/devices/virtual/net")),
        disk: disk_io(text(files, "/proc/diskstats"), files.get("/sys/block").map(String::as_str), text(files, "/sys/devices/virtual/block")),
    };
    Sample { fields, counters }
}

/// A Linux sample printed by the shell: disk usage comes from `df`, for the mounts /proc/mounts
/// calls real.
fn linux_shell(files: &Files) -> Sample {
    let mounts = real_mounts(text(files, "/proc/mounts"));
    let usage = parse_df(text(files, "df")).into_iter().map(|(_, disk)| disk).filter(|disk| mounts.contains(&disk.mount)).collect();
    linux(files, usage)
}

/// Pseudo-interfaces of the BSD and Darwin network stacks: loopback, tunnels, bridges, Apple's
/// peer-to-peer links, packet filter logs.
const BSD_PSEUDO: [&str; 14] = ["lo", "gif", "stf", "utun", "bridge", "awdl", "llw", "anpi", "ap", "pflog", "pfsync", "enc", "tun", "tap"];

fn bsd_pseudo(name: &str) -> bool {
    BSD_PSEUDO.iter().any(|prefix| name.strip_prefix(prefix).is_some_and(|unit| !unit.is_empty() && unit.bytes().all(|byte| byte.is_ascii_digit())))
}

/// `netstat -ibn`: bytes per interface from its link-level row, found by the Ibytes and Obytes
/// columns counted from the right (the Address column is empty for some).
fn netstat(text: &str) -> Vec<(String, u64, u64)> {
    let mut lines = text.lines();
    let Some(header) = lines.find(|line| line.contains("Ibytes")) else { return Vec::new() };
    let header: Vec<&str> = header.split_whitespace().collect();
    let from_end = |column: &str| header.iter().position(|name| *name == column).map(|index| header.len() - 1 - index);
    let (Some(rx), Some(tx)) = (from_end("Ibytes"), from_end("Obytes")) else { return Vec::new() };
    let mut seen = HashSet::new();
    lines
        .filter_map(|line| {
            let words: Vec<&str> = line.split_whitespace().collect();
            let name = words.first()?.trim_end_matches('*');
            if !words.get(2)?.starts_with("<Link#") || bsd_pseudo(name) || !seen.insert(name.to_owned()) {
                return None;
            }
            let back = |from_end: usize| words.len().checked_sub(from_end + 1).and_then(|index| words[index].parse::<u64>().ok());
            Some((name.to_owned(), back(rx)?, back(tx)?))
        })
        .collect()
}

/// `vm_stat`: the page size and each count.
fn vm_stat(text: &str) -> Option<(u64, HashMap<&str, u64>)> {
    let page = text.split("page size of ").nth(1)?.split_whitespace().next()?.parse().ok()?;
    let pages = text
        .lines()
        .filter_map(|line| {
            let (key, value) = line.split_once(':')?;
            Some((key.trim(), value.trim().trim_end_matches('.').parse().ok()?))
        })
        .collect();
    Some((page, pages))
}

/// A size in `vm.swapusage`, like `total = 2048.00M`.
fn swap_size(usage: &str, key: &str) -> Option<u64> {
    let value = usage.split(&format!("{key} = ")).nth(1)?.split_whitespace().next()?;
    let (number, unit) = value.split_at(value.len().checked_sub(1)?);
    let scale = match unit {
        "K" => 1u64 << 10,
        "M" => 1 << 20,
        "G" => 1 << 30,
        "T" => 1 << 40,
        _ => return value.parse().ok(),
    };
    Some((number.parse::<f64>().ok()? * scale as f64) as u64)
}

/// `swapinfo -k`: total and used bytes over every swap device.
fn swapinfo(text: &str) -> Option<(u64, u64)> {
    let mut lines = text.lines().filter(|line| !line.trim().is_empty());
    lines.next().filter(|header| header.starts_with("Device"))?;
    Some(lines.filter(|line| !line.starts_with("Total")).map(numbers::<u64>).filter(|row| row.len() >= 2).fold((0, 0), |(total, used), row| (total + row[0] * 1024, used + row[1] * 1024)))
}

fn bsd(files: &Files) -> Sample {
    let mut fields = Map::new();
    let pairs = |key: &str| -> HashMap<&str, &str> { text(files, key).lines().filter_map(|line| line.split_once(':')).map(|(name, value)| (name.trim(), value.trim())).collect() };
    let sysctl = pairs("sysctl");
    let number = |key: &str| sysctl.get(key).and_then(|value| value.parse::<u64>().ok());
    let uname = first_line(text(files, "uname")).unwrap_or("");
    let product = pairs("sw_vers");
    let os = match (product.get("ProductName"), product.get("ProductVersion")) {
        (Some(name), Some(version)) => format!("{name} {version}"),
        _ => uname.to_owned(),
    };
    if !os.is_empty() {
        fields.insert("os".into(), json!(os));
    }
    if let Some(hostname) = first_line(text(files, "hostname")) {
        fields.insert("hostname".into(), json!(hostname));
    }
    if let Some((_, release)) = uname.split_once(' ') {
        fields.insert("kernel".into(), json!(release.trim()));
    }
    let booted = sysctl.get("kern.boottime").and_then(|value| value.split("sec = ").nth(1)?.split(|c: char| !c.is_ascii_digit()).next()?.parse::<u64>().ok());
    let now = first_line(text(files, "date")).and_then(|value| value.parse::<u64>().ok());
    if let (Some(booted), Some(now)) = (booted, now) {
        fields.insert("uptime".into(), json!(now.saturating_sub(booted)));
    }
    if let Some(load) = sysctl.get("vm.loadavg").map(|value| numbers::<f64>(value.trim_matches(['{', '}']))).filter(|load| load.len() >= 3) {
        fields.insert("load".into(), json!(load[..3]));
    }
    if let Some(cores) = number("hw.ncpu") {
        object(&mut fields, "cpu").insert("cores".into(), json!(cores));
    }
    if let (Some(total), Some((page, pages))) = (number("hw.memsize"), vm_stat(text(files, "vm_stat"))) {
        let bytes = |key: &str| pages.get(key).map(|count| count * page);
        let available = bytes("Pages free").unwrap_or(0) + bytes("Pages inactive").unwrap_or(0);
        memory(&mut fields, total, available, bytes("File-backed pages"), None);
    } else if let (Some(page), Some(count)) = (number("hw.pagesize"), number("vm.stats.vm.v_page_count")) {
        let bytes = |key: &str| number(&format!("vm.stats.vm.{key}")).unwrap_or(0) * page;
        memory(&mut fields, count * page, bytes("v_free_count") + bytes("v_inactive_count") + bytes("v_cache_count"), None, None);
    }
    let swap = match sysctl.get("vm.swapusage") {
        Some(usage) => swap_size(usage, "total").zip(swap_size(usage, "used")),
        None => swapinfo(text(files, "swapinfo")),
    };
    if let Some((total, used)) = swap {
        fields.insert("swap".into(), json!({ "total": total, "used": used }));
    }
    let ticks = |key: &str| sysctl.get(key).map(|value| numbers::<u64>(value));
    let cpu = ticks("kern.cp_time").and_then(|ticks| CpuTimes::bsd(&ticks));
    let cores = ticks("kern.cp_times").map(|ticks| ticks.as_chunks::<5>().0.iter().filter_map(|core| CpuTimes::bsd(core)).collect()).unwrap_or_default();
    // Darwin has no tick counters: iostat reports the share of its last second instead.
    if let [user, system, idle, ..] = numbers::<f64>(text(files, "iostat"))[..] {
        object(&mut fields, "cpu").extend([("usage".to_owned(), json!(tenth(100.0 - idle))), ("user".to_owned(), json!(user)), ("system".to_owned(), json!(system))]);
    }
    let mut devices = HashSet::new();
    let usage: Vec<Disk> = parse_df(text(files, "df"))
        .into_iter()
        .filter(|(device, disk)| {
            // Darwin's system volumes share the root's container; only the data volume says anything.
            let system_volume = disk.mount.starts_with("/System/Volumes/") && disk.mount != "/System/Volumes/Data";
            device.starts_with("/dev/") && !system_volume && devices.insert(device.clone())
        })
        .map(|(_, disk)| disk)
        .collect();
    disks(&mut fields, &usage);
    let states: Vec<&str> = text(files, "ps").lines().map(str::trim).filter(|state| !state.is_empty()).collect();
    if !states.is_empty() {
        processes(&mut fields, Some(states.len() as u64), Some(states.iter().filter(|state| state.starts_with('R')).count() as u64));
    }
    Sample { fields, counters: Counters { clock: None, cpu, cores, net: netstat(text(files, "netstat")), disk: None } }
}

/// Each share of CPU time between two readings, in percent.
fn cpu_share(before: CpuTimes, after: CpuTimes) -> Option<Map<String, Value>> {
    let span = after.total.checked_sub(before.total).filter(|span| *span > 0)? as f64;
    let share = |from: u64, to: u64| json!(tenth(to.saturating_sub(from) as f64 * 100.0 / span));
    let idle = after.idle.saturating_sub(before.idle) + after.iowait.unwrap_or(0).saturating_sub(before.iowait.unwrap_or(0));
    let mut shares = Map::new();
    shares.insert("usage".into(), json!(tenth((span - idle as f64).max(0.0) * 100.0 / span)));
    shares.insert("user".into(), share(before.user, after.user));
    shares.insert("system".into(), share(before.system, after.system));
    if let Some((from, to)) = before.iowait.zip(after.iowait) {
        shares.insert("iowait".into(), share(from, to));
    }
    if let Some((from, to)) = before.steal.zip(after.steal) {
        shares.insert("steal".into(), share(from, to));
    }
    Some(shares)
}

/// Adds what changed since `before` to `fields`: CPU shares, and network and disk bytes per
/// second over the server's clock, or `local` seconds without one. A counter that went back
/// (an interface re-created) gives no rate.
fn rates(before: &Counters, after: &Counters, local: f64, fields: &mut Map<String, Value>) {
    if let Some(shares) = before.cpu.zip(after.cpu).and_then(|(from, to)| cpu_share(from, to)) {
        object(fields, "cpu").extend(shares);
    }
    if !after.cores.is_empty() && before.cores.len() == after.cores.len() {
        let per_core: Option<Vec<Value>> = before.cores.iter().zip(&after.cores).map(|(from, to)| cpu_share(*from, *to).map(|shares| shares["usage"].clone())).collect();
        if let Some(per_core) = per_core {
            object(fields, "cpu").insert("perCore".into(), json!(per_core));
        }
    }
    let seconds = match (before.clock, after.clock) {
        (Some(from), Some(to)) => to - from,
        _ => local,
    };
    if seconds <= 0.0 {
        return;
    }
    let rate = |from: u64, to: u64| to.checked_sub(from).map(|bytes| (bytes as f64 / seconds).round() as u64);
    let (mut rx, mut tx, mut interfaces) = (0, 0, Vec::new());
    for (name, received, sent) in &after.net {
        let Some((_, received_before, sent_before)) = before.net.iter().find(|(known, ..)| known == name) else { continue };
        let (Some(received), Some(sent)) = (rate(*received_before, *received), rate(*sent_before, *sent)) else { continue };
        rx += received;
        tx += sent;
        interfaces.push(json!({ "name": name, "rx": received, "tx": sent }));
    }
    if !interfaces.is_empty() {
        fields.insert("network".into(), json!({ "rx": rx, "tx": tx, "interfaces": interfaces }));
    }
    if let Some(((read_before, written_before), (read, written))) = before.disk.zip(after.disk)
        && let (Some(read), Some(write)) = (rate(read_before, read), rate(written_before, written))
    {
        fields.insert("diskIo".into(), json!({ "read": read, "write": write }));
    }
}

const PROC_FILES: [&str; 7] = ["/proc/stat", "/proc/meminfo", "/proc/loadavg", "/proc/uptime", "/proc/net/dev", "/proc/diskstats", "/proc/mounts"];
const ONCE_FILES: [&str; 3] = ["/proc/sys/kernel/hostname", "/proc/sys/kernel/osrelease", "/etc/os-release"];
const LISTINGS: [&str; 3] = ["/sys/block", "/sys/devices/virtual/block", "/sys/devices/virtual/net"];
const HWMON: &str = "/sys/class/hwmon";

/// Reads files at once; the ones that cannot be read are left out.
async fn read_files(sftp: &SftpSession, paths: impl IntoIterator<Item = String>) -> Files {
    let reads = paths.into_iter().map(|path| async move {
        let read = sftp.read(path.as_str()).await;
        (path, read)
    });
    join_all(reads).await.into_iter().filter_map(|(path, read)| Some((path, String::from_utf8_lossy(&read.ok()?).into_owned()))).collect()
}

async fn listing(sftp: &SftpSession, path: &str) -> Option<Vec<String>> {
    Some(sftp.read_dir(path).await.ok()?.map(|entry| entry.file_name()).collect())
}

/// /proc and /sys over SFTP: no command runs on the server.
struct Procfs {
    sftp: SftpSession,
    /// Files that do not change while connected.
    once: Files,
    /// Each temperature sensor's name and file.
    sensors: Vec<(String, String)>,
}

impl Procfs {
    /// Starts SFTP on `channel` and takes a first sample by `deadline`. The channel is closed
    /// when that fails.
    async fn start(mut channel: russh::Channel<Msg>, deadline: Deadline) -> Result<(Self, Sample), String> {
        let accepted = within(deadline, async {
            channel.request_subsystem(true, "sftp").await.map_err(|error| error.to_string())?;
            loop {
                match channel.wait().await {
                    Some(ChannelMsg::Success) => return Ok(()),
                    Some(ChannelMsg::Failure) | None => return Err("the server has no SFTP".to_owned()),
                    Some(_) => {}
                }
            }
        })
        .await;
        if let Err(error) = accepted {
            let _ = channel.close().await;
            return Err(error);
        }
        // The stream closes the channel when it is dropped, a timeout here included.
        let sftp = within(deadline, async { SftpSession::new(channel.into_stream()).await.map_err(|error| error.to_string()) }).await?;
        let found = within(deadline, async { Ok((read_files(&sftp, ONCE_FILES.map(String::from)).await, Self::sensors(&sftp).await)) }).await;
        let procfs = match found {
            Ok((once, sensors)) => Self { sftp, once, sensors },
            Err(error) => {
                let _ = sftp.close().await;
                return Err(error);
            }
        };
        match within(deadline, procfs.sample()).await {
            Ok(sample) => Ok((procfs, sample)),
            Err(error) => {
                procfs.stop().await;
                Err(error)
            }
        }
    }

    async fn stop(&self) {
        let _ = self.sftp.close().await;
    }

    /// The hwmon temperature inputs, named by chip and label (thermal zones appear there too).
    async fn sensors(sftp: &SftpSession) -> Vec<(String, String)> {
        let chips = listing(sftp, HWMON).await.unwrap_or_default();
        let found = join_all(chips.iter().map(|chip| async move {
            let chip = format!("{HWMON}/{chip}");
            let inputs: Vec<String> = listing(sftp, &chip).await.unwrap_or_default().into_iter().filter(|name| name.starts_with("temp") && name.ends_with("_input")).collect();
            let stem = |input: &str| input.trim_end_matches("_input").to_owned();
            let files = read_files(sftp, std::iter::once(format!("{chip}/name")).chain(inputs.iter().map(|input| format!("{chip}/{}_label", stem(input))))).await;
            let chip_name = text(&files, &format!("{chip}/name")).trim().to_owned();
            inputs
                .iter()
                .map(|input| {
                    let label = first_line(text(&files, &format!("{chip}/{}_label", stem(input)))).map_or_else(|| stem(input), str::to_owned);
                    (format!("{chip_name} {label}").trim().to_owned(), format!("{chip}/{input}"))
                })
                .collect::<Vec<_>>()
        }))
        .await;
        found.into_iter().flatten().collect()
    }

    async fn sample(&self) -> Result<Sample, String> {
        let paths = PROC_FILES.iter().map(|path| path.to_string()).chain(self.sensors.iter().map(|(_, path)| path.clone()));
        let (mut files, listings) = tokio::join!(read_files(&self.sftp, paths), join_all(LISTINGS.map(|path| listing(&self.sftp, path))));
        if !files.contains_key("/proc/stat") {
            return Err("/proc/stat cannot be read".into());
        }
        let sensors: String = self.sensors.iter().filter_map(|(name, path)| Some(format!("{name}\t{}\n", files.get(path)?.trim()))).collect();
        files.insert("sensors".into(), sensors);
        for (path, names) in LISTINGS.iter().zip(listings) {
            if let Some(names) = names {
                files.insert(path.to_string(), names.join("\n"));
            }
        }
        files.extend(self.once.iter().map(|(path, contents)| (path.clone(), contents.clone())));
        let mounts = real_mounts(text(&files, "/proc/mounts"));
        let usage = join_all(mounts.iter().map(|mount| self.sftp.fs_info(mount.as_str()))).await;
        let usage = mounts
            .into_iter()
            .zip(usage)
            .filter_map(|(mount, usage)| {
                let usage = usage.ok()??;
                Some(Disk { mount, total: usage.blocks * usage.fragment_size, used: usage.blocks.saturating_sub(usage.blocks_free) * usage.fragment_size })
            })
            .collect();
        Ok(linux(&files, usage))
    }
}

/// Prints a block of sections, sleeps, and again, until the channel closes. Every section starts
/// on a new line, so output without a final newline cannot run into the next marker. Its lines
/// are joined into one, so each ends where sh allows a space: after `;`, `do`, `in` or a case
/// label. Only FreeBSD's family and Darwin print `sysctl` as `name: value`; OpenBSD and NetBSD
/// are reported unsupported.
const SCRIPT: &str = r#"s=$(uname -s);
case $s in
Linux)
while :; do
printf '@@begin linux\n';
for f in /proc/stat /proc/meminfo /proc/loadavg /proc/uptime /proc/net/dev /proc/diskstats /proc/mounts /proc/sys/kernel/hostname /proc/sys/kernel/osrelease /etc/os-release; do printf '\n@@file %s\n' "$f"; cat "$f" 2>/dev/null; done;
for d in /sys/block /sys/devices/virtual/block /sys/devices/virtual/net; do printf '\n@@file %s\n' "$d"; ls "$d" 2>/dev/null; done;
printf '\n@@file sensors\n';
for f in /sys/class/hwmon/hwmon*/temp*_input; do
[ -r "$f" ] || continue;
t=${f##*/}; t=${t%_input};
l=$(cat "${f%_input}_label" 2>/dev/null) || l=$t;
printf '%s %s\t%s\n' "$(cat "${f%/*}/name" 2>/dev/null)" "$l" "$(cat "$f" 2>/dev/null)";
done;
printf '\n@@file df\n'; df -kPl 2>/dev/null || df -kP 2>/dev/null;
printf '\n@@end\n';
sleep INTERVAL;
done;;
Darwin|FreeBSD|DragonFly)
while :; do
printf '@@begin bsd\n';
printf '\n@@file uname\n'; uname -sr;
printf '\n@@file hostname\n'; hostname;
printf '\n@@file date\n'; date +%s;
printf '\n@@file sysctl\n';
for k in kern.boottime vm.loadavg hw.ncpu hw.memsize hw.pagesize vm.swapusage kern.cp_time kern.cp_times vm.stats.vm.v_page_count vm.stats.vm.v_free_count vm.stats.vm.v_inactive_count vm.stats.vm.v_cache_count; do sysctl "$k" 2>/dev/null; done;
printf '\n@@file sw_vers\n'; sw_vers 2>/dev/null;
printf '\n@@file vm_stat\n'; vm_stat 2>/dev/null;
printf '\n@@file swapinfo\n'; swapinfo -k 2>/dev/null;
printf '\n@@file netstat\n'; netstat -ibn 2>/dev/null;
printf '\n@@file df\n'; df -kPl 2>/dev/null || df -kP 2>/dev/null;
printf '\n@@file ps\n'; ps -A -o state= 2>/dev/null;
printf '\n@@file iostat\n'; [ "$s" = Darwin ] && iostat -C -n 0 -c 2 -w 1 2>/dev/null | tail -1;
printf '\n@@end\n';
sleep INTERVAL;
done;;
*) echo "@@unsupported $s";;
esac"#;

/// The script as one exec command, on one line (csh refuses a newline inside quotes): a server
/// that is not a shell, like a ForceCommand menu or a device's CLI, refuses it whole instead of
/// reading it as typed input.
fn command(interval: Duration) -> String {
    let script = SCRIPT.lines().map(str::trim).collect::<Vec<_>>().join(" ").replace("INTERVAL", &interval.as_secs().to_string());
    format!("sh -c '{}'", script.replace('\'', r"'\''"))
}

/// The sections of a block's text.
fn sections(block: &str) -> Files {
    let mut files = Files::new();
    let mut current = None;
    for line in block.lines() {
        if let Some(name) = line.strip_prefix("@@file ") {
            current = Some(name.to_owned());
            files.insert(name.to_owned(), String::new());
        } else if let Some(contents) = current.as_ref().and_then(|name| files.get_mut(name)) {
            contents.push_str(line);
            contents.push('\n');
        }
    }
    files
}

/// Takes the next whole block out of what the shell printed: its kind and its sections. What
/// comes before a block (a banner, a startup file's output) is dropped.
fn take_block(output: &mut Vec<u8>) -> Option<(String, Files)> {
    const END: &[u8] = b"\n@@end\n";
    loop {
        let end = output.windows(END.len()).position(|window| window == END)?;
        let printed = String::from_utf8_lossy(&output[..end]).into_owned();
        output.drain(..end + END.len());
        if let Some(start) = printed.rfind("@@begin ") {
            let (kind, body) = printed[start + "@@begin ".len()..].split_once('\n').unwrap_or((&printed[start + "@@begin ".len()..], ""));
            return Some((kind.trim().to_owned(), sections(body)));
        }
    }
}

/// One exec channel running the script, which keeps printing samples.
struct Shell {
    channel: russh::Channel<Msg>,
    output: Vec<u8>,
    errors: Vec<u8>,
}

impl Shell {
    /// Runs the script on `channel` and takes its first sample by `deadline`. The script is
    /// stopped and the channel closed when that fails.
    async fn start(channel: russh::Channel<Msg>, interval: Duration, deadline: Deadline) -> Result<(Self, Sample), String> {
        let mut shell = Self { channel, output: Vec::new(), errors: Vec::new() };
        let first = within(deadline, async {
            shell.channel.exec(true, command(interval)).await.map_err(|error| error.to_string())?;
            shell.sample().await
        })
        .await;
        match first {
            Ok(sample) => Ok((shell, sample)),
            Err(error) => {
                shell.stop().await;
                Err(error)
            }
        }
    }

    async fn stop(&self) {
        let _ = self.channel.signal(russh::Sig::TERM).await;
        let _ = self.channel.eof().await;
        let _ = self.channel.close().await;
    }

    async fn sample(&mut self) -> Result<Sample, String> {
        loop {
            if let Some((kind, files)) = take_block(&mut self.output) {
                self.errors.clear();
                return Ok(if kind == "bsd" { bsd(&files) } else { linux_shell(&files) });
            }
            match self.channel.wait().await {
                Some(ChannelMsg::Data { data }) => self.output.extend_from_slice(&data),
                Some(ChannelMsg::ExtendedData { data, .. }) => self.errors.extend_from_slice(&data),
                Some(ChannelMsg::Failure) => return Err("the server refused to run a command".into()),
                Some(ChannelMsg::Eof | ChannelMsg::Close) | None => return Err(shell_ended(&self.output, &self.errors)),
                Some(_) => {}
            }
        }
    }
}

/// Why the shell stopped before a sample, from what it printed.
fn shell_ended(output: &[u8], errors: &[u8]) -> String {
    let printed = String::from_utf8_lossy(output);
    if let Some(system) = printed.lines().find_map(|line| line.strip_prefix("@@unsupported ")) {
        return format!("{} is not supported", system.trim());
    }
    first_line(&String::from_utf8_lossy(errors)).map_or_else(|| "the command ended".to_owned(), str::to_owned)
}

enum Source {
    Files(Procfs),
    Shell(Shell),
}

impl Source {
    /// The next sample: over SFTP read after the interval, from the shell printed after its own
    /// sleep, either way within `ANSWER_WITHIN` once it is due.
    async fn next(&mut self, interval: Duration) -> Result<Sample, String> {
        match self {
            Source::Files(procfs) => {
                tokio::time::sleep(interval).await;
                within(Deadline::after(ANSWER_WITHIN), procfs.sample()).await
            }
            Source::Shell(shell) => within(Deadline::after(interval + ANSWER_WITHIN), shell.sample()).await,
        }
    }

    async fn stop(&self) {
        match self {
            Source::Files(procfs) => procfs.stop().await,
            Source::Shell(shell) => shell.stop().await,
        }
    }
}

/// How long the server has to answer: for a whole start once its channel is open, SFTP and then
/// the shell, so a new session hears within it whether stats are coming; and for each sample
/// once it is due. A sample is about a dozen round trips, a few seconds on the slowest links.
const ANSWER_WITHIN: Duration = Duration::from_secs(10);

/// The longest wait between restarts while a server that gave samples gives none: the longest
/// interval there is.
const RETRY_AT_MOST: Duration = Duration::from_secs(60);

/// When an answer is due, and the time it was given, which a late answer is reported with.
#[derive(Clone, Copy, Debug)]
struct Deadline {
    at: Instant,
    limit: Duration,
}

impl Deadline {
    fn after(limit: Duration) -> Self {
        Self { at: Instant::now() + limit, limit }
    }

    fn missed(self) -> String {
        format!("no answer within {} s", self.limit.as_secs())
    }

    /// Due later by `wait`, time the server was not being asked.
    fn pushed(self, wait: Duration) -> Self {
        Self { at: self.at + wait, ..self }
    }
}

async fn within<T>(deadline: Deadline, attempt: impl Future<Output = Result<T, String>>) -> Result<T, String> {
    tokio::time::timeout_at(deadline.at, attempt).await.unwrap_or_else(|_| Err(deadline.missed()))
}

/// Waits for `opening` to finish; once it has taken `ANSWER_WITHIN`, calls `held` and keeps
/// waiting.
async fn held_up<T>(opening: impl Future<Output = T>, held: &mut (dyn FnMut() + Send)) -> T {
    tokio::pin!(opening);
    tokio::select! {
        opened = &mut opening => opened,
        _ = tokio::time::sleep(ANSWER_WITHIN) => {
            held();
            (&mut opening).await
        }
    }
}

/// A new session channel. The open is not cut short: dropping it half-way would leave the
/// server a channel nobody closes, and a link that stalls holds it, not the server. `held` is
/// told when it takes `ANSWER_WITHIN`.
async fn open_channel<H: Handler>(handle: &Handle<H>, held: &mut (dyn FnMut() + Send)) -> Result<russh::Channel<Msg>, String> {
    held_up(handle.channel_open_session(), held).await.map_err(|error| error.to_string())
}

/// SFTP when the server has a readable /proc, else the shell. The deadline does not run while a
/// channel is opening; `held` is told of an open that takes `ANSWER_WITHIN`.
async fn start<H: Handler>(handle: &Handle<H>, interval: Duration, held: &mut (dyn FnMut() + Send)) -> Result<(Source, Sample), String> {
    let channel = open_channel(handle, held).await?;
    let deadline = Deadline::after(ANSWER_WITHIN);
    let sftp = match Procfs::start(channel, deadline).await {
        Ok((procfs, sample)) => return Ok((Source::Files(procfs), sample)),
        Err(error) => error,
    };
    if Instant::now() >= deadline.at {
        return Err(format!("SFTP: {sftp}; shell: {}", deadline.missed()));
    }
    let opening = Instant::now();
    let channel = open_channel(handle, held).await.map_err(|shell| format!("SFTP: {sftp}; shell: {shell}"))?;
    match Shell::start(channel, interval, deadline.pushed(opening.elapsed())).await {
        Ok((shell, sample)) => Ok((Source::Shell(shell), sample)),
        Err(shell) => Err(format!("SFTP: {sftp}; shell: {shell}")),
    }
}

fn restarting(failed: &Option<String>, reason: &str) -> String {
    match failed {
        Some(failed) => format!("{failed}; restarting: {reason}"),
        None => reason.to_owned(),
    }
}

/// Sends samples until aborted. A source that fails is closed and the collector starts again.
/// A server that never gave a sample and fails to start gets one `stats.unavailable` and no
/// more tries. Once it has given samples, a restart that fails, or waits `ANSWER_WITHIN` for a
/// channel to open, sends `stats.unavailable` once, and restarts go on, further and further
/// apart, until samples come again. When the connection itself closed, it just stops: the
/// session reconnects and starts a collector of its own, and until then the last sample stands.
async fn collect<H: Handler>(handle: &Handle<H>, interval: Duration, sink: &dyn Sink) {
    let (mut produced, mut told, mut wait) = (false, false, interval);
    let mut failed: Option<String> = None;
    loop {
        let started = {
            let mut held = || {
                if produced && !told {
                    sink.notice("stats.unavailable", &restarting(&failed, &Deadline::after(ANSWER_WITHIN).missed()));
                    told = true;
                }
            };
            start(handle, interval, &mut held).await
        };
        let (mut source, mut sample) = match started {
            Ok(started) => started,
            // Checked after the attempt: a link that just dropped can fail it before the
            // connection counts as closed.
            Err(_) if handle.is_closed() => return,
            Err(reason) => {
                if !told {
                    sink.notice("stats.unavailable", &restarting(&failed, &reason));
                    told = true;
                }
                if !produced {
                    return;
                }
                tokio::time::sleep(wait).await;
                wait = (wait * 2).min(RETRY_AT_MOST);
                continue;
            }
        };
        (produced, told, wait) = (true, false, interval);
        let name = if matches!(source, Source::Files(_)) { "sftp" } else { "exec" };
        let mut before: Option<(Counters, Instant)> = None;
        let error = loop {
            let now = Instant::now();
            if let Some((counters, at)) = &before {
                rates(counters, &sample.counters, now.duration_since(*at).as_secs_f64(), &mut sample.fields);
            }
            sample.fields.insert("source".into(), json!(name));
            sink.notice("stats", &Value::Object(sample.fields).to_string());
            before = Some((sample.counters, now));
            match source.next(interval).await {
                Ok(next) => sample = next,
                Err(error) => break error,
            }
        };
        if handle.is_closed() {
            return;
        }
        source.stop().await;
        failed = Some(error);
    }
}

/// Samples the server on `handle`'s connection every `interval` until aborted.
pub(crate) fn spawn<H: Handler + 'static>(handle: Arc<Handle<H>>, interval: Duration, sink: Arc<dyn Sink>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move { collect(&handle, interval, &*sink).await })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the script prints for one sample.
    fn printed(kind: &str, sections: &[(&str, &str)]) -> String {
        let mut out = format!("@@begin {kind}\n");
        for (name, contents) in sections {
            out.push_str(&format!("\n@@file {name}\n{contents}"));
        }
        out.push_str("\n@@end\n");
        out
    }

    const STAT: &str = "cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 50 0 50 400 0 0 0 0 0 0\ncpu1 50 0 50 400 0 0 0 0 0 0\nintr 12345 0 0\nctxt 6789\nbtime 1700000000\nprocesses 4242\nprocs_running 3\nprocs_blocked 0\n";
    const MEMINFO: &str = "MemTotal:        8000000 kB\nMemFree:         1000000 kB\nMemAvailable:    5000000 kB\nBuffers:          200000 kB\nCached:          3000000 kB\nSwapCached:            0 kB\nSwapTotal:       2000000 kB\nSwapFree:        1500000 kB\n";
    const NET_DEV: &str = "Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n    lo: 900000 10 0 0 0 0 0 0 900000 10 0 0 0 0 0 0\n  eth0: 1000 10 0 0 0 0 0 0 2000 10 0 0 0 0 0 0\ndocker0: 777 1 0 0 0 0 0 0 888 1 0 0 0 0 0 0\n";
    const DISKSTATS: &str = "   8       0 sda 10 0 100 5 20 0 200 7 0 12 12\n   8       1 sda1 9 0 90 5 19 0 190 7 0 12 12\n   7       0 loop0 1 0 50 1 0 0 0 0 0 1 1\n";
    const MOUNTS: &str = "sysfs /sys sysfs rw 0 0\n/dev/sda1 / ext4 rw,relatime 0 0\n/dev/sda1 /var/lib/docker ext4 rw 0 0\n/dev/loop0 /snap/core/1 squashfs ro 0 0\ntmpfs /run tmpfs rw 0 0\n/dev/sdb1 /mnt/my\\040data xfs rw 0 0\ntank/home /home zfs rw 0 0\n";
    const DF: &str = "Filesystem     1024-blocks     Used Available Capacity Mounted on\n/dev/sda1         10000000  4000000   6000000      40% /\n/dev/sda1         10000000  4000000   6000000      40% /var/lib/docker\ntmpfs              1000000        0   1000000       0% /run\n/dev/sdb1          2000000   500000   1500000      25% /mnt/my data\ntank/home          3000000  1000000   2000000      34% /home\n/dev/loop0          100000   100000         0     100% /snap/core/1\n";

    #[test]
    fn a_linux_sample_printed_by_the_shell_reads_like_proc() {
        let block = printed("linux", &[
            ("/proc/stat", STAT),
            ("/proc/meminfo", MEMINFO),
            ("/proc/loadavg", "0.52 0.48 0.45 2/523 12345\n"),
            ("/proc/uptime", "12345.67 54321.00\n"),
            ("/proc/net/dev", NET_DEV),
            ("/proc/diskstats", DISKSTATS),
            ("/proc/mounts", MOUNTS),
            ("/proc/sys/kernel/hostname", "web-1\n"),
            ("/proc/sys/kernel/osrelease", "6.1.0-13-amd64\n"),
            ("/etc/os-release", "NAME=\"Debian GNU/Linux\"\nPRETTY_NAME=\"Debian GNU/Linux 12 (bookworm)\"\n"),
            ("/sys/block", "loop0\nsda\n"),
            ("/sys/devices/virtual/block", "loop0\n"),
            ("/sys/devices/virtual/net", "docker0\nlo\n"),
            ("sensors", "coretemp Package id 0\t45000\nacpitz temp1\t27800\n"),
            ("df", DF),
        ]);
        let mut output = format!("Last login: yesterday\n{block}").into_bytes();
        let rest = output.split_off(output.len() - 4);
        assert!(take_block(&mut output).is_none(), "half a block waits for the rest");
        output.extend(rest);
        let (kind, files) = take_block(&mut output).expect("a whole block");
        assert!(output.is_empty());
        assert_eq!(kind, "linux");
        let sample = linux_shell(&files);
        assert_eq!(Value::Object(sample.fields), json!({
            "os": "Debian GNU/Linux 12 (bookworm)",
            "hostname": "web-1",
            "kernel": "6.1.0-13-amd64",
            "uptime": 12345,
            "load": [0.52, 0.48, 0.45],
            "cpu": { "cores": 2 },
            "memory": { "total": 8_192_000_000u64, "used": 3_072_000_000u64, "available": 5_120_000_000u64, "cached": 3_072_000_000u64, "buffers": 204_800_000 },
            "swap": { "total": 2_048_000_000u64, "used": 512_000_000 },
            "disks": [
                { "mount": "/", "total": 10_240_000_000u64, "used": 4_096_000_000u64 },
                { "mount": "/mnt/my data", "total": 2_048_000_000u64, "used": 512_000_000 },
                { "mount": "/home", "total": 3_072_000_000u64, "used": 1_024_000_000u64 },
            ],
            "processes": { "total": 523, "running": 2 },
            "temperatures": [{ "name": "coretemp Package id 0", "celsius": 45.0 }, { "name": "acpitz temp1", "celsius": 27.8 }],
        }));
        let counters = sample.counters;
        assert_eq!(counters.clock, Some(12345.67));
        assert_eq!(counters.net, [("eth0".to_owned(), 1000, 2000)], "loopback and virtual interfaces are not counted");
        assert_eq!(counters.disk, Some((100 * 512, 200 * 512)), "whole physical disks only, not partitions or loop devices");
        assert_eq!(counters.cores.len(), 2);
    }

    #[test]
    fn a_container_with_only_virtual_interfaces_counts_them() {
        assert_eq!(net_dev(NET_DEV, "docker0\neth0\nlo\n"), [("eth0".to_owned(), 1000, 2000), ("docker0".to_owned(), 777, 888)]);
    }

    #[test]
    fn rates_come_from_the_difference_between_samples() {
        let before = Counters {
            clock: Some(100.0),
            cpu: CpuTimes::linux(&[100, 0, 100, 800, 0, 0, 0, 0]),
            cores: vec![CpuTimes::linux(&[50, 0, 50, 400, 0, 0, 0, 0]).unwrap(), CpuTimes::linux(&[50, 0, 50, 400, 0, 0, 0, 0]).unwrap()],
            net: vec![("eth0".into(), 1000, 2000), ("eth1".into(), 9000, 9000)],
            disk: Some((51_200, 102_400)),
        };
        let after = Counters {
            clock: Some(102.0),
            cpu: CpuTimes::linux(&[200, 0, 150, 1000, 50, 0, 0, 0]),
            cores: vec![CpuTimes::linux(&[100, 0, 50, 500, 50, 0, 0, 0]).unwrap(), CpuTimes::linux(&[100, 0, 100, 500, 0, 0, 0, 0]).unwrap()],
            net: vec![("eth0".into(), 5000, 3000), ("eth1".into(), 10, 10)],
            disk: Some((256_000, 307_200)),
        };
        let mut fields = Map::new();
        rates(&before, &after, 99.0, &mut fields);
        assert_eq!(Value::Object(fields), json!({
            "cpu": { "usage": 37.5, "user": 25.0, "system": 12.5, "iowait": 12.5, "steal": 0.0, "perCore": [25.0, 50.0] },
            "network": { "rx": 2000, "tx": 500, "interfaces": [{ "name": "eth0", "rx": 2000, "tx": 500 }] },
            "diskIo": { "read": 102_400, "write": 102_400 },
        }), "over the server's 2 s, not the local 99; eth1's counters went back");

        let local = |before: &Counters, after: &Counters| {
            let mut fields = Map::new();
            rates(&Counters { clock: None, ..before.clone() }, &Counters { clock: None, ..after.clone() }, 4.0, &mut fields);
            fields
        };
        assert_eq!(local(&before, &after)["network"]["rx"], json!(1000), "without a server clock, the local time between samples");
        let fewer = Counters { cores: after.cores[..1].to_vec(), ..after.clone() };
        assert!(local(&before, &fewer)["cpu"].get("perCore").is_none(), "a core that went offline makes per-core shares unknown");
        let mut none = Map::new();
        rates(&before, &before, 4.0, &mut none);
        assert!(none.get("network").is_none() && none.get("cpu").is_none(), "no time and no ticks passed: no rates");
    }

    #[test]
    fn darwin_reports_through_sysctl_vm_stat_netstat_and_df() {
        let files: Files = [
            ("uname", "Darwin 23.1.0\n"),
            ("hostname", "mac.local\n"),
            ("date", "1700003600\n"),
            ("sysctl", "kern.boottime: { sec = 1700000000, usec = 0 } Tue Nov 14 22:13:20 2023\nvm.loadavg: { 1.50 1.25 1.00 }\nhw.ncpu: 8\nhw.memsize: 17179869184\nhw.pagesize: 16384\nvm.swapusage: total = 2048.00M  used = 512.00M  free = 1536.00M  (encrypted)\n"),
            ("sw_vers", "ProductName:\t\tmacOS\nProductVersion:\t\t14.1\nBuildVersion:\t\t23B74\n"),
            ("vm_stat", "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                               100000.\nPages active:                             300000.\nPages inactive:                           200000.\nPages speculative:                         10000.\nPages wired down:                         150000.\nFile-backed pages:                        250000.\n"),
            ("netstat", "Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll\nlo0        16384 <Link#1>                        1000     0     500000     1000     0     500000     0\nlo0        16384 127           127.0.0.1         1000     -     500000     1000     -     500000     -\nen0        1500  <Link#6>    a4:83:e7:00:00:01  20000     0   30000000    10000     0    4000000     0\nen0        1500  192.168.1     192.168.1.20      20000     -   30000000    10000     -    4000000     -\nutun0      1380  <Link#15>                          5     0        500        5     0        500     0\n"),
            ("df", "Filesystem     1024-blocks      Used Available Capacity  Mounted on\n/dev/disk3s1s1   971350180  10000000 500000000     3%    /\ndevfs                  200       200         0   100%    /dev\n/dev/disk3s6     971350180   2000000 500000000     1%    /System/Volumes/VM\n/dev/disk3s5     971350180 400000000 500000000    45%    /System/Volumes/Data\nmap auto_home            0         0         0   100%    /System/Volumes/Data/home\n"),
            ("ps", "Ss\nR+\nS\nR\n"),
            ("iostat", "  10  5 85  1.50 1.25 1.00\n"),
        ]
        .into_iter()
        .map(|(name, contents)| (name.to_owned(), contents.to_owned()))
        .collect();
        let sample = bsd(&files);
        assert_eq!(Value::Object(sample.fields), json!({
            "os": "macOS 14.1",
            "hostname": "mac.local",
            "kernel": "23.1.0",
            "uptime": 3600,
            "load": [1.5, 1.25, 1.0],
            "cpu": { "cores": 8, "usage": 15.0, "user": 10.0, "system": 5.0 },
            "memory": { "total": 17_179_869_184u64, "used": 12_264_669_184u64, "available": 4_915_200_000u64, "cached": 4_096_000_000u64 },
            "swap": { "total": 2_147_483_648u64, "used": 536_870_912 },
            "disks": [
                { "mount": "/", "total": 994_662_584_320u64, "used": 10_240_000_000u64 },
                { "mount": "/System/Volumes/Data", "total": 994_662_584_320u64, "used": 409_600_000_000u64 },
            ],
            "processes": { "total": 4, "running": 2 },
        }));
        assert_eq!(sample.counters.net, [("en0".to_owned(), 30_000_000, 4_000_000)], "the link row of real interfaces only");
    }

    #[test]
    fn freebsd_cpu_ticks_memory_pages_and_swap_devices() {
        let sample = |cp_time: &str| {
            let sysctl = format!("kern.cp_time: {cp_time}\nhw.ncpu: 2\nhw.pagesize: 4096\nvm.stats.vm.v_page_count: 1000000\nvm.stats.vm.v_free_count: 200000\nvm.stats.vm.v_inactive_count: 100000\nvm.stats.vm.v_cache_count: 0\n");
            let files: Files = [("uname", "FreeBSD 14.0-RELEASE\n".to_owned()), ("sysctl", sysctl), ("swapinfo", "Device          1K-blocks     Used    Avail Capacity\n/dev/ada0p3       2097152     1024  2096128     0%\n".to_owned())]
                .into_iter()
                .map(|(name, contents)| (name.to_owned(), contents))
                .collect();
            bsd(&files)
        };
        let first = sample("100 0 50 10 840");
        assert_eq!(first.fields["os"], json!("FreeBSD 14.0-RELEASE"));
        assert_eq!(first.fields["memory"], json!({ "total": 4_096_000_000u64, "used": 2_867_200_000u64, "available": 1_228_800_000 }));
        assert_eq!(first.fields["swap"], json!({ "total": 2_147_483_648u64, "used": 1_048_576 }));
        let mut second = sample("200 0 100 20 1680");
        rates(&first.counters, &second.counters, 3.0, &mut second.fields);
        assert_eq!(second.fields["cpu"], json!({ "cores": 2, "usage": 16.0, "user": 10.0, "system": 6.0 }), "no iowait or steal where the system has none");
    }

    #[test]
    fn an_unsupported_system_or_a_missing_shell_says_why() {
        assert_eq!(shell_ended(b"Last login: yesterday\n@@unsupported CYGWIN_NT-10.0\n", b""), "CYGWIN_NT-10.0 is not supported");
        assert_eq!(shell_ended(b"", b"'sh' is not recognized as an internal or external command,\r\n"), "'sh' is not recognized as an internal or external command,");
        assert_eq!(shell_ended(b"", b""), "the command ended");
    }

    #[test]
    fn a_late_answer_is_reported_with_the_time_it_was_given() {
        let late = crate::ssh::runtime().block_on(within(Deadline { at: Instant::now(), limit: Duration::from_secs(13) }, std::future::pending::<Result<(), String>>()));
        assert_eq!(late, Err("no answer within 13 s".to_owned()));
    }

    /// Laid out as a restart: the SFTP channel opens at once, SFTP spends nearly all its time and
    /// fails, the shell's channel opens at once. That is slow, not a server that does not answer;
    /// only a channel open that waits `ANSWER_WITHIN` is.
    #[tokio::test(start_paused = true)]
    async fn only_a_channel_open_that_waits_counts_as_no_answer() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let held = AtomicUsize::new(0);
        let mut tell = || {
            held.fetch_add(1, Ordering::SeqCst);
        };
        held_up(tokio::time::sleep(Duration::from_millis(50)), &mut tell).await;
        tokio::time::sleep(ANSWER_WITHIN - Duration::from_millis(100)).await;
        held_up(tokio::time::sleep(Duration::from_millis(500)), &mut tell).await;
        assert_eq!(held.load(Ordering::SeqCst), 0, "more than ANSWER_WITHIN in all, none of it waiting on an open");
        held_up(tokio::time::sleep(ANSWER_WITHIN + Duration::from_secs(2)), &mut tell).await;
        assert_eq!(held.load(Ordering::SeqCst), 1, "an open that waits is told once, and still finishes");
    }

    #[test]
    fn the_interval_is_whole_seconds_from_1_to_60() {
        assert_eq!(Monitor::default(), Monitor { enabled: true, interval: Duration::from_secs(3) });
        assert_eq!(Monitor::new(false, 0.2).interval, Duration::from_secs(1));
        assert_eq!(Monitor::new(true, 600.0).interval, Duration::from_secs(60));
        assert_eq!(Monitor::new(true, 4.6), Monitor { enabled: true, interval: Duration::from_secs(5) });
    }
}
