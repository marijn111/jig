import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JIG, loadWorkflow } from "./paths";

/**
 * Contract for the graph's integrate job retrying a wave: "Read the step jobs' results" keeps the last 200 lines of
 * each failed worker job's log in `logs/step-<N>.log`, and the integrate step passes `--logs`, and `--retry` while
 * the wave's `attempt` is below 2 and its records downloaded, each only to a pinned `integrate.mjs` that has it.
 */

type Step = { name?: string; id?: string; run?: string; if?: string; env?: Record<string, string>; "continue-on-error"?: boolean };
type Workflow = { on: { workflow_dispatch: { inputs: Record<string, { required?: boolean; default?: unknown; type?: string }> } }; jobs: Record<string, { outputs?: Record<string, string>; steps?: Step[] }> };

const wf = loadWorkflow<Workflow>("anvil-graph.yml");
const integrateSteps = wf.jobs.integrate.steps ?? [];
const readStep = integrateSteps.find(s => s.name === "Read the step jobs' results");
const integrateStep = integrateSteps.find(s => s.id === "integrate");
const recordsStep = integrateSteps.find(s => s.name === "Download the step workers' records");
const planScript = (wf.jobs.plan.steps ?? []).find(s => s.id === "wave")?.run ?? "";

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };
const SHUTDOWN_LOG = readFileSync(join(JIG, "__tests__/fixtures/failure/runner-shutdown.log"), "utf8");

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-retry-wiring-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
let n = 0;

function git(cwd: string, args: string[]) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

/** Runs the results read with a `gh` that answers the jobs read with `tsv` and each job's log from `logs` (absent: the read fails). */
function runRead(tsv: string, logs: Record<string, string>) {
  const dir = join(tmpRoot, `read${++n}`);
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const [id, text] of Object.entries(logs)) writeFileSync(join(dir, `job-${id}.log`), text);
  writeFileSync(join(dir, "jobs.tsv"), tsv);
  writeFileSync(join(bin, "gh"), [
    "#!/bin/bash",
    `echo "$*" >> "${dir}/gh-calls"`,
    'if [[ "$2" =~ ^repos/o/r/actions/jobs/([0-9]+)/logs$ ]]; then',
    `  f="${dir}/job-\${BASH_REMATCH[1]}.log"; [[ -f "$f" ]] || { echo partial; exit 1; }; cat "$f"; exit 0`,
    "fi",
    `cat "${dir}/jobs.tsv"`,
    "",
  ].join("\n"), { mode: 0o755 });
  const res = spawnSync("bash", ["-c", readStep?.run ?? ""], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, REPO: "o/r", RUN_ID: "1", RUN_ATTEMPT: "1", WORKERS: "actions", STEPS: "3,5,7,8", STEPS_RESULT: "failure", CLOUD_RESULT: "skipped" } });
  const log = (step: number) => (existsSync(join(dir, `logs/step-${step}.log`)) ? readFileSync(join(dir, `logs/step-${step}.log`), "utf8") : null);
  const calls = readFileSync(join(dir, "gh-calls"), "utf8").trim().split("\n");
  return { res, log, calls, dir };
}

/** Runs the integrate step with a pinned `integrate.mjs` stub that records its arguments and answers RETRY when given --retry. */
function runIntegrate(env: Record<string, string>, { flags = ["--logs", "--retry"], answer }: { flags?: string[]; answer?: string } = {}) {
  const dir = join(tmpRoot, `integrate${++n}`);
  const work = join(dir, "work");
  const temp = join(dir, "temp");
  mkdirSync(work, { recursive: true });
  mkdirSync(join(temp, "pin/jig/bin"), { recursive: true });
  git(work, ["init", "-q"]);
  writeFileSync(join(work, "a.txt"), "a\n");
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "start"]);
  const start = git(work, ["rev-parse", "HEAD"]);
  const parse = `const known = ${JSON.stringify(flags)};\n`;
  const reply = answer ?? 'const retry = args.includes("-" + "-retry");\nconst [verdict, code] = retry ? ["RETRY", 3] : ["ESCALATED", 1];';
  writeFileSync(join(temp, "pin/jig/bin/integrate.mjs"), [
    'import { writeFileSync } from "node:fs";',
    parse,
    "const args = process.argv.slice(2);",
    `writeFileSync(${JSON.stringify(join(temp, "argv.json"))}, JSON.stringify(args));`,
    reply,
    `console.log(JSON.stringify({ verdict, head: ${JSON.stringify(start)}, retry: verdict === "RETRY" ? [3] : undefined }));`,
    "process.exit(code);",
    "",
  ].join("\n"));
  writeFileSync(join(temp, "output"), "");
  const res = spawnSync("bash", ["-c", integrateStep?.run ?? ""], { cwd: work, encoding: "utf8", env: { ...GIT_ENV, PLAN: "docs/plans/fix.md", WAVE: "1", BASE: "main", STEPS: "3", BRANCH: "anvil/fix", START: start, RUNNER_TEMP: temp, GITHUB_OUTPUT: join(temp, "output"), ...env } });
  const argv: string[] = existsSync(join(temp, "argv.json")) ? JSON.parse(readFileSync(join(temp, "argv.json"), "utf8")) : [];
  return { res, argv, temp, output: readFileSync(join(temp, "output"), "utf8") };
}

describe("the graph's attempt input", () => {
  it("is an optional string that defaults to 0, checked as a non-negative integer by the plan job", () => {
    expect(wf.on.workflow_dispatch.inputs.attempt).toEqual({ description: expect.any(String), required: false, default: "0", type: "string" });
    expect((wf.jobs.plan.steps ?? []).find(s => s.id === "wave")?.env?.ATTEMPT).toBe("${{ inputs.attempt }}");
    const plan = (attempt: string) => {
      const dir = join(tmpRoot, `plan${++n}`);
      mkdirSync(dir, { recursive: true });
      return spawnSync("bash", ["-c", planScript], { cwd: dir, encoding: "utf8", env: { ...process.env, PLAN: "docs/plans/fix.md", WAVE: "1", BASE: "main", MAX_PARALLEL: "2", ATTEMPT: attempt, RUNNER_TEMP: dir } });
    };
    for (const bad of ["x", "", "-1", "1 ", "$(id)"]) {
      const res = plan(bad);
      expect(res.status, bad).not.toBe(0);
      expect(res.stdout, bad).toContain(`::error::attempt must be a non-negative integer, got '${bad}'`);
    }
    for (const good of ["0", "1", "2", "10"]) expect(plan(good).stdout, good).toContain("carries no jig/bin/graph.mjs");
  });
});

describe("integrate job: a failed worker's log", () => {
  const rows = ["3\tworker\tfailure\t31", "3\tpush\tsuccess\t32", "5\tworker\tfailure\t51", "5\tpush\tsuccess\t52", "7\tworker\tsuccess\t71", "7\tpush\tfailure\t72", "8\tworker\tcancelled\t81", "8\tpush\tsuccess\t82", ""].join("\n");
  const long = Array.from({ length: 250 }, (_, i) => `2026-12-03T22:00:00.0000000Z line ${i + 1}`).join("\n") + "\n";

  it("keeps the last 200 lines of each failed worker job's log, read through the jobs API, as logs/step-<N>.log", () => {
    const { res, log, calls } = runRead(rows, { 31: long, 51: "a second failed worker", 72: "a push log", 81: "a cancelled log" });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    const kept = (log(3) ?? "").split("\n").filter(Boolean);
    expect(kept).toHaveLength(200);
    expect(kept[0]).toBe("2026-12-03T22:00:00.0000000Z line 51");
    expect(kept[199]).toBe("2026-12-03T22:00:00.0000000Z line 250");
    expect(calls.filter(c => c.includes("/logs"))).toEqual(["api repos/o/r/actions/jobs/31/logs", "api repos/o/r/actions/jobs/51/logs"]);
    expect(log(7)).toBeNull();
    expect(log(8)).toBeNull();
    expect(readStep?.run, "a hung read gives up and the step classes unknown").toContain('timeout 120 gh api "repos/$REPO/actions/jobs/$id/logs"');
  });

  it("writes nothing for a log it cannot read, so that step classes unknown, and still ends the read", () => {
    const { res, log } = runRead(rows, { 31: SHUTDOWN_LOG });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(log(5)).toBeNull();
    expect(res.stdout).toContain("::warning::reading the log of Step 5's worker job (51) failed; the step classes unknown");
    expect(JSON.parse(readFileSync(join(runRead(rows, {}).dir, "results.json"), "utf8"))).toEqual({ 3: "worker: failure", 5: "worker: failure", 7: "push: failure", 8: "worker: cancelled" });
  });

  it("keeps a measured runner shutdown classable as infra", () => {
    const { res, dir } = runRead(rows, { 31: SHUTDOWN_LOG });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    const cls = spawnSync(process.execPath, [join(JIG, "bin/failure-class.mjs"), "--conclusion", "worker: failure", "--log", join(dir, "logs/step-3.log"), "--format=verdict"], { encoding: "utf8" });
    expect(cls.stdout.trim()).toBe("infra");
  });

  it("reads no log when every step job succeeded", () => {
    const dir = join(tmpRoot, `whole${++n}`);
    mkdirSync(dir, { recursive: true });
    const res = spawnSync("bash", ["-c", readStep?.run ?? ""], { encoding: "utf8", env: { ...process.env, PATH: `${join(dir, "none")}:${process.env.PATH}`, RUNNER_TEMP: dir, WORKERS: "actions", STEPS: "3", STEPS_RESULT: "success", CLOUD_RESULT: "skipped" } });
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(dir, "logs"))).toBe(false);
  });
});

describe("integrate job: --logs and --retry", () => {
  it("gives the records download an id and passes its outcome and the attempt to the integrate step", () => {
    expect(recordsStep?.id).toBe("records");
    expect(recordsStep?.["continue-on-error"]).toBe(true);
    expect(integrateStep?.env).toMatchObject({ ATTEMPT: "${{ inputs.attempt }}", RECORDS_OUTCOME: "${{ steps.records.outcome }}" });
    expect(wf.jobs.integrate.outputs?.verdict).toBe("${{ steps.integrate.outputs.verdict }}");
  });

  it("passes --retry at attempt 0 and 1 and not at 2, and --logs every time", () => {
    for (const attempt of ["0", "1"]) {
      const { res, argv, temp, output } = runIntegrate({ ATTEMPT: attempt, RECORDS_OUTCOME: "success" });
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(argv, attempt).toContain("--retry");
      expect(argv[argv.indexOf("--logs") + 1]).toBe(join(temp, "logs"));
      expect(output).toMatch(/^verdict=RETRY\nhead=[0-9a-f]{40}\n$/);
    }
    for (const attempt of ["2", "3", "10", "01x", ""]) {
      const { res, argv, output } = runIntegrate({ ATTEMPT: attempt, RECORDS_OUTCOME: "success" });
      expect(res.status, attempt).toBe(0);
      expect(argv, attempt).not.toContain("--retry");
      expect(argv, attempt).toContain("--logs");
      expect(output, attempt).toMatch(/^verdict=ESCALATED\n/);
    }
  });

  it("passes no --retry when the records download did not succeed", () => {
    for (const outcome of ["failure", "skipped", ""]) {
      const { argv } = runIntegrate({ ATTEMPT: "0", RECORDS_OUTCOME: outcome });
      expect(argv, outcome).not.toContain("--retry");
      expect(argv, outcome).toContain("--logs");
    }
  });

  it("passes neither flag to a pinned integrate.mjs that does not name it", () => {
    const { res, argv } = runIntegrate({ ATTEMPT: "0", RECORDS_OUTCOME: "success" }, { flags: [] });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(argv).not.toContain("--retry");
    expect(argv).not.toContain("--logs");
    expect(argv).toEqual(expect.arrayContaining(["--plan", "--records", "--no-grade"]));
    expect(res.stdout).toContain("integrate runs without --retry (attempt '0', records download success, the pinned integrate.mjs names --retry: no)");
    const logsOnly = runIntegrate({ ATTEMPT: "0", RECORDS_OUTCOME: "success" }, { flags: ["--logs"] });
    expect(logsOnly.argv).toContain("--logs");
    expect(logsOnly.argv).not.toContain("--retry");
    const retryOnly = runIntegrate({ ATTEMPT: "0", RECORDS_OUTCOME: "success" }, { flags: ["--retry"] });
    expect(retryOnly.argv).toContain("--retry");
    expect(retryOnly.argv).not.toContain("--logs");
  });

  it("names both flags in the shipped integrate.mjs the probe reads", () => {
    const source = readFileSync(join(JIG, "bin/integrate.mjs"), "utf8");
    for (const flag of ['"--logs"', '"--retry"']) expect(source).toContain(flag);
  });

  it("accepts RETRY only with exit 3 and only after passing --retry, as the job's success with a RETRY verdict output", () => {
    const fixed = (verdict: string, code: number) => `const verdict = ${JSON.stringify(verdict)}, code = ${code};`;
    const ok = runIntegrate({ ATTEMPT: "0", RECORDS_OUTCOME: "success" }, { answer: fixed("RETRY", 3) });
    expect(ok.res.status, ok.res.stdout + ok.res.stderr).toBe(0);
    expect(ok.output).toMatch(/^verdict=RETRY\n/);
    for (const [verdict, code] of [["RETRY", 0], ["RETRY", 1], ["INTEGRATED", 3], ["ESCALATED", 3]] as const) {
      const bad = runIntegrate({ ATTEMPT: "0", RECORDS_OUTCOME: "success" }, { answer: fixed(verdict, code) });
      expect(bad.res.status, `${code}:${verdict}`).toBe(1);
      expect(bad.res.stdout).toContain(`::error::integrate.mjs failed (exit ${code}, verdict '${verdict}'); nothing is pushed`);
      expect(bad.output).toBe("");
    }
    for (const env of [{ ATTEMPT: "2", RECORDS_OUTCOME: "success" }, { ATTEMPT: "0", RECORDS_OUTCOME: "failure" }]) {
      const unasked = runIntegrate(env, { answer: fixed("RETRY", 3) });
      expect(unasked.argv).not.toContain("--retry");
      expect(unasked.res.status, JSON.stringify(env)).toBe(1);
      expect(unasked.res.stdout).toContain("::error::integrate.mjs answered RETRY without --retry; nothing is pushed");
      expect(unasked.output).toBe("");
    }
  });
});
