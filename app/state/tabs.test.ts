import { expect, test } from "bun:test";
import { tabTitle, ui, type HostData, type Tab, type VaultRecord } from "./store";

test("a host's tab shows the name given to the host, not the title its shell reports", () => {
  ui.hosts = [{ id: "h1", data: { name: "Build runner", address: "ci.example.dev" } } as VaultRecord<HostData>];
  ui.sessions[8801] = { session: 8801, title: "root@ip-10-0-0-5: ~", host: "h1", status: "connected", forwards: [] };
  ui.sessions[8802] = { session: 8802, title: "pwsh", status: "connected", forwards: [] };
  const tab = (panes: number[]): Tab => ({ id: 8800, kind: "terminal", panes, direction: "row", focus: panes[0]! });
  try {
    expect(tabTitle(tab([8801]))).toBe("Build runner");
    expect(tabTitle(tab([8802]))).toBe("pwsh");
    expect(tabTitle(tab([8801, 8802]))).toBe("Build runner +1");
  } finally {
    delete ui.sessions[8801];
    delete ui.sessions[8802];
    ui.hosts = [];
  }
});
