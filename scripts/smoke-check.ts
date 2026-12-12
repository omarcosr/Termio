// Builds the desktop executable on the runtime it ships with (txiki.js) and has it walk the screens
// that draw core data, in Portuguese and English, against a throwaway vault (app/smoke.ts). Fails
// on any error the app reports, a screen that does not appear, or no exit in time.
//   bun scripts/smoke-check.ts                    builds dist/smoke/Termio.exe and runs it
//   bun scripts/smoke-check.ts dist/Termio.exe    runs an executable already built
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const LIMIT_MS = 120_000;
const started = Date.now();
let exe = process.argv[2];
if (!exe) {
  exe = "dist/smoke/Termio.exe";
  const build = Bun.spawnSync([process.execPath, "x", "tarve", "build", "app/desktop.tsx", "--runtime", "txiki", "--outfile", exe], { stdout: "inherit", stderr: "inherit" });
  if (build.exitCode !== 0) {
    console.error("smoke: FAIL, the build failed");
    process.exit(1);
  }
}

const dir = mkdtempSync(join(tmpdir(), "termio-smoke-"));
const env: Record<string, string | undefined> = { ...process.env, TERMIO_SMOKE: "1", TERMIO_SMOKE_UI: "1", TERMIO_VAULT: join(dir, "vault.termio") };
// The walk picks each language and expects the desktop layout.
delete env.TERMIO_LANG;
delete env.TERMIO_TOUCH;
const ran = Date.now();
const child = Bun.spawn([resolve(exe)], { env, stdout: "pipe", stderr: "inherit" });
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  child.kill();
}, LIMIT_MS);
const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
clearTimeout(timer);
process.stdout.write(output);
rmSync(dir, { recursive: true, force: true });
const times = `run ${((Date.now() - ran) / 1000).toFixed(1)} s, total ${((Date.now() - started) / 1000).toFixed(1)} s`;
// A window closed from outside exits with 0 too: only the walk's own line says it ran to the end.
const walked = output.includes("[termio] smoke: every screen rendered");
if (timedOut) console.error(`smoke: FAIL, ${exe} did not exit within ${LIMIT_MS / 1000} s`);
else if (code !== 0) console.error(`smoke: FAIL, ${exe} exited with ${code} (${times})`);
else if (!walked) console.error(`smoke: FAIL, ${exe} exited before walking every screen (${times})`);
else console.log(`smoke: PASS (${times})`);
process.exit(timedOut || code !== 0 || !walked ? 1 : 0);
