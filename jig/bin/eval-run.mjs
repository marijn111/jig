#!/usr/bin/env node
import { spawn as spawnChild, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { evalCases, parseFrontmatter } from "./validate-shim.mjs";

export const HELP = `eval-run: renders a plugin and runs its eval cases with \`claude plugin eval\`, then summarizes the scores.

  node jig/bin/eval-run.mjs [--plugin <dir>] [--out <dir>] [--results <dir>] [--case <glob>]
                            [--max-cost-usd <usd>] [-j <n>] [--trust-plugin] [--claude <bin>] [-- <CLI flags>]

  --plugin <dir>         the plugin to evaluate (default: jig)
  --out <dir>            where \`validate-shim --render\` writes the rendered copy (default: .anvil-runs/jig-eval)
  --results <dir>        where this run's results go (default: <out>/<eval dir>/results/<timestamp>)
  --case <glob>          passed to the CLI: only the cases whose name matches (\`*\` and \`?\`)
  --max-cost-usd <usd>   passed to the CLI: stop launching runs once the spend passes it
  -j, --concurrency <n>  passed to the CLI
  --trust-plugin         passed to the CLI; for CI. On your machine leave it out and answer the CLI's trust prompt
  --claude <bin>         the claude binary (default: claude on PATH)
  -- <CLI flags>         everything after \`--\` goes to \`claude plugin eval\` as is (--model, --judge-model, --runs …)

The plugin is rendered once, then evaluated in one \`claude plugin eval\` call with --allow-tools Bash Write Edit
--no-publish and --output-dir <results>, so the CLI's progress stays on screen. The CLI writes aggregate-result.json
and report.html there; the run then writes summary.json and summary.md (case, WITH, W/OUT, delta, errored runs,
cost, duration, totals and the CLI version) and prints the table. SIGINT and SIGTERM are passed on to the CLI, and
whatever result it leaves is still summarized.

A run that errored, or a result cut short (cost ceiling, interruption), is printed as a warning (a ::warning::
annotation under GitHub Actions) and named at the top of summary.md.

Exit codes: 0 the call produced a result, whatever the scores, including a run the cost ceiling cut short; 1 the
call failed (no result, a rejected credential, an interruption or a signal, a case missing from the result, or a
case whose every with-plugin run errored before it was graded; a run that timed out and was graded still counts);
2 usage, render or read error.`;

export const EXIT = { OK: 0, FAILED: 1, ERROR: 2 };
export const BASE_ARGS = ["--allow-tools", "Bash", "Write", "Edit", "--no-publish"];
export const RESULT_FILES = ["aggregate-result.json", "result.json"];
const FATAL_PARTIAL = new Set(["auth_failed", "interrupted"]);

export function parseArgs(argv) {
  const opts = { plugin: "jig", out: ".anvil-runs/jig-eval", results: null, caseGlob: null, maxCost: null, concurrency: null, trust: false, claude: "claude", extra: [], help: false };
  for (let k = 0; k < argv.length; k++) {
    let a = argv[k];
    if (a === "--") {
      opts.extra = argv.slice(k + 1);
      break;
    }
    let inline = null;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq !== -1) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const take = () => {
      if (inline !== null) return inline;
      const v = argv[++k];
      if (v === undefined || v.startsWith("-")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--plugin") opts.plugin = take();
    else if (a === "--out") opts.out = take();
    else if (a === "--results") opts.results = take();
    else if (a === "--case") opts.caseGlob = take();
    else if (a === "--claude") opts.claude = take();
    else if (a === "--trust-plugin") opts.trust = true;
    else if (a === "--max-cost-usd") {
      const v = take();
      opts.maxCost = Number(v);
      if (!/^\d+(?:\.\d+)?$/.test(v) || !(opts.maxCost > 0)) throw new Error(`--max-cost-usd must be a positive number, not ${v}`);
    } else if (a === "-j" || a === "--concurrency") {
      const v = take();
      if (!/^[1-8]$/.test(v)) throw new Error(`${a} must be an integer from 1 to 8, not ${v}`);
      opts.concurrency = Number(v);
    } else throw new Error(`unknown argument: ${argv[k]}`);
  }
  return opts;
}

export function globMatcher(glob) {
  if (!glob) return () => true;
  const re = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  return name => re.test(name);
}

export function evalDirOf(pluginDir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), "utf8"));
    if (typeof manifest?.experimental?.evals === "string") return manifest.experimental.evals;
  } catch {}
  return "evals";
}

export function caseNames(evalDir) {
  return evalCases(evalDir).map(dir => {
    try {
      const { data } = parseFrontmatter(fs.readFileSync(path.join(dir, "prompt.md"), "utf8"), dir);
      if (typeof data?.name === "string" && data.name) return data.name;
    } catch {}
    return path.basename(dir);
  }).sort();
}

export function callArgs(target, dir, opts) {
  const args = ["plugin", "eval", target, ...BASE_ARGS, "--output-dir", dir];
  if (opts.caseGlob) args.push("--case", opts.caseGlob);
  if (opts.trust) args.push("--trust-plugin");
  if (opts.concurrency) args.push("-j", String(opts.concurrency));
  if (opts.maxCost !== null) args.push("--max-cost-usd", String(opts.maxCost));
  return [...args, ...opts.extra];
}

const sum = xs => xs.reduce((a, b) => a + b, 0);
const mean = xs => (xs.length ? sum(xs) / xs.length : null);
const runsOf = c => Object.values(c?.arms ?? {}).flat();
const errorText = e => (typeof e === "string" ? e : e?.message ?? e?.reason ?? JSON.stringify(e));
export const graded = r => (Array.isArray(r?.graders) ? r.graders.some(g => g?.scored === true) : /^timed out after/.test(errorText(r?.error ?? "")));

export function caseRow(c) {
  const runs = runsOf(c);
  const withRuns = c?.arms?.with ?? [];
  const agg = c?.aggregates ?? {};
  const errored = runs.filter(r => r.error);
  return {
    name: c.name,
    with: typeof agg.score === "number" ? agg.score : null,
    without: typeof agg.scoreWithout === "number" ? agg.scoreWithout : null,
    delta: typeof agg.delta === "number" ? agg.delta : null,
    passRate: typeof agg.passRate === "number" ? agg.passRate : null,
    costUsd: sum(runs.map(r => (Number(r.costUsd) || 0) + (Number(r.judgeCostUsd) || 0))),
    durationSeconds: sum(runs.map(r => Number(r.durationSeconds) || 0)),
    runs: runs.length,
    erroredRuns: errored.length,
    firstError: errored.length ? errorText(errored[0].error) : null,
    withAllUngraded: withRuns.length > 0 && withRuns.every(r => r.error && !graded(r)),
  };
}

export function judgeCall(cases, exit, result, spawnError) {
  const { status = null, signal = null } = exit ?? {};
  const call = { cases, exitCode: status, signal, error: null, partial: false, partialReason: null, costUsd: 0, durationSeconds: 0, claudeVersion: null };
  if (spawnError) return { ...call, error: `could not start claude: ${spawnError.message}` };
  if (result) {
    Object.assign(call, {
      partial: result.partial === true,
      partialReason: result.partialReason ?? null,
      costUsd: Number(result.costUsd) || 0,
      durationSeconds: Number(result.durationSeconds) || 0,
      claudeVersion: result.claudeVersion ?? null,
    });
  }
  if (signal) return { ...call, partial: true, partialReason: call.partialReason ?? "interrupted", error: `claude plugin eval was stopped by ${signal}` };
  if (!result) return { ...call, error: `claude plugin eval exited ${status} without a result` };
  if (FATAL_PARTIAL.has(call.partialReason)) return { ...call, error: `the call stopped early: ${call.partialReason}` };
  if (![0, 1, 2].includes(status)) return { ...call, error: `claude plugin eval exited ${status}` };
  const got = new Set((result.cases ?? []).map(c => c.name));
  const missing = cases.filter(n => !got.has(n));
  if (missing.length && call.partialReason !== "cost_ceiling") return { ...call, error: `no result for ${missing.join(", ")}` };
  return call;
}

export function summarize(call, result) {
  const cases = (result?.cases ?? []).map(caseRow).sort((a, b) => a.name.localeCompare(b.name));
  const pick = k => cases.map(c => c[k]).filter(v => v !== null);
  const deadCases = cases.filter(c => c.withAllUngraded).map(c => c.name);
  const warnings = [];
  if (call.partial) warnings.push(`partial result: ${call.partialReason ?? "the call stopped early"}`);
  for (const c of cases) if (c.erroredRuns) warnings.push(`${c.name}: ${c.erroredRuns} of ${c.runs} run(s) errored: ${c.firstError}`);
  const failures = [call.error, ...deadCases.map(n => `every with-plugin run of ${n} errored before it could be graded`)].filter(Boolean);
  return {
    claudeVersion: call.claudeVersion,
    call,
    cases,
    totals: {
      cases: cases.length,
      with: mean(pick("with")),
      without: mean(pick("without")),
      delta: mean(pick("delta")),
      runs: sum(cases.map(c => c.runs)),
      erroredRuns: sum(cases.map(c => c.erroredRuns)),
      costUsd: call.costUsd,
      durationSeconds: call.durationSeconds,
    },
    partial: call.partial,
    warnings,
    failures,
    failed: failures.length > 0,
  };
}

const score = v => (v === null ? "—" : v.toFixed(2));
const signed = v => (v === null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}`);
const usd = v => `$${v.toFixed(2)}`;
const secs = v => `${Math.round(v)} s`;
const cell = s => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 120);
const errors = c => (c.erroredRuns ? `${c.erroredRuns}/${c.runs}: ${cell(c.firstError)}` : `0/${c.runs}`);

export function markdown(summary) {
  const t = summary.totals;
  const lines = ["## jig plugin evals", ""];
  if (summary.failed) lines.push(...summary.failures.map(f => `> **FAILED:** ${f}`), "");
  if (summary.partial) lines.push(`> **PARTIAL:** ${summary.call.partialReason ?? "the call stopped early"}; the table holds only what finished.`, "");
  lines.push(
    `CLI ${summary.claudeVersion ?? "unknown"} · ${t.cases} case(s) · ${usd(t.costUsd)} · ${secs(t.durationSeconds)}`,
    "",
    "| Case | WITH | W/OUT | Δ | Errors | Cost | Duration |",
    "| --- | ---: | ---: | ---: | --- | ---: | ---: |",
    ...summary.cases.map(c => `| \`${c.name}\` | ${score(c.with)} | ${score(c.without)} | ${signed(c.delta)} | ${errors(c)} | ${usd(c.costUsd)} | ${secs(c.durationSeconds)} |`),
    `| **Total** | ${score(t.with)} | ${score(t.without)} | ${signed(t.delta)} | ${t.erroredRuns}/${t.runs} | ${usd(t.costUsd)} | ${secs(t.durationSeconds)} |`,
  );
  return `${lines.join("\n")}\n`;
}

function readResult(dir) {
  for (const f of RESULT_FILES) {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    } catch {}
  }
  return null;
}

export function execForwarding(cmd, args, opts) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawnChild(cmd, args, opts);
    } catch (error) {
      resolve({ status: null, signal: null, error });
      return;
    }
    const forward = sig => () => {
      try {
        child.kill(sig);
      } catch {}
    };
    const handlers = { SIGINT: forward("SIGINT"), SIGTERM: forward("SIGTERM") };
    for (const [sig, h] of Object.entries(handlers)) process.on(sig, h);
    const done = res => {
      for (const [sig, h] of Object.entries(handlers)) process.off(sig, h);
      resolve(res);
    };
    child.on("error", error => done({ status: null, signal: null, error }));
    child.on("close", (status, signal) => done({ status, signal, error: null }));
  });
}

export async function run(opts, deps = {}) {
  const out = deps.out ?? { log: console.log, err: console.error };
  const env = deps.env ?? process.env;
  const exec = deps.exec ?? execForwarding;
  const now = deps.now ?? (() => new Date());
  const shim = path.join(path.dirname(fileURLToPath(import.meta.url)), "validate-shim.mjs");

  const pluginDir = path.resolve(opts.plugin);
  const target = path.resolve(opts.out);
  const evalRel = evalDirOf(pluginDir);
  const cases = caseNames(path.join(pluginDir, evalRel)).filter(globMatcher(opts.caseGlob));
  if (!cases.length) throw new Error(`no eval case under ${path.join(opts.plugin, evalRel)}${opts.caseGlob ? ` matches ${opts.caseGlob}` : ""}`);

  const rendered = spawnSync(process.execPath, [shim, pluginDir, "--render", target], { stdio: deps.stdio ?? "inherit", env });
  if (rendered.error || rendered.status !== 0) throw new Error(`validate-shim --render failed${rendered.error ? `: ${rendered.error.message}` : ` (exit ${rendered.status})`}`);

  const resultsDir = path.resolve(opts.results ?? path.join(target, evalRel, "results", now().toISOString().replace(/[:.]/g, "-")));
  fs.mkdirSync(resultsDir, { recursive: true });
  for (const f of RESULT_FILES) fs.rmSync(path.join(resultsDir, f), { force: true });
  out.err(`eval-run: ${cases.join(", ")}`);
  const exit = await exec(opts.claude, callArgs(target, resultsDir, opts), { stdio: deps.stdio ?? "inherit", env });
  const result = readResult(resultsDir);
  const call = judgeCall(cases, exit, result, exit.error);

  const summary = { ...summarize(call, result), resultsDir };
  const md = markdown(summary);
  fs.writeFileSync(path.join(resultsDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  fs.writeFileSync(path.join(resultsDir, "summary.md"), md);
  out.log(md);
  const actions = env.GITHUB_ACTIONS === "true";
  for (const w of summary.warnings) (actions ? out.log : out.err)(`${actions ? "::warning::" : "eval-run: warning: "}${w.replace(/\r?\n/g, " ")}`);
  for (const f of summary.failures) out.err(`eval-run: ${f}`);
  out.err(`eval-run: results in ${resultsDir}`);
  return { summary, code: summary.failed ? EXIT.FAILED : EXIT.OK };
}

export async function main(argv, out = { log: console.log, err: console.error }, deps = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    out.err(`eval-run: ${err.message}`);
    return EXIT.ERROR;
  }
  if (opts.help) {
    out.log(HELP);
    return EXIT.OK;
  }
  try {
    return (await run(opts, { ...deps, out })).code;
  } catch (err) {
    out.err(`eval-run: ${err.message}`);
    return EXIT.ERROR;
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
  main(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}
