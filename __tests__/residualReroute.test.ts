import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main as fragmentsMain, rerouteResiduals, residualTargets } from "@/jig/bin/fragments.mjs";
import { integrate, main as integrateMain } from "@/jig/bin/integrate.mjs";
import { lintPlan } from "@/jig/bin/plan-lint.mjs";
import { buildReport } from "@/jig/bin/report.mjs";

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-reroute-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const PLAN_REL = "docs/plans/fix.md";
const planText = ({ stamped = [] as number[], residuals = "- none" } = {}) => `# Plan: Fix the widget

**Slug**: fix | **Issue**: #42

## Goal

Fix the widget.

## Phased steps

### Step 1 — One${stamped.includes(1) ? " ✅ DONE (2026-11-01)" : ""}
- **Files**: \`src/one.txt\` (🟢)
- **Depends on**: none

### Step 2 — Two${stamped.includes(2) ? " ✅ DONE (2026-11-01)" : ""}
- **Files**: \`src/two.txt\` (🟢)
- **Depends on**: none

### Step 3 — Three
- **Files**: \`src/three.txt\` (🟢)
- **Depends on**: Step 1, Step 2

## Open risks / assumptions
- none

## Residuals
${residuals}

## Autonomous Decisions (taken during unattended implementation)

### Decision (Step 0) — existing
- **Chosen**: A
`;

const chapter = (text: string) => text.slice(text.indexOf("## Residuals"), text.indexOf("## Autonomous Decisions"));

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };

function sh(cwd: string, args: string[]) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

function write(root: string, files: Record<string, string>) {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
}

let n = 0;
function integrationRepo(plan: string, workers: { step: number; files: Record<string, string> }[]) {
  const dir = join(tmpRoot, `repo${++n}`);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  mkdirSync(dir, { recursive: true });
  sh(dir, ["init", "-q", "--bare", origin]);
  sh(dir, ["init", "-q", work]);
  sh(work, ["checkout", "-q", "-b", "anvil/fix"]);
  write(work, { [PLAN_REL]: plan, "src/shared.txt": "base\n" });
  sh(work, ["add", "-A"]);
  sh(work, ["commit", "-q", "-m", "base"]);
  sh(work, ["remote", "add", "origin", origin]);
  sh(work, ["push", "-q", "origin", "anvil/fix"]);
  for (const w of workers) {
    sh(work, ["checkout", "-q", "-b", `anvil/fix-s${w.step}`, "anvil/fix"]);
    write(work, w.files);
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", `step ${w.step}`]);
    sh(work, ["push", "-q", "origin", `anvil/fix-s${w.step}`]);
  }
  sh(work, ["checkout", "-q", "anvil/fix"]);
  for (const w of workers) sh(work, ["branch", "-q", "-D", `anvil/fix-s${w.step}`]);
  const records = join(dir, "records");
  for (const w of workers) write(records, { [`anvil-step-${w.step}/fix/dod/step-${w.step}.json`]: JSON.stringify({ termination: { decision: "done" } }) });
  return { work, records };
}

type Report = { verdict: string; steps: { step: number; status: string }[]; stamped: number[]; rerouted: { step: number; entry: string }[] };
const runWave = (work: string, records: string) =>
  integrate({ root: work, plan: PLAN_REL, steps: [1, 2], results: { 1: "success", 2: "success" }, records, grade: false, date: "2026-11-24" }) as unknown as Promise<Report>;

const STEP_ONE = { "src/one.txt": "one\n", ".jig/fragments/fix/s1/residuals.md": "- **(→ Step 2)** from one, aimed at its sibling\n" };
const STEP_TWO = {
  "src/two.txt": "two\n",
  ".jig/fragments/fix/s2/residuals.md": [
    "- **(→ Step 1)** fix the cache key",
    "  across two lines",
    "- **(→ Step 1, Step 3)** half of it is done",
    "- **(→ Steps 1–2)** both are done",
    "- **(→ follow-up, no step)** already a follow-up",
    "",
  ].join("\n"),
};

const fold = (argv: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = fragmentsMain(argv, { out: (s: string) => out.push(s), err: (s: string) => err.push(s), today: () => "2026-11-24" });
  return { code, out: out.join("\n"), err: err.join("\n") };
};

function foldRoot(plan: string, residuals: string) {
  const dir = join(tmpRoot, `fold${++n}`);
  write(dir, { [PLAN_REL]: plan, ".jig/fragments/fix/s2/residuals.md": residuals });
  return dir;
}

describe("residual reroute", () => {
  it("reads the four target forms", () => {
    expect(residualTargets("Step 4")).toEqual([4]);
    expect(residualTargets("Step 4, Step 6")).toEqual([4, 6]);
    expect(residualTargets("Steps 13–15")).toEqual([13, 14, 15]);
    expect(residualTargets("Steps 13-15")).toEqual([13, 14, 15]);
    expect(residualTargets("Step 6/8")).toEqual([6, 8]);
    for (const other of ["follow-up, no step", "no step", "Step 7, pre-merge", "Step 13 / operations", "Steps 5–3", "Steps 1–500", "M4", "Train 3", ""]) {
      expect(residualTargets(other), other).toBeNull();
    }

    const done = new Set([4, 6, 8, 13, 14, 15]);
    const body = [
      "- **(→ Step 4)** one",
      "- **(→ Step 4, Step 6)** two",
      "- **(→ Steps 13–15)** three",
      "- **(→ Step 6/8)**",
      "- **(→ Step 4, Step 5)** five is not done",
      "```",
      "- **(→ Step 4)** inside a fence",
      "```",
      "- **(→ Step 6)** with a CRLF\r",
      "",
    ].join("\n");
    const routed = rerouteResiduals(body, done);
    expect(routed.body.split("\n")).toEqual([
      "- **(→ follow-up, no step)** (aimed at Step 4, already done) one",
      "- **(→ follow-up, no step)** (aimed at Step 4, Step 6, already done) two",
      "- **(→ follow-up, no step)** (aimed at Steps 13–15, already done) three",
      "- **(→ follow-up, no step)** (aimed at Step 6/8, already done)",
      "- **(→ Step 4, Step 5)** five is not done",
      "```",
      "- **(→ Step 4)** inside a fence",
      "```",
      "- **(→ follow-up, no step)** (aimed at Step 6, already done) with a CRLF\r",
      "",
    ]);
    expect(routed.rerouted).toHaveLength(5);
    expect(rerouteResiduals(body, new Set())).toEqual({ body, rerouted: [] });
  });

  it("reroutes a residual whose every target is done after the wave's folds", async () => {
    const { work, records } = integrationRepo(planText(), [{ step: 1, files: STEP_ONE }, { step: 2, files: STEP_TWO }]);
    const report = await runWave(work, records);
    expect(report.verdict).toBe("INTEGRATED");
    expect(report.stamped).toEqual([1, 2]);
    expect(report.rerouted).toEqual([
      { step: 1, entry: "- **(→ follow-up, no step)** (aimed at Step 2, already done) from one, aimed at its sibling" },
      { step: 2, entry: "- **(→ follow-up, no step)** (aimed at Step 1, already done) fix the cache key\n  across two lines" },
      { step: 2, entry: "- **(→ follow-up, no step)** (aimed at Steps 1–2, already done) both are done" },
    ]);
    const plan = readFileSync(join(work, PLAN_REL), "utf8");
    expect(chapter(plan)).toBe(
      [
        "## Residuals",
        "- none",
        "",
        "- **(→ follow-up, no step)** (aimed at Step 2, already done) from one, aimed at its sibling",
        "",
        "- **(→ follow-up, no step)** (aimed at Step 1, already done) fix the cache key",
        "  across two lines",
        "- **(→ Step 1, Step 3)** half of it is done",
        "- **(→ follow-up, no step)** (aimed at Steps 1–2, already done) both are done",
        "- **(→ follow-up, no step)** already a follow-up",
        "",
        "",
      ].join("\n"),
    );
    expect(lintPlan(plan, { root: work }).findings.filter((f: { rule: string }) => f.rule === "chapters" || f.rule === "step-headings")).toEqual([]);
    expect(sh(work, ["status", "--porcelain"])).toBe("");
  });

  it("keeps a residual aimed at a step that ends unfolded", async () => {
    const { work, records } = integrationRepo(planText(), [
      { step: 1, files: { ...STEP_ONE, ".jig/fragments/fix/s1/escalations.md": "this line is no escalation entry\n" } },
      { step: 2, files: STEP_TWO },
    ]);
    const report = await runWave(work, records);
    expect(report.verdict).toBe("ESCALATED");
    expect(report.steps).toEqual([{ step: 1, status: "unfolded" }, { step: 2, status: "merged" }]);
    expect(report.stamped).toEqual([2]);
    expect(report.rerouted).toEqual([]);
    const plan = readFileSync(join(work, PLAN_REL), "utf8");
    expect(plan).toMatch(/^### Step 1 — One$/m);
    expect(chapter(plan)).toContain("\n- **(→ Step 1)** fix the cache key\n  across two lines\n- **(→ Step 1, Step 3)** half of it is done\n- **(→ Steps 1–2)** both are done\n");
    expect(chapter(plan)).not.toContain("aimed at");
  });

  it("keeps entries already in the Residuals chapter", async () => {
    const existing = "- **(→ Step 1)** written by an earlier wave\n- **(→ Step 2)** aimed at a step this wave stamps";
    const { work, records } = integrationRepo(planText({ stamped: [1], residuals: existing }), [{ step: 2, files: STEP_TWO }]);
    const report = (await integrate({ root: work, plan: PLAN_REL, steps: [2], results: { 2: "success" }, records, grade: false, date: "2026-11-24" })) as unknown as Report;
    expect(report.stamped).toEqual([2]);
    expect(report.rerouted.map(r => r.step)).toEqual([2, 2]);
    const plan = readFileSync(join(work, PLAN_REL), "utf8");
    expect(chapter(plan).startsWith(`## Residuals\n${existing}\n\n`)).toBe(true);

    const dir = foldRoot(planText({ stamped: [1], residuals: existing }), "- **(→ Step 3)** still ahead\n");
    expect(fold(["fold", "--plan", PLAN_REL, "--step", "2", "--root", dir])).toEqual({ code: 0, out: "FOLDED step 2: folded residuals; stamped", err: "" });
    expect(chapter(readFileSync(join(dir, PLAN_REL), "utf8"))).toBe(`## Residuals\n${existing}\n\n- **(→ Step 3)** still ahead\n\n`);
  });

  it("reroutes in fragments.mjs fold too", () => {
    const residuals = "- **(→ Step 1)** stamped before\n- **(→ Step 2)** the folded step\n- **(→ Step 3)** still ahead\n";
    const stamping = foldRoot(planText({ stamped: [1] }), residuals);
    expect(fold(["fold", "--plan", PLAN_REL, "--step", "2", "--root", stamping])).toEqual({
      code: 0,
      out: "FOLDED step 2: folded residuals; stamped; rerouted 2 residuals aimed at steps already done",
      err: "",
    });
    expect(chapter(readFileSync(join(stamping, PLAN_REL), "utf8"))).toBe(
      "## Residuals\n- none\n\n- **(→ follow-up, no step)** (aimed at Step 1, already done) stamped before\n- **(→ follow-up, no step)** (aimed at Step 2, already done) the folded step\n- **(→ Step 3)** still ahead\n\n",
    );

    const unstamped = foldRoot(planText({ stamped: [1] }), residuals);
    expect(fold(["fold", "--plan", PLAN_REL, "--step", "2", "--no-stamp", "--root", unstamped]).out).toBe("FOLDED step 2: folded residuals; heading unchanged; rerouted 1 residual aimed at steps already done");
    expect(chapter(readFileSync(join(unstamped, PLAN_REL), "utf8"))).toBe(
      "## Residuals\n- none\n\n- **(→ follow-up, no step)** (aimed at Step 1, already done) stamped before\n- **(→ Step 2)** the folded step\n- **(→ Step 3)** still ahead\n\n",
    );
  });

  it("lists a rerouted residual in the PR with its note", async () => {
    const { work, records } = integrationRepo(planText(), [{ step: 1, files: STEP_ONE }, { step: 2, files: STEP_TWO }]);
    writeFileSync(join(work, "..", "results.json"), JSON.stringify({ 1: "success", 2: "success" }));
    const out: string[] = [];
    const code = await integrateMain(["--plan", PLAN_REL, "--steps", "1,2", "--results", join(work, "..", "results.json"), "--records", records, "--no-grade", "--root", work, "--format=text"], {
      out: (s: string) => out.push(s),
      err: () => {},
      today: () => "2026-11-24",
    });
    expect(code).toBe(0);
    expect(out).toContain("rerouted from Step 2: - **(→ follow-up, no step)** (aimed at Step 1, already done) fix the cache key across two lines");

    const plan = readFileSync(join(work, PLAN_REL), "utf8");
    const report = buildReport(plan, { root: work, plan: PLAN_REL, base: "dev", workers: "actions", maxParallel: "2", titlePrefix: "jig:" }) as unknown as { kind: string; body: string };
    expect(report.kind).toBe("pr");
    expect(report.body).toContain("### Open follow-ups (4)\n");
    expect(report.body).toContain("\n- (aimed at Step 2, already done) from one, aimed at its sibling\n");
    expect(report.body).toContain("\n- (aimed at Step 1, already done) fix the cache key across two lines\n");
    expect(report.body).toContain("\n- (aimed at Steps 1–2, already done) both are done\n");
    expect(report.body).not.toContain("half of it is done");
  });
});
