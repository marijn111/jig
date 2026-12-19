import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkflow } from "./paths";

/**
 * Contract for the graph's gates on a retried wave: when integrate answers RETRY, the grade job, the escalation, the
 * grade dispatch, the next-wave dispatch and "Stop on an escalation" are skipped; publish loads the integrated head,
 * pushes it and dispatches the same wave with `attempt` plus one, and only then sets its `retry` output, which keeps
 * design capture, the report and the last-wave grade from running.
 */

type Step = { name?: string; id?: string; run?: string; if?: string; env?: Record<string, string>; "continue-on-error"?: boolean };
type Job = { if?: string; needs?: string[]; outputs?: Record<string, string>; steps?: Step[] };
type Workflow = { jobs: Record<string, Job> };

const wf = loadWorkflow<Workflow>("anvil-graph.yml");
const steps = (job: string) => wf.jobs[job].steps ?? [];
const step = (job: string, name: string) => {
  const found = steps(job).find(s => s.name === name);
  if (!found) throw new Error(`${job} has no step named ${name}`);
  return found;
};

type Value = string | number | boolean | null;

const truthy = (v: Value) => !(v === "" || v === 0 || v === false || v === null || Number.isNaN(v));

/** Evaluates the subset of GitHub Actions expressions the graph's gates use, reading paths from `ctx`. */
function evaluate(expression: string, ctx: Record<string, Value>, status: Record<string, boolean> = {}): Value {
  const src = expression.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
  const tokens = src.match(/'(?:[^']|'')*'|[A-Za-z_][\w.-]*|\d+(?:\.\d+)?|==|!=|<=|>=|&&|\|\||[!<>(),]|\S/g) ?? [];
  let i = 0;
  const peek = () => tokens[i];
  const take = (want?: string) => {
    const t = tokens[i++];
    if (want !== undefined && t !== want) throw new Error(`expected ${want}, got ${t} in ${src}`);
    return t;
  };
  const num = (v: Value) => (v === null ? 0 : typeof v === "boolean" ? Number(v) : typeof v === "number" ? v : v.trim() === "" ? 0 : Number(v));
  const equal = (a: Value, b: Value) => (typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : typeof a === typeof b ? a === b : num(a) === num(b));
  const call = (fn: string, args: Value[]): Value => {
    if (fn === "fromJSON") return JSON.parse(String(args[0])) as Value;
    if (fn in status) return status[fn];
    throw new Error(`unknown function ${fn}()`);
  };
  const primary = (): Value => {
    const t = take();
    if (t === "(") {
      const v = or();
      take(")");
      return v;
    }
    if (t === "!") return !truthy(primary());
    if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    if (/^\d/.test(t)) return Number(t);
    if (t === "true" || t === "false") return t === "true";
    if (t === "null") return null;
    if (peek() === "(") {
      take("(");
      const args: Value[] = [];
      while (peek() !== ")") {
        args.push(or());
        if (peek() === ",") take(",");
      }
      take(")");
      return call(t, args);
    }
    if (!(t in ctx)) throw new Error(`the test context has no ${t} (in ${src})`);
    return ctx[t];
  };
  const comparison = (): Value => {
    const left = primary();
    const op = peek();
    if (!["==", "!=", "<", "<=", ">", ">="].includes(op ?? "")) return left;
    take();
    const right = primary();
    if (op === "==") return equal(left, right);
    if (op === "!=") return !equal(left, right);
    const [a, b] = [num(left), num(right)];
    return op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b;
  };
  const and = (): Value => {
    let v = comparison();
    while (peek() === "&&") {
      take();
      const r = comparison();
      v = truthy(v) ? r : v;
    }
    return v;
  };
  const or = (): Value => {
    let v = and();
    while (peek() === "||") {
      take();
      const r = and();
      v = truthy(v) ? v : r;
    }
    return v;
  };
  const v = or();
  if (i !== tokens.length) throw new Error(`unparsed ${tokens.slice(i).join(" ")} in ${src}`);
  return v;
}

/** Whether a gate runs: a job or step `if:` with no status function is implicitly `success() && (…)`, as in Actions. */
function runs(expression: string | undefined, ctx: Record<string, Value>, { succeeded = true } = {}) {
  const status = { cancelled: false, always: true, success: succeeded, failure: !succeeded };
  const expr = expression === undefined ? "true" : expression.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
  const implicit = /\b(?:success|failure|always|cancelled)\(\)/.test(expr) ? expr : `success() && (${expr})`;
  return truthy(evaluate(implicit, ctx, status));
}

/** The contexts a wave's gates read, for integrate answering `verdict` at wave `wave` of 3. */
function context({ verdict, wave = 1, graded = "", retry = "", publish = "success" }: { verdict: string; wave?: number; graded?: string; retry?: string; publish?: string }) {
  return {
    "inputs.wave": String(wave),
    "inputs.attempt": "0",
    "needs.plan.result": "success",
    "needs.plan.outputs.waves": "3",
    "needs.plan.outputs.count": "2",
    "needs.prepare.result": "success",
    "needs.integrate.result": "success",
    "needs.integrate.outputs.verdict": verdict,
    "needs.grade.result": verdict === "RETRY" ? "skipped" : "success",
    "steps.publish.outputs.graded": graded,
    "needs.publish.result": publish,
    "needs.publish.outputs.retry": retry,
    "needs.design-capture.result": "skipped",
    "needs.design-capture.outputs.count": "",
    "steps.report.outputs.graded": "",
    "steps.rounds.outputs.count": "0",
    "steps.records.outcome": "success",
    "steps.app.outputs.token": "",
    "vars.JIG_APP_CLIENT_ID": "",
    "inputs.workers": "actions",
    "needs.steps.result": "failure",
    "needs.cloud.result": "skipped",
  } satisfies Record<string, Value>;
}

const READS = /needs\.integrate\.(?:outputs\.verdict|result)|needs\.grade\.result|steps\.publish\.outputs\.graded|needs\.publish\.(?:outputs\.retry|result)/;

/** Every job and step whose `if:` reads integrate's or grade's result, the verdict, graded, retry or publish's result, and whether it runs on a retry. */
const ON_RETRY: Record<string, boolean> = {
  "grade": false,
  "publish": true,
  "publish: Download the grade": false,
  "publish: Escalate what the grade found": false,
  "publish: Dispatch this wave again (a worker's runner died)": true,
  "publish: Grade the integrated branch (dod-checks)": false,
  "publish: Dispatch the next wave": false,
  "publish: Stop on an escalation": false,
  "publish: Mark the wave retried (after its dispatch succeeded)": true,
  "design-capture": false,
  "report": false,
  "report: Grade the integrated branch when the pull request's grading was not dispatched": false,
};

const gates = () =>
  Object.entries(wf.jobs).flatMap(([name, job]) => [
    ...(job.if && READS.test(job.if) ? [{ gate: name, expression: job.if }] : []),
    ...(job.steps ?? []).filter(s => s.if && READS.test(s.if)).map(s => ({ gate: `${name}: ${s.name}`, expression: s.if as string })),
  ]);

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-wave-retry-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
let n = 0;

/** Runs the re-dispatch step with a `gh` that records its arguments and exits `ghExit`. */
function redispatch(env: Record<string, string>, ghExit = 0) {
  const dir = join(tmpRoot, `dispatch${++n}`);
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dir, "integrated"));
  writeFileSync(join(dir, "integrated/integrate.json"), JSON.stringify({ verdict: "RETRY", retry: [3, 5] }));
  writeFileSync(join(bin, "gh"), `#!/bin/bash\nprintf '%s\\n' "$@" > "${dir}/gh-args"\nexit ${ghExit}\n`, { mode: 0o755 });
  const res = spawnSync("bash", ["-c", step("publish", "Dispatch this wave again (a worker's runner died)").run ?? ""], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_REF_NAME: "main", GITHUB_RUN_ID: "900", PLAN: "docs/plans/x.md", BASE: "main", WAVE: "2", WORKERS: "actions", MAX_PARALLEL: "4", PRIOR_RUNS: "700,800", ATTEMPT: "0", ...env },
  });
  const args = existsSync(join(dir, "gh-args")) ? readFileSync(join(dir, "gh-args"), "utf8").trim().split("\n") : null;
  return { res, args };
}

describe("the expression evaluator the gates are checked with", () => {
  it("reads the operators, functions and implicit success() the graph's gates use", () => {
    const ctx = { "a.b": "RETRY", "w": "3", "e": "" };
    expect(evaluate("${{ a.b == 'retry' }}", ctx)).toBe(true);
    expect(evaluate("${{ !(a.b != 'RETRY') && fromJSON(w) >= fromJSON('3') }}", ctx)).toBe(true);
    expect(evaluate("${{ e || fromJSON(w) < 2 }}", ctx)).toBe(false);
    expect(runs("${{ e != 'true' }}", ctx)).toBe(true);
    expect(runs("${{ e != 'true' }}", ctx, { succeeded: false })).toBe(false);
    expect(runs("${{ !cancelled() && e != 'true' }}", ctx, { succeeded: false })).toBe(true);
    expect(() => evaluate("${{ missing == 'x' }}", ctx)).toThrow("has no missing");
  });
});

describe("anvil-graph on a retried wave", () => {
  it("names every gate that reads the verdict, graded, retry or publish's result, and each one handles a retry", () => {
    expect(gates().map(g => g.gate).sort()).toEqual(Object.keys(ON_RETRY).sort());
    for (const wave of [1, 3]) {
      const ctx = context({ verdict: "RETRY", wave, retry: "true" });
      for (const { gate, expression } of gates()) expect(runs(expression, ctx), `${gate} at wave ${wave}`).toBe(ON_RETRY[gate]);
    }
  });

  it("still runs every gate as before on an integrated or escalated wave", () => {
    const ran = (ctx: Record<string, Value>) => Object.fromEntries(gates().map(({ gate, expression }) => [gate, runs(expression, ctx)]));
    expect(ran(context({ verdict: "INTEGRATED", wave: 1, graded: "clean" }))).toEqual({ ...ON_RETRY, "grade": true, "publish: Download the grade": true, "publish: Escalate what the grade found": true, "publish: Dispatch this wave again (a worker's runner died)": false, "publish: Grade the integrated branch (dod-checks)": true, "publish: Dispatch the next wave": true, "publish: Mark the wave retried (after its dispatch succeeded)": false });
    expect(ran(context({ verdict: "INTEGRATED", wave: 3, graded: "clean" }))).toEqual({ ...ON_RETRY, "grade": true, "publish: Download the grade": true, "publish: Escalate what the grade found": true, "publish: Dispatch this wave again (a worker's runner died)": false, "publish: Mark the wave retried (after its dispatch succeeded)": false, "design-capture": true, "report": true, "report: Grade the integrated branch when the pull request's grading was not dispatched": true });
    expect(ran(context({ verdict: "ESCALATED", wave: 1, graded: "escalated", publish: "failure" }))).toEqual({ ...ON_RETRY, "grade": true, "publish: Download the grade": true, "publish: Escalate what the grade found": true, "publish: Dispatch this wave again (a worker's runner died)": false, "publish: Grade the integrated branch (dod-checks)": true, "publish: Stop on an escalation": true, "publish: Mark the wave retried (after its dispatch succeeded)": false, "design-capture": true, "report": true });
  });

  it("reports a retry whose publish failed before its retry output, so the run never ends silently", () => {
    const ctx = context({ verdict: "RETRY", wave: 1, retry: "", publish: "failure" });
    expect(runs(wf.jobs.report.if, ctx)).toBe(true);
    expect(runs(wf.jobs["design-capture"].if, ctx)).toBe(true);
    expect(runs(step("publish", "Mark the wave retried (after its dispatch succeeded)").if, ctx, { succeeded: false })).toBe(false);
  });

  it("accepts integrate's RETRY and publishes whenever integrate succeeded", () => {
    const integrate = steps("integrate").find(s => s.id === "integrate")?.run ?? "";
    expect(integrate).toContain("0:INTEGRATED|1:ESCALATED|3:RETRY) ;;");
    expect(wf.jobs.integrate.outputs?.verdict).toBe("${{ steps.integrate.outputs.verdict }}");
    expect(wf.jobs.publish.if).toBe("${{ !cancelled() && needs.integrate.result == 'success' }}");
    expect(runs(wf.jobs.publish.if, context({ verdict: "RETRY" }), { succeeded: false })).toBe(true);
    expect(wf.jobs.publish.needs).toEqual(["plan", "integrate", "grade"]);
  });

  it("splits publish into load, escalate and push, in that order, and pushes after a skipped escalation but never after a failed one", () => {
    const names = steps("publish").map(s => s.name ?? "");
    expect(names.filter(name => /^(Load|Escalate|Push)/.test(name))).toEqual(["Load the integrated head", "Escalate what the grade found", "Push the integration branch"]);
    const at = (name: string) => names.indexOf(name);
    expect(at("Pin jig/bin")).toBeLessThan(at("Load the integrated head"));
    expect(at("Load the integrated head")).toBeLessThan(at("Escalate what the grade found"));
    expect(at("Escalate what the grade found")).toBeLessThan(at("Push the integration branch"));
    const load = step("publish", "Load the integrated head");
    for (const name of ["Load the integrated head", "Escalate what the grade found", "Push the integration branch"]) {
      expect(step("publish", name)["continue-on-error"], name).toBeUndefined();
      expect(step("publish", name).if ?? "", name).not.toMatch(/\b(?:success|failure|always|cancelled)\(\)/);
    }
    expect(load.if).toBeUndefined();
    expect(load.run).toContain('git -c core.hooksPath=/dev/null fetch -q "$bundle"');
    expect(load.run).toContain('git -c core.hooksPath=/dev/null checkout -q -B "$BRANCH" "$head"');
    expect(load.run).not.toMatch(/\bgit\b[^\n]*\bpush\b/);
    const escalate = step("publish", "Escalate what the grade found");
    expect(escalate.id).toBe("publish");
    expect(escalate.if).toBe("${{ needs.integrate.outputs.verdict != 'RETRY' }}");
    expect(escalate.run).toContain('node "$RUNNER_TEMP/pin/jig/bin/integrate.mjs" escalate');
    expect(escalate.run).toContain('echo "graded=$([[ "$rc" == 0 ]] && echo clean || echo escalated)" >> "$GITHUB_OUTPUT"');
    expect(escalate.run).not.toMatch(/\bgit\b[^\n]*\bpush\b/);
    const push = step("publish", "Push the integration branch");
    expect(push.if).toBeUndefined();
    expect(push.run).toContain('git -c core.hooksPath=/dev/null push origin "refs/heads/$BRANCH:refs/heads/$BRANCH"');
    expect(steps("publish").filter(s => /\bgit\b[^\n]*\bpush\b/.test(s.run ?? "")).map(s => s.name)).toEqual(["Push the integration branch"]);
    const retry = context({ verdict: "RETRY" });
    expect(runs(push.if, retry)).toBe(true);
    expect(runs(push.if, retry, { succeeded: false })).toBe(false);
  });

  it("re-dispatches the same wave after the push, with attempt plus one and this run appended to prior_runs", () => {
    const names = steps("publish").map(s => s.name ?? "");
    const dispatch = step("publish", "Dispatch this wave again (a worker's runner died)");
    expect(names.indexOf("Push the integration branch")).toBeLessThan(names.indexOf(dispatch.name ?? ""));
    expect(dispatch.if).toBe("${{ needs.integrate.outputs.verdict == 'RETRY' }}");
    expect(dispatch.env).toEqual({ GH_TOKEN: "${{ github.token }}", PLAN: "${{ inputs.plan }}", BASE: "${{ inputs.base }}", WAVE: "${{ inputs.wave }}", WORKERS: "${{ inputs.workers }}", MAX_PARALLEL: "${{ inputs.max_parallel }}", PRIOR_RUNS: "${{ inputs.prior_runs }}", ATTEMPT: "${{ inputs.attempt }}" });
    const { res, args } = redispatch({ ATTEMPT: "0" });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("as attempt 1 for Step(s) 3,5, whose worker's runner died");
    expect(args).toEqual(["workflow", "run", "anvil-graph.yml", "--ref", "main", "-f", "plan=docs/plans/x.md", "-f", "base=main", "-f", "wave=2", "-f", "workers=actions", "-f", "max_parallel=4", "-f", "prior_runs=700,800,900", "-f", "attempt=1"]);
    expect(redispatch({ ATTEMPT: "1", PRIOR_RUNS: "" }).args?.slice(-4)).toEqual(["-f", "prior_runs=900", "-f", "attempt=2"]);
    expect(redispatch({ ATTEMPT: "08" }).args?.at(-1)).toBe("attempt=9");
  });

  it("fails publish when the re-dispatch fails or the attempt is not a number, so no retry output is written", () => {
    const failed = redispatch({}, 1);
    expect(failed.res.status).not.toBe(0);
    for (const attempt of ["", "x", "1; echo"]) {
      const bad = redispatch({ ATTEMPT: attempt });
      expect(bad.res.status, attempt).not.toBe(0);
      expect(bad.args, attempt).toBeNull();
      expect(bad.res.stdout, attempt).toContain("is not a number");
    }
  });

  it("writes retry=true as publish's last step, only on a retry, and exposes it as the job's retry output", () => {
    expect(wf.jobs.publish.outputs).toEqual({ retry: "${{ steps.retry.outputs.retry }}" });
    const all = steps("publish");
    const mark = all[all.length - 1];
    expect(mark).toMatchObject({ id: "retry", name: "Mark the wave retried (after its dispatch succeeded)", if: "${{ needs.integrate.outputs.verdict == 'RETRY' }}" });
    expect(all.filter(s => (s.run ?? "").includes("retry=true")).map(s => s.id)).toEqual(["retry"]);
    const out = join(tmpRoot, "mark-output");
    writeFileSync(out, "");
    const res = spawnSync("bash", ["-c", mark.run ?? ""], { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: out } });
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("retry=true\n");
  });

  it("starts every new wave at attempt 0: the next-wave dispatch passes no attempt", () => {
    const next = step("publish", "Dispatch the next wave");
    expect(next.run).toContain('-f wave="$((WAVE + 1))"');
    expect(next.run).not.toContain("attempt");
    expect(next.env?.ATTEMPT).toBeUndefined();
  });

  it("wraps the grade dispatch and the stop whole, and skips the grade job, design capture, the report and the last-wave grade on a retry", () => {
    expect(wf.jobs.grade.if).toBe("${{ !cancelled() && needs.integrate.result == 'success' && needs.integrate.outputs.verdict != 'RETRY' }}");
    expect(step("publish", "Grade the integrated branch (dod-checks)").if).toBe("${{ (fromJSON(inputs.wave) < fromJSON(needs.plan.outputs.waves) || needs.integrate.outputs.verdict != 'INTEGRATED' || steps.publish.outputs.graded != 'clean') && needs.integrate.outputs.verdict != 'RETRY' }}");
    expect(step("publish", "Stop on an escalation").if).toBe("${{ (needs.integrate.outputs.verdict != 'INTEGRATED' || steps.publish.outputs.graded != 'clean') && needs.integrate.outputs.verdict != 'RETRY' }}");
    expect(step("publish", "Dispatch the next wave").if).toBe("${{ needs.integrate.outputs.verdict == 'INTEGRATED' && steps.publish.outputs.graded == 'clean' && fromJSON(inputs.wave) < fromJSON(needs.plan.outputs.waves) }}");
    for (const gate of [wf.jobs["design-capture"].if, wf.jobs.report.if, step("report", "Grade the integrated branch when the pull request's grading was not dispatched").if]) {
      expect(gate).toMatch(/ && needs\.publish\.outputs\.retry != 'true' \}\}$/);
    }
  });
});
