import { afterAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { computeGraph, main as graphMain, waveMatrix } from "@/jig/bin/graph.mjs";
import { escalationEntry, findRecord, gradeEscalations, integrate, main as integrateMain, MAX_GRADE_ESCALATIONS, notSucceeded, stepsContract } from "@/jig/bin/integrate.mjs";
import { lintPlan } from "@/jig/bin/plan-lint.mjs";
import { HOST, JIG, hostConfig, loadWorkflow } from "./paths";

const yaml = createRequire(import.meta.url)("js-yaml") as { load(text: string): unknown };

const FIXTURES = join(JIG, "__tests__/fixtures/plans");
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-graph-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const read = (rel: string) => readFileSync(join(HOST, rel), "utf8");

function cli(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = graphMain(argv, { log: (s: string) => out.push(s), err: (s: string) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("graph.mjs", () => {
  it("refuses a dependency cycle and names its path", () => {
    const graph = computeGraph(readFileSync(join(FIXTURES, "fail-cycle.md"), "utf8"), { root: HOST });
    expect(graph.waves).toEqual([]);
    expect(graph.findings).toEqual([expect.objectContaining({ rule: "cycle", path: [1, 3, 1], message: "dependency cycle: Step 1 → Step 3 → Step 1" })]);
    const { code, out, err } = cli([join(FIXTURES, "fail-cycle.md"), "--format=verdict"]);
    expect(code).toBe(1);
    expect(out).toBe("GRAPH_REFUSED");
    expect(err).toContain("Step 1 → Step 3 → Step 1");
  });

  it("refuses two steps of one wave that both name package.json", () => {
    const graph = computeGraph(readFileSync(join(FIXTURES, "fail-overlap.md"), "utf8"), { root: HOST });
    expect(graph.waves).toEqual([]);
    expect(graph.findings).toEqual([expect.objectContaining({ rule: "overlap", wave: 2, step: 3 })]);
    expect(graph.findings[0].message).toContain("Step 2 and Step 3 share wave 2 but both name `package.json`");
  });

  it("refuses the plan-lint findings that would leave the graph wrong", () => {
    const text = readFileSync(join(FIXTURES, "valid.md"), "utf8");
    const refused = (variant: string) => computeGraph(variant, { root: HOST }).findings.map((f: { rule: string; message: string }) => `${f.rule}: ${f.message}`);
    expect(refused(text.replace(/^- \*\*Depends on\*\*: Step 1\n(?=- \*\*Attended)/m, ""))).toEqual(["depends-on: Step 2 has no `- **Depends on**: none | Step a, Step b` field"]);
    expect(refused(text.replace("- **Depends on**: none", "- **Depends on**: Step 9"))).toContain("depends-on: Step 1 depends on Step 9, which does not exist");
    expect(refused(text.replace("- **Depends on**: none", "- **Depends on**: Step 1"))).toEqual(["dag: Step 1 depends on itself"]);
    expect(refused(text.replace("- **Depends on**: Step 1\n- **Attended", "- **Depends on**: step 1\n- **Attended"))[0]).toMatch(/^depends-on: Step 2 \*\*Depends on\*\* must be/);
    expect(refused(text.replace("### Step 2 — Parser", "### Step 2 - Parser"))[0]).toMatch(/^step-headings: /);
    expect(refused(text.replace(/^- \*\*Files\*\*: `tool\/render\.mjs`.*$/m, "- **Files**: package.json"))).toEqual([expect.stringMatching(/^files: Step 3 \*\*Files\*\* names no backticked path/)]);
    expect(refused(text.replace("- **Depends on**: Step 1\n- **Attended", "- **Depends on**: none\n- **Depends on**: Step 1\n- **Attended"))).toEqual(["step-fields: Step 2 repeats the **Depends on** field"]);
  });

  it("emits a wave as a GitHub Actions matrix of its steps not yet stamped done, once every earlier wave is", () => {
    const text = readFileSync(join(FIXTURES, "valid.md"), "utf8");
    const graph = computeGraph(text, { root: HOST });
    expect(graph.waves).toEqual([[1], [2, 3]]);
    expect(graph.done).toEqual([1]);
    expect(waveMatrix(graph, "docs/plans/valid.md", 1)).toEqual({ include: [] });
    expect(waveMatrix(graph, "docs/plans/valid.md", 2)).toEqual({ include: [{ step: 2, branch: "anvil/valid-s2" }, { step: 3, branch: "anvil/valid-s3" }] });
    expect(() => waveMatrix(graph, "docs/plans/valid.md", 3)).toThrow("out of range (1..2)");
    const open = computeGraph(text.replace(" ✅ DONE (2026-10-08)", ""), { root: HOST });
    expect(() => waveMatrix(open, "docs/plans/valid.md", 2)).toThrow("wave 2 cannot start: Step 1 of an earlier wave is not stamped ✅ DONE");
    const { code, out } = cli([join(FIXTURES, "valid.md"), "--wave", "2", "--format=matrix"]);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({ include: [{ step: 2, branch: "anvil/valid-s2" }, { step: 3, branch: "anvil/valid-s3" }] });
    expect(cli([join(FIXTURES, "valid.md"), "--wave", "3", "--format=matrix"]).code).toBe(2);
    expect(cli([join(FIXTURES, "valid.md"), "--format=matrix"]).code).toBe(2);
    expect(cli([join(FIXTURES, "valid.md"), "--wave", "2"]).code).toBe(2);
  });
});

const PLAN_REL = "docs/plans/fix.md";
const fixturePlan = (dod: string) => `# Plan: fix

## Definition of Done

${dod}

## Phased steps

### Step 1 — One
- **Files**: \`src/one.txt\` (🟢), \`src/shared.txt\` (🟡)
- **Depends on**: none

### Step 2 — Two
- **Files**: \`src/two.txt\` (🟢)
- **Depends on**: none

### Step 3 — Three
- **Files**: \`src/three.txt\` (🟢)
- **Depends on**: none

## Open risks / assumptions
- none

## Residuals
- **(→ Step 2)** existing

## Autonomous Decisions (taken during unattended implementation)

### Decision (Step 0) — existing
- **Chosen**: A
`;

const GREEN_DOD = `- [ ] value: \`cat src/one.txt\` ⇒ \`one\` — step one landed · step 1
- [ ] value: \`cat src/two.txt\` ⇒ \`two\` — step two landed · step 2
- [ ] value: \`cat src/three.txt\` ⇒ \`three\` — step three landed · step 3
- [ ] regression: \`test -f src/shared.txt\` — the shared file stays · step 3`;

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
type Worker = { step: number; files: Record<string, string>; links?: Record<string, string> };
function integrationRepo(dod: string, workers: Worker[]) {
  const dir = join(tmpRoot, `repo${++n}`);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  mkdirSync(dir, { recursive: true });
  sh(dir, ["init", "-q", "--bare", origin]);
  sh(dir, ["init", "-q", work]);
  sh(work, ["checkout", "-q", "-b", "anvil/fix"]);
  write(work, {
    [PLAN_REL]: fixturePlan(dod),
    "src/shared.txt": "base\n",
    ".claude/agent-memory/code-review/MEMORY.md": "# Memory\n- base\n",
  });
  sh(work, ["add", "-A"]);
  sh(work, ["commit", "-q", "-m", "base"]);
  sh(work, ["remote", "add", "origin", origin]);
  sh(work, ["push", "-q", "origin", "anvil/fix"]);
  for (const w of workers) {
    sh(work, ["checkout", "-q", "-b", `anvil/fix-s${w.step}`, "anvil/fix"]);
    write(work, w.files);
    for (const [rel, target] of Object.entries(w.links ?? {})) {
      mkdirSync(dirname(join(work, rel)), { recursive: true });
      symlinkSync(target, join(work, rel));
    }
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", `step ${w.step}`]);
    sh(work, ["push", "-q", "origin", `anvil/fix-s${w.step}`]);
  }
  sh(work, ["checkout", "-q", "anvil/fix"]);
  for (const w of workers) sh(work, ["branch", "-q", "-D", `anvil/fix-s${w.step}`]);
  const records = join(dir, "records");
  for (const w of workers) write(records, { [`anvil-step-${w.step}/fix/dod/step-${w.step}.json`]: JSON.stringify({ verdict: "DOD_GREEN", termination: { decision: "done" } }) });
  return { work, records, dir };
}

type Report = {
  verdict: string;
  steps: { step: number; status: string; reason?: string; paths?: string[] }[];
  stamped: number[];
  install?: string;
  escalations: string[];
  dod: { verdict: string; lines: { kind: string; step: number }[] };
};
const run = (opts: Parameters<typeof integrate>[0]) => integrate(opts) as unknown as Promise<Report>;

const MEMORY = (line: string) => ({ ".claude/agent-memory/code-review/MEMORY.md": `# Memory\n- base\n- ${line}\n` });

describe("integrate.mjs", () => {
  it("refuses a worker's committed .gitattributes, and a later conflict still stops", async () => {
    const { work, records } = integrationRepo(GREEN_DOD, [
      { step: 1, files: { ".gitattributes": "src/** merge=union\n", "src/shared.txt": "one\n", ...MEMORY("from one") } },
      { step: 2, files: { "src/shared.txt": "two\n", ...MEMORY("from two") } },
    ]);
    write(work, { ".gitattributes": "src/** merge=union\n", "src/shared.txt": "head\n" });
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "attributes already on the integration branch"]);
    const report = await run({ root: work, plan: PLAN_REL, steps: [1, 2], results: { 1: "success", 2: "success" }, records, fetch: true, date: "2026-11-11" });
    expect(report.steps[0]).toEqual(expect.objectContaining({ step: 1, status: "refused" }));
    expect(report.steps[0].reason).toContain("it changes .gitattributes, which a worker never edits");
    expect(report.steps[1]).toEqual({ step: 2, status: "conflict", paths: ["src/shared.txt"], reason: "conflicts in src/shared.txt" });
    expect(readFileSync(join(work, "src/shared.txt"), "utf8")).toBe("head\n");
  });

  it("merges two clean workers, folds both fragment sets in step order, stamps them, and escalates the conflicting one", async () => {
    const { work, records } = integrationRepo(GREEN_DOD, [
      { step: 1, files: { "src/one.txt": "one\n", "src/shared.txt": "one\n", ...MEMORY("from one"), ".jig/fragments/fix/s1/residuals.md": "- **(→ Step 3)** from one\n", ".jig/fragments/fix/s1/decisions.md": "### Decision (Step 1) — one\n- **Chosen**: A\n" } },
      { step: 2, files: { "src/two.txt": "two\n", ...MEMORY("from two"), ".jig/fragments/fix/s2/residuals.md": "- **(→ follow-up, no step)** from two\n", ".jig/fragments/fix/s2/decisions.md": "### Decision (Step 2) — two\n- **Chosen**: B\n" } },
      { step: 3, files: { "src/three.txt": "three\n", "src/shared.txt": "three\n", ".jig/fragments/fix/s3/residuals.md": "- **(→ Step 1)** from three\n" } },
    ]);
    writeFileSync(join(work, "..", "results.json"), JSON.stringify({ 1: "success", 2: "success", 3: "success" }));
    const out: string[] = [];
    const code = await integrateMain(["--plan", PLAN_REL, "--steps", "3,1,2", "--wave", "1", "--results", join(work, "..", "results.json"), "--records", records, "--root", work, "--format=json"], { out: (s: string) => out.push(s), err: () => {}, today: () => "2026-10-12" });
    const report = JSON.parse(out.join("\n"));
    expect(code).toBe(1);
    expect(report.verdict).toBe("ESCALATED");
    expect(report.steps).toEqual([
      { step: 1, status: "merged" },
      { step: 2, status: "merged", union: [".claude/agent-memory/code-review/MEMORY.md"] },
      { step: 3, status: "conflict", paths: ["src/shared.txt"], reason: "conflicts in src/shared.txt" },
    ]);
    expect(report.stamped).toEqual([1, 2]);
    expect(report.folded).toEqual([{ step: 1, kinds: ["residuals", "decisions"] }, { step: 2, kinds: ["residuals", "decisions"] }]);
    expect(report.dod.verdict).toBe("DOD_GREEN");
    expect(report.dod.lines.map((l: { step: number; kind: string }) => `${l.kind}:${l.step}`)).toEqual(["value:1", "value:2", "regression:3"]);

    const plan = readFileSync(join(work, PLAN_REL), "utf8");
    expect(plan).toContain("### Step 1 — One ✅ DONE (2026-10-12)");
    expect(plan).toContain("### Step 2 — Two ✅ DONE (2026-10-12)");
    expect(plan).toMatch(/^### Step 3 — Three$/m);
    const residuals = plan.slice(plan.indexOf("## Residuals"), plan.indexOf("## Autonomous Decisions"));
    expect(residuals).toBe("## Residuals\n- **(→ Step 2)** existing\n\n- **(→ Step 3)** from one\n\n- **(→ follow-up, no step)** from two\n\n");
    expect(plan.indexOf("### Decision (Step 1) — one")).toBeLessThan(plan.indexOf("### Decision (Step 2) — two"));
    expect(plan).not.toContain("from three");
    const escalations = plan.slice(plan.indexOf("## Escalations"), plan.indexOf("## Residuals"));
    expect(escalations).toContain("- **(Step 3)** Merging anvil/fix-s3 into anvil/fix stopped: conflicts in src/shared.txt.");
    expect(escalations).toContain("· status: open");
    expect(lintPlan(plan, { root: work }).findings.filter((f: { rule: string }) => f.rule === "chapters" || f.rule === "step-headings")).toEqual([]);

    expect(existsSync(join(work, ".jig/fragments/fix/s1"))).toBe(false);
    expect(existsSync(join(work, ".jig/fragments/fix/s2"))).toBe(false);
    expect(readFileSync(join(work, ".claude/agent-memory/code-review/MEMORY.md"), "utf8")).toBe("# Memory\n- base\n- from one\n- from two\n");
    expect(readFileSync(join(work, "src/shared.txt"), "utf8")).toBe("one\n");
    expect(sh(work, ["status", "--porcelain"])).toBe("");
    expect(sh(work, ["log", "--format=%s", "-4"]).split("\n")).toEqual([
      "integrate(fix): escalate 1 item(s) from wave 1",
      "integrate(fix): stamp Step 1, Step 2",
      "integrate: merge anvil/fix-s2 (Step 2)",
      "integrate: merge anvil/fix-s1 (Step 1)",
    ]);
  });

  it("takes success from the job result and the record together, never from the branch existing", async () => {
    const { work, records } = integrationRepo(GREEN_DOD, [
      { step: 1, files: { "src/one.txt": "one\n" } },
      { step: 2, files: { "src/two.txt": "two\n" } },
      { step: 3, files: { "src/three.txt": "three\n" } },
    ]);
    write(records, { "anvil-step-2/fix/dod/step-2.json": JSON.stringify({ verdict: "DOD_GREEN", termination: { decision: "blocked", problems: ["no reviewer verdict"] } }) });
    const report = await run({ root: work, plan: PLAN_REL, steps: [1, 2, 3], results: { 1: "success", 2: "success", 3: "failure" }, records, wave: 2, date: "2026-10-12" });
    expect(report.steps.map((s: { status: string }) => s.status)).toEqual(["merged", "failed", "failed"]);
    expect(report.steps[1].reason).toBe("its record's termination decision is `blocked`: no reviewer verdict");
    expect(report.steps[2].reason).toBe("its jobs concluded `failure`");
    expect(report.stamped).toEqual([1]);
    expect(report.verdict).toBe("ESCALATED");
    expect(existsSync(join(work, "src/two.txt"))).toBe(false);
    expect(report.escalations).toHaveLength(2);
    expect(report.escalations[1]).toContain("re-dispatch wave 2");
  });

  it("asks a blocked worker's own escalation from its branch instead of a bare 'did not finish', once", async () => {
    const asked = "- **(Step 2)** Which `cache` should Step 2 read? · options: A — the old one; B — the new one · default: B · consequence: Step 2 stays undone · status: open";
    const { work, records } = integrationRepo(GREEN_DOD, [
      { step: 2, files: { "src/two.txt": "two\n", ".jig/fragments/fix/s2/escalations.md": `${asked}\n` } },
      { step: 3, files: { "src/three.txt": "three\n", ".jig/fragments/fix/s3/escalations.md": "- **(Step 3)** Fine? · options: A — yes · default: A · consequence: c · status: open\n- **(Step 2)** not this step's · options: A — x · default: A · consequence: y · status: open\n" } },
    ]);
    write(records, { "anvil-step-2/fix/dod/step-2.json": JSON.stringify({ termination: { decision: "blocked", problems: ["the session ended on a BLOCKED sentinel"] } }) });
    const first = await run({ root: work, plan: PLAN_REL, steps: [2, 3], results: { 2: "success", 3: "failure" }, records, wave: 2, date: "2026-10-12" });
    expect(first.escalations).toHaveLength(2);
    expect(first.escalations[0]).toBe("- **(Step 2)** Which 'cache' should Step 2 read? (The worker stopped: its record's termination decision is 'blocked': the session ended on a BLOCKED sentinel.) · options: A — the old one; B — the new one · default: B · consequence: Step 2 stays undone · kind: question · status: open");
    expect(first.escalations[1]).toContain("- **(Step 3)** Step 3 did not finish in wave 2: its jobs concluded `failure`; the question its worker left could not be asked: the entry on escalations.md line 2 is not an open Step 3 question");
    expect(readFileSync(join(work, PLAN_REL), "utf8")).toContain(first.escalations[0]);

    const again = await run({ root: work, plan: PLAN_REL, steps: [2], results: { 2: "success" }, records, wave: 2, date: "2026-10-12" });
    expect(again.escalations).toHaveLength(1);
    expect(again.escalations[0]).toContain("- **(Step 2)** Step 2 did not finish in wave 2: its record's termination decision is `blocked`");
    expect(again.escalations[0]).not.toContain("could not be asked");
  });

  it("folds a retried worker's escalations without the questions the plan already holds, so an answered one is not reopened", async () => {
    const answered = "- **(Step 2)** Which `cache`? · options: A — old; B — new · default: A · consequence: c · status: decided B by m (2026-10-12)";
    const { work, records } = integrationRepo(GREEN_DOD, [
      { step: 2, files: { "src/two.txt": "two\n", ".jig/fragments/fix/s2/escalations.md": "- **(Step 2)** Which `cache`? · options: A — old; B — new · default: A · consequence: c · status: open\n- **(Step 2)** A new one? · options: A — yes · default: A · consequence: c · status: open\n" } },
    ]);
    write(work, { [PLAN_REL]: readFileSync(join(work, PLAN_REL), "utf8").replace("## Residuals\n", `## Escalations\n\n${answered}\n\n## Residuals\n`) });
    sh(work, ["commit", "-q", "-am", "decide"]);
    write(records, { "anvil-step-2/fix/dod/step-2.json": JSON.stringify({ termination: { decision: "done" } }) });
    const report = await run({ root: work, plan: PLAN_REL, steps: [2], results: { 2: "success" }, records, wave: 2, date: "2026-10-12" });
    expect(report.steps).toEqual([{ step: 2, status: "merged" }]);
    const plan = readFileSync(join(work, PLAN_REL), "utf8");
    const escalations = plan.slice(plan.indexOf("## Escalations"), plan.indexOf("## Residuals"));
    const fresh = "- **(Step 2)** A new one? · options: A — yes · default: A · consequence: c · kind: question · status: open";
    expect(escalations).toBe(`## Escalations\n\n${answered}\n\n${fresh}\n\n`);
    expect(report.stamped).toEqual([2]);
    expect((report as Report & { asked: string[] }).asked).toEqual([fresh]);
    expect(report.verdict).toBe("ESCALATED");
    expect(report.escalations).toEqual([]);
  });

  it("lists the questions it asks in its text and verdict output", async () => {
    const question = "- **(Step 2)** A new one? · options: A — yes · default: A · consequence: c · status: open";
    const { work, records } = integrationRepo(GREEN_DOD, [{ step: 2, files: { "src/two.txt": "two\n", ".jig/fragments/fix/s2/escalations.md": `${question}\n` } }]);
    write(records, { "anvil-step-2/fix/dod/step-2.json": JSON.stringify({ termination: { decision: "done" } }) });
    writeFileSync(join(work, "..", "results.json"), JSON.stringify({ 2: "success" }));
    const out: string[] = [];
    const err: string[] = [];
    const code = await integrateMain(["--plan", PLAN_REL, "--steps", "2", "--wave", "2", "--results", join(work, "..", "results.json"), "--records", records, "--root", work, "--no-grade", "--format=verdict"], { out: (s: string) => out.push(s), err: (s: string) => err.push(s), today: () => "2026-10-12" });
    expect(code).toBe(1);
    expect(out).toEqual(["ESCALATED"]);
    expect(err).toContain(`asked: ${question.replace(" · status: ", " · kind: question · status: ")}`);
  });

  it("leaves a merged step unstamped, and escalates, when its escalations fragment holds a question it could not ask", async () => {
    const { work, records } = integrationRepo(GREEN_DOD, [
      { step: 2, files: { "src/two.txt": "two\n", ".jig/fragments/fix/s2/escalations.md": "- **(Step 3)** Someone else's? · options: A — y · default: A · consequence: c · status: open\n" } },
    ]);
    write(records, { "anvil-step-2/fix/dod/step-2.json": JSON.stringify({ termination: { decision: "done" } }) });
    const report = await run({ root: work, plan: PLAN_REL, steps: [2], results: { 2: "success" }, records, wave: 2, date: "2026-10-12" });
    expect(report.steps).toEqual([{ step: 2, status: "unfolded" }]);
    expect(report.stamped).toEqual([]);
    expect(report.verdict).toBe("ESCALATED");
    expect(report.escalations[0]).toContain("- **(Step 2)** Step 2 is merged, but its fragments under .jig/fragments/fix/s2/ cannot be folded: the entry on escalations.md line 1 is not an open Step 2 question");
    const plan = readFileSync(join(work, PLAN_REL), "utf8");
    expect(plan).toMatch(/^### Step 2 — Two$/m);
    expect(plan).not.toContain("Someone else's?");
  });

  it("escalates a DoD line that is red on the integrated tree, and passes a clean wave", async () => {
    const red = integrationRepo(GREEN_DOD.replace("⇒ `one`", "⇒ `uno`"), [{ step: 1, files: { "src/one.txt": "one\n" } }]);
    const redReport = await run({ root: red.work, plan: PLAN_REL, steps: [1], results: { 1: "success" }, records: red.records, wave: 1, date: "2026-10-12" });
    expect(redReport.steps).toEqual([{ step: 1, status: "merged" }]);
    expect(redReport.dod.verdict).toBe("DOD_RED");
    expect(redReport.verdict).toBe("ESCALATED");
    expect(redReport.escalations[0]).toMatch(/^- \*\*\(Step 1\)\*\* After wave 1 was integrated, DoD line \d+ is RED \(value: `cat src\/one.txt`; got: one\)\./);

    const clean = integrationRepo(GREEN_DOD, [{ step: 2, files: { "src/two.txt": "two\n" } }]);
    const cleanReport = await run({ root: clean.work, plan: PLAN_REL, steps: [2], results: { 2: "success" }, records: clean.records, wave: 1, date: "2026-10-12" });
    expect(cleanReport.verdict).toBe("INTEGRATED");
    expect(cleanReport.escalations).toEqual([]);
    const committed = sh(clean.work, ["show", `HEAD:${PLAN_REL}`]);
    expect(committed).toContain("### Step 2 — Two ✅ DONE (2026-10-12)");
    expect(committed).not.toContain("## Escalations");
    expect(sh(clean.work, ["status", "--porcelain"])).toBe("");
    expect(sh(clean.work, ["log", "--format=%s", "-1"])).toBe("integrate(fix): stamp Step 2");
  });

  it("refuses a union merge through a symlink, and undoes a merge that edits the plan's shared chapters", async () => {
    const { work, records, dir } = integrationRepo(GREEN_DOD, [
      { step: 1, files: { "src/one.txt": "one\n" }, links: { ".claude/agent-memory/x.md": "../../../outside.txt" } },
      { step: 2, files: { "src/two.txt": "two\n", ".claude/agent-memory/x.md": "from two\n" } },
      { step: 3, files: { "src/three.txt": "three\n", [PLAN_REL]: fixturePlan(GREEN_DOD).replace("- **(→ Step 2)** existing", "- **(→ Step 2)** rewritten") } },
    ]);
    writeFileSync(join(dir, "outside.txt"), "outside\n");
    const report = await run({ root: work, plan: PLAN_REL, steps: [1, 2, 3], results: { 1: "success", 2: "success", 3: "success" }, records, wave: 1, date: "2026-10-12" });
    expect(report.steps.map(s => `${s.step}:${s.status}`)).toEqual(["1:merged", "2:conflict", "3:refused"]);
    expect(report.steps[1].paths).toEqual([".claude/agent-memory/x.md"]);
    expect(report.steps[2].reason).toBe("it changes the plan's ## Residuals, which a worker never edits");
    expect(readFileSync(join(dir, "outside.txt"), "utf8")).toBe("outside\n");
    expect(existsSync(join(work, "src/three.txt"))).toBe(false);
    const plan = sh(work, ["show", `HEAD:${PLAN_REL}`]);
    expect(plan).toContain("- **(→ Step 2)** existing");
    expect(plan).toContain("- **(Step 3)** Merging anvil/fix-s3 was undone");
    expect(sh(work, ["status", "--porcelain"])).toBe("");
  });

  it("with --no-grade runs nothing from the merged tree; grade and escalate then finish the job in other hands", async () => {
    const dod = `${GREEN_DOD.replace("⇒ `two`", "⇒ `deux`")}\n- [ ] regression: \`touch ../graded.flag\` — marks a grade · step 3`;
    const { work, records, dir } = integrationRepo(dod, [{ step: 2, files: { "src/two.txt": "two\n" } }]);
    sh(work, ["update-ref", "-d", "refs/remotes/origin/anvil/fix-s2"]);
    const missing = await run({ root: work, plan: PLAN_REL, steps: [2], results: { 2: "success" }, records, wave: 3, date: "2026-10-12", fetch: false, grade: false });
    expect(missing.steps).toEqual([{ step: 2, status: "failed", reason: "anvil/fix-s2 is not on origin" }]);
    sh(work, ["reset", "-q", "--hard", "HEAD~1"]);
    sh(work, ["fetch", "-q", "origin", "+refs/heads/anvil/fix-s2:refs/remotes/origin/anvil/fix-s2"]);

    const merged = await run({ root: work, plan: PLAN_REL, steps: [2], results: { 2: "success" }, records, wave: 3, date: "2026-10-12", fetch: false, grade: false });
    expect(merged.verdict).toBe("INTEGRATED");
    expect(merged.dod).toBeNull();
    expect(existsSync(join(dir, "graded.flag"))).toBe(false);

    const out: string[] = [];
    expect(await integrateMain(["grade", "--plan", PLAN_REL, "--root", work], { out: (s: string) => out.push(s), err: () => {} })).toBe(1);
    const grade = JSON.parse(out.join("\n"));
    expect(grade.verdict).toBe("DOD_RED");
    expect(existsSync(join(dir, "graded.flag"))).toBe(true);
    writeFileSync(join(dir, "grade.json"), JSON.stringify({ ...grade, lines: [...grade.lines, { status: "RED", line: "x\n## Evil", step: "9\n### Step 9 — y", kind: "value\n## K", command: "a\n### Step 8 — b", got: "`c`\n## G" }] }));

    const esc: string[] = [];
    const code = await integrateMain(["escalate", "--plan", PLAN_REL, "--root", work, "--grade", join(dir, "grade.json"), "--grade-result", "success", "--steps", "2", "--wave", "3"], { out: (s: string) => esc.push(s), err: () => {} });
    expect(code).toBe(1);
    const report = JSON.parse(esc.join("\n"));
    expect(report.escalations).toHaveLength(2);
    expect(report.escalations[0]).toMatch(/^- \*\*\(Step 2\)\*\* After wave 3 was integrated, DoD line \d+ is RED \(value: `cat src\/two.txt`; got: two\)\./);
    expect(report.escalations[1]).toContain("DoD line ? is RED (value ## K: `a ### Step 8 — b`; got: 'c' ## G)");
    const plan = sh(work, ["show", `HEAD:${PLAN_REL}`]);
    expect(plan).not.toMatch(/^##? (?:Evil|K|G)/m);
    expect(plan).not.toMatch(/^### Step [89]/m);
    expect(sh(work, ["log", "--format=%s", "-1"])).toBe("integrate(fix): escalate 2 item(s) from the grade of wave 3");
    expect(sh(work, ["status", "--porcelain", "--untracked-files=no"])).toBe("");

    writeFileSync(join(dir, "none.json"), "not json");
    const failed: string[] = [];
    expect(await integrateMain(["escalate", "--plan", PLAN_REL, "--root", work, "--grade", join(dir, "none.json"), "--grade-result", "failure", "--steps", "2", "--format=verdict"], { out: (s: string) => failed.push(s), err: () => {} })).toBe(1);
    expect(failed).toEqual(["ESCALATED"]);
    expect(sh(work, ["show", `HEAD:${PLAN_REL}`])).toContain("did not finish (job: failure; no readable grade)");
    for (const shape of [{ verdict: "DOD_RED", lines: [] }, { verdict: "DOD_RED" }, { verdict: "green", lines: [] }]) {
      writeFileSync(join(dir, "odd.json"), JSON.stringify(shape));
      const odd: string[] = [];
      expect(await integrateMain(["escalate", "--plan", PLAN_REL, "--root", work, "--grade", join(dir, "odd.json"), "--grade-result", "success", "--format=verdict"], { out: (s: string) => odd.push(s), err: () => {} }), JSON.stringify(shape)).toBe(1);
    }
    expect(sh(work, ["show", `HEAD:${PLAN_REL}`])).toContain("did not finish (job: success; no readable grade)");
    writeFileSync(join(dir, "green.json"), JSON.stringify({ verdict: "DOD_GREEN", lines: [] }));
    const forgedGreen: string[] = [];
    expect(await integrateMain(["escalate", "--plan", PLAN_REL, "--root", work, "--grade", join(dir, "green.json"), "--grade-result", "failure", "--steps", "2"], { out: (s: string) => forgedGreen.push(s), err: () => {} })).toBe(1);
    expect(JSON.parse(forgedGreen.join("\n")).escalations).toEqual([expect.stringContaining("did not finish (job: failure)")]);
    writeFileSync(join(dir, "invalid.json"), JSON.stringify({ verdict: "DOD_RED", lines: [{ status: "INVALID", line: 4, step: 2, kind: null, command: null, expected: "x", got: "off the grammar" }] }));
    const invalid: string[] = [];
    expect(await integrateMain(["escalate", "--plan", PLAN_REL, "--root", work, "--grade", join(dir, "invalid.json"), "--grade-result", "failure", "--steps", "2"], { out: (s: string) => invalid.push(s), err: () => {} })).toBe(1);
    expect(JSON.parse(invalid.join("\n")).escalations).toEqual([expect.stringContaining("DoD line 4 is INVALID (?: `x`; got: off the grammar)")]);
    const before = sh(work, ["rev-parse", "HEAD"]);
    expect(await integrateMain(["escalate", "--plan", PLAN_REL, "--root", work, "--grade", join(dir, "green.json"), "--grade-result", "success", "--format=verdict"], { out: () => {}, err: () => {} })).toBe(0);
    expect(sh(work, ["rev-parse", "HEAD"])).toBe(before);
  });

  it("grades a green tree with exit 0", async () => {
    const { work, records } = integrationRepo(GREEN_DOD, [{ step: 1, files: { "src/one.txt": "one\n" } }]);
    const merged = await run({ root: work, plan: PLAN_REL, steps: [1], results: { 1: "success" }, records, wave: 1, date: "2026-10-12", grade: false });
    expect(merged.stamped).toEqual([1]);
    const out: string[] = [];
    const err: string[] = [];
    expect(await integrateMain(["grade", "--plan", PLAN_REL, "--root", work], { out: (s: string) => out.push(s), err: (s: string) => err.push(s) })).toBe(0);
    expect(err).toEqual([]);
    const grade = JSON.parse(out.join("\n"));
    expect(grade.verdict).toBe("DOD_GREEN");
    expect(grade.lines.map((l: { kind: string; step: number; status: string }) => `${l.kind}:${l.step}:${l.status}`)).toEqual(["value:1:GREEN", "regression:3:GREEN"]);
  });

  it("caps the grade escalations at MAX_GRADE_ESCALATIONS", () => {
    const red = (count: number) => ({ verdict: "DOD_RED", lines: Array.from({ length: count }, (_, i) => ({ status: "RED", line: i + 1, step: 2, kind: "value", command: `cat ${i}`, got: "x" })) });
    const words = { owner: 2, waveName: "wave 2", branch: "anvil/fix", redispatch: "re-dispatch wave 2" };
    expect(MAX_GRADE_ESCALATIONS).toBe(20);
    const atCap = gradeEscalations(red(MAX_GRADE_ESCALATIONS), words);
    expect(atCap).toHaveLength(MAX_GRADE_ESCALATIONS);
    expect(atCap.some((e: string) => e.includes("more DoD lines are red"))).toBe(false);
    const over = gradeEscalations(red(MAX_GRADE_ESCALATIONS + 3), words);
    expect(over).toHaveLength(MAX_GRADE_ESCALATIONS + 1);
    expect(over[MAX_GRADE_ESCALATIONS - 1]).toContain(`DoD line ${MAX_GRADE_ESCALATIONS} is RED`);
    expect(over.join("\n")).not.toContain(`DoD line ${MAX_GRADE_ESCALATIONS + 1} is RED`);
    expect(over[MAX_GRADE_ESCALATIONS]).toBe(escalationEntry(2, "3 more DoD lines are red after wave 2.", ["A — grade anvil/fix with dod-run and fix them"], "A", "the run stops until they are green", null, "dod-red"));
  });

  it("commits only the text it computed, whatever a DoD command staged", async () => {
    const dod = `${GREEN_DOD}\n- [ ] regression: \`echo planted > src/planted.txt && git add src/planted.txt && false\` — stages a file · step 3`;
    const { work, records } = integrationRepo(dod, [{ step: 1, files: { "src/one.txt": "one\n" } }]);
    const report = await run({ root: work, plan: PLAN_REL, steps: [1], results: { 1: "success" }, records, wave: 1, date: "2026-10-12" });
    expect(report.verdict).toBe("ESCALATED");
    expect(sh(work, ["show", "--name-only", "--format=", "HEAD"])).toBe(PLAN_REL);
    expect(sh(work, ["ls-tree", "-r", "--name-only", "HEAD", "--", "src"]).split("\n")).toEqual(["src/one.txt", "src/shared.txt"]);
  });

  it("keeps a worker-written record from writing headings into the plan, and refuses two records for one step", async () => {
    const { work, records } = integrationRepo(GREEN_DOD, [{ step: 1, files: { "src/one.txt": "one\n" } }, { step: 2, files: { "src/two.txt": "two\n" } }]);
    write(records, {
      "anvil-step-1/fix/dod/step-1.json": JSON.stringify({ termination: { decision: "x\n## Evil\n### Step 9 — injected", problems: ["a\n### Step 8 — b"] } }),
      "anvil-step-2/.anvil-runs/fix/dod/step-2.json": JSON.stringify({ termination: { decision: "done" } }),
    });
    const report = await run({ root: work, plan: PLAN_REL, steps: [1, 2], results: { 1: "success", 2: "success" }, records, wave: 1, date: "2026-10-12" });
    expect(report.steps.map(s => s.status)).toEqual(["failed", "failed"]);
    expect(report.steps[1].reason).toContain("`ambiguous`: two records: anvil-step-2/fix/dod/step-2.json, anvil-step-2/.anvil-runs/fix/dod/step-2.json");
    const plan = sh(work, ["show", `HEAD:${PLAN_REL}`]);
    expect(plan).not.toMatch(/^## Evil/m);
    expect(plan).not.toMatch(/^### Step [89]/m);
    expect(lintPlan(plan, { root: work }).findings.filter((f: { rule: string }) => f.rule === "chapters" || f.rule === "step-headings")).toEqual([]);
  });

  it("refuses to run off the integration branch, on a dirty tree, or for a step the plan lacks", async () => {
    const { work, records } = integrationRepo(GREEN_DOD, []);
    const opts = { root: work, plan: PLAN_REL, steps: [1], results: {}, records, date: "2026-10-12" };
    await expect(integrate({ ...opts, steps: [7] })).rejects.toThrow("has no Step 7");
    writeFileSync(join(work, "src/shared.txt"), "dirty\n");
    await expect(integrate(opts)).rejects.toThrow("uncommitted changes");
    sh(work, ["checkout", "-q", "--", "src/shared.txt"]);
    sh(work, ["checkout", "-q", "-b", "elsewhere"]);
    await expect(integrate(opts)).rejects.toThrow("run on anvil/fix; the checkout is on elsewhere");
    const err: string[] = [];
    expect(await integrateMain(["--plan", PLAN_REL, "--steps", "1"], { out: () => {}, err: (s: string) => err.push(s) })).toBe(2);
    expect(err.join("")).toContain("usage");
  });

  it("merges the base first, so plan edits a worker brought in from it are not refused", async () => {
    const setup = () => {
      const repo = integrationRepo(GREEN_DOD, []);
      const { work } = repo;
      sh(work, ["checkout", "-q", "-b", "dev"]);
      writeFileSync(join(work, PLAN_REL), readFileSync(join(work, PLAN_REL), "utf8").replace("- **(→ Step 2)** existing", "- **(→ Step 2)** existing\n- **(→ Step 3)** added on dev"));
      sh(work, ["commit", "-q", "-am", "dev edits the plan"]);
      sh(work, ["push", "-q", "origin", "dev"]);
      sh(work, ["checkout", "-q", "-b", "anvil/fix-s1", "anvil/fix"]);
      sh(work, ["merge", "-q", "--no-edit", "dev"]);
      write(work, { "src/one.txt": "one\n" });
      sh(work, ["add", "-A"]);
      sh(work, ["commit", "-q", "-m", "step 1"]);
      sh(work, ["push", "-q", "origin", "anvil/fix-s1"]);
      sh(work, ["checkout", "-q", "anvil/fix"]);
      write(repo.records, { "anvil-step-1/fix/dod/step-1.json": JSON.stringify({ termination: { decision: "done" } }) });
      return repo;
    };
    const without = setup();
    const refused = await run({ root: without.work, plan: PLAN_REL, steps: [1], results: { 1: "success" }, records: without.records, wave: 1, date: "2026-10-12" });
    expect(refused.steps[0].status).toBe("refused");
    const withBase = setup();
    const report = await run({ root: withBase.work, plan: PLAN_REL, steps: [1], results: { 1: "success" }, records: withBase.records, wave: 1, date: "2026-10-12", mergeBase: "dev" });
    expect(report.steps).toEqual([{ step: 1, status: "merged" }]);
    expect(report.verdict).toBe("INTEGRATED");
    expect(sh(withBase.work, ["show", `HEAD:${PLAN_REL}`])).toContain("- **(→ Step 3)** added on dev");
  });

  it("refuses a merge that rewrites a step's Files, keeps a symlinked fragment out of the plan, and flattens a conflicting path's newlines", async () => {
    const evil = "notes\n## Evil\n### Step 9 — x.txt";
    const { work, records, dir } = integrationRepo(GREEN_DOD, [
      { step: 1, files: { "src/one.txt": "one\n", [evil]: "one\n" }, links: { ".jig/fragments/fix/s1/residuals.md": "../../../../../outside.txt" } },
      { step: 2, files: { "src/two.txt": "two\n", [PLAN_REL]: fixturePlan(GREEN_DOD).replace("`src/two.txt` (🟢)", "`src/two.txt` (🟢), `src/one.txt` (🟡)") } },
      { step: 3, files: { "src/three.txt": "three\n", [evil]: "three\n" } },
    ]);
    writeFileSync(join(dir, "outside.txt"), "- **(→ Step 1)** a secret from outside\n");
    const report = await run({ root: work, plan: PLAN_REL, steps: [1, 2, 3], results: { 1: "success", 2: "success", 3: "success" }, records, wave: 1, date: "2026-10-12" });
    expect(report.steps.map(s => `${s.step}:${s.status}`)).toEqual(["1:unfolded", "2:refused", "3:conflict"]);
    expect(report.steps[1].reason).toBe("it changes the plan's ## Phased steps (a heading, Depends on or Files), which a worker never edits");
    expect(report.steps[2].paths).toEqual(["notes ## Evil ### Step 9 — x.txt"]);
    const plan = sh(work, ["show", `HEAD:${PLAN_REL}`]);
    expect(plan).not.toContain("a secret from outside");
    expect(plan).not.toMatch(/^## Evil/m);
    expect(plan).not.toMatch(/^### Step 9/m);
    expect(plan).toContain("residuals.md is not a regular file.");
    expect(plan).toMatch(/^### Step 1 — One$/m);
    expect(readFileSync(join(dir, "outside.txt"), "utf8")).toBe("- **(→ Step 1)** a secret from outside\n");
  });

  it("fails rather than publish a branch the DoD grade moved", async () => {
    const { work, records } = integrationRepo(`${GREEN_DOD}\n- [ ] regression: \`git -c user.name=x -c user.email=x@example.com commit -q --allow-empty -m moved\` — moves the branch · step 2`, [{ step: 1, files: { "src/one.txt": "one\n" } }]);
    await expect(integrate({ root: work, plan: PLAN_REL, steps: [1], results: { 1: "success" }, records, wave: 1, date: "2026-10-12" })).rejects.toThrow(/a DoD command moved anvil\/fix/);
  });

  it("reads the steps contract as written, so a note, a repeat or a lookalike counts as an edit", () => {
    const text = fixturePlan(GREEN_DOD);
    const contract = stepsContract(text);
    expect(stepsContract(text.replace("### Step 3 — Three", "### Step 3 — Three ✅ DONE (2026-10-12)"))).toBe(contract);
    for (const edit of [
      text.replace("- **Depends on**: none\n\n### Step 3", "- **Depends on**: none (really)\n\n### Step 3"),
      text.replace("- **Depends on**: none\n\n### Step 3", "- **Depends on**: none\n- **Depends on**: Step 1\n\n### Step 3"),
      text.replace("- **Depends on**: none\n\n### Step 3", "- **Depends on**: Step 2\n\n### Step 3"),
      text.replace("## Open risks / assumptions\n- none", "## Open risks / assumptions\n### Step 9 — not a step"),
      text.replace("### Step 2 — Two", "### Step 2 - Two"),
    ]) expect(stepsContract(edit)).not.toBe(contract);
  });

  it("finds a record in either artifact layout, never through a link, and judges it with the job result", () => {
    const dir = join(tmpRoot, "records-layouts");
    write(dir, { "anvil-step-4/.anvil-runs/fix/dod/step-4.json": "{}", "anvil-step-5/fix/dod/step-5.json": "{}", "anvil-step-6/fix/step-6.json": "{}", "root/.anvil-runs/fix/dod/step-7.json": "{}" });
    mkdirSync(join(dir, "anvil-step-8/fix/dod"), { recursive: true });
    symlinkSync(join(dir, "anvil-step-5/fix/dod/step-5.json"), join(dir, "anvil-step-8/fix/dod/step-8.json"));
    expect(findRecord({ root: HOST, records: dir, slug: "fix", step: 4 })).toEqual({ file: join(dir, "anvil-step-4/.anvil-runs/fix/dod/step-4.json") });
    expect(findRecord({ root: HOST, records: dir, slug: "fix", step: 5 })).toEqual({ file: join(dir, "anvil-step-5/fix/dod/step-5.json") });
    expect(findRecord({ root: HOST, records: dir, slug: "fix", step: 6 })).toBeNull();
    expect(findRecord({ root: HOST, records: dir, slug: "fix", step: 8 })).toBeNull();
    expect(findRecord({ root: HOST, records: dir, slug: "other", step: 5 })).toBeNull();
    expect(findRecord({ root: join(dir, "root"), slug: "fix", step: 7 })).toEqual({ file: join(dir, "root/.anvil-runs/fix/dod/step-7.json") });
    expect(notSucceeded(4, { 4: "failure" }, { termination: { decision: "blocked", problems: ["red `x`"] } })).toBe("its jobs concluded `failure`, and its record says `blocked`: red 'x'");
    expect(notSucceeded(4, { 4: "success" }, { termination: { decision: "done" } })).toBeNull();
    expect(notSucceeded(4, {}, { termination: { decision: "done" } })).toBe("its jobs concluded with no result");
    expect(notSucceeded(4, { 4: "success" }, null)).toBe("its worker left no `dod/step-4.json` record");
    expect(escalationEntry(4, "Q?", ["A — a", "B — b"], "A", "c")).toBe("- **(Step 4)** Q? · options: A — a; B — b · default: A · consequence: c · status: open");
  });
});

type Step = { name?: string; id?: string; run?: string; uses?: string; if?: string; env?: Record<string, unknown>; with?: Record<string, unknown> };
type Job = { name?: string; if?: string; needs?: unknown; outputs?: Record<string, string>; uses?: string; with?: Record<string, unknown>; secrets?: unknown; strategy?: Record<string, unknown>; permissions?: unknown; steps?: Step[]; env?: Record<string, unknown> };
type Workflow = { on: Record<string, { inputs: Record<string, { type?: string; default?: unknown; options?: string[] }> }>; permissions: unknown; concurrency?: Record<string, unknown>; jobs: Record<string, Job> };


describe("anvil-graph workflow", () => {
  const wf = loadWorkflow<Workflow>("anvil-graph.yml");
  const steps = (job: string) => wf.jobs[job].steps ?? [];
  const runs = (job: string) => steps(job).map(s => s.run ?? "").join("\n");

  it("is dispatched with plan, base, wave, workers, max_parallel, prior_runs and attempt, and holds the listed permissions", () => {
    expect(Object.keys(wf.on)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(wf.on.workflow_dispatch.inputs).sort()).toEqual(["attempt", "base", "max_parallel", "plan", "prior_runs", "wave", "workers"]);
    expect(wf.permissions).toEqual({ contents: "write", "pull-requests": "write", issues: "write", actions: "write", "id-token": "write" });
    expect(wf.concurrency).toEqual({ group: "jig-graph-${{ inputs.plan }}", "cancel-in-progress": false, queue: "max" });
  });

  it("fans the wave out as a matrix of anvil-step calls that does not fail fast and is throttled by max_parallel", () => {
    expect(Object.keys(wf.jobs)).toEqual(["plan", "steps", "cloud", "prepare", "integrate", "grade", "publish", "design-capture", "report"]);
    expect(runs("plan")).toContain('node jig/bin/graph.mjs "$PLAN" --wave "$WAVE" --format=matrix');
    const job = wf.jobs.steps;
    expect(job.name).toBe("step ${{ matrix.step }}");
    expect(job.strategy).toEqual({ matrix: "${{ fromJSON(needs.plan.outputs.matrix) }}", "fail-fast": false, "max-parallel": "${{ fromJSON(inputs.max_parallel) }}" });
    expect(job.uses).toBe(`./${hostConfig().ci.outputDir}/anvil-step.yml`);
    expect(job.with).toEqual(expect.objectContaining({ step: "${{ matrix.step }}", branch: "${{ matrix.branch }}", start_ref: "${{ needs.plan.outputs.start_ref }}" }));
    expect(job.secrets).toBe("inherit");
    expect(job.if).toBe("${{ inputs.workers == 'actions' && needs.plan.outputs.count != '0' }}");
  });

  it("splits the jobs by trust: only prepare mints an OIDC token, only grade runs the merged code, and only publish and report write", () => {
    expect(wf.jobs.plan.permissions).toEqual({ contents: "read" });
    expect(wf.jobs.steps.permissions).toEqual({ contents: "write" });
    expect(wf.jobs.steps.needs).toEqual(["plan", "prepare"]);
    expect(wf.jobs.steps.with?.prepared).toBe("graph-prepared-${{ inputs.wave }}");
    expect(wf.jobs.prepare.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(wf.jobs.integrate.permissions).toEqual({ contents: "read", actions: "read" });
    expect(wf.jobs.grade.permissions).toEqual({ contents: "read" });
    expect(wf.jobs.publish.permissions).toEqual({ contents: "write", actions: "write" });
    const aws = Object.entries(wf.jobs).filter(([, j]) => (j.steps ?? []).some(s => s.uses?.startsWith("aws-actions/"))).map(([name]) => name);
    expect(aws).toEqual(["prepare"]);
    expect(steps("prepare").find(s => s.uses?.startsWith("actions/checkout@"))?.with).toEqual({ ref: expect.not.stringContaining("${{"), "persist-credentials": false });
    for (const job of ["integrate", "grade"]) expect(steps(job).find(s => s.uses?.startsWith("actions/checkout@"))?.with, job).toEqual(expect.objectContaining({ "fetch-depth": 0, "persist-credentials": false }));
    const ownCode = /\b(?:npm|npx|bash \S+\.sh)\b|\bnode (?!"\$RUNNER_TEMP\/pin\/jig\/bin\/)/;
    expect(wf.jobs.report.permissions).toEqual({ contents: "write", "pull-requests": "write", issues: "write", actions: "write", statuses: "write" });
    for (const job of ["integrate", "publish", "report"]) for (const s of steps(job)) if (s.run) expect(s.run, `${job}: ${s.name}`).not.toMatch(ownCode);
    expect(runs("grade")).toMatch(/npm ci/);
    for (const job of Object.values(wf.jobs)) expect(job.env?.GH_TOKEN).toBeUndefined();
    const withToken = Object.entries(wf.jobs).flatMap(([name, j]) => (j.steps ?? []).filter(s => s.env?.GH_TOKEN).map(s => `${name}: ${s.name}`));
    expect(withToken).toEqual(["cloud: Fire the routine and wait for the step's status", "cloud: Delete the hand-over branch (after a cancel or a timeout too)", "integrate: Read the step jobs' results", "publish: Dispatch this wave again (a worker's runner died)", "publish: Grade the integrated branch (dod-checks)", "publish: Dispatch the next wave", "report: Download the earlier waves' records and every wave's jobs", "report: Report (a pull request, or one question on the tracking issue)", "report: Grade the integrated branch when the pull request's grading was not dispatched"]);
  });

  it("pushes and opens the pull request with the App token when one is configured, and lets only a PR it opened on a PR branch grade itself", () => {
    for (const [job, perms] of [["publish", { "permission-contents": "write" }], ["report", { "permission-contents": "write", "permission-pull-requests": "write" }]] as const) {
      const mint = steps(job)[0];
      expect(mint, job).toMatchObject({ id: "app", if: "${{ vars.JIG_APP_CLIENT_ID != '' }}", "continue-on-error": true, uses: "actions/create-github-app-token@v3" });
      expect(mint.with, job).toEqual({ "client-id": "${{ vars.JIG_APP_CLIENT_ID }}", "private-key": "${{ secrets.JIG_APP_PRIVATE_KEY }}", ...perms });
      expect(steps(job).find(s => s.uses?.startsWith("actions/checkout@"))?.with?.token, job).toBe("${{ steps.app.outputs.token || github.token }}");
    }
    const usesAppToken = Object.entries(wf.jobs).flatMap(([name, j]) => (j.steps ?? []).filter(s => JSON.stringify(s).includes("steps.app.outputs.token")).map(s => `${name}: ${s.name}`));
    expect(usesAppToken).toEqual(["publish: Checkout the wave's start", "publish: Warn when the App token could not be minted", "report: Checkout the base (every branch)", "report: Report (a pull request, or one question on the tracking issue)"]);
    const report = steps("report").find(s => s.id === "report");
    expect(report?.env).toMatchObject({ PR_TOKEN: "${{ steps.app.outputs.token }}", APP_WANTED: "${{ vars.JIG_APP_CLIENT_ID != '' }}" });
    const run = report?.run ?? "";
    expect(run).toContain('GH_TOKEN="${PR_TOKEN:-$GH_TOKEN}" gh pr edit');
    expect(run).toContain('GH_TOKEN="${PR_TOKEN:-$GH_TOKEN}" gh pr create');
    expect(run).toContain('if [[ -n "$PR_TOKEN" && "$in_pr_branches" == true ]]');
    expect(run).toContain('[[ "$created" == true ]] || own_checks=false');
    expect(run).toContain('elif [[ "$own_checks" == true && "$live_by" == paths ]]; then');
    expect(run).not.toContain("--label");
    expect(run).toContain("|| open_pr=unknown");
    const ownLive = run.indexOf('if [[ "$own_checks" == true && "$live_by" == paths ]]; then\n');
    expect(ownLive).toBeGreaterThan(run.indexOf('if [[ "$code" == 0 ]]; then live_by=paths; fi'));
    expect(ownLive).toBeLessThan(run.indexOf(".liveLines"));
  });

  it("integrates with the pinned jig/bin and no grade, grades apart, then publishes and dispatches dod-checks and the next wave explicitly", () => {
    expect(wf.jobs.integrate.if).toBe("${{ !cancelled() && needs.plan.result == 'success' && needs.prepare.result == 'success' }}");
    expect(wf.jobs.integrate.outputs).toEqual({ verdict: "${{ steps.integrate.outputs.verdict }}", head: "${{ steps.integrate.outputs.head }}" });
    for (const job of ["grade", "publish"]) {
      const env = steps(job).find(s => s.env?.HEAD_SHA)?.env;
      expect(env?.HEAD_SHA, job).toBe("${{ needs.integrate.outputs.head }}");
    }
    for (const job of ["integrate", "grade", "publish"]) expect(steps(job).find(s => s.name === "Pin jig/bin")?.env?.JIG_SHA, job).toBe("${{ needs.plan.outputs.jig_sha }}");
    expect(wf.jobs.integrate.needs).toEqual(["plan", "steps", "cloud", "prepare"]);
    const integrateRun = steps("integrate").find(s => s.id === "integrate")?.run ?? "";
    expect(integrateRun).toContain('node "$RUNNER_TEMP/pin/jig/bin/integrate.mjs" --plan "$PLAN" --steps "$STEPS"');
    expect(integrateRun).toContain('--merge-base "$BASE" --no-fetch --no-grade');
    expect(integrateRun).toContain("0:INTEGRATED|1:ESCALATED");
    expect(runs("grade")).toContain('node "$RUNNER_TEMP/pin/jig/bin/integrate.mjs" grade --plan "$PLAN"');
    expect(steps("grade").find(s => s.name === "Upload the grade")?.if).toBe("${{ !cancelled() }}");
    expect(wf.jobs.grade.if).toBe("${{ !cancelled() && needs.integrate.result == 'success' && needs.integrate.outputs.verdict != 'RETRY' }}");
    expect(wf.jobs.publish.needs).toEqual(["plan", "integrate", "grade"]);
    expect(wf.jobs.publish.if).toBe("${{ !cancelled() && needs.integrate.result == 'success' }}");
    expect(runs("publish")).toContain('--grade-result "$GRADE_RESULT"');
    expect(runs("publish")).toContain('gh workflow run dod-checks.yml "${args[@]}"');
    const next = steps("publish").find(s => s.name === "Dispatch the next wave");
    expect(next?.if).toBe("${{ needs.integrate.outputs.verdict == 'INTEGRATED' && steps.publish.outputs.graded == 'clean' && fromJSON(inputs.wave) < fromJSON(needs.plan.outputs.waves) && steps.overrule.outputs.overruled != 'true' }}");
    expect(next?.run).toContain('gh workflow run anvil-graph.yml --ref "$GITHUB_REF_NAME"');
    expect(next?.run).toContain('-f wave="$((WAVE + 1))"');
    expect(next?.env?.PRIOR_RUNS).toBe("${{ inputs.prior_runs }}");
    expect(next?.run).toContain('-f prior_runs="${PRIOR_RUNS:+$PRIOR_RUNS,}$GITHUB_RUN_ID"');
    expect(steps("publish").find(s => s.name === "Grade the integrated branch (dod-checks)")?.if).toBe("${{ (fromJSON(inputs.wave) < fromJSON(needs.plan.outputs.waves) || needs.integrate.outputs.verdict != 'INTEGRATED' || steps.publish.outputs.graded != 'clean') && needs.integrate.outputs.verdict != 'RETRY' }}");
    const fallback = steps("report").find(s => s.name === "Grade the integrated branch when the pull request's grading was not dispatched");
    expect(fallback?.if).toBe("${{ !cancelled() && needs.publish.result == 'success' && fromJSON(inputs.wave) >= fromJSON(needs.plan.outputs.waves) && steps.report.outputs.graded != 'pr' && needs.publish.outputs.retry != 'true' }}");
    expect(fallback?.run).toContain('gh workflow run dod-checks.yml "${args[@]}"');
    expect(steps("report").find(s => s.name?.startsWith("Report"))?.run).toContain('echo "graded=pr" >> "${GITHUB_OUTPUT:-/dev/null}"');
    const prior = steps("report").find(s => s.name === "Download the earlier waves' records and every wave's jobs");
    expect(prior?.run).toContain("gh run download \"$id\" --repo \"$REPO\" --pattern 'anvil-step-*' --dir \"$dir/$id\"");
    expect(prior?.run).toContain('gh run view "$id" --repo "$REPO" --json jobs > "$dir/$id/jobs.json"');
    expect(steps("report").find(s => s.name === "Download the step workers' records")?.with?.path).toBe("${{ runner.temp }}/records/${{ github.run_id }}");
    const stop = steps("publish").find(s => s.name === "Stop on an escalation");
    expect(stop?.if).toBe("${{ (needs.integrate.outputs.verdict != 'INTEGRATED' || steps.publish.outputs.graded != 'clean') && needs.integrate.outputs.verdict != 'RETRY' }}");
    expect(stop?.run).toContain("exit 1");
  });

  it("publishes the head integrate's job output names, with the grade's escalations, and nothing an artifact names instead", () => {
    const split = ["Load the integrated head", "Escalate what the grade found", "Push the integration branch"].map(name => steps("publish").find(s => s.name === name) ?? {});
    expect(split[1].id).toBe("publish");
    const { work, dir } = integrationRepo(GREEN_DOD, []);
    const origin = join(dir, "origin.git");
    const temp = join(dir, "temp");
    mkdirSync(join(temp, "integrated"), { recursive: true });
    mkdirSync(join(temp, "grade"), { recursive: true });
    cpSync(join(JIG, "bin"), join(temp, "pin/jig/bin"), { recursive: true });
    const start = sh(work, ["rev-parse", "HEAD"]);
    sh(work, ["checkout", "-q", "-b", "integrated"]);
    write(work, { "src/one.txt": "one\n" });
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "integrated"]);
    const head = sh(work, ["rev-parse", "HEAD"]);
    sh(work, ["branch", "-q", "-f", "anvil/fix", head]);
    sh(work, ["bundle", "create", "-q", join(temp, "integrated/integrated.bundle"), `${start}..refs/heads/anvil/fix`]);
    sh(work, ["branch", "-q", "-f", "anvil/fix", start]);
    const pub = join(dir, "pub");
    sh(dir, ["clone", "-q", "--branch", "anvil/fix", origin, pub]);
    const bundle = join(temp, "integrated/integrated.bundle");
    const kept = readFileSync(bundle);
    const publish = (reported: string, grade: object | null, result: string, withBundle = true, retry = false) => {
      writeFileSync(join(temp, "integrated/integrate.json"), JSON.stringify({ head: "0".repeat(40) }));
      rmSync(bundle, { force: true });
      if (withBundle) writeFileSync(bundle, kept);
      rmSync(join(temp, "grade/grade.json"), { force: true });
      if (grade) writeFileSync(join(temp, "grade/grade.json"), JSON.stringify(grade));
      writeFileSync(join(temp, "output"), "");
      const values: Record<string, string> = { PLAN: PLAN_REL, WAVE: "2", BRANCH: "anvil/fix", STEPS: "1", START: start, HEAD_SHA: reported, GRADE_RESULT: result };
      const base = Object.fromEntries(Object.entries(GIT_ENV).filter(([key]) => !(key in values)));
      let stdout = "";
      for (const s of retry ? [split[0], split[2]] : split) {
        const own = Object.keys(s.env ?? {});
        expect(own.filter(key => !(key in values)), s.name).toEqual([]);
        const env = { ...base, ...Object.fromEntries(own.map(key => [key, values[key]])), RUNNER_TEMP: temp, GITHUB_OUTPUT: join(temp, "output") };
        const res = spawnSync("bash", ["-c", s.run ?? ""], { cwd: pub, encoding: "utf8", env });
        stdout += res.stdout;
        if (res.status !== 0) return { ...res, stdout };
      }
      return { status: 0, stdout, stderr: "" };
    };
    const forged = publish(start, { verdict: "DOD_GREEN", lines: [] }, "success");
    expect(forged.status).not.toBe(0);
    expect(forged.stdout).toContain("is not the head integrate reported");
    const unbundled = publish(head, { verdict: "DOD_GREEN", lines: [] }, "success", false);
    expect(unbundled.status).not.toBe(0);
    expect(unbundled.stdout).toContain("no bundle, yet integrate reported");
    expect(publish("", { verdict: "DOD_GREEN", lines: [] }, "success").stdout).toContain("integrate reported no head");
    expect(sh(dir, ["--git-dir", origin, "rev-parse", "anvil/fix"])).toBe(start);
    const retried = publish(head, null, "skipped", true, true);
    expect(retried.status, retried.stderr).toBe(0);
    expect(readFileSync(join(temp, "output"), "utf8")).toBe("");
    expect(sh(dir, ["--git-dir", origin, "rev-parse", "anvil/fix"])).toBe(head);
    sh(dir, ["--git-dir", origin, "update-ref", "refs/heads/anvil/fix", start]);
    const clean = publish(head, { verdict: "DOD_GREEN", lines: [] }, "success");
    expect(clean.status, clean.stderr).toBe(0);
    expect(readFileSync(join(temp, "output"), "utf8")).toBe("graded=clean\n");
    expect(sh(dir, ["--git-dir", origin, "rev-parse", "anvil/fix"])).toBe(head);
    const red = publish(head, null, "failure");
    expect(red.status, red.stderr).toBe(0);
    expect(readFileSync(join(temp, "output"), "utf8")).toBe("graded=escalated\n");
    const pushed = sh(dir, ["--git-dir", origin, "show", `anvil/fix:${PLAN_REL}`]);
    expect(pushed).toContain("The DoD grade of anvil/fix after wave 2 did not finish (job: failure; no readable grade)");
    expect(sh(dir, ["--git-dir", origin, "rev-parse", "anvil/fix~1"])).toBe(head);

    const crashed = join(temp, "pin/jig/bin/integrate.mjs");
    const realIntegrate = readFileSync(crashed);
    writeFileSync(crashed, "process.exit(1);\n");
    const escalated = sh(dir, ["--git-dir", origin, "rev-parse", "anvil/fix"]);
    const crash = publish(head, { verdict: "DOD_GREEN", lines: [] }, "success");
    writeFileSync(crashed, realIntegrate);
    expect(crash.status).not.toBe(0);
    expect(crash.stdout).toContain("escalating the grade failed (exit 1, verdict 'none')");
    expect(sh(dir, ["--git-dir", origin, "rev-parse", "anvil/fix"])).toBe(escalated);

    const gradeCheckout = steps("grade").find(s => s.name === "Check out the integrated head")?.run ?? "";
    const gradeDir = join(dir, "grade-checkout");
    sh(dir, ["clone", "-q", "--branch", "anvil/fix", origin, gradeDir]);
    sh(gradeDir, ["checkout", "-q", "--detach", start]);
    const checkout = (sha: string) => spawnSync("bash", ["-c", gradeCheckout], { cwd: gradeDir, encoding: "utf8", env: { ...GIT_ENV, BRANCH: "anvil/fix", HEAD_SHA: sha, RUNNER_TEMP: temp } });
    expect(checkout("nope").status).not.toBe(0);
    const graded = checkout(head);
    expect(graded.status, graded.stderr).toBe(0);
    expect(sh(gradeDir, ["rev-parse", "HEAD"])).toBe(head);
  });

  it("passes the grade job's result to publish and report as GRADE_RESULT", () => {
    const template = yaml.load(readFileSync(join(JIG, "ci/anvil-graph.yml"), "utf8")) as Workflow;
    for (const job of ["publish", "report"]) {
      expect(template.jobs[job].needs, job).toContain("grade");
      const withResult = (template.jobs[job].steps ?? []).filter(s => s.env?.GRADE_RESULT !== undefined);
      expect(withResult.map(s => s.env?.GRADE_RESULT), job).toEqual(["${{ needs.grade.result }}"]);
      expect(withResult[0].run, job).toContain('--grade-result "$GRADE_RESULT"');
    }
  });

  it("runs integrate's step block, which writes head= and checks the branch against it", () => {
    const script = steps("integrate").find(s => s.id === "integrate")?.run ?? "";
    const { work, records, dir } = integrationRepo(GREEN_DOD, [{ step: 1, files: { "src/one.txt": "one\n" } }]);
    const start = sh(work, ["rev-parse", "HEAD"]);
    const temp = join(dir, "temp");
    cpSync(join(JIG, "bin"), join(temp, "pin/jig/bin"), { recursive: true });
    writeFileSync(join(temp, "results.json"), JSON.stringify({ 1: "success" }));
    cpSync(records, join(temp, "records"), { recursive: true });
    const block = () => {
      sh(work, ["checkout", "-q", "--detach", start]);
      sh(work, ["branch", "-q", "-f", "anvil/fix", start]);
      rmSync(join(temp, "integrated"), { recursive: true, force: true });
      writeFileSync(join(temp, "output"), "");
      const res = spawnSync("bash", ["-c", script], { cwd: work, encoding: "utf8", env: { ...GIT_ENV, PLAN: PLAN_REL, WAVE: "1", BASE: "anvil/fix", STEPS: "1", BRANCH: "anvil/fix", START: start, RUNNER_TEMP: temp, GITHUB_OUTPUT: join(temp, "output") } });
      return { res, output: readFileSync(join(temp, "output"), "utf8"), bundled: existsSync(join(temp, "integrated/integrated.bundle")) };
    };

    const { res, output, bundled } = block();
    expect(res.status, res.stdout + res.stderr).toBe(0);
    const head = sh(work, ["rev-parse", "refs/heads/anvil/fix"]);
    expect(head).not.toBe(start);
    expect(output).toBe(`verdict=INTEGRATED\nhead=${head}\n`);
    expect(sh(work, ["show", `${head}:${PLAN_REL}`])).toContain("### Step 1 — One ✅ DONE (");
    expect(bundled).toBe(true);

    const pinned = join(temp, "pin/jig/bin/integrate.mjs");
    const report = `console.log(JSON.stringify({ verdict: "INTEGRATED", head: "${start}" }));\n`;
    writeFileSync(pinned, report);
    const still = block();
    writeFileSync(pinned, `import { execSync } from "node:child_process";\nexecSync("git commit -q --allow-empty -m moved");\n${report}`);
    const moved = block();
    expect(still.res.status, still.res.stdout + still.res.stderr).toBe(0);
    expect(still.output).toBe(`verdict=INTEGRATED\nhead=${start}\n`);
    expect(still.bundled).toBe(false);
    expect(moved.res.status).toBe(1);
    expect(moved.res.stdout).toContain(`::error::anvil/fix is not at the head integrate reported (${start})`);
    expect(moved.output).toBe("");
  });

  it("reads each step's worker and push results from the run's jobs, keyed by step", () => {
    const run = steps("integrate").find(s => s.name === "Read the step jobs' results")?.run ?? "";
    const filter = /--jq '([^']+)'/.exec(run)?.[1] ?? "";
    expect(filter).not.toBe("");
    const jobs = { jobs: [
      { name: "plan", conclusion: "success" },
      { name: "step 4 / worker", conclusion: "success", id: 401 }, { name: "step 4 / push", conclusion: "success", id: 402 },
      { name: "step 12 / worker", conclusion: "failure", id: 1201 }, { name: "step 12 / push", conclusion: "success", id: 1202 },
      { name: "step 6 / worker", conclusion: "success" }, { name: "step 6 / push", conclusion: "failure" },
      { name: "step 7 / worker", conclusion: "success" },
      { name: "step 9 / worker / extra", conclusion: "success" }, { name: "integrate", conclusion: null },
    ] };
    const tsv = spawnSync("jq", ["-r", filter], { input: JSON.stringify(jobs), encoding: "utf8" });
    expect(tsv.status, tsv.stderr).toBe(0);
    expect(tsv.stdout.split("\n")).toEqual(expect.arrayContaining(["12\tworker\tfailure\t1201", "6\tworker\tsuccess\t"]));
    const slurp = /\| (jq -Rn '[^']+')/.exec(run)?.[1] ?? "";
    const results = spawnSync("bash", ["-c", slurp], { input: tsv.stdout, encoding: "utf8" });
    expect(results.status, results.stderr).toBe(0);
    expect(JSON.parse(results.stdout)).toEqual({ 4: "success", 12: "worker: failure", 6: "push: failure", 7: "no worker and push pair, nor one cloud job" });
  });

  it("trusts a wave whose step jobs all succeeded, and otherwise reads the jobs again while a finished one has no conclusion", () => {
    const run = steps("integrate").find(s => s.name === "Read the step jobs' results")?.run ?? "";
    const runStep = (reads: Array<string | null>, env: Record<string, string> = {}) => {
      const dir = join(tmpRoot, `jobs-read${++n}`);
      const bin = join(dir, "bin");
      mkdirSync(bin, { recursive: true });
      reads.forEach((tsv, i) => { if (tsv !== null) writeFileSync(join(dir, `read-${i + 1}.tsv`), tsv); });
      writeFileSync(join(bin, "gh"), `#!/bin/bash\nif [[ "$*" == *"/actions/jobs/"*"/logs"* ]]; then echo "$*" >> "${dir}/logs-read"; echo "the worker's last line"; exit 0; fi\nc=$(( $(cat "${dir}/count" 2>/dev/null || echo 0) + 1 ))\necho $c > "${dir}/count"\n[[ $c -le ${reads.length} ]] || c=${reads.length}\nf="${dir}/read-$c.tsv"\n[[ -f "$f" ]] || exit 1\ncat "$f"\n`, { mode: 0o755 });
      writeFileSync(join(bin, "sleep"), `#!/bin/bash\necho slept >> "${dir}/sleeps"\n`, { mode: 0o755 });
      const res = spawnSync("bash", ["-c", run], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, REPO: "o/r", RUN_ID: "1", RUN_ATTEMPT: "1", ...env } });
      const count = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8").trim().split("\n").filter(Boolean).length : 0);
      return { status: res.status, out: res.stdout, reads: existsSync(join(dir, "count")) ? Number(readFileSync(join(dir, "count"), "utf8")) : 0, sleeps: count("sleeps"), results: existsSync(join(dir, "results.json")) ? JSON.parse(readFileSync(join(dir, "results.json"), "utf8")) : null };
    };
    expect(steps("integrate").find(s => s.name === "Read the step jobs' results")?.env).toMatchObject({ WORKERS: "${{ inputs.workers }}", STEPS: "${{ needs.plan.outputs.steps }}", STEPS_RESULT: "${{ needs.steps.result }}", CLOUD_RESULT: "${{ needs.cloud.result }}" });
    const stepJobs = loadWorkflow<Workflow>("anvil-step.yml").jobs;
    expect(stepJobs.worker.if).toBeUndefined();
    expect(stepJobs.push.if).toBe("${{ always() && needs.worker.result != 'skipped' }}");
    for (const job of [stepJobs.worker, stepJobs.push]) expect((job as Job & { "continue-on-error"?: unknown })["continue-on-error"]).toBeUndefined();
    const trusted = runStep(["18\tworker\tnone\n"], { WORKERS: "actions", STEPS: "10,12", STEPS_RESULT: "success", CLOUD_RESULT: "skipped" });
    expect(trusted).toMatchObject({ status: 0, reads: 0, results: { 10: "success", 12: "success" } });
    expect(runStep(["3\tcloud\tsuccess\n"], { WORKERS: "cloud", STEPS: "3", STEPS_RESULT: "skipped", CLOUD_RESULT: "success" })).toMatchObject({ reads: 0, results: { 3: "success" } });
    expect(runStep(["4\tworker\tfailure\t41\n4\tpush\tsuccess\t42\n"], { WORKERS: "actions", STEPS: "4", STEPS_RESULT: "failure" })).toMatchObject({ status: 0, reads: 1, sleeps: 0, results: { 4: "worker: failure" } });
    const late = runStep(["18\tworker\tnone\n18\tpush\tnone\n", null, "18\tworker\tsuccess\n18\tpush\tsuccess\n"]);
    expect(late).toMatchObject({ status: 0, reads: 3, sleeps: 2, results: { 18: "success" } });
    const never = runStep(["18\tworker\tsuccess\n18\tpush\tnone\n"]);
    expect(never).toMatchObject({ status: 0, reads: 60, sleeps: 59, results: { 18: "push: none" } });
    expect(never.out).toContain("::warning::a finished step job has no conclusion yet after 60 reads");
    const down = runStep([null]);
    expect(down).toMatchObject({ status: 1, reads: 60, results: null });
  });

  describe("plan job script", () => {
    const script = steps("plan").find(s => s.id === "wave")?.run ?? "";

    function runPlanJob(wave: string, withBranch: boolean) {
      const dir = join(tmpRoot, `plan-job${++n}`);
      const origin = join(dir, "origin.git");
      const work = join(dir, "work");
      mkdirSync(dir, { recursive: true });
      sh(dir, ["init", "-q", "--bare", origin]);
      sh(dir, ["init", "-q", work]);
      sh(work, ["checkout", "-q", "-b", "dev"]);
      write(work, { [PLAN_REL]: fixturePlan(GREEN_DOD) });
      cpSync(join(JIG, "bin"), join(work, "jig/bin"), { recursive: true });
      sh(work, ["add", "-A"]);
      sh(work, ["commit", "-q", "-m", "base"]);
      sh(work, ["remote", "add", "origin", origin]);
      sh(work, ["push", "-q", "origin", "dev"]);
      if (withBranch) {
        const plan = readFileSync(join(work, PLAN_REL), "utf8").replace("### Step 2 — Two", "### Step 2 — Two ✅ DONE (2026-10-12)");
        sh(work, ["checkout", "-q", "-b", "anvil/fix"]);
        writeFileSync(join(work, PLAN_REL), plan);
        sh(work, ["commit", "-q", "-am", "stamp"]);
        sh(work, ["push", "-q", "origin", "anvil/fix"]);
        sh(work, ["checkout", "-q", "dev"]);
      }
      const temp = join(dir, "temp");
      mkdirSync(temp);
      const output = join(temp, "output");
      writeFileSync(output, "");
      const res = spawnSync("bash", ["-c", script], { cwd: work, encoding: "utf8", env: { ...GIT_ENV, PLAN: PLAN_REL, WAVE: wave, BASE: "dev", MAX_PARALLEL: "2", ATTEMPT: "0", RUNNER_TEMP: temp, GITHUB_OUTPUT: output } });
      const outputs = Object.fromEntries(readFileSync(output, "utf8").split("\n").filter(Boolean).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
      return { res, outputs, head: (ref: string) => sh(work, ["rev-parse", ref]) };
    }

    it("starts wave 1 from the base when the integration branch does not exist", () => {
      const { res, outputs, head } = runPlanJob("1", false);
      expect(res.status, res.stderr).toBe(0);
      expect(outputs).toEqual({ matrix: '{"include":[{"step":1,"branch":"anvil/fix-s1"},{"step":2,"branch":"anvil/fix-s2"},{"step":3,"branch":"anvil/fix-s3"}]}', count: "3", steps: "1,2,3", waves: "1", branch: "anvil/fix", start_ref: head("dev"), jig_sha: head("origin/dev") });
    });

    it("continues the integration branch and leaves out the steps it stamped", () => {
      const { res, outputs, head } = runPlanJob("1", true);
      expect(res.status, res.stderr).toBe(0);
      expect(outputs.steps).toBe("1,3");
      expect(outputs.start_ref).toBe(head("anvil/fix"));
    });

    it("refuses a later wave without the integration branch, and a wave out of range", () => {
      const missing = runPlanJob("2", false);
      expect(missing.res.status).not.toBe(0);
      expect(missing.res.stdout).toContain("wave 2 continues anvil/fix, which origin does not have");
      expect(runPlanJob("2", true).res.status).not.toBe(0);
      expect(runPlanJob("x", false).res.stdout).toContain("wave must be a positive integer");
    });
  });
});

describe("anvil-step workflow", () => {
  const wf = loadWorkflow<Workflow>("anvil-step.yml");
  const job = wf.jobs.worker;
  const steps = job.steps ?? [];
  const pushSteps = wf.jobs.push.steps ?? [];

  it("is called with plan, step, base, branch, start_ref, prepared, jig_sha and wave_attempt, and has no concurrency group of its own", () => {
    expect(Object.keys(wf.on)).toEqual(["workflow_call"]);
    expect(Object.keys(wf.on.workflow_call.inputs).sort()).toEqual(["base", "branch", "jig_sha", "plan", "prepared", "start_ref", "step", "wave_attempt"]);
    expect(wf.concurrency).toBeUndefined();
    expect(wf.permissions).toEqual({ contents: "write" });
    expect(Object.keys(wf.jobs)).toEqual(["worker", "push", "cross-review"]);
    expect(job.name).toBe("worker");
  });

  it("asks the cross-model review from a job of its own that holds the key, after a worker passed, and runs no code from the worker's branch", () => {
    const cross = wf.jobs["cross-review"] as Job & { "continue-on-error"?: unknown; needs?: unknown };
    const crossSteps = cross.steps ?? [];
    expect(cross.needs).toBe("worker");
    expect(cross.if).toBe("${{ needs.worker.result == 'success' }}");
    expect(cross["continue-on-error"]).toBe(true);
    expect(cross.permissions).toEqual({ contents: "read" });
    expect(crossSteps.find(s => s.uses?.startsWith("actions/checkout@"))?.with).toEqual({ ref: "${{ inputs.start_ref }}", "fetch-depth": 0, "persist-credentials": false });
    const keyed = Object.entries(wf.jobs).flatMap(([name, j]) => (j.steps ?? []).filter(s => JSON.stringify(s).includes("JIG_CROSS_REVIEW_KEY")).map(s => `${name}: ${s.name}`));
    expect(keyed).toEqual(["cross-review: Ask models outside the implementing family (advisory; runs no code from the worker's branch)"]);
    const ask = crossSteps.find(s => s.env?.JIG_CROSS_REVIEW_KEY);
    expect(ask?.env).toMatchObject({ JIG_CROSS_REVIEW_KEY: "${{ secrets.JIG_CROSS_REVIEW_KEY }}", JIG_SHA: "${{ inputs.jig_sha }}" });
    for (const s of crossSteps) if (s.run) expect(s.run.replaceAll('node "$RUNNER_TEMP/pin/jig/bin/cross-review.mjs"', "")).not.toMatch(/\b(?:node|npm|npx|bash \S+\.sh)\b/);
    expect(ask?.run).toContain('git archive "$JIG_SHA" jig/bin');
    expect(ask?.run).toContain('git show "$JIG_SHA:jig.config.json" > "$RUNNER_TEMP/pin/jig.config.json"');
    expect(ask?.run).toContain('--config "$RUNNER_TEMP/pin/jig.config.json"');
    expect(ask?.run).toContain('--head "refs/remotes/worker/$BRANCH"');
    expect(ask?.run).toContain('--start "$start"');
    expect(ask?.run).toContain('git -c core.hooksPath=/dev/null fetch -q "$RUNNER_TEMP/worker/worker.bundle"');
    expect((cross as Job & { "timeout-minutes"?: unknown })["timeout-minutes"]).toBe(15);
    expect(ask?.run, "the worker's branch is never checked out").not.toMatch(/\bcheckout\b/);
    const upload = crossSteps.find(s => s.uses?.startsWith("actions/upload-artifact@"));
    expect(upload?.if).toBe("always()");
    expect(upload?.with).toMatchObject({ name: "anvil-step-${{ inputs.step }}-cross" });
    expect(upload?.with?.["retention-days"], "the report reads it at the last wave, maybe weeks later").toBeUndefined();
  });

  it("runs the cross-model review with the base's jig/bin and review.cross, whatever the worker's branch changed", async () => {
    const script = (wf.jobs["cross-review"].steps ?? []).find(s => s.env?.JIG_CROSS_REVIEW_KEY)?.run ?? "";
    const seen: { model: string; auth?: string }[] = [];
    const prompts: string[] = [];
    const srv = createServer((req, res) => {
      let raw = "";
      req.on("data", c => (raw += c));
      req.on("end", () => {
        seen.push({ model: JSON.parse(raw).model, auth: req.headers.authorization });
        prompts.push(JSON.parse(raw).messages[1].content);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "```json\n{\"verdict\": \"PASS\", \"new_findings\": [], \"disputed\": []}\n```" } }] }));
      });
    });
    await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`;
    try {
      const dir = join(tmpRoot, `cross-job${++n}`);
      const work = join(dir, "work");
      const temp = join(dir, "temp");
      mkdirSync(join(temp, "records/x/dod"), { recursive: true });
      sh(dir, ["init", "-q", "-b", "dev", work]);
      cpSync(join(JIG, "bin"), join(work, "jig/bin"), { recursive: true });
      write(work, { "jig.config.json": JSON.stringify({ review: { cross: { baseUrl, models: ["base/model"] } } }), "docs/plans/x.md": "# X\n\n### Step 1 — One\n", "src/a.js": "export const a = 1;\n" });
      sh(work, ["add", "-A"]);
      sh(work, ["commit", "-qm", "base"]);
      const jigSha = sh(work, ["rev-parse", "HEAD"]);
      sh(work, ["checkout", "-q", "-b", "anvil/x-s1"]);
      write(work, { "src/a.js": "export const a = 2;\n", "jig.config.json": JSON.stringify({ review: { cross: { baseUrl: "http://127.0.0.1:1/v1", models: ["worker/model"] } } }), "jig/bin/cross-review.mjs": "console.log('WORKER CODE RAN');\n", ".gitattributes": "src/** -diff\n" });
      sh(work, ["add", "-A"]);
      sh(work, ["commit", "-qm", "the worker's step"]);
      mkdirSync(join(temp, "worker"), { recursive: true });
      sh(work, ["bundle", "create", join(temp, "worker/worker.bundle"), `${jigSha}..anvil/x-s1`]);
      writeFileSync(join(temp, "records/x/dod/step-1.json"), JSON.stringify({ termination: { decision: "done", reviews: [] }, since: jigSha, tree: null }));
      sh(work, ["checkout", "-q", "--detach", jigSha]);
      const run = spawn("bash", ["-c", script], { cwd: work, env: { ...GIT_ENV, RUNNER_TEMP: temp, JIG_CROSS_REVIEW_KEY: "sk-job", JIG_SHA: jigSha, PLAN: "docs/plans/x.md", STEP: "1", BRANCH: "anvil/x-s1" } });
      let out = "";
      run.stdout.on("data", d => (out += d));
      run.stderr.on("data", d => (out += d));
      const code = await new Promise<number | null>(resolve => run.on("exit", resolve));
      expect(code, out).toBe(0);
      expect(out).not.toContain("WORKER CODE RAN");
      expect(seen).toEqual([{ model: "base/model", auth: "Bearer sk-job" }]);
      expect(prompts[0], "the worker's .gitattributes cannot hide its change as binary").toContain("+export const a = 2;");
      expect(sh(work, ["rev-parse", "HEAD"]), "the job stays on the wave's start").toBe(jigSha);
      expect(out).toContain("added: 0 new finding(s), 0 new blocker(s), 0 disputed — base/model PASS");
      const written = JSON.parse(readFileSync(join(temp, "cross/x/cross/step-1.json"), "utf8"));
      expect(written).toMatchObject({ plan: "docs/plans/x.md", step: 1, status: "ran", since: jigSha, diff: { files: 4 } });
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });

  it("runs the worker with a read-only token, no OIDC, no persisted credentials and no AWS step, and gives the OAuth token only to the steps that start claude", () => {
    expect(job.permissions).toEqual({ contents: "read" });
    expect(steps.some(s => s.uses?.startsWith("aws-actions/"))).toBe(false);
    const checkout = steps.find(s => s.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with).toEqual({ ref: "${{ inputs.start_ref }}", "fetch-depth": 0, "persist-credentials": false });
    expect(steps.find(s => s.uses?.startsWith("actions/download-artifact@"))?.with).toEqual({ name: "${{ inputs.prepared }}" });
    expect(job.env).toEqual({ ANVIL_BASE_BRANCH: "${{ inputs.base }}" });
    const withOauth = steps.filter(s => s.env?.CLAUDE_CODE_OAUTH_TOKEN).map(s => s.name);
    expect(withOauth).toEqual(["Preflight (pinned CLI, headless session loads hooks + anvil-headless)", "Run the step"]);
    expect(steps.find(s => s.name?.startsWith("Preflight"))?.run).toBe('node "$RUNNER_TEMP/pin/jig/bin/preflight.mjs" --probe');
    expect(steps.find(s => s.name === "Install Claude Code CLI (the pinned version)")?.run).toContain('jq -r \'.claude\' "$RUNNER_TEMP/pin/jig/versions.json"');
    expect(steps.find(s => s.name === "Run the step")?.run).toBe('bash "$DRIVER" --no-push --step "$STEP" --branch "$BRANCH" "$PLAN"');
    expect(steps.find(s => s.name === "Run the step")?.env).toMatchObject({ DRIVER: "${{ steps.driver.outputs.driver }}", ANVIL_JIG_PIN_SHA: "${{ inputs.jig_sha }}" });
    expect(steps.find(s => s.id === "driver")?.env).toMatchObject({ DRIVER_FILE: "jig/driver/anvil-orchestrate-ci.sh", DRIVER_LIB: "jig/driver/lib" });
    const order = ["Pin the orchestrator and jig/bin", "Install dependencies", "Install Claude Code CLI (the pinned version)", "Bring an earlier attempt's branch up to the wave's start", "Check the configured base", "Run the step", "Bundle the worker branch"].map(name => steps.findIndex(s => s.name === name));
    expect(order.every((i, k) => i > (order[k - 1] ?? -1))).toBe(true);
  });

  it("pushes the worker branch from a job that holds the write token and runs no repository code, whatever the worker's outcome", () => {
    expect(wf.jobs.push.permissions).toEqual({ contents: "write" });
    expect(wf.jobs.push.if).toBe("${{ always() && needs.worker.result != 'skipped' }}");
    for (const s of pushSteps) if (s.run) expect(s.run).not.toMatch(/\b(?:node|npm|npx|bash \S+\.sh)\b/);
    expect(pushSteps.find(s => s.name === "Push the worker branch")?.run).toContain('push origin "refs/remotes/worker/$BRANCH:refs/heads/$BRANCH"');
  });

  it("bundles only commits past the wave's start, and the push job lands them on the worker branch", () => {
    const bundleScript = steps.find(s => s.name === "Bundle the worker branch")?.run ?? "";
    const pushScript = pushSteps.find(s => s.name === "Push the worker branch")?.run ?? "";
    const dir = join(tmpRoot, `worker-push${++n}`);
    const origin = join(dir, "origin.git");
    const work = join(dir, "work");
    const pub = join(dir, "pub");
    mkdirSync(join(dir, "temp"), { recursive: true });
    sh(dir, ["init", "-q", "--bare", origin]);
    sh(dir, ["init", "-q", work]);
    write(work, { "a.txt": "a\n" });
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "start"]);
    sh(work, ["remote", "add", "origin", origin]);
    sh(work, ["push", "-q", "origin", "HEAD:refs/heads/dev"]);
    const start = sh(work, ["rev-parse", "HEAD"]);
    sh(work, ["checkout", "-q", "-b", "anvil/fix-s1"]);
    const env = { ...GIT_ENV, BRANCH: "anvil/fix-s1", START: start, RUNNER_TEMP: join(dir, "temp") };
    expect(spawnSync("bash", ["-c", bundleScript], { cwd: work, encoding: "utf8", env }).stdout).toContain("nothing to push");
    expect(existsSync(join(dir, "temp/worker/worker.bundle"))).toBe(false);
    write(work, { "b.txt": "b\n" });
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "step 1"]);
    const made = spawnSync("bash", ["-c", bundleScript], { cwd: work, encoding: "utf8", env });
    expect(made.status, made.stderr).toBe(0);
    sh(dir, ["clone", "-q", origin, pub]);
    const pushed = spawnSync("bash", ["-c", pushScript], { cwd: pub, encoding: "utf8", env });
    expect(pushed.status, pushed.stderr).toBe(0);
    expect(sh(dir, ["--git-dir", origin, "rev-parse", "anvil/fix-s1"])).toBe(sh(work, ["rev-parse", "HEAD"]));
    rmSync(join(dir, "temp/worker"), { recursive: true, force: true });
    const blocked = spawnSync("bash", ["-c", pushScript], { cwd: pub, encoding: "utf8", env: { ...env, WORKER: "failure" } });
    expect(blocked.status).toBe(0);
    const lost = spawnSync("bash", ["-c", pushScript], { cwd: pub, encoding: "utf8", env: { ...env, WORKER: "success" } });
    expect(lost.status).not.toBe(0);
    expect(lost.stdout).toContain("the worker succeeded but left no bundle");
  });

  it("bundles the tip the driver reported, so a commit made after the driver's last guard never reaches origin", () => {
    const bundleScript = steps.find(s => s.name === "Bundle the worker branch")?.run ?? "";
    const pushScript = pushSteps.find(s => s.name === "Push the worker branch")?.run ?? "";
    const dir = join(tmpRoot, `worker-tip${++n}`);
    const origin = join(dir, "origin.git");
    const work = join(dir, "work");
    const pub = join(dir, "pub");
    mkdirSync(join(dir, "temp"), { recursive: true });
    sh(dir, ["init", "-q", "--bare", origin]);
    sh(dir, ["init", "-q", work]);
    write(work, { "a.txt": "a\n" });
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "start"]);
    sh(work, ["remote", "add", "origin", origin]);
    sh(work, ["push", "-q", "origin", "HEAD:refs/heads/dev"]);
    const start = sh(work, ["rev-parse", "HEAD"]);
    sh(work, ["checkout", "-q", "-b", "anvil/fix-s1"]);
    write(work, { "b.txt": "b\n" });
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "step 1"]);
    const guarded = sh(work, ["rev-parse", "HEAD"]);
    write(work, { "c.txt": "a commit after the last guard\n" });
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "late"]);
    const env = { ...GIT_ENV, BRANCH: "anvil/fix-s1", START: start, RUNNER_TEMP: join(dir, "temp") };
    const bad = spawnSync("bash", ["-c", bundleScript], { cwd: work, encoding: "utf8", env: { ...env, TIP: "HEAD~1" } });
    expect(bad.status).not.toBe(0);
    const made = spawnSync("bash", ["-c", bundleScript], { cwd: work, encoding: "utf8", env: { ...env, TIP: guarded } });
    expect(made.status, made.stderr).toBe(0);
    sh(dir, ["clone", "-q", origin, pub]);
    const pushed = spawnSync("bash", ["-c", pushScript], { cwd: pub, encoding: "utf8", env });
    expect(pushed.status, pushed.stderr).toBe(0);
    expect(sh(dir, ["--git-dir", origin, "rev-parse", "anvil/fix-s1"])).toBe(guarded);
  });

  it("pins the orchestrator from the base and fails closed without it, and refuses a checkout whose config names another base", () => {
    const pinScript = steps.find(s => s.id === "driver")?.run ?? "";
    const checkScript = steps.find(s => s.name === "Check the configured base")?.run ?? "";
    const dir = join(tmpRoot, `pin${++n}`);
    const origin = join(dir, "origin.git");
    const work = join(dir, "work");
    mkdirSync(join(dir, "temp"), { recursive: true });
    sh(dir, ["init", "-q", "--bare", origin]);
    sh(dir, ["init", "-q", work]);
    sh(work, ["checkout", "-q", "-b", "dev"]);
    write(work, { "jig.config.json": read("jig.config.json"), "jig/versions.json": "{\"claude\": \"9.9.9\"}\n", "jig/driver/anvil-orchestrate-ci.sh": "# base driver\n", "jig/driver/lib/anvilPrompts.sh": "# base lib\n" });
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "base"]);
    sh(work, ["remote", "add", "origin", origin]);
    sh(work, ["push", "-q", "origin", "dev"]);
    let jigSha = sh(work, ["rev-parse", "HEAD"]);
    const runIn = (script: string) => {
      writeFileSync(join(dir, "temp/output"), "");
      return spawnSync("bash", ["-c", script], { cwd: work, encoding: "utf8", env: { ...GIT_ENV, JIG_SHA: jigSha, RUNNER_TEMP: join(dir, "temp"), GITHUB_OUTPUT: join(dir, "temp/output"), DRIVER_FILE: "jig/driver/anvil-orchestrate-ci.sh", DRIVER_LIB: "jig/driver/lib" } });
    };
    const missing = runIn(pinScript);
    expect(missing.status).not.toBe(0);
    expect(missing.stdout).toContain("carries no jig/bin/step-gate.mjs");
    write(work, { "jig/bin/step-gate.mjs": "" });
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "jig"]);
    sh(work, ["push", "-q", "origin", "dev"]);
    jigSha = "dev";
    expect(runIn(pinScript).stdout).toContain("jig_sha must be a commit id");
    jigSha = sh(work, ["rev-parse", "HEAD"]);
    sh(work, ["checkout", "-q", "-b", "anvil/fix-s1"]);
    write(work, { "jig/driver/anvil-orchestrate-ci.sh": "# worker's driver\n", "jig/driver/lib/anvilPrompts.sh": "# worker's lib\n" });
    sh(work, ["commit", "-q", "-am", "the worker edits the driver"]);
    const ok = runIn(pinScript);
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(readFileSync(join(dir, "temp/output"), "utf8")).toBe(`driver=${join(dir, "temp/driver/jig/driver/anvil-orchestrate-ci.sh")}\n`);
    expect(readFileSync(join(dir, "temp/driver/jig/driver/anvil-orchestrate-ci.sh"), "utf8")).toBe("# base driver\n");
    expect(readFileSync(join(dir, "temp/driver/jig/driver/lib/anvilPrompts.sh"), "utf8")).toBe("# base lib\n");
    expect(existsSync(join(dir, "temp/pin/jig/bin/step-gate.mjs"))).toBe(true);
    expect(readFileSync(join(dir, "temp/pin/jig/versions.json"), "utf8")).toContain("9.9.9");
    expect(runIn(checkScript).status).toBe(0);
    writeFileSync(join(work, "jig.config.json"), JSON.stringify({ ci: { baseBranch: "anvil/evil" } }));
    const refused = runIn(checkScript);
    expect(refused.status).not.toBe(0);
    expect(refused.stdout).toContain("names ci.baseBranch 'anvil/evil'");
  });

  it("union-merges reviewer memory when it brings an earlier attempt's branch up to the wave's start", () => {
    const script = steps.find(s => s.name === "Bring an earlier attempt's branch up to the wave's start")?.run ?? "";
    const dir = join(tmpRoot, `union${++n}`);
    const origin = join(dir, "origin.git");
    const work = join(dir, "work");
    const memory = ".claude/agent-memory/code-review/MEMORY.md";
    mkdirSync(dir, { recursive: true });
    sh(dir, ["init", "-q", "--bare", origin]);
    sh(dir, ["init", "-q", "-b", "dev", work]);
    write(work, { [memory]: "# Memory\n- base\n" });
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "base"]);
    sh(work, ["remote", "add", "origin", origin]);
    sh(work, ["checkout", "-q", "-b", "anvil/fix-s1"]);
    write(work, { [memory]: "# Memory\n- base\n- the retry's first attempt\n" });
    sh(work, ["commit", "-q", "-am", "attempt 1"]);
    sh(work, ["push", "-q", "origin", "anvil/fix-s1"]);
    sh(work, ["checkout", "-q", "dev"]);
    write(work, { [memory]: "# Memory\n- base\n- another step of the wave\n" });
    sh(work, ["commit", "-q", "-am", "integrated"]);
    const start = sh(work, ["rev-parse", "HEAD"]);
    sh(work, ["fetch", "-q", "origin", "+refs/heads/anvil/fix-s1:refs/remotes/origin/anvil/fix-s1"]);
    const res = spawnSync("bash", ["-c", script], { cwd: work, encoding: "utf8", env: { ...GIT_ENV, BRANCH: "anvil/fix-s1", START: start } });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(readFileSync(join(work, memory), "utf8")).toBe("# Memory\n- base\n- the retry's first attempt\n- another step of the wave\n");
    expect(readFileSync(join(work, ".git/info/attributes"), "utf8").split("\n").filter(l => l === ".claude/agent-memory/** merge=union")).toHaveLength(1);
    expect(spawnSync("bash", ["-c", script], { cwd: work, encoding: "utf8", env: { ...GIT_ENV, BRANCH: "anvil/fix-s1", START: start } }).status).toBe(0);
    expect(readFileSync(join(work, ".git/info/attributes"), "utf8").split("\n").filter(l => l === ".claude/agent-memory/** merge=union")).toHaveLength(1);
  });

  it("unions the memory directory read at the pinned commit when it brings an earlier attempt's branch up to the wave's start", () => {
    const script = steps.find(s => s.name === "Bring an earlier attempt's branch up to the wave's start")?.run ?? "";
    expect(steps.find(s => s.name === "Bring an earlier attempt's branch up to the wave's start")?.env?.JIG_SHA).toBe("${{ inputs.jig_sha }}");
    const dir = join(tmpRoot, `memunion${++n}`);
    const origin = join(dir, "origin.git");
    const work = join(dir, "work");
    const memory = "notes/tooling.md";
    const code = "app/page.ts";
    const config = (memoryDir: string) => ({ "jig.config.json": JSON.stringify({ memory: { dir: memoryDir } }) });
    mkdirSync(dir, { recursive: true });
    cpSync(join(JIG, "bin"), join(dir, "temp/pin/jig/bin"), { recursive: true });
    sh(dir, ["init", "-q", "--bare", origin]);
    sh(dir, ["init", "-q", "-b", "dev", work]);
    write(work, { ...config("notes"), [memory]: "# Tooling\n- base\n", [code]: "base\n" });
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "base"]);
    const pin = sh(work, ["rev-parse", "HEAD"]);
    sh(work, ["remote", "add", "origin", origin]);
    sh(work, ["checkout", "-q", "-b", "anvil/fix-s1"]);
    write(work, { ...config("app"), [memory]: "# Tooling\n- base\n- the retry's first attempt\n" });
    sh(work, ["commit", "-q", "-am", "attempt 1"]);
    sh(work, ["push", "-q", "origin", "anvil/fix-s1"]);
    sh(work, ["checkout", "-q", "dev"]);
    write(work, { ...config("app"), [memory]: "# Tooling\n- base\n- another step of the wave\n" });
    sh(work, ["commit", "-q", "-am", "integrated"]);
    const start = sh(work, ["rev-parse", "HEAD"]);
    sh(work, ["fetch", "-q", "origin", "+refs/heads/anvil/fix-s1:refs/remotes/origin/anvil/fix-s1"]);
    const env = { ...GIT_ENV, BRANCH: "anvil/fix-s1", START: start, JIG_SHA: pin, RUNNER_TEMP: join(dir, "temp") };
    const attributes = () => readFileSync(join(work, ".git/info/attributes"), "utf8").split("\n");
    const res = spawnSync("bash", ["-c", script], { cwd: work, encoding: "utf8", env });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain("Union: notes/** merge=union");
    expect(readFileSync(join(work, memory), "utf8")).toBe("# Tooling\n- base\n- the retry's first attempt\n- another step of the wave\n");
    expect(attributes()).not.toContain("app/** merge=union");
    expect(spawnSync("bash", ["-c", script], { cwd: work, encoding: "utf8", env }).status).toBe(0);
    expect(attributes().filter(l => l === "notes/** merge=union")).toHaveLength(1);

    sh(work, ["checkout", "-q", "dev"]);
    write(work, { [code]: "the wave's edit\n" });
    sh(work, ["commit", "-q", "-am", "the wave edits code"]);
    const conflicted = sh(work, ["rev-parse", "HEAD"]);
    sh(work, ["checkout", "-q", "anvil/fix-s1"]);
    write(work, { [code]: "the retry's edit\n", ".gitattributes": "app/** merge=union\n" });
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "the retry edits code and asks for a union on it"]);
    sh(work, ["push", "-q", "-f", "origin", "anvil/fix-s1"]);
    sh(work, ["fetch", "-q", "origin", "+refs/heads/anvil/fix-s1:refs/remotes/origin/anvil/fix-s1"]);
    const stopped = spawnSync("bash", ["-c", script], { cwd: work, encoding: "utf8", env: { ...env, START: conflicted } });
    expect(stopped.status).not.toBe(0);
    expect(stopped.stdout).toContain("conflicts with the wave's start");

    const missing = spawnSync("bash", ["-c", script], { cwd: work, encoding: "utf8", env: { ...env, START: start, JIG_SHA: "0".repeat(40) } });
    expect(missing.status, missing.stdout + missing.stderr).toBe(0);
    expect(missing.stdout).toContain("Union: no memory directory (memory-union.mjs exit 2");
  });

  it("uploads the run's records under a per-step name, whatever the outcome", () => {
    const upload = steps.find(s => s.name === "Upload the step's records");
    expect(upload?.if).toBe("always()");
    expect(upload?.with).toEqual(expect.objectContaining({ name: "anvil-step-${{ inputs.step }}", path: ".anvil-runs/**", "include-hidden-files": true }));
  });
});
