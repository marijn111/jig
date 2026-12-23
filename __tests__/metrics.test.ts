import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { COLUMNS, KILL_SHARE, killLine, reviewTime, collectRun, computeMetrics, computeRun, discoverSlug, fetchRunJobs, main, markdownRow, readJobs, renderMarkdown } from "@/jig/bin/metrics.mjs";
import { main as reportMain, ownRun, reportMetrics } from "@/jig/bin/report.mjs";
import { JIG } from "./paths";

const FIXTURES = join(JIG, "__tests__/fixtures/runs");
const CLEAN = join(FIXTURES, "clean");
const REPAIR = join(FIXTURES, "repair");

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-metrics-"));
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
const run = (args: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(args, { out: (s: string) => out.push(s), err: (s: string) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
};
const at = (h: number, m: number) => `2026-10-10T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`;
const session = (kind: string, min: number | null, cost: number | null) => (min === null ? { kind, rc: 1, unreadable: true } : { kind, rc: 0, duration_ms: min * 60000, total_cost_usd: cost });
const stepRow = (step: number, start: string, end: string, wallMin: number, sessions: object[], extra: object = {}) => JSON.stringify({
  schema: 1, plan: "docs/plans/demo.md", kind: "step", step, outcome: "done", started_at: start, ended_at: end, wall_s: wallMin * 60,
  total_cost_usd: sessions.reduce((a, s: { total_cost_usd?: number }) => a + (s.total_cost_usd ?? 0), 0),
  grade_rounds: sessions.filter((s: { kind?: string }) => s.kind === "grade").length, transient_retries: sessions.filter((s: { kind?: string }) => s.kind === "retry").length, sessions, ...extra,
});
const job = (name: string, s: string, e: string, id: number) => ({ name, databaseId: id, status: "completed", conclusion: "success", startedAt: s, completedAt: e });
const runOf = (dir: string, opts: { planText?: string | null; jobData?: unknown[] } = {}) =>
  computeRun(collectRun({ dir, slug: "demo", jobData: opts.jobData ?? [] }), { label: "t", planText: opts.planText ?? null });

describe("metrics.mjs on the fixture run logs", () => {
  it("a clean graph run: all feature work in the sessions, the rest of the jobs' time is orchestration", () => {
    const r = computeMetrics({ plan: "docs/plans/demo.md", planText: readFileSync(join(CLEAN, "plan.md"), "utf8"), runs: [{ dir: CLEAN, label: "clean" }] }).runs[0];
    expect(r.mode).toBe("graph");
    expect(r.minutes).toEqual({ feature: 70, review: 0, repair: 0, orchestration: 29, plumbing: 29, total: 99, retried: 0, limit_wait: 0, elapsed: 59 });
    expect(r.plumbing_share).toBeCloseTo(29 / 99, 10);
    expect(r.orchestration_source).toBe("jobs");
    expect(r.jobs).toEqual({ counted: 9, incomplete: 1 });
    expect(r.steps).toEqual({ attempted: 2, done: 2, first_pass: 2 });
    expect(r.first_pass_rate).toBe(1);
    expect([r.grade_rounds, r.transient_retries, r.review_verdicts]).toEqual([0, 0, 2]);
    expect([r.cost_usd, r.cost_complete, r.median_step_cost_usd, r.median_step_min]).toEqual([27.75, true, 13.88, 39]);
    expect([r.human_decisions, r.open_escalations]).toEqual([0, 0]);
    expect(r.notes).toEqual(["1 job had not finished and is not counted"]);
  });

  it("two grade rounds and a resume are repair, and only the clean step passes first time", () => {
    const r = computeMetrics({ plan: "docs/plans/demo.md", planText: readFileSync(join(REPAIR, "plan.md"), "utf8"), runs: [{ dir: REPAIR, label: "repair" }] }).runs[0];
    expect(r.minutes).toEqual({ feature: 75, review: 0, repair: 15, orchestration: 52, plumbing: 67, total: 142, retried: 0, limit_wait: 0, elapsed: 103 });
    expect(r.plumbing_share).toBeCloseTo(67 / 142, 10);
    expect([r.grade_rounds, r.transient_retries]).toEqual([2, 1]);
    expect(r.steps).toEqual({ attempted: 3, done: 3, first_pass: 1 });
    expect(r.first_pass_rate).toBeCloseTo(1 / 3, 10);
    expect([r.cost_usd, r.cost_complete, r.median_step_cost_usd, r.median_step_min]).toEqual([41, true, 13, 35]);
    expect(r.human_decisions).toBe(1);
    expect(r.by_step.map(s => [s.step, s.feature_min, s.repair_min, s.first_pass])).toEqual([[1, 30, 6, false], [2, 20, 9, false], [3, 25, 0, true]]);
    expect(r.by_step[0]).toMatchObject({ review_verdicts: 2, review_blockers: 1 });
    expect(r.notes).toEqual(["the cost may count spend twice: 3 resumed sessions may report the session's earlier spend, and perhaps its time, as their own"]);
  });

  it("prints the fixture's markdown row under the COLUMNS header, reading the fixture's plan.md", () => {
    const clean = run(["--fixture", CLEAN, "--format=md"]);
    expect(clean.code).toBe(0);
    expect(clean.out.split("\n")).toEqual([
      `| ${COLUMNS.join(" | ")} |`,
      `| ${COLUMNS.map(() => "---").join(" | ")} |`,
      "| clean | graph | 2/2 | 70.0 | 0.0 | 0.0 | 29.0 | 29% | — | 2/2 (100%) | 0 | 0 | $27.75 | $13.88 | 39.0 |",
    ]);
    const repair = run(["--fixture", REPAIR, "--format=md"]);
    expect(repair.out.split("\n")[2]).toBe("| repair | graph | 3/3 | 75.0 | 0.0 | 15.0 | 52.0 | 47% | — | 1/3 (33%) | 1 | 0 | $41.00 | $13.00 | 35.0 |");
  });

  it("words the kill line for a share over the threshold and for a lower bound under it", () => {
    const base = { runs: ["a", "b", "c"], unmeasured: [], threshold: KILL_SHARE };
    expect(killLine({ ...base, plumbing_share: 0.504, over: true, lower_bound: false })).toBe("Kill criterion over a, b, c: plumbing share 50.4% against 50%, over the threshold.");
    expect(killLine({ ...base, plumbing_share: 0.5, over: false, lower_bound: false })).toBe("Kill criterion over a, b, c: plumbing share 50.0% against 50%, under the threshold.");
    expect(killLine({ ...base, plumbing_share: 0.3, over: false, lower_bound: true })).toBe("Kill criterion over a, b, c: plumbing share ≥ 30.0% against 50%, under the threshold, but only as a lower bound.");
    expect(killLine(null)).toBeNull();
  });

  it("pools several runs and applies the kill criterion to the first three", () => {
    const report = computeMetrics({ plan: "docs/plans/demo.md", runs: [{ dir: CLEAN, label: "a" }, { dir: REPAIR, label: "b" }, { dir: REPAIR, label: "c" }, { dir: CLEAN, label: "d" }] });
    expect(report.pooled!.runs).toEqual(["a", "b", "c", "d"]);
    expect(report.pooled!.minutes.total).toBe(99 + 142 + 142 + 99);
    expect(report.pooled!.steps).toEqual({ attempted: 10, done: 10, first_pass: 6 });
    expect(report.kill_criterion!.runs).toEqual(["a", "b", "c"]);
    expect(report.kill_criterion!.plumbing_share).toBeCloseTo((29 + 67 + 67) / (99 + 142 + 142), 10);
    expect(report.kill_criterion).toMatchObject({ threshold: KILL_SHARE, over: false, lower_bound: false, unmeasured: [] });
    const md = renderMarkdown(report).split("\n");
    expect(md).toHaveLength(2 + 4 + 1 + 2);
    expect(md[6]).toMatch(/^\| all 4 runs \| graph \| 10\/10 \| /);
    expect(md[8]).toBe("Kill criterion over a, b, c: plumbing share 42.6% against 50%, under the threshold.");
    expect(computeMetrics({ plan: "docs/plans/demo.md", runs: [{ dir: CLEAN, label: "a" }, { dir: REPAIR, label: "b" }] }).kill_criterion).toBeNull();
    const empty = fresh();
    const partial = computeMetrics({ plan: "docs/plans/demo.md", runs: [{ dir: CLEAN, label: "a" }, { dir: REPAIR, label: "b" }, { dir: empty, label: "c" }] });
    expect(partial.pooled).toMatchObject({ run: "all 3 runs (2 measured)", unmeasured: ["c"], minutes: { total: 99 + 142, orchestration: 29 + 52 } });
    expect(partial.kill_criterion).toMatchObject({ runs: ["a", "b", "c"], unmeasured: ["c"], plumbing_share: null, over: null });
    const partialMd = renderMarkdown(partial).split("\n");
    expect(partialMd[5]).toMatch(/^\| all 3 runs \(2 measured\) \| /);
    expect(partialMd.at(-1)).toBe("Kill criterion over a, b, c: plumbing share unknown against 50%, not decidable (unmeasured: c).");
  });
});

describe("metrics.mjs edge cases", () => {
  it("counts a first session's review span as review, not feature or repair, and leaves reviews outside that session alone", () => {
    const dir = fresh();
    const review = (step: number, tree: string, start: string, end: string, id: string) =>
      write(dir, `demo/reviews/step-${step}-code-review-${id}.json`, { schema: 1, step, agent: "code-review", agentId: id, startedAt: start, at: end, tree, verdict: "PASS", blockers: [] });
    write(dir, "demo/metrics.jsonl", [
      stepRow(1, at(10, 0), at(10, 40), 40, [session("initial", 40, 4)]),
      stepRow(2, at(10, 0), at(10, 20), 20, [session("initial", 20, 2)]),
      stepRow(3, at(10, 0), at(11, 0), 60, [session("initial", 30, 3), session("grade", 30, 3)]),
    ].join("\n"));
    review(1, "a", at(10, 10), at(10, 15), "r1");
    review(1, "a", at(10, 11), at(10, 16), "r2");
    review(1, "b", at(10, 20), at(10, 25), "r3");
    review(1, "c", at(10, 30), at(10, 36), "r4");
    review(2, "a", at(10, 10), at(10, 15), "r5");
    review(3, "a", at(10, 10), at(10, 15), "r6");
    review(3, "b", at(10, 40), at(10, 45), "r7");
    const r = runOf(dir);
    expect(r.by_step.map(s => [s.step, s.feature_min, s.review_min, s.review_rounds, s.repair_min])).toEqual([[1, 14, 26, 3, 0], [2, 15, 5, 1, 0], [3, 25, 5, 1, 30]]);
    expect(r.minutes).toMatchObject({ feature: 54, review: 36, repair: 30 });
    expect(r.plumbing_share).toBeCloseTo((30 + r.minutes.orchestration!) / r.minutes.total!, 10);
    expect(r.review_share).toBeCloseTo(36 / r.minutes.total!, 10);
  });

  it("spans review from the first verdict's start to the last one's end, and counts a revert, a resumed reviewer and a late verdict as rounds", () => {
    const m = (x: number) => x * 60000;
    expect(reviewTime([{ tree: "a", start: m(10), end: m(15) }, { tree: "b", start: m(20), end: m(25) }, { tree: "a", start: m(30), end: m(35) }], 0, m(40))).toEqual({ ms: m(25), rounds: 3 });
    expect(reviewTime([{ tree: "b", start: m(10), end: m(35) }, { tree: "a", start: m(10), end: m(15) }], 0, m(60))).toEqual({ ms: m(25), rounds: 2 });
    expect(reviewTime([{ tree: "a", start: m(10), end: m(15) }, { tree: "b", start: m(38), end: m(41) }], 0, m(40))).toEqual({ ms: m(30), rounds: 2 });
    expect(reviewTime([{ tree: "none:r1:1", start: m(10), end: m(15) }, { tree: "none:r2:2", start: m(10), end: m(16) }], 0, m(40))).toEqual({ ms: m(6), rounds: 1 });
    expect(reviewTime([{ tree: "a", start: m(10), end: m(15) }, { tree: "a", start: m(11), end: m(16) }], 0, m(40))).toEqual({ ms: m(6), rounds: 1 });
    expect(reviewTime([{ tree: "a", start: m(41), end: m(45) }], 0, m(40))).toEqual({ ms: 0, rounds: 0 });
  });

  it("counts a step's later attempt as repair, and a blocked first attempt is not a first pass", () => {
    const dir = fresh();
    write(dir, "demo/metrics.jsonl", [
      stepRow(1, at(10, 0), at(10, 15), 15, [session("initial", 10, 4)], { outcome: "blocked" }),
      "not json",
      stepRow(1, at(11, 0), at(11, 14), 14, [session("initial", 12, 5)]),
      JSON.stringify({ schema: 1, kind: "review", step: null, outcome: "GO", started_at: at(11, 20), ended_at: at(11, 30), wall_s: 600, total_cost_usd: 2, sessions: [session("initial", 9, 2)] }),
    ].join("\n"));
    const r = runOf(dir);
    expect(r.mode).toBe("sequential");
    expect(r.minutes).toMatchObject({ feature: 10, repair: 12, orchestration: 17, plumbing: 29, total: 39 });
    expect(r.orchestration_source).toBe("run logs");
    expect(r.steps).toEqual({ attempted: 1, done: 1, first_pass: 0 });
    expect(r.cost_usd).toBe(11);
    expect(r.median_step_min).toBe(29);
    expect(r.notes).toContain("1 run-log entry could not be read");
    expect(markdownRow(r)).toBe("| t | sequential | 1/1 | 10.0 | 0.0 | 12.0 | ≥ 17.0 | ≥ 74% | — | 0/1 (0%) | — | — | $11.00 | $9.00 | 29.0 |");
  });

  it("reads a cloud step from its cloud record, skips the dod sidecars, and leaves its cost open", () => {
    const dir = fresh();
    write(dir, "anvil-step-1/demo/cloud/step-1.json", { plan: "docs/plans/demo.md", step: 1, fired_at: at(10, 5), resolved_at: at(10, 45), outcome: "done" });
    write(dir, "anvil-step-1/demo/dod/step-1.json", { source: "cloud", termination: { decision: "done", problems: [], reviews: [] } });
    write(dir, "anvil-step-1/demo/dod/step-1.sessions.json", ["x"]);
    write(dir, "anvil-step-1/demo/dod/step-1.bounces.json", { session: "x", blocks: 2 });
    write(dir, "anvil-step-2/demo/cloud/step-2.json", { plan: "docs/plans/demo.md", step: 2, fired_at: null, outcome: "not-fired", error: "401" });
    const jobs = { jobs: [job("step 1 / cloud", at(10, 4), at(10, 46), 1), job("step 2 / cloud", at(10, 4), at(10, 5), 2)] };
    const r = runOf(dir, { jobData: [jobs] });
    expect(r.mode).toBe("cloud");
    expect(r.minutes).toMatchObject({ feature: 40, repair: 0, orchestration: 3 });
    expect(r.steps).toEqual({ attempted: 2, done: 1, first_pass: 1 });
    expect([r.cost_usd, r.cost_complete]).toEqual([null, false]);
    expect(r.by_step[1]).toMatchObject({ outcome: "not-fired", first_pass: false });
    expect(r.notes).toEqual([]);
    expect(markdownRow(r)).toContain("| — | — | — | 40.0 |");
  });

  it("reads a cloud step's tokens and grade rounds and still marks its cost a lower bound", () => {
    const dir = fresh();
    write(dir, "anvil-step-1/demo/cloud/step-1.json", { step: 1, fired_at: at(10, 5), resolved_at: at(10, 45), outcome: "done", grade_rounds: 2, usage: { prompt: 378296, output: 1357, transcripts: 3 } });
    write(dir, "anvil-step-1/demo/cloud/step-1.refusals", "2\n");
    write(dir, "anvil-step-2/demo/cloud/step-2.json", { step: 2, fired_at: at(10, 5), resolved_at: at(10, 25), outcome: "done", grade_rounds: 0, usage: { prompt: 1000, output: 10, transcripts: 1 } });
    const jobs = { jobs: [job("step 1 / cloud", at(10, 4), at(10, 46), 1), job("step 2 / cloud", at(10, 4), at(10, 26), 2)] };
    const tokens = "the cost does not price the cloud sessions' 379,296 prompt and 1,367 output tokens, a lower bound and a token count, not a cost";
    const r = runOf(dir, { jobData: [jobs] });
    expect(r.by_step.map(s => [s.step, s.outcome, s.grade_rounds, s.first_pass])).toEqual([[1, "done", 2, false], [2, "done", 0, true]]);
    expect([r.grade_rounds, r.steps, r.minutes.repair]).toEqual([2, { attempted: 2, done: 2, first_pass: 1 }, 0]);
    expect([r.cost_usd, r.cost_complete]).toEqual([null, false]);
    expect(r.notes).toEqual([tokens]);
    write(dir, "anvil-step-3/demo/metrics.jsonl", stepRow(3, at(10, 5), at(10, 30), 25, [session("initial", 20, 8)]));
    const mixed = runOf(dir, { jobData: [{ jobs: [...jobs.jobs, job("step 3 / worker", at(10, 4), at(10, 31), 3)] }] });
    expect([mixed.cost_usd, mixed.cost_complete, mixed.steps.first_pass]).toEqual([8, false, 2]);
    expect(mixed.notes).toEqual(["the cost is a lower bound: a cloud session, an unreadable session or an interrupted step left no figure", tokens]);
    expect(markdownRow(mixed)).toContain("| ≥ $8.00 |");
    write(dir, "anvil-step-2/demo/cloud/step-2.json", { step: 2, fired_at: at(10, 5), resolved_at: at(10, 25), outcome: "done", grade_rounds: -1, usage: { prompt: "1000", output: 10 } });
    const odd = runOf(dir, { jobData: [{ jobs: [...jobs.jobs, job("step 3 / worker", at(10, 4), at(10, 31), 3)] }] });
    expect(odd.by_step[1]).toMatchObject({ grade_rounds: 0, first_pass: true });
    expect(odd.notes).toContain("the cost does not price the cloud sessions' 378,296 prompt and 1,357 output tokens, a lower bound and a token count, not a cost");
  });

  it("marks a cost a lower bound when a session left no figure, and counts the session as unmeasured", () => {
    const dir = fresh();
    write(dir, ".anvil-runs/demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 30), 30, [session("initial", 20, 7), session("retry", null, null)], { transient_retries: 1 }));
    const r = runOf(dir);
    expect([r.cost_usd, r.cost_complete]).toEqual([7, false]);
    expect(r.notes).toContain("1 session left no duration");
    expect(markdownRow(r)).toContain("| ≥ $7.00 | — |");
  });

  it("leaves the split unknown when a step's first session left no duration, as an interrupted row does", () => {
    const dir = fresh();
    write(dir, "anvil-step-1/demo/metrics.jsonl", stepRow(1, at(10, 0), at(15, 50), 350, [], { outcome: "interrupted", total_cost_usd: 0, duration_ms: 0 }));
    write(dir, "anvil-step-2/demo/metrics.jsonl", stepRow(2, at(10, 0), at(10, 40), 40, [session("initial", 35, 12)]));
    const r = runOf(dir);
    expect(r.minutes).toMatchObject({ feature: 35, repair: 0, orchestration: null, plumbing: null, total: null });
    expect([r.plumbing_share, r.feature_lower_bound, r.cost_usd, r.cost_complete, r.median_step_cost_usd]).toEqual([null, true, 12, false, 12]);
    expect(r.steps).toEqual({ attempted: 2, done: 1, first_pass: 1 });
    expect(r.notes).toContain("a step's first session left no duration, so the split between feature work and plumbing is unknown");
    expect(r.notes).toContain("the cost is a lower bound: a cloud session, an unreadable session or an interrupted step left no figure");
    expect(markdownRow(r)).toBe("| t | graph | 1/2 | ≥ 35.0 | ≥ 0.0 | 0.0 | — | — | — | 1/2 (50%) | — | — | ≥ $12.00 | $12.00 | 195.0 |");
    const unread = fresh();
    write(unread, "demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 30), 30, [session("initial", null, null), session("grade", 5, 1)]));
    expect(runOf(unread)).toMatchObject({ plumbing_share: null, feature_lower_bound: true, minutes: { feature: 0, repair: 5 } });
    const unresolved = fresh();
    write(unresolved, "anvil-step-1/demo/cloud/step-1.json", { step: 1, fired_at: at(10, 5), resolved_at: null, outcome: null });
    expect(runOf(unresolved)).toMatchObject({ plumbing_share: null, feature_lower_bound: true });
    const stopped = fresh();
    write(stopped, "demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 1), 1, [], { outcome: "blocked", total_cost_usd: 0 }));
    expect(runOf(stopped)).toMatchObject({ feature_lower_bound: false, cost_usd: 0, cost_complete: true, minutes: { feature: 0, orchestration: 1, plumbing: 1 }, plumbing_share: 1 });
    write(stopped, "demo/metrics.jsonl", [
      stepRow(1, at(10, 0), at(10, 1), 1, [], { outcome: "blocked", total_cost_usd: 0 }),
      stepRow(1, at(11, 0), at(11, 32), 32, [session("initial", 30, 9)]),
    ].join("\n"));
    expect(runOf(stopped)).toMatchObject({ minutes: { feature: 30, repair: 0, orchestration: 3 }, steps: { attempted: 1, done: 1, first_pass: 1 } });
  });

  it("orders a never-fired cloud attempt before a row of the same step, so the row is the step's first", () => {
    const dir = fresh();
    write(dir, "anvil-step-1/demo/cloud/step-1.json", { step: 1, fired_at: null, outcome: "not-fired", error: "401" });
    write(dir, "anvil-step-1/demo/metrics.jsonl", stepRow(1, at(11, 0), at(11, 32), 32, [session("initial", 30, 9)]));
    const r = runOf(dir);
    expect(r.by_step[0]).toMatchObject({ attempts: 2, outcome: "done", first_pass: true, feature_min: 30, repair_min: 0 });
    expect(r.steps).toEqual({ attempted: 1, done: 1, first_pass: 1 });
  });

  it("counts the attempt after an interrupted one as repair, and leaves the split unknown", () => {
    const dir = fresh();
    write(dir, "demo/metrics.jsonl", [
      stepRow(1, at(10, 0), at(15, 50), 350, [], { outcome: "interrupted", total_cost_usd: 0 }),
      stepRow(1, at(16, 0), at(16, 32), 32, [session("initial", 30, 9)]),
    ].join("\n"));
    const r = runOf(dir);
    expect(r.by_step[0]).toMatchObject({ attempts: 2, outcome: "done", first_pass: false, feature_min: 0, repair_min: 30 });
    expect(r).toMatchObject({ feature_lower_bound: true, plumbing_share: null, cost_complete: false });
  });

  it("counts the attempt after an unresolved cloud attempt as repair", () => {
    const dir = fresh();
    write(dir, "anvil-step-1/demo/cloud/step-1.json", { step: 1, fired_at: at(10, 5), resolved_at: null, outcome: null });
    write(dir, "anvil-step-1/demo/metrics.jsonl", stepRow(1, at(16, 0), at(16, 32), 32, [session("initial", 30, 9)]));
    const r = runOf(dir);
    expect(r.by_step[0]).toMatchObject({ attempts: 2, first_pass: false, feature_min: 0, repair_min: 30 });
    expect(r).toMatchObject({ feature_lower_bound: true, plumbing_share: null });
  });

  it("leaves the cost open for an interrupted step even when its row lists sessions", () => {
    const dir = fresh();
    write(dir, "demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 30), 30, [session("initial", 20, 7)], { outcome: "interrupted" }));
    const r = runOf(dir);
    expect([r.cost_usd, r.cost_complete]).toEqual([7, false]);
    expect(markdownRow(r)).toContain("| ≥ $7.00 |");
  });

  it("words the kill line when no run measured any time", () => {
    expect(killLine({ runs: ["a", "b", "c"], unmeasured: [], threshold: KILL_SHARE, plumbing_share: null, over: null, lower_bound: false })).toBe(
      "Kill criterion over a, b, c: plumbing share unknown against 50%, not decidable (no time measured).",
    );
  });

  it("asks gh for a run on a GitHub Enterprise host through a host-qualified --repo", () => {
    const calls: string[][] = [];
    const spawn = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return { status: 0, stdout: JSON.stringify({ jobs: [] }), stderr: "" };
    };
    expect(fetchRunJobs("https://ghe.example.com/o/r/actions/runs/9/attempts/2", { spawn })).toEqual({ jobs: { jobs: [] } });
    expect(calls).toEqual([["gh", "run", "view", "9", "--repo", "ghe.example.com/o/r", "--json", "jobs"]]);
  });

  it("pairs each wave's jobs with that wave's run logs, and says when a wave's half is missing", () => {
    const dir = fresh();
    write(dir, "111/anvil-step-1/demo/metrics.jsonl", stepRow(1, at(10, 5), at(10, 40), 35, [session("initial", 30, 10)]));
    write(dir, "222/anvil-step-2/demo/metrics.jsonl", stepRow(2, at(12, 5), at(12, 40), 35, [session("initial", 30, 10)]));
    write(dir, "222/jobs.json", { jobs: [job("plan", at(12, 0), at(12, 2), 1), job("step 2 / worker", at(12, 2), at(12, 45), 2), job("integrate", at(12, 45), at(12, 50), 3)] });
    const r = runOf(dir);
    expect(r.minutes).toMatchObject({ feature: 60, orchestration: 25 });
    expect(r.orchestration_source).toBe("run logs");
    expect(r.notes).toContain("some run logs have no jobs file beside them, so their orchestration counts only what the logs show");
    expect(markdownRow(r)).toContain("| 60.0 | 0.0 | 0.0 | ≥ 25.0 | ≥ 29% |");
    write(dir, "111/jobs.json", { jobs: [job("plan", at(10, 0), at(10, 2), 11), job("step 1 / worker", at(10, 2), at(10, 45), 12)] });
    expect(runOf(dir)).toMatchObject({ orchestration_source: "jobs", minutes: { orchestration: 35 } });
    write(dir, "333/jobs.json", { jobs: [job("step 3 / worker", at(14, 0), at(14, 40), 31)] });
    const lost = runOf(dir);
    expect(lost).toMatchObject({ plumbing_share: null, minutes: { orchestration: null } });
    expect(lost.notes).toContain("the jobs of 333 ran step workers but left no run logs, so the split between feature work and plumbing is unknown");
    const noWorker = fresh();
    write(noWorker, "anvil-step-1/demo/metrics.jsonl", stepRow(1, at(10, 5), at(10, 40), 35, [session("initial", 30, 10)]));
    write(noWorker, "jobs.json", { jobs: [job("plan", at(10, 0), at(10, 2), 1), job("step 2 / worker", at(10, 2), at(10, 45), 2)] });
    const missing = runOf(noWorker);
    expect(missing.orchestration_source).toBe("run logs");
    expect(missing.notes).toContain("no worker job was read for step 1, so the jobs of its Actions run are missing");
    expect(missing).toMatchObject({ plumbing_share: null, feature_lower_bound: true });
    expect(missing.notes).toContain("the worker job of step 2 in the run left no run logs, so the split between feature work and plumbing is unknown");
    const nested = fresh();
    write(nested, "jobs.json", { jobs: [job("plan", at(9, 0), at(9, 10), 1)] });
    write(nested, "w1/anvil-step-1/demo/metrics.jsonl", stepRow(1, at(10, 5), at(10, 40), 35, [session("initial", 30, 10)]));
    write(nested, "w1/jobs.json", { jobs: [job("step 1 / worker", at(10, 0), at(10, 45), 2)] });
    expect(runOf(nested)).toMatchObject({ orchestration_source: "jobs", minutes: { feature: 30, orchestration: 25 } });
  });

  it("counts human decisions in the decisions chapter only", () => {
    const text = "# P\n\n## Goal\n\n### Decision (Step 1) — Human: quoted elsewhere\n\n## Autonomous Decisions (taken during unattended implementation)\n\n### Decision (Step 2) — Human: B\n\n### Decision (Step 3) — Kept it\n";
    const dir = fresh();
    write(dir, "demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 5), 5, [session("initial", 4, 1)]));
    expect(runOf(dir, { planText: text }).human_decisions).toBe(1);
  });

  it("reports unmeasurable, not zero, when a run has jobs but no run logs", () => {
    const dir = fresh();
    write(dir, "jobs.json", { jobs: [job("plan", at(10, 0), at(10, 2), 1)] });
    const r = runOf(dir);
    expect(r.minutes).toMatchObject({ feature: null, repair: null, orchestration: 2, plumbing: null, total: null });
    expect(r.plumbing_share).toBeNull();
    expect(r.first_pass_rate).toBeNull();
    expect(r.notes).toContain("no run logs found, so only the jobs' time is known");
    expect(markdownRow(r)).toBe("| t | sequential | 0/0 | — | — | — | 2.0 | — | — | — | — | — | — | — | — |");
  });

  it("treats jobs that cover less than the run logs as a lower bound", () => {
    const dir = fresh();
    write(dir, "demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 30), 30, [session("initial", 25, 9)]));
    write(dir, "jobs.json", { jobs: [job("plan", at(9, 58), at(10, 0), 1)] });
    const r = runOf(dir);
    expect(r.minutes).toMatchObject({ feature: 25, orchestration: 5 });
    expect(r.orchestration_source).toBe("run logs");
    expect(r.notes).toContain("the jobs of the run cover less time than its run logs, so its orchestration counts the run logs instead");
    expect(markdownRow(r)).toContain("| ≥ 5.0 | ≥ 17% |");
  });

  it("keeps only completed jobs, drops skipped ones and refuses other shapes", () => {
    expect(readJobs({ nope: 1 })).toBeNull();
    const parsed = readJobs([job("a", at(10, 0), at(10, 3), 1), { name: "step 1 / cloud", status: "completed", conclusion: "skipped", startedAt: at(10, 4), completedAt: at(10, 3) }, { name: "b", status: "in_progress", startedAt: at(10, 0), completedAt: "0001-01-01T00:00:00Z" }, { name: "c", status: "completed", startedAt: at(10, 5), completedAt: at(10, 1) }]);
    expect(parsed?.done.map((j: { name: string; ms: number }) => [j.name, j.ms])).toEqual([["a", 180000]]);
    expect(parsed?.incomplete).toBe(2);
  });

  it("finds the plan from the run logs, refuses logs of two plans, and checks its arguments", () => {
    const one = fresh();
    write(one, "anvil-step-1/demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 5), 5, [session("initial", 4, 1)]));
    expect(discoverSlug([one])).toBe("demo");
    write(one, "anvil-step-2/other/metrics.jsonl", stepRow(2, at(10, 0), at(10, 5), 5, [session("initial", 4, 1)]));
    expect(() => discoverSlug([one])).toThrow(/more than one plan \(demo, other\); pass --plan/);
    expect(run(["--run", one]).err).toMatch(/more than one plan/);
    expect(run(["--plan", "docs/plans/demo.md", "--root", one, "--run", ".", "--format=md"]).err).toMatch(/ENOENT/);
    write(one, "docs/plans/demo.md", "# Demo\n");
    expect(run(["--plan", "docs/plans/demo.md", "--root", one, "--run", ".", "--format=md"]).out).toMatch(/\n\| r\d+ \| graph \| 1\/1 \| 4\.0 \|/);
    expect(run(["--format=csv"]).code).toBe(2);
    expect(run(["--run"]).err).toBe("metrics: --run needs a value");
    expect(run(["--run", join(one, "missing")]).err).toMatch(/is not a directory/);
    expect(run(["--run", one, "--run", one, "--jobs", "x.json"]).err).toMatch(/--jobs applies to one run/);
    expect(run(["--bogus"]).err).toBe("metrics: unknown argument --bogus");
  });

  it("pools runs of different plans, each read against its own plan file", () => {
    const root = fresh();
    write(root, "a/anvil-step-1/demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 5), 5, [session("initial", 4, 1)]));
    write(root, "b/anvil-step-1/other/metrics.jsonl", stepRow(1, at(11, 0), at(11, 10), 10, [session("initial", 8, 2)]));
    mkdirSync(join(root, "empty"));
    write(root, "docs/plans/demo.md", "# Demo\n\n## Autonomous Decisions (taken during unattended implementation)\n\n### Decision (Step 1) — Human: kept\n");
    const mixed = JSON.parse(run(["--root", root, "--run", "a", "--run", "b"]).out);
    expect(mixed).toMatchObject({ plan: null, plans: ["demo", "other"] });
    expect(mixed.runs.map((r: { human_decisions: number | null }) => r.human_decisions)).toEqual([1, null]);
    expect(mixed.pooled).toMatchObject({ run: "all 2 runs", steps: { attempted: 2, done: 2 } });
    const same = JSON.parse(run(["--root", root, "--run", "a", "--run", "empty"]).out);
    expect(same).toMatchObject({ plan: "demo", plans: ["demo"], pooled: { unmeasured: ["empty"] } });
    const three = JSON.parse(run(["--root", root, "--run", "a", "--run", "b", "--run", "empty"]).out);
    expect(three).toMatchObject({ plans: ["demo", "other"], pooled: { unmeasured: ["empty"] } });
    expect(three.runs[1].steps).toMatchObject({ attempted: 1, done: 1 });
    expect(JSON.parse(run(["--root", root, "--plan", "docs/plans/demo.md", "--run", "a", "--run", "b"]).out).plans).toEqual(["demo"]);
    write(root, "f/plan.md", "# F\n\n## Autonomous Decisions (taken during unattended implementation)\n\n### Decision (Step 1) — Human: a\n\n### Decision (Step 2) — Human: b\n");
    write(root, "f/anvil-step-1/demo/metrics.jsonl", stepRow(1, at(12, 0), at(12, 5), 5, [session("initial", 4, 1)]));
    const fixture = JSON.parse(run(["--root", root, "--fixture", "f", "--run", "b"]).out);
    expect(fixture.runs.map((r: { human_decisions: number | null }) => r.human_decisions)).toEqual([2, null]);
    write(root, "jig.config.json", "{bad");
    expect(JSON.parse(run(["--root", root, "--run", "a"]).out).runs[0].human_decisions).toBe(1);
    write(root, "jig.config.json", JSON.stringify({ plan: { dir: "../elsewhere" } }));
    expect(JSON.parse(run(["--root", root, "--run", "a"]).out).runs[0].human_decisions).toBe(1);
    write(root, "mixed/anvil-step-1/demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 5), 5, [session("initial", 4, 1)]));
    write(root, "mixed/anvil-step-2/other/metrics.jsonl", stepRow(2, at(10, 0), at(10, 5), 5, [session("initial", 4, 1)]));
    expect(run(["--root", root, "--run", "a", "--run", "mixed"]).err).toMatch(/mixed: the run logs name more than one plan \(demo, other\)/);
  });

  it("asks gh for the jobs of an Actions run, and only for a run URL", () => {
    const calls: string[][] = [];
    const spawn = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return { status: 0, stdout: JSON.stringify({ jobs: [] }), stderr: "" };
    };
    expect(fetchRunJobs("https://github.com/o/r/actions/runs/9", { spawn })).toEqual({ jobs: { jobs: [] } });
    expect(calls).toEqual([["gh", "run", "view", "9", "--repo", "o/r", "--json", "jobs"]]);
    expect(fetchRunJobs("https://example.com/x", { spawn }).error).toMatch(/not a GitHub Actions run URL/);
    expect(fetchRunJobs("https://github.com/o/r/actions/runs/9", { spawn: () => ({ status: 1, stdout: "", stderr: "HTTP 404" }) })).toEqual({ error: "HTTP 404" });
  });
});

describe("the contract and the report", () => {
  const plan = `# Implementation Plan: Demo

**Slug**: demo | **Issue**: #7

## Goal

Ship the demo.

## Phased steps

### Step 1 — One ✅ DONE (2026-10-10)
- **Files**: \`a.txt\` (🟢)
- **Depends on**: none

## Escalations

## Residuals
- none

## Autonomous Decisions (taken during unattended implementation)
`;

  it("puts the metrics row above the PR body's last line and writes metrics.json beside the body", () => {
    const root = fresh();
    write(root, "docs/plans/demo.md", plan);
    mkdirSync(join(root, "out"));
    const out: string[] = [];
    const fetched: string[] = [];
    const code = reportMain(["--plan", "docs/plans/demo.md", "--root", root, "--records", CLEAN, "--wave", "2", "--run-url", "https://github.com/o/r/actions/runs/9", "--out", "out/body.md", "--format=json"], {
      out: (s: string) => out.push(s), err: () => {}, env: {}, fetchJobs: (u: string) => (fetched.push(u), { jobs: [] }),
    });
    expect(code).toBe(0);
    expect(fetched).toEqual([]);
    const body = readFileSync(join(root, "out/body.md"), "utf8").trimEnd().split("\n");
    const at = body.indexOf("### Harness metrics");
    expect(at).toBeGreaterThan(0);
    expect(body.slice(at + 2, at + 5)).toEqual([`| ${COLUMNS.join(" | ")} |`, `| ${COLUMNS.map(() => "---").join(" | ")} |`, "| wave 2 | graph | 2/2 | 70.0 | 0.0 | 0.0 | 29.0 | 29% | — | 2/2 (100%) | 0 | 0 | $27.75 | $13.88 | 39.0 |"]);
    expect(body[at + 6]).toContain("They cover this Actions run only (wave 2)");
    expect(body[body.length - 1]).toMatch(/^Plan `docs\/plans\/demo.md` on `anvil\/demo` · \[run\]\(.*\) · Refs #7$/);
    const metrics = JSON.parse(readFileSync(join(root, "out/metrics.json"), "utf8"));
    expect(metrics.runs[0]).toMatchObject({ run: "wave 2", plumbing_share: 29 / 99, orchestration_source: "jobs" });
    expect(JSON.parse(out.join("")).kind).toBe("pr");
  });

  it("reads the jobs of its own Actions run only, and says when they could not be read", () => {
    const env = { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "9", GITHUB_REPOSITORY: "o/r", GITHUB_SERVER_URL: "https://github.com" };
    expect(ownRun("https://github.com/o/r/actions/runs/9", env)).toBe(true);
    expect(ownRun("https://github.com/o/r/actions/runs/10", env)).toBe(false);
    expect(ownRun("https://github.com/o/r/actions/runs/9", { ...env, GITHUB_ACTIONS: "" })).toBe(false);
    const root = fresh();
    write(root, "docs/plans/demo.md", plan);
    write(root, ".anvil-runs/demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 30), 30, [session("initial", 25, 9)]));
    const fetched: string[] = [];
    const code = reportMain(["--plan", "docs/plans/demo.md", "--root", root, "--run-url", "https://github.com/o/r/actions/runs/9", "--out", "body.md", "--format=json"], {
      out: () => {}, err: () => {}, env, fetchJobs: (u: string) => (fetched.push(u), { error: "HTTP 403" }),
    });
    expect(code).toBe(0);
    expect(fetched).toEqual(["https://github.com/o/r/actions/runs/9"]);
    const body = readFileSync(join(root, "body.md"), "utf8");
    expect(body).toContain("| this run | sequential | 1/1 | 25.0 | 0.0 | 0.0 | ≥ 5.0 | ≥ 17% |");
    expect(body).toContain("`≥` marks a lower bound");
    expect(body).toContain("- the run's jobs could not be read (HTTP 403)");
    const withJobs = reportMetrics(plan, { root, plan: "docs/plans/demo.md" }, { fetchJobs: () => ({ jobs: { jobs: [job("loop", at(9, 50), at(10, 40), 1)] } }) });
    expect(withJobs.report).toBeDefined();
    expect(withJobs.report?.runs[0]).toMatchObject({ orchestration_source: "run logs" });
    const own = reportMetrics(plan, { root, plan: "docs/plans/demo.md", runUrl: "https://github.com/o/r/actions/runs/9" }, { fetchJobs: () => ({ jobs: { jobs: [job("loop", at(9, 50), at(10, 40), 1)] } }) });
    expect(own.report?.runs[0]).toMatchObject({ orchestration_source: "jobs", minutes: { feature: 25, orchestration: 25 } });
  });

  it("explains a cost-only lower bound under the table", () => {
    const root = fresh();
    write(root, "docs/plans/demo.md", plan);
    write(root, "records/anvil-step-1/demo/cloud/step-1.json", { step: 1, fired_at: at(10, 5), resolved_at: at(10, 45), outcome: "done" });
    write(root, "records/anvil-step-1/demo/metrics.jsonl", stepRow(2, at(10, 5), at(10, 30), 25, [session("initial", 20, 8)]));
    write(root, "records/jobs.json", { jobs: [job("step 1 / cloud", at(10, 4), at(10, 46), 1), job("step 2 / worker", at(10, 4), at(10, 31), 2)] });
    expect(reportMain(["--plan", "docs/plans/demo.md", "--root", root, "--records", "records", "--wave", "1", "--out", "body.md", "--format=verdict"], { out: () => {}, err: () => {}, env: {} })).toBe(0);
    const body = readFileSync(join(root, "body.md"), "utf8");
    expect(body).toContain("| wave 1 | cloud | 2/2 | 60.0 | 0.0 | 0.0 | 9.0 | 13% | — | 2/2 (100%) | 0 | 0 | ≥ $8.00 |");
    expect(body).toContain("`≥` marks a lower bound; the notes say why.");
    expect(body).toContain("- the cost is a lower bound: a cloud session, an unreadable session or an interrupted step left no figure");
  });

  it("leaves a blocked report's first screen alone but still writes metrics.json", () => {
    const root = fresh();
    write(root, "docs/plans/demo.md", plan.replace("## Escalations\n", "## Escalations\n\n- **(Step 1)** Keep it? · options: A — yes; B — no · default: A · consequence: Step 1 waits · status: open\n"));
    const env = { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "9", GITHUB_REPOSITORY: "o/r" };
    const fetched: string[] = [];
    const code = reportMain(["--plan", "docs/plans/demo.md", "--root", root, "--records", REPAIR, "--blocked", "--run-url", "https://github.com/o/r/actions/runs/9", "--out", "body.md", "--format=verdict"], {
      out: () => {}, err: () => {}, env, fetchJobs: (u: string) => (fetched.push(u), { jobs: [] }),
    });
    expect(code).toBe(0);
    expect(fetched).toEqual([]);
    expect(readFileSync(join(root, "body.md"), "utf8")).not.toContain("Harness metrics");
    expect(existsSync(join(root, "metrics.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(root, "metrics.json"), "utf8")).runs[0].steps.attempted).toBe(3);
  });
});
