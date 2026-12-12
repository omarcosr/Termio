// The UI smoke test of a built executable (TERMIO_SMOKE=1 TERMIO_SMOKE_UI=1, run by
// scripts/smoke-check.ts): walks the screens that draw core data and translated text, in
// Portuguese and in English, on the runtime the app ships with. The first error the app reports
// or screen that does not appear ends the process with code 1; a full walk closes it with 0.
import type { AppHandle } from "@tarve/core";
import { basename, dirname } from "node:path";
import { core } from "./core/plugin";
import { t, type Key, type Language } from "./i18n";
import type { Message } from "./i18n/messages";
import { messagesPt } from "./i18n/messages-pt";
import { activate, editHost, openAudit, openFiles, reload, saveAppearance, ui, type AuditFinding, type AuditReport, type Tab } from "./state/store";
import { expandForTest } from "./views/Audit";
import { closeSettings, openSettingsPage } from "./views/Settings";

/** How long a screen may take to appear; the failed SFTP connection gets longer. */
const STEP_MS = 10_000;
const FILES_ERROR_MS = 30_000;

/** The catalog's Portuguese for a message id, with its values filled in. */
function pt(key: string, values: Record<string, string> = {}, form?: "one" | "other"): string {
  const entry = messagesPt[key]!;
  const text = typeof entry === "string" ? entry : entry[form!];
  return text.replace(/\{(\w+)\}/g, (_, name: string) => values[name]!);
}

const msg = (key: string, text: string, args?: Message["args"]): Message => (args ? { key, text, args } : { key, text });

/** One finding as the core reports it, the title its row shows, and the texts only its expanded row shows, by language. */
interface Case {
  finding: AuditFinding;
  title: Record<Language, string>;
  expanded: Record<Language, string[]>;
}

function finding(id: string, severity: AuditFinding["severity"], evidence: string, messages: { title: Message; detail?: Message; fix?: Message }): AuditFinding {
  return { id, category: id.split(".")[0]!, source: "rule", severity, title: messages.title.text, detail: messages.detail?.text ?? "", evidence, fix: messages.fix?.text ?? "", messages };
}

/** MySQL listening beyond this machine on one address, as crates/termio-core/src/audit.rs reports it. */
function exposedMysql(address: string): Case {
  const evidence = `tcp ${address}:3306 mysqld`;
  const title = `MySQL/MariaDB listens on ${address}:3306`;
  const detail = "This service is often attacked when exposed: it should only listen on 127.0.0.1 or a private network, behind a firewall.";
  const fix = "Bind it to 127.0.0.1 (or a private address) in its configuration, or allow only known addresses in the firewall.";
  return {
    finding: finding("network.port-tcp-3306", "high", evidence, {
      title: msg("audit.network.port.title", title, { what: { text: "MySQL/MariaDB" }, address, port: 3306, suffix: { text: "" } }),
      detail: msg("audit.network.port.detail", detail),
      fix: msg("audit.network.port.fix", fix),
    }),
    title: { en: title, "pt-BR": pt("audit.network.port.title", { what: "MySQL/MariaDB", address, port: "3306", suffix: "" }) },
    expanded: { en: [evidence, detail, fix], "pt-BR": [evidence, pt("audit.network.port.detail"), pt("audit.network.port.fix")] },
  };
}

const directive = msg("audit.ssh.password-auth.directive", "PasswordAuthentication no, after every user has a key");
const CASES: Case[] = [
  {
    finding: finding("accounts.uid0", "critical", "toor", {
      title: msg("audit.accounts.uid0.title", "toor has user id 0 (root)", { users: "toor" }),
      detail: msg("audit.accounts.uid0.detail", "Any account with id 0 is root. A second one is a classic backdoor."),
      fix: msg("audit.accounts.uid0.fix", "Remove the account or give it its own id."),
    }),
    title: { en: "toor has user id 0 (root)", "pt-BR": pt("audit.accounts.uid0.title", { users: "toor" }) },
    expanded: {
      en: ["toor", "Any account with id 0 is root. A second one is a classic backdoor.", "Remove the account or give it its own id."],
      "pt-BR": ["toor", pt("audit.accounts.uid0.detail"), pt("audit.accounts.uid0.fix")],
    },
  },
  {
    finding: finding("system.cpu", "medium", "spectre_v2: Vulnerable\nmds: Vulnerable\nretbleed: Vulnerable", {
      title: msg("audit.system.cpu.title", "The CPU is open to 3 side-channel attack(s)", { count: 3 }),
      detail: msg("audit.system.cpu.detail", "The kernel reports CPU flaws it does not mitigate (microcode or kernel too old, or mitigations turned off)."),
      fix: msg("audit.system.cpu.fix", "Update the kernel and the CPU microcode (intel-microcode / amd64-microcode), and do not boot with mitigations=off."),
    }),
    title: { en: "The CPU is open to 3 side-channel attack(s)", "pt-BR": pt("audit.system.cpu.title", { count: "3" }, "other") },
    expanded: {
      en: ["The kernel reports CPU flaws it does not mitigate (microcode or kernel too old, or mitigations turned off).", "Update the kernel and the CPU microcode (intel-microcode / amd64-microcode), and do not boot with mitigations=off."],
      "pt-BR": [pt("audit.system.cpu.detail"), pt("audit.system.cpu.fix")],
    },
  },
  {
    finding: finding("ssh.passwordauthentication", "medium", "passwordauthentication yes", {
      title: msg("audit.ssh.password-auth.title", "Password logins are allowed"),
      fix: msg("audit.ssh.directive.fix", `Set ${directive.text} in /etc/ssh/sshd_config, then sudo systemctl reload ssh`, { directive }),
    }),
    title: { en: "Password logins are allowed", "pt-BR": pt("audit.ssh.password-auth.title") },
    expanded: {
      en: ["passwordauthentication yes", "Set PasswordAuthentication no, after every user has a key in /etc/ssh/sshd_config, then sudo systemctl reload ssh"],
      "pt-BR": ["passwordauthentication yes", pt("audit.ssh.directive.fix", { directive: pt("audit.ssh.password-auth.directive") })],
    },
  },
  {
    finding: finding("packages.updates", "low", "openssl 3.0.2-0ubuntu1.17", {
      title: msg("audit.packages.updates.title", "1 packages have updates waiting", { count: 1 }),
      fix: { text: "sudo apt-get update && sudo apt-get upgrade" },
    }),
    title: { en: "1 packages have updates waiting", "pt-BR": pt("audit.packages.updates.title", { count: "1" }, "one") },
    expanded: {
      en: ["openssl 3.0.2-0ubuntu1.17", "sudo apt-get update && sudo apt-get upgrade"],
      "pt-BR": ["openssl 3.0.2-0ubuntu1.17", "sudo apt-get update && sudo apt-get upgrade"],
    },
  },
  {
    finding: finding("packages.inventory", "info", "", {
      title: msg("audit.packages.inventory.title", "712 packages installed (dpkg)", { count: 712, manager: "dpkg" }),
      detail: msg("audit.packages.inventory.detail", "Turn on the CVE lookup to match each version against known vulnerabilities."),
    }),
    title: { en: "712 packages installed (dpkg)", "pt-BR": pt("audit.packages.inventory.title", { count: "712", manager: "dpkg" }, "other") },
    expanded: { en: ["Turn on the CVE lookup to match each version against known vulnerabilities."], "pt-BR": [pt("audit.packages.inventory.detail")] },
  },
  // ss lists 0.0.0.0:3306 and [::]:3306: two findings with one id (the core drops the brackets).
  exposedMysql("0.0.0.0"),
  exposedMysql("::"),
];

/** The finding expanded on its own before the others. */
const FIRST = "system.cpu";

/** A text on each Settings page that no other page shows. */
const SETTINGS_PAGES: [Parameters<typeof openSettingsPage>[0], Key][] = [
  ["appearance", "Language"],
  ["terminal", "Cursor"],
  ["monitor", "Show server resources"],
  ["transfers", "When downloading"],
  ["filters", "Add a filter"],
  ["shortcuts", "Shift inside a terminal"],
  ["security", "Use sudo"],
  ["about", "Version"],
];

const HOST = "Postgres primary";
const LISTED = "db-1.sql.gz";

/**
 * Runs `act`, then waits until every text of `want` is on screen, one listed twice twice; an error
 * the app reported fails it.
 */
async function step(app: AppHandle, name: string, act: () => void, want: () => string[], timeout = STEP_MS): Promise<void> {
  act();
  app.update();
  const expected = want();
  const end = Date.now() + timeout;
  for (;;) {
    const snapshot = await app.inspect();
    if (ui.fault) throw new Error(`${name}: ${ui.fault.message}\n${ui.fault.detail}`);
    const shown = new Map<string | undefined, number>();
    for (const node of snapshot.nodes) shown.set(node.text, (shown.get(node.text) ?? 0) + 1);
    const missing = expected.filter(text => {
      const left = shown.get(text) ?? 0;
      shown.set(text, left - 1);
      return left <= 0;
    });
    if (missing.length === 0) return;
    if (Date.now() > end) throw new Error(`${name} did not render: missing ${missing.map(text => JSON.stringify(text)).join(", ")}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

/** A file browser as the SFTP connection fills it, with the local pane on the vault's folder. */
function listing(id: number, host: string): Tab {
  return {
    id, kind: "files", panes: [], direction: "row", focus: 0,
    files: {
      id, host, state: "ready", home: "/var/lib/postgresql", path: "/var/lib/postgresql/backups", loading: false,
      entries: [
        { name: "2026-11", directory: true, size: 0, modified: 1_762_800_000, mode: 0o40755, owner: "postgres", group: "postgres" },
        { name: LISTED, directory: false, size: 18_437_120, modified: 1_762_790_000, mode: 0o100640, owner: "postgres", group: "postgres" },
        { name: "latest", directory: false, size: 11, modified: 1_762_790_400, mode: 0o120777, link: "db-1.sql.gz" },
      ],
      transfers: [
        { id: 1, request: 1, name: LISTED, direction: "down", total: 18_437_120, done: 9_000_000, state: "running", started: Date.now() - 4_000, args: { remote: `/var/lib/postgresql/backups/${LISTED}`, local: LISTED } },
      ],
    },
  };
}

async function walk(app: AppHandle, language: Language, host: string, unreachable: number, vault: string): Promise<void> {
  await step(app, `${language} hosts`, () => { saveAppearance({ language }); activate("home"); }, () => [HOST, `1 ${t("Critical").toLowerCase()}`]);
  await step(app, `${language} host editor`, () => editHost(host), () => [t("Open report")]);
  // As the editor's Open report does: the report opens over the editor, which stays mounted beneath it.
  await step(app, `${language} audit report over the host editor`, () => openAudit(host), () => [t("Open report"), `${t("Security audit")} · ${HOST}`, ...CASES.map(item => item.title[language])]);
  await step(app, `${language} audit finding expanded`, () => expandForTest(FIRST), () => CASES.find(item => item.finding.id === FIRST)!.expanded[language]);
  await step(app, `${language} every audit finding expanded`, () => { for (const item of CASES) expandForTest(item.finding.id); }, () => CASES.filter(item => item.finding.id !== FIRST).flatMap(item => item.expanded[language]));
  await step(app, `${language} audit running`, () => {
    ui.auditRuns = { [host]: { state: "running", step: msg("audit.step.analysing", "Analysing…"), at: Date.now() } };
  }, () => [t("THE LAST REPORT, UNTIL THIS RUN ENDS"), language === "en" ? "Analysing…" : pt("audit.step.analysing")]);
  ui.auditOpen = undefined;
  ui.auditRuns = {};
  ui.editing = undefined;
  for (const [page, marker] of SETTINGS_PAGES) await step(app, `${language} settings ${page}`, () => openSettingsPage(page), () => [t(marker)]);
  closeSettings();
  await step(app, `${language} files that failed to connect`, () => activate(unreachable), () => [t("Could not open files")], FILES_ERROR_MS);
  const id = 90_000;
  await step(app, `${language} files`, () => { ui.tabs.push(listing(id, host)); activate(id); }, () => [t("Modified"), LISTED, basename(vault)]);
  ui.tabs.splice(ui.tabs.findIndex(tab => tab.id === id), 1);
}

export async function smokeScreens(app: AppHandle): Promise<void> {
  const started = Date.now();
  try {
    const vault = process.env.TERMIO_VAULT;
    if (!vault) throw new Error("TERMIO_VAULT must name a throwaway vault file");
    if (ui.phase !== "ready") throw new Error(`the vault did not open: ${ui.error ?? ui.phase}`);
    const put = (kind: string, data: unknown, id?: string) => core().call<{ id: string }>({ op: "records.put", kind, ...(id ? { id } : {}), data }).id;
    put("settings", { enabled: true, categories: {}, sudo: true, cve: true, probe: false }, "audit");
    const host = put("host", { name: HOST, address: "db-1.internal", user: "postgres", localFolder: dirname(vault) });
    const unreachableHost = put("host", { name: "Unreachable", address: "127.0.0.1", port: 1, user: "nobody" });
    const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
    for (const item of CASES) counts[item.finding.severity]++;
    const report: AuditReport = {
      host, started: Date.now() - 41_000, finished: Date.now() - 1_000, score: 71, counts,
      facts: { host: "db-1", user: "postgres", root: true, sudo: true, os: "Ubuntu 22.04.4 LTS", kernel: "5.15.0-91-generic", arch: "x86_64", virtualization: "kvm", packages: 712, manager: "dpkg" },
      categories: ["system", "packages", "ssh", "accounts", "network"], options: { sudo: true, cve: true, probe: false },
      cve: { status: "done", ecosystem: "Ubuntu:22.04:LTS", packages: 488, affected: 0, vulnerabilities: 0, vendor: 0 },
      findings: CASES.map(item => item.finding),
    };
    // Stored as the core keeps a finished run, and read back the way the vault's reports load.
    put("audit", report, `audit:${host}`);
    reload();
    // Port 1 refuses at once: the browser's error arrives while the other screens are walked.
    openFiles(unreachableHost);
    const unreachable = ui.tabs.find(tab => tab.files?.host === unreachableHost)?.id;
    if (unreachable === undefined) throw new Error(`no file browser opened: ${ui.error}`);
    for (const language of ["pt-BR", "en"] as const) await walk(app, language, host, unreachable, vault);
    await app.inspect();
    if (ui.fault) throw new Error(`after the walk: ${ui.fault.message}\n${ui.fault.detail}`);
    console.log(`[termio] smoke: every screen rendered in pt-BR and en (${Date.now() - started} ms)`);
    app.close();
  } catch (error) {
    console.error(`[termio] smoke failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
