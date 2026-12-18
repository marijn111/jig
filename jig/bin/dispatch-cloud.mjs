#!/usr/bin/env node
/**
 * Runs one plan step as an Anthropic cloud session fired from a routine — zero dependencies, node built-ins only.
 *
 *   node jig/bin/dispatch-cloud.mjs fire --plan <rel> --step N --start-ref <sha> --base <branch> --repo <owner/name>
 *     --jig-sha <sha> [--branch anvil/<slug>-s<N>] [--issue N] [--prepared <file>] [--deadline <minutes>]
 *     [--poll <seconds>] [--root <dir>] [--format=json|verdict]
 *   node jig/bin/dispatch-cloud.mjs cleanup --plan <rel> --step N [--root <dir>]
 *   node jig/bin/dispatch-cloud.mjs start --payload <file> [--pin-dir <dir>] [--root <dir>]
 *   node jig/bin/dispatch-cloud.mjs status --payload <file> [--blocked <reason>] [--root <dir>]
 *
 * `fire` runs in the graph's Actions job. It reads the tracking issue from `**Issue**: #<n>` in the base's plan and
 * checks the fire URL and token before it changes anything. A cloud session cannot reach AWS, so `--prepared` (the
 * prepare job's `verify.prepareArtifact`) travels as the only file of a parentless commit on a throwaway branch
 * `jig-prepared/<slug>-s<N>-<id>`, made through the REST git-data API; the payload names that commit, which binds its
 * content. Then it POSTs the routine's `/fire` endpoint (`JIG_ROUTINE_FIRE_URL`, bearer `JIG_ROUTINE_TOKEN`) with
 * `text` = the JSON payload `{ repo, plan, step, branch, start_ref, base, issue, jig_sha, key, prepared, check }`
 * (`check`, a hash of the rest, catches a payload the session did not copy exactly). A fire is
 * never retried: the endpoint has no idempotency key, so a retry can start a second session. The session goes to
 * `.anvil-runs/<slug>/cloud/step-<N>.json` (never the key), with the status's `usage` and `grade_rounds` once it
 * resolves. Then it polls the issue's comments (REST) for the worker's status comment, `<!-- jig:step N -->` plus a
 * `<!-- jig:status {…} -->` line signed with the payload's `key` (HMAC-SHA256; the key itself is never posted),
 * until the deadline:
 *   DONE     only once `git/ref/heads/<branch>` on GitHub is at the head the status names (three polls that
 *            disagree resolve BLOCKED);
 *   BLOCKED  as the status says;
 *   TIMEOUT  no status by the deadline.
 * It writes the record integrate.mjs and report.mjs read, `.anvil-runs/<slug>/dod/step-<N>.json`, with `source:
 * "cloud"`, `cloud.head` and `termination: { decision: done|blocked|timeout, problems, reviews, at }`, and deletes
 * the prepared branch. `cleanup` deletes it when the job stopped first (a cancel or a timeout).
 *
 * `start` and `status` run inside the cloud session, on the payload the routine's prompt saved to a file. `start`
 * checks every field and writes `.jig/current-step.json` before it touches git. It fetches the base, the worker and
 * integration branches by name, then `start_ref` and `jig_sha`, and pins `jig/bin` from `jig_sha` into `--pin-dir`
 * (default /tmp/jig-pin) unless the prompt already did. Without JIG_HEADLESS=1, or without the base on origin, it
 * stops there. It checks out the worker branch (the local one, else origin's from an earlier attempt, else a new one at
 * `start_ref`, never resetting one), merges `start_ref` and `origin/<base>` into it (not a base that changes
 * `.github/workflows/`), with reviewer memory and the `memory.dir` that `jig.config.json` names at `jig_sha` unioned,
 * and writes the prepared file; a reused branch whose plan differs from the start's where integrate refuses a merge gets
 * the start's plan back. Run again in the same session, it only fetches a missing `origin/<base>` and checks that both
 * merges are in (a conflict settled by hand counts). When its first run (no step file and no worker branch yet) fails,
 * or meets a problem the session cannot settle, it posts a BLOCKED status itself, so the poller is not left waiting.
 *
 * `status`, run from the pinned copy, runs the step gate (jig/bin/step-gate.mjs, with the sessions the done-gate, the
 * reviewer verdicts and its earlier runs name, and `start_ref` as `since`) unless `--blocked` says why the step
 * stopped. It requires a clean checkout and pushes a branch that is ahead of origin. DONE also needs the push to land,
 * both merges `start` makes, and a commit of the worker's own (not a merge) on the checked-out branch; `--blocked`
 * posts without a head when the push cannot land or origin cannot be read. A gate that refuses posts nothing and is
 * counted in `cloud/step-<N>.refusals`, which DONE carries as `grade_rounds`: the worker fixes what it names and runs
 * `status` again, or posts `--blocked`. DONE and `--blocked` carry `usage`, the tokens of the sessions it names and
 * their subagents' (`sessionUsage`). The status goes out signed, through `gh api` (the cloud GitHub proxy refuses the GraphQL-backed
 * `gh issue`).
 *
 * Exit codes: fire 0 DONE, 1 BLOCKED or TIMEOUT, 2 usage, fire or read error; start 0 ready, 1 blocked, 2 a bad
 * payload or an error; status 0 posted, 2 not posted; cleanup 0, 2 on an error.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { configValue, loadConfig } from "./config-check.mjs";
import { slugOf } from "./dod-stop-gate.mjs";
import { changedChapters } from "./fragments.mjs";
import { integrationBranch, workerBranch } from "./graph.mjs";
import { stepsContract } from "./integrate.mjs";
import { attrSourceArgs, memoryUnionDir, unionLine } from "./memory-union.mjs";
import { planFacts, trustedPlanText } from "./report.mjs";
import { readArtifacts } from "./review-artifact.mjs";
import { digest, parseTranscript } from "./session-digest.mjs";
import { dodFile, stepGate, subagentDirs } from "./step-gate.mjs";

export const BETA = "experimental-cc-routine-2026-04-01";
export const API_VERSION = "2023-06-01";
export const MAX_TEXT = 65536;
export const DEADLINE_MIN = 340;
export const POLL_S = 60;
export const HEAD_MISMATCHES = 3;
export const PIN_DIR = "/tmp/jig-pin";
const FORMATS = ["json", "verdict"];
const SHA = /^[0-9a-f]{40}$/;
const KEY = /^[0-9a-f]{64}$/;
const SESSION = /^[A-Za-z0-9_-]{1,128}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const PLAN = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]{1,200}\.md$/;
const BRANCH = /^(?![-/.])(?!.*(?:\.\.|\/\/|@\{|\.lock$|\/$|\.$))[A-Za-z0-9._/-]{1,200}$/;
const PREPARED_REF = /^jig-prepared\/[a-z0-9._-]{1,120}$/;
const FILE = /^(?!\.)[A-Za-z0-9._-]{1,100}$/;
const REGULAR = new Set(["100644", "100755"]);

const oneLine = s => String(s ?? "").replace(/\s+/g, " ").trim();
const tally = n => Number.isSafeInteger(n) && n >= 0;
const clip = (s, n = 300) => oneLine(s).slice(0, n);

function defaultGh(args, { input } = {}) {
  const res = spawnSync("gh", args, { encoding: "utf8", input, maxBuffer: 1 << 28 });
  return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: (res.stderr ?? "").trim() || res.error?.message || "" };
}

function git(root, args, { input, encoding = "utf8" } = {}) {
  const res = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding, input, maxBuffer: 1 << 28 });
  const raw = res.stdout ?? "";
  return { code: res.status ?? 1, raw, out: typeof raw === "string" ? raw.trim() : "", err: String(res.stderr ?? "").trim() || res.error?.message || "" };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

/** `{ json }` for a `gh api` call that answers JSON, or `{ error }`. */
function ghJson(gh, args, input) {
  const r = gh(["api", ...args], input === undefined ? {} : { input: JSON.stringify(input) });
  if (r.code !== 0) return { error: clip(r.stderr || r.stdout || `gh api exited ${r.code}`, 200) };
  try {
    return { json: JSON.parse(r.stdout) };
  } catch {
    return { error: "gh api answered something other than JSON" };
  }
}

export function cloudFile(root, plan, step) {
  return path.join(root, ".anvil-runs", slugOf(plan), "cloud", `step-${step}.json`);
}

/** The routine's error for an HTTP status, in the words the fire log and the record carry. */
export function fireError(status, body, retryAfter) {
  const type = body?.error?.type ? ` ${clip(body.error.type, 60)}` : "";
  const said = body?.error?.message ? `: ${clip(body.error.message, 200)}` : "";
  switch (status) {
    case 401:
      return `the routine refused the token (401${type}${said}); JIG_ROUTINE_TOKEN does not match the routine JIG_ROUTINE_FIRE_URL names: generate a new token on the routine's API trigger and set the secret again`;
    case 429:
      return `the routine's hourly fire limit is reached (429${type}${said}: 30 fires per routine, 100 per account); retry after ${/^\d+$/.test(retryAfter ?? "") ? `${retryAfter}s` : "the window resets"}`;
    case 400:
      return `the routine rejected the request (400${type}${said}); a paused routine, a payload over ${MAX_TEXT} characters or an unsupported anthropic-version all answer 400`;
    case 403:
      return `the account may not fire routines (403${type}${said})`;
    case 404:
      return `no routine at JIG_ROUTINE_FIRE_URL (404${type}${said})`;
    default:
      return `the routine's /fire endpoint answered ${status}${type}${said}; not retried, since a retry can start a second session`;
  }
}

/** The fire URL, checked: https, or http only to a loopback host (a fixture). Throws on anything else. */
export function fireUrl(raw) {
  let url;
  try {
    url = new URL(raw ?? "");
  } catch {
    throw new Error("JIG_ROUTINE_FIRE_URL is not set to a URL");
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error("JIG_ROUTINE_FIRE_URL must be an https URL");
  if (!/\/fire$/.test(url.pathname)) throw new Error("JIG_ROUTINE_FIRE_URL must end in /fire (copy it from the routine's API trigger)");
  return url.href;
}

/**
 * `{ ok: true, sessionId, sessionUrl }` or `{ ok: false, status, error, unknown }` for one POST to the routine;
 * `unknown` when a session may have started anyway (the request failed in flight, or a 200 named no session).
 */
export async function fireRoutine({ url, token, text }, { fetch = globalThis.fetch } = {}) {
  if (!token) return { ok: false, status: 0, error: "JIG_ROUTINE_TOKEN is not set" };
  if (text.length > MAX_TEXT) return { ok: false, status: 0, error: `the payload is ${text.length} characters; the routine takes at most ${MAX_TEXT}` };
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "anthropic-version": API_VERSION, "anthropic-beta": BETA, "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
  } catch (e) {
    return { ok: false, status: 0, unknown: true, error: `the /fire request failed (${clip(e.cause?.message ?? e.message, 200)}); not retried, since the routine may have started a session` };
  }
  let body = null;
  try {
    body = JSON.parse(await res.text());
  } catch {}
  if (res.status !== 200) return { ok: false, status: res.status, unknown: res.status >= 500, error: fireError(res.status, body, res.headers.get("retry-after")) };
  const sessionId = body?.claude_code_session_id;
  const sessionUrl = body?.claude_code_session_url;
  if (body?.type !== "routine_fire" || typeof sessionId !== "string" || typeof sessionUrl !== "string") {
    return { ok: false, status: 200, unknown: true, error: "the routine answered 200 without a routine_fire body naming the session" };
  }
  return { ok: true, sessionId: clip(sessionId, 200), sessionUrl: clip(sessionUrl, 300) };
}

/**
 * Makes the branch `ref` hold one parentless commit whose only file is `file` = `data`, through the git-data API:
 * `{ commit }`, or `{ error }`.
 */
export function pushPrepared(gh, { repo, ref, file, data }) {
  const blob = ghJson(gh, ["-X", "POST", `repos/${repo}/git/blobs`, "--input", "-"], { content: data.toString("base64"), encoding: "base64" });
  if (blob.error || !SHA.test(blob.json?.sha ?? "")) return { error: `creating the blob failed: ${blob.error ?? "no sha"}` };
  const tree = ghJson(gh, ["-X", "POST", `repos/${repo}/git/trees`, "--input", "-"], { tree: [{ path: file, mode: "100644", type: "blob", sha: blob.json.sha }] });
  if (tree.error || !SHA.test(tree.json?.sha ?? "")) return { error: `creating the tree failed: ${tree.error ?? "no sha"}` };
  const commit = ghJson(gh, ["-X", "POST", `repos/${repo}/git/commits`, "--input", "-"], { message: `jig: ${file} for a cloud worker (deleted when the step resolves)`, tree: tree.json.sha, parents: [] });
  if (commit.error || !SHA.test(commit.json?.sha ?? "")) return { error: `creating the commit failed: ${commit.error ?? "no sha"}` };
  const made = ghJson(gh, ["-X", "POST", `repos/${repo}/git/refs`, "--input", "-"], { ref: `refs/heads/${ref}`, sha: commit.json.sha });
  if (made.error) return { error: `creating the branch ${ref} failed: ${made.error}` };
  return { commit: commit.json.sha };
}

/** The first 16 hex digits of the payload's fields in a fixed order: `check`, so a hand-copied payload that changed is refused. */
export function payloadCheck(p) {
  const prepared = p.prepared ? { ref: p.prepared.ref, commit: p.prepared.commit, file: p.prepared.file } : null;
  const fields = [p.repo, p.plan, p.step, p.branch, p.start_ref, p.base, p.issue, p.jig_sha, p.key, prepared];
  return crypto.createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 16);
}

const canonical = s => JSON.stringify({
  step: s.step, status: s.status, branch: s.branch, head: s.head ?? null, dod: s.dod ?? null, reviews: s.reviews ?? [], problems: s.problems ?? [],
  ...(s.usage === undefined ? {} : { usage: s.usage }),
  ...(s.grade_rounds === undefined ? {} : { grade_rounds: s.grade_rounds }),
});
const sign = (key, s) => crypto.createHmac("sha256", Buffer.from(key, "hex")).update(canonical(s)).digest("hex");
const safeJson = v => JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

/** The worker's status comment: the `<!-- jig:step N -->` marker, one readable line, and the signed status. */
export function statusBody(s, key) {
  const head = s.head ? ` at \`${s.head}\`` : "";
  const why = s.status === "DONE" ? "" : ` — ${clip(s.problems?.[0] ?? "no reason given", 300).replace(/[<>`]/g, "'")}`;
  const signed = { ...JSON.parse(canonical(s)), sig: sign(key, s) };
  return `<!-- jig:step ${s.step} -->\n**Step ${s.step}** · \`${s.status}\` · \`${s.branch}\`${head}${why}\n<!-- jig:status ${safeJson(signed)} -->\n`;
}

/** The status a comment body carries for `step`, signed with `key`, or null when it carries none or another run's. */
export function parseStatus(body, { step, key, branch }) {
  const text = String(body ?? "");
  if (!text.split(/\r?\n/).some(l => l.trim() === `<!-- jig:step ${step} -->`)) return null;
  const m = /^<!-- jig:status (\{.*\}) -->$/m.exec(text);
  if (!m) return null;
  let s;
  try {
    s = JSON.parse(m[1]);
  } catch {
    return null;
  }
  if (!s || typeof s !== "object" || typeof s.sig !== "string" || !/^[0-9a-f]{64}$/.test(s.sig)) return null;
  if (s.step !== step || s.branch !== branch || (s.status !== "DONE" && s.status !== "BLOCKED")) return null;
  if (!Array.isArray(s.reviews) || !Array.isArray(s.problems)) return null;
  const want = Buffer.from(sign(key, s), "hex");
  if (!crypto.timingSafeEqual(want, Buffer.from(s.sig, "hex"))) return null;
  if (s.status === "DONE" && !SHA.test(s.head ?? "")) return null;
  const reviews = s.reviews.filter(r => r && /^[a-z][a-z:-]{0,40}$/.test(r.agent ?? "") && /^[A-Z_]{1,30}$/.test(r.verdict ?? "")).slice(0, 10)
    .map(r => ({ agent: r.agent, verdict: r.verdict, blockers: Number.isInteger(r.blockers) && r.blockers >= 0 ? r.blockers : 0 }));
  const problems = s.problems.filter(p => typeof p === "string").slice(0, 10).map(p => clip(p, 300));
  const extra = {};
  if (s.usage !== undefined) extra.usage = s.usage && typeof s.usage === "object" && [s.usage.prompt, s.usage.output, s.usage.transcripts].every(tally) ? { prompt: s.usage.prompt, output: s.usage.output, transcripts: s.usage.transcripts } : null;
  if (s.grade_rounds !== undefined) extra.grade_rounds = tally(s.grade_rounds) ? s.grade_rounds : null;
  return { status: s.status, head: SHA.test(s.head ?? "") ? s.head : null, dod: typeof s.dod === "string" && /^DOD_[A-Z]+$/.test(s.dod) ? s.dod : null, reviews, problems, ...extra };
}

/** The newest status among comment objects `{ id, created_at, body, html_url }`, with its comment. */
export function latestStatus(comments, match) {
  let best = null;
  for (const c of comments) {
    const status = parseStatus(c?.body, match);
    if (!status) continue;
    if (!best || String(c.created_at) > String(best.comment.created_at)) best = { status, comment: { id: c.id, url: typeof c.html_url === "string" ? c.html_url : null, created_at: c.created_at } };
  }
  return best;
}

function listComments(gh, { repo, issue, since }) {
  const r = gh(["api", "--paginate", `repos/${repo}/issues/${issue}/comments?since=${encodeURIComponent(since)}&per_page=100`, "--jq", ".[] | @json"]);
  if (r.code !== 0) return { error: clip(r.stderr || `gh api exited ${r.code}`, 200) };
  const comments = [];
  for (const line of r.stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      comments.push(JSON.parse(line));
    } catch {}
  }
  return { comments };
}

function branchHead(gh, { repo, branch }) {
  const r = gh(["api", `repos/${repo}/git/ref/heads/${branch}`, "--jq", ".object.sha"]);
  if (r.code !== 0) return { error: clip(r.stderr || `gh api exited ${r.code}`, 200) };
  const sha = r.stdout.trim();
  return SHA.test(sha) ? { sha } : { error: `GitHub named no commit for ${branch}` };
}

/**
 * Polls the tracking issue until the worker's status resolves the step or the deadline passes:
 * `{ outcome: done|blocked|timeout, status, comment, problems }`.
 */
export async function pollStatus({ repo, issue, step, branch, key, since, deadline, pollMs }, { gh = defaultGh, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), log = () => {} } = {}) {
  let mismatches = 0;
  let lastError = null;
  for (;;) {
    const listed = listComments(gh, { repo, issue, since });
    if (listed.error) {
      lastError = `reading #${issue}'s comments failed: ${listed.error}`;
      log(lastError);
    } else {
      const found = latestStatus(listed.comments, { step, key, branch });
      if (found?.status.status === "BLOCKED") return { outcome: "blocked", ...found, problems: found.status.problems.length ? found.status.problems : ["the worker reported BLOCKED"] };
      if (found?.status.status === "DONE") {
        const head = branchHead(gh, { repo, branch });
        if (head.sha === found.status.head) return { outcome: "done", ...found, problems: [] };
        mismatches++;
        lastError = head.error ? `reading ${branch} failed: ${head.error}` : `${branch} is at ${head.sha}, not the ${found.status.head} the DONE status names`;
        log(lastError);
        if (mismatches >= HEAD_MISMATCHES) return { outcome: "blocked", ...found, problems: [`the worker reported DONE, but ${lastError}`] };
      }
    }
    if (now() + pollMs > deadline) {
      return { outcome: "timeout", status: null, comment: null, problems: [`no status comment for Step ${step} on #${issue} by the deadline${lastError ? ` (last: ${lastError})` : ""}`] };
    }
    await sleep(pollMs);
  }
}

/** Deletes the prepared branch a cloud record names, once; returns what it did. */
export function dropPrepared(gh, { root, plan, step, log = () => {} }) {
  const file = cloudFile(root, plan, step);
  const record = readJson(file);
  if (!record?.prepared_ref || record.prepared_deleted || !REPO.test(record.repo ?? "") || !PREPARED_REF.test(record.prepared_ref)) return "nothing to delete";
  const r = gh(["api", "-X", "DELETE", `repos/${record.repo}/git/refs/heads/${record.prepared_ref}`]);
  if (r.code !== 0 && !/\b(?:404|422)\b|Reference does not exist/.test(r.stderr)) {
    log(`could not delete the prepared branch ${record.prepared_ref}: ${clip(r.stderr, 200)}`);
    return "not deleted";
  }
  writeJson(file, { ...record, prepared_deleted: true });
  return `deleted ${record.prepared_ref}`;
}

/** Fires the routine for one step and waits for its outcome; returns the report. Throws on a usage or read error. */
export async function fireStep(opts, deps = {}) {
  const { root, plan, step, startRef, base, repo, jigSha, prepared = null, deadlineMin = DEADLINE_MIN, pollS = POLL_S, env = process.env } = opts;
  const { gh = defaultGh, fetch = globalThis.fetch, now = Date.now, sleep, log = () => {}, key = crypto.randomBytes(32).toString("hex"), id = crypto.randomBytes(4).toString("hex") } = deps;
  if (!PLAN.test(plan)) throw new Error(`--plan must be a relative .md path, not "${plan}"`);
  if (!REPO.test(repo ?? "")) throw new Error(`--repo must be <owner>/<name>, not "${repo}"`);
  if (!SHA.test(startRef ?? "")) throw new Error("--start-ref must be a 40-character commit id");
  if (!SHA.test(jigSha ?? "")) throw new Error("--jig-sha must be a 40-character commit id");
  if (!BRANCH.test(base ?? "")) throw new Error(`--base is not a branch name: "${base}"`);
  const branch = workerBranch(plan, step);
  if (opts.branch && opts.branch !== branch) throw new Error(`--branch ${opts.branch} is not Step ${step}'s worker branch ${branch}`);
  let issue = opts.issue;
  if (issue === undefined) {
    const trusted = trustedPlanText(root, `refs/remotes/origin/${base}`, plan);
    if (trusted.problem) throw new Error(`the tracking issue is read from the base's plan, and ${trusted.problem}`);
    issue = Number(planFacts(trusted.text).issue);
  }
  if (!Number.isInteger(issue) || issue < 1) throw new Error(`${plan} on ${base} names no **Issue**: #<n>, and a cloud worker reports on the tracking issue`);
  const url = fireUrl(env.JIG_ROUTINE_FIRE_URL);
  if (!env.JIG_ROUTINE_TOKEN) throw new Error("JIG_ROUTINE_TOKEN is not set");
  const file = prepared ? path.basename(prepared) : null;
  if (file !== null && !FILE.test(file)) throw new Error(`--prepared names "${file}", which a worker cannot write at its root`);
  const data = prepared ? fs.readFileSync(prepared) : null;

  const record = { plan, step, branch, base, start_ref: startRef, repo, issue, fired_at: null, session_id: null, session_url: null, prepared_ref: null, prepared_deleted: false, outcome: null, error: null, usage: null, grade_rounds: null };
  const save = () => writeJson(cloudFile(root, plan, step), { ...readJson(cloudFile(root, plan, step)), ...record });
  const drop = () => {
    const done = dropPrepared(gh, { root, plan, step, log });
    record.prepared_deleted = /^deleted/.test(done) || record.prepared_deleted;
  };
  const fail = (error, outcome = "not-fired") => {
    record.outcome = outcome;
    record.error = error;
    save();
    drop();
    throw new Error(error);
  };

  let preparedRef = null;
  if (data) {
    const ref = `jig-prepared/${slugOf(plan).toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 80)}-s${step}-${id}`;
    record.prepared_ref = ref;
    save();
    const pushed = pushPrepared(gh, { repo, ref, file, data });
    if (pushed.error) fail(`handing ${file} over failed: ${pushed.error}`);
    preparedRef = { ref, commit: pushed.commit, file };
  }

  const fields = { repo, plan, step, branch, start_ref: startRef, base, issue, jig_sha: jigSha, key, prepared: preparedRef };
  const payload = { ...fields, check: payloadCheck(fields) };
  const firedAt = now();
  const fired = await fireRoutine({ url, token: env.JIG_ROUTINE_TOKEN, text: JSON.stringify(payload) }, { fetch });
  if (!fired.ok) fail(fired.error, fired.unknown ? "fire-unknown" : "not-fired");
  record.fired_at = new Date(firedAt).toISOString();
  record.session_id = fired.sessionId;
  record.session_url = fired.sessionUrl;
  save();
  log(`Step ${step}: fired ${fired.sessionUrl}; waiting for its status on #${issue} (deadline ${deadlineMin} min)`);

  const polled = await pollStatus({ repo, issue, step, branch, key, since: new Date(firedAt - 5 * 60_000).toISOString(), deadline: firedAt + deadlineMin * 60_000, pollMs: pollS * 1000 }, { gh, now, sleep, log });
  const at = new Date(now()).toISOString();
  record.outcome = polled.outcome;
  record.resolved_at = at;
  record.status_comment = polled.comment?.url ?? null;
  record.head = polled.status?.head ?? null;
  record.usage = polled.status?.usage ?? null;
  record.grade_rounds = polled.status?.grade_rounds ?? null;
  save();
  writeJson(dodFile(root, plan, step), {
    plan,
    step,
    verdict: polled.status?.dod ?? null,
    source: "cloud",
    cloud: { session_url: fired.sessionUrl, status_comment: record.status_comment, head: polled.outcome === "done" ? record.head : null },
    termination: { decision: polled.outcome, problems: polled.problems, reviews: polled.status?.reviews ?? [], at },
  });
  drop();
  save();
  return { verdict: `CLOUD_${polled.outcome.toUpperCase()}`, step, branch, issue, session_url: fired.sessionUrl, status_comment: record.status_comment, head: record.head, problems: polled.problems };
}

/** The payload a fire sent, checked field by field (it reaches the session as untrusted text). Throws on a bad one. */
export function readPayload(file) {
  let p;
  try {
    p = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`the payload ${file} is not JSON (${clip(e.message, 120)}), so it was not copied exactly; copy the routine-fire-payload block into it again, unchanged`);
  }
  const bad = field => {
    throw new Error(`the payload's ${field} is missing or malformed; copy the routine-fire-payload block into the file again, unchanged`);
  };
  if (!p || typeof p !== "object") bad("body");
  if (!REPO.test(p.repo ?? "")) bad("repo");
  if (!PLAN.test(p.plan ?? "")) bad("plan");
  if (!Number.isInteger(p.step) || p.step < 1) bad("step");
  if (p.branch !== workerBranch(p.plan, p.step)) bad("branch");
  if (!SHA.test(p.start_ref ?? "")) bad("start_ref");
  if (!BRANCH.test(p.base ?? "")) bad("base");
  if (!Number.isInteger(p.issue) || p.issue < 1) bad("issue");
  if (!SHA.test(p.jig_sha ?? "")) bad("jig_sha");
  if (!KEY.test(p.key ?? "")) bad("key");
  if (p.prepared !== null && p.prepared !== undefined) {
    const q = p.prepared;
    if (!q || !PREPARED_REF.test(q.ref ?? "") || !SHA.test(q.commit ?? "") || !FILE.test(q.file ?? "")) bad("prepared");
  }
  const out = { repo: p.repo, plan: p.plan, step: p.step, branch: p.branch, start_ref: p.start_ref, base: p.base, issue: p.issue, jig_sha: p.jig_sha, key: p.key, prepared: p.prepared ?? null };
  if (p.check !== payloadCheck(out)) throw new Error(`the payload in ${file} does not match its check field, so it was not copied exactly; copy the routine-fire-payload block into it again, unchanged`);
  return out;
}

/**
 * Writes `.jig/current-step.json`, unless it already names the same step; throws when it names another. Returns
 * `{ file, existed }`.
 */
export function writeStepFile(root, { plan, step }) {
  const file = path.join(root, ".jig", "current-step.json");
  if (fs.existsSync(file)) {
    const have = readJson(file);
    if (have?.plan === plan && have?.step === step) return { file, existed: true };
    throw new Error(`.jig/current-step.json already names ${JSON.stringify(have)}; this session is Step ${step} of ${plan}`);
  }
  writeJson(file, { plan, step });
  return { file, existed: false };
}

function identity(root) {
  const args = [];
  if (!git(root, ["config", "user.name"]).out) args.push("-c", "user.name=anvil-loop[bot]");
  if (!git(root, ["config", "user.email"]).out) args.push("-c", "user.email=anvil-loop@users.noreply.github.com");
  return args;
}

/** Reviewer memory and the project's memory directory are appended to by every step, so a worker's merges union them. */
function unionMemory(root, memoryDir) {
  const attrs = git(root, ["rev-parse", "--git-path", "info/attributes"]).out;
  if (!attrs) return;
  const file = path.resolve(root, attrs);
  for (const line of [".claude/agent-memory/** merge=union", ...(memoryDir ? [unionLine(memoryDir)] : [])]) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (text.split(/\r?\n/).includes(line)) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`);
  }
}

function mergeOrAbort(root, ref, what, memoryDir, attrTree) {
  if (git(root, ["merge-base", "--is-ancestor", ref, "HEAD"]).code === 0) return { merged: false, problem: null };
  unionMemory(root, memoryDir);
  const r = git(root, [...attrSourceArgs(root, attrTree), ...identity(root), "merge", "--no-edit", "-q", ref]);
  if (r.code === 0) return { merged: true, problem: null };
  const conflicts = git(root, ["diff", "--name-only", "--diff-filter=U"]).out.split("\n").filter(Boolean).slice(0, 20);
  git(root, ["merge", "--abort"]);
  return { merged: false, problem: `merging ${what} into the worker branch conflicts${conflicts.length ? ` in ${conflicts.join(", ")}` : `: ${clip(r.err, 200)}`}; settle it only with git ${attrSourceArgs(root, attrTree).join(" ")} merge ${ref}` };
}

function planAt(root, rev, plan) {
  const entry = /^(\d+) blob ([0-9a-f]+)\t/.exec(git(root, ["ls-tree", "-z", rev, "--", plan]).raw.split("\0")[0] ?? "");
  if (!entry) return null;
  const blob = must(git(root, ["cat-file", "blob", entry[2]]), `reading ${plan} at ${rev}`);
  return { mode: entry[1], text: blob.raw };
}

function restoreStartPlan(root, p, amend) {
  const start = planAt(root, p.start_ref, p.plan);
  if (!start || !REGULAR.has(start.mode)) return null;
  const have = planAt(root, "HEAD", p.plan);
  const changed = have && REGULAR.has(have.mode) ? changedChapters(start.text, have.text, { shared: true }) : ["file (it is gone or no longer a regular file)"];
  if (have && REGULAR.has(have.mode) && stepsContract(start.text) !== stepsContract(have.text)) changed.push("## Phased steps (a heading, Depends on or Files)");
  if (!changed.length) return null;
  must(git(root, ["checkout", p.start_ref, "--", p.plan]), `restoring ${p.plan} from the wave's start`);
  const message = amend && git(root, ["rev-parse", "-q", "--verify", "HEAD^2"]).out === p.start_ref ? ["--amend", "--no-edit"] : ["-m", `start: give ${p.branch} the plan of the wave's start back`];
  must(git(root, [...identity(root), "commit", "-q", "--no-verify", ...message]), `committing ${p.plan} from the wave's start`);
  return changed;
}

function must(r, what) {
  if (r.code !== 0) throw new Error(`${what} failed: ${clip(r.err, 200)}`);
  return r;
}

/** Runs a git fetch, once more after a failure (a cloud VM's network blips). */
function fetchOnce(root, args, what) {
  const first = git(root, ["fetch", "-q", ...args]);
  return must(first.code === 0 ? first : git(root, ["fetch", "-q", ...args]), what);
}

function fetchCommit(root, sha, what) {
  if (git(root, ["cat-file", "-e", `${sha}^{commit}`]).code === 0) return;
  fetchOnce(root, ["origin", sha], `fetching ${what} ${sha}`);
}

/** Unpacks `jig/bin` at `sha` into `pinDir`, unless a pinned copy is already there; returns the pinned directory. */
function pinJig(root, sha, pinDir) {
  const bin = path.join(pinDir, "jig/bin");
  if (fs.existsSync(path.join(bin, "dispatch-cloud.mjs"))) return bin;
  const archive = must(git(root, ["archive", "--format=tar", sha, "jig/bin"], { encoding: "buffer" }), `reading jig/bin at ${sha}`);
  fs.mkdirSync(pinDir, { recursive: true });
  const tar = spawnSync("tar", ["-x", "-C", pinDir], { input: archive.raw });
  if (tar.status !== 0) throw new Error(`unpacking jig/bin into ${pinDir} failed: ${clip(tar.stderr, 200)}`);
  if (!fs.existsSync(path.join(bin, "dispatch-cloud.mjs"))) throw new Error(`${sha} carries no jig/bin/dispatch-cloud.mjs`);
  return bin;
}

/**
 * Why the wave's start or `origin/<base>` is not merged into HEAD, or null when both are (a base that changes
 * `.github/workflows/` is never merged, so it is not asked for). `{ problem, skipped }`.
 */
export function missingMerges(root, p) {
  const baseRef = `refs/remotes/origin/${p.base}`;
  const merge = ref => `git ${attrSourceArgs(root, p.jig_sha).join(" ")} merge ${ref}`;
  if (git(root, ["merge-base", "--is-ancestor", p.start_ref, "HEAD"]).code !== 0) return { problem: `the wave's start ${p.start_ref} is not merged into ${p.branch}; merge it (${merge(p.start_ref)}), settle any conflict, commit, and run start again`, skipped: false };
  if (git(root, ["rev-parse", "-q", "--verify", `${baseRef}^{commit}`]).code !== 0) return { problem: `origin/${p.base} was never fetched into this clone, so whether it is merged cannot be told; run start, which fetches and merges it`, skipped: false };
  if (git(root, ["merge-base", "--is-ancestor", baseRef, "HEAD"]).code === 0) return { problem: null, skipped: false };
  if (git(root, ["diff", "--name-only", `HEAD...${baseRef}`, "--", ".github/workflows"]).out) return { problem: null, skipped: true };
  return { problem: `origin/${p.base} is not merged into ${p.branch}; merge it (${merge(`origin/${p.base}`)}), settle any conflict, commit, and run start again`, skipped: false };
}

/**
 * Prepares the cloud checkout for the payload's step: `{ ready, problem, fatal, … }`. `fatal` marks a problem the
 * session cannot settle (the environment lacks JIG_HEADLESS=1, origin lacks the base). A second run in the same
 * session (the step file already names the step and the worker branch is checked out) only fetches a missing
 * `origin/<base>`, re-pins and re-reads the hand-over when they are missing. Throws on a git or read error.
 * @param {{ root: string, payload: ReturnType<typeof readPayload>, pinDir?: string }} args
 * @param {{ env?: Record<string, string | undefined> }} [deps]
 */
export function startStep({ root, payload, pinDir = PIN_DIR }, { env = process.env } = {}) {
  const p = payload;
  const report = { ready: false, plan: p.plan, step: p.step, branch: p.branch, issue: p.issue, stepFile: null, checkout: null, memory: null, startMerged: false, base: null, pinned: null, prepared: null, planRestored: null, head: null, problem: null, fatal: false };
  const written = writeStepFile(root, p);
  report.stepFile = path.relative(root, written.file);
  const rerun = written.existed && git(root, ["symbolic-ref", "-q", "--short", "HEAD"]).out === p.branch;
  const baseRef = `refs/remotes/origin/${p.base}`;
  const integration = integrationBranch(p.plan);
  let heads = new Set();
  if (!rerun) {
    if (git(root, ["status", "--porcelain", "--untracked-files=no"]).out) throw new Error("the checkout has uncommitted changes to tracked files");
    if (git(root, ["rev-parse", "--is-shallow-repository"]).out === "true") fetchOnce(root, ["--unshallow", "origin"], "unshallowing the clone");
    const listed = must(git(root, ["ls-remote", "--heads", "origin", `refs/heads/${p.base}`, `refs/heads/${p.branch}`, `refs/heads/${integration}`]), "git ls-remote origin");
    heads = new Set(listed.out.split("\n").map(l => l.split("\t")[1]).filter(Boolean));
    const refspecs = [p.base, p.branch, integration].filter(b => heads.has(`refs/heads/${b}`)).map(b => `+refs/heads/${b}:refs/remotes/origin/${b}`);
    if (refspecs.length) fetchOnce(root, ["origin", ...refspecs], "git fetch origin");
    fetchCommit(root, p.start_ref, "the wave's start");
  }
  fetchCommit(root, p.jig_sha, "the pinned jig commit");
  report.pinned = pinJig(root, p.jig_sha, pinDir);
  const fatal = problem => Object.assign(report, { problem, fatal: true });
  if (env.JIG_HEADLESS !== "1") return fatal("JIG_HEADLESS is not 1 in this session, so no done-gate, guardrail or reviewer-verdict hook is active; set JIG_HEADLESS=1 on the routine's cloud environment");

  if (rerun) {
    report.checkout = "rerun";
    if (git(root, ["rev-parse", "-q", "--verify", `${baseRef}^{commit}`]).code !== 0) fetchOnce(root, ["origin", `+refs/heads/${p.base}:${baseRef}`], `fetching origin/${p.base}`);
    const merges = missingMerges(root, p);
    report.problem = merges.problem;
    if (merges.skipped) report.base = "skipped: it changes .github/workflows/";
  } else {
    if (!heads.has(`refs/heads/${p.base}`)) return fatal(`origin has no branch ${p.base} to merge before the step`);
    if (git(root, ["rev-parse", "-q", "--verify", `refs/heads/${p.branch}^{commit}`]).code === 0) {
      must(git(root, ["checkout", "-q", p.branch]), `checking out ${p.branch}`);
      report.checkout = "local";
    } else if (heads.has(`refs/heads/${p.branch}`)) {
      must(git(root, ["checkout", "-q", "-b", p.branch, `refs/remotes/origin/${p.branch}`]), `checking out ${p.branch} from origin`);
      report.checkout = "origin";
    } else {
      must(git(root, ["checkout", "-q", "-b", p.branch, p.start_ref]), `checking out ${p.start_ref} as ${p.branch}`);
      report.checkout = "new";
    }
    report.memory = memoryUnionDir(root, p.jig_sha);
    const start = mergeOrAbort(root, p.start_ref, `the wave's start ${p.start_ref}`, report.memory, p.jig_sha);
    report.startMerged = start.merged;
    report.problem = start.problem;
    if (report.checkout !== "new") report.planRestored = restoreStartPlan(root, p, start.merged);
    if (!report.problem) {
      if (git(root, ["diff", "--name-only", `HEAD...${baseRef}`, "--", ".github/workflows"]).out) report.base = "skipped: it changes .github/workflows/";
      else {
        const base = mergeOrAbort(root, baseRef, `origin/${p.base}`, report.memory, p.jig_sha);
        report.base = base.problem ? "conflict" : base.merged ? "merged" : "current";
        report.problem = base.problem;
      }
    }
  }

  if (p.prepared) {
    const want = path.basename(String(configValue(loadConfig(root), "verify.prepareArtifact") ?? ""));
    if (p.prepared.file !== want) throw new Error(`the payload hands over ${p.prepared.file}, but jig.config.json verify.prepareArtifact names ${want || "nothing"}`);
    if (git(root, ["ls-files", "--error-unmatch", "--", p.prepared.file]).code === 0) throw new Error(`${p.prepared.file} is tracked; the hand-over writes only an untracked file`);
    if (!(rerun && fs.existsSync(path.join(root, p.prepared.file)))) {
      fetchOnce(root, ["origin", `+refs/heads/${p.prepared.ref}:refs/jig/prepared`], `fetching ${p.prepared.ref}`);
      const got = git(root, ["rev-parse", "refs/jig/prepared^{commit}"]).out;
      if (got !== p.prepared.commit) throw new Error(`${p.prepared.ref} is at ${got || "nothing"}, not the commit ${p.prepared.commit} the payload names`);
      const blob = must(git(root, ["cat-file", "blob", `${p.prepared.commit}:${p.prepared.file}`], { encoding: "buffer" }), `reading ${p.prepared.file} from ${p.prepared.commit}`);
      fs.writeFileSync(path.join(root, p.prepared.file), blob.raw);
      git(root, ["update-ref", "-d", "refs/jig/prepared"]);
    }
    report.prepared = p.prepared.file;
  }
  report.head = git(root, ["rev-parse", "HEAD"]).out;
  report.ready = !report.problem;
  return report;
}

/**
 * The session ids the step's done-gate record, reviewer verdicts and earlier `status` runs name: the runs whose
 * refusals the gate checks. They are kept in `dod/step-<N>.sessions.json`, since the gate rewrites the record
 * without the done-gate's session.
 */
export function stepSessions(root, plan, step) {
  const kept = readJson(dodFile(root, plan, step).replace(/\.json$/, ".sessions.json"));
  const ids = [readJson(dodFile(root, plan, step))?.gate?.session, ...(Array.isArray(kept) ? kept : [])];
  try {
    ids.push(...readArtifacts(root, plan, step).map(a => a.session));
  } catch {}
  return [...new Set(ids.filter(s => typeof s === "string" && SESSION.test(s)))].sort();
}

const regularMtime = file => {
  try {
    const st = fs.lstatSync(file);
    return st.isFile() ? st.mtimeMs : null;
  } catch {
    return null;
  }
};

/**
 * `{ prompt, output, transcripts }`: the digest's prompt and output tokens summed over the turns of each session's
 * transcript (the newest `<id>.jsonl` in a `projects/` directory) and of every `agent-*.jsonl` in its subagent directories, and how
 * many transcripts were read; null when none was. A transcript that cannot be found or read is not counted.
 */
export function sessionUsage(configDir, sessions) {
  const projects = path.join(configDir, "projects");
  let dirs = [];
  try {
    dirs = fs.readdirSync(projects);
  } catch {}
  const files = [];
  for (const id of new Set(sessions)) {
    if (!SESSION.test(id)) continue;
    const own = dirs.map(d => path.join(projects, d, `${id}.jsonl`)).map(f => [f, regularMtime(f)]).filter(([, m]) => m !== null).sort((a, b) => b[1] - a[1]);
    if (own.length) files.push({ file: own[0][0], sidechain: false });
    for (const dir of subagentDirs(configDir, id)) {
      let names = [];
      try {
        names = fs.readdirSync(dir);
      } catch {}
      for (const n of names.sort()) if (/^agent-.+\.jsonl$/.test(n) && regularMtime(path.join(dir, n)) !== null) files.push({ file: path.join(dir, n), sidechain: true });
    }
  }
  const usage = { prompt: 0, output: 0, transcripts: 0 };
  for (const { file, sidechain } of files) {
    let turns;
    try {
      turns = digest(parseTranscript(fs.readFileSync(file, "utf8")).entries, { sidechain }).turns;
    } catch {
      continue;
    }
    usage.transcripts++;
    for (const t of turns) {
      usage.prompt += t.prompt;
      usage.output += t.output;
    }
  }
  return usage.transcripts ? usage : null;
}

function readCount(file) {
  try {
    const n = Number(fs.readFileSync(file, "utf8").trim());
    return tally(n) ? n : 0;
  } catch {
    return 0;
  }
}

function postComment(gh, p, status) {
  const body = statusBody({ step: p.step, branch: p.branch, ...status }, p.key);
  const posted = ghJson(gh, ["-X", "POST", `repos/${p.repo}/issues/${p.issue}/comments`, "--input", "-"], { body });
  if (posted.error) throw new Error(`posting the status on #${p.issue} failed: ${posted.error}`);
  return { url: typeof posted.json?.html_url === "string" ? posted.json.html_url : null, body };
}

/**
 * Posts the step's status comment; returns `{ status, head, comment_url, body }`. Throws when it cannot.
 * @param {{ root: string, payload: ReturnType<typeof readPayload>, blocked?: string | null }} args
 * @param {Record<string, any>} [deps] `gh`, `gate` (step-gate's stepGate) and `configDir` (where transcripts are) stand-ins
 */
export async function postStatus({ root, payload, blocked = null }, { gh = defaultGh, gate = stepGate, configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude") } = {}) {
  const p = payload;
  const dirty = git(root, ["status", "--porcelain", "--untracked-files=normal"]).out;
  if (dirty) throw new Error(`the checkout has uncommitted changes; commit them to ${p.branch} (an escalation fragment included) first:\n${dirty.split("\n").slice(0, 10).join("\n")}`);
  const local = git(root, ["rev-parse", "-q", "--verify", `refs/heads/${p.branch}^{commit}`]).out;
  let pushError = null;
  const remoteHead = () => {
    const listed = git(root, ["ls-remote", "origin", `refs/heads/${p.branch}`]);
    if (listed.code === 0) return listed.out.split(/\s/)[0] || "";
    if (!blocked) throw new Error(`git ls-remote origin failed: ${clip(listed.err, 200)}`);
    pushError = `${p.branch} could not be read from origin (${clip(listed.err, 120)}), so whether its escalation fragment is there could not be confirmed`;
    return null;
  };
  let pushed = remoteHead();
  if (pushed !== null && local && local !== p.start_ref && pushed !== local) {
    const push = git(root, ["push", "-q", "origin", `refs/heads/${p.branch}:refs/heads/${p.branch}`]);
    pushed = remoteHead();
    if (pushed !== null && pushed !== local) pushError = `${p.branch} could not be pushed (${clip(push.err || "the remote is elsewhere", 200)})`;
  }
  const baseRef = `refs/remotes/origin/${p.base}`;
  const notWork = [p.start_ref, ...(git(root, ["rev-parse", "-q", "--verify", `${baseRef}^{commit}`]).code === 0 ? [baseRef] : [])];
  const worked = Boolean(local) && Number(git(root, ["rev-list", "--count", "--no-merges", "--first-parent", local, "--not", ...notWork]).out) > 0;

  let status;
  if (blocked) status = { status: "BLOCKED", dod: null, reviews: [], problems: [clip(blocked, 300), ...(pushError ? [/could not be confirmed$/.test(pushError) ? pushError : `${pushError}, so its escalation fragment is not on origin`] : [])], usage: sessionUsage(configDir, stepSessions(root, p.plan, p.step)) };
  else {
    if (pushError) throw new Error(`${pushError}; push it, or post the step with --blocked "<reason>"`);
    if (git(root, ["symbolic-ref", "-q", "--short", "HEAD"]).out !== p.branch) throw new Error(`the checkout is not on ${p.branch}; the step gate grades the checked-out tree`);
    if (!worked) throw new Error(`${p.branch} has no commit of its own past the wave's start and ${p.base} (merges do not count); commit the step's work first`);
    const merges = missingMerges(root, p);
    if (merges.problem) throw new Error(merges.problem.replace("and run start again", "and run status again"));
    const sessions = stepSessions(root, p.plan, p.step);
    writeJson(dodFile(root, p.plan, p.step).replace(/\.json$/, ".sessions.json"), sessions);
    fs.rmSync(dodFile(root, p.plan, p.step), { force: true });
    const g = await gate({ root, plan: p.plan, step: p.step, sessions, configDir, since: p.start_ref });
    const reviews = (g.reviews ?? []).map(r => ({ agent: r.agent, verdict: r.verdict, blockers: Array.isArray(r.blockers) ? r.blockers.length : Number.isInteger(r.blockers) ? r.blockers : 0 }));
    const refusals = cloudFile(root, p.plan, p.step).replace(/\.json$/, ".refusals");
    if (!g.ok) {
      try {
        fs.mkdirSync(path.dirname(refusals), { recursive: true });
        fs.writeFileSync(refusals, `${readCount(refusals) + 1}\n`);
      } catch {}
      throw new Error(`the step gate refused Step ${p.step}, so nothing was posted:\n${g.problems.slice(0, 10).map(x => `- ${clip(x, 400)}`).join("\n")}\nfix what it names and run status again, or, when you cannot, post it with --blocked "<reason>"`);
    }
    status = { status: "DONE", dod: typeof g.dod?.verdict === "string" ? g.dod.verdict : null, reviews, problems: [], usage: sessionUsage(configDir, sessions), grade_rounds: readCount(refusals) };
  }
  const head = local && pushed === local ? local : null;
  const { url, body } = postComment(gh, p, { ...status, head });
  return { status: status.status, head, comment_url: url, body };
}

function parseArgs(argv) {
  const cmd = argv[0];
  if (!["fire", "cleanup", "start", "status"].includes(cmd)) throw new Error("usage: dispatch-cloud.mjs fire|cleanup|start|status … (see the header of jig/bin/dispatch-cloud.mjs)");
  const opts = { cmd, root: process.cwd(), format: "json", deadlineMin: DEADLINE_MIN, pollS: POLL_S, pinDir: PIN_DIR };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--format=")) {
      opts.format = a.slice("--format=".length);
      if (!FORMATS.includes(opts.format)) throw new Error(`unknown format: ${opts.format} (expected ${FORMATS.join("|")})`);
      continue;
    }
    if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
    const value = argv[++i];
    const int = () => {
      if (!/^[1-9]\d*$/.test(value)) throw new Error(`${a} needs a positive whole number, not "${value}"`);
      return Number(value);
    };
    if (a === "--plan") opts.plan = value;
    else if (a === "--step") opts.step = int();
    else if (a === "--start-ref") opts.startRef = value;
    else if (a === "--base") opts.base = value;
    else if (a === "--repo") opts.repo = value;
    else if (a === "--jig-sha") opts.jigSha = value;
    else if (a === "--branch") opts.branch = value;
    else if (a === "--issue") opts.issue = int();
    else if (a === "--prepared") opts.prepared = path.resolve(value);
    else if (a === "--deadline") opts.deadlineMin = int();
    else if (a === "--poll") opts.pollS = int();
    else if (a === "--payload") opts.payload = path.resolve(value);
    else if (a === "--pin-dir") opts.pinDir = path.resolve(value);
    else if (a === "--blocked") opts.blocked = value;
    else if (a === "--root") opts.root = path.resolve(value);
    else throw new Error(`unknown argument ${a}`);
  }
  if (cmd === "fire" || cmd === "cleanup") {
    const need = cmd === "fire" ? [["plan", "--plan"], ["step", "--step"], ["startRef", "--start-ref"], ["base", "--base"], ["repo", "--repo"], ["jigSha", "--jig-sha"]] : [["plan", "--plan"], ["step", "--step"]];
    for (const [k, flag] of need) if (opts[k] === undefined) throw new Error(`${cmd} needs ${flag}`);
  } else if (!opts.payload) throw new Error(`${cmd} needs --payload <file>`);
  if (opts.blocked !== undefined && (cmd !== "status" || !oneLine(opts.blocked))) throw new Error("--blocked takes the reason the step stopped, and only with status");
  return opts;
}

/**
 * @param {string[]} argv
 * @param {Record<string, any>} [io] `out`, `err`, `env`, and the stand-ins fireStep, startStep and postStatus take
 */
export async function main(argv, { out = console.log, err = console.error, env = process.env, ...deps } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`dispatch-cloud: ${e.message}`);
    return 2;
  }
  let payload = null;
  let stepFileBefore = false;
  try {
    if (opts.cmd === "fire") {
      const report = await fireStep({ ...opts, env }, { log: err, ...deps });
      out(opts.format === "verdict" ? report.verdict : JSON.stringify(report, null, 2));
      if (report.verdict !== "CLOUD_DONE") err(`dispatch-cloud: Step ${report.step} ended ${report.verdict}: ${report.problems.join("; ")}`);
      return report.verdict === "CLOUD_DONE" ? 0 : 1;
    }
    if (opts.cmd === "cleanup") {
      out(dropPrepared(deps.gh ?? defaultGh, { root: opts.root, plan: opts.plan, step: opts.step, log: err }));
      return 0;
    }
    payload = readPayload(opts.payload);
    if (opts.cmd === "start") {
      stepFileBefore = fs.existsSync(path.join(opts.root, ".jig", "current-step.json")) || git(opts.root, ["rev-parse", "-q", "--verify", `refs/heads/${payload.branch}`]).code === 0;
      const report = startStep({ root: opts.root, payload, pinDir: opts.pinDir }, { env });
      out(opts.format === "verdict" ? (report.ready ? "CLOUD_READY" : "CLOUD_BLOCKED") : JSON.stringify(report, null, 2));
      if (report.ready) return 0;
      if (report.fatal) {
        postComment(deps.gh ?? defaultGh, payload, { status: "BLOCKED", head: null, dod: null, reviews: [], problems: [clip(report.problem, 300)] });
        err(`dispatch-cloud: ${report.problem}; posted a BLOCKED status for the step, so end the session on its BLOCKED sentinel`);
      } else {
        err(`dispatch-cloud: ${report.problem}; settle it if you can, else commit an escalation fragment, push, and run: node ${path.join(opts.pinDir, "jig/bin/dispatch-cloud.mjs")} status --payload <file> --blocked "<reason>"`);
      }
      return 1;
    }
    const posted = await postStatus({ root: opts.root, payload, blocked: opts.blocked ?? null }, deps);
    out(opts.format === "verdict" ? `CLOUD_STATUS_${posted.status}` : JSON.stringify(posted, null, 2));
    return 0;
  } catch (e) {
    err(`dispatch-cloud: ${e.message}`);
    if (opts.cmd === "start" && payload && stepFileBefore) err("dispatch-cloud: this session ran start before, so nothing was posted; settle what failed and run start again, or post the step with status --blocked \"<reason>\"");
    if (opts.cmd === "start" && payload && !stepFileBefore) {
      try {
        postComment(deps.gh ?? defaultGh, payload, { status: "BLOCKED", head: null, dod: null, reviews: [], problems: [clip(`start failed: ${e.message}`, 300)] });
        err("dispatch-cloud: posted a BLOCKED status for the step; end the session on its BLOCKED sentinel");
      } catch (posting) {
        err(`dispatch-cloud: ${posting.message}`);
      }
    }
    if (opts.format === "verdict") out("CLOUD_ERROR");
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
  main(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}
