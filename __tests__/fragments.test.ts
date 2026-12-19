import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedChapters, foldFragments, fragmentDir, fragmentProblem, main, stampHeading } from "@/jig/bin/fragments.mjs";
import { checkedEscalations } from "@/jig/bin/integrate.mjs";
import { lintPlan } from "@/jig/bin/plan-lint.mjs";
import { spawnSync } from "node:child_process";
import { HOST, JIG } from "./paths";

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-fragments-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const PLAN = `# Plan

## Definition of Done

- [ ] value: \`echo ok\` ⇒ \`ok\` — ok · step 1

## Phased steps

### Step 1 — One

\`\`\`
### Step 2 — a fenced lookalike
\`\`\`

### Step 2 — Two

## Open risks / assumptions

- none

## Residuals
- **(→ Step 2)** existing

## Autonomous Decisions (taken during unattended implementation)

### Decision (Step 1) — existing
- **Chosen**: A
`;

const run = (argv: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { out: (s: string) => out.push(s), err: (s: string) => err.push(s), today: () => "2026-10-09" });
  return { code, out: out.join("\n"), err: err.join("\n") };
};

let n = 0;
function root(files: Record<string, string>): string {
  const dir = join(tmpRoot, `r${++n}`);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}

describe("fragments.mjs", () => {
  it("names the fragment directory from the plan's slug", () => {
    expect(fragmentDir("docs/plans/agentic-graph-engineering.md", 8)).toBe(".jig/fragments/agentic-graph-engineering/s8");
  });

  it("appends each fragment at the end of its chapter, in step order across folds", () => {
    let text = foldFragments(PLAN, { step: 1, fragments: { residuals: "- **(→ Step 2)** from one\n", decisions: "### Decision (Step 1) — new\n- **Chosen**: B\n" }, date: "2026-10-09" }).text;
    text = foldFragments(text, { step: 2, fragments: { residuals: "\n- **(→ follow-up, no step)** from two\n\n" }, date: "2026-10-10" }).text;
    const residuals = text.slice(text.indexOf("## Residuals"), text.indexOf("## Autonomous Decisions"));
    expect(residuals).toBe("## Residuals\n- **(→ Step 2)** existing\n\n- **(→ Step 2)** from one\n\n- **(→ follow-up, no step)** from two\n\n");
    expect(text.endsWith("### Decision (Step 1) — existing\n- **Chosen**: A\n\n### Decision (Step 1) — new\n- **Chosen**: B\n")).toBe(true);
    expect(text).toContain("### Step 1 — One ✅ DONE (2026-10-09)");
    expect(text).toContain("### Step 2 — Two ✅ DONE (2026-10-10)");
    expect(text).toContain("### Step 2 — a fenced lookalike\n");
    expect(lintPlan(text, { root: HOST }).findings.filter(f => f.rule === "chapters")).toEqual([]);
  });

  it("creates a missing Escalations chapter before Residuals, so Residuals and Decisions stay last", () => {
    const { text, folded } = foldFragments(PLAN, { step: 1, fragments: { escalations: "- Step 1 needs a human: which bucket?\n" }, date: "2026-10-09" });
    expect(folded).toEqual(["escalations"]);
    expect(text).toContain("- none\n\n## Escalations\n\n- Step 1 needs a human: which bucket?\n\n## Residuals\n");
    expect(lintPlan(text, { root: HOST }).findings.filter(f => f.rule === "chapters")).toEqual([]);
  });

  it("creates missing Residuals and Decisions chapters at the end, in order", () => {
    const bare = "# Plan\n\n## Phased steps\n\n### Step 1 — One\n";
    const { text } = foldFragments(bare, { step: 1, fragments: { decisions: "### Decision (Step 1) — d\n", residuals: "- **(→ Step 2)** r\n" }, date: "2026-10-09" });
    expect(text).toBe(
      "# Plan\n\n## Phased steps\n\n### Step 1 — One ✅ DONE (2026-10-09)\n\n## Residuals\n\n- **(→ Step 2)** r\n\n## Autonomous Decisions (taken during unattended implementation)\n\n### Decision (Step 1) — d\n",
    );
  });

  it("leaves a stamped heading alone, and refuses a missing heading or a bad date", () => {
    const once = stampHeading(PLAN, 1, "2026-10-09").text;
    expect(stampHeading(once, 1, "2026-10-10")).toEqual({ text: once, stamped: false });
    expect(() => stampHeading(PLAN, 3, "2026-10-09")).toThrow('no "### Step 3" heading');
    expect(() => stampHeading(PLAN, 1, "10/09/2026")).toThrow("YYYY-MM-DD");
    expect(stampHeading("### Step 10 — Ten\n### Step 1 — One\n", 1, "2026-10-09").text).toBe("### Step 10 — Ten\n### Step 1 — One ✅ DONE (2026-10-09)\n");
  });

  it("refuses a fragment that would add a chapter or a step, or leave a fence open, and folds nothing", () => {
    expect(fragmentProblem("- **(→ Step 2)** fine\n```\n## inside a fence\n```\n")).toBeNull();
    expect(fragmentProblem("```\n### Step 3 — fenced, but the loop's step count is fence-blind\n```\n")).toBe(
      'it carries a step heading ("### Step 3 — fenced, but the loop\'s step count is fence-blind")',
    );
    expect(fragmentProblem("## Definition of Done\n- [ ] x · step 1\n")).toBe('it carries a chapter heading ("## Definition of Done")');
    expect(fragmentProblem("### Step 3 — sneaked in\n")).toBe('it carries a step heading ("### Step 3 — sneaked in")');
    expect(fragmentProblem("```\nunclosed\n")).toBe("it leaves a code fence open");
    expect(() => foldFragments(PLAN, { step: 1, fragments: { residuals: "- ok\n", decisions: "## Escalations\n" }, date: "2026-10-09" })).toThrow(
      'decisions.md cannot be folded: it carries a chapter heading ("## Escalations")',
    );
    const dir = root({ "docs/plans/p.md": PLAN, ".jig/fragments/p/s1/residuals.md": "```\nopen\n" });
    expect(run(["fold", "--plan", "docs/plans/p.md", "--step", "1", "--root", dir])).toMatchObject({ code: 2, err: "fragments: residuals.md cannot be folded: it leaves a code fence open" });
    expect(readFileSync(join(dir, "docs/plans/p.md"), "utf8")).toBe(PLAN);
    expect(existsSync(join(dir, ".jig/fragments/p/s1/residuals.md"))).toBe(true);
  });

  it("skips empty fragments and, with stamp off, leaves the plan untouched", () => {
    expect(foldFragments(PLAN, { step: 1, fragments: { residuals: "\n\n" }, date: "2026-10-09", stamp: false })).toEqual({ text: PLAN, folded: [], stamped: false });
  });

  it("guard reports the DoD chapter always and the shared chapters with --shared", () => {
    const dod = PLAN.replace("— ok · step 1", "— edited · step 1");
    const residual = PLAN.replace("existing\n\n## Autonomous", "edited\n\n## Autonomous");
    expect(changedChapters(PLAN, dod)).toEqual(["## Definition of Done"]);
    expect(changedChapters(PLAN, residual)).toEqual([]);
    expect(changedChapters(PLAN, residual, { shared: true })).toEqual(["## Residuals"]);
    const escalated = foldFragments(PLAN, { step: 1, fragments: { escalations: "- a question\n" }, date: "2026-10-09", stamp: false }).text;
    expect(changedChapters(escalated, escalated.replace("- a question", "- a rewritten question"))).toEqual([]);
    expect(changedChapters(escalated, escalated.replace("- a question", "- a rewritten question"), { shared: true })).toEqual(["## Escalations"]);
    const stamped = PLAN.replace("### Step 1 — One", "### Step 1 — One ✅ DONE (2026-10-09)");
    expect(changedChapters(PLAN, stamped)).toEqual([]);
    expect(changedChapters(PLAN, stamped, { shared: true })).toEqual(["### Step headings (✅ DONE)"]);
    expect(changedChapters(stamped, stamped.replace("### Step 1 — One", "### Step 1 — First"), { shared: true })).toEqual([]);
  });

  it("fold CLI folds, stamps, deletes the step's fragments and empty directories, and keeps a foreign file", () => {
    const dir = root({
      "docs/plans/p.md": PLAN,
      ".jig/fragments/p/s1/residuals.md": "- **(→ Step 2)** cli\n",
      ".jig/fragments/p/s2/residuals.md": "- **(→ Step 3)** another step's\n",
    });
    expect(run(["fold", "--plan", "docs/plans/p.md", "--step", "1", "--root", dir])).toEqual({ code: 0, out: "FOLDED step 1: folded residuals; stamped", err: "" });
    const text = readFileSync(join(dir, "docs/plans/p.md"), "utf8");
    expect(text).toContain("- **(→ Step 2)** cli");
    expect(text).toContain("### Step 1 — One ✅ DONE (2026-10-09)");
    expect(existsSync(join(dir, ".jig/fragments/p/s1"))).toBe(false);
    expect(existsSync(join(dir, ".jig/fragments/p/s2/residuals.md"))).toBe(true);

    const keep = root({ "docs/plans/p.md": PLAN, ".jig/fragments/p/s1/notes.txt": "mine\n" });
    expect(run(["fold", "--plan", "docs/plans/p.md", "--step", "1", "--no-stamp", "--root", keep]).out).toBe("FOLDED step 1: no fragments; heading unchanged");
    expect(readFileSync(join(keep, "docs/plans/p.md"), "utf8")).toBe(PLAN);
    expect(existsSync(join(keep, ".jig/fragments/p/s1/notes.txt"))).toBe(true);
  });

  it("fold runs an escalations fragment through integrate's check: answered questions are dropped, text it cannot ask is refused", () => {
    const entry = (q: string, status = "open") => `- **(Step 1)** ${q} · options: A — yes; B — no · default: A · consequence: c · status: ${status}`;
    const plan = PLAN.replace("## Residuals", `## Escalations\n${entry("Asked before?", "decided A by m (2026-10-12)")}\n\n## Residuals`);
    const cliFold = (dir: string) => spawnSync(process.execPath, [join(JIG, "bin/fragments.mjs"), "fold", "--plan", "docs/plans/p.md", "--step", "1", "--date", "2026-10-13", "--root", dir], { encoding: "utf8" });
    const dir = root({ "docs/plans/p.md": plan, ".jig/fragments/p/s1/escalations.md": `${entry("Asked before?")}\n${entry("New?")}\n` });
    const folded = cliFold(dir);
    expect(folded.stdout.trim()).toBe("FOLDED step 1: folded escalations; stamped");
    const text = readFileSync(join(dir, "docs/plans/p.md"), "utf8");
    expect(text.match(/Asked before\?/g)).toHaveLength(1);
    expect(text).toContain(entry("New?").replace(" · status: ", " · kind: question · status: "));

    const bad = root({ "docs/plans/p.md": plan, ".jig/fragments/p/s1/escalations.md": "Should we?\n" });
    const refused = cliFold(bad);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain("fragments: escalations.md cannot be folded: escalations.md line 1 is not part of a `- **(Step 1)** …` entry");
    expect(readFileSync(join(bad, "docs/plans/p.md"), "utf8")).toBe(plan);
    expect(existsSync(join(bad, ".jig/fragments/p/s1/escalations.md"))).toBe(true);

    const code = main(["fold", "--plan", "docs/plans/p.md", "--step", "1", "--root", root({ "docs/plans/p.md": plan, ".jig/fragments/p/s1/escalations.md": "Should we?\n" })], { out: () => {}, err: () => {}, escalations: checkedEscalations });
    expect(code).toBe(2);
  });

  it("guard CLI exits 1 naming the changed chapters, 0 otherwise, 2 on usage or read errors", () => {
    const dir = root({ "docs/plans/p.md": PLAN.replace("— ok · step 1", "— edited · step 1"), "before.md": PLAN });
    expect(run(["guard", "--plan", "docs/plans/p.md", "--before", "before.md", "--shared", "--root", dir])).toMatchObject({ code: 1, out: "CHAPTERS_CHANGED: ## Definition of Done" });
    expect(run(["guard", "--plan", "before.md", "--before", "before.md", "--root", dir])).toMatchObject({ code: 0, out: "CHAPTERS_OK" });
    expect(run(["guard", "--plan", "docs/plans/p.md", "--root", dir]).code).toBe(2);
    expect(run(["fold", "--plan", "docs/plans/p.md", "--step", "0", "--root", dir]).code).toBe(2);
    expect(run(["fold", "--plan", "docs/plans/missing.md", "--step", "1", "--root", dir]).code).toBe(2);
    expect(run(["merge", "--plan", "docs/plans/p.md"]).code).toBe(2);
  });
});
