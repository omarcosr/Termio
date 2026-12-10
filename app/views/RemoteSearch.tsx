import { Column, Pressable, Row, Scroll, Text } from "@tarve/core";
import { cancelSearch, downloadFound, joinPath, refresh, searchRemote, type FilesInfo, type Found, type SearchQuery } from "../state/store";
import { navigateRemote } from "../state/local";
import { Glyph } from "../ui/icons";
import { compact, Dialog, dialogWidth, Action, Hint, IconAction, Label, TextField, TextLine, mono } from "../ui/kit";
import { color, radius } from "../ui/tokens";
import { locale, plural, t } from "../i18n";
import { size } from "./Files";

/** Matches shown at most: the dialog draws every row, and a longer list is no use to scan. */
export const SEARCH_LIMIT = 1000;

/** The search form as typed. */
export interface SearchForm {
  pattern: string;
  minSize: string;
  maxSize: string;
  after: string;
  before: string;
}

interface SearchState extends SearchForm {
  files: FilesInfo;
  /** The folder searched, fixed when the dialog opened. */
  root: string;
  found: Found[];
  /** The running search's request. */
  running?: number;
  /** The last search started, kept after it stops so its own late matches still count. */
  latest?: number;
  /** How many matched, once a search ended by itself. */
  count?: number;
  /** It stopped at `SEARCH_LIMIT`: there may be more. */
  limited?: boolean;
  error?: string;
}

let search: SearchState | undefined;

export function openSearch(files: FilesInfo): void {
  search = { files, root: files.path, pattern: "", minSize: "", maxSize: "", after: "", before: "", found: [] };
  refresh();
}

export function searchOpen(): boolean {
  return search !== undefined;
}

/** Closes the dialog, stopping its search; false when it was not open. */
export function closeSearch(): boolean {
  if (!search) return false;
  if (search.running !== undefined) cancelSearch(search.running);
  search = undefined;
  refresh();
  return true;
}

const UNITS: Record<string, number> = { "": 1, b: 1, k: 1024, kb: 1024, m: 1024 ** 2, mb: 1024 ** 2, g: 1024 ** 3, gb: 1024 ** 3, t: 1024 ** 4, tb: 1024 ** 4 };

/** Bytes from `512`, `10 KB`, `1.5M`, `2g`; undefined when empty, null when not a size. */
export function parseSize(text: string): number | undefined | null {
  const typed = text.trim().toLowerCase().replace(",", ".");
  if (!typed) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/.exec(typed);
  const unit = match ? UNITS[match[2]!] : undefined;
  return match && unit ? Math.round(Number(match[1]) * unit) : null;
}

/** The start of a `YYYY-MM-DD` day here, in seconds since the epoch; undefined when empty, null when not a date. */
export function parseDay(text: string): number | undefined | null {
  const typed = text.trim();
  if (!typed) return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typed);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? Math.floor(date.getTime() / 1000) : null;
}

/** The query the form asks for, or what is wrong with it. */
export function formQuery(form: SearchForm): { query: SearchQuery } | { problem: string } {
  const [minSize, maxSize] = [parseSize(form.minSize), parseSize(form.maxSize)];
  const [after, before] = [parseDay(form.after), parseDay(form.before)];
  if (minSize === null || maxSize === null) return { problem: t("A size is a number, with KB, MB or GB if wanted.") };
  if (after === null || before === null) return { problem: t("A date is written as YYYY-MM-DD.") };
  const pattern = form.pattern.trim();
  if (!pattern && minSize === undefined && maxSize === undefined && after === undefined && before === undefined) return { problem: t("Type a name or a condition.") };
  if (minSize !== undefined && maxSize !== undefined && minSize > maxSize) return { problem: t("The smallest size is above the largest.") };
  if (after !== undefined && before !== undefined && after >= before) return { problem: t("The first date is not before the second.") };
  return { query: { pattern, minSize, maxSize, after, before } };
}

function start(): void {
  const open = search;
  if (!open || open.running !== undefined) return;
  const parsed = formQuery(open);
  if ("problem" in parsed) return;
  open.found = [];
  open.count = undefined;
  open.limited = undefined;
  open.error = undefined;
  const { request, done } = searchRemote(open.files, open.root, { ...parsed.query, limit: SEARCH_LIMIT }, found => {
    if (search === open && open.latest === request) open.found.push(...found);
  });
  open.running = request;
  open.latest = request;
  done.then(
    result => {
      open.count = result.count;
      open.limited = result.limited;
    },
    (error: unknown) => { const text = error instanceof Error ? error.message : String(error); if (text !== "cancelled") open.error = text; },
  ).finally(() => {
    open.running = undefined;
    refresh();
  });
  refresh();
}

function stop(): void {
  if (search?.running !== undefined) cancelSearch(search.running);
}

/** Opens what was found: a folder itself, a file's folder. */
function goTo(found: Found): void {
  const open = search;
  if (!open) return;
  const target = found.entry.directory ? joinPath(found.dir, found.entry.name) : found.dir;
  closeSearch();
  void navigateRemote(open.files, target);
}

function FoundRow({ files, found }: { files: FilesInfo; found: Found }) {
  const { dir, entry } = found;
  const date = entry.modified ? new Date(entry.modified * 1000).toLocaleString(locale(), { dateStyle: "short", timeStyle: "short" }) : "";
  return (
    <Pressable
      focusable
      onClick={() => goTo(found)}
      onKeyDown={key => { if (key === "Enter") goTo(found); }}
      control={{ role: "option", label: joinPath(dir, entry.name) }}
      style={{ direction: "row", align: "center", gap: 10, minHeight: 40, padding: { left: 10, right: 4 }, radius: radius.control, cursor: "pointer", hover: { background: color.raised } }}
    >
      <TextLine flex={1} height={40} size={12} gap={10} style={{ minWidth: 0 }}>
        <Glyph name={entry.directory ? "folder" : "file"} size={14} color={entry.directory ? color.accent : color.muted} style={{ alignSelf: "center" }} />
        <Column flex={1} gap={1} style={{ minWidth: 0, alignSelf: "center" }}>
          <Row gap={6} align="center" style={{ minWidth: 0 }}>
            <Text size={13} color={color.text} style={{ shrink: 1, minWidth: 0, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>{entry.name}</Text>
            {entry.link != null ? <Row style={{ shrink: 0 }}><Glyph name="link" size={11} color={color.faint} /></Row> : null}
          </Row>
          <Text size={11.5} color={color.faint} style={{ ...mono, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", minWidth: 0 }}>{dir}</Text>
        </Column>
        {compact() ? null : <Text size={12} color={color.faint} style={{ ...mono, width: 72, shrink: 0, textAlign: "end" }}>{entry.directory ? "" : size(entry.size)}</Text>}
        {compact() ? null : <Text size={12} color={color.faint} style={{ width: 120, shrink: 0, textAlign: "end" }}>{date}</Text>}
      </TextLine>
      <IconAction id={`found-open-${joinPath(dir, entry.name)}`} icon="folderInput" label={entry.directory ? t("Open {name}", { name: entry.name }) : t("Go to the folder of {name}", { name: entry.name })} onClick={() => goTo(found)} />
      <IconAction id={`found-get-${joinPath(dir, entry.name)}`} icon="download" label={t("Download {name}", { name: entry.name })} onClick={() => void downloadFound(files, [found])} />
    </Pressable>
  );
}

function Field({ id, label, value, placeholder, onChange }: { id: string; label: string; value: string; placeholder: string; onChange: (value: string) => void }) {
  return (
    <Column gap={6} flex={1} style={{ minWidth: 0 }}>
      <Label>{label}</Label>
      <TextField id={id} value={value} placeholder={placeholder} onChange={onChange} onSubmit={start} style={{ ...mono, fontSize: 12.5 }} />
    </Column>
  );
}

/** Finds files under the folder shown by name, size and date; what it finds can be opened or downloaded. */
export function RemoteSearchDialog() {
  const open = search;
  const parsed = open ? formQuery(open) : undefined;
  const problem = parsed && "problem" in parsed && (open!.pattern || open!.minSize || open!.maxSize || open!.after || open!.before) ? parsed.problem : undefined;
  const running = open?.running !== undefined;
  const set = (field: keyof SearchForm) => (value: string) => { if (open) { open[field] = value; refresh(); } };
  const status = !open ? "" : running
    ? `${t("Searching…")} ${plural(open.found.length, "{count} found", "{count} found")}`
    : open.error ?? (open.count !== undefined ? plural(open.count, "{count} found", "{count} found") : open.found.length ? `${t("Stopped.")} ${plural(open.found.length, "{count} found", "{count} found")}` : "");
  return (
    <Dialog
      open={open !== undefined}
      onOpenChange={next => { if (!next) closeSearch(); }}
      title={t("Find files")}
      width={dialogWidth(720)}
      closeOnOverlay
      closeOnEscape
      footer={
        <Row gap={8} justify="end">
          {/* Into the same folders under the download folder as under the one searched. */}
          {open && open.found.length > 1 && !running ? <Action icon="download" label={t("Download all {count}", { count: open.found.length })} onClick={() => void downloadFound(open.files, open.found, open.root)} /> : null}
          <Action label={t("Close")} onClick={closeSearch} />
          {running
            ? <Action tone="danger" icon="x" label={t("Stop")} onClick={stop} />
            : <Action tone="primary" icon="search" label={t("Search")} disabled={!parsed || "problem" in parsed} onClick={start} />}
        </Row>
      }
    >
      {open ? (
        <Column gap={12} style={{ minHeight: 0 }}>
          <Hint>{t("In {path} and every folder under it.", { path: open.root })}</Hint>
          <Field id="files-search-pattern" label={t("Name")} value={open.pattern} placeholder="*.log" onChange={set("pattern")} />
          <Row gap={10} style={{ direction: compact() ? "column" : "row" }}>
            <Field id="files-search-min" label={t("At least")} value={open.minSize} placeholder="10 KB" onChange={set("minSize")} />
            <Field id="files-search-max" label={t("At most")} value={open.maxSize} placeholder="5 MB" onChange={set("maxSize")} />
            <Field id="files-search-after" label={t("Modified from")} value={open.after} placeholder="2024-01-31" onChange={set("after")} />
            <Field id="files-search-before" label={t("Modified before")} value={open.before} placeholder="2024-12-31" onChange={set("before")} />
          </Row>
          {problem ? <Hint tone="danger">{problem}</Hint> : <Hint>{t("* and ? match any text and any one character; without them, names containing the text match. Sizes leave folders out.")}</Hint>}
          {status ? <Text size={12} color={open.error ? color.danger : color.muted}>{status}</Text> : null}
          {open.limited ? <Hint>{t("Only the first {count} are shown; narrow the search to see the rest.", { count: SEARCH_LIMIT })}</Hint> : null}
          {open.found.length ? (
            <Scroll style={{ maxHeight: 320 }}>
              <Column gap={1}>{open.found.map(found => <FoundRow key={joinPath(found.dir, found.entry.name)} files={open.files} found={found} />)}</Column>
            </Scroll>
          ) : null}
        </Column>
      ) : null}
    </Dialog>
  );
}
