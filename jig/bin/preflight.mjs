#!/usr/bin/env node
/**
 * Refuses a headless run on a CLI that cannot honour the jig contract — zero dependencies.
 *
 *   node jig/bin/preflight.mjs [--root <dir>] [--probe] [--require-command <name>] [--quiet]
 *
 * Without --probe: `claude --version` must be ≥ jig/versions.json `claude`, read from --root, else from this
 * plugin's own versions.json (an installed plugin's project has no jig/ directory).
 * With --probe: also runs one headless turn and reads its stream-json events. The `system/init` event must
 * list the required command (default `anvil-headless`) and one `hook_started` event must arrive per
 * SessionStart startup hook declared in .claude/settings.json, so a CLI that runs `-p` as `--bare`
 * (no hooks, no commands) fails here instead of running a loop that nothing gates.
 *
 * The probe does not judge authentication: an unauthenticated CLI still emits init and hook events (measured
 * on 2.1.293), and a bad token fails the first real step loudly anyway.
 *
 * The binary is `claude` on PATH, or JIG_CLAUDE_BIN when set. --quiet prints nothing on success (the
 * SessionStart version check in jig/hooks/hooks.json runs it that way, so an up-to-date CLI stays silent).
 * With --quiet outside a headless run (JIG_HEADLESS unset), a `claude` that cannot be found is not reported:
 * desktop and IDE sessions run a bundled binary that is not on PATH. A CLI below the floor is always reported.
 *
 * Exit codes: 0 ok, 1 usage or config error, 2 CLI missing or below the floor, 3 probe failed.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const VERSIONS_PATH = "jig/versions.json";
export const SETTINGS_PATH = ".claude/settings.json";
export const PROBE_PROMPT = "Reply with the single word ok.";

export function parseVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a, b) {
  for (let k = 0; k < 3; k++) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  return 0;
}

export function installHint(floor) {
  return `install the pinned CLI: npm i -g @anthropic-ai/claude-code@${floor}`;
}

function matchesStartup(matcher) {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test("startup");
  } catch {
    return matcher === "startup";
  }
}

/** Command hooks a fresh `-p` session fires at startup, per the project settings file. */
export function expectedStartupHooks(settings) {
  const groups = settings?.hooks?.SessionStart;
  if (!Array.isArray(groups)) return 0;
  return groups
    .filter(g => matchesStartup(g?.matcher))
    .reduce((n, g) => n + (Array.isArray(g?.hooks) ? g.hooks.filter(h => h?.type === "command").length : 0), 0);
}

export function parseEvents(stdout) {
  const events = [];
  for (const line of (stdout ?? "").split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      events.push(JSON.parse(t));
    } catch {
      // a non-JSON line (a warning) is not an event
    }
  }
  return events;
}

/** Problems with a probe transcript; empty when the session loaded the command and fired every startup hook. */
export function judgeProbe(events, { requireCommand, expectedHooks }) {
  const problems = [];
  const init = events.find(e => e?.type === "system" && e?.subtype === "init");
  if (!init) return ["no system/init event in the probe output (is `-p` running with --bare, or did the CLI fail to start?)"];
  const listed = new Set([...(Array.isArray(init.slash_commands) ? init.slash_commands : []), ...(Array.isArray(init.skills) ? init.skills : [])]);
  if (!listed.has(requireCommand)) problems.push(`system/init does not list the ${requireCommand} command`);
  const fired = events.filter(e => e?.type === "system" && e?.subtype === "hook_started" && e?.hook_event === "SessionStart").length;
  if (fired < expectedHooks) problems.push(`${fired} of ${expectedHooks} SessionStart hook(s) from ${SETTINGS_PATH} fired`);
  return problems;
}

/** The project's jig/versions.json under `root`, else the plugin's own. `{ versions, from }`. */
export function readVersions(root) {
  if (fs.existsSync(path.join(root, VERSIONS_PATH))) return { versions: readJson(root, VERSIONS_PATH), from: VERSIONS_PATH };
  const own = fileURLToPath(new URL("../versions.json", import.meta.url));
  if (!fs.existsSync(own)) throw new Error(`${VERSIONS_PATH} not found under ${root}, and the plugin has no ${own}`);
  return { versions: readJson(path.dirname(own), path.basename(own)), from: own };
}

function readJson(root, rel) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) throw new Error(`${rel} not found`);
  try {
    return JSON.parse(fs.readFileSync(abs, "utf8"));
  } catch (err) {
    throw new Error(`${rel} is not valid JSON: ${err.message}`);
  }
}

export function parseArgs(argv) {
  const opts = { root: process.cwd(), probe: false, quiet: false, requireCommand: "anvil-headless" };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === "--probe") opts.probe = true;
    else if (a === "--quiet") opts.quiet = true;
    else if (a === "--root" || a === "--require-command") {
      const value = argv[++k];
      if (!value || value.startsWith("--")) throw new Error(`${a} needs a value`);
      if (a === "--root") opts.root = path.resolve(value);
      else opts.requireCommand = value;
    } else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

export function main(argv, out = { log: console.log, err: console.error }, env = process.env) {
  let opts, versions, from;
  try {
    opts = parseArgs(argv);
    ({ versions, from } = readVersions(opts.root));
  } catch (err) {
    out.err(`preflight: ${err.message}`);
    return 1;
  }
  const floor = parseVersion(versions?.claude);
  if (!floor) {
    out.err(`preflight: ${from} has no x.y.z "claude" version`);
    return 1;
  }

  const bin = env.JIG_CLAUDE_BIN || "claude";
  const version = spawnSync(bin, ["--version"], { cwd: opts.root, env, encoding: "utf8", timeout: 30_000 });
  const found = version.error ? null : parseVersion(version.stdout);
  if (!found) {
    if (opts.quiet && env.JIG_HEADLESS !== "1") return 0;
    out.err(`preflight: could not read \`${bin} --version\` — ${installHint(versions.claude)}`);
    return 2;
  }
  if (compareVersions(found, floor) < 0) {
    out.err(`preflight: claude ${found.join(".")} is below the pinned floor ${versions.claude} — ${installHint(versions.claude)}`);
    return 2;
  }
  if (!opts.quiet) out.log(`preflight: claude ${found.join(".")} ≥ ${versions.claude}`);
  if (!opts.probe) return 0;

  let expectedHooks = 0;
  try {
    if (fs.existsSync(path.join(opts.root, SETTINGS_PATH))) expectedHooks = expectedStartupHooks(readJson(opts.root, SETTINGS_PATH));
  } catch (err) {
    out.err(`preflight: ${err.message}`);
    return 1;
  }
  const args = ["-p", PROBE_PROMPT, "--output-format", "stream-json", "--verbose", "--include-hook-events", "--max-turns", "1"];
  if (typeof versions?.models?.mechanical === "string") args.push("--model", versions.models.mechanical);
  const probe = spawnSync(bin, args, { cwd: opts.root, env, encoding: "utf8", timeout: 180_000, maxBuffer: 32 * 1024 * 1024 });
  if (probe.error) {
    out.err(`preflight: probe did not run: ${probe.error.message}`);
    return 3;
  }
  const problems = judgeProbe(parseEvents(probe.stdout), { requireCommand: opts.requireCommand, expectedHooks });
  if (problems.length) {
    for (const p of problems) out.err(`preflight: probe: ${p}`);
    return 3;
  }
  if (!opts.quiet) out.log(`preflight: probe ok — ${opts.requireCommand} loaded, ${expectedHooks} SessionStart hook(s) fired`);
  return 0;
}

const invokedPath = () => {
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(process.argv[1]);
  }
};
if (process.argv[1] && import.meta.url === pathToFileURL(invokedPath()).href) {
  process.exitCode = main(process.argv.slice(2));
}
