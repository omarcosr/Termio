import { Column, Row, Scroll, Text, clipboard } from "@tarve/core";
import { refresh, toast, type FilesInfo } from "../state/store";
import { logTarget, type SftpLogLine } from "../state/sftpLog";
import { Hint, IconAction, mono } from "../ui/kit";
import { color } from "../ui/tokens";
import { plural, t } from "../i18n";

const two = (value: number, width = 2) => String(value).padStart(width, "0");

/** A line's local time: `14:03:27.512`. */
export function logClock(time: number): string {
  const at = new Date(time);
  return `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}.${two(at.getMilliseconds(), 3)}`;
}

function stateLabel(state: SftpLogLine["state"]): string {
  switch (state) {
    case "start": return t("Command");
    case "ok": return t("Success");
    case "error": return t("Error");
    case "cancelled": return t("Cancelled");
  }
}

/** How a line ended: bytes moved, entries listed, or the error. */
function outcome(line: SftpLogLine): string {
  if (line.message) return line.message;
  if (line.bytes !== undefined) return plural(line.bytes, "{count} byte", "{count} bytes");
  if (line.count !== undefined) return plural(line.count, "{count} entry", "{count} entries");
  if (line.changed !== undefined) return plural(line.changed, "{count} changed", "{count} changed");
  return "";
}

/** One line as text: time, status, operation, what it acts on and how it ended. */
export function logLineText(line: SftpLogLine): string {
  const target = logTarget(line);
  const result = outcome(line);
  return `${logClock(line.time)}  ${stateLabel(line.state)}  ${line.op}${target ? ` ${target}` : ""}${result ? ` — ${result}` : ""}`;
}

/** The whole log as text, oldest first, to paste elsewhere. */
export function logText(lines: readonly SftpLogLine[]): string {
  return lines.map(logLineText).join("\n");
}

export function toggleLog(files: FilesInfo): void {
  files.logOpen = !files.logOpen;
  refresh();
}

function copyLog(files: FilesInfo): void {
  clipboard.writeText(logText(files.log ?? [])).then(() => toast(t("Copied")), () => toast(t("Could not reach the clipboard"), "error"));
}

function clearLog(files: FilesInfo): void {
  files.log = [];
  refresh();
}

const tone = (state: SftpLogLine["state"]) => state === "error" ? color.danger : state === "ok" ? color.text : color.faint;

/** The protocol log of one file browser, under its list; the newest line on top, so it is in view without scrolling. */
export function SftpLog({ files, narrow }: { files: FilesInfo; narrow: boolean }) {
  const lines = files.log ?? [];
  return (
    <Column style={{ height: narrow ? 160 : 200, shrink: 0, overflow: "hidden", background: color.panel, borderColor: color.line, borderWidth: { top: 1 } }}>
      <Row align="center" gap={2} style={{ shrink: 0, height: 36, padding: { left: narrow ? 12 : 16, right: 8 } }}>
        <Text size={13} weight={650} color={color.text} style={{ flex: 1, minWidth: 0, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{t("Protocol log")}</Text>
        {lines.length ? <IconAction icon="copy" size={26} label={t("Copy the log")} onClick={() => copyLog(files)} /> : null}
        {lines.length ? <IconAction icon="trash" size={26} label={t("Clear the log")} onClick={() => clearLog(files)} /> : null}
        <IconAction id="log-panel-hide" icon="x" size={26} label={t("Hide the log")} onClick={() => toggleLog(files)} />
      </Row>
      {lines.length === 0 ? <Row style={{ padding: { left: narrow ? 12 : 16 } }}><Hint>{t("No operations yet.")}</Hint></Row> : null}
      <Scroll flex={1}>
        <Column gap={2} style={{ padding: { left: narrow ? 12 : 16, right: 16, bottom: 8 } }}>
          {[...lines].reverse().map(line => (
            <Text key={line.seq} size={11.5} color={tone(line.state)} style={mono}>{logLineText(line)}</Text>
          ))}
        </Column>
      </Scroll>
    </Column>
  );
}
