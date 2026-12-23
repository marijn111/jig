import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cardsFromPlan } from "@/jig/bin/card.mjs";
import { parseEscalations, strayLink } from "@/jig/bin/decide.mjs";
import { main as fragmentsMain } from "@/jig/bin/fragments.mjs";
import { checkedEscalations, workerEscalations } from "@/jig/bin/integrate.mjs";

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-guards-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const PLAN = "docs/plans/guard.md";
const DOC = "docs/notes/README.md";
const FRAGMENT = ".jig/fragments/guard/s2/escalations.md";
const HEAD = "- **(Step 2)** Keep the parser? · options: A — keep it; B — relax it";
const exists = (rel: string) => rel === DOC;
const entry = (tail: string) => `${HEAD} · ${tail}`;
const linked = (see: string) => `${HEAD} · default: A · consequence: c · kind: question · see: ${see} · status: open`;

const STRAY: Record<string, string> = {
  "between default: and consequence:": entry(`default: A · see: ${DOC} · consequence: c · status: open`),
  "after status:": entry(`default: A · consequence: c · status: open · see: ${DOC}`),
  "on a continuation line after status:": `${entry("default: A · consequence: c · status: open")}\n  · See:  ${DOC}`,
};

const fixturePlan = (escalations: string[] = []) => `# Implementation Plan: Guard

**Slug**: guard | **Issue**: #7

## Goal

Guard the fold.

## Definition of Done

- [ ] value: \`cat src/one.txt\` ⇒ \`one\` — step one landed · step 1

## Phased steps

### Step 1 — One
- **Files**: \`src/one.txt\` (🟢)
- **Depends on**: none

### Step 2 — Two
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

let n = 0;
function fixtureRoot(files: Record<string, string>) {
  const root = join(tmpRoot, `root${++n}`);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

function gitRoot(files: Record<string, string>) {
  const root = fixtureRoot(files);
  const run = (...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  run("init", "-q");
  run("add", "-A");
  run("commit", "-q", "-m", "fixture");
  return root;
}

const fold = (root: string) => {
  const err: string[] = [];
  const code = fragmentsMain(["fold", "--plan", PLAN, "--step", "2", "--root", root, "--date", "2026-12-23"], { out: () => {}, err: (s: string) => err.push(s), escalations: checkedEscalations });
  return { code, err: err.join("\n") };
};

const asked = (root: string) => workerEscalations(root, { ref: "HEAD", plan: PLAN, step: 2, known: fixturePlan(), why: "its job failed" });

describe("strayLink: the one loose reader", () => {
  it("reads a see: anywhere in an entry's text, trimmed, and null when there is none", () => {
    expect(strayLink("Q? · options: A — a · default: A · see: docs/x.md · consequence: c · status: open")).toBe("docs/x.md");
    expect(strayLink("Q? · options: A — a · status: open · See :  docs/x.md ")).toBe("docs/x.md");
    expect(strayLink("Q? · options: A — a · default: A · status: open")).toBeNull();
    expect(strayLink(undefined)).toBeNull();
  });

  it("is what cardsFromPlan reads a plan entry's stray link with", () => {
    const [card] = cardsFromPlan(fixturePlan([STRAY["between default: and consequence:"]]), { plan: PLAN });
    expect(card.see).toBe(DOC);
    expect(card.see).toBe(strayLink(STRAY["between default: and consequence:"]));
  });
});

describe("integrate: a worker's see: wherever its entry holds it", () => {
  for (const [where, text] of Object.entries(STRAY)) {
    it(`keeps a link ${where}, written back in its place, on the fold path`, () => {
      expect(parseEscalations(fixturePlan([text]))[0].see).toBeNull();
      const { entries, problem } = checkedEscalations(`${text}\n`, "", 2, exists);
      expect(problem).toBeNull();
      expect(entries).toEqual([linked(DOC)]);
      expect(parseEscalations(fixturePlan(entries))[0]).toMatchObject({ see: DOC, default: "A", status: "open", consequence: "c", kind: "question" });
    });
  }

  it("keeps it on the ask path, through the worker's branch", () => {
    const root = gitRoot({ [DOC]: "x\n", [FRAGMENT]: `${STRAY["between default: and consequence:"]}\n${STRAY["after status:"].replace("Keep the parser?", "Keep the lexer?")}\n` });
    const { asked: got, problem } = asked(root);
    expect(problem).toBeNull();
    expect(got).toHaveLength(2);
    for (const line of got) expect(line).toMatch(new RegExp(`\\(The worker stopped: its job failed\\.\\) · options: .* · kind: question · see: ${DOC} · status: open$`));
  });

  it("refuses a stray link with a bad path or no file, with the problem text a proper see: gets", () => {
    for (const [see, why] of [["../x.md", "is absolute or leaves the repository"], ["docs/none.md", "names no file in the repository"], [".jig/fragments/guard/s2/residuals.md", "is jig's own state"], ["docs/a b.md", "is not a plain repo-relative path"]]) {
      const stray = checkedEscalations(`${entry(`default: A · see: ${see} · consequence: c · status: open`)}\n`, "", 2, exists).problem;
      const proper = checkedEscalations(`${entry(`default: A · consequence: c · see: ${see} · status: open`)}\n`, "", 2, exists).problem;
      expect(stray, see).toContain(`the entry on escalations.md line 1 has see: `);
      expect(stray, see).toContain(why);
      expect(stray, see).toBe(proper);
    }
  });

  it("refuses a bad stray link on the ask path too", () => {
    const root = gitRoot({ [FRAGMENT]: `${STRAY["after status:"]}\n` });
    expect(asked(root)).toEqual({ asked: [], problem: `the entry on escalations.md line 1 has see: ${DOC}, which names no file in the repository` });
  });

  it("lets a proper see: beat a stray one in the question", () => {
    const text = `- **(Step 2)** Keep the parser · see: docs/other.md? · options: A — keep it; B — relax it · default: A · consequence: c · see: ${DOC} · status: open`;
    const { entries, problem } = checkedEscalations(`${text}\n`, "", 2, exists);
    expect(problem).toBeNull();
    expect(entries[0]).toMatch(new RegExp(` · see: ${DOC} · status: open$`));
  });

  it("still folds a question with no link at all", () => {
    const { entries, problem } = checkedEscalations(`${entry("default: A · consequence: c · status: open")}\n`, "", 2, exists);
    expect(problem).toBeNull();
    expect(entries).toEqual([`${HEAD} · default: A · consequence: c · kind: question · status: open`]);
  });

  it("survives fragments.mjs fold into the plan", () => {
    const root = fixtureRoot({ [PLAN]: fixturePlan(), [DOC]: "x\n", [FRAGMENT]: `${STRAY["after status:"]}\n` });
    expect(fold(root)).toEqual({ code: 0, err: "" });
    const plan = readFileSync(join(root, PLAN), "utf8");
    expect(plan).toContain(`## Escalations\n\n${linked(DOC)}\n`);
    expect(parseEscalations(plan)[0].see).toBe(DOC);
  });
});

describe("integrate: options that repeat a letter", () => {
  const twice = "- **(Step 2)** Keep the parser? · options: A — keep it; A — relax it · default: A · consequence: c · status: open";
  const problem = "the entry on escalations.md line 2 offers option A twice; give each option its own letter";

  it("are refused on the fold path, naming the letter and the line", () => {
    const body = `${entry("default: A · consequence: c · status: open").replace("Keep the parser?", "First?")}\n${twice}\n`;
    expect(checkedEscalations(body, "", 2, exists)).toEqual({ body: "", entries: [], problem });
    expect(checkedEscalations(`${twice.replace("A — relax it", "C — relax it; A — again")}\n`, "", 2, exists).problem).toMatch(/offers option A twice/);
  });

  it("are refused on the ask path", () => {
    const root = gitRoot({ [FRAGMENT]: `${entry("default: A · consequence: c · status: open").replace("Keep the parser?", "First?")}\n${twice}\n` });
    expect(asked(root)).toEqual({ asked: [], problem });
  });

  it("are refused by fragments.mjs fold, leaving the plan untouched", () => {
    const root = fixtureRoot({ [PLAN]: fixturePlan(), [FRAGMENT]: `${twice}\n` });
    const before = readFileSync(join(root, PLAN), "utf8");
    const result = fold(root);
    expect(result.code).toBe(2);
    expect(result.err).toContain("escalations.md cannot be folded: the entry on escalations.md line 1 offers option A twice");
    expect(readFileSync(join(root, PLAN), "utf8")).toBe(before);
  });

  it("leave distinct letters folding", () => {
    expect(checkedEscalations(`${twice.replace("A — relax it", "B — relax it")}\n`, "", 2, exists)).toMatchObject({ problem: null, entries: [`${HEAD} · default: A · consequence: c · kind: question · status: open`] });
  });
});
