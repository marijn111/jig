#!/usr/bin/env node
/**
 * Type-checks the tree and reports only the errors a baseline does not already carry — zero dependencies,
 * node built-ins only, so CI can copy it out of the tree and run it on another checkout.
 *
 *   node jig/bin/tsc-diff.mjs [--root <dir>] [--config <file>] [--project <tsconfig>]… --write-baseline <file>
 *   node jig/bin/tsc-diff.mjs [--root <dir>] [--config <file>] [--project <tsconfig>]… --baseline <file>
 *     [--current <file>] [--format=text|json|md|verdict]
 *   node jig/bin/tsc-diff.mjs [--root <dir>] [--config <file>] --list-projects
 *
 * Projects default to jig.config.json `verify.tsc` (an array of tsconfig paths), else its DEFAULTS value.
 * `verify.tscIgnore` lists regular expressions; an error whose `TS<code>: <message>` matches one is
 * environmental (a module only a deploy generates, say) and is dropped from both sides before comparing.
 * `--config` reads another jig.config.json, so a baseline taken on an older checkout uses the same settings.
 * Each runs as `tsc -p <project> --noEmit --pretty false` from the root, so every path is root-relative.
 * A project whose tsconfig is absent contributes no errors to a baseline (the base ref may predate it) and
 * is an error on the current tree.
 *
 * Errors compare by file, code and message, never by line or column, so edits above an old error do not
 * make it new. Counts are compared as a multiset: a third copy of an error the baseline had twice is new.
 * `--baseline` and `--current` read either this tool's JSON or raw `tsc --pretty false` output.
 *
 * Verdict: TSC_OK (no new errors), TSC_NEW (new errors), TSC_ERROR (tsc did not run: missing compiler,
 * crash, out of memory, unreadable file). Exit codes: 0 ok / baseline written, 1 new errors, 2 error.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CONFIG_PATH, DEFAULTS, readConfigFile } from "./config-check.mjs";

export { CONFIG_PATH };
export const DEFAULT_PROJECTS = DEFAULTS["verify.tsc"];
export const EXIT = { TSC_OK: 0, TSC_NEW: 1, TSC_ERROR: 2 };

const LOCATED = /^(.+?)\((\d+),(\d+)\): (error|warning) TS(\d+): (.*)$/;
const GLOBAL = /^(error|warning) TS(\d+): (.*)$/;
const MAX_BUFFER = 256 * 1024 * 1024;

const toPosix = p => p.split(path.sep).join("/");

/** Parses `tsc --pretty false` output; indented lines continue the message above them. */
export function parseTscOutput(text, project = null) {
  const errors = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const located = LOCATED.exec(raw);
    const global = located ? null : GLOBAL.exec(raw);
    if (located && located[4] === "error") {
      errors.push({ project, file: toPosix(located[1]), line: Number(located[2]), col: Number(located[3]), code: `TS${located[5]}`, message: located[6] });
    } else if (global && global[1] === "error") {
      errors.push({ project, file: null, line: null, col: null, code: `TS${global[2]}`, message: global[3] });
    } else if (/^\s/.test(raw) && errors.length && !located && !global) {
      errors[errors.length - 1].message += `\n${raw.trimEnd()}`;
    }
  }
  return errors;
}

export function errorKey(e) {
  return `${e.file ?? ""}\u0000${e.code}\u0000${e.message}`;
}

/** The current errors the baseline does not account for, in their current order. */
export function newErrors(baseline, current) {
  const budget = new Map();
  for (const e of baseline) budget.set(errorKey(e), (budget.get(errorKey(e)) ?? 0) + 1);
  const added = [];
  for (const e of current) {
    const left = budget.get(errorKey(e)) ?? 0;
    if (left > 0) budget.set(errorKey(e), left - 1);
    else added.push(e);
  }
  return added;
}

export function formatError(e) {
  const where = e.file ? `${e.file}(${e.line},${e.col}): ` : "";
  return `${where}error ${e.code}: ${e.message}`;
}

/** Reads a baseline or current file: this tool's JSON (`{ errors: [...] }`) or raw tsc output. */
export function readErrorFile(file) {
  const text = fs.readFileSync(file, "utf8");
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`${file} is not valid JSON: ${err.message}`);
    }
    if (!Array.isArray(parsed?.errors)) throw new Error(`${file}: expected { "errors": [ … ] }`);
    return parsed.errors.map(e => ({ project: e.project ?? null, file: e.file ?? null, line: e.line ?? null, col: e.col ?? null, code: String(e.code), message: String(e.message) }));
  }
  return parseTscOutput(text);
}

export function readConfig(file) {
  return readConfigFile(file);
}

export function configuredProjects(config) {
  const list = config?.verify?.tsc;
  if (list === undefined) return [...DEFAULT_PROJECTS];
  if (!Array.isArray(list) || !list.length || !list.every(p => typeof p === "string" && p.trim())) {
    throw new Error(`${CONFIG_PATH} verify.tsc must be a non-empty array of tsconfig paths`);
  }
  return list;
}

export function ignorePatterns(config) {
  const list = config?.verify?.tscIgnore;
  if (list === undefined) return [];
  if (!Array.isArray(list) || !list.every(p => typeof p === "string" && p)) throw new Error(`${CONFIG_PATH} verify.tscIgnore must be an array of regular expressions`);
  return list.map(p => {
    try {
      return new RegExp(p);
    } catch (err) {
      throw new Error(`${CONFIG_PATH} verify.tscIgnore: ${err.message}`);
    }
  });
}

export function isIgnored(e, patterns) {
  return patterns.some(re => re.test(`${e.code}: ${e.message}`));
}

function resolveTsc(root) {
  try {
    return createRequire(path.join(root, "package.json")).resolve("typescript/bin/tsc");
  } catch {
    throw new Error(`typescript is not installed under ${root} (run the dependency install first)`);
  }
}

/**
 * Runs every project. `deps.run(project)` replaces the compiler in tests and returns
 * `{ status, signal, stdout, stderr, error }` like spawnSync.
 */
export function typecheck(root, projects, { allowMissing = false, deps = {} } = {}) {
  const run = deps.run ?? (project => spawnSync(process.execPath, [resolveTsc(root), "-p", project, "--noEmit", "--pretty", "false"], { cwd: root, encoding: "utf8", maxBuffer: MAX_BUFFER }));
  const errors = [];
  const skipped = [];
  for (const project of projects) {
    if (!fs.existsSync(path.join(root, project))) {
      if (allowMissing) {
        skipped.push(project);
        continue;
      }
      throw new Error(`${project} not found under ${root}`);
    }
    const res = run(project);
    if (res.error) throw new Error(`tsc -p ${project} did not run: ${res.error.message}`);
    const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const found = parseTscOutput(out, project);
    const clean = res.status === 0 && !res.signal;
    const reported = (res.status === 1 || res.status === 2) && !res.signal && found.length > 0;
    if (!clean && !reported) {
      const why = res.signal ? `killed by ${res.signal}` : `exit ${res.status}`;
      const tailText = out.trim().split(/\r?\n/).slice(-5).join("\n");
      throw new Error(`tsc -p ${project} did not finish (${why})${tailText ? `:\n${tailText}` : ""}`);
    }
    errors.push(...found);
  }
  return { projects, skipped, errors };
}

export function renderText(result) {
  const { added, baselineCount, currentCount, ignored } = result;
  const head = `tsc-diff: ${currentCount} error(s) now, ${baselineCount} in the baseline, ${added.length} new${ignored ? ` (${ignored} ignored by verify.tscIgnore)` : ""}`;
  return [head, ...added.map(formatError)].join("\n");
}

export function renderMd(result) {
  const { added, baselineCount, currentCount, ignored, verdict } = result;
  const out = [`**Type check: ${verdict}** — ${added.length} new error(s); ${currentCount} on this tree, ${baselineCount} on the base${ignored ? `, ${ignored} more ignored by \`verify.tscIgnore\`` : ""}.`];
  if (added.length) {
    const body = added.map(formatError).join("\n");
    const fence = "`".repeat(Math.max(3, ...(body.match(/`+/g) ?? []).map(r => r.length + 1)));
    out.push("", `${fence}text`, body, fence);
  }
  return out.join("\n");
}

export function parseArgs(argv) {
  const opts = { root: process.cwd(), config: null, projects: [], writeBaseline: null, baseline: null, current: null, listProjects: false, format: "text" };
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
    else if (a === "--project") opts.projects.push(take());
    else if (a === "--config") opts.config = path.resolve(take());
    else if (a === "--write-baseline") opts.writeBaseline = path.resolve(take());
    else if (a === "--baseline") opts.baseline = path.resolve(take());
    else if (a === "--current") opts.current = path.resolve(take());
    else if (a === "--list-projects") {
      if (inline !== null) throw new Error("--list-projects takes no value");
      opts.listProjects = true;
    } else if (a === "--format") {
      opts.format = take();
      if (!["text", "json", "md", "verdict"].includes(opts.format)) throw new Error(`unknown format: ${opts.format}`);
    } else throw new Error(`unknown argument: ${argv[k]}`);
  }
  const modes = [opts.writeBaseline, opts.baseline, opts.listProjects || null].filter(m => m !== null);
  if (modes.length !== 1) throw new Error("usage: tsc-diff.mjs [--root <dir>] [--config <file>] [--project <tsconfig>]… (--write-baseline <file> | --baseline <file> [--current <file>] [--format=text|json|md|verdict] | --list-projects)");
  if (opts.current && !opts.baseline) throw new Error("--current needs --baseline");
  return opts;
}

export function main(argv, out = { log: console.log, err: console.error }, deps = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    out.err(`tsc-diff: ${err.message}`);
    return 2;
  }
  try {
    if (opts.config && !fs.existsSync(opts.config)) throw new Error(`${opts.config} not found`);
    const config = readConfig(opts.config ?? path.join(opts.root, CONFIG_PATH));
    const projects = opts.projects.length ? opts.projects : configuredProjects(config);
    const patterns = ignorePatterns(config);
    if (opts.listProjects) {
      for (const p of projects) out.log(p);
      return 0;
    }
    if (opts.writeBaseline) {
      const result = typecheck(opts.root, projects, { allowMissing: true, deps });
      fs.mkdirSync(path.dirname(opts.writeBaseline), { recursive: true });
      fs.writeFileSync(opts.writeBaseline, `${JSON.stringify(result, null, 2)}\n`);
      for (const p of result.skipped) out.err(`tsc-diff: ${p} is absent on this tree; the baseline holds no errors for it`);
      out.err(`tsc-diff: baseline of ${result.errors.length} error(s) written to ${opts.writeBaseline}`);
      return 0;
    }
    const baseline = readErrorFile(opts.baseline).filter(e => !isIgnored(e, patterns));
    const raw = opts.current ? readErrorFile(opts.current) : typecheck(opts.root, projects, { deps }).errors;
    const current = raw.filter(e => !isIgnored(e, patterns));
    const added = newErrors(baseline, current);
    const verdict = added.length ? "TSC_NEW" : "TSC_OK";
    const result = { verdict, baselineCount: baseline.length, currentCount: current.length, ignored: raw.length - current.length, added };
    if (opts.format === "json") out.log(JSON.stringify(result, null, 2));
    else if (opts.format === "md") out.log(renderMd(result));
    else if (opts.format === "verdict") {
      for (const e of added) out.err(formatError(e));
      out.log(verdict);
    } else out.log(renderText(result));
    return EXIT[verdict];
  } catch (err) {
    out.err(`tsc-diff: ${err.message}`);
    if (opts.format === "verdict") out.log("TSC_ERROR");
    if (opts.format === "json") out.log(JSON.stringify({ verdict: "TSC_ERROR", error: err.message }, null, 2));
    if (opts.format === "md") out.log(`**Type check: TSC_ERROR** — ${err.message.split("\n")[0]}`);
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
