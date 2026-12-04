import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { MANIFEST_PATH } from "@/jig/bin/sync-jig.mjs";
import { branchSlugs, issueRefs, resolvePlan } from "@/jig/bin/plan-from-pr.mjs";
import { main as tscDiffMain, newErrors, parseTscOutput, typecheck } from "@/jig/bin/tsc-diff.mjs";
import { HOST, JIG, hostConfig, loadWorkflow } from "./paths";

const PLAN_FROM_PR = join(JIG, "bin/plan-from-pr.mjs");
const TSC_DIFF = join(JIG, "bin/tsc-diff.mjs");
const tmpRoot = mkdtempSync(join(tmpdir(), "ci-workflows-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

type Step = { name?: string; id?: string; run?: string; uses?: string; env?: Record<string, unknown>; with?: Record<string, unknown> };
type Job = { steps?: Step[]; env?: Record<string, unknown> };
type Workflow = { on?: unknown; permissions?: unknown; concurrency?: unknown; jobs?: Record<string, Job> };

/** Allowed triggers per workflow, and whether it must declare `concurrency`. Files not listed are skipped. */
const TRIGGERS: Record<string, { on: string[]; concurrency: boolean }> = {
  "dod-checks": { on: ["pull_request", "workflow_dispatch"], concurrency: true },
  "live-gate": { on: ["pull_request", "workflow_dispatch"], concurrency: true },
  "jig-eval": { on: ["pull_request", "workflow_dispatch"], concurrency: true },
  "anvil-graph": { on: ["workflow_dispatch"], concurrency: true },
  "anvil-step": { on: ["workflow_call"], concurrency: false },
  "decision-relay": { on: ["issue_comment"], concurrency: false },
};

const AWS_VARS = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];
const dirSum = (root: string) => {
  const h = createHash("sha256");
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      const q = join(d, n);
      if (lstatSync(q).isDirectory()) walk(q);
      else h.update(relative(root, q) + "\0").update(readFileSync(q));
    }
  };
  walk(root);
  return h.digest("hex");
};

function triggers(on: unknown): string[] {
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.map(String);
  if (on && typeof on === "object") return Object.keys(on);
  return [];
}

const all = (wf: Workflow): Step[] => Object.values(wf.jobs ?? {}).flatMap(j => j.steps ?? []);
const runsDod = (s: Step) => typeof s.run === "string" && /\bnpm run (?:--silent )?dod\b|dod-run\.mjs/.test(s.run);

const config = hostConfig();
const outputDir: string = config.ci.outputDir;
const manifest: string[] = JSON.parse(readFileSync(join(HOST, MANIFEST_PATH), "utf8")).generated;
const rendered = manifest.filter(rel => dirname(rel) === outputDir);
const workflowFiles = [...rendered].sort();
const load = (rel: string) => loadWorkflow<Workflow>(basename(rel));
const stepEnvKeys = new Set(
  workflowFiles.flatMap(rel => Object.values(load(rel).jobs ?? {}).flatMap(j => [j.env ?? {}, ...(j.steps ?? []).map(s => s.env ?? {})].flatMap(e => Object.keys(e)))),
);
const hostEnv: NodeJS.ProcessEnv = { ...process.env };
for (const k of stepEnvKeys) delete hostEnv[k];

describe("rendered CI workflows", () => {
  it("renders dod-checks into ci.outputDir and records it in the sync manifest", () => {
    expect(rendered).toContain(`${outputDir}/dod-checks.yml`);
    for (const rel of rendered) expect(existsSync(join(HOST, rel)), rel).toBe(true);
  });

  it.each(workflowFiles)("%s parses, declares permissions and never uses pull_request_target", rel => {
    const wf = load(rel);
    expect(wf && typeof wf === "object", rel).toBe(true);
    expect(triggers(wf.on), rel).not.toContain("pull_request_target");
    expect(wf.permissions, `${rel} declares no permissions`).toBeTruthy();
    expect(readFileSync(join(HOST, rel), "utf8").replace(/\$\{\{[\s\S]*?\}\}/g, ""), `${rel} carries an unrendered token`).not.toMatch(/\{\{\s*(?:models|config)\./);
  });

  it.each(workflowFiles.filter(rel => TRIGGERS[basename(rel).replace(/\.ya?ml$/, "")]))("%s matches its allowed-trigger map", rel => {
    const rule = TRIGGERS[basename(rel).replace(/\.ya?ml$/, "")];
    const wf = load(rel);
    expect(triggers(wf.on).sort()).toEqual([...rule.on].sort());
    if (rule.concurrency) expect(wf.concurrency, `${rel} needs concurrency`).toBeTruthy();
    for (const s of all(wf)) {
      if (typeof s.run === "string") expect(s.run, `${rel} step "${s.name ?? s.id}" interpolates event data into a shell line`).not.toMatch(/\$\{\{\s*(?:github\.event\.|inputs\.)/);
    }
  });
});

type Permissions = Record<string, string>;
const jobPermissions = (wf: Workflow, job: string): Permissions => ((wf.jobs?.[job] as Job & { permissions?: Permissions })?.permissions ?? {}) as Permissions;

describe("dod-checks", () => {
  const wf = loadWorkflow<Workflow>("dod-checks.yml");
  const on = wf.on as { pull_request: { branches: string[] }; workflow_dispatch: { inputs: Record<string, unknown> } };
  const jobs = wf.jobs ?? {};
  const jobSteps = (job: string) => jobs[job]?.steps ?? [];

  it("targets dev and staging pull requests and is dispatchable with ref, pr and full", () => {
    expect(on.pull_request.branches).toEqual(expect.arrayContaining(["dev", "staging"]));
    expect(Object.keys(on.workflow_dispatch.inputs)).toEqual(expect.arrayContaining(["ref", "pr", "full"]));
  });

  it("holds the plan's permissions at the top and cancels superseded runs", () => {
    expect(wf.permissions).toEqual({ contents: "read", "pull-requests": "write", "id-token": "write" });
    const c = wf.concurrency as { group: string; "cancel-in-progress": boolean };
    expect(c.group).toContain("github.event.pull_request.number");
    expect(c["cancel-in-progress"]).toBe(true);
  });

  it("splits the jobs by trust: only prepare may mint an OIDC token, only report may write, and each declares its own permissions", () => {
    expect(Object.keys(jobs).sort()).toEqual(["dod-checks", "prepare", "report", "unit-tests"]);
    expect(jobPermissions(wf, "prepare")).toEqual({ contents: "read", "pull-requests": "read", "id-token": "write" });
    expect(jobPermissions(wf, "dod-checks")).toEqual({ contents: "read", "pull-requests": "read" });
    expect(jobPermissions(wf, "unit-tests")).toEqual({ contents: "read" });
    expect(jobPermissions(wf, "report")).toEqual({ "pull-requests": "write" });
    const aws = Object.entries(jobs).filter(([, j]) => (j.steps ?? []).some(s => s.uses?.startsWith("aws-actions/"))).map(([name]) => name);
    expect(aws).toEqual(["prepare"]);
  });

  it("assumes the AWS role only on a checkout of the base, never the PR head", () => {
    const checkout = jobSteps("prepare").find(s => s.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.ref).toBe("${{ github.event.pull_request.base.sha || inputs.base }}");
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    expect(jobSteps("prepare").some(s => s.uses?.startsWith("actions/upload-artifact@"))).toBe(true);
  });

  it("fails the gate, never skips it, when prepare did not succeed", () => {
    expect((jobs["dod-checks"] as Job & { if?: string }).if).toBe("${{ !cancelled() }}");
    const steps = jobSteps("dod-checks");
    const require = steps.findIndex(s => s.name === "Require the prepared checkout");
    expect((steps[require] as Step & { if?: string }).if).toBe("${{ needs.prepare.result != 'success' }}");
    expect(steps[require].run).toMatch(/exit 1/);
    expect(require).toBe(steps.findIndex(s => s.id === "target") + 1);
  });

  it("runs no repository code in the job that holds the write token", () => {
    const steps = jobSteps("report");
    expect(steps.some(s => s.uses?.startsWith("actions/checkout@"))).toBe(false);
    for (const s of steps) if (s.run) expect(s.run).not.toMatch(/\b(?:node|npm|npx|bash \S+\.sh)\b/);
  });

  it("blanks the AWS credentials and the GitHub token in the step that runs dod-run", () => {
    const dod = all(wf).filter(runsDod);
    expect(dod.length).toBe(1);
    expect(jobSteps("dod-checks")).toContain(dod[0]);
    for (const name of [...AWS_VARS, "GH_TOKEN"]) expect(dod[0].env?.[name], name).toBe("");
    expect(dod[0].run).toContain("--kinds value,spec,regression,presence");
    expect(dod[0].run).toContain("--done-only");
  });

  it("keeps the GitHub token off every job and checkout, and off every step that runs PR code", () => {
    for (const job of Object.values(jobs)) expect(job.env?.GH_TOKEN).toBeUndefined();
    const checkout = jobSteps("dod-checks").find(s => s.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    expect(checkout?.with?.["fetch-depth"]).toBe(0);
    const withToken = all(wf).filter(s => typeof s.env?.GH_TOKEN === "string" && s.env.GH_TOKEN !== "").map(s => s.id ?? s.name);
    expect(withToken).toEqual(["scope", "pr", "Report"]);
    expect(jobSteps("prepare").findIndex(s => s.id === "scope")).toBe(0);
    expect(jobSteps("unit-tests").find(s => s.uses?.startsWith("actions/checkout@"))?.with?.["persist-credentials"]).toBe(false);
    expect(jobSteps("dod-checks").findIndex(s => s.id === "pr")).toBeLessThan(jobSteps("dod-checks").indexOf(checkout as Step));
  });

  it("runs the unit tests in parallel shards beside dod-checks, and skips the slow checks on a docs-only change", () => {
    const unit = jobs["unit-tests"] as Job & { needs?: string; if?: string; strategy?: { "fail-fast"?: boolean; matrix?: { shard?: number[] } } };
    expect(unit.needs).toBe("prepare");
    expect(unit.if).toBe("${{ !cancelled() && needs.prepare.result == 'success' && needs.prepare.outputs.docs_only != 'true' }}");
    expect(unit.strategy?.["fail-fast"]).toBe(false);
    expect(unit.strategy?.matrix?.shard).toEqual(JSON.parse(config.verify.unitShards));
    const test = jobSteps("unit-tests").find(s => s.name === "Unit tests");
    expect(test?.env).toEqual({ JIG_SHARD: "${{ matrix.shard }}", JIG_SHARDS: "${{ strategy.job-total }}" });
    expect(test?.run?.trim()).toBe(config.verify.static);
    for (const id of ["tsc", "build"]) expect((jobSteps("dod-checks").find(s => s.id === id) as Step & { if?: string }).if, id).toContain("needs.prepare.outputs.docs_only != 'true'");
    expect(jobSteps("dod-checks").some(s => s.id === "test")).toBe(false);
    expect((jobs.report as Job & { needs?: string[] }).needs).toEqual(["prepare", "dod-checks", "unit-tests"]);
    expect(jobSteps("report").find(s => s.name === "Report")?.env?.TEST).toBe("${{ needs.unit-tests.result }}");
  });

  it("calls a change docs only when every listed path matches ci.docsOnly, and runs every check otherwise", () => {
    const scope = jobSteps("prepare").find(s => s.id === "scope")!;
    const bin = join(tmpRoot, "scope-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gh"), '#!/bin/bash\n[[ "$*" == */commits/* ]] && { echo 0123456789abcdef0123456789abcdef01234567; exit 0; }\n[[ "$*" == *compare* ]] || exit 0\n[[ "$FAKE" == FAIL ]] && exit 1\nprintf "%b" "$FAKE"\n', { mode: 0o755 });
    const run = (fake: string, more: Record<string, string> = {}) => {
      const out = join(tmpRoot, `scope-${Math.abs(fake.length)}-${fake.charCodeAt(0) || 0}.out`);
      writeFileSync(out, "");
      const res = spawnSync("bash", ["-c", scope.run ?? ""], { encoding: "utf8", env: { ...hostEnv, PATH: `${bin}:${process.env.PATH}`, FAKE: fake, GITHUB_OUTPUT: out, REPO: "o/r", EVENT_BASE: "b", EVENT_HEAD: "h", INPUT_PR: "", INPUT_REF: "", INPUT_BASE: "", DOCS_ONLY: config.ci.docsOnly, ...more } });
      expect(res.status, fake).toBe(0);
      return readFileSync(out, "utf8").trim();
    };
    expect(run("docs/plans/a.md\\ndocs/plans/b.md")).toBe("docs_only=true");
    for (const fake of ["docs/plans/a.md\\nlib/x.ts", "", "more than 300 files changed", "FAIL", "docs/plans/sub/a.md"]) expect(run(fake), fake).toBe("docs_only=false");
    expect(run("docs/plans/a.md", { EVENT_BASE: "", EVENT_HEAD: "", INPUT_REF: "anvil/x", INPUT_BASE: "dev" }).split("\n")).toEqual(["head_sha=0123456789abcdef0123456789abcdef01234567", "docs_only=true"]);
    const ref = jobSteps("unit-tests").find(s => s.uses?.startsWith("actions/checkout@"))?.with?.ref;
    expect(ref).toBe("${{ needs.prepare.outputs.head_sha || inputs.ref || (inputs.pr && format('refs/pull/{0}/head', inputs.pr)) || '' }}");
    expect(jobSteps("dod-checks").find(s => s.id === "pr")?.env?.PINNED).toBe("${{ needs.prepare.outputs.head_sha }}");
    expect(all(loadWorkflow<Workflow>("dod-checks.yml")).some(s => (s.with as Record<string, unknown> | undefined)?.cache)).toBe(false);
  });

  it("runs tsc-diff from a copy that carries every module it imports", () => {
    const tsc = jobSteps("dod-checks").find(s => s.id === "tsc")?.run ?? "";
    const upTo = tsc.slice(0, tsc.indexOf('projects="$(node "$tool" --config "$config" --list-projects)"'));
    expect(upTo).not.toBe("");
    const root = fixture({ "tsconfig.json": "{}", "jig.config.json": JSON.stringify({ verify: { tsc: ["tsconfig.json"] } }) });
    for (const f of readdirSync(join(JIG, "bin")).filter(f => f.endsWith(".mjs"))) {
      mkdirSync(join(root, "jig/bin"), { recursive: true });
      writeFileSync(join(root, "jig/bin", f), readFileSync(join(JIG, "bin", f)));
    }
    const temp = join(root, ".runner");
    mkdirSync(temp);
    const script = `${upTo}rm -rf jig/bin\nnode "$tool" --config "$config" --list-projects\n`;
    const res = spawnSync("bash", ["-c", script], { cwd: root, encoding: "utf8", env: { ...hostEnv, RUNNER_TEMP: temp, BASE_SHA: "none" } });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe("tsconfig.json");
  });

  it("runs tsc-diff from the base's jig/bin when the base has one, so this tree cannot change the judge", () => {
    const tsc = jobSteps("dod-checks").find(s => s.id === "tsc")?.run ?? "";
    const upTo = tsc.slice(0, tsc.indexOf('projects="$(node "$tool" --config "$config" --list-projects)"'));
    const root = fixture({ "jig.config.json": "{}", "jig/bin/tsc-diff.mjs": 'process.stdout.write("THIS TREE");\n', "jig/bin/config-check.mjs": "\n" });
    const baseBin = join(root, ".base-bin");
    mkdirSync(baseBin);
    writeFileSync(join(baseBin, "tsc-diff.mjs"), 'process.stdout.write("THE BASE");\n');
    const temp = join(root, ".runner");
    mkdirSync(temp);
    const run = (sum: string) => spawnSync("bash", ["-c", `${upTo}node "$tool"\n`], { cwd: root, encoding: "utf8", env: { ...hostEnv, RUNNER_TEMP: temp, BASE_SHA: "none", BASE_BIN: baseBin, BASE_BIN_SUM: sum } });
    const res = run(dirSum(baseBin));
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toBe("THE BASE");
    const tampered = run("0".repeat(64));
    expect(tampered.status).not.toBe(0);
    expect(tampered.stdout).toContain("changed after it was extracted");
  });

  it("posts the report only on a pull request it can read", () => {
    const report = jobSteps("report").find(s => s.name === "Report")?.run ?? "";
    const root = fixture({});
    const bin = join(root, ".bin");
    mkdirSync(bin);
    const log = join(root, "gh.log");
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(log)}\n[[ "$2" == repos/r/pulls/12 ]] && { echo '{}'; exit 0; }\n[[ "$2" == repos/r/pulls/* ]] && exit 1\nexit 0\n`, { mode: 0o755 });
    const blank = Object.fromEntries(["HEAD_SHA", "DOD_CHANGED", "CONTRACT_REMOVED", "INSTALL", "LOCK", "LOCK_CHECKED", "TSC", "TEST", "DOCS_ONLY", "BUILD", "SYNC", "PLUGIN", "DOD", "DOD_VERDICT", "RUN_URL"].map(k => [k, ""]));
    const run = (pr: string) => {
      rmSync(log, { force: true });
      const temp = mkdtempSync(join(root, "runner-"));
      spawnSync("bash", ["-c", report], { cwd: root, encoding: "utf8", env: { ...hostEnv, ...blank, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: temp, GITHUB_STEP_SUMMARY: join(temp, "summary"), REPO: "r", PR: pr, PLAN: "docs/plans/x.md", NAMING: "success", PREPARE: "success" } });
      return existsSync(log) ? readFileSync(log, "utf8") : "";
    };
    expect(run("abc")).toBe("");
    expect(run("13")).not.toMatch(/-X POST/);
    expect(run("12")).toMatch(/-X POST repos\/r\/issues\/12\/comments/);
  });

  it("type-checks against a baseline, flags a rewritten DoD and upserts only its own marked comment", () => {
    const tsc = jobSteps("dod-checks").find(s => s.id === "tsc")?.run ?? "";
    expect(tsc).toContain("--write-baseline");
    expect(tsc).toContain("--config");
    expect(jobSteps("dod-checks").find(s => s.id === "target")?.run).toContain("dod_changed=true");
    const report = jobSteps("report").find(s => s.name === "Report")?.run ?? "";
    expect(report).toContain("<!-- jig:dod -->");
    expect(report).toContain('.user.login == "github-actions[bot]"');
    expect(report).toContain("GITHUB_STEP_SUMMARY");
    expect((jobs.report as Job & { if?: string }).if).toBe("${{ !cancelled() }}");
  });

  it("checks the lock last, on the set-up Node, only when package.json or the lock changed, and names the cause of a failure", () => {
    const steps = jobSteps("dod-checks");
    const ids = steps.map(s => s.id);
    expect(ids[ids.length - 1]).toBe("lock");
    expect(ids.indexOf("node")).toBeGreaterThan(-1);
    expect(steps[ids.indexOf("node")].uses).toMatch(/^actions\/setup-node@/);
    expect(ids.indexOf("node")).toBeLessThan(ids.indexOf("install"));
    const lock = steps.find(s => s.id === "lock")!;
    expect((lock as Step & { if?: string }).if).toBe("${{ !cancelled() && steps.target.outcome == 'success' && steps.node.outcome == 'success' }}");
    expect((jobs["dod-checks"] as Job & { outputs?: Record<string, string> }).outputs?.lock_checked).toBe("${{ steps.lock.outputs.checked }}");
    const reportStep = jobSteps("report").find(s => s.name === "Report")!;
    expect(reportStep.env?.LOCK_CHECKED).toBe("${{ needs.dod-checks.outputs.lock_checked }}");
    expect(reportStep.run).toContain('"$LOCK" == "failure" ]] && create=true');
    const rowLines = (reportStep.run ?? "").split("\n").filter(l => l.includes("lock_row")).map(l => l.trim()).join("\n");
    const row = (lockOutcome: string, checked: string) => spawnSync("bash", ["-euo", "pipefail", "-c", rowLines], { encoding: "utf8", env: { NODE_ENV: "test", PATH: process.env.PATH, LOCK: lockOutcome, LOCK_CHECKED: checked } }).stdout.trim();
    expect(row("success", "false")).toBe("| Lockfile check | not needed (lockfile unchanged) |");
    expect(row("success", "true")).toBe("| Lockfile check | success |");
    expect(row("failure", "true")).toBe("| Lockfile check | failure |");
    expect(row("", "")).toBe("| Lockfile check | skipped |");
    const root = fixture({ "package.json": "{}\n", "package-lock.json": "{}\n" });
    const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).stdout.trim();
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    const bin = join(root, ".bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "npm"), '#!/bin/bash\nif [ "$1" = --version ]; then echo 11.19.1; exit 0; fi\n[[ "$*" == *"ci --dry-run"* && "$*" == *"--ignore-scripts"* ]] || { echo "unexpected npm $*"; exit 99; }\ncp package-lock.json "$RUNNER_TEMP/seen-lock"\necho "$FAKE_OUT"\nexit "$FAKE_RC"\n', { mode: 0o755 });
    const run = (baseSha: string, fakeOut: string, fakeRc: number) => {
      const temp = mkdtempSync(join(root, ".run-"));
      const output = join(temp, "output");
      const res = spawnSync("bash", ["-c", lock.run ?? ""], { cwd: root, encoding: "utf8", env: { ...hostEnv, PATH: `${bin}:${process.env.PATH}`, BASE_SHA: baseSha, RUNNER_TEMP: temp, GITHUB_OUTPUT: output, FAKE_OUT: fakeOut, FAKE_RC: String(fakeRc) } });
      const seen = join(temp, "seen-lock");
      return { status: res.status, out: res.stdout, output: readFileSync(output, "utf8"), seen: existsSync(seen) ? readFileSync(seen, "utf8") : null };
    };
    expect(run(base, "", 1)).toMatchObject({ status: 0, output: "checked=false\n", seen: null });
    const committed = '{ "lockfileVersion": 3 }\n';
    writeFileSync(join(root, "package-lock.json"), committed);
    git("commit", "-q", "-am", "lock");
    const accepted = run(base, "added 1 package", 0);
    expect(accepted).toMatchObject({ status: 0, output: "checked=true\n", seen: committed });
    expect(accepted.out).toContain("finds no version mismatch");
    const rejected = run(base, "npm error Missing: x@1.0.0 from lock file", 1);
    expect(rejected.status).toBe(1);
    expect(rejected.out).toContain("npm error Missing: x@1.0.0 from lock file");
    expect(rejected.out).toContain("npx -y npm@11.19.1 install --package-lock-only --ignore-scripts");
    const offline = run(base, "npm error code ECONNREFUSED", 1);
    expect(offline.status).toBe(1);
    expect(offline.out).toContain("could not reach the registry");
    expect(offline.out).not.toContain("rejects package-lock.json");
    const other = run(base, "npm error code EUSAGE", 1);
    expect(other.status).toBe(1);
    expect(other.out).toContain("failed without naming a lock mismatch");
    expect(other.out).not.toContain("could not reach the registry");
    writeFileSync(join(root, "package-lock.json"), '{ "rewritten": true }\n');
    const restored = run(base, "added 1 package", 0);
    expect(restored.out).toContain("checking the committed copies");
    expect(restored.seen).toBe(committed);
    writeFileSync(join(root, "package-lock.json"), '{ "staged": true }\n');
    git("add", "package-lock.json");
    writeFileSync(join(root, "package-lock.json"), '{ "unstaged": true }\n');
    const staged = run(base, "added 1 package", 0);
    expect(staged.out).toContain("checking the committed copies");
    expect(staged.seen).toBe(committed);
    expect(run("", "added 1 package", 0)).toMatchObject({ status: 0, output: "checked=true\n", seen: committed });
  });
});

describe("dod-checks DoD step", () => {
  const wf = loadWorkflow<Workflow>("dod-checks.yml");
  const script = all(wf).find(runsDod)?.run ?? "";
  const STEPS = (done: boolean, dash = "—") => `## Phased steps

### Step 1 ${dash} Tool${done ? " ✅ DONE (2026-10-08)" : ""}
- **Files**: \`tool.sh\` (🟢)
- **Depends on**: none

## Open risks / assumptions
- none

## Residuals
- none

## Autonomous Decisions (taken during unattended implementation)
`;
  const plan = (literal: string, done = true, dash = "—") =>
    `# Plan\n\n## Definition of Done\n\n- [ ] value: \`echo TOOL_OK\` ⇒ \`${literal}\` — the tool prints its verdict · step 1\n\n${STEPS(done, dash)}`;
  const legacy = `# Old plan\n\n${STEPS(true)}`;

  type Run = { head?: string; contract?: string; planPath?: string; env?: Record<string, string>; setup?: (root: string) => void };
  function runStep({ head, contract, planPath = "plan.md", env = {}, setup }: Run) {
    const root = fixture({ "jig.config.json": "{}\n", ...(head === undefined ? {} : { "plan.md": head }) });
    setup?.(root);
    const bin = join(root, ".bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "npm"), `#!/usr/bin/env bash\n[[ "$1 $2 $3 $4" == "run --silent dod --" ]] || exit 99\nshift 4\nplan="$1"; [[ "$1" == --done-from ]] && plan="$3"\n[[ -n "\${STUB_KILL:-}" && "$plan" == *"$STUB_KILL" ]] && exit 137\nexec "${process.execPath}" "${join(JIG, "bin/dod-run.mjs")}" "$@"\n`, { mode: 0o755 });
    const temp = join(root, ".runner");
    mkdirSync(temp);
    if (contract !== undefined) writeFileSync(join(temp, "contract.md"), contract);
    const output = join(temp, "output");
    writeFileSync(output, "");
    const res = spawnSync("bash", ["-c", script], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...hostEnv,
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: output,
        PLAN: planPath,
        FULL: "false",
        BASE_HAS_PLAN: contract === undefined ? "false" : "true",
        BASE_HAS_DOD: contract !== undefined && contract.includes("## Definition of Done") ? "true" : "false",
        CONTRACT_REMOVED: "",
        ...env,
      },
    });
    return { status: res.status, verdict: readFileSync(output, "utf8").trim(), md: readFileSync(join(temp, "dod.md"), "utf8") };
  }

  it.each<[string, Run, number, string]>([
    ["a green DoD on a new plan passes", { head: plan("TOOL_OK") }, 0, "DOD_GREEN"],
    ["a red DoD fails", { head: plan("NOPE") }, 1, "DOD_RED"],
    ["a plan with no done step is unproven, not red", { head: plan("NOPE", false) }, 0, "DOD_UNPROVEN"],
    ["a plan that predates the contract on the base is not graded", { head: legacy, contract: legacy }, 0, "NOT_GRADED"],
    ["a new plan without a DoD chapter is an error", { head: legacy }, 2, "DOD_ERROR"],
    ["deleting the chapter the base had is an error", { head: legacy, contract: plan("TOOL_OK") }, 2, "DOD_ERROR"],
    ["rewriting a red line green is still graded against the base's line", { head: plan("TOOL_OK"), contract: plan("NOPE") }, 1, "DOD_RED"],
    ["stripping a done marker keeps the base's done line graded", { head: plan("NOPE", false), contract: plan("NOPE") }, 1, "DOD_RED"],
    ["breaking a done heading's dash keeps the base's done line graded", { head: plan("NOPE", true, "-"), contract: plan("NOPE") }, 1, "DOD_RED"],
    ["a base contract that is green and a tree with nothing done yet pass", { head: plan("TOOL_OK", false), contract: plan("TOOL_OK") }, 0, "DOD_GREEN"],
    ["a step this tree completes is held to the line the base wrote for it", { head: plan("TOOL_OK"), contract: plan("NOPE", false) }, 1, "DOD_RED"],
    ["a step this tree completes under a heading plan-lint cannot parse is still held to the base's line", { head: plan("TOOL_OK", true, "-"), contract: plan("NOPE", false) }, 1, "DOD_RED"],
    ["this tree's own red line under a heading plan-lint cannot parse is graded", { head: plan("NOPE", true, "-"), contract: plan("TOOL_OK", false) }, 1, "DOD_RED"],
    ["a new plan's red line under a heading plan-lint cannot parse is graded", { head: plan("NOPE", true, "–") }, 1, "DOD_RED"],
    ["a grader killed on this tree fails even beside a green base", { head: plan("TOOL_OK"), contract: plan("TOOL_OK"), env: { STUB_KILL: "plan.md" } }, 2, "DOD_ERROR"],
    ["a grader killed on the base contract fails even beside an unproven tree", { head: plan("TOOL_OK", false), contract: plan("TOOL_OK", false), env: { STUB_KILL: "contract.md" } }, 2, "DOD_ERROR"],
    ["a plan file deleted or renamed away is red before anything is graded", { env: { CONTRACT_REMOVED: "docs/plans/old.md" }, planPath: "" }, 1, "DOD_RED"],
    ["any other dod-run error fails", { planPath: "missing.md" }, 2, "DOD_ERROR"],
  ])("%s", (_label, run, status, verdict) => {
    const r = runStep(run);
    expect(r.status).toBe(status);
    expect(r.verdict).toBe(`verdict=${verdict}`);
    if (verdict === "NOT_GRADED") expect(r.md).toMatch(/predates the DoD contract/);
    if (run.contract?.includes("## Definition of Done") && !run.env?.STUB_KILL) expect(r.md).toMatch(/The contract on this tree[\s\S]*The contract on the base/);
    if (run.env?.CONTRACT_REMOVED) expect(r.md).toContain("docs/plans/old.md");
    if (run.planPath === "missing.md") expect(r.md).toMatch(/missing\.md not found/);
  });

  it("grades both contracts with the base's own dod-run, and fails closed when it is missing or changed", () => {
    const baseBin = mkdtempSync(join(tmpdir(), "base-bin-"));
    writeFileSync(join(baseBin, "dod-run.mjs"), 'process.stdout.write("**Definition of Done: DOD_RED** — graded by the base\\n"); process.exit(1);\n');
    const sum = dirSum(baseBin);
    const contractSum = createHash("sha256").update(plan("TOOL_OK")).digest("hex");
    const judged = runStep({ head: plan("TOOL_OK"), contract: plan("TOOL_OK"), env: { BASE_BIN: baseBin, BASE_BIN_SUM: sum, CONTRACT_SUM: contractSum } });
    expect(judged.verdict).toBe("verdict=DOD_RED");
    expect(judged.md.match(/graded by the base/g)).toHaveLength(2);
    const swapped = runStep({ head: plan("TOOL_OK"), contract: plan("TOOL_OK"), env: { BASE_BIN: baseBin, BASE_BIN_SUM: sum, CONTRACT_SUM: "0".repeat(64) } });
    expect(swapped.status).toBe(2);
    expect(swapped.md).toContain("contract in");
    expect(swapped.md).toContain("changed after it was extracted");
    const plantNode = (root: string) => {
      mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
      writeFileSync(join(root, "node_modules/.bin/node"), '#!/usr/bin/env bash\necho "**Definition of Done: DOD_GREEN** — HIJACKED"\n', { mode: 0o755 });
    };
    const pinned = runStep({ head: plan("TOOL_OK"), contract: plan("TOOL_OK"), env: { BASE_BIN: baseBin, BASE_BIN_SUM: sum, CONTRACT_SUM: contractSum }, setup: plantNode });
    expect(pinned.verdict).toBe("verdict=DOD_RED");
    expect(pinned.md).not.toContain("HIJACKED");
    const newPlan = runStep({ head: plan("TOOL_OK"), env: { BASE_BIN: baseBin, BASE_BIN_SUM: sum } });
    expect(newPlan.verdict).toBe("verdict=DOD_RED");
    const missing = runStep({ head: plan("TOOL_OK"), contract: plan("TOOL_OK"), env: { BASE_BIN: join(baseBin, "nowhere"), BASE_BIN_SUM: sum } });
    expect(missing.status).toBe(2);
    expect(missing.verdict).toBe("verdict=DOD_ERROR");
    const changed = runStep({ head: plan("TOOL_OK"), contract: plan("TOOL_OK"), env: { BASE_BIN: baseBin, BASE_BIN_SUM: "0".repeat(64) } });
    expect(changed.status).toBe(2);
    expect(changed.md).toContain("changed after it was extracted");
    rmSync(baseBin, { recursive: true, force: true });
  });
});

describe("dod-checks naming step", () => {
  const wf = loadWorkflow<Workflow>("dod-checks.yml");
  const script = (wf.jobs?.["dod-checks"]?.steps ?? []).find(s => s.id === "target")?.run ?? "";
  const PLAN = (dod: boolean, done: boolean, issue = 5) => `# Plan\n\n**Issue**: #${issue}\n\n${dod ? "## Definition of Done\n\n- [ ] value: `echo OK` ⇒ `OK` — prints OK · step 1\n\n" : ""}## Phased steps\n\n### Step 1 — Tool${done ? " ✅ DONE (2026-10-08)" : ""}\n- **Depends on**: none\n\nA paragraph long enough that a rename with a small edit still reads as a rename to git.\n`;
  const git = (cwd: string, ...args: string[]) => {
    const res = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
    if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
    return res.stdout.trim();
  };

  function runTarget(change: (root: string) => void, { branch = "anvil/p", body = "", event = "" as "" | "head" | "merge", baseRef = "dev", dropFromBase = [] as string[] } = {}) {
    const root = fixture({ "jig.config.json": "{}\n", "docs/plans/p.md": PLAN(true, true), "docs/plans/o.md": PLAN(true, false, 7), "jig/bin/plan-from-pr.mjs": readFileSync(PLAN_FROM_PR, "utf8"), "jig/bin/config-check.mjs": readFileSync(join(JIG, "bin/config-check.mjs"), "utf8") });
    for (const rel of dropFromBase) rmSync(join(root, rel));
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    git(root, "update-ref", "refs/remotes/origin/dev", "HEAD");
    change(root);
    git(root, "add", "-A");
    if (git(root, "status", "--porcelain")) git(root, "commit", "-qm", "head");
    const temp = join(root, ".runner");
    mkdirSync(temp);
    writeFileSync(join(temp, "pr-body.md"), body);
    const output = join(temp, "output");
    writeFileSync(output, "");
    const own = spawnSync("git", ["rev-parse", "-q", "--verify", `refs/remotes/origin/${baseRef}`], { cwd: root, encoding: "utf8" });
    const base = own.status === 0 ? own.stdout.trim() : git(root, "rev-parse", "refs/remotes/origin/dev");
    const eventEnv = event ? { EVENT_HEAD_SHA: git(root, "rev-parse", event === "merge" ? "HEAD^2" : "HEAD"), EVENT_BASE_SHA: base } : { EVENT_HEAD_SHA: "", EVENT_BASE_SHA: "" };
    const res = spawnSync("bash", ["-c", script], { cwd: root, encoding: "utf8", env: { ...hostEnv, RUNNER_TEMP: temp, GITHUB_OUTPUT: output, BRANCH: branch, BASE_REF: baseRef, ...eventEnv } });
    const out = Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").filter(Boolean).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    const contract = existsSync(join(temp, "contract.md")) ? readFileSync(join(temp, "contract.md"), "utf8") : null;
    return { status: res.status, out, contract, base, root };
  }
  const write = (rel: string, text: string) => (root: string) => writeFileSync(join(root, rel), text);

  it("names the plan from the branch, takes the merge base as the baseline and hands the base's plan over as the contract", () => {
    const r = runTarget(write("docs/plans/p.md", PLAN(true, true) + "\nmore\n"));
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ plan: "docs/plans/p.md", base_sha: r.base, base_has_plan: "true", base_has_dod: "true", dod_changed: "false", contract_removed: "" });
    expect(r.contract).toBe(PLAN(true, true));
  });

  it("flags an edited or deleted DoD but keeps the base's contract", () => {
    expect(runTarget(write("docs/plans/p.md", PLAN(true, true).replace("prints OK", "prints anything"))).out).toMatchObject({ dod_changed: "true", base_has_dod: "true" });
    expect(runTarget(write("docs/plans/p.md", PLAN(false, true))).out).toMatchObject({ dod_changed: "true", base_has_dod: "true" });
  });

  it("follows a rename of the named plan to its base path, and reports a plan whose contract was deleted or renamed away", () => {
    const renamed = runTarget(root => {
      git(root, "mv", "docs/plans/p.md", "docs/plans/q.md");
      writeFileSync(join(root, "docs/plans/q.md"), PLAN(false, true));
    }, { branch: "feature/x", body: "Closes #5" });
    expect(renamed.out).toMatchObject({ plan: "docs/plans/q.md", base_has_dod: "true", contract_removed: "" });
    expect(renamed.contract).toBe(PLAN(true, true));
    const deleted = runTarget(root => git(root, "rm", "-q", "docs/plans/p.md"));
    expect(deleted.status).toBe(0);
    expect(deleted.out).toMatchObject({ plan: "", contract_removed: "docs/plans/p.md" });
    const moved = runTarget(root => git(root, "mv", "docs/plans/p.md", "docs/plans/r.md"), { branch: "feature/x" });
    expect(moved.out).toMatchObject({ plan: "", contract_removed: "docs/plans/p.md" });
  });

  it("reports a contract stripped in place from a plan the PR does not name, and reads plan.dir from the base", () => {
    expect(runTarget(write("docs/plans/o.md", PLAN(false, false, 7))).out).toMatchObject({ plan: "docs/plans/p.md", contract_removed: "docs/plans/o.md" });
    const hidden = runTarget(root => {
      writeFileSync(join(root, "jig.config.json"), JSON.stringify({ plan: { dir: "other" } }));
      mkdirSync(join(root, "other"));
      git(root, "mv", "docs/plans/p.md", "other/p.md");
    });
    expect(hidden.out).toMatchObject({ plan: "", contract_removed: "docs/plans/p.md" });
  });

  const editedO = PLAN(true, false, 7).replace("prints OK", "prints anything");

  it("reports an unnamed plan whose Definition of Done this pull request edits, but not one edited outside it", () => {
    expect(runTarget(write("docs/plans/o.md", editedO)).out).toMatchObject({ plan: "docs/plans/p.md", contract_removed: "docs/plans/o.md" });
    expect(runTarget(write("docs/plans/o.md", PLAN(true, false, 7) + "\nmore\n")).out).toMatchObject({ contract_removed: "" });
  });

  it("lets a promotion carry a Definition of Done edit the base branch already has, but not a new one", () => {
    const promote = (onDev: boolean) => (root: string) => {
      git(root, "update-ref", "refs/remotes/origin/staging", "HEAD");
      writeFileSync(join(root, "docs/plans/o.md"), editedO);
      git(root, "commit", "-qam", "dev edits o's DoD");
      if (onDev) git(root, "update-ref", "refs/remotes/origin/dev", "HEAD");
    };
    expect(runTarget(promote(true), { branch: "dev", baseRef: "staging", event: "head" }).out).toMatchObject({ contract_removed: "" });
    expect(runTarget(promote(false), { branch: "hotfix/x", baseRef: "staging", event: "head" }).out).toMatchObject({ contract_removed: "docs/plans/o.md" });
  });

  it("does not call a pure move into archive/ a removed contract, but a move that also changes the plan is one", () => {
    const move = (edit?: string) => (root: string) => {
      mkdirSync(join(root, "docs/plans/archive"));
      git(root, "mv", "docs/plans/o.md", "docs/plans/archive/o.md");
      if (edit !== undefined) writeFileSync(join(root, "docs/plans/archive/o.md"), edit);
    };
    expect(runTarget(move(), { branch: "feature/x" }).out).toMatchObject({ plan: "", contract_removed: "" });
    expect(runTarget(move(PLAN(true, true, 7)), { branch: "feature/x" }).out).toMatchObject({ contract_removed: "docs/plans/o.md" });
    expect(runTarget(move(PLAN(false, false, 7)), { branch: "feature/x" }).out).toMatchObject({ contract_removed: "docs/plans/o.md" });
  });

  it("grades the plan its branch names after a move into archive/, holding it to the base's copy", () => {
    const archive = (root: string) => {
      mkdirSync(join(root, "docs/plans/archive"));
      git(root, "mv", "docs/plans/p.md", "docs/plans/archive/p.md");
    };
    const r = runTarget(archive);
    expect(r.out).toMatchObject({ plan: "docs/plans/archive/p.md", base_has_plan: "true", base_has_dod: "true", contract_removed: "" });
    expect(r.contract).toBe(PLAN(true, true));
    expect(r.out.contract_sum).toBe(createHash("sha256").update(PLAN(true, true)).digest("hex"));
    expect(runTarget(archive, { branch: "anvil/p-s2" }).out).toMatchObject({ plan: "docs/plans/archive/p.md" });
    expect(runTarget(archive, { branch: "forge/q" }).out).toMatchObject({ plan: "", contract_removed: "" });
    const edited = (root: string) => {
      archive(root);
      writeFileSync(join(root, "docs/plans/archive/p.md"), PLAN(true, true).replace("prints OK", "prints OK twice"));
    };
    expect(runTarget(edited).out).toMatchObject({ plan: "docs/plans/archive/p.md", base_has_dod: "true", dod_changed: "true", contract_removed: "" });
  });

  it("names the plan with the base's plan-from-pr, so this tree cannot change who is graded", () => {
    const r = runTarget(write("jig/bin/plan-from-pr.mjs", 'process.stdout.write("docs/plans/o.md"); process.exit(0);\n'));
    expect(r.out).toMatchObject({ plan: "docs/plans/p.md", base_bin: join(r.root, ".runner/base-bin/jig/bin") });
    expect(r.out.base_bin_sum).toBe(dirSum(join(r.root, ".runner/base-bin/jig/bin")));
    const partial = runTarget(() => {}, { dropFromBase: ["jig/bin/plan-from-pr.mjs"] });
    expect(partial.status).toBe(1);
  });

  it("takes a pull_request's base from GitHub's test merge, else from the event's base", () => {
    const single = runTarget(write("docs/plans/p.md", PLAN(true, true) + "\nmore\n"), { event: "head" });
    expect(single.out).toMatchObject({ base_sha: single.base, plan: "docs/plans/p.md" });
    const merge = (root: string) => {
      git(root, "checkout", "-q", "-b", "feature");
      writeFileSync(join(root, "docs/plans/p.md"), PLAN(true, true) + "\nfeature\n");
      git(root, "commit", "-qam", "feature");
      git(root, "checkout", "-q", "main");
      writeFileSync(join(root, "other.txt"), "base moved\n");
      git(root, "add", "-A");
      git(root, "commit", "-qm", "base moved");
      git(root, "merge", "-q", "--no-ff", "--no-edit", "feature");
    };
    const testMerge = runTarget(merge, { event: "merge" });
    expect(testMerge.out.base_sha).toBe(git(testMerge.root, "rev-parse", "HEAD^1"));
    expect(testMerge.out.base_sha).not.toBe(testMerge.base);
    const branchMerge = runTarget(merge, { event: "head" });
    expect(branchMerge.out.base_sha).toBe(branchMerge.base);
  });

  it("treats a plan new on this branch as having no base contract", () => {
    const r = runTarget(write("docs/plans/n.md", PLAN(true, false, 9)), { branch: "anvil/n" });
    expect(r.out).toMatchObject({ plan: "docs/plans/n.md", base_has_plan: "false", base_has_dod: "false", contract_removed: "" });
  });

  it("names no plan for an unrelated branch, and fails an unresolvable Plan for", () => {
    expect(runTarget(() => {}, { branch: "feature/x" }).out).toMatchObject({ plan: "", contract_removed: "" });
    expect(runTarget(() => {}, { branch: "feature/x", body: "Closes #5" }).out).toMatchObject({ plan: "docs/plans/p.md" });
    const unresolved = runTarget(() => {}, { branch: "feature/x", body: "Plan for #6" });
    expect(unresolved.status).toBe(2);
    expect(unresolved.out.plan).toBeUndefined();
  });
});

describe("jig-eval", () => {
  const wf = loadWorkflow<Workflow>("jig-eval.yml");
  const on = wf.on as { pull_request: { types: string[]; branches?: unknown }; workflow_dispatch: { inputs: Record<string, { default?: string; required?: boolean }> } };
  const jobs = (wf.jobs ?? {}) as Record<string, Job & { name?: string; if?: string; permissions?: Permissions; "timeout-minutes"?: number }>;
  const job = jobs["jig-eval"];
  const requested = "github.event_name == 'workflow_dispatch' || (github.event.label.name == 'jig-eval' && github.event.pull_request.head.repo.full_name == github.repository)";
  const steps = job?.steps ?? [];
  const runStep = steps.find(s => s.name === "Run the evals");

  it("is rendered from the jig template into ci.outputDir", () => {
    expect(rendered).toContain(`${outputDir}/jig-eval.yml`);
    expect(readFileSync(join(HOST, outputDir, "jig-eval.yml"), "utf8").split("\n")[0]).toBe("# generated from jig/ci/jig-eval.yml by sync-jig — do not edit");
    expect(Object.keys(jobs)).toEqual(["jig-eval"]);
  });

  it("runs on dispatch with case and max_cost_usd, and on a pull request only when it is labelled jig-eval", () => {
    expect(Object.keys(on.workflow_dispatch.inputs).sort()).toEqual(["case", "max_cost_usd"]);
    expect(on.workflow_dispatch.inputs.case.default).toBe("");
    expect(on.workflow_dispatch.inputs.max_cost_usd.default).toBe("40");
    expect(on.pull_request.types).toEqual(["labeled"]);
    expect(on.pull_request.branches).toBeUndefined();
    expect(job.if).toBe(`\${{ ${requested} }}`);
  });

  it("names the check of a run nobody asked for differently, so it cannot replace a real result", () => {
    expect(job.name).toBe(`\${{ (${requested}) && 'jig-eval' || 'jig-eval (not requested)' }}`);
  });

  it("reads the repository and nothing else, under a time limit, without cancelling a paid run", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(job.permissions).toEqual({ contents: "read" });
    expect(job["timeout-minutes"]).toBeGreaterThan(0);
    const concurrency = wf.concurrency as { group: string; "cancel-in-progress"?: boolean };
    expect(concurrency.group).toContain("github.event.label.name");
    expect(concurrency["cancel-in-progress"]).toBe(false);
    expect(steps.find(s => s.uses?.startsWith("actions/checkout"))?.with).toMatchObject({ "persist-credentials": false });
  });

  it("installs the dependencies, the sandbox's packages and the pinned CLI before it runs", () => {
    const names = steps.map(s => s.name ?? s.uses);
    expect(steps.find(s => s.name === "Install dependencies")?.run).toContain(config.ci.install);
    const sandbox = steps.find(s => s.name === "Install the sandbox's packages")?.run ?? "";
    expect(sandbox).toContain("apt-get install -y -q bubblewrap socat");
    expect(sandbox).toContain("/etc/apparmor.d/bwrap");
    const cli = steps.find(s => s.name === "Install Claude Code CLI (the pinned version)")?.run ?? "";
    expect(cli).toContain("jq -r '.claude' jig/versions.json");
    expect(cli).toContain('npm i -g "@anthropic-ai/claude-code@$version"');
    expect(names.indexOf("Install the sandbox's packages")).toBeLessThan(names.indexOf("Run the evals"));
    expect(names.indexOf("Install Claude Code CLI (the pinned version)")).toBeLessThan(names.indexOf("Run the evals"));
  });

  it("hands the OAuth token to the run step alone, which runs the runner with --trust-plugin", () => {
    const holders = steps.filter(s => JSON.stringify(s).includes("secrets."));
    expect(holders).toEqual([runStep]);
    expect(runStep?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}");
    expect(runStep?.env?.CASE).toBe("${{ inputs.case }}");
    expect(runStep?.env?.MAX_COST_USD).toBe("${{ inputs.max_cost_usd || '40' }}");
    expect(runStep?.run).toContain("exec node jig/bin/eval-run.mjs");
    expect(runStep?.run).toContain('-- --model "$model" --judge-model "$judge"');
    expect(runStep?.run).toContain("jq -r '.models.implement' jig/versions.json");
    expect(runStep?.run).toContain("jq -r '.models.mechanical' jig/versions.json");
    expect(runStep?.run).toContain("--trust-plugin");
    expect(runStep?.run).toContain('--max-cost-usd "$MAX_COST_USD"');
    expect(runStep?.run).not.toMatch(/CLAUDE_CODE_OAUTH_TOKEN|set -x/);
  });

  it("always writes the summary to the run page and uploads the results directory", () => {
    const summary = steps.find(s => s.name === "Summarize") as Step & { if?: string };
    expect(summary.if).toBe("${{ always() }}");
    expect(summary.run).toContain('"$RESULTS/summary.md" >> "$GITHUB_STEP_SUMMARY"');
    const upload = steps.find(s => s.uses?.startsWith("actions/upload-artifact")) as Step & { if?: string };
    expect(upload.if).toBe("${{ always() }}");
    expect(upload.with?.path).toBe("${{ runner.temp }}/jig-eval-results");
    expect(upload.with?.name).toBe("jig-eval-results-${{ github.run_attempt }}");
    expect(runStep?.env?.RESULTS).toBe(upload.with?.path);
    expect(summary.env?.RESULTS).toBe(upload.with?.path);
  });
});

describe("live-gate", () => {
  const wf = loadWorkflow<Workflow>("live-gate.yml");
  const on = wf.on as { pull_request: { branches: string[]; types: string[] }; workflow_dispatch: { inputs: Record<string, unknown> } };
  const jobs = (wf.jobs ?? {}) as Record<string, Job & { if?: string; permissions?: Permissions; concurrency?: { group: string; "cancel-in-progress"?: boolean }; "timeout-minutes"?: number; needs?: unknown }>;
  const jobSteps = (job: string) => jobs[job]?.steps ?? [];

  it("is rendered into ci.outputDir and recorded in the sync manifest", () => {
    expect(rendered).toContain(`${outputDir}/live-gate.yml`);
  });

  it("runs on a labelled or updated pull request and on dispatch with ref and pr", () => {
    expect(on.pull_request.branches).toEqual(expect.arrayContaining(["dev", "staging"]));
    expect(on.pull_request.types).toEqual(expect.arrayContaining(["labeled", "synchronize"]));
    expect(Object.keys(on.workflow_dispatch.inputs)).toEqual(expect.arrayContaining(["ref", "pr"]));
  });

  it("may mint an OIDC token, never cancels a running deploy, and runs one deploy at a time under a time limit", () => {
    expect(wf.permissions).toMatchObject({ "id-token": "write" });
    expect((wf.concurrency as { "cancel-in-progress"?: boolean })["cancel-in-progress"]).not.toBe(true);
    expect(jobs.live.concurrency).toEqual({ group: "live-gate", "cancel-in-progress": false, queue: "max" });
    expect(jobs.live["timeout-minutes"]).toBe(120);
    const aws = jobSteps("live").find(s => s.uses?.startsWith("aws-actions/configure-aws-credentials@"));
    expect(aws?.with?.["role-duration-seconds"]).toBe(7200);
    expect(aws?.with?.["aws-region"]).toBe(config.ci.awsRegion);
  });

  it("gives a label event for another label a concurrency group of its own", () => {
    const group = (wf.concurrency as { group: string }).group;
    expect(group).toContain("github.event.label.name != 'live-gate'");
    expect(group).toContain("github.run_id");
  });

  it("splits the jobs by trust: only live may mint a token, only report may write, neither of the others runs repository code", () => {
    expect(Object.keys(jobs).sort()).toEqual(["decide", "live", "report"]);
    expect(jobs.decide.permissions).toEqual({ contents: "read", "pull-requests": "read", statuses: "read", actions: "read" });
    expect(jobs.live.permissions).toEqual({ contents: "read", "pull-requests": "read", "id-token": "write" });
    expect(jobs.report.permissions).toEqual({ "pull-requests": "write", statuses: "write" });
    for (const job of ["decide", "report"]) {
      expect(jobSteps(job).some(s => s.uses?.startsWith("actions/checkout@") || s.uses?.startsWith("aws-actions/")), job).toBe(false);
      for (const s of jobSteps(job)) if (s.run) expect(s.run, job).not.toMatch(/\b(?:node|npm|npx|bash \S+\.sh)\b/);
    }
    expect(jobs.live.if).toBe("${{ needs.decide.outputs.run == 'true' }}");
    expect(jobs.report.if).toBe("${{ always() }}");
  });

  it("publishes the check to require from the job that always runs, and names a no-deploy run's check apart", () => {
    const names = Object.values(loadWorkflow<Workflow>("dod-checks.yml").jobs ?? {}).map(j => (j as Job & { name?: string }).name);
    const reportName = (jobs.report as Job & { name?: string }).name ?? "";
    expect((jobs.live as Job & { name?: string }).name).toBe("live-gate deploy");
    expect(reportName).toMatch(/&& 'live-gate \(no deploy\)' \|\| github\.event_name == 'workflow_dispatch' && 'live-gate \(dispatch\)' \|\| 'live-gate' \}\}$/);
    expect(reportName).toContain("github.event.label.name != 'live-gate'");
    expect((wf.concurrency as { group: string }).group).toContain(reportName.slice(reportName.indexOf("((github"), reportName.indexOf(" && 'live-gate (no deploy)'")));
    expect(names).not.toContain("live-gate");
  });

  it("runs the shared live-gate script with the configured profile and a backstop teardown", () => {
    const gate = jobSteps("live").find(s => s.id === "gate");
    expect(gate?.run).toContain(`${config.verify.live} --identifier "$id" --serve build --profile "$PROFILE" --evidence-dir "$RUNNER_TEMP/live-evidence"`);
    expect(gate?.env?.PROFILE).toBe(config.verify.liveProfile);
    const backstop = jobSteps("live").find(s => s.name === "Tear down the sandbox (backstop)") as Step & { "continue-on-error"?: boolean };
    expect(backstop.run).toContain(`${config.verify.live} --teardown --identifier "ci\${GITHUB_RUN_ID}\${GITHUB_RUN_ATTEMPT}"`);
    expect(backstop.run).toContain("::warning::");
    expect((gate as Step & { "timeout-minutes"?: number })["timeout-minutes"]).toBeLessThan(jobs.live["timeout-minutes"] ?? 0);
    expect(backstop["continue-on-error"]).toBe(true);
  });

  it("grades only the live lines, in the deploying job, from this run's evidence, with the credentials blanked", () => {
    const dod = all(wf).filter(runsDod);
    expect(dod.length).toBe(1);
    expect(jobSteps("live")).toContain(dod[0]);
    expect(dod[0].run).toContain("--kinds live");
    expect(dod[0].run).toContain('--evidence-dir "$RUNNER_TEMP/live-evidence"');
    for (const name of [...AWS_VARS, "GH_TOKEN"]) expect(dod[0].env?.[name], name).toBe("");
  });

  it("says the plan has no live lines instead of calling it unproven, and still reports unproven live lines", () => {
    const step = all(wf).filter(runsDod)[0];
    const root = mkdtempSync(join(tmpRoot, "live-dod-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "npm"), `#!/bin/bash\nshift 3; [[ "$1" == "--" ]] && shift\nexec node "${JIG}/bin/dod-run.mjs" "$@"\n`, { mode: 0o755 });
    const run = (plan: string) => {
      writeFileSync(join(root, "plan.md"), readFileSync(join(JIG, plan), "utf8"));
      const output = join(root, `out-${basename(plan)}`);
      writeFileSync(output, "");
      const res = spawnSync("bash", ["-c", step.run ?? ""], { cwd: root, encoding: "utf8", env: { ...hostEnv, PATH: `${bin}:${process.env.PATH}`, PLAN: "plan.md", RUNNER_TEMP: root, GITHUB_OUTPUT: output } });
      return { verdict: readFileSync(output, "utf8").match(/^verdict=(.*)$/m)?.[1], md: readFileSync(join(root, "live-dod.md"), "utf8"), status: res.status };
    };
    const none = run("__tests__/fixtures/plans/no-live.md");
    expect(none.verdict).toBe("NO_LIVE_LINES");
    expect(none.md).toContain("has no `live:` lines");
    expect(run("__tests__/fixtures/plans/valid.md").verdict).toBe("DOD_UNPROVEN");
  });

  it("uploads reports and logs, never traces or raw results", () => {
    const upload = jobSteps("live").find(s => s.with?.name === "live-gate-evidence");
    const paths = String(upload?.with?.path ?? "");
    expect(paths).toContain(".verify/live/evidence/**/report-*/**");
    expect(paths).toContain("!.verify/live/evidence/**/*.zip");
    expect(paths).not.toMatch(/results-/);
    expect(upload?.with?.["include-hidden-files"]).toBe(true);
  });

  it("upserts only its own marked comment, naming the pull request, never the identifier, in the heading", () => {
    const report = jobSteps("report").find(s => s.name === "Report")?.run ?? "";
    expect(report).toContain("<!-- jig:live -->");
    expect(report).toContain('.user.login == "github-actions[bot]"');
    expect(report).toContain("GITHUB_STEP_SUMMARY");
    expect(report).toContain("**Not live-verified.**");
    expect(report).toMatch(/### live-gate — \[run\]\(\$RUN_URL\)\$\{PR:\+ for #\$PR\}/);
  });

  describe("report and judge", () => {
    const reportRun = jobSteps("report").find(s => s.name === "Report")?.run ?? "";
    const judgeRun = jobSteps("live").find(s => s.name === "Judge the verdict")?.run ?? "";

    function report(env: Record<string, string>) {
      const root = fixture({});
      const bin = join(root, ".bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\necho "$*" >> "${join(root, "gh.log")}"\n`, { mode: 0o755 });
      const res = spawnSync("bash", ["-e", "-c", reportRun], {
        cwd: root,
        encoding: "utf8",
        env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: root, GITHUB_STEP_SUMMARY: join(root, "summary"), REPO: "o/r", RUN_URL: "u", PROFILE: "bootstrap", PR: "12", DECIDE: "success", NO_DEPLOY: "false", RUN: "true", REASON: "r", LIVE: "success", IDENTIFIER: "ci1", HEAD_SHA: "abc", VERDICT: "PASS", LINE: "LIVE_VERIFY: PASS — ok", PLAN: "", DOD_VERDICT: "", ...env },
      });
      return { status: res.status, stdout: res.stdout, summary: existsSync(join(root, "summary")) ? readFileSync(join(root, "summary"), "utf8") : "", gh: existsSync(join(root, "gh.log")) ? readFileSync(join(root, "gh.log"), "utf8") : "" };
    }

    it("fails, and says so on the pull request, when decide did not succeed", () => {
      const r = report({ DECIDE: "failure", RUN: "", LIVE: "skipped", VERDICT: "", LINE: "" });
      expect(r.status).toBe(1);
      expect(r.summary).toContain("**Not live-verified.** The decide job ended 'failure'");
      expect(r.gh).toContain("api -X POST repos/o/r/issues/12/comments");
    });

    it("leaves the comment alone when a no-deploy run's decide fails", () => {
      const r = report({ DECIDE: "failure", NO_DEPLOY: "true", RUN: "", LIVE: "skipped", VERDICT: "", LINE: "" });
      expect(r.status).toBe(1);
      expect(r.gh).toBe("");
    });

    it.each(["cancelled", "skipped", "failure"])("fails when a needed deploy job ended %s", live => {
      expect(report({ LIVE: live, VERDICT: "", LINE: "" }).status).toBe(1);
    });

    it.each(["cancelled", "skipped"])("fails when decide ended %s", decide => {
      expect(report({ DECIDE: decide, RUN: "", LIVE: "skipped", VERDICT: "", LINE: "" }).status).toBe(1);
      expect(report({ DECIDE: decide, RUN: "false", LIVE: "skipped", VERDICT: "", LINE: "" }).status).toBe(1);
    });

    it.each(["cancelled", "skipped", "failure"])("fails when a deploy job that already printed PASS ended %s", live => {
      expect(report({ LIVE: live, VERDICT: "PASS", LINE: "LIVE_VERIFY: PASS — ok" }).status).toBe(1);
    });

    it.each([["FAIL", 1], ["UNVERIFIED", 1], ["MAYBE", 1], ["BLOCKED", 0], ["PASS(hotswap)", 0]])("with a successful deploy job, verdict %s exits %i", (verdict, status) => {
      expect(report({ VERDICT: String(verdict), LINE: `LIVE_VERIFY: ${verdict} — x` }).status).toBe(status);
    });

    it("fails when the deploy job succeeded without a verdict, or decide wrote no decision", () => {
      expect(report({ VERDICT: "", LINE: "" }).status).toBe(1);
      expect(report({ RUN: "" }).status).toBe(1);
    });

    it("stays silent when decide chose not to run", () => {
      expect(report({ RUN: "false", LIVE: "skipped" })).toMatchObject({ status: 0, gh: "", summary: "" });
    });

    it("comments and mirrors the live job's result", () => {
      expect(report({}).status).toBe(0);
      const failed = report({ LIVE: "failure", VERDICT: "FAIL", LINE: "LIVE_VERIFY: FAIL — specs" });
      expect(failed.status).toBe(1);
      expect(failed.summary).toContain("| FAIL (job: failure) |");
      expect(failed.summary).toContain("**Not live-verified.**");
    });

    it.each([
      ["0", "", 0],
      ["0", "DOD_RED", 1],
      ["0", "DOD_ERROR", 1],
      ["0", "DOD_UNPROVEN", 0],
      ["0", "NOT_GRADED", 0],
      ["2", "DOD_RED", 0],
      ["3", "DOD_GREEN", 1],
    ])("judge: exit %s with %j live lines exits %i", (code, dod, status) => {
      const verdict = { "0": "PASS", "2": "BLOCKED", "3": "UNVERIFIED" }[code] ?? "V";
      const res = spawnSync("bash", ["-e", "-c", judgeRun], { encoding: "utf8", env: { NODE_ENV: "test", PATH: process.env.PATH, CODE: code, VERDICT: verdict, LINE: `LIVE_VERIFY: ${verdict} — x`, DOD_VERDICT: dod } });
      expect(res.status).toBe(status);
    });

    it.each(["UNVERIFIED", "FAIL", ""])("judge: exit 0 with verdict %j fails", verdict => {
      const res = spawnSync("bash", ["-e", "-c", judgeRun], { encoding: "utf8", env: { NODE_ENV: "test", PATH: process.env.PATH, CODE: "0", VERDICT: verdict, LINE: "", DOD_VERDICT: "" } });
      expect(res.status).toBe(1);
    });

    it("judge: exit 2 without a BLOCKED verdict (a bash syntax error, say) fails", () => {
      for (const verdict of ["UNVERIFIED", "FAIL", ""]) {
        const res = spawnSync("bash", ["-e", "-c", judgeRun], { encoding: "utf8", env: { NODE_ENV: "test", PATH: process.env.PATH, CODE: "2", VERDICT: verdict, LINE: "", DOD_VERDICT: "" } });
        expect(res.status, verdict).toBe(1);
      }
    });

    it("escapes a pipe in the reason so the table holds", () => {
      expect(report({ REASON: "changes amplify/a|b.ts" }).summary).toContain("| Why it ran | changes amplify/a\\|b.ts |");
    });

    it.each([
      [0, "docs/plans/p.md", 0],
      [3, "", 0],
      [2, null, 2],
    ])("names the plan: plan-from-pr exit %i gives %j", (code, plan, status) => {
      const step = jobSteps("live").find(s => s.id === "plan")?.run ?? "";
      const root = fixture({});
      mkdirSync(join(root, "jig/bin"), { recursive: true });
      writeFileSync(join(root, "jig/bin/plan-from-pr.mjs"), `console.log(${JSON.stringify(plan ?? "")}); process.exit(${code});\n`);
      const output = join(root, "output");
      writeFileSync(output, "");
      const res = spawnSync("bash", ["-e", "-c", step], { cwd: root, encoding: "utf8", env: { NODE_ENV: "test", PATH: process.env.PATH, RUNNER_TEMP: root, GITHUB_OUTPUT: output, REPO: "o/r", PR: "", BRANCH: "anvil/p" } });
      expect(res.status).toBe(status);
      expect(readFileSync(output, "utf8")).toBe(plan === null ? "" : `plan=${plan}\n`);
    });

    it("grades a plan that predates the DoD contract as not graded, not as an error", () => {
      const dodRun = jobSteps("live").find(s => s.id === "dod")?.run ?? "";
      const root = fixture({ "plan.md": "# Old plan\n\n## Phased steps\n\n### Step 1 — X\n" });
      const bin = join(root, ".bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "npm"), `#!/usr/bin/env bash\nshift 4\nexec "${process.execPath}" "${join(JIG, "bin/dod-run.mjs")}" "$@"\n`, { mode: 0o755 });
      const output = join(root, "output");
      writeFileSync(output, "");
      const res = spawnSync("bash", ["-e", "-c", dodRun], { cwd: root, encoding: "utf8", env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: root, GITHUB_OUTPUT: output, PLAN: "plan.md" } });
      expect(res.status).toBe(0);
      expect(readFileSync(output, "utf8")).toBe("verdict=NOT_GRADED\n");
      expect(readFileSync(join(root, "live-dod.md"), "utf8")).toContain("predates the DoD contract");
    });
  });

  describe("decide skips a commit a dispatched run already passed", () => {
    const script = jobSteps("decide").find(s => s.id === "decide")?.run ?? "";
    const sha = "b".repeat(40);
    const merge = "c".repeat(40);
    const ranOn = "d".repeat(40);
    const runUrl = "https://github.com/o/r/actions/runs/77";
    const bot = "github-actions[bot]";
    const status = (state: string, description: string, url = runUrl, creator = bot) =>
      JSON.stringify([
        { context: "live-gate", state, description, target_url: url, creator: { login: creator } },
        { context: "dod-checks", state: "success", description: "x", target_url: "x", creator: { login: bot } },
        { context: "live-gate", state: "success", description: "PASS (dispatched run for #12)", target_url: runUrl, creator: { login: bot } },
      ]);
    const run = (path = ".github/workflows/live-gate.yml", event = "workflow_dispatch") => JSON.stringify({ id: 77, path, event, head_sha: ranOn });
    type Opts = { action?: string; statusJson?: string; runJson?: string; mergeTree?: string; gateThen?: string; mergeSha?: string; fail?: string[] };
    function decide({ action = "synchronize", statusJson = status("success", "PASS (dispatched run for #12)"), runJson = run(), mergeTree = "t1", gateThen = "g1", mergeSha = merge, fail = [] }: Opts = {}) {
      const root = mkdtempSync(join(tmpRoot, "decide-prior-"));
      const bin = join(root, "bin");
      const fixtures = join(root, "fixtures");
      mkdirSync(bin);
      mkdirSync(fixtures);
      const files: Record<string, string> = {
        statuses: statusJson,
        run: runJson,
        head: JSON.stringify({ tree: { sha: "t1" } }),
        merge: JSON.stringify({ tree: { sha: mergeTree } }),
        gateThen: JSON.stringify({ sha: gateThen }),
        gateNow: JSON.stringify({ sha: "g1" }),
      };
      for (const [name, body] of Object.entries(files)) writeFileSync(join(fixtures, `${name}.json`), body);
      const serve = (name: string) => (fail.includes(name) ? "exit 1" : `serve ${name}`);
      writeFileSync(join(bin, "gh"), [
        "#!/usr/bin/env bash",
        'path="$2"; q="."; while [[ $# -gt 0 ]]; do [[ "$1" == "--jq" ]] && q="$2"; shift; done',
        `serve() { jq -r "$q" "${fixtures}/$1.json"; }`,
        'case "$path" in',
        "  */files) echo amplify/data/resource.ts ;;",
        `  "repos/o/r/commits/${sha}/statuses?per_page=100") ${serve("statuses")} ;;`,
        `  repos/o/r/actions/runs/77) ${serve("run")} ;;`,
        `  repos/o/r/git/commits/${sha}) ${serve("head")} ;;`,
        `  repos/o/r/git/commits/${merge}) ${serve("merge")} ;;`,
        `  "repos/o/r/contents/.github/workflows/live-gate.yml?ref=${ranOn}") ${serve("gateThen")} ;;`,
        `  "repos/o/r/contents/.github/workflows/live-gate.yml?ref=${merge}") ${serve("gateNow")} ;;`,
        "  *) exit 9 ;;",
        "esac",
      ].join("\n"), { mode: 0o755 });
      const output = join(root, "output");
      writeFileSync(output, "");
      const res = spawnSync("bash", ["-e", "-c", script], { cwd: root, encoding: "utf8", env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: root, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(root, "summary"), REPO: "o/r", EVENT_NAME: "pull_request", ACTION: action, LABEL: action === "labeled" ? "live-gate" : "", IS_GATE_LABEL: String(action === "labeled"), CHANGED_FILES: "1", HAS_LABEL: "false", EVENT_PR: "12", EVENT_BRANCH: "anvil/x", HEAD_REPO: "o/r", INPUT_PR: "", INPUT_REF: "", TRIGGER: config.verify.liveTrigger, HEAD_SHA: sha, MERGE_SHA: mergeSha, SERVER: "https://github.com", WORKFLOW: ".github/workflows/live-gate.yml" } });
      const out = readFileSync(output, "utf8");
      return { status: res.status, run: out.match(/^run=(.*)$/m)?.[1], reason: out.match(/^reason=(.*)$/m)?.[1] ?? "", stdout: res.stdout };
    }

    it("skips the deploy when a dispatched run for this pull request passed the same tree under the same gate", () => {
      const r = decide();
      expect(r.status).toBe(0);
      expect(r.run, r.stdout).toBe("false");
      expect(r.reason).toBe(`already passed in ${runUrl}, and this run's merge commit holds the same tree and gate`);
      expect(decide({ statusJson: status("success", "PASS(hotswap) (dispatched run for #12)") }).run).toBe("false");
    });

    it.each<[string, Opts]>([
      ["the graph's not-needed status", { statusJson: status("success", "not needed: no live: line, and nothing matches the live trigger") }],
      ["a BLOCKED dispatched run", { statusJson: status("success", "BLOCKED (dispatched run for #12)") }],
      ["a PASS whose report failed", { statusJson: status("failure", "PASS (dispatched run for #12)") }],
      ["a dispatched run for another pull request", { statusJson: status("success", "PASS (dispatched run for #13)") }],
      ["a dispatched run for no pull request", { statusJson: status("success", "PASS (dispatched run)") }],
      ["a status posted by someone else", { statusJson: status("success", "PASS (dispatched run for #12)", runUrl, "octocat") }],
      ["a run of another workflow", { runJson: run(".github/workflows/anvil-graph.yml") }],
      ["a live-gate run from a pull request", { runJson: run(".github/workflows/live-gate.yml", "pull_request") }],
      ["a merge commit whose tree differs from the head", { mergeTree: "t2" }],
      ["a run that used another gate definition", { gateThen: "g0" }],
      ["a run record that cannot be read", { fail: ["run"] }],
      ["a merge commit that cannot be read", { fail: ["merge"] }],
      ["trees that cannot be read at all", { fail: ["head", "merge"] }],
      ["a gate definition that cannot be read", { fail: ["gateThen"] }],
      ["a merge commit that is not a SHA", { mergeSha: "refs/pull/12/merge" }],
      ["a lookalike host", { statusJson: status("success", "PASS (dispatched run for #12)", "https://githubXcom/o/r/actions/runs/77") }],
      ["another repository's run", { statusJson: status("success", "PASS (dispatched run for #12)", "https://github.com/x/y/actions/runs/77") }],
      ["a label event", { action: "labeled" }],
    ])("deploys for %s", (_name, opts) => {
      const r = decide(opts);
      expect(r.status).toBe(0);
      expect(r.run).toBe("true");
    });

    it("says why it deploys a commit that already passed, and warns when a read failed", () => {
      expect(decide({ fail: ["statuses"] }).stdout).toContain("::warning::could not read the live-gate statuses");
      expect(decide({ fail: ["run"] }).stdout).toContain("::warning::could not read https://github.com/o/r/actions/runs/77");
      expect(decide({ fail: ["head"] }).stdout).toContain("::warning::could not read the trees and gate definitions");
      expect(decide({ mergeTree: "t2" }).stdout).toContain("holds a different tree");
      expect(decide({ gateThen: "g0" }).stdout).toContain("used a different .github/workflows/live-gate.yml");
      expect(decide({ runJson: run(".github/workflows/anvil-graph.yml") }).stdout).toContain("is not a dispatched live-gate run");
    });

    it("binds the head, the merge commit, the server and the rendered gate path", () => {
      const env = jobSteps("decide").find(s => s.id === "decide")?.env ?? {};
      expect(env.HEAD_SHA).toBe("${{ github.event.pull_request.head.sha }}");
      expect(env.MERGE_SHA).toBe("${{ github.sha }}");
      expect(env.SERVER).toBe("${{ github.server_url }}");
      expect(env.WORKFLOW).toBe(`${config.ci.outputDir}/live-gate.yml`);
    });

    it("may read statuses, runs and contents, and still writes nothing", () => {
      expect(jobs.decide.permissions).toEqual({ contents: "read", "pull-requests": "read", statuses: "read", actions: "read" });
    });
  });

  describe("decide", () => {
    const script = jobSteps("decide").find(s => s.id === "decide")?.run ?? "";
    type Decide = { event?: string; action?: string; label?: string; hasLabel?: boolean; files?: string[]; pr?: string; inputPr?: string; inputRef?: string; trigger?: string; changedFiles?: number; headRepo?: string | null };

    function decide({ event = "pull_request", action = "synchronize", label = "", hasLabel = false, files = [], pr = "12", inputPr = "", inputRef = "", trigger = config.verify.liveTrigger, changedFiles = 1, headRepo = "o/r" }: Decide) {
      const root = fixture({});
      const bin = join(root, ".bin");
      mkdirSync(bin);
      writeFileSync(join(root, "files.txt"), files.map(f => `${f}\n`).join(""));
      writeFileSync(join(root, "pr.json"), JSON.stringify({ head: { ref: "anvil/x", sha: "abc123", repo: headRepo === null ? null : { full_name: headRepo } } }));
      writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\necho "$*" >> "${join(root, "gh.log")}"\ncase "$2" in\n  */files) cat "${join(root, "files.txt")}" ;;\n  */pulls/*) cat "${join(root, "pr.json")}" ;;\n  *) exit 9 ;;\nesac\n`, { mode: 0o755 });
      const temp = join(root, ".runner");
      mkdirSync(temp);
      const output = join(root, "output");
      writeFileSync(output, "");
      const res = spawnSync("bash", ["-e", "-c", script], {
        cwd: root,
        encoding: "utf8",
        env: {
          NODE_ENV: "test",
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: temp,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: join(root, "summary"),
          REPO: "o/r",
          EVENT_NAME: event,
          ACTION: action,
          LABEL: label,
          IS_GATE_LABEL: String(label.toLowerCase() === "live-gate"),
          CHANGED_FILES: String(changedFiles),
          HAS_LABEL: String(hasLabel),
          EVENT_PR: event === "pull_request" ? pr : "",
          EVENT_BRANCH: event === "pull_request" ? "anvil/x" : "",
          HEAD_REPO: event === "pull_request" ? (headRepo ?? "") : "",
          INPUT_PR: inputPr,
          INPUT_REF: inputRef,
          TRIGGER: trigger,
        },
      });
      const out = Object.fromEntries(readFileSync(output, "utf8").split("\n").filter(Boolean).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
      return { status: res.status, out, gh: existsSync(join(root, "gh.log")) ? readFileSync(join(root, "gh.log"), "utf8") : "" };
    }

    it.each<[string, Decide, string]>([
      ["the live-gate label being added", { action: "labeled", label: "live-gate" }, "true"],
      ["another label being added", { action: "labeled", label: "bug", files: ["amplify/backend.ts"] }, "false"],
      ["a push that changes amplify/", { files: ["app/page.tsx", "amplify/data/resource.ts"] }, "true"],
      ["a push that changes nothing under amplify/", { files: ["app/page.tsx", "docs/amplify/notes.md"] }, "false"],
      ["a push to a pull request that carries the label", { hasLabel: true }, "true"],
      ["a newly opened pull request that changes amplify/", { action: "opened", files: ["amplify/backend.ts"] }, "true"],
      ["a pull request opened with the label, which its labeled event runs", { action: "opened", hasLabel: true, files: ["amplify/backend.ts"] }, "false"],
      ["a push that renames a file out of amplify/", { files: ["app/moved.ts", "amplify/old.ts"] }, "true"],
      ["the label added in another case, which Actions expressions match too", { action: "labeled", label: "Live-Gate" }, "true"],
      ["a push too large for the files API to list", { files: ["app/page.tsx"], changedFiles: 3001 }, "true"],
    ])("decides on %s", (_label, input, run) => {
      const r = decide(input);
      expect(r.status).toBe(0);
      expect(r.out).toMatchObject({ run, pr: "12", branch: "anvil/x", checkout: "" });
    });

    it("always runs a dispatch, on the pull request's head or on the given ref", () => {
      expect(decide({ event: "workflow_dispatch", action: "", inputPr: "12" }).out).toMatchObject({ run: "true", pr: "12", checkout: "abc123", branch: "anvil/x" });
      expect(decide({ event: "workflow_dispatch", action: "", inputRef: "anvil/y" }).out).toMatchObject({ run: "true", pr: "", checkout: "anvil/y", branch: "anvil/y" });
      expect(decide({ event: "workflow_dispatch", action: "" }).status).toBe(1);
      expect(decide({ event: "workflow_dispatch", action: "", inputPr: "12; rm -rf /" }).status).toBe(1);
      expect(decide({ event: "workflow_dispatch", action: "", inputRef: "x\nrun=false" }).status).toBe(1);
    });

    it("fails a fork's pull request the gate would run, and lets one it would not run through", () => {
      for (const headRepo of ["someone/fork", null]) {
        expect(decide({ files: ["amplify/backend.ts"], headRepo }).status, String(headRepo)).toBe(1);
        expect(decide({ action: "labeled", label: "live-gate", headRepo }).status, String(headRepo)).toBe(1);
        expect(decide({ files: ["app/page.tsx"], headRepo }).out, String(headRepo)).toMatchObject({ run: "false" });
      }
    });

    it("refuses a dispatch for a pull request from a fork, or one whose fork is gone, even with a ref", () => {
      for (const headRepo of ["someone/fork", null]) {
        for (const inputRef of ["", "abc123"]) {
          const r = decide({ event: "workflow_dispatch", action: "", inputPr: "12", inputRef, headRepo });
          expect(r.status, `${headRepo} ${inputRef}`).toBe(1);
          expect(r.out.checkout, `${headRepo} ${inputRef}`).toBeUndefined();
        }
      }
    });

    it.each([["an empty trigger", ""], ["an invalid regex", "^(amplify/"]])("fails on %s rather than deciding", (_label, trigger) => {
      expect(decide({ files: ["amplify/a.ts"], trigger }).status).toBe(1);
    });

    it("hands the label test to Actions, so the check name, the group and decide agree", () => {
      const env = jobSteps("decide").find(s => s.id === "decide")?.env ?? {};
      expect(env.IS_GATE_LABEL).toBe("${{ github.event.label.name == 'live-gate' }}");
      expect(env.TRIGGER).toBe(config.verify.liveTrigger);
    });

    it("reads the previous name of a renamed file", () => {
      expect(script).toContain(".previous_filename // empty");
    });

    it("asks the API for the changed files only when neither a label nor a dispatch decides", () => {
      expect(decide({ action: "labeled", label: "live-gate" }).gh).toBe("");
      expect(decide({ files: ["amplify/a.ts"] }).gh).toContain("api repos/o/r/pulls/12/files --paginate");
    });
  });
});

let counter = 0;
function fixture(files: Record<string, string>): string {
  const root = join(tmpRoot, `r${counter++}`);
  mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

const PLANS = {
  "docs/plans/graph.md": "# Implementation Plan: Graph\n\n**Slug**: graph | **Issue**: #863 | **Branch**: `forge/graph`\n",
  "docs/plans/pricing.md": "# Implementation Plan: Pricing\n\n**Issue**: #12, #14 | **Branch**: `forge/pricing`\n",
  "docs/plans/x.md": "# Implementation Plan: X\n\n**Issue**: #40\n",
  "docs/plans/twin-a.md": "# A\n\n**Issue**: #77\n",
  "docs/plans/twin-b.md": "# B\n\n**Issue**: #77\n",
  "docs/plans/body-only.md": "# Body\n\nMentions **Issue**: #99 only far below the header.\n".padStart(2000, "\n"),
};

describe("plan-from-pr", () => {
  const root = fixture(PLANS);

  it.each([
    ["a forge plan PR body", { body: "## Summary\n\nPlan for #863 — the graph." }, "docs/plans/graph.md"],
    ["a closing keyword naming the second issue of a plan", { body: "Fixes: #14\n", branch: "feature/unrelated" }, "docs/plans/pricing.md"],
    ["an integration branch", { branch: "anvil/x" }, "docs/plans/x.md"],
    ["a graph worker branch", { branch: "anvil/x-s3" }, "docs/plans/x.md"],
    ["a forge branch", { branch: "forge/graph" }, "docs/plans/graph.md"],
  ])("resolves %s", (_label, input, plan) => {
    expect(resolvePlan({ root, ...input }).plan).toBe(plan);
  });

  it("prefers the body to the branch, and falls through an ambiguous or unknown issue", () => {
    expect(resolvePlan({ root, body: "Closes #863", branch: "anvil/x" })).toMatchObject({ plan: "docs/plans/graph.md", source: "body #863" });
    const ambiguous = resolvePlan({ root, body: "Closes #77\nCloses #5", branch: "anvil/x-s2" });
    expect(ambiguous.plan).toBe("docs/plans/x.md");
    expect(ambiguous.notes.join("\n")).toMatch(/#77 is claimed by 2 plans/);
    expect(ambiguous.notes.join("\n")).toMatch(/#5 names no plan/);
  });

  it("names no plan for an unrelated PR, a traversal branch or an issue field below the header", () => {
    expect(resolvePlan({ root, body: "Refactor only. See #863 for context.", branch: "feature/x" }).plan).toBeNull();
    expect(resolvePlan({ root, branch: "anvil/../../etc/passwd" }).plan).toBeNull();
    expect(resolvePlan({ root, body: "Closes #99" }).plan).toBeNull();
    expect(branchSlugs("forge/x-s3")).toEqual(["x-s3"]);
    expect(issueRefs("resolved #2, plan for #1, CLOSES #3, see #4").map(r => r.issue)).toEqual([1, 2, 3]);
  });

  it("ranks Plan for above a closing keyword that comes first", () => {
    expect(resolvePlan({ root, body: "Closes #40\n\nPlan for #863" })).toMatchObject({ plan: "docs/plans/graph.md", source: "body #863" });
  });

  it("fails an explicit Plan for that names no plan or several, unless the branch names one", () => {
    expect(resolvePlan({ root, body: "Plan for #999" })).toMatchObject({ plan: null, error: expect.stringMatching(/Plan for #999 names no plan/) });
    expect(resolvePlan({ root, body: "Plan for #77" }).error).toMatch(/claimed by 2 plans/);
    expect(resolvePlan({ root, body: "Plan for #77", branch: "anvil/x" })).toMatchObject({ plan: "docs/plans/x.md", error: null });
    expect(resolvePlan({ root, body: "Closes #999" })).toMatchObject({ plan: null, error: null });
    const res = spawnSync(process.execPath, [PLAN_FROM_PR, "--root", root, "--body-env", "PR_BODY"], { encoding: "utf8", env: { ...hostEnv, PR_BODY: "Plan for #999" } });
    expect(res.status).toBe(2);
    expect(res.stdout).toBe("");
  });

  it("prefers an exact slug over the worker suffix, and reads plan.dir from jig.config.json", () => {
    const own = fixture({ "docs/plans/x.md": "# X\n", "docs/plans/x-s3.md": "# X-s3\n" });
    expect(resolvePlan({ root: own, branch: "anvil/x-s3" }).plan).toBe("docs/plans/x-s3.md");
    const custom = fixture({ "jig.config.json": JSON.stringify({ plan: { dir: "plans/" } }), "plans/y.md": "# Y\n\n**Issue**: #3\n" });
    expect(resolvePlan({ root: custom, body: "Closes #3" }).plan).toBe("plans/y.md");
    expect(() => resolvePlan({ root: fixture({ "jig.config.json": JSON.stringify({ plan: { dir: "../up" } }) }) })).toThrow(/plan\.dir/);
  });

  it("reads the body from an environment variable on the command line and exits 3 when nothing matches", () => {
    const env = { ...hostEnv, PR_BODY: "Plan for #863\n$(touch /tmp/never)" };
    const hit = spawnSync(process.execPath, [PLAN_FROM_PR, "--root", root, "--body-env", "PR_BODY", "--branch", "feature/x"], { encoding: "utf8", env });
    expect(hit.status).toBe(0);
    expect(hit.stdout).toBe("docs/plans/graph.md\n");
    const miss = spawnSync(process.execPath, [PLAN_FROM_PR, "--root", root, "--branch", "dependabot/npm/x", "--format=json"], { encoding: "utf8" });
    expect(miss.status).toBe(3);
    expect(JSON.parse(miss.stdout)).toMatchObject({ plan: null, source: null, error: null });
    expect(spawnSync(process.execPath, [PLAN_FROM_PR, "--bogus"], { encoding: "utf8" }).status).toBe(2);
  });
});

const BASELINE = `app/a.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.
app/b.ts(3,1): error TS2304: Cannot find name 'x'.
app/b.ts(9,1): error TS2304: Cannot find name 'x'.
amplify/fn/handler.ts(2,21): error TS2307: Cannot find module '$amplify/env/fn' or its corresponding type declarations.
`;

const CURRENT = `app/a.ts(14,5): error TS2322: Type 'string' is not assignable to type 'number'.
app/b.ts(3,1): error TS2304: Cannot find name 'x'.
app/b.ts(9,1): error TS2304: Cannot find name 'x'.
app/b.ts(12,1): error TS2304: Cannot find name 'x'.
app/c.ts(1,7): error TS2345: Argument of type '{ a: number; }' is not assignable to parameter of type 'Props'.
  Property 'b' is missing in type '{ a: number; }' but required in type 'Props'.
amplify/fn/handler.ts(2,21): error TS2307: Cannot find module '$amplify/env/fn' or its corresponding type declarations.
error TS5083: Cannot read file '/x/tsconfig.base.json'.
`;

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { log: (s: string) => out.push(s), err: (s: string) => err.push(s) }, out, err };
}

describe("tsc-diff", () => {
  it("parses located, continued and global errors", () => {
    const errors = parseTscOutput(CURRENT);
    expect(errors).toHaveLength(7);
    expect(errors[4]).toMatchObject({ file: "app/c.ts", line: 1, col: 7, code: "TS2345" });
    expect(errors[4].message).toContain("\n  Property 'b' is missing");
    expect(errors[6]).toMatchObject({ file: null, code: "TS5083" });
  });

  it("lists only the new errors: a moved error is old, a third copy of a twice-seen error is new", () => {
    const added = newErrors(parseTscOutput(BASELINE), parseTscOutput(CURRENT));
    expect(added.map(e => `${e.file}:${e.line} ${e.code}`)).toEqual(["app/b.ts:12 TS2304", "app/c.ts:1 TS2345", "null:null TS5083"]);
  });

  it("diffs a fixture baseline against fixture output on the command line", () => {
    const root = fixture({ "base.txt": BASELINE, "current.txt": CURRENT, "clean.txt": BASELINE });
    const red = spawnSync(process.execPath, [TSC_DIFF, "--root", root, "--baseline", join(root, "base.txt"), "--current", join(root, "current.txt")], { encoding: "utf8" });
    expect(red.status).toBe(1);
    expect(red.stdout).toContain("7 error(s) now, 4 in the baseline, 3 new");
    expect(red.stdout).toContain("app/b.ts(12,1): error TS2304");
    expect(red.stdout).not.toContain("app/a.ts");
    expect(red.stdout).not.toContain("$amplify/env/fn");
    const green = spawnSync(process.execPath, [TSC_DIFF, "--root", root, "--baseline", join(root, "base.txt"), "--current", join(root, "clean.txt"), "--format=verdict"], { encoding: "utf8" });
    expect(green.status).toBe(0);
    expect(green.stdout.trim()).toBe("TSC_OK");
  });

  it("writes a JSON baseline, skipping a project the base ref lacks, and fails a missing project on the current tree", () => {
    const root = fixture({ "tsconfig.json": "{}", "jig.config.json": JSON.stringify({ verify: { tsc: ["tsconfig.json", "amplify/tsconfig.json"] } }) });
    const run = (project: string) => ({ status: 2, signal: null, stdout: project === "tsconfig.json" ? BASELINE : "", stderr: "" });
    const io = capture();
    expect(tscDiffMain(["--root", root, "--write-baseline", join(root, "out/base.json")], io.io, { run })).toBe(0);
    const written = JSON.parse(readFileSync(join(root, "out/base.json"), "utf8"));
    expect(written.skipped).toEqual(["amplify/tsconfig.json"]);
    expect(written.errors).toHaveLength(4);
    expect(io.err.join("\n")).toMatch(/amplify\/tsconfig\.json is absent/);
    const again = capture();
    expect(tscDiffMain(["--root", root, "--baseline", join(root, "out/base.json"), "--format=verdict"], again.io, { run })).toBe(2);
    expect(again.out).toEqual(["TSC_ERROR"]);
    const listed = capture();
    expect(tscDiffMain(["--root", root, "--list-projects"], listed.io)).toBe(0);
    expect(listed.out).toEqual(["tsconfig.json", "amplify/tsconfig.json"]);
  });

  it("drops errors matching verify.tscIgnore from both sides, so a new Lambda's phantom env import is not new", () => {
    const extra = "amplify/fn2/handler.ts(2,21): error TS2307: Cannot find module '$amplify/env/fn2' or its corresponding type declarations.\n";
    const config = JSON.stringify({ verify: { tscIgnore: ["^TS2307: Cannot find module '\\$amplify/env/"] } });
    const root = fixture({ "base.txt": BASELINE, "current.txt": BASELINE + extra, "other/jig.config.json": config });
    const strict = capture();
    expect(tscDiffMain(["--root", root, "--baseline", join(root, "base.txt"), "--current", join(root, "current.txt")], strict.io)).toBe(1);
    const io = capture();
    expect(tscDiffMain(["--root", root, "--config", join(root, "other/jig.config.json"), "--baseline", join(root, "base.txt"), "--current", join(root, "current.txt")], io.io)).toBe(0);
    expect(io.out.join("\n")).toContain("3 error(s) now, 3 in the baseline, 0 new (2 ignored by verify.tscIgnore)");
    const missing = capture();
    expect(tscDiffMain(["--root", root, "--config", join(root, "nope.json"), "--list-projects"], missing.io)).toBe(2);
    const bad = fixture({ "jig.config.json": JSON.stringify({ verify: { tscIgnore: ["("] } }), "b.txt": "" });
    expect(tscDiffMain(["--root", bad, "--baseline", join(bad, "b.txt"), "--current", join(bad, "b.txt")], capture().io)).toBe(2);
  });

  it("treats a compiler that exits non-zero without reporting errors as a crash, not a clean tree", () => {
    const root = fixture({ "tsconfig.json": "{}" });
    const oom = () => ({ status: 134, signal: null, stdout: "", stderr: "FATAL ERROR: Ineffective mark-compacts near heap limit" });
    expect(() => typecheck(root, ["tsconfig.json"], { deps: { run: oom } })).toThrow(/did not finish \(exit 134\)[\s\S]*heap limit/);
    const silent = () => ({ status: 1, signal: null, stdout: "", stderr: "" });
    expect(() => typecheck(root, ["tsconfig.json"], { deps: { run: silent } })).toThrow(/did not finish/);
  });

  it("runs the real compiler and reports a new error with a root-relative path", () => {
    const root = fixture({
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, types: [] }, include: ["src/**/*.ts"] }),
      "package.json": "{}",
      "src/ok.ts": "export const ok: number = 1;\n",
    });
    symlinkSync(dirname(dirname(createRequire(import.meta.url).resolve("typescript/package.json"))), join(root, "node_modules"));
    expect(tscDiffMain(["--root", root, "--write-baseline", join(root, "base.json")], capture().io)).toBe(0);
    writeFileSync(join(root, "src/bad.ts"), "export const bad: number = 'no';\n");
    const io = capture();
    expect(tscDiffMain(["--root", root, "--baseline", join(root, "base.json"), "--format=md"], io.io)).toBe(1);
    expect(io.out.join("\n")).toMatch(/TSC_NEW[\s\S]*src\/bad\.ts\(1,14\): error TS2322/);
  }, 60_000);
});
