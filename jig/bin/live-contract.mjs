#!/usr/bin/env node
/**
 * Checks a `verify.live` command against jig's live contract (the header of jig/live/kit.sh) by running it the way
 * the live-gate does — zero dependencies, node built-ins only.
 *
 *   node jig/bin/live-contract.mjs [--root <dir>] [--command "<cmd>"] [--profile <p>] [--timeout <s>] [--format=text|json|verdict]
 *
 * Runs `<cmd> --identifier ci0k<random> --serve build --profile <p> --evidence-dir <tmp>` in the root, judges its last
 * verdict line, its exit code and, for a pass, the evidence dod-run would grade, then always runs `<cmd> --teardown`
 * with the same identifier, after the run's whole process group is gone. The command defaults to jig.config.json
 * `verify.live` and the profile to `verify.liveProfile`. It runs for real: point --command at a stub to check the
 * plumbing without deploying.
 *
 * Verdict: CONTRACT_OK (the run kept the contract, whatever its verdict), CONTRACT_BROKEN.
 * Exit codes: 0 kept, 1 broken, 2 usage or config error, 130 interrupted.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { configValue, loadConfig } from "./config-check.mjs";
import { findEvidence, gitHead, treeHead } from "./dod-run.mjs";

export const VERDICT_EXIT = { PASS: 0, "PASS(hotswap)": 0, FAIL: 1, BLOCKED: 2, UNVERIFIED: 3 };
const LINE = /^LIVE_VERIFY: (\S+) — (\S.*)$/;
const STAMP = /^\d{8}T\d{6}Z$/;
const HEAD = /^(?:[0-9a-f]{40}|[0-9a-f]{64})(?:\+dirty-(?:[0-9a-f]{12}|unknown))?$/;

const clip = s => (s.length > 160 ? `${s.slice(0, 159)}…` : s);
const quote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
const lastVerdictLine = stdout => stdout.split(/\r?\n/).filter(l => l.startsWith("LIVE_VERIFY:")).at(-1);

/** A throwaway identifier of its own for each run, so two checks never tear down each other's environment. */
export const contractId = () => `ci0k${crypto.randomBytes(3).toString("hex")}`;

/**
 * `{ verdict, problems }` for one run: its stdout, exit code (null when killed), the --evidence-dir it was given,
 * and the commit the checkout serves after the run (`<sha>` or `<sha>+dirty-<hash>`, as dod-run names it).
 * @param {{ stdout: string, code: number | null, evidenceDir?: string | null, servedHead?: string | null }} run
 */
export function judgeRun({ stdout, code, evidenceDir = null, servedHead = null }) {
  const problems = [];
  const last = lastVerdictLine(stdout);
  if (code === null) problems.push("the command was killed or ran past its timeout");
  if (!last) return { verdict: null, problems: [...problems, "stdout has no `LIVE_VERIFY: <verdict> — <reason>` line"] };
  const m = LINE.exec(last);
  if (!m) return { verdict: null, problems: [...problems, `the last verdict line is not \`LIVE_VERIFY: <verdict> — <reason>\`: ${clip(last)}`] };
  const verdict = m[1];
  if (!Object.hasOwn(VERDICT_EXIT, verdict)) return { verdict, problems: [...problems, `${verdict} is not a verdict (${Object.keys(VERDICT_EXIT).join(", ")})`] };
  if (code !== null && code !== VERDICT_EXIT[verdict]) problems.push(`it exited ${code} for ${verdict}, which exits ${VERDICT_EXIT[verdict]}`);
  if (VERDICT_EXIT[verdict] !== 0) return { verdict, problems };
  const stamps = evidenceDir && fs.existsSync(evidenceDir) ? fs.readdirSync(evidenceDir).filter(d => STAMP.test(d) && fs.statSync(path.join(evidenceDir, d)).isDirectory()) : [];
  if (stamps.length !== 1) return { verdict, problems: [...problems, `a pass copies exactly one <UTC stamp>/ directory to --evidence-dir; it copied ${stamps.length}`] };
  const evidence = findEvidence(evidenceDir);
  if (!evidence?.files.length) problems.push(`${stamps[0]}/ holds no results-*.json file`);
  for (const file of evidence?.files ?? []) {
    let report = null;
    try {
      report = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      problems.push(`${path.basename(file)} does not parse as JSON`);
      continue;
    }
    if (!Array.isArray(report?.suites)) problems.push(`${path.basename(file)} is not a Playwright JSON report (no \`suites\` array), so dod-run cannot grade a live: line from it`);
  }
  if (!evidence?.head) problems.push(`${stamps[0]}/ has no head file naming the served commit`);
  else if (!HEAD.test(evidence.head)) problems.push(`${stamps[0]}/head is not <sha> or <sha>+dirty-<hash>: ${clip(evidence.head)}`);
  else if (servedHead && evidence.head !== servedHead) problems.push(`${stamps[0]}/head names ${evidence.head}, but the checkout serves ${servedHead}`);
  return { verdict, problems };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Signals process group `pid`; false once the group is empty. */
function signalGroup(pid, sig) {
  try {
    process.kill(-pid, sig);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** Ends what is left of group `pid`: SIGTERM, then SIGKILL after `graceMs`, returning once the group is empty. */
async function endGroup(pid, graceMs = 10_000) {
  if (!signalGroup(pid, 0)) return;
  signalGroup(pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (signalGroup(pid, 0)) {
    if (Date.now() > deadline) signalGroup(pid, "SIGKILL");
    if (Date.now() > deadline + 5_000) return;
    await sleep(100);
  }
}

/**
 * `bash -c cmd` in a process group of its own: `{ code, stdout, stderr }`, resolved only once nothing in the group is
 * left, so no part of a run outlives it. The timeout or the signal ends the group early, and `code` is then null.
 */
function runShell(cmd, { cwd, env, timeoutS, signal = null }) {
  return new Promise(resolve => {
    const child = spawn("bash", ["-c", cmd], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let stopped = false;
    child.stdout.setEncoding("utf8").on("data", d => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", d => (stderr += d));
    const stop = () => {
      stopped = true;
      signalGroup(child.pid, "SIGTERM");
    };
    const timer = setTimeout(stop, timeoutS * 1000);
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
    child.on("error", e => (stderr += `${e.message}\n`));
    child.on("close", async code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (child.pid) await endGroup(child.pid);
      resolve({ code: stopped ? null : code, stdout, stderr });
    });
  });
}

/**
 * Runs `command` as the live-gate would, then its teardown, and judges both:
 * `{ ok, id, verdict, reason, problems, stderrTail }`.
 * @param {{ root: string, command: string, profile: string, timeoutS?: number, env?: Record<string, string | undefined>, id?: string, signal?: AbortSignal | null }} args
 */
export async function checkContract({ root, command, profile, timeoutS = 5400, env = process.env, id = contractId(), signal = null }) {
  const evidence = fs.mkdtempSync(path.join(os.tmpdir(), "jig-live-contract-"));
  let judged = { verdict: null, problems: [] };
  let live = { code: null, stdout: "", stderr: "" };
  try {
    live = await runShell(`${command} --identifier ${id} --serve build --profile ${quote(profile)} --evidence-dir ${quote(evidence)}`, { cwd: root, env, timeoutS, signal });
    judged = judgeRun({ stdout: live.stdout, code: live.code, evidenceDir: evidence, servedHead: treeHead(root, gitHead(root)) });
  } catch (e) {
    judged.problems.push(`the check itself failed: ${e.message}`);
  } finally {
    const down = await runShell(`${command} --teardown --identifier ${id}`, { cwd: root, env, timeoutS: Math.min(timeoutS, 900) });
    if (down.code !== 0) judged.problems.push(`\`--teardown --identifier ${id}\` exited ${down.code ?? "killed"}; it must exit 0, also when there is nothing to tear down`);
    fs.rmSync(evidence, { recursive: true, force: true });
  }
  const reason = LINE.exec(lastVerdictLine(live.stdout) ?? "")?.[2] ?? null;
  const ok = judged.problems.length === 0;
  return { ok, id, verdict: judged.verdict, reason, problems: judged.problems, stderrTail: ok || !live.stderr.trim() ? [] : live.stderr.trimEnd().split("\n").slice(-20) };
}

export function parseArgs(argv) {
  const opts = { root: process.cwd(), command: null, profile: null, timeoutS: 5400, format: "text" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--root") opts.root = path.resolve(value());
    else if (a === "--command") opts.command = value();
    else if (a === "--profile") opts.profile = value();
    else if (a === "--timeout") opts.timeoutS = Number(value());
    else if (a.startsWith("--format=")) opts.format = a.slice("--format=".length);
    else throw new Error(`unknown argument ${a}`);
  }
  if (!["text", "json", "verdict"].includes(opts.format)) throw new Error(`--format must be text, json or verdict`);
  if (!Number.isInteger(opts.timeoutS) || opts.timeoutS < 1 || opts.timeoutS > 2_000_000) throw new Error("--timeout must be a whole number of seconds, at most 2000000");
  return opts;
}

export async function main(argv, { out = console.log, err = console.error, env = process.env } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
    const config = opts.command && opts.profile ? null : loadConfig(opts.root);
    opts.command ??= configValue(config, "verify.live");
    opts.profile ??= configValue(config, "verify.liveProfile");
    if (typeof opts.command !== "string" || !opts.command.trim()) throw new Error("no --command, and jig.config.json names no verify.live");
    if (typeof opts.profile !== "string" || !opts.profile) throw new Error("no --profile, and jig.config.json names no verify.liveProfile");
  } catch (e) {
    err(`live-contract: ${e.message}`);
    if (opts?.format === "verdict") out("CONTRACT_ERROR");
    return 2;
  }
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const s of signals) process.on(s, interrupt);
  let result;
  try {
    result = await checkContract({ root: opts.root, command: opts.command, profile: opts.profile, timeoutS: opts.timeoutS, env, signal: abort.signal });
  } finally {
    for (const s of signals) process.off(s, interrupt);
  }
  if (opts.format === "json") out(JSON.stringify(result, null, 2));
  else if (opts.format === "verdict") {
    out(result.ok ? "CONTRACT_OK" : "CONTRACT_BROKEN");
    for (const p of result.problems) err(`live-contract: ${p}`);
  } else {
    const unchecked = result.ok && result.verdict && VERDICT_EXIT[result.verdict] !== 0 ? "; evidence not checked, it is not a pass" : "";
    out(`live-contract: ${result.ok ? "kept" : "broken"} (verdict ${result.verdict ?? "none"}${result.reason ? ` — ${result.reason}` : ""}${unchecked})`);
    for (const p of result.problems) out(`  - ${p}`);
    if (result.stderrTail.length) out(`  stderr, last lines:\n${result.stderrTail.map(l => `    ${l}`).join("\n")}`);
  }
  if (abort.signal.aborted) return 130;
  return result.ok ? 0 : 1;
}

const invokedPath = () => {
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(process.argv[1]);
  }
};
if (process.argv[1] && import.meta.url === pathToFileURL(invokedPath()).href) main(process.argv.slice(2)).then(code => (process.exitCode = code));
