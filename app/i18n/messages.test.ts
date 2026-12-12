import { afterAll, describe, expect, test } from "bun:test";
import { setLanguage } from "./index";
import { message, type Message } from "./messages";
import { messagesPt } from "./messages-pt";

// The catalog's checks against the core's sources are in messages-pt.test.ts: these also run in txiki.js.
describe("core messages", () => {
  afterAll(() => setLanguage("en"));

  test("a message is rendered from the catalog with its values, nested messages and plurals", () => {
    const why: Message = { key: "audit.accounts.group.shadow", text: "can read password hashes" };
    const group: Message = { key: "audit.accounts.group.detail", text: "Members of shadow can read password hashes.", args: { group: "shadow", why } };
    const updates = (count: number): Message => ({ key: "audit.packages.updates.title", text: `${count} packages have updates waiting`, args: { count } });
    setLanguage("pt-BR");
    expect(message(group)).toBe(String(messagesPt["audit.accounts.group.detail"]).replace("{group}", "shadow").replace("{why}", String(messagesPt["audit.accounts.group.shadow"])));
    expect(message(updates(1))).toBe("1 pacote tem atualização pendente");
    expect(message(updates(1200))).toBe("1200 pacotes têm atualizações pendentes");
    expect(message({ text: "sudo reboot" })).toBe("sudo reboot");
    expect(message({ key: "audit.unknown", text: "Something new" })).toBe("Something new");
    expect(message("An older report")).toBe("An older report");
    setLanguage("en");
    expect(message(updates(3))).toBe("3 packages have updates waiting");
  });

  test("plural forms need no Intl.PluralRules, which txiki.js lacks", () => {
    const updates = (count: number): Message => ({ key: "audit.packages.updates.title", text: `${count} packages have updates waiting`, args: { count } });
    const original = Intl.PluralRules;
    (Intl as { PluralRules: unknown }).PluralRules = undefined;
    setLanguage("pt-BR");
    try {
      expect(message(updates(1))).toBe("1 pacote tem atualização pendente");
      expect(message(updates(4))).toBe("4 pacotes têm atualizações pendentes");
    } finally {
      (Intl as { PluralRules: unknown }).PluralRules = original;
      setLanguage("en");
    }
  });
});
