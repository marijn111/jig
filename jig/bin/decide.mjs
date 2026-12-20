#!/usr/bin/env node
/**
 * Records a human's answer to an open escalation — zero dependencies, node built-ins only.
 *
 *   node jig/bin/decide.mjs --plan <rel> (--step N --option X [--text <note>] | --comment <file>) [--by <login>]
 *     [--date YYYY-MM-DD] [--root <dir>] [--format=json|verdict]
 *
 * An escalation is one entry of the plan's `## Escalations` chapter, in the shape integrate.mjs writes:
 *   - **(Step N)** <question> · options: A — …; B — … · default: A · consequence: … [· kind: <kind>] [· see: <repo path>] · status: open
 * (Step 0 is a wave-level entry that names no step; an entry with no `status:` counts as open.) --comment reads the first `/decide <step> <option> [note]`
 * line of an issue comment, and the unquoted lines after it as more of the note, instead of --step/--option/--text.
 *
 * The first open entry for the step gains `status: decided <X> by <login> (<date>)`, and the plan's `## Autonomous Decisions …`
 * chapter gains a `### Decision (Step N) — Human: <note or option>` entry, with any note on one `- **Note**:` line (its lines
 * joined by " / "). Refuses an option the entry does not offer (an entry with no options offers none), and a step with no
 * open entry. Prints `{ verdict, step, option, wave, remaining, next, confirmation }`: `wave` is the wave to dispatch again
 * (the first with an unstamped step), `remaining` the open entries left, `next` the first of them, `confirmation` one
 * line that names the answer and quotes the recorded note in a code span, where no mention, link or reference renders.
 *
 * Exit codes: 0 DECIDED, 1 DECIDE_REFUSED, 2 usage or read error.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { FRAGMENT_KINDS, appendToChapter } from "./fragments.mjs";
import { computeGraph } from "./graph.mjs";
import { parsePlan } from "./plan-lint.mjs";

const FORMATS = ["json", "verdict"];
const DECISIONS = FRAGMENT_KINDS.find(k => k.key === "decisions");
const ENTRY = /^- \*\*\(Step (\d+)\)\*\*\s?(.*)$/;
const COMMAND = /^[ \t]*\/decide[ \t]+(\d+)[ \t]+([A-Za-z])(?:[ \t]+(.*?))?[ \t]*\r?$/m;
const FIELDS = ["status", "see", "kind", "see", "consequence", "default", "options"];
export const ESCALATION_KINDS = ["infra", "conflict", "dod-red", "question"];

const NOTE_LIMIT = 2000;
const LINE_BREAK = /\r\n|[\n\r\u0085\u2028\u2029]/;
const ANOTHER_COMMAND = /^[ \t]*\/decide(?:[ \t]|$)/;

const oneLine = s => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
const inert = s => s.replace(/`{3,}/g, run => "'".repeat(run.length));
const clip = (s, limit) => [...s].slice(0, limit).join("");

function noteParts(note) {
  const joined = inert(String(note ?? "").split(LINE_BREAK).map(oneLine).filter(Boolean).join(" / "));
  const clipped = [...joined].length > NOTE_LIMIT;
  return { text: clipped ? clip(joined, NOTE_LIMIT).trimEnd() : joined, clipped };
}

export function noteLine(note) {
  const { text, clipped } = noteParts(note);
  return clipped ? `${text} (clipped)` : text;
}

export function confirmation({ step, option, note }) {
  const head = `Recorded ${String(option).toUpperCase()} for ${Number(step) === 0 ? "the run" : `Step ${step}`}`;
  const { text, clipped } = noteParts(note);
  if (!text) return `${head}.`;
  return `${head}, with your note: \`\`\` ${text} \`\`\`${clipped ? ` (clipped at ${NOTE_LIMIT.toLocaleString("en-US")} characters)` : ""}.`;
}

/**
 * `{ question, options: [{ letter, text }], default, consequence, kind?, see, status, open }` for the text after
 * `**(Step N)**`. `kind` is present only when it is one of ESCALATION_KINDS; any other value stays in `consequence`.
 * `see` is peeled again after `kind`, so a `see:` written before `kind:` is still read.
 */
export function parseEntryText(rest) {
  const fields = {};
  let s = rest;
  for (const key of FIELDS) {
    if (fields[key] != null) continue;
    const marker = ` · ${key}: `;
    let i = s.lastIndexOf(marker);
    if (key === "see" && i !== -1 && / · (?:kind|consequence|default|options): /.test(s.slice(i))) i = -1;
    if (key === "kind" && i !== -1 && (/ · (?:consequence|default|options): /.test(s.slice(i)) || !ESCALATION_KINDS.includes(s.slice(i + marker.length).trim()))) i = -1;
    fields[key] = i === -1 ? null : s.slice(i + marker.length).trim();
    if (i !== -1) s = s.slice(0, i);
  }
  const options = (fields.options ?? "").split(/;\s+(?=[A-Z] — )/).map(o => /^([A-Z]) — (.+)$/.exec(o.trim())).filter(Boolean).map(m => ({ letter: m[1], text: m[2].trim() }));
  const fallback = /^([A-Z])\b/.exec(fields.default ?? "")?.[1] ?? null;
  return { question: s.trim(), options, default: fallback, consequence: fields.consequence, ...(fields.kind === null ? {} : { kind: fields.kind }), see: fields.see, status: fields.status, open: fields.status === null || /^open\b/.test(fields.status) };
}

/**
 * The `## Escalations` entries in document order, outside code fences; an indented line continues the entry above.
 * Each carries `step`, the parsed fields and `start`/`end`, its 0-based first and last line.
 */
export function parseEscalations(text) {
  const { lines, chapters } = parsePlan(text);
  const at = chapters.findIndex(c => c.key === "escalations");
  if (at === -1) return [];
  const end = at + 1 < chapters.length ? chapters[at + 1].line - 1 : lines.length;
  const entries = [];
  let current = null;
  let fence = null;
  for (let i = chapters[at].line; i < end; i++) {
    const line = lines[i];
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && line.trim() === marker[1]) fence = null;
      current = null;
      continue;
    }
    if (fence) continue;
    const m = ENTRY.exec(line);
    if (m) {
      current = { step: Number(m[1]), raw: m[2], start: i, end: i };
      entries.push(current);
    } else if (current && /^\s+\S/.test(line)) {
      current.raw += ` ${line.trim()}`;
      current.end = i;
    } else current = null;
  }
  return entries.map(({ raw, ...e }) => ({ ...e, ...parseEntryText(oneLine(raw)) }));
}

export const openEscalations = text => parseEscalations(text).filter(e => e.open);

/**
 * The wave to dispatch again after a decision: the first wave with a step not stamped ✅ DONE, else the last
 * wave. `waveMatrix` refuses any later wave while an earlier one is open, and an earlier, fully stamped wave
 * only re-runs empty, so this is the one wave worth dispatching whichever step the escalation names.
 */
export function resumeWave(text, { root }) {
  const graph = computeGraph(text, { root });
  if (!graph.waves.length) return null;
  const done = new Set(graph.done);
  const open = graph.waves.findIndex(w => w.some(n => !done.has(n)));
  return (open === -1 ? graph.waves.length - 1 : open) + 1;
}

/** `{ step, option, text }` from the first `/decide <step> <option> [note]` line of a comment and the unquoted lines after it, or null. */
export function parseCommand(body) {
  const comment = String(body ?? "");
  const m = COMMAND.exec(comment);
  if (!m) return null;
  const after = comment.slice(m.index + m[0].length).split(LINE_BREAK).slice(1);
  const stop = after.findIndex(l => ANOTHER_COMMAND.test(l));
  const more = (stop === -1 ? after : after.slice(0, stop)).filter(l => !/^\s*>/.test(l));
  return { step: Number(m[1]), option: m[2].toUpperCase(), text: [m[3] ?? "", ...more].join("\n").trim() };
}

const login = by => String(by ?? "").replace(/[^A-Za-z0-9[\]_-]/g, "").slice(0, 60) || "a human";

/**
 * `{ text, entry, decision }`: the plan with the decision recorded; a refusal throws an error with `refused: true`.
 * @param {string} text
 * @param {{ step: number, option: string, note?: string, by?: string | null, date: string }} answer
 */
export function decide(text, { step, option, note = "", by = null, date }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`--date must be YYYY-MM-DD, not "${date}"`);
  const entry = openEscalations(text).find(e => e.step === step);
  if (!entry) throw Object.assign(new Error(`no open escalation for Step ${step}`), { refused: true });
  const letter = String(option).toUpperCase();
  const chosen = entry.options.find(o => o.letter === letter);
  if (!chosen) {
    const offered = entry.options.length ? `offers ${entry.options.map(o => o.letter).join(", ")}, not ${letter}` : "offers no options in the `options: A — …; B — …` shape; correct the entry in the plan, then answer it";
    throw Object.assign(new Error(`Step ${step}'s escalation ${offered}`), { refused: true });
  }
  const who = login(by);
  const lines = text.split("\n");
  const rest = oneLine(lines.slice(entry.start, entry.end + 1).join(" ").replace(/^- \*\*\(Step \d+\)\*\*\s?/, ""));
  const at = rest.lastIndexOf(" · status: ");
  const closed = `${at === -1 ? rest : rest.slice(0, at)} · status: decided ${letter} by ${who} (${date})`;
  lines.splice(entry.start, entry.end - entry.start + 1, `- **(Step ${step})** ${closed}`);
  const said = clip(inert(oneLine(note)), 200) || clip(oneLine(chosen.text), 200);
  const recorded = noteLine(note);
  const decision = [
    `### Decision (Step ${step}) — Human: ${said}`,
    `- **Escalation**: ${oneLine(entry.question)}`,
    `- **Chosen**: ${letter} — ${oneLine(chosen.text)}${entry.default === letter ? " (the default)" : ""}`,
    ...(recorded ? [`- **Note**: ${recorded}`] : []),
    `- **Decided by**: ${who} on ${date}, through \`/decide\``,
  ].join("\n");
  const out = appendToChapter(lines.join("\n"), DECISIONS, `${decision}\n`);
  if (parseEscalations(out).filter(e => e.open).length !== openEscalations(text).length - 1) throw new Error(`Step ${step}'s escalation did not close`);
  return { text: out, entry, decision };
}

function parseArgs(argv) {
  const opts = { format: "json", root: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--format=")) {
      opts.format = a.slice("--format=".length);
      if (!FORMATS.includes(opts.format)) throw new Error(`unknown format: ${opts.format} (expected ${FORMATS.join("|")})`);
      continue;
    }
    if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
    const value = argv[++i];
    if (a === "--plan") opts.plan = value;
    else if (a === "--step") {
      if (!/^\d+$/.test(value)) throw new Error(`--step must be a step number, not "${value}"`);
      opts.step = Number(value);
    } else if (a === "--option") {
      if (!/^[A-Za-z]$/.test(value)) throw new Error(`--option must be one letter, not "${value}"`);
      opts.option = value.toUpperCase();
    } else if (a === "--text") opts.text = value;
    else if (a === "--comment") opts.comment = value;
    else if (a === "--by") opts.by = value;
    else if (a === "--date") opts.date = value;
    else if (a === "--root") opts.root = path.resolve(value);
    else throw new Error(`unknown argument ${a}`);
  }
  if (!opts.plan) throw new Error("--plan is required");
  if (!opts.comment && (opts.step === undefined || !opts.option)) throw new Error("give --step and --option, or --comment");
  return opts;
}

export function main(argv, { out = console.log, err = console.error, today = () => new Date().toISOString().slice(0, 10) } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`decide: ${e.message}`);
    return 2;
  }
  const refuse = reason => {
    out(opts.format === "verdict" ? "DECIDE_REFUSED" : JSON.stringify({ verdict: "DECIDE_REFUSED", reason }, null, 2));
    err(`decide: ${reason}`);
    return 1;
  };
  try {
    let { step, option, text: note = "" } = opts;
    if (opts.comment) {
      const command = parseCommand(fs.readFileSync(path.resolve(opts.root, opts.comment), "utf8"));
      if (!command) return refuse("the comment carries no `/decide <step> <option> [note]` line");
      ({ step, option, text: note } = command);
    }
    const planAbs = path.resolve(opts.root, opts.plan);
    const before = fs.readFileSync(planAbs, "utf8");
    let result;
    try {
      result = decide(before, { step, option, note, by: opts.by, date: opts.date ?? today() });
    } catch (e) {
      if (e.refused) return refuse(e.message);
      throw e;
    }
    const left = openEscalations(result.text);
    const report = { verdict: "DECIDED", step, option: option.toUpperCase(), wave: resumeWave(result.text, { root: opts.root }), remaining: left.length, next: left[0] ? { step: left[0].step, question: left[0].question } : null, confirmation: confirmation({ step, option, note }) };
    fs.writeFileSync(planAbs, result.text);
    out(opts.format === "verdict" ? report.verdict : JSON.stringify(report, null, 2));
    return 0;
  } catch (e) {
    err(`decide: ${e.message}`);
    if (opts.format === "verdict") out("DECIDE_ERROR");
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
