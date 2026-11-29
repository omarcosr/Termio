import { describe, expect, test } from "bun:test";
import { chmodPlan, foundDownloads, foundOf, type RemoteEntry } from "./store";

const entry = (name: string, fields: Partial<RemoteEntry> = {}): RemoteEntry => ({ name, directory: false, size: 0, modified: 0, ...fields });

describe("recursive chmod of the picked entries", () => {
  const site = entry("site", { directory: true });
  const file = entry("a.txt");
  const linkedFolder = entry("www", { directory: true, link: "/srv/www" });
  const linkedFile = entry("latest", { link: "/var/log/app.log" });
  const picked = [site, file, linkedFolder, linkedFile];
  const plan = (recursive?: "files" | "folders" | "all") => chmodPlan(picked, recursive).map(item => [item.entry.name, item.recursive ?? "alone"]);

  test("alone, every picked entry changes, links included", () => {
    expect(plan()).toEqual([["site", "alone"], ["a.txt", "alone"], ["www", "alone"], ["latest", "alone"]]);
  });

  test("recursive, only real folders recurse, the scope picks the files, and links are not followed", () => {
    expect(plan("all")).toEqual([["site", "all"], ["a.txt", "alone"]]);
    expect(plan("files")).toEqual([["site", "files"], ["a.txt", "alone"]]);
    expect(plan("folders")).toEqual([["site", "folders"]]);
  });
});

describe("downloading what a search found", () => {
  const found = [
    { dir: "/home/x/logs", entry: entry("app.log") },
    { dir: "/home/x/logs/2024", entry: entry("jan.log") },
    { dir: "/home/x/other", entry: entry("app.log") },
    { dir: "/home/x", entry: entry("logs", { directory: true }) },
  ];

  test("each goes under the folders between the searched one and it, and a found folder's matches come with it once", () => {
    expect(foundDownloads(found, "/home/x")).toEqual([
      { dir: "/home/x/other", entries: [entry("app.log")], local: ["other"] },
      { dir: "/home/x", entries: [entry("logs", { directory: true })], local: [] },
    ]);
    expect(foundDownloads([{ dir: "/srv/www", entry: entry("index.html") }], "/")).toEqual([{ dir: "/srv/www", entries: [entry("index.html")], local: ["srv", "www"] }]);
  });

  test("without the searched folder, all go into one", () => {
    expect(foundDownloads([found[2]!]).map(plan => plan.local)).toEqual([[]]);
  });

  test("an event's matches keep the folder they are in", () => {
    expect(foundOf({ found: [{ dir: "/srv", name: "www", directory: true, size: 0, modified: 1, link: null }] })).toEqual([
      { dir: "/srv", entry: { name: "www", directory: true, size: 0, modified: 1, link: null } },
    ]);
    expect(foundOf({})).toEqual([]);
  });
});
