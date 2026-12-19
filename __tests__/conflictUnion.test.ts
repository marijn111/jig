import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { additionsUnion, conflictClass, main as classMain, parseMerge } from "@/jig/bin/conflict-class.mjs";
import { parseEscalations } from "@/jig/bin/decide.mjs";
import { integrate, mergeStep } from "@/jig/bin/integrate.mjs";
import { JIG } from "./paths";

/**
 * Contract for additions-only conflicts: `jig/bin/conflict-class.mjs` classes a three-way conflict ADDITIONS only
 * when there is a base, every conflict block's base section is empty and no meaningful line sits on both sides of a
 * block; integrate.mjs unions such a conflict on a worker merge (never on the base merge) unless the path is
 * protected, generated, the plan, JSON, a lockfile, binary, a symlink, of changed mode or not text-merged, and every
 * other conflict escalates as today, `kind: conflict`.
 */

const BIN = join(JIG, "bin/conflict-class.mjs");
const FIXTURES = join(JIG, "__tests__/fixtures/conflict");
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-conflict-union-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const cli = (args: string[]) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", timeout: 10_000 });
const classOf = (base: string | Buffer | null, ours: string | Buffer, theirs: string | Buffer) => conflictClass({ base, ours, theirs });

describe("conflict-class.mjs", () => {
  it("classes the DoD fixture, a both-sides-added hunk, as ADDITIONS", () => {
    const args = ["--base", join(FIXTURES, "base.txt"), "--ours", join(FIXTURES, "ours.txt"), "--theirs", join(FIXTURES, "theirs.txt")];
    const verdict = cli([...args, "--format=verdict"]);
    expect([verdict.status, verdict.stdout]).toEqual([0, "ADDITIONS\n"]);
    const json = cli([...args, "--format=json"]);
    expect([json.status, JSON.parse(json.stdout)]).toEqual([0, { class: "ADDITIONS", blocks: 1 }]);
    expect(cli(args.slice(2)).stdout).toBe("OTHER\n");
  });

  it("does not count a blank line or a line without a letter or digit that both sides add", () => {
    const base = "start();\nend();\n";
    expect(classOf(base, "start();\nfoo(() => {\n  one();\n});\nend();\n", "start();\nbar(() => {\n  two();\n});\nend();\n")).toBe("ADDITIONS");
    expect(classOf("# Notes\n- first\n", "# Notes\n- first\n\n- from one\n", "# Notes\n- first\n\n- from two\n")).toBe("ADDITIONS");
    expect(classOf("a\r\nb\r\n", "a\r\nb\r\none\r\n", "a\r\nb\r\ntwo\r\n")).toBe("ADDITIONS");
  });

  it("classes every other conflict OTHER", () => {
    const base = "- a\n- b\n";
    expect(classOf(null, "- one\n", "- two\n")).toBe("OTHER");
    expect(classOf(base, "- a\n- b\n- shared\n- one\n", "- a\n- b\n- shared\n- two\n")).toBe("OTHER");
    expect(classOf(base, "- a\n- B\n", "- a\n- b\n- two\n")).toBe("OTHER");
    expect(classOf(base, "- a\n- one\n", "- a\n- two\n")).toBe("OTHER");
    expect(classOf(base, "- a\n- b\n- one\n", base)).toBe("OTHER");
    expect(classOf(base, Buffer.from("- a\n- b\n\0one\n"), "- a\n- b\n- two\n")).toBe("OTHER");
    expect(classOf("a\nb\n", "S\na\nb\nA\n", "B\na\nb\nS\n")).toBe("OTHER");
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    expect(classOf(Buffer.concat([bom, Buffer.from("a\n")]), Buffer.concat([bom, Buffer.from("a\nX\n")]), "a\nY\n")).toBe("OTHER");
    expect(classOf(Buffer.concat([bom, Buffer.from("a\n")]), Buffer.concat([bom, Buffer.from("a\nX\n")]), Buffer.concat([bom, Buffer.from("a\nY\n")]))).toBe("ADDITIONS");
  });

  it("builds the union from the blocks it classed: every block's ours lines, then its theirs lines, and nothing twice", () => {
    expect(additionsUnion({ base: "start();\nend();\n", ours: "start();\nfoo(() => {\n  one();\n});\nend();\n", theirs: "start();\nbar(() => {\n  two();\n});\nend();\n" }))
      .toBe("start();\nfoo(() => {\n  one();\n});\nbar(() => {\n  two();\n});\nend();\n");
    expect(additionsUnion({ base: "## A\n- a1\n## B\n- b1\n", ours: "## A\n- a1\n- a2 one\n## B\n- b1\n- b2 one\n", theirs: "## A\n- a1\n- a2 two\n## B\n- b1\n- b2 two\n" }))
      .toBe("## A\n- a1\n- a2 one\n- a2 two\n## B\n- b1\n- b2 one\n- b2 two\n");
    expect(additionsUnion({ base: "a\r\nb\r\n", ours: "a\r\nb\r\none\r\n", theirs: "a\r\nb\r\ntwo\r\n" })).toBe("a\r\nb\r\none\r\ntwo\r\n");
    expect(additionsUnion({ base: "- a\n", ours: "- a\n- one", theirs: "- a\n- two\n" })).toBe("- a\n- one\n- two\n");
    expect(additionsUnion({ base: "- a\n- b\n", ours: "- a\n- B\n", theirs: "- a\n- b\n- c\n" })).toBeNull();
  });

  it("reads content that looks like conflict markers as content", () => {
    const base = "<<<<<<< ours\n=======\n>>>>>>> theirs\n";
    expect(classOf(base, `${base}one\n`, `${base}two\n`)).toBe("ADDITIONS");
    expect(classOf(base, `${base}|||||||| base\n`, `${base}two\n`)).toBe("ADDITIONS");
    expect(parseMerge("<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n", 7)).toBeNull();
    expect(parseMerge("<<<<<<< ours\na\n||||||| base\n=======\nb\n", 7)).toBeNull();
    expect(parseMerge("x\n<<<<<<< ours\na\n||||||| base\n=======\nb\n>>>>>>> theirs\ny\n", 7)).toEqual({ blocks: [{ ours: ["a"], base: [], theirs: ["b"] }], union: "x\na\nb\ny\n" });
  });

  it("refuses a bad command line with a prefixed message and exit 1, and an unreadable file with exit 2", () => {
    const err: string[] = [];
    const io = { out: () => {}, err: (s: string) => err.push(s) };
    expect(classMain(["--bogus"], io)).toBe(1);
    expect(classMain(["--ours", "x"], io)).toBe(1);
    expect(classMain(["--ours"], io)).toBe(1);
    expect(classMain(["--ours", "x", "--theirs", "y", "--format=text"], io)).toBe(1);
    expect(classMain(["--ours", join(tmpRoot, "missing"), "--theirs", join(FIXTURES, "theirs.txt")], io)).toBe(2);
    expect(err.every(e => e.startsWith("conflict-class: "))).toBe(true);
    const spawned = cli(["--what"]);
    expect([spawned.status, spawned.stderr.trim()]).toEqual([1, "conflict-class: unknown argument --what"]);
  });
});

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const sh = (cwd: string, args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

type Files = Record<string, string | Buffer>;
type Side = { files?: Files; links?: Record<string, string>; executable?: string[] };
type Report = {
  verdict: string;
  notes: string[];
  base?: { status: string };
  steps: { step: number; status: string; paths?: string[]; reason?: string; union?: string[]; resolved?: string }[];
  escalations: string[];
  dod: { verdict: string } | null;
};

const PLAN = "docs/plans/fix.md";
const planText = (dod: string | null) => `# Plan: fix
${dod === null ? "" : `\n## Definition of Done\n\n${dod}\n`}
## Context
- base

## Phased steps

### Step 1 — One
- **Files**: \`src/one.txt\` (🟢)
- **Depends on**: none

### Step 2 — Two
- **Files**: \`src/two.txt\` (🟢)
- **Depends on**: none

## Escalations
- none

## Residuals

## Autonomous Decisions (taken during unattended implementation)
`;

let seq = 0;
function apply(root: string, side: Side) {
  for (const [rel, body] of Object.entries(side.files ?? {})) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  for (const [rel, target] of Object.entries(side.links ?? {})) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    rmSync(join(root, rel), { force: true });
    symlinkSync(target, join(root, rel));
  }
  for (const rel of side.executable ?? []) chmodSync(join(root, rel), 0o755);
}

/** An origin with `dev` (the base) and `anvil/fix` off it, `head` committed on `anvil/fix`, and one pushed branch per worker. */
function repo(base: Side, workers: (Side & { step: number })[], { dod = null as string | null, head = null as Side | null } = {}) {
  const dir = join(tmpRoot, `repo-${++seq}`);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  mkdirSync(dir, { recursive: true });
  sh(dir, ["init", "-q", "--bare", origin]);
  sh(dir, ["init", "-q", "-b", "dev", work]);
  sh(work, ["config", "core.fileMode", "true"]);
  apply(work, { ...base, files: { [PLAN]: planText(dod), ...base.files } });
  sh(work, ["add", "-A"]);
  sh(work, ["commit", "-q", "-m", "base"]);
  sh(work, ["remote", "add", "origin", origin]);
  sh(work, ["push", "-q", "origin", "dev"]);
  sh(work, ["checkout", "-q", "-b", "anvil/fix"]);
  if (head) {
    apply(work, head);
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "an earlier wave"]);
  }
  sh(work, ["push", "-q", "origin", "anvil/fix"]);
  for (const w of workers) {
    sh(work, ["checkout", "-q", "-b", `anvil/fix-s${w.step}`, "dev"]);
    apply(work, w);
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", `step ${w.step}`]);
    sh(work, ["push", "-q", "origin", `anvil/fix-s${w.step}`]);
  }
  sh(work, ["checkout", "-q", "anvil/fix"]);
  for (const w of workers) sh(work, ["branch", "-q", "-D", `anvil/fix-s${w.step}`]);
  const records = join(dir, "records");
  for (const w of workers) {
    const file = join(records, `anvil-step-${w.step}/fix/dod/step-${w.step}.json`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ termination: { decision: "done" } }));
  }
  const results = Object.fromEntries(workers.map(w => [w.step, "success"]));
  return { work, records, results, steps: workers.map(w => w.step) };
}

const run = (r: ReturnType<typeof repo>, opts: { grade?: boolean; mergeBase?: string } = {}) =>
  integrate({ root: r.work, plan: PLAN, steps: r.steps, results: r.results, records: r.records, fetch: false, grade: opts.grade ?? false, mergeBase: opts.mergeBase ?? null, wave: 1, date: "2026-12-19" }) as unknown as Promise<Report>;
const kindOf = (entry: string) => parseEscalations(`## Escalations\n${entry}\n`)[0].kind;
const lastMergeMessage = (work: string) => sh(work, ["log", "--merges", "-1", "--format=%B"]);

/** Two workers that each append `line` to `rel` over `body`. */
const appending = (rel: string, body: string, one = "- from one\n", two = "- from two\n") =>
  [{ step: 1, files: { [rel]: `${body}${one}` } }, { step: 2, files: { [rel]: `${body}${two}` } }];

describe("integrate.mjs unions additions-only conflicts on worker merges", () => {
  it("unions two steps appending to one list, names the path in the merge commit and the notes", async () => {
    const r = repo({ files: { "src/list.md": "# List\n- a\n- b\n" } }, appending("src/list.md", "# List\n- a\n- b\n"));
    const report = await run(r);
    expect(report.steps).toEqual([{ step: 1, status: "merged" }, { step: 2, status: "merged", resolved: "additions", paths: ["src/list.md"] }]);
    expect(report.notes).toEqual(["no --merge-base, so only reviewer memory is unioned", "Step 2's additions-only conflicts in src/list.md were union-merged"]);
    expect(report.escalations).toEqual([]);
    expect(report.verdict).toBe("INTEGRATED");
    expect(readFileSync(join(r.work, "src/list.md"), "utf8")).toBe("# List\n- a\n- b\n- from one\n- from two\n");
    expect(lastMergeMessage(r.work)).toBe("integrate: merge anvil/fix-s2 (Step 2)\n\nUnion-merged the additions-only conflicts in src/list.md.");
    expect(sh(r.work, ["status", "--porcelain"])).toBe("");
    expect(readFileSync(join(r.work, PLAN), "utf8")).toContain("### Step 2 — Two ✅ DONE (2026-12-19)");
  });

  it("unions two imports added at one spot", async () => {
    const body = 'import a from "a";\n';
    const rest = "\nrun(a);\n";
    const r = repo({ files: { "src/app.ts": `${body}${rest}` } }, [
      { step: 1, files: { "src/app.ts": `${body}import b from "b";\n${rest}` } },
      { step: 2, files: { "src/app.ts": `${body}import c from "c";\n${rest}` } },
    ]);
    const report = await run(r);
    expect(report.steps[1]).toEqual({ step: 2, status: "merged", resolved: "additions", paths: ["src/app.ts"] });
    expect(readFileSync(join(r.work, "src/app.ts"), "utf8")).toBe('import a from "a";\nimport b from "b";\nimport c from "c";\n\nrun(a);\n');
  });

  it("unions two blank-line-separated entries appended under one heading", async () => {
    const body = "# Notes\n\n## Entries\n\n- first entry\n";
    const r = repo({ files: { "docs/notes.md": body } }, appending("docs/notes.md", body, "\n- from one\n", "\n- from two\n"));
    const report = await run(r);
    expect(report.steps[1]).toEqual({ step: 2, status: "merged", resolved: "additions", paths: ["docs/notes.md"] });
    expect(readFileSync(join(r.work, "docs/notes.md"), "utf8")).toBe(`${body}\n- from one\n\n- from two\n`);
  });

  it("unions two closing blocks that end alike, and additions to two nearby lists, writing every line once", async () => {
    const code = 'import { test } from "vitest";\n';
    const lists = "## A\n- a1\n## B\n- b1\n";
    const r = repo({ files: { "src/x.test.ts": code, "docs/lists.md": lists } }, [
      { step: 1, files: { "src/x.test.ts": `${code}\ntest("one", () => {\n  run(1);\n});\n`, "docs/lists.md": "## A\n- a1\n- a2 one\n## B\n- b1\n- b2 one\n" } },
      { step: 2, files: { "src/x.test.ts": `${code}\ntest("two", () => {\n  run(2);\n});\n`, "docs/lists.md": "## A\n- a1\n- a2 two\n## B\n- b1\n- b2 two\n" } },
    ]);
    const report = await run(r);
    expect(report.steps[1]).toEqual({ step: 2, status: "merged", resolved: "additions", paths: ["docs/lists.md", "src/x.test.ts"] });
    expect(readFileSync(join(r.work, "src/x.test.ts"), "utf8")).toBe(`${code}\ntest("one", () => {\n  run(1);\n});\n\ntest("two", () => {\n  run(2);\n});\n`);
    expect(readFileSync(join(r.work, "docs/lists.md"), "utf8")).toBe("## A\n- a1\n- a2 one\n- a2 two\n## B\n- b1\n- b2 one\n- b2 two\n");
  });

  it("unions a file whose three sides carry one byte-order mark, and keeps it", async () => {
    const body = Buffer.from("\ufeff# List\n- a\n", "utf8");
    const r = repo({ files: { "src/bom.md": body } }, [
      { step: 1, files: { "src/bom.md": Buffer.concat([body, Buffer.from("- one\n")]) } },
      { step: 2, files: { "src/bom.md": Buffer.concat([body, Buffer.from("- two\n")]) } },
    ]);
    const report = await run(r);
    expect(report.steps[1]).toEqual({ step: 2, status: "merged", resolved: "additions", paths: ["src/bom.md"] });
    expect(readFileSync(join(r.work, "src/bom.md"))).toEqual(Buffer.concat([body, Buffer.from("- one\n- two\n")]));
  });

  it("keeps the memory union and the additions union apart on one merge", async () => {
    const memory = ".claude/agent-memory/code-review/MEMORY.md";
    const r = repo({ files: { "src/list.md": "- a\n", [memory]: "# Memory\n- base\n" } }, [
      { step: 1, files: { "src/list.md": "- a\n- one\n", [memory]: "# Memory\n- one\n" } },
      { step: 2, files: { "src/list.md": "- a\n- two\n", [memory]: "# Memory\n- two\n" } },
    ]);
    const report = await run(r);
    expect(report.steps[1]).toEqual({ step: 2, status: "merged", union: [memory], resolved: "additions", paths: ["src/list.md"] });
  });

  it("escalates a resolved merge whose grade goes red as a red DoD line", async () => {
    const dod = "- [ ] value: `grep -c from src/list.md` ⇒ `1` — one entry · step 2";
    const r = repo({ files: { "src/list.md": "# List\n- a\n" } }, appending("src/list.md", "# List\n- a\n"), { dod });
    const report = await run(r, { grade: true });
    expect(report.steps[1]).toEqual({ step: 2, status: "merged", resolved: "additions", paths: ["src/list.md"] });
    expect(report.dod?.verdict).toBe("DOD_RED");
    expect(report.verdict).toBe("ESCALATED");
    expect(report.escalations).toHaveLength(1);
    expect(report.escalations[0]).toMatch(/^- \*\*\(Step 2\)\*\* After wave 1 was integrated, DoD line \d+ is RED \(value: `grep -c from src\/list.md`; got: 2\)\./);
    expect(kindOf(report.escalations[0])).toBe("dod-red");
  });
});

/** The conflict of Step 2 escalated as today: today's record fields exactly, `kind: conflict`, the file left as Step 1 merged it. */
async function expectEscalated(r: ReturnType<typeof repo>, paths: string[], check?: { rel: string; body: string }) {
  const report = await run(r);
  expect(report.steps[0]).toEqual({ step: 1, status: "merged" });
  expect(report.steps[1]).toEqual({ step: 2, status: "conflict", paths, reason: `conflicts in ${paths.join(", ")}` });
  expect(report.verdict).toBe("ESCALATED");
  expect(report.escalations).toHaveLength(1);
  expect(report.escalations[0]).toContain(`Merging anvil/fix-s2 into anvil/fix stopped: conflicts in ${paths.join(", ")}.`);
  expect(kindOf(report.escalations[0])).toBe("conflict");
  expect(report.notes.some(n => n.includes("union-merged"))).toBe(false);
  if (check) expect(readFileSync(join(r.work, check.rel), "utf8")).toBe(check.body);
  expect(sh(r.work, ["status", "--porcelain", "--untracked-files=no"])).toBe("");
  return report;
}

describe("integrate.mjs escalates every other conflict, kind: conflict", () => {
  it("escalates add/add", async () => {
    const r = repo({}, [{ step: 1, files: { "src/new.txt": "one\n" } }, { step: 2, files: { "src/new.txt": "two\n" } }]);
    await expectEscalated(r, ["src/new.txt"], { rel: "src/new.txt", body: "one\n" });
  });

  it("escalates an identical line added on both sides", async () => {
    const body = "# List\n- a\n";
    const r = repo({ files: { "src/list.md": body } }, appending("src/list.md", body, "- shared\n- one\n", "- shared\n- two\n"));
    await expectEscalated(r, ["src/list.md"], { rel: "src/list.md", body: `${body}- shared\n- one\n` });
  });

  it("escalates a change against an addition", async () => {
    const r = repo({ files: { "src/list.md": "- a\n- b\n" } }, [
      { step: 1, files: { "src/list.md": "- a\n- B\n" } },
      { step: 2, files: { "src/list.md": "- a\n- b\n- c\n" } },
    ]);
    await expectEscalated(r, ["src/list.md"], { rel: "src/list.md", body: "- a\n- B\n" });
  });

  it("escalates a protected file and a .claude/commands file", async () => {
    for (const rel of [".github/workflows/ci.yml", ".claude/commands/x.md", "jig/README.md"]) {
      const body = "# base\n- a\n";
      const r = repo({ files: { [rel]: body, "jig.lock.json": "{}\n" } }, appending(rel, body));
      await expectEscalated(r, [rel], { rel, body: `${body}- from one\n` });
    }
  });

  it("escalates a lockfile, a JSON file, a generated file and the plan", async () => {
    for (const rel of ["yarn.lock", "web/package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "Cargo.lock", "go.sum", "data/list.JSON"]) {
      const body = "# base\n";
      await expectEscalated(repo({ files: { [rel]: body } }, appending(rel, body)), [rel]);
    }
    const generated = "# generated from ci/x.yml by sync-jig — do not edit\nname: x\n";
    await expectEscalated(repo({ files: { "ci/x.yml": generated } }, appending("ci/x.yml", generated)), ["ci/x.yml"]);
    const context = (line: string) => planText(null).replace("## Context\n- base\n", `## Context\n- base\n- ${line}\n`);
    await expectEscalated(repo({}, [{ step: 1, files: { [PLAN]: context("from one") } }, { step: 2, files: { [PLAN]: context("from two") } }]), [PLAN]);
  });

  it("escalates a binary file, a file of another encoding, a byte-order mark on one side, and a file the attributes keep from a text merge", async () => {
    const bin = Buffer.from("PNG\0\nbase\n");
    await expectEscalated(repo({ files: { "img/x.bin": bin } }, [
      { step: 1, files: { "img/x.bin": Buffer.concat([bin, Buffer.from("one\n")]) } },
      { step: 2, files: { "img/x.bin": Buffer.concat([bin, Buffer.from("two\n")]) } },
    ]), ["img/x.bin"]);
    const latin = Buffer.from("caf\xe9\n", "latin1");
    await expectEscalated(repo({ files: { "src/latin.txt": latin } }, [
      { step: 1, files: { "src/latin.txt": Buffer.concat([latin, Buffer.from("one\n")]) } },
      { step: 2, files: { "src/latin.txt": Buffer.concat([latin, Buffer.from("two\n")]) } },
    ]), ["src/latin.txt"]);
    const body = "- a\n";
    for (const attributes of ["data/** -merge\n", "data/** merge=custom\n"]) {
      const unset = repo({ files: { "data/rows.txt": body, ".gitattributes": attributes } }, appending("data/rows.txt", body));
      await expectEscalated(unset, ["data/rows.txt"], { rel: "data/rows.txt", body: `${body}- from one\n` });
    }
    const bom = Buffer.from("\ufeff# List\n", "utf8");
    await expectEscalated(repo({ files: { "src/bom.md": bom } }, [
      { step: 1, files: { "src/bom.md": Buffer.concat([bom, Buffer.from("- one\n")]) } },
      { step: 2, files: { "src/bom.md": "# List\n- two\n" } },
    ]), ["src/bom.md"]);
    const marked = repo({ files: { "data/rows.txt": body, ".gitattributes": "data/** binary\n" } }, appending("data/rows.txt", body));
    const report = await run(marked, { mergeBase: "dev" });
    expect(report.steps[1]).toEqual({ step: 2, status: "conflict", paths: ["data/rows.txt"], reason: "conflicts in data/rows.txt" });
    expect(kindOf(report.escalations[0])).toBe("conflict");
  });

  it("escalates a symlink and a mode change", async () => {
    const links = repo({ links: { "src/link": "a" } }, [{ step: 1, links: { "src/link": "a\nb" } }, { step: 2, links: { "src/link": "a\nc" } }]);
    const report = await run(links);
    expect(report.steps[1]).toEqual(expect.objectContaining({ step: 2, status: "conflict" }));
    expect(kindOf(report.escalations[0])).toBe("conflict");

    const body = "#!/bin/sh\necho a\n";
    await expectEscalated(repo({ files: { "bin/run.sh": body } }, [
      { step: 1, files: { "bin/run.sh": `${body}echo one\n` }, executable: ["bin/run.sh"] },
      { step: 2, files: { "bin/run.sh": `${body}echo two\n` } },
    ]), ["bin/run.sh"]);
  });

  it("escalates the whole merge when one of its conflicts is not additions-only", async () => {
    const r = repo({ files: { "src/list.md": "- a\n", "src/code.txt": "base\n" } }, [
      { step: 1, files: { "src/list.md": "- a\n- one\n", "src/code.txt": "one\n" } },
      { step: 2, files: { "src/list.md": "- a\n- two\n", "src/code.txt": "two\n" } },
    ]);
    await expectEscalated(r, ["src/code.txt", "src/list.md"], { rel: "src/list.md", body: "- a\n- one\n" });
  });

  it("escalates, and leaves no merge in progress, when the classifier cannot run", async () => {
    const body = "- a\n";
    const r = repo({ files: { "src/list.md": body } }, appending("src/list.md", body));
    sh(r.work, ["merge", "-q", "--no-ff", "-m", "step 1", "refs/remotes/origin/anvil/fix-s1"]);
    const tmpdirBefore = process.env.TMPDIR;
    process.env.TMPDIR = join(tmpRoot, "no-such-dir");
    let merged;
    try {
      merged = mergeStep(r.work, "refs/remotes/origin/anvil/fix-s2", "merge step 2", ["-c", "user.name=t", "-c", "user.email=t@e"], { additions: { plan: PLAN } });
    } finally {
      if (tmpdirBefore === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmpdirBefore;
    }
    expect(merged).toEqual({ status: "conflict", paths: ["src/list.md"], reason: "conflicts in src/list.md" });
    expect(sh(r.work, ["status", "--porcelain", "--untracked-files=no"])).toBe("");
    expect(spawnSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: r.work }).status).not.toBe(0);
  });

  it("never unions on the merge of the base", async () => {
    const body = "- a\n";
    const r = repo({ files: { "src/list.md": body } }, [], { head: { files: { "src/list.md": `${body}- from an earlier wave\n` } } });
    sh(r.work, ["checkout", "-q", "dev"]);
    writeFileSync(join(r.work, "src/list.md"), `${body}- from dev\n`);
    sh(r.work, ["commit", "-q", "-am", "dev moved"]);
    sh(r.work, ["push", "-q", "origin", "dev"]);
    sh(r.work, ["checkout", "-q", "anvil/fix"]);
    const report = await integrate({ root: r.work, plan: PLAN, steps: [1], results: {}, records: r.records, fetch: false, grade: false, mergeBase: "dev", wave: 1, date: "2026-12-19" }) as unknown as Report;
    expect(report.base).toEqual(expect.objectContaining({ status: "conflict", reason: "conflicts in src/list.md" }));
    const merge = report.escalations.find(e => e.includes("Merging origin/dev into anvil/fix stopped"));
    expect(merge && kindOf(merge)).toBe("conflict");
    expect(readFileSync(join(r.work, "src/list.md"), "utf8")).toBe(`${body}- from an earlier wave\n`);
  });

  it("writes kind: conflict on the attributes refusal and the plan-chapter undo", async () => {
    const r = repo({ files: { "src/one.txt": "base\n" } }, [
      { step: 1, files: { "src/.gitattributes": "* merge=union\n" } },
      { step: 2, files: { [PLAN]: planText(null).replace("## Residuals\n", "## Residuals\n- **(→ Step 1)** slipped in\n") } },
    ]);
    const report = await run(r);
    expect(report.steps.map(s => [s.step, s.status])).toEqual([[1, "refused"], [2, "refused"]]);
    expect(report.escalations[0]).toContain("Merging anvil/fix-s1 was refused: it changes src/.gitattributes");
    expect(report.escalations[1]).toContain("Merging anvil/fix-s2 was undone: it changes the plan's ## Residuals");
    expect(report.escalations.map(kindOf)).toEqual(["conflict", "conflict"]);
  });
});
