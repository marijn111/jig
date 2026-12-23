#!/usr/bin/env node
/**
 * Records a human's answer to an open escalation, or an agent's, and a human's overrule of an agent's — zero
 * dependencies, node built-ins only.
 *
 *   node jig/bin/decide.mjs --plan <rel> (--step N --option X [--text <note>] | --comment <file>) [--by <login>]
 *     [--log <dir>] [--date YYYY-MM-DD] [--root <dir>] [--format=json|verdict]
 *
 * An escalation is one entry of the plan's `## Escalations` chapter, in the shape integrate.mjs writes:
 *   - **(Step N)** <question> · options: A — …; B — … · default: A · consequence: … [· kind: <kind>] [· see: <repo path>] · status: open
 * (Step 0 is a wave-level entry that names no step; an entry with no `status:` counts as open.) --comment reads the first `/decide <step> <option> [note]`
 * line of an issue comment, and the unquoted lines after it as more of the note, instead of --step/--option/--text.
 *
 * The first open entry for the step gains `status: decided <X> by <login> (<date>)`, and the plan's `## Autonomous Decisions …`
 * chapter gains a `### Decision (Step N) — Human: <note or option>` entry, with any note on one `- **Note**:` line (its lines
 * joined by " / "). Refuses an option the entry does not offer (an entry with no options offers none), and a step with no
 * open entry. Prints `{ verdict, step, option, wave, remaining, next, confirmation, overruled }`: `wave` is the wave to dispatch again
 * (the first with an unstamped step), `remaining` the open entries left, `next` the first of them, `confirmation` one
 * line that names the answer and quotes the recorded note in a code span, where no mention, link or reference renders.
 *
 * Each entry has a selector, `sel`: `<first 8 hex of sha1(question)>-<n>`, `n` its 1-based ordinal among the step's
 * entries with that question. A note whose first word is `card:<sel>` answers that entry of the step, and a card named
 * in the rest of the note is refused; a note that does not open with one is refused when the comment names a card
 * anywhere, look-alike characters folded. With no open
 * entry on the step, a human's answer overrules the step's one agent-closed entry (`status: decided <X> by
 * agent:<role> (<date>)`): the entry is reopened and closed again, the decision gains an `- **Overrules**:` line, the
 * report gains `overruled: true` and `overrules`, and with --log the card's record `<dir>/<cardId>.json` is marked
 * `overruled` and reported as `record` (null when it is missing). An agent's answer has no flags: agent-record.mjs
 * calls decide() in process with `actor: "agent"`, a `role` and the `card` it answers.
 *
 * Exit codes: 0 DECIDED, 1 DECIDE_REFUSED, 2 usage or read error.
 */

import { createHash, randomBytes } from "node:crypto";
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
const ROLE = /^[a-z][a-z-]*$/;
const AGENT_STATUS = /^decided ([A-Z]) by agent:([a-z][a-z-]*) \(\d{4}-\d{2}-\d{2}\)$/;
const SELECTOR = /^[`'"*([<]*card(?![0-9a-z])\s*[:\uff1a]?[`'"*)\]>,.;:-]*\s*/i;
const CARD_MENTION = /\bcard\s*[:\uff1a]/i;
const SEL_SHAPED = /(?:(?<![0-9a-z])|(?<=card))[0-9a-f]{8}-\p{Nd}+(?![0-9a-z])/iu;
const LOOKALIKE_SEL = /(?<![\p{L}\p{N}])(?=[\p{L}\p{N}]{0,7}[^\x00-\x7f])(?=[\p{L}\p{N}]{0,7}[0-9a-fA-F])(?:[0-9a-fA-F]|[^\x00-\x7f]){8}-\p{Nd}+(?![\p{L}\p{N}])/u;
const DASHES = /[\p{Pd}\u02d7\u2043\u2212\u2796\u30fc\ufe63\uff0d]/gu;
const NEAR_SELECTOR = 2;
const REASONING_LIMIT = 1000;
const OBJECTION_LIMIT = 500;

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

/** The link of a `see:` field anywhere in an entry's text; `parseEntryText` reads one only after `kind:` or `consequence:`. */
export function strayLink(text) {
  const m = /·\s*see\s*:\s*([^·]*)/i.exec(String(text ?? ""));
  return m ? m[1].trim() : null;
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
  const seen = new Map();
  return entries.map(({ raw, ...e }) => {
    const parsed = parseEntryText(oneLine(raw));
    const hash = createHash("sha1").update(parsed.question).digest("hex").slice(0, 8);
    const n = (seen.get(`${e.step} ${hash}`) ?? 0) + 1;
    seen.set(`${e.step} ${hash}`, n);
    return { ...e, ...parsed, sel: `${hash}-${n}` };
  });
}

/** `<plan slug>-s<step>-<sel>`, the slug taken from the plan's file name as fragmentDir takes it. */
export function cardId(plan, entry) {
  return `${path.basename(String(plan)).replace(/\.md$/i, "")}-s${entry.step}-${entry.sel}`;
}

/** The role of an agent-closed status (`decided <X> by agent:<role> (<date>)`), else null. */
export function agentActor(status) {
  return AGENT_STATUS.exec(String(status ?? ""))?.[2] ?? null;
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
const refusal = message => Object.assign(new Error(message), { refused: true });
const modelText = (s, limit) => clip(inert(oneLine(s)), limit).trimEnd();
const selectors = entries => entries.map(e => `card:${e.sel}`).join(", ");
const shownCard = sel => (/^[0-9a-z-]{1,40}$/i.test(sel) ? `card:${sel}` : "the card: selector given");
/** Text as the selector checks read it: full-width forms folded by NFKC, invisible (default-ignorable) characters dropped, dashes made `-`. */
const folded = s => String(s ?? "").normalize("NFKC").replace(/[\p{Cf}\p{DI}]/gu, "").replace(DASHES, "-");
/** The fewest edits that turn `pattern` into some run of `text` (Sellers' approximate substring match). */
function editsToRun(pattern, text) {
  let row = Array.from({ length: pattern.length + 1 }, (_, j) => j);
  let best = row[pattern.length];
  for (const c of text) {
    const next = [0];
    for (let j = 1; j <= pattern.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (pattern[j - 1] === c ? 0 : 1));
    row = next;
    best = Math.min(best, row[pattern.length]);
  }
  return best;
}
/**
 * True when `s` names a card: `card:`, a selector-shaped token, or a run within NEAR_SELECTOR edits of one of `entries`'
 * selectors once every character but ASCII letters and digits is dropped, so a look-alike, missing or extra character
 * in a selector still names it.
 */
const namesCard = (s, entries) => {
  const f = folded(s);
  if (CARD_MENTION.test(f) || SEL_SHAPED.test(f) || LOOKALIKE_SEL.test(f)) return true;
  const bare = f.toLowerCase().replace(/[^0-9a-z]/g, "");
  return entries.some(e => editsToRun(e.sel.replace("-", ""), bare) <= NEAR_SELECTOR);
};
const chapterTitles = text => parsePlan(text).chapters.filter(c => c.key !== "decisions").map(c => c.title).join("\n");

function chosenOption(entry, step, letter) {
  const chosen = entry.options.find(o => o.letter === letter);
  if (chosen) return chosen;
  const offered = entry.options.length ? `offers ${entry.options.map(o => o.letter).join(", ")}, not ${letter}` : "offers no options in the `options: A — …; B — …` shape; correct the entry in the plan, then answer it";
  throw refusal(`Step ${step}'s escalation ${offered}`);
}

/** The plan's lines with the entry's status replaced by `status`. */
function withStatus(lines, entry, status) {
  const rest = oneLine(lines.slice(entry.start, entry.end + 1).join(" ").replace(/^- \*\*\(Step \d+\)\*\*\s?/, ""));
  const at = rest.lastIndexOf(" · status: ");
  const out = [...lines];
  out.splice(entry.start, entry.end - entry.start + 1, `- **(Step ${entry.step})** ${at === -1 ? rest : rest.slice(0, at)} · status: ${status}`);
  return out;
}

/**
 * The entry a human's answer acts on, and the note without its `card:<sel>` selector. A card named in the rest of the
 * note is refused; without a leading selector, so is a card named anywhere in the note or in `comment`, in folded
 * look-alike characters too. A named card is never passed over.
 */
function humanTarget(text, step, note, comment) {
  const entries = parseEscalations(text).filter(e => e.step === step);
  const listed = entries.length ? `; its selectors are ${selectors(entries)}` : "";
  const body = String(note ?? "").trimStart();
  const selector = SELECTOR.exec(body);
  if (selector) {
    const after = body.slice(selector[0].length);
    const word = after.split(/\s/, 1)[0];
    const sel = word.replace(/[`'"*)\]>,.;:]+$/, "").toLowerCase();
    if (!sel) throw refusal(`the note's card: selector names no card${listed}`);
    const entry = entries.find(e => e.sel === sel);
    if (!entry) throw refusal(`Step ${step} has no escalation ${shownCard(sel)}${listed}`);
    const rest = after.slice(word.length);
    if (namesCard(rest, entries)) throw refusal(`the note names another card after its card: selector; name one card${listed}`);
    return { entry, note: rest.replace(/^[ \t]+/, "") };
  }
  if (SELECTOR.test(folded(body))) throw refusal(`the note's card: selector is not written in plain letters, digits and -; retype it${listed}`);
  if (CARD_MENTION.test(folded(body))) throw refusal(`the note names a card: selector that is not its first word; start the note with the selector${listed}`);
  if (namesCard(body, entries)) throw refusal(`the note holds a card's selector without card: at its start; start the note with card:<selector>${listed}`);
  if (comment != null && namesCard(comment, entries)) throw refusal(`the comment names a card outside its note; start the note with card:<selector>${listed}`);
  const open = entries.find(e => e.open);
  if (open) return { entry: open, note };
  const agentClosed = entries.filter(e => agentActor(e.status));
  if (agentClosed.length > 1) throw refusal(`Step ${step} has ${agentClosed.length} agent answers and no open escalation; name the one to overrule with ${selectors(agentClosed)}`);
  if (!agentClosed.length) throw refusal(`no open escalation for Step ${step}`);
  return { entry: agentClosed[0], note };
}

/** `{ record, recordText }`: `<log>/<cardId>.json` marked overruled, or nulls when it is missing. Never follows a symlink. */
function overruleRecord(log, plan, entry, overruled) {
  const file = path.join(log, `${cardId(plan, entry)}.json`);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (e) {
    if (e.code === "ENOENT") return { record: null, recordText: null };
    throw e;
  }
  if (!stat.isFile()) throw new Error(`${file} is not a regular file`);
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${file} cannot be read as JSON: ${e.message}`);
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error(`${file} holds no decision record`);
  return { record: file, recordText: `${JSON.stringify({ ...record, status: "overruled", overruled }, null, 2)}\n` };
}

/** Replaces `file` through a temporary sibling, so a reader never sees half a record. */
export function writeRecord(file, body) {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  let fd = fs.openSync(tmp, "wx");
  try {
    fs.writeFileSync(fd, body);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== null) fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** The log directory, absolute, refused when it resolves outside the root (through a symlink, say). */
function logDir(root, log) {
  const abs = path.resolve(root, log);
  let real;
  try {
    real = fs.realpathSync(abs);
  } catch (e) {
    if (e.code === "ENOENT") return abs;
    throw e;
  }
  const inside = path.relative(fs.realpathSync(root), real);
  if (inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) throw new Error(`--log ${log} resolves outside the root`);
  return path.join(path.resolve(root), inside);
}

function decideAgent(text, { step, letter, card, role, reasoning, reviews, date }) {
  if (typeof role !== "string" || !ROLE.test(role)) throw refusal(`an agent answer needs a role matching ${ROLE.source}, not ${JSON.stringify(String(role ?? "")).slice(0, 80)}`);
  if (typeof card !== "string" || !card) throw refusal("an agent answer needs the card it answers");
  const entries = parseEscalations(text).filter(e => e.step === step);
  const entry = entries.find(e => e.sel === card);
  if (!entry) throw refusal(`Step ${step} has no escalation ${shownCard(card)}`);
  if (!entry.open) throw refusal(`Step ${step}'s escalation card:${entry.sel} is already closed (${oneLine(entry.status)})`);
  const chosen = chosenOption(entry, step, letter);
  if (typeof reasoning !== "string") throw refusal("an agent answer needs its reasoning, as text");
  const why = modelText(reasoning, REASONING_LIMIT);
  if (!why) throw refusal("an agent answer needs its reasoning");
  if (!Array.isArray(reviews)) throw refusal("an agent answer needs its reviews, as a list");
  const reviewLines = reviews.map(r => {
    if (!r || typeof r.role !== "string" || !ROLE.test(r.role) || !["pass", "object"].includes(r.verdict) || (r.objection != null && typeof r.objection !== "string")) throw refusal(`a review needs a role matching ${ROLE.source} and a verdict of pass or object, and any objection as text`);
    const objection = r.verdict === "object" ? modelText(r.objection, OBJECTION_LIMIT) : "";
    return `- **Review**: ${r.role}: ${r.verdict}${objection ? ` — ${objection}` : ""}`;
  });
  const lines = withStatus(text.split("\n"), entry, `decided ${letter} by agent:${role} (${date})`);
  const decision = [
    `### Decision (Step ${step}) — Agent (${role}): ${clip(oneLine(chosen.text), 200)}`,
    `- **Escalation**: ${oneLine(entry.question)}`,
    `- **Chosen**: ${letter} — ${oneLine(chosen.text)}${entry.default === letter ? " (the default)" : ""}`,
    `- **Reasoning**: ${why}`,
    ...reviewLines,
    `- **Decided by**: the ${role} agent on ${date}, through the factory`,
  ].join("\n");
  const out = appendToChapter(lines.join("\n"), DECISIONS, `${decision}\n`);
  const closed = parseEscalations(out).find(e => e.step === step && e.sel === card);
  if (openEscalations(out).length !== openEscalations(text).length - 1 || !closed || closed.open || agentActor(closed.status) !== role || chapterTitles(out) !== chapterTitles(text)) throw new Error(`Step ${step}'s escalation card:${card} did not close`);
  return { text: out, entry, decision, note: "", overrules: null, record: null, recordText: null };
}

/**
 * `{ text, entry, decision, note, overrules, record, recordText }`: the plan with the decision recorded; a refusal
 * throws an error with `refused: true`. `note` is the recorded note, without its selector; `overrules` is `{ role,
 * letter, sel, question }` when a human's answer overruled an agent's, else null. With `log`, an overrule's `record`
 * is the path of the card's decision record and `recordText` its overruled body, for the caller to write after the
 * plan (main() does, with writeRecord); both are null when the record is missing. decide() itself writes nothing.
 * `comment` is the whole comment the note came from, so a card it names outside the note is refused.
 * @param {string} text
 * @param {{ step: number, option: string, note?: string, comment?: string, by?: string | null, date: string, actor?: "human" | "agent",
 *   card?: string, role?: string, reasoning?: string, reviews?: { role: string, verdict: string, objection?: string }[],
 *   log?: string, plan?: string }} answer
 */
export function decide(text, { step, option, card, note = "", comment, by = null, date, actor = "human", role, reasoning, reviews = [], log, plan }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`--date must be YYYY-MM-DD, not "${date}"`);
  const letter = String(option).toUpperCase();
  if (!/^[A-Z]$/.test(letter)) throw refusal("the answer must be one letter");
  if (actor === "agent") return decideAgent(text, { step, letter, card, role, reasoning, reviews, date });
  if (actor !== "human") throw new Error(`actor must be human or agent, not ${JSON.stringify(String(actor)).slice(0, 40)}`);
  if (card != null) throw new Error("a human answer names its card with a card:<sel> note, not with card");
  if (log != null && !plan) throw new Error("--log needs the plan, which names the card's record");
  const target = humanTarget(text, step, note, comment);
  const { entry } = target;
  note = target.note;
  const agentRole = entry.open ? null : agentActor(entry.status);
  if (!entry.open && !agentRole) throw refusal(`Step ${step}'s escalation card:${entry.sel} is already closed (${oneLine(entry.status)}) by a human`);
  const chosen = chosenOption(entry, step, letter);
  const agentLetter = agentRole ? AGENT_STATUS.exec(entry.status)[1] : null;
  if (agentRole && agentLetter === letter) throw refusal(`Step ${step}'s agent answer is already ${letter}; nothing to overrule`);
  const who = login(by);
  const status = `decided ${letter} by ${who} (${date})`;
  const lines = withStatus(text.split("\n"), entry, status);
  const said = clip(inert(oneLine(note)), 200) || clip(oneLine(chosen.text), 200);
  const recorded = noteLine(note);
  const decision = [
    `### Decision (Step ${step}) — Human: ${said}`,
    `- **Escalation**: ${oneLine(entry.question)}`,
    `- **Chosen**: ${letter} — ${oneLine(chosen.text)}${entry.default === letter ? " (the default)" : ""}`,
    ...(agentRole ? [`- **Overrules**: the ${agentRole} agent's ${agentLetter}`] : []),
    ...(recorded ? [`- **Note**: ${recorded}`] : []),
    `- **Decided by**: ${who} on ${date}, through \`/decide\``,
  ].join("\n");
  const out = appendToChapter(lines.join("\n"), DECISIONS, `${decision}\n`);
  const closed = parseEscalations(out).find(e => e.step === step && e.sel === entry.sel);
  if (openEscalations(out).length !== openEscalations(text).length - (agentRole ? 0 : 1) || !closed || closed.status !== status || chapterTitles(out) !== chapterTitles(text)) throw new Error(`Step ${step}'s escalation did not close`);
  const overrules = agentRole ? { role: agentRole, letter: agentLetter, sel: entry.sel, question: clip(oneLine(entry.question), 200) } : null;
  const { record, recordText } = overrules && log != null ? overruleRecord(log, plan, entry, { letter, by: who, at: date }) : { record: null, recordText: null };
  return { text: out, entry, decision, note, overrules, record, recordText };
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
    else if (a === "--log") opts.log = value;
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
    let comment;
    if (opts.comment) {
      comment = fs.readFileSync(path.resolve(opts.root, opts.comment), "utf8");
      const command = parseCommand(comment);
      if (!command) return refuse("the comment carries no `/decide <step> <option> [note]` line");
      ({ step, option, text: note } = command);
    }
    const planAbs = path.resolve(opts.root, opts.plan);
    const before = fs.readFileSync(planAbs, "utf8");
    let result;
    try {
      result = decide(before, { step, option, note, comment, by: opts.by, date: opts.date ?? today(), log: opts.log == null ? undefined : logDir(opts.root, opts.log), plan: opts.plan });
    } catch (e) {
      if (e.refused) return refuse(e.message);
      throw e;
    }
    const left = openEscalations(result.text);
    const overrule = result.overrules ? { overrules: result.overrules, ...(opts.log == null ? {} : { record: result.record && path.relative(opts.root, result.record) }) } : {};
    const report = { verdict: "DECIDED", step, option: option.toUpperCase(), wave: resumeWave(result.text, { root: opts.root }), remaining: left.length, next: left[0] ? { step: left[0].step, question: left[0].question } : null, confirmation: confirmation({ step, option, note: result.note }), overruled: Boolean(result.overrules), ...overrule };
    fs.writeFileSync(planAbs, result.text);
    if (result.record) {
      try {
        writeRecord(result.record, result.recordText);
      } catch (e) {
        fs.writeFileSync(planAbs, before);
        throw e;
      }
    }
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
