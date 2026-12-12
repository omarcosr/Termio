import { describe, expect, test } from "bun:test";
import { DEVICE_SAVE_DELAY, deviceStore, noteConnected, withConnected, connected, type DeviceIO, type DeviceState } from "./device";
import { commandUse, noteCommand } from "./commands";

/** A core and a clock under the test's control: timers run on `tick`, worker saves finish on `settle`. */
function fake(load: () => Promise<DeviceState> = async () => ({})) {
  const saves: { state: DeviceState; seq: number; now: boolean }[] = [];
  const delays: number[] = [];
  let timers: (() => void)[] = [];
  let unsettled: ((error?: Error) => void)[] = [];
  const io: DeviceIO = {
    load,
    save: (state, seq) => {
      saves.push({ state, seq, now: false });
      return new Promise<void>((resolve, reject) => unsettled.push(error => error ? reject(error) : resolve()));
    },
    saveNow: (state, seq) => { saves.push({ state, seq, now: true }); },
    later: (run, ms) => {
      delays.push(ms);
      timers.push(run);
      return run;
    },
    cancel: timer => { timers = timers.filter(run => run !== timer); },
  };
  const tick = () => { const due = timers; timers = []; for (const run of due) run(); };
  /** Finishes the saves on their way, or fails them with `error`. */
  const settle = async (error?: Error) => { const done = unsettled; unsettled = []; for (const finish of done) finish(error); await Promise.resolve(); };
  return { store: deviceStore(io), saves, delays, tick, settle };
}

describe("this device's history", () => {
  test("a burst of changes is written once, after the delay, with the latest of every section", async () => {
    const { store, saves, delays, tick } = fake(async () => ({ folders: { remote: { "/srv": { count: 1, last: 1 } } } }));
    await store.load(() => {});
    store.keep("commands", { lock: 1 });
    store.keep("commands", { lock: 2 });
    store.keep("connected", { web: 3 });
    expect(saves).toEqual([]);
    expect(delays).toEqual([DEVICE_SAVE_DELAY]);
    tick();
    expect(saves).toEqual([{ state: { folders: { remote: { "/srv": { count: 1, last: 1 } } }, commands: { lock: 2 }, connected: { web: 3 } }, seq: 3, now: false }]);
  });

  test("nothing is written before the saved state is read, so a failed read never replaces it", async () => {
    const { store, saves, tick } = fake(async () => { throw new Error("the vault is locked"); });
    const taken: DeviceState[] = [];
    const loading = store.load(state => taken.push(state));
    store.keep("commands", { lock: 1 });
    await loading;
    store.keep("commands", { lock: 2 });
    tick();
    store.flush();
    expect(saves).toEqual([]);
    expect(taken).toEqual([]);
  });

  test("a failed read is tried again on the next change, and the changes after it are saved", async () => {
    let reads = 0;
    const { store, saves, tick } = fake(async () => {
      if (++reads === 1) throw new Error("the core is busy");
      return { commands: { saved: 1 } };
    });
    let took: (state: DeviceState) => void = () => {};
    const retried = new Promise<DeviceState>(resolve => { took = resolve; });
    await store.load(state => took(state));
    store.keep("commands", { lost: 2 });
    expect(reads).toBe(2);
    expect(await retried).toEqual({ commands: { saved: 1 } });
    store.keep("commands", { saved: 1, mine: 3 });
    tick();
    expect(saves).toEqual([{ state: { commands: { saved: 1, mine: 3 } }, seq: 1, now: false }]);
  });

  test("a timed save that fails is tried again a moment later", async () => {
    const { store, saves, delays, tick, settle } = fake();
    await store.load(() => {});
    store.keep("commands", { lock: 1 });
    tick();
    await settle(new Error("disk full"));
    expect(delays).toEqual([DEVICE_SAVE_DELAY, DEVICE_SAVE_DELAY]);
    tick();
    expect(saves).toEqual([{ state: { commands: { lock: 1 } }, seq: 1, now: false }, { state: { commands: { lock: 1 } }, seq: 1, now: false }]);
    await settle();
    store.flush();
    tick();
    expect(saves.length).toBe(2);
  });

  test("closing writes at once what waits, and what is on its way to the worker but not yet written", async () => {
    const { store, saves, tick, settle } = fake();
    await store.load(() => {});
    store.keep("commands", { lock: 1 });
    store.flush();
    tick();
    expect(saves).toEqual([{ state: { commands: { lock: 1 } }, seq: 1, now: true }]);

    store.keep("commands", { lock: 2 });
    tick();
    store.flush();
    expect(saves.slice(1)).toEqual([{ state: { commands: { lock: 2 } }, seq: 2, now: false }, { state: { commands: { lock: 2 } }, seq: 2, now: true }]);

    store.keep("commands", { lock: 3 });
    tick();
    await settle();
    store.flush();
    expect(saves.map(save => save.seq)).toEqual([1, 2, 2, 3]);
  });

  test("a locked vault keeps nothing until its state is read again", async () => {
    const { store, saves, tick } = fake();
    await store.load(() => {});
    store.keep("commands", { lock: 1 });
    store.flush();
    store.forget();
    store.keep("commands", { lock: 2 });
    tick();
    store.flush();
    expect(saves.map(save => save.state)).toEqual([{ commands: { lock: 1 } }]);
  });

  test("opening a session and choosing a command keep their stamps for this device", () => {
    const kept: unknown[] = [];
    connected.last = {};
    noteConnected("web", 50, last => { kept.push(["connected", last]); });
    commandUse.last = {};
    noteCommand("lock", 60, last => { kept.push(["commands", last]); });
    expect(kept).toEqual([["connected", { web: 50 }], ["commands", { lock: 60 }]]);
  });

  test("hosts show when this device connected to them, not what older versions saved in the vault", () => {
    const host = (id: string, lastConnected?: number) => ({ id, data: { name: id, lastConnected } });
    expect(withConnected([host("web", 999), host("db", 5)], { db: 7 })).toEqual([host("web"), host("db", 7)]);
  });
});
