#!/usr/bin/env node
/**
 * Reads a plan's open escalations as cards and classifies each one for the factory — zero dependencies, node built-ins
 * only.
 *
 *   node jig/bin/card.mjs --plan <rel> [--root <dir>] [--config <file>] [--log <dir>] [--format=json]
 *
 * A card is one open `## Escalations` entry: `{ id, sel, step, kind, question, options, recommended, consequence, see,
 * paths, pickable }`. Its paths are its step's **Files** plus every path-shaped token of its question, options and
 * consequence. `classify` decides, in this order: a never-delegated rule that matches a path (regex, case-insensitive)
 * or the question, an option or the consequence (keyword regex, case-insensitive) gives that rule's class; a card with
 * `see:` is `linked`; a referred card is `referred`; a step with two agent answers is `capped`; an `infra` card the
 * project delegates, or a `question` card whose every path matches a delegated question area (case-sensitive), is
 * delegable under its kind when it has a pickable letter and `manual` when it has none; anything else is
 * `unclassified`. Only a delegable card goes to the agents.
 *
 * A pickable letter is one the factory can carry out by recording it and dispatching the run at once: for an `infra`
 * card an option that starts `re-dispatch` or `dispatch` and names a wave or the run, for a `question` card one whose
 * first word is a change the next worker makes on its own branch; in both, an option `handsOrWait` reads as a person's,
 * a wait or work outside that branch never is. jig's own "did not finish" and DoD-grade entries have none, and a card
 * whose text holds a character outside plain ASCII that the rules may not read is never delegable.
 *
 * The CLI reads the rules from the factory section of the config (`--config`, default the config file; it, --plan and
 * --log are relative to --root), and counts a card referred when `<log>/<id>.json` exists, `--log` defaulting to the
 * config's `factory.log`. It prints `{ cards: [{ ...card, class, delegable, reason, ui, agent_answers }] }`.
 *
 * Exit codes: 0 printed, 2 usage, read or config error.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CONFIG_PATH, FACTORY_REQUIRED, SAFE_PATH, checkDelegable, checkDelegationRules, configValue, isNormal, lookup, readConfigFile } from "./config-check.mjs";
import { cardId, openEscalations } from "./decide.mjs";
import { filePaths, parsePlan, topLevelCodeSpans } from "./plan-lint.mjs";

const FORMATS = ["json"];
const DELEGABLE_KINDS = ["infra"];
/** The classes that send a card to a person; each is one of config-check's RESERVED_CLASSES, which no rule may take. */
export const PERSON_CLASSES = ["linked", "referred", "capped", "manual", "unclassified"];
const [LINKED, REFERRED, CAPPED, MANUAL, UNCLASSIFIED] = PERSON_CLASSES;
const AGENT_CAP = 2;

/** jig's own entries a person handles whole: integrate's "did not finish" question and its DoD-grade stop. */
export const OWN_QUESTIONS = [/^Step \d+ did not finish in /, /^The DoD grade of /];

const BRANCH_VERBS = ["fix", "revert", "keep", "drop", "accept", "use", "rename", "reject", "allow", "treat", "require", "support"];
const PERSON_OR_WAIT = ["manual", "yourself", "owner", "maintainer", "human", "person", "team", "reviewer", "ask", "approv", "decid", "escalat", "wait", "until", "till", "after", "once", "later", "defer", "paus", "retr", "tomorrow", "week", "sprint", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "january", "february", "march", "april", "june", "july", "august", "september", "october", "november", "december"];
const OUTSIDE_BRANCH = ["merg", "rebas", "push", "reset", "clos", "tag", "releas", "deploy", "staging", "production", "migrat", "stamp", "publish", "ship", "secret", "token", "label", "restart", "ping", "tell", "grant", "cherry", "github", "admin", "console", "dashboard", "setting", "branch", "dod"];
const STEMS = [...PERSON_OR_WAIT, ...OUTSIDE_BRANCH];
const WORDS = new Set(["pr", "prs", "prod", "main", "dev"]);
const PHRASES = [["by", "hand"], ["pull", "request"], ["pull", "requests"]];
const PLAN_EDITS = ["edit", "chang", "amend", "rewrit", "rewrot", "updat"];
const PATH_RUN = /[A-Za-z0-9._/-]+/g;
/** A character the rules cannot read: an invisible one, or a letter, mark, digit, symbol or space outside ASCII. */
const UNREADABLE = /[\p{Cf}\p{DI}]|(?![\x00-\x7f])[\p{L}\p{M}\p{N}\p{S}\p{Z}]/u;

/** NFKC-folded, with invisible (format and default-ignorable) characters dropped, so `in​voice` reads as `invoice`. */
const folded = s => String(s ?? "").normalize("NFKC").replace(/[\p{Cf}\p{DI}]/gu, "");
const unique = list => [...new Set(list)];
const plain = s => !UNREADABLE.test(String(s ?? ""));
/** The text with what splits a word inside it removed (`re-try`, `pri.cing`), and the same keeping `/` (`de-lete a/b`). */
const joined = s => [/(?<=[A-Za-z])[^ \t\n\rA-Za-z]+(?=[A-Za-z])/g, /(?<=[A-Za-z])[^ \t\n\rA-Za-z/]+(?=[A-Za-z])/g].map(re => String(s ?? "").replace(re, ""));

function pathToken(token) {
  if (token.includes("/")) return true;
  if (/^\.[A-Za-z][A-Za-z0-9_-]*$/.test(token)) return true;
  const dot = token.lastIndexOf(".");
  return dot >= 2 && /^(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,8}$/.test(token.slice(dot + 1));
}

/** The token, and its normalised forms when they differ (`./a`, `/a`, `x/../a` and `../a` also read as `a`). */
function pathForms(token) {
  if (!token.includes("/")) return [token];
  const norm = path.posix.normalize(token.replace(/^(?:\.?\/)+/, ""));
  return unique([token, norm, norm.replace(/^(?:\.\.\/)+/, "")]).filter(p => p && p !== "." && p !== "..");
}

/** Every path-shaped token of `s`, backticked or not, in order, each once; the text is also read NFKC-folded and with `\\` as `/`. */
export function textPaths(s) {
  const out = [];
  for (const text of unique([String(s ?? ""), folded(s)].flatMap(t => [t, t.replace(/\\/g, "/")]))) {
    for (const [run] of text.matchAll(PATH_RUN)) {
      const token = run.replace(/[.-]+$/, "");
      if (token && pathToken(token)) out.push(...pathForms(token));
    }
  }
  return unique(out);
}

/** The lowercased letter runs of `text`, each with the index just past it. */
const letterRuns = text => [...text.matchAll(/[A-Za-z]+/g)].map(m => ({ word: m[0].toLowerCase(), end: m.index + m[0].length }));
const listed = w => WORDS.has(w) || STEMS.some(s => w.startsWith(s));

function listsAny(text) {
  const runs = letterRuns(text);
  const words = runs.map(r => r.word);
  if (words.some(listed)) return true;
  if (words.some((_, i) => PHRASES.some(p => p.every((q, k) => words[i + k] === q)))) return true;
  if (words.some((w, i) => PLAN_EDITS.some(s => w.startsWith(s)) && words.slice(i + 1).some(v => v.startsWith("plan")))) return true;
  return runs.some(r => r.word.startsWith("delet") && textPaths(text.slice(r.end)).some(p => p.includes("/")));
}

/**
 * Whether the option asks for a person, a wait, or work outside the next worker's branch. An option the rules cannot
 * read (an invisible character, or a letter, mark, digit, symbol or space outside ASCII) counts as one, and every rule
 * also reads the text with a word's inner punctuation removed (`re-try`, `re-write the plan`, `b-y hand`).
 */
export function handsOrWait(optionText) {
  const text = String(optionText ?? "");
  return !plain(text) || [text, ...joined(text)].some(listsAny);
}

/** Whether the option is a plain dispatch of a wave or the run, with nothing `handsOrWait` reads. */
export function actionable(optionText) {
  const text = String(optionText ?? "").trim();
  return /^(?:re-)?dispatch\b/i.test(text) && /\b(?:wave|the run)\b/i.test(text) && !handsOrWait(text);
}

/** Whether the option's first word, in any case, is one of the changes the next worker makes on its own branch. */
export function branchLocal(optionText) {
  const first = /^([A-Za-z]+)(?![A-Za-z0-9_./'-])/.exec(String(optionText ?? "").trim());
  return Boolean(first) && BRANCH_VERBS.includes(first[1].toLowerCase());
}

/** The letters of a card the factory can carry out. A letter that names two options is never one. */
export function pickable(card) {
  const question = String(card?.question ?? "");
  if (OWN_QUESTIONS.some(re => re.test(question))) return [];
  const can = card?.kind === "infra" ? actionable : card?.kind === "question" ? text => branchLocal(text) && !handsOrWait(text) : null;
  if (!can || !Array.isArray(card.options)) return [];
  const letters = card.options.map(o => o?.letter);
  return card.options.filter(o => o && letters.indexOf(o.letter) === letters.lastIndexOf(o.letter) && can(o.text)).map(o => o.letter);
}

/** The count of agent answers on `step` (`### Decision (Step <step>) — Agent (` headings). */
export function agentAnswers(text, step) {
  const heading = `### Decision (Step ${Number(step)}) — Agent (`;
  return String(text ?? "").split(/\r?\n/).filter(l => l.startsWith(heading)).length;
}

/** Whether any of the card's paths is a UI path (regex, case-insensitive). */
export function ui(card, uiPaths) {
  const res = (uiPaths ?? []).map(p => new RegExp(p, "i"));
  return (card?.paths ?? []).some(p => res.some(re => re.test(p)));
}

const verdict = (cls, delegable, reason) => ({ class: cls, delegable, reason });

/** `{ class, delegable, reason }` for a card under the factory's rules (`{ neverDelegate, delegable, uiPaths }`). */
export function classify(card, rules, { agentAnswers = 0, referred = false } = {}) {
  const paths = card?.paths == null ? [] : (Array.isArray(card.paths) ? card.paths : [card.paths]).map(String);
  const texts = [card?.question, ...(Array.isArray(card?.options) ? card.options.map(o => o?.text) : []), card?.consequence].filter(t => t != null).map(String);
  const read = unique(texts.flatMap(t => [t, folded(t)]).flatMap(t => [t, ...joined(t)]));
  for (const rule of rules?.neverDelegate ?? []) {
    const byPath = (rule.paths ?? []).find(p => paths.some(x => new RegExp(p, "i").test(x)));
    const byWord = byPath ? null : (rule.keywords ?? []).find(k => read.some(t => new RegExp(k, "i").test(t)));
    if (byPath != null || byWord != null) return verdict(rule.class, false, byPath != null ? `never delegated: a path matches \`${byPath}\` (${rule.class})` : `never delegated: the text matches \`${byWord}\` (${rule.class})`);
  }
  if (card?.see != null) return verdict(LINKED, false, "it links a document, which a person reads");
  if (referred) return verdict(REFERRED, false, "the factory already referred or answered this card");
  if (agentAnswers >= AGENT_CAP) return verdict(CAPPED, false, `Step ${card?.step} already has ${agentAnswers} agent answers`);
  if (!texts.every(plain) || !paths.every(plain)) return verdict(UNCLASSIFIED, false, "its text holds a character outside plain ASCII, which the never-delegated rules may not read");
  const kinds = (rules?.delegable?.kinds ?? []).filter(k => DELEGABLE_KINDS.includes(k));
  const areas = (rules?.delegable?.questionPaths ?? []).map(p => new RegExp(p));
  const outside = paths.filter(p => !areas.some(re => re.test(p)));
  const inScope = kinds.includes(card?.kind) || (card?.kind === "question" && paths.length > 0 && outside.length === 0);
  if (inScope) {
    const letters = pickable(card);
    if (letters.length) return verdict(card.kind, true, `${card.kind === "infra" ? "a delegated infra stop" : "a question whose every path is in a delegated area"}, with ${letters.join(", ")} the factory can carry out`);
    const own = OWN_QUESTIONS.some(re => re.test(String(card.question ?? "")));
    return verdict(MANUAL, false, own ? "jig's own entry, which a person handles whole" : "no option the factory can carry out");
  }
  if (card?.kind !== "question") return verdict(UNCLASSIFIED, false, `kind ${card?.kind ?? "(none)"} is not delegated`);
  return verdict(UNCLASSIFIED, false, paths.length ? `a path outside the delegated question areas: ${outside[0]}` : "a question that names no path");
}

/** A step's Files as paths: what `filePaths` reads, plus every top-level code span it skips (`Makefile`), as written. */
function stepFiles(fieldText) {
  const skipped = topLevelCodeSpans(fieldText).map(s => s.trim()).filter(s => s && !filePaths(`\`${s}\``).length);
  return unique([...filePaths(fieldText), ...skipped].flatMap(pathForms));
}

/** The link of a `see:` field anywhere in the entry's lines; the parser reads one only after `kind:` or `consequence:`. */
function strayLink(lines, e) {
  const m = /·\s*see\s*:\s*([^·]*)/i.exec(lines.slice(e.start, e.end + 1).join(" "));
  return m ? m[1].trim() : null;
}

/** One card per open escalation of the plan; `plan` is its repo-relative path, which names the card's id. */
export function cardsFromPlan(text, { plan }) {
  if (typeof plan !== "string" || !plan) throw new Error("cardsFromPlan needs the plan's path, which names each card");
  const { steps, lines } = parsePlan(text);
  return openEscalations(text).map(e => {
    const files = e.step === 0 ? [] : steps.filter(s => s.n === e.step).flatMap(s => stepFiles(s.fields.Files?.text ?? ""));
    const paths = unique([...files, ...[e.question, ...e.options.map(o => o.text), e.consequence].flatMap(textPaths)]);
    const card = { id: cardId(plan, e), sel: e.sel, step: e.step, kind: e.kind ?? null, question: e.question, options: e.options, recommended: e.default, consequence: e.consequence, see: e.see ?? strayLink(lines, e), paths };
    return { ...card, pickable: pickable(card) };
  });
}

/** `{ rules, problems }`: the factory's rules from a parsed config, and what keeps them from being read safely. */
export function factoryRules(config) {
  const problems = [];
  const section = lookup(config, "factory");
  if (section !== undefined && section !== null && (typeof section !== "object" || Array.isArray(section))) problems.push("factory must be an object");
  const value = key => configValue(config, key) ?? null;
  const set = [...FACTORY_REQUIRED, "factory.uiPaths"].filter(k => value(k) !== null);
  const unset = FACTORY_REQUIRED.filter(k => !set.includes(k));
  if (set.length && unset.length) problems.push(`factory sets ${set.join(", ")} but not ${unset.join(", ")}`);
  const log = value("factory.log");
  if (log !== null && (typeof log !== "string" || !SAFE_PATH.test(log) || !isNormal(log))) problems.push("factory.log must be a normalised relative path");
  const neverDelegate = value("factory.neverDelegate");
  const delegable = value("factory.delegable");
  const uiPaths = value("factory.uiPaths");
  if (neverDelegate !== null) problems.push(...checkDelegationRules(neverDelegate).map(m => `factory.neverDelegate ${m}`));
  if (delegable !== null) problems.push(...checkDelegable(delegable).map(m => `factory.delegable ${m}`));
  if (uiPaths !== null) {
    if (!Array.isArray(uiPaths) || !uiPaths.every(p => typeof p === "string" && p)) problems.push("factory.uiPaths must be an array of non-empty regular expressions");
    else for (const p of uiPaths) {
      try {
        new RegExp(p, "i");
      } catch (e) {
        problems.push(`factory.uiPaths \`${p}\`: ${e.message}`);
      }
    }
  }
  return { rules: { neverDelegate: neverDelegate ?? [], delegable, uiPaths: uiPaths ?? [] }, problems };
}

/** Whether `<log>/<id>.json` exists, as any kind of file; a log directory that does not exist holds none. */
function hasRecord(log, id) {
  try {
    fs.lstatSync(path.join(log, `${id}.json`));
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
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
    if (!["--plan", "--root", "--config", "--log"].includes(a)) throw new Error(`unknown argument ${a}`);
    if (i + 1 >= argv.length || argv[i + 1] === "" || argv[i + 1].startsWith("--")) throw new Error(`${a} needs a value`);
    const value = argv[++i];
    if (a === "--plan") opts.plan = value;
    else if (a === "--root") opts.root = path.resolve(value);
    else if (a === "--config") opts.config = value;
    else opts.log = value;
  }
  if (!opts.plan) throw new Error("--plan is required");
  return opts;
}

export function main(argv, { out = console.log, err = console.error } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`card: ${e.message}`);
    return 2;
  }
  try {
    const text = fs.readFileSync(path.resolve(opts.root, opts.plan), "utf8");
    const configFile = path.resolve(opts.root, opts.config ?? CONFIG_PATH);
    if (!fs.existsSync(configFile)) throw new Error(`no config at ${configFile}`);
    const config = readConfigFile(configFile);
    const { rules, problems } = factoryRules(config);
    if (problems.length) throw new Error(`${configFile}: ${problems.join("; ")}`);
    const logDir = opts.log ?? configValue(config, "factory.log");
    const log = logDir == null ? null : path.resolve(opts.root, logDir);
    if (log === path.resolve(opts.root)) throw new Error(`the log directory ${logDir} is the root, which holds no records`);
    const cards = cardsFromPlan(text, { plan: opts.plan }).map(card => {
      const answers = agentAnswers(text, card.step);
      const referred = log !== null && hasRecord(log, card.id);
      return { ...card, ...classify(card, rules, { agentAnswers: answers, referred }), ui: ui(card, rules.uiPaths), agent_answers: answers };
    });
    out(JSON.stringify({ cards }, null, 2));
    return 0;
  } catch (e) {
    err(`card: ${e.message}`);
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
