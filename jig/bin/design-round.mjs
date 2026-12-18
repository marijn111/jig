#!/usr/bin/env node
/**
 * A design round's contract, checked and rendered for a reviewer — zero dependencies, node built-ins only.
 *
 *   node jig/bin/design-round.mjs check <round-dir>
 *   node jig/bin/design-round.mjs gallery <round-dir> --status pending|pass|fail:<reason>|off
 *   node jig/bin/design-round.mjs index <rounds-dir> --out <file>
 *   node jig/bin/design-round.mjs pending --plan <rel> [--root <dir>]
 *   node jig/bin/design-round.mjs accept <round-dir> <artifact-dir> --head <sha> --plan <rel> [--root <dir>]
 *   node jig/bin/design-round.mjs close <round-dir> --plan <rel> --step <N> [--root <dir>]
 *
 * `pending` prints, as one JSON line, the round directories that open escalations name with `see: <dir>/NOTE`.
 * `accept` copies a capture artifact into a pending round after the trust-boundary checks, or prints one plain
 * sentence `gallery --status fail:` can show and leaves the round untouched. `close` records the step's human
 * decision as the note's `## Decision` and the manifest's `decided`. Round and plan paths are relative to --root.
 *
 * A round directory holds the note (NOTE), its manifest (MANIFEST) and, once captured, the images and CAPTURE.
 * `check` ends on ROUND_OK or ROUND_INVALID. Exit codes: 0 ok, 1 an invalid round, 2 a usage or read error.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseEscalations } from "./decide.mjs";
import { seePathProblem } from "./integrate.mjs";
import { parsePlan } from "./plan-lint.mjs";

export const NOTE = "README.md";
export const MANIFEST = "manifest.json";
export const CAPTURE = "capture.json";
export const CANVAS = "canvas.md";
export const MAX_IMAGES = 24;
export const WIDTHS = [360, 1280];
export const ROW_WIDTH = 360;
export const SECTIONS = ["Recommendation", "Gallery", "Options", "Brief", "How to answer"];
export const DECISION = "Decision";
export const GALLERY_OPEN = "<!-- design-round:gallery -->";
export const GALLERY_CLOSE = "<!-- /design-round:gallery -->";
export const REASON_MAX = 200;
export const DEFAULT_REASON = "the capture job failed";
export const MAX_IMAGE_BYTES = 400 * 1024;
export const MAX_CAPTURE_BYTES = 64 * 1024;

const LETTERS = ["A", "B", "C"];
const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PLACEHOLDER = /<[^<>\n]*>|#\{[^}\n]*\}/;
const PLAN_PATH = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.md$/;
const ROUTE = /^(?:\/[A-Za-z0-9_-]+)+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA = /^[0-9a-f]{40}$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DECIDED = /^decided ([A-Z]) by (.+) \((\d{4}-\d{2}-\d{2})\)$/;
const USAGE = "usage: design-round.mjs check <round-dir> | gallery <round-dir> --status pending|pass|fail:<reason>|off | index <rounds-dir> --out <file> | pending --plan <rel> | accept <round-dir> <artifact-dir> --head <sha> --plan <rel> | close <round-dir> --plan <rel> --step <N>";

class UsageError extends Error {}
class RoundError extends Error {}

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const plain = v => typeof v === "string" && v.trim() !== "" && !/[\r\n<>[\]`"|\\]/.test(v);
const oneLine = v => typeof v === "string" && v.trim() !== "" && !/[\r\n]/.test(v);
const login = v => oneLine(v) && !/[<>`"|\\]/.test(v);
const toPosix = p => p.split(path.sep).join("/");

function unknownKeys(obj, allowed, what, problems) {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) problems.push(`${what} has an unknown field "${k}"`);
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
}

const isFile = p => lstatOrNull(p)?.isFile() ?? false;

export const imageName = (surfaceId, letter, width) => `${surfaceId}-${String(letter).toLowerCase()}-${width}.jpg`;

/** Every image a valid manifest asks for, in gallery order: per surface, per width, per option. */
export function imageJobs(manifest) {
  return manifest.surfaces.flatMap(s =>
    (s.widths ?? manifest.widths).flatMap(width =>
      manifest.options.map(o => ({ surface: s.id, letter: o.letter, width, path: s.variants[o.letter], file: imageName(s.id, o.letter, width) })),
    ),
  );
}

function checkWidths(list, allowed, what, problems) {
  if (!Array.isArray(list) || !list.length) return problems.push(`${what} must list at least one of ${allowed.join(", ")}`);
  if (!list.every((w, k) => allowed.includes(w) && (k === 0 || w > list[k - 1]))) problems.push(`${what} must be ascending values from ${allowed.join(", ")}, each once`);
}

const READ_FAILED = "holds a value that can't be read as text";

/** The problems with a parsed manifest, as plain sentences; none means it meets the round contract. */
export function checkManifest(m) {
  try {
    return manifestProblems(m);
  } catch {
    return [`the manifest ${READ_FAILED}`];
  }
}

function manifestProblems(m) {
  if (!isObject(m)) return ["the manifest is not a JSON object"];
  const p = [];
  unknownKeys(m, ["version", "plan", "step", "title", "open", "options", "widths", "surfaces", "decided"], "the manifest", p);
  if (m.version !== 1) p.push("version must be 1");
  if (typeof m.plan !== "string" || !PLAN_PATH.test(m.plan)) p.push("plan must be the repository-relative path of the plan's .md file");
  if (!Number.isInteger(m.step) || m.step < 1) p.push("step must be a positive whole number");
  if (!plain(m.title)) p.push("title must be one line of plain text");
  if (!oneLine(m.open)) p.push("open must be one line saying how to open the options locally");
  else {
    const hole = PLACEHOLDER.exec(m.open);
    if (hole) p.push(`open still holds the placeholder ${hole[0]}`);
    if ((m.open.match(/[.!?](?=\s|$)/g) ?? []).length > 2) p.push("open must be at most two sentences");
  }

  const options = Array.isArray(m.options) ? m.options : [];
  if (!Array.isArray(m.options) || options.length < 2 || options.length > LETTERS.length) p.push("options must list two or three options");
  options.forEach((o, k) => {
    if (!isObject(o)) return p.push(`option ${k + 1} is not an object`);
    unknownKeys(o, ["letter", "name"], `option ${k + 1}`, p);
    if (o.letter !== LETTERS[k]) p.push(`option ${k + 1} must have the letter ${LETTERS[k] ?? "(none: three at most)"}`);
    if (!plain(o.name)) p.push(`option ${k + 1} needs a name of one line of plain text`);
  });
  const letters = options.map(o => o?.letter);

  checkWidths(m.widths, WIDTHS, "widths", p);
  const roundWidths = Array.isArray(m.widths) ? m.widths : [];
  const surfaces = Array.isArray(m.surfaces) ? m.surfaces : [];
  if (!Array.isArray(m.surfaces) || !surfaces.length) p.push("surfaces must list at least one surface");
  const ids = new Set();
  let images = 0;
  surfaces.forEach((s, k) => {
    const what = `surface ${isObject(s) && typeof s.id === "string" ? `"${s.id}"` : k + 1}`;
    if (!isObject(s)) return p.push(`surface ${k + 1} is not an object`);
    unknownKeys(s, ["id", "title", "nav", "async", "widths", "variants"], what, p);
    if (typeof s.id !== "string" || !KEBAB.test(s.id)) p.push(`${what} needs a lowercase kebab-case id`);
    else if (ids.has(s.id)) p.push(`${what} appears twice`);
    ids.add(s.id);
    if (!plain(s.title)) p.push(`${what} needs a title of one line of plain text`);
    if (s.nav !== undefined && (typeof s.nav !== "string" || !KEBAB.test(s.nav))) p.push(`${what} has a nav that is not one lowercase route segment`);
    if (s.async !== undefined && typeof s.async !== "boolean") p.push(`${what} has an async that is not true or false`);
    if (s.widths !== undefined) checkWidths(s.widths, roundWidths, `${what} widths`, p);
    if (!isObject(s.variants)) p.push(`${what} needs a variants object with a path per option`);
    else {
      for (const l of letters) if (!Object.hasOwn(s.variants, l)) p.push(`${what} has no path for option ${l}`);
      for (const [l, route] of Object.entries(s.variants)) {
        if (!letters.includes(l)) p.push(`${what} has a path for option ${l}, which the manifest doesn't offer`);
        else if (typeof route !== "string" || !ROUTE.test(route)) p.push(`${what} option ${l} path must be an absolute route such as /lab/round/surface/a`);
      }
    }
    images += letters.length * (Array.isArray(s.widths) ? s.widths : roundWidths).length;
  });
  for (const s of surfaces) {
    if (!isObject(s) || s.async !== true) continue;
    for (const state of ["empty", "error"]) if (!ids.has(`${s.id}-${state}`)) p.push(`async surface "${s.id}" needs a "${s.id}-${state}" surface`);
  }
  if (images > MAX_IMAGES) p.push(`the round asks for ${images} images, and the most is ${MAX_IMAGES} (options × widths, per surface)`);

  if (m.decided !== undefined) {
    const d = m.decided;
    if (!isObject(d)) p.push("decided must be an object");
    else {
      unknownKeys(d, ["option", "date", "by", "note"], "decided", p);
      if (!letters.includes(d.option)) p.push("decided.option must be one of the options' letters");
      if (typeof d.date !== "string" || !DATE.test(d.date)) p.push("decided.date must be YYYY-MM-DD");
      if (!login(d.by)) p.push("decided.by must name who decided");
      if (typeof d.note !== "string" || /[\r\n]/.test(d.note)) p.push("decided.note must be one line, empty when there is none");
    }
  }
  return p;
}

/** The note split into its preamble and `## ` sections, ignoring headings inside code fences. */
export function parseNote(text) {
  const lines = text.split("\n");
  const problems = [];
  let start = 0;
  if (lines[0]?.trimEnd() === "---") {
    const end = lines.findIndex((l, k) => k > 0 && l.trimEnd() === "---");
    if (end === -1) problems.push("the frontmatter is never closed");
    start = end === -1 ? lines.length : end + 1;
  }
  const preamble = [];
  const sections = [];
  let fence = null;
  for (let k = start; k < lines.length; k++) {
    const line = lines[k];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const closes = fence && marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim();
    if (closes) fence = null;
    else if (marker && !fence) fence = marker[1];
    const heading = !fence && !marker ? /^## (.*\S)\s*$/.exec(line) : null;
    if (heading) sections.push({ name: heading[1], body: [], line: k });
    else (sections.at(-1)?.body ?? preamble).push(line);
  }
  if (fence) problems.push("a code fence is never closed");
  return { preamble, sections, problems };
}

function optionBlocks(body) {
  const blocks = [];
  for (const line of body) {
    const h = /^### (.*\S)\s*$/.exec(line);
    if (h) blocks.push({ heading: h[1], body: [] });
    else blocks.at(-1)?.body.push(line);
  }
  return blocks;
}

/** The problems with a note's text against its manifest; `manifest` may be partial when it is itself invalid. */
export function checkNote(text, manifest) {
  try {
    return noteProblems(text, manifest);
  } catch {
    return [`the note or its manifest ${READ_FAILED}`];
  }
}

function noteProblems(text, manifest) {
  const m = isObject(manifest) ? manifest : {};
  const options = Array.isArray(m.options) ? m.options.filter(isObject) : [];
  const letters = options.map(o => o.letter);
  const { preamble, sections, problems: p } = parseNote(text);

  const h1 = preamble.find(l => l.trim() !== "");
  if (!h1 || !/^# Design round: \S/.test(h1)) p.push("the note must open with `# Design round: <title>`");
  else if (typeof m.title === "string" && h1.trimEnd() !== `# Design round: ${m.title}`) p.push(`the title must read "# Design round: ${m.title}", as in the manifest`);

  const names = sections.map(s => s.name);
  const expected = names.at(-1) === DECISION ? [...SECTIONS, DECISION] : SECTIONS;
  if (names.join("\n") !== expected.join("\n")) p.push(`the sections must be ${SECTIONS.map(s => `## ${s}`).join(", ")}, then an optional ## ${DECISION}, in that order (found: ${names.map(s => `## ${s}`).join(", ") || "none"})`);
  const section = name => sections.find(s => s.name === name)?.body ?? null;
  const filled = body => !!body && body.some(l => l.trim() !== "");

  const rec = section("Recommendation");
  let recommended = null;
  if (rec) {
    const r = rec.map(l => /^Recommended: ([A-Z]) — \S/.exec(l)).find(Boolean);
    if (!r) p.push("## Recommendation needs a line `Recommended: <letter> — <why>`");
    else if (Array.isArray(m.options) && !letters.includes(r[1])) p.push(`the recommendation ${r[1]} is not one of the options (${letters.join(", ")})`);
    else recommended = r[1];
    if (!rec.some(l => /^Options vary on: \S/.test(l))) p.push("## Recommendation needs a line `Options vary on: <axis>`");
  }

  const count = marker => text.split("\n").filter(l => l.trim() === marker).length;
  const gallery = section("Gallery");
  if (count(GALLERY_OPEN) !== 1 || count(GALLERY_CLOSE) !== 1) p.push(`the note needs exactly one ${GALLERY_OPEN} line and one ${GALLERY_CLOSE} line`);
  else if (gallery) {
    const open = gallery.findIndex(l => l.trim() === GALLERY_OPEN);
    const close = gallery.findIndex(l => l.trim() === GALLERY_CLOSE);
    if (open === -1 || close < open) p.push("the gallery block must sit inside ## Gallery, its opening line first");
    else if (!filled(gallery.slice(open + 1, close))) p.push("the gallery block is empty: run `gallery --status pending`");
  }

  const opts = section("Options");
  if (opts) {
    const blocks = optionBlocks(opts);
    const want = options.map(o => `${o.letter} — ${o.name}`);
    const got = blocks.map(b => b.heading);
    if (Array.isArray(m.options) && got.join("\n") !== want.join("\n")) p.push(`## Options must hold ### ${want.join(", ### ")}, as in the manifest (found: ${got.length ? `### ${got.join(", ### ")}` : "none"})`);
    for (const b of blocks) {
      const what = `option ${b.heading.split(" ")[0]}`;
      if (!b.body.some(l => l.trim() !== "" && !/^\s*(?:[-*+] |\d+\.\s)/.test(l))) p.push(`${what} needs a paragraph saying its idea`);
      for (const field of ["Uses", "New", "Trade-off"]) {
        const n = b.body.filter(l => new RegExp(`^- \\*\\*${field}\\*\\*: \\S`).test(l)).length;
        if (n !== 1) p.push(`${what} needs exactly one \`- **${field}**:\` line`);
      }
    }
  }
  if (sections.some(s => s.name === "Brief") && !filled(section("Brief"))) p.push("## Brief is empty");

  const answer = section("How to answer");
  if (answer) {
    const body = answer.join("\n");
    const hole = PLACEHOLDER.exec(body);
    if (hole) p.push(`## How to answer still holds the placeholder ${hole[0]}`);
    const link = /\[#(\d+)\]\(https:\/\/[^\s()<>]+\/issues\/(\d+)\)/.exec(body);
    if (!link || link[1] !== link[2]) p.push("## How to answer must link the plan's issue in full, as [#<n>](<repository URL>/issues/<n>)");
    if (recommended && Number.isInteger(m.step) && !body.includes(`\`/decide ${m.step} ${recommended}\``)) p.push(`## How to answer must offer \`/decide ${m.step} ${recommended}\`, the step and the recommendation`);
  }

  const decision = section(DECISION);
  if (decision && !filled(decision)) p.push(`## ${DECISION} is empty`);
  if (decision && m.decided === undefined) p.push(`the note has ## ${DECISION}, but the manifest has no decided`);
  if (!decision && m.decided !== undefined) p.push(`the manifest is decided, but the note has no ## ${DECISION}`);
  return p;
}

/** The problems with a parsed capture.json against a valid manifest; a `dir` also requires every listed image on disk there. */
export function checkCapture(capture, manifest, { dir = null } = {}) {
  try {
    return captureProblems(capture, manifest, dir);
  } catch {
    return [`it ${READ_FAILED}`];
  }
}

function captureProblems(capture, manifest, dir) {
  if (!isObject(capture)) return ["it is not a JSON object"];
  const p = [];
  unknownKeys(capture, ["status", "reason", "sha", "capturedAt", "images"], "it", p);
  if (capture.status !== "pass" && capture.status !== "fail") p.push("status must be pass or fail");
  if (capture.reason !== undefined && typeof capture.reason !== "string") p.push("reason must be text");
  if (typeof capture.sha !== "string" || !SHA.test(capture.sha)) p.push("sha must be a full 40-character commit hash");
  if (typeof capture.capturedAt !== "string" || !ISO.test(capture.capturedAt) || Number.isNaN(Date.parse(capture.capturedAt))) p.push("capturedAt must be an ISO 8601 time");
  const expected = new Set(imageJobs(manifest).map(j => j.file));
  const seen = new Set();
  if (!Array.isArray(capture.images)) p.push("images must be a list");
  for (const [k, img] of (Array.isArray(capture.images) ? capture.images : []).entries()) {
    if (!isObject(img)) {
      p.push(`image ${k + 1} is not an object`);
      continue;
    }
    unknownKeys(img, ["file", "quality", "clippedAt"], `image ${k + 1}`, p);
    if (typeof img.file !== "string" || !expected.has(img.file)) p.push(`image ${k + 1} is not one the manifest asks for`);
    else if (seen.has(img.file)) p.push(`${img.file} is listed twice`);
    else if (dir && !isFile(path.join(dir, img.file))) p.push(`${img.file} is not a file in the round`);
    seen.add(img.file);
    if (!Number.isInteger(img.quality) || img.quality < 1 || img.quality > 100) p.push(`image ${k + 1} quality must be a whole number from 1 to 100`);
    if (img.clippedAt !== undefined && (!Number.isInteger(img.clippedAt) || img.clippedAt < 1)) p.push(`image ${k + 1} clippedAt must be a positive whole number`);
  }
  if (capture.status === "pass") for (const f of expected) if (!seen.has(f)) p.push(`a passed capture is missing ${f}`);
  return p;
}

function readJson(file, label, problems) {
  if (!lstatOrNull(file)) return problems.push(`${label} is missing`), undefined;
  if (!isFile(file)) return problems.push(`${label} is not a regular file`), undefined;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return problems.push(`${label} is not valid JSON`), undefined;
  }
}

function requireDir(dir) {
  if (!lstatOrNull(dir)?.isDirectory()) throw new Error(`${dir} is not a directory`);
}

/** Every problem with the round in `dir`; throws when `dir` is not a directory. */
export function checkRound(dir) {
  requireDir(dir);
  const problems = [];
  const manifest = readJson(path.join(dir, MANIFEST), MANIFEST, problems);
  const manifestProblems = manifest === undefined ? null : checkManifest(manifest);
  if (manifestProblems) problems.push(...manifestProblems.map(x => `${MANIFEST}: ${x}`));
  const notePath = path.join(dir, NOTE);
  if (!isFile(notePath)) problems.push(`${NOTE} is missing or not a regular file`);
  else problems.push(...checkNote(fs.readFileSync(notePath, "utf8"), manifest).map(x => `${NOTE}: ${x}`));
  if (lstatOrNull(path.join(dir, CAPTURE)) && manifestProblems?.length === 0) {
    const capture = readJson(path.join(dir, CAPTURE), CAPTURE, problems);
    if (capture !== undefined) problems.push(...checkCapture(capture, manifest, { dir }).map(x => `${CAPTURE}: ${x}`));
  }
  return { ok: problems.length === 0, problems };
}

/**
 * A capture failure's reason as inert text: letters, digits, spaces and , ' - only, so no markdown, HTML, entity,
 * mention, issue reference or `scheme:` link survives. The fail line puts a period right after the reason, so a
 * trailing standalone `www` would become a `www.` autolink: it is dropped too.
 */
export function flattenReason(reason) {
  const kept = String(reason ?? "")
    .normalize("NFKC")
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[^A-Za-z0-9 ,'-]+/g, " ")
    .replace(/ +/g, " ")
    .trim();
  const clipped = kept.length > REASON_MAX ? kept.slice(0, REASON_MAX) : kept;
  let text = clipped.replace(/[ ,'-]+$/, "").replace(/^[ ,'-]+/, "");
  while (/(?:^|[^A-Za-z0-9])www$/i.test(text)) text = text.slice(0, -3).replace(/[ ,'-]+$/, "");
  return text || DEFAULT_REASON;
}

export function parseStatus(value) {
  if (value === "pending" || value === "pass" || value === "off") return { kind: value };
  if (typeof value === "string" && value.startsWith("fail:")) return { kind: "fail", reason: value.slice("fail:".length) };
  throw new UsageError(`--status must be pending, pass, fail:<reason> or off (got ${JSON.stringify(value ?? "")})`);
}

const withStop = text => (/[.!?]$/.test(text) ? text : `${text}.`);
const attr = text => text.replace(/&/g, "&amp;");

export function stamp(capturedAt, sha) {
  const d = new Date(capturedAt);
  const two = n => String(n).padStart(2, "0");
  return `Captured ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC from ${sha.slice(0, 7)}.`;
}

/** The gallery block's lines, both markers included, for a valid manifest; `capture` is required for pass. */
export function renderGallery(manifest, status, capture) {
  const out = [GALLERY_OPEN, ""];
  if (status.kind === "pending") out.push("Screenshots are added by CI after this step merges.");
  else if (status.kind === "off") out.push(`This project takes no screenshots. ${withStop(manifest.open)}`);
  else if (status.kind === "fail") out.push(`Screenshots failed: ${flattenReason(status.reason)}. ${withStop(manifest.open)}`);
  else {
    out.push(stamp(capture.capturedAt, capture.sha));
    const clips = new Map(capture.images.filter(i => i.clippedAt !== undefined).map(i => [i.file, i.clippedAt]));
    const clip = file => (clips.has(file) ? ` (clipped at ${clips.get(file)} px)` : "");
    const names = new Map(manifest.options.map(o => [o.letter, o.name]));
    for (const s of manifest.surfaces) {
      const jobs = imageJobs({ ...manifest, surfaces: [s] });
      const alt = j => `${s.title}, option ${j.letter} (${names.get(j.letter)}), ${j.width} px`;
      out.push("", `### ${s.title}`);
      const row = jobs.filter(j => j.width === ROW_WIDTH);
      if (row.length) out.push("", row.map(j => `<a href="${j.file}"><img src="${j.file}" alt="${attr(alt(j))}" width="300"></a>${clip(j.file)}`).join(" "));
      for (const j of jobs.filter(j => j.width !== ROW_WIDTH)) out.push("", `[![${alt(j)}](${j.file})](${j.file})${clip(j.file)}`);
    }
  }
  out.push("", GALLERY_CLOSE);
  return out;
}

/** Rewrites only the gallery block of the note in `dir`; returns whether the file changed. */
export function writeGallery(dir, status) {
  requireDir(dir);
  const problems = [];
  const manifest = readJson(path.join(dir, MANIFEST), MANIFEST, problems);
  if (manifest !== undefined) problems.push(...checkManifest(manifest).map(x => `${MANIFEST}: ${x}`));
  if (problems.length) throw new RoundError(`the gallery needs a valid manifest: ${problems.join("; ")}`);
  let capture = null;
  if (status.kind === "pass") {
    capture = readJson(path.join(dir, CAPTURE), CAPTURE, problems);
    if (capture !== undefined) problems.push(...checkCapture(capture, manifest, { dir }));
    if (capture?.status !== "pass") problems.push(`${CAPTURE} does not record a passed capture`);
    if (problems.length) throw new RoundError(`a pass gallery needs a passed capture: ${problems.join("; ")}`);
  }
  const notePath = path.join(dir, NOTE);
  if (!isFile(notePath)) throw new RoundError(`${NOTE} is missing or not a regular file`);
  const before = fs.readFileSync(notePath, "utf8");
  const lines = before.split("\n");
  const at = marker => lines.flatMap((l, k) => (l.trim() === marker ? [k] : []));
  const [open, close] = [at(GALLERY_OPEN), at(GALLERY_CLOSE)];
  if (open.length !== 1 || close.length !== 1 || close[0] < open[0]) throw new RoundError(`${NOTE} needs one ${GALLERY_OPEN} line before one ${GALLERY_CLOSE} line`);
  const after = [...lines.slice(0, open[0]), ...renderGallery(manifest, status, capture), ...lines.slice(close[0] + 1)].join("\n");
  if (after === before) return false;
  fs.writeFileSync(notePath, after);
  return true;
}

const problemRow = (dir, problem) => ({ dir, title: null, plan: null, step: null, options: [], surfaces: [], decided: null, problem });

function indexRow(abs, dir) {
  if (!lstatOrNull(path.join(abs, MANIFEST))) {
    if (lstatOrNull(path.join(abs, CANVAS)) && !lstatOrNull(path.join(abs, NOTE))) return null;
    return problemRow(dir, `has no ${MANIFEST}`);
  }
  const problems = [];
  const m = readJson(path.join(abs, MANIFEST), MANIFEST, problems);
  if (m !== undefined) problems.push(...checkManifest(m).map(x => `${MANIFEST}: ${x}`));
  if (!isFile(path.join(abs, NOTE))) problems.push(`has no ${NOTE}`);
  if (problems.length) return problemRow(dir, problems.length === 1 ? problems[0] : `${problems[0]}, and ${problems.length - 1} more: run check on it`);
  return {
    dir,
    title: m.title,
    plan: m.plan,
    step: m.step,
    options: m.options.map(o => ({ letter: o.letter, name: o.name })),
    surfaces: m.surfaces.map(s => ({ id: s.id, title: s.title, nav: s.nav ?? null, variants: { ...s.variants } })),
    decided: m.decided ?? null,
    problem: null,
  };
}

/** Every round under `roundsDir`, sorted by directory; `dir` is relative to `base`, in forward slashes. */
export function indexRounds(roundsDir, { base = process.cwd() } = {}) {
  const abs = path.resolve(roundsDir);
  const stat = lstatOrNull(abs);
  if (!stat) return { rounds: [] };
  if (!stat.isDirectory()) throw new Error(`${roundsDir} is not a directory`);
  const rel = name => toPosix(path.relative(base, path.join(abs, name)));
  const rounds = [];
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    if (e.isSymbolicLink()) rounds.push(problemRow(rel(e.name), "is a symbolic link, not a round directory"));
    else if (e.isDirectory()) rounds.push(indexRow(path.join(abs, e.name), rel(e.name)));
  }
  return { rounds: rounds.filter(Boolean).sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0)) };
}

/** Whether `rel` is a directory under `root` reached through real directories only, no symbolic link on the way. */
function isRealDir(root, rel) {
  let at = root;
  for (const segment of rel.split("/")) {
    at = path.join(at, segment);
    if (!lstatOrNull(at)?.isDirectory()) return false;
  }
  return true;
}

/** Why `rel` can't be a round directory under `root`, or null: a plain path of real directories holding the note and its manifest. */
function roundDirProblem(root, rel) {
  if (seePathProblem(rel) || rel.includes("\\")) return "is not a plain repository-relative path";
  if (!isRealDir(root, rel)) return "is not a directory in the repository, or is reached through a symbolic link";
  if (!isFile(path.join(root, rel, NOTE)) || !isFile(path.join(root, rel, MANIFEST))) return `does not hold ${NOTE} and ${MANIFEST} as regular files`;
  return null;
}

/** The round directories open escalations name with `see: <dir>/NOTE`, in plan order, each holding its manifest. */
export function pendingRounds(planText, { root = process.cwd() } = {}) {
  const dirs = [];
  for (const e of parseEscalations(planText)) {
    if (!e.open || e.see === null || seePathProblem(e.see) || path.posix.basename(e.see) !== NOTE) continue;
    const dir = path.posix.dirname(e.see);
    if (dir !== "." && !dirs.includes(dir) && !roundDirProblem(root, dir)) dirs.push(dir);
  }
  return dirs;
}

const readPlan = (root, plan) => fs.readFileSync(path.resolve(root, plan), "utf8");
const planRel = (root, plan) => toPosix(path.relative(root, path.resolve(root, plan)));

class Refusal extends Error {
  constructor(sentence, detail) {
    super(detail);
    this.sentence = sentence;
  }
}

const refuse = (sentence, detail) => {
  throw new Refusal(sentence, detail);
};

function readNoFollow(file, max) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    if (err.code === "ELOOP") return { link: true };
    if (err.code === "ENOENT") return { missing: true };
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { special: true };
    if (stat.size > max) return { size: stat.size };
    const bytes = Buffer.alloc(stat.size);
    let read = 0;
    while (read < stat.size) {
      const n = fs.readSync(fd, bytes, read, stat.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return { bytes: bytes.subarray(0, read) };
  } finally {
    fs.closeSync(fd);
  }
}

const isJpeg = b => b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff && b.at(-2) === 0xff && b.at(-1) === 0xd9;

/** The accepted files as `[{ name, bytes }]`, or a Refusal; reads the artifact only, writes nothing. */
function checkArtifact(round, artifactDir, { head, plan, root }) {
  const roundAbs = path.join(root, round);
  const why = roundDirProblem(root, round);
  if (why) refuse("the round's directory isn't a plain directory in the repository", `${round} ${why}`);
  if (!pendingRounds(readPlan(root, plan), { root }).includes(round)) refuse("the round isn't waiting on an open question in the plan", `${round} is not pending in ${plan}`);
  const problems = [];
  const manifest = readJson(path.join(roundAbs, MANIFEST), MANIFEST, problems);
  if (manifest !== undefined) problems.push(...checkManifest(manifest));
  if (problems.length) refuse("the round's manifest doesn't meet the round contract", problems.join("; "));
  if (manifest.plan !== planRel(root, plan)) refuse("the round belongs to another plan", `${MANIFEST} names ${manifest.plan}, not ${plan}`);
  if (manifest.decided !== undefined) refuse("the round has already been decided", `${MANIFEST} records option ${manifest.decided.option}`);

  if (!lstatOrNull(artifactDir)?.isDirectory()) refuse("the capture's folder for this round is missing or isn't a plain folder", `${artifactDir} is not a directory`);
  const wanted = new Set(imageJobs(manifest).map(j => j.file));
  const entries = fs.readdirSync(artifactDir, { withFileTypes: true });
  const images = entries.filter(e => e.name !== CAPTURE);
  if (images.length > MAX_IMAGES) refuse(`the capture holds more than ${MAX_IMAGES} images`, `${images.length} files besides ${CAPTURE}`);
  for (const e of entries) {
    if (e.isSymbolicLink()) refuse("the capture holds a symbolic link", `${e.name} is a symbolic link`);
    if (!e.isFile()) refuse("the capture holds something that isn't a regular file", `${e.name} is not a regular file`);
    if (e.name !== CAPTURE && !wanted.has(e.name)) refuse("the capture holds a file the round doesn't ask for", `${e.name} is not an image the manifest asks for`);
  }

  const record = readNoFollow(path.join(artifactDir, CAPTURE), MAX_CAPTURE_BYTES);
  if (record.missing) refuse("the capture has no record of what it took", `${CAPTURE} is missing`);
  if (record.link || record.special) refuse("the capture holds something that isn't a regular file", `${CAPTURE} is not a regular file`);
  if (record.size !== undefined) refuse("the capture's record is too large", `${CAPTURE} is ${record.size} bytes, over ${MAX_CAPTURE_BYTES}`);
  let capture;
  try {
    capture = JSON.parse(record.bytes.toString("utf8"));
  } catch {
    refuse("the capture's record isn't valid JSON", `${CAPTURE} is not valid JSON`);
  }
  const shape = checkCapture(capture, manifest, { dir: artifactDir });
  if (shape.length) refuse("the capture's record doesn't meet the round contract", shape.join("; "));
  if (capture.status !== "pass") refuse("the capture's record doesn't say it passed", `${CAPTURE} status is ${capture.status}`);
  if (capture.sha !== head) refuse("the capture was taken from another commit", `${CAPTURE} sha ${capture.sha} is not --head ${head}`);

  const files = [];
  for (const img of capture.images) {
    const got = readNoFollow(path.join(artifactDir, img.file), MAX_IMAGE_BYTES);
    if (got.link || got.special) refuse("the capture holds something that isn't a regular file", `${img.file} is not a regular file`);
    if (got.size !== undefined) refuse(`an image in the capture is over ${MAX_IMAGE_BYTES / 1024} KB`, `${img.file} is ${got.size} bytes`);
    if (!isJpeg(got.bytes)) refuse("an image in the capture isn't a JPEG", `${img.file} does not hold JPEG bytes`);
    files.push({ name: img.file, bytes: got.bytes });
  }
  const { status, sha, capturedAt, images: listed } = capture;
  files.push({ name: CAPTURE, bytes: Buffer.from(`${JSON.stringify({ status, sha, capturedAt, images: listed }, null, 2)}\n`) });
  for (const f of files) {
    const at = lstatOrNull(path.join(roundAbs, f.name));
    if (at && !at.isFile()) refuse("the round already holds a link or a folder where a captured file goes", `${round}/${f.name} is not a regular file`);
  }
  return files;
}

/**
 * Copies a checked capture artifact into a pending round: `{ ok: true, files }`, or `{ ok: false, sentence, detail }`
 * with the round untouched. `head` is the commit the caller checked out; the artifact never supplies it.
 */
export function acceptCapture(roundDir, artifactDir, { head, plan, root = process.cwd() }) {
  const round = String(roundDir).replace(/\/+$/, "");
  let files;
  try {
    files = checkArtifact(round, path.resolve(artifactDir), { head, plan, root: path.resolve(root) });
  } catch (err) {
    if (err instanceof Refusal) return { ok: false, sentence: err.sentence, detail: err.message };
    throw err;
  }
  const roundAbs = path.join(path.resolve(root), round);
  const stage = fs.mkdtempSync(path.join(roundAbs, ".accept-"));
  try {
    for (const f of files) fs.writeFileSync(path.join(stage, f.name), f.bytes, { flag: "wx" });
    for (const f of files) fs.renameSync(path.join(stage, f.name), path.join(roundAbs, f.name));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return { ok: true, files: files.map(f => f.name) };
}

/** The `### Decision (Step N) — Human: …` entries of the plan's Autonomous Decisions chapter, outside code fences. */
function humanDecisions(planText, step) {
  const { lines, chapters } = parsePlan(planText);
  const at = chapters.findIndex(c => c.key === "decisions");
  if (at === -1) return [];
  const end = at + 1 < chapters.length ? chapters[at + 1].line - 1 : lines.length;
  const found = [];
  let current = null;
  let fence = null;
  for (let i = chapters[at].line; i < end; i++) {
    const line = lines[i];
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && line.trim() === marker[1]) fence = null;
      continue;
    }
    if (fence) continue;
    const h = /^### Decision \(Step (\d+)\) — Human: (.*)$/.exec(line);
    if (h) {
      current = Number(h[1]) === step ? { said: h[2].trim(), fields: {} } : null;
      if (current) found.push(current);
    } else if (/^#{1,3} /.test(line) || line.trim() === "") current = null;
    else if (current) {
      const f = /^- \*\*(Escalation|Chosen|Decided by|Note)\*\*: (.*)$/.exec(line);
      if (f && current.fields[f[1]] === undefined) current.fields[f[1]] = f[2].trim();
    }
  }
  return found;
}

const flat = s => String(s ?? "").replace(/\s+/g, " ").trim();

/** `{ option, date, by, note }` for the round's answered question on `step`, cross-checked against its decision entry. */
export function roundDecision(planText, round, step) {
  const see = `${round}/${NOTE}`;
  const asked = parseEscalations(planText).filter(e => e.step === step && e.see === see);
  if (!asked.length) throw new RoundError(`no Step ${step} escalation names see: ${see}`);
  if (asked.some(e => e.open)) throw new RoundError(`Step ${step}'s design question is still open: answer it with /decide first`);
  const answered = asked.map(e => ({ e, m: DECIDED.exec(e.status ?? "") })).filter(x => x.m).at(-1);
  if (!answered) throw new RoundError(`Step ${step}'s design question carries no "decided <letter> by <who> (<date>)" status`);
  const [, option, by, date] = answered.m;
  const matches = humanDecisions(planText, step).filter(d => d.fields.Escalation === flat(answered.e.question) && d.fields.Chosen?.startsWith(`${option} — `) && d.fields["Decided by"]?.startsWith(`${by} on ${date},`));
  if (!matches.length) throw new RoundError(`the Autonomous Decisions chapter has no Step ${step} human decision matching ${option} by ${by} on ${date}`);
  if (matches.length > 1) throw new RoundError(`the Autonomous Decisions chapter has ${matches.length} Step ${step} human decisions matching ${option} by ${by} on ${date}; keep the one /decide wrote, then close again`);
  const [entry] = matches;
  const chosen = flat(answered.e.options.find(o => o.letter === option)?.text).slice(0, 200).trim();
  const note = entry.fields.Note !== undefined ? entry.fields.Note : entry.said === chosen ? "" : entry.said;
  return { option, date, by, note: flat(note) };
}

/** Writes the step's human decision into the round in `roundDir`: `## Decision` last in the note, `decided` in the manifest. */
export function closeRound(roundDir, { plan, step, root = process.cwd() }) {
  const base = path.resolve(root);
  const round = String(roundDir).replace(/\/+$/, "");
  const why = roundDirProblem(base, round);
  if (why) throw new RoundError(`${round} ${why}`);
  const abs = path.join(base, round);
  const { ok, problems } = checkRound(abs);
  if (!ok) throw new RoundError(`the round must pass check before it closes: ${problems.join("; ")}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(abs, MANIFEST), "utf8"));
  if (manifest.step !== step) throw new RoundError(`the round belongs to Step ${manifest.step}, not Step ${step}`);
  if (manifest.plan !== planRel(base, plan)) throw new RoundError(`the round belongs to ${manifest.plan}, not ${plan}`);
  const decided = roundDecision(readPlan(base, plan), round, step);
  const name = manifest.options.find(o => o.letter === decided.option)?.name;
  if (!name) throw new RoundError(`the decision picks ${decided.option}, which the round doesn't offer`);

  const before = fs.readFileSync(path.join(abs, NOTE), "utf8");
  const existing = parseNote(before).sections.find(s => s.name === DECISION);
  const kept = (existing ? before.split("\n").slice(0, existing.line).join("\n") : before).replace(/\s*$/, "");
  const by = decided.by.replace(/[[\]]/g, "\\$&");
  const section = [`## ${DECISION}`, "", `Chosen: ${decided.option} — ${name}. Decided by ${by} on ${decided.date}, through \`/decide\` on Step ${step}.`];
  if (decided.note) section.push("", `Note: ${decided.note}`);
  const note = `${kept}\n\n${section.join("\n")}\n`;
  const next = { ...manifest, decided };
  const after = [...checkManifest(next), ...checkNote(note, next)];
  if (after.length) throw new RoundError(`the decision can't be recorded in the round: ${after.join("; ")}`);
  const json = `${JSON.stringify(next, null, 2)}\n`;
  const changed = note !== before || json !== fs.readFileSync(path.join(abs, MANIFEST), "utf8");
  if (changed) {
    fs.writeFileSync(path.join(abs, NOTE), note);
    fs.writeFileSync(path.join(abs, MANIFEST), json);
  }
  return { changed, decided };
}

const COMMANDS = {
  check: { dirs: 1, flags: [] },
  gallery: { dirs: 1, flags: ["--status"] },
  index: { dirs: 1, flags: ["--out"] },
  pending: { dirs: 0, flags: ["--plan"], optional: ["--root"] },
  accept: { dirs: 2, flags: ["--head", "--plan"], optional: ["--root"] },
  close: { dirs: 1, flags: ["--plan", "--step"], optional: ["--root"] },
};

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!Object.hasOwn(COMMANDS, command ?? "")) throw new UsageError(command ? `unknown command or argument: ${command}` : "a command is required");
  const { dirs: wantDirs, flags, optional = [] } = COMMANDS[command];
  const opts = { command, dir: null, dirs: [], root: process.cwd() };
  for (let k = 0; k < rest.length; k++) {
    const a = rest[k];
    if (flags.includes(a) || optional.includes(a)) {
      const value = rest[++k];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${a} needs a value`);
      opts[a.slice(2)] = value;
    } else if (a.startsWith("-")) throw new UsageError(`unknown argument: ${a}`);
    else if (opts.dirs.length >= wantDirs) throw new UsageError(wantDirs === 1 ? `one directory at a time (got ${opts.dirs[0]} and ${a})` : `${command} takes ${wantDirs ? "two directories" : "no directory"} (got ${[...opts.dirs, a].join(", ")})`);
    else opts.dirs.push(a);
  }
  if (opts.dirs.length < wantDirs) throw new UsageError(wantDirs === 2 ? `${command} needs a round directory and an artifact directory` : `${command} needs a directory`);
  opts.dir = opts.dirs[0] ?? null;
  for (const f of flags) if (opts[f.slice(2)] === undefined) throw new UsageError(`${command} needs ${f}`);
  if (command === "gallery") opts.status = parseStatus(opts.status);
  if (command === "accept" && !SHA.test(opts.head)) throw new UsageError("--head must be a full 40-character lowercase commit hash");
  if (command === "close") {
    if (!/^[1-9]\d*$/.test(opts.step)) throw new UsageError("--step must be a positive whole number");
    opts.step = Number(opts.step);
  }
  return opts;
}

const UNCHECKED = "the capture couldn't be checked";
const escapeControls = s => String(s).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export function main(argv, { log, err: printErr } = { log: console.log, err: console.error }) {
  const out = { log, err: s => printErr(escapeControls(s)) };
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    out.err(`design-round: ${err.message}`);
    out.err(USAGE);
    if (argv[0] === "check") out.log("ROUND_INVALID");
    if (argv[0] === "accept") out.log(UNCHECKED);
    return 2;
  }
  try {
    if (opts.command === "check") {
      const { ok, problems } = checkRound(opts.dir);
      for (const x of problems) out.err(`design-round: ${opts.dir}: ${x}`);
      out.log(ok ? "ROUND_OK" : "ROUND_INVALID");
      return ok ? 0 : 1;
    }
    if (opts.command === "gallery") {
      const changed = writeGallery(opts.dir, opts.status);
      out.log(`design-round: gallery ${opts.status.kind} ${changed ? "written to" : "already in"} ${path.join(opts.dir, NOTE)}`);
      return 0;
    }
    if (opts.command === "pending") {
      out.log(JSON.stringify(pendingRounds(readPlan(opts.root, opts.plan), { root: opts.root })));
      return 0;
    }
    if (opts.command === "accept") {
      const result = acceptCapture(opts.dirs[0], opts.dirs[1], { head: opts.head, plan: opts.plan, root: opts.root });
      if (!result.ok) {
        out.err(`design-round: refused ${opts.dirs[0]}: ${result.detail}`);
        out.log(result.sentence);
        return 1;
      }
      out.err(`design-round: accepted ${result.files.length} file(s) into ${opts.dirs[0]}`);
      out.log("ACCEPTED");
      return 0;
    }
    if (opts.command === "close") {
      const { changed, decided } = closeRound(opts.dir, { plan: opts.plan, step: opts.step, root: opts.root });
      out.log(`design-round: ${opts.dir} ${changed ? "closed on" : "already closed on"} option ${decided.option}, decided by ${decided.by} on ${decided.date}`);
      return 0;
    }
    const index = indexRounds(opts.dir);
    fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
    fs.writeFileSync(opts.out, `${JSON.stringify(index, null, 2)}\n`);
    out.log(`design-round: ${index.rounds.length} round(s) written to ${opts.out}`);
    return 0;
  } catch (err) {
    out.err(`design-round: ${err.message}`);
    if (opts.command === "check") out.log("ROUND_INVALID");
    if (opts.command === "accept") out.log(UNCHECKED);
    return err instanceof RoundError ? 1 : 2;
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
