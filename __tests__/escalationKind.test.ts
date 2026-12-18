import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ESCALATION_KINDS, decide, parseEntryText, parseEscalations } from "@/jig/bin/decide.mjs";
import { main as fragmentsMain } from "@/jig/bin/fragments.mjs";
import { checkedEscalations, escalateGrade, escalationEntry, escalationFragment, gradeEscalations, integrate } from "@/jig/bin/integrate.mjs";
import { buildReport, stoppedEntry } from "@/jig/bin/report.mjs";

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-kind-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const PLAN = "docs/plans/look.md";
const NOTE = "docs/reviews/design-rounds/look/README.md";
const HEAD = "- **(Step 1)** Which design direction should the build follow? · options: A — Quiet; B — Dense · default: B · consequence: the later steps wait";
const ask = (kind: string | null, see: string | null = null) => `${HEAD}${kind === null ? "" : ` · kind: ${kind}`}${see === null ? "" : ` · see: ${see}`} · status: open`;

const fixturePlan = (escalations: string[] = []) => `# Implementation Plan: Pick a look

**Slug**: look | **Issue**: #7

## Goal

Pick a look before the build.

## Definition of Done

- [ ] value: \`cat src/one.txt\` ⇒ \`one\` — step one landed · step 1

## Phased steps

### Step 1 — Design
- **Files**: \`src/one.txt\` (🟢)
- **Depends on**: none

### Step 2 — Build
- **Files**: \`src/two.txt\` (🟢)
- **Depends on**: Step 1

## Open risks / assumptions
- none
${escalations.length ? `\n## Escalations\n\n${escalations.join("\n")}\n` : ""}
## Residuals
- none

## Autonomous Decisions (taken during unattended implementation)
Seeded empty.
`;

function write(root: string, files: Record<string, string>) {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
}

let n = 0;
function fixtureRoot(files: Record<string, string>) {
  const root = join(tmpRoot, `root${++n}`);
  write(root, files);
  return root;
}

const fold = (root: string) => {
  const err: string[] = [];
  const code = fragmentsMain(["fold", "--plan", PLAN, "--step", "1", "--root", root, "--date", "2026-11-06"], { out: () => {}, err: (s: string) => err.push(s), escalations: checkedEscalations });
  return { code, err: err.join("\n") };
};

type Blocked = { kind: string; body: string; question: { step: number; consequence: string; kind: string | null } | null };
const blocked = (root: string) =>
  buildReport(readFileSync(join(root, PLAN), "utf8"), { root, plan: PLAN, base: "dev", workers: "actions", maxParallel: "2", runUrl: null }) as unknown as Blocked;

describe("escalations: the kind: field", () => {
  it("is peeled between consequence and see, for each of the four kinds", () => {
    expect(ESCALATION_KINDS).toEqual(["infra", "conflict", "dod-red", "question"]);
    for (const kind of ESCALATION_KINDS) {
      const [parsed] = parseEscalations(fixturePlan([ask(kind, NOTE)]));
      expect(parsed, kind).toMatchObject({ question: "Which design direction should the build follow?", consequence: "the later steps wait", kind, see: NOTE, default: "B", open: true });
      expect(parsed.options.map((o: { letter: string }) => o.letter), kind).toEqual(["A", "B"]);
    }
    expect(parseEscalations(fixturePlan([ask("infra")]))[0]).toMatchObject({ kind: "infra", see: null, consequence: "the later steps wait" });
  });

  it("is absent, not null, when the line carries none", () => {
    const parsed = parseEntryText("Q? · options: A — a · default: A · consequence: c · see: docs/x.md · status: open");
    expect("kind" in parsed).toBe(false);
    expect(parsed).toMatchObject({ consequence: "c", see: "docs/x.md" });
  });

  it("leaves an unknown value in the consequence, and the property absent", () => {
    for (const value of ["whatever", "Infra", "infra later", "", "question · more"]) {
      const parsed = parseEntryText(`Q? · options: A — a · default: A · consequence: c · kind: ${value} · status: open`);
      expect("kind" in parsed, value).toBe(false);
      expect(parsed.consequence, value).toBe(`c · kind: ${value}`.trim());
    }
    const withSee = parseEntryText(`Q? · options: A — a · default: A · consequence: c · kind: whatever · see: docs/x.md · status: open`);
    expect(withSee).toMatchObject({ consequence: "c · kind: whatever", see: "docs/x.md" });
    expect("kind" in withSee).toBe(false);
  });

  it("still yields both when see: is written before kind:", () => {
    const parsed = parseEntryText("Q? · options: A — a; B — b · default: A · consequence: c · see: docs/x.md · kind: question · status: open");
    expect(parsed).toMatchObject({ question: "Q?", consequence: "c", kind: "question", see: "docs/x.md", status: "open", open: true });
  });

  it("leaves a ' · kind: ' inside free text where it is", () => {
    const inQuestion = parseEntryText("Is · kind: infra the right label? · options: A — yes · default: A · consequence: c · status: open");
    expect(inQuestion).toMatchObject({ question: "Is · kind: infra the right label?", consequence: "c", see: null });
    expect("kind" in inQuestion).toBe(false);
    expect(parseEntryText("Is · kind: infra the right label? · options: A — yes · default: A · consequence: c · kind: conflict · status: open")).toMatchObject({ question: "Is · kind: infra the right label?", consequence: "c", kind: "conflict" });
    const inConsequence = parseEntryText("Q? · options: A — a · default: A · consequence: the · kind: infra · label stays · status: open");
    expect(inConsequence.consequence).toBe("the · kind: infra · label stays");
    expect("kind" in inConsequence).toBe(false);
    const [graded] = gradeEscalations({ verdict: "DOD_RED", lines: [{ line: 7, step: 1, kind: "value", status: "RED", command: "cat x", got: "hello · kind: infra" }] }, { owner: 1, waveName: "wave 1", branch: "anvil/look", redispatch: "re-dispatch wave 1" });
    const [parsed] = parseEscalations(fixturePlan([graded]));
    expect(parsed.kind).toBe("dod-red");
    expect(parsed.question).toContain("got: hello · kind: infra).");
  });

  it("is written by escalationEntry only when given, before see:, so five- and six-argument calls keep their output", () => {
    const args = [1, "Which design direction should the build follow?", ["A — Quiet", "B — Dense"], "B", "the later steps wait"] as const;
    expect(escalationEntry(...args)).toBe(ask(null));
    expect(escalationEntry(...args, NOTE)).toBe(ask(null, NOTE));
    expect(escalationEntry(...args, null, "infra")).toBe(ask("infra"));
    expect(escalationEntry(...args, NOTE, "conflict")).toBe(ask("conflict", NOTE));
  });

  it("is carried by escalationFragment only when present, and a worker's question is always rewritten to question", () => {
    const plan = fixturePlan();
    const exists = (rel: string) => rel === NOTE;
    expect(escalationFragment(`${ask(null)}\n`, plan, 1).entries[0]).not.toHaveProperty("kind");
    expect(escalationFragment(`${ask("infra", NOTE)}\n`, plan, 1, () => true).entries[0]).toMatchObject({ kind: "infra", see: NOTE });
    for (const kind of [null, "infra", "dod-red", "question"]) {
      expect(checkedEscalations(`${ask(kind, NOTE)}\n`, plan, 1, exists), String(kind)).toEqual({ body: `${ask("question", NOTE)}\n`, entries: [ask("question", NOTE)], problem: null });
    }
  });

  it("is set by integrate on the grade's escalations and the report's Step 0 entry", () => {
    const words = { owner: 2, waveName: "wave 2", branch: "anvil/look", redispatch: "re-dispatch wave 2" };
    const red = (count: number) => ({ verdict: "DOD_RED", lines: Array.from({ length: count }, (_, i) => ({ line: i + 1, step: 2, kind: "value", status: "RED", command: "x", got: "y" })) });
    const entries = gradeEscalations(red(22), words);
    expect(entries).toHaveLength(21);
    for (const entry of entries) expect(parseEscalations(fixturePlan([entry]))[0].kind).toBe("dod-red");
    const stopped = stoppedEntry("the integrate job ended failure", { wave: 2, runUrl: null });
    expect(stopped).toMatch(/ · consequence: nothing runs until wave 2 is dispatched again · kind: infra · status: open$/);
    expect(parseEscalations(fixturePlan([stopped]))[0]).toMatchObject({ step: 0, kind: "infra", consequence: "nothing runs until wave 2 is dispatched again" });
  });

  it("survives the fold through fragments.mjs as question, whatever kind the worker wrote", () => {
    const root = fixtureRoot({ [PLAN]: fixturePlan(), [NOTE]: "# x\n", ".jig/fragments/look/s1/escalations.md": `${ask("infra", NOTE)}\n` });
    expect(fold(root)).toEqual({ code: 0, err: "" });
    const plan = readFileSync(join(root, PLAN), "utf8");
    expect(plan).toContain(`## Escalations\n\n${ask("question", NOTE)}\n`);
    expect(plan).not.toContain("kind: infra");
    expect(parseEscalations(plan)[0]).toMatchObject({ kind: "question", see: NOTE });
  });

  it("survives decide: the closed entry keeps kind:, and the decision does not carry it", () => {
    const text = fixturePlan([ask("conflict", NOTE)]);
    const { text: after, decision } = decide(text, { step: 1, option: "a", by: "m", date: "2026-11-06" });
    expect(after).toContain(`${HEAD} · kind: conflict · see: ${NOTE} · status: decided A by m (2026-11-06)`);
    expect(parseEscalations(after)[0]).toMatchObject({ kind: "conflict", see: NOTE, open: false, consequence: "the later steps wait" });
    expect(decision).not.toContain("kind:");
  });

  it("is rendered in the blocked report's question, never as the report's own kind, and kept out of the consequence", () => {
    const root = fixtureRoot({ [PLAN]: fixturePlan([ask("infra")]) });
    const report = blocked(root);
    expect(report.kind).toBe("blocked");
    expect(report.question).toMatchObject({ step: 1, consequence: "the later steps wait", kind: "infra" });
    expect(report.body).toContain("**Until you answer:** the later steps wait.");
    expect(report.body).not.toContain("kind: infra");
    const none = blocked(fixtureRoot({ [PLAN]: fixturePlan([ask(null)]) }));
    expect(none.question?.kind).toBeNull();
    expect(none.kind).toBe("blocked");
  });
});

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };

function sh(cwd: string, args: string[]) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

function integrationRepo(worker: Record<string, string>, decision: string | null, integrated: Record<string, string> = {}) {
  const dir = join(tmpRoot, `repo${++n}`);
  const work = join(dir, "work");
  mkdirSync(dir, { recursive: true });
  sh(dir, ["init", "-q", "--bare", join(dir, "origin.git")]);
  sh(dir, ["init", "-q", work]);
  sh(work, ["checkout", "-q", "-b", "anvil/look"]);
  write(work, { [PLAN]: fixturePlan(), "src/shared.txt": "base\n" });
  sh(work, ["add", "-A"]);
  sh(work, ["commit", "-q", "-m", "base"]);
  sh(work, ["remote", "add", "origin", join(dir, "origin.git")]);
  sh(work, ["push", "-q", "origin", "anvil/look"]);
  sh(work, ["checkout", "-q", "-b", "anvil/look-s1"]);
  write(work, worker);
  sh(work, ["add", "-A"]);
  sh(work, ["commit", "-q", "-m", "step 1"]);
  sh(work, ["push", "-q", "origin", "anvil/look-s1"]);
  sh(work, ["checkout", "-q", "anvil/look"]);
  sh(work, ["branch", "-q", "-D", "anvil/look-s1"]);
  if (Object.keys(integrated).length) {
    write(work, integrated);
    sh(work, ["commit", "-q", "-am", "moved on"]);
  }
  const records = join(dir, "records");
  mkdirSync(records, { recursive: true });
  if (decision !== null) write(records, { "anvil-step-1/look/dod/step-1.json": JSON.stringify({ termination: { decision } }) });
  return { work, records };
}

type Integrated = { verdict: string; stamped: number[]; asked: string[]; escalations: string[]; steps: { status: string }[] };
const integrateStep = (work: string, records: string, result: string) =>
  integrate({ root: work, plan: PLAN, steps: [1], results: { 1: result }, records, wave: 1, grade: false, date: "2026-11-06" }) as unknown as Promise<Integrated>;
const kindOf = (entry: string) => parseEscalations(fixturePlan([entry]))[0].kind;

describe("escalations: kind: through integrate.mjs", () => {
  it("writes infra for a step that did not finish and left no question", async () => {
    const { work, records } = integrationRepo({ "src/one.txt": "one\n" }, null);
    const report = await integrateStep(work, records, "failure");
    expect(report.escalations).toHaveLength(1);
    expect(report.escalations[0]).toContain("Step 1 did not finish in wave 1");
    expect(kindOf(report.escalations[0])).toBe("infra");
  });

  it("writes conflict for a merge that stopped", async () => {
    const { work, records } = integrationRepo({ "src/shared.txt": "worker\n" }, "done", { "src/shared.txt": "integrated\n" });
    const report = await integrateStep(work, records, "success");
    expect(report.steps[0].status).toBe("conflict");
    expect(report.escalations[0]).toContain("Merging anvil/look-s1 into anvil/look stopped");
    expect(kindOf(report.escalations[0])).toBe("conflict");
  });

  it("asks a stopped worker's question as question, whatever kind it wrote", async () => {
    const { work, records } = integrationRepo({ [NOTE]: "# x\n", ".jig/fragments/look/s1/escalations.md": `${ask("infra", NOTE)}\n` }, "blocked");
    const report = await integrateStep(work, records, "success");
    expect(report.escalations).toEqual([`${HEAD.replace("follow?", "follow? (The worker stopped: its record's termination decision is 'blocked'.)")} · kind: question · see: ${NOTE} · status: open`]);
  });

  it("folds a merged step's question as question, whatever kind it wrote", async () => {
    const { work, records } = integrationRepo({ "src/one.txt": "one\n", [NOTE]: "# x\n", ".jig/fragments/look/s1/escalations.md": `${ask("dod-red", NOTE)}\n` }, "done");
    const report = await integrateStep(work, records, "success");
    expect(report.stamped).toEqual([1]);
    expect(report.asked).toEqual([ask("question", NOTE)]);
    expect(readFileSync(join(work, PLAN), "utf8")).toContain(`## Escalations\n\n${ask("question", NOTE)}\n`);
  });

  it("writes infra for a grade that did not finish", () => {
    const { work } = integrationRepo({ "src/one.txt": "one\n" }, "done");
    const grade = escalateGrade as unknown as (opts: Record<string, unknown>) => { escalations: string[] };
    const report = grade({ root: work, plan: PLAN, grade: null, gradeResult: "failure", steps: [1], wave: 1 });
    expect(report.escalations).toHaveLength(1);
    expect(report.escalations[0]).toContain("did not finish (job: failure; no readable grade)");
    expect(kindOf(report.escalations[0])).toBe("infra");
    expect(parseEscalations(readFileSync(join(work, PLAN), "utf8"))[0].kind).toBe("infra");
  });
});
