import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { payloadCheck, readPayload, startStep } from "@/jig/bin/dispatch-cloud.mjs";
import { attributeFiles, integrate, main as integrateMain, mergedAttributes, mergeStep } from "@/jig/bin/integrate.mjs";
import { attrSourceArgs, main, memoryDirProblem, memoryUnionDir, readMemoryDir, underDir, unionLine } from "@/jig/bin/memory-union.mjs";
import { JIG } from "./paths";

const BIN = join(JIG, "bin/memory-union.mjs");
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-memory-union-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
let seq = 0;
const tmp = (name: string) => {
  const dir = join(tmpRoot, `${name}-${++seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const sh = (cwd: string, args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const write = (root: string, files: Record<string, string>) => {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
};
const commit = (root: string, files: Record<string, string>, message: string) => {
  write(root, files);
  sh(root, ["add", "-A"]);
  sh(root, ["commit", "-q", "-m", message]);
  return sh(root, ["rev-parse", "HEAD"]);
};
const config = (memory?: unknown) => JSON.stringify(memory === undefined ? { plan: { dir: "docs/plans" } } : { memory: { dir: memory } });
const cli = (cwd: string, args: string[]) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", timeout: 10_000 });
const MEMORY = ".claude/memory/area.md";
const ID_ARGS = ["-c", "user.name=t", "-c", "user.email=t@e"];

function repo() {
  const root = tmp("repo");
  sh(root, ["init", "-q", "-b", "dev"]);
  return root;
}

describe("memory-union.mjs reads memory.dir from the given ref", () => {
  it("takes the default for a missing key and for a ref without jig.config.json, and nothing for null", () => {
    const root = repo();
    const bare = commit(root, { "README.md": "x\n" }, "no config");
    const missing = commit(root, { "jig.config.json": config() }, "no memory key");
    const off = commit(root, { "jig.config.json": config(null) }, "memory off");
    const custom = commit(root, { "jig.config.json": config("notes/memory") }, "custom");
    const warnings: string[] = [];
    const warn = (s: string) => warnings.push(s);
    expect(memoryUnionDir(root, bare, { warn })).toBe(".claude/memory");
    expect(memoryUnionDir(root, missing, { warn })).toBe(".claude/memory");
    expect(memoryUnionDir(root, off, { warn })).toBeNull();
    expect(memoryUnionDir(root, custom, { warn })).toBe("notes/memory");
    expect(warnings).toEqual([]);
    expect(unionLine("notes/memory")).toBe("notes/memory/** merge=union");
  });

  it("reads the ref, never the working tree's jig.config.json, from the root or a subdirectory", () => {
    const root = repo();
    const head = commit(root, { "jig.config.json": config(null), "sub/jig.config.json": config("sub-memory") }, "base");
    writeFileSync(join(root, "jig.config.json"), config("app"));
    expect(readMemoryDir(root, head)).toEqual({ dir: null, problem: null, unreadable: false });
    expect(readMemoryDir(root, "HEAD").dir).toBeNull();
    sh(root, ["add", "-A"]);
    expect(readMemoryDir(root, "HEAD").dir).toBeNull();
    expect(readMemoryDir(join(root, "sub"), "HEAD")).toEqual({ dir: null, problem: null, unreadable: false });
    const printed = cli(join(root, "sub"), ["--ref", head]);
    expect([printed.status, printed.stdout]).toEqual([0, ""]);
  });

  it("returns null with a warning for an unreadable ref, and never throws", () => {
    const root = repo();
    commit(root, { "jig.config.json": config() }, "base");
    const warnings: string[] = [];
    expect(memoryUnionDir(root, "refs/remotes/origin/gone", { warn: s => warnings.push(s) })).toBeNull();
    expect(warnings).toEqual(["refs/remotes/origin/gone is not a readable commit"]);
    for (const ref of ["-x", "--output=/tmp/x", "HEAD:jig.config.json", "a b", "", null, 42]) {
      expect(readMemoryDir(root, ref as string), String(ref)).toEqual(expect.objectContaining({ dir: null, unreadable: true }));
    }
    expect(readMemoryDir(tmp("not-a-repo"), "HEAD")).toEqual(expect.objectContaining({ dir: null, unreadable: true }));
  });

  it("refuses each hostile value with a warning", () => {
    const hostile: unknown[] = ["", ".", "./", "app/..", "app/../.github", "*", "app/*", "a?", "[ab]", ".github", ".GITHUB", ".github/workflows", ".git", ".git/hooks", "jig", "jig/bin", ".jig/overlays", ".claude", ".claude/", ".claude/commands", ".claude/agents/x", ".claude/rules", ".claude/skills", " app", "app ", "a b", "app\n", "app\t", "/abs", "./app", "app/", "a//b", "a/./b", "..", "~/x", 7, true, { dir: "x" }, ["x"]];
    for (const value of hostile) expect(memoryDirProblem(value), JSON.stringify(value)).not.toBeNull();
    for (const value of [".claude/memory", ".claude/agent-memory", "notes", "docs/memory-notes", "app", ".claudex", "jigsaw", ".github-notes"]) expect(memoryDirProblem(value), value).toBeNull();

    const root = repo();
    for (const value of ["", ".", "app/..", "*", ".github", " app"]) {
      const sha = commit(root, { "jig.config.json": config(value) }, `hostile ${JSON.stringify(value)}`);
      const warnings: string[] = [];
      expect(memoryUnionDir(root, sha, { warn: s => warnings.push(s) }), JSON.stringify(value)).toBeNull();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`memory.dir ${JSON.stringify(value)} at ${sha}`);
    }
    const garbled = commit(root, { "jig.config.json": "{ not json" }, "garbled");
    expect(readMemoryDir(root, garbled)).toEqual({ dir: null, problem: `jig.config.json at ${garbled} is not valid JSON`, unreadable: false });
    const list = commit(root, { "jig.config.json": "[]" }, "array");
    expect(readMemoryDir(root, list).problem).toBe(`jig.config.json at ${list} is not a JSON object`);
    rmSync(join(root, "jig.config.json"));
    sh(root, ["add", "-A"]);
    const link = spawnSync("ln", ["-s", "README", join(root, "jig.config.json")]);
    expect(link.status).toBe(0);
    const linked = commit(root, {}, "a symlinked config");
    expect(readMemoryDir(root, linked).problem).toBe(`jig.config.json at ${linked} is not a regular file`);
  });

  it("matches paths under the directory literally", () => {
    expect(underDir(".claude/memory", ".claude/memory/area.md")).toBe(true);
    expect(underDir(".claude/memory", ".claude/memory/sub/area.md")).toBe(true);
    expect(underDir(".claude/memory", ".claude/memoryx/area.md")).toBe(false);
    expect(underDir(".claude/memory", ".claude/memory")).toBe(false);
    expect(underDir("a.b", "aXb/c.md")).toBe(false);
    expect(underDir(null, ".claude/memory/area.md")).toBe(false);
  });
});

describe("memory-union.mjs CLI", () => {
  it("prints the union line, or nothing for null, and exits 2 on an unreadable ref", () => {
    const root = repo();
    const base = commit(root, { "jig.config.json": config() }, "base");
    const printed = cli(root, ["--ref", "HEAD"]);
    expect([printed.status, printed.stdout, printed.stderr]).toEqual([0, ".claude/memory/** merge=union\n", ""]);
    const off = commit(root, { "jig.config.json": config(null) }, "off");
    expect([cli(root, ["--ref", off]).status, cli(root, ["--ref", off]).stdout]).toEqual([0, ""]);
    const hostile = commit(root, { "jig.config.json": config(".github") }, "hostile");
    const refused = cli(root, ["--ref", hostile]);
    expect([refused.status, refused.stdout]).toEqual([0, ""]);
    expect(refused.stderr).toContain("memory-union: memory.dir \".github\"");
    const gone = cli(root, ["--ref", "nope"]);
    expect([gone.status, gone.stdout, gone.stderr.trim()]).toEqual([2, "", "memory-union: nope is not a readable commit"]);
    const elsewhere = cli(tmp("cwd"), ["--ref", base, "--root", root]);
    expect([elsewhere.status, elsewhere.stdout]).toEqual([0, ".claude/memory/** merge=union\n"]);
  });

  it("refuses a --ref that starts with '-', an unknown flag and a missing --ref", () => {
    const errs: string[] = [];
    const io = { out: () => {}, err: (s: string) => errs.push(s) };
    expect(main(["--ref", "-x"], io)).toBe(1);
    expect(main(["--ref", "--root"], io)).toBe(1);
    expect(main(["--bogus"], io)).toBe(1);
    expect(main([], io)).toBe(1);
    expect(main(["--ref"], io)).toBe(1);
    expect(errs.every(e => e.startsWith("memory-union: "))).toBe(true);
    expect(errs[0]).toContain('--ref must not start with "-"');
    expect(errs[2]).toBe("memory-union: unknown argument --bogus");
    const spawned = cli(tmp("cli"), ["--what"]);
    expect([spawned.status, spawned.stderr.trim()]).toEqual([1, "memory-union: unknown argument --what"]);
  });
});

const PLAN = "docs/plans/fix.md";
const PLAN_TEXT = `# Plan: fix

## Phased steps

### Step 1 — One
- **Files**: \`src/one.txt\` (🟢)
- **Depends on**: none

### Step 2 — Two
- **Files**: \`src/two.txt\` (🟢)
- **Depends on**: none

## Residuals

## Autonomous Decisions (taken during unattended implementation)
`;

type Worker = { step: number; files: Record<string, string> };
type Report = { verdict: string; memory: string | null; notes: string[]; base?: { status: string }; steps: { step: number; status: string; paths?: string[]; union?: string[] }[]; escalations: string[] };

/** A bare origin with `dev` (whose config is `devConfig`), the integration branch `anvil/fix` off it, and one pushed branch per worker. */
function integrationRepo(workers: Worker[], devConfig: string | null = config()) {
  const dir = tmp("integrate");
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  sh(dir, ["init", "-q", "--bare", origin]);
  sh(dir, ["init", "-q", "-b", "dev", work]);
  commit(work, { [PLAN]: PLAN_TEXT, [MEMORY]: "# Area\n- base\n", "app/code.txt": "base\n", ".claude/agent-memory/code-review/MEMORY.md": "# Memory\n", ...(devConfig === null ? {} : { "jig.config.json": devConfig }) }, "base");
  sh(work, ["remote", "add", "origin", origin]);
  sh(work, ["push", "-q", "origin", "dev"]);
  sh(work, ["checkout", "-q", "-b", "anvil/fix"]);
  sh(work, ["push", "-q", "origin", "anvil/fix"]);
  for (const w of workers) {
    sh(work, ["checkout", "-q", "-b", `anvil/fix-s${w.step}`, "anvil/fix"]);
    commit(work, w.files, `step ${w.step}`);
    sh(work, ["push", "-q", "origin", `anvil/fix-s${w.step}`]);
  }
  sh(work, ["checkout", "-q", "anvil/fix"]);
  for (const w of workers) sh(work, ["branch", "-q", "-D", `anvil/fix-s${w.step}`]);
  const records = join(dir, "records");
  for (const w of workers) write(records, { [`anvil-step-${w.step}/fix/dod/step-${w.step}.json`]: JSON.stringify({ termination: { decision: "done" } }) });
  const results = Object.fromEntries(workers.map(w => [w.step, "success"]));
  return { work, records, results };
}

const integrateRun = (opts: Parameters<typeof integrate>[0]) => integrate(opts) as unknown as Promise<Report>;
const appended = (line: string) => ({ [MEMORY]: `# Area\n- base\n- ${line}\n` });
const rewritten = (line: string) => ({ [MEMORY]: `# Area\n- ${line}\n` });

describe("integrate.mjs unions the memory directory read at the merge base", () => {
  it("merges two steps that append to one memory file, with both lines kept", async () => {
    const { work, records, results } = integrationRepo([
      { step: 1, files: { "src/one.txt": "one\n", ...appended("from one") } },
      { step: 2, files: { "src/two.txt": "two\n", ...appended("from two") } },
    ]);
    const report = await integrateRun({ root: work, plan: PLAN, steps: [1, 2], results, records, mergeBase: "dev", fetch: false, grade: false, date: "2026-11-09" });
    expect(report.memory).toBe(".claude/memory");
    expect(report.notes).toEqual([]);
    expect(report.steps).toEqual([{ step: 1, status: "merged" }, { step: 2, status: "merged", union: [MEMORY] }]);
    expect(report.verdict).toBe("INTEGRATED");
    expect(readFileSync(join(work, MEMORY), "utf8")).toBe("# Area\n- base\n- from one\n- from two\n");
    expect(sh(work, ["status", "--porcelain"])).toBe("");
  });

  it("refuses a worker that commits a .gitattributes, even one it deletes again", async () => {
    const { work, records, results } = integrationRepo([
      { step: 1, files: { "src/one.txt": "one\n" } },
      { step: 2, files: { ".gitattributes": "app/** merge=union\n", "app/code.txt": "two\n" } },
    ]);
    sh(work, ["fetch", "-q", "origin", "+refs/heads/anvil/fix-s1:refs/remotes/origin/anvil/fix-s1"]);
    sh(work, ["checkout", "-q", "-b", "s1", "refs/remotes/origin/anvil/fix-s1"]);
    commit(work, { "src/.gitattributes": "* merge=union\n" }, "add attributes");
    sh(work, ["rm", "-q", "src/.gitattributes"]);
    sh(work, ["commit", "-q", "-m", "remove them again"]);
    sh(work, ["push", "-q", "-f", "origin", "HEAD:anvil/fix-s1"]);
    sh(work, ["checkout", "-q", "anvil/fix"]);
    const report = await integrateRun({ root: work, plan: PLAN, steps: [1, 2], results, records, mergeBase: "dev", fetch: true, grade: false, date: "2026-11-11" });
    expect(report.steps.map(s => [s.step, s.status])).toEqual([[1, "refused"], [2, "refused"]]);
    expect(report.escalations[0]).toContain("Merging anvil/fix-s1 was refused: it changes src/.gitattributes");
    expect(report.escalations[1]).toContain("Merging anvil/fix-s2 was refused: it changes .gitattributes");
    expect(readFileSync(join(work, "app/code.txt"), "utf8")).toBe("base\n");
  });

  it("takes merge drivers from the merge base, so the base's own .gitattributes still applies", async () => {
    const { work, records, results } = integrationRepo([
      { step: 1, files: { "app/code.txt": "one\n" } },
      { step: 2, files: { "app/code.txt": "two\n" } },
    ]);
    sh(work, ["checkout", "-q", "dev"]);
    commit(work, { ".gitattributes": "app/** merge=union\n" }, "the project unions app/");
    sh(work, ["push", "-q", "origin", "dev"]);
    sh(work, ["checkout", "-q", "anvil/fix"]);
    const report = await integrateRun({ root: work, plan: PLAN, steps: [1, 2], results, records, mergeBase: "dev", fetch: true, grade: false, date: "2026-11-11" });
    expect(report.base?.status).toBe("merged");
    expect(report.steps.map(s => [s.step, s.status])).toEqual([[1, "merged"], [2, "merged"]]);
    expect(readFileSync(join(work, "app/code.txt"), "utf8")).toBe("one\ntwo\n");
  });

  it("reads attributes from the empty tree when the attribute source is not a full commit id", () => {
    const { work } = integrationRepo([{ step: 1, files: { "app/code.txt": "one\n" } }]);
    commit(work, { ".gitattributes": "app/** merge=union\n", "app/code.txt": "head\n" }, "attributes already on the integration branch");
    sh(work, ["fetch", "-q", "origin", "+refs/heads/anvil/fix-s1:refs/remotes/origin/anvil/fix-s1"]);
    const empty = sh(work, ["hash-object", "-t", "tree", "/dev/null"]);
    for (const attrTree of ["", "HEAD", "anvil/fix", `${sh(work, ["rev-parse", "HEAD"])} `]) {
      expect(attrSourceArgs(work, attrTree), JSON.stringify(attrTree)).toContain(`--attr-source=${empty}`);
      const merged = mergeStep(work, "refs/remotes/origin/anvil/fix-s1", "merge", ID_ARGS, { attrTree: attrTree as unknown as null });
      expect(merged.status, JSON.stringify(attrTree)).toBe("conflict");
    }
  });

  it("lists attributes files by their raw names, through renames, side branches and merge resolutions, and never the base's", () => {
    const { work } = integrationRepo([]);
    sh(work, ["checkout", "-q", "dev"]);
    commit(work, { ".gitattributes": "*.png binary\n" }, "the project's attributes");
    const base = sh(work, ["rev-parse", "HEAD"]);
    const files = (ref: string, trusted: string[] = [base]) => {
      const on = sh(work, ["branch", "--show-current"]);
      sh(work, ["checkout", "-q", "anvil/fix"]);
      const got = attributeFiles(work, ref, trusted);
      sh(work, ["checkout", "-q", on]);
      return got.files ? [...got.files].sort() : got;
    };
    sh(work, ["checkout", "-q", "-b", "quoted", "anvil/fix"]);
    commit(work, { "é/.gitattributes": "* merge=union\n", "tab\tdir/.gitattributes": "* -diff\n", "sp ace/.GitAttributes": "* eol=crlf\n", "src/x.txt": "x\n" }, "awkward names");
    expect(files("quoted")).toEqual(["sp ace/.GitAttributes", "tab\tdir/.gitattributes", "é/.gitattributes"].sort());
    sh(work, ["checkout", "-q", "-b", "takes-base", "anvil/fix"]);
    sh(work, ["merge", "-q", "--no-edit", "dev"]);
    commit(work, { "src/y.txt": "y\n" }, "work after merging dev");
    expect(files("takes-base")).toEqual([]);
    expect(files("takes-base", [])).toEqual([".gitattributes"]);
    sh(work, ["mv", ".gitattributes", "notes.txt"]);
    sh(work, ["commit", "-q", "-m", "rename the attributes away"]);
    expect(files("takes-base")).toEqual([".gitattributes"]);
    sh(work, ["checkout", "-q", "-b", "side", "anvil/fix"]);
    commit(work, { "lib/.gitattributes": "* merge=union\n" }, "side attributes");
    sh(work, ["checkout", "-q", "-b", "via-merge", "anvil/fix"]);
    commit(work, { "src/z.txt": "z\n" }, "own work");
    sh(work, ["merge", "-q", "--no-edit", "side"]);
    expect(files("via-merge")).toEqual(["lib/.gitattributes"]);
    sh(work, ["checkout", "-q", "-b", "evil", "anvil/fix"]);
    commit(work, { "src/e.txt": "e\n" }, "own work");
    sh(work, ["merge", "-q", "--no-ff", "--no-commit", "dev"]);
    writeFileSync(join(work, ".gitattributes"), "* merge=union\n");
    sh(work, ["add", ".gitattributes"]);
    sh(work, ["commit", "-q", "-m", "merge dev, resolving the attributes my way"]);
    expect(files("evil")).toEqual([".gitattributes"]);
    expect(files("no-such-branch")).toEqual({ error: expect.stringMatching(/no-such-branch/) });
  });

  it("undoes a merge that leaves a .gitattributes unlike the base's, whatever merge base git picks, and only such a merge", () => {
    const { work } = integrationRepo([]);
    sh(work, ["checkout", "-q", "dev"]);
    const before = sh(work, ["rev-parse", "HEAD"]);
    const old = commit(work, { ".gitattributes": "* merge=union\n" }, "an old union");
    const base = commit(work, { ".gitattributes": "*.png binary\n" }, "the project's attributes now");
    sh(work, ["checkout", "-q", "anvil/fix"]);
    sh(work, ["merge", "-q", "--no-edit", "dev"]);
    const crafted = (name: string, files: Record<string, string | null>, second: string) => {
      sh(work, ["checkout", "-q", "-b", name, "anvil/fix"]);
      for (const [f, text] of Object.entries(files)) {
        if (text === null) sh(work, ["rm", "-q", f]);
        else {
          writeFileSync(join(work, f), text);
          sh(work, ["add", f]);
        }
      }
      const tree = sh(work, ["write-tree"]);
      sh(work, ["reset", "-q", "--hard", "anvil/fix"]);
      sh(work, ["checkout", "-q", "anvil/fix"]);
      sh(work, ["update-ref", `refs/heads/${name}`, sh(work, ["commit-tree", tree, "-p", "anvil/fix", "-p", second, "-m", "merge"])]);
    };
    const landed = (ref: string, attrTree: string | null = base) => {
      const pre = sh(work, ["rev-parse", "HEAD"]);
      expect(mergeStep(work, ref, "merge", ID_ARGS, { attrTree: attrTree as unknown as null }).status, ref).toBe("merged");
      const got = mergedAttributes(work, pre, attrTree);
      sh(work, ["reset", "-q", "--hard", pre]);
      return got.files ?? got;
    };
    crafted("rollback", { ".gitattributes": "* merge=union\n" }, old);
    expect(attributeFiles(work, "rollback", [base]).files).toEqual([]);
    expect(landed("rollback")).toEqual([".gitattributes"]);
    crafted("dropped", { ".gitattributes": null }, before);
    expect(landed("dropped")).toEqual([".gitattributes"]);
    sh(work, ["checkout", "-q", "-b", "exec-mode", "anvil/fix"]);
    sh(work, ["update-index", "--chmod=+x", ".gitattributes"]);
    const execTree = sh(work, ["write-tree"]);
    sh(work, ["reset", "-q", "--hard", "anvil/fix"]);
    sh(work, ["checkout", "-q", "anvil/fix"]);
    sh(work, ["update-ref", "refs/heads/exec-mode", sh(work, ["commit-tree", execTree, "-p", "anvil/fix", "-p", base, "-m", "merge"])]);
    expect(landed("exec-mode")).toEqual([".gitattributes"]);
    crafted("plain", { "p.txt": "p\n" }, base);
    expect(landed("plain")).toEqual([]);
    expect(landed("plain", null)).toEqual([]);

    sh(work, ["checkout", "-q", "-b", "hand-merged", "anvil/fix"]);
    commit(work, { ".gitattributes": "*.png binary\n*.svg text\n" }, "an attended hand merge of an attributes change");
    sh(work, ["checkout", "-q", "dev"]);
    const newer = commit(work, { "src/dev.txt": "dev\n" }, "dev moves on");
    sh(work, ["checkout", "-q", "-b", "after-hand", "hand-merged"]);
    sh(work, ["merge", "-q", "--no-edit", "dev"]);
    commit(work, { "src/w.txt": "w\n" }, "worker after the hand merge");
    sh(work, ["checkout", "-q", "hand-merged"]);
    expect(landed("after-hand", newer)).toEqual([]);
    sh(work, ["checkout", "-q", "anvil/fix"]);
    sh(work, ["checkout", "-q", "dev"]);
    const base2 = commit(work, { ".gitattributes": "*.png binary\n*.pdf binary\n" }, "the project's attributes change again");
    sh(work, ["checkout", "-q", "-b", "takes-base2", "anvil/fix"]);
    sh(work, ["merge", "-q", "--no-edit", "dev"]);
    sh(work, ["checkout", "-q", "anvil/fix"]);
    expect(landed("takes-base2", base2)).toEqual([]);
    expect(landed("takes-base2", base)).toEqual([".gitattributes"]);

    sh(work, ["checkout", "-q", "--orphan", "orphan"]);
    sh(work, ["rm", "-rq", "--cached", "."]);
    commit(work, { "lib/.gitattributes": "* merge=union\n" }, "an orphan root");
    sh(work, ["clean", "-fdq"]);
    sh(work, ["checkout", "-q", "-f", "-b", "unrelated", "anvil/fix"]);
    sh(work, ["merge", "-q", "--no-edit", "--allow-unrelated-histories", "orphan"]);
    sh(work, ["checkout", "-q", "anvil/fix"]);
    sh(work, ["config", "log.showRoot", "false"]);
    expect(attributeFiles(work, "unrelated", [base]).files).toContain("lib/.gitattributes");
  });

  it("refuses a worker that brings in a base commit changing a .gitattributes while integrate's own base merge stopped", async () => {
    const { work, records, results } = integrationRepo([{ step: 1, files: { "src/one.txt": "one\n" } }]);
    sh(work, ["checkout", "-q", "dev"]);
    commit(work, { ".gitattributes": "app/** merge=union\n" }, "a union");
    sh(work, ["checkout", "-q", "anvil/fix"]);
    sh(work, ["merge", "-q", "--no-edit", "dev"]);
    commit(work, { "app/code.txt": "head\n" }, "the integration branch moves");
    sh(work, ["push", "-q", "origin", "anvil/fix"]);
    sh(work, ["checkout", "-q", "dev"]);
    const d1 = commit(work, { ".gitattributes": "*.ts text\n" }, "drop the union");
    commit(work, { "app/code.txt": "dev\n" }, "dev moves, conflicting");
    sh(work, ["push", "-q", "origin", "dev"]);
    sh(work, ["checkout", "-q", "-b", "s1", "anvil/fix"]);
    commit(work, { "src/one.txt": "one\n" }, "step 1");
    sh(work, ["merge", "-q", "--no-commit", "--no-ff", d1]);
    sh(work, ["checkout", "HEAD", "--", ".gitattributes"]);
    sh(work, ["commit", "-q", "-m", "merge dev, keeping the union"]);
    sh(work, ["push", "-q", "-f", "origin", "HEAD:anvil/fix-s1"]);
    sh(work, ["checkout", "-q", "anvil/fix"]);
    const report = await integrateRun({ root: work, plan: PLAN, steps: [1], results, records, mergeBase: "dev", fetch: true, grade: false, date: "2026-11-11" });
    expect(report.base?.status).toBe("conflict");
    expect(report.steps.map(s => [s.step, s.status])).toEqual([[1, "refused"]]);
    expect(report.escalations.join("\n")).toContain("Merging anvil/fix-s1 was refused: it carries origin/dev commits changing .gitattributes that anvil/fix has not merged");
    expect(report.escalations.join("\n")).toContain("A — merge origin/dev into anvil/fix by hand");
    expect(readFileSync(join(work, ".gitattributes"), "utf8")).toBe("app/** merge=union\n");
    expect(sh(work, ["log", "--format=%s"])).not.toContain("merge origin/anvil/fix-s1");
  });

  it("keeps a code conflict when the clone's .git/config sets merge.default=union", () => {
    const { work } = integrationRepo([{ step: 1, files: { "app/code.txt": "one\n" } }]);
    commit(work, { "app/code.txt": "head\n" }, "the integration branch moves");
    sh(work, ["config", "merge.default", "union"]);
    sh(work, ["fetch", "-q", "origin", "+refs/heads/anvil/fix-s1:refs/remotes/origin/anvil/fix-s1"]);
    expect(mergeStep(work, "refs/remotes/origin/anvil/fix-s1", "merge", ID_ARGS, { attrTree: null }).status).toBe("conflict");
  });

  it("integrate undoes a worker merge that rolls the base's .gitattributes back", async () => {
    const { work, records, results } = integrationRepo([{ step: 1, files: { "src/one.txt": "one\n" } }]);
    sh(work, ["checkout", "-q", "dev"]);
    const old = commit(work, { ".gitattributes": "app/** merge=union\n" }, "an old union");
    commit(work, { ".gitattributes": "*.png binary\n" }, "the project's attributes now");
    sh(work, ["push", "-q", "origin", "dev"]);
    sh(work, ["fetch", "-q", "origin", "+refs/heads/anvil/fix-s1:refs/remotes/origin/anvil/fix-s1"]);
    sh(work, ["checkout", "-q", "-b", "s1", "refs/remotes/origin/anvil/fix-s1"]);
    sh(work, ["merge", "-q", "--no-edit", "dev"]);
    writeFileSync(join(work, ".gitattributes"), "app/** merge=union\n");
    sh(work, ["add", ".gitattributes"]);
    const tree = sh(work, ["write-tree"]);
    sh(work, ["reset", "-q", "--hard", "HEAD"]);
    const forged = sh(work, ["commit-tree", tree, "-p", "HEAD", "-p", old, "-m", "merge the old union back"]);
    sh(work, ["push", "-q", "-f", "origin", `${forged}:refs/heads/anvil/fix-s1`]);
    sh(work, ["checkout", "-q", "anvil/fix"]);
    const report = await integrateRun({ root: work, plan: PLAN, steps: [1], results, records, mergeBase: "dev", fetch: true, grade: false, date: "2026-11-11" });
    expect(report.steps.map(s => [s.step, s.status])).toEqual([[1, "refused"]]);
    expect(report.escalations[0]).toContain("Merging anvil/fix-s1 was undone: it leaves .gitattributes different from the base's");
    expect(readFileSync(join(work, ".gitattributes"), "utf8")).toBe("*.png binary\n");
  });

  it("still escalates a code conflict when a worker branch sets memory.dir to it", async () => {
    const { work, records, results } = integrationRepo([
      { step: 1, files: { "jig.config.json": config("app"), "app/code.txt": "one\n", ...appended("from one") } },
      { step: 2, files: { "jig.config.json": config("app"), "app/code.txt": "two\n", ...appended("from two") } },
    ]);
    commit(work, { "jig.config.json": config("app") }, "an earlier wave's worker set memory.dir");
    const report = await integrateRun({ root: work, plan: PLAN, steps: [1, 2], results, records, mergeBase: "dev", fetch: false, grade: false, date: "2026-11-09" });
    expect(report.memory).toBe(".claude/memory");
    expect(report.steps[0]).toEqual({ step: 1, status: "merged" });
    expect(report.steps[1]).toEqual(expect.objectContaining({ step: 2, status: "conflict", paths: ["app/code.txt"] }));
    expect(report.verdict).toBe("ESCALATED");
    expect(report.escalations[0]).toContain("Merging anvil/fix-s2 into anvil/fix stopped: conflicts in app/code.txt.");
    expect(readFileSync(join(work, "app/code.txt"), "utf8")).toBe("one\n");
  });

  it("unions only reviewer memory, with a note and no escalation of its own, when there is no merge base or it cannot be read", async () => {
    const workers = [
      { step: 1, files: { "src/one.txt": "one\n", ...rewritten("from one") } },
      { step: 2, files: { "src/two.txt": "two\n", ...rewritten("from two") } },
    ];
    const none = integrationRepo(workers);
    const plain = await integrateRun({ root: none.work, plan: PLAN, steps: [1, 2], results: none.results, records: none.records, fetch: false, grade: false, date: "2026-11-09" });
    expect(plain.memory).toBeNull();
    expect(plain.notes).toEqual(["no --merge-base, so only reviewer memory is unioned"]);
    expect(plain.steps[1]).toEqual(expect.objectContaining({ step: 2, status: "conflict", paths: [MEMORY] }));

    const gone = integrationRepo(workers.slice(0, 1));
    const unread = await integrateRun({ root: gone.work, plan: PLAN, steps: [1], results: gone.results, records: gone.records, mergeBase: "staging", fetch: false, grade: false, date: "2026-11-09" });
    expect(unread.memory).toBeNull();
    expect(unread.notes).toEqual(["only reviewer memory is unioned: refs/remotes/origin/staging is not a readable commit"]);
    expect(unread.base?.status).toBe("missing");
    expect(unread.escalations).toEqual([]);
    expect(unread.verdict).toBe("INTEGRATED");
  });

  it("unions nothing more when the merge base turns the union off or names a hostile directory, and says so in text output", async () => {
    const workers = [
      { step: 1, files: { "src/one.txt": "one\n", ...rewritten("from one") } },
      { step: 2, files: { "src/two.txt": "two\n", ...rewritten("from two") } },
    ];
    const off = integrationRepo(workers, config(null));
    const report = await integrateRun({ root: off.work, plan: PLAN, steps: [1, 2], results: off.results, records: off.records, mergeBase: "dev", fetch: false, grade: false, date: "2026-11-09" });
    expect([report.memory, report.notes]).toEqual([null, []]);
    expect(report.steps[1]).toEqual(expect.objectContaining({ status: "conflict", paths: [MEMORY] }));

    const hostile = integrationRepo(workers, config(".claude"));
    writeFileSync(join(hostile.work, "..", "results.json"), JSON.stringify(hostile.results));
    const out: string[] = [];
    const code = await integrateMain(["--plan", PLAN, "--steps", "1,2", "--results", join(hostile.work, "..", "results.json"), "--records", hostile.records, "--root", hostile.work, "--merge-base", "dev", "--no-fetch", "--no-grade", "--format=text"], { out: (s: string) => out.push(s), err: () => {}, today: () => "2026-11-09" });
    expect(code).toBe(1);
    expect(out).toContain('note: only reviewer memory is unioned: memory.dir ".claude" at refs/remotes/origin/dev covers git, CI, jig or agent-instruction paths');
    expect(out).toContain(`Step 2: conflict — conflicts in ${MEMORY}`);
  });

  it("with the memory union off, still unions a memory file both workers only appended to, as additions", async () => {
    const { work, records, results } = integrationRepo([
      { step: 1, files: { "src/one.txt": "one\n", ...appended("from one") } },
      { step: 2, files: { "src/two.txt": "two\n", ...appended("from two") } },
    ], config(null));
    const report = await integrateRun({ root: work, plan: PLAN, steps: [1, 2], results, records, mergeBase: "dev", fetch: false, grade: false, date: "2026-11-09" });
    expect(report.memory).toBeNull();
    expect(report.steps).toEqual([{ step: 1, status: "merged" }, { step: 2, status: "merged", resolved: "additions", paths: [MEMORY] }]);
    expect(report.notes).toEqual([`Step 2's additions-only conflicts in ${MEMORY} were union-merged`]);
    expect(report.verdict).toBe("INTEGRATED");
    expect(readFileSync(join(work, MEMORY), "utf8")).toBe("# Area\n- base\n- from one\n- from two\n");
  });

  it("unions the memory directory in the merge of the base too", async () => {
    const { work, records, results } = integrationRepo([{ step: 1, files: { "src/one.txt": "one\n" } }]);
    commit(work, appended("from an earlier wave"), "an earlier wave");
    sh(work, ["checkout", "-q", "dev"]);
    commit(work, appended("from dev"), "dev moved");
    sh(work, ["push", "-q", "origin", "dev"]);
    sh(work, ["checkout", "-q", "anvil/fix"]);
    const report = await integrateRun({ root: work, plan: PLAN, steps: [1], results, records, mergeBase: "dev", fetch: false, grade: false, date: "2026-11-09" });
    expect(report.memory).toBe(".claude/memory");
    expect(report.base?.status).toBe("merged");
    expect(report.escalations).toEqual([]);
    expect(report.verdict).toBe("INTEGRATED");
    expect(readFileSync(join(work, MEMORY), "utf8")).toBe("# Area\n- base\n- from an earlier wave\n- from dev\n");
  });

  it("fetches the merge base before it reads it, so the union holds when the checkout's copy is stale", async () => {
    const { work, records, results } = integrationRepo([
      { step: 1, files: { "src/one.txt": "one\n", ...appended("from one") } },
      { step: 2, files: { "src/two.txt": "two\n", ...appended("from two") } },
    ], config(null));
    sh(work, ["checkout", "-q", "dev"]);
    commit(work, { "jig.config.json": config() }, "turn the union on");
    sh(work, ["push", "-q", "origin", "dev"]);
    sh(work, ["update-ref", "refs/remotes/origin/dev", "HEAD~1"]);
    sh(work, ["checkout", "-q", "anvil/fix"]);
    const report = await integrateRun({ root: work, plan: PLAN, steps: [1, 2], results, records, mergeBase: "dev", grade: false, date: "2026-11-09" });
    expect(report.memory).toBe(".claude/memory");
    expect(report.base?.status).toBe("merged");
    expect(report.steps.map(s => s.status)).toEqual(["merged", "merged"]);
    expect(readFileSync(join(work, MEMORY), "utf8")).toBe("# Area\n- base\n- from one\n- from two\n");
  });
});

const CLOUD_PLAN = "docs/plans/demo.md";
const CLOUD_BRANCH = "anvil/demo-s3";
const KEY = "0123456789abcdef".repeat(4);

/** A bare origin with `dev` and `main` at a base commit carrying the jig config, a jig/bin to pin and a memory file. */
function cloudOrigin() {
  const dir = tmp("cloud");
  const bare = join(dir, "origin.git");
  const seed = join(dir, "seed");
  sh(dir, ["init", "-q", "--bare", "-b", "dev", bare]);
  sh(dir, ["clone", "-q", bare, seed]);
  const start = commit(seed, {
    [CLOUD_PLAN]: "# Plan: Demo\n\n**Issue**: #42\n",
    "jig/bin/dispatch-cloud.mjs": "// pinned\n",
    "jig.config.json": config(),
    ".gitignore": ".anvil-runs\n.jig/current-step.json\n",
    [MEMORY]: "# Area\n- base\n",
    "app/code.txt": "base\n",
  }, "base");
  sh(seed, ["push", "-q", "origin", "HEAD:dev", "HEAD:main"]);
  const clone = join(dir, "clone");
  sh(dir, ["clone", "-q", "--branch", "main", bare, clone]);
  return { dir, seed, start, clone };
}

const cloudPayload = (dir: string, p: Record<string, unknown>) => {
  const file = join(dir, `payload-${++seq}.json`);
  const fields = { repo: "o/r", plan: CLOUD_PLAN, step: 3, branch: CLOUD_BRANCH, base: "dev", issue: 42, key: KEY, prepared: null, ...p };
  writeFileSync(file, JSON.stringify({ ...fields, check: payloadCheck(fields) }));
  return readPayload(file);
};

/** Pushes an earlier attempt's branch off `start`, then moves dev on with `devFiles`. */
function earlierAttempt(seed: string, start: string, attemptFiles: Record<string, string>, devFiles: Record<string, string>) {
  sh(seed, ["checkout", "-q", "-b", "attempt", start]);
  commit(seed, attemptFiles, "attempt");
  sh(seed, ["push", "-q", "origin", `HEAD:${CLOUD_BRANCH}`]);
  sh(seed, ["checkout", "-q", "dev"]);
  commit(seed, devFiles, "dev moved");
  sh(seed, ["push", "-q", "origin", "HEAD:dev"]);
}

describe("dispatch-cloud.mjs start unions the memory directory read at the pinned commit", () => {
  it("merges an earlier attempt's memory line with the base's, and writes both union lines", () => {
    const { dir, seed, start, clone } = cloudOrigin();
    earlierAttempt(seed, start, appended("from the attempt"), appended("from dev"));
    const report = startStep({ root: clone, pinDir: join(dir, "pin"), payload: cloudPayload(dir, { start_ref: start, jig_sha: start }) }, { env: { JIG_HEADLESS: "1" } });
    expect(report).toEqual(expect.objectContaining({ ready: true, checkout: "origin", base: "merged", memory: ".claude/memory", problem: null }));
    expect(readFileSync(join(clone, MEMORY), "utf8")).toBe("# Area\n- base\n- from the attempt\n- from dev\n");
    const attrs = readFileSync(join(clone, ".git/info/attributes"), "utf8").split("\n");
    expect(attrs).toContain(".claude/agent-memory/** merge=union");
    expect(attrs.filter(l => l === ".claude/memory/** merge=union")).toHaveLength(1);
  });

  it("reads memory.dir at jig_sha, never at the worker's branch, so a retry whose earlier attempt sets it to app still stops on its code conflict", () => {
    const { dir, seed, start, clone } = cloudOrigin();
    earlierAttempt(seed, start, { "jig.config.json": config("app"), "app/code.txt": "attempt\n" }, { "app/code.txt": "dev\n" });
    const report = startStep({ root: clone, pinDir: join(dir, "pin"), payload: cloudPayload(dir, { start_ref: start, jig_sha: start }) }, { env: { JIG_HEADLESS: "1" } });
    expect(report.memory).toBe(".claude/memory");
    expect(report.ready).toBe(false);
    expect(report.problem).toBe(`merging origin/dev into the worker branch conflicts in app/code.txt; settle it only with git --no-replace-objects --attr-source=${start} -c core.attributesFile=/dev/null -c merge.default=text merge refs/remotes/origin/dev`);
    expect(readFileSync(join(clone, "app/code.txt"), "utf8")).toBe("attempt\n");
    const attrs = readFileSync(join(clone, ".git/info/attributes"), "utf8");
    expect(attrs).not.toContain("app/** merge=union");
    expect(sh(clone, ["status", "--porcelain"])).toBe("");
  });

  it("stops on a code conflict that the earlier attempt's committed .gitattributes would union", () => {
    const { dir, seed, start, clone } = cloudOrigin();
    earlierAttempt(seed, start, { ".gitattributes": "app/** merge=union\n", "app/code.txt": "attempt\n" }, { "app/code.txt": "dev\n" });
    const report = startStep({ root: clone, pinDir: join(dir, "pin"), payload: cloudPayload(dir, { start_ref: start, jig_sha: start }) }, { env: { JIG_HEADLESS: "1" } });
    expect(report.ready).toBe(false);
    expect(report.problem).toBe(`merging origin/dev into the worker branch conflicts in app/code.txt; settle it only with git --no-replace-objects --attr-source=${start} -c core.attributesFile=/dev/null -c merge.default=text merge refs/remotes/origin/dev`);
    expect(readFileSync(join(clone, "app/code.txt"), "utf8")).toBe("attempt\n");
  });

  it("takes merge drivers from jig_sha, never from the wave's start, which earlier workers wrote", () => {
    const { dir, seed, start, clone } = cloudOrigin();
    sh(seed, ["checkout", "-q", "-b", "integration", start]);
    const hostile = commit(seed, { ".gitattributes": "app/** merge=union\n" }, "an earlier wave's attributes");
    sh(seed, ["push", "-q", "origin", "HEAD:anvil/demo"]);
    sh(seed, ["checkout", "-q", "-b", "attempt", hostile]);
    commit(seed, { "app/code.txt": "attempt\n" }, "attempt");
    sh(seed, ["push", "-q", "origin", `HEAD:${CLOUD_BRANCH}`]);
    sh(seed, ["checkout", "-q", "dev"]);
    commit(seed, { "app/code.txt": "dev\n" }, "dev moved");
    sh(seed, ["push", "-q", "origin", "HEAD:dev"]);
    const report = startStep({ root: clone, pinDir: join(dir, "pin"), payload: cloudPayload(dir, { start_ref: hostile, jig_sha: start }) }, { env: { JIG_HEADLESS: "1" } });
    expect(report.ready).toBe(false);
    expect(report.problem).toBe(`merging origin/dev into the worker branch conflicts in app/code.txt; settle it only with git --no-replace-objects --attr-source=${start} -c core.attributesFile=/dev/null -c merge.default=text merge refs/remotes/origin/dev`);
    expect(readFileSync(join(clone, "app/code.txt"), "utf8")).toBe("attempt\n");
  });

  it("adds no memory line when the pinned commit turns the union off", () => {
    const { dir, seed, start, clone } = cloudOrigin();
    const pinned = commit(seed, { "jig.config.json": config(null) }, "union off");
    sh(seed, ["push", "-q", "origin", "HEAD:dev"]);
    const report = startStep({ root: clone, pinDir: join(dir, "pin"), payload: cloudPayload(dir, { start_ref: start, jig_sha: pinned }) }, { env: { JIG_HEADLESS: "1" } });
    expect(report).toEqual(expect.objectContaining({ ready: true, memory: null }));
    expect(readFileSync(join(clone, ".git/info/attributes"), "utf8").split("\n").filter(Boolean)).toEqual([".claude/agent-memory/** merge=union"]);
  });
});
