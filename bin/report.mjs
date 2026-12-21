#!/usr/bin/env node
/**
 * The run's one report: a pull-request body, or a blocked report with one closed question — zero dependencies,
 * node built-ins only.
 *
 *   node jig/bin/report.mjs --plan <rel> [--grade <file.json>] [--grade-result <conclusion>] [--records <dir>]
 *     [--review <file.json>] [--live <verdict>] [--live-url <url>] [--evidence-url <url>] [--run-url <url>]
 *     [--base <branch>] [--wave W] [--workers <mode>] [--max-parallel <n>] [--blocked] [--stopped <what>] [--write]
 *     [--jobs <file>] [--trusted-ref <ref>] [--out <file>] [--root <dir>] [--format=json|md|verdict]
 *
 * Inputs: the plan as the integration branch holds it, its title, issue, goal and attended tasks read at `--trusted-ref` (a read failure exits 2); `--grade`, integrate's `{ verdict, lines }` (untrusted: it
 * comes from the job that ran the merged code, so every string is rendered as code and `--grade-result`, that
 * job's conclusion, must be `success` for the grade to count); `--records`, the step workers' `dod/step-<N>.json`
 * in the layouts integrate.mjs reads (their `termination.reviews` fill the steps table); `--review`, the final
 * review's `{ verdict, blockers, evidence }`; `--live`, the live-gate verdict line.
 *
 * The report is blocked while the plan's `## Escalations` chapter holds an open entry (decide.mjs closes one), or
 * when `--stopped` names why the run stopped: then, when no entry is open, a Step 0 entry is composed, and
 * `--write` appends it to the plan so a `/decide 0 <option>` answer has something to close. `--blocked` refuses to
 * render anything else. A blocked report starts with a `<!-- jig:blocked plan=… -->` marker the decision relay
 * reads, then the first open entry's question, at most four options, the default and the consequence; everything
 * else sits below the `---`. An entry's `see:` path is linked on the integration branch (a code span without a
 * `--run-url`, or when the checkout does not hold the file); a round note with a `manifest.json` beside it in the checkout gets the design wording and reply.
 * A pull-request body starts with the four template lines, then the DoD table (every
 * line, its status and its evidence link), the verdicts, the steps and their reviews, the decisions (counted by who
 * took them: a worker, an agent or a human, with the agents' listed apart), the attended checklist, the harness
 * metrics row (metrics.mjs over `--records`, else `.anvil-runs`; the jobs come from `--jobs`, or from `gh run view`
 * when `--run-url` is the GitHub Actions run this process runs in and `--blocked` is not given) and that report as JSON in a collapsed block, clipped at 8 KB and to the body limit.
 * With `--out`, the metrics report is also written to `metrics.json` beside the body, for either kind.
 *
 *   json     `{ kind: pr|blocked, title, issue, branch, dod: { verdict, green }, liveLines, open, question, written, body }`
 *
 * `dod.green` is the static DoD only: the grade ran (`--grade-result success`) and said DOD_GREEN, and every line it
 * is due to grade is GREEN. `live:` lines are proven later, by the live-gate run on the pull request. Plan prose
 * (title, goal, questions, options, decision and A-task titles) is rendered inert: no HTML, links or mentions.
 *   md       the body
 *   verdict  REPORT_PR or REPORT_BLOCKED
 *
 * The pull request's title is jig.config.json `report.prTitlePrefix` and the plan's title.
 *
 * Exit codes: 0 rendered, 2 usage or read error (including --blocked with nothing to ask).
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULTS, configValue, loadConfig } from "./config-check.mjs";
import { openEscalations, parseEscalations } from "./decide.mjs";
import { ICON, STATUSES, cell, collectLines } from "./dod-run.mjs";
import { slugOf } from "./dod-stop-gate.mjs";
import { FRAGMENT_KINDS, appendToChapter, isRepoFile } from "./fragments.mjs";
import { integrationBranch } from "./graph.mjs";
import { findRecord, seePathProblem } from "./integrate.mjs";
import { computeMetrics, fetchRunJobs, markdownTable } from "./metrics.mjs";
import { parsePlan } from "./plan-lint.mjs";
import { VERDICTS } from "./review-artifact.mjs";

export const MAX_OPTIONS = 4;
export const BODY_LIMIT = 65536;
export const METRICS_JSON_LIMIT = 8192;
export const CLIPPED = "… clipped";
const FORMATS = ["json", "md", "verdict"];
const ESCALATIONS = FRAGMENT_KINDS.find(k => k.key === "escalations");
const GRADE_VERDICTS = new Set(["DOD_GREEN", "DOD_RED", "DOD_UNPROVEN", "NOT_GRADED"]);
const SAFE = /^[A-Za-z0-9._/-]+$/;
const URL_SAFE = /^https:\/\/[^\s()<>[\]"'`]+$/;

const oneLine = s => String(s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const link = (label, url) => (url && URL_SAFE.test(url) ? `[${label}](${url})` : "—");
/** Plan prose as inert markdown: no HTML or entities, no markdown links or images, no @-mentions (a bare URL still shows as one). */
export const plain = s => oneLine(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[\\[\]]/g, "\\$&").replace(/@(?=[A-Za-z0-9])/g, "@\u200b");
export const prose = (s, n) => plain(clip(oneLine(s).replace(/`/g, ""), n));

function chapterBody(lines, chapters, match) {
  const at = chapters.findIndex(match);
  if (at === -1) return [];
  return lines.slice(chapters[at].line, at + 1 < chapters.length ? chapters[at + 1].line - 1 : lines.length);
}

/** What the report reads from the plan's prose: title, issue, the goal's first sentence, A-tasks, decisions. */
export function planFacts(text) {
  const { lines, chapters, aTasks, steps } = parsePlan(text);
  const h1 = lines.find(l => /^# \S/.test(l)) ?? "";
  const rawTitle = oneLine(h1.replace(/^# /, "").replace(/^Implementation Plan:\s*/i, "")) || "the plan";
  const title = plain(rawTitle);
  const issue = /\*\*Issue\*\*:\s*#(\d+)/.exec(text)?.[1] ?? null;
  const goalLines = chapterBody(lines, chapters, c => c.title === "## Goal");
  const first = goalLines.findIndex(l => l.trim() !== "");
  const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
  const end = goalLines.findIndex((l, i) => i > first && (l.trim() === "" || LIST_ITEM.test(l)));
  const paragraph = first === -1 ? [] : goalLines.slice(first, end === -1 ? undefined : end);
  const goalText = oneLine(paragraph.join(" ").replace(LIST_ITEM, "")).replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*?|__/g, "").replace(/[:;,]\s*$/, "");
  const goal = plain(clip(/^(.+?[.!?])(?:\s|$)/.exec(goalText)?.[1] ?? goalText, 300));
  const attended = aTasks
    .filter(a => a.chapter === "attended")
    .map(a => ({ id: a.id, title: plain(lines[a.line - 1].replace(/^### A\d+\s*—?\s*/, "")) }));
  const decisions = [];
  const body = chapterBody(lines, chapters, c => c.key === "decisions");
  for (let i = 0; i < body.length; i++) {
    const m = /^### Decision \(Step (\d+)\) — (.*)$/.exec(body[i]);
    if (!m) continue;
    let impact = null;
    for (let j = i + 1; j < body.length && !/^#{1,3} /.test(body[j]); j++) {
      const f = /^- \*\*Plan impact\*\*:\s*([A-Za-z]+)/.exec(body[j]);
      if (f) impact = f[1].toLowerCase();
    }
    decisions.push({ step: Number(m[1]), title: plain(m[2]), impact, actor: /^Human:/.test(m[2]) ? "human" : /^Agent \(/.test(m[2]) ? "agent" : "worker" });
  }
  const followUps = [];
  const residuals = chapterBody(lines, chapters, c => c.key === "residuals");
  for (let i = 0; i < residuals.length; i++) {
    const m = /^- \*\*\(→ (?:follow-up|no step)[^)#]*\)\*\*\s*(.*)$/.exec(residuals[i]);
    if (!m) continue;
    const parts = [m[1]];
    for (let j = i + 1; j < residuals.length && /^\s+\S/.test(residuals[j]); j++) parts.push(residuals[j]);
    followUps.push(prose(parts.join(" "), 400));
  }
  return { title, rawTitle, issue, goal, attended, decisions, followUps, steps: steps.map(s => ({ n: s.n, title: s.title, done: s.done, stamp: /✅ DONE \((\d{4}-\d{2}-\d{2})\)/.exec(lines[s.line - 1])?.[1] ?? null })) };
}

export function withTrustedFacts(facts, trustedText) {
  if (typeof trustedText !== "string") return facts;
  const { title, rawTitle, issue, goal, attended } = planFacts(trustedText);
  return { ...facts, title, rawTitle, issue, goal, attended };
}

export function trustedPlanText(root, ref, plan) {
  if (typeof ref !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/+@-]{0,255}$/.test(ref) || ref.includes("..")) return { text: null, problem: `--trusted-ref ${JSON.stringify(String(ref)).slice(0, 80)} is not a plain ref` };
  const r = spawnSync("git", ["--no-replace-objects", "show", `${ref}:${plan}`], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  return r.status === 0 ? { text: r.stdout, problem: null } : { text: null, problem: `${plan} cannot be read at ${ref}: ${((r.stderr || "").trim() || r.error?.message || `git exited ${r.status}`).slice(0, 200)}` };
}

/**
 * The grade as far as it can be trusted: a known verdict with its lines, counted only when its job's conclusion
 * is `success` (a red verdict counts either way).
 * @param {unknown} grade
 * @param {string | null} [gradeResult]
 */
export function readGrade(grade, gradeResult = null) {
  const shaped = grade && typeof grade === "object" && GRADE_VERDICTS.has(grade.verdict) && Array.isArray(grade.lines);
  const lines = new Map();
  if (shaped) {
    for (const l of grade.lines) {
      if (l && Number.isInteger(l.line) && STATUSES.includes(l.status)) lines.set(l.line, { status: l.status, got: typeof l.got === "string" ? l.got : null });
    }
  }
  const verdict = shaped ? grade.verdict : "NOT_GRADED";
  const ran = gradeResult === "success";
  return { verdict: ran || verdict === "DOD_RED" ? verdict : "NOT_GRADED", ran, result: gradeResult, lines };
}

/**
 * The static DoD is green when the grade ran and said DOD_GREEN, no line is RED or INVALID, and every line it is
 * due to grade (each `regression:` line, and each `value:`/`spec:` line of a step stamped ✅ DONE) is GREEN.
 */
export function staticDod(grade, rows) {
  const due = (rows ?? []).filter(r => r.due);
  const green = grade.verdict === "DOD_GREEN" && grade.ran && due.length > 0 && due.every(r => r.status === "GREEN") && !(rows ?? []).some(r => r.status === "RED" || r.status === "INVALID");
  const verdict = grade.verdict === "DOD_GREEN" && !green ? "DOD_UNPROVEN" : grade.verdict;
  return { verdict, green };
}

/** One row per DoD line: the grade's status where it graded the line, otherwise what the line's kind implies. */
export function dodRows(text, { root, grade, evidenceUrl = null, live = null, liveUrl = null }) {
  const { items, steps } = collectLines(text, { root });
  const done = new Set(steps.filter(s => s.done).map(s => s.n));
  return items.map(item => {
    const graded = grade.ran || grade.verdict === "DOD_RED" ? grade.lines.get(item.line) : undefined;
    let status;
    let note;
    let evidence = null;
    if (item.invalid) [status, note] = ["INVALID", item.invalid];
    else if (graded) [status, note, evidence] = [graded.status, graded.got, link("grade", evidenceUrl)];
    else if (item.kind === "human") [status, note] = ["ATTENDED", item.task ?? null];
    else if (item.kind === "presence") [status, note] = ["INFO", "never counts toward done"];
    else if (item.kind === "live") [status, note, evidence] = ["PENDING", live ? `live-gate: ${oneLine(live)}` : "proven only by the live-gate", link("live-gate", liveUrl)];
    else [status, note] = ["PENDING", done.has(item.step) ? "not graded in this run" : "its step is not done yet"];
    const due = !item.invalid && (item.kind === "regression" || ((item.kind === "value" || item.kind === "spec") && done.has(item.step)));
    return { id: item.id, line: item.line, step: item.step ?? null, kind: item.kind ?? "?", status, check: item.command ?? item.path ?? null, note: note ?? null, evidence: evidence ?? "—", due };
  });
}

function dodTable(rows) {
  const out = ["| # | Step | Kind | Status | Check | Got | Evidence |", "| --- | --- | --- | --- | --- | --- | --- |"];
  for (const r of rows) out.push(`| ${r.id} | ${r.step ?? ""} | ${r.kind} | ${ICON[r.status]} ${r.status} | ${cell(r.check)} | ${cell(r.note === null ? null : clip(oneLine(r.note), 160))} | ${r.evidence} |`);
  const counts = STATUSES.filter(s => rows.some(r => r.status === s)).map(s => `${rows.filter(r => r.status === s).length} ${s}`);
  out.push("", counts.join(" · ") || "no lines");
  return out;
}

function hasRunData(dir) {
  try {
    return fs.readdirSync(dir).some(n => n === "jobs.json" || /^anvil-step-\d+$/.test(n));
  } catch {
    return false;
  }
}

export function runDirs(records) {
  let entries;
  try {
    entries = fs.readdirSync(records, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter(e => e.isDirectory() && /^\d+$/.test(e.name) && hasRunData(path.join(records, e.name))).map(e => e.name).sort((a, b) => (BigInt(b) > BigInt(a) ? 1 : BigInt(b) < BigInt(a) ? -1 : 0));
}

function stepRecords({ root, records, plan, steps }) {
  const out = [];
  if (!records) return out;
  const roots = [...runDirs(records).map(d => path.join(records, d)), records];
  for (const step of steps) {
    const found = roots.map(r => findRecord({ root, records: r, slug: slugOf(plan), step })).find(f => f !== null);
    if (!found?.file) continue;
    try {
      out.push({ step, file: found.file, record: JSON.parse(fs.readFileSync(found.file, "utf8")) });
    } catch {
      continue;
    }
  }
  return out;
}

/** `{ step: [{ agent, verdict, blockers }] }` from the workers' records, where this run has them. */
export function stepReviews({ root, records, plan, steps }) {
  const out = {};
  for (const { step, record } of stepRecords({ root, records, plan, steps })) {
    const reviews = Array.isArray(record?.termination?.reviews) ? record.termination.reviews : [];
    out[step] = reviews
      .filter(r => r && /^[a-z][a-z:-]{0,40}$/.test(r.agent ?? "") && /^[A-Z_]{1,30}$/.test(r.verdict ?? ""))
      .map(r => ({ agent: r.agent, verdict: r.verdict, blockers: Number.isInteger(r.blockers) ? r.blockers : 0 }));
  }
  return out;
}

/** `[{ step, agent, text }]`: the should-fix findings of every verdict on the tree each done step's gate passed on. */
export function openFindings({ root, records, plan, steps }) {
  const out = [];
  const seen = new Set();
  for (const { step, file, record } of stepRecords({ root, records, plan, steps })) {
    const t = record?.termination;
    if (t?.decision !== "done") continue;
    const dir = path.join(path.dirname(path.dirname(file)), "reviews");
    const read = name => {
      const f = path.join(dir, name);
      try {
        return fs.lstatSync(f).isFile() ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
      } catch {
        return null;
      }
    };
    let names;
    try {
      names = fs.lstatSync(dir).isDirectory() ? fs.readdirSync(dir).filter(n => n.startsWith(`step-${step}-`) && n.endsWith(".json")) : [];
    } catch {
      continue;
    }
    const gated = (Array.isArray(t.reviews) ? t.reviews : []).filter(r => r && !/stale/.test(r.state ?? ""));
    const trees = new Set(gated.map(g => (typeof g.tree === "string" ? g.tree : typeof g.file === "string" ? read(path.basename(g.file))?.tree : null)).filter(x => typeof x === "string" && x));
    for (const v of names.sort().map(read)) {
      if (!v || v.step !== step || !trees.has(v.tree) || !VERDICTS.includes(v.verdict) || !/^[a-z][a-z:-]{0,40}$/.test(v.agent ?? "") || !Array.isArray(v.should_fix)) continue;
      for (const raw of v.should_fix) {
        if (typeof raw !== "string" || !raw.trim()) continue;
        const text = prose(raw.replace(/(^|\s)\/home\/runner\/work\/[^/\s]+\/[^/\s]+\//g, "$1"), 300);
        if (seen.has(`${step}|${text}`)) continue;
        seen.add(`${step}|${text}`);
        out.push({ step, agent: v.agent, text });
      }
    }
  }
  return out;
}

/** `[{ step, status, reason, models, added }]` from each step's `anvil-step-<N>-cross` artifact, where one was uploaded. */
export function crossReviews({ records, plan, steps }) {
  const out = [];
  if (!records) return out;
  const roots = [...runDirs(records).map(d => path.join(records, d)), records];
  const objects = list => (Array.isArray(list) ? list.filter(x => x && typeof x === "object") : []);
  for (const step of steps) {
    for (const r of roots) {
      const file = path.join(r, `anvil-step-${step}-cross`, slugOf(plan), "cross", `step-${step}.json`);
      let c;
      try {
        c = fs.lstatSync(file).isFile() ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
      } catch {
        continue;
      }
      if (!c || typeof c !== "object" || typeof c.status !== "string") continue;
      const models = objects(c.models).filter(m => typeof m.model === "string").map(m => ({ ...m, new_findings: objects(m.new_findings), disputed: objects(m.disputed) }));
      out.push({ step, status: c.status, reason: typeof c.reason === "string" ? c.reason : null, models, added: c.added && typeof c.added === "object" ? c.added : null });
      break;
    }
  }
  return out;
}

function crossSection(cross) {
  const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const ran = cross.filter(c => c.status === "ran");
  const sum = k => ran.reduce((n, c) => n + (Number.isInteger(c.added?.[k]) ? c.added[k] : 0), 0);
  const out = [
    `### Cross-model review — advisory (${count(sum("new_findings"), "new finding")}, ${count(sum("new_blockers"), "new blocker")}, ${sum("disputed")} disputed)`,
    "",
    "Models from outside the family that built and reviewed each step read its diff and the reviewers' findings, and listed only what those missed. Nothing here gated a step: a finding that holds becomes a fix, a test or an issue.",
    "",
    "| Step | Model | Verdict | New | Disputed |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const c of cross) {
    if (c.status !== "ran") {
      out.push(`| ${c.step} | — | ${cell(`${c.status}${c.reason ? `: ${clip(oneLine(c.reason), 120)}` : ""}`)} | — | — |`);
      continue;
    }
    for (const m of c.models) {
      if (m.error) out.push(`| ${c.step} | ${cell(m.model)} | ${cell(`error: ${clip(oneLine(m.error), 120)}`)} | — | — |`);
      else out.push(`| ${c.step} | ${cell(m.model)} | ${cell(String(m.verdict))} | ${m.new_findings.filter(f => f.in_diff !== false).length} | ${m.disputed.length} |`);
    }
  }
  const lines = ran.flatMap(c => c.models.flatMap(m => [
    ...m.new_findings.map(f => `- Step ${c.step} · ${plain(m.model)} · ${plain(String(f.severity ?? "finding"))}${f.file ? ` · ${prose(String(f.file), 200)}${Number.isInteger(f.line) ? `:${f.line}` : ""}` : ""}${f.in_diff === false ? " · names no file the model was shown, not counted" : ""}: ${prose(String(f.summary ?? ""), 300)}`),
    ...m.disputed.map(d => `- Step ${c.step} · ${plain(m.model)} · disputes: ${prose(String(d.finding ?? ""), 200)} — ${prose(String(d.reason ?? ""), 200)}`),
  ]));
  if (lines.length) out.push("", ...lines.slice(0, 20), ...(lines.length > 20 ? [`- …and ${lines.length - 20} more in the steps' \`anvil-step-<N>-cross\` artifacts.`] : []));
  return out;
}

function reviewLine(review) {
  if (!review || typeof review !== "object" || !["GO", "NOGO"].includes(review.verdict)) return "not run in this mode";
  const blockers = Array.isArray(review.blockers) ? review.blockers.filter(b => typeof b === "string").slice(0, 10) : [];
  return [review.verdict === "GO" ? "✅ GO" : "❌ NOGO", ...blockers.map(b => `\n  - ${cell(clip(oneLine(b), 200))}`)].join("");
}

/** The Step 0 entry for a run that stopped without recording why. */
export function stoppedEntry(stopped, { wave, runUrl }) {
  const where = wave ? `wave ${wave}` : "the run";
  const again = wave ? `dispatch wave ${wave} again` : "dispatch the run again";
  const log = runUrl && URL_SAFE.test(runUrl) ? ` (${runUrl})` : "";
  return `- **(Step 0)** The graph stopped in ${where} before it recorded why: ${clip(oneLine(stopped), 300)}. · options: A — read the run log${log}, fix what stopped it, then ${again}; B — ${again} as it is · default: A · consequence: nothing runs until ${where} is dispatched again · kind: infra · status: open`;
}

function marker({ plan, branch, base, workers, maxParallel }) {
  const fields = { plan, branch, base, workers, max_parallel: maxParallel };
  for (const [k, v] of Object.entries(fields)) if (v !== null && !SAFE.test(String(v))) throw new Error(`${k} "${v}" is not a plain path or name`);
  return `<!-- jig:blocked ${Object.entries(fields).filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}`).join(" ")} -->`;
}

/** The options a blocked report shows: at most MAX_OPTIONS, the default always among them. */
export function shownOptions(entry) {
  const opts = entry.options.slice(0, MAX_OPTIONS);
  const fallback = entry.options.find(o => o.letter === entry.default);
  if (fallback && !opts.includes(fallback)) opts[MAX_OPTIONS - 1] = fallback;
  return opts;
}

/** `{ line, design }` for an entry's `see:` path: the design wording when it is a round note beside its manifest.json. */
export function seeLink(see, { root, runUrl, branch }) {
  const rel = oneLine(see);
  if (!rel) return null;
  if (!SAFE.test(rel) || seePathProblem(rel)) return { line: `See: \`${clip(rel.replace(/`/g, ""), 200)}\``, design: false };
  if (!isRepoFile(root, rel)) return { line: `See: \`${rel}\``, design: false };
  const design = path.posix.basename(rel) === "README.md" && isRepoFile(root, path.posix.join(path.posix.dirname(rel), "manifest.json"));
  const repo = /^(https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+)\/actions\/runs\/\d+(?:[/?#]|$)/.exec(runUrl ?? "")?.[1];
  const url = repo && SAFE.test(String(branch)) ? `${repo}/blob/${branch}/${rel}` : null;
  const target = url && URL_SAFE.test(url) ? `[${design ? "the design note" : `\`${rel}\``}](${url})` : `\`${rel}\``;
  return { line: design ? `See the options side by side: ${target}` : `See: ${target}`, design };
}

export function renderBlocked(ctx) {
  const { entry, open, facts, rows, opts } = ctx;
  const options = shownOptions(entry);
  const fallback = options.some(o => o.letter === entry.default) ? entry.default : options[0]?.letter ?? null;
  const see = typeof entry.see === "string" ? seeLink(entry.see, opts) : null;
  const reply = fallback && see?.design
    ? [`Reply \`/decide ${entry.step} ${fallback}\` to take ${fallback === entry.default ? "the recommendation" : "the first option"}, or use another letter. Add a note on the next lines if you want changes. The next wave starts once no question is open.`]
    : fallback
    ? [`Reply \`/decide ${entry.step} ${fallback}\` to take ${fallback === entry.default ? "the default" : "the first option"}, or another letter; a note after the letter is recorded with it.`, "Do what the option says before you reply: the reply records the answer and dispatches the run again."]
    : [`This entry offers no options in the \`options: A — …; B — …\` shape, so \`/decide\` cannot answer it yet: correct it in the plan's Escalations chapter on \`${opts.branch}\`, then reply.`];
  const out = [
    marker(opts),
    `**Decision needed — ${entry.step ? `Step ${entry.step}` : "the run"}:** ${plain(entry.question)}`,
    "",
    ...options.map(o => `- **${o.letter}** — ${plain(o.text)}${o.letter === entry.default ? " _(default)_" : ""}`),
    "",
    ...(see ? [see.line, ""] : []),
    `**Until you answer:** ${plain(entry.consequence ?? "the run stays stopped")}.`.replace(/\.\.$/, "."),
    "",
    ...reply,
    "",
    "---",
    "",
  ];
  const rest = open.filter(e => e !== entry);
  if (rest.length) {
    out.push(`**${rest.length} more open escalation${rest.length > 1 ? "s" : ""}**, asked one at a time after this one:`, "");
    for (const e of rest) out.push(`- Step ${e.step}: ${plain(clip(e.question, 240))}`);
    out.push("");
  }
  if (entry.options.length > options.length) out.push(`The plan lists ${entry.options.length} options for this escalation; ${options.length} of them are shown, the default among them.`, "");
  out.push(`Plan \`${opts.plan}\` on \`${opts.branch}\`${facts.issue ? ` · #${facts.issue}` : ""}${opts.runUrl ? ` · ${link("run", opts.runUrl)}` : ""}`);
  if (rows && ctx.graded) out.push("", "<details><summary>Definition of Done</summary>", "", ...dodTable(rows), "", "</details>");
  return out.join("\n");
}

export function renderPr(ctx) {
  const { facts, rows, grade, dod, reviews, opts } = ctx;
  const findings = ctx.findings ?? [];
  const followUps = facts.followUps ?? [];
  const notable = facts.decisions.filter(d => d.impact === "notable" && d.actor === "worker");
  const loose = [followUps.length && `${followUps.length} open follow-up${followUps.length > 1 ? "s" : ""}`, findings.length && `${findings.length} unfixed review finding${findings.length > 1 ? "s" : ""}`].filter(Boolean).join(" and ");
  const triage = loose ? `what to do with the ${loose} below (file an issue or drop each)` : "";
  const onGreen = rows.some(r => r.kind === "live") ? "merge once its checks, the live gate among them, are green" : "merge on green";
  const decide = !dod.green
    ? `nothing to merge yet: the Definition of Done is ${dod.verdict}${grade.result && grade.result !== "success" ? ` (grade job: ${plain(grade.result)})` : ""}; the table below shows which lines.`
    : notable.length
      ? `whether the ${notable.length} autonomous decision${notable.length > 1 ? "s" : ""} marked notable below stand${triage ? `, and ${triage}` : ""}; otherwise ${onGreen}.`
      : triage
        ? `${triage}; otherwise ${onGreen}.`
        : `nothing, ${onGreen}.`;
  const out = [
    `What changes: ${facts.goal || `the work planned in "${facts.title}".`}`,
    `Why now: the plan "${facts.title}"${facts.issue ? ` (#${facts.issue})` : ""} finished its last wave.`,
    `Risk and undo: built unattended; each step passed its own DoD gate and a reviewer before it was merged here. Nothing reaches ${opts.base ?? "the base"} until this merges; to undo, close it.`,
    `You decide: ${decide}`,
    "",
    "---",
    "",
    `### Definition of Done — ${dod.verdict}`,
    "",
    ...dodTable(rows),
    "",
    "### Verdicts",
    "",
    `- **Static DoD** (value, spec and regression lines on the integrated tree): ${dod.green ? "✅" : "❌"} ${dod.verdict} ${link("grade", opts.evidenceUrl)}`,
    `- **Live gate**: ${opts.live ? plain(opts.live) : "not dispatched"} ${link("live-gate", opts.liveUrl)}`,
    `- **Final review**: ${reviewLine(ctx.review)}`,
    "- **dod-checks**: posts its own table as the comment that starts with `<!-- jig:dod -->`; the live-gate's starts with `<!-- jig:live -->`.",
    "",
    "### Steps",
    "",
    "| Step | Title | Status | Reviews |",
    "| --- | --- | --- | --- |",
  ];
  for (const s of facts.steps) {
    const r = reviews[s.n];
    const said = r ? (r.length ? r.map(v => `${v.agent} ${v.verdict}${v.blockers ? ` (${v.blockers} blocker${v.blockers > 1 ? "s" : ""})` : ""}`).join(", ") : "none recorded") : "—";
    out.push(`| ${s.n} | ${cell(s.title)} | ${s.done ? `✅ DONE${s.stamp ? ` (${s.stamp})` : ""}` : "⏳ open"} | ${said} |`);
  }
  const by = actor => facts.decisions.filter(d => d.actor === actor);
  out.push("", `### Decisions (${by("worker").length} autonomous, ${by("agent").length} by an agent, ${by("human").length} by a human)`, "");
  if (!facts.decisions.length) out.push("None.");
  for (const d of facts.decisions) out.push(`- Step ${d.step} — ${d.title}${d.impact ? ` · plan impact: **${d.impact}**` : ""}`);
  if (by("agent").length) {
    out.push("", "Answered by an agent:", "");
    for (const d of by("agent")) out.push(`- Step ${d.step} — ${d.title}`);
  }
  out.push("", "The entries are in the plan's Autonomous Decisions chapter.");
  if (findings.length) {
    out.push("", `### Unfixed review findings (${findings.length})`, "", "Should-fix findings the reviewers still raised on the tree each step merged, NITs on a passing verdict included. The gate lets a step finish on these, and nothing tracks them unless someone files them. One may repeat a decision or follow-up.", "");
    for (const f of findings.slice(0, 20)) out.push(`- Step ${f.step} · ${f.agent}: ${f.text}`);
    if (findings.length > 20) out.push(`- …and ${findings.length - 20} more in the steps' review records.`);
  }
  if (ctx.cross?.length) out.push("", ...crossSection(ctx.cross));
  if (followUps.length) {
    out.push("", `### Open follow-ups (${followUps.length})`, "", "Residuals the run left without a step. They live only in the plan's Residuals chapter until someone files them.", "");
    for (const f of followUps.slice(0, 20)) out.push(`- ${f}`);
    if (followUps.length > 20) out.push(`- …and ${followUps.length - 20} more in the plan's Residuals chapter.`);
  }
  out.push("", `### Attended follow-up (${facts.attended.length})`, "");
  if (!facts.attended.length) out.push("None.");
  for (const a of facts.attended) out.push(`- [ ] ${a.id} — ${a.title}`);
  const decided = ctx.escalations.filter(e => !e.open && e.status);
  if (decided.length) {
    out.push("", `### Escalations answered (${decided.length})`, "");
    for (const e of decided) out.push(`- Step ${e.step}: ${plain(clip(e.question, 200))} — ${plain(e.status)}`);
  }
  const trailer = `Plan \`${opts.plan}\` on \`${opts.branch}\`${opts.runUrl ? ` · ${link("run", opts.runUrl)}` : ""}${facts.issue ? ` · Refs #${facts.issue}` : ""}`;
  if (ctx.metrics) out.push("", ...metricsSection(ctx.metrics));
  const block = metricsDetails(ctx.metrics, BODY_LIMIT - `${out.join("\n")}\n\n\n\n${trailer}\n`.length);
  if (block.length) out.push("", ...block);
  out.push("", trailer);
  return out.join("\n");
}

export function metricsDetails(metrics, budget) {
  if (!metrics?.report) return [];
  const json = JSON.stringify(metrics.report, null, 2);
  const fence = "`".repeat(Math.max(3, ...[...json.matchAll(/`+/g)].map(m => m[0].length + 1)));
  const wrap = text => ["<details><summary>metrics.json</summary>", "", `${fence}json`, text, fence, "", "</details>"];
  const room = Math.min(METRICS_JSON_LIMIT, budget - wrap("").join("\n").length);
  if (json.length <= room) return wrap(json);
  const keep = room - CLIPPED.length - 1;
  if (keep < 0) return [];
  const cut = json.lastIndexOf("\n", keep);
  return wrap(cut > 0 ? `${json.slice(0, cut)}\n${CLIPPED}` : CLIPPED);
}

/**
 * The harness metrics for the run this report covers: `{ report }` from metrics.mjs, or `{ error }`.
 * @param {string} planText
 * @param {{ root: string, plan: string, records?: string | null, jobsFile?: string | null, runUrl?: string | null, wave?: number | null }} opts
 * @param {{ fetchJobs?: ((runUrl: string) => { jobs?: unknown, error?: string }) | null }} [deps]
 */
export function reportMetrics(planText, { root, plan, records = null, jobsFile = null, runUrl = null, wave = null }, { fetchJobs = null } = {}) {
  const waves = records ? runDirs(records).length : 0;
  const label = waves > 1 ? `${waves} runs` : wave ? `wave ${wave}` : "this run";
  const current = /\/runs\/(\d+)/.exec(runUrl ?? "")?.[1];
  const haveCurrent = Boolean(records && current && fs.existsSync(path.join(records, current, "jobs.json")));
  const run = { dir: records ?? path.join(root, ".anvil-runs"), label, jobFiles: [], jobData: [] };
  const notes = [];
  if (jobsFile) run.jobFiles.push(path.resolve(root, jobsFile));
  else if (fetchJobs && runUrl && !haveCurrent) {
    const got = fetchJobs(runUrl);
    if (got?.jobs !== undefined) run.jobData.push(got.jobs);
    else notes.push(`the run's jobs could not be read (${oneLine(got?.error ?? "no answer")})`);
  }
  try {
    const report = computeMetrics({ plan, planText, runs: [run] });
    report.runs[0].notes.push(...notes);
    return { report };
  } catch (e) {
    return { error: e.message };
  }
}

function metricsSection(metrics) {
  if (!metrics.report) return ["### Harness metrics", "", `Not computed: ${plain(clip(oneLine(metrics.error), 200))}.`];
  const run = metrics.report.runs[0];
  const out = ["### Harness metrics", "", ...markdownTable([run]), ""];
  const said = ["Minutes are summed over every worker, so parallel jobs add up."];
  const retried = run.retried?.runs ?? 0;
  if (/^\d+ runs$/.test(run.run)) {
    if (retried) said.push(`They cover every wave this run passed along (${run.run}, ${retried} of them ${retried === 1 ? "a wave dispatched again" : "waves dispatched again"} after a worker's runner died), each Actions run counted once.`);
    else said.push(`They cover every wave this run passed along (${run.run}), each wave's Actions run counted once.`);
  } else if (run.run.startsWith("wave ")) said.push(`They cover this Actions run only (${run.run}${retried ? ", dispatched again after a worker's runner died" : ""}): earlier waves, and any earlier run of this wave, ran as Actions runs of their own.`);
  if ((run.orchestration_source !== "jobs" && run.minutes.orchestration !== null) || run.feature_lower_bound || (run.cost_usd !== null && !run.cost_complete)) said.push("`≥` marks a lower bound; the notes say why.");
  out.push(said.join(" "));
  for (const note of run.notes.slice(0, 5)) out.push(`- ${plain(clip(oneLine(note), 200))}`);
  return out;
}

/** jig.config.json `report.prTitlePrefix` under `root`; the default when the config cannot be read or names none. */
export function titlePrefix(root) {
  try {
    const prefix = configValue(loadConfig(root), "report.prTitlePrefix");
    if (typeof prefix === "string" && prefix.trim() && !/[\r\n]/.test(prefix)) return prefix.trim();
  } catch {
    // An unreadable config titles the PR with the default prefix; config-check reports the config.
  }
  return DEFAULTS["report.prTitlePrefix"];
}

/** Renders the report for plan text; returns `{ kind, title, issue, branch, dod, open, question, written, body, text }`. */
export function buildReport(text, opts) {
  const { root, plan } = opts;
  const branch = opts.branch ?? integrationBranch(plan);
  let planText = text;
  let written = false;
  if (opts.stopped && !openEscalations(planText).length) {
    planText = appendToChapter(planText, ESCALATIONS, `${stoppedEntry(opts.stopped, opts)}\n`);
    written = true;
  }
  const escalations = parseEscalations(planText);
  const open = escalations.filter(e => e.open);
  const facts = withTrustedFacts(planFacts(planText), opts.trustedText);
  const grade = readGrade(opts.grade ?? null, opts.gradeResult ?? null);
  const rows = collectLines(planText, { root }).hasDod ? dodRows(planText, { root, grade, evidenceUrl: opts.evidenceUrl, live: opts.live, liveUrl: opts.liveUrl }) : null;
  if (opts.blocked && !open.length) throw new Error("--blocked, but the plan holds no open escalation and --stopped names no reason");
  const kind = open.length ? "blocked" : "pr";
  const dod = staticDod(grade, rows);
  const ctxOpts = { ...opts, branch };
  const body = kind === "blocked"
    ? renderBlocked({ entry: open[0], open, facts, rows, graded: !!opts.grade, opts: ctxOpts })
    : renderPr({ facts, rows: rows ?? [], grade, dod, reviews: stepReviews({ root, records: opts.records, plan, steps: facts.steps.map(s => s.n) }), findings: openFindings({ root, records: opts.records, plan, steps: facts.steps.map(s => s.n) }), cross: crossReviews({ records: opts.records, plan, steps: facts.steps.map(s => s.n) }), review: opts.review ?? null, escalations, metrics: opts.metrics ?? null, opts: ctxOpts });
  return {
    kind,
    title: clip(`${opts.titlePrefix ?? titlePrefix(root)} ${facts.rawTitle}`, 120),
    issue: facts.issue ? Number(facts.issue) : null,
    branch,
    dod,
    liveLines: (rows ?? []).filter(r => r.kind === "live").length,
    open: open.length,
    question: open[0] ? { step: open[0].step, question: plain(open[0].question), options: shownOptions(open[0]).map(o => ({ letter: o.letter, text: plain(o.text) })), default: open[0].default, consequence: plain(open[0].consequence ?? ""), kind: open[0].kind ?? null } : null,
    written,
    body,
    text: planText,
  };
}

function parseArgs(argv) {
  const opts = { format: "json", root: process.cwd(), blocked: false, write: false };
  const keys = { "--plan": "plan", "--grade": "gradeFile", "--grade-result": "gradeResult", "--records": "records", "--review": "reviewFile", "--live": "live", "--live-url": "liveUrl", "--evidence-url": "evidenceUrl", "--run-url": "runUrl", "--base": "base", "--workers": "workers", "--max-parallel": "maxParallel", "--stopped": "stopped", "--out": "out", "--root": "root", "--branch": "branch", "--jobs": "jobsFile", "--trusted-ref": "trustedRef" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--blocked" || a === "--write") {
      opts[a.slice(2)] = true;
      continue;
    }
    if (a.startsWith("--format=")) {
      opts.format = a.slice("--format=".length);
      if (!FORMATS.includes(opts.format)) throw new Error(`unknown format: ${opts.format} (expected ${FORMATS.join("|")})`);
      continue;
    }
    if (a === "--wave") {
      const value = argv[++i] ?? "";
      if (!/^[1-9]\d*$/.test(value)) throw new Error(`--wave must be a positive integer, not "${value}"`);
      opts.wave = Number(value);
      continue;
    }
    if (!Object.hasOwn(keys, a)) throw new Error(`unknown argument ${a}`);
    if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
    opts[keys[a]] = argv[++i];
  }
  if (!opts.plan) throw new Error("--plan is required");
  if (opts.write && !opts.stopped) throw new Error("--write only applies with --stopped");
  for (const k of ["records"]) if (opts[k]) opts[k] = path.resolve(opts.root, opts[k]);
  opts.root = path.resolve(opts.root);
  for (const k of ["workers", "maxParallel", "base"]) opts[k] = opts[k] === undefined || opts[k] === "" ? null : opts[k];
  return opts;
}

/**
 * Whether `runUrl` names the GitHub Actions run this process is part of, the only run whose jobs the report reads.
 * @param {string | null | undefined} runUrl
 * @param {Record<string, string | undefined>} env
 */
export function ownRun(runUrl, env) {
  if (env.GITHUB_ACTIONS !== "true" || !/^\d+$/.test(env.GITHUB_RUN_ID ?? "") || !env.GITHUB_REPOSITORY) return false;
  const server = (env.GITHUB_SERVER_URL || "https://github.com").replace(/\/+$/, "");
  return runUrl === `${server}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * @param {string[]} argv
 * @param {{ out?: (s: string) => void, err?: (s: string) => void, env?: Record<string, string | undefined>, fetchJobs?: (runUrl: string) => { jobs?: unknown, error?: string } }} [deps]
 */
export function main(argv, { out = console.log, err = console.error, env = process.env, fetchJobs = fetchRunJobs } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`report: ${e.message}`);
    return 2;
  }
  try {
    const planAbs = path.resolve(opts.root, opts.plan);
    const text = fs.readFileSync(planAbs, "utf8");
    let trustedText = null;
    if (opts.trustedRef !== undefined) {
      const trusted = trustedPlanText(opts.root, opts.trustedRef, path.relative(path.resolve(opts.root), planAbs).split(path.sep).join("/"));
      if (trusted.problem) {
        err(`report: the plan's title, issue, goal and attended tasks must come from the trusted ref, and ${trusted.problem}`);
        return 2;
      }
      trustedText = trusted.text;
    }
    const metrics = reportMetrics(text, opts, { fetchJobs: !opts.blocked && ownRun(opts.runUrl, env) ? fetchJobs : null });
    const report = buildReport(text, {
      ...opts,
      trustedText,
      grade: opts.gradeFile ? readJson(path.resolve(opts.root, opts.gradeFile)) : null,
      review: opts.reviewFile ? readJson(path.resolve(opts.root, opts.reviewFile)) : null,
      metrics,
    });
    if (report.written && opts.write) fs.writeFileSync(planAbs, report.text);
    if (opts.out) {
      const bodyFile = path.resolve(opts.root, opts.out);
      fs.writeFileSync(bodyFile, `${report.body}\n`);
      fs.writeFileSync(path.join(path.dirname(bodyFile), "metrics.json"), `${JSON.stringify(metrics.report ?? { error: metrics.error }, null, 2)}\n`);
    }
    const { text: _text, ...shown } = report;
    if (opts.format === "verdict") out(report.kind === "pr" ? "REPORT_PR" : "REPORT_BLOCKED");
    else if (opts.format === "md") out(report.body);
    else out(JSON.stringify({ ...shown, written: report.written && opts.write }, null, 2));
    return 0;
  } catch (e) {
    err(`report: ${e.message}`);
    if (opts.format === "verdict") out("REPORT_ERROR");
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
