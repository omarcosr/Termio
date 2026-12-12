// Runs the unit tests inside txiki.js, the runtime the built app ships on (Android runs the same
// QuickJS-ng), with the prelude and node:* shims `tarve build --runtime txiki` gives the app: an API
// those lack fails here, not only in the built app. The test files are bundled into one txiki.js
// executable with "bun:test" aliased to scripts/txiki-bun-test.ts.
import { build } from "@tarve/core/build";
import { Glob } from "bun";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** The test files that cannot run in txiki.js, and why. */
const EXCLUDED: Record<string, string> = {
  "app/i18n/messages-pt.test.ts": "reads the core's Rust sources from its own location (new URL(…, import.meta.url)): a bundle has none, txiki.js throws Invalid URL",
  "app/state/edits.test.ts": "mock.module swaps ../core/plugin and node:child_process in Bun's module registry; a bundle binds its imports when it is built",
  "app/state/folders.test.ts": "spyOn(store, \"toast\") needs Bun's rebinding of a module's live export; in a bundle folders.ts calls toast directly",
  "app/views/renders.test.tsx": "renders the app in a window with the native core (createTestRenderer, termio_core)",
};

const LIMIT_MS = 120_000;
const root = resolve(import.meta.dir, "..");
const found = [...new Glob("{app,scripts}/**/*.test.{ts,tsx}").scanSync(root)].map(file => file.replaceAll("\\", "/")).sort();
const stale = Object.keys(EXCLUDED).filter(file => !found.includes(file));
if (stale.length) throw new Error(`scripts/test-txiki.ts excludes test files that do not exist: ${stale.join(", ")}`);
const files = found.filter(file => !(file in EXCLUDED));

const work = mkdtempSync(join(tmpdir(), "termio-txiki-tests-"));
try {
  writeFileSync(join(work, "package.json"), JSON.stringify({
    name: "termio-txiki-tests",
    private: true,
    tarve: { name: "TermioTxikiTests", alias: { "bun:test": join(import.meta.dir, "txiki-bun-test.ts") } },
  }));
  writeFileSync(join(work, "tests.ts"), [
    `import { runFiles } from "bun:test";`,
    "await runFiles([",
    ...files.map(file => `  [${JSON.stringify(file)}, () => import(${JSON.stringify(join(root, file))})],`),
    "]);",
  ].join("\n"));
  const started = performance.now();
  const executable = await build({
    entrypoint: join(work, "tests.ts"),
    outfile: join(work, process.platform === "win32" ? "tests.exe" : "tests"),
    runtime: "txiki",
    // The full Tarve library, as is: no native rebuild trimmed to these files.
    nativeFeatures: "all",
  });
  console.log(`Built ${files.length} test files for txiki.js in ${((performance.now() - started) / 1000).toFixed(1)} s; excluded ${Object.keys(EXCLUDED).length} (scripts/test-txiki.ts).\n`);

  const child = Bun.spawn([executable], { cwd: root, stdout: "pipe", stderr: "inherit" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, LIMIT_MS);
  const decoder = new TextDecoder();
  let output = "";
  for await (const chunk of child.stdout) {
    process.stdout.write(chunk);
    output += decoder.decode(chunk, { stream: true });
  }
  const code = await child.exited;
  clearTimeout(timer);
  if (timedOut) {
    console.error(`txiki.js did not finish the tests within ${LIMIT_MS / 1000} s and was stopped.`);
    process.exitCode = 1;
  } else if (!/^\d+ pass, \d+ fail, \d+ skip; /m.test(output)) {
    // An end before the totals (a crash, code under test calling process.exit) fails even with exit code 0.
    console.error(`txiki.js ended (exit code ${code}) before every test ran.`);
    process.exitCode = 1;
  } else {
    process.exitCode = code;
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
