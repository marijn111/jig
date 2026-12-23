#!/usr/bin/env node
/**
 * Plan fragments for single-step workers — zero dependencies, node built-ins only.
 *
 *   node jig/bin/fragments.mjs fold  --plan <rel> --step <N> [--date YYYY-MM-DD] [--no-stamp] [--root <dir>]
 *   node jig/bin/fragments.mjs guard --plan <rel> --before <file> [--shared] [--root <dir>]
 *
 * fold   appends `.jig/fragments/<slug>/s<N>/{escalations,residuals,decisions}.md` to the end of the plan's
 *        `## Escalations`, `## Residuals` and `## Autonomous Decisions …` chapters (a missing one is created where
 *        plan-lint expects it), deletes those files, and stamps `✅ DONE (<date>)` on the `### Step <N>` heading
 *        unless --no-stamp or it is already stamped. A residual whose every `(→ Step …)` target is stamped, Step <N>
 *        included unless --no-stamp, is folded as `(→ follow-up, no step) (aimed at …, already done)`. Refuses
 *        (exit 2, plan untouched) a fragment with a `## ` heading outside a code fence, a `### Step <digit>` line
 *        anywhere (the loop counts steps with a fence-blind grep), or an unclosed code fence, since each would add
 *        or swallow a chapter or a step; and one with a `### Decision (Step <N>) — Human:` or `— Agent (` heading
 *        anywhere, an answer only decide.mjs records. An escalations.md passes integrate's check first: every entry an open
 *        Step <N> question with options, at most four, and the questions the plan already holds, answered or not,
 *        are dropped rather than asked twice. Prints `FOLDED step <N>: <what>`.
 * guard  compares the plan with an earlier copy of it (--before) and exits 1 with `CHAPTERS_CHANGED: …` when
 *        the `## Definition of Done` chapter differs, or with --shared also `## Escalations`,
 *        `## Residuals`, `## Autonomous Decisions …` or which `### Step` headings carry ✅ DONE; prints
 *        `CHAPTERS_OK` otherwise.
 *
 * Exit codes: 0 done / unchanged, 1 a guarded chapter changed, 2 usage or read error.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CHAPTERS, parsePlan } from "./plan-lint.mjs";
import { chapterText, isDecisions, isDod, isResiduals } from "./guardrail.mjs";

export const FRAGMENTS_DIR = ".jig/fragments";
export const DECISIONS_HEADING = `${CHAPTERS.decisions} (taken during unattended implementation)`;

/** Fold order, which is also the order the chapters sit in at the end of a plan. */
export const FRAGMENT_KINDS = [
  { file: "escalations.md", key: "escalations", heading: CHAPTERS.escalations, before: ["residuals", "decisions"] },
  { file: "residuals.md", key: "residuals", heading: CHAPTERS.residuals, before: ["decisions"] },
  { file: "decisions.md", key: "decisions", heading: DECISIONS_HEADING, before: [] },
];

export function fragmentDir(plan, step) {
  return `${FRAGMENTS_DIR}/${path.basename(plan).replace(/\.md$/i, "")}/s${step}`;
}

/** A person's or an agent's answer, as decide.mjs writes it and the report, metrics and design-round read it. */
const RECORDED_DECISION = /^ {0,3}### Decision \(Step \d+\) — (?:Human:|Agent \()/;

const trimBlank = body => body.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();

/** Why a fragment body cannot be folded verbatim, or null when it can. */
export function fragmentProblem(body) {
  let fence = null;
  for (const line of body.split(/\r?\n/)) {
    if (/^### Step [0-9]/.test(line)) return `it carries a step heading ("${line.trim()}")`;
    if (RECORDED_DECISION.test(line)) return `it carries a decision only the relay or the factory records ("${line.trim()}")`;
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && line.trim() === marker[1]) fence = null;
      continue;
    }
    if (fence) continue;
    if (/^## /.test(line)) return `it carries a chapter heading ("${line.trim()}")`;
  }
  return fence ? "it leaves a code fence open" : null;
}

/** `text` with `body` appended at the end of the chapter `kind` names, creating the chapter when it is missing. */
export function appendToChapter(text, kind, body) {
  const content = trimBlank(body);
  if (!content) return text;
  const bodyLines = content.split(/\r?\n/);
  const { lines, chapters } = parsePlan(text);
  const at = chapters.findIndex(c => c.key === kind.key);
  if (at === -1) {
    const next = chapters.find(c => kind.before.includes(c.key));
    const head = lines.slice(0, next ? next.line - 1 : lines.length);
    while (head.length && head[head.length - 1].trim() === "") head.pop();
    const tail = next ? lines.slice(next.line - 1) : [];
    return [...head, ...(head.length ? [""] : []), kind.heading, "", ...bodyLines, "", ...tail].join("\n");
  }
  const end = at + 1 < chapters.length ? chapters[at + 1].line - 1 : lines.length;
  let cut = end;
  while (cut > chapters[at].line && lines[cut - 1].trim() === "") cut--;
  const tail = lines.slice(cut);
  const gap = tail.length && tail[0].trim() !== "" ? [""] : [];
  return [...lines.slice(0, cut), "", ...bodyLines, ...gap, ...tail].join("\n");
}

/** The 0-based index of the `### Step <step>` heading outside code fences, or -1. */
export function stepHeadingIndex(text, step) {
  const lines = text.split(/\r?\n/);
  const heading = new RegExp(`^### Step ${step}(?:\\s|$)`);
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(lines[i]);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && lines[i].trim() === marker[1]) fence = null;
      continue;
    }
    if (!fence && heading.test(lines[i])) return i;
  }
  return -1;
}

/** `{ text, stamped }`: the heading gains ` ✅ DONE (<date>)` unless it already carries `✅ DONE`. */
export function stampHeading(text, step, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`--date must be YYYY-MM-DD, not "${date}"`);
  const i = stepHeadingIndex(text, step);
  if (i === -1) throw new Error(`no "### Step ${step}" heading in the plan`);
  const lines = text.split("\n");
  if (lines[i].includes("✅ DONE")) return { text, stamped: false };
  lines[i] = `${lines[i].replace(/\s+$/, "")} ✅ DONE (${date})`;
  return { text: lines.join("\n"), stamped: true };
}

/** `{ text, folded, stamped }` for a plan and the step's fragment bodies (`{ residuals, decisions, escalations }`). */
export function foldFragments(text, { step, fragments = {}, date, stamp = true }) {
  let out = text;
  const folded = [];
  for (const kind of FRAGMENT_KINDS) {
    const body = fragments[kind.key];
    if (typeof body !== "string" || !trimBlank(body)) continue;
    const problem = fragmentProblem(body);
    if (problem) throw new Error(`${kind.file} cannot be folded: ${problem}`);
  }
  for (const kind of FRAGMENT_KINDS) {
    const body = fragments[kind.key];
    if (typeof body !== "string" || !trimBlank(body)) continue;
    out = appendToChapter(out, kind, body);
    folded.push(kind.key);
  }
  let stamped = false;
  if (stamp) ({ text: out, stamped } = stampHeading(out, step, date));
  return { text: out, folded, stamped };
}

/** The step numbers whose `### Step <N>` heading carries ✅ DONE, read fence-blind as the loop's own grep does. */
export function stampedSteps(text) {
  return [...text.matchAll(/^### Step (\d+)\b.*✅ DONE/gm)].map(m => Number(m[1])).sort((a, b) => a - b);
}

const RESIDUAL_MARKER = /^- \*\*\(→ ([^)]*)\)\*\*(.*)$/;
const MAX_RANGE = 100;

export function residualTargets(target) {
  const t = target.trim();
  const range = /^Steps (\d+)\s*[–-]\s*(\d+)$/.exec(t);
  if (range) {
    const [from, to] = [Number(range[1]), Number(range[2])];
    return from <= to && to - from < MAX_RANGE ? Array.from({ length: to - from + 1 }, (_, i) => from + i) : null;
  }
  const slashed = /^Step (\d+)((?:\s*\/\s*\d+)+)$/.exec(t);
  if (slashed) return [Number(slashed[1]), ...slashed[2].split("/").slice(1).map(Number)];
  const parts = t.split(/\s*,\s*/);
  return parts.every(p => /^Step \d+$/.test(p)) ? parts.map(p => Number(p.slice("Step ".length))) : null;
}

export function rerouteResiduals(body, done) {
  const lines = body.split("\n");
  const rerouted = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const cr = lines[i].endsWith("\r") ? "\r" : "";
    const line = cr ? lines[i].slice(0, -1) : lines[i];
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && line.trim() === marker[1]) fence = null;
      continue;
    }
    const m = fence ? null : RESIDUAL_MARKER.exec(line);
    const targets = m && residualTargets(m[1]);
    if (!targets || !targets.every(n => done.has(n))) continue;
    const rest = m[2].replace(/^\s+/, "");
    lines[i] = `- **(→ follow-up, no step)** (aimed at ${m[1].trim()}, already done)${rest ? ` ${rest}` : ""}${cr}`;
    let end = i + 1;
    while (end < lines.length && /^\s+\S/.test(lines[end])) end++;
    rerouted.push(lines.slice(i, end).map(l => l.replace(/\s+$/, "")).join("\n"));
  }
  return { body: lines.join("\n"), rerouted };
}

/** The guarded chapters whose text differs between two copies of a plan; with `shared`, also the ✅ DONE stamps. */
export function changedChapters(before, after, { shared = false } = {}) {
  const guarded = [["## Definition of Done", isDod]];
  if (shared) guarded.push(["## Escalations", t => t === CHAPTERS.escalations], ["## Residuals", isResiduals], ["## Autonomous Decisions", isDecisions]);
  const changed = guarded.filter(([, match]) => chapterText(before, match) !== chapterText(after, match)).map(([name]) => name);
  if (shared && stampedSteps(before).join() !== stampedSteps(after).join()) changed.push("### Step headings (✅ DONE)");
  return changed;
}

export function isRepoFile(root, rel) {
  try {
    const abs = fs.realpathSync(path.join(root, rel));
    return abs.startsWith(`${fs.realpathSync(root)}${path.sep}`) && fs.lstatSync(path.join(root, rel)).isFile();
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  const opts = { cmd: argv[0], root: process.cwd(), stamp: true, shared: false };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--plan") opts.plan = value();
    else if (a === "--step") opts.step = value();
    else if (a === "--date") opts.date = value();
    else if (a === "--before") opts.before = value();
    else if (a === "--root") opts.root = path.resolve(value());
    else if (a === "--no-stamp") opts.stamp = false;
    else if (a === "--shared") opts.shared = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (opts.cmd !== "fold" && opts.cmd !== "guard") throw new Error("the first argument is fold or guard");
  if (!opts.plan) throw new Error("--plan is required");
  if (opts.cmd === "fold" && !/^[1-9]\d*$/.test(opts.step ?? "")) throw new Error("--step must be a positive integer");
  if (opts.cmd === "guard" && !opts.before) throw new Error("--before is required");
  return opts;
}

/**
 * `escalations(body, planText, step, exists)` → `{ body, problem }` checks an escalations fragment before it is folded
 * (integrate.mjs `checkedEscalations`, which the command line passes): a problem refuses the fold, and the body it
 * returns, without the questions the plan already holds, is what gets folded.
 * @param {string[]} argv
 * @param {{ out?: (s: string) => void, err?: (s: string) => void, today?: () => string, escalations?: ((body: string, planText: string, step: number, exists: (rel: string) => boolean) => { body: string, problem: string | null }) | null }} [deps]
 */
export function main(argv, { out = console.log, err = console.error, today = () => new Date().toISOString().slice(0, 10), escalations = null } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`fragments: ${e.message}`);
    return 2;
  }
  const planAbs = path.resolve(opts.root, opts.plan);
  try {
    const text = fs.readFileSync(planAbs, "utf8");
    if (opts.cmd === "guard") {
      const changed = changedChapters(fs.readFileSync(path.resolve(opts.root, opts.before), "utf8"), text, { shared: opts.shared });
      out(changed.length ? `CHAPTERS_CHANGED: ${changed.join("; ")}` : "CHAPTERS_OK");
      return changed.length ? 1 : 0;
    }
    const step = Number(opts.step);
    const dirAbs = path.join(opts.root, fragmentDir(opts.plan, step));
    const fragments = {};
    for (const kind of FRAGMENT_KINDS) {
      const file = path.join(dirAbs, kind.file);
      if (fs.existsSync(file)) fragments[kind.key] = fs.readFileSync(file, "utf8");
    }
    if (escalations && typeof fragments.escalations === "string" && fragments.escalations.trim()) {
      const checked = escalations(fragments.escalations, text, step, rel => isRepoFile(opts.root, rel));
      if (checked.problem) throw new Error(`escalations.md cannot be folded: ${checked.problem}`);
      fragments.escalations = checked.body;
    }
    let rerouted = [];
    if (typeof fragments.residuals === "string") {
      const done = new Set([...stampedSteps(text), ...(opts.stamp ? [step] : [])]);
      ({ body: fragments.residuals, rerouted } = rerouteResiduals(fragments.residuals, done));
    }
    const result = foldFragments(text, { step, fragments, date: opts.date ?? today(), stamp: opts.stamp });
    if (result.text !== text) fs.writeFileSync(planAbs, result.text);
    for (const kind of FRAGMENT_KINDS) fs.rmSync(path.join(dirAbs, kind.file), { force: true });
    for (let d = dirAbs; d.startsWith(path.join(opts.root, FRAGMENTS_DIR)) && fs.existsSync(d); d = path.dirname(d)) {
      if (fs.readdirSync(d).length) break;
      fs.rmdirSync(d);
    }
    const what = [result.folded.length ? `folded ${result.folded.join(", ")}` : "no fragments", result.stamped ? "stamped" : "heading unchanged"];
    if (rerouted.length) what.push(`rerouted ${rerouted.length} residual${rerouted.length > 1 ? "s" : ""} aimed at steps already done`);
    out(`FOLDED step ${step}: ${what.join("; ")}`);
    return 0;
  } catch (e) {
    err(`fragments: ${e.message}`);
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
if (process.argv[1] && import.meta.url === pathToFileURL(invokedPath()).href && process.argv[2] !== "fold") {
  process.exitCode = main(process.argv.slice(2));
} else if (process.argv[1] && import.meta.url === pathToFileURL(invokedPath()).href) {
  import("./integrate.mjs").then(
    ({ checkedEscalations }) => {
      if (typeof checkedEscalations !== "function") {
        console.error("fragments: integrate.mjs exports no checkedEscalations; refusing to fold unchecked");
        process.exitCode = 2;
        return;
      }
      process.exitCode = main(process.argv.slice(2), { escalations: checkedEscalations });
    },
    e => {
      console.error(`fragments: cannot load the escalation check from integrate.mjs: ${e.message}`);
      process.exitCode = 2;
    },
  );
}
