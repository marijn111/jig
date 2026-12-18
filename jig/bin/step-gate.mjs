#!/usr/bin/env node
/**
 * The orchestrator's termination check for one step — zero dependencies, node built-ins only.
 *
 *   node jig/bin/step-gate.mjs --plan <rel> --step N [--root <dir>] [--config-dir <dir>] [--sessions <id,…>]
 *     [--timeout <s>] [--since <commit>]
 *
 * Run by the orchestrator (jig.config.json `ci.driver`) from its pinned copy of jig/bin after a session printed its DONE
 * sentinel, so the check is not the one the session ran under. A step is done when all three hold:
 *   dod      this step's static DoD lines (value, spec, regression, presence), graded here, are DOD_GREEN, or the
 *            step owns no static line, or the plan has no `## Definition of Done` chapter;
 *   hook     the done-gate's record `.anvil-runs/<slug>/dod/step-<N>.json`, when the session left one, says
 *            DOD_GREEN, or owns no static line, or names a plan with no Definition of Done (its decision alone
 *            never counts);
 *   reviews  reviewStatus() on the current tree lets the step end; every acceptable verdict it counts traces to a
 *            subagent transcript, `<config-dir>/projects/<any>/<session>/subagents/[workflows/<run>/]agent-<id>.jsonl`, of the
 *            same session, agent and agent type, with a message that ended on that verdict with as many blockers;
 *            for each counted reviewer, at least one of those messages is newer than every reviewed file
 *            (TREE_EXCLUDES and the plan left out); and every refusal a reviewer run of the step's sessions
 *            (--sessions) gave is answered by a later passing verdict of the same agent from a run started after it
 *            (or a later message of the same run), with a reviewed file or directory changed after the refusal.
 * A plan with no Definition of Done predates the contract: no line is graded and no review is required.
 *
 * Writes the record back to `.anvil-runs/<slug>/dod/step-<N>.json`: this grade, the done-gate's `gate` and verdict
 * as `hookGate` / `hookVerdict`, `termination: { decision: done|blocked, problems, reviews, at }`, the reviewed
 * `tree`, and `--since` (the step's start) as `since`, for cross-review.mjs.
 * Prints `{ ok, problems, dod, reviews }` as JSON. Exit codes: 0 done, 1 not done, 2 usage or read error.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { STATIC_KINDS, slugOf } from "./dod-stop-gate.mjs";
import { gradePlan, collectLines, STEP_TIMEOUT_S, killRunning } from "./dod-run.mjs";
import { REVIEWERS, REVIEW_AGENTS, VERDICTS, acceptable, agentName, entryText, parseVerdict, readArtifacts, reviewStatus, startedAt, treeExcludes, treeState } from "./review-artifact.mjs";

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const NO_STATIC = /owns no static DoD line/;
const NO_DOD = /has no Definition of Done/;
const EXCLUDED_REFUSAL = "the plan and the step fragments are not reviewed files, so a refusal about them clears only together with a change to a reviewed file, or is escalated";

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function dodFile(root, plan, step) {
  return path.join(root, ".anvil-runs", slugOf(plan), "dod", `step-${step}.json`);
}

function describe(line) {
  return `${line.id} (line ${line.line}) ${line.kind ?? "?"}: \`${line.command ?? line.expected ?? ""}\` — got: ${line.got ?? ""}`;
}

/** `{ report, problems, note }` for this step's static DoD lines on the checkout at `root`. */
export async function gradeStep(root, plan, step, { timeoutS = STEP_TIMEOUT_S, run } = {}) {
  const text = fs.readFileSync(path.resolve(root, plan), "utf8");
  if (!collectLines(text, { root }).hasDod) return { report: null, problems: [], note: `${plan} has no Definition of Done; nothing to grade` };
  let report;
  try {
    report = await gradePlan(text, { root, step, kinds: STATIC_KINDS, timeoutS, planLabel: plan, run });
  } catch (e) {
    return { report: null, problems: [`dod-run could not grade Step ${step} of ${plan}: ${e.message}`], note: null };
  }
  const bad = report.lines.filter(l => l.status === "RED" || l.status === "INVALID" || l.status === "UNPROVEN");
  const problems = bad.map(l => `DoD ${l.status} for Step ${step}: ${describe(l)}`);
  if (!problems.length && report.graded && report.verdict !== "DOD_GREEN") problems.push(`DoD ${report.verdict} for Step ${step}`);
  return { report, problems, note: report.graded ? null : `Step ${step} owns no static DoD line to grade` };
}

/** The problem with the done-gate's record, or null when it is absent or lets the step be done. */
export function hookProblem(record, step) {
  if (record === null) return null;
  if (!record || typeof record !== "object") return `the done-gate's record for Step ${step} is not a JSON object`;
  const note = typeof record.gate?.note === "string" ? record.gate.note : "";
  if (record.verdict === "DOD_GREEN") return null;
  if (record.graded === 0 && NO_STATIC.test(note)) return null;
  if (!("verdict" in record) && NO_DOD.test(note)) return null;
  const why = record.gate?.reason ?? note ?? "";
  return `the session's done-gate left Step ${step} at ${record.verdict ?? "no verdict"}${record.gate?.decision ? ` (decision: ${record.gate.decision})` : ""}${why ? `: ${String(why).slice(0, 200)}` : ""}`;
}

/** The subagent transcript directories of `session`: `…/<session>/subagents/` and the `workflows/<run>/` ones under it. */
export function subagentDirs(configDir, session) {
  const projects = path.join(configDir, "projects");
  let dirs;
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    return [];
  }
  const out = [];
  for (const d of dirs) {
    const sub = path.join(projects, d, session, "subagents");
    if (!fs.existsSync(sub)) continue;
    out.push(sub);
    try {
      for (const w of fs.readdirSync(path.join(sub, "workflows"))) out.push(path.join(sub, "workflows", w));
    } catch {}
  }
  return out;
}

function transcriptFor(configDir, session, agentId) {
  for (const dir of subagentDirs(configDir, session)) {
    const file = path.join(dir, `agent-${agentId}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/** The parsed verdict of every assistant message in a subagent transcript of `session` / `agentId`, oldest first. */
function transcriptVerdicts(file, session, agentId) {
  const out = [];
  for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
    let e;
    try {
      e = JSON.parse(raw);
    } catch {
      continue;
    }
    if (e?.type !== "assistant" || e.sessionId !== session || e.agentId !== agentId) continue;
    const parsed = parseVerdict(entryText(e));
    if (VERDICTS.includes(parsed.verdict)) out.push({ ...parsed, at: typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN });
  }
  return out;
}

/**
 * `{ problem, at }` for an artifact: `problem` says why it cannot be traced to the subagent run it claims (null when it
 * can), `at` is the time of the newest transcript message that ended on its verdict with as many blockers.
 */
export function traceVerdict(artifact, configDir) {
  const name = path.basename(artifact.file ?? "?");
  const { session, agentId } = artifact;
  const fail = problem => ({ problem, at: null });
  if (typeof session !== "string" || !SAFE_ID.test(session) || typeof agentId !== "string" || !SAFE_ID.test(agentId)) {
    return fail(`${name} names no usable session and agent id`);
  }
  const file = transcriptFor(configDir, session, agentId);
  if (!file) return fail(`${name}: no subagent transcript agent-${agentId}.jsonl under ${path.join(configDir, "projects")}/*/${session}/subagents/`);
  const meta = readJson(file.replace(/\.jsonl$/, ".meta.json"));
  if (meta && typeof meta.agentType === "string" && agentName(meta.agentType) !== artifact.agent) {
    return fail(`${name}: the transcript is a ${meta.agentType} run, not ${artifact.agent}`);
  }
  let said;
  try {
    said = transcriptVerdicts(file, session, agentId);
  } catch (e) {
    return fail(`${name}: the transcript cannot be read (${e.message})`);
  }
  const blockers = Array.isArray(artifact.blockers) ? artifact.blockers.length : -1;
  const match = said.filter(v => v.verdict === artifact.verdict && (v.blockers?.length ?? 0) === blockers).pop();
  if (!match) return fail(`${name}: no message in the ${artifact.agent} transcript ends on a ${artifact.verdict} verdict with ${blockers} blocker(s)`);
  if (Number.isNaN(match.at)) return fail(`${name}: the ${artifact.agent} transcript message carrying the verdict has no timestamp`);
  return { problem: null, at: match.at };
}

/** Why `artifact` cannot be traced to the subagent run it claims, or null when it can. */
export function provenanceProblem(artifact, configDir) {
  return traceVerdict(artifact, configDir).problem;
}

/**
 * The paths a review covers — tracked and untracked, ignored files and TREE_EXCLUDES (plus the plan) left out — as
 * `[{ rel, mtimeMs, ctimeMs }]`, followed by the directories that hold them or lost one (deleted since `since` on the
 * first-parent line, in the index or in the working tree) as `[{ rel, dir: true, mtimeMs }]`, so a change can be named.
 */
export function reviewedFiles(root, plan, since = null) {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8" }).stdout?.trim();
  if (!top) return [];
  if (since !== null && !/^[0-9a-f]{7,64}$/.test(since)) throw new Error(`${since} is not a commit id`);
  const excludes = treeExcludes(root, plan, top).map(p => `:(top,exclude,literal)${p}`);
  const paths = (args, what) => {
    const res = spawnSync("git", [...args, "--", ".", ...excludes], { cwd: top, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (res.status !== 0) throw new Error(`${what} failed in ${top}${res.stderr?.trim() ? `: ${res.stderr.trim().slice(0, 200)}` : ""}`);
    return res.stdout.split("\0").filter(Boolean);
  };
  const listed = new Set(paths(["ls-files", "-z", "-co", "--exclude-standard"], "git ls-files"));
  const deleted = ["--no-renames", "--diff-filter=D", "--name-only", "-z"];
  const gone = [
    ...(since === null ? [] : paths(["log", "--first-parent", ...deleted, "--format=", `${since}..HEAD`], "git log")),
    ...paths(["diff", "--cached", ...deleted], "git diff --cached"),
    ...paths(["diff", ...deleted], "git diff"),
  ];
  const out = [];
  const dirs = new Set();
  for (const rel of new Set([...listed, ...gone])) {
    for (let d = path.posix.dirname(rel); ; d = path.posix.dirname(d)) {
      dirs.add(d);
      if (d === ".") break;
    }
    if (!listed.has(rel)) continue;
    try {
      const st = fs.lstatSync(path.join(top, rel));
      out.push({ rel, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs });
    } catch {}
  }
  for (const rel of dirs) {
    try {
      out.push({ rel: rel === "." ? "./" : `${rel}/`, dir: true, mtimeMs: fs.statSync(path.join(top, rel)).mtimeMs });
    } catch {}
  }
  return out;
}

/**
 * The reviewer runs of `sessions` that ended a message on a parsed verdict: `[{ agent, agentId, session, started, said }]`,
 * `said` being every such message (`{ verdict, blockers, at }`, oldest first) and `started` the transcript's first timestamp.
 */
export function reviewerRuns(configDir, sessions) {
  const out = [];
  for (const session of sessions.filter(s => SAFE_ID.test(s))) {
    for (const sub of subagentDirs(configDir, session)) {
      let names;
      try {
        names = fs.readdirSync(sub);
      } catch {
        continue;
      }
      for (const n of names) {
        const m = /^agent-([A-Za-z0-9_-]+)\.meta\.json$/.exec(n);
        if (!m) continue;
        const agent = agentName(readJson(path.join(sub, n))?.agentType);
        if (!REVIEW_AGENTS.includes(agent) || !fs.existsSync(path.join(sub, `agent-${m[1]}.jsonl`))) continue;
        let said = [];
        try {
          said = transcriptVerdicts(path.join(sub, `agent-${m[1]}.jsonl`), session, m[1]);
        } catch {}
        if (said.length) out.push({ agent, agentId: m[1], session, started: Date.parse(startedAt(path.join(sub, `agent-${m[1]}.jsonl`)) ?? ""), said });
      }
    }
  }
  return out;
}

/**
 * `{ problems, reviews }` for the step's reviewer verdicts on the current tree. Beyond reviewStatus(): every acceptable
 * verdict it counts must trace to its transcript, and per counted reviewer one of them must be newer than every reviewed
 * file; and every refusal (FAIL, or any blocker) a reviewer run of `sessions` ended a message on must be answered by an
 * acceptable verdict of the same agent given after it, by a run that started after it or by a later message of the same
 * run. This is read from the transcripts, so no edit to a verdict file can hide a refusal, and a parallel sibling that
 * merely finished later does not answer one; and something it reviews (a file's mtime or ctime, or a directory's mtime,
 * which a deletion or rename moves) must have changed after it.
 */
export function checkReviews(root, plan, step, configDir, { sessions = [], since = null, deps = {} } = {}) {
  const { tree, error } = (deps.treeState ?? treeState)(root, plan);
  if (error) return { problems: [`could not fingerprint the working tree: ${error}`], reviews: [], tree: null };
  const artifacts = readArtifacts(root, plan, step);
  let files = null;
  const newest = pick => {
    files ??= reviewedFiles(root, plan, since);
    return files.reduce((max, f) => {
      const at = pick(f);
      return at !== null && at > max.at ? { at, rel: f.rel } : max;
    }, { at: -Infinity, rel: null });
  };
  const lastEdit = () => newest(f => (f.dir ? null : Math.floor(f.mtimeMs)));
  const lastChange = () => newest(f => Math.floor(f.dir ? f.mtimeMs : Math.max(f.mtimeMs, f.ctimeMs)));
  const problems = [];
  const runs = reviewerRuns(configDir, sessions);
  const ok = v => acceptable({ verdict: v.verdict, blockers: v.blockers ?? [] });
  for (const run of runs) {
    const refusal = run.said.filter(v => !ok(v)).pop();
    if (!refusal) continue;
    const answered = runs.some(q => q.agent === run.agent && (q === run || q.started > refusal.at) && q.said.some(v => ok(v) && v.at > refusal.at));
    if (answered && lastChange().at > refusal.at) continue;
    const b = Array.isArray(refusal.blockers) && refusal.blockers.length ? refusal.blockers[0] : null;
    const first = b === null ? "" : `; first: ${String(typeof b === "string" ? b : JSON.stringify(b)).slice(0, 160)}`;
    const why = answered ? "nothing it reviews changed after it" : `no ${run.agent} review after it passed`;
    problems.push(`the ${run.agent} run agent-${run.agentId} ended on ${refusal.verdict} with ${refusal.blockers?.length ?? 0} blocker(s)${first}, and ${why} — fix them and run ${run.agent} again; ${EXCLUDED_REFUSAL}`);
  }
  const status = reviewStatus(root, plan, step, tree);
  const reviews = status.agents.map(({ agent, state, verdict, reviewers, blockers, file }) => ({ agent, state, verdict, reviewers, blockers, file }));
  if (!status.ok) return { problems: [...problems, status.problem], reviews, tree };
  const counted = new Set(status.agents.filter(a => a.ok && a.state === "ok" && REVIEWERS.includes(a.agent)).map(a => a.agent));
  for (const agent of counted) {
    let fresh = false;
    let stale = null;
    for (const a of artifacts) {
      if (a.agent !== agent || (a.tree ?? null) !== tree || !acceptable(a)) continue;
      const { problem, at } = traceVerdict(a, configDir);
      if (problem) {
        problems.push(`a ${a.agent} verdict for Step ${step} does not trace to a subagent run (${problem}); the verdict files are written by the SubagentStop hook — run the reviewer again`);
        continue;
      }
      const late = lastEdit();
      if (!(late.at > at)) fresh = true;
      else if (!stale || at > stale.at) stale = { a, at, late };
    }
    if (!fresh && stale) {
      problems.push(`${stale.late.rel} changed after the newest ${agent} verdict on this tree (agent-${stale.a.agentId}, ${new Date(stale.at).toISOString()}), so no review saw it — a change after a review re-enters review: run ${agent} again on the current diff`);
    }
  }
  return { problems, reviews, tree };
}

/**
 * The whole check: `{ ok, problems, dod, reviews, record }`.
 * @param {{ root: string, plan: string, step: number, configDir: string, sessions?: string[], since?: string | null, timeoutS?: number, run?: any, deps?: Record<string, any> }} args
 */
export async function stepGate({ root, plan, step, configDir, sessions = [], since = null, timeoutS, run, deps = {} }) {
  const recordFile = dodFile(root, plan, step);
  const hook = fs.existsSync(recordFile) ? readJson(recordFile) ?? "unreadable" : null;
  const legacy = !collectLines(fs.readFileSync(path.resolve(root, plan), "utf8"), { root }).hasDod;
  const start = typeof since === "string" && /^[0-9a-f]{40}$/.test(since) ? since : null;
  const r = legacy ? { problems: [], reviews: [], tree: null } : checkReviews(root, plan, step, configDir, { sessions, since: start, deps });
  const graded = await gradeStep(root, plan, step, { timeoutS, run });
  const hp = hookProblem(hook === "unreadable" ? undefined : hook, step);
  const problems = [...graded.problems, ...(hp ? [hp] : []), ...r.problems];
  const reviews = r.reviews;
  const ok = problems.length === 0;
  const record = {
    ...(graded.report ?? { plan, step, verdict: null }),
    hookGate: hook && typeof hook === "object" ? hook.gate ?? null : null,
    hookVerdict: hook && typeof hook === "object" ? hook.verdict ?? null : null,
    termination: { decision: ok ? "done" : "blocked", problems, reviews, ...(graded.note ? { note: graded.note } : {}), at: new Date().toISOString() },
    tree: r.tree ?? null,
    since: start,
  };
  fs.mkdirSync(path.dirname(recordFile), { recursive: true });
  fs.writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`);
  return { ok, problems, dod: graded.report ? { verdict: graded.report.verdict, graded: graded.report.graded } : { verdict: null, note: graded.note }, reviews, record };
}

function parseArgs(argv) {
  const opts = { root: process.cwd(), sessions: [], since: null, configDir: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), timeoutS: STEP_TIMEOUT_S };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--plan") opts.plan = value();
    else if (a === "--step") opts.step = value();
    else if (a === "--root") opts.root = path.resolve(value());
    else if (a === "--config-dir") opts.configDir = path.resolve(value());
    else if (a === "--sessions") opts.sessions = value().split(",").filter(Boolean);
    else if (a === "--timeout") opts.timeoutS = value();
    else if (a === "--since") opts.since = value();
    else throw new Error(`unknown argument ${a}`);
  }
  if (!opts.plan) throw new Error("--plan is required");
  if (!/^[1-9]\d*$/.test(opts.step ?? "")) throw new Error("--step must be a positive integer");
  if (!/^[1-9]\d*$/.test(String(opts.timeoutS))) throw new Error("--timeout needs whole seconds");
  return { ...opts, step: Number(opts.step), timeoutS: Number(opts.timeoutS) };
}

export async function main(argv, out = { log: console.log, err: console.error }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    out.err(`step-gate: ${e.message}`);
    return 2;
  }
  try {
    const { ok, problems, dod, reviews } = await stepGate(opts);
    out.log(JSON.stringify({ ok, problems, dod, reviews }));
    return ok ? 0 : 1;
  } catch (e) {
    out.err(`step-gate: ${e.code === "ENOENT" ? `${opts.plan} not found` : e.message}`);
    return 2;
  }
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
