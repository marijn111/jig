#!/usr/bin/env node
/**
 * Names the plan a pull request implements — zero dependencies, node built-ins only.
 *
 *   node jig/bin/plan-from-pr.mjs [--root <dir>] [--config <file>] [--body-env <VAR> | --body-file <file>]
 *     [--branch <name>] [--format=path|json]
 *   node jig/bin/plan-from-pr.mjs [--root <dir>] [--config <file>] --changed-files <file> [--format=path|json]
 *   node jig/bin/plan-from-pr.mjs [--root <dir>] [--config <file>] --print-dir
 *
 * Read in order, first hit wins:
 *   1. `Plan for #N` in the body → the one plan under the plans directory whose `**Issue**:` field lists #N.
 *   2. A closing keyword (`Closes`, `Fixes`, `Resolves` and their tenses) before `#N`, the same way.
 *   3. The branch `anvil/<slug>`, `anvil/<slug>-s<N>` (a graph worker's branch) or `forge/<slug>`
 *      → `<plans dir>/<slug>.md`, when that file exists.
 * A `Plan for #N` that resolves to no plan, or to several, is an error when nothing else names one: the
 * author asked for a grade, so a silent skip would read as a pass.
 * `--changed-files` judges a plan-only change instead: one `<status>\t<path>` line per changed file, as the
 * pull-request files API reports it. It names the plan when exactly one path is listed, its status is `added`
 * (or `A`), and it is a `.md` directly under the plans directory whose name is a slug. It reads no plan file, so
 * it judges a plan the checkout does not have yet.
 * The plans directory is jig.config.json `plan.dir` (`--config` reads another copy, such as the base
 * branch's), else config-check's default. The body is read from an
 * environment variable or a file, never from an argument, so CI never interpolates it into a shell line.
 *
 * Output: the plan path (root-relative), or nothing when the PR names no plan. `--format=json` prints
 * `{ plan, source, notes, error }`. Exit codes: 0 resolved, 3 no plan named, 2 an unresolvable `Plan for`,
 * an unreadable or malformed changed-files list, usage or config error.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CONFIG_PATH, configValue, readConfigFile } from "./config-check.mjs";

export const EXIT = { RESOLVED: 0, NONE: 3, ERROR: 2 };

const ISSUE_REF = /\b(plan\s+for|close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b/gi;
const ISSUE_FIELD = /\*\*Issue\*\*\s*:\s*([^|\n]*)/;
const SLUG = /^[a-z0-9][a-z0-9._-]*$/i;
const HEADER_LINES = 20;
const ADDED = new Set(["added", "A"]);

export function planDir(root, configFile = path.join(root, CONFIG_PATH)) {
  const dir = configValue(readConfigFile(configFile), "plan.dir");
  if (typeof dir !== "string" || !dir || path.isAbsolute(dir) || path.normalize(dir).split(path.sep).includes("..")) {
    throw new Error(`${CONFIG_PATH} plan.dir must be a relative directory inside the repository`);
  }
  return dir.replace(/\/+$/, "");
}

/** Issue numbers the body points at, `Plan for` references first, then in order of appearance, without repeats. */
export function issueRefs(body) {
  const refs = [...(body ?? "").matchAll(ISSUE_REF)].map(m => ({ issue: Number(m[2]), planFor: /^plan/i.test(m[1]) }));
  const seen = new Map();
  for (const ref of [...refs.filter(r => r.planFor), ...refs.filter(r => !r.planFor)]) {
    if (!seen.has(ref.issue)) seen.set(ref.issue, ref);
  }
  return [...seen.values()];
}

/** Every plan under `dir` whose header `**Issue**:` field lists `#issue`. */
export function plansForIssue(root, dir, issue) {
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) return [];
  const hits = [];
  for (const name of fs.readdirSync(abs).sort()) {
    if (!name.endsWith(".md")) continue;
    const file = path.join(abs, name);
    if (!fs.statSync(file).isFile()) continue;
    const header = fs.readFileSync(file, "utf8").split(/\r?\n/, HEADER_LINES).join("\n");
    const field = ISSUE_FIELD.exec(header);
    if (field && [...field[1].matchAll(/#(\d+)\b/g)].some(m => Number(m[1]) === issue)) hits.push(`${dir}/${name}`);
  }
  return hits;
}

/** Candidate slugs for a branch name, most specific first. */
export function branchSlugs(branch) {
  const m = /^(?:refs\/heads\/)?(?:anvil|forge)\/([^/]+)$/.exec(branch ?? "");
  if (!m || !SLUG.test(m[1])) return [];
  const slugs = [m[1]];
  const worker = /^(.+)-s\d+$/.exec(m[1]);
  if (worker && /^anvil\//.test(branch.replace(/^refs\/heads\//, ""))) slugs.push(worker[1]);
  return slugs;
}

export function resolvePlan({ root, body = "", branch = "", config = undefined }) {
  const dir = planDir(root, config);
  const notes = [];
  const unresolved = [];
  for (const { issue, planFor } of issueRefs(body)) {
    const hits = plansForIssue(root, dir, issue);
    if (hits.length === 1) return { plan: hits[0], source: `body #${issue}`, notes, error: null };
    const note = hits.length > 1 ? `#${issue} is claimed by ${hits.length} plans (${hits.join(", ")})` : `#${issue} names no plan under ${dir}/`;
    notes.push(note);
    if (planFor) unresolved.push(`Plan for ${note}`);
  }
  for (const slug of branchSlugs(branch)) {
    const rel = `${dir}/${slug}.md`;
    if (fs.existsSync(path.join(root, rel)) && fs.statSync(path.join(root, rel)).isFile()) return { plan: rel, source: `branch ${branch}`, notes, error: null };
  }
  if (branch && !branchSlugs(branch).length) notes.push(`branch ${branch} is not anvil/<slug> or forge/<slug>`);
  else if (branch) notes.push(`branch ${branch} names no plan under ${dir}/`);
  return { plan: null, source: null, notes, error: unresolved.length ? unresolved.join("; ") : null };
}

/** `{ status, path }` per line of a `<status>\t<path>` list; throws on a line that is not one. */
export function parseChangedFiles(text) {
  const changes = [];
  text.split("\n").forEach((raw, k) => {
    const line = raw.replace(/\r$/, "");
    if (line === "") return;
    const tab = line.indexOf("\t");
    if (tab <= 0 || tab === line.length - 1) throw new Error(`changed files line ${k + 1} is not <status>\\t<path>`);
    changes.push({ status: line.slice(0, tab), path: line.slice(tab + 1) });
  });
  return changes;
}

/**
 * The plan a plan-only change adds: its one changed path, added, a slug-named `.md` directly under the plans directory.
 * @param {{ root: string, changes: Array<{ status: string, path: string }>, config?: string }} args
 */
export function planFromChanges({ root, changes, config = undefined }) {
  const dir = planDir(root, config);
  const none = note => ({ plan: null, source: null, notes: [note], error: null });
  if (changes.length !== 1) return none(`${changes.length} changed files, not one added plan`);
  const [{ status, path: file }] = changes;
  if (!ADDED.has(status)) return none(`${file} is ${status}, not added`);
  const name = path.posix.basename(file);
  if (path.posix.dirname(file) !== dir || !name.endsWith(".md") || !SLUG.test(name.slice(0, -".md".length))) return none(`${file} is not a plan directly under ${dir}/`);
  return { plan: file, source: "changed files", notes: [], error: null };
}

export function parseArgs(argv, env = process.env) {
  const opts = { root: process.cwd(), config: undefined, body: "", branch: "", format: "path", printDir: false, changedFiles: null };
  let bodySources = 0;
  const value = (a, k) => {
    const v = argv[k];
    if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
    return v;
  };
  for (let k = 0; k < argv.length; k++) {
    let a = argv[k];
    let inline = null;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq !== -1) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const take = () => inline ?? value(a, ++k);
    if (a === "--root") opts.root = path.resolve(take());
    else if (a === "--config") {
      opts.config = path.resolve(take());
      if (!fs.existsSync(opts.config)) throw new Error(`${opts.config} not found`);
    } else if (a === "--print-dir") {
      if (inline !== null) throw new Error("--print-dir takes no value");
      opts.printDir = true;
    }
    else if (a === "--changed-files") opts.changedFiles = path.resolve(take());
    else if (a === "--branch") opts.branch = inline ?? argv[++k] ?? "";
    else if (a === "--body-env") {
      opts.body = env[take()] ?? "";
      bodySources++;
    } else if (a === "--body-file") {
      opts.body = fs.readFileSync(take(), "utf8");
      bodySources++;
    } else if (a === "--format") {
      opts.format = take();
      if (!["path", "json"].includes(opts.format)) throw new Error(`unknown format: ${opts.format}`);
    } else throw new Error(`unknown argument: ${argv[k]}`);
  }
  if (bodySources > 1) throw new Error("--body-env and --body-file are exclusive");
  if (opts.changedFiles && (bodySources || opts.branch || opts.printDir)) throw new Error("--changed-files does not combine with --body-env, --body-file, --branch or --print-dir");
  return opts;
}

export function main(argv, out = { log: console.log, err: console.error }, env = process.env) {
  let result;
  let format = "path";
  try {
    const opts = parseArgs(argv, env);
    if (opts.printDir) {
      out.log(planDir(opts.root, opts.config));
      return EXIT.RESOLVED;
    }
    format = opts.format;
    result = opts.changedFiles
      ? planFromChanges({ root: opts.root, config: opts.config, changes: parseChangedFiles(fs.readFileSync(opts.changedFiles, "utf8")) })
      : resolvePlan(opts);
  } catch (err) {
    out.err(`plan-from-pr: ${err.message}`);
    return EXIT.ERROR;
  }
  for (const note of result.notes) out.err(`plan-from-pr: ${note}`);
  if (result.error) out.err(`plan-from-pr: ${result.error}`);
  if (format === "json") out.log(JSON.stringify(result, null, 2));
  else if (result.plan) out.log(result.plan);
  if (result.plan) return EXIT.RESOLVED;
  return result.error ? EXIT.ERROR : EXIT.NONE;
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
