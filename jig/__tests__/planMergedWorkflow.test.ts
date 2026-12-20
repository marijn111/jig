import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkConfig } from "@/jig/bin/config-check.mjs";
import { plan, renderWorkflow, requiredKey } from "@/jig/bin/sync-jig.mjs";
import { JIG, hostConfig } from "./paths";

const yaml = createRequire(import.meta.url)("js-yaml") as { load(text: string): unknown };
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-plan-merged-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

type Step = { name?: string; id?: string; run?: string; uses?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Job = { name?: string; if?: string; permissions?: unknown; steps: Step[] };
type Workflow = { on: Record<string, unknown>; permissions: unknown; concurrency?: unknown; jobs: Record<string, Job> };

const TEMPLATE = readFileSync(join(JIG, "ci/plan-merged.yml"), "utf8");
const VERSIONS = JSON.parse(readFileSync(join(JIG, "versions.json"), "utf8"));
const config = hostConfig();
const switchedOn = { ...config, ci: { ...config.ci, autoDispatch: true } };
const text = renderWorkflow(TEMPLATE, { config: switchedOn, versions: VERSIONS }, "jig/ci/plan-merged.yml");
const wf = yaml.load(text) as Workflow;
const job = wf.jobs.dispatch;
const step = (name: string) => job.steps.find(s => s.name === name) as Step;
const PIN = "Pin jig/bin and the config from the base";
const DISPATCH = "Dispatch the graph for an added plan";
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };

let n = 0;

function git(cwd: string, args: string[]) {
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

describe("the plan-merged template", () => {
  it("opens with the requires marker, so it renders only while ci.autoDispatch is on", () => {
    expect(TEMPLATE.split("\n")[0]).toBe("# jig:requires ci.autoDispatch");
    expect(requiredKey(TEMPLATE)).toBe("ci.autoDispatch");
    const rendered = (autoDispatch: unknown) => {
      const root = join(tmpRoot, `render${++n}`);
      const ci = autoDispatch === undefined ? config.ci : { ...config.ci, autoDispatch };
      write(root, { "jig/versions.json": JSON.stringify(VERSIONS), "jig.config.json": JSON.stringify({ ci }), "jig/ci/plan-merged.yml": TEMPLATE });
      return plan(root).entries.map((e: { target: string }) => e.target);
    };
    for (const off of [undefined, null, false]) expect(rendered(off), String(off)).toEqual([]);
    expect(rendered(true)).toEqual([`${config.ci.outputDir}/plan-merged.yml`]);
  });

  it("names only keys config-check knows, passes with the flag on and refuses a flag that is not a boolean", () => {
    const root = join(tmpRoot, `check${++n}`);
    write(root, { "jig/ci/plan-merged.yml": TEMPLATE });
    const errorsFor = (cfg: typeof config) =>
      checkConfig(cfg, { root, env: { PATH: process.env.PATH } }).errors.filter((e: { key: string; rule: string }) => ["ci.autoDispatch", "ci.baseBranch"].includes(e.key) || e.rule === "token");
    expect(errorsFor(switchedOn)).toEqual([]);
    expect(errorsFor({ ...config, ci: { ...config.ci, autoDispatch: "true" } }).map((e: { key: string }) => e.key)).toEqual(["ci.autoDispatch"]);
  });

  it("renders to valid YAML with no token left", () => {
    expect(text).not.toMatch(/\{\{\s*(?:config|models)\.|\{\{[#/]/);
    expect(text).not.toContain("jig:requires");
  });
});

describe("the plan-merged workflow", () => {
  it("runs when a pull request into the base branch closes, and never on pull_request_target", () => {
    expect(wf.on).toEqual({ pull_request: { types: ["closed"], branches: [config.ci.baseBranch] } });
  });

  it("acts only on a merged pull request from this repository while JIG_PAUSE is empty", () => {
    expect(Object.keys(wf.jobs)).toEqual(["dispatch"]);
    expect(job.if).toBe("${{ github.event.pull_request.merged == true && github.event.pull_request.head.repo.full_name == github.repository && vars.JIG_PAUSE == '' }}");
  });

  it("holds contents: read, pull-requests: read and actions: write, nothing else", () => {
    expect(wf.permissions).toEqual({ contents: "read", "pull-requests": "read", actions: "write" });
    expect(job.permissions).toBeUndefined();
  });

  it("checks out the pre-merge base without credentials, and pins the config and jig/bin from it", () => {
    expect(job.steps[0].uses).toBe("actions/checkout@v4");
    expect(job.steps[0].with).toEqual({ ref: "${{ github.event.pull_request.base.sha }}", "persist-credentials": false });
    expect(job.steps.filter(s => s.uses).length).toBe(1);
    const pin = step(PIN);
    expect(pin.env).toEqual({ BASE_SHA: "${{ github.event.pull_request.base.sha }}" });
    expect(pin.run).toContain('git show "$BASE_SHA:jig.config.json" > "$pin/jig.config.json"');
    expect(pin.run).toContain('git archive "$BASE_SHA" jig/bin | tar -x -C "$pin"');
    const dispatch = step(DISPATCH);
    expect(dispatch.run).toContain('node "$pin/jig/bin/plan-from-pr.mjs" --root "$pin" --config "$pin/jig.config.json" --changed-files "$RUNNER_TEMP/changed.tsv" --format=path');
    expect(dispatch.run, "only the pinned bin runs").not.toMatch(/\bnode (?!"\$pin\/jig\/bin\/plan-from-pr\.mjs")/);
  });

  it("installs nothing and keeps every event value out of run: lines", () => {
    for (const s of job.steps) {
      expect(s.uses ?? "", s.name).not.toMatch(/setup-/);
      expect(s.run ?? "", s.name).not.toMatch(/\b(?:npm|npx|pnpm|yarn|pip3?|apt(?:-get)?|corepack)\b/);
      expect(s.run ?? "", s.name).not.toContain("${{");
    }
    expect(text).not.toMatch(/pull_request\.(?:title|body)|head\.ref|head\.label|github\.head_ref/);
    expect(step(DISPATCH).env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      REPO: "${{ github.repository }}",
      PR: "${{ github.event.pull_request.number }}",
      BASE_REF: "${{ github.event.pull_request.base.ref }}",
    });
  });
});

describe("the plan-merged scripts", () => {
  const BASE_CONFIG = JSON.stringify(config);

  /** A clone whose base commit carries `baseFiles`, checked out at a later commit that changes them as a pull request could. */
  function repo(baseFiles: Record<string, string | null>) {
    const work = join(tmpRoot, `repo${++n}`);
    mkdirSync(work, { recursive: true });
    git(work, ["init", "-q"]);
    cpSync(join(JIG, "bin"), join(work, "jig/bin"), { recursive: true });
    write(work, { "jig.config.json": BASE_CONFIG });
    for (const [rel, body] of Object.entries(baseFiles)) {
      if (body === null) rmSync(join(work, rel), { recursive: true, force: true });
      else write(work, { [rel]: body });
    }
    git(work, ["add", "-A"]);
    git(work, ["commit", "-q", "-m", "base"]);
    const base = git(work, ["rev-parse", "HEAD"]);
    rmSync(join(work, "jig/bin"), { recursive: true, force: true });
    write(work, {
      "jig/bin/plan-from-pr.mjs": 'console.log("docs/plans/pr.md");\n',
      "jig.config.json": JSON.stringify({ ...config, plan: { ...config.plan, dir: "elsewhere" } }),
    });
    git(work, ["add", "-A"]);
    git(work, ["commit", "-q", "-m", "merge"]);
    return { work, base };
  }

  type Answer = { files?: string | null; ref?: { out: string; rc: number } };

  /** Runs the pin step, then the dispatch step, with `gh` answering the files list and the ref read as `answer` says. */
  function run(r: { work: string; base: string }, answer: Answer) {
    const dir = join(tmpRoot, `run${++n}`);
    const bin = join(dir, "bin");
    const temp = join(dir, "temp");
    mkdirSync(bin, { recursive: true });
    mkdirSync(temp);
    if (answer.files !== null) writeFileSync(join(dir, "files.tsv"), answer.files ?? "");
    const ref = answer.ref ?? { out: "HTTP/2.0 404 Not Found\r\nContent-Type: application/json\r\n\r\n{\"message\":\"Not Found\"}", rc: 1 };
    writeFileSync(join(dir, "ref.txt"), ref.out);
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/bin/bash",
        `printf '%s\\n' "$*" >> "${dir}/calls"`,
        'case "$1 $2" in',
        `  "api repos/o/r/pulls/7/files") [[ -f "${dir}/files.tsv" ]] || exit 1; cat "${dir}/files.tsv" ;;`,
        `  "api --include") cat "${dir}/ref.txt"; exit ${ref.rc} ;;`,
        '  "workflow run") ;;',
        "  *) exit 64 ;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const env = { ...GIT_ENV, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: temp, BASE_SHA: r.base, GH_TOKEN: "t", REPO: "o/r", PR: "7", BASE_REF: "dev" };
    const pin = spawnSync("bash", ["-c", step(PIN).run ?? ""], { cwd: r.work, encoding: "utf8", env });
    const dispatch = pin.status === 0 ? spawnSync("bash", ["-c", step(DISPATCH).run ?? ""], { cwd: r.work, encoding: "utf8", env }) : null;
    const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [];
    return { pin, dispatch, calls, dispatched: calls.filter(c => c.startsWith("workflow run")) };
  }

  const FILES = "api repos/o/r/pulls/7/files --paginate --jq .[] | [.status, .filename] | @tsv";
  const REF = (slug: string) => `api --include repos/o/r/git/ref/heads/anvil/${slug}`;

  it("dispatches the graph on an added plan whose integration branch does not exist, from the base's code", () => {
    const res = run(repo({}), { files: "added\tdocs/plans/new-plan.md\n" });
    expect(res.pin.status, res.pin.stderr).toBe(0);
    expect(res.dispatch?.status, res.dispatch?.stderr).toBe(0);
    expect(res.calls).toEqual([FILES, REF("new-plan"), "workflow run anvil-graph.yml --repo o/r --ref dev -f plan=docs/plans/new-plan.md -f base=dev"]);
    expect(res.dispatch?.stdout).toContain("::notice::dispatched anvil-graph.yml on docs/plans/new-plan.md from dev");
  });

  it("skips a plan whose integration branch exists", () => {
    const r = repo({});
    for (const body of ['{"ref":"refs/heads/anvil/new-plan","object":{"sha":"abc"}}', '[{"ref":"refs/heads/anvil/new-plan"},{"ref":"refs/heads/anvil/new-plan-s1"}]']) {
      const res = run(r, { files: "added\tdocs/plans/new-plan.md\n", ref: { out: `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n${body}`, rc: 0 } });
      expect(res.dispatch?.status, body).toBe(0);
      expect(res.calls, body).toEqual([FILES, REF("new-plan")]);
      expect(res.dispatch?.stdout, body).toContain("::notice::anvil/new-plan already exists");
    }
  });

  it("dispatches when the ref read answers only the branches the name prefixes", () => {
    const res = run(repo({}), { files: "added\tdocs/plans/new-plan.md\n", ref: { out: 'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n[{"ref":"refs/heads/anvil/new-plan-s1"},{"ref":"refs/heads/anvil/new-plan-two"}]', rc: 0 } });
    expect(res.dispatch?.status, res.dispatch?.stderr).toBe(0);
    expect(res.dispatched).toEqual(["workflow run anvil-graph.yml --repo o/r --ref dev -f plan=docs/plans/new-plan.md -f base=dev"]);
  });

  it("stops without dispatching on any other answer to the ref read", () => {
    const answers = [
      { out: 'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"Resource not accessible by integration"}', rc: 1 },
      { out: 'HTTP/2.0 500 Internal Server Error\r\n\r\n{}', rc: 1 },
      { out: "", rc: 1 },
      { out: 'HTTP/2.0 200 OK\r\n\r\n{"ref":"refs/heads/anvil/new-plan"}', rc: 1 },
      { out: 'HTTP/2.0 409 Conflict\r\n\r\n{"message":"Git Repository is empty."}', rc: 1 },
      { out: 'HTTP/2.0 200 OK\r\n\r\n{"ref":"refs/heads/anvil/new-plan-s1"}', rc: 0 },
      { out: "HTTP/2.0 200 OK\r\n\r\nnot json", rc: 0 },
      { out: "HTTP/2.0 200 OK\r\n\r\n", rc: 0 },
    ];
    for (const ref of answers) {
      const res = run(repo({}), { files: "added\tdocs/plans/new-plan.md\n", ref });
      expect(res.dispatch?.status, ref.out).toBe(1);
      expect(res.dispatched, ref.out).toEqual([]);
      expect(res.dispatch?.stdout, ref.out).toContain("so nothing is dispatched");
    }
  });

  it("starts nothing, and stays green, for a pull request that does not only add one plan", () => {
    const r = repo({});
    for (const files of ["modified\tdocs/plans/old.md\n", "added\tdocs/plans/a.md\nadded\tdocs/plans/b.md\n", "added\tdocs/plans/a.md\nmodified\tREADME.md\n", "added\tdocs/a.md\n", "renamed\tdocs/plans/b.md\n", ""]) {
      const res = run(r, { files });
      expect(res.dispatch?.status, files).toBe(0);
      expect(res.calls, files).toEqual([FILES]);
      expect(res.dispatch?.stdout, files).toContain("::notice::this pull request does not only add one plan");
    }
  });

  it("keeps a file name with a newline or a tab on its one line, so it cannot pass for an added plan", () => {
    const filter = /--jq '([^']*)' > "\$RUNNER_TEMP\/changed\.tsv"/.exec(step(DISPATCH).run ?? "")?.[1];
    expect(filter).toBeDefined();
    const r = repo({});
    for (const filename of ["docs/plans/old-plan.md\nx", "x\ndocs/plans/old-plan.md", "docs/plans/a.md\tdocs/plans/old-plan.md"]) {
      const listed = spawnSync("jq", ["-r", filter ?? ""], { input: JSON.stringify([{ status: "added", filename }]), encoding: "utf8" });
      expect(listed.status, listed.stderr).toBe(0);
      expect(listed.stdout.split("\n").filter(Boolean), filename).toHaveLength(1);
      const res = run(r, { files: listed.stdout });
      expect(res.dispatch?.status, filename).toBe(0);
      expect(res.dispatched, filename).toEqual([]);
      expect(res.dispatch?.stdout, filename).toContain("::notice::this pull request does not only add one plan");
    }
  });

  it("refuses a plan whose integration branch would not be a valid branch name", () => {
    const r = repo({});
    for (const name of ["x.lock", "a.", "a..b"]) {
      const res = run(r, { files: `added\tdocs/plans/${name}.md\n` });
      expect(res.dispatch?.status, name).toBe(1);
      expect(res.calls, name).toEqual([FILES]);
      expect(res.dispatch?.stdout, name).toContain(`gives the integration branch 'anvil/${name}', which is not a valid branch name`);
    }
  });

  it("dispatches nothing when the changed files cannot be listed", () => {
    const res = run(repo({}), { files: null });
    expect(res.dispatch?.status).toBe(1);
    expect(res.dispatch?.stdout).toContain("::error::the pull request's changed files could not be listed, so nothing is dispatched");
    expect(res.dispatched).toEqual([]);
    expect(res.calls).toEqual([FILES]);
  });

  it("fails closed on a base whose plan-from-pr predates --changed-files, or that carries no jig/bin or config", () => {
    const old = run(repo({ "jig/bin/plan-from-pr.mjs": 'console.error(`plan-from-pr: unknown argument: ${process.argv[2]}`);\nprocess.exitCode = 2;\n' }), { files: "added\tdocs/plans/new-plan.md\n" });
    expect(old.dispatch?.status).toBe(1);
    expect(old.dispatch?.stdout).toContain("::error::plan-from-pr exited 2, so nothing is dispatched");
    expect(old.calls).toEqual([FILES]);
    for (const [missing, what] of [["jig/bin", "jig/bin/plan-from-pr.mjs"], ["jig.config.json", "jig.config.json"]]) {
      const res = run(repo({ [missing]: null }), { files: "added\tdocs/plans/new-plan.md\n" });
      expect(res.pin.status, missing).toBe(1);
      expect(res.pin.stdout, missing).toContain(`::error::the base carries no ${what}, so nothing is dispatched`);
      expect(res.calls, missing).toEqual([]);
    }
  });

  it("reads the plans directory from the base's config, not the merged tree's", () => {
    const res = run(repo({ "jig.config.json": JSON.stringify({ ...config, plan: { ...config.plan, dir: "plans" } }) }), { files: "added\tdocs/plans/new-plan.md\n" });
    expect(res.dispatch?.status).toBe(0);
    expect(res.calls).toEqual([FILES]);
    const moved = run(repo({ "jig.config.json": JSON.stringify({ ...config, plan: { ...config.plan, dir: "plans" } }) }), { files: "added\tplans/new-plan.md\n" });
    expect(moved.dispatched).toEqual(["workflow run anvil-graph.yml --repo o/r --ref dev -f plan=plans/new-plan.md -f base=dev"]);
  });
});
