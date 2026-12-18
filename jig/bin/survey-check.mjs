#!/usr/bin/env node
/**
 * A design-system doc and its drift report, checked for structure and evidence; a human's doc guarded against a
 * survey — zero dependencies, node built-ins only.
 *
 *   node jig/bin/survey-check.mjs --system <doc> [--report <file>] [--min-families N]
 *                                 [--keep-human <ref> [--promote <Pattern>]...]
 *
 * Paths in the doc and the report are relative to the repository root. With a report, canonicals, component paths and
 * evidence are read at its `Surveyed at` commit; without one, in the working tree. `--keep-human` compares the doc
 * with its copy at `git merge-base <ref> HEAD` and refuses every change a survey may not make.
 * The last line is SURVEY_OK or SURVEY_INVALID. Exit codes: 0 ok, 1 invalid, 2 a usage or read error.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const FAMILIES = [
  "tables",
  "empty and state panels",
  "buttons",
  "status pills and badges",
  "page headers",
  "nav pills and tabs",
  "cards and panels",
  "form fields",
  "dialogs",
  "toasts and banners",
];
export const FIELDS = ["Family", "Canonical", "Status", "Signature", "Use when", "Not when", "Usage", "States", "Instances", "Set by"];
export const STATUSES = ["component", "reference", "pending"];
export const REQUIRED_SECTIONS = ["Tokens", "Components", "Patterns"];
export const RANKED_HEADER = ["Rank", "Pattern", "Variants", "Instances", "Evidence", "Proposal"];
export const UNCOVERED_HEADER = ["Pattern", "Family", "Instances", "Evidence", "Proposal"];
export const TOKEN_GAPS_HEADER = ["Token", "Instances", "Evidence", "Proposal"];
export const RECIPES_HEADER = ["Pattern", "Recipe", "Excludes"];
export const NOT_SURVEYED = "not surveyed yet";
export const NONE_YET = "none yet";

const SAFE_PATH = /^(?![-/])(?!.*(?:^|\/)(?:\.{1,2}|\.git)(?:\/|$))[A-Za-z0-9._@()[\]-]+(?:\/[A-Za-z0-9._@()[\]-]+)*$/;
const SAFE_REF = /^(?![-/])(?!.*\.\.)(?!.*\/\/)(?!.*(?:\/|\.lock)$)[A-Za-z0-9._/-]+$/;
const SHORT_SHA = /^[0-9a-f]{7,40}$/;
const SYMBOL = /^[A-Za-z_$][\w$]*$/;
const CANONICAL = /^`([^`]+)` `([^`]+)`$/;
const COUNT = /^(0|[1-9]\d*) \((0|[1-9]\d*) routes?\)$/;
const WHOLE = /^(0|[1-9]\d*)$/;
const LABEL = /^- \*\*([^*]+)\*\*:(.*)$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*$/;
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const NO_EVIDENCE = new Set(["", "-", "—", "–"]);
const USAGE = "usage: survey-check.mjs --system <doc> [--report <file>] [--min-families N] [--keep-human <ref> [--promote <Pattern>]...]";

class UsageError extends Error {}

const clip = (s, n = 60) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const quote = s => JSON.stringify(s);
const isHuman = p => /^human/.test(p.values["Set by"] ?? "");

/** `{ n, k }` for an `Instances` value in count form, null for anything else. */
export function parseCount(value) {
  const m = COUNT.exec(value ?? "");
  return m ? { n: Number(m[1]), k: Number(m[2]) } : null;
}

function countProblem(value) {
  const c = parseCount(value);
  if (!c) return `is ${quote(clip(value ?? ""))}, not "<n> (<k> routes)"`;
  if (c.n === 0 ? c.k !== 0 : c.k < 1 || c.k > c.n) return `is ${quote(value)}: routes must be 0 when the count is 0, otherwise from 1 to the count`;
  return null;
}

/**
 * The doc as line ranges: frontmatter, preamble, `##` sections and, under `## Patterns`, each `###` pattern with its
 * fields. A field runs from its `- **Label**:` line to the next `- **` line or heading; a fence hides both.
 */
export function parseDoc(text) {
  const lines = text.split("\n");
  let start = 0;
  let frontmatter = null;
  if (lines[0] === "---") {
    const close = lines.indexOf("---", 1);
    if (close > 0) {
      frontmatter = { start: 0, end: close + 1 };
      start = close + 1;
    }
  }
  const kinds = [];
  let fence = null;
  for (let k = 0; k < lines.length; k++) {
    const f = FENCE.exec(lines[k]);
    if (fence) {
      kinds.push("text");
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && lines[k].trim() === f[1]) fence = null;
      continue;
    }
    if (k >= start && f) {
      fence = f[1];
      kinds.push("text");
      continue;
    }
    const h = k >= start ? HEADING.exec(lines[k]) : null;
    kinds.push(h ? `h${h[1].length}` : k >= start && lines[k].startsWith("- **") ? "item" : "text");
  }

  const sections = [];
  for (let k = start; k < lines.length; k++) {
    if (kinds[k] !== "h2") continue;
    if (sections.length) sections.at(-1).end = k;
    sections.push({ name: HEADING.exec(lines[k])[2], start: k, end: lines.length });
  }
  const preamble = { start, end: sections.length ? sections[0].start : lines.length };

  const patterns = [];
  for (const s of sections.filter(x => x.name === "Patterns")) {
    for (let k = s.start + 1; k < s.end; k++) {
      if (kinds[k] !== "h3") continue;
      if (patterns.length && patterns.at(-1).section === s) patterns.at(-1).end = k;
      patterns.push({ name: HEADING.exec(lines[k])[2], section: s, start: k, end: s.end });
    }
  }
  for (const p of patterns) {
    p.items = [];
    let item = null;
    for (let k = p.start + 1; k < p.end; k++) {
      const kind = kinds[k];
      if (kind === "item" || /^h[1-6]$/.test(kind)) {
        const m = kind === "item" ? LABEL.exec(lines[k]) : null;
        item = { label: m ? m[1] : null, start: k, end: k + 1 };
        p.items.push(item);
      } else if (item) item.end = k + 1;
    }
    p.headEnd = p.items.length ? p.items[0].start : p.end;
    p.values = {};
    p.fields = [];
    for (const it of p.items) {
      let last = it.start;
      for (let k = it.start; k < it.end; k++) if (lines[k].trim() !== "") last = k;
      it.valueEnd = last + 1;
      if (!it.label) continue;
      const parts = [LABEL.exec(lines[it.start])[2], ...lines.slice(it.start + 1, it.valueEnd)];
      it.value = parts.map(s => s.trim()).filter(Boolean).join(" ");
      p.fields.push(it);
      if (!Object.hasOwn(p.values, it.label)) p.values[it.label] = it.value;
    }
  }
  return { lines, frontmatter, preamble, sections, patterns };
}

const sectionNamed = (doc, name) => doc.sections.find(s => s.name === name) ?? null;

/** Table cells, split on unescaped pipes, trimmed, with `\|` read as a pipe. */
export function cells(row) {
  const raw = rawCells(row);
  return raw.slice(1, -1).map(c => c.trim().replace(/\\\|/g, "|"));
}

function rawCells(row) {
  const out = [];
  let cur = "";
  for (let k = 0; k < row.length; k++) {
    if (row[k] === "\\" && row[k + 1] === "|") {
      cur += "\\|";
      k++;
    } else if (row[k] === "|") {
      out.push(cur);
      cur = "";
    } else cur += row[k];
  }
  out.push(cur);
  return out;
}

const isRow = line => line.trimStart().startsWith("|");
const isSeparator = line => /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(line);
const sameHeader = (row, header) => {
  const c = cells(row);
  return c.length === header.length && c.every((x, k) => x === header[k]);
};

/** The rows under the first header in `lines[from, to)` equal to `header`; null when there is none. */
function findTable(lines, header, from = 0, to = lines.length) {
  for (let k = from; k < to; k++) {
    if (!isRow(lines[k]) || !sameHeader(lines[k], header)) continue;
    if (!isSeparator(lines[k + 1] ?? "")) return { problem: `the table | ${header.join(" | ")} | has no separator row under its header`, rows: [] };
    const rows = [];
    for (let j = k + 2; j < to && isRow(lines[j]); j++) rows.push({ line: j + 1, cells: cells(lines[j]) });
    return { problem: null, rows };
  }
  return null;
}

function git(root, args) {
  const res = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return { code: res.status ?? 1, out: res.stdout ?? "" };
}

/** Reads repository files in the working tree (`sha` null) or at a commit, caching each. */
export function makeReader(root, sha = null) {
  const cache = new Map();
  return rel => {
    if (!SAFE_PATH.test(rel)) return { text: null, problem: `${quote(rel)} is not a plain relative path inside the repository` };
    if (cache.has(rel)) return cache.get(rel);
    let result;
    if (sha) {
      const type = git(root, ["cat-file", "-t", `${sha}:${rel}`]);
      result = type.code === 0 && type.out.trim() === "blob" ? { text: git(root, ["show", `${sha}:${rel}`]).out, problem: null } : { text: null, problem: `${rel} doesn't exist at ${sha.slice(0, 12)}` };
    } else {
      const abs = path.join(root, rel);
      let stat = null;
      try {
        stat = fs.lstatSync(abs);
      } catch {}
      result = stat?.isFile() ? { text: fs.readFileSync(abs, "utf8"), problem: null } : { text: null, problem: `${rel} doesn't exist or is not a regular file` };
    }
    cache.set(rel, result);
    return result;
  };
}

/** Whether `source` declares `symbol` as `export function`, `export const`, `export class` or `export default function`. */
export function declares(source, symbol) {
  if (!SYMBOL.test(symbol)) return false;
  const name = symbol.replace(/\$/g, "\\$");
  return new RegExp(`^export\\s+(?:(?:default\\s+)?(?:async\\s+)?function\\*?\\s+|const\\s+|class\\s+)${name}(?![\\w$])`, "m").test(source);
}

function patternProblems(p, seen, read) {
  const out = [];
  const at = `pattern ${quote(p.name)}`;
  if (seen.has(p.name)) out.push(`${at} appears twice`);
  seen.add(p.name);
  for (let k = p.start + 1; k < p.headEnd; k++) {
    if (p.lines[k].trim() !== "") {
      out.push(`${at} has text before its first field (line ${k + 1})`);
      break;
    }
  }
  for (const it of p.items) if (!it.label) out.push(`${at} has a line that is not one of its fields (line ${it.start + 1}: ${quote(clip(p.lines[it.start].trim()))})`);
  const labels = p.fields.map(f => f.label);
  for (const l of labels) if (!FIELDS.includes(l)) out.push(`${at} has an unknown field ${quote(l)}`);
  for (const l of FIELDS) {
    const count = labels.filter(x => x === l).length;
    if (count === 0) out.push(`${at} has no ${l} field`);
    else if (count > 1) out.push(`${at} has ${l} ${count} times`);
  }
  const known = labels.filter(l => FIELDS.includes(l));
  if (known.length === FIELDS.length && known.some((l, k) => l !== FIELDS[k])) out.push(`${at} has its fields out of order: they run ${FIELDS.join(", ")}`);

  const v = p.values;
  for (const l of FIELDS) if (Object.hasOwn(v, l) && v[l] === "") out.push(`${at} has an empty ${l}`);
  if (v.Family && !FAMILIES.includes(v.Family)) out.push(`${at} has the Family ${quote(v.Family)}, which is not one of: ${FAMILIES.join(", ")}`);
  if (v.Status && !STATUSES.includes(v.Status)) out.push(`${at} has the Status ${quote(v.Status)}, not one of ${STATUSES.join(", ")}`);
  if (v.Canonical) {
    const m = CANONICAL.exec(v.Canonical);
    if (v.Canonical === NONE_YET) {
      if (v.Status && v.Status !== "pending") out.push(`${at} has no canonical yet, so its Status must be pending`);
    } else if (!m) out.push(`${at} has the Canonical ${quote(clip(v.Canonical))}: it must be "none yet" or \`path\` \`Symbol\``);
    else {
      if (v.Status === "pending") out.push(`${at} names a canonical, so its Status must be reference or component`);
      const [, file, symbol] = m;
      const got = read(file);
      if (got.problem) out.push(`${at} has a dead canonical: ${got.problem}`);
      else if (got.text !== null && !declares(got.text, symbol)) out.push(`${at} has a dead canonical: ${file} doesn't export ${symbol} as a function, const or class`);
    }
  }
  if (v.Instances && v.Instances !== NOT_SURVEYED) {
    const problem = countProblem(v.Instances);
    if (problem) out.push(`${at} Instances ${problem}, or "${NOT_SURVEYED}"`);
  }
  return out;
}

/** The doc's structural and canonical problems, as plain sentences. */
export function checkDoc(doc, read) {
  const out = [];
  for (const name of REQUIRED_SECTIONS) {
    const count = doc.sections.filter(s => s.name === name).length;
    if (count === 0) out.push(`the doc has no ## ${name} section`);
    else if (count > 1) out.push(`the doc has ## ${name} ${count} times`);
  }
  const patterns = sectionNamed(doc, "Patterns");
  if (patterns && !doc.patterns.length) out.push("## Patterns holds no ### pattern");
  const seen = new Set();
  for (const p of doc.patterns) out.push(...patternProblems({ ...p, lines: doc.lines }, seen, read));

  const comp = sectionNamed(doc, "Components");
  if (comp) {
    const rows = doc.lines.slice(comp.start + 1, comp.end).filter(isRow);
    if (rows.length < 2 || !isSeparator(rows[1])) out.push("## Components is not a table with a header and a separator row");
    for (let k = comp.start + 1; k < comp.end; k++) {
      if (!isRow(doc.lines[k])) continue;
      for (const m of doc.lines[k].matchAll(/`([^`]+)`/g)) {
        if (!m[1].includes("/")) continue;
        const got = read(m[1]);
        if (got.problem) out.push(`## Components line ${k + 1} names a dead path: ${got.problem}`);
      }
    }
  }
  return out;
}

/** `[{ path, line, snippet }]` from an Evidence cell, or a problem; items are separated by `<br>`. */
export function parseEvidence(cell) {
  if (NO_EVIDENCE.has(cell.trim())) return { items: [], problem: null };
  const items = [];
  const parts = cell.split(/(\s*<br\s*\/?>\s*)/i);
  const head = /^(\S+):(\d+) "/;
  const merged = [parts[0]];
  for (let k = 1; k < parts.length; k += 2) {
    if (head.test(parts[k + 1])) merged.push(parts[k + 1]);
    else merged[merged.length - 1] += parts[k] + parts[k + 1];
  }
  for (const item of merged) {
    const m = /^(\S+):([1-9]\d*) "(.+)"$/.exec(item.trim());
    if (!m) return { items: [], problem: `${quote(clip(item.trim()))} is not path:line "snippet"` };
    items.push({ path: m[1], line: Number(m[2]), snippet: m[3] });
  }
  return { items, problem: null };
}

function evidenceProblems(cell, count, where, read) {
  const { items, problem } = parseEvidence(cell);
  if (problem) return [`${where}: ${problem}`];
  const out = [];
  if (count && count.n > 0 && !items.length) out.push(`${where} counts ${count.n} instances but cites no evidence`);
  for (const e of items) {
    const got = read(e.path);
    if (got.problem) out.push(`${where} cites a dead path: ${got.problem}`);
    if (got.text === null) continue;
    const line = got.text.split("\n")[e.line - 1];
    if (line === undefined) out.push(`${where} cites ${e.path}:${e.line}, past the end of the file`);
    else if (!line.replace(/\r$/, "").includes(e.snippet)) out.push(`${where} cites ${e.path}:${e.line}, which doesn't hold ${quote(clip(e.snippet))}`);
  }
  return out;
}

/** The report's `Surveyed at`, tables and the problems with their shape. */
export function parseReport(text) {
  const lines = text.split("\n");
  const doc = parseDoc(text);
  const problems = [];
  const shas = lines.map(l => /^Surveyed at:\s*`?([^`\s]*)`?\s*$/.exec(l)).filter(Boolean);
  if (shas.length !== 1) problems.push(shas.length ? "the report has more than one Surveyed at line" : "the report has no Surveyed at: <sha> line");
  const surveyedAt = shas.length === 1 ? shas[0][1] : null;

  const table = (header, section, required) => {
    const s = section ? sectionNamed(doc, section) : null;
    if (section && !s) {
      if (required) problems.push(`the report has no ## ${section} section`);
      return [];
    }
    const t = findTable(lines, header, s ? s.start : 0, s ? s.end : lines.length);
    if (!t) {
      problems.push(`${s ? `## ${section}` : "the report"} has no | ${header.join(" | ")} | table`);
      return [];
    }
    if (t.problem) problems.push(t.problem);
    for (const r of t.rows) if (r.cells.length !== header.length) problems.push(`line ${r.line} has ${r.cells.length} cells, not ${header.length}`);
    return t.rows.filter(r => r.cells.length === header.length);
  };
  return {
    surveyedAt,
    problems,
    ranked: table(RANKED_HEADER, null, true),
    uncovered: table(UNCOVERED_HEADER, "Uncovered patterns", false),
    tokenGaps: table(TOKEN_GAPS_HEADER, "Token gaps", false),
    recipes: table(RECIPES_HEADER, "Recipes", true),
  };
}

/** The report's problems against the doc; `read` reads at `Surveyed at`. */
export function checkReport(doc, report, read) {
  const out = [...report.problems];
  const byName = new Map(doc.patterns.map(p => [p.name, p]));
  const lower = new Set(doc.patterns.map(p => p.name.toLowerCase()));

  const ranked = new Map();
  report.ranked.forEach((r, k) => {
    const [rank, name, variants, instances, evidence] = r.cells;
    const where = `ranked row ${quote(clip(name, 40))} (line ${r.line})`;
    if (rank !== String(k + 1)) out.push(`${where} has the rank ${quote(rank)}: ranks run 1, 2, 3… with no gap`);
    const p = byName.get(name);
    if (!p) out.push(`${where} names no pattern in the doc; an app pattern the doc doesn't cover goes under ## Uncovered patterns`);
    else if (ranked.has(name)) out.push(`${where} ranks the pattern a second time`);
    ranked.set(name, r);
    const count = parseCount(instances);
    const problem = countProblem(instances);
    if (problem) out.push(`${where} Instances ${problem}`);
    if (!WHOLE.test(variants)) out.push(`${where} Variants is ${quote(clip(variants))}, not a whole number`);
    else if (count && !problem && (Number(variants) > count.n || (count.n > 0) !== (Number(variants) > 0))) out.push(`${where} Variants must be 0 when Instances is 0, otherwise from 1 to it`);
    if (p && count && !problem) {
      const docCount = parseCount(p.values.Instances);
      if (!docCount) out.push(`${where} is ranked, but the doc's Instances for it reads ${quote(clip(p.values.Instances ?? ""))}`);
      else if (count.n > docCount.n || count.k > docCount.k) out.push(`${where} counts ${instances} off the rule, more than the doc's ${p.values.Instances} in all`);
    }
    out.push(...evidenceProblems(evidence, problem ? null : count, where, read));
  });

  const uncovered = new Set();
  for (const r of report.uncovered) {
    const [name, family, instances, evidence] = r.cells;
    const where = `uncovered pattern ${quote(clip(name, 40))} (line ${r.line})`;
    if (!name) out.push(`${where} has no name`);
    if (lower.has(name.toLowerCase())) out.push(`${where} is a pattern in the doc; rank it instead`);
    if (uncovered.has(name)) out.push(`${where} appears twice`);
    uncovered.add(name);
    if (!FAMILIES.includes(family)) out.push(`${where} has the Family ${quote(clip(family))}, which is not one of the ten`);
    const problem = countProblem(instances);
    if (problem) out.push(`${where} Instances ${problem}`);
    out.push(...evidenceProblems(evidence, problem ? null : parseCount(instances), where, read));
  }

  for (const r of report.tokenGaps) {
    const [token, instances, evidence] = r.cells;
    const where = `token gap ${quote(clip(token, 40))} (line ${r.line})`;
    if (!token) out.push(`${where} names no token`);
    const problem = countProblem(instances);
    if (problem) out.push(`${where} Instances ${problem}`);
    out.push(...evidenceProblems(evidence, problem ? null : parseCount(instances), where, read));
  }

  const recipes = new Set();
  for (const r of report.recipes) {
    const [name, recipe] = r.cells;
    const where = `recipe ${quote(clip(name, 40))} (line ${r.line})`;
    if (!byName.has(name) && !uncovered.has(name)) out.push(`${where} names neither a doc pattern nor an uncovered one`);
    if (recipes.has(name)) out.push(`${where} appears twice`);
    recipes.add(name);
    if (!recipe) out.push(`${where} has no search`);
  }

  for (const p of doc.patterns) {
    if (!parseCount(p.values.Instances)) continue;
    if (!ranked.has(p.name)) out.push(`pattern ${quote(p.name)} has a count in the doc but no ranked row (a 0 is allowed)`);
    if (!recipes.has(p.name)) out.push(`pattern ${quote(p.name)} has a count in the doc but no ## Recipes row`);
  }
  return { problems: out, ranked: new Set(ranked.keys()) };
}

/** The families every pattern of which is counted and ranked, at least one with an instance. */
export function surveyedFamilies(doc, ranked) {
  return FAMILIES.filter(f => {
    const ps = doc.patterns.filter(p => p.values.Family === f);
    return ps.length > 0 && ps.every(p => parseCount(p.values.Instances) && ranked.has(p.name)) && ps.some(p => parseCount(p.values.Instances).n >= 1);
  });
}

const blankField = (lines, it) => [`- **${it.label}**:`, ...lines.slice(it.valueEnd, it.end)];

function setCell(row, column, value) {
  const raw = rawCells(row);
  if (column + 1 >= raw.length - 1) return row;
  raw[column + 1] = value;
  return raw.join("|");
}

/** The doc with the cells a survey may change blanked: `blank` maps a pattern to the field labels to blank. */
function normalise(doc, blank, pathRows) {
  const out = [];
  const byStart = new Map();
  for (const p of doc.patterns) for (const it of p.fields) if (blank(p).includes(it.label)) byStart.set(it.start, it);
  const comp = sectionNamed(doc, "Components");
  let columns = null;
  for (let k = 0; k < doc.lines.length; k++) {
    const it = byStart.get(k);
    if (it) {
      out.push(...blankField(doc.lines, it));
      k = it.end - 1;
      continue;
    }
    let line = doc.lines[k];
    if (comp && k > comp.start && k < comp.end && isRow(line)) {
      if (!columns) {
        const c = cells(line);
        columns = { path: c.indexOf("Path"), pattern: c.indexOf("Pattern") };
      } else if (columns.path >= 0 && columns.pattern >= 0 && pathRows.has(cells(line)[columns.pattern])) line = setCell(line, columns.path, " ");
    }
    out.push(line);
  }
  return out.join("\n");
}

/**
 * Drops the doc's `## Components` rows the base lacks, when the base's rows all appear in order and unchanged and each
 * new row sits in the table's own block with the header's cell count and names a component no base row names.
 */
function dropNewRows(docText, baseText) {
  const doc = parseDoc(docText);
  const base = parseDoc(baseText);
  const dc = sectionNamed(doc, "Components");
  const bc = sectionNamed(base, "Components");
  if (!dc || !bc) return docText;
  const baseRows = base.lines.slice(bc.start, bc.end).filter(isRow);
  let top = dc.start + 1;
  while (top < dc.end && !isRow(doc.lines[top])) top++;
  let bottom = top;
  while (bottom < dc.end && isRow(doc.lines[bottom])) bottom++;
  const width = top < dc.end ? cells(doc.lines[top]).length : -1;
  const named = new Set(baseRows.map(r => cells(r)[0]));
  const droppable = k => k >= top + 2 && k < bottom && cells(doc.lines[k]).length === width && !named.has(cells(doc.lines[k])[0]);
  const drop = new Set();
  let j = 0;
  for (let k = dc.start; k < dc.end; k++) {
    if (!isRow(doc.lines[k])) continue;
    if (j < baseRows.length && doc.lines[k] === baseRows[j]) j++;
    else if (droppable(k)) drop.add(k);
    else return docText;
  }
  if (j < baseRows.length) return docText;
  return doc.lines.filter((l, k) => !drop.has(k)).join("\n");
}

/** `[{ key, what, text }]` covering every line of a doc, keyed by section, pattern and field. */
function segments(text) {
  const doc = parseDoc(text);
  const out = [];
  const seen = new Map();
  const push = (key, what, start, end, extra = {}) => {
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    out.push({ key: n > 1 ? `${key}#${n}` : key, what, text: doc.lines.slice(start, end).join("\n"), ...extra });
  };
  if (doc.frontmatter) push("frontmatter", "the frontmatter", doc.frontmatter.start, doc.frontmatter.end);
  push("preamble", "the preamble before the first ## section", doc.preamble.start, doc.preamble.end);
  for (const s of doc.sections) {
    const ps = doc.patterns.filter(p => p.section === s);
    if (!ps.length) {
      push(`## ${s.name}`, `## ${s.name}`, s.start, s.end, { section: s.name });
      continue;
    }
    push(`## ${s.name}`, `## ${s.name}`, s.start, ps[0].start, { section: s.name });
    for (const p of ps) {
      const at = `pattern ${quote(p.name)}`;
      push(`### ${p.name}`, at, p.start, p.headEnd, { pattern: p.name });
      for (const it of p.items) {
        const label = it.label ?? clip(doc.lines[it.start].trim(), 40);
        push(`### ${p.name} / ${label}`, `${at} ${it.label ? `field ${it.label}` : `line ${quote(label)}`}`, it.start, it.end, { pattern: p.name, label: it.label, value: it.value });
      }
    }
  }
  return out;
}

function compare(baseText, docText, hint) {
  const a = segments(baseText);
  const b = segments(docText);
  const inA = new Map(a.map(s => [s.key, s]));
  const inB = new Map(b.map(s => [s.key, s]));
  const out = [];
  const gonePatterns = new Set(a.filter(s => s.key === `### ${s.pattern}` && !inB.has(s.key)).map(s => s.pattern));
  const newPatterns = new Set(b.filter(s => s.key === `### ${s.pattern}` && !inA.has(s.key)).map(s => s.pattern));
  for (const s of a) {
    if (inB.has(s.key)) continue;
    if (s.pattern && gonePatterns.has(s.pattern) && s.key !== `### ${s.pattern}`) continue;
    out.push(s.key === `### ${s.pattern}` ? `${s.what} was removed or renamed` : `${s.what} was removed`);
  }
  for (const s of b) {
    if (inA.has(s.key)) continue;
    if (s.pattern && newPatterns.has(s.pattern) && s.key !== `### ${s.pattern}`) continue;
    out.push(s.key === `### ${s.pattern}` ? `${s.what} was added; a pattern the doc doesn't cover goes under the report's ## Uncovered patterns` : `${s.what} was added`);
  }
  for (const s of b) {
    const base = inA.get(s.key);
    if (!base || base.text === s.text) continue;
    out.push(hint(base, s));
  }
  const common = a.filter(s => inB.has(s.key)).map(s => s.key);
  const order = b.filter(s => inA.has(s.key)).map(s => s.key);
  if (!out.length && common.some((k, n) => k !== order[n])) out.push("a section, pattern or field was moved");
  if (!out.length && baseText !== docText) out.push("the doc differs from the merge base");
  return out;
}

const UNREAD = () => ({ text: null, problem: null });

function gitOk(root, args) {
  const res = git(root, args);
  return res.code === 0 ? res.out.trim() : null;
}

/** The problems with the doc against its copy at `git merge-base <ref> HEAD`, the cells a survey may change set aside. */
export function keepHuman({ root, docRel, docText, ref, promote = [] }) {
  const missing = `${SAFE_REF.test(ref) ? ref : quote(ref)} isn't in this checkout. Fetch it first.`;
  if (!SAFE_REF.test(ref)) return [missing];
  const tip = gitOk(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!tip) return [missing];
  const base = gitOk(root, ["merge-base", tip, "HEAD"]);
  if (!base) return [`No merge base with ${ref}. Fetch the full history.`];
  const doc = parseDoc(docText);
  const known = new Set(doc.patterns.map(p => p.name));
  const unknown = promote.filter(n => !known.has(n));
  if (unknown.length) return unknown.map(n => `--promote ${quote(n)} names no pattern in the doc`);

  const type = gitOk(root, ["cat-file", "-t", `${base}:${docRel}`]);
  const baseText = type === "blob" ? git(root, ["show", `${base}:${docRel}`]).out : null;
  const baseDoc = baseText === null ? null : parseDoc(baseText);
  const baseHuman = baseDoc ? baseDoc.patterns.some(isHuman) : false;
  if (!baseHuman) {
    if (doc.patterns.some(isHuman)) return [`The doc at the merge base with ${ref} has no human pattern. Fetch ${ref} or pass the commit that holds the human doc.`];
    return [];
  }

  const basePatterns = new Map(baseDoc.patterns.map(p => [p.name, p]));
  const promoted = new Set(promote);
  const loose = new Set();
  const built = new Set();
  for (const p of doc.patterns) {
    const was = basePatterns.get(p.name);
    const canonical = CANONICAL.test(p.values.Canonical ?? "");
    const toReference = was && isHuman(was) && was.values.Canonical === NONE_YET && was.values.Status === "pending" && canonical && p.values.Status === "reference";
    const toComponent = promoted.has(p.name) && canonical && p.values.Status === "component";
    if (toReference || toComponent) loose.add(p.name);
    if (toComponent) built.add(p.name);
  }
  const blank = p => (loose.has(p.name) ? ["Instances", "Canonical", "Status"] : ["Instances"]);
  const baseNorm = normalise(baseDoc, blank, built);
  const docNorm = dropNewRows(normalise(doc, blank, built), baseNorm);

  return compare(baseNorm, docNorm, (was, now) => {
    if (was.section === "Components") return "## Components changed: a survey may only add rows inside the table, with the header's cells and a component no row names yet; it may not edit, remove or move one";
    if (was.label === "Status") {
      const from = basePatterns.get(was.pattern)?.values.Status;
      if (now.value === "component") return `${now.what} changed from ${from} to component, which needs --promote ${quote(was.pattern)} and a canonical`;
      return `${now.what} changed from ${from} to ${now.value}; a survey may only set reference, where the merge base reads none yet / pending`;
    }
    if (was.label === "Canonical") return `${now.what} changed; a survey may only set one where the merge base reads none yet / pending, with Status reference`;
    return `${now.what} changed`;
  });
}

export function parseArgs(argv) {
  const opts = { system: null, report: null, minFamilies: null, keepHuman: null, promote: [] };
  const single = { "--system": "system", "--report": "report", "--min-families": "minFamilies", "--keep-human": "keepHuman" };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (!Object.hasOwn(single, a) && a !== "--promote") throw new UsageError(`unknown argument: ${a}`);
    const value = argv[++k];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${a} needs a value`);
    if (a === "--promote") opts.promote.push(value);
    else if (opts[single[a]] !== null) throw new UsageError(`${a} is given twice`);
    else opts[single[a]] = value;
  }
  if (!opts.system) throw new UsageError("--system is required");
  if (opts.minFamilies !== null) {
    if (!opts.report) throw new UsageError("--min-families needs --report");
    if (!/^[1-9]\d*$/.test(opts.minFamilies)) throw new UsageError("--min-families needs a whole number of at least 1");
    opts.minFamilies = Number(opts.minFamilies);
  }
  if (opts.promote.length && !opts.keepHuman) throw new UsageError("--promote needs --keep-human");
  return opts;
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new Error(`can't read ${file}: ${err.code ?? err.message}`);
  }
}

/** Runs every check the options ask for; `{ problems, info }`. */
export function run(opts, cwd = process.cwd()) {
  const root = gitOk(cwd, ["rev-parse", "--show-toplevel"]) ?? cwd;
  const docText = readText(path.resolve(cwd, opts.system));
  const doc = parseDoc(docText);
  const problems = [];
  const info = [];
  const sys = opts.system;
  if (docText.includes("\r")) return { problems: [`${sys}: has Windows line endings (CRLF); save it with LF line endings`], info };
  let read = makeReader(root);
  let report = null;
  if (opts.report) {
    report = parseReport(readText(path.resolve(cwd, opts.report)));
    const sha = report.surveyedAt;
    read = UNREAD;
    if (sha !== null && !SHORT_SHA.test(sha)) report.problems.push(`Surveyed at ${quote(clip(sha))} is not a commit sha of 7 to 40 lowercase hex digits`);
    else if (sha !== null) {
      const found = gitOk(root, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
      if (!found) problems.push(`${opts.report}: Surveyed at ${sha} isn't in this checkout. Fetch the full history.`);
      else if (git(root, ["merge-base", "--is-ancestor", found, "HEAD"]).code !== 0) problems.push(`${opts.report}: Surveyed at ${sha} isn't in HEAD's history. Survey a commit this branch holds.`);
      else read = makeReader(root, found);
    }
  }
  problems.push(...checkDoc(doc, read).map(x => `${sys}: ${x}`));
  if (report) {
    const checked = checkReport(doc, report, read);
    problems.push(...checked.problems.map(x => `${opts.report}: ${x}`));
    const surveyed = surveyedFamilies(doc, checked.ranked);
    info.push(`${surveyed.length} of ${FAMILIES.length} families surveyed${surveyed.length ? `: ${surveyed.join(", ")}` : ""}`);
    if (opts.minFamilies !== null && surveyed.length < opts.minFamilies) problems.push(`${opts.report}: ${surveyed.length} families are surveyed, fewer than --min-families ${opts.minFamilies}`);
  }
  if (opts.keepHuman !== null) {
    const rel = path.relative(root, path.resolve(cwd, opts.system)).split(path.sep).join("/");
    if (!SAFE_PATH.test(rel)) problems.push(`--keep-human: ${sys} is not a plain path inside this repository`);
    else problems.push(...keepHuman({ root, docRel: rel, docText, ref: opts.keepHuman, promote: opts.promote }).map(x => `--keep-human ${opts.keepHuman}: ${x}`));
  }
  return { problems, info };
}

export function main(argv, out = { log: console.log, err: console.error }, cwd = process.cwd()) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    out.err(`survey-check: ${err.message}`);
    out.err(USAGE);
    out.log("SURVEY_INVALID");
    return 2;
  }
  try {
    const { problems, info } = run(opts, cwd);
    for (const x of problems) out.err(`survey-check: ${x}`);
    for (const x of info) out.log(`survey-check: ${x}`);
    out.log(problems.length ? "SURVEY_INVALID" : "SURVEY_OK");
    return problems.length ? 1 : 0;
  } catch (err) {
    out.err(`survey-check: ${err.message}`);
    out.log("SURVEY_INVALID");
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
