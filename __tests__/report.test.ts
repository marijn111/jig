import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decide, main as decideMain, openEscalations, parseCommand, parseEscalations, resumeWave } from "@/jig/bin/decide.mjs";
import { BODY_LIMIT, CLIPPED, MAX_OPTIONS, METRICS_JSON_LIMIT, buildReport, main as reportMain, metricsDetails, readGrade, reportMetrics, staticDod, stoppedEntry } from "@/jig/bin/report.mjs";
import { escalationFragment } from "@/jig/bin/integrate.mjs";
import { lintPlan } from "@/jig/bin/plan-lint.mjs";
import { JIG, loadWorkflow } from "./paths";

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-report-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const PLAN = "docs/plans/fix.md";
const RUN_URL = "https://github.com/o/r/actions/runs/9";
const LIVE_URL = "https://github.com/o/r/actions/runs/10";

const OPEN_CACHE = "- **(Step 2)** Which cache should the widget read? · options: A — the old cache; B — the new cache; C — none; D — both; E — ask later · default: E · consequence: Step 2 stays undone · status: open";
const OPEN_WAVE = "- **(Step 0)** Merging origin/dev into anvil/fix stopped: conflicts in package.json. · options: A — merge it by hand, then re-dispatch wave 2; B — go on without it; a worker that merged it may be refused · default: A · consequence: the workers merged origin/dev and anvil/fix did not · status: open";
const DECIDED = "- **(Step 1)** Keep the shim? · options: A — keep it; B — drop it · default: A · consequence: none · status: decided B by octocat (2026-10-11)";

const fixturePlan = (escalations: string[]) => `# Implementation Plan: Fix the widget

**Slug**: fix | **Issue**: #42

## Goal

Make the widget **honest** and [fast](https://example.com/fast). Nothing else changes.

## Definition of Done

- [ ] value: \`cat src/one.txt\` ⇒ \`one\` — step one landed · step 1
- [ ] spec: \`npx vitest run src/one.test.ts\` @ \`src/one.test.ts\` — one is pinned · step 1
- [ ] regression: \`test -f src/shared.txt\` — the shared file stays · step 2
- [ ] presence: \`test -f README.md\` — a readme exists · step 2
- [ ] value: \`cat src/two.txt\` ⇒ \`two\` — step two landed · step 2
- [ ] live: @ \`e2e/fix.spec.ts\` — the widget renders · step 2
- [ ] human: A1 — the owner checks it on a phone

## Phased steps

### Step 1 — One ✅ DONE (2026-10-10)
- **Files**: \`src/one.txt\` (🟢)
- **Depends on**: none

### Step 2 — Two
- **Files**: \`src/two.txt\` (🟢)
- **Depends on**: Step 1

## Attended follow-up (human)

### A1 — Check the widget on a phone
- **What**: open it.

## Open risks / assumptions
- none

## Escalations

${escalations.join("\n")}

## Residuals
- none

## Autonomous Decisions (taken during unattended implementation)

### Decision (Step 1) — Kept the old cache
- **Plan impact**: notable

### Decision (Step 2) — Renamed a helper
- **Plan impact**: minor
`;

let n = 0;
function fixtureRoot(escalations: string[]) {
  const root = join(tmpRoot, `root${++n}`);
  for (const [rel, body] of Object.entries({ [PLAN]: fixturePlan(escalations), "e2e/fix.spec.ts": "test('renders', () => {});\n" })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

const lineOf = (text: string, needle: string) => text.split("\n").findIndex(l => l.includes(needle)) + 1;
const aboveFold = (body: string) => body.slice(0, body.indexOf("\n---\n"));

function gradeFor(text: string) {
  return {
    verdict: "DOD_GREEN",
    lines: [
      { line: lineOf(text, "cat src/one.txt"), status: "GREEN", got: "one" },
      { line: lineOf(text, "npx vitest run src/one.test.ts"), status: "GREEN", got: "`x` | @here **bold**" },
      { line: lineOf(text, "test -f src/shared.txt"), status: "GREEN", got: "" },
      { line: "7", status: "RED" },
      { line: lineOf(text, "cat src/two.txt"), status: "NOPE" },
    ],
  };
}

type Report = { kind: string; body: string; dod: { verdict: string; green: boolean }; open: number; question: { step: number; options: { letter: string }[]; kind: string | null } | null; written: boolean; text: string; title: string; issue: number | null };
const build = (text: string, opts: Record<string, unknown>) => buildReport(text, { plan: PLAN, base: "dev", workers: "actions", maxParallel: "2", runUrl: RUN_URL, ...opts }) as unknown as Report;

describe("report.mjs — the pull-request body", () => {
  const root = fixtureRoot([DECIDED]);
  const text = readFileSync(join(root, PLAN), "utf8");
  const records = join(root, "records");
  mkdirSync(join(records, "anvil-step-2/fix/dod"), { recursive: true });
  writeFileSync(join(records, "anvil-step-2/fix/dod/step-2.json"), JSON.stringify({ termination: { decision: "done", reviews: [
    { agent: "code-review", verdict: "PASS", blockers: 0 },
    { agent: "design-review", verdict: "CHANGES_REQUESTED", blockers: 2 },
    { agent: "Evil | agent", verdict: "PASS" },
  ] } }));
  const report = build(text, { root, records, grade: gradeFor(text), gradeResult: "success", evidenceUrl: RUN_URL, live: "dispatched for this pull request", liveUrl: LIVE_URL, review: { verdict: "NOGO", blockers: ["src/a.ts:1 — leaks `x`"] } });
  const lines = report.body.split("\n");

  it("opens with the four template lines, then the fold, then the DoD table", () => {
    expect(report.kind).toBe("pr");
    expect(lines[0]).toBe("What changes: Make the widget honest and fast.");
    expect(lines[1]).toBe('Why now: the plan "Fix the widget" (#42) finished its last wave.');
    expect(lines[2]).toMatch(/^Risk and undo: .*Nothing reaches dev until this merges/);
    expect(lines[3]).toBe("You decide: whether the 1 autonomous decision marked notable below stand; otherwise merge once its checks, the live gate among them, are green.");
    expect(lines.slice(4, 8)).toEqual(["", "---", "", "### Definition of Done — DOD_GREEN"]);
    expect(report.title).toBe("Changed: Fix the widget");
    expect(report.issue).toBe(42);
    expect(report.dod).toEqual({ verdict: "DOD_GREEN", green: true });
  });

  it("lists every DoD line with its status and evidence link, and renders what the grade said only as code", () => {
    const rows = lines.filter(l => /^\| D\d+ \|/.test(l));
    expect(rows.map(r => r.split(" | ")[0])).toEqual(["| D1", "| D2", "| D3", "| D4", "| D5", "| D6", "| D7"]);
    const status = (id: string) => rows.find(r => r.startsWith(`| ${id} |`))!.split(" | ")[3];
    const evidence = (id: string) => rows.find(r => r.startsWith(`| ${id} |`))!.split(" | ").at(-1)!.replace(/ \|$/, "");
    expect(["D1", "D2", "D3", "D4", "D5", "D6", "D7"].map(status)).toEqual(["✅ GREEN", "✅ GREEN", "✅ GREEN", "ℹ️ INFO", "⏳ PENDING", "⏳ PENDING", "👤 ATTENDED"]);
    for (const id of ["D1", "D2", "D3"]) expect(evidence(id)).toBe(`[grade](${RUN_URL})`);
    expect(evidence("D6")).toBe(`[live-gate](${LIVE_URL})`);
    expect(evidence("D5")).toBe("—");
    expect(rows.find(r => r.startsWith("| D2 |"))).toContain("`` `x` \\| @here **bold** ``");
    expect(rows.find(r => r.startsWith("| D5 |"))).toContain("its step is not done yet");
    expect(rows.find(r => r.startsWith("| D7 |"))).toContain("`A1`");
  });

  it("carries the verdicts, the steps with their reviews, the decisions, the attended checklist and the answered escalations", () => {
    const body = report.body;
    expect(body).toContain(`- **Static DoD** (value, spec and regression lines on the integrated tree): ✅ DOD_GREEN [grade](${RUN_URL})`);
    expect(body).toContain(`- **Live gate**: dispatched for this pull request [live-gate](${LIVE_URL})`);
    expect(body).toContain("- **Final review**: ❌ NOGO\n  - `` src/a.ts:1 — leaks `x` ``");
    expect(body).toContain("| 1 | `One` | ✅ DONE (2026-10-10) | — |");
    expect(body).toContain("| 2 | `Two` | ⏳ open | code-review PASS, design-review CHANGES_REQUESTED (2 blockers) |");
    expect(body).not.toContain("Evil");
    expect(body).toContain("- Step 1 — Kept the old cache · plan impact: **notable**");
    expect(body).toContain("- Step 2 — Renamed a helper · plan impact: **minor**");
    expect(body).toContain("- [ ] A1 — Check the widget on a phone");
    expect(body).toContain("- Step 1: Keep the shim? — decided B by octocat (2026-10-11)");
    expect(body).toContain("Refs #42");
    expect(body).not.toContain("<!-- jig:blocked");
  });

  it("counts a grade only when its job succeeded, and says what is left to decide when the DoD is not green", () => {
    expect(readGrade({ verdict: "DOD_GREEN", lines: [] }, "failure")).toMatchObject({ verdict: "NOT_GRADED", ran: false });
    expect(readGrade({ verdict: "DOD_GREEN", lines: [] }, null)).toMatchObject({ verdict: "NOT_GRADED", ran: false });
    expect(readGrade({ verdict: "DOD_GREEN", lines: [] }, "cancelled")).toMatchObject({ verdict: "NOT_GRADED", ran: false });
    expect(readGrade({ verdict: "DOD_RED", lines: [] }, "failure")).toMatchObject({ verdict: "DOD_RED", ran: false });
    expect(readGrade({ verdict: "PASS", lines: [] }, "success")).toMatchObject({ verdict: "NOT_GRADED", ran: true });
    expect(readGrade(null, null)).toMatchObject({ verdict: "NOT_GRADED", ran: false });
    const redRow = build(text, { root, grade: { verdict: "DOD_RED", lines: [{ line: lineOf(text, "cat src/one.txt"), status: "RED", got: "nope" }] }, gradeResult: "failure" });
    expect(redRow.body).toMatch(/\| D1 \| 1 \| value \| ❌ RED \|/);
    expect(redRow.dod).toEqual({ verdict: "DOD_RED", green: false });
    const failed = build(text, { root, grade: gradeFor(text), gradeResult: "failure" });
    expect(failed.body).not.toContain("✅ GREEN");
    expect(failed.body).toMatch(/\| D1 \| 1 \| value \| ⏳ PENDING \|/);
    const red = build(text, { root, grade: { verdict: "DOD_GREEN", lines: [] }, gradeResult: "failure" });
    expect(red.dod).toEqual({ verdict: "NOT_GRADED", green: false });
    expect(red.body.split("\n")[3]).toBe("You decide: nothing to merge yet: the Definition of Done is NOT_GRADED (grade job: failure); the table below shows which lines.");
    expect(red.body).toContain("- **Final review**: not run in this mode");
  });

  it("is green only when every line the grade is due to cover is GREEN in it, whatever its verdict says", () => {
    const green = gradeFor(text);
    expect(build(text, { root, grade: green, gradeResult: "success" }).dod).toEqual({ verdict: "DOD_GREEN", green: true });
    const empty = build(text, { root, grade: { verdict: "DOD_GREEN", lines: [] }, gradeResult: "success" });
    expect(empty.dod).toEqual({ verdict: "DOD_UNPROVEN", green: false });
    expect(empty.body).toContain("### Definition of Done — DOD_UNPROVEN");
    const missing = { verdict: "DOD_GREEN", lines: green.lines.filter(l => l.line !== lineOf(text, "test -f src/shared.txt")) };
    expect(build(text, { root, grade: missing, gradeResult: "success" }).dod.green).toBe(false);
    const red = { verdict: "DOD_GREEN", lines: [...green.lines, { line: lineOf(text, "cat src/two.txt"), status: "RED", got: "nope" }] };
    expect(build(text, { root, grade: red, gradeResult: "success" }).dod).toEqual({ verdict: "DOD_UNPROVEN", green: false });
    const rows = [{ due: true, status: "GREEN" }, { due: false, status: "INVALID" }];
    expect(staticDod({ verdict: "DOD_GREEN", ran: true }, rows).green).toBe(false);
    expect(staticDod({ verdict: "DOD_GREEN", ran: true }, [{ due: true, status: "GREEN" }]).green).toBe(true);
    expect(staticDod({ verdict: "DOD_GREEN", ran: true }, null).green).toBe(false);
  });

  it("renders plan prose inert: no HTML, links, images or mentions", () => {
    const hostile = fixtureRoot([DECIDED, "- **(Step 2)** Ping @team about <img src=x> and [this](https://evil.example)? · options: A — ![x](https://evil.example/i.png) yes; B — no · default: A · consequence: <!-- hidden --> · status: open"]);
    const planText = readFileSync(join(hostile, PLAN), "utf8").replace("# Implementation Plan: Fix the widget", "# Implementation Plan: Fix @everyone <b>now</b>");
    const blocked = build(planText, { root: hostile });
    const top = aboveFold(blocked.body);
    expect(top).toContain("Ping @\u200bteam about &lt;img src=x&gt; and \\[this\\](https://evil.example)?");
    expect(top).toContain("- **A** — !\\[x\\](https://evil.example/i.png) yes _(default)_");
    expect(top).toContain("**Until you answer:** &lt;!-- hidden --&gt;.");
    expect(top).not.toMatch(/<img|<!-- hidden|(?<!\\)\]\(https/);
    const entity = build(planText.replace("Ping @team about", "Ping &#64;octocat &commat;team about"), { root: hostile });
    expect(aboveFold(entity.body)).toContain("Ping &amp;#64;octocat &amp;commat;team about");
    const sneaky = build(planText.replace("Ping @team about", "Ping \\[click\\](https://evil.example/x) about"), { root: hostile });
    expect(aboveFold(sneaky.body)).toContain("Ping \\\\\\[click\\\\\\](https://evil.example/x) about");
    const pr = build(planText.replace(/^- \*\*\(Step 2\)\*\* Ping.*$/m, ""), { root: hostile });
    expect(pr.title).toBe("Changed: Fix @everyone <b>now</b>");
    expect(pr.body.split("\n")[1]).toBe('Why now: the plan "Fix @\u200beveryone &lt;b&gt;now&lt;/b&gt;" (#42) finished its last wave.');
  });

  it("renders the same body from the command line", () => {
    writeFileSync(join(root, "grade.json"), JSON.stringify(gradeFor(text)));
    const out: string[] = [];
    const code = reportMain(["--plan", PLAN, "--root", root, "--grade", "grade.json", "--grade-result", "success", "--records", records, "--evidence-url", RUN_URL, "--base", "dev", "--out", "body.md", "--format=json"], { out: (s: string) => out.push(s), err: () => {} });
    expect(code).toBe(0);
    const json = JSON.parse(out.join("\n"));
    expect(json).toMatchObject({ kind: "pr", issue: 42, open: 0, written: false, dod: { verdict: "DOD_GREEN", green: true } });
    expect(readFileSync(join(root, "body.md"), "utf8").startsWith("What changes: ")).toBe(true);
    const verdict: string[] = [];
    expect(reportMain(["--plan", PLAN, "--root", root, "--format=verdict"], { out: (s: string) => verdict.push(s), err: () => {} })).toBe(0);
    expect(verdict).toEqual(["REPORT_PR"]);
  });
});

describe("report.mjs --trusted-ref", () => {
  const gitIn = (cwd: string, args: string[]) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };

  it("takes the title, issue, goal and attended tasks from the plan at the trusted ref, never from the integrated tree", () => {
    const root = fixtureRoot([DECIDED]);
    gitIn(root, ["init", "-q", "-b", "dev"]);
    gitIn(root, ["add", "-A"]);
    gitIn(root, ["commit", "-q", "-m", "base"]);
    const integrated = readFileSync(join(root, PLAN), "utf8")
      .replace("# Implementation Plan: Fix the widget", "# Implementation Plan: Something else")
      .replace("**Issue**: #42", "**Issue**: #7")
      .replace("Make the widget **honest**", "Make the gadget **loud**")
      .replace("### A1 — Check the widget on a phone", "### A1 — Approve the worker's merge");
    writeFileSync(join(root, PLAN), integrated);
    const trustedOut: string[] = [];
    const trustedErrs: string[] = [];
    const run = (extra: string[], code = 0) => {
      const out: string[] = [];
      const errs: string[] = [];
      expect(reportMain(["--plan", PLAN, "--root", root, "--format=json", ...extra], { out: (s: string) => out.push(s), err: (s: string) => errs.push(s) })).toBe(code);
      return { json: code === 0 ? JSON.parse(out.join("\n")) : null, errs };
    };
    const untrusted = run([]).json;
    expect(untrusted).toMatchObject({ issue: 7, title: "Changed: Something else" });
    expect(untrusted.body).toContain("gadget");
    expect(untrusted.body).toContain("Approve the worker's merge");
    for (const plan of [PLAN, `./${PLAN}`, join(root, PLAN)]) {
      const trusted = reportMain(["--plan", plan, "--root", root, "--format=json", "--trusted-ref", "dev"], { out: (s: string) => trustedOut.push(s), err: (s: string) => trustedErrs.push(s) });
      expect(trusted, plan).toBe(0);
    }
    const trusted = run(["--trusted-ref", "dev"]);
    expect(trusted.json).toMatchObject({ issue: 42, title: "Changed: Fix the widget" });
    expect(trusted.json.body).toContain("Make the widget");
    expect(trusted.json.body).toContain("Check the widget on a phone");
    expect(trusted.json.body).not.toContain("gadget");
    expect(trusted.json.body).not.toContain("Approve the worker's merge");
    expect(trusted.errs).toEqual([]);
    expect(trustedErrs).toEqual([]);
    expect(run(["--trusted-ref", "refs/remotes/origin/nowhere"], 2).errs.join("\n")).toContain("cannot be read at refs/remotes/origin/nowhere");
    expect(run(["--trusted-ref", ""], 2).errs.join("\n")).toContain("is not a plain ref");
    expect(run(["--trusted-ref", "-x"], 2).errs.join("\n")).toContain("is not a plain ref");
  });

  it("is passed the base by every report run of the graph: the report job's two and publish's overrule check", () => {
    const template = readFileSync(join(JIG, "ci/anvil-graph.yml"), "utf8");
    const lines = template.split("\n");
    const calls = lines.filter(l => /^\s*node "\$RUNNER_TEMP\/pin\/jig\/bin\/report\.mjs"/.test(l));
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain('--trusted-ref "refs/remotes/origin/$BASE"');
    expect(calls[1]).toContain('--trusted-ref "refs/remotes/origin/$BASE"');
    expect(calls[2]).toContain('"${args[@]}"');
    expect(lines.find(l => /^\s*args=\(--plan /.test(l))).toContain('--trusted-ref "refs/remotes/origin/$BASE"');
  });
});

describe("report.mjs — a run of several waves, and a goal that lists", () => {
  const root = fixtureRoot([DECIDED]);
  const text = readFileSync(join(root, PLAN), "utf8");
  const firstLine = (goal: string) => {
    const listed = text.replace(/## Goal\n[\s\S]*?\n(?=## Definition of Done)/, `## Goal\n${goal}\n- **One:** first.\n- **Two:** second.\n\n`);
    return build(listed, { root, grade: gradeFor(listed), gradeResult: "success" }).body.split("\n")[0];
  };
  const record = (records: string, run: string, step: number, verdict: string) => {
    mkdirSync(join(records, run, `anvil-step-${step}/fix/dod`), { recursive: true });
    writeFileSync(join(records, run, `anvil-step-${step}/fix/dod/step-${step}.json`), JSON.stringify({ termination: { decision: "done", reviews: [{ agent: "code-review", verdict, blockers: 0 }] } }));
  };

  it("takes the goal's lead sentence up to its list, without the trailing colon, bold or not", () => {
    expect(firstLine("Prove the widget end to end:")).toBe("What changes: Prove the widget end to end");
    expect(firstLine("**Prove the widget end to end:**")).toBe("What changes: Prove the widget end to end");
  });

  it("reads every wave's records and jobs from one directory per run, newest run first, and fetches no jobs itself", () => {
    const records = join(root, "multi");
    record(records, "8", 1, "PASS");
    record(records, "8", 2, "CHANGES_REQUESTED");
    record(records, "9", 2, "PASS");
    for (const run of ["8", "9"]) writeFileSync(join(records, run, "jobs.json"), JSON.stringify({ jobs: [] }));
    const body = build(text, { root, records, grade: gradeFor(text), gradeResult: "success" }).body.split("\n");
    for (const step of [1, 2]) expect(body.find(l => l.startsWith(`| ${step} | `)), `step ${step}`).toContain("code-review PASS");
    let fetched = 0;
    const fetchJobs = () => { fetched += 1; return { jobs: { jobs: [] } }; };
    const metrics = reportMetrics(text, { root, plan: PLAN, records, runUrl: RUN_URL, wave: 2 }, { fetchJobs }) as { report?: { runs: { run: string }[] }; error?: string };
    expect(metrics.error).toBeUndefined();
    expect(metrics.report?.runs[0].run).toBe("2 runs");
    expect(fetched).toBe(0);
  });

  it("shows what the cross-model review added per step, escaped, and leaves the section out when no step recorded one", () => {
    const records = join(root, "cross");
    const rec = (step: number, cross: unknown) => {
      mkdirSync(join(records, "8", `anvil-step-${step}/fix/dod`), { recursive: true });
      writeFileSync(join(records, "8", `anvil-step-${step}/fix/dod/step-${step}.json`), JSON.stringify({ termination: { decision: "done", reviews: [] } }));
      mkdirSync(join(records, "8", `anvil-step-${step}-cross/fix/cross`), { recursive: true });
      writeFileSync(join(records, "8", `anvil-step-${step}-cross/fix/cross/step-${step}.json`), JSON.stringify(cross));
    };
    rec(1, { status: "ran", added: { new_findings: 2, new_blockers: 1, disputed: 1, unanchored: 1 }, models: [
      { model: "openai/gpt-6.1-terra", verdict: "FAIL", new_findings: [{ severity: "blocker", file: "src/one.txt", line: 3, summary: "throws on <empty> input @someone", in_diff: true }, { severity: "nit", file: null, line: null, summary: "a | pipe", in_diff: true }, null, { severity: "should_fix", file: "elsewhere.ts", summary: "off the diff", in_diff: false }], disputed: [{ finding: "the cache is stale", reason: "it is rebuilt" }, null] },
      { model: "moonshotai/kimi-k3.1-pro", error: "no answer within 300s" },
      null,
    ] });
    rec(2, { status: "skipped", reason: "JIG_CROSS_REVIEW_KEY is not set" });
    const body = build(text, { root, records, grade: gradeFor(text), gradeResult: "success" }).body;
    expect(body).toContain("### Cross-model review — advisory (2 new findings, 1 new blocker, 1 disputed)");
    expect(body).toContain("| 1 | `openai/gpt-6.1-terra` | `FAIL` | 2 | 1 |");
    expect(body).toContain("- Step 1 · openai/gpt-6.1-terra · should_fix · elsewhere.ts · names no file the model was shown, not counted: off the diff");
    expect(body).toContain("| 1 | `moonshotai/kimi-k3.1-pro` | `error: no answer within 300s` | — | — |");
    expect(body).toContain("| 2 | — | `skipped: JIG_CROSS_REVIEW_KEY is not set` | — | — |");
    expect(body).toContain("- Step 1 · openai/gpt-6.1-terra · blocker · src/one.txt:3: throws on &lt;empty&gt; input @​someone");
    expect(body).toContain("- Step 1 · openai/gpt-6.1-terra · disputes: the cache is stale — it is rebuilt");
    expect(build(text, { root, grade: gradeFor(text), gradeResult: "success" }).body).not.toContain("### Cross-model review");
  });

  it("lists the should-fix findings of each step's final review round and the plan's follow-ups, and asks for them", () => {
    const records = join(root, "findings");
    const reviews = join(records, "8", "anvil-step-1/fix/reviews");
    mkdirSync(reviews, { recursive: true });
    const verdict = (name: string, tree: string, v: string, shouldFix: string[]) =>
      writeFileSync(join(reviews, name), JSON.stringify({ step: 1, agent: "code-review", tree, verdict: v, blockers: [], should_fix: shouldFix }));
    verdict("step-1-code-review-1.json", "t1", "CHANGES_REQUESTED", ["fixed in round two"]);
    verdict("step-1-code-review-2.json", "t2", "PASS", []);
    verdict("step-1-code-review-3.json", "t2", "CHANGES_REQUESTED", ["/home/runner/work/r/r/src/one.txt:3 — still <b>racy</b>", "`a` repeated"]);
    verdict("step-1-code-review-4.json", "t2", "CHANGES_REQUESTED", ["`a` repeated"]);
    writeFileSync(join(reviews, "step-1-design-review-5.json"), JSON.stringify({ step: 1, agent: "design-review", tree: "t2", verdict: "PASS", blockers: [], should_fix: ["NIT: label contrast"] }));
    writeFileSync(join(reviews, "step-1-design-review-6.json"), JSON.stringify({ step: 1, agent: "design-review", tree: "t0", verdict: "CHANGES_REQUESTED", blockers: [], should_fix: ["stale tree finding"] }));
    mkdirSync(join(records, "8", "anvil-step-1/fix/dod"), { recursive: true });
    writeFileSync(join(records, "8", "anvil-step-1/fix/dod/step-1.json"), JSON.stringify({ termination: { decision: "done", reviews: [{ agent: "code-review", state: "ok", tree: "t2", verdict: "CHANGES_REQUESTED", blockers: 0, file: ".anvil-runs/fix/reviews/step-1-code-review-3.json" }, { agent: "design-review", state: "stale", tree: "t0", verdict: "CHANGES_REQUESTED", blockers: 0, file: ".anvil-runs/fix/reviews/step-1-design-review-6.json" }] } }));
    const withFollowUp = text.replace("## Residuals\n- none\n", "## Residuals\n- none\n- **(→ Step 2)** routed to a step\n- **(→ follow-up, no step)** Add a cache check\n  that spans two lines\n- **(→ follow-up #930)** already filed\n");
    const body = build(withFollowUp, { root, records, grade: gradeFor(withFollowUp), gradeResult: "success" }).body;
    expect(body).toContain("### Unfixed review findings (3)");
    expect(body).toContain("- Step 1 · code-review: src/one.txt:3 — still &lt;b&gt;racy&lt;/b&gt;");
    expect(body).toContain("- Step 1 · code-review: a repeated\n");
    expect(body).toContain("- Step 1 · design-review: NIT: label contrast");
    expect(body).not.toContain("fixed in round two");
    expect(body).not.toContain("stale tree finding");
    expect(body).toContain("### Open follow-ups (1)\n\nResiduals the run left without a step.");
    expect(body).toContain("- Add a cache check that spans two lines");
    expect(body).not.toContain("routed to a step");
    expect(body).not.toContain("already filed");
    const notDone = join(records, "8", "anvil-step-1/fix/dod/step-1.json");
    writeFileSync(notDone, readFileSync(notDone, "utf8").replace('"decision":"done"', '"decision":"timeout"'));
    expect(build(withFollowUp, { root, records, grade: gradeFor(withFollowUp), gradeResult: "success" }).body).not.toContain("### Unfixed review findings");
    expect(aboveFold(body)).toContain("and what to do with the 1 open follow-up and 3 unfixed review findings below (file an issue or drop each)");
    expect(build(text, { root, grade: gradeFor(text), gradeResult: "success" }).body).not.toContain("follow-up below");
  });

  it("still fetches this run's jobs when its own directory has none", () => {
    const records = join(root, "partial");
    record(records, "8", 1, "PASS");
    writeFileSync(join(records, "8", "jobs.json"), JSON.stringify({ jobs: [] }));
    let fetched = 0;
    const metrics = reportMetrics(text, { root, plan: PLAN, records, runUrl: RUN_URL, wave: 2 }, { fetchJobs: () => { fetched += 1; return { jobs: { jobs: [] } }; } }) as { report?: { runs: { run: string }[] } };
    expect(fetched).toBe(1);
    expect(metrics.report?.runs[0].run).toBe("wave 2");
  });
});

describe("report.mjs — the metrics JSON in the body", () => {
  const root = fixtureRoot([DECIDED]);
  const text = readFileSync(join(root, PLAN), "utf8");
  const records = join(root, "records");
  mkdirSync(records, { recursive: true });
  type Metrics = { report?: Record<string, unknown>; error?: string };
  const metrics = reportMetrics(text, { root, plan: PLAN, records }) as Metrics;
  const bodyOf = (planText: string, m: Metrics | null) => build(planText, { root, grade: gradeFor(planText), gradeResult: "success", metrics: m }).body;
  const OPEN = "<details><summary>metrics.json</summary>";
  const blockOf = (body: string) => {
    const at = body.indexOf(OPEN);
    return at === -1 ? null : body.slice(at, body.indexOf("</details>", at) + "</details>".length);
  };
  const jsonOf = (block: string | null) => /\n```json\n([\s\S]*?)\n```\n/.exec(block ?? "")?.[1] ?? null;
  const padded = (entries: number) => ({ report: { ...metrics.report, padding: Array.from({ length: entries }, (_, i) => `entry ${i} ${"x".repeat(40)}`) } });

  it("follows the metrics row with the report as pretty JSON in a collapsed block, before the plan line", () => {
    expect(metrics.error).toBeUndefined();
    const body = bodyOf(text, metrics);
    const block = blockOf(body);
    expect(block).not.toBeNull();
    expect(body.indexOf("### Harness metrics")).toBeLessThan(body.indexOf(OPEN));
    expect(body.split("\n").pop()).toMatch(/^Plan `docs\/plans\/fix\.md` on `anvil\/fix`/);
    expect(body).toContain(`\n\n${block}\n\nPlan \``);
    expect(jsonOf(block)).toBe(JSON.stringify(metrics.report, null, 2));
    expect(block).not.toContain(CLIPPED);
  });

  it("carries no block when the metrics were not computed", () => {
    const failed = bodyOf(text, { error: "the records are unreadable" });
    expect(failed).toContain("Not computed: the records are unreadable.");
    expect(failed).not.toContain(OPEN);
    expect(bodyOf(text, null)).not.toContain(OPEN);
    expect(metricsDetails({ error: "x" }, BODY_LIMIT)).toEqual([]);
  });

  it("clips the JSON at 8 KB, at a line break, with a … clipped line", () => {
    const big = padded(400);
    const full = JSON.stringify(big.report, null, 2);
    expect(full.length).toBeGreaterThan(METRICS_JSON_LIMIT);
    const json = jsonOf(blockOf(bodyOf(text, big)))!;
    expect(json.length).toBeLessThanOrEqual(METRICS_JSON_LIMIT);
    expect(json.length).toBeGreaterThan(METRICS_JSON_LIMIT - 100);
    expect(json.endsWith(`\n${CLIPPED}`)).toBe(true);
    expect(full.startsWith(`${json.slice(0, -CLIPPED.length - 1)}\n`)).toBe(true);
  });

  it("clips to the budget the body leaves, so the body and the newline --out adds stay within 65 536 characters", () => {
    const fill = (titles: number) => text.replace("## Autonomous Decisions (taken during unattended implementation)\n", `## Autonomous Decisions (taken during unattended implementation)\n${Array.from({ length: titles }, (_, i) => `\n### Decision (Step 1) — filler ${i} ${"y".repeat(980)}\n- **Plan impact**: minor\n`).join("")}`);
    const crowded = fill(60);
    const bare = bodyOf(crowded, null).length;
    expect(bare).toBeGreaterThan(BODY_LIMIT - METRICS_JSON_LIMIT);
    expect(bare).toBeLessThan(BODY_LIMIT - 1000);
    const body = bodyOf(crowded, padded(400));
    expect(body.length + 1).toBeLessThanOrEqual(BODY_LIMIT);
    expect(body.length + 1).toBeGreaterThan(BODY_LIMIT - 100);
    const json = jsonOf(blockOf(body))!;
    expect(json.length).toBeLessThan(METRICS_JSON_LIMIT - 100);
    expect(json.endsWith(`\n${CLIPPED}`)).toBe(true);
    const full = bodyOf(fill(66), padded(400));
    expect(full).not.toContain(OPEN);
    expect(full).toContain("### Harness metrics");
    const sizes = Array.from({ length: 600 }, (_, i) => 2000 + i).map(budget => [budget, metricsDetails(padded(400), budget).join("\n").length]);
    expect(sizes.filter(([budget, size]) => size > budget)).toEqual([]);
    expect(sizes.some(([budget, size]) => size === budget)).toBe(true);
    expect(metricsDetails(metrics, 20)).toEqual([]);
  });

  it("fences the JSON longer than any run of backticks it holds", () => {
    const ticked = { report: { ...metrics.report, note: "a ```` fence" } };
    const block = metricsDetails(ticked, BODY_LIMIT);
    expect(block[2]).toBe("`````json");
    expect(block[4]).toBe("`````");
    expect(block[3]).toBe(JSON.stringify(ticked.report, null, 2));
  });
});

describe("report.mjs — the blocked report", () => {
  const root = fixtureRoot([DECIDED, OPEN_CACHE, OPEN_WAVE]);
  const text = readFileSync(join(root, PLAN), "utf8");
  const report = build(text, { root, grade: gradeFor(text), gradeResult: "success" });

  it("asks one question, with at most four options, the default, the consequence and the reply, and nothing else above the fold", () => {
    expect(report.kind).toBe("blocked");
    const top = aboveFold(report.body).split("\n");
    expect(top[0]).toBe("<!-- jig:blocked plan=docs/plans/fix.md branch=anvil/fix base=dev workers=actions max_parallel=2 -->");
    expect(top[1]).toBe("**Decision needed — Step 2:** Which cache should the widget read?");
    const options = top.filter(l => /^- \*\*[A-Z]\*\* — /.test(l));
    expect(options).toHaveLength(MAX_OPTIONS);
    expect(options.map(o => o[4])).toEqual(["A", "B", "C", "E"]);
    expect(options[3]).toBe("- **E** — ask later _(default)_");
    expect(top).toContain("**Until you answer:** Step 2 stays undone.");
    expect(top).toContain("Reply `/decide 2 E` to take the default, or another letter; a note after the letter is recorded with it.");
    expect(top).toContain("Do what the option says before you reply: the reply records the answer and dispatches the run again.");
    expect(top.filter(l => l.trim()).length).toBe(1 + 1 + MAX_OPTIONS + 1 + 2);
    expect(aboveFold(report.body)).not.toMatch(/Merging origin\/dev|\| D1|What changes/);
    expect(report.question?.step).toBe(2);
    expect(report.question?.kind).toBeNull();
    expect(report.open).toBe(2);
  });

  it("never tells the human to send a letter /decide would refuse", () => {
    const offRoot = fixtureRoot(["- **(Step 2)** Pick one? · options: A — left; B — right · default: C · consequence: c · status: open"]);
    const off = build(readFileSync(join(offRoot, PLAN), "utf8"), { root: offRoot });
    expect(aboveFold(off.body)).toContain("Reply `/decide 2 A` to take the first option, or another letter;");
    expect(aboveFold(off.body)).not.toContain("_(default)_");
    const noneRoot = fixtureRoot(["- **(Step 2)** Pick one? · options: A - left; B - right · default: A · consequence: c · status: open"]);
    const none = aboveFold(build(readFileSync(join(noneRoot, PLAN), "utf8"), { root: noneRoot }).body);
    expect(none).not.toContain("/decide 2");
    expect(none).toContain("This entry offers no options in the `options: A — …; B — …` shape, so `/decide` cannot answer it yet: correct it in the plan's Escalations chapter on `anvil/fix`, then reply.");
  });

  it("puts the other open escalations and the DoD table below the fold", () => {
    const below = report.body.slice(report.body.indexOf("\n---\n"));
    expect(below).toContain("**1 more open escalation**, asked one at a time after this one:");
    expect(below).toContain("- Step 0: Merging origin/dev into anvil/fix stopped: conflicts in package.json.");
    expect(below).toContain("The plan lists 5 options for this escalation; 4 of them are shown, the default among them.");
    expect(below).toContain("<details><summary>Definition of Done</summary>");
    expect(build(text, { root }).body).not.toContain("<details>");
    expect(below).toContain("Plan `docs/plans/fix.md` on `anvil/fix` · #42");
  });

  it("composes a Step 0 question when the run stopped without recording why, and writes it only with --write", () => {
    const quiet = fixtureRoot([DECIDED]);
    const before = readFileSync(join(quiet, PLAN), "utf8");
    const stopped = build(before, { root: quiet, stopped: "the integrate job ended failure", wave: 3 });
    expect(stopped.kind).toBe("blocked");
    expect(stopped.written).toBe(true);
    expect(stopped.question?.step).toBe(0);
    expect(stopped.question?.kind).toBe("infra");
    expect(stopped.kind).toBe("blocked");
    expect(stoppedEntry("x", { wave: 3, runUrl: null })).toMatch(/ · consequence: nothing runs until wave 3 is dispatched again · kind: infra · status: open$/);
    expect(aboveFold(stopped.body)).toContain("**Decision needed — the run:** The graph stopped in wave 3 before it recorded why: the integrate job ended failure.");
    expect(aboveFold(stopped.body)).toContain("Reply `/decide 0 A`");
    expect(stoppedEntry("x", { wave: null, runUrl: "javascript:alert(1)" })).not.toContain("javascript");
    expect(build(text, { root, stopped: "the publish job ended failure" }).written).toBe(false);

    const out: string[] = [];
    expect(reportMain(["--plan", PLAN, "--root", quiet, "--stopped", "the plan job ended failure", "--format=json"], { out: (s: string) => out.push(s), err: () => {} })).toBe(0);
    expect(JSON.parse(out.join("\n")).written).toBe(false);
    expect(readFileSync(join(quiet, PLAN), "utf8")).toBe(before);
    expect(reportMain(["--plan", PLAN, "--root", quiet, "--stopped", "the plan job ended failure", "--wave", "1", "--write", "--format=verdict"], { out: () => {}, err: () => {} })).toBe(0);
    const after = readFileSync(join(quiet, PLAN), "utf8");
    expect(openEscalations(after).map((e: { step: number }) => e.step)).toEqual([0]);
    expect(lintPlan(after, { root: quiet }).findings.filter((f: { rule: string }) => f.rule === "chapters")).toEqual([]);
  });

  it("refuses --blocked with nothing to ask, and a marker value that is not a plain name", () => {
    const quiet = fixtureRoot([DECIDED]);
    const err: string[] = [];
    expect(reportMain(["--plan", PLAN, "--root", quiet, "--blocked"], { out: () => {}, err: (s: string) => err.push(s) })).toBe(2);
    expect(err.join("\n")).toContain("no open escalation");
    expect(() => build(text, { root, base: "dev --> <b>" })).toThrow(/not a plain path or name/);
  });
});

describe("decide.mjs", () => {
  const text = fixturePlan([DECIDED, OPEN_CACHE, OPEN_WAVE]);

  it("reads the escalations chapter, including an option text that carries a semicolon", () => {
    const entries = parseEscalations(text);
    expect(entries.map((e: { step: number; open: boolean }) => [e.step, e.open])).toEqual([[1, false], [2, true], [0, true]]);
    expect(entries[2].options.map((o: { letter: string; text: string }) => o.text)).toEqual(["merge it by hand, then re-dispatch wave 2", "go on without it; a worker that merged it may be refused"]);
    expect(entries[1]).toMatchObject({ question: "Which cache should the widget read?", default: "E", consequence: "Step 2 stays undone", status: "open" });
  });

  it("appends a Human decision in the Decision (Step N) shape and flips the escalation's status", () => {
    const root = fixtureRoot([DECIDED, OPEN_CACHE, OPEN_WAVE]);
    const { text: after, decision } = decide(text, { step: 2, option: "b", note: "the new one is warm\n### Step 9 — sneaky", by: "octocat<script>", date: "2026-10-12" });
    expect(decision.split("\n")[0]).toBe("### Decision (Step 2) — Human: the new one is warm ### Step 9 — sneaky");
    expect(decision).toContain("- **Chosen**: B — the new cache");
    expect(decision).toContain("- **Decided by**: octocatscript on 2026-10-12, through `/decide`");
    expect(after).toContain("· status: decided B by octocatscript (2026-10-12)");
    expect(after.match(/^### Step [0-9]/gm)).toHaveLength(2);
    const decisions = after.slice(after.indexOf("## Autonomous Decisions"));
    expect(decisions.indexOf("### Decision (Step 2) — Renamed a helper")).toBeLessThan(decisions.indexOf("### Decision (Step 2) — Human:"));
    expect(openEscalations(after).map((e: { step: number }) => e.step)).toEqual([0]);
    expect(lintPlan(after, { root }).findings.filter((f: { rule: string }) => ["chapters", "step-headings", "lookalike"].includes(f.rule))).toEqual([]);
    expect(resumeWave(after, { root })).toBe(2);
  });

  it("dispatches the first wave with an unstamped step, whichever step the escalation names, and the last one when every step is stamped", () => {
    const root = fixtureRoot([]);
    const chain = `${text.replace("### Step 2 — Two", "### Step 2 — Two ✅ DONE (2026-10-11)").replace("## Attended follow-up (human)", "### Step 3 — Three\n- **Files**: `src/three.txt` (🟢)\n- **Depends on**: Step 2\n\n## Attended follow-up (human)")}`;
    expect(resumeWave(chain, { root })).toBe(3);
    expect(resumeWave(chain.replace("### Step 3 — Three", "### Step 3 — Three ✅ DONE (2026-10-12)"), { root })).toBe(3);
    expect(resumeWave(text, { root })).toBe(2);
    const middle = text.replace("## Attended follow-up (human)", "### Step 3 — Three\n- **Files**: `src/three.txt` (🟢)\n- **Depends on**: Step 2\n\n## Attended follow-up (human)");
    expect(resumeWave(middle, { root })).toBe(2);
  });

  it("closes the first open entry of the step even when its status is wrapped or spaced oddly, and only that one", () => {
    const wrapped = fixturePlan([
      "- **(Step 2)** First? · options: A — yes; B — no · default: A · consequence: c · status:\n  open",
      "- **(Step 2)** Second? · options: A — yes · default: A · consequence: c · status:  open",
    ]);
    const once = decide(wrapped, { step: 2, option: "B", by: "m", date: "2026-10-12" }).text;
    expect(once).toContain("- **(Step 2)** First? · options: A — yes; B — no · default: A · consequence: c · status: decided B by m (2026-10-12)\n- **(Step 2)** Second?");
    expect(openEscalations(once).map((e: { question: string }) => e.question)).toEqual(["Second?"]);
    const twice = decide(once, { step: 2, option: "A", by: "m", date: "2026-10-12" }).text;
    expect(openEscalations(twice)).toEqual([]);
    expect(twice).toContain("- **(Step 2)** Second? · options: A — yes · default: A · consequence: c · status: decided A by m (2026-10-12)");
  });

  it("takes the default's text when no note is given, and refuses an option the entry lacks or a step with nothing open", () => {
    expect(decide(text, { step: 2, option: "E", by: "", date: "2026-10-12" }).decision).toContain("### Decision (Step 2) — Human: ask later\n- **Escalation**: Which cache should the widget read?\n- **Chosen**: E — ask later (the default)\n- **Decided by**: a human on 2026-10-12");
    expect(() => decide(text, { step: 2, option: "Z", date: "2026-10-12" })).toThrow("Step 2's escalation offers A, B, C, D, E, not Z");
    expect(() => decide(text, { step: 1, option: "A", date: "2026-10-12" })).toThrow("no open escalation for Step 1");
    const statusless = fixturePlan(["- **(Step 2)** No status? · options: A — yes · default: A · consequence: c"]);
    expect(openEscalations(statusless)).toHaveLength(1);
    expect(decide(statusless, { step: 2, option: "A", by: "m", date: "2026-10-12" }).text).toContain("- **(Step 2)** No status? · options: A — yes · default: A · consequence: c · status: decided A by m (2026-10-12)");
    const bare = fixturePlan(["- **(Step 2)** Anything? · options: A - hyphenated · default: A · consequence: c · status: open"]);
    expect(() => decide(bare, { step: 2, option: "A", date: "2026-10-12" })).toThrow("offers no options in the `options: A — …; B — …` shape");
  });

  it("asks a worker's escalations only as open entries with options for its step, and refuses text it could not ask", () => {
    const plan = fixturePlan([DECIDED, "- **(Step 2)** Already asked? · options: A — yes · default: A · consequence: c · status: decided A by m (2026-10-12)"]);
    const entry = (q: string, rest = "options: A — y · default: A · consequence: c · status: open") => `- **(Step 2)** ${q} · ${rest}\n`;
    const good = `${entry("Already asked?", "options: A — yes · default: A · consequence: c · status: decided A")}- **(Step 2)** New \`one\`? · options: A — yes; B — no · default: Z ·\n  status: open\n${entry("New 'one'?")}`;
    expect(escalationFragment(good, plan, 2)).toEqual({ entries: [{ question: "New 'one'?", options: ["A — yes", "B — no"], fallback: "A", consequence: "the step stays undone" }], problem: null });
    expect(escalationFragment(entry("Already asked?"), plan, 2)).toEqual({ entries: [], problem: null });
    const refused = (body: string) => escalationFragment(body, plan, 2).problem;
    expect(refused("```\n" + entry("Fenced?") + "```\n")).toBe("escalations.md line 1 is not part of a `- **(Step 2)** …` entry");
    expect(refused(`  ${entry("Indented?")}`)).toMatch(/^escalations.md line 1 /);
    expect(refused("- **(Step 2)** Lazy? · options: A — y · default: A · consequence: c\n· status: open\n")).toMatch(/^escalations.md line 2 /);
    expect(refused(`${entry("Outer?")}  ${entry("Inner?")}`)).toBe("escalations.md line 1 holds a second entry or a list item inside it; give each question its own line");
    expect(refused(entry("Hyphens?", "options: A - y · default: A · consequence: c · status: open"))).toMatch(/^the entry on escalations.md line 1 is not an open Step 2 question/);
    expect(refused(entry("", "options: A — y · default: A · consequence: c · status: open").replace("** ", "**"))).toMatch(/not an open Step 2 question/);
    expect(refused(entry("Closed?", "options: A — y · default: A · consequence: c · status: decided A"))).toMatch(/not an open Step 2 question/);
    expect(refused(entry("Mine?").replace("(Step 2)", "(Step 3)"))).toMatch(/not an open Step 2 question/);
    expect(refused(["1", "2", "3", "4", "5"].map(n => entry(`Q${n}?`)).join(""))).toBe("escalations.md holds 5 open questions; at most 4 are asked at once");
    expect(escalationFragment(entry("Twice?") + entry("Twice?"), plan, 2).entries).toHaveLength(1);
  });

  it("keys a question the same way on both sides, and in linear time on hostile text", () => {
    const long = `${"word ".repeat(120)}x${" tail".repeat(60)}?`;
    const stopped = `${long.slice(0, 599)} (The worker stopped: its jobs concluded 'failure'.)`;
    const plan = fixturePlan([`- **(Step 2)** ${stopped} · options: A — y · default: A · consequence: c · status: decided A by m (2026-10-12)`]);
    expect(escalationFragment(`- **(Step 2)** ${long} · options: A — y · default: A · consequence: c · status: open\n`, plan, 2)).toEqual({ entries: [], problem: null });
    const emoji = `${"x".repeat(599)}😀 and more?`;
    const surrogate = escalationFragment(`- **(Step 2)** ${emoji} · options: A — y · default: A · consequence: c · status: open\n`, fixturePlan([]), 2).entries[0].question;
    expect(surrogate).toBe("x".repeat(599));
    const answered = fixturePlan([`- **(Step 2)** ${surrogate} · options: A — y · default: A · consequence: c · status: decided A by m (2026-10-12)`]);
    expect(escalationFragment(`- **(Step 2)** ${emoji} · options: A — y · default: A · consequence: c · status: open\n`, answered, 2)).toEqual({ entries: [], problem: null });
    const hostile = `- **(Step 2)** ${" (The worker stopped: x".repeat(20000)} · options: A — y · default: A · consequence: c · status: open\n`;
    const started = Date.now();
    expect(escalationFragment(hostile, plan, 2).entries).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("reads the first /decide line of a comment, with the lines after it as more of the note", () => {
    expect(parseCommand("Thanks!\n  /decide 0 a  because it is late  \nmore")).toEqual({ step: 0, option: "A", text: "because it is late\nmore" });
    expect(parseCommand("/decide 2 b\nthanks")).toEqual({ step: 2, option: "B", text: "thanks" });
    expect(parseCommand("/decide 2 AB")).toBeNull();
    expect(parseCommand("please /decide 2 A")).toBeNull();
  });

  it("records a comment's answer from the command line and says which wave to dispatch", () => {
    const root = fixtureRoot([DECIDED, OPEN_CACHE, OPEN_WAVE]);
    writeFileSync(join(root, "comment.txt"), "/decide 2 A keep the old one\n");
    const out: string[] = [];
    expect(decideMain(["--plan", PLAN, "--root", root, "--comment", "comment.txt", "--by", "octocat", "--date", "2026-10-12"], { out: (s: string) => out.push(s), err: () => {} })).toBe(0);
    expect(JSON.parse(out.join("\n"))).toEqual({ verdict: "DECIDED", step: 2, option: "A", wave: 2, remaining: 1, next: { step: 0, question: "Merging origin/dev into anvil/fix stopped: conflicts in package.json." }, confirmation: "Recorded A for Step 2, with your note: ``` keep the old one ```.", overruled: false });
    const refused: string[] = [];
    expect(decideMain(["--plan", PLAN, "--root", root, "--step", "2", "--option", "A"], { out: (s: string) => refused.push(s), err: () => {} })).toBe(1);
    expect(JSON.parse(refused.join("\n"))).toEqual({ verdict: "DECIDE_REFUSED", reason: "no open escalation for Step 2" });
    writeFileSync(join(root, "chat.txt"), "looks good\n");
    expect(decideMain(["--plan", PLAN, "--root", root, "--comment", "chat.txt", "--format=verdict"], { out: (s: string) => refused.push(s), err: () => {} })).toBe(1);
    expect(refused.at(-1)).toBe("DECIDE_REFUSED");
    expect(decideMain(["--plan", PLAN, "--root", root], { out: () => {}, err: () => {} })).toBe(2);
  });
});

type Step = { name?: string; id?: string; run?: string; if?: string; env?: Record<string, string>; uses?: string; with?: Record<string, unknown> };
type Job = { if?: string; needs?: string[]; permissions?: Record<string, string>; steps: Step[] };
type Workflow = { on: Record<string, { types?: string[] }>; permissions: Record<string, string>; concurrency?: { group: string; "cancel-in-progress": boolean }; jobs: Record<string, Job> };

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };
function git(cwd: string, args: string[]) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

/** A bare origin holding `dev` and, unless `branch` is false, `anvil/fix` with the plan; a clone of it on dev; a stub gh. */
function ciRepo(escalations: string[], { branch = true, extra = {} as Record<string, string> } = {}) {
  const dir = join(tmpRoot, `ci${++n}`);
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  mkdirSync(seed, { recursive: true });
  git(dir, ["init", "-q", "--bare", origin]);
  git(seed, ["init", "-q", "-b", "dev"]);
  for (const [rel, body] of Object.entries({ [PLAN]: fixturePlan(escalations), "e2e/fix.spec.ts": "x\n", "src/one.txt": "one\n" })) {
    mkdirSync(dirname(join(seed, rel)), { recursive: true });
    writeFileSync(join(seed, rel), body);
  }
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-q", "-m", "base"]);
  git(seed, ["remote", "add", "origin", origin]);
  git(seed, ["push", "-q", "origin", "dev"]);
  if (branch) {
    git(seed, ["checkout", "-q", "-b", "anvil/fix"]);
    for (const [rel, body] of Object.entries({ "src/two.txt": "two\n", ...extra })) {
      mkdirSync(dirname(join(seed, rel)), { recursive: true });
      writeFileSync(join(seed, rel), body);
    }
    git(seed, ["add", "-A"]);
    git(seed, ["commit", "-q", "-m", "work"]);
    git(seed, ["push", "-q", "origin", "anvil/fix"]);
  }
  const work = join(dir, "work");
  git(dir, ["clone", "-q", "--branch", "dev", origin, work]);
  const temp = join(dir, "temp");
  mkdirSync(join(temp, "pin/jig"), { recursive: true });
  cpSync(join(JIG, "bin"), join(temp, "pin/jig/bin"), { recursive: true });
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_LOG"
filter="" prev=""
for a in "$@"; do [[ "$prev" == --jq ]] && filter="$a"; prev="$a"; done
respond() { if [[ -n "$filter" ]]; then jq -r "$filter" <<< "$1"; else printf '%s\\n' "$1"; fi; }
case "$1 $2" in
  "pr list") printf '%s\\n' "\${GH_PR_LIST:-}" ;;
  "pr view") [[ -z "\${GH_PR_VIEW_FAIL:-}" ]] || exit 1; respond "\${GH_PR_LABELS:-{\\"labels\\": []}}" ;;
  "pr create") [[ -z "\${GH_PR_CREATE_FAIL:-}" ]] || { echo "GitHub Actions is not permitted to create or approve pull requests" >&2; exit 1; }; echo "https://github.com/o/r/pull/7" ;;
  "workflow run") [[ -z "\${GH_DISPATCH_FAIL:-}" ]] || exit 1 ;;
  "api repos/o/r/issues/42/comments") respond "\${GH_COMMENTS:-[]}" ;;
  "api repos/o/r/collaborators/"*) respond "{\\"permission\\": \\"\${GH_PERMISSION:-write}\\"}" ;;
esac
exit 0
`);
  chmodSync(join(bin, "gh"), 0o755);
  return { dir, origin, work, temp, bin, log: join(dir, "gh.log") };
}

function write1(root: string, rel: string, body: string) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
}

function runScript(script: string, cwd: string, env: Record<string, string>) {
  return spawnSync("bash", ["-c", script], { cwd, encoding: "utf8", env: { ...GIT_ENV, PATH: `${env.BIN}:${process.env.PATH}`, ...env } });
}

describe("anvil-graph report job", () => {
  const wf = loadWorkflow<Workflow>("anvil-graph.yml");
  const job = wf.jobs.report;
  const script = job.steps.find(s => s.name?.startsWith("Report"))?.run ?? "";

  it("runs after the last wave or a wave that stopped, holds the write permissions, and runs only the pinned jig/bin", () => {
    expect(job.needs).toEqual(["plan", "prepare", "integrate", "grade", "publish", "design-capture"]);
    expect(job.if).toBe("${{ !cancelled() && (needs.publish.result != 'success' || fromJSON(inputs.wave) >= fromJSON(needs.plan.outputs.waves)) && needs.publish.outputs.retry != 'true' }}");
    expect(job.permissions).toEqual({ contents: "write", "pull-requests": "write", issues: "write", actions: "write", statuses: "write" });
    expect(job.steps.find(s => s.name === "Pin jig/bin")?.env?.JIG_SHA).toBe("${{ needs.plan.outputs.jig_sha }}");
    expect(script).toContain('node "$RUNNER_TEMP/pin/jig/bin/report.mjs" "${args[@]}"');
    expect(script).toContain('gh workflow run dod-checks.yml "${args[@]}"');
    expect(script).toContain('gh workflow run live-gate.yml -f pr="$pr"');
  });

  const env = (r: ReturnType<typeof ciRepo>, more: Record<string, string> = {}) => ({
    BIN: r.bin, GH_LOG: r.log, GH_TOKEN: "t", REPO: "o/r", PLAN, BASE: "dev", WAVE: "2", WORKERS: "actions", MAX_PARALLEL: "2",
    PLAN_RESULT: "success", PREPARE_RESULT: "success", INTEGRATE_RESULT: "success", GRADE_RESULT: "success", PUBLISH_RESULT: "success", RUN_URL,
    TRIGGER: "^amplify/", RUNNER_TEMP: r.temp, GITHUB_STEP_SUMMARY: join(r.dir, "summary.md"), ...more,
  });
  const log = (r: ReturnType<typeof ciRepo>) => (existsSync(r.log) ? readFileSync(r.log, "utf8").trim().split("\n") : []);
  const greenGrade = (r: ReturnType<typeof ciRepo>) => {
    const plan = readFileSync(join(r.dir, "seed", PLAN), "utf8");
    mkdirSync(join(r.temp, "grade"), { recursive: true });
    const lines = ["cat src/one.txt", "npx vitest run src/one.test.ts", "test -f src/shared.txt"].map(c => ({ line: lineOf(plan, c), status: "GREEN" }));
    writeFileSync(join(r.temp, "grade/grade.json"), JSON.stringify({ verdict: "DOD_GREEN", lines }));
  };
  const dropLiveLine = (r: ReturnType<typeof ciRepo>) => {
    const seed = join(r.dir, "seed");
    writeFileSync(join(seed, PLAN), readFileSync(join(seed, PLAN), "utf8").replace(/^- \[ \] live:.*\n/m, ""));
    git(seed, ["commit", "-q", "-am", "no live line"]);
    git(seed, ["push", "-q", "origin", "anvil/fix"]);
  };

  it("posts one question on the tracking issue with needs-decision, and fails, while an escalation is open", () => {
    const r = ciRepo([OPEN_CACHE]);
    const res = runScript(script, r.work, env(r, { PUBLISH_RESULT: "failure" }));
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("::error::the run is blocked on one decision, posted on #42");
    expect(log(r)).toEqual([
      "label create needs-decision --color D93F0B --description A graph run waits on a /decide answer",
      `issue comment 42 --body-file ${r.temp}/body.md`,
      "issue edit 42 --add-label needs-decision",
    ]);
    expect(readFileSync(join(r.temp, "body.md"), "utf8").split("\n")[0]).toContain("<!-- jig:blocked plan=docs/plans/fix.md branch=anvil/fix base=dev");
    expect(readFileSync(join(r.dir, "summary.md"), "utf8")).toContain("**Decision needed — Step 2:**");
  });

  it("opens the pull request, dispatches dod-checks for it, and sets a pending live-gate status before dispatching the live-gate", () => {
    const r = ciRepo([DECIDED]);
    greenGrade(r);
    const res = runScript(script, r.work, env(r));
    expect(res.status, res.stderr + res.stdout).toBe(0);
    const head = git(r.origin, ["rev-parse", "anvil/fix"]);
    expect(log(r)).toEqual([
      "pr list --head anvil/fix --base dev --state open --json number --jq .[0].number // empty",
      `pr create --base dev --head anvil/fix --title Changed: Fix the widget --body-file ${r.temp}/body.md`,
      "workflow run dod-checks.yml -f pr=7 -f base=dev",
      `api -X POST repos/o/r/statuses/${head} -f state=pending -f context=live-gate -f description=dispatched by the graph; the live-gate run sets the result -f target_url=${RUN_URL}`,
      "workflow run live-gate.yml -f pr=7",
    ]);
    const body = readFileSync(join(r.temp, "body.md"), "utf8");
    expect(body.startsWith("What changes: ")).toBe(true);
    expect(body).toContain("- **Live gate**: dispatched for this pull request (the plan has live: lines)");
  });

  it("updates an open pull request instead, fails when the DoD is not green, and fails after falling back to the issue when no pull request can be opened", () => {
    const r = ciRepo([DECIDED]);
    const updated = runScript(script, r.work, env(r, { GH_PR_LIST: "12" }));
    expect(updated.status).toBe(1);
    expect(updated.stdout).toContain("::error::the Definition of Done on anvil/fix is NOT_GRADED, not DOD_GREEN");
    expect(log(r)[1]).toBe(`pr edit 12 --body-file ${r.temp}/body.md`);
    expect(log(r)).toContain("workflow run dod-checks.yml -f pr=12 -f base=dev");

    const refused = ciRepo([DECIDED]);
    greenGrade(refused);
    const res = runScript(script, refused.work, env(refused, { GH_PR_CREATE_FAIL: "1" }));
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("::error::gh pr create failed");
    expect(log(refused).slice(2)).toEqual([
      "label create jig:pr-blocked --color FBCA04 --description A graph run finished, but its pull request could not be opened",
      `issue comment 42 --body-file ${refused.temp}/body.md`,
      "issue edit 42 --add-label jig:pr-blocked",
    ]);
  });

  it("dispatches the live-gate only for a plan with live lines or a change matching the trigger, and fails toward dispatching", () => {
    const r = ciRepo([DECIDED]);
    dropLiveLine(r);
    runScript(script, r.work, env(r));
    const head = git(r.origin, ["rev-parse", "anvil/fix"]);
    expect(log(r).filter(l => l.includes("live-gate"))).toEqual([
      `api -X POST repos/o/r/statuses/${head} -f state=success -f context=live-gate -f description=not needed: no live: line, and nothing matches the live trigger -f target_url=${RUN_URL}`,
    ]);
    expect(readFileSync(join(r.temp, "body.md"), "utf8")).toContain("- **Live gate**: not needed: no live: line, and nothing matches ^amplify/");

    for (const [labels, more, why] of [['{"labels": [{"name": "live-gate"}]}', {}, "it carries the live-gate label"], ["", { GH_PR_VIEW_FAIL: "1" }, "its labels could not be read"]] as const) {
      const labelled = ciRepo([DECIDED]);
      greenGrade(labelled);
      dropLiveLine(labelled);
      runScript(script, labelled.work, env(labelled, { GH_PR_LIST: "12", ...(labels ? { GH_PR_LABELS: labels } : {}), ...more }));
      const lines = log(labelled).filter(l => l.includes("live-gate"));
      expect(lines[0]).toBe('pr view 12 --json labels --jq any(.labels[]; .name == "live-gate")');
      expect(lines.some(l => l.includes("state=success"))).toBe(false);
      expect(lines).toContain("workflow run live-gate.yml -f pr=12");
      expect(readFileSync(join(labelled.temp, "body.md"), "utf8")).toContain(`- **Live gate**: dispatched for this pull request (${why})`);
    }

    const fenced = ciRepo([DECIDED]);
    const seed = join(fenced.dir, "seed");
    writeFileSync(join(seed, PLAN), readFileSync(join(seed, PLAN), "utf8").replace(/^- \[ \] live:.*\n/m, "").replace("## Residuals\n", "## Residuals\n```\n- [ ] live: @ `e2e/fix.spec.ts` — an example · step 2\n```\n"));
    git(seed, ["commit", "-q", "-am", "a fenced example"]);
    git(seed, ["push", "-q", "origin", "anvil/fix"]);
    runScript(script, fenced.work, env(fenced));
    expect(log(fenced).some(l => l.includes("workflow run live-gate"))).toBe(false);

    const amplify = ciRepo([DECIDED], { extra: { "amplify/data/resource.ts": "x\n" } });
    dropLiveLine(amplify);
    runScript(script, amplify.work, env(amplify));
    expect(log(amplify)).toContain("workflow run live-gate.yml -f pr=7");

    const moved = ciRepo([DECIDED]);
    const mseed = join(moved.dir, "seed");
    git(mseed, ["checkout", "-q", "dev"]);
    write1(mseed, "amplify/data/handler.ts", "export const handler = 1;\n".repeat(20));
    git(mseed, ["add", "-A"]);
    git(mseed, ["commit", "-q", "-m", "handler"]);
    git(mseed, ["push", "-q", "origin", "dev"]);
    git(mseed, ["checkout", "-q", "anvil/fix"]);
    git(mseed, ["merge", "-q", "dev"]);
    mkdirSync(join(mseed, "lib"));
    git(mseed, ["mv", "amplify/data/handler.ts", "lib/handler.ts"]);
    git(mseed, ["commit", "-q", "-m", "move it out"]);
    git(mseed, ["push", "-q", "origin", "anvil/fix"]);
    dropLiveLine(moved);
    git(moved.work, ["fetch", "-q", "origin"]);
    runScript(script, moved.work, env(moved));
    expect(log(moved)).toContain("workflow run live-gate.yml -f pr=7");

    const broken = ciRepo([DECIDED]);
    dropLiveLine(broken);
    runScript(script, broken.work, env(broken, { TRIGGER: "(" }));
    expect(log(broken)).toContain("workflow run live-gate.yml -f pr=7");
    expect(readFileSync(join(broken.temp, "body.md"), "utf8")).toContain("verify.liveTrigger is not a valid extended regex");
  }, 30_000);

  it("marks the live-gate status as an error, and fails, when the live-gate cannot be dispatched", () => {
    const r = ciRepo([DECIDED]);
    greenGrade(r);
    const res = runScript(script, r.work, env(r, { GH_DISPATCH_FAIL: "1" }));
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("::error::could not dispatch live-gate.yml for #7");
    expect(log(r).at(-1)).toMatch(/^api -X POST repos\/o\/r\/statuses\/[0-9a-f]{40} -f state=error -f context=live-gate -f description=the graph could not dispatch the live-gate/);
  });

  it("records why a run stopped as a Step 0 escalation on the integration branch, creating it from the base when it is missing", () => {
    const r = ciRepo([DECIDED], { branch: false });
    const res = runScript(script, r.work, env(r, { WAVE: "1", PLAN_RESULT: "failure", PREPARE_RESULT: "skipped", INTEGRATE_RESULT: "skipped", PUBLISH_RESULT: "skipped" }));
    expect(res.status).toBe(1);
    const pushed = git(r.origin, ["show", `anvil/fix:${PLAN}`]);
    expect(openEscalations(pushed).map((e: { step: number; question: string }) => [e.step, e.question])).toEqual([[0, "The graph stopped in wave 1 before it recorded why: the plan job ended failure."]]);
    expect(git(r.origin, ["log", "-1", "--format=%s", "anvil/fix"])).toBe("report(fix): escalate why wave 1 stopped");
    expect(log(r)).toContain("issue edit 42 --add-label needs-decision");

    const prepare = ciRepo([DECIDED]);
    runScript(script, prepare.work, env(prepare, { PREPARE_RESULT: "failure", INTEGRATE_RESULT: "skipped", PUBLISH_RESULT: "skipped" }));
    expect(openEscalations(git(prepare.origin, ["show", `anvil/fix:${PLAN}`]))[0].question).toBe("The graph stopped in wave 2 before it recorded why: the prepare job ended failure.");
  });
});

describe("live-gate status for a dispatched run", () => {
  const wf = loadWorkflow<Workflow>("live-gate.yml");
  const step = wf.jobs.report.steps.find(s => s.name === "Publish the live-gate status on the deployed commit");

  it("posts the report job's outcome on the commit decide resolved, whenever decide chose to deploy", () => {
    expect(step?.if).toBe("${{ always() && github.event_name == 'workflow_dispatch' && needs.decide.result == 'success' && needs.decide.outputs.run == 'true' }}");
    expect(step?.env?.CHECKOUT).toBe("${{ needs.decide.outputs.checkout }}");
    expect(step?.env?.STATE).toBe("${{ steps.report.outcome == 'success' && 'success' || 'failure' }}");
    expect(wf.jobs.report.steps.find(s => s.name === "Report")?.id).toBe("report");
    const r = ciRepo([]);
    const sha = "a".repeat(40);
    const res = runScript(step?.run ?? "", r.work, { BIN: r.bin, GH_LOG: r.log, GH_TOKEN: "t", REPO: "o/r", CHECKOUT: sha, STATE: "failure", VERDICT: "", RUN_URL });
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(r.log, "utf8").trim()).toBe(`api -X POST repos/o/r/statuses/${sha} -f state=failure -f context=live-gate -f description=not reached (dispatched run) -f target_url=${RUN_URL}`);
    expect(step?.env?.PR).toBe("${{ needs.decide.outputs.pr }}");
    const forPr = runScript(step?.run ?? "", r.work, { BIN: r.bin, GH_LOG: join(r.dir, "pr.log"), GH_TOKEN: "t", REPO: "o/r", CHECKOUT: sha, STATE: "success", VERDICT: "PASS", PR: "12", RUN_URL });
    expect(forPr.status, forPr.stderr).toBe(0);
    expect(readFileSync(join(r.dir, "pr.log"), "utf8")).toContain("-f description=PASS (dispatched run for #12) ");
    const named = runScript(step?.run ?? "", r.work, { BIN: r.bin, GH_LOG: join(r.dir, "named.log"), GH_TOKEN: "t", REPO: "o/r", CHECKOUT: "anvil/fix", STATE: "success", VERDICT: "PASS", RUN_URL });
    expect(named.status).toBe(0);
    expect(existsSync(join(r.dir, "named.log"))).toBe(false);
  });
});

describe("decision-relay workflow", () => {
  const wf = loadWorkflow<Workflow>("decision-relay.yml");
  type LockedJob = Omit<Job, "needs"> & { needs?: string; concurrency?: unknown };
  const first = wf.jobs.relay as LockedJob;
  const job = wf.jobs.record as LockedJob;
  const stepRun = (name: string) => job.steps.find(s => s.name === name)?.run ?? "";

  it("triggers on issue comments only, from an owner, member or collaborator, and ends in an explicit gh workflow run", () => {
    expect(Object.keys(wf.on)).toEqual(["issue_comment"]);
    expect(wf.on.issue_comment.types).toEqual(["created"]);
    expect(first.if).toBe(`\${{ startsWith(github.event.comment.body, '/decide') && contains(fromJSON('["OWNER", "MEMBER", "COLLABORATOR"]'), github.event.comment.author_association) }}`);
    expect(wf.permissions).toEqual({ contents: "write", issues: "write", actions: "write" });
    expect(first.permissions).toEqual({ contents: "read", issues: "write" });
    expect(wf.concurrency).toBeUndefined();
    expect(first.concurrency).toEqual({ group: "decision-relay-${{ github.event.issue.number }}", "cancel-in-progress": false, queue: "max" });
    expect(job.needs).toBe("relay");
    expect(job.permissions).toEqual({ contents: "write", issues: "write", actions: "write" });
    expect(job.concurrency).toEqual({ group: "jig-graph-${{ needs.relay.outputs.plan }}", "cancel-in-progress": false, queue: "max" });
    const last = job.steps.at(-1)?.run ?? "";
    expect(last).toContain('gh workflow run anvil-graph.yml -f plan="$PLAN" -f base="$BASE" -f wave="$WAVE"');
    expect(stepRun("Record the decision on the integration branch")).toContain('node "$RUNNER_TEMP/pin/jig/bin/decide.mjs" --plan "$PLAN" --comment "$RUNNER_TEMP/comment.txt" --by "$ACTOR" "${log_args[@]}"');
    expect(stepRun("Pin jig/bin")).toContain(`git show "$GITHUB_SHA:jig.config.json" 2>/dev/null | jq -r '.factory.log // empty'`);
    expect(last).toContain("gh issue edit \"$ISSUE\" --add-label jig-overruled");
    for (const s of [...first.steps, ...job.steps]) if (s.run) expect(s.run).not.toMatch(/\$\{\{/);
  });

  const comment = (login: string, body: string, created_at = "2026-10-12T09:00:00Z") => ({ user: { login }, body, created_at });
  function relay(comments: object[], said: string, { escalations = [OPEN_CACHE], ...more }: { escalations?: string[] } & Record<string, unknown> = {}) {
    const r = ciRepo(escalations);
    const output = join(r.dir, "output");
    writeFileSync(output, "");
    const base = { BIN: r.bin, GH_LOG: r.log, GH_TOKEN: "t", REPO: "o/r", ISSUE: "42", ACTOR: "octocat", COMMENT_AT: "2026-10-12T10:00:00Z", GITHUB_OUTPUT: output, RUNNER_TEMP: r.temp, GH_COMMENTS: JSON.stringify(comments), ...(more as Record<string, string>) };
    const outputs = () => Object.fromEntries(readFileSync(output, "utf8").split("\n").filter(Boolean).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    const find = runScript(stepRun("Find the blocked report this answers"), r.work, { ...base, BODY: said });
    if (find.status !== 0) return { r, find };
    const o = outputs();
    const record = runScript(stepRun("Record the decision on the integration branch"), r.work, { ...base, BODY: said, PLAN: o.plan, BRANCH: o.branch });
    if (record.status !== 0) return { r, find, record };
    const d = outputs();
    expect(d.overruled).toBe("false");
    const next = runScript(stepRun("Ask the next question, or dispatch the run again"), r.work, { ...base, PLAN: o.plan, BRANCH: o.branch, BASE: o.base, WORKERS: o.workers, MAX_PARALLEL: o.max_parallel, STEP: d.step, WAVE: d.wave, REMAINING: d.remaining, OVERRULED: d.overruled, RUN_URL });
    return { r, find, record, next };
  }
  const MARKER = "<!-- jig:blocked plan=docs/plans/fix.md branch=anvil/fix base=dev workers=actions max_parallel=3 -->";
  const BOT = "github-actions[bot]";
  const log = (r: ReturnType<typeof ciRepo>) => readFileSync(r.log, "utf8").trim().split("\n");
  const gh = (r: ReturnType<typeof ciRepo>) => log(r).filter(l => !l.startsWith("api "));

  it("holds the same pin and find steps in both jobs, but for where the find step's BODY comes from", () => {
    const strip = (j: LockedJob, name: string) => JSON.stringify(j.steps.find(s => s.name === name) ?? null, (k, v) => (k === "BODY" ? undefined : v));
    for (const name of ["Pin jig/bin", "Find the blocked report this answers"]) {
      expect(strip(job, name), name).not.toBe("null");
      expect(strip(first, name), name).toBe(strip(job, name));
    }
    const body = (j: LockedJob, name: string) => j.steps.find(s => s.name === name)?.env?.BODY;
    expect(body(first, "Find the blocked report this answers")).toBe("${{ github.event.comment.body }}");
    expect(body(first, "Mark an overrule at once")).toBe("${{ github.event.comment.body }}");
    for (const name of ["Find the blocked report this answers", "Record the decision on the integration branch"]) {
      expect(body(job, name), name).toBe("${{ fromJSON(needs.relay.outputs.answer || toJSON(github.event.comment.body)) }}");
    }
  });

  it("lets an answer written before the question now open through, in either job, when it names its card", () => {
    for (const j of [first, job]) {
      for (const [said, refused] of [["/decide 2 A card:0123abcd-1 go", false], ["/decide 2 A\n(card 0123abcd-1)", false], ["/decide 2 A cards", true]] as const) {
        const r = ciRepo([OPEN_CACHE]);
        const output = join(r.dir, "output");
        writeFileSync(output, "");
        const find = runScript(j.steps.find(s => s.name === "Find the blocked report this answers")?.run ?? "", r.work, {
          BIN: r.bin, GH_LOG: r.log, GH_TOKEN: "t", REPO: "o/r", ISSUE: "42", ACTOR: "octocat", BODY: said, COMMENT_AT: "2026-10-12T10:00:00Z", GITHUB_OUTPUT: output, RUNNER_TEMP: r.temp,
          GH_COMMENTS: JSON.stringify([comment(BOT, MARKER, "2026-10-12T09:00:00Z"), comment(BOT, MARKER, "2026-10-12T10:30:00Z")]),
        });
        expect(find.status, said).toBe(refused ? 1 : 0);
        expect(gh(r).length, said).toBe(refused ? 1 : 0);
        expect(readFileSync(output, "utf8").includes("plan=docs/plans/fix.md\n"), said).toBe(!refused);
      }
    }
  });

  it("records the answer on anvil/<slug> and dispatches the graph again once nothing is open, reading only the bot's newest marker", () => {
    const { r, next } = relay([
      comment(BOT, "<!-- jig:blocked plan=docs/plans/old.md branch=anvil/old base=dev -->\nold"),
      comment(BOT, `${MARKER}\n**Decision needed — Step 2:** …`),
      comment("mallory", "<!-- jig:blocked plan=docs/plans/evil.md branch=anvil/evil base=main -->"),
      comment(BOT, "Recorded for Step 1."),
    ], "/decide 2 B use the warm one");
    expect(next?.status, next?.stderr).toBe(0);
    const plan = git(r.origin, ["show", `anvil/fix:${PLAN}`]);
    expect(plan).toContain("· status: decided B by octocat (");
    expect(plan).toContain("### Decision (Step 2) — Human: use the warm one");
    expect(git(r.origin, ["log", "-1", "--format=%s", "anvil/fix"])).toBe("decide(fix): Step 2, option B");
    expect(log(r).slice(0, 2)).toEqual(["api repos/o/r/collaborators/octocat/permission --jq .permission", expect.stringMatching(/^api repos\/o\/r\/issues\/42\/comments --paginate --jq /)]);
    expect(gh(r)).toEqual([
      "issue edit 42 --remove-label jig-overruled",
      "workflow run anvil-graph.yml -f plan=docs/plans/fix.md -f base=dev -f wave=2 -f workers=actions -f max_parallel=3",
      "issue edit 42 --remove-label needs-decision",
      `issue comment 42 --body Recorded B for Step 2, with your note: \`\`\` use the warm one \`\`\`. Wave 2 of \`docs/plans/fix.md\` is dispatched again ([relay run](${RUN_URL})).`,
    ]);
  });

  it("asks the next open question instead of dispatching while one remains", () => {
    const { r, next } = relay([comment(BOT, MARKER)], "/decide 2 A", { escalations: [OPEN_CACHE, OPEN_WAVE] });
    expect(next?.status, next?.stderr).toBe(0);
    expect(gh(r)).toEqual([`issue comment 42 --body-file ${r.temp}/body.md`]);
    expect(readFileSync(join(r.temp, "body.md"), "utf8")).toContain("**Decision needed — the run:** Merging origin/dev into anvil/fix stopped");
    const lines = readFileSync(join(r.temp, "body.md"), "utf8").split("\n");
    expect(lines[0]).toMatch(/^<!-- jig:blocked plan=docs\/plans\/fix\.md /);
    expect(lines.slice(1, 3)).toEqual(["Recorded A for Step 2.", ""]);
  });

  it("quotes the note back in a code span, so a mention, a link or a fence in it renders inert, and says when it was clipped", () => {
    const said = ["/decide 2 B ping @someone, see https://evil.example and #12", "```", "</code>", "", "x".repeat(2100)].join("\n");
    const { r, next } = relay([comment(BOT, MARKER)], said);
    expect(next?.status, next?.stderr).toBe(0);
    const posted = gh(r).at(-1) ?? "";
    const m = /^issue comment 42 --body Recorded B for Step 2, with your note: ``` (.*) ``` \(clipped at 2,000 characters\)\. Wave 2 of `docs\/plans\/fix\.md` is dispatched again/.exec(posted);
    expect(m, posted.slice(0, 300)).not.toBeNull();
    expect(m![1]).toMatch(/^ping @someone, see https:\/\/evil\.example and #12 \/ ''' \/ <\/code> \/ x+$/);
    expect(m![1]).not.toContain("```");
    expect([...m![1]].length).toBe(2000);
  });

  it("refuses an answer written before the question now open, so a queued repeat cannot answer the question that follows", () => {
    const { r, find } = relay([comment(BOT, MARKER, "2026-10-12T09:00:00Z"), comment(BOT, MARKER, "2026-10-12T10:30:00Z")], "/decide 2 A");
    expect(find.status).toBe(1);
    expect(gh(r)).toEqual(["issue comment 42 --body Not recorded: that answer was written before the question now open (asked 2026-10-12T10:30:00Z). Read it and answer again. To overrule an agent's answer, put that answer's `card:<sel>` right after the letter."]);
    expect(git(r.origin, ["show", `anvil/fix:${PLAN}`])).toContain("· status: open");
  });

  it("accepts a plan whose name ends in .MD, as the graph does", () => {
    const { find } = relay([comment(BOT, "<!-- jig:blocked plan=docs/plans/FIX.MD branch=anvil/FIX base=dev -->")], "/decide 2 A");
    expect(find.status, find.stdout).toBe(0);
  });

  it("refuses an answer from an account without write access", () => {
    const { r, find } = relay([comment(BOT, MARKER)], "/decide 2 A", { GH_PERMISSION: "read" });
    expect(find.status).toBe(1);
    expect(gh(r)).toEqual(["issue comment 42 --body Not recorded: `/decide` takes write access to this repository, and @octocat has 'read'."]);
    expect(git(r.origin, ["show", `anvil/fix:${PLAN}`])).toContain("· status: open");
  });

  it("refuses an answer posted through a GitHub App, as a cloud worker's comments are", () => {
    const env = job.steps.find(s => s.name === "Find the blocked report this answers")?.env ?? {};
    expect(env.VIA_APP_ID).toBe("${{ github.event.comment.performed_via_github_app.id }}");
    expect(env.VIA_APP).toBe("${{ github.event.comment.performed_via_github_app.name }}");
    const { r, find } = relay([comment(BOT, MARKER)], "/decide 2 A", { VIA_APP_ID: "1236702", VIA_APP: "Claude" });
    expect(find.status).toBe(1);
    expect(log(r)).toEqual(["issue comment 42 --body Not recorded: this `/decide` was posted through the Claude app, and a cloud worker posts through one too. Answer from your own account on GitHub."]);
    expect(git(r.origin, ["show", `anvil/fix:${PLAN}`])).toContain("· status: open");
  });

  it("replies instead of recording when there is no blocked report, the marker is forged, or the answer does not fit", () => {
    const none = relay([comment("mallory", MARKER)], "/decide 2 A");
    expect(none.find.status).toBe(1);
    expect(gh(none.r)).toEqual(["issue comment 42 --body Not recorded: this issue carries no blocked report from a graph run, so there is nothing for `/decide` to answer."]);

    const forged = relay([comment(BOT, "<!-- jig:blocked plan=docs/plans/fix.md branch=main base=dev -->")], "/decide 2 A");
    expect(forged.find.status).toBe(1);
    expect(forged.find.stdout).toContain("::error::the blocked report names plan 'docs/plans/fix.md', branch 'main'");

    const wrong = relay([comment(BOT, MARKER)], "/decide 2 Z");
    expect(wrong.record?.status).toBe(1);
    expect(gh(wrong.r).at(-1)).toBe("issue comment 42 --body Not recorded: Step 2's escalation offers A, B, C, D, E, not Z.");
    expect(git(wrong.r.origin, ["show", `anvil/fix:${PLAN}`])).toContain("· status: open");
  });

  it("says so, and keeps the needs-decision label, when the dispatch fails after the answer is recorded", () => {
    const { r, next } = relay([comment(BOT, MARKER)], "/decide 2 A", { GH_DISPATCH_FAIL: "1" });
    expect(next?.status).toBe(1);
    expect(gh(r)).toEqual([
      "issue edit 42 --remove-label jig-overruled",
      "workflow run anvil-graph.yml -f plan=docs/plans/fix.md -f base=dev -f wave=2 -f workers=actions -f max_parallel=3",
      `issue comment 42 --body Recorded for Step 2, but dispatching wave 2 failed ([relay run](${RUN_URL})). Dispatch anvil-graph.yml by hand with plan \`docs/plans/fix.md\` and wave 2.`,
    ]);
  });
});

describe("the graph's workers", () => {
  it("never run the sequential loop's end-of-run live gate: the graph dispatches live-gate per pull request instead", () => {
    const step = loadWorkflow<Workflow>("anvil-step.yml");
    const runs = Object.values(step.jobs).flatMap(j => j.steps.map(s => s.run ?? "")).filter(r => r.includes('"$DRIVER"'));
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) expect(run).not.toMatch(/--(?:live-gate|force-gate|synth-gate|force-synth)\b/);
  });
});
