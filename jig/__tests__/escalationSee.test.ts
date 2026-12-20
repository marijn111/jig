import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decide, parseEscalations } from "@/jig/bin/decide.mjs";
import { main as fragmentsMain } from "@/jig/bin/fragments.mjs";
import { checkedEscalations, escalationEntry, escalationFragment, gradeEscalations, integrate, seePathProblem } from "@/jig/bin/integrate.mjs";
import { buildReport, seeLink } from "@/jig/bin/report.mjs";

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-see-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const PLAN = "docs/plans/look.md";
const RUN_URL = "https://github.com/o/r/actions/runs/9";
const NOTE = "docs/reviews/design-rounds/look/README.md";
const MANIFEST = "docs/reviews/design-rounds/look/manifest.json";
const BLOB = `https://github.com/o/r/blob/anvil/look/${NOTE}`;
const HEAD = "- **(Step 1)** Which design direction should the build follow? · options: A — Quiet; B — Dense · default: B · consequence: the later steps wait";
const ask = (see: string | null) => `${HEAD}${see === null ? "" : ` · see: ${see}`} · status: open`;
const asked = (see: string | null) => ask(see).replace(`${HEAD} · `, `${HEAD} · kind: question · `);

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

const ROUND = { [NOTE]: "# Design round: Pick a look\n", [MANIFEST]: "{}\n" };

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

const aboveFold = (body: string) => body.slice(0, body.indexOf("\n---\n"));
const blocked = (root: string, opts: Record<string, unknown> = {}) =>
  buildReport(readFileSync(join(root, PLAN), "utf8"), { root, plan: PLAN, base: "dev", workers: "actions", maxParallel: "2", runUrl: RUN_URL, ...opts }) as unknown as { kind: string; body: string };

const fold = (root: string) => {
  const err: string[] = [];
  const code = fragmentsMain(["fold", "--plan", PLAN, "--step", "1", "--root", root, "--date", "2026-11-06"], { out: () => {}, err: (s: string) => err.push(s), escalations: checkedEscalations });
  return { code, err: err.join("\n") };
};

const DESIGN_REPLY = "Reply `/decide 1 B` to take the recommendation, or use another letter. Add a note on the next lines if you want changes. The next wave starts once no question is open.";

describe("escalations: the see: field", () => {
  it("is read apart from the question and the consequence, and is null when absent", () => {
    const [withSee, without] = parseEscalations(fixturePlan([ask(NOTE), ask(null)]));
    expect(withSee).toMatchObject({ step: 1, question: "Which design direction should the build follow?", consequence: "the later steps wait", see: NOTE, default: "B", status: "open", open: true });
    expect(without).toMatchObject({ question: withSee.question, consequence: withSee.consequence, see: null, default: "B", open: true });
    expect(without.options).toEqual(withSee.options);
  });

  it("leaves a ' · see: ' inside the free text of an entry with no see: field where it is", () => {
    const [graded] = gradeEscalations({ verdict: "DOD_RED", lines: [{ line: 7, step: 1, kind: "value", status: "RED", command: "cat x", got: "hello · see: docs/x.md" }] }, { owner: 1, waveName: "wave 1", branch: "anvil/look", redispatch: "re-dispatch wave 1" });
    const stopped = escalationEntry(1, "Step 1 did not finish: it said · see: README.md.", ["A — retry", "B — drop it"], "A", "Step 2 waits");
    for (const entry of [graded, stopped]) {
      const [parsed] = parseEscalations(fixturePlan([entry]));
      expect(parsed.see, entry).toBeNull();
      expect(parsed.question, entry).toContain(" · see: ");
      expect(parsed.options.length, entry).toBeGreaterThan(0);
      expect(parsed.default, entry).toBe("A");
      expect(() => decide(fixturePlan([entry]), { step: 1, option: "A", by: "m", date: "2026-11-06" })).not.toThrow();
    }
    expect(parseEscalations(fixturePlan([ask(NOTE).replace("Which", "Which · see: docs/y.md")]))[0]).toMatchObject({ see: NOTE, default: "B" });
  });

  it("is written back by escalationEntry only when given", () => {
    expect(escalationEntry(1, "Which design direction should the build follow?", ["A — Quiet", "B — Dense"], "B", "the later steps wait", NOTE)).toBe(ask(NOTE));
    expect(escalationEntry(1, "Which design direction should the build follow?", ["A — Quiet", "B — Dense"], "B", "the later steps wait")).toBe(ask(null));
  });

  it("survives the fold through fragments.mjs when the file is on disk", () => {
    const root = fixtureRoot({ [PLAN]: fixturePlan(), ...ROUND, ".jig/fragments/look/s1/escalations.md": `${ask(NOTE)}\n` });
    expect(fold(root)).toEqual({ code: 0, err: "" });
    const plan = readFileSync(join(root, PLAN), "utf8");
    expect(plan).toContain(`## Escalations\n\n${asked(NOTE)}\n`);
    expect(plan).toContain("### Step 1 — Design ✅ DONE (2026-11-06)");
    expect(parseEscalations(plan)[0].see).toBe(NOTE);
  });

  it("refuses an unsafe or missing path, naming the line, and leaves the plan untouched", () => {
    const root = fixtureRoot({ [PLAN]: fixturePlan(), ...ROUND, "docs/a b.md": "x\n" });
    const outside = join(tmpRoot, "outside.md");
    writeFileSync(outside, "x\n");
    symlinkSync(outside, join(root, "docs/linked.md"));
    const plan = readFileSync(join(root, PLAN), "utf8");
    const exists = (rel: string) => rel === NOTE || rel === "docs/a b.md";
    const refused: Record<string, RegExp> = {
      "/etc/passwd": /is absolute or leaves the repository/,
      "../outside.md": /is absolute or leaves the repository/,
      "docs/../docs/reviews/design-rounds/look/README.md": /is absolute or leaves the repository/,
      "./docs/x.md": /is absolute or leaves the repository/,
      "docs//x.md": /is absolute or leaves the repository/,
      ".git/config": /is absolute or leaves the repository/,
      ".jig/fragments/look/s1/residuals.md": /is jig's own state/,
      "docs/a b.md": /is not a plain repo-relative path/,
      "docs/x.md`": /is not a plain repo-relative path/,
      "docs/missing.md": /names no file in the repository/,
    };
    for (const [see, why] of Object.entries(refused)) {
      const body = `- **(Step 1)** First? · options: A — yes · default: A · consequence: c · status: open\n${ask(see)}\n`;
      const { problem } = checkedEscalations(body, plan, 1, exists);
      expect(problem, see).toMatch(/^the entry on escalations\.md line 2 has see: /);
      expect(problem, see).toMatch(why);
    }
    expect(escalationFragment(`${ask(NOTE)}\n`, plan, 1).problem).toMatch(/line 1 has see: .*names no file/);
    expect(seePathProblem(NOTE)).toBeNull();

    for (const see of ["docs/linked.md", "docs/reviews", "docs/missing.md", "../outside.md"]) {
      write(root, { ".jig/fragments/look/s1/escalations.md": `${ask(see)}\n` });
      const result = fold(root);
      expect(result.code, see).toBe(2);
      expect(result.err, see).toMatch(/escalations\.md cannot be folded: the entry on escalations\.md line 1 has see: /);
      expect(readFileSync(join(root, PLAN), "utf8")).toBe(plan);
    }
  });

  it("survives decide: the closed entry keeps see:, and the decision does not carry it", () => {
    const text = fixturePlan([ask(NOTE)]);
    const { text: after, decision } = decide(text, { step: 1, option: "a", by: "m", date: "2026-11-06" });
    expect(after).toContain(`${HEAD} · see: ${NOTE} · status: decided A by m (2026-11-06)`);
    expect(parseEscalations(after)[0]).toMatchObject({ see: NOTE, open: false, consequence: "the later steps wait" });
    expect(decision).toContain("- **Escalation**: Which design direction should the build follow?");
    expect(decision).not.toContain("see:");
  });
});

describe("escalations: see: in the blocked report", () => {
  it("renders the design wording and reply for a round note with its manifest beside it", () => {
    const root = fixtureRoot({ [PLAN]: fixturePlan([ask(NOTE)]), ...ROUND });
    const report = blocked(root);
    expect(report.kind).toBe("blocked");
    const top = aboveFold(report.body).split("\n");
    expect(top.slice(1)).toEqual([
      "**Decision needed — Step 1:** Which design direction should the build follow?",
      "",
      "- **A** — Quiet",
      "- **B** — Dense _(default)_",
      "",
      `See the options side by side: [the design note](${BLOB})`,
      "",
      "**Until you answer:** the later steps wait.",
      "",
      DESIGN_REPLY,
      "",
    ]);
    expect(aboveFold(blocked(root, { runUrl: null }).body)).toContain(`See the options side by side: \`${NOTE}\``);
    expect(aboveFold(blocked(root, { runUrl: "https://example.com/not-a-run" }).body)).toContain(`See the options side by side: \`${NOTE}\``);
  });

  it("stays neutral for a file that is not a round note, and is otherwise the report without see:", () => {
    const plain = fixtureRoot({ [PLAN]: fixturePlan([ask(null)]), ...ROUND });
    const base = blocked(plain).body;
    expect(base).toContain("Do what the option says before you reply");
    for (const [files, see] of [
      [{ [NOTE]: "# x\n" }, NOTE],
      [ROUND, MANIFEST],
      [{ "docs/notes.md": "x\n", "docs/manifest.json": "{}\n" }, "docs/notes.md"],
    ] as [Record<string, string>, string][]) {
      const root = fixtureRoot({ [PLAN]: fixturePlan([ask(see)]), ...files });
      const body = blocked(root).body;
      const line = `See: [\`${see}\`](https://github.com/o/r/blob/anvil/look/${see})`;
      expect(body, see).toBe(base.replace("\n**Until you answer:**", `\n${line}\n\n**Until you answer:**`));
      expect(body, see).not.toContain("side by side");
      expect(body, see).not.toContain(DESIGN_REPLY);
    }
    const root = fixtureRoot({ [PLAN]: fixturePlan([ask("docs/notes.md")]), "docs/notes.md": "x\n" });
    expect(aboveFold(blocked(root, { runUrl: null }).body)).toContain("See: `docs/notes.md`\n");
  });

  it("links nothing the checkout does not hold, such as a stopped worker's round note", () => {
    const root = fixtureRoot({ [PLAN]: fixturePlan([ask(NOTE)]), [MANIFEST]: "{}\n" });
    const top = aboveFold(blocked(root).body);
    expect(top).toContain(`See: \`${NOTE}\`\n`);
    expect(top).not.toContain("](");
    expect(top).not.toContain(DESIGN_REPLY);
    symlinkSync(join(root, MANIFEST), join(root, NOTE));
    expect(aboveFold(blocked(root).body)).toContain(`See: \`${NOTE}\`\n`);
  });

  it("re-validates the path: an unsafe one is a code span with no link and never the design wording", () => {
    const root = fixtureRoot({ [PLAN]: fixturePlan([ask("docs/reviews/design-rounds/look/../look/README.md")]), ...ROUND });
    const top = aboveFold(blocked(root).body);
    expect(top).toContain("See: `docs/reviews/design-rounds/look/../look/README.md`\n");
    expect(top).not.toContain("](");
    expect(top).not.toContain(DESIGN_REPLY);
    expect(seeLink("<img src=x> `@here`", { root, runUrl: RUN_URL, branch: "anvil/look" })).toEqual({ line: "See: `<img src=x> @here`", design: false });
    expect(seeLink(NOTE, { root, runUrl: RUN_URL, branch: "anvil/look) [x](https://evil" })).toEqual({ line: `See the options side by side: \`${NOTE}\``, design: true });
  });

  it("keeps see: from the fold through decide to the report", () => {
    const root = fixtureRoot({ [PLAN]: fixturePlan(), ...ROUND, ".jig/fragments/look/s1/escalations.md": `${ask(NOTE)}\n` });
    expect(fold(root).code).toBe(0);
    expect(aboveFold(blocked(root).body)).toContain(`See the options side by side: [the design note](${BLOB})`);
    const { text } = decide(readFileSync(join(root, PLAN), "utf8"), { step: 1, option: "B", by: "m", date: "2026-11-06" });
    writeFileSync(join(root, PLAN), text);
    expect(parseEscalations(text)[0]).toMatchObject({ see: NOTE, open: false });
    expect(blocked(root).kind).toBe("pr");
  });
});

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };

function sh(cwd: string, args: string[]) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

function integrationRepo(worker: Record<string, string>, decision: string, links: Record<string, string> = {}) {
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
  for (const [rel, target] of Object.entries(links)) symlinkSync(target, join(work, rel));
  sh(work, ["add", "-A"]);
  sh(work, ["commit", "-q", "-m", "step 1"]);
  sh(work, ["push", "-q", "origin", "anvil/look-s1"]);
  sh(work, ["checkout", "-q", "anvil/look"]);
  sh(work, ["branch", "-q", "-D", "anvil/look-s1"]);
  const records = join(dir, "records");
  write(records, { "anvil-step-1/look/dod/step-1.json": JSON.stringify({ termination: { decision } }) });
  return { work, records };
}

type Integrated = { verdict: string; stamped: number[]; asked: string[]; escalations: string[]; steps: { status: string }[] };
const integrateStep = (work: string, records: string, result: string) =>
  integrate({ root: work, plan: PLAN, steps: [1], results: { 1: result }, records, wave: 1, grade: false, date: "2026-11-06" }) as unknown as Promise<Integrated>;

describe("escalations: see: through integrate.mjs", () => {
  it("folds a merged step's question with see: checked against the merged tree", async () => {
    const { work, records } = integrationRepo({ "src/one.txt": "one\n", ...ROUND, ".jig/fragments/look/s1/escalations.md": `${ask(NOTE)}\n` }, "done");
    const report = await integrateStep(work, records, "success");
    expect(report.stamped).toEqual([1]);
    expect(report.asked).toEqual([asked(NOTE)]);
    expect(report.verdict).toBe("ESCALATED");
    expect(readFileSync(join(work, PLAN), "utf8")).toContain(`## Escalations\n\n${asked(NOTE)}\n`);
  });

  it("refuses to fold a see: path the merged tree does not hold, and leaves the step unstamped", async () => {
    const { work, records } = integrationRepo({ "src/one.txt": "one\n", ".jig/fragments/look/s1/escalations.md": `${ask(NOTE)}\n` }, "done");
    const report = await integrateStep(work, records, "success");
    expect(report.stamped).toEqual([]);
    expect(report.steps[0].status).toBe("unfolded");
    expect(report.escalations[0]).toContain("cannot be folded: the entry on escalations.md line 1 has see: docs/reviews/design-rounds/look/README.md, which names no file in the repository");
  });

  it("refuses a see: path that is a symbolic link in the merged tree", async () => {
    const { work, records } = integrationRepo({ "src/one.txt": "one\n", [MANIFEST]: "{}\n", ".jig/fragments/look/s1/escalations.md": `${ask(NOTE)}\n` }, "done", { [NOTE]: "manifest.json" });
    const report = await integrateStep(work, records, "success");
    expect(report.stamped).toEqual([]);
    expect(report.escalations[0]).toContain("has see: docs/reviews/design-rounds/look/README.md, which names no file in the repository");
  });

  it("asks a failed worker's question with see: checked against the worker's ref", async () => {
    const { work, records } = integrationRepo({ ...ROUND, ".jig/fragments/look/s1/escalations.md": `${ask(NOTE)}\n` }, "blocked");
    const report = await integrateStep(work, records, "success");
    expect(report.escalations).toEqual([`${HEAD.replace("follow?", "follow? (The worker stopped: its record's termination decision is 'blocked'.)")} · kind: question · see: ${NOTE} · status: open`]);
  });
});
