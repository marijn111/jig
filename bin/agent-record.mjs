#!/usr/bin/env node
/**
 * Records the factory's agent answers from an answer-chain bundle, writes their decision records and the comment
 * bodies, and says what the workflow does next — zero dependencies, node built-ins only.
 *
 *   node jig/bin/agent-record.mjs --plan <rel> --bundle <file> --log <dir> --comments <dir> [--config <file>]
 *     [--root <dir>] [--format=json]
 *
 * The bundle is untrusted. For each of its cards, in bundle order, the cards are re-derived from the plan as it now
 * stands (`cardsFromPlan`, the factory rules of `--config`, `classify` with the step's agent answers counted again
 * and `referred` when `<log>/<id>.json` exists), so a card recorded earlier in the same bundle counts against the cap.
 * An entry is skipped unless its `digest` is `cardDigest` of the re-derived card, so an answer or a referral is never
 * recorded against a card whose question, kind, options, default or consequence changed after the agents saw it.
 * An `answered` card is recorded only while its id is an open card that is still delegable, its letter is one the
 * factory can carry out (`pickable`), its reasoning is text and its reviews hold a pass, and no objection, from
 * `po-review` and `tech-review`, and from `designer` on a UI card; decide() then records it as the pm agent's answer
 * and `<log>/<id>.json` is written with `status: "answered"`. A `referred` card that is still an open, delegable card
 * writes a record with `status: "referred"` when the agents judged it (cause `pm`, `letter` or `reviews`), so no
 * later run asks them again; a referral because a session failed or time ran out writes none. Anything else is
 * skipped with a reason. A record is never overwritten.
 *
 * `--plan`, `--log` and `--config` (default the config file) are relative to `--root`; `--bundle` and `--comments` to
 * the current directory. The log directory is created first, whatever the bundle holds. One comment body per
 * recorded or referred card is written to `--comments` as `<nnn>-<id>.md`, in bundle order. Prints
 * `{ verdict, recorded, referred, skipped, remaining, wave, next, records, comments }`: `next` is `none` when nothing
 * was recorded, else `report` while an escalation is open, else `dispatch` of `wave`.
 *
 * Exit codes: 0 RECORDED (whatever was skipped), 2 usage, read, config or write error (the plan, the records and the
 * comment bodies are left as they were).
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROLES, cardDigest } from "./answer-chain.mjs";
import { agentAnswers, cardsFromPlan, classify, factoryRules, pickable, ui } from "./card.mjs";
import { CONFIG_PATH, configValue, factoryLogProblem, readConfigFile } from "./config-check.mjs";
import { decide, openEscalations, resumeWave } from "./decide.mjs";
import { plain, prose } from "./report.mjs";

const FORMATS = ["json"];
const VALUE_FLAGS = ["--plan", "--bundle", "--log", "--comments", "--config", "--root"];
const ROLE = /^[a-z][a-z-]*$/;
const SEL = /^[0-9a-f]{8}-[1-9]\d*$/;
const LETTER = /^[A-Z]$/;
const REVIEWERS = [...ROLES.reviewers, ROLES.designer];
const JUDGED = ["pm", "letter", "reviews"];
const UNJUDGED = ["session", "time"];
const QUESTION_LIMIT = 500;
const OPTION_LIMIT = 200;
const REASONING_LIMIT = 1000;
const OBJECTION_LIMIT = 500;
const REASON_LIMIT = 300;

const oneLine = s => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
const inert = s => s.replace(/`{3,}/g, run => "'".repeat(run.length));
const modelText = (s, limit) => [...inert(oneLine(s))].slice(0, limit).join("").trimEnd();
const money = n => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6) / 1e6 : 0);
const skip = (skipped, id, reason) => skipped.push({ id: typeof id === "string" ? id.slice(0, 120) : null, reason });

/** Whether `<log>/<id>.json` exists, as any kind of file (a dangling symlink included), as card.mjs reads it. */
function hasRecord(log, id) {
  try {
    fs.lstatSync(path.join(log, `${id}.json`));
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}

/** Writes `file` through a temporary sibling and a hard link, so it appears whole and an existing file is never replaced. */
export function createRecord(file, body) {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, body, { flag: "wx" });
    try {
      fs.linkSync(tmp, file);
    } catch (e) {
      if (e.code === "EEXIST") throw new Error(`${file} already exists, and a decision record is never overwritten`);
      throw e;
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** The bundle's reviews as `{ role, verdict, objection }`, or a reason they cannot carry an answer. */
function checkedReviews(reviews, needed) {
  if (!Array.isArray(reviews)) return { problem: "its reviews are not a list" };
  const out = [];
  for (const r of reviews) {
    if (!r || typeof r !== "object" || typeof r.role !== "string" || !ROLE.test(r.role) || !["pass", "object"].includes(r.verdict) || (r.objection != null && typeof r.objection !== "string")) {
      return { problem: "a review needs a reviewer's role, a verdict of pass or object, and any objection as text" };
    }
    if (!REVIEWERS.includes(r.role)) return { problem: `${r.role} is not one of the reviewers (${REVIEWERS.join(", ")})` };
    if (out.some(o => o.role === r.role)) return { problem: `${r.role} reviewed it twice` };
    if (r.verdict === "object") return { problem: `${r.role} objected` };
    out.push({ role: r.role, verdict: "pass", objection: "" });
  }
  const missing = needed.filter(role => !out.some(o => o.role === role));
  return missing.length ? { problem: `no pass from ${missing.join(", ")}` } : { reviews: out };
}

/** The referral's model text, kept only where well formed and clipped as the chain clips it. */
function checkedReferral(referral) {
  const r = referral && typeof referral === "object" ? referral : {};
  const pm = (Array.isArray(r.pm) ? r.pm : [])
    .filter(a => a && [1, 2].includes(a.round) && ["answer", "refer"].includes(a.decision) && typeof a.letter === "string" && /^[A-Z]?$/.test(a.letter) && typeof a.reasoning === "string")
    .slice(0, 2)
    .map(a => ({ round: a.round, decision: a.decision, letter: a.letter, reasoning: modelText(a.reasoning, REASONING_LIMIT) }));
  const objections = (Array.isArray(r.objections) ? r.objections : [])
    .filter(o => o && [1, 2].includes(o.round) && typeof o.role === "string" && REVIEWERS.includes(o.role) && typeof o.objection === "string")
    .slice(0, 2 * REVIEWERS.length)
    .map(o => ({ round: o.round, role: o.role, objection: modelText(o.objection, OBJECTION_LIMIT) }));
  return { cause: r.cause, reason: modelText(r.reason, REASON_LIMIT), pm, objections };
}

const recordBody = (card, cls, plan, cost, fields) =>
  `${JSON.stringify({ id: card.id, type: "decision", class: cls, origin: { kind: "plan-step", ref: `${plan}#${card.step}` }, question: card.question, options: card.options, recommended: card.recommended, ...fields, cost_usd: money(cost) }, null, 2)}\n`;

/**
 * Records the bundle on `text`. `rules` are `factoryRules(config).rules`, `plan` the plan's repo-relative path (it
 * names each card's id), `root` the checkout (for the wave), `logDir` the absolute log directory, created here and
 * holding one new `<id>.json` per recorded or judged referred card. Returns `{ text, recorded, referred, skipped,
 * remaining, wave, next, written }`, `written` being the record files this call created.
 * @param {string} text
 * @param {{ cards: unknown[], cost_usd?: number }} bundle
 * @param {{ rules: { neverDelegate?: unknown[], delegable?: unknown, uiPaths?: string[] } | null, plan: string, root: string, date?: string, at?: string, logDir: string }} options
 */
export function record(text, bundle, { rules, plan, root, date, at, logDir }) {
  if (!bundle || typeof bundle !== "object" || !Array.isArray(bundle.cards)) throw new Error("the bundle holds no cards list");
  if (typeof logDir !== "string" || !logDir) throw new Error("record needs the log directory");
  const stamp = typeof at === "string" && at ? at : new Date().toISOString();
  const day = date ?? stamp.slice(0, 10);
  fs.mkdirSync(logDir, { recursive: true });
  const before = text;
  let current = text;
  const recorded = [];
  const referred = [];
  const skipped = [];
  const written = [];
  const seen = new Set();
  try {
    for (const b of bundle.cards) {
      const id = b?.id;
      if (!b || typeof b !== "object" || typeof id !== "string") {
        skip(skipped, null, "a bundle entry with no card id");
        continue;
      }
      if (seen.has(id)) {
        skip(skipped, id, "the bundle names this card twice");
        continue;
      }
      seen.add(id);
      if (b.outcome === "capped") {
        skip(skipped, id, "the chain capped it, so nothing is written");
        continue;
      }
      if (!["answered", "referred"].includes(b.outcome)) {
        skip(skipped, id, `an outcome of ${JSON.stringify(String(b.outcome)).slice(0, 40)}, which is neither answered nor referred`);
        continue;
      }
      const card = cardsFromPlan(current, { plan }).find(c => c.id === id);
      if (!card) {
        skip(skipped, id, "no open escalation has this card id");
        continue;
      }
      if (b.step !== card.step || b.sel !== card.sel) {
        skip(skipped, id, "the bundle's step or selector is not its card's");
        continue;
      }
      if (typeof b.digest !== "string") {
        skip(skipped, id, "the bundle entry carries no digest of its card");
        continue;
      }
      if (b.digest !== cardDigest(card)) {
        skip(skipped, id, "the card changed after the agents answered it");
        continue;
      }
      const referredBefore = hasRecord(logDir, id);
      if (b.outcome === "referred") {
        const cls = classify(card, rules, { agentAnswers: agentAnswers(before, card.step), referred: referredBefore });
        if (!cls.delegable) {
          skip(skipped, id, `the card is not delegable: ${cls.reason}`);
          continue;
        }
        const referral = checkedReferral(b.referral);
        if (![...JUDGED, ...UNJUDGED].includes(referral.cause)) {
          skip(skipped, id, "a referral with no known cause");
          continue;
        }
        let file = null;
        if (JUDGED.includes(referral.cause)) {
          file = path.join(logDir, `${id}.json`);
          createRecord(file, recordBody(card, cls.class, plan, b.cost_usd, { status: "referred", referral: { ...referral, at: stamp } }));
          written.push(file);
        }
        referred.push({ id, step: card.step, sel: card.sel, question: card.question, options: card.options, recommended: card.recommended, referral, record: file });
        continue;
      }
      const cls = classify(card, rules, { agentAnswers: agentAnswers(current, card.step), referred: referredBefore });
      if (!cls.delegable) {
        skip(skipped, id, `the card is not delegable: ${cls.reason}`);
        continue;
      }
      const letters = pickable(card);
      if (typeof b.letter !== "string" || !letters.includes(b.letter)) {
        skip(skipped, id, `${typeof b.letter === "string" && LETTER.test(b.letter) ? b.letter : "the letter given"} is not a letter the factory can carry out (${letters.join(", ") || "none"})`);
        continue;
      }
      if (typeof b.reasoning !== "string" || !modelText(b.reasoning, REASONING_LIMIT)) {
        skip(skipped, id, "the answer carries no reasoning");
        continue;
      }
      const needed = [...ROLES.reviewers, ...(ui(card, rules?.uiPaths) ? [ROLES.designer] : [])];
      const { reviews, problem } = checkedReviews(b.reviews, needed);
      if (problem) {
        skip(skipped, id, problem);
        continue;
      }
      let result;
      try {
        result = decide(current, { step: card.step, option: b.letter, card: card.sel, actor: "agent", role: ROLES.pm, reasoning: b.reasoning, reviews, date: day });
      } catch (e) {
        if (!e.refused) throw e;
        skip(skipped, id, `decide refused it: ${e.message}`);
        continue;
      }
      const reasoning = modelText(b.reasoning, REASONING_LIMIT);
      const file = path.join(logDir, `${id}.json`);
      createRecord(file, recordBody(card, cls.class, plan, b.cost_usd, { status: "answered", answer: { letter: b.letter, actor: { kind: "agent", role: ROLES.pm }, reasoning, reviews, at: stamp } }));
      written.push(file);
      current = result.text;
      recorded.push({ id, step: card.step, sel: card.sel, question: card.question, letter: b.letter, options: card.options, reasoning, reviews, record: file });
    }
    const remaining = openEscalations(current).length;
    const next = recorded.length === 0 ? "none" : remaining > 0 ? "report" : "dispatch";
    return { text: current, recorded, referred, skipped, remaining, wave: resumeWave(current, { root }), next, written };
  } catch (e) {
    for (const file of written) fs.rmSync(file, { force: true });
    throw e;
  }
}

function checkedHead({ step, sel }) {
  if (!Number.isInteger(step) || step < 0) throw new Error("a comment needs the card's step, a whole number");
  if (typeof sel !== "string" || !SEL.test(sel)) throw new Error("a comment needs the card's selector, <8 hex>-<n>");
}

const usableOptions = options => (Array.isArray(options) ? options : []).filter(o => o && typeof o.letter === "string" && LETTER.test(o.letter));
const where = step => (step === 0 ? "the run" : `Step ${step}`);
const selectorRule = sel => `Keep \`card:${sel}\` as the first word of your note, as these lines do: a note that names the card anywhere else is refused.`;

/**
 * The issue comment for a recorded agent answer: a first line `<!-- jig:agent-answer step=<n> card=<sel> letter=<L> -->`,
 * the question, the pick, the reasoning, each review, and a `/decide <step> <letter> card:<sel>` line for every other
 * option, the way a person overrules it. Model and plan text is clipped and rendered inert (`prose`/`plain`: no HTML,
 * markdown link, image or mention).
 */
export function commentBody({ step, sel, question, letter, options, reasoning, reviews }) {
  checkedHead({ step, sel });
  if (typeof letter !== "string" || !LETTER.test(letter)) throw new Error("a comment needs the picked letter");
  const opts = usableOptions(options);
  const picked = opts.find(o => o.letter === letter);
  const others = opts.filter(o => o.letter !== letter && opts.filter(p => p.letter === o.letter).length === 1);
  return [
    `<!-- jig:agent-answer step=${step} card=${sel} letter=${letter} -->`,
    "",
    `**An agent answered a question — ${where(step)}** (card \`${sel}\`)`,
    "",
    `**Question:** ${prose(question, QUESTION_LIMIT)}`,
    "",
    `**Picked:** ${letter}${picked ? ` — ${prose(picked.text, OPTION_LIMIT)}` : ""}`,
    "",
    `**Reasoning:** ${prose(reasoning, REASONING_LIMIT)}`,
    "",
    "**Reviews:**",
    ...(Array.isArray(reviews) && reviews.length ? reviews.map(r => `- ${plain(r?.role)}: ${plain(r?.verdict)}${r?.verdict === "object" && r?.objection ? ` — ${prose(r.objection, OBJECTION_LIMIT)}` : ""}`) : ["- none"]),
    "",
    ...(others.length
      ? [`**To overrule it**, reply with one of these lines, adding your note after the selector. ${selectorRule(sel)}`, "", ...others.map(o => `- \`/decide ${step} ${o.letter} card:${sel}\` — ${prose(o.text, OPTION_LIMIT)}`)]
      : ["The question offers no other option, so there is nothing to overrule it with."]),
    "",
    "An overrule records your answer in place of the agent's and stops the run before its next wave; a step that already ran on the agent's answer stays done until a person removes its stamp.",
  ].join("\n");
}

const CAUSES = {
  pm: "the PM agent referred it",
  letter: "the PM agent picked an option the factory cannot carry out",
  reviews: "the reviewer agents objected to the PM agent's revision too",
  session: "a session did not finish with a usable answer",
  time: "the factory ran out of time before the agents finished",
};

/**
 * The issue comment for a card the agents referred to a person: a first line
 * `<!-- jig:agent-referral step=<n> card=<sel> -->`, why, each answer and objection the agents gave, and
 * the `/decide <step> <letter> card:<sel>` line a person answers it with, the default's letter.
 */
export function referralBody({ step, sel, question, options, recommended, referral }) {
  checkedHead({ step, sel });
  const opts = usableOptions(options);
  const letter = opts.find(o => o.letter === recommended)?.letter ?? opts[0]?.letter;
  if (!letter) throw new Error("a referral comment needs an option to answer with");
  const r = referral ?? {};
  const pm = Array.isArray(r.pm) ? r.pm : [];
  const objections = Array.isArray(r.objections) ? r.objections : [];
  return [
    `<!-- jig:agent-referral step=${step} card=${sel} -->`,
    "",
    `**The agents referred a question to you — ${where(step)}** (card \`${sel}\`)`,
    "",
    `**Question:** ${prose(question, QUESTION_LIMIT)}`,
    "",
    ...opts.map(o => `- **${o.letter}** — ${prose(o.text, OPTION_LIMIT)}${o.letter === recommended ? " _(default)_" : ""}`),
    "",
    `**Why:** ${Object.hasOwn(CAUSES, r.cause) ? CAUSES[r.cause] : "the factory could not answer it"}${r.reason ? ` (${prose(r.reason, REASON_LIMIT)})` : ""}.`,
    ...(pm.length ? ["", "**The PM agent's answers:**", ...pm.map(a => `- Round ${plain(a?.round)}: ${a?.decision === "refer" ? "referred" : `picked ${plain(a?.letter) || "no letter"}`} — ${prose(a?.reasoning, REASONING_LIMIT)}`)] : []),
    ...(objections.length ? ["", "**The objections:**", ...objections.map(o => `- Round ${plain(o?.round)}, ${plain(o?.role)}: ${prose(o?.objection, OBJECTION_LIMIT)}`)] : []),
    "",
    JUDGED.includes(r.cause)
      ? "The factory recorded this referral, so it will not ask the agents about this card again."
      : "The agents did not finish judging it, so no referral is recorded: a later factory run may ask them again.",
    "",
    `Answer it yourself with a \`/decide\` line, adding your note after the selector. ${selectorRule(sel)} To take the default:`,
    "",
    `\`/decide ${step} ${letter} card:${sel}\``,
  ].join("\n");
}

function parseArgs(argv) {
  const opts = { format: "json" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--format=")) {
      opts.format = a.slice("--format=".length);
      if (!FORMATS.includes(opts.format)) throw new Error(`unknown format: ${opts.format} (expected ${FORMATS.join("|")})`);
      continue;
    }
    if (!VALUE_FLAGS.includes(a)) throw new Error(`unknown argument ${a}`);
    if (i + 1 >= argv.length || argv[i + 1] === "" || argv[i + 1].startsWith("--")) throw new Error(`${a} needs a value`);
    const key = a.slice(2);
    if (opts[key] !== undefined) throw new Error(`${a} is given twice`);
    opts[key] = argv[++i];
  }
  for (const flag of ["--plan", "--bundle", "--log", "--comments"]) if (opts[flag.slice(2)] === undefined) throw new Error(`${flag} is required`);
  opts.root = path.resolve(opts.root ?? process.cwd());
  return opts;
}

const within = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/**
 * The log directory, created and real. It is refused, before anything is created, unless its real path (through the
 * deepest part that exists) lies inside the root, below it, where config-check allows a `factory.log`.
 */
function logDirectory(root, log, config) {
  const abs = path.resolve(root, log);
  const check = dir => {
    if (!within(dir, root)) throw new Error(`--log ${log} resolves outside the root, or is the root`);
    const problem = factoryLogProblem(path.relative(root, dir).split(path.sep).join("/"), config);
    if (problem) throw new Error(`--log ${problem}`);
  };
  let probe = abs;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  check(path.join(fs.realpathSync(probe), path.relative(probe, abs)));
  fs.mkdirSync(abs, { recursive: true });
  const real = fs.realpathSync(abs);
  check(real);
  if (!fs.statSync(real).isDirectory()) throw new Error(`--log ${log} is not a directory`);
  return real;
}

export function main(argv, { out = console.log, err = console.error, now = () => new Date() } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`agent-record: ${e.message}`);
    return 2;
  }
  let result = null;
  let planAbs = null;
  let before = null;
  let planWritten = false;
  const files = [];
  try {
    const root = fs.realpathSync(opts.root);
    const given = path.resolve(root, opts.plan);
    planAbs = fs.realpathSync(given);
    if (!within(planAbs, root)) throw new Error(`--plan ${opts.plan} lies outside the root`);
    if (!fs.lstatSync(given).isFile()) throw new Error(`--plan ${opts.plan} is not a regular file`);
    const plan = path.relative(root, planAbs).split(path.sep).join("/");
    before = fs.readFileSync(planAbs, "utf8");
    let bundle;
    try {
      bundle = JSON.parse(fs.readFileSync(path.resolve(opts.bundle), "utf8"));
    } catch (e) {
      throw new Error(`--bundle ${opts.bundle}: ${e.message}`);
    }
    const configFile = path.resolve(root, opts.config ?? CONFIG_PATH);
    if (!fs.existsSync(configFile)) throw new Error(`no config at ${configFile}`);
    const config = readConfigFile(configFile);
    const { rules, problems } = factoryRules(config);
    if (problems.length) throw new Error(`${configFile}: ${problems.join("; ")}`);
    if (!configValue(config, "factory.policy")) throw new Error(`${configFile} has no factory section, so no agent answer can be recorded`);
    const logDir = logDirectory(root, opts.log, config);
    const at = now().toISOString();
    result = record(before, bundle, { rules, plan, root, at, logDir });
    const comments = path.resolve(opts.comments);
    fs.mkdirSync(comments, { recursive: true });
    const bodies = [
      ...result.recorded.map(c => ({ id: c.id, body: commentBody(c) })),
      ...result.referred.map(c => ({ id: c.id, body: referralBody(c) })),
    ];
    const order = new Map();
    bundle.cards.forEach((c, i) => order.has(c?.id) || order.set(c?.id, i));
    bodies.sort((a, b) => order.get(a.id) - order.get(b.id));
    if (result.recorded.length) {
      planWritten = true;
      fs.writeFileSync(planAbs, result.text);
    }
    bodies.forEach(({ id, body }, i) => {
      const file = path.join(comments, `${String(i + 1).padStart(3, "0")}-${id.replace(/[^A-Za-z0-9._-]/g, "_")}.md`);
      fs.writeFileSync(file, `${body}\n`, { flag: "wx" });
      files.push(file);
    });
    const rel = f => path.relative(root, f).split(path.sep).join("/");
    out(JSON.stringify({
      verdict: "RECORDED",
      recorded: result.recorded.map(c => ({ id: c.id, step: c.step, sel: c.sel, letter: c.letter, record: rel(c.record) })),
      referred: result.referred.map(c => ({ id: c.id, step: c.step, sel: c.sel, cause: c.referral.cause, record: c.record && rel(c.record) })),
      skipped: result.skipped,
      remaining: result.remaining,
      wave: result.wave,
      next: result.next,
      records: result.written.map(rel),
      comments: files,
    }, null, 2));
    return 0;
  } catch (e) {
    try {
      for (const file of [...files, ...(result?.written ?? [])]) fs.rmSync(file, { force: true });
      if (planWritten) fs.writeFileSync(planAbs, before);
    } catch (undo) {
      err(`agent-record: could not undo every write: ${undo.message}`);
    }
    err(`agent-record: ${e.message}`);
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
