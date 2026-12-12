/**
 * The part of bun:test the unit tests use, for running them inside txiki.js: scripts/test-txiki.ts
 * aliases "bun:test" to this file. As under Bun, the files run one after another in one process,
 * a describe body runs when it is declared, hooks belong to their describe (or file), and a test
 * or hook fails after Bun's default 5 s.
 */

type Fn = () => unknown;
interface TestCase { kind: "test"; name: string; fn: Fn; skip: boolean }
interface Suite { kind: "suite"; name: string; items: (Suite | TestCase)[]; beforeAll: Fn[]; afterAll: Fn[]; beforeEach: Fn[]; afterEach: Fn[]; failed?: Failure }
interface Failure { error: unknown; kind?: string }
interface Asymmetric { asymmetricMatch(actual: unknown): boolean; toString(): string }

const TIMEOUT_MS = 5000;
const realTimers = { setTimeout, clearTimeout, setInterval, clearInterval };

const suite = (name: string): Suite => ({ kind: "suite", name, items: [], beforeAll: [], afterAll: [], beforeEach: [], afterEach: [] });
let current = suite("");

export function describe(name: string, body: () => void): void {
  const parent = current;
  current = suite(name);
  parent.items.push(current);
  try {
    body();
  } catch (error) {
    current.failed = { error };
  } finally {
    current = parent;
  }
}

export function test(name: string, fn: Fn): void {
  current.items.push({ kind: "test", name, fn, skip: false });
}
test.skipIf = (condition: unknown) => (name: string, fn: Fn) => {
  current.items.push({ kind: "test", name, fn, skip: Boolean(condition) });
};

export const beforeAll = (fn: Fn) => void current.beforeAll.push(fn);
export const afterAll = (fn: Fn) => void current.afterAll.push(fn);
export const beforeEach = (fn: Fn) => void current.beforeEach.push(fn);
export const afterEach = (fn: Fn) => void current.afterEach.push(fn);

const isAsymmetric = (value: unknown): value is Asymmetric => typeof value === "object" && value !== null && typeof (value as Asymmetric).asymmetricMatch === "function";

function format(value: unknown, seen = new Set<object>()): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
  if (typeof value !== "object" || value === null) return String(value);
  if (isAsymmetric(value) || value instanceof Date || value instanceof RegExp || value instanceof Error) return String(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return `[${value.map(item => format(item, seen)).join(", ")}]`;
    if (value instanceof Map) return `Map {${[...value].map(([key, item]) => `${format(key, seen)} => ${format(item, seen)}`).join(", ")}}`;
    if (value instanceof Set) return `Set {${[...value].map(item => format(item, seen)).join(", ")}}`;
    return `{${Object.entries(value).map(([key, item]) => `${key}: ${format(item, seen)}`).join(", ")}}`;
  } finally {
    seen.delete(value);
  }
}

/** toEqual: deep, ignoring properties that are undefined, as Bun's does. */
function equals(a: unknown, b: unknown): boolean {
  if (isAsymmetric(b)) return b.asymmetricMatch(a);
  if (isAsymmetric(a)) return a.asymmetricMatch(b);
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
  if (a instanceof RegExp || b instanceof RegExp) return a instanceof RegExp && b instanceof RegExp && String(a) === String(b);
  if (a instanceof Map || b instanceof Map) return a instanceof Map && b instanceof Map && a.size === b.size && [...a].every(([key, item]) => b.has(key) && equals(item, b.get(key)));
  if (a instanceof Set || b instanceof Set) return a instanceof Set && b instanceof Set && a.size === b.size && [...a].every(item => [...b].some(other => equals(item, other)));
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => equals(item, b[index]));
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = (object: Record<string, unknown>) => Object.keys(object).filter(key => object[key] !== undefined);
  const leftKeys = keys(left);
  return leftKeys.length === keys(right).length && leftKeys.every(key => Object.hasOwn(right, key) && equals(left[key], right[key]));
}

/** toMatchObject: the expected properties (recursively), arrays item by item. */
function matchesObject(actual: unknown, expected: unknown): boolean {
  if (isAsymmetric(expected)) return expected.asymmetricMatch(actual);
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((item, index) => matchesObject(actual[index], item));
  if (typeof expected !== "object" || expected === null || expected instanceof Date || expected instanceof RegExp || expected instanceof Map || expected instanceof Set) return equals(actual, expected);
  if (typeof actual !== "object" || actual === null) return false;
  return Object.entries(expected).every(([key, item]) => key in actual && matchesObject((actual as Record<string, unknown>)[key], item));
}

/** Each matcher: whether `actual` passes, and what it expected, for the failure message. */
const matchers = {
  toBe: (actual: unknown, expected: unknown) => [Object.is(actual, expected), `to be ${format(expected)}`],
  toEqual: (actual: unknown, expected: unknown) => [equals(actual, expected), `to equal ${format(expected)}`],
  toMatchObject: (actual: unknown, expected: object) => [matchesObject(actual, expected), `to match ${format(expected)}`],
  toContain: (actual: unknown, expected: unknown) => [typeof actual === "string" ? actual.includes(String(expected)) : Array.from(actual as Iterable<unknown>).includes(expected), `to contain ${format(expected)}`],
  toHaveLength: (actual: unknown, length: number) => [(actual as { length?: unknown } | null | undefined)?.length === length, `to have length ${length}`],
  toBeUndefined: (actual: unknown) => [actual === undefined, "to be undefined"],
  toBeDefined: (actual: unknown) => [actual !== undefined, "to be defined"],
  toBeNull: (actual: unknown) => [actual === null, "to be null"],
  toBeGreaterThan: (actual: unknown, bound: number) => [typeof actual === "number" && actual > bound, `to be greater than ${bound}`],
  toBeLessThan: (actual: unknown, bound: number) => [typeof actual === "number" && actual < bound, `to be less than ${bound}`],
  toBeGreaterThanOrEqual: (actual: unknown, bound: number) => [typeof actual === "number" && actual >= bound, `to be at least ${bound}`],
  toBeLessThanOrEqual: (actual: unknown, bound: number) => [typeof actual === "number" && actual <= bound, `to be at most ${bound}`],
  toMatch: (actual: unknown, pattern: string | RegExp) => [typeof actual === "string" && (typeof pattern === "string" ? actual.includes(pattern) : pattern.test(actual)), `to match ${format(pattern)}`],
} satisfies Record<string, (actual: unknown, ...expected: any[]) => [boolean, string]>;

type Matchers = { [Name in keyof typeof matchers]: (...expected: Parameters<(typeof matchers)[Name]> extends [unknown, ...infer Rest] ? Rest : never) => void };

export function expect(actual: unknown): Matchers & { not: Matchers } {
  const bind = (negated: boolean) => Object.fromEntries(Object.entries(matchers).map(([name, matcher]) => [name, (...expected: unknown[]) => {
    const [pass, wanted] = (matcher as (actual: unknown, ...expected: unknown[]) => [boolean, string])(actual, ...expected);
    if (pass === negated) throw new Error(`expect(received).${negated ? "not." : ""}${name}: expected ${format(actual)} ${negated ? "not " : ""}${wanted}`);
  }])) as Matchers;
  // A matcher missing here fails by its name, not as "not a function".
  const known = <T extends object>(target: T, prefix: string) => new Proxy(target, {
    get(object, name, receiver) {
      if (typeof name === "string" && !(name in object)) throw new TypeError(`expect().${prefix}${name} is not supported by scripts/txiki-bun-test.ts`);
      return Reflect.get(object, name, receiver);
    },
  });
  return known({ ...bind(false), not: known(bind(true), "not.") }, "");
}
expect.arrayContaining = (items: unknown[]): Asymmetric => ({
  asymmetricMatch: actual => Array.isArray(actual) && items.every(item => actual.some(other => equals(other, item))),
  toString: () => `ArrayContaining ${format(items)}`,
});

/** jest's fake timers, as TerminalPane.test.ts uses them: a clock only advanceTimersByTime moves. */
const fake = { now: 0, next: 1, timers: new Map<number, { at: number; every?: number; run: () => void }>() };
function schedule(callback: (...args: unknown[]) => void, delay: unknown, args: unknown[], repeat: boolean): number {
  const id = fake.next++;
  // An interval under 1 ms runs every 1 ms, as in Node.
  const every = repeat ? Math.max(1, Number(delay) || 0) : undefined;
  fake.timers.set(id, { at: fake.now + (Number(delay) || 0), every, run: () => callback(...args) });
  return id;
}
export const jest = {
  useFakeTimers() {
    fake.now = 0;
    fake.timers.clear();
    Object.assign(globalThis, {
      setTimeout: (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => schedule(callback, delay, args, false),
      setInterval: (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => schedule(callback, delay, args, true),
      clearTimeout: (id: number) => void fake.timers.delete(id),
      clearInterval: (id: number) => void fake.timers.delete(id),
    });
  },
  advanceTimersByTime(ms: number) {
    const end = fake.now + ms;
    for (;;) {
      const [id, due] = [...fake.timers].filter(([, timer]) => timer.at <= end).sort(([a, one], [b, other]) => one.at - other.at || a - b)[0] ?? [];
      if (!due) break;
      fake.now = due.at;
      if (due.every === undefined) fake.timers.delete(id!);
      else due.at += due.every;
      due.run();
    }
    fake.now = end;
  },
  useRealTimers() {
    fake.timers.clear();
    Object.assign(globalThis, realTimers);
  },
};

const counts = { pass: 0, fail: 0, skip: 0 };
const failures: string[] = [];

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return format(error);
  const stack = error.stack?.trimEnd();
  return stack && !stack.startsWith(`${error.name}:`) ? `${error.name}: ${error.message}\n${stack}` : stack || `${error.name}: ${error.message}`;
}

function report(status: keyof typeof counts, path: string[], reasons: Failure[] = []): void {
  counts[status]++;
  const name = path.join(" > ");
  console.log(`(${status}) ${name}`);
  if (status !== "fail") return;
  failures.push(name);
  for (const { error, kind } of reasons) console.log(`${kind ? `${kind}: ` : ""}${describeError(error)}`.replace(/^/gm, "    "));
}

/** The running test's errors nothing handled; outside a test they fail on their own, under `place`. */
let strays: Failure[] | undefined;
let place: string[] = [];
const stray = (kind: string) => (error: unknown) => strays ? strays.push({ error, kind }) : report("fail", [...place, kind], [{ error }]);
process.on("unhandledRejection", stray("unhandled rejection"));
process.on("uncaughtException", stray("uncaught exception"));
/** txiki.js reports a rejection nothing handled only on a later turn of its loop: one on the real clock. */
const turn = () => new Promise<void>(resolve => realTimers.setTimeout(resolve, 0));

async function call(fn: Fn): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => { timer = realTimers.setTimeout(() => reject(new Error(`timed out after ${TIMEOUT_MS} ms`)), TIMEOUT_MS); }),
    ]);
  } finally {
    realTimers.clearTimeout(timer);
  }
}

/** Runs `fn`; the failure it ended with, if any. */
async function attempt(fn: Fn): Promise<Failure | undefined> {
  try {
    await call(fn);
    return undefined;
  } catch (error) {
    return { error };
  }
}

const runnable = (item: Suite | TestCase): boolean => item.kind === "test" ? !item.skip : item.items.some(runnable);

async function runSuite(node: Suite, path: string[], before: Fn[], after: Fn[], broken?: Failure): Promise<void> {
  place = path;
  if (node.failed) report("fail", path, [node.failed]);
  const active = runnable(node);
  if (active && !broken) {
    for (const hook of node.beforeAll) if ((broken = await attempt(hook))) break;
    await turn();
  }
  const eachBefore = [...before, ...node.beforeEach];
  const eachAfter = [...node.afterEach, ...after];
  for (const item of node.items) {
    const itemPath = [...path, item.name];
    if (item.kind === "suite") await runSuite(item, itemPath, eachBefore, eachAfter, broken);
    else if (item.skip) report("skip", itemPath);
    else if (broken) report("fail", itemPath, [broken]);
    else await runTest(item, itemPath, eachBefore, eachAfter);
  }
  if (active) {
    place = path;
    for (const hook of node.afterAll) {
      const failure = await attempt(hook);
      if (failure) report("fail", [...path, "afterAll"], [failure]);
    }
    await turn();
  }
}

async function runTest(item: TestCase, path: string[], before: Fn[], after: Fn[]): Promise<void> {
  const reasons: Failure[] = [];
  strays = reasons;
  let failure: Failure | undefined;
  for (const hook of before) if ((failure = await attempt(hook))) break;
  failure ??= await attempt(item.fn);
  for (const hook of after) {
    const ended = await attempt(hook);
    failure ??= ended;
  }
  await turn();
  strays = undefined;
  if (failure) reasons.unshift(failure);
  report(reasons.length ? "fail" : "pass", path, reasons);
}

/** Loads and runs each test file in turn, prints the totals and exits: 1 if anything failed. */
export async function runFiles(files: [name: string, load: () => Promise<unknown>][]): Promise<never> {
  const started = Date.now();
  for (const [name, load] of files) {
    current = suite(name);
    const root = current;
    try {
      await load();
    } catch (error) {
      root.failed = { error };
    }
    current = suite("");
    await runSuite(root, [name], [], []);
  }
  await turn();
  console.log(`\n${counts.pass} pass, ${counts.fail} fail, ${counts.skip} skip; ${files.length} files in txiki.js ${process.versions.tjs ?? ""} (${Date.now() - started} ms)`);
  for (const name of failures) console.log(`  failed: ${name}`);
  return process.exit(counts.fail ? 1 : 0);
}
