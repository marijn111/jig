#!/usr/bin/env node
/**
 * SubagentStop hook: turns a reviewer's final message into a verdict file — zero dependencies, node built-ins only.
 *
 *   node jig/bin/review-artifact.mjs < <SubagentStop payload JSON>
 *
 * Active only when JIG_HEADLESS=1 is in the hook process's environment, a step is known (JIG_STEP / JIG_PLAN,
 * else .jig/current-step.json) and the subagent is one of REVIEW_AGENTS; otherwise it exits 0 with no output.
 *
 * Reads the last fenced ```json block of the subagent's report: the newest one in its transcript's current turn
 * (`agent_transcript_path`; see entryText), else the payload's `last_assistant_message`, and writes
 *   .anvil-runs/<slug>/reviews/step-<N>-<agent>-<ts>.json
 *   = { schema, plan, step, agent, agentType, model, agentId, session, startedAt, at, head, tree,
 *       verdict: PASS|CHANGES_REQUESTED|FAIL|UNPARSED, blockers, should_fix, evidence, error?, excerpt? }
 * `startedAt` is the first timestamp in the subagent's transcript (null when unreadable); `model` is the newest
 * `message.model` of its assistant entries other than `<synthetic>` (null when there is none, or it is unreadable).
 * A message with no block, unparseable JSON, an unknown verdict or a non-array list still writes a file, as
 * `verdict: "UNPARSED"` with the reason in `error` — never silent. The first time a subagent stops UNPARSED
 * (`stop_hook_active` false) the hook also blocks the stop once, asking for the block.
 *
 * `tree` is a git tree id of the content, minus the paths a step legitimately writes after its review
 * (TREE_EXCLUDES and the plan file, at the repository top and under the project root). The hook records the
 * STAGED content, which is what a reviewer reads (`git diff --staged`); the done-gate compares it with the whole
 * working tree (tracked and untracked, ignored files left out). Committing changes neither; any other edit,
 * including one left unstaged during the review, makes the review stale. Both are computed through a temporary
 * copy of the index, so the real index is never touched (blobs and trees land in the object store, as `git add`
 * would write them).
 *
 * reviewStatus() is what the done-gate reads; see its comment for the rule.
 *
 * Exit code is always 0.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { headlessEnv, resolveStep } from "./guardrail.mjs";
import { slugOf } from "./dod-stop-gate.mjs";

export const VERDICTS = ["PASS", "CHANGES_REQUESTED", "FAIL"];
export const REVIEWERS = ["code-review", "design-review", "forge-review"];
export const REVIEW_AGENTS = [...REVIEWERS, "verifier"];
export const TREE_EXCLUDES = [".anvil-runs", ".jig/fragments", ".jig/current-step.json", ".claude/agent-memory", ".claude/agent-memory-local"];
const EXCERPT_CHARS = 600;

/** `jig:code-review` (plugin-namespaced) → `code-review`; anything outside [a-z0-9-] is dropped. */
export function agentName(agentType) {
  const raw = typeof agentType === "string" ? agentType.split(":").pop() : "";
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

/**
 * The body of the last ```json (or ~~~json) fence in `text`, or null: the lines after the last opening line, up
 * to the first closing fence of the same character at least as long. An earlier unclosed fence cannot swallow it.
 */
export function lastJsonFence(text) {
  if (typeof text !== "string") return null;
  const lines = text.split(/\r?\n/);
  for (let k = lines.length - 1; k >= 0; k--) {
    const open = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*json[ \t]*$/i.exec(lines[k]);
    if (!open) continue;
    const fence = open[1];
    const close = new RegExp(`^[ \\t]{0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \\t]*$`);
    for (let j = k + 1; j < lines.length; j++) {
      if (close.test(lines[j])) return `${lines.slice(k + 1, j).join("\n")}\n`;
    }
  }
  return null;
}

/** What an assistant transcript entry says: its text blocks, and the report of a SubagentHandback tool call. */
export function entryText(entry) {
  const content = Array.isArray(entry?.message?.content) ? entry.message.content : [];
  const parts = [];
  for (const c of content) {
    if (c?.type === "text" && typeof c.text === "string") parts.push(c.text);
    else if (c?.type === "tool_use" && c.name === "SubagentHandback" && typeof c.input?.message === "string") parts.push(c.input.message);
  }
  return parts.join("\n");
}

/** The newest non-`<synthetic>` assistant entry with something to say in the transcript's current turn, or "" (unreadable, or none). */
export function lastReport(file) {
  if (typeof file !== "string" || !file) return "";
  let lines;
  try {
    lines = fs.readFileSync(file, "utf8").split("\n");
  } catch {
    return "";
  }
  for (let k = lines.length - 1; k >= 0; k--) {
    let e;
    try {
      e = JSON.parse(lines[k]);
    } catch {
      continue;
    }
    const content = e?.message?.content;
    if (e?.type === "user" && (typeof content === "string" || (Array.isArray(content) && content.some(c => c?.type === "text")))) return "";
    if (e?.type !== "assistant" || e.message?.model === "<synthetic>") continue;
    const text = entryText(e);
    if (text) return text;
  }
  return "";
}

/**
 * `{ verdict, blockers, should_fix, evidence }` from a final message, or `{ verdict: "UNPARSED", error }`.
 * @returns {{ verdict: string, blockers?: unknown[], should_fix?: unknown[], evidence?: unknown[], error?: string }}
 */
export function parseVerdict(text) {
  const body = lastJsonFence(text);
  if (body === null) return { verdict: "UNPARSED", error: "no fenced ```json block in the final message" };
  let data;
  try {
    data = JSON.parse(body);
  } catch (e) {
    return { verdict: "UNPARSED", error: `the last json block does not parse: ${e.message}` };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { verdict: "UNPARSED", error: "the last json block is not an object" };
  const verdict = typeof data.verdict === "string" ? data.verdict.trim().toUpperCase().replace(/[\s-]+/g, "_") : null;
  if (!VERDICTS.includes(verdict)) return { verdict: "UNPARSED", error: `verdict ${JSON.stringify(data.verdict ?? null)} is not one of ${VERDICTS.join(", ")}` };
  const out = { verdict };
  for (const key of ["blockers", "should_fix", "evidence"]) {
    const value = data[key] ?? [];
    if (!Array.isArray(value)) return { verdict: "UNPARSED", error: `\`${key}\` is not an array` };
    out[key] = value;
  }
  return out;
}

/** True when a verdict lets a step be done: PASS, or CHANGES_REQUESTED, with no blockers either way. */
export function acceptable(artifact) {
  return (artifact?.verdict === "PASS" || artifact?.verdict === "CHANGES_REQUESTED") && Array.isArray(artifact.blockers) && artifact.blockers.length === 0;
}

function git(root, args, env) {
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: env ? { ...process.env, ...env } : process.env });
  return res.status === 0 ? res.stdout : null;
}

/**
 * `plan`'s path relative to the repository top `top`. Symlinks are followed only for a plan whose path, taken as
 * written, falls outside `top`, so a plan written inside the repository is never moved onto another file.
 */
export function planFromTop(root, plan, top) {
  const toTop = p => path.relative(top, p).split(path.sep).join("/");
  const written = toTop(path.resolve(fs.realpathSync(root), plan));
  if (!written.startsWith("..") && !path.isAbsolute(written)) return written;
  try {
    const abs = path.resolve(root, plan);
    return toTop(path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)));
  } catch {
    return written;
  }
}

/** The paths the tree leaves out (TREE_EXCLUDES and the plan), relative to the repository top `top`. */
export function treeExcludes(root, plan, top) {
  const realRoot = fs.realpathSync(root);
  const toTop = p => path.relative(top, path.resolve(realRoot, p)).split(path.sep).join("/");
  const excludes = new Set();
  for (const p of TREE_EXCLUDES) {
    excludes.add(p);
    excludes.add(toTop(p));
  }
  if (plan) excludes.add(planFromTop(root, plan, top));
  return [...excludes].filter(p => p && !p.startsWith("..") && !path.isAbsolute(p));
}

/**
 * `{ head, tree, error? }` for the checkout at `root` (see the header): the whole working tree, or with
 * `staged` only what is staged. Outside a git checkout both are null and there is no `error`; inside one, a
 * tree that cannot be computed is null with the reason in `error`.
 * @param {string} root
 * @param {string | null} [plan]
 * @param {{ staged?: boolean }} [opts]
 * @returns {{ head: string | null, tree: string | null, error?: string }}
 */
export function treeState(root, plan = null, { staged = false } = {}) {
  const head = git(root, ["rev-parse", "--verify", "-q", "HEAD"])?.trim() || null;
  const top = git(root, ["rev-parse", "--show-toplevel"])?.trim();
  if (!top) return { head, tree: null };
  const indexRel = git(root, ["rev-parse", "--git-path", "index"])?.trim();
  if (!indexRel) return { head, tree: null, error: "git rev-parse --git-path index failed" };
  const specs = treeExcludes(root, plan, top).map(p => `:(top,literal)${p}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jig-tree-"));
  try {
    const index = path.join(tmp, "index");
    const realIndex = path.resolve(root, indexRel);
    if (fs.existsSync(realIndex)) {
      fs.copyFileSync(realIndex, index);
      const st = fs.statSync(realIndex);
      fs.utimesSync(index, st.atime, st.mtime);
    }
    const env = { GIT_INDEX_FILE: index };
    if (!staged && git(top, ["add", "-A", "--", "."], env) === null) return { head, tree: null, error: "git add -A into a temporary index failed (an unreadable file?)" };
    if (git(top, ["rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch", "--", ...specs], env) === null) return { head, tree: null, error: "git rm --cached of the excluded paths failed" };
    const tree = git(top, ["write-tree"], env)?.trim() || null;
    return tree ? { head, tree } : { head, tree: null, error: "git write-tree failed (unmerged paths?)" };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function startedAt(file) {
  if (typeof file !== "string" || !file) return null;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  for (const line of text.split("\n")) {
    try {
      const t = JSON.parse(line)?.timestamp;
      if (typeof t === "string" && !Number.isNaN(Date.parse(t))) return new Date(t).toISOString();
    } catch {}
  }
  return null;
}

export function reviewerModel(file) {
  if (typeof file !== "string" || !file) return null;
  let lines;
  try {
    lines = fs.readFileSync(file, "utf8").split("\n");
  } catch {
    return null;
  }
  for (let k = lines.length - 1; k >= 0; k--) {
    let e;
    try {
      e = JSON.parse(lines[k]);
    } catch {
      continue;
    }
    const model = e?.type === "assistant" ? e.message?.model : null;
    if (typeof model === "string" && model && model !== "<synthetic>") return model;
  }
  return null;
}

export function reviewsDir(root, plan) {
  return path.join(root, ".anvil-runs", slugOf(plan), "reviews");
}

function stamp(at) {
  return at.replace(/[-:]/g, "").replace(/\.(\d+)Z$/, "$1Z");
}

/** Writes the artifact without clobbering a same-millisecond sibling; returns the path. */
function writeArtifact(dir, base, artifact) {
  fs.mkdirSync(dir, { recursive: true });
  const body = `${JSON.stringify(artifact, null, 2)}\n`;
  for (let k = 0; ; k++) {
    const file = path.join(dir, `${base}${k ? `-${k}` : ""}.json`);
    try {
      fs.writeFileSync(file, body, { flag: "wx" });
      return file;
    } catch (e) {
      if (e.code !== "EEXIST" || k >= 999) throw e;
    }
  }
}

/**
 * The hook's work for one SubagentStop payload: `{ output, artifact, file }`, where `output` is the hook's
 * stdout object (null to let the subagent stop) and `artifact` what was written (null when inactive).
 */
export function evaluate(payload, env = process.env, deps = {}) {
  const err = deps.err ?? (m => console.error(m));
  const now = deps.now ?? (() => new Date());
  const inactive = { output: null, artifact: null, file: null };
  if (env.JIG_HEADLESS !== "1") return inactive;
  const root = path.resolve(env.CLAUDE_PROJECT_DIR || payload?.cwd || process.cwd());
  const { step, plan } = resolveStep(root, env);
  if (step === null || !plan) return inactive;
  const agentType = typeof payload?.agent_type === "string" ? payload.agent_type : null;
  const agent = agentName(agentType);
  if (!REVIEW_AGENTS.includes(agent)) return inactive;

  const report = lastReport(payload?.agent_transcript_path);
  const fromReport = report ? parseVerdict(report) : null;
  const useReport = fromReport !== null && fromReport.verdict !== "UNPARSED";
  const message = useReport ? report : typeof payload?.last_assistant_message === "string" ? payload.last_assistant_message : report;
  const parsed = useReport ? fromReport : parseVerdict(message);
  const at = now().toISOString();
  const artifact = {
    schema: 1,
    plan,
    step,
    agent,
    agentType,
    model: reviewerModel(payload?.agent_transcript_path),
    agentId: typeof payload?.agent_id === "string" ? payload.agent_id : null,
    session: typeof payload?.session_id === "string" ? payload.session_id : null,
    startedAt: startedAt(payload?.agent_transcript_path),
    at,
    ...(deps.treeState ?? treeState)(root, plan, { staged: true }),
    verdict: parsed.verdict,
    blockers: parsed.blockers ?? [],
    should_fix: parsed.should_fix ?? [],
    evidence: parsed.evidence ?? [],
    ...(parsed.error ? { error: parsed.error, excerpt: message.slice(-EXCERPT_CHARS) } : {}),
  };
  let file = null;
  try {
    file = writeArtifact(reviewsDir(root, plan), `step-${step}-${agent}-${stamp(at)}`, artifact);
  } catch (e) {
    err(`review-artifact: could not write the ${agent} verdict for Step ${step}: ${e.message}`);
  }
  const output =
    parsed.verdict === "UNPARSED" && payload?.stop_hook_active !== true
      ? {
          decision: "block",
          reason: `jig: your verdict could not be read (${parsed.error}). End your final message with the fenced \`\`\`json verdict block your instructions describe: {"verdict": "PASS|CHANGES_REQUESTED|FAIL", "blockers": [...], "should_fix": [...], "evidence": [...]}.`,
        }
      : null;
  return { output, artifact, file };
}

/**
 * Every readable artifact for the step from one of REVIEW_AGENTS, oldest first (by `at`, then file name), read from
 * `dir` (the plan's reviews directory under `root` by default).
 */
export function readArtifacts(root, plan, step, dir = reviewsDir(root, plan)) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const prefix = `step-${step}-`;
  const out = [];
  for (const name of names.filter(n => n.startsWith(prefix) && n.endsWith(".json"))) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    } catch {
      continue;
    }
    if (!data || typeof data !== "object" || data.step !== step || !REVIEW_AGENTS.includes(data.agent)) continue;
    out.push({ ...data, file: path.join(dir, name) });
  }
  return out.sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.file.localeCompare(b.file));
}

function firstBlocker(a) {
  const b = Array.isArray(a.blockers) && a.blockers.length ? a.blockers[0] : null;
  if (b === null) return `verdict ${a.verdict}`;
  const text = typeof b === "string" ? b : JSON.stringify(b);
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/**
 * The review state of a step, as the done-gate reads it: `{ ok, problem, agents }`.
 *
 * Per agent, the round is its artifacts on the current tree (`currentTree`; the agent's newest artifact's tree
 * when it is unknown; only that newest artifact outside git). Every parsed verdict in the round counts, so a
 * refusal sticks until the tree changes, even if the same subagent is resumed into a PASS. An UNPARSED one is
 * dropped once a verdict of the same agent parsed from a rerun — the same subagent later, or one whose
 * transcript started after the UNPARSED stop — never by a parallel sibling that merely finished later. Each
 * agent then is
 *   ok       — every verdict in the round is PASS or CHANGES_REQUESTED with no blockers;
 *   unparsed — the round still holds an UNPARSED verdict;
 *   refused  — some verdict in the round has blockers, or is FAIL;
 *   stale    — no verdict on the current tree; refused-stale when its newest verdict was not acceptable.
 * The step may end when no agent is unparsed, refused or refused-stale, and at least one of REVIEWERS (not the
 * verifier, which only re-runs checks) is ok. A change after a review re-enters review.
 */
export function reviewStatus(root, plan, step, currentTree = null) {
  const byAgent = new Map();
  for (const a of readArtifacts(root, plan, step)) byAgent.set(a.agent, [...(byAgent.get(a.agent) ?? []), a]);
  const agents = [];
  for (const [agent, list] of byAgent) {
    const newest = list[list.length - 1];
    const tree = currentTree ?? newest.tree ?? null;
    const round = tree === null ? [newest] : list.filter(a => (a.tree ?? null) === tree);
    const rel = a => path.relative(root, a.file).split(path.sep).join("/");
    if (!round.length) {
      const ok = acceptable(newest);
      agents.push({ agent, state: ok ? "stale" : "refused-stale", verdict: newest.verdict, ok: false, reviewers: 0, blockers: newest.blockers?.length ?? 0, tree: newest.tree ?? null, file: rel(newest), detail: ok ? null : firstBlocker(newest) });
      continue;
    }
    const parsed = round.filter(a => VERDICTS.includes(a.verdict));
    const rerun = u => parsed.some(p => (p.agentId && p.agentId === u.agentId && String(p.at) > String(u.at)) || (typeof p.startedAt === "string" && p.startedAt > String(u.at)));
    const verdicts = round.filter(a => VERDICTS.includes(a.verdict) || !rerun(a));
    const unparsed = verdicts.find(a => !VERDICTS.includes(a.verdict));
    const refused = verdicts.find(a => !acceptable(a));
    const pick = unparsed ?? refused ?? round[round.length - 1];
    agents.push({
      agent,
      state: unparsed ? "unparsed" : refused ? "refused" : "ok",
      verdict: unparsed ? "UNPARSED" : pick.verdict,
      ok: !refused,
      reviewers: verdicts.length,
      blockers: verdicts.reduce((n, a) => n + (Array.isArray(a.blockers) ? a.blockers.length : 0), 0),
      tree,
      file: rel(pick),
      detail: unparsed ? unparsed.error ?? `verdict ${JSON.stringify(unparsed.verdict)}` : refused ? firstBlocker(refused) : null,
    });
  }
  const where = `.anvil-runs/${slugOf(plan)}/reviews/step-${step}-*.json`;
  const fail = problem => ({ ok: false, problem, agents });
  if (!agents.length) return fail(`no reviewer verdict on disk for Step ${step} (${where}): run the code-review subagent on the staged diff; its final message must end on the fenced json verdict block`);
  const unparsed = agents.find(a => a.state === "unparsed");
  if (unparsed) return fail(`the newest ${unparsed.agent} verdict for Step ${step} is UNPARSED (${unparsed.detail}; ${unparsed.file}): run ${unparsed.agent} again; its final message must end on the fenced json verdict block`);
  const refused = agents.find(a => a.state === "refused");
  if (refused) return fail(`${refused.agent} returned ${refused.verdict} with ${refused.blockers} blocker(s) for Step ${step} (first: ${refused.detail}; ${refused.file}) — fix them and review again`);
  const staleRefused = agents.find(a => a.state === "refused-stale");
  if (staleRefused) return fail(`${staleRefused.agent} last returned ${staleRefused.verdict} for Step ${step} (first: ${staleRefused.detail}) on an earlier tree, and has not reviewed the current one — run ${staleRefused.agent} again on the current diff`);
  if (!agents.some(a => a.ok && REVIEWERS.includes(a.agent))) {
    const stale = agents.filter(a => a.state === "stale").map(a => a.agent);
    if (stale.length) return fail(`no review of the current tree for Step ${step}: ${stale.join(", ")} reviewed an earlier tree, and a change after a review re-enters review — run the reviewer again on the current diff`);
    return fail(`no reviewer verdict for Step ${step} (${where}): only ${agents.map(a => a.agent).join(", ")} ran; run the code-review subagent on the staged diff`);
  }
  return { ok: true, problem: null, agents };
}

export function main(stdin, out = { log: console.log, err: console.error }, env = process.env, deps = {}) {
  if (env.JIG_HEADLESS !== "1") return 0;
  let payload;
  try {
    payload = JSON.parse(stdin || "{}");
  } catch (e) {
    out.err(`review-artifact: unreadable payload: ${e.message}`);
    payload = {};
  }
  try {
    const { output } = evaluate(payload, env, { err: out.err, ...deps });
    if (output) out.log(JSON.stringify(output));
  } catch (e) {
    out.err(`review-artifact: ${e.message}`);
  }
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
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", c => (input += c));
  process.stdin.on("end", () => {
    process.exitCode = main(input, undefined, headlessEnv());
  });
}
