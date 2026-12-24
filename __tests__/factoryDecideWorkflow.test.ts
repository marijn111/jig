import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkConfig } from "@/jig/bin/config-check.mjs";
import { cardId, parseEscalations } from "@/jig/bin/decide.mjs";
import { plan as syncPlan, renderWorkflow, requiredKey } from "@/jig/bin/sync-jig.mjs";
import { type Value, runs } from "./helpers/gateEval";
import { JIG, hostConfig } from "./paths";

/**
 * Contract for `ci/factory-decide.yml`: rendered only for a project with a factory section, dispatched with an issue,
 * it answers the run's delegable cards in a job with no write token, then records, comments and resumes the run in a
 * job that runs no model, under the graph's lock for the plan. The scripts run here under `bash -e`, in job order, against
 * a seeded origin, with `gh` and `claude` stubbed and jig's own bins pinned from the default branch.
 */

type Step = { name?: string; id?: string; if?: string; run?: string; uses?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Job = { name?: string; if?: string; needs?: string; "timeout-minutes"?: number; permissions?: Record<string, string>; concurrency?: Record<string, unknown>; outputs?: Record<string, string>; steps: Step[] };
type Workflow = { name: string; on: Record<string, unknown>; permissions: unknown; concurrency: unknown; jobs: Record<string, Job> };
type Json = Record<string, any>;

const yaml = createRequire(import.meta.url)("js-yaml") as { load(text: string): unknown };
const TEMPLATE = readFileSync(join(JIG, "ci/factory-decide.yml"), "utf8");
const VERSIONS = JSON.parse(readFileSync(join(JIG, "versions.json"), "utf8"));
const config = hostConfig();
const LOG = "docs/factory/decisions";
const POLICY = "docs/factory/policy.md";
const FACTORY = {
  policy: POLICY,
  log: LOG,
  neverDelegate: [{ class: "billing", paths: ["^billing/"], keywords: ["invoice"] }],
  delegable: { kinds: ["infra"], questionPaths: ["^docs/"] },
  uiPaths: ["^web/"],
  budget: { sessionCeilingUsd: 2.5 },
};
const withFactory = { ...config, factory: FACTORY };
const text = renderWorkflow(TEMPLATE, { config: withFactory, versions: VERSIONS }, "jig/ci/factory-decide.yml");
const wf = yaml.load(text) as Workflow;
const { answer, record } = wf.jobs;

const step = (job: Job, name: string) => {
  const found = job.steps.find(s => s.name === name);
  if (!found) throw new Error(`no step named ${name}`);
  return found;
};
const index = (job: Job, name: string) => job.steps.findIndex(s => s.name === name);

const CHECK = "Check the issue input";
const PIN = "Pin jig/bin, the config, the charters, the policy and the decision records";
const BLOCKED = "Find the blocked report this answers";
const BASE_PLAN = "Pin the base plan";
const CARDS = "Check out the run branch and read its cards";
const INSTALL = "Install Claude Code CLI (the pinned version)";
const CHAIN = "Answer the cards with the agents";
const UPLOAD = "Upload the bundle and the session rows";
const DOWNLOAD = "Download the bundle";
const RECORD = "Record the answers on the integration branch";
const TAIL = "Post the answers, then ask the next question or dispatch the run again";
const GUARD = "Check the plan matches the lock";
const ARTIFACT = "factory-decide-${{ github.run_id }}";

const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "jig-factory-decide-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
let n = 0;

const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };
function git(cwd: string, args: string[]) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}
function write(root: string, files: Record<string, string>) {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
}

describe("the factory-decide template", () => {
  it("opens with the requires marker, so it renders only for a project whose factory.policy is set", () => {
    expect(TEMPLATE.split("\n")[0]).toBe("# jig:requires factory.policy");
    expect(requiredKey(TEMPLATE)).toBe("factory.policy");
    const rendered = (factory: unknown) => {
      const root = join(tmpRoot, `render${++n}`);
      const cfg = factory === undefined ? { ci: config.ci } : { ci: config.ci, factory };
      write(root, { "jig/versions.json": JSON.stringify(VERSIONS), "jig.config.json": JSON.stringify(cfg), "jig/ci/factory-decide.yml": TEMPLATE });
      return syncPlan(root).entries.map((e: { target: string }) => e.target);
    };
    for (const off of [undefined, null, { ...FACTORY, policy: null }, { ...FACTORY, policy: false }]) expect(rendered(off), JSON.stringify(off)).toEqual([]);
    expect(rendered(FACTORY)).toEqual([`${config.ci.outputDir}/factory-decide.yml`]);
  });

  it("renders to valid YAML with no token left and names no key config-check does not know", () => {
    expect(text).not.toMatch(/\{\{\s*(?:config|models)\.|\{\{[#/]/);
    expect(text).not.toContain("jig:requires");
    expect(TEMPLATE).not.toMatch(/\{\{\s*config\.factory/);
    const root = join(tmpRoot, `check${++n}`);
    write(root, { "jig/ci/factory-decide.yml": TEMPLATE });
    const errors = checkConfig(withFactory, { root, env: { PATH: process.env.PATH } }).errors.filter((e: { rule: string }) => e.rule === "token");
    expect(errors).toEqual([]);
  });
});

describe("the factory-decide workflow", () => {
  it("is dispatched with one issue input, holds no workflow-level permission and keeps one run per issue pending", () => {
    expect(wf.on).toEqual({ workflow_dispatch: { inputs: { issue: { description: expect.any(String), required: true, type: "string" } } } });
    expect(wf.permissions).toEqual({});
    expect(wf.concurrency).toEqual({ group: "factory-decide-${{ inputs.issue }}", "cancel-in-progress": false });
  });

  it("has two jobs: answer, which may only read, and record, which writes after it under the graph's lock", () => {
    expect(Object.keys(wf.jobs)).toEqual(["answer", "record"]);
    expect(answer.permissions).toEqual({ contents: "read", issues: "read" });
    expect(record.permissions).toEqual({ contents: "write", issues: "write", actions: "write" });
    expect(answer.concurrency).toBeUndefined();
    expect(record.concurrency).toEqual({ group: "jig-graph-${{ needs.answer.outputs.plan }}", "cancel-in-progress": false, queue: "max" });
    expect(record.needs).toBe("answer");
    expect(answer.outputs).toEqual({ answered: "${{ steps.chain.outputs.answered }}", plan: "${{ steps.blocked.outputs.plan }}" });
    expect(answer["timeout-minutes"]).toBe(60);
    expect(record["timeout-minutes"]).toBe(15);
  });

  it("runs neither job while JIG_PAUSE is set, and records only what the answer job answered or referred", () => {
    expect(answer.if).toBe("${{ vars.JIG_PAUSE == '' }}");
    expect(record.if).toBe("${{ needs.answer.outputs.answered == 'true' && vars.JIG_PAUSE == '' }}");
    const ctx = (pause: string, answered: string): Record<string, Value> => ({ "vars.JIG_PAUSE": pause, "needs.answer.outputs.answered": answered });
    expect([runs(answer.if, ctx("", "")), runs(answer.if, ctx("1", ""))]).toEqual([true, false]);
    expect([runs(record.if, ctx("", "true")), runs(record.if, ctx("1", "true")), runs(record.if, ctx("", "false")), runs(record.if, ctx("", ""))]).toEqual([true, false, false, false]);
  });

  it("puts no expression in any run: line", () => {
    for (const [name, job] of Object.entries(wf.jobs)) for (const s of job.steps) expect(s.run ?? "", `${name}: ${s.name}`).not.toContain("${{");
  });

  it("drops the credentials of the answer job's checkout and keeps the record job's, to push", () => {
    const checkouts = (job: Job) => job.steps.filter(s => (s.uses ?? "").startsWith("actions/checkout"));
    expect(checkouts(answer).map(s => [s.uses, s.with])).toEqual([["actions/checkout@v4", { "fetch-depth": 0, "persist-credentials": false }]]);
    expect(checkouts(record).map(s => [s.uses, s.with])).toEqual([["actions/checkout@v4", { "fetch-depth": 0 }]]);
  });

  it("checks the issue input first in each job, and opens both jobs alike", () => {
    for (const job of [answer, record]) {
      expect(job.steps[0].name).toBe(CHECK);
      expect(job.steps[0].env).toEqual({ ISSUE: "${{ inputs.issue }}" });
      expect(job.steps.slice(0, 5).map(s => s.name ?? s.uses)).toEqual([CHECK, "Checkout the default branch", "actions/setup-node@v4", PIN, BLOCKED]);
    }
    for (const name of [CHECK, PIN, BLOCKED]) expect(step(record, name)).toEqual(step(answer, name));
    const check = (issue: string) => spawnSync("bash", ["-e", "-c", step(answer, CHECK).run ?? ""], { encoding: "utf8", env: { PATH: process.env.PATH, ISSUE: issue } });
    expect(check("42").status).toBe(0);
    for (const bad of ["", "4 2", "42;x", "-1", "0x2a", "42\n", "042", "0"]) {
      const res = check(bad);
      expect(res.status, JSON.stringify(bad)).toBe(1);
      expect(res.stdout).toContain("::error::the issue input is not an issue number");
    }
  });

  it("pins everything it runs or a session reads from the default branch, and the base plan from origin/<base>", () => {
    const pin = step(answer, PIN).run ?? "";
    expect(step(answer, PIN).env).toBeUndefined();
    for (const line of pin.split("\n").filter(l => /\bgit (?:show|archive|cat-file)\b/.test(l))) expect(line).toMatch(/"\$GITHUB_SHA[:"]/);
    expect(pin).not.toMatch(/origin|anvil\/|\$BRANCH|\$PLAN/);
    for (const what of ['git archive "$GITHUB_SHA" jig/bin', '"$GITHUB_SHA:jig/versions.json"', '"$GITHUB_SHA:jig.config.json"', 'git archive "$GITHUB_SHA" .jig/roles', '"$GITHUB_SHA:$policy"', 'git archive "$GITHUB_SHA" "$log"']) expect(pin).toContain(what);
    for (const key of [".factory.policy", ".factory.log", ".factory.budget.sessionCeilingUsd"]) expect(pin).toContain(`jq -r '${key} // empty' "$pin/jig.config.json"`);
    const base = step(answer, BASE_PLAN);
    expect(base.run).toContain('git show "refs/remotes/origin/$BASE:$PLAN" > "$RUNNER_TEMP/pin/base-plan.md"');
    expect(index(answer, BASE_PLAN)).toBeLessThan(index(answer, CHAIN));
    for (const name of [CARDS, CHAIN]) expect(step(answer, name).run, name).toMatch(/node "\$(?:RUNNER_TEMP\/)?pin\/jig\/bin\//);
    for (const [job, name] of [[answer, CARDS], [answer, CHAIN], [record, RECORD], [record, TAIL]] as const) {
      expect(step(job, name).run, name, ).not.toMatch(/\bnode (?!"\$(?:RUNNER_TEMP\/)?pin\/jig\/bin\/)/);
    }
  });

  it("reads the cards with card.mjs under the pinned config and the run branch's log, before installing or starting anything", () => {
    const cards = step(answer, CARDS).run ?? "";
    expect(cards).toContain('git -c core.hooksPath=/dev/null checkout -q --detach "refs/remotes/origin/$BRANCH"');
    expect(cards).toContain('node "$RUNNER_TEMP/pin/jig/bin/card.mjs" --plan "$PLAN" --root . --config "$RUNNER_TEMP/pin/jig.config.json" --log "$LOG" --format=json');
    expect(index(answer, CARDS)).toBeLessThan(index(answer, INSTALL));
    expect(step(answer, INSTALL).if).toBe("${{ steps.cards.outputs.delegable == 'true' }}");
    expect(step(answer, CHAIN).if).toBe("${{ steps.cards.outputs.delegable == 'true' }}");
  });

  it("gives the sessions step only the session token and the paths, and the chain its deadline and ceiling", () => {
    const chain = step(answer, CHAIN);
    expect(chain.id).toBe("chain");
    expect(chain.env).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
      PLAN: "${{ steps.blocked.outputs.plan }}",
      POLICY: "${{ steps.pin.outputs.policy }}",
      LOG: "${{ steps.pin.outputs.log }}",
      CEILING: "${{ steps.pin.outputs.ceiling }}",
    });
    for (const flag of ["--deadline-sec 2400", "--protect CLAUDE_CODE_OAUTH_TOKEN", '--add-dir "$pin"', '--ceiling-usd "$CEILING"', '--charters "$pin/.jig/roles"', '--base-plan "$pin/base-plan.md"', '--log "$pin/$LOG"', '--plan "$PLAN"']) {
      expect(chain.run).toContain(flag);
    }
    const secrets = (job: Job) => job.steps.filter(s => JSON.stringify(s.env ?? {}).includes("secrets.")).map(s => s.name);
    expect(secrets(answer)).toEqual([CHAIN]);
    expect(secrets(record)).toEqual([]);
    const tokens = (job: Job) => job.steps.filter(s => s.env?.GH_TOKEN).map(s => s.name);
    expect(tokens(answer)).toEqual([BLOCKED]);
    expect(tokens(record)).toEqual([BLOCKED, RECORD, TAIL]);
    for (const s of record.steps) expect(`${s.run ?? ""} ${s.uses ?? ""}`, s.name).not.toMatch(/claude/i);
  });

  it("uploads the bundle and the rows whether the chain passed or failed, and the record job downloads that artifact", () => {
    const upload = step(answer, UPLOAD);
    expect(upload).toMatchObject({ uses: "actions/upload-artifact@v4", with: { name: ARTIFACT, path: "${{ runner.temp }}/factory/", overwrite: true } });
    expect(index(answer, UPLOAD)).toBe(answer.steps.length - 1);
    const at = (outcome: string, succeeded: boolean) => runs(upload.if, { "steps.chain.outcome": outcome }, { succeeded });
    expect([at("success", true), at("failure", false), at("skipped", true), at("skipped", false)]).toEqual([true, true, false, false]);
    const download = step(record, DOWNLOAD);
    expect(download).toMatchObject({ uses: "actions/download-artifact@v4", with: { name: ARTIFACT, path: "${{ runner.temp }}/factory" } });
    expect(index(record, DOWNLOAD)).toBeGreaterThan(index(record, BLOCKED));
    expect(index(record, DOWNLOAD)).toBeLessThan(index(record, RECORD));
  });
});

// ── the scripts, run in job order ──────────────────────────────────────────────────────────────────────────────────

const PLAN = "docs/plans/retry.md";
const BRANCH = "anvil/retry";
const TOKEN = "sk-session-token-0123456789";
const KEEP = "- **(Step 2)** Owner keeps this? · options: A — keep it; B — drop it · default: A · consequence: the run waits · status: open";
const INFRA = "- **(Step 3)** Step 3's branch is missing. · options: A — re-dispatch wave 2 to run Step 3 again; B — run Step 3 by hand on anvil/retry-s3 · default: A · consequence: the run waits · kind: infra · status: open";

const planText = (escalations: string[]) =>
  [
    "# Implementation Plan: Retry",
    "",
    "**Slug**: retry | **Issue**: #42",
    "",
    "## Goal",
    "",
    "Retry the flaky call.",
    "",
    "## Phased steps",
    "",
    "### Step 1 — One ✅ DONE (2026-12-20)",
    "- **Files**: `docs/one.md` (🟢)",
    "- **Depends on**: none",
    "",
    "### Step 2 — Two",
    "- **Files**: `docs/two.md` (🟢)",
    "- **Depends on**: Step 1",
    "",
    "### Step 3 — Three",
    "- **Files**: `src/three.txt` (🟢)",
    "- **Depends on**: Step 1",
    "",
    "## Escalations",
    "",
    ...escalations,
    "",
    "## Residuals",
    "- none",
    "",
    "## Autonomous Decisions (taken during unattended implementation)",
    "",
  ].join("\n");

const MARKER = `<!-- jig:blocked plan=${PLAN} branch=${BRANCH} base=main workers=actions max_parallel=3 -->`;
const COMMENTS = JSON.stringify([
  { user: { login: "octocat" }, created_at: "2026-12-22T09:00:00Z", body: "<!-- jig:blocked plan=docs/plans/other.md branch=anvil/other base=main -->" },
  { user: { login: "github-actions[bot]" }, created_at: "2026-12-22T09:30:00Z", body: `${MARKER}\nStep 3 stopped.` },
  { user: { login: "github-actions[bot]" }, created_at: "2026-12-22T09:31:00Z", body: "Not a report." },
]);

const CLAUDE_STUB = `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
const role = argv[argv.indexOf("--agent") + 1];
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ role, addDir: argv[argv.indexOf("--add-dir") + 1], budget: argv[argv.indexOf("--max-budget-usd") + 1], cwd: process.cwd(), env: Object.keys(process.env).sort() }) + "\\n");
if (process.env.STUB_MODE === "fail") { process.stdout.write("not json"); process.exit(1); }
const out = role === "pm"
  ? (process.env.STUB_MODE === "refer" ? { decision: "refer", letter: "", reasoning: "The policy says nothing on this." } : { decision: "answer", letter: "A", reasoning: "A retry of the wave is what the policy prefers." })
  : { verdict: "pass", objection: "" };
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 2, total_cost_usd: 0.25, structured_output: out }));
`;

type Seed = { escalations?: string[]; basePlan?: boolean; mainLog?: Record<string, string>; factory?: Json; bins?: Record<string, string>; branchFiles?: Record<string, string> };

/** A bare origin whose `main` holds the config, jig/bin, the rendered charters, the policy and the base plan, and whose `anvil/retry` holds the run's plan. */
function seedOrigin({ escalations = [INFRA], basePlan = true, mainLog = {}, factory = FACTORY, bins = {}, branchFiles: extra = {} }: Seed) {
  const dir = join(tmpRoot, `run${++n}`);
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  mkdirSync(seed, { recursive: true });
  git(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  git(seed, ["init", "-q", "-b", "main"]);
  cpSync(join(JIG, "bin"), join(seed, "jig/bin"), { recursive: true });
  const roles = Object.fromEntries(["pm", "po-review", "tech-review", "designer"].map(r => [`.jig/roles/${r}.md`, readFileSync(join(JIG, "roles", `${r}.md`), "utf8").replace(/\{\{models\.\w+\}\}/g, "sonnet")]));
  write(seed, {
    "jig.config.json": `${JSON.stringify({ ...config, factory }, null, 2)}\n`,
    "jig/versions.json": JSON.stringify(VERSIONS),
    [POLICY]: "# Policy\n\nRetry a wave once.\n",
    ...roles,
    ...(basePlan ? { [PLAN]: planText([]) } : {}),
    ...Object.fromEntries(Object.entries(mainLog).map(([name, body]) => [`${LOG}/${name}`, body])),
    ...Object.fromEntries(Object.entries(bins).map(([name, body]) => [`jig/bin/${name}`, body])),
  });
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-q", "-m", "base"]);
  git(seed, ["remote", "add", "origin", origin]);
  git(seed, ["push", "-q", "origin", "main"]);
  const sha = git(seed, ["rev-parse", "HEAD"]);
  git(seed, ["checkout", "-q", "-b", BRANCH]);
  write(seed, { [PLAN]: planText(escalations), "docs/one.md": "1\n", "docs/two.md": "2\n", "src/three.txt": "3\n", ...extra });
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-q", "-m", "work"]);
  git(seed, ["push", "-q", "origin", BRANCH]);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_DIR/calls"
case "$1 $2" in
  "api repos/o/r/issues/42/labels?per_page=100") [[ "$3" == --jq ]] || exit 8; [[ -z "\${GH_LABELS_FAIL:-}" ]] || exit 1; jq -r "$4" "$GH_DIR/labels.json" ;;
  "api repos/o/r/issues/42/comments") [[ "$3 $4" == "--paginate --jq" ]] || exit 8; jq -r "$5" "$GH_DIR/comments.json" ;;
  "issue comment")
    [[ -z "\${GH_COMMENT_FAIL:-}" ]] || exit 1
    if [[ "$4" == --body-file ]]; then { printf '%s\\n' "--- $(basename "$5")"; cat "$5"; } >> "$GH_DIR/posted"; else printf '%s\\n' "--- inline" "$4" >> "$GH_DIR/posted"; fi ;;
  "issue edit") ;;
  "workflow run") [[ -z "\${GH_DISPATCH_FAIL:-}" ]] || exit 1 ;;
  *) exit 9 ;;
esac
`,
  );
  writeFileSync(join(bin, "claude"), CLAUDE_STUB);
  chmodSync(join(bin, "gh"), 0o755);
  chmodSync(join(bin, "claude"), 0o755);
  writeFileSync(join(dir, "labels.json"), '[{"name":"needs-decision"}]');
  writeFileSync(join(dir, "comments.json"), COMMENTS);
  return { dir, origin, sha, bin };
}

type Origin = ReturnType<typeof seedOrigin>;
type Outcome = "success" | "failure" | "skipped";
type Ran = { name: string; outcome: Outcome; stdout: string; stderr: string };

/** Resolves the `${{ }}` expressions a step's env holds, from the run's inputs and the job's step outputs. */
function resolve(value: string, outputs: Record<string, Record<string, string>>, secret: string) {
  return value.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, expr: string) => {
    const fixed: Record<string, string> = { "inputs.issue": "42", "needs.answer.outputs.plan": PLAN, "github.token": "gh-token", "github.repository": "o/r", "github.server_url": "https://github.com", "github.run_id": "9", "secrets.CLAUDE_CODE_OAUTH_TOKEN": secret };
    if (expr in fixed) return fixed[expr];
    const m = /^steps\.([\w-]+)\.outputs\.(\w+)$/.exec(expr);
    if (m) return outputs[m[1]]?.[m[2]] ?? "";
    throw new Error(`the test cannot resolve \${{ ${expr} }}`);
  });
}

/** The contexts a job's step gates read: every step's outputs and outcome, empty and skipped until it runs. */
function gateContext(job: Job, outputs: Record<string, Record<string, string>>, outcomes: Record<string, Outcome>) {
  const ctx: Record<string, Value> = {};
  for (const s of job.steps) {
    for (const m of (s.if ?? "").matchAll(/steps\.([\w-]+)\.outputs\.(\w+)/g)) ctx[m[0]] = outputs[m[1]]?.[m[2]] ?? "";
    for (const m of (s.if ?? "").matchAll(/steps\.([\w-]+)\.outcome/g)) ctx[m[0]] = outcomes[m[1]] ?? "skipped";
  }
  return ctx;
}

type JobRun = { ran: Ran[]; outputs: Record<string, Record<string, string>>; failed: boolean; temp: string; work: string };

/**
 * Runs one job on a fresh clone of the origin at `main`, as a runner would: each `run:` step under `bash -e` with
 * its env resolved, each gate evaluated, the checkout and setup steps as the clone itself, the install step skipped
 * (the stub `claude` is on PATH) and the artifact steps copying through `store`.
 */
function runJob(o: Origin, name: "answer" | "record", { secret = TOKEN, env = {} }: { secret?: string; env?: Record<string, string> } = {}): JobRun {
  const job = wf.jobs[name];
  const root = join(o.dir, name);
  const work = join(root, "work");
  const temp = join(root, "temp");
  const home = join(root, "home");
  mkdirSync(temp, { recursive: true });
  mkdirSync(home, { recursive: true });
  git(o.dir, ["clone", "-q", "--branch", "main", o.origin, work]);
  const store = join(o.dir, "artifact");
  const outputs: Record<string, Record<string, string>> = {};
  const outcomes: Record<string, Outcome> = {};
  const ran: Ran[] = [];
  let failed = false;
  for (const s of job.steps) {
    const label = s.name ?? s.uses ?? "";
    if (!runs(s.if, gateContext(job, outputs, outcomes), { succeeded: !failed })) {
      if (s.id) outcomes[s.id] = "skipped";
      ran.push({ name: label, outcome: "skipped", stdout: "", stderr: "" });
      continue;
    }
    let outcome: Outcome = "success";
    let stdout = "";
    let stderr = "";
    if (s.uses?.startsWith("actions/upload-artifact")) {
      if (existsSync(join(temp, "factory"))) cpSync(join(temp, "factory"), store, { recursive: true });
    } else if (s.uses?.startsWith("actions/download-artifact")) {
      if (existsSync(store)) cpSync(store, join(temp, "factory"), { recursive: true });
      else outcome = "failure";
    } else if (s.run && s.name !== INSTALL) {
      const output = join(temp, `output-${s.id ?? ran.length}`);
      writeFileSync(output, "");
      const stepEnv = Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, resolve(v, outputs, secret)]));
      const res = spawnSync("bash", ["-e", "-c", s.run], {
        cwd: work,
        encoding: "utf8",
        env: { GIT_CONFIG_NOSYSTEM: "1", PATH: `${o.bin}:${process.env.PATH}`, HOME: home, LANG: "C.UTF-8", RUNNER_TEMP: temp, GITHUB_SHA: o.sha, GITHUB_OUTPUT: output, GH_DIR: o.dir, STUB_LOG: join(o.dir, "sessions.log"), ...env, ...stepEnv },
      });
      stdout = res.stdout;
      stderr = res.stderr;
      if (res.status !== 0) outcome = "failure";
      if (s.id) {
        outputs[s.id] = Object.fromEntries(readFileSync(output, "utf8").split("\n").filter(Boolean).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
      }
    }
    if (s.id) outcomes[s.id] = outcome;
    if (outcome === "failure") failed = true;
    ran.push({ name: label, outcome, stdout, stderr });
  }
  return { ran, outputs, failed, temp, work };
}

const ranAs = (r: JobRun, name: string) => r.ran.find(x => x.name === name) as Ran;
const outcomesOf = (r: JobRun) => Object.fromEntries(r.ran.map(x => [x.name, x.outcome]));
const calls = (o: Origin) => (existsSync(join(o.dir, "calls")) ? readFileSync(join(o.dir, "calls"), "utf8").trim().split("\n") : []);
const writes = (o: Origin) => calls(o).filter(c => !c.startsWith("api "));
const posted = (o: Origin) => (existsSync(join(o.dir, "posted")) ? readFileSync(join(o.dir, "posted"), "utf8") : "");
const sessions = (o: Origin) => (existsSync(join(o.dir, "sessions.log")) ? readFileSync(join(o.dir, "sessions.log"), "utf8").trim().split("\n").map(l => JSON.parse(l) as Json) : []);
const onBranch = (o: Origin, rel: string) => git(o.origin, ["show", `${BRANCH}:${rel}`]);
const branchFiles = (o: Origin) => git(o.origin, ["ls-tree", "-r", "--name-only", BRANCH]).split("\n");
const idOf = (escalations: string[], step: number) => cardId(PLAN, parseEscalations(planText(escalations)).find((e: Json) => e.step === step));
const recordJob = (answered: JobRun) => runs(record.if, { "vars.JIG_PAUSE": "", "needs.answer.outputs.answered": answered.failed ? "" : (answered.outputs.chain?.answered ?? "") });

describe("the factory-decide scripts", () => {
  it("answers an infra card, records it with its decision record on the run branch, comments and dispatches the stopped wave", () => {
    const o = seedOrigin({});
    const a = runJob(o, "answer");
    expect(a.failed, JSON.stringify(a.ran.filter(x => x.outcome === "failure"))).toBe(false);
    expect(a.outputs.blocked).toEqual({ go: "true", plan: PLAN, branch: BRANCH, base: "main", workers: "actions", max_parallel: "3" });
    expect(a.outputs.cards).toEqual({ delegable: "true" });
    expect(a.outputs.chain).toEqual({ answered: "true" });
    const s = sessions(o);
    expect(s.map(x => x.role).sort()).toEqual(["pm", "po-review", "tech-review"]);
    const pin = join(a.temp, "pin");
    for (const x of s) {
      expect(x).toMatchObject({ addDir: pin, budget: "2.5", cwd: a.work });
      expect(x.env).toContain("CLAUDE_CODE_OAUTH_TOKEN");
      expect(x.env).not.toContain("GH_TOKEN");
    }
    expect(readFileSync(join(pin, "base-plan.md"), "utf8")).toBe(planText([]));
    expect(readdirSync(join(o.dir, "artifact")).sort()).toEqual(["bundle.json", "rows"]);
    expect(readdirSync(join(o.dir, "artifact", "rows"))).toHaveLength(3);

    expect(recordJob(a)).toBe(true);
    const r = runJob(o, "record");
    expect(r.failed, JSON.stringify(r.ran.filter(x => x.outcome === "failure"))).toBe(false);
    expect(r.outputs.record).toEqual({ next: "dispatch", wave: "2", skipped: "0" });
    const id = idOf([INFRA], 3);
    const plan = onBranch(o, PLAN);
    expect(plan).toContain("status: decided A by agent:pm (");
    expect(plan).toContain("### Decision (Step 3) — Agent (pm): re-dispatch wave 2 to run Step 3 again");
    expect(JSON.parse(onBranch(o, `${LOG}/${id}.json`))).toMatchObject({ id, status: "answered", answer: { letter: "A", actor: { kind: "agent", role: "pm" } } });
    expect(git(o.origin, ["log", "-1", "--format=%an <%ae>|%s", BRANCH])).toBe("anvil-loop[bot] <anvil-loop@users.noreply.github.com>|decide(retry): agent answers, Step 3");
    const wave = r.outputs.record.wave;
    expect(writes(o)).toEqual([
      expect.stringMatching(/^issue comment 42 --body-file .*\/comments\/001-retry-s3-[0-9a-f]{8}-1\.md$/),
      `workflow run anvil-graph.yml -f plan=${PLAN} -f base=main -f wave=${wave} -f workers=actions -f max_parallel=3`,
      "issue edit 42 --remove-label needs-decision",
      expect.stringMatching(/^issue comment 42 --body The factory's answers are recorded\. Wave \d+ of `docs\/plans\/retry\.md` is dispatched again/),
    ]);
    expect(posted(o)).toContain(`/decide 3 B card:${id.slice(id.indexOf("-s3-") + 4)}`);
    expect(writes(o).findIndex(c => c.startsWith("issue comment 42 --body-file"))).toBeLessThan(writes(o).findIndex(c => c.startsWith("workflow run")));
  });

  it("posts the next blocked report, and dispatches nothing, while a person's question remains", () => {
    const o = seedOrigin({ escalations: [KEEP, INFRA] });
    const a = runJob(o, "answer");
    expect(a.failed).toBe(false);
    const r = runJob(o, "record");
    expect(r.failed, JSON.stringify(r.ran.filter(x => x.outcome === "failure"))).toBe(false);
    expect(r.outputs.record.next).toBe("report");
    expect(writes(o).some(c => c.startsWith("workflow run"))).toBe(false);
    expect(writes(o).at(-1)).toBe(`issue comment 42 --body-file ${r.temp}/body.md`);
    const body = readFileSync(join(r.temp, "body.md"), "utf8");
    expect(body.split("\n")[0]).toMatch(/^<!-- jig:blocked plan=docs\/plans\/retry\.md /);
    expect(body).toContain("Owner keeps this?");
    expect(onBranch(o, PLAN)).toContain("status: decided A by agent:pm (");
  });

  it("commits and pushes a referral's record when the agents referred the card, and resumes nothing", () => {
    const o = seedOrigin({});
    const a = runJob(o, "answer", { env: { STUB_MODE: "refer" } });
    expect(a.outputs.chain).toEqual({ answered: "true" });
    const r = runJob(o, "record");
    expect(r.failed, JSON.stringify(r.ran.filter(x => x.outcome === "failure"))).toBe(false);
    expect(r.outputs.record.next).toBe("none");
    const id = idOf([INFRA], 3);
    expect(JSON.parse(onBranch(o, `${LOG}/${id}.json`))).toMatchObject({ id, status: "referred" });
    expect(onBranch(o, PLAN)).toBe(planText([INFRA]).trimEnd());
    expect(git(o.origin, ["log", "-1", "--format=%s", BRANCH])).toBe("decide(retry): referrals, Step 3");
    expect(writes(o)).toEqual([expect.stringMatching(/^issue comment 42 --body-file .*\/comments\/001-.*\.md$/)]);
    expect(ranAs(r, TAIL).stdout).toContain("::notice::no new agent answer was recorded, so the open questions wait for a person");
    expect(ranAs(r, TAIL).stdout).not.toContain("::warning::");
  });

  it("stages nothing after a failed session, posts its referral and ends with a notice", () => {
    const o = seedOrigin({});
    const head = git(o.origin, ["rev-parse", BRANCH]);
    const a = runJob(o, "answer", { env: { STUB_MODE: "fail" } });
    expect(a.outputs.chain).toEqual({ answered: "true" });
    const r = runJob(o, "record");
    expect(r.failed).toBe(false);
    expect(ranAs(r, RECORD).stdout).toContain("::notice::the bundle left nothing to record on anvil/retry");
    expect(git(o.origin, ["rev-parse", BRANCH])).toBe(head);
    expect(writes(o)).toEqual([expect.stringMatching(/^issue comment 42 --body-file .*\/comments\/001-.*\.md$/)]);
    expect(posted(o)).toMatch(/\/decide 3 [AB] card:/);
  });

  it("creates and stages the log directory on a run branch that has none, and pins the default branch's records when it has some", () => {
    const o = seedOrigin({ mainLog: { "old.json": JSON.stringify({ id: "old", status: "answered", answer: { at: "2026-12-01T00:00:00Z" } }) } });
    expect(branchFiles(o)).toContain(`${LOG}/old.json`);
    const first = seedOrigin({});
    expect(branchFiles(first).some(f => f.startsWith(`${LOG}/`))).toBe(false);
    const a = runJob(first, "answer");
    expect(ranAs(a, PIN).stdout).toContain(`::notice::the default branch has no ${LOG} yet`);
    expect(readdirSync(join(a.temp, "pin", LOG))).toEqual([]);
    runJob(first, "record");
    expect(branchFiles(first)).toContain(`${LOG}/${idOf([INFRA], 3)}.json`);
    const pinned = runJob(o, "answer");
    expect(ranAs(pinned, PIN).stdout).not.toContain("::notice::");
    expect(readdirSync(join(pinned.temp, "pin", LOG))).toEqual(["old.json"]);
  });

  it("ends both jobs with a notice when the issue carries jig-overruled, in any case, and fails each closed when the labels cannot be read", () => {
    for (const label of ["jig-overruled", "JIG-Overruled"]) {
      const o = seedOrigin({});
      writeFileSync(join(o.dir, "labels.json"), JSON.stringify([{ name: "bug" }, { name: label }]));
      const a = runJob(o, "answer");
      expect(a.failed).toBe(false);
      expect(a.outputs.blocked).toEqual({ go: "false" });
      expect(ranAs(a, BLOCKED).stdout).toContain("::notice::issue #42 carries jig-overruled");
      expect(outcomesOf(a)[CARDS]).toBe("skipped");
      expect(outcomesOf(a)[CHAIN]).toBe("skipped");
      expect(recordJob(a)).toBe(false);
      expect(sessions(o)).toEqual([]);
    }
    const o = seedOrigin({});
    const a = runJob(o, "answer");
    writeFileSync(join(o.dir, "labels.json"), JSON.stringify([{ name: "jig-overruled" }]));
    const r = runJob(o, "record");
    expect(r.failed).toBe(false);
    expect(r.outputs.blocked).toEqual({ go: "false" });
    expect([outcomesOf(r)[DOWNLOAD], outcomesOf(r)[RECORD], outcomesOf(r)[TAIL]]).toEqual(["skipped", "skipped", "skipped"]);
    expect(onBranch(o, PLAN)).toBe(planText([INFRA]).trimEnd());
    expect(writes(o)).toEqual([]);
    expect(a.failed).toBe(false);
    for (const job of ["answer", "record"] as const) {
      const bad = seedOrigin({});
      const res = runJob(bad, job, { env: { GH_LABELS_FAIL: "1" } });
      expect(res.failed, job).toBe(true);
      expect(ranAs(res, BLOCKED).stdout, job).toContain("::error::the labels of issue #42 could not be read (gh exit 1), so no agent answers");
      expect(sessions(bad)).toEqual([]);
      expect(writes(bad)).toEqual([]);
    }
  });

  it("reads the newest blocked report github-actions[bot] posted, and fails on an issue with none", () => {
    const o = seedOrigin({});
    writeFileSync(join(o.dir, "comments.json"), JSON.stringify([{ user: { login: "octocat" }, created_at: "2026-12-22T09:00:00Z", body: MARKER }]));
    const a = runJob(o, "answer");
    expect(a.failed).toBe(true);
    expect(ranAs(a, BLOCKED).stdout).toContain("::error::issue #42 carries no blocked report from a graph run");
    const odd = seedOrigin({});
    writeFileSync(join(odd.dir, "comments.json"), JSON.stringify([{ user: { login: "github-actions[bot]" }, created_at: "2026-12-22T09:00:00Z", body: MARKER.replace(`branch=${BRANCH}`, "branch=anvil/other") }]));
    const b = runJob(odd, "answer");
    expect(b.failed).toBe(true);
    expect(ranAs(b, BLOCKED).stdout).toContain("::error::the blocked report names plan 'docs/plans/retry.md', branch 'anvil/other'");
  });

  it("fails before any session when the base branch carries no copy of the plan", () => {
    const o = seedOrigin({ basePlan: false });
    const a = runJob(o, "answer");
    expect(a.failed).toBe(true);
    expect(ranAs(a, BASE_PLAN).stdout).toContain("::error::the base branch main carries no docs/plans/retry.md");
    expect([outcomesOf(a)[CARDS], outcomesOf(a)[CHAIN], outcomesOf(a)[UPLOAD]]).toEqual(["skipped", "skipped", "skipped"]);
    expect(sessions(o)).toEqual([]);
  });

  it("starts no session when no card is delegable, so the record job does not run", () => {
    const o = seedOrigin({ escalations: [KEEP] });
    const a = runJob(o, "answer");
    expect(a.failed).toBe(false);
    expect(a.outputs.cards).toEqual({ delegable: "false" });
    expect(ranAs(a, CARDS).stdout).toContain("::notice::no open question on docs/plans/retry.md is one the factory may answer");
    expect([outcomesOf(a)[INSTALL], outcomesOf(a)[CHAIN], outcomesOf(a)[UPLOAD]]).toEqual(["skipped", "skipped", "skipped"]);
    expect(recordJob(a)).toBe(false);
    expect(sessions(o)).toEqual([]);
  });

  it("fails the job, uploading what it has, when the session token is unset, and before any session when card.mjs fails", () => {
    const o = seedOrigin({});
    const a = runJob(o, "answer", { secret: "" });
    expect(a.failed).toBe(true);
    expect(ranAs(a, CHAIN).stdout).toContain("::error::the CLAUDE_CODE_OAUTH_TOKEN secret is not set");
    expect(outcomesOf(a)[UPLOAD]).toBe("success");
    expect(recordJob(a)).toBe(false);
    expect(sessions(o)).toEqual([]);
    const short = runJob(seedOrigin({}), "answer", { secret: "short" });
    expect(ranAs(short, CHAIN).stdout).toContain("::error::answer-chain.mjs refused its inputs (exit 2) and started no session");
    const broken = seedOrigin({});
    const edit = join(broken.dir, "edit");
    git(broken.dir, ["clone", "-q", "--branch", BRANCH, broken.origin, edit]);
    git(edit, ["rm", "-q", PLAN]);
    git(edit, ["commit", "-q", "-m", "drop the plan"]);
    git(edit, ["push", "-q", "origin", BRANCH]);
    const c = runJob(broken, "answer");
    expect(c.failed).toBe(true);
    expect(ranAs(c, CARDS).stdout).toContain("::error::card.mjs exited 2, so no agent answers");
    expect([outcomesOf(c)[CHAIN], outcomesOf(c)[UPLOAD]]).toEqual(["skipped", "skipped"]);
    expect(sessions(broken)).toEqual([]);
  });

  it("posts 'Not recorded' and resumes nothing when the push is refused", () => {
    const o = seedOrigin({});
    runJob(o, "answer");
    writeFileSync(join(o.origin, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const r = runJob(o, "record");
    expect(r.failed).toBe(true);
    expect(outcomesOf(r)[RECORD]).toBe("failure");
    expect(outcomesOf(r)[TAIL]).toBe("skipped");
    expect(writes(o)).toEqual([expect.stringMatching(/^issue comment 42 --body Not recorded: the factory's answers could not be pushed to `anvil\/retry`/)]);
    expect(onBranch(o, PLAN)).toBe(planText([INFRA]).trimEnd());
  });

  it("fails the record job, writing nothing, when agent-record refuses the bundle", () => {
    const o = seedOrigin({});
    runJob(o, "answer");
    writeFileSync(join(o.dir, "artifact", "bundle.json"), "not json");
    const r = runJob(o, "record");
    expect(r.failed).toBe(true);
    expect(ranAs(r, RECORD).stdout).toContain("::error::agent-record.mjs exited 2, so nothing is recorded");
    expect(writes(o)).toEqual([]);
    expect(onBranch(o, PLAN)).toBe(planText([INFRA]).trimEnd());
  });

  it("stages and pushes the decision record by name even when the run branch's .gitignore matches it", () => {
    for (const ignore of ["*.json\n", "docs/factory/\n"]) {
      const o = seedOrigin({ branchFiles: { ".gitignore": ignore } });
      runJob(o, "answer");
      const r = runJob(o, "record");
      expect(r.failed, `${ignore}: ${JSON.stringify(r.ran.filter(x => x.outcome === "failure"))}`).toBe(false);
      expect(branchFiles(o), ignore).toContain(`${LOG}/${idOf([INFRA], 3)}.json`);
      expect(writes(o).some(c => c.startsWith("workflow run")), ignore).toBe(true);
    }
    const referred = seedOrigin({ branchFiles: { ".gitignore": "*.json\n" } });
    runJob(referred, "answer", { env: { STUB_MODE: "refer" } });
    expect(runJob(referred, "record").failed).toBe(false);
    expect(JSON.parse(onBranch(referred, `${LOG}/${idOf([INFRA], 3)}.json`))).toMatchObject({ status: "referred" });
  });

  it("records nothing, posts nothing and dispatches nothing when a person closed the card between the two jobs", () => {
    const o = seedOrigin({});
    runJob(o, "answer");
    const edit = join(o.dir, "edit");
    git(o.dir, ["clone", "-q", "--branch", BRANCH, o.origin, edit]);
    writeFileSync(join(edit, PLAN), planText([INFRA.replace("status: open", "status: decided B by octocat (2026-12-22)")]));
    git(edit, ["commit", "-q", "-am", "decide(retry): Step 3, option B"]);
    git(edit, ["push", "-q", "origin", BRANCH]);
    const head = git(o.origin, ["rev-parse", BRANCH]);
    const r = runJob(o, "record");
    expect(r.failed).toBe(false);
    expect(r.outputs.record).toEqual({ next: "none", wave: expect.any(String), skipped: "1" });
    expect(git(o.origin, ["rev-parse", BRANCH])).toBe(head);
    expect(writes(o)).toEqual([]);
    expect(ranAs(r, TAIL).stdout).not.toContain("::warning::");
    expect(ranAs(r, TAIL).stdout).toContain("::notice::no new agent answer was recorded");
  });

  it("runs no record job when the chain answered and referred nothing, and fails after uploading the rows when the chain fails", () => {
    const stub = (bundle: unknown, code: number) => `import fs from "node:fs";
const a = process.argv.slice(2);
const at = f => a[a.indexOf(f) + 1];
fs.writeFileSync(at("--rows") + "/row.json", "{}");
${bundle === null ? "" : `fs.writeFileSync(at("--out"), ${JSON.stringify(JSON.stringify(bundle))});`}
process.exit(${code});
`;
    const capped = seedOrigin({ bins: { "answer-chain.mjs": stub({ cards: [{ id: "x", outcome: "capped" }], cost_usd: 0 }, 0) } });
    const a = runJob(capped, "answer");
    expect(a.failed).toBe(false);
    expect(a.outputs.chain).toEqual({ answered: "false" });
    expect(ranAs(a, CHAIN).stdout).toContain("::notice::the agents neither answered nor referred a card, so nothing is recorded");
    expect(recordJob(a)).toBe(false);
    const failing = seedOrigin({ bins: { "answer-chain.mjs": stub(null, 1) } });
    const f = runJob(failing, "answer");
    expect(f.failed).toBe(true);
    expect(ranAs(f, CHAIN).stdout).toContain("::error::answer-chain.mjs failed (exit 1) after sessions may have run");
    expect(outcomesOf(f)[UPLOAD]).toBe("success");
    expect(readdirSync(join(failing.dir, "artifact", "rows"))).toEqual(["row.json"]);
    expect(recordJob(f)).toBe(false);
  });

  it("refuses a factory section whose policy, log or ceiling it cannot use, before reading the issue", () => {
    const cases: [Json, string][] = [
      [{ ...FACTORY, policy: "../policy.md" }, "factory.policy is not a plain relative path"],
      [{ ...FACTORY, policy: "/etc/policy.md" }, "factory.policy is not a plain relative path"],
      [{ ...FACTORY, policy: "base-plan.md" }, "factory.policy is not a plain relative path"],
      [{ ...FACTORY, policy: "docs/missing.md" }, "the default branch carries no docs/missing.md, the factory's policy"],
      [{ ...FACTORY, log: ".git/decisions" }, "factory.log is not a plain relative path"],
      [{ ...FACTORY, log: "docs/./decisions" }, "factory.log is not a plain relative path"],
      [{ ...FACTORY, budget: { sessionCeilingUsd: "2; rm" } }, "factory.budget.sessionCeilingUsd is not a number"],
      [{ ...FACTORY, budget: null }, "factory.budget.sessionCeilingUsd is not a number"],
    ];
    for (const [factory, error] of cases) {
      const o = seedOrigin({ factory });
      const a = runJob(o, "answer");
      expect(a.failed, error).toBe(true);
      expect(ranAs(a, PIN).stdout, error).toContain(`::error::${error.startsWith("the default") ? error : `the default branch's ${error}`}`);
      expect(calls(o), error).toEqual([]);
    }
  });

  it("fails closed when the issue's comments cannot be read", () => {
    const o = seedOrigin({});
    writeFileSync(join(o.dir, "comments.json"), "not json");
    const a = runJob(o, "answer");
    expect(a.failed).toBe(true);
    expect(ranAs(a, BLOCKED).stdout).toMatch(/::error::the comments of issue #42 could not be read \(exit \d+\), so no agent answers/);
    expect(sessions(o)).toEqual([]);
  });
});

/** Runs the last record step alone with `next` and `wave` as agent-record answered, and `bodies` as the comments. */
function tail(next: string, wave: string, { bodies = ["001-a.md"], env = {}, labels }: { bodies?: string[]; env?: Record<string, string>; labels?: string[] } = {}) {
  const o = seedOrigin({});
  if (labels) writeFileSync(join(o.dir, "labels.json"), JSON.stringify(labels.map(name => ({ name }))));
  const temp = join(o.dir, "temp");
  mkdirSync(join(temp, "comments"), { recursive: true });
  for (const b of bodies) writeFileSync(join(temp, "comments", b), `body ${b}\n`);
  const res = spawnSync("bash", ["-e", "-c", step(record, TAIL).run ?? ""], {
    encoding: "utf8",
    env: { PATH: `${o.bin}:${process.env.PATH}`, RUNNER_TEMP: temp, GH_DIR: o.dir, GH_TOKEN: "t", REPO: "o/r", ISSUE: "42", PLAN, BASE: "main", WORKERS: "actions", MAX_PARALLEL: "3", NEXT: next, WAVE: wave, RUN_URL: "https://github.com/o/r/actions/runs/9", ...env },
  });
  return { res, calls: writes(o), posted: posted(o) };
}

describe("the factory-decide tail", () => {
  it("posts every body in order before it dispatches", () => {
    const { res, calls, posted: text } = tail("dispatch", "2", { bodies: ["002-b.md", "001-a.md", "010-c.md"] });
    expect(res.status, res.stderr).toBe(0);
    expect(calls.slice(0, 3).map(c => c.replace(/.*\//, ""))).toEqual(["001-a.md", "002-b.md", "010-c.md"]);
    expect(calls[3]).toBe(`workflow run anvil-graph.yml -f plan=${PLAN} -f base=main -f wave=2 -f workers=actions -f max_parallel=3`);
    expect(text.indexOf("body 001-a.md")).toBeLessThan(text.indexOf("body 002-b.md"));
  });

  it("dispatches nothing when the waves could not be computed, or the dispatch fails, and says so", () => {
    for (const wave of ["", "0", "x"]) {
      const { res, calls } = tail("dispatch", wave);
      expect(res.status, wave).toBe(1);
      expect(calls.some(c => c.startsWith("workflow run")), wave).toBe(false);
      expect(calls.at(-1), wave).toMatch(/the plan's waves could not be computed, so the run was not dispatched again/);
    }
    const failed = tail("dispatch", "2", { env: { GH_DISPATCH_FAIL: "1" } });
    expect(failed.res.status).toBe(1);
    expect(failed.calls.at(-1)).toMatch(/dispatching wave 2 failed/);
    expect(failed.calls).not.toContain("issue edit 42 --remove-label needs-decision");
  });

  it("resumes nothing when a body cannot be posted, and refuses a next it does not know", () => {
    const { res, calls } = tail("dispatch", "2", { env: { GH_COMMENT_FAIL: "1" } });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("::error::the comment 001-a.md could not be posted, so the run is not resumed");
    expect(calls.some(c => c.startsWith("workflow run"))).toBe(false);
    const odd = tail("", "2", { bodies: [] });
    expect(odd.res.status).toBe(1);
    expect(odd.res.stdout).toContain("::error::agent-record.mjs said next is ''");
    expect(odd.calls).toEqual([]);
  });

  it("warns, without failing, when a re-run skipped cards an earlier attempt may have recorded, and only on a re-run", () => {
    const again = tail("none", "", { bodies: [], env: { SKIPPED: "2", GITHUB_RUN_ATTEMPT: "2" } });
    expect(again.res.status).toBe(0);
    expect(again.res.stdout).toContain("::warning::agent-record skipped 2 of the bundle's cards");
    expect(again.calls).toEqual([]);
    for (const env of [{ SKIPPED: "2", GITHUB_RUN_ATTEMPT: "1" }, { SKIPPED: "2" }, { SKIPPED: "0", GITHUB_RUN_ATTEMPT: "2" }] as Record<string, string>[]) {
      const first = tail("none", "", { bodies: [], env });
      expect(first.res.status, JSON.stringify(env)).toBe(0);
      expect(first.res.stdout, JSON.stringify(env)).not.toContain("::warning::");
    }
  });

  it("says so on the issue, and exits 1, when the next blocked report cannot be rendered", () => {
    const { res, calls } = tail("report", "");
    expect(res.status).toBe(1);
    expect(calls.at(-1)).toMatch(/^issue comment 42 --body The factory recorded its answers, but the next open question could not be rendered/);
    expect(calls.some(c => c.startsWith("workflow run"))).toBe(false);
  });
});

describe("factory-decide — recording under the graph's lock", () => {
  it("refuses a blocked report for another plan than the lock's", () => {
    const guard = step(record, GUARD);
    expect(index(record, GUARD)).toBe(index(record, BLOCKED) + 1);
    expect(guard.if).toBe("${{ steps.blocked.outputs.go == 'true' }}");
    expect(guard.env).toEqual({ FOUND: "${{ steps.blocked.outputs.plan }}", LOCKED: "${{ needs.answer.outputs.plan }}" });
    const check = (found: string, locked: string) => spawnSync("bash", ["-e", "-c", guard.run ?? ""], { encoding: "utf8", env: { PATH: process.env.PATH, FOUND: found, LOCKED: locked } });
    const other = check("docs/plans/other.md", PLAN);
    expect(other.status).toBe(1);
    expect(other.stdout.trim()).toBe(`::error::the blocked report now names docs/plans/other.md, not ${PLAN}, whose lock this job holds, so nothing is recorded`);
    const same = check(PLAN, PLAN);
    expect(same.status).toBe(0);
    expect(same.stdout).toBe("");

    const o = seedOrigin({});
    expect(runJob(o, "answer").failed).toBe(false);
    writeFileSync(join(o.dir, "comments.json"), JSON.stringify([
      { user: { login: "github-actions[bot]" }, created_at: "2026-12-22T09:30:00Z", body: `${MARKER}\nStep 3 stopped.` },
      { user: { login: "github-actions[bot]" }, created_at: "2026-12-22T10:30:00Z", body: "<!-- jig:blocked plan=docs/plans/other.md branch=anvil/other base=main -->\nStep 1 stopped." },
    ]));
    const head = git(o.origin, ["rev-parse", BRANCH]);
    const r = runJob(o, "record");
    expect(r.failed).toBe(true);
    expect(outcomesOf(r)[GUARD]).toBe("failure");
    expect(ranAs(r, GUARD).stdout).toContain("::error::the blocked report now names docs/plans/other.md, not docs/plans/retry.md");
    expect([outcomesOf(r)[DOWNLOAD], outcomesOf(r)[RECORD], outcomesOf(r)[TAIL]]).toEqual(["skipped", "skipped", "skipped"]);
    expect(git(o.origin, ["rev-parse", BRANCH])).toBe(head);
    expect(writes(o)).toEqual([]);
  });

  it("records the answers but dispatches nothing when the issue carries jig-overruled by then", () => {
    const NOT_DISPATCHED = "issue comment 42 --body The factory's answers are recorded, but this issue now carries `jig-overruled`, so the run is not dispatched again. A person resumes it.";
    for (const label of ["jig-overruled", "JIG-Overruled"]) {
      const on = tail("dispatch", "2", { bodies: ["001-a.md", "002-b.md"], labels: ["needs-decision", label] });
      expect(on.res.status, on.res.stderr).toBe(0);
      expect(on.calls.map(c => c.replace(/ --body-file .*\//, " --body-file "))).toEqual(["issue comment 42 --body-file 001-a.md", "issue comment 42 --body-file 002-b.md", NOT_DISPATCHED]);
      expect(on.calls.some(c => c.startsWith("workflow run"))).toBe(false);
      expect(on.posted).toContain("body 001-a.md");
    }
    const off = tail("dispatch", "2", { labels: ["needs-decision"] });
    expect(off.res.status, off.res.stderr).toBe(0);
    expect(off.calls.slice(1)).toEqual([
      `workflow run anvil-graph.yml -f plan=${PLAN} -f base=main -f wave=2 -f workers=actions -f max_parallel=3`,
      "issue edit 42 --remove-label needs-decision",
      expect.stringMatching(/^issue comment 42 --body The factory's answers are recorded\. Wave 2 of `docs\/plans\/retry\.md` is dispatched again/),
    ]);
    const unread = tail("dispatch", "2", { env: { GH_LABELS_FAIL: "1" } });
    expect(unread.res.status).toBe(1);
    expect(unread.calls.some(c => c.startsWith("workflow run"))).toBe(false);
    expect(unread.calls.at(-1)).toMatch(/^issue comment 42 --body The factory's answers are recorded, but the labels of this issue could not be read, so the run is not dispatched again/);
  });
});

describe("the Claude Code install", () => {
  it("installs the pinned version outside the run branch's checkout and needs claude on an absolute PATH entry", () => {
    const dir = join(tmpRoot, `install${++n}`);
    const bin = join(dir, "bin");
    const temp = join(dir, "temp");
    mkdirSync(join(temp, "pin", "jig"), { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(temp, "pin", "jig", "versions.json"), JSON.stringify(VERSIONS));
    writeFileSync(join(bin, "npm"), `#!/usr/bin/env bash\nprintf '%s|%s\\n' "$PWD" "$*" >> "${dir}/npm"\n[[ -n "\${NO_CLAUDE:-}" ]] || { printf '#!/bin/sh\\n' > "${bin}/claude"; chmod +x "${bin}/claude"; }\n`, { mode: 0o755 });
    const install = (env: Record<string, string> = {}) =>
      spawnSync("bash", ["-e", "-c", step(answer, INSTALL).run ?? ""], { cwd: dir, encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, RUNNER_TEMP: temp, ...env } });
    const res = install();
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(join(dir, "npm"), "utf8").trim()).toBe(`${temp}|i -g @anthropic-ai/claude-code@${VERSIONS.claude}`);
    rmSync(join(bin, "claude"));
    const none = install({ NO_CLAUDE: "1" });
    expect(none.status).toBe(1);
    expect(none.stdout).toContain("::error::claude is not on an absolute PATH entry after the install");
  });
});
