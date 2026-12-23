import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { COLUMNS, collectRun, computeMetrics, computeRun, markdownRow, reviewTime } from "@/jig/bin/metrics.mjs";
import { main as reportMain } from "@/jig/bin/report.mjs";
import { loadWorkflow } from "./paths";
import { fixture, orchestrate } from "./helpers/claudeStub";

/**
 * Contract for the wave's attempt after the graph re-dispatches a wave: the graph's steps job passes `attempt` to
 * anvil-step.yml as `wave_attempt`, the worker gives the driver `JIG_WAVE_ATTEMPT` and the job's deadline, and the
 * driver writes `wave_attempt` into the step's metrics row. metrics.mjs counts those rows under "Retried attempts",
 * counts the job minutes of a worker that died without run logs as plumbing in that column, counts a `limit-resume`
 * session as the session it continues and leaves a usage-limit wait out of orchestration; the report's run-count
 * sentence says how many runs were a wave dispatched again.
 */

type Step = { name?: string; id?: string; run?: string; env?: Record<string, string> };
type Job = { "timeout-minutes"?: number; steps?: Step[]; uses?: string; with?: Record<string, unknown> };
type Input = { required?: boolean; default?: string; type?: string };
type Workflow = { on: { workflow_call: { inputs: Record<string, Input> } }; jobs: Record<string, Job> };

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-wave-attempt-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
let n = 0;
const fresh = () => {
  const dir = join(tmpRoot, `r${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const write = (root: string, rel: string, body: unknown) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), typeof body === "string" ? body : JSON.stringify(body));
};
const MIN = 60000;
const at = (h: number, m: number) => `2026-10-10T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`;
const session = (kind: string, min: number, cost: number, id: string | null = null) => ({ kind, rc: 0, duration_ms: min * MIN, total_cost_usd: cost, ...(id ? { session_id: id } : {}) });
const stepRow = (step: number, start: string, end: string, wallMin: number, sessions: Array<{ total_cost_usd: number; kind: string }>, extra: object = {}) => JSON.stringify({
  schema: 1, plan: "docs/plans/demo.md", kind: "step", step, outcome: "done", started_at: start, ended_at: end, wall_s: wallMin * 60,
  total_cost_usd: sessions.reduce((a, s) => a + s.total_cost_usd, 0), grade_rounds: sessions.filter(s => s.kind === "grade").length, transient_retries: 0,
  limit_waits: 0, limit_wait_s: 0, sessions, ...extra,
});
const job = (name: string, s: string, e: string, id: number, conclusion = "success", steps?: object[]) => ({ name, databaseId: id, status: "completed", conclusion, startedAt: s, completedAt: e, ...(steps ? { steps } : {}) });
const runOf = (dir: string) => computeRun(collectRun({ dir, slug: "demo" }), { label: "t" });

/** A wave whose step 2 worker died at attempt 0 (run 111), and its re-dispatch at attempt 1 (run 222). */
function retriedWave() {
  const dir = fresh();
  write(dir, "111/anvil-step-1/demo/metrics.jsonl", stepRow(1, at(10, 5), at(10, 40), 35, [session("initial", 30, 10)], { wave_attempt: 0 }));
  write(dir, "111/jobs.json", { jobs: [
    job("plan", at(10, 0), at(10, 2), 1),
    job("step 1 / worker", at(10, 2), at(10, 40), 2),
    job("step 2 / worker", at(10, 2), at(10, 30), 3, "failure"),
    job("integrate", at(10, 40), at(10, 45), 4),
    job("publish", at(10, 45), at(10, 47), 5),
  ] });
  write(dir, "222/anvil-step-2/demo/metrics.jsonl", stepRow(2, at(11, 5), at(11, 40), 35, [session("initial", 30, 10)], { wave_attempt: 1 }));
  write(dir, "222/jobs.json", { jobs: [job("plan", at(11, 0), at(11, 2), 11), job("step 2 / worker", at(11, 2), at(11, 40), 12), job("integrate", at(11, 40), at(11, 45), 13)] });
  return dir;
}

describe("the attempt reaches the step workflow and the driver", () => {
  const graph = loadWorkflow<Workflow>("anvil-graph.yml");
  const step = loadWorkflow<Workflow>("anvil-step.yml");
  const worker = step.jobs.worker;
  const steps = worker.steps ?? [];

  it("passes the graph's attempt to the step workflow, which takes it as an optional wave_attempt", () => {
    expect(graph.jobs.steps.with?.wave_attempt).toBe("${{ inputs.attempt }}");
    expect(step.on.workflow_call.inputs.wave_attempt).toMatchObject({ required: false, default: "0", type: "string" });
  });

  it("takes the job's deadline in its first step, from the job's own timeout", () => {
    expect(steps[0]).toMatchObject({ name: "Note the job's deadline", id: "deadline" });
    const minutes = Number(/\+ (\d+) \* 60\b/.exec(steps[0].run ?? "")?.[1]);
    expect(minutes).toBe(worker["timeout-minutes"]);
    const out = join(fresh(), "output");
    writeFileSync(out, "");
    const before = Math.floor(Date.now() / 1000);
    const res = spawnSync("bash", ["-c", steps[0].run ?? ""], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: out } });
    const after = Math.floor(Date.now() / 1000);
    expect(res.status, res.stderr).toBe(0);
    const epoch = Number(/^epoch=(\d+)$/m.exec(readFileSync(out, "utf8"))?.[1]);
    expect(epoch).toBeGreaterThanOrEqual(before + minutes * 60);
    expect(epoch).toBeLessThanOrEqual(after + minutes * 60);
  });

  it("gives the driver the attempt and the deadline", () => {
    expect(steps.find(s => s.name === "Run the step")?.env).toMatchObject({
      ANVIL_JOB_DEADLINE_EPOCH: "${{ steps.deadline.outputs.epoch }}",
      JIG_WAVE_ATTEMPT: "${{ inputs.wave_attempt }}",
    });
  });
});

describe("anvil-orchestrate-ci.sh writes wave_attempt into the metrics row", { timeout: 60000 }, () => {
  it.each([
    [{ JIG_WAVE_ATTEMPT: "1" }, 1],
    [{ JIG_WAVE_ATTEMPT: "08" }, 8],
    [{ JIG_WAVE_ATTEMPT: "0" }, 0],
    [{}, null],
  ])("with %j the row's wave_attempt is %j", (env, want) => {
    const fx = fixture();
    const { status, out, metrics } = orchestrate(fx, ["--step", "1", "--no-push"], env);
    expect(status, out).toBe(0);
    const rows = metrics.filter(r => r.kind === "step");
    expect(rows).toHaveLength(1);
    expect(rows[0].wave_attempt).toBe(want);
  });

  it("refuses an attempt that is not a number before it starts the step", () => {
    const fx = fixture();
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--no-push"], { JIG_WAVE_ATTEMPT: "1;x" });
    expect(status).not.toBe(0);
    expect(out).toContain("JIG_WAVE_ATTEMPT must be a non-negative integer (got: 1;x)");
    expect(calls).toEqual([]);
  });
});

describe("metrics.mjs: the Retried attempts column", () => {
  it("sits beside the plumbing share", () => {
    expect(COLUMNS.indexOf("Retried attempts")).toBe(COLUMNS.indexOf("Plumbing share") + 1);
  });

  it("counts a re-dispatched wave's rows, and a dead worker's job minutes as plumbing instead of leaving the split unknown", () => {
    const r = runOf(retriedWave());
    expect(r.feature_lower_bound).toBe(false);
    expect(r.retried).toEqual({ attempts: 1, runs: 1, dead_workers: 1 });
    expect(r.minutes).toMatchObject({ feature: 60, repair: 0, orchestration: 32, retried: 28, plumbing: 60, total: 120 });
    expect(r.plumbing_share).toBeCloseTo(0.5, 10);
    expect(r.orchestration_source).toBe("jobs");
    expect(r.notes).toContain("the worker job of step 2 in 111 ended without run logs, so its 28.0 min count as plumbing under Retried attempts");
    expect(r.notes.some(n => n.includes("split between feature work and plumbing is unknown"))).toBe(false);
    expect(markdownRow(r)).toBe("| t | graph | 2/2 | 60.0 | 0.0 | 0.0 | 32.0 | 50% | 1 (28.0 min lost) | 2/2 (100%) | — | — | $20.00 | $10.00 | 35.0 |");
  });

  it("counts a run whose only worker died without run logs, and still leaves the split unknown for a worker that passed without them", () => {
    const dir = retriedWave();
    write(dir, "333/jobs.json", { jobs: [job("plan", at(12, 0), at(12, 1), 21), job("step 3 / worker", at(12, 1), at(12, 21), 22, "cancelled"), job("step 3 / push", at(12, 21), at(12, 22), 23)] });
    const r = runOf(dir);
    expect(r.retried).toEqual({ attempts: 1, runs: 1, dead_workers: 2 });
    expect(r.minutes).toMatchObject({ orchestration: 34, retried: 48, plumbing: 82 });
    expect(r.notes).toContain("the worker job in 333 ended without run logs, so its 20.0 min count as plumbing under Retried attempts");
    write(dir, "333/jobs.json", { jobs: [job("step 3 / worker", at(12, 1), at(12, 21), 22)] });
    expect(runOf(dir)).toMatchObject({ feature_lower_bound: true, plumbing_share: null });
    write(dir, "111/jobs.json", { jobs: [job("step 1 / worker", at(10, 2), at(10, 40), 2), job("step 2 / worker", at(10, 2), at(10, 30), 3)] });
    rmSync(join(dir, "333"), { recursive: true });
    const passed = runOf(dir);
    expect(passed).toMatchObject({ feature_lower_bound: true, plumbing_share: null, retried: { dead_workers: 0 } });
    expect(passed.notes).toContain("the worker job of step 2 in 111 left no run logs, so the split between feature work and plumbing is unknown");
  });

  it("does not count a failed worker whose records were uploaded, nor a sequential loop, as dead", () => {
    const dir = retriedWave();
    const uploaded = [{ name: "Run the step", conclusion: "failure" }, { name: "Upload the step's records", conclusion: "success" }];
    write(dir, "111/jobs.json", { jobs: [job("step 1 / worker", at(10, 2), at(10, 40), 2), job("step 2 / worker", at(10, 2), at(10, 30), 3, "failure", uploaded)] });
    expect(runOf(dir)).toMatchObject({ feature_lower_bound: true, plumbing_share: null, retried: { dead_workers: 0 } });
    write(dir, "111/jobs.json", { jobs: [job("step 1 / worker", at(10, 2), at(10, 40), 2), job("step 2 / worker", at(10, 2), at(10, 30), 3, "failure", [{ name: "Upload the step's records", conclusion: "cancelled" }])] });
    expect(runOf(dir)).toMatchObject({ feature_lower_bound: false, retried: { dead_workers: 1 }, minutes: { retried: 28 } });
    const loop = fresh();
    write(loop, "1/demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 30), 30, [session("initial", 25, 9)]));
    write(loop, "1/jobs.json", { jobs: [job("loop", at(9, 59), at(10, 31), 1)] });
    write(loop, "2/jobs.json", { jobs: [job("loop", at(11, 0), at(13, 0), 2, "cancelled")] });
    expect(runOf(loop)).toMatchObject({ feature_lower_bound: true, retried: { dead_workers: 0 }, minutes: { retried: 0 } });
  });

  it("reads no attempt from rows that carry none, and pools the counts", () => {
    const dir = fresh();
    write(dir, "demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 30), 30, [session("initial", 25, 9)]));
    const old = runOf(dir);
    expect(old.retried).toEqual({ attempts: null, runs: 0, dead_workers: 0 });
    expect(markdownRow(old)).toContain("| ≥ 17% | — |");
    const report = computeMetrics({ plan: "docs/plans/demo.md", runs: [{ dir, label: "a" }, { dir: retriedWave(), label: "b" }] });
    expect(report.pooled).toMatchObject({ retried: { attempts: 1, runs: 1, dead_workers: 1 }, minutes: { retried: 28 } });
    const unmeasured = retriedWave();
    write(unmeasured, "222/jobs.json", { jobs: [job("step 2 / worker", at(11, 2), at(11, 40), 12), job("step 3 / worker", at(11, 2), at(11, 30), 14)] });
    const both = computeMetrics({ plan: "docs/plans/demo.md", runs: [{ dir: retriedWave(), label: "a" }, { dir: unmeasured, label: "b" }] });
    expect(both.runs[1]).toMatchObject({ plumbing_share: null, minutes: { retried: 28 } });
    expect(both.pooled).toMatchObject({ unmeasured: ["b"], retried: { attempts: 2, runs: 2, dead_workers: 2 }, minutes: { retried: 56 } });
  });
});

describe("metrics.mjs: a session resumed after a usage limit", () => {
  it("counts a limit-resume session as the session it continues, and leaves the wait out of orchestration", () => {
    const dir = fresh();
    write(dir, "w/anvil-step-1/demo/metrics.jsonl", stepRow(1, at(10, 0), at(13, 30), 210, [session("initial", 20, 3, "s1"), session("limit-resume", 30, 9, "s1")], { limit_waits: 1, limit_wait_s: 9000, wave_attempt: 0 }));
    write(dir, "w/anvil-step-2/demo/metrics.jsonl", stepRow(2, at(10, 0), at(10, 32), 32, [session("initial", 10, 2, "s2"), session("grade", 5, 3, "s2"), session("limit-resume", 5, 4, "s2")], { limit_waits: 1, limit_wait_s: 900, wave_attempt: 0 }));
    write(dir, "w/jobs.json", { jobs: [job("plan", at(9, 58), at(10, 0), 1), job("step 1 / worker", at(10, 0), at(13, 32), 2), job("step 2 / worker", at(10, 0), at(10, 34), 3)] });
    write(dir, "w/anvil-step-1/demo/reviews/step-1-code-review-a.json", { schema: 1, step: 1, agent: "code-review", agentId: "a", startedAt: at(13, 0), at: at(13, 10), tree: "t", verdict: "PASS", blockers: [] });
    const r = runOf(dir);
    expect(r.by_step.map(s => [s.step, s.feature_min, s.review_min, s.repair_min])).toEqual([[1, 40, 10, 0], [2, 10, 0, 10]]);
    expect(r.minutes).toMatchObject({ feature: 50, review: 10, repair: 10, limit_wait: 162, orchestration: 16, plumbing: 26, total: 86 });
    expect(r.limit_waits).toBe(2);
    expect(r.retried).toEqual({ attempts: 0, runs: 0, dead_workers: 0 });
    expect(r.notes).toContain("162.0 min waited for a usage limit to reset are left out of orchestration and the plumbing share");
    expect(r.notes).toContain("the cost may count spend twice: 3 resumed sessions may report the session's earlier spend, and perhaps its time, as their own");
  });

  it("takes the wait off a review that straddles it, and caps the wait at the row's time outside its sessions", () => {
    const dir = fresh();
    write(dir, "demo/metrics.jsonl", stepRow(1, at(10, 0), at(13, 30), 210, [session("initial", 20, 3, "s1"), session("limit-resume", 30, 9, "s1")], { limit_waits: 1, limit_wait_s: 9000 }));
    const review = (id: string, start: string, end: string, tree: string) => write(dir, `demo/reviews/step-1-code-review-${id}.json`, { schema: 1, step: 1, agent: "code-review", agentId: id, startedAt: start, at: end, tree, verdict: "PASS", blockers: [] });
    review("a", at(10, 5), at(10, 10), "t1");
    review("b", at(13, 0), at(13, 10), "t2");
    expect(runOf(dir).by_step[0]).toMatchObject({ feature_min: 15, review_min: 35, review_rounds: 2 });
    expect(reviewTime([{ tree: "a", start: 0, end: 5 * MIN }, { tree: "b", start: 60 * MIN, end: 65 * MIN }], 0, 100 * MIN, 30 * MIN).ms).toBe(35 * MIN);
    expect(reviewTime([{ tree: "a", start: 0, end: 5 * MIN }, { tree: "b", start: 10 * MIN, end: 15 * MIN }], 0, 100 * MIN, 30 * MIN).ms).toBe(15 * MIN);
    const oneSide = fresh();
    write(oneSide, "demo/metrics.jsonl", stepRow(1, at(10, 0), at(13, 30), 210, [session("initial", 10, 3, "s1"), session("limit-resume", 40, 9, "s1")], { limit_waits: 1, limit_wait_s: 9000 }));
    write(oneSide, "demo/reviews/step-1-code-review-c.json", { schema: 1, step: 1, agent: "code-review", agentId: "c", startedAt: at(13, 0), at: at(13, 3), tree: "t1", verdict: "CHANGES_REQUESTED", blockers: [] });
    write(oneSide, "demo/reviews/step-1-code-review-d.json", { schema: 1, step: 1, agent: "code-review", agentId: "d", startedAt: at(13, 10), at: at(13, 13), tree: "t2", verdict: "PASS", blockers: [] });
    expect(runOf(oneSide).by_step[0]).toMatchObject({ feature_min: 37, review_min: 13, review_rounds: 2 });
    const short = fresh();
    write(short, "demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 40), 40, [session("initial", 20, 3), session("limit-resume", 10, 2)], { limit_waits: 1, limit_wait_s: 1200 }));
    expect(runOf(short).minutes).toMatchObject({ limit_wait: 10, orchestration: 0 });
    const noWall = fresh();
    write(noWall, "demo/metrics.jsonl", JSON.stringify({ ...JSON.parse(stepRow(1, at(10, 0), at(10, 40), 40, [session("initial", 20, 3)], { limit_waits: 1, limit_wait_s: 1200 })), wall_s: null }));
    expect(runOf(noWall).minutes).toMatchObject({ limit_wait: 0 });
  });

  it("reads the digest of a limit-resume session as that session's newest", () => {
    const dir = fresh();
    const digest = (turns: number, final: number, peak: number) => ({ schema: 1, session: "s1", model: "m", turn_count: turns, final_prompt: final, peak_prompt: peak, turns: [], compactions: [], tools: { calls: {}, largest_results: [] }, skipped_lines: 0 });
    write(dir, "demo/metrics.jsonl", stepRow(1, at(10, 0), at(13, 30), 210, [session("initial", 20, 3, "s1"), session("limit-resume", 30, 9, "s1")], { limit_waits: 1, limit_wait_s: 9000 }));
    write(dir, "demo/step-1.digest.json", digest(4, 1000, 2000));
    write(dir, "demo/step-1.l1.digest.json", digest(9, 3000, 5000));
    const r = runOf(dir);
    expect(r.by_step[0]).toMatchObject({ final_prompt: 3000, peak_prompt: 5000 });
    write(dir, "demo/step-1.r1.digest.json", digest(12, 4000, 6000));
    write(dir, "demo/step-1.l2.digest.json", digest(7, 2500, 2600));
    expect(runOf(dir).by_step[0]).toMatchObject({ final_prompt: 4000, peak_prompt: 6000 });
    expect(r.notes.some(n => n.includes("session digest"))).toBe(false);
  });
});

describe("report.mjs names the retried runs", () => {
  it("says how many of the runs were a wave dispatched again, and shows the column", () => {
    const root = fresh();
    write(root, "docs/plans/demo.md", "# Implementation Plan: Demo\n\n**Slug**: demo | **Issue**: #7\n\n## Goal\n\nShip the demo.\n\n## Phased steps\n\n### Step 1 — One ✅ DONE (2026-10-10)\n- **Files**: `a.txt` (🟢)\n- **Depends on**: none\n\n### Step 2 — Two ✅ DONE (2026-10-10)\n- **Files**: `b.txt` (🟢)\n- **Depends on**: none\n\n## Escalations\n\n## Residuals\n- none\n\n## Autonomous Decisions (taken during unattended implementation)\n");
    const records = retriedWave();
    expect(reportMain(["--plan", "docs/plans/demo.md", "--root", root, "--records", records, "--wave", "1", "--out", "body.md", "--format=verdict"], { out: () => {}, err: () => {}, env: {} })).toBe(0);
    const body = readFileSync(join(root, "body.md"), "utf8");
    expect(body).toContain("They cover every wave this run passed along (2 runs, 1 of them a wave dispatched again after a worker's runner died), each Actions run counted once.");
    expect(body).toContain("| 2 runs | graph | 2/2 | 60.0 | 0.0 | 0.0 | 32.0 | 50% | 1 (28.0 min lost) |");
  });
});
