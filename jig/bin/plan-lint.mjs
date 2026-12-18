#!/usr/bin/env node
/**
 * Refuses a plan that cannot be graded — zero dependencies, node built-ins only.
 *
 *   node jig/bin/plan-lint.mjs <plan.md> [--root <dir>] [--legacy] [--format=text|json|verdict]
 *
 * `--root` (default: the plan's nearest ancestor holding jig.config.json or .git) resolves `live:` paths and
 * jig.config.json.
 *
 * DoD line grammar (inside `## Definition of Done`):
 *   - [ ] value|spec|regression|presence: `<cmd>` [⇒ `<literal>` | @ `<path>`] — <why> · step <N>
 *   - [ ] live: @ `<e2e spec path>` — <why> · step <N>
 *   - [ ] human: A<n> — <what>
 * Step field: `- **Depends on**: none | Step a, Step b`. Files are the backticked paths of `- **Files**:`
 * outside parentheses; `{a,b}` expands, `*`, `**`, `…`, `<name>` and a trailing `/` are wildcards.
 *
 * `--legacy` accepts a plan without a `## Definition of Done` chapter; every other rule still applies.
 *
 * Exit codes: 0 PLAN_OK, 1 PLAN_REFUSED, 2 usage, read or config error.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CONFIG_PATH, DEFAULTS, configValue, readConfigFile } from "./config-check.mjs";

export { CONFIG_PATH };
export const DEFAULT_MAX_STEPS = DEFAULTS["plan.maxSteps"];
export const KINDS = ["value", "spec", "regression", "presence", "live", "human"];

export const CHAPTERS = {
  dod: "## Definition of Done",
  steps: "## Phased steps",
  attended: "## Attended follow-up (human)",
  risks: "## Open risks / assumptions",
  escalations: "## Escalations",
  residuals: "## Residuals",
  decisions: "## Autonomous Decisions",
};

const STEP_LOOKALIKE = /^### Step [0-9]/;
const STEP_HEADING = /^### Step (\d+) — (\S.*?)(?: ✅ DONE \(\d{4}-\d{2}-\d{2}\))?$/;
const A_HEADING = /^### A(\d+)\b/;
const A_HEADING_SHAPE = /^### A(\d+) — \S/;
const FIELD = /^- \*\*([^*]+)\*\*:\s?(.*)$/;
const DEPENDS = /^(?:none|Step \d+(?:, Step \d+)*)$/;
const DOD_ITEM = /^- \[[ xX]\] /;
const DOD_HEAD = /^- \[[ xX]\] ([a-z]+): (.*)$/;
const DOD_COMMAND = /^`([^`]+)`(?: (⇒|@) `([^`]+)`)? — (\S.*?) · step (\d+)$/;
const DOD_LIVE = /^@ `([^`]+)` — (\S.*?) · step (\d+)$/;
const DOD_HUMAN = /^A(\d+) — (\S.*)$/;
const STEP_SUFFIX = / · step \d+$/;

function finding(rule, line, message) {
  return { rule, line, message };
}

function chapterKey(title) {
  for (const [key, heading] of Object.entries(CHAPTERS)) {
    if (key === "decisions" ? title.startsWith(heading) : title === heading) return key;
  }
  return null;
}

/** The code spans of a field value that sit outside parentheses (the parenthetical is a note, not a path). */
export function topLevelCodeSpans(text) {
  const spans = [];
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "`") {
      const end = text.indexOf("`", i + 1);
      if (end === -1) break;
      if (depth === 0) spans.push(text.slice(i + 1, end));
      i = end;
    } else if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
  }
  return spans;
}

export function expandBraces(spec) {
  const open = spec.indexOf("{");
  if (open === -1) return [spec];
  let depth = 0;
  for (let i = open; i < spec.length; i++) {
    if (spec[i] === "{") depth++;
    else if (spec[i] === "}" && --depth === 0) {
      const parts = [];
      let level = 0;
      let start = open + 1;
      for (let k = open + 1; k < i; k++) {
        if (spec[k] === "{") level++;
        else if (spec[k] === "}") level--;
        else if (spec[k] === "," && level === 0) {
          parts.push(spec.slice(start, k));
          start = k + 1;
        }
      }
      parts.push(spec.slice(start, i));
      const head = spec.slice(0, open);
      const tail = spec.slice(i + 1);
      return parts.flatMap(p => expandBraces(head + p + tail));
    }
  }
  return [spec];
}

/** The file paths a `**Files**` field names: top-level code spans that look like paths, braces expanded. */
export function filePaths(fieldText) {
  const out = [];
  for (const span of topLevelCodeSpans(fieldText)) {
    if (!span || /\s/.test(span) || span.startsWith("-") || span.startsWith("$")) continue;
    if (!span.includes("/") && !span.includes(".")) continue;
    for (const p of expandBraces(span)) {
      const norm = p.replace(/^\.\//, "").replace(/:\d+(?:-\d+)?$/, "");
      if (norm && !out.includes(norm)) out.push(norm);
    }
  }
  return out;
}

const WILDCARD = /\*|…|<[^>]*>|\?/;

function isPattern(p) {
  return WILDCARD.test(p) || p.endsWith("/");
}

function staticPrefix(p) {
  const m = WILDCARD.exec(p);
  return m ? p.slice(0, m.index) : p;
}

function patternRegex(p) {
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === "*" && p[i + 1] === "*") {
      re += ".*";
      i++;
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else if (ch === "…") re += ".*";
    else if (ch === "<") {
      const end = p.indexOf(">", i);
      if (end === -1) re += "<";
      else {
        re += "[^/]+";
        i = end;
      }
    } else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  if (p.endsWith("/")) re += ".*";
  return new RegExp(`^${re}$`);
}

/** Whether two Files entries can name the same path. Conservative when both are patterns. */
export function pathsOverlap(a, b) {
  if (a === b) return true;
  const pa = isPattern(a);
  const pb = isPattern(b);
  if (!pa && !pb) return b.startsWith(`${a}/`) || a.startsWith(`${b}/`);
  if (pa && !pb) return patternRegex(a).test(b);
  if (!pa && pb) return patternRegex(b).test(a);
  const sa = staticPrefix(a);
  const sb = staticPrefix(b);
  return sa.startsWith(sb) || sb.startsWith(sa);
}

export function parsePlan(text) {
  const lines = text.split(/\r?\n/);
  const chapters = [];
  const steps = [];
  const aTasks = [];
  const lookalikes = [];
  const malformedSteps = [];
  const dodLines = [];
  let chapter = null;
  let block = null;
  let field = null;
  let fence = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const lineNo = i + 1;
    if (STEP_LOOKALIKE.test(raw)) lookalikes.push({ line: lineNo, chapter: fence ? null : (chapter?.key ?? null), text: raw });
    const marker = /^\s*(`{3,}|~{3,})/.exec(raw);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && raw.trim() === marker[1]) fence = null;
      field = null;
      continue;
    }
    if (fence) continue;

    if (/^## /.test(raw)) {
      chapter = { title: raw.trimEnd(), key: chapterKey(raw.trimEnd()), line: lineNo };
      chapters.push(chapter);
      block = null;
      field = null;
      continue;
    }
    if (/^### /.test(raw)) {
      block = null;
      field = null;
      if (chapter?.key === "steps" && STEP_LOOKALIKE.test(raw)) {
        const m = STEP_HEADING.exec(raw.trimEnd());
        if (!m) {
          malformedSteps.push({ line: lineNo, text: raw });
          continue;
        }
        block = { n: Number(m[1]), title: m[2], line: lineNo, done: raw.includes("✅ DONE"), fields: {} };
        steps.push(block);
      } else if (A_HEADING.test(raw)) {
        const m = A_HEADING.exec(raw);
        block = { id: `A${m[1]}`, n: Number(m[1]), line: lineNo, shaped: A_HEADING_SHAPE.test(raw), chapter: chapter?.key ?? null, fields: {} };
        aTasks.push(block);
      }
      continue;
    }

    if (chapter?.key === "dod" && /^- /.test(raw)) dodLines.push({ line: lineNo, text: raw.trimEnd() });
    else if (chapter?.key === "dod" && /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]/.test(raw) && !/^ {4,}/.test(raw)) dodLines.push({ line: lineNo, text: raw.trimEnd(), offFormat: true });

    if (!block) continue;
    const f = FIELD.exec(raw);
    if (f) {
      field = { name: f[1].trim(), text: f[2], line: lineNo };
      if (!(field.name in block.fields)) block.fields[field.name] = field;
      else (block.duplicateFields ??= []).push(field);
    } else if (field && /^\s+\S/.test(raw)) field.text += ` ${raw.trim()}`;
    else if (raw.trim() === "" || /^\S/.test(raw)) field = null;
  }

  return { lines, chapters, steps, aTasks, lookalikes, malformedSteps, dodLines };
}

export function parseDodLine(text) {
  if (!DOD_ITEM.test(text)) return { error: "not a checkbox item (`- [ ] <kind>: …`)" };
  const head = DOD_HEAD.exec(text);
  if (!head) return { error: "missing `<kind>: ` after the checkbox" };
  const [, kind, rest] = head;
  if (!KINDS.includes(kind)) return { error: `unknown kind \`${kind}\` (expected ${KINDS.join("|")})` };
  if (kind === "human") {
    if (STEP_SUFFIX.test(rest)) return { error: "`human:` lines carry no `· step N` suffix (the A-task's **Verifies** maps it)" };
    const m = DOD_HUMAN.exec(rest);
    if (!m) return { error: "`human:` lines are `- [ ] human: A<n> — <what>`" };
    return { kind, task: `A${m[1]}`, why: m[2] };
  }
  if (kind === "live") {
    const m = DOD_LIVE.exec(rest);
    if (!m) return { error: "a `live:` line is `@` plus a backticked e2e spec path, then `— <why> · step <N>`, with no command" };
    return { kind, path: m[1], why: m[2], step: Number(m[3]) };
  }
  const m = DOD_COMMAND.exec(rest);
  if (!m) return { error: `a \`${kind}:\` line is a backticked command, optionally \`⇒\` or \`@\` plus a backticked operand, then \`— <why> · step <N>\`` };
  const [, command, op, operand, why, step] = m;
  const line = { kind, command, why, step: Number(step) };
  if (op === "⇒") line.expected = operand;
  if (op === "@") line.path = operand;
  if (kind === "value" && op !== "⇒") return { ...line, error: "a `value:` line needs `⇒` plus the backticked literal it must print" };
  if (kind === "spec" && op !== "@") return { ...line, error: "a `spec:` line needs `@` plus the backticked path of the test that pins the claim" };
  if (kind === "spec" && !command.includes(operand)) return { ...line, error: `a \`spec:\` command must run the file it names (\`${operand}\` is not in the command)` };
  if ((kind === "regression" || kind === "presence") && op === "@") return { ...line, error: `a \`${kind}:\` line takes no \`@ <path>\`` };
  return line;
}

function splitSegments(command) {
  const out = [];
  for (let seg of command.split(/&&|\|\||;|\|/)) {
    seg = seg.trim().replace(/^[({\s]+|[)}\s]+$/g, "").replace(/\s+/g, " ");
    const shell = /^(?:ba|z)?sh -c ['"]?(.*?)['"]?$/.exec(seg);
    if (shell) out.push(...splitSegments(shell[1]));
    else if (seg) out.push(seg);
  }
  return out;
}

const VALUE_FLAGS = /^(?:-t|--testNamePattern|--project|--config|-c|--dir|--root|-r|--reporter|--shard|--pool|--environment|--outputFile|--exclude|--bail|--retry|--maxWorkers|--minWorkers|--testTimeout|--mode)$/;

function cleanArgs(args) {
  const out = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (/^\d*[<>]+$|^&>>?$/.test(a)) k++;
    else if (/^\d*[<>&]/.test(a)) continue;
    else out.push(a);
  }
  return out;
}

function hasPositional(args) {
  const clean = cleanArgs(args);
  for (let k = 0; k < clean.length; k++) {
    const a = clean[k];
    if (a === "--") continue;
    if (a.startsWith("-")) {
      if (!a.includes("=") && VALUE_FLAGS.test(a)) k++;
    } else return true;
  }
  return false;
}

/**
 * The whole-tree verb a command runs, or null. Such a line grades the tree, not the claim it names.
 * Best-effort: it reads plain, `( … )` and `sh -c '…'` segments, not arbitrary shell indirection.
 */
export function wholeTreeVerb(command) {
  let elsewhere = false;
  for (const seg of splitSegments(command)) {
    const cd = /^cd (.+)$/.exec(seg);
    if (cd) {
      elsewhere = !/^(?:\.\/?|"\$\(git rev-parse --show-toplevel\)")$/.test(cd[1]);
      continue;
    }
    const words = seg.split(" ").filter(w => !/^[A-Z_][A-Z0-9_]*=/.test(w));
    if (words[0] === "npx") while (words[1]?.startsWith("-")) words.splice(1, 1);
    const s = cleanArgs(words).join(" ");
    if (/^npm run build(?:\s|$)/.test(s)) return "npm run build";
    const npmTest = /^npm (?:test|t|run test(?::run|:coverage)?)(?=\s|$)/.exec(s);
    if (npmTest && !hasPositional(s.slice(npmTest[0].length).trim().split(" ").filter(Boolean))) return npmTest[0];
    const tsc = /^(?:npx )?tsc(?:\s|$)/.test(s);
    const project = /(?:^|\s)(?:-p|--project|-b|--build)(?:\s+|=)(\S+)/.exec(s);
    if (tsc && !elsewhere && (!project || /^(?:\.\/)?(?:\.|tsconfig\.json)$/.test(project[1]))) return "npx tsc --noEmit";
    const vitest = /^(?:npx )?vitest(?: (?:run|related))?((?: \S+)*)$/.exec(s);
    if (vitest && !hasPositional((vitest[1] || "").trim().split(" ").filter(Boolean))) return "npx vitest run";
  }
  return null;
}

function readMaxSteps(root) {
  const value = configValue(readConfigFile(path.join(root, CONFIG_PATH)), "plan.maxSteps");
  if (!Number.isInteger(value) || value < 1) throw new Error(`${CONFIG_PATH} plan.maxSteps must be a positive integer`);
  return value;
}

function parseStepList(text) {
  return [...text.matchAll(/Step (\d+)/g)].map(m => Number(m[1]));
}

/** Best-effort edges from a malformed `Depends on` (`Steps 2, 3`, `Steps 6–8`), so one grammar finding does not cascade into overlap findings. */
export function lenientStepList(text) {
  const out = [];
  const body = text.replace(/\([^)]*\)/g, " ");
  for (const m of body.matchAll(/(?<!\b[A-Z][a-z]+ \d+ )\bSteps? (\d+(?:\s*(?:,|and|[–-])\s*\d+)*)/g)) {
    for (const part of m[1].split(/\s*(?:,|and)\s*/)) {
      const range = /^(\d+)\s*[–-]\s*(\d+)$/.exec(part);
      if (!range) out.push(Number(part));
      else for (let n = Number(range[1]); n <= Number(range[2]); n++) out.push(n);
    }
  }
  return [...new Set(out)];
}

export function findCycle(nodes, edges) {
  const state = new Map();
  const stack = [];
  const visit = n => {
    state.set(n, 1);
    stack.push(n);
    for (const d of edges.get(n) ?? []) {
      if (!nodes.has(d)) continue;
      if (state.get(d) === 1) return [...stack.slice(stack.indexOf(d)), d];
      if (!state.get(d)) {
        const c = visit(d);
        if (c) return c;
      }
    }
    stack.pop();
    state.set(n, 2);
    return null;
  };
  for (const n of [...nodes].sort((a, b) => a - b)) {
    if (!state.get(n)) {
      const c = visit(n);
      if (c) return c;
    }
  }
  return null;
}

function reachability(nodes, edges) {
  const reach = new Map();
  const walk = n => {
    if (reach.has(n)) return reach.get(n);
    const set = new Set();
    reach.set(n, set);
    for (const d of edges.get(n) ?? []) {
      if (!nodes.has(d)) continue;
      set.add(d);
      for (const x of walk(d)) set.add(x);
    }
    return set;
  };
  for (const n of nodes) walk(n);
  return reach;
}

/** Lints plan text. `root` resolves `live:` paths and jig.config.json. Returns `{ findings, steps, dod }`. */
export function lintPlan(text, { root = process.cwd(), legacy = false, maxSteps } = {}) {
  const plan = parsePlan(text);
  const findings = [];
  const limit = maxSteps ?? readMaxSteps(root);
  const byKey = new Map();

  for (const ch of plan.chapters) {
    if (!ch.key) continue;
    if (byKey.has(ch.key)) findings.push(finding("chapters", ch.line, `duplicate chapter \`${ch.title}\` (first at line ${byKey.get(ch.key).line})`));
    else byKey.set(ch.key, ch);
  }

  const stepsCh = byKey.get("steps");
  if (!stepsCh) findings.push(finding("chapters", 1, `missing \`${CHAPTERS.steps}\` chapter`));
  for (const key of ["risks", "residuals", "decisions"]) {
    if (!byKey.has(key)) findings.push(finding("chapters", plan.lines.length, `missing \`${CHAPTERS[key]}${key === "decisions" ? " …" : ""}\` chapter`));
  }

  const order = plan.chapters.map(c => c.key);
  const at = key => order.indexOf(key);
  const before = (a, b, why) => {
    if (at(a) !== -1 && at(b) !== -1 && at(a) > at(b)) findings.push(finding("chapters", byKey.get(a).line, why));
  };
  before("steps", "attended", `\`${CHAPTERS.attended}\` must come after \`${CHAPTERS.steps}\``);
  before("attended", "risks", `\`${CHAPTERS.attended}\` must come before \`${CHAPTERS.risks}\``);
  before("risks", "residuals", `\`${CHAPTERS.risks}\` must come before \`${CHAPTERS.residuals}\``);
  before("escalations", "residuals", `\`${CHAPTERS.escalations}\` must come before \`${CHAPTERS.residuals}\``);
  before("residuals", "decisions", `\`${CHAPTERS.residuals}\` must come before \`${CHAPTERS.decisions} …\``);
  if (byKey.has("residuals") && byKey.has("decisions")) {
    const last = plan.chapters.slice(-2).map(c => c.key);
    if (last[0] !== "residuals" || last[1] !== "decisions") {
      const offender = plan.chapters[plan.chapters.length - 1];
      findings.push(finding("chapters", offender.line, `\`${CHAPTERS.residuals}\` then \`${CHAPTERS.decisions} …\` must be the last two chapters (found \`${offender.title}\` last)`));
    }
  }

  for (const l of plan.lookalikes) {
    if (l.chapter !== "steps") findings.push(finding("step-headings", l.line, `\`### Step <digit>\` heading outside \`${CHAPTERS.steps}\` inflates the loop's step count: ${l.text.trim()}`));
  }
  for (const m of plan.malformedSteps) {
    findings.push(finding("step-headings", m.line, `step heading must be \`### Step N — Title\` (optionally \`✅ DONE (YYYY-MM-DD)\`): ${m.text.trim()}`));
  }

  const steps = plan.steps;
  const stepNums = new Set(steps.map(s => s.n));
  steps.forEach((s, i) => {
    if (s.n !== i + 1) findings.push(finding("step-headings", s.line, `steps must be numbered contiguously from 1: expected Step ${i + 1}, found Step ${s.n}`));
  });
  if (stepsCh && !steps.length) findings.push(finding("step-headings", stepsCh.line, "the steps chapter has no `### Step N — Title` heading"));
  if (steps.length > limit) findings.push(finding("max-steps", steps[limit].line, `${steps.length} steps exceed plan.maxSteps (${limit}) — split the plan`));

  const edges = new Map();
  const files = new Map();
  for (const s of steps) {
    for (const dup of s.duplicateFields ?? []) findings.push(finding("step-fields", dup.line, `Step ${s.n} repeats the **${dup.name}** field`));
    const dep = s.fields["Depends on"];
    if (!dep) {
      findings.push(finding("depends-on", s.line, `Step ${s.n} has no \`- **Depends on**: none | Step a, Step b\` field`));
      edges.set(s.n, []);
    } else {
      const value = dep.text.trim();
      if (!DEPENDS.test(value)) findings.push(finding("depends-on", dep.line, `Step ${s.n} **Depends on** must be \`none\` or \`Step a, Step b\`, found: ${value}`));
      const deps = DEPENDS.test(value) ? parseStepList(value) : lenientStepList(value);
      for (const d of deps) {
        if (!stepNums.has(d)) findings.push(finding("depends-on", dep.line, `Step ${s.n} depends on Step ${d}, which does not exist`));
        if (d === s.n) findings.push(finding("dag", dep.line, `Step ${s.n} depends on itself`));
        else if (d > s.n && stepNums.has(d)) findings.push(finding("dag", dep.line, `Step ${s.n} depends on the later Step ${d} — the sequential loop runs steps in number order; renumber them`));
      }
      edges.set(s.n, deps.filter(d => d !== s.n));
    }
    const filesField = s.fields.Files;
    if (!filesField) findings.push(finding("files", s.line, `Step ${s.n} has no \`- **Files**:\` field`));
    files.set(s.n, filesField ? filePaths(filesField.text) : []);
    if (filesField && !files.get(s.n).length) findings.push(finding("files", filesField.line, `Step ${s.n} **Files** names no backticked path outside parentheses`));
  }

  const cycle = findCycle(stepNums, edges);
  if (cycle) findings.push(finding("dag", steps.find(s => s.n === cycle[0]).line, `dependency cycle: ${cycle.map(n => `Step ${n}`).join(" → ")}`));
  else {
    const reach = reachability(stepNums, edges);
    for (let i = 0; i < steps.length; i++) {
      for (let j = i + 1; j < steps.length; j++) {
        const a = steps[i].n;
        const b = steps[j].n;
        if (reach.get(a).has(b) || reach.get(b).has(a)) continue;
        const shared = [];
        for (const fa of files.get(a)) for (const fb of files.get(b)) if (pathsOverlap(fa, fb)) shared.push(fa === fb ? fa : `${fa} ~ ${fb}`);
        if (shared.length) {
          findings.push(finding("files-overlap", steps[j].line, `Step ${a} and Step ${b} have no dependency path but share ${shared.map(p => `\`${p}\``).join(", ")} — add a \`Depends on\` edge or split the files`));
        }
      }
    }
  }

  const tasks = new Map();
  plan.aTasks.forEach((t, i) => {
    if (t.chapter !== "attended") findings.push(finding("attended", t.line, `\`### ${t.id}\` sits outside \`${CHAPTERS.attended}\``));
    if (!t.shaped) findings.push(finding("attended", t.line, `A-task heading must be \`### A<n> — Title\``));
    if (t.n !== i + 1) findings.push(finding("attended", t.line, `A-tasks must be numbered contiguously from A1: expected A${i + 1}, found ${t.id}`));
    tasks.set(t.id, t);
  });
  const pointers = new Map();
  for (const s of steps) {
    const ptr = s.fields["Attended follow-up"];
    if (!ptr) continue;
    const ids = [...ptr.text.matchAll(/\bA(\d+)\b/g)].map(m => `A${m[1]}`);
    pointers.set(s.n, new Set(ids));
    for (const id of ids) if (!tasks.has(id)) findings.push(finding("attended", ptr.line, `Step ${s.n} points at ${id}, which is not a task under \`${CHAPTERS.attended}\``));
  }
  for (const t of plan.aTasks) {
    const verifies = t.fields.Verifies;
    if (!verifies || /^no step\b/i.test(verifies.text.trim())) continue;
    for (const n of lenientStepList(verifies.text)) {
      if (!stepNums.has(n)) findings.push(finding("attended", verifies.line, `${t.id} verifies Step ${n}, which does not exist`));
      else if (!pointers.get(n)?.has(t.id)) findings.push(finding("attended", verifies.line, `${t.id} verifies Step ${n}, but Step ${n} has no \`**Attended follow-up**: ${t.id}\` pointer`));
    }
  }

  const dod = [];
  const dodCh = byKey.get("dod");
  if (!dodCh) {
    if (!legacy) findings.push(finding("dod", 1, `missing \`${CHAPTERS.dod}\` chapter (pass --legacy for a plan written before the contract)`));
  } else {
    for (const l of plan.dodLines) {
      if (l.offFormat) {
        findings.push(finding("dod-grammar", l.line, "a DoD item starts at column 0 with `- [ ] ` — this one would be skipped by the grader"));
        continue;
      }
      const parsed = parseDodLine(l.text);
      if (parsed.error) {
        findings.push(finding("dod-grammar", l.line, parsed.error));
        continue;
      }
      dod.push({ ...parsed, line: l.line });
      if (parsed.step !== undefined && !stepNums.has(parsed.step)) findings.push(finding("dod-step", l.line, `\`· step ${parsed.step}\` names no numbered step`));
      if ((parsed.kind === "value" || parsed.kind === "spec") && parsed.command) {
        const verb = wholeTreeVerb(parsed.command);
        if (verb) findings.push(finding("whole-tree", l.line, `a \`${parsed.kind}:\` line cannot be carried by the whole-tree verb \`${verb}\` — name the file or check that witnesses the claim`));
      }
      if (parsed.kind === "live") {
        const abs = path.resolve(root, parsed.path);
        const inside = abs === root || abs.startsWith(root + path.sep);
        if (!inside || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) findings.push(finding("live-path", l.line, `\`live:\` spec \`${parsed.path}\` is not a file in the repository`));
      }
      if (parsed.kind === "human" && !tasks.has(parsed.task)) findings.push(finding("human-task", l.line, `\`human:\` line names ${parsed.task}, which is not a task under \`${CHAPTERS.attended}\``));
    }
    if (!dod.some(d => d.kind === "value" || d.kind === "spec")) findings.push(finding("dod", dodCh.line, "the DoD has no `value:` or `spec:` line — nothing witnesses the plan's claims"));
    const owned = new Set(dod.filter(d => d.step !== undefined).map(d => d.step));
    for (const s of steps) if (!owned.has(s.n)) findings.push(finding("dod-step", s.line, `Step ${s.n} owns no DoD line (\`· step ${s.n}\`)`));
  }
  if ((dod.some(d => d.kind === "human") || pointers.size) && !byKey.has("attended")) {
    findings.push(finding("chapters", plan.lines.length, `A-tasks are referenced but \`${CHAPTERS.attended}\` is missing`));
  }

  findings.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  return {
    findings,
    steps: steps.map(s => ({ n: s.n, title: s.title, line: s.line, done: s.done, dependsOn: edges.get(s.n) ?? [], files: files.get(s.n) ?? [] })),
    dod,
  };
}

/** The nearest ancestor holding jig.config.json or .git, else the current directory. */
export function findRoot(start) {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, CONFIG_PATH)) || fs.existsSync(path.join(dir, ".git"))) return dir;
    if (path.dirname(dir) === dir) return process.cwd();
  }
}

export function parseArgs(argv) {
  const opts = { plan: null, root: null, legacy: false, format: "text" };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === "--legacy") opts.legacy = true;
    else if (a.startsWith("--format=")) {
      opts.format = a.slice("--format=".length);
      if (!["text", "json", "verdict"].includes(opts.format)) throw new Error(`unknown format: ${opts.format}`);
    } else if (a === "--root") {
      const value = argv[++k];
      if (!value || value.startsWith("--")) throw new Error(`${a} needs a value`);
      opts.root = path.resolve(value);
    } else if (a.startsWith("-")) throw new Error(`unknown argument: ${a}`);
    else if (opts.plan) throw new Error(`one plan at a time (got ${opts.plan} and ${a})`);
    else opts.plan = a;
  }
  if (!opts.plan) throw new Error("usage: plan-lint.mjs <plan.md> [--root <dir>] [--legacy] [--format=text|json|verdict]");
  return opts;
}

export function main(argv, out = { log: console.log, err: console.error }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    out.err(`plan-lint: ${err.message}`);
    return 2;
  }
  const planPath = path.resolve(opts.plan);
  const root = opts.root ?? findRoot(path.dirname(planPath));
  let result;
  try {
    result = lintPlan(fs.readFileSync(planPath, "utf8"), { root, legacy: opts.legacy });
  } catch (err) {
    const message = err.code === "ENOENT" ? `${opts.plan} not found` : err.message;
    out.err(`plan-lint: ${message}`);
    if (opts.format === "verdict") out.log("PLAN_ERROR");
    if (opts.format === "json") out.log(JSON.stringify({ plan: opts.plan, legacy: opts.legacy, verdict: "PLAN_ERROR", error: message }, null, 2));
    return 2;
  }
  const verdict = result.findings.length ? "PLAN_REFUSED" : "PLAN_OK";
  if (opts.format === "json") {
    out.log(JSON.stringify({ plan: opts.plan, legacy: opts.legacy, verdict, findings: result.findings }, null, 2));
  } else {
    for (const f of result.findings) out.err(`${opts.plan}:${f.line}: [${f.rule}] ${f.message}`);
    if (opts.format === "verdict") out.log(verdict);
    else out.log(verdict === "PLAN_OK" ? `plan-lint: ${opts.plan} is a gradable contract` : `plan-lint: ${result.findings.length} finding(s) — ${opts.plan} refused`);
  }
  return result.findings.length ? 1 : 0;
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
