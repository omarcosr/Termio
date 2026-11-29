// Saved name filters: patterns that keep entries out of the remote file list, each on its own
// switch. Saved per vault in the `filters` settings record, so they follow it to every device.
import { store } from "@tarve/core";
import { core } from "../core/plugin";
import { t } from "../i18n";
import type { Put } from "./folders";
import { toast, type VaultRecord } from "./store";

export interface NameFilter {
  /** A name, or a pattern where `*` stands for any text and `?` for one character; case is ignored. */
  pattern: string;
  enabled: boolean;
}

/** What a vault without saved filters offers, all off: the usual clutter of a project folder. */
export const DEFAULT_FILTERS: readonly NameFilter[] = [
  { pattern: ".git", enabled: false },
  { pattern: "node_modules", enabled: false },
  { pattern: "*.log", enabled: false },
];

export const nameFilters = store({ list: DEFAULT_FILTERS.map(filter => ({ ...filter })) as NameFilter[] });

function patternRegex(pattern: string): RegExp {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${source}$`, "i");
}

/** A test of a name against the enabled filters: true when one of them hides it. */
export function nameHider(filters: readonly NameFilter[] = nameFilters.list): (name: string) => boolean {
  const patterns = filters.filter(filter => filter.enabled && filter.pattern.trim()).map(filter => patternRegex(filter.pattern.trim()));
  return name => patterns.some(pattern => pattern.test(name));
}

/** How many of `entries` only the enabled filters hide: with `hideHidden`, dot names are already out. */
export function hiddenByFilters(entries: readonly { name: string }[], hideHidden = false, filters: readonly NameFilter[] = nameFilters.list): number {
  const hides = nameHider(filters);
  return entries.filter(entry => !(hideHidden && entry.name.startsWith(".")) && hides(entry.name)).length;
}

export function loadNameFilters(list: <T>(kind: string) => VaultRecord<T>[]): void {
  const saved = list<{ filters?: NameFilter[] }>("settings").find(record => record.id === "filters")?.data.filters;
  nameFilters.list = (saved ?? DEFAULT_FILTERS).map(filter => ({ ...filter }));
}

const corePut: Put = request => core().callAsync(request);

export async function saveNameFilters(filters: NameFilter[], put: Put = corePut): Promise<void> {
  nameFilters.list = filters;
  try {
    await put({ op: "records.put", kind: "settings", id: "filters", data: { filters } });
  } catch (error) {
    toast(t("Could not save the filters: {error}", { error: error instanceof Error ? error.message : String(error) }), "error");
  }
}

/** Adds a filter, on; a pattern already listed is turned on instead of listed twice. */
export function addNameFilter(pattern: string, put: Put = corePut): Promise<void> {
  const typed = pattern.trim();
  if (!typed) return Promise.resolve();
  const list = nameFilters.list.map(filter => ({ ...filter }));
  const existing = list.find(filter => filter.pattern.toLowerCase() === typed.toLowerCase());
  if (existing) existing.enabled = true;
  else list.push({ pattern: typed, enabled: true });
  return saveNameFilters(list, put);
}

export function toggleNameFilter(index: number, enabled: boolean, put: Put = corePut): Promise<void> {
  return saveNameFilters(nameFilters.list.map((filter, at) => at === index ? { ...filter, enabled } : { ...filter }), put);
}

export function removeNameFilter(index: number, put: Put = corePut): Promise<void> {
  return saveNameFilters(nameFilters.list.filter((_, at) => at !== index).map(filter => ({ ...filter })), put);
}
