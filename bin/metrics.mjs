#!/usr/bin/env node
/**
 * Harness metrics: where a run's time and money went — zero dependencies, node built-ins only.
 *
 *   node jig/bin/metrics.mjs [--plan <rel>] [--run <dir>]... [--fixture <dir>] [--jobs <file>]... [--root <dir>]
 *     [--format=json|md|efficiency]
 *
 * A run is one directory of run logs: the orchestrator's `.anvil-runs` (the default, under --root), or the
 * artifacts of one or more Actions runs as `gh run download` lays them out (`anvil-step-<N>/<slug>/…`,
 * `anvil-step-<N>/.anvil-runs/<slug>/…`). Every directory named after the plan's slug that holds `metrics.jsonl`,
 * `dod/`, `cloud/` or `reviews/` is read, up to four levels down. A `jobs.json` / `jobs-*.json` file
 * (`gh run view <id> --json jobs` output) pairs with the run logs below the directory it sits in, so a run of
 * several waves keeps one `<run-id>/` directory per wave; `--jobs` files, when one run is given, pair with the
 * whole run. `--fixture <dir>` is `--run <dir>` that also reads `<dir>/plan.md` as the plan when --plan is not
 * given. Without --plan, each run is the one plan its logs name (a run naming two is refused), read against
 * `<plan.dir>/<slug>.md` when present, so runs of different plans pool; a run with no logs is an unmeasured row.
 *
 * Per run, in minutes summed over every worker (parallel jobs add up; `elapsed` is first start to last end):
 *   feature        the `initial` session of each step's first attempt less its review, and a cloud step's first
 *                  session (`fired_at` → `resolved_at`). An attempt that stopped before any session is not the first.
 *                  A `limit-resume` session counts as the session it continues: the initial one's is feature time.
 *   review         in that session, the first review verdict's start to the last verdict's end; `review_rounds`
 *                  counts its runs of consecutive verdicts on one tree. Normal work, not plumbing.
 *   repair         `retry` and `grade` sessions, and every session of a step's later attempts.
 *   orchestration  everything else: per Actions run, its completed jobs' summed durations (skipped jobs left out)
 *                  less its step sessions and the rows' `limit_wait_s` (at most each row's wall-clock outside its
 *                  sessions; none for a row without `wall_s`), which is reported as `limit_wait` and is left out of
 *                  the split. A review span loses the wait when one gap between its verdicts can hold it. Run logs without jobs beside them count only what the logs show
 *                  (rows' wall-clock less their sessions, and the final review); the figure is then a lower bound
 *                  (`orchestration_source: "run logs"`, printed `≥`), with a note saying why.
 *   retried        the job time of each graph worker that left no run logs and died (its job concluded failure,
 *                  cancelled or timed_out, and its "Upload the step's records" step did not succeed); `retried.attempts` counts the step rows a re-dispatched wave ran (`wave_attempt` > 0),
 *                  and is null when no row carries a `wave_attempt`.
 *   plumbing       repair + orchestration + retried; `plumbing_share` = plumbing / (feature + review + plumbing). When a
 *                  step's first session left no duration (an interrupted row, an unreadable session, a cloud session
 *                  that never resolved, a worker job that left no run logs and did not die), the split is unknown:
 *                  feature is a lower bound and orchestration, plumbing and the share are null. A row with no sessions
 *                  that was not interrupted stopped before its first session, so it ran none.
 *   first pass     a step whose first attempt ended `done` with no grade round (a cloud step's `grade_rounds`: the
 *                  times its status's step gate refused); the rate is over attempted steps.
 *   cost           the rows' `total_cost_usd`; `cost_complete` is false when a cloud session or an unreadable
 *                  session left no figure, or a step was interrupted (its row is written before the stopped
 *                  session's spend is known). A cloud record's `usage` tokens are a separate note, never priced.
 *                  A session that resumes an earlier session id of its step may report that session's spend again;
 *                  a note says how many did, and the figure is kept as the rows give it.
 *   human          `### Decision (Step N) — Human:` entries in the plan's decisions chapter, and its open
 *                  escalations.
 *   agent          `### Decision (Step N) — Agent (<role>):` entries in the plan's decisions chapter.
 * `dod/step-<N>.json` gives a step's last termination decision; `.sessions.json`/`.bounces.json` are skipped.
 *
 * Review rounds, models and context, per step: every verdict of the step, grouped by the worker session that ran
 * it. A round is clean as the gate reads a tree (no refusal, each UNPARSED verdict rerun); the rounds and
 * blockers after a session's first clean round add up. Prompt sizes come from the newest digest of each session
 * (`step-<N>(.grade)?(.r<K>|.l<K>)?.digest.json`, joined through the step's session ids), never summed across one
 * session's digests. `review_share_of_step_wall` and `post_clean_share_of_step_wall` divide the verdict spans by
 * the steps' summed wall-clock. `--format=efficiency` prints those figures as two tables, `—` where a run has none.
 *
 *   json  `{ schema, plan, plans, columns, runs: [...], pooled, kill_criterion }`; pooled sums every run when more than
 *         one is given, leaving runs whose split is unknown out of the time figures (`unmeasured`) but for the
 *         retried and waited minutes, which every run adds;
 *         kill_criterion pools the first three runs once three are given, and its `over` is null unless all three
 *         were measured.
 *   md    the table header, one row per run, a pooled row when more than one run is given (labelled with how many
 *         were measured when not all were), and the kill-criterion line once three runs are given.
 *
 * Exit codes: 0 computed, 2 usage or read error.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULTS, configValue, loadConfig } from "./config-check.mjs";
import { openEscalations } from "./decide.mjs";
import { slugOf } from "./dod-stop-gate.mjs";
import { parsePlan } from "./plan-lint.mjs";
import { VERDICTS } from "./review-artifact.mjs";

export const COLUMNS = ["Run", "Mode", "Steps", "Feature min", "Review min", "Repair min", "Orchestration min", "Plumbing share", "Retried attempts", "First-pass DoD", "Human decisions", "Agent decisions", "Cost USD", "Median step USD", "Median step min"];
export const KILL_SHARE = 0.5;
export const KILL_RUNS = 3;
export const MAX_DEPTH = 4;
export const EFFICIENCY_COLUMNS = ["Run", "Steps", "Review share of step wall", "Post-clean share of step wall", "Rounds after clean", "Blockers after clean", "Verdicts by model", "Peak prompt", "Compactions", "Cost by model"];
export const STEP_EFFICIENCY_COLUMNS = ["Run", "Step", "Rounds after clean", "Blockers after clean", "Should-fix at clean", "Verdicts by model", "Final prompt", "Peak prompt", "Compactions", "Cost by model"];
const FORMATS = ["json", "md", "efficiency"];
const REVIEWERS = new Set(["code-review", "design-review", "forge-review"]);
const STEP_FILE = /^step-(\d+)\.json$/;
const DIGEST_FILE = /^step-(\d+)(\.grade)?(?:\.[rl](\d+))?\.digest\.json$/;
const SESSIONS_FILE = /^step-(\d+)\.sessions\.jsonl$/;
const CLEAN_VERDICTS = new Set(["PASS", "CHANGES_REQUESTED"]);
const JOBS_FILE = /^jobs(-[A-Za-z0-9._-]+)?\.json$/;
const HUMAN = /^### Decision \(Step \d+\) — Human:/;
const AGENT = /^### Decision \(Step \d+\) — Agent \(/;
const GRAPH_JOB = /^step \d+ \/ (worker|push|cloud)$/;
const WORK_JOB = /^(?:step (\d+) \/ (?:worker|cloud)|loop)$/;
const DEAD = new Set(["failure", "cancelled", "timed_out"]);
const UPLOAD_STEP = "Upload the step's records";
const dead = j => GRAPH_JOB.test(j.name) && DEAD.has(j.conclusion) && !j.uploaded;
const RUN_URL = /^https:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/(\d+)(?:\/attempts\/\d+)?\/?$/;

const num = v => (typeof v === "number" && Number.isFinite(v) ? v : null);
const ms = v => (num(v) !== null && v >= 0 ? v : null);
const time = v => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) && t > Date.UTC(2000, 0, 1) ? t : null;
};
const minutes = v => (v === null ? null : Math.round(v / 6000) / 10);
const sum = xs => xs.reduce((a, b) => a + b, 0);
const count = v => (Array.isArray(v) ? v.length : Number.isInteger(v) && v > 0 ? v : 0);
const addCount = (m, k, v) => m.set(k, (m.get(k) ?? 0) + v);
const sortedObject = (m, round = v => v) => (m === null ? null : Object.fromEntries([...m].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([k, v]) => [k, round(v)])));
const usd4 = v => Math.round(v * 10000) / 10000;

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function entries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

const isRecordsDir = dir => entries(dir).some(e => (e.isFile() && e.name === "metrics.jsonl") || (e.isDirectory() && ["dod", "cloud", "reviews", "cross"].includes(e.name)));

/** `{ records: [dir], jobs: [file] }` under `dir`: records directories (named `slug` when given) and jobs files. */
export function scanRun(dir, slug = null) {
  const records = [];
  const jobs = [];
  const walk = (d, depth) => {
    if ((slug === null || path.basename(d) === slug) && isRecordsDir(d)) {
      records.push(d);
      return;
    }
    if (depth >= MAX_DEPTH) return;
    for (const e of entries(d)) {
      const p = path.join(d, e.name);
      if (e.isFile() && JOBS_FILE.test(e.name)) jobs.push(p);
      else if (e.isDirectory() && !e.isSymbolicLink()) walk(p, depth + 1);
    }
  };
  walk(dir, 0);
  return { records: records.sort(), jobs: jobs.sort() };
}

/** The metrics.jsonl rows of a records directory, and how many lines could not be read. */
export function readRows(dir) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, "metrics.jsonl"), "utf8");
  } catch {
    return { rows: [], unreadable: 0 };
  }
  const rows = [];
  let unreadable = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      unreadable++;
      continue;
    }
    if (row && typeof row === "object" && (row.kind === "review" || (row.kind === "step" && Number.isInteger(row.step) && row.step > 0))) rows.push(row);
    else unreadable++;
  }
  return { rows, unreadable };
}

/** Per step, the session ids a records directory names: its rows' sessions, then `step-<N>.sessions.jsonl`. */
function sessionIds(dir, rows) {
  const ids = new Map();
  const add = (step, id) => {
    if (typeof id !== "string" || !id) return;
    if (!ids.has(step)) ids.set(step, []);
    if (!ids.get(step).includes(id)) ids.get(step).push(id);
  };
  for (const row of rows) if (row.kind === "step" && Array.isArray(row.sessions)) for (const s of row.sessions) add(row.step, s?.session_id);
  for (const e of entries(dir)) {
    const m = SESSIONS_FILE.exec(e.name);
    if (!e.isFile() || !m) continue;
    let text = "";
    try {
      text = fs.readFileSync(path.join(dir, e.name), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) add(Number(m[1]), parseLine(line)?.session_id);
  }
  return ids;
}

function stepFiles(dir) {
  const out = [];
  for (const e of entries(dir)) {
    const m = STEP_FILE.exec(e.name);
    if (e.isFile() && m) out.push({ step: Number(m[1]), file: path.join(dir, e.name) });
  }
  return out;
}

/** Jobs from `gh run view --json jobs` output (`{ jobs }` or an array): completed ones are summed, skipped ones dropped, others counted. */
export function readJobs(data) {
  const list = Array.isArray(data) ? data : Array.isArray(data?.jobs) ? data.jobs : null;
  if (!list) return null;
  const done = [];
  let incomplete = 0;
  for (const j of list) {
    if (!j || typeof j !== "object" || j.conclusion === "skipped") continue;
    const start = time(j.startedAt);
    const end = time(j.completedAt);
    if (start === null || end === null || end < start || (j.status !== undefined && j.status !== "completed")) incomplete++;
    else done.push({ id: j.databaseId ?? null, name: typeof j.name === "string" ? j.name : "", conclusion: typeof j.conclusion === "string" ? j.conclusion : null, uploaded: Array.isArray(j.steps) && j.steps.some(x => x?.name === UPLOAD_STEP && x?.conclusion === "success"), start, end, ms: end - start });
  }
  return { done, incomplete };
}

/** The jobs group a records directory belongs to: the deepest directory holding a jobs file above it, or null. */
function groupOf(rec, keys) {
  let best = null;
  for (const k of keys) if ((rec === k || rec.startsWith(k + path.sep)) && (best === null || k.length > best.length)) best = k;
  return best;
}

/**
 * Everything one run's logs say, before any arithmetic. Jobs files pair with the run logs below the directory they
 * sit in (one Actions run each); `jobFiles` and `jobData` pair with the whole run.
 * @param {{ dir: string, slug: string | null, jobFiles?: string[], jobData?: unknown[] }} args
 */
export function collectRun({ dir, slug, jobFiles = [], jobData = [] }) {
  const scan = scanRun(dir, slug);
  const notes = [];
  const seen = new Set();
  const attempts = [];
  const reviews = [];
  const decisions = new Map();
  const cross = new Map();
  const verdicts = new Map();
  const reviewTimes = new Map();
  const digests = new Map();
  const groups = new Map();
  const jobIds = new Set();
  let unreadable = 0;
  let incomplete = 0;
  let foreign = 0;
  const addJobs = (key, name, data) => {
    const parsed = readJobs(data);
    if (!parsed) {
      notes.push(`${name} is not gh run view --json jobs output`);
      return;
    }
    if (!groups.has(key)) groups.set(key, []);
    incomplete += parsed.incomplete;
    for (const j of parsed.done) {
      if (j.id !== null) {
        if (jobIds.has(j.id)) continue;
        jobIds.add(j.id);
      }
      groups.get(key).push(j);
    }
  };
  for (const file of scan.jobs) addJobs(path.dirname(file), path.relative(dir, file) || path.basename(file), readJson(file));
  for (const file of jobFiles) addJobs(dir, path.basename(file), readJson(file));
  jobData.forEach((data, i) => addJobs(dir, `jobs input ${i + 1}`, data));
  const keys = [...groups.keys()];
  let underStepArtifact = false;
  for (const [recIndex, rec] of scan.records.entries()) {
    if (path.relative(dir, rec).split(path.sep).some(p => /^anvil-step-\d+$/.test(p))) underStepArtifact = true;
    const group = groupOf(rec, keys);
    const read = readRows(rec);
    unreadable += read.unreadable;
    for (const row of read.rows) {
      const key = `${row.kind}:${row.step}:${row.started_at}:${row.ended_at}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (row.kind === "review") reviews.push({ row, group });
      else attempts.push({ step: row.step, start: time(row.started_at), row, group, rec });
    }
    for (const { step, file } of stepFiles(path.join(rec, "cloud"))) {
      const c = readJson(file);
      if (!c || typeof c !== "object") {
        unreadable++;
        continue;
      }
      const key = `cloud:${step}:${c.fired_at}`;
      if (seen.has(key)) continue;
      seen.add(key);
      attempts.push({ step, start: time(c.fired_at), cloud: c, group });
    }
    for (const { step, file } of stepFiles(path.join(rec, "dod"))) {
      const d = readJson(file);
      const decision = d?.termination?.decision;
      if (typeof decision === "string") decisions.set(step, decision);
    }
    const workerRecords = path.relative(dir, rec).split(path.sep).some(p => /^anvil-step-\d+$/.test(p));
    for (const { step, file } of workerRecords ? [] : stepFiles(path.join(rec, "cross"))) {
      const c = readJson(file);
      if (c && typeof c === "object" && typeof c.status === "string") cross.set(step, c);
    }
    for (const e of entries(path.join(rec, "reviews"))) {
      if (!e.isFile() || !e.name.endsWith(".json")) continue;
      const v = readJson(path.join(rec, "reviews", e.name));
      if (!v || !REVIEWERS.has(v.agent) || !Number.isInteger(v.step)) continue;
      const key = `review:${v.step}:${v.agent}:${v.agentId}:${v.at}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const blockers = count(v.blockers);
      const got = verdicts.get(v.step) ?? { verdicts: 0, blockers: 0, models: new Map() };
      addCount(got.models, typeof v.model === "string" && v.model ? v.model : "unknown", 1);
      verdicts.set(v.step, { verdicts: got.verdicts + 1, blockers: got.blockers + blockers, models: got.models });
      const end = time(v.at);
      if (end === null) continue;
      if (!reviewTimes.has(v.step)) reviewTimes.set(v.step, []);
      reviewTimes.get(v.step).push({
        tree: typeof v.tree === "string" && v.tree ? v.tree : `none:${v.agentId}:${v.at}`,
        start: time(v.startedAt) ?? end,
        started: time(v.startedAt),
        end,
        agent: v.agent,
        blockers,
        should_fix: count(v.should_fix),
        verdict: typeof v.verdict === "string" ? v.verdict : null,
        agentId: typeof v.agentId === "string" && v.agentId ? v.agentId : null,
        session: typeof v.session === "string" && v.session ? v.session : null,
      });
    }
    const ids = sessionIds(rec, read.rows);
    const firstStart = new Map();
    for (const row of read.rows) {
      const t = row.kind === "step" ? time(row.started_at) : null;
      if (t !== null && (!firstStart.has(row.step) || t < firstStart.get(row.step))) firstStart.set(row.step, t);
    }
    for (const e of entries(rec)) {
      const m = DIGEST_FILE.exec(e.name);
      if (!e.isFile() || !m) continue;
      const step = Number(m[1]);
      const d = readJson(path.join(rec, e.name));
      if (!d || typeof d !== "object" || d.schema !== 1 || typeof d.session !== "string") {
        unreadable++;
        continue;
      }
      const order = (ids.get(step) ?? []).indexOf(d.session);
      if (order === -1) {
        foreign++;
        continue;
      }
      if (!digests.has(step)) digests.set(step, []);
      digests.get(step).push({
        session: d.session,
        rank: [m[2] ? 1 : 0, Number.isInteger(d.turn_count) ? d.turn_count : -1, m[3] ? Number(m[3]) : 0],
        order: [firstStart.get(step) ?? -Infinity, recIndex, order],
        final_prompt: num(d.final_prompt),
        peak_prompt: num(d.peak_prompt),
        compactions: Array.isArray(d.compactions) ? d.compactions.length : 0,
      });
    }
  }
  if (foreign) notes.push(`${foreign} session digest${foreign === 1 ? " names" : "s name"} no session of its step and ${foreign === 1 ? "is" : "are"} not counted`);
  if (unreadable) notes.push(`${unreadable} run-log entr${unreadable === 1 ? "y" : "ies"} could not be read`);
  if (incomplete) notes.push(`${incomplete} job${incomplete === 1 ? " had" : "s had"} not finished and ${incomplete === 1 ? "is" : "are"} not counted`);
  const all = [...groups.values()].flat();
  const graphJobs = all.some(j => GRAPH_JOB.test(j.name));
  const mode = attempts.some(a => a.cloud) ? "cloud" : underStepArtifact || graphJobs ? "graph" : "sequential";
  return { dir, records: scan.records.length, attempts, reviews, decisions, cross, verdicts, reviewTimes, digests, groups, jobs: groups.size ? { done: all, incomplete } : null, mode, notes };
}

/** What the cross-model review added over a run's steps, or null when no step recorded one. */
export function crossTotals(records) {
  const list = [...records];
  if (!list.length) return null;
  const ran = list.filter(c => c?.status === "ran");
  const add = k => sum(ran.map(c => (Number.isInteger(c.added?.[k]) ? c.added[k] : 0)));
  const costs = ran.flatMap(c => (Array.isArray(c.models) ? c.models : []).map(m => m?.usage?.cost_usd)).filter(v => typeof v === "number" && Number.isFinite(v));
  return {
    steps: list.length,
    ran: ran.length,
    new_findings: add("new_findings"),
    new_blockers: add("new_blockers"),
    disputed: add("disputed"),
    unanchored: add("unanchored"),
    steps_with_new: ran.filter(c => (c.added?.new_findings ?? 0) > 0).length,
    cost_usd: costs.length ? Math.round(sum(costs) * 10000) / 10000 : null,
  };
}

/**
 * One row's sessions as `{ kind, ms, cost, resumed }`: its `sessions` list (which may be empty), or, for a row without
 * one, one initial session. A `limit-resume` session takes the kind of the session it continues (`resumed: true`).
 */
function sessionsOf(row) {
  if (Array.isArray(row.sessions)) {
    let carried = "initial";
    return row.sessions.map(s => {
      if (!s || typeof s !== "object") {
        carried = null;
        return { kind: null, ms: null, cost: null, resumed: false };
      }
      const resumed = s.kind === "limit-resume";
      carried = resumed ? carried : s.kind;
      return { kind: carried, ms: s.unreadable ? null : ms(s.duration_ms), cost: s.unreadable ? null : num(s.total_cost_usd), resumed };
    });
  }
  return [{ kind: "initial", ms: ms(row.duration_ms), cost: num(row.total_cost_usd), resumed: false }];
}

/** How many sessions of a step's rows resume a session id an earlier session of the step reported. */
function resumedIds(rows) {
  const seen = new Set();
  let n = 0;
  for (const row of rows) {
    for (const x of Array.isArray(row.sessions) ? row.sessions : []) {
      const id = x && typeof x === "object" && typeof x.session_id === "string" && x.session_id ? x.session_id : null;
      if (id === null) continue;
      if (seen.has(id)) n++;
      seen.add(id);
    }
  }
  return n;
}

/**
 * Review in a session started in [from, to]: first verdict's start to last verdict's end, and its rounds (runs of
 * verdicts on one tree). `waited` ms of usage-limit wait inside the window come off the span when one gap between
 * verdicts is long enough to hold the wait.
 */
export function reviewTime(times, from, to, waited = 0) {
  const inside = (times ?? []).filter(t => t.start >= from && t.start <= to).sort((a, b) => a.end - b.end);
  if (!inside.length) return { ms: 0, rounds: 0 };
  let gap = 0;
  let reach = -Infinity;
  for (const t of [...inside].sort((a, b) => a.start - b.start)) {
    if (reach !== -Infinity && t.start > reach) gap = Math.max(gap, t.start - reach);
    reach = Math.max(reach, t.end);
  }
  const span = Math.min(inside[inside.length - 1].end, to) - Math.min(...inside.map(t => t.start));
  return { ms: Math.max(0, span - (waited > 0 && gap >= waited ? waited : 0)), rounds: roundsOf(inside).length };
}

/** Verdicts sorted by end, split into rounds: a new round starts where the tree changes. */
function roundsOf(sorted) {
  const rounds = [];
  sorted.forEach((t, i) => {
    if (i === 0 || (t.tree !== sorted[i - 1].tree && !t.tree.startsWith("none:"))) rounds.push([]);
    rounds[rounds.length - 1].push(t);
  });
  return rounds;
}

/**
 * One step's verdicts, per worker session: the span from the first verdict's start to the last one's end, and
 * after the session's first clean round the rounds, their blockers and the time to the last verdict. The
 * after-clean figures are null when no session had a clean round.
 */
export function cleanRounds(times) {
  const sessions = new Map();
  for (const t of times ?? []) {
    if (!sessions.has(t.session)) sessions.set(t.session, []);
    sessions.get(t.session).push(t);
  }
  const out = { span_ms: 0, post_clean_ms: 0, rounds_after_clean: null, blockers_after_clean: null, should_fix_at_clean: null };
  for (const list of sessions.values()) {
    const rounds = roundsOf([...list].sort((a, b) => a.end - b.end));
    const last = Math.max(...list.map(t => t.end));
    out.span_ms += Math.max(0, last - Math.min(...list.map(t => t.start)));
    const at = rounds.findIndex(clean);
    if (at === -1) continue;
    const later = rounds.slice(at + 1);
    out.rounds_after_clean = (out.rounds_after_clean ?? 0) + later.length;
    out.blockers_after_clean = (out.blockers_after_clean ?? 0) + sum(later.flat().map(t => t.blockers));
    out.should_fix_at_clean = (out.should_fix_at_clean ?? 0) + sum(rounds[at].map(t => t.should_fix));
    out.post_clean_ms += last - Math.max(...rounds[at].map(t => t.end));
  }
  return out;
}

/** The gate's reading of one tree: a parsed verdict, none refusing, and each UNPARSED one followed by a rerun. */
function clean(round) {
  const parsed = round.filter(t => VERDICTS.includes(t.verdict));
  const rerun = u => parsed.some(p => p.agent === u.agent && ((p.agentId !== null && p.agentId === u.agentId && p.end > u.end) || (p.started ?? -Infinity) > u.end));
  return parsed.length > 0 && parsed.every(t => CLEAN_VERDICTS.has(t.verdict) && t.blockers === 0) && round.every(t => VERDICTS.includes(t.verdict) || rerun(t));
}

const before = (a, b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
};

/** A step's prompt sizes from the newest digest of each session: the last session's final prompt, the peak over all, and their compactions. */
export function promptSizes(list) {
  const newest = new Map();
  for (const d of list ?? []) if (!newest.has(d.session) || before(newest.get(d.session).rank, d.rank)) newest.set(d.session, d);
  const picked = [...newest.values()].sort((a, b) => (before(a.order, b.order) ? -1 : before(b.order, a.order) ? 1 : 0));
  if (!picked.length) return { final_prompt: null, peak_prompt: null, compactions: null };
  const peaks = picked.map(d => d.peak_prompt).filter(v => v !== null);
  return { final_prompt: picked[picked.length - 1].final_prompt, peak_prompt: peaks.length ? Math.max(...peaks) : null, compactions: sum(picked.map(d => d.compactions)) };
}

/** A row's `costUSD` per model: from its sessions when it lists them, else from its own `modelUsage`; null when neither names one. */
function modelCost(row) {
  const usages = Array.isArray(row.sessions) ? row.sessions.map(x => x?.modelUsage) : [row.modelUsage];
  const out = new Map();
  for (const u of usages) {
    if (!u || typeof u !== "object" || Array.isArray(u)) continue;
    for (const [model, v] of Object.entries(u)) if (num(v?.costUSD) !== null) addCount(out, model, v.costUSD);
  }
  return out.size ? out : null;
}

function decisionCount(text, heading) {
  const { lines, chapters } = parsePlan(text);
  const at = chapters.findIndex(c => c.key === "decisions");
  if (at === -1) return 0;
  const body = lines.slice(chapters[at].line, at + 1 < chapters.length ? chapters[at + 1].line - 1 : lines.length);
  return body.filter(l => heading.test(l)).length;
}

/** How many `### Decision (Step N) — Human:` entries the plan's decisions chapter holds. */
export const humanDecisions = text => decisionCount(text, HUMAN);

/** How many `### Decision (Step N) — Agent (<role>):` entries the plan's decisions chapter holds. */
export const agentDecisions = text => decisionCount(text, AGENT);

/**
 * The figures for one run, from collectRun()'s output and the plan text (or null).
 * @param {ReturnType<typeof collectRun>} run
 * @param {{ label?: string, planText?: string | null }} [opts]
 */
export function computeRun(run, { label = "run", planText = null } = {}) {
  const notes = [...run.notes];
  const byStep = new Map();
  for (const a of run.attempts) {
    if (!byStep.has(a.step)) byStep.set(a.step, []);
    byStep.get(a.step).push(a);
  }
  const parts = new Map();
  const part = g => {
    if (!parts.has(g)) parts.set(g, { inRun: 0, sessions: 0, waited: 0, steps: new Set() });
    return parts.get(g);
  };
  let feature = 0;
  let review = 0;
  let repair = 0;
  let unmeasured = 0;
  let featureUnknown = false;
  let costKnown = true;
  let cost = 0;
  let costSeen = false;
  let gradeRounds = 0;
  let retries = 0;
  let waited = 0;
  let waits = 0;
  let resumed = 0;
  let retriedAttempts = null;
  const retriedRuns = new Set();
  const cloudTokens = { prompt: 0, output: 0, seen: false };
  const steps = [];
  for (const [step, list] of [...byStep].sort((a, b) => a[0] - b[0])) {
    list.sort((a, b) => (a.start ?? -Infinity) - (b.start ?? -Infinity));
    const s = { step, attempts: list.length, feature_ms: 0, repair_ms: 0, wall_ms: 0, wall_known: true, cost_usd: 0, cost_seen: false, cost_complete: true, grade_rounds: 0, outcome: null, first_pass: false, review_ms: 0, review_rounds: 0, cost_by_model: null };
    let ran = false;
    let window = null;
    list.forEach(a => {
      const first = !ran;
      const p = part(a.group);
      p.steps.add(step);
      if (a.row) {
        const sessions = sessionsOf(a.row);
        let sessionMs = 0;
        const cut = !sessions.length && a.row.outcome === "interrupted";
        if (cut) {
          unmeasured++;
          if (first) featureUnknown = true;
        }
        let featureMs = null;
        for (const x of sessions) {
          if (x.ms === null) {
            unmeasured++;
            if (first && x.kind === "initial") featureUnknown = true;
            continue;
          }
          sessionMs += x.ms;
          if (first && x.kind === "initial") {
            s.feature_ms += x.ms;
            featureMs = (featureMs ?? 0) + x.ms;
          } else s.repair_ms += x.ms;
        }
        const wall = ms(a.row.wall_s) === null ? null : a.row.wall_s * 1000;
        const planned = num(a.row.limit_wait_s);
        const rowWaited = planned === null || planned <= 0 || wall === null ? 0 : Math.min(planned * 1000, Math.max(0, wall - sessionMs));
        const from = time(a.row.started_at);
        if (featureMs !== null && from !== null && window === null) {
          const resumes = sessions.filter(x => x.resumed);
          const gap = resumes.length && resumes.every(x => x.kind === "initial") ? rowWaited : 0;
          window = { from, to: from + featureMs + gap, waited: gap };
        }
        s.wall_ms += wall ?? sessionMs;
        if (wall === null && (a.row.outcome === "interrupted" || sessions.some(x => x.ms === null))) s.wall_known = false;
        p.inRun += Math.max(wall ?? 0, sessionMs);
        p.sessions += sessionMs;
        p.waited += rowWaited;
        waited += rowWaited;
        waits += Number.isSafeInteger(a.row.limit_waits) && a.row.limit_waits > 0 ? a.row.limit_waits : 0;
        if (Number.isSafeInteger(a.row.wave_attempt) && a.row.wave_attempt >= 0) retriedAttempts ??= 0;
        if (Number.isSafeInteger(a.row.wave_attempt) && a.row.wave_attempt > 0) {
          retriedAttempts++;
          retriedRuns.add(path.relative(run.dir, a.rec ?? run.dir).split(path.sep)[0]);
        }
        const rowCost = cut ? null : num(a.row.total_cost_usd) ?? (sessions.every(x => x.cost !== null) ? sum(sessions.map(x => x.cost)) : null);
        if (rowCost === null || sessions.some(x => x.cost === null) || a.row.outcome === "interrupted") s.cost_complete = false;
        if (rowCost !== null) {
          s.cost_usd += rowCost;
          s.cost_seen = true;
          costSeen = true;
        }
        const byModel = modelCost(a.row);
        if (byModel) {
          s.cost_by_model ??= new Map();
          for (const [k, v] of byModel) addCount(s.cost_by_model, k, v);
        }
        const rounds = Number.isInteger(a.row.grade_rounds) ? a.row.grade_rounds : 0;
        s.grade_rounds += rounds;
        retries += Number.isInteger(a.row.transient_retries) ? a.row.transient_retries : 0;
        s.outcome = typeof a.row.outcome === "string" ? a.row.outcome : null;
        if (first) s.first_pass = s.outcome === "done" && rounds === 0;
        if (sessions.length || cut) ran = true;
      } else {
        const fired = time(a.cloud.fired_at);
        const resolved = time(a.cloud.resolved_at);
        const took = fired !== null && resolved !== null && resolved >= fired ? resolved - fired : null;
        if (took === null && fired !== null) {
          unmeasured++;
          s.wall_known = false;
          if (first) featureUnknown = true;
        }
        if (took !== null) {
          if (first) s.feature_ms += took;
          else s.repair_ms += took;
          s.wall_ms += took;
          p.inRun += took;
          p.sessions += took;
        }
        if (fired !== null) s.cost_complete = false;
        const rounds = Number.isSafeInteger(a.cloud.grade_rounds) && a.cloud.grade_rounds >= 0 ? a.cloud.grade_rounds : 0;
        s.grade_rounds += rounds;
        const u = a.cloud.usage;
        if (u && typeof u === "object" && [u.prompt, u.output].every(n => Number.isSafeInteger(n) && n >= 0)) {
          cloudTokens.prompt += u.prompt;
          cloudTokens.output += u.output;
          cloudTokens.seen = true;
        }
        s.outcome = typeof a.cloud.outcome === "string" ? a.cloud.outcome : null;
        if (first) s.first_pass = s.outcome === "done" && rounds === 0;
        if (fired !== null) ran = true;
      }
    });
    resumed += resumedIds(list.filter(a => a.row).map(a => a.row));
    if (run.decisions.has(step)) s.outcome = run.decisions.get(step);
    s.windowed = window !== null;
    if (window) {
      const r = reviewTime(run.reviewTimes?.get(step), window.from, window.to, window.waited);
      s.review_ms = Math.min(s.feature_ms, r.ms);
      s.review_rounds = r.rounds;
    }
    s.feature_ms -= s.review_ms;
    Object.assign(s, cleanRounds(run.reviewTimes?.get(step)), promptSizes(run.digests?.get(step)));
    s.timed = (run.reviewTimes?.get(step)?.length ?? 0) > 0;
    feature += s.feature_ms;
    review += s.review_ms;
    repair += s.repair_ms;
    gradeRounds += s.grade_rounds;
    cost += s.cost_usd;
    if (!s.cost_complete) costKnown = false;
    steps.push(s);
  }
  for (const { row: r, group } of run.reviews) {
    const sessions = sessionsOf(r);
    const sessionMs = sum(sessions.filter(x => x.ms !== null).map(x => x.ms));
    unmeasured += sessions.filter(x => x.ms === null).length + (sessions.length ? 0 : 1);
    part(group).inRun += Math.max(ms(r.wall_s) === null ? 0 : r.wall_s * 1000, sessionMs);
    const rowCost = sessions.length ? num(r.total_cost_usd) : null;
    if (rowCost === null || sessions.some(x => x.cost === null)) costKnown = false;
    if (rowCost !== null) {
      cost += rowCost;
      costSeen = true;
    }
  }
  if (unmeasured) notes.push(`${unmeasured} session${unmeasured === 1 ? "" : "s"} left no duration`);
  if (featureUnknown) notes.push("a step's first session left no duration, so the split between feature work and plumbing is unknown");

  let orchestration = 0;
  let deadMs = 0;
  let deadWorkers = 0;
  let bounded = false;
  const lost = [];
  const died = (where, jobs, what) => {
    const ms = sum(jobs.map(j => j.ms));
    deadMs += ms;
    deadWorkers += jobs.length;
    notes.push(`the ${what} in ${where} ended without run logs, so its ${minutes(ms).toFixed(1)} min count as plumbing under Retried attempts`);
    return ms;
  };
  for (const key of new Set([...parts.keys(), ...run.groups.keys()])) {
    const p = parts.get(key) ?? null;
    const jobs = key === null ? null : run.groups.get(key) ?? null;
    if (!jobs) {
      orchestration += Math.max(0, p.inRun - p.sessions - p.waited);
      bounded = true;
      continue;
    }
    const where = path.relative(run.dir, key) || "the run";
    const jobsMs = sum(jobs.map(j => j.ms));
    if (!p) {
      const workers = jobs.filter(j => WORK_JOB.test(j.name));
      if (workers.some(j => !dead(j))) {
        featureUnknown = true;
        notes.push(`the jobs of ${where} ran step workers but left no run logs, so the split between feature work and plumbing is unknown`);
      } else orchestration += jobsMs - (workers.length ? died(where, workers, workers.length === 1 ? "worker job" : "worker jobs") : 0);
      continue;
    }
    const graph = jobs.some(j => GRAPH_JOB.test(j.name));
    const ran = new Set(graph ? jobs.map(j => WORK_JOB.exec(j.name)?.[1]).filter(Boolean).map(Number) : []);
    const orphans = [...ran].filter(n => !p.steps.has(n)).sort((a, b) => a - b);
    const workersOf = n => jobs.filter(j => WORK_JOB.exec(j.name)?.[1] === String(n));
    const gone = orphans.filter(n => workersOf(n).every(dead));
    const unknown = orphans.filter(n => !gone.includes(n));
    const goneMs = sum(gone.flatMap(workersOf).map(j => j.ms));
    if (jobsMs - goneMs < p.inRun) {
      bounded = true;
      notes.push(`the jobs of ${where} cover less time than its run logs, so its orchestration counts the run logs instead`);
    }
    if (graph) lost.push(...[...p.steps].filter(n => !ran.has(n)));
    if (gone.length) died(where, gone.flatMap(workersOf), `worker job of step${gone.length === 1 ? "" : "s"} ${gone.join(", ")}`);
    if (unknown.length) {
      featureUnknown = true;
      notes.push(`the worker job of step${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")} in ${where} left no run logs, so the split between feature work and plumbing is unknown`);
    }
    orchestration += Math.max(0, Math.max(jobsMs - goneMs, p.inRun) - p.sessions - p.waited);
  }
  if (lost.length) {
    bounded = true;
    notes.push(`no worker job was read for step${lost.length === 1 ? "" : "s"} ${[...new Set(lost)].sort((a, b) => a - b).join(", ")}, so the jobs of its Actions run are missing`);
  }
  if (!run.groups.size && parts.size) notes.push("the run's jobs were not read, so install, integrate and report time is missing");
  else if ([...parts.keys()].some(k => k === null)) notes.push("some run logs have no jobs file beside them, so their orchestration counts only what the logs show");

  if (costSeen && !costKnown) notes.push("the cost is a lower bound: a cloud session, an unreadable session or an interrupted step left no figure");
  if (cloudTokens.seen) notes.push(`the cost does not price the cloud sessions' ${cloudTokens.prompt.toLocaleString("en-US")} prompt and ${cloudTokens.output.toLocaleString("en-US")} output tokens, a lower bound and a token count, not a cost`);
  if (waited) notes.push(`${minutes(waited).toFixed(1)} min waited for a usage limit to reset are left out of orchestration and the plumbing share`);
  if (costSeen && resumed) notes.push(`the cost may count spend twice: ${resumed} resumed session${resumed === 1 ? "" : "s"} may report the session's earlier spend, and perhaps its time, as ${resumed === 1 ? "its" : "their"} own`);
  const logged = run.records > 0;
  const known = (logged || run.groups.size > 0) && !featureUnknown;
  if (!logged) notes.push(run.groups.size ? "no run logs found, so only the jobs' time is known" : "no run logs or jobs found");
  const orchestrationMs = known ? orchestration : null;
  const plumbing = known && logged ? repair + orchestration + deadMs : null;
  const total = plumbing === null ? null : feature + review + plumbing;
  const allJobs = run.jobs?.done ?? [];
  const starts = [...run.attempts.map(a => a.start), ...run.reviews.map(r => time(r.row.started_at)), ...allJobs.map(j => j.start)].filter(t => t !== null);
  const ends = [...run.attempts.map(a => time(a.row?.ended_at ?? a.cloud?.resolved_at)), ...run.reviews.map(r => time(r.row.ended_at)), ...allJobs.map(j => j.end)].filter(t => t !== null);
  const done = steps.filter(s => s.outcome === "done").length;
  const firstPass = steps.filter(s => s.first_pass).length;
  const reviewVerdicts = sum([...run.verdicts.values()].map(v => v.verdicts));
  const fold = (k, combine) => (xs => (xs.length ? xs.reduce(combine) : null))(steps.map(s => s[k]).filter(v => v !== null));
  const verdictModels = new Map();
  for (const v of run.verdicts.values()) for (const [k, n] of v.models ?? []) addCount(verdictModels, k, n);
  const costModels = steps.some(s => s.cost_by_model) ? new Map() : null;
  for (const s of steps) for (const [k, v] of s.cost_by_model ?? []) addCount(costModels, k, v);
  const walled = steps.filter(s => s.wall_known && s.wall_ms > 0);
  const stepWall = { step_ms: sum(walled.map(s => s.wall_ms)), review_ms: sum(walled.map(s => s.span_ms)), post_clean_ms: sum(walled.map(s => s.post_clean_ms)) };
  const timed = walled.some(s => s.timed);
  return {
    run: label,
    mode: run.mode,
    steps: { attempted: steps.length, done, first_pass: firstPass },
    first_pass_rate: steps.length ? firstPass / steps.length : null,
    minutes: {
      feature: logged ? minutes(feature) : null,
      review: logged ? minutes(review) : null,
      repair: logged ? minutes(repair) : null,
      orchestration: minutes(orchestrationMs),
      plumbing: minutes(plumbing),
      total: minutes(total),
      retried: minutes(deadMs),
      limit_wait: logged ? minutes(waited) : null,
      elapsed: starts.length && ends.length ? minutes(Math.max(0, Math.max(...ends) - Math.min(...starts))) : null,
    },
    ms: { feature: logged ? feature : null, review: logged ? review : null, repair: logged ? repair : null, orchestration: orchestrationMs, plumbing, total, retried: deadMs, limit_wait: logged ? waited : null },
    plumbing_share: total !== null && total > 0 ? plumbing / total : null,
    retried: { attempts: retriedAttempts, runs: retriedRuns.size, dead_workers: deadWorkers },
    limit_waits: waits,
    review_share: total !== null && total > 0 ? review / total : null,
    review_share_of_step_wall: timed ? stepWall.review_ms / stepWall.step_ms : null,
    post_clean_share_of_step_wall: timed ? stepWall.post_clean_ms / stepWall.step_ms : null,
    step_wall_ms: timed ? stepWall : null,
    rounds_after_clean: fold("rounds_after_clean", (a, b) => a + b),
    blockers_after_clean: fold("blockers_after_clean", (a, b) => a + b),
    verdicts_by_model: sortedObject(verdictModels),
    peak_prompt: fold("peak_prompt", (a, b) => Math.max(a, b)),
    compactions: fold("compactions", (a, b) => a + b),
    cost_by_model: sortedObject(costModels, usd4),
    feature_lower_bound: logged && featureUnknown,
    orchestration_source: bounded || !run.groups.size ? "run logs" : "jobs",
    grade_rounds: gradeRounds,
    transient_retries: retries,
    review_verdicts: reviewVerdicts,
    cross_review: crossTotals((run.cross ?? new Map()).values()),
    human_decisions: planText === null ? null : humanDecisions(planText),
    agent_decisions: planText === null ? null : agentDecisions(planText),
    open_escalations: planText === null ? null : openEscalations(planText).length,
    cost_usd: costSeen ? Math.round(cost * 100) / 100 : null,
    cost_complete: costSeen && costKnown,
    median_step_cost_usd: (m => (m === null ? null : Math.round(m * 100) / 100))(median(steps.filter(s => s.cost_seen && s.cost_complete).map(s => s.cost_usd))),
    median_step_min: minutes(median(steps.filter(s => s.wall_ms > 0).map(s => s.wall_ms))),
    jobs: run.jobs ? { counted: run.jobs.done.length, incomplete: run.jobs.incomplete } : null,
    by_step: steps.map(s => ({ step: s.step, attempts: s.attempts, outcome: s.outcome, first_pass: s.first_pass, grade_rounds: s.grade_rounds, feature_min: minutes(s.feature_ms), review_min: s.review_ms === 0 && !s.windowed && (run.verdicts.get(s.step)?.verdicts ?? 0) > 0 ? null : minutes(s.review_ms), review_rounds: s.review_rounds, repair_min: minutes(s.repair_ms), wall_min: minutes(s.wall_ms), cost_usd: s.cost_seen ? Math.round(s.cost_usd * 100) / 100 : null, cost_complete: s.cost_seen && s.cost_complete, review_verdicts: run.verdicts.get(s.step)?.verdicts ?? 0, review_blockers: run.verdicts.get(s.step)?.blockers ?? 0, rounds_after_clean: s.rounds_after_clean, blockers_after_clean: s.blockers_after_clean, should_fix_at_clean: s.should_fix_at_clean, verdicts_by_model: sortedObject(run.verdicts.get(s.step)?.models ?? new Map()), final_prompt: s.final_prompt, peak_prompt: s.peak_prompt, compactions: s.compactions, cost_by_model: sortedObject(s.cost_by_model, usd4) })),
    notes,
  };
}

/**
 * Several runs' figures added up as one: the pooled plumbing share is the summed plumbing over the summed total.
 * A run whose split is unknown is left out of every time figure but the retried and waited minutes, and listed under
 * `unmeasured`.
 */
export function pool(runs, label) {
  const measured = runs.filter(r => r.ms.total !== null);
  const add = k => sum(measured.map(r => r.ms[k]));
  const every = k => sum(runs.map(r => r.ms[k] ?? 0));
  const total = add("total");
  const attempted = sum(runs.map(r => r.steps.attempted));
  const firstPass = sum(runs.map(r => r.steps.first_pass));
  const costs = runs.map(r => r.cost_usd).filter(c => c !== null);
  const some = measured.length > 0;
  const walls = runs.map(r => r.step_wall_ms).filter(Boolean);
  const wall = { step_ms: sum(walls.map(w => w.step_ms)), review_ms: sum(walls.map(w => w.review_ms)), post_clean_ms: sum(walls.map(w => w.post_clean_ms)) };
  const fold = (k, combine) => (xs => (xs.length ? xs.reduce(combine) : null))(runs.map(r => r[k] ?? null).filter(v => v !== null));
  const merge = (k, round) => {
    const maps = runs.map(r => r[k]).filter(Boolean);
    if (!maps.length) return null;
    const m = new Map();
    for (const o of maps) for (const [model, v] of Object.entries(o)) addCount(m, model, v);
    return sortedObject(m, round);
  };
  return {
    run: measured.length < runs.length ? `${label} (${measured.length} measured)` : label,
    mode: [...new Set(runs.map(r => r.mode))].join("+"),
    runs: runs.map(r => r.run),
    unmeasured: runs.filter(r => r.ms.total === null).map(r => r.run),
    steps: { attempted, done: sum(runs.map(r => r.steps.done)), first_pass: firstPass },
    first_pass_rate: attempted ? firstPass / attempted : null,
    minutes: { ...(some ? { feature: minutes(add("feature")), review: minutes(add("review")), repair: minutes(add("repair")), orchestration: minutes(add("orchestration")), plumbing: minutes(add("plumbing")), total: minutes(total) } : { feature: null, review: null, repair: null, orchestration: null, plumbing: null, total: null }), retried: minutes(every("retried")), limit_wait: minutes(every("limit_wait")), elapsed: null },
    ms: { ...(some ? { feature: add("feature"), review: add("review"), repair: add("repair"), orchestration: add("orchestration"), plumbing: add("plumbing"), total } : { feature: null, review: null, repair: null, orchestration: null, plumbing: null, total: null }), retried: every("retried"), limit_wait: every("limit_wait") },
    plumbing_share: total > 0 ? add("plumbing") / total : null,
    retried: { attempts: runs.some(r => Number.isInteger(r.retried?.attempts)) ? sum(runs.map(r => r.retried?.attempts ?? 0)) : null, runs: sum(runs.map(r => r.retried?.runs ?? 0)), dead_workers: sum(runs.map(r => r.retried?.dead_workers ?? 0)) },
    limit_waits: sum(runs.map(r => r.limit_waits ?? 0)),
    review_share: total > 0 ? add("review") / total : null,
    review_share_of_step_wall: walls.length ? wall.review_ms / wall.step_ms : null,
    post_clean_share_of_step_wall: walls.length ? wall.post_clean_ms / wall.step_ms : null,
    step_wall_ms: walls.length ? wall : null,
    rounds_after_clean: fold("rounds_after_clean", (a, b) => a + b),
    blockers_after_clean: fold("blockers_after_clean", (a, b) => a + b),
    verdicts_by_model: merge("verdicts_by_model") ?? {},
    peak_prompt: fold("peak_prompt", (a, b) => Math.max(a, b)),
    compactions: fold("compactions", (a, b) => a + b),
    cost_by_model: merge("cost_by_model", usd4),
    feature_lower_bound: false,
    orchestration_source: measured.every(r => r.orchestration_source === "jobs") ? "jobs" : "run logs",
    human_decisions: null,
    agent_decisions: null,
    cost_usd: costs.length ? Math.round(sum(costs) * 100) / 100 : null,
    cost_complete: costs.length === runs.length && runs.every(r => r.cost_complete),
    median_step_cost_usd: null,
    median_step_min: null,
  };
}

const pct = v => `${Math.round(v * 100)}%`;
const pct1 = v => `${(Math.round(v * 1000) / 10).toFixed(1)}%`;
const label = s => String(s).replace(/[^A-Za-z0-9._ #/()+-]+/g, " ").trim().slice(0, 60) || "run";

/** One table row in COLUMNS order. A figure that is only a lower bound reads `≥ …`; one that is unknown, `—`. */
export function markdownRow(r) {
  const bound = r.orchestration_source !== "jobs" ? "≥ " : "";
  const fmt = v => (v === null ? "—" : v.toFixed(1));
  const cells = [
    label(r.run),
    r.mode || "—",
    `${r.steps.done}/${r.steps.attempted}`,
    r.minutes.feature === null ? "—" : `${r.feature_lower_bound ? "≥ " : ""}${fmt(r.minutes.feature)}`,
    r.minutes.review === null || r.minutes.review === undefined ? "—" : `${r.feature_lower_bound ? "≥ " : ""}${fmt(r.minutes.review)}`,
    fmt(r.minutes.repair),
    r.minutes.orchestration === null ? "—" : `${bound}${fmt(r.minutes.orchestration)}`,
    r.plumbing_share === null ? "—" : `${bound}${pct(r.plumbing_share)}`,
    retriedCell(r),
    r.first_pass_rate === null ? "—" : `${r.steps.first_pass}/${r.steps.attempted} (${pct(r.first_pass_rate)})`,
    r.human_decisions === null || r.human_decisions === undefined ? "—" : String(r.human_decisions),
    r.agent_decisions === null || r.agent_decisions === undefined ? "—" : String(r.agent_decisions),
    r.cost_usd === null ? "—" : `${r.cost_complete ? "" : "≥ "}$${r.cost_usd.toFixed(2)}`,
    r.median_step_cost_usd === null ? "—" : `$${r.median_step_cost_usd.toFixed(2)}`,
    fmt(r.median_step_min),
  ];
  return `| ${cells.join(" | ")} |`;
}

/** The Retried attempts cell: the step attempts a retried wave ran, and the minutes of workers that died without run logs. */
function retriedCell(r) {
  if (!r.retried) return "—";
  const lost = r.minutes.retried ? ` (${r.minutes.retried.toFixed(1)} min lost)` : "";
  return `${r.retried.attempts ?? "—"}${lost}`;
}

export function markdownTable(rows) {
  return [`| ${COLUMNS.join(" | ")} |`, `| ${COLUMNS.map(() => "---").join(" | ")} |`, ...rows.map(markdownRow)];
}

/** The slug the run logs under `dirs` name, or an error when they name none or more than one. */
export function discoverSlug(dirs) {
  const slugs = new Set();
  for (const d of dirs) for (const rec of scanRun(d).records) slugs.add(path.basename(rec));
  if (slugs.size === 1) return [...slugs][0];
  throw new Error(slugs.size ? `the run logs name more than one plan (${[...slugs].sort().join(", ")}); pass --plan` : "no run logs found; pass --run <dir> or --plan");
}

export function discoverSlugs(dirs) {
  const own = dirs.map(d => {
    if (!scanRun(d).records.length) return null;
    try {
      return discoverSlug([d]);
    } catch (e) {
      throw new Error(`${d}: ${e.message}`);
    }
  });
  const known = [...new Set(own.filter(Boolean))];
  if (!known.length) throw new Error("no run logs found; pass --run <dir> or --plan");
  return own.map(s => s ?? (known.length === 1 ? known[0] : null));
}

/** jig.config.json `plan.dir` under `root`, relative and inside it; the default when the config cannot say. */
export function planDir(root) {
  try {
    const dir = configValue(loadConfig(root), "plan.dir");
    if (typeof dir === "string" && dir.trim() && !path.isAbsolute(dir) && !dir.split(/[\\/]/).includes("..")) return dir;
  } catch {
    // An unreadable config falls back to the default; config-check reports the config.
  }
  return DEFAULTS["plan.dir"];
}

/**
 * The whole report for `{ plan, planText, runs: [{ dir, label, jobFiles, jobData, planText, slug }] }`.
 * @param {{ plan?: string | null, planText?: string | null, runs: Array<{ dir: string, label: string, jobFiles?: string[], jobData?: unknown[], planText?: string | null, slug?: string | null }> }} args
 */
export function computeMetrics({ plan = null, planText = null, runs }) {
  const slugs = plan ? runs.map(() => slugOf(plan)) : runs.every(r => r.slug !== undefined) ? runs.map(r => r.slug) : discoverSlugs(runs.map(r => r.dir));
  const plans = [...new Set(slugs.filter(Boolean))];
  const computed = runs.map((r, i) => computeRun(collectRun({ dir: r.dir, slug: slugs[i], jobFiles: r.jobFiles ?? [], jobData: r.jobData ?? [] }), { label: r.label, planText: r.planText ?? planText }));
  const pooled = computed.length > 1 ? pool(computed, `all ${computed.length} runs`) : null;
  const first = computed.slice(0, KILL_RUNS);
  const kill = computed.length >= KILL_RUNS ? (p => ({ runs: p.runs, unmeasured: p.unmeasured, plumbing_share: p.unmeasured.length ? null : p.plumbing_share, threshold: KILL_SHARE, over: p.unmeasured.length || p.plumbing_share === null ? null : p.plumbing_share > KILL_SHARE, lower_bound: p.orchestration_source !== "jobs" }))(pool(first, `first ${KILL_RUNS} runs`)) : null;
  return { schema: 1, plan: plan ?? (plans.length === 1 ? plans[0] : null), plans, columns: COLUMNS, runs: computed, pooled, kill_criterion: kill };
}

/** The kill criterion as one line under the table, or null when fewer than three runs were given. */
export function killLine(kill) {
  if (!kill) return null;
  const share = kill.plumbing_share === null ? "unknown" : `${kill.lower_bound ? "≥ " : ""}${pct1(kill.plumbing_share)}`;
  const verdict = kill.over === null ? `not decidable (${kill.unmeasured.length ? `unmeasured: ${kill.unmeasured.map(label).join(", ")}` : "no time measured"})` : kill.over ? "over the threshold" : kill.lower_bound ? "under the threshold, but only as a lower bound" : "under the threshold";
  return `Kill criterion over ${kill.runs.map(label).join(", ")}: plumbing share ${share} against ${pct(kill.threshold)}, ${verdict}.`;
}

export function renderMarkdown(report) {
  const line = killLine(report.kill_criterion);
  return [...markdownTable([...report.runs, ...(report.pooled ? [report.pooled] : [])]), ...(line ? ["", line] : [])].join("\n");
}

const thousands = v => (v === null || v === undefined ? "—" : String(Math.round(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ","));
const whole = v => (v === null || v === undefined ? "—" : String(v));
const byModel = (o, fmt) => {
  const list = Object.entries(o ?? {}).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  return list.length ? list.map(([m, v]) => `${String(m).replace(/[^A-Za-z0-9._:@/-]+/g, " ").trim().slice(0, 60) || "?"} ${fmt(v)}`).join(", ") : "—";
};

/** The review-loop and context figures: one row per run (and the pooled row), then one row per step. */
export function renderEfficiency(report) {
  const rows = [...report.runs, ...(report.pooled ? [report.pooled] : [])];
  const share = v => (v === null || v === undefined ? "—" : pct1(v));
  const usd = v => `$${v.toFixed(2)}`;
  const head = cols => [`| ${cols.join(" | ")} |`, `| ${cols.map(() => "---").join(" | ")} |`];
  const runRow = r => [label(r.run), String(r.steps.attempted), share(r.review_share_of_step_wall), share(r.post_clean_share_of_step_wall), whole(r.rounds_after_clean), whole(r.blockers_after_clean), byModel(r.verdicts_by_model, String), thousands(r.peak_prompt), whole(r.compactions), byModel(r.cost_by_model, usd)];
  const stepRows = report.runs.flatMap(r => r.by_step.map(s => [label(r.run), String(s.step), whole(s.rounds_after_clean), whole(s.blockers_after_clean), whole(s.should_fix_at_clean), byModel(s.verdicts_by_model, String), thousands(s.final_prompt), thousands(s.peak_prompt), whole(s.compactions), byModel(s.cost_by_model, usd)]));
  return [...head(EFFICIENCY_COLUMNS), ...rows.map(runRow).map(c => `| ${c.join(" | ")} |`), "", ...head(STEP_EFFICIENCY_COLUMNS), ...stepRows.map(c => `| ${c.join(" | ")} |`)].join("\n");
}

/**
 * `gh run view --json jobs` for an Actions run URL: `{ jobs }` or `{ error }`.
 * @param {string | null} runUrl
 * @param {{ spawn?: (cmd: string, args: string[], opts: object) => { status: number | null, stdout?: string, stderr?: string, error?: Error } }} [deps]
 * @returns {{ jobs?: unknown, error?: string }}
 */
export function fetchRunJobs(runUrl, { spawn = spawnSync } = {}) {
  const m = RUN_URL.exec(runUrl ?? "");
  if (!m) return { error: "not a GitHub Actions run URL" };
  const repo = m[1] === "github.com" ? m[2] : `${m[1]}/${m[2]}`;
  const res = spawn("gh", ["run", "view", m[3], "--repo", repo, "--json", "jobs"], { encoding: "utf8", timeout: 60_000, maxBuffer: 1 << 26 });
  if (res.status !== 0) return { error: String(res.stderr || res.error?.message || `gh exited ${res.status}`).trim().slice(0, 200) };
  try {
    return { jobs: JSON.parse(res.stdout) };
  } catch {
    return { error: "gh answered something other than JSON" };
  }
}

function parseArgs(argv) {
  const opts = { format: "json", root: process.cwd(), runs: [], jobs: [], fixture: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--format=")) {
      opts.format = a.slice("--format=".length);
      if (!FORMATS.includes(opts.format)) throw new Error(`unknown format: ${opts.format} (expected ${FORMATS.join("|")})`);
      continue;
    }
    if (!["--plan", "--run", "--fixture", "--jobs", "--root"].includes(a)) throw new Error(`unknown argument ${a}`);
    if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
    const value = argv[++i];
    if (a === "--plan") opts.plan = value;
    else if (a === "--root") opts.root = value;
    else if (a === "--jobs") opts.jobs.push(value);
    else if (a === "--run") opts.runs.push(value);
    else {
      if (opts.fixture) throw new Error("--fixture is given twice");
      opts.fixture = value;
      opts.runs.push(value);
    }
  }
  opts.root = path.resolve(opts.root);
  if (!opts.runs.length) opts.runs.push(path.join(opts.root, ".anvil-runs"));
  opts.runs = opts.runs.map(r => path.resolve(opts.root, r));
  if (opts.jobs.length && opts.runs.length > 1) throw new Error("--jobs applies to one run; put each run's jobs.json in its directory instead");
  for (const r of opts.runs) if (!fs.statSync(r, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${r} is not a directory`);
  return opts;
}

export function main(argv, { out = console.log, err = console.error } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`metrics: ${e.message}`);
    return 2;
  }
  try {
    const planText = opts.plan ? fs.readFileSync(path.resolve(opts.root, opts.plan), "utf8") : null;
    const fixturePlan = opts.fixture ? path.join(path.resolve(opts.root, opts.fixture), "plan.md") : null;
    const slugs = opts.plan ? null : discoverSlugs(opts.runs);
    const dir = slugs ? planDir(opts.root) : null;
    const ownPlan = (run, i) => {
      if (!slugs) return null;
      const file = fixturePlan && run === path.resolve(opts.root, opts.fixture) && fs.existsSync(fixturePlan) ? fixturePlan : slugs[i] ? path.resolve(opts.root, dir, `${slugs[i]}.md`) : null;
      return file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    };
    const report = computeMetrics({
      plan: opts.plan ?? null,
      planText,
      runs: opts.runs.map((run, i) => ({ dir: run, label: path.basename(run) === ".anvil-runs" ? "local" : path.basename(run), jobFiles: opts.jobs.map(j => path.resolve(opts.root, j)), planText: ownPlan(run, i), ...(slugs ? { slug: slugs[i] } : {}) })),
    });
    out(opts.format === "md" ? renderMarkdown(report) : opts.format === "efficiency" ? renderEfficiency(report) : JSON.stringify(report, null, 2));
    return 0;
  } catch (e) {
    err(`metrics: ${e.message}`);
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
  process.exitCode = main(process.argv.slice(2));
}
