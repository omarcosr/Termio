import { pt } from "./pt";

/** The languages the UI speaks. English is the source: its text is the key itself. */
export type Language = "en" | "pt-BR";
/** The setting: a fixed language, or "auto" to follow the system. */
export type LanguageChoice = "auto" | Language;
/** Every translatable text. A key missing from the Portuguese table fails the typecheck. */
export type Key = keyof typeof pt;
export type Params = Record<string, string | number | null | undefined>;

const tables: Record<Language, Partial<Record<Key, string>>> = { en: {}, "pt-BR": pt };

/** The system language as a BCP 47 tag, from Intl or the usual environment variables. */
export function systemLocale(): string {
  try {
    const locale = new Intl.DateTimeFormat().resolvedOptions().locale;
    if (locale && locale !== "und") return locale;
  } catch {
    // No Intl on this runtime: the environment decides.
  }
  const env = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || "";
  return env.split(".")[0]!.replace("_", "-") || "en";
}

/** The supported language closest to a locale: any Portuguese gets pt-BR, everything else English. */
export function resolveLanguage(choice: LanguageChoice | undefined, locale = systemLocale()): Language {
  if (choice === "en" || choice === "pt-BR") return choice;
  return /^pt([-_]|$)/i.test(locale) ? "pt-BR" : "en";
}

let current: Language = resolveLanguage(process.env.TERMIO_LANG as LanguageChoice | undefined);

export function language(): Language {
  return current;
}

/** Switches the language; callers re-render. */
export function setLanguage(choice: LanguageChoice | undefined): void {
  current = resolveLanguage((process.env.TERMIO_LANG as LanguageChoice | undefined) || choice);
}

/** The BCP 47 tag for dates and numbers in the current language. */
export function locale(): string {
  return current;
}

/**
 * Orders names as people read them: numbers by value ("Server 2" before "Server 18"), case aside.
 * By hand, not `localeCompare`'s `numeric` option: txiki.js (QuickJS), the built app's runtime,
 * ignores its options.
 */
export function compareNames(a: string, b: string): number {
  // Split on a captured group: even chunks are text, odd ones digits.
  const x = a.toLowerCase().split(/(\d+)/);
  const y = b.toLowerCase().split(/(\d+)/);
  for (let index = 0; index < Math.min(x.length, y.length); index++) {
    const p = x[index]!;
    const q = y[index]!;
    if (p === q) continue;
    if (index % 2 === 0) return p.localeCompare(q);
    // Digits by value without Number(): a longer run without leading zeros is larger, as is the
    // greater of two runs of one length; on equal values fewer leading zeros come first.
    const m = p.replace(/^0+/, "");
    const n = q.replace(/^0+/, "");
    return m.length - n.length || (m < n ? -1 : m > n ? 1 : p.length - q.length);
  }
  return x.length - y.length;
}

/** The text of `key` in the current language, with each `{name}` replaced by `params.name`. */
export function t(key: Key, params?: Params): string {
  const text = tables[current][key] ?? key;
  return params ? text.replace(/\{(\w+)\}/g, (whole, name: string) => (name in params ? String(params[name] ?? "") : whole)) : text;
}

/** One of two texts by count: `plural(n, "{count} host", "{count} hosts")`. */
export function plural(count: number, one: Key, many: Key, params?: Params): string {
  return t(count === 1 ? one : many, { count, ...params });
}
