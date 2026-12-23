#!/usr/bin/env node
/**
 * Integrates one wave of step workers into the plan's integration branch — zero dependencies, node built-ins only.
 *
 *   node jig/bin/integrate.mjs --plan <rel> --steps <a,b,…> --results <file.json> [--records <dir>] [--logs <dir>]
 *     [--retry] [--wave W] [--branch anvil/<slug>] [--remote origin] [--merge-base <branch>] [--no-fetch] [--no-grade]
 *     [--date YYYY-MM-DD] [--root <dir>] [--format=json|text|verdict]
 *   node jig/bin/integrate.mjs grade --plan <rel> [--root <dir>]
 *   node jig/bin/integrate.mjs escalate --plan <rel> --grade <file.json> --grade-result <conclusion> [--steps <a,…>]
 *     [--wave W] [--branch anvil/<slug>] [--root <dir>] [--format=json|verdict]
 *
 * The first form runs on a clean checkout of the integration branch (default `anvil/<slug>`). With --no-grade it
 * runs no code from the tree it merges. --merge-base first merges `<remote>/<branch>`, the branch each worker
 * merged before its step (skipped when it changes .github/workflows/). Then, for each of --steps, in step order:
 *   succeeded  --results (`{ "<N>": "<job conclusion>" }`, read from the workflow run's jobs, which a worker cannot
 *              write) says `success` AND the worker's record `dod/step-<N>.json` carries
 *              `termination.decision: "done"`. The record is read from `<records>/anvil-step-<N>/<slug>/dod/` or
 *              `<records>/anvil-step-<N>/.anvil-runs/<slug>/dod/` (never both, never through a symbolic link),
 *              else `.anvil-runs/<slug>/dod/`. Whether the branch exists never counts: a blocked worker still
 *              pushes its branch. A cloud worker's record (`source: "cloud"`) also needs its branch on the remote to
 *              be at the `cloud.head` its DONE status named; one pushed to after that escalates instead of merging.
 *   merged     `<remote>/anvil/<slug>-s<N>` (fetched first, unless --no-fetch) merged with --no-ff. Conflicts on
 *              regular files under `.claude/agent-memory/` (reviewer memory every worker appends to), or under the
 *              `memory.dir` that `jig.config.json` names at `<remote>/<merge-base>` (memory-union.mjs; without
 *              --merge-base, reviewer memory only), resolve as the union of both sides. When every other conflicted
 *              path is additions-only (`additionsResolution`: a text file with a base that is not protected,
 *              generated, the plan, JSON or a lockfile, and that conflict-class.mjs classes ADDITIONS), each is
 *              written as the union conflict-class.mjs built from the blocks it classed, and named in the merge
 *              commit, the step's `resolved: "additions"` and `paths`, and the report's notes; never in the merge
 *              of --merge-base. Any other conflict, or a symlink there, aborts that merge and
 *              escalates with the conflicting paths. A merge that changes the plan's Definition of Done, Escalations,
 *              Residuals or Autonomous Decisions chapters, which headings carry ✅ DONE, or any step's heading,
 *              `Depends on` or `**Files**` text (or adds a step-heading lookalike), is undone and escalated. A
 *              branch whose own commits (those HEAD and the merge base lack) change anything under the `factory.log`
 *              that `jig.config.json` names at `<remote>/<merge-base>` is refused before merging and escalated as a
 *              conflict, and so is a merge that deletes a path there or leaves one different from the merge
 *              base's (undone); without --merge-base nothing is checked. The next step is still tried.
 * Then, for each merged step in step order, its `.jig/fragments/<slug>/s<N>/{escalations,residuals,decisions}.md`
 * (read from the commit, regular files only) are folded into the plan's chapters (fragments.mjs, the fold the
 * sequential loop runs) and removed, and its `### Step <N>` heading is stamped `✅ DONE (<date>)`, in one commit. A
 * folded residual whose every `(→ Step …)` target is stamped once the wave's folds are done becomes a follow-up (`rerouted`).
 * Unless --no-grade, the plan's DoD is then graded on the result: `value:` and `spec:` lines of stamped steps, and
 * every `regression:` line; that in-process grade runs the merged code, so a branch it moves fails the run (exit
 * 2). A RED or INVALID line, a step that did not succeed, a conflict, a refused merge and a fragment that cannot be
 * folded each append an entry to `## Escalations`, and a merged step's folded open question (`asked`) escalates the
 * wave the same way, since no later wave should run on an undecided fork; for a step that did not succeed, the open entries its worker left
 * in its branch's `escalations.md` fragment are asked instead, when it left any the plan does not already ask. A
 * merged step's escalation fragment is folded as one-line open entries without those the plan already holds,
 * answered or not (a retried worker restarts from the branch that still carries its answered question), and is
 * refused as unfoldable when a line of it is not an open entry with options for that step, or when an entry's optional
 * `· see: <path>` is not a plain repo-relative path to a regular file in the merged tree (for a step that did not
 * succeed, in its worker's branch). A step that did not succeed is classed by failure-class.mjs from its conclusion,
 * its record, its branch's escalations.md fragment (open questions, or one that cannot be asked), whether --records
 * holds an `anvil-step-<N>` artifact, and `<logs>/step-<N>.log` (its worker job's log): a `limited` step escalates
 * with the reset time its record names, a `real` one's did-not-finish escalation is `kind: question`, and an `infra`
 * (its runner shut down) or `unknown` one's is `kind: infra`. With --retry, when every step that did not succeed is
 * `infra` and nothing else escalated or asked, those escalations are dropped: what finished is merged, folded and
 * stamped, nothing is graded or asked, and the verdict is RETRY with the steps in `retry`. --retry needs --records;
 * an artifact path that cannot be read counts as an artifact, and a worker branch whose fetch failed without the
 * remote saying it has none is never `infra`. The fold and escalation commits are written from the text
 * computed here through a private index; the merges use the shared index, which only git touches in this mode.
 * Nothing is pushed. Prints a JSON report (default), one line per step (`text`), or the verdict: INTEGRATED when
 * every step merged and folded and no DoD line is red, RETRY as above, ESCALATED otherwise.
 *
 * `grade` prints that grade as JSON (`{ verdict, lines }`) for the checkout, so the job that runs the merged code
 * holds no write token, and exits 1 on DOD_RED, so the job's conclusion carries the verdict as well. `escalate`
 * reads that JSON (untrusted: every string is flattened) and the grading job's conclusion, appends an entry for
 * each RED or INVALID line, and one more when the grade is not a grade (an unknown verdict, or DOD_RED with no red
 * line) or the job did not succeed and the JSON names no red line, and commits. Only a successful job with a
 * readable grade and no red line escalates nothing.
 *
 * Exit codes: 0 INTEGRATED (escalate: nothing to escalate; grade: not red), 1 ESCALATED (grade: DOD_RED), 2 usage,
 * git or read error, 3 RETRY.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CONFIG_PATH, MEMORY_DIR_REFUSED, SAFE_PATH, lookup } from "./config-check.mjs";
import { additionsUnion } from "./conflict-class.mjs";
import { slugOf } from "./dod-stop-gate.mjs";
import { collectLines, gradePlan } from "./dod-run.mjs";
import { failureClass, readLog } from "./failure-class.mjs";
import { FRAGMENT_KINDS, appendToChapter, changedChapters, foldFragments, fragmentDir, fragmentProblem, rerouteResiduals, stampedSteps } from "./fragments.mjs";
import { parseEscalations, strayLink } from "./decide.mjs";
import { integrationBranch, workerBranch } from "./graph.mjs";
import { protectedRule } from "./guardrail.mjs";
import { attrSourceArgs, readMemoryDir, underDir } from "./memory-union.mjs";
import { parsePlan } from "./plan-lint.mjs";
import { isGenerated } from "./sync-jig.mjs";

export const UNION_PATHS = /^\.claude\/agent-memory\//;
export const MAX_GRADE_ESCALATIONS = 20;
export const MAX_WORKER_ESCALATIONS = 4;
const FORMATS = ["json", "text", "verdict"];
const ESCALATIONS = FRAGMENT_KINDS.find(k => k.key === "escalations");
const RED = new Set(["RED", "INVALID"]);
const REGULAR = new Set(["100644", "100755"]);
const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "go.sum", "bun.lockb"]);
const TEXT_MERGE = new Set(["unspecified", "set", "text"]);

function git(root, args, { input, env } = {}) {
  const res = spawnSync("git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8", input, env: env ? { ...process.env, ...env } : undefined, maxBuffer: 1 << 28 });
  return { code: res.status ?? 1, raw: res.stdout ?? "", out: (res.stdout ?? "").trim(), err: (res.stderr ?? "").trim() || res.error?.message || "" };
}

function identity(root) {
  const args = [];
  if (!git(root, ["config", "user.name"]).out) args.push("-c", "user.name=anvil-loop[bot]");
  if (!git(root, ["config", "user.email"]).out) args.push("-c", "user.email=anvil-loop@users.noreply.github.com");
  return args;
}

const oneLine = s => String(s ?? "").replace(/\s+/g, " ").trim();
const clean = (s, n = 200) => oneLine(s).replace(/`/g, "'").slice(0, n);

/** True when `file` is a regular file reached from `base` through no symbolic link. */
function isPlainFileUnder(base, file) {
  try {
    if (!fs.lstatSync(file).isFile()) return false;
    return fs.realpathSync(file) === path.join(fs.realpathSync(base), path.relative(base, file));
  } catch {
    return false;
  }
}

/**
 * The worker's record `dod/step-<N>.json`: with `records`, `<records>/anvil-step-<N>/<slug>/dod/` (the artifact's
 * layout) or `<records>/anvil-step-<N>/.anvil-runs/<slug>/dod/`, else `<root>/.anvil-runs/<slug>/dod/`. Returns
 * `{ file }`, `{ ambiguous: [files] }` when both artifact layouts hold one, or null. A symlink is never a record.
 * @param {{ root: string, records?: string | null, slug: string, step: number }} where
 */
export function findRecord({ root, records = null, slug, step }) {
  const name = `step-${step}.json`;
  const candidates = records
    ? [path.join(records, `anvil-step-${step}`, slug, "dod", name), path.join(records, `anvil-step-${step}`, ".anvil-runs", slug, "dod", name)]
    : [path.join(root, ".anvil-runs", slug, "dod", name)];
  const base = records ?? root;
  const found = candidates.filter(f => isPlainFileUnder(base, f));
  if (found.length > 1) return { ambiguous: found };
  return found.length ? { file: found[0] } : null;
}

function recordSays(record) {
  const t = record?.termination;
  if (!t || typeof t !== "object") return "";
  const problem = Array.isArray(t.problems) && t.problems.length ? `: ${clean(t.problems[0])}` : "";
  return `${t.decision ? `\`${clean(t.decision, 40)}\`` : "no decision"}${problem}`;
}

/** Why step `step` does not count as succeeded, or null when it does. */
export function notSucceeded(step, results, record) {
  const conclusion = results?.[String(step)];
  if (conclusion !== "success") {
    const said = record?.termination?.decision === "done" ? "" : recordSays(record);
    return `its jobs concluded ${conclusion ? `\`${clean(conclusion, 80)}\`` : "with no result"}${said ? `, and its record says ${said}` : ""}`;
  }
  if (!record) return `its worker left no \`dod/step-${step}.json\` record`;
  if (record?.termination?.decision !== "done") return `its record's termination decision is ${recordSays(record) || "missing"}`;
  return null;
}

/** `Map<path, [{ mode, sha, stage }]>` of the index's unmerged entries. */
function unmergedEntries(root) {
  const entries = new Map();
  for (const rec of git(root, ["ls-files", "-u", "-z"]).raw.split("\0").filter(Boolean)) {
    const m = /^(\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(rec);
    if (!m) continue;
    if (!entries.has(m[4])) entries.set(m[4], []);
    entries.get(m[4]).push({ mode: m[1], sha: m[2], stage: Number(m[3]) });
  }
  return entries;
}

/** Resolves one unmerged regular file as the union of both sides, through the index; false when it cannot. */
function unionResolve(root, file, stages) {
  if (!stages.every(s => REGULAR.has(s.mode))) return false;
  try {
    if (fs.lstatSync(path.join(root, file)).isSymbolicLink()) return false;
  } catch {}
  const blob = n => {
    const entry = stages.find(s => s.stage === n);
    if (!entry) return null;
    const r = git(root, ["cat-file", "blob", entry.sha]);
    return r.code === 0 ? r.raw : null;
  };
  const [base, ours, theirs] = [blob(1), blob(2), blob(3)];
  let merged;
  if (ours === null || theirs === null) merged = ours ?? theirs;
  else {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jig-union-"));
    try {
      const files = ["ours", "base", "theirs"].map(n => path.join(tmp, n));
      fs.writeFileSync(files[0], ours);
      fs.writeFileSync(files[1], base ?? "");
      fs.writeFileSync(files[2], theirs);
      const r = spawnSync("git", ["merge-file", "-p", "--union", ...files], { encoding: "utf8", maxBuffer: 1 << 28 });
      if (r.status !== 0) return false;
      merged = r.stdout;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  return merged !== null && stageText(root, file, stages, merged);
}

/** Stages `text` as the resolution of an unmerged path, in our side's mode, and checks it out; false when it cannot. */
function stageText(root, file, stages, text) {
  const mode = (stages.find(s => s.stage === 2) ?? stages.find(s => s.stage === 3)).mode;
  const sha = git(root, ["hash-object", "-w", "--stdin"], { input: text });
  if (sha.code !== 0) return false;
  if (git(root, ["update-index", "--cacheinfo", `${mode},${sha.out},${file}`]).code !== 0) return false;
  return git(root, ["checkout", "--", file]).code === 0;
}

const isAttributes = f => path.posix.basename(f).toLowerCase() === ".gitattributes";

/** `{ files }`: the paths `keep` takes among those the commits of `ref` that HEAD and `trusted` lack change; `{ error }` when git cannot list them. */
function ownFiles(root, ref, trusted, keep) {
  const log = git(root, ["log", "-z", "--root", "--format=", "--name-only", "--no-renames", "--cc", "--end-of-options", ref, "^HEAD", ...trusted.map(t => `^${t}`)]);
  if (log.code !== 0) return { error: log.err || `git log exited ${log.code}` };
  return { files: [...new Set(log.raw.split("\0").filter(f => f && keep(f)))] };
}

export function attributeFiles(root, ref, trusted = []) {
  return ownFiles(root, ref, trusted, isAttributes);
}

/** Whether `file` is the decision log `dir`, under it, or a path holding it (a file or link in a parent's place), in any case. */
const atDecisionLog = (dir, file) => {
  const [held, f] = [dir.toLowerCase(), file.toLowerCase()];
  return f === held || f.startsWith(`${held}/`) || held.startsWith(`${f}/`);
};

/** The paths at the decision log `dir` (see atDecisionLog) that the commits of `ref` HEAD and `trusted` lack change. */
export function decisionLogFiles(root, ref, dir, trusted = []) {
  return ownFiles(root, ref, trusted, f => atDecisionLog(dir, f));
}

/**
 * The paths at the decision log `dir` a merge from `pre` to HEAD deleted, or left different from the base tree's
 * (`attrTree`): a merge commit hides a revert or a delete from the branch's own log, which lists only what differs
 * from every parent.
 */
export function mergedDecisionLog(root, pre, dir, attrTree) {
  const diff = git(root, ["diff", "-z", "--name-only", "--no-renames", pre, "HEAD", "--"]);
  if (diff.code !== 0) return { error: diff.err || `git diff exited ${diff.code}` };
  const entry = (tree, f) => git(root, ["--literal-pathspecs", "ls-tree", "-z", tree, "--", f]).raw.split("\t")[0];
  return { files: diff.raw.split("\0").filter(f => f && atDecisionLog(dir, f)).filter(f => (entry(pre, f) && !entry("HEAD", f)) || entry("HEAD", f) !== entry(attrTree, f)) };
}

const listed = files => `${files.slice(0, 5).map(f => clean(f, 120)).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`;

export function mergedAttributes(root, pre, attrTree) {
  const diff = git(root, ["diff", "-z", "--name-only", "--no-renames", pre, "HEAD", "--"]);
  if (diff.code !== 0) return { error: diff.err || `git diff exited ${diff.code}` };
  const entry = (tree, f) => (tree ? git(root, ["--literal-pathspecs", "ls-tree", "-z", tree, "--", f]).raw.split("\t")[0] : "");
  return { files: diff.raw.split("\0").filter(isAttributes).filter(f => entry("HEAD", f) !== entry(attrTree, f)) };
}

/** A blob's bytes, or null when it cannot be read. */
function blobBytes(root, sha) {
  const res = spawnSync("git", ["--no-replace-objects", "cat-file", "blob", sha], { cwd: root, maxBuffer: 1 << 28 });
  return res.status === 0 ? res.stdout : null;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const isUtf8 = bytes => {
  try {
    UTF8.decode(bytes);
    return true;
  } catch {
    return false;
  }
};

/** True when `file`'s `merge` attribute, read from `tree` (null: the empty tree), is the built-in text merge. */
function textMerged(root, file, tree) {
  const attr = git(root, [...attrSourceArgs(root, tree), "check-attr", "-z", "merge", "--", file]);
  return attr.code === 0 && TEXT_MERGE.has(attr.raw.split("\0")[2]);
}

/**
 * The text to resolve an unmerged path with as the union of both sides, or null when it may not be: it needs a base,
 * all three stages regular files of one mode whose blobs are UTF-8 text with no NUL byte, a `merge` attribute that is
 * the built-in text merge both in `attrTree` (as the merge read it) and in HEAD, no guardrail protection, no place
 * under a directory memory union refuses, no generated header, not the plan, not JSON and not a lockfile, and
 * conflict-class.mjs has to class it ADDITIONS; the text is the union it built from the blocks it classed. Any error
 * reads as null.
 */
export function additionsResolution(root, file, stages, { plan = null, attrTree = null } = {}) {
  try {
    const [base, ours, theirs] = [1, 2, 3].map(n => stages.find(s => s.stage === n));
    if (!base || !ours || !theirs || stages.length !== 3) return null;
    if (!REGULAR.has(base.mode) || ours.mode !== base.mode || theirs.mode !== base.mode) return null;
    if ((plan !== null && file === path.posix.normalize(plan)) || protectedRule(file, { root }) || MEMORY_DIR_REFUSED.test(file)) return null;
    const name = path.posix.basename(file).toLowerCase();
    if (name.endsWith(".json") || name.endsWith(".lock") || LOCKFILES.has(name)) return null;
    const head = git(root, ["rev-parse", "-q", "--verify", "HEAD^{commit}"]).out;
    if (!head || !textMerged(root, file, attrTree) || !textMerged(root, file, head)) return null;
    const bytes = [base, ours, theirs].map(s => blobBytes(root, s.sha));
    if (bytes.some(b => b === null || b.includes(0) || !isUtf8(b) || isGenerated(b.toString("utf8")))) return null;
    return additionsUnion({ base: bytes[0], ours: bytes[1], theirs: bytes[2] });
  } catch {
    return null;
  }
}

/**
 * `{ status: "merged", union?, resolved?, paths? }` or `{ status: "conflict", paths, reason }` for merging `ref` into
 * HEAD, attributes from `attrTree`. With `additions` (`{ plan }`, worker merges only), a conflict left after the
 * memory union is resolved with `additionsResolution` when every path left has one, and the merge commit and the
 * result (`resolved: "additions"`, `paths`) name those paths. Throws when a stopped merge cannot be undone.
 */
export function mergeStep(root, ref, message, idArgs = identity(root), { memoryDir = null, attrTree = null, additions = /** @type {{ plan: string | null } | null} */ (null) } = {}) {
  const merge = git(root, [...attrSourceArgs(root, attrTree), ...idArgs, "merge", "--no-ff", "--no-edit", "-m", message, ref]);
  if (merge.code === 0) return { status: "merged" };
  const unmerged = unmergedEntries(root);
  const unions = f => UNION_PATHS.test(f) || underDir(memoryDir, f);
  const blocking = [...unmerged].filter(([f, stages]) => !unions(f) || !unionResolve(root, f, stages)).map(([f]) => f);
  const texts = additions && blocking.length ? blocking.map(f => additionsResolution(root, f, unmerged.get(f), { plan: additions.plan, attrTree })) : [];
  const resolved = texts.length && texts.every(t => t !== null) && blocking.every((f, i) => stageText(root, f, unmerged.get(f), texts[i])) ? blocking : [];
  if (unmerged.size && (!blocking.length || resolved.length)) {
    const named = resolved.map(p => clean(p, 120));
    const commit = git(root, [...idArgs, "commit", "-q", "--no-verify", "-m", named.length ? `${message}\n\nUnion-merged the additions-only conflicts in ${named.join(", ")}.` : message]);
    const union = [...unmerged.keys()].filter(f => !resolved.includes(f));
    if (commit.code === 0) return { status: "merged", ...(union.length ? { union } : {}), ...(named.length ? { resolved: "additions", paths: named } : {}) };
  }
  if (git(root, ["merge", "--abort"]).code !== 0 && git(root, ["reset", "-q", "--hard", "HEAD"]).code !== 0) throw new Error(`cannot undo the stopped merge of ${ref}: git merge --abort and git reset --hard HEAD failed`);
  const paths = blocking.map(p => clean(p, 120));
  return { status: "conflict", paths, reason: paths.length ? `conflicts in ${paths.join(", ")}` : clean(merge.err || merge.out, 300) || "the merge failed" };
}

export function escalationEntry(step, question, options, fallback, consequence, see, kind) {
  return `- **(Step ${step})** ${question} · options: ${options.join("; ")} · default: ${fallback} · consequence: ${consequence}${kind ? ` · kind: ${kind}` : ""}${see ? ` · see: ${see}` : ""} · status: open`;
}

export function seePathProblem(see) {
  const rel = String(see ?? "");
  if (!/^[A-Za-z0-9._/-]{1,300}$/.test(rel)) return "is not a plain repo-relative path";
  if (rel.split("/").some(s => s === "" || s === "." || s === ".." || s === ".git")) return "is absolute or leaves the repository";
  if (rel.startsWith(".jig/")) return "is jig's own state";
  return null;
}

const isTreeFile = (root, rev) => rel => REGULAR.has(/^(\d+) blob /.exec(git(root, ["ls-tree", "-z", rev, "--", rel]).raw.split("\0")[0] ?? "")?.[1] ?? "");

const WORKER_STOPPED = / \(The worker stopped: .{0,240}\)$/;
const questionKey = q => clean(String(q ?? "").slice(0, 2000).replace(WORKER_STOPPED, ""), 600).replace(/[\uD800-\uDBFF]$/, "").trim();

/** `step:question` keys of every escalation the plan already holds, open or answered. */
function askedKeys(planText) {
  return new Set(parseEscalations(planText).map(e => `${e.step}:${questionKey(e.question)}`));
}

/**
 * A worker's `escalations.md` fragment for `step` as the questions to ask: `{ entries, problem }`, the one check both
 * the ask path (a step that did not finish) and the fold path (a merged step) use. Every non-blank line has to belong
 * to a `- **(Step N)** …` entry with no second entry or list item inside it. Entries the plan already holds, answered
 * or not, and repeats are left out (a retried worker restarts from the branch that still carries its answered
 * question); each one left has to be an open Step `step` question offering options, each under its own letter, and at
 * most MAX_WORKER_ESCALATIONS of them. Its `see:` is read wherever the entry holds it (`strayLink`, as a card reads
 * it) and has to name a file. Anything else is a `problem`, since text the report cannot parse would never be asked.
 * Entries come back as `{ question, options, fallback, consequence, kind?, see? }`, the default one of their options.
 */
export function escalationFragment(body, planText, step, exists = () => false) {
  const asked = askedKeys(planText);
  const lines = body.split(/\r?\n/);
  const parsed = parseEscalations(`## Escalations\n${body}`);
  const covered = new Set(parsed.flatMap(e => Array.from({ length: e.end - e.start + 1 }, (_, i) => e.start + i - 1)));
  const fail = problem => ({ entries: [], problem });
  const stray = lines.findIndex((l, i) => l.trim() !== "" && !covered.has(i));
  if (stray !== -1) return fail(`escalations.md line ${stray + 1} is not part of a \`- **(Step ${step})** …\` entry`);
  const nested = parsed.find(e => lines.slice(e.start, e.end).some(l => /^\s*[-*+] |\*\*\(Step \d+\)\*\*/.test(l)));
  if (nested) return fail(`escalations.md line ${nested.start} holds a second entry or a list item inside it; give each question its own line`);
  const seen = new Set();
  const entries = [];
  for (const e of parsed) {
    const key = `${e.step}:${questionKey(e.question)}`;
    if (asked.has(key) || seen.has(key)) continue;
    seen.add(key);
    if (e.step !== step || !e.open || !e.options.length || !questionKey(e.question)) {
      return fail(`the entry on escalations.md line ${e.start} is not an open Step ${step} question in the shape \`<question> · options: A — …; B — … · default: A · consequence: … · status: open\``);
    }
    const twice = e.options.find((o, i) => e.options.findIndex(p => p.letter === o.letter) !== i);
    if (twice) return fail(`the entry on escalations.md line ${e.start} offers option ${twice.letter} twice; give each option its own letter`);
    const see = e.see ?? strayLink(lines.slice(e.start - 1, e.end).join(" "));
    if (see !== null) {
      const why = seePathProblem(see) ?? (exists(see) ? null : "names no file in the repository");
      if (why) return fail(`the entry on escalations.md line ${e.start} has see: ${clean(see, 120)}, which ${why}`);
    }
    entries.push({ question: questionKey(e.question), options: e.options.map(o => `${o.letter} — ${clean(o.text, 300)}`), fallback: e.options.some(o => o.letter === e.default) ? e.default : e.options[0].letter, consequence: clean(e.consequence ?? "the step stays undone", 300), ...(e.kind === undefined ? {} : { kind: e.kind }), ...(see === null ? {} : { see }) });
  }
  if (entries.length > MAX_WORKER_ESCALATIONS) return fail(`escalations.md holds ${entries.length} open questions; at most ${MAX_WORKER_ESCALATIONS} are asked at once`);
  return { entries, problem: null };
}

/**
 * `escalationFragment` as the fragment to fold: `{ body, entries, problem }`, its open questions rebuilt one entry
 * line each, the plan's answered or repeated ones left out. `fragments.mjs fold` runs it too, so a fragment folded
 * by hand or by the sequential loop passes the same check as one integrate folds.
 */
export function checkedEscalations(body, planText, step, exists) {
  const { entries, problem } = escalationFragment(body, planText, step, exists);
  const lines = problem ? [] : entries.map(e => escalationEntry(step, e.question, e.options, e.fallback, e.consequence, e.see, "question"));
  return { body: lines.map(l => `${l}\n`).join(""), entries: lines, problem };
}

/**
 * What a worker that did not finish asks through its branch's `escalations.md` fragment: `{ asked, problem }`, its
 * open questions rebuilt one line each with the worker's outcome appended, or why the fragment cannot be asked.
 */
export function workerEscalations(root, { ref, plan, step, known, why }) {
  if (git(root, ["rev-parse", "-q", "--verify", `${ref}^{commit}`]).code !== 0) return { asked: [], problem: null };
  const file = treeFile(root, ref, `${fragmentDir(plan, step)}/escalations.md`);
  if (!file) return { asked: [], problem: null };
  if (!REGULAR.has(file.mode)) return { asked: [], problem: "escalations.md is not a regular file" };
  const { entries, problem } = escalationFragment(file.text, known, step, isTreeFile(root, ref));
  return { asked: entries.map(e => escalationEntry(step, `${e.question} (The worker stopped: ${clean(why, 200)}.)`, e.options, e.fallback, e.consequence, e.see, "question")), problem };
}

/** `{ mode, text }` of `rel` in the tree of `rev`, or null when no blob sits there. */
function treeFile(root, rev, rel) {
  const entry = /^(\d+) blob ([0-9a-f]+)\t/.exec(git(root, ["ls-tree", "-z", rev, "--", rel]).raw.split("\0")[0] ?? "");
  if (!entry) return null;
  const blob = git(root, ["cat-file", "blob", entry[2]]);
  return blob.code === 0 ? { mode: entry[1], text: blob.raw } : null;
}

/** `{ dir, problem }`: jig.config.json `factory.log` as committed at `rev`, normalized; `dir` null when it names none or cannot be read. */
export function decisionLogAt(root, rev) {
  const file = treeFile(root, rev, CONFIG_PATH);
  if (!file) return { dir: null, problem: null };
  let log;
  try {
    log = lookup(JSON.parse(file.text), "factory.log");
  } catch {
    return { dir: null, problem: `${CONFIG_PATH} at the merge base is not valid JSON` };
  }
  if (log === undefined || log === null) return { dir: null, problem: null };
  const dir = typeof log === "string" && SAFE_PATH.test(log) ? path.posix.normalize(log).replace(/\/+$/, "") : "";
  return dir && dir !== "." ? { dir, problem: null } : { dir: null, problem: `factory.log at the merge base is not a relative directory` };
}

function readFragments(root, plan, step) {
  const dir = fragmentDir(plan, step);
  const fragments = {};
  const paths = [];
  for (const kind of FRAGMENT_KINDS) {
    const rel = `${dir}/${kind.file}`;
    const file = treeFile(root, "HEAD", rel);
    if (!file) continue;
    if (!REGULAR.has(file.mode)) return { fragments, paths, problem: `${kind.file} is not a regular file` };
    fragments[kind.key] = file.text;
    paths.push(rel);
  }
  return { fragments, paths, problem: Object.values(fragments).map(fragmentProblem).find(Boolean) ?? null };
}

/**
 * Commits `text` as the plan, and the removal of `remove`, on top of `branch` through a private index, so neither
 * the shared index nor the working tree decides what is committed; then resets both to the commit.
 */
function commitText(root, { branch, plan, text, remove = [], message, idArgs }) {
  const parent = git(root, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]).out;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jig-index-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
    const run = (args, opts = {}) => {
      const r = git(root, args, { ...opts, env });
      if (r.code !== 0) throw new Error(`git ${args.find(a => !a.startsWith("-") && !a.includes("="))} failed while committing "${message}": ${r.err}`);
      return r.out;
    };
    run(["read-tree", parent]);
    const mode = treeFile(root, parent, plan)?.mode;
    run(["update-index", "--add", "--cacheinfo", `${REGULAR.has(mode) ? mode : "100644"},${run(["hash-object", "-w", "--stdin"], { input: text })},${plan}`]);
    if (remove.length) run(["update-index", "--force-remove", "--", ...remove]);
    const tree = run(["write-tree"]);
    if (tree === git(root, ["rev-parse", `${parent}^{tree}`]).out) return parent;
    const commit = run([...idArgs, "commit-tree", tree, "-p", parent, "-m", message]);
    run(["update-ref", `refs/heads/${branch}`, commit, parent]);
    const reset = git(root, ["reset", "-q", "--hard", commit]);
    if (reset.code !== 0) throw new Error(`git reset failed after committing "${message}": ${reset.err}`);
    return commit;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** What the graph reads from the steps chapter, as written: headings, `Depends on`, `**Files**`, repeats and lookalikes. */
export function stepsContract(text) {
  const plan = parsePlan(text);
  return JSON.stringify({
    steps: plan.steps.map(s => ({ n: s.n, title: s.title, dependsOn: s.fields["Depends on"]?.text ?? null, files: s.fields.Files?.text ?? null, repeated: (s.duplicateFields ?? []).map(f => f.name) })),
    malformed: plan.malformedSteps.map(m => m.text),
    lookalikes: plan.lookalikes.filter(l => l.chapter !== "steps").map(l => l.text),
  });
}

const planAt = (root, rev, plan) => treeFile(root, rev, plan)?.text ?? "";

/**
 * Merges `<remote>/<branch>` into HEAD, as the orchestrator merges it into a worker before its step, so plan edits
 * the base brings are not taken for a worker's. Skipped when the base changes `.github/workflows/` (the loop's
 * token cannot push those). Returns `{ ref, status: merged|current|skipped|missing|conflict, reason? }`.
 */
export function mergeBaseBranch(root, { remote = "origin", branch, fetch = true, idArgs = identity(root), memoryDir = null }) {
  const ref = `refs/remotes/${remote}/${branch}`;
  if (fetch) git(root, ["fetch", "-q", remote, `+refs/heads/${branch}:${ref}`]);
  if (git(root, ["rev-parse", "-q", "--verify", `${ref}^{commit}`]).code !== 0) return { ref, status: "missing" };
  if (git(root, ["merge-base", "--is-ancestor", ref, "HEAD"]).code === 0) return { ref, status: "current" };
  if (git(root, ["diff", "--name-only", `HEAD...${ref}`, "--", ".github/workflows"]).out) return { ref, status: "skipped", reason: `${remote}/${branch} changes .github/workflows/` };
  const merged = mergeStep(root, ref, `integrate: merge ${remote}/${branch}`, idArgs, { memoryDir, attrTree: git(root, ["rev-parse", `${ref}^{commit}`]).out });
  return merged.status === "merged" ? { ref, status: "merged" } : { ref, status: "conflict", reason: merged.reason };
}

/** `{ verdict, lines }`: value/spec lines of stamped steps and every regression line, graded on `root`. */
export async function gradeIntegrated(root, plan, text, { run, timeoutS } = {}) {
  if (!collectLines(text, { root }).hasDod) return { verdict: "NOT_GRADED", lines: [] };
  const opts = { root, planLabel: plan, run, timeoutS };
  const done = await gradePlan(text, { ...opts, doneOnly: true, kinds: ["value", "spec"] });
  const regression = await gradePlan(text, { ...opts, kinds: ["regression"] });
  const seen = new Set();
  const lines = [...done.lines, ...regression.lines].filter(l => l.status !== "PENDING" && !seen.has(l.line) && seen.add(l.line));
  let verdict = "DOD_GREEN";
  if (lines.some(l => RED.has(l.status))) verdict = "DOD_RED";
  else if (!lines.length || lines.some(l => l.status === "UNPROVEN")) verdict = "DOD_UNPROVEN";
  return { verdict, lines };
}

/** Escalation entries for a grade's RED and INVALID lines; every string in `grade` is treated as untrusted. */
export function gradeEscalations(grade, { owner, waveName, branch, redispatch }) {
  const lines = Array.isArray(grade?.lines) ? grade.lines.filter(l => l && RED.has(l.status)) : [];
  const entries = lines.slice(0, MAX_GRADE_ESCALATIONS).map(l => {
    const step = Number.isInteger(l.step) && l.step > 0 ? l.step : owner;
    const line = Number.isInteger(l.line) ? l.line : "?";
    return escalationEntry(step, `After ${waveName} was integrated, DoD line ${line} is ${l.status} (${clean(l.kind ?? "?", 20)}: \`${clean(l.command ?? l.expected ?? "")}\`; got: ${clean(l.got, 160)}).`,
      [`A — fix it on ${branch}, then dispatch the next wave`, `B — revert the merge that broke it and the stamp commit after it on ${branch}, then ${redispatch}`],
      "A", `the run stops after ${waveName} until the line is green`, null, "dod-red");
  });
  if (lines.length > MAX_GRADE_ESCALATIONS) {
    entries.push(escalationEntry(owner, `${lines.length - MAX_GRADE_ESCALATIONS} more DoD lines are red after ${waveName}.`, [`A — grade ${branch} with dod-run and fix them`], "A", "the run stops until they are green", null, "dod-red"));
  }
  return entries;
}

function waveWords(wave) {
  return { waveName: wave === null ? "this wave" : `wave ${wave}`, redispatch: wave === null ? "re-dispatch the wave" : `re-dispatch wave ${wave}` };
}

function requireBranch(root, branch, plan) {
  const head = git(root, ["symbolic-ref", "--short", "-q", "HEAD"]).out;
  if (head !== branch) throw new Error(`run on ${branch}; the checkout is on ${head || "a detached HEAD"}`);
  if (git(root, ["status", "--porcelain", "--untracked-files=no"]).out) throw new Error("the checkout has uncommitted changes to tracked files");
  if (!treeFile(root, "HEAD", plan)) throw new Error(`${plan} not found`);
}

/** True when the records hold anything at `anvil-step-<N>`, the step's artifact, or cannot be read for it. */
function hasArtifact(records, step) {
  if (!records) return false;
  try {
    fs.lstatSync(path.join(records, `anvil-step-${step}`));
    return true;
  } catch (e) {
    return e?.code !== "ENOENT";
  }
}

/** The text of `<logs>/step-<N>.log`, or null when it is not a regular file reached through no symbolic link. */
function stepLog(logs, step) {
  if (!logs) return null;
  const file = path.join(logs, `step-${step}.log`);
  return isPlainFileUnder(logs, file) ? readLog(file) : null;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** The escalation for a step whose worker stopped at a usage limit, with the reset its record names. */
export function limitedEntry(step, record, { why, problem = null, waveName, redispatch, branch }) {
  const t = record?.termination ?? {};
  const reset = typeof t.reset_at === "string" && ISO_TIME.test(t.reset_at) && !Number.isNaN(Date.parse(t.reset_at)) ? t.reset_at : null;
  const limit = t.limit === "session" || t.limit === "weekly" ? `${t.limit} ` : "";
  return escalationEntry(step, `Step ${step} did not finish in ${waveName}: ${why}; its worker hit its ${limit}usage limit, ${reset ? `which resets at ${reset}` : "and the reset time could not be read"}${problem ? `; the question its worker left could not be asked: ${clean(problem)}` : ""}.`,
    [`A — ${redispatch} ${reset ? `after ${reset}` : "once the limit has reset"}`, `B — run Step ${step} by hand on ${branch}`],
    "A", `no step that depends on Step ${step} runs until it is done`, null, "infra");
}

function appendEscalations(text, entries) {
  return entries.reduce((t, entry) => appendToChapter(t, ESCALATIONS, `${entry}\n`), text);
}

/** Integrates the wave; returns the report. Throws on a usage, git or read error. */
export async function integrate(opts) {
  const { root, plan, steps, results, records = null, logs = null, retry = false, wave = null, remote = "origin", fetch = true, mergeBase = null, grade = true, date, run, timeoutS } = opts;
  const branch = opts.branch ?? integrationBranch(plan);
  const slug = slugOf(plan);
  if (retry && !records) throw new Error("--retry needs --records, or a step's record and artifact would read as absent");
  requireBranch(root, branch, plan);
  const known = new Set(parsePlan(planAt(root, "HEAD", plan)).steps.map(s => s.n));
  const unknown = steps.filter(n => !known.has(n));
  if (unknown.length) throw new Error(`${plan} has no Step ${unknown.join(", Step ")}`);

  const idArgs = identity(root);
  const start = git(root, ["rev-parse", "HEAD"]).out;
  const { waveName, redispatch } = waveWords(wave);
  const report = { plan, branch, wave, start, memory: null, steps: [], folded: [], stamped: [], dod: null, escalations: [], asked: [], rerouted: [], notes: [], verdict: "INTEGRATED" };
  const escalate = entry => report.escalations.push(entry);
  const retryable = [];

  let attrTree = null;
  let decisionLog = null;
  if (!mergeBase) report.notes.push("no --merge-base, so only reviewer memory is unioned");
  else {
    const baseRef = `refs/remotes/${remote}/${mergeBase}`;
    if (fetch) git(root, ["fetch", "-q", remote, `+refs/heads/${mergeBase}:${baseRef}`]);
    attrTree = git(root, ["rev-parse", "-q", "--verify", `${baseRef}^{commit}`]).out || null;
    const log = attrTree ? decisionLogAt(root, attrTree) : { dir: null, problem: null };
    decisionLog = log.dir;
    if (log.problem) report.notes.push(`no branch is checked for decision records: ${clean(log.problem, 300)}`);
    const memory = readMemoryDir(root, baseRef);
    report.memory = memory.dir;
    if (memory.problem) report.notes.push(`only reviewer memory is unioned: ${clean(memory.problem, 300)}`);
    report.base = mergeBaseBranch(root, { remote, branch: mergeBase, fetch: false, idArgs, memoryDir: memory.dir });
    if (report.base.status === "conflict") {
      escalate(escalationEntry(steps[0] ?? 0, `Merging ${remote}/${mergeBase} into ${branch} stopped: ${report.base.reason}.`,
        [`A — merge ${remote}/${mergeBase} into ${branch} by hand, then ${redispatch}`, `B — go on without it; a worker that merged it may be refused for the plan or .gitattributes edits it brings`],
        "A", `the workers merged ${remote}/${mergeBase} and ${branch} did not`, null, "conflict"));
    }
  }

  for (const step of [...steps].sort((a, b) => a - b)) {
    const worker = workerBranch(plan, step);
    const found = findRecord({ root, records, slug, step });
    let record = null;
    if (found?.ambiguous) record = { termination: { decision: "ambiguous", problems: [`two records: ${found.ambiguous.map(f => path.relative(records, f)).join(", ")}`] } };
    else if (found) {
      try {
        record = JSON.parse(fs.readFileSync(found.file, "utf8"));
      } catch {
        record = null;
      }
      if (!record || typeof record !== "object" || Array.isArray(record)) record = { termination: { decision: "unreadable" } };
    }
    const why = notSucceeded(step, results, record);
    const ref = `refs/remotes/${remote}/${worker}`;
    if (why) {
      const fetched = fetch ? git(root, ["fetch", "-q", remote, `+refs/heads/${worker}:${ref}`]).code === 0 : true;
      // A worker whose runner died pushed nothing, so its fetch fails; only a remote that answers "no such branch" (exit 2) rules out a question left there.
      const branchKnown = fetched || git(root, ["ls-remote", "--exit-code", remote, `refs/heads/${worker}`]).code === 2;
      const { asked, problem } = workerEscalations(root, { ref, plan, step, known: planAt(root, "HEAD", plan), why });
      const artifact = hasArtifact(records, step);
      const signs = failureClass({ conclusion: results?.[String(step)], record, fragment: asked.length > 0 || problem !== null, artifact, log: stepLog(logs, step) });
      const cls = signs === "infra" && !branchKnown ? "unknown" : signs;
      report.steps.push({ step, status: "failed", reason: why, class: cls });
      for (const entry of asked) escalate(entry);
      if (asked.length) continue;
      if (cls === "limited") {
        escalate(limitedEntry(step, record, { why, problem, waveName, redispatch, branch }));
        continue;
      }
      const entry = escalationEntry(step, `Step ${step} did not finish in ${waveName}: ${why}${problem ? `; the question its worker left could not be asked: ${clean(problem)}` : ""}.`,
        [record || artifact ? `A — read the worker's run log and its \`anvil-step-${step}\` artifact, then ${redispatch}` : `A — read the log of Step ${step}'s worker job (it left no record), then ${redispatch}`, `B — run Step ${step} by hand on ${branch}`],
        "A", `no step that depends on Step ${step} runs until it is done`, null, cls === "real" ? "question" : "infra");
      escalate(entry);
      if (cls === "infra") retryable.push(entry);
      continue;
    }
    const got = fetch ? git(root, ["fetch", "-q", remote, `+refs/heads/${worker}:${ref}`]) : git(root, ["rev-parse", "-q", "--verify", `${ref}^{commit}`]);
    if (got.code !== 0) {
      const reason = `${worker} is not on ${remote}${got.err ? ` (${clean(got.err)})` : ""}`;
      report.steps.push({ step, status: "failed", reason });
      escalate(escalationEntry(step, `Step ${step} succeeded, but ${reason}.`, [`A — push ${worker} again, then ${redispatch}`, `B — ${redispatch} to run Step ${step} again`], "A", `Step ${step} stays unmerged`, null, "infra"));
      continue;
    }
    if (record?.source === "cloud") {
      const tip = git(root, ["rev-parse", "-q", "--verify", `${ref}^{commit}`]).out;
      const named = typeof record.cloud?.head === "string" && /^[0-9a-f]{40}$/.test(record.cloud.head) ? record.cloud.head : null;
      if (!named || tip !== named) {
        const reason = named ? `${worker} is at ${clean(tip, 40)}, not the ${named} its DONE status named, so something was pushed after it` : `its cloud record names no head`;
        report.steps.push({ step, status: "failed", reason });
        escalate(escalationEntry(step, `Step ${step}'s cloud worker reported DONE, but ${reason}.`,
          [`A — read the session (its URL is in the \`anvil-step-${step}\` artifact) and the commits on ${worker}; reset ${worker} to the head it named, or keep them and stamp Step ${step} by hand, then ${redispatch}`, `B — delete ${worker} and ${redispatch}, so Step ${step} runs again`],
          "A", `Step ${step}'s work stays on ${worker}, unmerged`, null, "infra"));
        continue;
      }
    }
    const touched = attributeFiles(root, ref);
    if (touched.error || touched.files.length) {
      const fromBase = !touched.error && attrTree && attributeFiles(root, ref, [attrTree]).files?.length === 0;
      const files = touched.files?.map(f => clean(f, 120)).join(", ");
      const reason = touched.error ? `the attributes files it changes could not be listed (${clean(touched.error)})`
        : fromBase ? `it carries ${remote}/${mergeBase} commits changing ${files} that ${branch} has not merged (its own merge of ${remote}/${mergeBase} stopped or was skipped)`
        : `it changes ${files}, which a worker never edits (merge drivers come from the base)`;
      const first = touched.error ? `A — find why ${worker}'s history cannot be read here, then ${redispatch}`
        : fromBase ? `A — merge ${remote}/${mergeBase} into ${branch} by hand, then ${redispatch}`
        : `A — drop those commits from ${worker}, then ${redispatch}`;
      report.steps.push({ step, status: "refused", reason });
      escalate(escalationEntry(step, `Merging ${worker} was refused: ${reason}.`,
        [first, `B — review the attributes change, merge ${worker} into ${branch} by hand, and stamp Step ${step}`],
        "A", `Step ${step}'s work stays on ${worker}, unmerged`, null, "conflict"));
      continue;
    }
    const logged = decisionLog ? decisionLogFiles(root, ref, decisionLog, [attrTree]) : null;
    if (logged && (logged.error || logged.files.length)) {
      const reason = logged.error ? `the decision records it changes could not be listed (${clean(logged.error)})`
        : `it changes ${listed(logged.files)}, under factory.log, which only the decision relay and the factory write`;
      report.steps.push({ step, status: "refused", reason });
      escalate(escalationEntry(step, `Merging ${worker} was refused: ${reason}.`,
        [logged.error ? `A — find why ${worker}'s history cannot be read here, then ${redispatch}` : `A — drop those commits from ${worker}, then ${redispatch}`, `B — review the records, merge ${worker} into ${branch} by hand, and stamp Step ${step}`],
        "A", `Step ${step}'s work stays on ${worker}, unmerged`, null, "conflict"));
      continue;
    }
    const pre = git(root, ["rev-parse", "HEAD"]).out;
    const merged = mergeStep(root, ref, `integrate: merge ${worker} (Step ${step})`, idArgs, { memoryDir: report.memory, attrTree, additions: { plan } });
    if (merged.status !== "merged") {
      report.steps.push({ step, status: "conflict", paths: merged.paths, reason: merged.reason });
      escalate(escalationEntry(step, `Merging ${worker} into ${branch} stopped: ${merged.reason}.`,
        [`A — merge ${worker} into ${branch} by hand, resolve the conflict, stamp Step ${step}, then dispatch the next wave`, `B — delete ${worker} and ${redispatch}, so Step ${step} runs again on the integrated tree`],
        "A", `Step ${step}'s work stays on ${worker}, unmerged`, null, "conflict"));
      continue;
    }
    const landed = mergedAttributes(root, pre, attrTree);
    if (landed.error || landed.files.length) {
      if (git(root, ["reset", "-q", "--hard", pre]).code !== 0) throw new Error(`cannot undo the merge of ${worker}: git reset --hard ${pre} failed`);
      const reason = landed.error ? `the attributes files it changed could not be listed (${clean(landed.error)})` : `it leaves ${landed.files.map(f => clean(f, 120)).join(", ")} different from the base's, which a worker never changes (merge drivers come from the base)`;
      report.steps.push({ step, status: "refused", reason });
      escalate(escalationEntry(step, `Merging ${worker} was undone: ${reason}.`,
        [`A — drop the attributes change from ${worker}, then ${redispatch}`, `B — review the attributes change, merge ${worker} into ${branch} by hand, and stamp Step ${step}`],
        "A", `Step ${step}'s work stays on ${worker}, unmerged`, null, "conflict"));
      continue;
    }
    const rewritten = decisionLog ? mergedDecisionLog(root, pre, decisionLog, attrTree) : null;
    if (rewritten && (rewritten.error || rewritten.files.length)) {
      if (git(root, ["reset", "-q", "--hard", pre]).code !== 0) throw new Error(`cannot undo the merge of ${worker}: git reset --hard ${pre} failed`);
      const reason = rewritten.error ? `the decision records it changed could not be listed (${clean(rewritten.error)})` : `its merge deletes or changes ${listed(rewritten.files)}, under factory.log, which only the decision relay and the factory write`;
      report.steps.push({ step, status: "refused", reason });
      escalate(escalationEntry(step, `Merging ${worker} was undone: ${reason}.`,
        [`A — drop the change to those records from ${worker}, then ${redispatch}`, `B — review the records, merge ${worker} into ${branch} by hand, and stamp Step ${step}`],
        "A", `Step ${step}'s work stays on ${worker}, unmerged`, null, "conflict"));
      continue;
    }
    const after = treeFile(root, "HEAD", plan);
    const [planBefore, planAfter] = [planAt(root, pre, plan), after?.text ?? ""];
    const changed = changedChapters(planBefore, planAfter, { shared: true });
    if (stepsContract(planBefore) !== stepsContract(planAfter)) changed.push("## Phased steps (a heading, Depends on or Files)");
    if (!after || !REGULAR.has(after.mode)) changed.push("file (it is gone or no longer a regular file)");
    if (changed.length) {
      if (git(root, ["reset", "-q", "--hard", pre]).code !== 0) throw new Error(`cannot undo the merge of ${worker}: git reset --hard ${pre} failed`);
      const reason = `it changes the plan's ${changed.join("; ")}, which a worker never edits`;
      report.steps.push({ step, status: "refused", reason });
      escalate(escalationEntry(step, `Merging ${worker} was undone: ${reason}.`,
        [`A — drop those plan edits on ${worker}, then ${redispatch}`, `B — merge ${worker} into ${branch} by hand if the edits are wanted, and stamp Step ${step}`],
        "A", `Step ${step}'s work stays on ${worker}, unmerged`, null, "conflict"));
      continue;
    }
    report.steps.push({ step, status: "merged", ...(merged.union ? { union: merged.union } : {}), ...(merged.resolved ? { resolved: merged.resolved, paths: merged.paths } : {}) });
    if (merged.resolved) report.notes.push(`Step ${step}'s additions-only conflicts in ${merged.paths.join(", ")} were union-merged`);
  }

  let text = planAt(root, "HEAD", plan);
  const remove = [];
  const ready = [];
  let asking = text;
  for (const { step } of report.steps.filter(s => s.status === "merged")) {
    const { fragments, paths, problem: unreadable } = readFragments(root, plan, step);
    let problem = unreadable;
    if (!problem && typeof fragments.escalations === "string") {
      const checked = checkedEscalations(fragments.escalations, asking, step, isTreeFile(root, "HEAD"));
      problem = checked.problem;
      if (!problem) report.asked.push(...checked.entries);
      fragments.escalations = checked.body;
    }
    if (problem) {
      report.steps.find(s => s.step === step).status = "unfolded";
      escalate(escalationEntry(step, `Step ${step} is merged, but its fragments under ${fragmentDir(plan, step)}/ cannot be folded: ${clean(problem)}.`,
        [`A — fix the fragment on ${branch}, fold it with \`node jig/bin/fragments.mjs fold --plan ${plan} --step ${step}\`, and commit`, `B — delete the fragment and stamp Step ${step} by hand`],
        "A", `Step ${step} stays unstamped, so later waves treat it as not done`, null, "infra"));
      continue;
    }
    asking = appendToChapter(asking, ESCALATIONS, fragments.escalations ?? "");
    ready.push({ step, fragments, paths });
  }
  const done = new Set([...stampedSteps(text), ...ready.map(r => r.step)]);
  for (const { step, fragments, paths } of ready) {
    if (typeof fragments.residuals === "string") {
      const routed = rerouteResiduals(fragments.residuals, done);
      fragments.residuals = routed.body;
      report.rerouted.push(...routed.rerouted.map(entry => ({ step, entry })));
    }
    const folded = foldFragments(text, { step, fragments, date, stamp: true });
    text = folded.text;
    remove.push(...paths);
    if (folded.folded.length) report.folded.push({ step, kinds: folded.folded });
    if (folded.stamped) report.stamped.push(step);
  }
  commitText(root, { branch, plan, text, remove, idArgs, message: `integrate(${slug}): ${report.stamped.length ? `stamp Step ${report.stamped.join(", Step ")}` : "fold fragments"}` });

  const unfinished = report.steps.filter(s => s.class);
  if (retry && unfinished.length && unfinished.every(s => s.class === "infra") && !report.asked.length && report.escalations.length === retryable.length) {
    report.verdict = "RETRY";
    report.retry = unfinished.map(s => s.step);
    report.escalations = [];
    report.notes.push(`the runner of Step ${report.retry.join(", Step ")} shut down; ${waveName} is retried, nothing is graded and nothing is asked`);
    report.head = git(root, ["rev-parse", "HEAD"]).out;
    return report;
  }

  if (grade) {
    const sealed = git(root, ["rev-parse", "HEAD"]).out;
    report.dod = await gradeIntegrated(root, plan, text, { run, timeoutS });
    const moved = [git(root, ["rev-parse", "HEAD"]).out, git(root, ["rev-parse", `refs/heads/${branch}`]).out].find(sha => sha !== sealed);
    if (moved !== undefined) throw new Error(`a DoD command moved ${branch} from ${sealed} to ${moved || "nothing"}; it is left unpushed`);
    for (const entry of gradeEscalations(report.dod, { owner: report.stamped[0] ?? steps[0] ?? 0, waveName, branch, redispatch })) escalate(entry);
  }

  if (report.escalations.length) {
    report.verdict = "ESCALATED";
    commitText(root, { branch, plan, text: appendEscalations(text, report.escalations), idArgs, message: `integrate(${slug}): escalate ${report.escalations.length} item(s) from ${waveName}` });
  }
  if (report.asked.length) report.verdict = "ESCALATED";
  report.head = git(root, ["rev-parse", "HEAD"]).out;
  return report;
}

/** Appends the escalations a separate grading job's result calls for, and commits them; returns the report. */
export function escalateGrade({ root, plan, grade, gradeResult, steps = [], wave = null, branch: given = null }) {
  const branch = given ?? integrationBranch(plan);
  requireBranch(root, branch, plan);
  const { waveName, redispatch } = waveWords(wave);
  const owner = steps[0] ?? 0;
  const verdicts = new Set(["DOD_GREEN", "DOD_RED", "DOD_UNPROVEN", "NOT_GRADED"]);
  const shaped = grade && typeof grade === "object" && verdicts.has(grade.verdict) && Array.isArray(grade.lines);
  const graded = shaped && (grade.verdict !== "DOD_RED" || grade.lines.some(l => l && RED.has(l.status))) ? grade : null;
  const escalations = graded ? gradeEscalations(graded, { owner, waveName, branch, redispatch }) : [];
  if (!graded || (gradeResult !== "success" && !escalations.length)) {
    escalations.push(escalationEntry(owner, `The DoD grade of ${branch} after ${waveName} did not finish (job: ${clean(gradeResult || "none", 40)}${graded ? "" : "; no readable grade"}).`,
      [`A — read the grade job's log, fix what stopped it, then grade ${branch} with dod-run and dispatch the next wave`, `B — ${redispatch}`],
      "A", `the run stops after ${waveName} with its DoD ungraded`, null, "infra"));
  }
  const report = { plan, branch, wave, grade: graded ? clean(graded.verdict, 40) : null, escalations, verdict: escalations.length ? "ESCALATED" : "INTEGRATED" };
  if (escalations.length) {
    commitText(root, { branch, plan, text: appendEscalations(planAt(root, "HEAD", plan), escalations), idArgs: identity(root), message: `integrate(${slugOf(plan)}): escalate ${escalations.length} item(s) from the grade of ${waveName}` });
  }
  report.head = git(root, ["rev-parse", "HEAD"]).out;
  return report;
}

function parseArgs(argv) {
  const cmd = argv[0] === "grade" || argv[0] === "escalate" ? argv[0] : "integrate";
  const opts = { cmd, format: "json", root: process.cwd(), remote: "origin", fetch: true, grade: true };
  for (let i = cmd === "integrate" ? 0 : 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--no-fetch" || a === "--no-grade") {
      opts[a === "--no-fetch" ? "fetch" : "grade"] = false;
      continue;
    }
    if (a === "--retry") {
      opts.retry = true;
      continue;
    }
    if (a.startsWith("--format=")) {
      opts.format = a.slice("--format=".length);
      if (!FORMATS.includes(opts.format)) throw new Error(`unknown format: ${opts.format} (expected ${FORMATS.join("|")})`);
      continue;
    }
    if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Error(`${a} needs a value`);
    const value = argv[++i];
    if (a === "--plan") opts.plan = value;
    else if (a === "--steps") {
      if (!/^\s*(?:[1-9]\d*\s*(?:,\s*[1-9]\d*\s*)*)?$/.test(value)) throw new Error(`--steps takes a comma-separated list of step numbers, not "${value}"`);
      opts.steps = [...new Set(value.split(",").map(s => s.trim()).filter(Boolean).map(Number))];
    } else if (a === "--results") opts.results = value;
    else if (a === "--records") opts.records = path.resolve(value);
    else if (a === "--logs") opts.logs = path.resolve(value);
    else if (a === "--grade") opts.gradeFile = value;
    else if (a === "--grade-result") opts.gradeResult = value;
    else if (a === "--wave") {
      if (!/^[1-9]\d*$/.test(value)) throw new Error(`--wave must be a positive integer, not "${value}"`);
      opts.wave = Number(value);
    } else if (a === "--branch") opts.branch = value;
    else if (a === "--remote") opts.remote = value;
    else if (a === "--merge-base") opts.mergeBase = value;
    else if (a === "--date") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`--date must be YYYY-MM-DD, not "${value}"`);
      opts.date = value;
    } else if (a === "--root") opts.root = path.resolve(value);
    else throw new Error(`unknown argument ${a}`);
  }
  if (!opts.plan) throw new Error("--plan is required");
  if (cmd === "integrate" && (!opts.steps || !opts.results)) {
    throw new Error("usage: integrate.mjs --plan <rel> --steps <a,b,…> --results <file.json> [--records <dir>] [--logs <dir>] [--retry] [--wave W] [--branch B] [--remote R] [--merge-base <branch>] [--no-fetch] [--no-grade] [--date YYYY-MM-DD] [--root <dir>] [--format=json|text|verdict]");
  }
  if (cmd === "escalate" && (!opts.gradeFile || !opts.gradeResult)) {
    throw new Error("usage: integrate.mjs escalate --plan <rel> --grade <file.json> --grade-result <conclusion> [--steps <a,…>] [--wave W] [--branch B] [--root <dir>]");
  }
  return opts;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export async function main(argv, { out = console.log, err = console.error, today = () => new Date().toISOString().slice(0, 10), run } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`integrate: ${e.message}`);
    return 2;
  }
  try {
    if (opts.cmd === "grade") {
      const text = fs.readFileSync(path.resolve(opts.root, opts.plan), "utf8");
      const graded = await gradeIntegrated(opts.root, opts.plan, text, { run });
      out(JSON.stringify(graded, null, 2));
      return graded.verdict === "DOD_RED" ? 1 : 0;
    }
    if (opts.cmd === "escalate") {
      const report = escalateGrade({ ...opts, steps: opts.steps ?? [], grade: readJson(path.resolve(opts.root, opts.gradeFile)) });
      out(opts.format === "verdict" ? report.verdict : JSON.stringify(report, null, 2));
      return report.verdict === "INTEGRATED" ? 0 : 1;
    }
    const results = readJson(path.resolve(opts.root, opts.results));
    if (!results || typeof results !== "object" || Array.isArray(results)) throw new Error(`${opts.results} is not a JSON object of step → job conclusion`);
    const report = await integrate({ ...opts, results, date: opts.date ?? today(), run });
    if (opts.format === "json") out(JSON.stringify(report, null, 2));
    else {
      const say = opts.format === "text" ? out : err;
      for (const s of report.steps) say(`Step ${s.step}: ${s.status}${s.reason ? ` — ${s.reason}` : ""}`);
      say(`DoD: ${report.dod ? report.dod.verdict : "not graded here"}`);
      for (const e of report.escalations) say(e);
      for (const e of report.asked) say(`asked: ${e}`);
      for (const r of report.rerouted) say(`rerouted from Step ${r.step}: ${oneLine(r.entry)}`);
      for (const n of report.retry ?? []) say(`retry: Step ${n}`);
      for (const note of report.notes) say(`note: ${note}`);
      out(opts.format === "verdict" ? report.verdict : `integrate: ${report.verdict} on ${report.branch} (${report.head.slice(0, 12)})`);
    }
    return report.verdict === "INTEGRATED" ? 0 : report.verdict === "RETRY" ? 3 : 1;
  } catch (e) {
    err(`integrate: ${e.message}`);
    if (opts.format === "verdict") out("INTEGRATE_ERROR");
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
