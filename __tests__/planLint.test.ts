import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MAX_STEPS,
  expandBraces,
  filePaths,
  lenientStepList,
  lintPlan,
  parseDodLine,
  pathsOverlap,
  wholeTreeVerb,
} from "@/jig/bin/plan-lint.mjs";
import { HOST, JIG } from "./paths";

const LINT = join(JIG, "bin/plan-lint.mjs");
const PLANS = join(JIG, "__tests__/fixtures/plans");
const tmpRoot = mkdtempSync(join(tmpdir(), "plan-lint-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

type Finding = { rule: string; line: number; message: string };

function run(args: string[], cwd = HOST) {
  const res = spawnSync(process.execPath, [LINT, ...args], { cwd, encoding: "utf8" });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function lintFixture(name: string, opts: { legacy?: boolean; maxSteps?: number } = {}): Finding[] {
  return lintPlan(readFileSync(join(PLANS, name), "utf8"), { root: HOST, ...opts }).findings;
}

const rules = (findings: Finding[]) => [...new Set(findings.map(f => f.rule))].sort();

describe("plan-lint fixtures", () => {
  it("passes the valid fixture: every kind, a fenced chapter example, parallel steps, a shared path along an edge", () => {
    expect(lintFixture("valid.md")).toEqual([]);
  });

  it.each([
    ["fail-no-value-spec.md", ["dod"], /no `value:` or `spec:` line/],
    ["fail-step-owns-no-line.md", ["dod-step"], /Step 3 owns no DoD line/],
    ["fail-live-path.md", ["live-path"], /e2e\/missing\.spec\.ts` is not a file in the repository/],
    ["fail-human-task.md", ["human-task"], /names A7/],
    ["fail-depends-unknown.md", ["depends-on"], /depends on Step 5, which does not exist/],
    ["fail-cycle.md", ["dag"], /Step 1 → Step 3 → Step 1/],
    ["fail-overlap.md", ["files-overlap"], /Step 2 and Step 3 .* `package\.json`/],
    ["fail-overlap-glob.md", ["files-overlap"], /parse\/\*\.md ~ tool\/__tests__\/fixtures\/parse\/extra\.md/],
    ["fail-attended-order.md", ["chapters"], /Attended follow-up \(human\)` must come before `## Open risks/],
    ["fail-escalations-order.md", ["chapters"], /`## Escalations` must come before `## Residuals`/],
    ["fail-missing-chapters.md", ["chapters"], /missing `## Open risks \/ assumptions`/],
    ["fail-step-lookalike.md", ["step-headings"], /### Step 4 — a residual/],
    ["fail-attended-links.md", ["attended"], /points at A3/],
  ])("%s is refused", (name, expectedRules, message) => {
    const findings = lintFixture(name);
    expect(rules(findings)).toEqual(expectedRules);
    expect(findings.map(f => f.message).join("\n")).toMatch(message);
  });

  it("refuses orchestration chapters out of order and anything after them", () => {
    const messages = lintFixture("fail-chapter-order.md").map(f => f.message);
    expect(messages).toContain("`## Residuals` must come before `## Autonomous Decisions …`");
    expect(messages.some(m => m.includes("must be the last two chapters"))).toBe(true);
  });

  it("counts a fenced `### Step` lookalike, because the orchestrator's grep does", () => {
    const lines = lintFixture("fail-step-lookalike.md").map(f => f.message);
    expect(lines.some(m => m.includes("### Step 9 — a fenced lookalike"))).toBe(true);
  });

  it("refuses malformed and non-contiguous step headings", () => {
    const messages = lintFixture("fail-headings.md").map(f => f.message);
    expect(messages).toContain("step heading must be `### Step N — Title` (optionally `✅ DONE (YYYY-MM-DD)`): ### Step 2: Parser");
    expect(messages).toContain("steps must be numbered contiguously from 1: expected Step 2, found Step 4");
  });

  it("refuses whole-tree verbs on value and spec lines", () => {
    const findings = lintFixture("fail-whole-tree.md");
    expect(rules(findings)).toEqual(["whole-tree"]);
    expect(findings.map(f => f.message.match(/verb `([^`]+)`/)?.[1])).toEqual([
      "npm run build",
      "npx tsc --noEmit",
      "npx vitest run",
      "npm run test:run",
    ]);
  });

  it("reports every off-grammar DoD line with its line number", () => {
    const findings = lintFixture("fail-dod-grammar.md");
    expect(rules(findings)).toEqual(["dod-grammar", "dod-step"]);
    expect(findings).toHaveLength(8);
    expect(findings.every(f => f.line >= 18 && f.line <= 25)).toBe(true);
  });

  it("refuses prose in Depends on, and a step without Depends on or Files", () => {
    const messages = lintFixture("fail-depends-grammar.md").map(f => f.message);
    expect(messages).toContain("Step 2 **Depends on** must be `none` or `Step a, Step b`, found: Steps 1 (after the skeleton lands)");
    expect(messages).toContain("Step 3 has no `- **Depends on**: none | Step a, Step b` field");
    expect(messages).toContain("Step 3 has no `- **Files**:` field");
  });

  it("requires the DoD unless --legacy, and applies every other rule under --legacy", () => {
    expect(rules(lintFixture("legacy.md"))).toEqual(["dod"]);
    expect(lintFixture("legacy.md", { legacy: true })).toEqual([]);
    const text = readFileSync(join(PLANS, "legacy.md"), "utf8").replace("- **Depends on**: none", "- **Depends on**: Step 3");
    expect(rules(lintPlan(text, { root: HOST, legacy: true }).findings)).toEqual(["dag"]);
  });

  it("caps the step count at plan.maxSteps", () => {
    expect(lintFixture("valid.md", { maxSteps: 3 })).toEqual([]);
    const findings = lintFixture("valid.md", { maxSteps: 2 });
    expect(rules(findings)).toEqual(["max-steps"]);
    expect(findings[0].message).toBe("3 steps exceed plan.maxSteps (2) — split the plan");
  });
});

describe("plan-lint input shapes", () => {
  const valid = () => readFileSync(join(PLANS, "valid.md"), "utf8");

  it("reads CRLF plans like LF plans", () => {
    expect(lintPlan(valid().replace(/\n/g, "\r\n"), { root: HOST }).findings).toEqual([]);
  });

  it("refuses a duplicate chapter", () => {
    const text = valid().replace("## Escalations\n", "## Open risks / assumptions\n- again\n\n## Escalations\n");
    expect(lintPlan(text, { root: HOST }).findings.map(f => f.message)).toEqual([expect.stringMatching(/^duplicate chapter `## Open risks/)]);
  });

  it("keeps a three-backtick line inside a four-backtick fence as fence content", () => {
    const text = valid().replace("## Open risks / assumptions\n- none\n", "## Open risks / assumptions\n- none\n\n````markdown\n```\n## Residuals\n```\n````\n");
    expect(lintPlan(text, { root: HOST }).findings).toEqual([]);
  });

  it("refuses DoD items that are not column-0 `- [ ]` lines", () => {
    const text = valid().replace("- [ ] human: A1", "* [ ] value: `true` ⇒ `x` — star bullet · step 1\n  - [ ] value: `true` — indented · step 1\n1. [ ] value: `true` ⇒ `x` — numbered · step 1\n- [ ] human: A1");
    const findings = lintPlan(text, { root: HOST }).findings;
    expect(findings.map(f => f.rule)).toEqual(["dod-grammar", "dod-grammar", "dod-grammar"]);
  });

  it("refuses a dependency on a later step", () => {
    const text = valid().replace("- **Depends on**: none", "- **Depends on**: Step 2").replace("### Step 2 — Parser\n- **Objective**: parse input.\n- **Files**: `tool/parse.mjs` (🟢), `tool/__tests__/{parse,grammar}.test.ts` (🟢),\n  `tool/__tests__/fixtures/parse/*.md` (🟢)\n- **Depends on**: Step 1", "### Step 2 — Parser\n- **Objective**: parse input.\n- **Files**: `tool/parse.mjs` (🟢), `tool/__tests__/{parse,grammar}.test.ts` (🟢),\n  `tool/__tests__/fixtures/parse/*.md` (🟢)\n- **Depends on**: none");
    expect(lintPlan(text, { root: HOST }).findings.map(f => f.message)).toContainEqual(expect.stringMatching(/Step 1 depends on the later Step 2/));
  });

  it("reads `Verifies: Steps a, b` so an unlinked step is still caught", () => {
    const text = valid().replace("- **Verifies**: Step 2\n", "- **Verifies**: Steps 2, 3\n");
    expect(lintPlan(text, { root: HOST }).findings.map(f => f.message)).toEqual(["A1 verifies Step 3, but Step 3 has no `**Attended follow-up**: A1` pointer"]);
  });

  it("refuses a live: path that is a directory", () => {
    const text = valid().replace("@ `e2e/smoke.spec.ts`", "@ `e2e`");
    expect(lintPlan(text, { root: HOST }).findings.map(f => f.rule)).toEqual(["live-path"]);
  });

  const chain = (count: number) => {
    const steps = Array.from({ length: count }, (_, i) => `### Step ${i + 1} — S${i + 1}\n- **Files**: \`f${i + 1}.ts\`\n- **Depends on**: ${i ? `Step ${i}` : "none"}\n`).join("\n");
    const dod = Array.from({ length: count }, (_, i) => `- [ ] spec: \`npx vitest run t${i + 1}.test.ts\` @ \`t${i + 1}.test.ts\` — x · step ${i + 1}`).join("\n");
    return `# P\n\n## Definition of Done\n${dod}\n\n## Phased steps\n${steps}\n## Open risks / assumptions\n\n## Residuals\n\n## Autonomous Decisions (taken during unattended implementation)\n`;
  };
  const freshRoot = (name: string, config?: object) => {
    const root = join(tmpRoot, name);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    if (config) writeFileSync(join(root, "jig.config.json"), JSON.stringify(config));
    return root;
  };
  const messages = (text: string, root: string) => lintPlan(text, { root }).findings.map(f => f.message);

  it("defaults to 16 steps when the root has no jig.config.json", () => {
    const root = freshRoot("no-config");
    expect(DEFAULT_MAX_STEPS).toBe(16);
    expect(messages(chain(16), root)).toEqual([]);
    expect(messages(chain(17), root)).toEqual(["17 steps exceed plan.maxSteps (16) — split the plan"]);
  });

  it("honours plan.maxSteps from the root's jig.config.json", () => {
    const root = freshRoot("configured-cap", { plan: { maxSteps: 5 } });
    expect(messages(chain(5), root)).toEqual([]);
    expect(messages(chain(6), root)).toEqual(["6 steps exceed plan.maxSteps (5) — split the plan"]);
  });
});

describe("plan-lint grammar helpers", () => {
  it("parses each DoD kind", () => {
    expect(parseDodLine("- [ ] value: `node x.mjs` ⇒ `OK` — runs · step 2")).toEqual({ kind: "value", command: "node x.mjs", expected: "OK", why: "runs", step: 2 });
    expect(parseDodLine("- [x] spec: `npx vitest run a.test.ts` @ `a.test.ts` — pinned · step 1")).toMatchObject({ kind: "spec", path: "a.test.ts", step: 1 });
    expect(parseDodLine("- [ ] live: @ `e2e/a.spec.ts` — loads · step 3")).toEqual({ kind: "live", path: "e2e/a.spec.ts", why: "loads", step: 3 });
    expect(parseDodLine("- [ ] human: A2 — someone looks")).toEqual({ kind: "human", task: "A2", why: "someone looks" });
    expect(parseDodLine("- [ ] presence: `test -f a` — exists · step 1")).toMatchObject({ kind: "presence", command: "test -f a" });
    expect(parseDodLine("- [ ] regression: `bash -n a.sh` ⇒ `` — x · step 1")).toHaveProperty("error");
    expect(parseDodLine("- [ ] spec: `npx vitest run a.test.ts` @ `b.test.ts` — wrong witness · step 1")).toMatchObject({ error: expect.stringMatching(/must run the file it names/) });
  });

  it.each([
    ["npm run build", "npm run build"],
    ["npx tsc --noEmit", "npx tsc --noEmit"],
    ["cd . && tsc --noEmit --pretty false", "npx tsc --noEmit"],
    ["npx vitest run", "npx vitest run"],
    ["CI=1 npx vitest run --reporter dot", "npx vitest run"],
    ["npm test", "npm test"],
    ["npm run test:run -- --silent", "npm run test:run"],
    ["npm run test:coverage", "npm run test:coverage"],
    ["npx vitest run -t parses", "npx vitest run"],
    ["(npm run build)", "npm run build"],
    ["bash -c 'npm run build && echo ok'", "npm run build"],
    ["npx vitest run 2>&1", "npx vitest run"],
    ["npx vitest run > out.txt", "npx vitest run"],
    ["npx vitest run --bail 1 --maxWorkers 2", "npx vitest run"],
    ["npx -y vitest run", "npx vitest run"],
    ["npx --yes tsc --noEmit", "npx tsc --noEmit"],
    ["npx tsc --noEmit -p tsconfig.json", "npx tsc --noEmit"],
    ["npx vitest run --config vitest.config.ts", "npx vitest run"],
    ["npx vitest run &> out/log", "npx vitest run"],
  ])("`%s` is the whole-tree verb `%s`", (command, verb) => {
    expect(wholeTreeVerb(command)).toBe(verb);
  });

  it.each([
    "npx vitest run jig/__tests__/planLint.test.ts",
    "npx vitest run --reporter dot jig/__tests__",
    "npx tsc -p e2e/tsconfig.json",
    "cd amplify && npx tsc -p tsconfig.json --noEmit",
    "node jig/bin/plan-lint.mjs docs/plans/x.md --format=verdict",
    "npm run sync:jig:check",
    "npm run test:run -- jig/__tests__/planLint.test.ts",
    "npm test -- a.test.ts",
    "npx vitest run -t parses jig/__tests__/planLint.test.ts",
    "npx vitest run jig/__tests__/planLint.test.ts 2>&1 | tail -5",
    "npx vitest run 2>&1 jig/__tests__/planLint.test.ts",
    "npx vitest run planLint",
    "cd amplify && npx tsc --noEmit",
    'cd "$(git rev-parse --show-toplevel)/amplify" && npx tsc -p tsconfig.json',
  ])("`%s` is a targeted command", command => {
    expect(wholeTreeVerb(command)).toBeNull();
  });

  it("reads Files paths outside parentheses only, expanding braces", () => {
    expect(
      filePaths(
        "`jig/bin/a.mjs` (🟢 — renders `scripts/ci/a.yml`, see `docs/x.md`), `jig/agents/{code-review,forge-review}.md` (🟡), `jig.config.json` (🟡 — `{ ci: { outputDir } }`), `./b.sh:10-20`",
      ),
    ).toEqual(["jig/bin/a.mjs", "jig/agents/code-review.md", "jig/agents/forge-review.md", "jig.config.json", "b.sh"]);
    expect(expandBraces("a/{b,c/{d,e}}.md")).toEqual(["a/b.md", "a/c/d.md", "a/c/e.md"]);
  });

  it("matches overlapping paths and patterns", () => {
    expect(pathsOverlap("package.json", "package.json")).toBe(true);
    expect(pathsOverlap("jig/ci/", "jig/ci/dod-checks.yml")).toBe(true);
    expect(pathsOverlap("amplify/functions/x/**", "amplify/functions/x/lib/a.ts")).toBe(true);
    expect(pathsOverlap("jig/evals/headless-red-dod/…", "jig/evals/headless-red-dod/prompt.md")).toBe(true);
    expect(pathsOverlap(".jig/fragments/<slug>/s<N>/a.md", ".jig/fragments/x/s3/a.md")).toBe(true);
    expect(pathsOverlap("docs/*.md", "docs/plans/a.md")).toBe(false);
    expect(pathsOverlap("jig/__tests__/fixtures/plans/*.md", "jig/__tests__/fixtures/evidence/")).toBe(false);
    expect(pathsOverlap("jig/bin/a.mjs", "jig/bin/b.mjs")).toBe(false);
    expect(pathsOverlap("docs/ops", "docs/ops/x.md")).toBe(true);
    expect(pathsOverlap("docs/ops", "docs/ops-notes.md")).toBe(false);
  });

  it("reads legacy Depends on prose leniently so one finding does not cascade", () => {
    expect(lenientStepList("Steps 10, 11")).toEqual([10, 11]);
    expect(lenientStepList("Steps 6–8")).toEqual([6, 7, 8]);
    expect(lenientStepList("Step 1; Train 2 Step 5 (see Step 9)")).toEqual([1]);
  });
});

describe("plan-lint CLI", () => {
  it("prints PLAN_REFUSED, findings with line numbers, and exits 1", () => {
    const verdict = run([join(PLANS, "fail-cycle.md"), "--root", HOST, "--format=verdict"]);
    expect(verdict.status).toBe(1);
    expect(verdict.stdout.trim()).toBe("PLAN_REFUSED");
    expect(verdict.stderr).toMatch(/fail-cycle\.md:\d+: \[dag\] dependency cycle/);

    const json = run([join(PLANS, "fail-overlap.md"), "--root", HOST, "--format=json"]);
    expect(json.status).toBe(1);
    const body = JSON.parse(json.stdout);
    expect(body.verdict).toBe("PLAN_REFUSED");
    expect(body.findings).toEqual([expect.objectContaining({ rule: "files-overlap", line: expect.any(Number) })]);
  });

  it("reads plan.maxSteps from jig.config.json under --root", () => {
    const root = join(tmpRoot, "cap");
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, "e2e"), { recursive: true });
    writeFileSync(join(root, "e2e/smoke.spec.ts"), "");
    copyFileSync(join(PLANS, "valid.md"), join(root, "plan.md"));
    writeFileSync(join(root, "jig.config.json"), JSON.stringify({ plan: { maxSteps: 2 } }));
    const res = run(["plan.md", "--root", root, "--format=json"], root);
    expect(res.status).toBe(1);
    expect(JSON.parse(res.stdout).findings.map((f: Finding) => f.rule)).toEqual(["max-steps"]);

    writeFileSync(join(root, "jig.config.json"), "{ not json");
    const broken = run(["plan.md", "--root", root, "--format=verdict"], root);
    expect(broken.status).toBe(2);
    expect(broken.stdout.trim()).toBe("PLAN_ERROR");
  });

  it("finds the repo root from the plan when run from another directory", () => {
    const root = join(tmpRoot, "found");
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, "e2e"), { recursive: true });
    mkdirSync(join(root, "docs/plans"), { recursive: true });
    writeFileSync(join(root, "e2e/smoke.spec.ts"), "");
    writeFileSync(join(root, "jig.config.json"), "{}");
    copyFileSync(join(PLANS, "valid.md"), join(root, "docs/plans/valid.md"));
    const res = run([join(root, "docs/plans/valid.md"), "--format=verdict"], join(JIG, "bin"));
    expect(res.stdout.trim()).toBe("PLAN_OK");
  });

  it("prints a PLAN_ERROR body under --format=json when the plan cannot be read", () => {
    const res = run(["docs/plans/does-not-exist.md", "--format=json"]);
    expect(res.status).toBe(2);
    expect(JSON.parse(res.stdout)).toMatchObject({ verdict: "PLAN_ERROR", error: expect.stringMatching(/not found/) });
  });

  it("exits 2 on usage errors and a missing plan", () => {
    expect(run([]).status).toBe(2);
    expect(run(["a.md", "b.md"]).status).toBe(2);
    expect(run(["--format=yaml", "a.md"]).status).toBe(2);
    const missing = run(["docs/plans/does-not-exist.md"]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toMatch(/not found/);
  });
});
