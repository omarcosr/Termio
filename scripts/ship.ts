/**
 * Bumps the version and pushes its tag; .github/workflows/release.yml builds and publishes it.
 *
 *   bun run ship            patch (0.2.7 -> 0.2.8)
 *   bun run ship minor      0.2.7 -> 0.3.0
 *   bun run ship major      0.2.7 -> 1.0.0
 *   bun run ship 0.4.1      exact version
 */
import { readFileSync, writeFileSync } from "node:fs";
import pkg from "../package.json";

function fail(message: string): never {
  console.error(`ship: ${message}`);
  process.exit(1);
}

function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "inherit" });
  if (!result.success) fail(`git ${args.join(" ")} exited with ${result.exitCode}`);
  return result.stdout.toString().trim();
}

const current = pkg.version;
const [major = 0, minor = 0, patch = 0] = current.split(".").map(Number);
const arg = process.argv[2] ?? "patch";
const next =
  arg === "patch" ? `${major}.${minor}.${patch + 1}` :
  arg === "minor" ? `${major}.${minor + 1}.0` :
  arg === "major" ? `${major + 1}.0.0` :
  /^\d+\.\d+\.\d+$/.test(arg) ? arg :
  fail(`unknown argument "${arg}": use patch, minor, major or x.y.z`);
const tag = `v${next}`;

if (git("status", "--porcelain")) fail("uncommitted changes: commit them first");
if (git("tag", "--list", tag)) fail(`${tag} already exists`);

const text = readFileSync("package.json", "utf8");
const updated = text.replaceAll(`"version": "${current}"`, `"version": "${next}"`);
if (updated.split(`"version": "${next}"`).length !== 3) fail("expected version and tarve.version in package.json");
writeFileSync("package.json", updated);

git("commit", "-m", `Release ${tag}`, "package.json");
git("tag", tag);
git("push", "--atomic", "origin", "HEAD", `refs/tags/${tag}`);
console.log(`ship: ${current} -> ${next}, ${tag} pushed; the release workflow publishes it`);
