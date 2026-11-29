import { describe, expect, test } from "bun:test";
import { compareNames, resolveLanguage, setLanguage, t } from "./index";
import { pt } from "./pt";

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();

describe("i18n", () => {
  test("names with numbers sort by the number's value, whatever the case", () => {
    const names = ["Email - RackNerd 18", "Email - RackNerd 2", "email - racknerd 17", "Backup"];
    expect([...names].sort(compareNames)).toEqual(["Backup", "Email - RackNerd 2", "email - racknerd 17", "Email - RackNerd 18"]);
  });

  test("numbers sort by value where localeCompare ignores its options, as in txiki.js", () => {
    const original = String.prototype.localeCompare;
    String.prototype.localeCompare = function (this: string, that: string) { return this < that ? -1 : this > that ? 1 : 0; } as typeof original;
    try {
      const expected = Array.from({ length: 18 }, (_, index) => `Email - RackNerd ${index + 1}`);
      expect([...expected].sort().sort(compareNames)).toEqual(expected);
      expect(["v010", "v9", "v10"].sort(compareNames)).toEqual(["v9", "v10", "v010"]);
    } finally {
      String.prototype.localeCompare = original;
    }
  });

  test("every Portuguese text keeps the placeholders of its key", () => {
    const broken = Object.entries(pt).filter(([key, text]) => placeholders(key).join() !== placeholders(text).join());
    expect(broken).toEqual([]);
  });

  test("no Portuguese text is empty", () => {
    expect(Object.entries(pt).filter(([, text]) => !text.trim())).toEqual([]);
  });

  test("the system locale picks the language", () => {
    expect(resolveLanguage("auto", "pt-BR")).toBe("pt-BR");
    expect(resolveLanguage(undefined, "pt_PT")).toBe("pt-BR");
    expect(resolveLanguage("auto", "en-US")).toBe("en");
    expect(resolveLanguage("en", "pt-BR")).toBe("en");
    expect(resolveLanguage("pt-BR", "de-DE")).toBe("pt-BR");
  });

  test("t translates and fills placeholders", () => {
    setLanguage("pt-BR");
    expect(t("Delete {name}", { name: "web" })).toBe("Excluir web");
    setLanguage("en");
    expect(t("Delete {name}", { name: "web" })).toBe("Delete web");
  });
});
