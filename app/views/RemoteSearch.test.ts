import { describe, expect, test } from "bun:test";
import { formQuery, parseDay, parseSize } from "./RemoteSearch";

const empty = { pattern: "", minSize: "", maxSize: "", after: "", before: "" };

describe("remote search form", () => {
  test("sizes are read with or without a unit, in 1024 steps", () => {
    expect(parseSize("512")).toBe(512);
    expect(parseSize("10 KB")).toBe(10 * 1024);
    expect(parseSize("1.5M")).toBe(1.5 * 1024 * 1024);
    expect(parseSize("1,5 mb")).toBe(1.5 * 1024 * 1024);
    expect(parseSize("2g")).toBe(2 * 1024 ** 3);
    expect(parseSize("  ")).toBeUndefined();
    expect(parseSize("ten")).toBeNull();
    expect(parseSize("5 XB")).toBeNull();
  });

  test("dates are whole local days, and impossible ones are refused", () => {
    expect(parseDay("2024-02-29")).toBe(new Date(2024, 1, 29).getTime() / 1000);
    expect(parseDay("2023-02-29")).toBeNull();
    expect(parseDay("29/02/2024")).toBeNull();
    expect(parseDay("")).toBeUndefined();
  });

  test("the query carries the name and only the conditions typed", () => {
    expect(formQuery({ ...empty, pattern: " *.log ", minSize: "1 KB", before: "2024-01-01" })).toEqual({
      query: { pattern: "*.log", minSize: 1024, maxSize: undefined, after: undefined, before: new Date(2024, 0, 1).getTime() / 1000 },
    });
    expect(formQuery({ ...empty, maxSize: "5 MB" })).toEqual({ query: { pattern: "", minSize: undefined, maxSize: 5 * 1024 * 1024, after: undefined, before: undefined } });
  });

  test("a form that cannot find anything sensible says why", () => {
    expect("problem" in formQuery(empty)).toBe(true);
    expect("problem" in formQuery({ ...empty, pattern: "x", minSize: "big" })).toBe(true);
    expect("problem" in formQuery({ ...empty, pattern: "x", after: "yesterday" })).toBe(true);
    expect("problem" in formQuery({ ...empty, minSize: "2 MB", maxSize: "1 MB" })).toBe(true);
    expect("problem" in formQuery({ ...empty, after: "2024-05-01", before: "2024-05-01" })).toBe(true);
  });
});
