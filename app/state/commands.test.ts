import { describe, expect, test } from "bun:test";
import { byUse, RECENT_LIMIT } from "./commands";

const item = (value: string, group = "Actions") => ({ value, label: value, group });

describe("command palette order", () => {
  test("commands chosen before come first, the latest on top, the rest in their groups", () => {
    const items = [item("connect:a", "Hosts"), item("connect:b", "Hosts"), item("lock"), item("sync")];
    const ordered = byUse(items, { lock: 100, "connect:b": 200 });
    expect(ordered.map(entry => entry.value)).toEqual(["connect:b", "lock", "connect:a", "sync"]);
    expect(ordered[0]!.group).toBe(ordered[1]!.group);
    expect(ordered[2]!.group).toBe("Hosts");
    expect(ordered[3]!.group).toBe("Actions");
  });

  test("only the most recent few are lifted; older ones stay in their own group", () => {
    const items = Array.from({ length: RECENT_LIMIT + 2 }, (_, index) => item(`c${index}`));
    const last = Object.fromEntries(items.map((entry, index) => [entry.value, index]));
    const ordered = byUse(items, last);
    const lifted = ordered.filter(entry => entry.group !== "Actions");
    expect(lifted.map(entry => entry.value)).toEqual(items.slice(2).reverse().map(entry => entry.value));
    expect(ordered.slice(RECENT_LIMIT).map(entry => entry.value)).toEqual(["c0", "c1"]);
  });
});
