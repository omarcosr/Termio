import { beforeAll, expect, test } from "bun:test";
import { setLanguage } from "../i18n";
import { ui, type HostData, type Tab, type VaultRecord } from "../state/store";
import { tabMenu } from "./Shell";
import type { MenuEntry } from "./Files";

beforeAll(() => setLanguage("en"));

const labels = (items: MenuEntry[]) => items.map(item => (item === "-" ? "-" : item.label));
const entry = (items: MenuEntry[], label: string) => items.find(item => item !== "-" && item.label === label) as Exclude<MenuEntry, "-">;

test("a host tab's right-click menu offers its host's actions; a local tab only its panes and closing", () => {
  ui.hosts = [{ id: "h1", data: { name: "Web", address: "web-01.example.com", user: "deploy", port: 2222 } } as VaultRecord<HostData>];
  ui.sessions[9101] = { session: 9101, title: "deploy@web", host: "h1", status: "connected", forwards: [] };
  ui.sessions[9102] = { session: 9102, title: "pwsh", status: "connected", forwards: [] };
  const hostTab: Tab = { id: 9100, kind: "terminal", panes: [9101], direction: "row", focus: 9101 };
  const localTab: Tab = { id: 9200, kind: "terminal", panes: [9102], direction: "row", focus: 9102 };
  ui.tabs = [hostTab, localTab];
  try {
    const host = tabMenu(hostTab);
    expect(labels(host)).toEqual(expect.arrayContaining(["Reconnect", "New session", "Files", "Edit host", "Copy address", "Copy the SSH command", "Close tab", "Close other tabs", "Close tabs to the right"]));
    expect(labels(host)[0]).toBe("New session");
    expect(entry(host, "Copy address").detail).toBe("deploy@web-01.example.com:2222");
    const local = labels(tabMenu(localTab));
    expect(local).not.toContain("Reconnect");
    expect(local).not.toContain("Edit host");
    expect(local).toContain("Close other tabs");
    expect(local).not.toContain("Close tabs to the right");
  } finally {
    ui.tabs = [];
    delete ui.sessions[9101];
    delete ui.sessions[9102];
    ui.hosts = [];
  }
});

test("editing the host from a tab's menu brings the host list, where the editor shows, on screen", () => {
  ui.hosts = [{ id: "h1", data: { name: "Web", address: "web-01.example.com" } } as VaultRecord<HostData>];
  const files: Tab = { id: 9400, kind: "files", panes: [], direction: "row", focus: 0, files: { id: 9400, host: "h1", state: "ready", path: "/", loading: false, entries: [], transfers: [] } };
  ui.tabs = [files];
  Object.assign(ui, { active: 9400, view: "keys" });
  try {
    entry(tabMenu(files), "Edit host").run();
    expect(ui.editing?.id).toBe("h1");
    expect(ui.active).toBe("home");
    expect(ui.view).toBe("hosts");
  } finally {
    ui.tabs = [];
    ui.active = "home";
    ui.view = "hosts";
    ui.editing = undefined;
    ui.hosts = [];
  }
});

test("closing the other tabs from a tab's menu leaves that tab alone and on screen", () => {
  const tab = (id: number): Tab => ({ id, kind: "terminal", panes: [], direction: "row", focus: 0 });
  ui.tabs = [tab(9301), tab(9302), tab(9303)];
  ui.active = 9303;
  try {
    entry(tabMenu(ui.tabs[1]!), "Close other tabs").run();
    expect(ui.tabs.map(item => item.id)).toEqual([9302]);
    expect(ui.active).toBe(9302);
  } finally {
    ui.tabs = [];
    ui.active = "home";
  }
});
