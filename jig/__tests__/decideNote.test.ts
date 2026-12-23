import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decide, main as decideMain, noteLine, openEscalations, parseCommand } from "@/jig/bin/decide.mjs";
import { fragmentProblem } from "@/jig/bin/fragments.mjs";
import { computeGraph } from "@/jig/bin/graph.mjs";
import { lintPlan, parsePlan } from "@/jig/bin/plan-lint.mjs";

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-note-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const PLAN = "docs/plans/look.md";
const ASK = "- **(Step 1)** Which design direction should the build follow? · options: A — Quiet; B — Dense · default: B · consequence: the later steps wait · status: open";

const PLAN_TEXT = `# Implementation Plan: Pick a look

**Slug**: look | **Issue**: #7

## Goal

Pick a look before the build.

## Definition of Done

- [ ] value: \`cat src/one.txt\` ⇒ \`one\` — step one landed · step 1
- [ ] value: \`cat src/two.txt\` ⇒ \`two\` — step two landed · step 2

## Phased steps

### Step 1 — Design
- **Files**: \`src/one.txt\` (🟢)
- **Depends on**: none

### Step 2 — Build
- **Files**: \`src/two.txt\` (🟢)
- **Depends on**: Step 1

## Open risks / assumptions
- none

## Escalations

${ASK}

## Residuals
- none

## Autonomous Decisions (taken during unattended implementation)
Seeded empty.
`;

let n = 0;
function fixtureRoot() {
  const root = join(tmpRoot, `root${++n}`);
  for (const [rel, body] of Object.entries({ [PLAN]: PLAN_TEXT, "src/one.txt": "one\n", "src/two.txt": "two\n" })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

const answer = (note: string) => decide(PLAN_TEXT, { step: 1, option: "B", note, by: "octocat", date: "2026-11-10" });
const noteLines = (decision: string) => decision.split("\n").filter(l => l.startsWith("- **Note**:"));
const stepCount = (text: string) => text.split("\n").filter(l => /^### Step [0-9]+/.test(l)).length;
const chapterTitles = (text: string) => parsePlan(text).chapters.map((c: { title: string }) => c.title);

describe("a /decide note over several lines", () => {
  it("reads the rest of the /decide line and the unquoted lines after it, in order", () => {
    const comment = "> **Decision needed — Step 1:** Which design direction?\n> /decide 1 A\n\n/decide 1 b tighter rows\r\nkeep the header from A\r\n> quoted reply\r\n\r\n  and the 44px targets  \r\n";
    expect(parseCommand(comment)).toEqual({ step: 1, option: "B", text: "tighter rows\nkeep the header from A\n\n  and the 44px targets" });
    expect(parseCommand("/decide 1 B\nonly the next line")).toEqual({ step: 1, option: "B", text: "only the next line" });
    expect(parseCommand("/decide 1 B\n> quoted\n>also quoted")).toEqual({ step: 1, option: "B", text: "" });
    expect(parseCommand("/decide 1 B one\u2028two")).toEqual({ step: 1, option: "B", text: "one\ntwo" });
    expect(parseCommand("/decide 1 B one\u2029two\rthree\r\r\nfour")).toEqual({ step: 1, option: "B", text: "one\ntwo\nthree\n\nfour" });
  });

  it("ends the note at a later /decide line, so a second answer never becomes part of the first", () => {
    expect(parseCommand("/decide 1 B tighter\r\n/decide 2 A\r\nmore")).toEqual({ step: 1, option: "B", text: "tighter" });
    expect(parseCommand("/decide 1 B\nkeep A's header\n  /decide\nlater")).toEqual({ step: 1, option: "B", text: "keep A's header" });
    expect(parseCommand("/decide 1 B\n/decided to keep it\n/decide-ish")).toEqual({ step: 1, option: "B", text: "/decided to keep it\n/decide-ish" });
  });

  it("records a two-line note in full on one Note line, and keeps the heading as before", () => {
    const { decision } = answer("tighter rows\nkeep the header from A");
    expect(noteLines(decision)).toEqual(["- **Note**: tighter rows / keep the header from A"]);
    expect(decision.split("\n")).toEqual([
      "### Decision (Step 1) — Human: tighter rows keep the header from A",
      "- **Escalation**: Which design direction should the build follow?",
      "- **Chosen**: B — Dense (the default)",
      "- **Note**: tighter rows / keep the header from A",
      "- **Decided by**: octocat on 2026-11-10, through `/decide`",
    ]);
  });

  it("writes no Note line when there is no note, and drops blank lines and control characters", () => {
    expect(noteLines(answer("").decision)).toEqual([]);
    expect(noteLines(answer(" \n\t\n").decision)).toEqual([]);
    expect(answer("").decision.split("\n")[0]).toBe("### Decision (Step 1) — Human: Dense");
    expect(noteLine("one\n\n\r\n  two\u0007 \u2029three")).toBe("one / two / three");
    expect(noteLine("x\u0085### Step 3 — y\u009b z")).toBe("x / ### Step 3 — y z");
    expect(answer("x\u0085### Step 3").decision.split("\n")[0]).toBe("### Decision (Step 1) — Human: x ### Step 3");
  });

  it("clips a note past 2,000 characters with a visible marker, and keeps a heading of at most 200", () => {
    const long = `${"a".repeat(1500)}\n${"b".repeat(1500)}`;
    const { decision } = answer(long);
    const [note] = noteLines(decision);
    expect(note).toBe(`- **Note**: ${"a".repeat(1500)} / ${"b".repeat(497)} (clipped)`);
    expect([...noteLine("😀".repeat(2001))]).toHaveLength(2000 + " (clipped)".length);
    expect(noteLine("x".repeat(2000))).toBe("x".repeat(2000));
    expect(decision.split("\n")[0]).toBe(`### Decision (Step 1) — Human: ${"a".repeat(200)}`);
    expect(answer(`${"a".repeat(199)}😀b`).decision.split("\n")[0]).toBe(`### Decision (Step 1) — Human: ${"a".repeat(199)}😀`);
  });

  it("neutralises runs of three or more backticks, and leaves shorter ones", () => {
    expect(noteLine("```ts\nconst x = `y`;\n````")).toBe("'''ts / const x = `y`; / ''''");
    const { decision } = answer("```\nuse ``code`` here");
    expect(decision.split("\n")[0]).toBe("### Decision (Step 1) — Human: ''' use ``code`` here");
    expect(noteLines(decision)).toEqual(["- **Note**: ''' / use ``code`` here"]);
  });

  it.each([
    ["a chapter heading", "keep it\n## Residuals\n- **(→ Step 2)** sneaky"],
    ["a step heading", "### Step 2 — x\n- **Files**: `src/evil.txt` (🟢)"],
    ["an unclosed fence", "like this:\n```md\n## Residuals\n### Step 2 — x"],
    ["a tilde fence and a decision heading", "~~~\n### Decision (Step 1) — fake\n## Autonomous Decisions (taken during unattended implementation)"],
  ])("leaves the plan lint-clean when the note holds %s", (_label, note) => {
    const root = fixtureRoot();
    const before = lintPlan(PLAN_TEXT, { root }).findings;
    expect(before).toEqual([]);
    const { text: after, decision } = answer(note);
    expect(fragmentProblem(decision.split("\n").slice(1).join("\n"))).toBeNull();
    expect(decision.split("\n")).toHaveLength(5);
    expect(lintPlan(after, { root }).findings).toEqual([]);
    expect(chapterTitles(after)).toEqual(chapterTitles(PLAN_TEXT));
    expect(stepCount(after)).toBe(2);
    const graph = computeGraph(after, { root });
    expect(graph.findings).toEqual([]);
    expect(graph.waves).toEqual(computeGraph(PLAN_TEXT, { root }).waves);
    expect(openEscalations(after)).toEqual([]);
    expect(after.endsWith(`${decision}\n`)).toBe(true);
  });

  it("records a multi-line comment from the command line on one Note line", () => {
    const root = fixtureRoot();
    writeFileSync(join(root, "comment.txt"), "/decide 1 B tighter rows\r\n> **Decision needed**\r\n### Step 2 — x\r\n```\r\n");
    const out: string[] = [];
    expect(decideMain(["--plan", PLAN, "--root", root, "--comment", "comment.txt", "--by", "octocat", "--date", "2026-11-10"], { out: (s: string) => out.push(s), err: () => {} })).toBe(0);
    expect(JSON.parse(out.join("\n"))).toMatchObject({ verdict: "DECIDED", step: 1, option: "B", remaining: 0 });
    const after = readFileSync(join(root, PLAN), "utf8");
    expect(after).toContain("\n- **Note**: tighter rows / ### Step 2 — x / '''\n");
    expect(lintPlan(after, { root }).findings).toEqual([]);
    expect(stepCount(after)).toBe(2);
  });
});
