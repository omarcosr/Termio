import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { messagesPt } from "./messages-pt";

const CORE = new URL("../../crates/termio-core/src/", import.meta.url);

/** Every `tr!("id", "English template", …)` of the core: id -> template. */
function coreMessages(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of readdirSync(CORE).filter(name => name.endsWith(".rs") && name !== "msg.rs")) {
    for (const match of readFileSync(new URL(file, CORE), "utf8").matchAll(/tr!\(\s*"([^"]+)",\s*"((?:[^"\\]|\\.)*)"/g)) {
      const template = JSON.parse(`"${match[2]}"`) as string;
      const before = found.get(match[1]!);
      if (before !== undefined && before !== template) throw new Error(`${match[1]} has two templates: "${before}" and "${template}"`);
      found.set(match[1]!, template);
    }
  }
  return found;
}

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]!);

describe("core messages", () => {
  const core = coreMessages();

  test("every message id of the core has a Portuguese translation", () => {
    expect([...core.keys()].filter(key => !(key in messagesPt))).toEqual([]);
  });

  test("the catalog has no id the core no longer sends", () => {
    expect(Object.keys(messagesPt).filter(key => !core.has(key))).toEqual([]);
  });

  test("translations only use values their message has, and plural forms only with a count", () => {
    const broken = Object.entries(messagesPt).filter(([key, entry]) => {
      const allowed = new Set(placeholders(core.get(key) ?? ""));
      const texts = typeof entry === "string" ? [entry] : [entry.one, entry.other];
      return texts.some(text => placeholders(text).some(name => !allowed.has(name))) || (typeof entry !== "string" && !allowed.has("count"));
    });
    expect(broken).toEqual([]);
  });
});
