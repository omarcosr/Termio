// A file browser's protocol log: each SFTP operation as it starts and as it ends, from the
// core's `sftp.log` events, plus the connection itself.

/** What an operation acts on, as the core sent it. */
export interface SftpLogDetail {
  path?: string;
  remote?: string;
  local?: string;
  from?: string;
  to?: string;
  mode?: number;
  offset?: number;
}

export interface SftpLogLine {
  /** Its place among every line logged, set when added: a key that survives the oldest going. */
  seq?: number;
  /** When it happened (ms). */
  time: number;
  /** The SFTP operation (`list`, `upload`…), or `connect`. */
  op: string;
  state: "start" | "ok" | "error" | "cancelled";
  detail: SftpLogDetail;
  /** Bytes moved by a transfer; entries read by a listing or found by a search; items a chmod changed. */
  bytes?: number;
  count?: number;
  changed?: number;
  message?: string;
}

/** The lines a log keeps: the oldest go first. */
export const LOG_LIMIT = 500;

let seq = 0;

/** Adds a line, dropping the oldest past `limit`. */
export function appendLog(log: SftpLogLine[], line: SftpLogLine, limit = LOG_LIMIT): void {
  log.push({ ...line, seq: ++seq });
  if (log.length > limit) log.splice(0, log.length - limit);
}

/** A line from an `sftp.log` event. */
export function logLine(event: Record<string, unknown>): SftpLogLine {
  const state = String(event.state);
  return {
    time: Number(event.time) || Date.now(),
    op: String(event.op ?? ""),
    state: state === "start" || state === "ok" || state === "cancelled" ? state : "error",
    detail: (event.detail as SftpLogDetail | undefined) ?? {},
    bytes: typeof event.bytes === "number" ? event.bytes : undefined,
    count: typeof event.count === "number" ? event.count : undefined,
    changed: typeof event.changed === "number" ? event.changed : undefined,
    message: typeof event.message === "string" ? event.message : undefined,
  };
}

/** What a line's operation acts on: one path, or where it goes from and to. */
export function logTarget(line: Pick<SftpLogLine, "op" | "detail">): string {
  const { path, remote, local, from, to, mode, offset } = line.detail;
  if (from !== undefined && to !== undefined) return `${from} → ${to}`;
  if (remote !== undefined && local !== undefined) return `${line.op === "upload" ? `${local} → ${remote}` : `${remote} → ${local}`}${offset ? ` @${offset}` : ""}`;
  if (mode !== undefined) return `${path ?? ""} ${mode.toString(8).padStart(4, "0")}`;
  return path ?? remote ?? local ?? "";
}
