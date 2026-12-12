// What stays on this device and never syncs: the folder history, command use and when each host
// was last connected. The core keeps it beside the vault, sealed with the vault's key. A change is
// written on the core's worker a moment later, with whatever else changed meanwhile.
import { core } from "../core/plugin";
import type { Visits } from "./folderHistory";

export interface DeviceState {
  folders?: { remote?: Visits; local?: Visits };
  /** Command value → when it was last chosen (ms). */
  commands?: Record<string, number>;
  /** Host id → when this device last connected to it (ms). */
  connected?: Record<string, number>;
}

/** At most one write a second, however busy the changes. */
export const DEVICE_SAVE_DELAY = 1000;

export interface DeviceIO {
  load(): Promise<DeviceState>;
  /** Writes on the core's worker; `seq` lets the core drop a write older than one it already made. */
  save(state: DeviceState, seq: number): Promise<unknown>;
  /** Writes before returning: the app is ending or the vault locking. */
  saveNow(state: DeviceState, seq: number): void;
  later(run: () => void, ms: number): unknown;
  cancel(timer: unknown): void;
}

function saveFailed(error: unknown): void {
  console.error("[termio] could not save this device's history:", error);
}

export function deviceStore(io: DeviceIO) {
  /** None until read: a save never replaces what was not read. */
  let state: DeviceState | undefined;
  /** What takes the state read while the vault is open. */
  let take: ((state: DeviceState) => void) | undefined;
  let reading = false;
  let loads = 0;
  let timer: unknown;
  /** Changes numbered across loads, and the newest known to be written. */
  let changed = 0;
  let written = 0;

  async function read(): Promise<void> {
    const load = loads;
    reading = true;
    let loaded: DeviceState;
    try {
      loaded = await io.load();
    } catch (error) {
      if (load !== loads) return;
      reading = false;
      console.error("[termio] could not read this device's history:", error);
      return;
    }
    if (load !== loads) return;
    reading = false;
    state = loaded;
    take?.(loaded);
  }

  function schedule(): void {
    if (timer !== undefined) return;
    timer = io.later(() => {
      timer = undefined;
      if (!state) return;
      const seq = changed;
      io.save(state, seq).then(() => { written = Math.max(written, seq); }, error => {
        saveFailed(error);
        if (state && written < changed) schedule();
      });
    }, DEVICE_SAVE_DELAY);
  }

  return {
    /** Reads the saved state for `apply`; a failed read is tried again on the next change. */
    load(apply: (state: DeviceState) => void): Promise<void> {
      loads++;
      state = undefined;
      take = apply;
      return read();
    },
    keep<K extends keyof DeviceState>(section: K, value: DeviceState[K]): void {
      if (!state) {
        // This change was made without the saved state, so it is not saved; the ones after the read are.
        if (take && !reading) void read();
        return;
      }
      state = { ...state, [section]: value };
      changed++;
      schedule();
    },
    /** Writes at once any change not known to be written, waiting or on its way. */
    flush(): void {
      if (timer !== undefined) io.cancel(timer);
      timer = undefined;
      if (!state || written >= changed) return;
      try {
        io.saveNow(state, changed);
        written = changed;
      } catch (error) {
        saveFailed(error);
      }
    },
    /** The vault locked: nothing is saved until the next load. */
    forget(): void {
      loads++;
      state = undefined;
      take = undefined;
      reading = false;
    },
  };
}

export const device = deviceStore({
  // Async, so a core that is not loaded fails the load like any other error rather than throwing.
  load: async () => (await core().callAsync<{ state: DeviceState }>({ op: "device.load" })).state,
  save: async (state, seq) => core().callAsync({ op: "device.save", seq, state }),
  saveNow: (state, seq) => { core().call({ op: "device.save", seq, state }); },
  later: (run, ms) => setTimeout(run, ms),
  cancel: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
});

/** Host id → when this device last connected to it (ms). */
export const connected = { last: {} as Record<string, number> };

/** Hosts with when this device last connected to each, in place of what older versions saved in the vault. */
export function withConnected<T extends { id: string; data: { lastConnected?: number } }>(hosts: T[], last = connected.last): T[] {
  return hosts.map(record => ({ ...record, data: { ...record.data, lastConnected: last[record.id] } }));
}

export function noteConnected(host: string, now = Date.now(), keep = (last: Record<string, number>) => device.keep("connected", last)): void {
  connected.last = { ...connected.last, [host]: now };
  keep(connected.last);
}
