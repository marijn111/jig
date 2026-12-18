#!/usr/bin/env node
/**
 * Grades a plan's Definition of Done on the current checkout — zero dependencies, node built-ins only.
 *
 *   node jig/bin/dod-run.mjs <plan.md> [--step N | --done-only [--done-from <plan.md>]] [--kinds value,spec,…]
 *     [--evidence-dir <dir>] [--timeout <s>] [--root <dir>] [--format=md|json|verdict]
 *
 * Every command runs as `bash -o pipefail -c <cmd>` from the repository root, one line at a time, under a
 * per-line timeout (900 s; 300 s with --step, so the Stop hook's own timeout is never exceeded).
 *   value:      GREEN when the last non-empty stdout line equals the literal.
 *   spec:       GREEN when the named path exists and the command exits 0.
 *   regression: GREEN when the command exits 0 (and prints the literal, if it carries one).
 *   presence:   run and recorded as INFO; never counts toward done.
 *   live:       never run; GREEN when the newest live-gate evidence (`results-*.json`) ran the spec file and
 *               it passed, RED when it ran and failed, UNPROVEN otherwise. On a checkout with a commit, the
 *               evidence must carry a `head` file naming that commit, with the same `+dirty-<diff hash>` suffix
 *               when tracked files differ from it; anything else is UNPROVEN.
 *   human:      listed as ATTENDED.
 * A value:/spec: line carried by a whole-tree verb, or a DoD item off the grammar, is INVALID and not run.
 * --done-only grades the lines of steps whose heading carries ✅ DONE, plus presence: and human: lines; the
 * rest are listed as PENDING. --done-from adds the steps another copy of the plan marks done, so a base
 * branch's contract is also graded for the steps a pull request completes.
 *
 * Live evidence is read from --evidence-dir, else jig.config.json `verify.liveEvidence`.
 *
 * Verdict: DOD_RED if any line is RED or INVALID; else DOD_UNPROVEN if any line is UNPROVEN or no line was
 * gradable; else DOD_GREEN. Exit codes: 0 green, 1 red, 3 unproven, 2 usage, read or config error.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULTS, configValue, loadConfig } from "./config-check.mjs";
import { KINDS, findRoot, lintPlan, parsePlan, wholeTreeVerb } from "./plan-lint.mjs";

export const DEFAULT_TIMEOUT_S = 900;
export const STEP_TIMEOUT_S = 300;
export const DEFAULT_EVIDENCE_DIR = DEFAULTS["verify.liveEvidence"];
export const GOT_CHARS = 120;
export const STATUSES = ["GREEN", "RED", "UNPROVEN", "ATTENDED", "INFO", "INVALID", "PENDING"];
export const EXIT = { DOD_GREEN: 0, DOD_RED: 1, DOD_UNPROVEN: 3 };

const GRADED = new Set(["GREEN", "RED", "UNPROVEN", "INVALID"]);
const HEAD_BYTES = 4096;
const TAIL_BYTES = 65536;
const EVIDENCE_CHARS = 600;
const RESULTS_FILE = /^results-.+\.json$/;
const STAMP_DIR = /^\d{8}T\d{6}Z$/;

const clip = (s, n = GOT_CHARS) => (s.length > n ? s.slice(0, n) : s);

const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]/g;

function lastLine(text) {
  const lines = text.replace(ANSI, "").split(/\r\n|\r|\n/).map(l => l.trimEnd()).filter(l => l.trim() !== "");
  return lines.length ? lines[lines.length - 1] : "";
}

function tail(text, n = EVIDENCE_CHARS) {
  const t = text.trimEnd();
  return t.length > n ? `…${t.slice(-n)}` : t;
}

/** Keeps the first HEAD_BYTES and the last TAIL_BYTES of a stream, so a chatty command cannot exhaust memory. */
function capture() {
  let head = "";
  let rest = "";
  let dropped = false;
  return {
    push(s) {
      if (head.length < HEAD_BYTES) {
        const room = HEAD_BYTES - head.length;
        head += s.slice(0, room);
        rest += s.slice(room);
      } else rest += s;
      if (rest.length > TAIL_BYTES * 2) {
        rest = rest.slice(-TAIL_BYTES);
        dropped = true;
      }
    },
    text() {
      if (rest.length > TAIL_BYTES) {
        rest = rest.slice(-TAIL_BYTES);
        dropped = true;
      }
      return dropped ? `${head}\n…\n${rest}` : head + rest;
    },
  };
}

const live = new Set();

function killGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
}

/** Kills every running command's process group; for a signal handler, so a killed run leaks no children. */
export function killRunning() {
  for (const pid of live) killGroup(pid);
  live.clear();
}

/**
 * Runs one command in its own process group; a timeout kills the whole group. Resolves at most `graceMs` after
 * bash exits (or the timeout fires), even if a stray process still holds the output pipes.
 */
export function runCommand(command, { cwd, timeoutMs, env = process.env, graceMs = 2000 }) {
  return new Promise(resolve => {
    const started = Date.now();
    const out = capture();
    const err = capture();
    let timedOut = false;
    let exit = null;
    let settled = false;
    let grace = null;
    let child;
    try {
      child = spawn("bash", ["-o", "pipefail", "-c", command], { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (error) {
      resolve({ code: null, signal: null, stdout: "", stderr: "", timedOut: false, error: error.message, durationMs: 0 });
      return;
    }
    if (child.pid) live.add(child.pid);
    const finish = (error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      if (child.pid) {
        killGroup(child.pid);
        live.delete(child.pid);
      }
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code: exit?.code ?? null, signal: exit?.signal ?? null, stdout: out.text(), stderr: err.text(), timedOut, error, durationMs: Date.now() - started });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killGroup(child.pid);
      grace ??= setTimeout(() => finish(), graceMs);
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", c => out.push(c));
    child.stderr.on("data", c => err.push(c));
    child.on("error", error => finish(error.message));
    child.on("exit", (code, signal) => {
      exit = { code, signal };
      clearTimeout(timer);
      if (child.pid) killGroup(child.pid);
      grace ??= setTimeout(() => finish(), graceMs);
    });
    child.on("close", () => finish());
  });
}

function outcome(res) {
  if (res.error) return `could not start: ${res.error}`;
  if (res.timedOut) return null;
  return res.signal ? `killed by ${res.signal}` : `exit ${res.code}`;
}

function commandEvidence(res) {
  const parts = [outcome(res) ?? `timed out after ${Math.round(res.durationMs / 1000)} s`];
  const stdout = tail(res.stdout);
  const stderr = tail(res.stderr);
  if (stdout) parts.push(`stdout: ${stdout}`);
  if (stderr) parts.push(`stderr: ${stderr}`);
  return parts.join("\n");
}

function failureGot(res, timeoutS) {
  if (res.timedOut) return `timed out after ${timeoutS} s`;
  const last = lastLine(res.stderr) || lastLine(res.stdout);
  return clip(last ? `${outcome(res)}: ${last.trim()}` : outcome(res));
}

/** Grades one static line against a command result. */
export function gradeCommand(line, res, { root, timeoutS }) {
  const base = { durationMs: res.durationMs, evidence: commandEvidence(res) };
  if (res.timedOut || res.error) return { ...base, status: line.kind === "presence" ? "INFO" : "RED", got: failureGot(res, timeoutS) };
  const exited = res.code === 0 && !res.signal;
  const printed = lastLine(res.stdout).trim();
  if (line.kind === "presence") return { ...base, status: "INFO", got: clip(exited ? printed || "exit 0" : failureGot(res, timeoutS)) };
  if (line.kind === "value") {
    if (printed === line.expected) return { ...base, status: "GREEN", got: clip(printed) };
    return { ...base, status: "RED", got: printed && exited ? clip(printed) : failureGot(res, timeoutS) };
  }
  if (line.kind === "spec") {
    const abs = path.resolve(root, line.path);
    if (!fs.existsSync(abs)) return { ...base, status: "RED", got: clip(`missing ${line.path}`) };
    return { ...base, status: exited ? "GREEN" : "RED", got: exited ? clip(printed || "exit 0") : failureGot(res, timeoutS) };
  }
  if (!exited) return { ...base, status: "RED", got: failureGot(res, timeoutS) };
  if (line.expected !== undefined && printed !== line.expected) return { ...base, status: "RED", got: clip(printed) };
  return { ...base, status: "GREEN", got: clip(printed || "exit 0") };
}

/**
 * The newest live-gate evidence: `results-*.json` directly in `dir`, else in its newest `<UTC stamp>/`
 * subdirectory. An older run never stands in for a newest run that wrote no results.
 */
function statKind(p) {
  try {
    const st = fs.statSync(p);
    return st.isDirectory() ? "dir" : st.isFile() ? "file" : null;
  } catch {
    return null;
  }
}

/** The commit a live-gate run served, from the `head` file the `verify.live` adapter writes beside the results. */
function evidenceHead(dir) {
  const file = path.join(dir, "head");
  if (statKind(file) !== "file") return null;
  return fs.readFileSync(file, "utf8").trim().split(/\s+/)[0] || null;
}

export function findEvidence(dir) {
  if (!dir || statKind(dir) !== "dir") return null;
  const resultsIn = d => fs.readdirSync(d).filter(f => RESULTS_FILE.test(f) && statKind(path.join(d, f)) === "file").sort().map(f => path.join(d, f));
  const direct = resultsIn(dir);
  if (direct.length) return { dir, files: direct, head: evidenceHead(dir) };
  const newest = fs.readdirSync(dir).filter(d => STAMP_DIR.test(d) && statKind(path.join(dir, d)) === "dir").sort().pop();
  if (!newest) return null;
  const stamp = path.join(dir, newest);
  return { dir: stamp, files: resultsIn(stamp), head: evidenceHead(stamp) };
}

const toPosix = p => p.split(path.sep).join("/").replace(/\\/g, "/");

function specMatches(spec, rootDir, file) {
  const want = toPosix(path.normalize(spec)).replace(/^\.\//, "");
  const f = toPosix(file).replace(/^\.\//, "");
  if (rootDir) {
    const full = toPosix(path.posix.join(toPosix(rootDir), f));
    return full === want || full.endsWith(`/${want}`);
  }
  return f === want || want.endsWith(`/${f}`);
}

/** Collects the tests a Playwright JSON report ran for one spec file. */
function testsForSpec(report, spec) {
  const rootDir = report?.config?.rootDir ?? null;
  const tests = [];
  const walk = (suite, file) => {
    const f = suite.file ?? file;
    if (f && specMatches(spec, rootDir, f)) {
      for (const s of suite.specs ?? []) for (const t of s.tests ?? []) tests.push({ title: s.title, status: t.status });
    }
    for (const child of suite.suites ?? []) walk(child, f);
  };
  for (const suite of report?.suites ?? []) walk(suite, null);
  return tests;
}

const shortSha = sha => sha.replace(/^([0-9a-f]{12})[0-9a-f]+/, "$1");

/** Grades a `live:` line from live-gate evidence. Never runs the spec. `head` is the commit being graded. */
export function gradeLive(line, evidence, opts) {
  const { root } = opts;
  const head = opts.head ?? null;
  const base = { durationMs: 0 };
  if (!evidence) return { ...base, status: "UNPROVEN", got: "no live-gate evidence", evidence: null };
  if (head && !evidence.head) {
    return { ...base, status: "UNPROVEN", got: "the live-gate evidence names no commit (no head file)", evidence: displayPath(root, evidence.dir) };
  }
  if (evidence.head && evidence.head !== head) {
    return { ...base, status: "UNPROVEN", got: `the live-gate evidence is for ${shortSha(evidence.head)}, not ${head ? shortSha(head) : "this tree"}`, evidence: displayPath(root, evidence.dir) };
  }
  if (!evidence.files.length) return { ...base, status: "UNPROVEN", got: "the newest live-gate run wrote no results", evidence: displayPath(root, evidence.dir) };
  const tests = [];
  const used = [];
  const unreadable = [];
  for (const file of evidence.files) {
    let report;
    try {
      report = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      unreadable.push(displayPath(root, file));
      continue;
    }
    const found = testsForSpec(report, line.path);
    if (found.length) used.push(displayPath(root, file));
    tests.push(...found);
  }
  const ran = tests.filter(t => t.status !== "skipped");
  const failed = ran.filter(t => t.status === "unexpected");
  const where = used.length ? used.join(", ") : evidence.files.map(f => displayPath(root, f)).join(", ");
  const note = unreadable.length ? ` (unreadable: ${unreadable.join(", ")})` : "";
  if (failed.length) return { ...base, status: "RED", got: clip(`${failed.length} of ${ran.length} failed: ${failed[0].title}`), evidence: where + note };
  if (!ran.length) return { ...base, status: "UNPROVEN", got: tests.length ? `all ${tests.length} skipped` : `${line.path} did not run`, evidence: where + note };
  return { ...base, status: "GREEN", got: `${ran.length} passed`, evidence: where + note };
}

const STEP_OF = / · step (\d+)$/;
const KIND_OF = /^- \[[ xX]\] ([a-z]+):/;

/** The DoD items of a plan in document order: parsed lines plus grammar-invalid ones. */
export function collectLines(text, { root }) {
  const result = lintPlan(text, { root });
  const raw = text.split(/\r?\n/);
  const items = result.dod.map(d => ({ ...d }));
  for (const f of result.findings) {
    if (f.rule !== "dod-grammar") continue;
    const src = raw[f.line - 1]?.trim() ?? "";
    const step = STEP_OF.exec(src);
    const kind = KIND_OF.exec(src);
    items.push({ kind: kind && KINDS.includes(kind[1]) ? kind[1] : null, command: src, line: f.line, step: step ? Number(step[1]) : undefined, invalid: f.message });
  }
  items.sort((a, b) => a.line - b.line);
  const hasDod = /^## Definition of Done\s*$/m.test(text);
  if (hasDod && !parsePlan(text).chapters.some(c => c.key === "dod")) throw new Error("the plan's only `## Definition of Done` heading is inside a code fence");
  return { items: items.map((d, i) => ({ id: `D${i + 1}`, ...d })), steps: result.steps, hasDod };
}

function row(item, fields) {
  return {
    id: item.id,
    kind: item.kind,
    status: fields.status,
    command: item.kind === "live" || item.kind === "human" ? null : item.command ?? null,
    expected: item.expected ?? item.path ?? item.task ?? null,
    got: fields.got ?? null,
    durationMs: fields.durationMs ?? 0,
    evidence: fields.evidence ?? null,
    line: item.line,
    step: item.step ?? null,
    why: item.why ?? null,
  };
}

/**
 * Steps whose `### Step N` heading carries ✅ DONE, read leniently: a heading plan-lint cannot parse (a hyphen
 * for the em dash, say) still counts, because a wider set only grades more lines and so fails closed.
 */
export function looselyDone(text) {
  return [...text.matchAll(/^### Step (\d+)\b.*✅ ?(?:\*\*)?DONE/gm)].map(m => Number(m[1]));
}

/** jig.config.json `verify.liveEvidence`; the default when the config cannot be read or names no path. */
export function configuredEvidenceDir(root) {
  try {
    const dir = configValue(loadConfig(root), "verify.liveEvidence");
    if (typeof dir === "string" && dir && !path.isAbsolute(dir) && !dir.split(/[\\/]/).includes("..")) return dir;
  } catch {
    // An unreadable config grades live lines against the default directory; config-check reports the config.
  }
  return DEFAULT_EVIDENCE_DIR;
}

/** Grades a plan. Returns the JSON report; `run` is injectable for tests. */
export async function gradePlan(text, opts) {
  const { root, step = null, doneOnly = false, alsoDone = [], kinds = null, evidenceDir = null, timeoutS, planLabel = null, run = runCommand } = opts;
  const { items, steps, hasDod } = collectLines(text, { root });
  if (!hasDod) throw new Error("the plan has no `## Definition of Done` chapter — nothing to grade");
  if (step !== null && !steps.some(s => s.n === step)) throw new Error(`the plan has no Step ${step}`);
  const done = new Set([...steps.filter(s => s.done).map(s => s.n), ...(doneOnly ? looselyDone(text) : []), ...alsoDone]);
  const limit = timeoutS ?? (step !== null ? STEP_TIMEOUT_S : DEFAULT_TIMEOUT_S);
  const head = gitHead(root);
  const liveHead = items.some(i => i.kind === "live") && (!kinds || kinds.includes("live")) ? treeHead(root, head) : null;
  let evidence;
  const evidenceFor = () => (evidence ??= { found: findEvidence(evidenceDir ? path.resolve(root, evidenceDir) : path.join(root, configuredEvidenceDir(root))) }).found;

  const lines = [];
  for (const item of items) {
    if (kinds && !kinds.includes(item.kind) && !(item.invalid && item.kind === null)) continue;
    if (step !== null && item.step !== undefined && item.step !== step) continue;
    if (step !== null && item.step === undefined && !item.invalid) continue;
    if (item.invalid) {
      lines.push(row(item, { status: "INVALID", got: clip(item.invalid) }));
      continue;
    }
    if (item.kind === "human") {
      lines.push(row(item, { status: "ATTENDED" }));
      continue;
    }
    const verb = item.kind === "value" || item.kind === "spec" ? wholeTreeVerb(item.command) : null;
    if (verb) {
      lines.push(row(item, { status: "INVALID", got: `whole-tree verb \`${verb}\` grades the tree, not the claim` }));
      continue;
    }
    if (doneOnly && item.kind !== "presence" && !done.has(item.step)) {
      lines.push(row(item, { status: "PENDING" }));
      continue;
    }
    if (item.kind === "live") {
      lines.push(row(item, gradeLive(item, evidenceFor(), { root, head: liveHead })));
      continue;
    }
    const res = await run(item.command, { cwd: root, timeoutMs: limit * 1000 });
    lines.push(row(item, gradeCommand(item, res, { root, timeoutS: limit })));
  }

  const counts = Object.fromEntries(STATUSES.map(s => [s, lines.filter(l => l.status === s).length]));
  const graded = lines.filter(l => GRADED.has(l.status)).length;
  let verdict = "DOD_GREEN";
  if (counts.RED || counts.INVALID) verdict = "DOD_RED";
  else if (counts.UNPROVEN || !graded) verdict = "DOD_UNPROVEN";
  return {
    plan: planLabel,
    step,
    doneOnly,
    head,
    evidenceDir: evidence?.found ? displayPath(root, evidence.found.dir) : null,
    evidenceHead: evidence?.found?.head ?? null,
    lines,
    counts,
    graded,
    verdict,
  };
}

function displayPath(root, abs) {
  const rel = path.relative(root, abs);
  return rel === "" ? "." : rel.startsWith("..") || path.isAbsolute(rel) ? abs : rel;
}

/** The graded tree named as the `verify.live` adapter names a served one: the commit, plus `+dirty-<diff hash>`. */
export function treeHead(root, head) {
  if (!head) return null;
  const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: root, encoding: "utf8" });
  if (status.status === 0 && !status.stdout.trim()) return head;
  const diff = spawnSync("git", ["diff", "HEAD", "--binary"], { cwd: root, maxBuffer: 1 << 30 });
  const hash = diff.status === 0 ? spawnSync("git", ["hash-object", "--stdin"], { cwd: root, input: diff.stdout, encoding: "utf8" }) : null;
  return `${head}+dirty-${hash?.status === 0 ? hash.stdout.trim().slice(0, 12) : "unknown"}`;
}

export function gitHead(root) {
  const res = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() : null;
}

export function cell(value) {
  if (value === null || value === undefined || value === "") return "";
  const s = String(value).replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
  const runs = s.match(/`+/g);
  if (!runs) return `\`${s}\``;
  const fence = "`".repeat(Math.max(...runs.map(r => r.length)) + 1);
  return `${fence} ${s} ${fence}`;
}

export const ICON = { GREEN: "✅", RED: "❌", UNPROVEN: "❔", ATTENDED: "👤", INFO: "ℹ️", INVALID: "⛔", PENDING: "⏳" };

/** The markdown table the PR body embeds. */
export function renderMarkdown(report) {
  const scope = report.step !== null ? ` — Step ${report.step}` : report.doneOnly ? " — done steps" : "";
  const out = [`**Definition of Done${scope}: ${report.verdict}**`, ""];
  out.push("| # | Step | Kind | Status | Check | Expected | Got |", "| --- | --- | --- | --- | --- | --- | --- |");
  for (const l of report.lines) {
    out.push(`| ${l.id} | ${l.step ?? ""} | ${l.kind ?? "?"} | ${ICON[l.status]} ${l.status} | ${cell(l.command)} | ${cell(l.expected)} | ${cell(l.got)} |`);
  }
  const tally = STATUSES.filter(s => report.counts[s]).map(s => `${report.counts[s]} ${s}`).join(" · ");
  out.push("", `${tally || "no lines"}${report.head ? ` — graded at \`${report.head.slice(0, 12)}\`` : ""}${report.evidenceDir ? `, live evidence \`${report.evidenceDir}\`` : ""}`);
  return out.join("\n");
}

export function parseArgs(argv) {
  const opts = { plan: null, root: null, step: null, doneOnly: false, doneFrom: null, kinds: null, evidenceDir: null, timeoutS: null, format: "md" };
  const value = (a, k) => {
    const v = argv[k];
    if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
    return v;
  };
  for (let k = 0; k < argv.length; k++) {
    let a = argv[k];
    let inline = null;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq !== -1) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const take = () => inline ?? value(a, ++k);
    if (a === "--done-only") {
      if (inline !== null) throw new Error("--done-only takes no value");
      opts.doneOnly = true;
    }
    else if (a === "--done-from") opts.doneFrom = path.resolve(take());
    else if (a === "--format") {
      opts.format = take();
      if (!["md", "json", "verdict"].includes(opts.format)) throw new Error(`unknown format: ${opts.format}`);
    } else if (a === "--step") {
      const v = take();
      if (!/^\d+$/.test(v) || Number(v) < 1) throw new Error(`--step needs a step number, got ${v}`);
      opts.step = Number(v);
    } else if (a === "--kinds") {
      const list = take().split(",").map(s => s.trim()).filter(Boolean);
      const bad = list.filter(s => !KINDS.includes(s));
      if (!list.length || bad.length) throw new Error(`--kinds takes ${KINDS.join(",")}${bad.length ? ` (unknown: ${bad.join(", ")})` : ""}`);
      opts.kinds = list;
    } else if (a === "--evidence-dir") opts.evidenceDir = path.resolve(take());
    else if (a === "--timeout") {
      const v = take();
      if (!/^\d+$/.test(v) || Number(v) < 1) throw new Error(`--timeout needs whole seconds, got ${v}`);
      opts.timeoutS = Number(v);
    } else if (a === "--root") opts.root = path.resolve(take());
    else if (a.startsWith("-")) throw new Error(`unknown argument: ${argv[k]}`);
    else if (opts.plan) throw new Error(`one plan at a time (got ${opts.plan} and ${a})`);
    else opts.plan = a;
  }
  if (opts.step !== null && opts.doneOnly) throw new Error("--step and --done-only are exclusive");
  if (opts.doneFrom && !opts.doneOnly) throw new Error("--done-from needs --done-only");
  if (!opts.plan) throw new Error("usage: dod-run.mjs <plan.md> [--step N | --done-only [--done-from <plan.md>]] [--kinds value,spec,…] [--evidence-dir <dir>] [--timeout <s>] [--root <dir>] [--format=md|json|verdict]");
  return opts;
}

export async function main(argv, out = { log: console.log, err: console.error }, deps = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    out.err(`dod-run: ${err.message}`);
    return 2;
  }
  const planPath = path.resolve(opts.plan);
  const root = opts.root ?? findRoot(path.dirname(planPath));
  let report;
  try {
    let alsoDone = [];
    if (opts.doneFrom) {
      if (!fs.existsSync(opts.doneFrom)) throw new Error(`--done-from: ${path.relative(process.cwd(), opts.doneFrom) || opts.doneFrom} not found`);
      const other = fs.readFileSync(opts.doneFrom, "utf8");
      alsoDone = [...lintPlan(other, { root }).steps.filter(s => s.done).map(s => s.n), ...looselyDone(other)];
    }
    report = await gradePlan(fs.readFileSync(planPath, "utf8"), { ...opts, alsoDone, root, planLabel: opts.plan, run: deps.run });
  } catch (err) {
    const message = err.code === "ENOENT" ? `${opts.plan} not found` : err.message;
    out.err(`dod-run: ${message}`);
    if (opts.format === "verdict") out.log("DOD_ERROR");
    if (opts.format === "json") out.log(JSON.stringify({ plan: opts.plan, step: opts.step, verdict: "DOD_ERROR", error: message }, null, 2));
    return 2;
  }
  if (opts.format === "json") out.log(JSON.stringify(report, null, 2));
  else if (opts.format === "md") out.log(renderMarkdown(report));
  else {
    for (const l of report.lines) {
      if (l.status === "RED" || l.status === "INVALID" || l.status === "UNPROVEN") out.err(`${opts.plan}:${l.line}: [${l.status}] ${l.kind ?? "?"}: ${l.command ?? l.expected} — got: ${l.got ?? ""}`);
    }
    if (!report.graded) out.err(`dod-run: no gradable line${report.step !== null ? ` for Step ${report.step}` : ""}`);
    out.log(report.verdict);
  }
  return EXIT[report.verdict];
}

const invokedPath = () => {
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(process.argv[1]);
  }
};
if (process.argv[1] && import.meta.url === pathToFileURL(invokedPath()).href) {
  for (const [sig, n] of [["SIGTERM", 15], ["SIGINT", 2], ["SIGHUP", 1]]) {
    process.on(sig, () => {
      killRunning();
      process.exit(128 + n);
    });
  }
  main(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}
