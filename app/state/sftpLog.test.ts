import { describe, expect, test } from "bun:test";
import { appendLog, LOG_LIMIT, logLine, logTarget, type SftpLogLine } from "./sftpLog";
import { logText } from "../views/SftpLog";

const line = (op: string, time = 0): SftpLogLine => ({ time, op, state: "start", detail: { path: `/srv/${op}` } });

describe("protocol log", () => {
  test("keeps only the newest lines past its limit, oldest first", () => {
    const log: SftpLogLine[] = [];
    for (let n = 1; n <= 5; n++) appendLog(log, line(`op${n}`), 3);
    expect(log.map(entry => entry.op)).toEqual(["op3", "op4", "op5"]);
  });

  test("the default limit bounds a long session", () => {
    const log: SftpLogLine[] = [];
    for (let n = 0; n < LOG_LIMIT + 50; n++) appendLog(log, line(`op${n}`));
    expect(log.length).toBe(LOG_LIMIT);
    expect(log[0]!.op).toBe("op50");
    expect(log.at(-1)!.op).toBe(`op${LOG_LIMIT + 49}`);
  });

  test("a core event becomes a line with what it acted on and how it ended", () => {
    const done = logLine({ type: "sftp.log", id: 1, op: "upload", state: "ok", time: 5, detail: { local: "C:\\a.txt", remote: "/srv/a.txt" }, bytes: 12 });
    expect(done).toMatchObject({ op: "upload", state: "ok", bytes: 12 });
    expect(logTarget(done)).toBe("C:\\a.txt → /srv/a.txt");
    expect(logLine({ op: "mkdir", state: "error", message: "permission denied" }).message).toBe("permission denied");
    expect(logTarget({ op: "rename", detail: { from: "/a", to: "/b" } })).toBe("/a → /b");
    expect(logTarget({ op: "chmod", detail: { path: "/a", mode: 0o644 } })).toBe("/a 0644");
    expect(logTarget({ op: "download", detail: { remote: "/srv/a", local: "C:\\a", offset: 4096 } })).toBe("/srv/a → C:\\a @4096");
  });

  test("searches and permission changes say how many they found or changed", () => {
    const found = logLine({ op: "search", state: "ok", detail: { path: "/srv" }, count: 7 });
    const changed = logLine({ op: "chmod", state: "ok", detail: { path: "/srv", mode: 0o755 }, changed: 3 });
    expect(logText([found])).toMatch(/ — 7 /);
    expect(logText([changed])).toMatch(/ — 3 /);
  });

  test("copies as one line per operation, oldest first", () => {
    const log: SftpLogLine[] = [];
    appendLog(log, line("list"));
    appendLog(log, { ...line("list"), state: "error", message: "no such file" });
    const lines = logText(log).split("\n");
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain("list /srv/list");
    expect(lines[1]).toContain("no such file");
  });
});
