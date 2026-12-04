#!/usr/bin/env node
/**
 * The plan's dependency waves — zero dependencies, node built-ins only.
 *
 *   node jig/bin/graph.mjs <plan.md> [--root <dir>] [--format=json|text|shape|verdict | --format=matrix --wave N]
 *
 * A step's wave is one more than the latest wave among the steps its `Depends on` names (none → wave 1), so a
 * wave holds every step whose dependencies all sit in earlier waves. Waves are never split: the workflow's
 * `max_parallel` throttles the matrix instead.
 *
 * Refuses (GRAPH_REFUSED, exit 1) a plan with a dependency cycle (the finding names the path), two steps of one
 * wave whose `**Files**` can name the same path, or a plan-lint finding that would leave the graph wrong: a
 * malformed or misnumbered step heading, a repeated step field, a `Depends on` field that is missing, off the
 * grammar, names an unknown step or the step itself, or a step whose `**Files**` names no path.
 *
 *   json     `{ plan, slug, branch, waves: [[stepIds]], edges: { N: [deps] }, files: { N: [paths] }, done }`
 *   text     one `wave W: Step a, Step b` line per wave
 *   shape    `shape: S steps in W waves; K single-step waves; longest chain Step a → Step b → …`
 *   matrix   with --wave W: `{ include: [{ step, branch }] }` for that wave's steps whose heading does not carry
 *            ✅ DONE, branch `anvil/<slug>-s<N>` (the shape a GitHub Actions `strategy.matrix` takes); exit 2
 *            while a step of an earlier wave is unstamped
 *   verdict  GRAPH_OK or GRAPH_REFUSED
 *
 * Exit codes: 0 GRAPH_OK, 1 GRAPH_REFUSED, 2 usage or read error.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { slugOf } from "./dod-stop-gate.mjs";
import { findCycle, findRoot, lintPlan, pathsOverlap } from "./plan-lint.mjs";

const FORMATS = ["json", "text", "shape", "matrix", "verdict"];

export function integrationBranch(plan) {
  return `anvil/${slugOf(plan)}`;
}

export function workerBranch(plan, step) {
  return `${integrationBranch(plan)}-s${step}`;
}

/** plan-lint rules whose findings leave the graph wrong: a dropped step, a lost or self edge, an unknown file set. */
const LINT_RULES = new Set(["step-headings", "step-fields", "depends-on", "files"]);
const SELF_EDGE = /depends on itself$/;

/** `{ waves, edges, files, done, findings }` for plan text; `waves` is empty when a finding refuses the plan. */
export function computeGraph(text, { root = process.cwd() } = {}) {
  const lint = lintPlan(text, { root, legacy: true });
  const { steps } = lint;
  const findings = lint.findings.filter(f => LINT_RULES.has(f.rule) || (f.rule === "dag" && SELF_EDGE.test(f.message))).map(f => ({ rule: f.rule, line: f.line, message: f.message }));
  const ids = new Set(steps.map(s => s.n));
  const edges = new Map(steps.map(s => [s.n, s.dependsOn.filter(d => ids.has(d))]));
  const files = new Map(steps.map(s => [s.n, s.files]));
  const cycle = findCycle(ids, edges);
  if (cycle) findings.push({ rule: "cycle", step: cycle[0], message: `dependency cycle: ${cycle.map(n => `Step ${n}`).join(" → ")}`, path: cycle });
  if (findings.length) return { waves: [], edges, files, done: [], findings };

  const level = new Map();
  const levelOf = n => {
    if (!level.has(n)) level.set(n, 1 + Math.max(0, ...edges.get(n).map(levelOf)));
    return level.get(n);
  };
  const waves = [];
  for (const s of [...steps].sort((a, b) => a.n - b.n)) (waves[levelOf(s.n) - 1] ??= []).push(s.n);

  waves.forEach((wave, w) => {
    for (let i = 0; i < wave.length; i++) {
      for (let j = i + 1; j < wave.length; j++) {
        const shared = [];
        for (const fa of files.get(wave[i])) for (const fb of files.get(wave[j])) if (pathsOverlap(fa, fb)) shared.push(fa === fb ? fa : `${fa} ~ ${fb}`);
        if (shared.length) {
          findings.push({ rule: "overlap", step: wave[j], wave: w + 1, message: `Step ${wave[i]} and Step ${wave[j]} share wave ${w + 1} but both name ${shared.map(p => `\`${p}\``).join(", ")} — add a \`Depends on\` edge or split the files` });
        }
      }
    }
  });
  return { waves: findings.length ? [] : waves, edges, files, done: steps.filter(s => s.done).map(s => s.n), findings };
}

/**
 * The GitHub Actions matrix for wave `wave` (1-based): its steps not yet stamped ✅ DONE. Throws while a step of
 * an earlier wave is unstamped, so no step starts before the steps it depends on are integrated.
 */
export function waveMatrix(graph, plan, wave) {
  if (!Number.isInteger(wave) || wave < 1 || wave > graph.waves.length) throw new Error(`--wave ${wave} is out of range (1..${graph.waves.length})`);
  const done = new Set(graph.done);
  const open = graph.waves.slice(0, wave - 1).flat().filter(n => !done.has(n));
  if (open.length) throw new Error(`wave ${wave} cannot start: Step ${open.join(", Step ")} of an earlier wave is not stamped ✅ DONE`);
  return { include: graph.waves[wave - 1].filter(n => !done.has(n)).map(step => ({ step, branch: workerBranch(plan, step) })) };
}

/** The plan's parallelism in one line: steps, waves, single-step waves and the longest dependency chain. */
export function planShape(graph) {
  const wave = new Map(graph.waves.flatMap((w, i) => w.map(n => [n, i + 1])));
  const chain = [];
  for (let n = graph.waves.length ? Math.min(...graph.waves.at(-1)) : null; n !== null; ) {
    chain.unshift(n);
    const prev = graph.edges.get(n).filter(d => wave.get(d) === wave.get(n) - 1);
    n = prev.length ? Math.min(...prev) : null;
  }
  const steps = graph.waves.flat().length;
  const single = graph.waves.filter(w => w.length === 1).length;
  return `shape: ${steps} steps in ${graph.waves.length} waves; ${single} single-step waves; longest chain ${chain.map(n => `Step ${n}`).join(" → ") || "none"}`;
}

const asObject = map => Object.fromEntries([...map].sort((a, b) => a[0] - b[0]).map(([k, v]) => [String(k), v]));

export function parseArgs(argv) {
  const opts = { plan: null, root: null, wave: null, format: "json" };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a.startsWith("--format=")) {
      opts.format = a.slice("--format=".length);
      if (!FORMATS.includes(opts.format)) throw new Error(`unknown format: ${opts.format} (expected ${FORMATS.join("|")})`);
    } else if (a === "--root" || a === "--wave") {
      const value = argv[++k];
      if (!value || value.startsWith("--")) throw new Error(`${a} needs a value`);
      if (a === "--root") opts.root = path.resolve(value);
      else {
        if (!/^[1-9]\d*$/.test(value)) throw new Error(`--wave must be a positive integer, not "${value}"`);
        opts.wave = Number(value);
      }
    } else if (a.startsWith("-")) throw new Error(`unknown argument: ${a}`);
    else if (opts.plan) throw new Error(`one plan at a time (got ${opts.plan} and ${a})`);
    else opts.plan = a;
  }
  if (!opts.plan) throw new Error("usage: graph.mjs <plan.md> [--root <dir>] [--format=json|text|shape|verdict | --format=matrix --wave N]");
  if ((opts.format === "matrix") !== (opts.wave !== null)) throw new Error("--format=matrix and --wave N go together");
  return opts;
}

export function main(argv, out = { log: console.log, err: console.error }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    out.err(`graph: ${err.message}`);
    return 2;
  }
  const planPath = path.resolve(opts.plan);
  const root = opts.root ?? findRoot(path.dirname(planPath));
  let graph;
  try {
    graph = computeGraph(fs.readFileSync(planPath, "utf8"), { root });
  } catch (err) {
    out.err(`graph: ${err.code === "ENOENT" ? `${opts.plan} not found` : err.message}`);
    if (opts.format === "verdict") out.log("GRAPH_ERROR");
    return 2;
  }
  const verdict = graph.findings.length ? "GRAPH_REFUSED" : "GRAPH_OK";
  for (const f of graph.findings) out.err(`${opts.plan}: [${f.rule}] ${f.message}`);
  if (opts.format === "verdict") out.log(verdict);
  else if (opts.format === "json") {
    const body = { plan: opts.plan, slug: slugOf(opts.plan), branch: integrationBranch(opts.plan), verdict, waves: graph.waves, edges: asObject(graph.edges), files: asObject(graph.files), done: graph.done };
    if (graph.findings.length) body.findings = graph.findings;
    out.log(JSON.stringify(body, null, 2));
  } else if (!graph.findings.length) {
    if (opts.format === "text") graph.waves.forEach((w, i) => out.log(`wave ${i + 1}: ${w.map(n => `Step ${n}`).join(", ")}`));
    else if (opts.format === "shape") out.log(planShape(graph));
    else {
      try {
        out.log(JSON.stringify(waveMatrix(graph, opts.plan, opts.wave)));
      } catch (err) {
        out.err(`graph: ${err.message}`);
        return 2;
      }
    }
  }
  return graph.findings.length ? 1 : 0;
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
