import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeGraph, main as graphMain, planShape } from "@/jig/bin/graph.mjs";
import { HOST, JIG } from "./paths";

const FIXTURES = join(JIG, "__tests__/fixtures/plans");
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-graph-shape-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

function planText(deps: Record<number, number[]>) {
  const steps = Object.entries(deps).map(([n, on]) =>
    [
      `### Step ${n} — Part ${n}`,
      `- **Objective**: build part ${n}.`,
      `- **Files**: \`tool/part${n}.mjs\` (🟢)`,
      `- **Depends on**: ${on.length ? on.map(d => `Step ${d}`).join(", ") : "none"}`,
    ].join("\n"),
  );
  return ["# Implementation Plan: Fixture — shape", "", "## Goal", "A plan.", "", "## Phased steps", "", steps.join("\n\n"), ""].join("\n");
}

function cli(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = graphMain(argv, { log: (s: string) => out.push(s), err: (s: string) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const shapeOf = (deps: Record<number, number[]>) => {
  const graph = computeGraph(planText(deps), { root: HOST });
  expect(graph.findings).toEqual([]);
  return planShape(graph);
};

describe("graph.mjs --format=shape", () => {
  it("prints a linear plan as one single-step wave per step and the whole plan as its longest chain", () => {
    const file = join(tmpRoot, "linear.md");
    writeFileSync(file, planText({ 1: [], 2: [1], 3: [2], 4: [3] }));
    const { code, out, err } = cli([file, "--root", HOST, "--format=shape"]);
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(out).toBe("shape: 4 steps in 4 waves; 4 single-step waves; longest chain Step 1 → Step 2 → Step 3 → Step 4");
  });

  it("counts a wide plan's waves and single-step waves and follows the chain through the step that reaches the last wave", () => {
    expect(shapeOf({ 1: [], 2: [1], 3: [1], 4: [1], 5: [3] })).toBe(
      "shape: 5 steps in 3 waves; 2 single-step waves; longest chain Step 1 → Step 3 → Step 5",
    );
    expect(shapeOf({ 1: [], 2: [], 3: [], 4: [2] })).toBe("shape: 4 steps in 2 waves; 1 single-step waves; longest chain Step 2 → Step 4");
    expect(shapeOf({ 1: [], 2: [], 3: [] })).toBe("shape: 3 steps in 1 waves; 0 single-step waves; longest chain Step 1");
  });

  it("ends a tied chain at the last wave's lowest-numbered step and walks back through its lowest-numbered dependency one wave earlier", () => {
    expect(shapeOf({ 1: [], 2: [], 3: [1], 4: [2], 5: [3, 4], 6: [4] })).toBe(
      "shape: 6 steps in 3 waves; 0 single-step waves; longest chain Step 1 → Step 3 → Step 5",
    );
    expect(shapeOf({ 1: [], 2: [], 3: [2], 4: [1] })).toBe("shape: 4 steps in 2 waves; 0 single-step waves; longest chain Step 2 → Step 3");
    expect(shapeOf({ 1: [], 2: [], 3: [2], 4: [1, 3] })).toBe("shape: 4 steps in 3 waves; 2 single-step waves; longest chain Step 2 → Step 3 → Step 4");
  });

  it("names no chain for a plan with no steps", () => {
    const graph = computeGraph(["# Implementation Plan: Fixture — empty", "", "## Goal", "Nothing yet.", ""].join("\n"), { root: HOST });
    expect(graph.findings).toEqual([]);
    expect(planShape(graph)).toBe("shape: 0 steps in 0 waves; 0 single-step waves; longest chain none");
  });

  it("counts steps already stamped done", () => {
    const text = planText({ 1: [], 2: [1], 3: [1] }).replace("### Step 1 — Part 1", "### Step 1 — Part 1 ✅ DONE (2026-11-09)");
    expect(planShape(computeGraph(text, { root: HOST }))).toBe("shape: 3 steps in 2 waves; 1 single-step waves; longest chain Step 1 → Step 2");
  });

  it("prints no shape for an overlap-refused plan and names the finding", () => {
    const { code, out, err } = cli([join(FIXTURES, "fail-overlap.md"), "--root", HOST, "--format=shape"]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toContain("[overlap] Step 2 and Step 3 share wave 2 but both name `package.json`");
  });

  it("refuses a cycle with its path and still leaves the other formats as they were", () => {
    const { code, out, err } = cli([join(FIXTURES, "fail-cycle.md"), "--root", HOST, "--format=shape"]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toContain("Step 1 → Step 3 → Step 1");
    const file = join(tmpRoot, "wide.md");
    writeFileSync(file, planText({ 1: [], 2: [1], 3: [1] }));
    expect(cli([file, "--root", HOST, "--format=text"]).out).toBe("wave 1: Step 1\nwave 2: Step 2, Step 3");
    expect(cli([file, "--root", HOST, "--format=verdict"]).out).toBe("GRAPH_OK");
    expect(cli([file, "--format=shape", "--wave", "1"])).toMatchObject({ code: 2, err: "graph: --format=matrix and --wave N go together" });
    expect(cli([file, "--format=shapes"]).err).toBe("graph: unknown format: shapes (expected json|text|shape|matrix|verdict)");
  });
});
