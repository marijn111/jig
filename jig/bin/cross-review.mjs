#!/usr/bin/env node
/**
 * An advisory second opinion on one step's diff, from models outside the family that wrote and reviewed it — zero
 * dependencies, node built-ins only.
 *
 *   node jig/bin/cross-review.mjs --plan <rel> --step N [--root <dir>] [--records <dir>] [--config <file>]
 *     [--since <commit>] [--start <commit>] [--head <commit>] [--out-dir <dir>]
 *
 * `review.cross` in the config (`--config`, else the checkout's jig.config.json) names an OpenAI-compatible endpoint
 * (`baseUrl`, OpenRouter by default) and the `models` to ask; the key is read from JIG_CROSS_REVIEW_KEY. Each model
 * gets the step's section of the plan (at `--start`, else the checkout's), the diff from `--since` (else the record's
 * `since`) to `--head`'s tree (else the working tree), lockfiles left out and the diff kept within `maxDiffChars`, and the findings the
 * step's reviewers recorded on the gate's tree or the diff's end tree, and is asked only for what they missed and for the blockers it disputes. `--records` holds
 * the step's records (default `<root>/.anvil-runs`); `--start` is a commit `--since` must descend from. On OpenRouter
 * the request goes to providers that do not collect it, and with `privacy: "zdr"` (the default) to ones that keep
 * nothing.
 *
 * anvil-step.yml runs it in a job of its own once a step's worker has passed, so the key never reaches code from the
 * worker's branch; it never changes a step's outcome. Writes `<out-dir>/<slug>/cross/step-<N>.json` and prints the
 * result (`null` when `review.cross` is unset). Exit codes: 0, 2 usage error.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkCrossReview, configValue, loadConfig, readConfigFile } from "./config-check.mjs";
import { slugOf } from "./dod-stop-gate.mjs";
import { REVIEWERS, VERDICTS, lastJsonFence, planFromTop, readArtifacts, treeExcludes, treeState } from "./review-artifact.mjs";

export const KEY_ENV = "JIG_CROSS_REVIEW_KEY";
export const CROSS_DEFAULTS = { baseUrl: "https://openrouter.ai/api/v1", timeoutS: 300, maxDiffChars: 400000, privacy: "zdr" };
export const SEVERITIES = ["blocker", "should_fix", "nit"];
export const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock|go\.sum)$/;
const MAX_ITEMS = 30;
const TEXT_CHARS = 600;
const SECTION_CHARS = 8000;
const MAX_OUTPUT_TOKENS = 32000;
const NOTICE_CHARS = 60;
const MAX_LISTED = 50;
const MAX_PRIOR_LINES = 80;
const SEVERITY_WORDS = {
  blocker: "blocker", critical: "blocker", high: "blocker", severe: "blocker", p0: "blocker",
  should_fix: "should_fix", medium: "should_fix", major: "should_fix", p1: "should_fix", p2: "should_fix",
  nit: "nit", low: "nit", minor: "nit", info: "nit", informational: "nit", suggestion: "nit", trivial: "nit", p3: "nit",
};

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const oneLine = s => String(s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const text = (v, n = TEXT_CHARS) => (typeof v === "string" && oneLine(v) ? clip(oneLine(v), n) : null);
const asText = v => (typeof v === "string" ? v : JSON.stringify(v));

function git(root, args) {
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return res.status === 0 ? res.stdout : null;
}

/** `review.cross` with its defaults filled in, `null` when unset, or `{ invalid }` naming the first problem. */
export function crossSettings(config) {
  const raw = configValue(config, "review.cross");
  if (raw === undefined || raw === null) return null;
  const problems = checkCrossReview(raw);
  if (problems.length) return { invalid: problems[0] };
  return { ...CROSS_DEFAULTS, ...raw, baseUrl: (raw.baseUrl ?? CROSS_DEFAULTS.baseUrl).replace(/\/+$/, "") };
}

export function isOpenRouter(baseUrl) {
  try {
    return /(?:^|\.)openrouter\.ai$/.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/** The `### Step N` section of the plan, up to the next heading of level 2 or 3. */
export function stepSection(planText, step) {
  const lines = planText.split(/\r?\n/);
  const start = lines.findIndex(l => new RegExp(`^### Step ${step}\\b`).test(l));
  if (start === -1) return "";
  let end = lines.length;
  for (let k = start + 1; k < lines.length; k++) {
    if (/^#{2,3} /.test(lines[k])) {
      end = k;
      break;
    }
  }
  return clip(lines.slice(start, end).join("\n").trim(), SECTION_CHARS);
}

/** The gate's record of the step and the directory holding it, from `records` laid out as the worker uploaded it. */
export function gateRecord(records, plan, step) {
  const slug = slugOf(plan);
  for (const dir of [path.join(records, slug), path.join(records, ".anvil-runs", slug)]) {
    const file = path.join(dir, "dod", `step-${step}.json`);
    try {
      if (fs.lstatSync(file).isFile()) return { record: JSON.parse(fs.readFileSync(file, "utf8")), dir };
    } catch {}
  }
  return { record: null, dir: path.join(records, slug) };
}

/** The findings the step's reviewers recorded on any of `trees`: `[{ agent, verdict, blockers, should_fix }]`. */
export function priorFindings(reviewsDir, step, trees) {
  return readArtifacts(null, null, step, reviewsDir)
    .filter(a => REVIEWERS.includes(a.agent) && VERDICTS.includes(a.verdict) && trees.has(a.tree ?? null))
    .map(a => ({
      agent: a.agent,
      verdict: a.verdict,
      blockers: (Array.isArray(a.blockers) ? a.blockers : []).map(b => clip(oneLine(asText(b)), TEXT_CHARS)),
      should_fix: (Array.isArray(a.should_fix) ? a.should_fix : []).map(b => clip(oneLine(asText(b)), TEXT_CHARS)),
    }));
}

/**
 * `{ text, files, chars, context, clipped, omitted, unshown }`: the diff from `since` to `tree`, the paths the tree
 * leaves out left out of it too (or they would read as deleted) and lockfiles omitted, with 20 lines of context, or
 * 3, or none, the most that fits in `max` characters. The whole text stays within `max`: every file shown keeps its
 * header, files whose headers no longer fit are only named (`unshown`), and the rest is shared fairly, a small file's
 * unused share going to the larger ones and a cut file paying for its notice. `files` are the paths a finding may
 * name: the diff's, less lockfiles and unshown files.
 */
export function stepDiff(root, plan, since, tree, max) {
  const top = git(root, ["rev-parse", "--show-toplevel"])?.trim();
  if (!top) return { error: "not a git checkout" };
  const excludes = treeExcludes(root, plan, top).map(p => `:(top,exclude,literal)${p}`);
  const diff = ["-c", "core.quotePath=false", "-c", "diff.submodule=short", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M"];
  const status = git(top, [...diff, "--name-status", "-z", since, tree, "--", ...excludes]);
  if (status === null) return { error: `git diff ${since.slice(0, 12)} ${tree.slice(0, 12)} failed` };
  const fields = status.split("\0");
  const entries = [];
  for (let k = 0; k < fields.length && fields[k]; ) {
    const n = /^[RC]/.test(fields[k]) ? 2 : 1;
    entries.push({ from: fields[k + 1], to: fields[k + n] });
    if (fields[k].startsWith("T")) entries.push({ from: fields[k + 1], to: fields[k + 1] });
    k += 1 + n;
  }
  let named = [];
  let chars = 0;
  let context = 20;
  for (context of [20, 3, 0]) {
    const out = git(top, [...diff, `-U${context}`, "--src-prefix=a/", "--dst-prefix=b/", since, tree, "--", ...excludes]);
    if (out === null) return { error: `git diff ${since.slice(0, 12)} ${tree.slice(0, 12)} failed` };
    chars = out.length;
    const chunks = out.split(/^(?=diff --git )/m).filter(c => c.startsWith("diff --git "));
    named = chunks.map((c, i) => {
      if (chunks.length === entries.length) return { text: c, ...entries[i] };
      const m = /^diff --git (?:"a\/(.*?)"|a\/(.*?)) (?:"b\/(.*)"|b\/(.*))$/m.exec(c);
      return { text: c, from: m?.[1] ?? m?.[2] ?? "", to: m?.[3] ?? m?.[4] ?? "" };
    });
    if (named.filter(c => !LOCKFILE.test(c.to)).reduce((n, c) => n + c.text.length, 0) <= max) break;
  }
  const omitted = named.filter(c => LOCKFILE.test(c.to)).map(c => c.to);
  const kept = named.filter(c => !LOCKFILE.test(c.to));
  const headerOf = c => (m => (m ? m.index : c.text.length))(/^@@ /m.exec(c.text));
  let room = max;
  const take = new Map();
  const unshown = [];
  const body = c => c.text.length - headerOf(c);
  const reserve = c => Math.min(body(c), NOTICE_CHARS);
  for (const c of kept) {
    if (headerOf(c) + reserve(c) <= room) {
      take.set(c, headerOf(c));
      room -= headerOf(c) + reserve(c);
    } else unshown.push(c);
  }
  const listed = kept.filter(c => take.has(c));
  [...listed].sort((a, b) => body(a) - body(b)).forEach((c, i, all) => {
    if (!body(c)) return;
    const fair = Math.floor(room / (all.length - i));
    const cut = body(c) > fair + reserve(c);
    room -= cut ? fair : body(c) - reserve(c);
    take.set(c, headerOf(c) + (cut ? fair : body(c)));
  });
  const clipped = [];
  const shown = listed.map(c => {
    const keep = take.get(c);
    if (keep >= c.text.length) return c.text;
    clipped.push(c.to);
    const cut = Math.max(c.text.lastIndexOf("\n", keep), 0);
    return `${c.text.slice(0, cut)}\n… (cut: ${c.text.length - cut} more characters)\n`;
  });
  const hidden = new Set([...named.filter(c => LOCKFILE.test(c.to)), ...unshown].flatMap(c => [c.from, c.to]));
  const paths = entries.flatMap(e => [e.from, e.to]).filter(p => p && !hidden.has(p));
  const unique = list => [...new Set(list)];
  return { text: shown.join(""), files: unique(paths), chars, context, clipped: unique(clipped), omitted: unique(omitted), unshown: unique(unshown.map(c => c.to)) };
}

export const SYSTEM_PROMPT = [
  "You are an adversarial code reviewer giving a second opinion. A model from another family implemented this change, and reviewers from that family have already read it; their findings are listed below.",
  "Find what they missed: bugs, security vulnerabilities, logic errors, race conditions, edge cases, missing error handling and architectural violations. Ignore style, formatting and naming.",
  "Do not repeat a listed finding, even in other words. Report only what you can tie to a file in the diff, and name that file as the diff names it. When you think a listed blocker is wrong, say so under `disputed`.",
  "End your answer with one fenced json block of this shape, and nothing after it:",
  "```json",
  '{"verdict": "PASS | CHANGES_REQUESTED | FAIL", "new_findings": [{"severity": "blocker | should_fix | nit", "file": "path/in/the/diff", "line": 1, "summary": "what is wrong", "why": "why it matters", "fix": "how to fix it"}], "disputed": [{"finding": "the listed finding", "reason": "why it is wrong"}]}',
  "```",
  "PASS means you found nothing new worth fixing; FAIL means a new blocker.",
].join("\n");

/** The user message: the step, what the reviewers already said, and the diff. */
export function userPrompt({ plan, step, section, prior, diff, since }) {
  const all = prior.flatMap(p => [`- ${p.agent} · ${p.verdict}`, ...p.blockers.map(b => `  - blocker: ${b}`), ...p.should_fix.map(s => `  - should_fix: ${s}`)]);
  const said = !all.length
    ? ["- (no reviewer verdict on this tree)"]
    : all.length > MAX_PRIOR_LINES ? [...all.slice(0, MAX_PRIOR_LINES), `- …and ${all.length - MAX_PRIOR_LINES} more lines of findings, not shown`] : all;
  const longest = (diff.text.match(/`{3,}/g) ?? []).reduce((n, run) => Math.max(n, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  const list = names => `${names.slice(0, MAX_LISTED).map(n => clip(oneLine(n), 200)).join(", ")}${names.length > MAX_LISTED ? ` and ${names.length - MAX_LISTED} more` : ""}`;
  const notes = [
    ...(diff.omitted.length ? [`Lockfiles left out of the diff: ${list(diff.omitted)}.`] : []),
    ...(diff.clipped.length ? [`Cut to fit, so only partly shown: ${list(diff.clipped)}. Review what is shown.`] : []),
    ...(diff.unshown.length ? [`Changed but not shown at all, for want of room: ${list(diff.unshown)}.`] : []),
  ];
  return [
    `Plan: ${plan} — Step ${step}`,
    "",
    section || "(the plan has no section for this step)",
    "",
    "Findings the step's reviewers recorded:",
    ...said,
    "",
    `The step's diff (from ${since.slice(0, 12)} to the step's tree, ${diff.context} lines of context):`,
    `${fence}diff`,
    diff.text,
    fence,
    ...(notes.length ? ["", ...notes] : []),
  ].join("\n");
}

function usageOf(u) {
  if (!isObject(u)) return null;
  const n = v => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return { input_tokens: n(u.prompt_tokens), output_tokens: n(u.completion_tokens), cost_usd: n(u.cost) };
}

function contentOf(message) {
  const c = message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter(p => p?.type === "text" && typeof p.text === "string").map(p => p.text).join("\n");
  return "";
}

const TIMEOUT_CODES = new Set(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

/**
 * One chat completion: `{ content, usage, ms }`, or `{ error, usage, ms }`. The key never reaches the result.
 * @param {{ baseUrl: string, key: string, model: string, system: string, user: string, timeoutS: number, privacy: string, fetchImpl?: (url: string, init: { method: string, headers: Record<string, string>, body: string, signal: AbortSignal, redirect: string }) => Promise<Response> }} args
 * @returns {Promise<{ content?: string, error?: string, usage: { input_tokens: number | null, output_tokens: number | null, cost_usd: number | null } | null, ms: number }>}
 */
export async function callModel({ baseUrl, key, model, system, user, timeoutS, privacy, fetchImpl = fetch }) {
  const openrouter = isOpenRouter(baseUrl);
  const body = { model, messages: [{ role: "system", content: system }, { role: "user", content: user }] };
  if (openrouter) {
    body.max_tokens = MAX_OUTPUT_TOKENS;
    body.usage = { include: true };
    if (privacy !== "provider-default") body.provider = privacy === "zdr" ? { data_collection: "deny", zdr: true } : { data_collection: "deny" };
  }
  const started = Date.now();
  const scrub = s => clip(oneLine(String(s ?? "").split(key).join("[key]")), 300);
  const fail = (error, usage = null) => ({ error, usage, ms: Date.now() - started });
  const controller = new AbortController();
  let timer;
  const expired = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutS * 1000);
  });
  const exchange = (async () => {
    const res = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...(openrouter ? { "x-title": "jig cross-review" } : {}) },
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: "error",
    });
    return { res, raw: await res.text() };
  })();
  exchange.catch(() => {});
  let got;
  try {
    got = await Promise.race([exchange, expired]);
  } catch (e) {
    if (controller.signal.aborted || e?.name === "TimeoutError" || TIMEOUT_CODES.has(e?.cause?.code)) return fail(`no answer within ${timeoutS}s`);
    if (e?.cause?.code === "UND_ERR_CONNECT_TIMEOUT") return fail("could not connect to the endpoint in time");
    return fail(`the request failed: ${scrub(e?.cause?.message ?? e?.message)}`);
  } finally {
    clearTimeout(timer);
  }
  if (!got) return fail(`no answer within ${timeoutS}s`);
  const { res, raw } = got;
  if (!res.ok) return fail(`HTTP ${res.status}: ${scrub(raw)}`);
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return fail("the answer is not JSON");
  }
  const usage = usageOf(data?.usage);
  if (data?.error) return fail(`the endpoint answered with an error: ${scrub(data.error.message ?? JSON.stringify(data.error))}`, usage);
  const content = contentOf(data?.choices?.[0]?.message);
  if (data?.choices?.[0]?.finish_reason === "length" && lastJsonFence(content) === null) return fail("the answer hit the output token limit before its verdict", usage);
  if (!content.trim()) return fail("the answer has no message content", usage);
  return { content, usage, ms: Date.now() - started };
}

const severityOf = v => SEVERITY_WORDS[typeof v === "string" ? v.trim().toLowerCase().replace(/[\s-]+/g, "_") : ""] ?? "should_fix";
const pathsOf = v => {
  if (typeof v !== "string") return [];
  const bare = v.trim().replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:[:-]\d+)?)$/, "").replace(/^\.\//, "");
  return [bare, bare.replace(/^[ab]\//, "")];
};

/**
 * `{ verdict, new_findings, disputed }` from a model's answer, or `{ error }`. Every string is clipped to one line,
 * and a finding whose file is not among `files` (the paths the model was shown) is kept with `in_diff: false`.
 * @param {string} answer
 * @param {string[] | null} [files]
 */
export function parseOpinion(answer, files = null) {
  const body = lastJsonFence(answer);
  if (body === null) return { error: "no fenced ```json block in the answer" };
  let data;
  try {
    data = JSON.parse(body);
  } catch (e) {
    return { error: `the json block does not parse: ${clip(oneLine(e.message), 200)}` };
  }
  if (!isObject(data)) return { error: "the json block is not an object" };
  const verdict = typeof data.verdict === "string" ? data.verdict.trim().toUpperCase().replace(/[\s-]+/g, "_") : null;
  if (!VERDICTS.includes(verdict)) return { error: `verdict ${clip(JSON.stringify(data.verdict ?? null), 60)} is not one of ${VERDICTS.join(", ")}` };
  const findings = data.new_findings ?? [];
  const disputed = data.disputed ?? [];
  if (!Array.isArray(findings) || !Array.isArray(disputed)) return { error: "`new_findings` and `disputed` must be arrays" };
  const inDiff = f => (files ? pathsOf(f.file).some(p => files.includes(p)) : true);
  return {
    verdict,
    new_findings: findings
      .filter(f => isObject(f) && text(f.summary))
      .slice(0, MAX_ITEMS)
      .map(f => ({ severity: severityOf(f.severity), file: text(f.file, 200), line: Number.isInteger(f.line) && f.line > 0 ? f.line : null, summary: text(f.summary), why: text(f.why), fix: text(f.fix), in_diff: inDiff(f) })),
    disputed: disputed
      .filter(d => isObject(d) && text(d.finding))
      .slice(0, MAX_ITEMS)
      .map(d => ({ finding: text(d.finding), reason: text(d.reason) })),
  };
}

/** What the models added over the step's reviewers, over the models that answered; only findings on the diff count. */
export function addedValue(models) {
  const answered = models.filter(m => !m.error);
  const anchored = m => m.new_findings.filter(f => f.in_diff !== false);
  const count = pick => answered.reduce((n, m) => n + pick(m), 0);
  return {
    models_answered: answered.length,
    models_with_new: answered.filter(m => anchored(m).length).length,
    new_findings: count(m => anchored(m).length),
    new_blockers: count(m => anchored(m).filter(f => f.severity === "blocker").length),
    disputed: count(m => m.disputed.length),
    unanchored: count(m => m.new_findings.length - anchored(m).length),
  };
}

const isAncestor = (root, a, b) => spawnSync("git", ["merge-base", "--is-ancestor", a, b], { cwd: root }).status === 0;

/** The tree of commit `head` less the paths the gate's tree leaves out, built from objects alone, or null. */
export function headTree(root, plan, head) {
  const top = git(root, ["rev-parse", "--show-toplevel"])?.trim();
  if (!top) return null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jig-cross-"));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(tmp, "index") };
  const run = args => spawnSync("git", args, { cwd: top, encoding: "utf8", env }).status === 0;
  try {
    const specs = treeExcludes(root, plan, top).map(p => `:(top,literal)${p}`);
    if (!run(["read-tree", head]) || !run(["rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch", "--", ...specs])) return null;
    return spawnSync("git", ["write-tree"], { cwd: top, encoding: "utf8", env }).stdout?.trim() || null;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The cross-model review of a step: `null` when `review.cross` is unset, else `{ status: "ran", … }`, or
 * `{ status: "skipped" | "error", reason }`. Never throws for a model's failure: each model's error is its own.
 * With `head` (which needs `start`, `config` and `records`) the diff ends at that commit's tree and nothing is read
 * from the working tree. Without it the diff ends at the working tree, the plan is read at `start` when given and
 * else from the checkout, and the config and records default to the checkout's. The gate record's `tree` only
 * matches the reviewers' findings; it never picks what is diffed.
 * @param {{ root: string, plan: string, step: number, records?: string | null, config?: Record<string, any> | null, since?: string | null, start?: string | null, head?: string | null, env?: Record<string, string | undefined>, fetchImpl?: (url: string, init: any) => Promise<Response> }} args
 */
export async function crossReview({ root, plan, step, records = null, config = null, since = null, start = null, head = null, env = process.env, fetchImpl = fetch }) {
  const skipped = reason => ({ status: "skipped", reason });
  if (head && (!start || !config || !records)) return skipped("--head needs --start, --config and --records, so that nothing is read from the working tree");
  let settings;
  try {
    settings = crossSettings(config ?? loadConfig(root));
  } catch (e) {
    return { status: "skipped", reason: `the config cannot be read: ${clip(oneLine(e.message), 200)}` };
  }
  if (settings === null) return null;
  if (settings.invalid) return skipped(`review.cross is not valid: ${settings.invalid}`);
  const { record, dir } = gateRecord(records ?? path.join(root, ".anvil-runs"), plan, step);
  if (record && record.termination?.decision !== "done") return skipped("the step's gate did not pass");
  const from = since ?? (typeof record?.since === "string" ? record.since : null);
  if (!from) return skipped("no --since commit, and the gate's record names none");
  const base = git(root, ["rev-parse", "--verify", "-q", `${from}^{commit}`])?.trim();
  if (!base) return skipped(`${clip(oneLine(from), 80)} is not a commit in this checkout`);
  const tip = head ? git(root, ["rev-parse", "--verify", "-q", `${head}^{commit}`])?.trim() : "HEAD";
  if (!tip) return skipped(`--head ${clip(oneLine(head), 80)} is not a commit in this checkout`);
  if (start && !isAncestor(root, start, base)) return skipped(`the step's start ${base.slice(0, 12)} does not descend from the wave's start ${clip(oneLine(start), 40)}`);
  if (!isAncestor(root, base, tip)) return skipped(`the step's start ${base.slice(0, 12)} is not an ancestor of ${head ? "the step's head" : "the checkout"}`);
  const key = env[KEY_ENV];
  if (typeof key !== "string" || !key.trim()) return skipped(`${KEY_ENV} is not set`);
  const tree = head ? headTree(root, plan, tip) : treeState(root, plan).tree;
  if (!tree) return { status: "error", reason: head ? `could not build the tree of ${tip.slice(0, 12)}` : "could not fingerprint the working tree" };
  const diff = stepDiff(root, plan, base, tree, settings.maxDiffChars);
  if (diff.error) return { status: "error", reason: diff.error };
  if (!diff.text.trim()) return skipped(diff.omitted.length ? "the step changed only lockfiles" : "the step changed nothing to review");
  const prior = priorFindings(path.join(dir, "reviews"), step, new Set([tree, ...(typeof record?.tree === "string" ? [record.tree] : [])]));
  let planText = "";
  if (start) {
    const top = git(root, ["rev-parse", "--show-toplevel"])?.trim();
    const rel = top ? planFromTop(root, plan, top) : "";
    planText = rel && !rel.startsWith("..") ? git(root, ["show", `${start}:${rel}`]) ?? "" : "";
  }
  else {
    try {
      if (fs.lstatSync(path.resolve(root, plan)).isFile()) planText = fs.readFileSync(path.resolve(root, plan), "utf8");
    } catch {}
  }
  const user = userPrompt({ plan, step, section: stepSection(planText, step), prior, diff, since: base });
  const models = await Promise.all(
    settings.models.map(async model => {
      const answer = await callModel({ baseUrl: settings.baseUrl, key: key.trim(), model, system: SYSTEM_PROMPT, user, timeoutS: settings.timeoutS, privacy: settings.privacy, fetchImpl });
      const meta = { model, ms: answer.ms, usage: answer.usage };
      if (answer.error) return { ...meta, error: answer.error };
      const opinion = parseOpinion(answer.content, diff.files);
      return opinion.error ? { ...meta, error: opinion.error, excerpt: clip(oneLine(answer.content), 300) } : { ...meta, ...opinion };
    }),
  );
  return {
    status: "ran",
    at: new Date().toISOString(),
    since: base,
    tree,
    tree_matches_gate: typeof record?.tree === "string" ? record.tree === tree : null,
    privacy_applied: isOpenRouter(settings.baseUrl) ? settings.privacy : null,
    diff: { files: diff.files.length, chars: diff.chars, shown_chars: diff.text.length, context: diff.context, clipped: diff.clipped.slice(0, MAX_LISTED).map(n => clip(n, 200)), omitted: diff.omitted.slice(0, MAX_LISTED).map(n => clip(n, 200)), unshown: diff.unshown.length },
    prior: { reviewers: prior.length, findings: prior.reduce((n, p) => n + p.blockers.length + p.should_fix.length, 0) },
    models,
    added: addedValue(models),
  };
}

function parseArgs(argv) {
  const opts = { root: process.cwd(), records: null, config: null, since: null, start: null, head: null, outDir: null };
  const keys = { "--plan": "plan", "--step": "step", "--root": "root", "--records": "records", "--config": "config", "--since": "since", "--start": "start", "--head": "head", "--out-dir": "outDir" };
  for (let i = 0; i < argv.length; i++) {
    const key = keys[argv[i]];
    if (!key) throw new Error(`unknown argument ${argv[i]}`);
    if (i + 1 >= argv.length) throw new Error(`${argv[i]} needs a value`);
    opts[key] = argv[++i];
  }
  if (!opts.plan) throw new Error("--plan is required");
  if (!/^[1-9]\d*$/.test(opts.step ?? "")) throw new Error("--step must be a positive integer");
  for (const k of ["root", "records", "config", "outDir"]) if (opts[k]) opts[k] = path.resolve(opts[k]);
  return { ...opts, step: Number(opts.step) };
}

/** @param {string[]} argv @param {{ out?: (s: string) => void, err?: (s: string) => void, env?: Record<string, string | undefined>, fetchImpl?: (url: string, init: any) => Promise<Response> }} [io] */
export async function main(argv, { out = console.log, err = console.error, env = process.env, fetchImpl = fetch } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`cross-review: ${e.message}`);
    return 2;
  }
  let result;
  try {
    if (opts.config && !fs.existsSync(opts.config)) throw new Error(`--config ${opts.config} does not exist`);
    const config = opts.config ? readConfigFile(opts.config) : null;
    result = await crossReview({ root: opts.root, plan: opts.plan, step: opts.step, records: opts.records, config, since: opts.since, start: opts.start, head: opts.head, env, fetchImpl });
  } catch (e) {
    result = { status: "error", reason: clip(oneLine(e?.message ?? e), 300) };
  }
  if (result && opts.outDir) {
    const file = path.join(opts.outDir, slugOf(opts.plan), "cross", `step-${opts.step}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ plan: opts.plan, step: opts.step, ...result }, null, 2)}\n`);
  }
  out(JSON.stringify(result, null, 2));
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
  main(process.argv.slice(2)).then(code => {
    process.exitCode = code;
    process.stdout.write("", () => process.exit(code));
  });
}
