import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EFFICIENCY_COLUMNS, STEP_EFFICIENCY_COLUMNS, cleanRounds, collectRun, computeMetrics, computeRun, main, promptSizes, renderEfficiency } from "@/jig/bin/metrics.mjs";
import { JIG } from "./paths";

const FIXTURE = join(JIG, "__tests__/fixtures/runs-context");
const CLEAN = join(JIG, "__tests__/fixtures/runs/clean");

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-metrics-context-"));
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
const MIN = 60000;
const stepRow = (step: number, start: string, end: string, wallMin: number, sessions: object[]) =>
  JSON.stringify({ schema: 1, plan: "docs/plans/demo.md", kind: "step", step, outcome: "done", started_at: start, ended_at: end, wall_s: wallMin * 60, total_cost_usd: 1, grade_rounds: 0, transient_retries: 0, sessions });
const digest = (session: string, turns: number, final: number, peak: number, compactions = 0) => ({
  schema: 1, session, model: "m", turn_count: turns, final_prompt: final, peak_prompt: peak, turns: [], compactions: Array.from({ length: compactions }, () => ({ trigger: "auto", preTokens: 1, postTokens: 1 })), tools: { calls: {}, largest_results: [] }, skipped_lines: 0,
});
const fixtureReport = () => computeMetrics({ plan: "docs/plans/demo.md", planText: readFileSync(join(FIXTURE, "plan.md"), "utf8"), runs: [{ dir: FIXTURE, label: "ctx" }] });

describe("metrics.mjs: rounds after the first clean round, models, context and wall shares", () => {
  it("reports each step's post-clean rounds and blockers, verdicts by model, prompt sizes and cost by model", () => {
    const r = fixtureReport().runs[0];
    expect(r.by_step.map(s => [s.step, s.rounds_after_clean, s.blockers_after_clean, s.should_fix_at_clean])).toEqual([[1, 2, 2, 1], [2, 0, 0, 0], [3, 0, 0, 0]]);
    expect(r.by_step[0].verdicts_by_model).toEqual({ "claude-haiku-4-5": 1, "claude-opus-5-5": 4, "claude-sonnet-5-5": 1, unknown: 1 });
    expect(r.by_step[1].verdicts_by_model).toEqual({ unknown: 1 });
    expect(r.by_step.map(s => [s.final_prompt, s.peak_prompt, s.compactions])).toEqual([[120000, 300000, 2], [null, null, null], [70000, 80000, 0]]);
    expect(r.by_step.map(s => s.cost_by_model)).toEqual([{ "claude-haiku-4-5": 1, "claude-opus-5-5": 11 }, null, { "claude-opus-5-5": 7 }]);
    expect(r.notes).toContain("1 session digest names no session of its step and is not counted");
  });

  it("keeps review_rounds and review_min on the first session's window, apart from the pass over every verdict", () => {
    const r = fixtureReport().runs[0];
    expect(r.by_step[0]).toMatchObject({ review_min: 30, review_rounds: 3, review_verdicts: 7, review_blockers: 3 });
  });

  it("divides the verdict spans and the time after the first clean round by the steps' wall-clock, per worker session", () => {
    const r = fixtureReport().runs[0];
    expect(r.step_wall_ms).toEqual({ step_ms: 140 * MIN, review_ms: 60 * MIN, post_clean_ms: 20 * MIN });
    expect(r.review_share_of_step_wall).toBeCloseTo(60 / 140, 10);
    expect(r.post_clean_share_of_step_wall).toBeCloseTo(20 / 140, 10);
    expect(r).toMatchObject({ rounds_after_clean: 2, blockers_after_clean: 2, peak_prompt: 300000, compactions: 2 });
    expect(r.verdicts_by_model).toEqual({ "claude-haiku-4-5": 1, "claude-opus-5-5": 6, "claude-sonnet-5-5": 1, unknown: 2 });
    expect(r.cost_by_model).toEqual({ "claude-haiku-4-5": 1, "claude-opus-5-5": 18 });
    expect(r.review_share).toBeCloseTo(45 / 140, 10);
  });

  it("prints both tables with --format=efficiency", () => {
    const res = run(["--fixture", FIXTURE, "--format=efficiency"]);
    expect(res.code).toBe(0);
    expect(res.out.split("\n")).toEqual([
      `| ${EFFICIENCY_COLUMNS.join(" | ")} |`,
      `| ${EFFICIENCY_COLUMNS.map(() => "---").join(" | ")} |`,
      "| runs-context | 3 | 42.9% | 14.3% | 2 | 2 | claude-opus-5-5 6, unknown 2, claude-haiku-4-5 1, claude-sonnet-5-5 1 | 300,000 | 2 | claude-opus-5-5 $18.00, claude-haiku-4-5 $1.00 |",
      "",
      `| ${STEP_EFFICIENCY_COLUMNS.join(" | ")} |`,
      `| ${STEP_EFFICIENCY_COLUMNS.map(() => "---").join(" | ")} |`,
      "| runs-context | 1 | 2 | 2 | 1 | claude-opus-5-5 4, claude-haiku-4-5 1, claude-sonnet-5-5 1, unknown 1 | 120,000 | 300,000 | 2 | claude-opus-5-5 $11.00, claude-haiku-4-5 $1.00 |",
      "| runs-context | 2 | 0 | 0 | 0 | unknown 1 | — | — | — | — |",
      "| runs-context | 3 | 0 | 0 | 0 | claude-opus-5-5 2 | 70,000 | 80,000 | 0 | claude-opus-5-5 $7.00 |",
    ]);
  });

  it("prints — for a run without the new data, and null in the JSON", () => {
    const dir = fresh();
    write(dir, "demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 30), 30, [{ kind: "initial", rc: 0, duration_ms: 25 * MIN, total_cost_usd: 1 }]));
    const report = computeMetrics({ plan: "docs/plans/demo.md", runs: [{ dir, label: "old" }] });
    const r = report.runs[0];
    expect(r).toMatchObject({ review_share_of_step_wall: null, post_clean_share_of_step_wall: null, step_wall_ms: null, rounds_after_clean: null, blockers_after_clean: null, verdicts_by_model: {}, peak_prompt: null, compactions: null, cost_by_model: null });
    expect(r.by_step[0]).toMatchObject({ rounds_after_clean: null, blockers_after_clean: null, should_fix_at_clean: null, verdicts_by_model: {}, final_prompt: null, peak_prompt: null, compactions: null, cost_by_model: null });
    const lines = renderEfficiency(report).split("\n");
    expect(lines[2]).toBe("| old | 1 | — | — | — | — | — | — | — | — |");
    expect(lines[6]).toBe("| old | 1 | — | — | — | — | — | — | — | — |");
    const clean = run(["--fixture", CLEAN, "--format=efficiency"]).out.split("\n");
    expect(clean[2]).toBe("| clean | 2 | 0.0% | 0.0% | 0 | 0 | unknown 2 | — | — | claude-opus-5-5 $27.75 |");
  });

  it("counts a verdict with a null or missing model under unknown", () => {
    const dir = fresh();
    write(dir, "demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 30), 30, [{ kind: "initial", rc: 0, duration_ms: 25 * MIN, total_cost_usd: 1 }]));
    const verdict = (id: string, model: unknown) => write(dir, `demo/reviews/step-1-code-review-${id}.json`, { schema: 1, step: 1, agent: "code-review", agentId: id, ...(model === undefined ? {} : { model }), startedAt: at(10, 5), at: at(10, 10), tree: "t", verdict: "PASS", blockers: [] });
    verdict("v1", null);
    verdict("v2", undefined);
    verdict("v3", "");
    verdict("v4", "claude-opus-5-5");
    expect(computeRun(collectRun({ dir, slug: "demo" })).by_step[0].verdicts_by_model).toEqual({ "claude-opus-5-5": 1, unknown: 3 });
  });

  it("takes the newest digest of each session by the driver's names, and never sums one session's digests", () => {
    const d = (session: string, rank: number[], order: number[], final: number, peak: number, compactions: number) => ({ session, rank, order, final_prompt: final, peak_prompt: peak, compactions });
    expect(promptSizes([
      d("s", [0, 0, 10], [0, 0, 0], 100, 200, 1),
      d("s", [1, 1, 40], [0, 0, 0], 400, 900, 3),
      d("s", [0, 2, 20], [0, 0, 0], 200, 300, 1),
      d("s", [1, 0, 30], [0, 0, 0], 300, 800, 2),
    ])).toEqual({ final_prompt: 400, peak_prompt: 900, compactions: 3 });
    expect(promptSizes([d("late", [0, 0, 5], [5, 0, 0], 50, 60, 1), d("early", [0, 0, 9], [1, 0, 0], 90, 700, 2)])).toEqual({ final_prompt: 50, peak_prompt: 700, compactions: 3 });
    expect(promptSizes([])).toEqual({ final_prompt: null, peak_prompt: null, compactions: null });
  });

  it("joins a digest through step-<N>.sessions.jsonl, and counts an unreadable digest as an unreadable entry", () => {
    const dir = fresh();
    write(dir, "demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 30), 30, [{ kind: "initial", rc: 0, duration_ms: 25 * MIN, total_cost_usd: 1 }]));
    write(dir, "demo/step-1.sessions.jsonl", `not json\n${JSON.stringify({ kind: "initial", session_id: "joined" })}\n`);
    write(dir, "demo/step-1.digest.json", digest("joined", 3, 1000, 2000, 1));
    write(dir, "demo/step-1.grade.digest.json", "{ torn");
    write(dir, "demo/step-1.r1.digest.json", { ...digest("joined", 9, 1, 1), schema: 2 });
    write(dir, "demo/step-1.final.digest.json", digest("joined", 99, 5, 5));
    const r = computeRun(collectRun({ dir, slug: "demo" }));
    expect(r.by_step[0]).toMatchObject({ final_prompt: 1000, peak_prompt: 2000, compactions: 1 });
    expect(r.notes).toContain("2 run-log entries could not be read");
  });

  it("reads a round as clean the way the gate does: no refusal, and each UNPARSED verdict rerun", () => {
    const v = (tree: string, start: number, end: number, verdict: string, blockers = 0, agentId: string | null = null, should_fix = 0, agent = "code-review", started: number | null = start) =>
      ({ tree, start: start * MIN, started: started === null ? null : started * MIN, end: end * MIN, agent, verdict, blockers, agentId, should_fix, session: "s" });
    expect(cleanRounds([v("a", 0, 5, "UNPARSED", 0, "x"), v("b", 6, 8, "PASS")])).toMatchObject({ rounds_after_clean: 0, blockers_after_clean: 0, post_clean_ms: 0, span_ms: 8 * MIN });
    expect(cleanRounds([v("a", 0, 5, "UNPARSED", 0, "x"), v("a", 0, 6, "CHANGES_REQUESTED", 0, "x", 2), v("b", 7, 9, "PASS")])).toMatchObject({ rounds_after_clean: 1, blockers_after_clean: 0, should_fix_at_clean: 2, post_clean_ms: 3 * MIN });
    expect(cleanRounds([v("a", 0, 5, "FAIL"), v("b", 6, 8, "PASS"), v("none:r:1", 7, 9, "CHANGES_REQUESTED", 1)])).toMatchObject({ rounds_after_clean: null, blockers_after_clean: null, should_fix_at_clean: null, post_clean_ms: 0 });
    expect(cleanRounds([v("a", 0, 5, "PASS"), v("b", 6, 8, "CHANGES_REQUESTED", 2), v("c", 9, 12, "PASS")])).toMatchObject({ rounds_after_clean: 2, blockers_after_clean: 2, post_clean_ms: 7 * MIN });
    expect(cleanRounds([v("a", 0, 5, "UNPARSED", 0, "x"), v("a", 6, 8, "PASS", 0, "y")])).toMatchObject({ rounds_after_clean: 0 });
    expect(cleanRounds([v("a", 0, 5, "UNPARSED", 0, "x"), v("a", 6, 8, "PASS", 0, "y", 0, "design-review")])).toMatchObject({ rounds_after_clean: null });
    expect(cleanRounds([v("a", 0, 5, "UNPARSED", 0, "x"), v("a", 8, 8, "PASS", 0, "y", 0, "code-review", null)])).toMatchObject({ rounds_after_clean: null });
    expect(cleanRounds([])).toEqual({ span_ms: 0, post_clean_ms: 0, rounds_after_clean: null, blockers_after_clean: null, should_fix_at_clean: null });
  });

  it("leaves a step with no wall-clock out of both shares", () => {
    const dir = fresh();
    write(dir, "demo/metrics.jsonl", stepRow(1, at(10, 0), at(10, 30), 30, [{ kind: "initial", rc: 0, duration_ms: 25 * MIN, total_cost_usd: 1 }]));
    write(dir, "anvil-step-2/demo/cloud/step-2.json", { step: 2, fired_at: at(10, 0), resolved_at: null, outcome: null });
    const verdict = (step: number, id: string, start: string, end: string) => write(dir, `demo/reviews/step-${step}-code-review-${id}.json`, { schema: 1, step, agent: "code-review", agentId: id, startedAt: start, at: end, tree: "t", verdict: "PASS", blockers: [] });
    verdict(1, "v1", at(10, 5), at(10, 11));
    verdict(2, "v2", at(10, 0), at(13, 0));
    const r = computeRun(collectRun({ dir, slug: "demo" }));
    expect(r.step_wall_ms).toEqual({ step_ms: 30 * MIN, review_ms: 6 * MIN, post_clean_ms: 0 });
    expect(r.review_share_of_step_wall).toBeCloseTo(0.2, 10);
  });

  it("leaves a step out of both shares when any of its attempts has no wall-clock", () => {
    const later = (sessions: object[], outcome = "done") => JSON.stringify({ schema: 1, plan: "docs/plans/demo.md", kind: "step", step: 2, outcome, started_at: at(11, 0), ended_at: at(13, 0), total_cost_usd: 1, grade_rounds: 0, transient_retries: 0, sessions });
    const shapes: [string, string | null, object | null][] = [
      ["a row interrupted before it logged a session", later([], "interrupted"), null],
      ["an interrupted row with a timed session", later([{ kind: "retry", rc: 0, duration_ms: 3 * MIN, total_cost_usd: 1 }], "interrupted"), null],
      ["a row with only an unreadable session", later([{ kind: "retry", rc: 0, unreadable: true }]), null],
      ["a row with a timed and an unreadable session", later([{ kind: "retry", rc: 0, duration_ms: 3 * MIN, total_cost_usd: 1 }, { kind: "retry", rc: 0, unreadable: true }]), null],
      ["a cloud attempt that never resolved", null, { step: 2, fired_at: at(11, 0), resolved_at: null, outcome: null }],
      ["a cloud attempt that resolved before it fired", null, { step: 2, fired_at: at(11, 0), resolved_at: at(10, 50), outcome: "done" }],
    ];
    for (const [shape, row, cloud] of shapes) {
      const dir = fresh();
      write(dir, "demo/metrics.jsonl", [
        stepRow(1, at(10, 0), at(10, 30), 30, [{ kind: "initial", rc: 0, duration_ms: 25 * MIN, total_cost_usd: 1 }]),
        stepRow(2, at(10, 0), at(10, 10), 10, [{ kind: "initial", rc: 0, duration_ms: 8 * MIN, total_cost_usd: 1 }]),
        ...(row ? [row] : []),
      ].join("\n"));
      if (cloud) write(dir, "anvil-step-2/demo/cloud/step-2.json", cloud);
      const verdict = (step: number, id: string, tree: string, start: string, end: string) => write(dir, `demo/reviews/step-${step}-code-review-${id}.json`, { schema: 1, step, agent: "code-review", agentId: id, startedAt: start, at: end, tree, verdict: "PASS", blockers: [] });
      verdict(1, "v1", "t", at(10, 5), at(10, 11));
      verdict(2, "v2", "a", at(10, 2), at(10, 5));
      verdict(2, "v3", "b", at(12, 0), at(13, 0));
      const r = computeRun(collectRun({ dir, slug: "demo" }));
      expect(r.by_step[1].attempts, shape).toBe(2);
      expect(r.step_wall_ms, shape).toEqual({ step_ms: 30 * MIN, review_ms: 6 * MIN, post_clean_ms: 0 });
      expect(r.review_share_of_step_wall, shape).toBeLessThanOrEqual(1);
      expect(r.post_clean_share_of_step_wall, shape).toBeLessThanOrEqual(1);
    }
  });

  it("pools the shares as summed spans over summed wall-clock, and merges the model counts", () => {
    const report = computeMetrics({ plan: "docs/plans/demo.md", runs: [{ dir: FIXTURE, label: "a" }, { dir: CLEAN, label: "b" }] });
    const p = report.pooled!;
    expect(p.step_wall_ms).toEqual({ step_ms: (140 + 78) * MIN, review_ms: 60 * MIN, post_clean_ms: 20 * MIN });
    expect(p.review_share_of_step_wall).toBeCloseTo(60 / 218, 10);
    expect(p.post_clean_share_of_step_wall).toBeCloseTo(20 / 218, 10);
    expect(p).toMatchObject({ rounds_after_clean: 2, blockers_after_clean: 2, peak_prompt: 300000, compactions: 2, verdicts_by_model: { "claude-opus-5-5": 6, unknown: 4 }, cost_by_model: { "claude-haiku-4-5": 1, "claude-opus-5-5": 45.75 } });
    expect(renderEfficiency(report).split("\n")[4]).toBe("| all 2 runs | 5 | 27.5% | 9.2% | 2 | 2 | claude-opus-5-5 6, unknown 4, claude-haiku-4-5 1, claude-sonnet-5-5 1 | 300,000 | 2 | claude-opus-5-5 $45.75, claude-haiku-4-5 $1.00 |");
  });
});
