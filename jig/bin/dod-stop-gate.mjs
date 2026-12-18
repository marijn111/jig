#!/usr/bin/env node
/**
 * Stop-hook done-gate for headless sessions — zero dependencies, node built-ins only.
 *
 *   node jig/bin/dod-stop-gate.mjs < <Stop payload JSON>
 *
 * Active only when JIG_HEADLESS=1 is in the hook process's environment, and only when a step is known
 * (JIG_STEP / JIG_PLAN, else .jig/current-step.json); otherwise it exits 0 with no output.
 *
 * Each call grades the step's static DoD lines (value, spec, regression, presence) with dod-run and writes
 * the report, plus the gate's decision, to .anvil-runs/<slug>/dod/step-<N>.json. `live:` lines are proven
 * only by the live-gate after the loop, and `human:` lines by a person, so neither can hold a step open.
 *   red (a RED, INVALID or UNPROVEN line, or a plan dod-run cannot grade) → block with that line and its got.
 *   the plan's DoD chapter differs from the one committed at HEAD          → block (a worker never edits its
 *                                                                            own contract, by any tool).
 *   green, or no static line to grade (recorded as a note)       → allow, unless no reviewer verdict for the step
 *                                                                  lets it be done (→ block, see review-artifact.mjs),
 *                                                                  or the tree is dirty and the last message ends on
 *                                                                  a DONE sentinel (→ block).
 *   the last message ends on this step's BLOCKED sentinel        → allow; the session is already stopping red.
 * Blocks are counted per session in .anvil-runs/<slug>/dod/step-<N>.bounces.json: calls 1–3 block with the
 * reason, call 4 blocks telling the session to print the BLOCKED sentinel naming the line, call 5 allows
 * (released red — the orchestrator reads the report and treats the step as blocked, never done) and resets
 * the count, so a resumed session is graded again. Records written without a fresh grade carry
 * `gate.graded: false`. The decision is printed even when the record cannot be written.
 * A plan with no `## Definition of Done` chapter is not a contract: allowed, with a note.
 *
 * The command-line budget stays inside the hook's 1200 s timeout: each line gets
 * min(300, floor(1100 / static lines)) seconds.
 *
 * Exit code is always 0; the decision travels on stdout as `{"decision":"block","reason":…}`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { dodChapter, headlessEnv, resolveStep } from "./guardrail.mjs";
import { reviewStatus, treeState } from "./review-artifact.mjs";

export const STATIC_KINDS = ["value", "spec", "regression", "presence"];
export const BUDGET_S = 1100;
export const MAX_LINE_S = 300;
export const BLOCKS_BEFORE_SENTINEL = 3;
const DONE = /ANVIL_STEP_\d+_DONE\s*$/;
const blockedSentinel = step => new RegExp(`ANVIL_STEP_${step}_BLOCKED:[^\\n]*\\s*$`);

export function slugOf(plan) {
  return path.basename(plan).replace(/\.md$/i, "");
}

export function lineTimeout(staticLines) {
  return Math.max(1, Math.min(MAX_LINE_S, Math.floor(BUDGET_S / Math.max(1, staticLines))));
}

/** The final assistant text: the payload's `last_assistant_message`, else the transcript's last assistant entry. */
export function lastMessage(payload) {
  if (typeof payload?.last_assistant_message === "string") return payload.last_assistant_message;
  const file = payload?.transcript_path;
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
    const msg = e?.message;
    if (e?.type !== "assistant" || !msg) continue;
    const content = Array.isArray(msg.content) ? msg.content : [];
    return content.filter(c => c?.type === "text" && typeof c.text === "string").map(c => c.text).join("\n");
  }
  return "";
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(file, value, err) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  } catch (e) {
    err(`dod-stop-gate: could not write ${file}: ${e.message}`);
  }
}

function removeFile(file, err) {
  try {
    fs.rmSync(file, { force: true });
  } catch (e) {
    err(`dod-stop-gate: could not remove ${file}: ${e.message}`);
  }
}

/** The plan as committed at HEAD, or null when git or the file is unavailable there. */
function committedPlan(root, plan) {
  let realRoot, realPlan;
  try {
    realRoot = fs.realpathSync(root);
    realPlan = fs.realpathSync(path.resolve(root, plan));
  } catch {
    return null;
  }
  const rel = path.relative(realRoot, realPlan).split(path.sep).join("/");
  if (rel.startsWith("..")) return null;
  const res = spawnSync("git", ["show", `HEAD:./${rel}`], { cwd: realRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return res.status === 0 ? res.stdout : null;
}

function dirtyTree(root, err) {
  const res = spawnSync("git", ["status", "--porcelain", "--", ".", ":(exclude).anvil-runs", ":(exclude).jig/current-step.json"], { cwd: root, encoding: "utf8" });
  if (res.status !== 0) {
    err(`dod-stop-gate: git status failed in ${root}; the uncommitted-tree check is skipped`);
    return null;
  }
  return res.stdout.split("\n").filter(Boolean);
}

function describe(line) {
  const what = line.command ?? line.expected ?? "";
  return `${line.id} (line ${line.line}) ${line.kind ?? "?"}: \`${what}\` — got: ${line.got ?? ""}`;
}

/** Grades the step; resolves to `{ report, error }`. `deps.grade` replaces dod-run for tests. */
async function grade(root, plan, step, deps) {
  if (deps.grade) return deps.grade({ root, plan, step });
  const { collectLines, gradePlan, killRunning } = await import("./dod-run.mjs");
  const text = fs.readFileSync(path.resolve(root, plan), "utf8");
  const { items } = collectLines(text, { root });
  const staticLines = items.filter(i => i.step === step && STATIC_KINDS.includes(i.kind) && !i.invalid).length;
  const onSignal = () => {
    killRunning();
    process.exit(143);
  };
  process.once("SIGTERM", onSignal);
  try {
    return await gradePlan(text, { root, step, kinds: STATIC_KINDS, timeoutS: lineTimeout(staticLines), planLabel: plan, run: deps.run });
  } finally {
    process.removeListener("SIGTERM", onSignal);
  }
}

/**
 * The gate's decision for one Stop payload: `{ output, record }`, where `output` is the hook's stdout object
 * (null to allow) and `record` what was written to the step's DoD file (null when inactive).
 */
export async function evaluate(payload, env = process.env, deps = {}) {
  const err = deps.err ?? (m => console.error(m));
  if (env.JIG_HEADLESS !== "1") return { output: null, record: null };
  const root = path.resolve(env.CLAUDE_PROJECT_DIR || payload?.cwd || process.cwd());
  const { step, plan, source } = resolveStep(root, env);
  if (step === null || !plan) return { output: null, record: null };

  const dodDir = path.join(root, ".anvil-runs", slugOf(plan), "dod");
  const reportFile = path.join(dodDir, `step-${step}.json`);
  const bounceFile = path.join(dodDir, `step-${step}.bounces.json`);
  const session = typeof payload?.session_id === "string" ? payload.session_id : null;
  const prior = readJson(bounceFile);
  let blocks = prior && prior.session === session && Number.isInteger(prior.blocks) ? prior.blocks : 0;
  const message = lastMessage(payload);
  const gate = { at: new Date().toISOString(), session, source, stopHookActive: payload?.stop_hook_active === true };

  const finish = (decision, fields, report) => {
    const graded = Boolean(report);
    const base = report === undefined ? readJson(reportFile) : report;
    const record = { ...(base ?? { plan, step }), gate: { ...gate, decision, blocks: decision === "allow" ? 0 : blocks, graded, ...fields } };
    writeJson(reportFile, record, err);
    if (decision === "block") writeJson(bounceFile, { session, blocks }, err);
    else removeFile(bounceFile, err);
    return { output: decision === "block" ? { decision: "block", reason: fields.reason } : null, record };
  };

  if (blockedSentinel(step).test(message)) return finish("allow", { note: "the session ended on a BLOCKED sentinel" });
  if (blocks > BLOCKS_BEFORE_SENTINEL) return finish("release", { note: `released after ${blocks} blocks; the step stays red` });

  let current = null;
  try {
    current = fs.readFileSync(path.resolve(root, plan), "utf8");
  } catch {}
  const committed = committedPlan(root, plan);
  const committedDod = committed === null ? null : dodChapter(committed);
  const tampered = current !== null && committedDod !== null && dodChapter(current) !== committedDod;

  const dirty = DONE.test(message) ? dirtyTree(root, err) : null;
  let report = null;
  let problem = null;
  if (tampered) problem = `the Definition of Done in ${plan} differs from the one committed at HEAD — restore that chapter to HEAD's text (for example \`git checkout HEAD -- ${plan}\`, then re-apply your other edits to that file); a worker never edits its own contract`;
  else {
    try {
      report = await grade(root, plan, step, deps);
    } catch (e) {
      const why = e.code === "ENOENT" ? `${plan} not found` : e.message;
      if (/no `## Definition of Done` chapter/.test(why) && committedDod === null) return finish("allow", { note: `${plan} has no Definition of Done; nothing to gate` }, null);
      problem = `dod-run could not grade Step ${step} of ${plan}: ${why}`;
    }
  }

  if (!problem && report) {
    const lines = Array.isArray(report.lines) ? report.lines : [];
    const red = lines.find(l => l.status === "RED" || l.status === "INVALID") ?? lines.find(l => l.status === "UNPROVEN");
    if (red) problem = `DoD ${red.status === "UNPROVEN" ? "unproven" : "red"} for Step ${step}: ${describe(red)}`;
    else if (report.verdict !== "DOD_GREEN" && report.graded) problem = `DoD ${report.verdict} for Step ${step}`;
    else if (!Array.isArray(report.lines)) problem = `dod-run returned no lines for Step ${step}`;
  }

  let reviews = null;
  if (!problem) {
    try {
      const { tree, error } = (deps.treeState ?? treeState)(root, plan);
      if (error) throw new Error(`could not fingerprint the working tree: ${error}`);
      const status = reviewStatus(root, plan, step, tree);
      reviews = status.agents.map(({ agent, state, verdict, reviewers, blockers, file }) => ({ agent, state, verdict, reviewers, blockers, file }));
      if (!status.ok) problem = status.problem;
    } catch (e) {
      problem = `the review verdicts for Step ${step} could not be read: ${e.message}`;
    }
  }

  if (!problem && dirty?.length) {
    problem = `the tree is not committed (${dirty.length} path(s), first: ${dirty[0].trim()}) but the last message ends on a DONE sentinel — commit, then end again`;
  }

  if (problem) {
    blocks += 1;
    const reason =
      blocks > BLOCKS_BEFORE_SENTINEL
        ? `${problem}. Still red after ${BLOCKS_BEFORE_SENTINEL} blocks: print \`ANVIL_STEP_${step}_BLOCKED: <the line above, in one line>\` as your final line and stop.`
        : `${problem}. Fix it and end your turn again (block ${blocks} of ${BLOCKS_BEFORE_SENTINEL}).`;
    return finish("block", { reason, ...(reviews ? { reviews } : {}) }, report ?? null);
  }
  const note = report && !report.graded ? `Step ${step} owns no static DoD line to grade` : undefined;
  return finish("allow", { ...(note ? { note } : {}), reviews }, report);
}

export async function main(stdin, out = { log: console.log, err: console.error }, env = process.env, deps = {}) {
  if (env.JIG_HEADLESS !== "1") return 0;
  let payload;
  try {
    payload = JSON.parse(stdin || "{}");
  } catch (err) {
    out.err(`dod-stop-gate: unreadable payload: ${err.message}`);
    payload = {};
  }
  try {
    const { output } = await evaluate(payload, env, { err: out.err, ...deps });
    if (output) out.log(JSON.stringify(output));
  } catch (err) {
    out.err(`dod-stop-gate: ${err.message}`);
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
    main(input, undefined, headlessEnv()).then(code => {
      process.exitCode = code;
    });
  });
}
