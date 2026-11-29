import { describe, expect, test } from "bun:test";
import type { RemoteEntry } from "../state/store";
import { entryOrder, entryType, ownerText, permissionsText } from "./Files";

const entry = (name: string, fields: Partial<RemoteEntry> = {}): RemoteEntry => ({ name, directory: false, size: 0, modified: 0, ...fields });

const entries = [
  entry("a.txt", { mode: 0o644, owner: "ana", group: "staff" }),
  entry("b", { directory: true, mode: 0o755, owner: "root", group: "root" }),
  // A link's mode is its target's, which a chmod of it changes.
  entry("www", { directory: true, link: "/srv/www", mode: 0o750, owner: "1000", group: "50" }),
  entry("c.tar.gz", { mode: 0o600, owner: "bob" }),
];

const sorted = (key: Parameters<typeof entryOrder>[0]) => [...entries].sort(entryOrder(key)).map(item => item.name);

describe("file list columns", () => {
  test("permissions read as ls shows them, links with an l", () => {
    expect(entries.map(permissionsText)).toEqual(["-rw-r--r--", "drwxr-xr-x", "lrwxr-x---", "-rw-------"]);
    expect(permissionsText(entry("unknown"))).toBe("");
  });

  test("the type names links, folders and the extension", () => {
    expect(entries.map(entryType)).toEqual(["TXT file", "Folder", "Link to folder", "GZ file"]);
    expect(entryType(entry("latest", { link: "/var/log/app.log" }))).toBe("Link");
    expect(entryType(entry(".bashrc"))).toBe("File");
    expect(entryType(entry("README"))).toBe("File");
  });

  test("owner and group show together, without a missing one", () => {
    expect(entries.map(ownerText)).toEqual(["ana staff", "root root", "1000 50", "bob"]);
  });

  test("the new columns sort the list", () => {
    expect(sorted("permissions")).toEqual(["c.tar.gz", "a.txt", "www", "b"]);
    expect(sorted("owner")).toEqual(["www", "a.txt", "c.tar.gz", "b"]);
    expect(sorted("type")).toEqual(["b", "c.tar.gz", "www", "a.txt"]);
  });
});
