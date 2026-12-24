import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cardId, parseEscalations } from "@/jig/bin/decide.mjs";
import { JIG, loadWorkflow } from "./paths";

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-overrule-relay-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

type Step = { name?: string; id?: string; run?: string; env?: Record<string, string> };
type Workflow = { jobs: Record<string, { steps: Step[] }> };

const PLAN = "docs/plans/fix.md";
const BRANCH = "anvil/fix";
const LOG = "docs/decisions";
const RUN_URL = "https://github.com/o/r/actions/runs/9";
const RETRY_Q = "Which retry count?";
const AGENT = `- **(Step 2)** ${RETRY_Q} · options: A — use one retry; B — use two retries · default: A · consequence: the run waits · kind: question · status: decided B by agent:pm (2026-12-20)`;
const OPEN_2 = "- **(Step 2)** Keep the shim? · options: A — keep it; B — drop it · default: A · consequence: the run waits · status: open";
const OPEN_3 = "- **(Step 3)** Which log level? · options: A — keep info; B — use debug · default: A · consequence: the run waits · kind: question · status: open";

const fixturePlan = (escalations: string[]) => `# Implementation Plan: Fix the widget

**Slug**: fix | **Issue**: #42

## Goal

Fix the widget.

## Definition of Done

- [ ] value: \`cat src/two.txt\` ⇒ \`two\` — step two landed · step 2

## Phased steps

### Step 1 — One ✅ DONE (2026-12-19)
- **Files**: \`src/one.txt\` (🟢)
- **Depends on**: none

### Step 2 — Two
- **Files**: \`src/two.txt\` (🟢)
- **Depends on**: Step 1

### Step 3 — Three
- **Files**: \`src/three.txt\` (🟢)
- **Depends on**: Step 2

## Escalations

${escalations.join("\n")}

## Residuals
- none

## Autonomous Decisions (taken during unattended implementation)

### Decision (Step 2) — Agent (pm): use two retries
- **Chosen**: B
`;

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };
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

const entryOf = (escalations: string[], question: string) => parseEscalations(fixturePlan(escalations)).find((e: { step: number; question: string; sel: string }) => e.step === 2 && e.question === question);
const recordName = (escalations: string[], question = RETRY_Q) => `${cardId(PLAN, entryOf(escalations, question))}.json`;
const selOf = (escalations: string[], question = RETRY_Q) => entryOf(escalations, question)?.sel ?? "";

type Setup = { escalations: string[]; config?: Record<string, unknown>; records?: Record<string, string>; extra?: (seed: string) => void };

/** A bare origin whose `main` holds the config and jig/bin and whose `anvil/fix` holds the plan; a clone on main; stub gh and node. */
function relayRepo({ escalations, config = { factory: { log: LOG } }, records = {}, extra }: Setup) {
  const dir = mkdtempSync(join(tmpRoot, "r"));
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  mkdirSync(seed);
  git(dir, ["init", "-q", "--bare", origin]);
  git(seed, ["init", "-q", "-b", "main"]);
  write(seed, { "jig.config.json": `${JSON.stringify(config, null, 2)}\n` });
  cpSync(join(JIG, "bin"), join(seed, "jig/bin"), { recursive: true });
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-q", "-m", "base"]);
  git(seed, ["remote", "add", "origin", origin]);
  git(seed, ["push", "-q", "origin", "main"]);
  const sha = git(seed, ["rev-parse", "HEAD"]);
  git(seed, ["checkout", "-q", "-b", BRANCH]);
  write(seed, { [PLAN]: fixturePlan(escalations), "src/one.txt": "one\n", "src/two.txt": "two\n", ...Object.fromEntries(Object.entries(records).map(([name, body]) => [`${LOG}/${name}`, body])) });
  extra?.(seed);
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-q", "-m", "work"]);
  git(seed, ["push", "-q", "origin", BRANCH]);
  const work = join(dir, "work");
  git(dir, ["clone", "-q", "--branch", "main", origin, work]);
  const temp = join(dir, "temp");
  mkdirSync(temp);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_LOG"
filter="" prev=""
for a in "$@"; do [[ "$prev" == --jq ]] && filter="$a"; prev="$a"; done
respond() { if [[ -n "$filter" ]]; then jq -r "$filter" <<< "$1"; else printf '%s\\n' "$1"; fi; }
case "$1 $2" in
  "issue edit") [[ -z "\${GH_LABEL_FAIL:-}" || "$*" != *--add-label* ]] || exit 1 ;;
  "label create") [[ -z "\${GH_LABEL_FAIL:-}" ]] || exit 1 ;;
  "workflow run") [[ -z "\${GH_DISPATCH_FAIL:-}" ]] || exit 1 ;;
  "api repos/o/r/issues/42/comments") respond "\${GH_COMMENTS:-[]}" ;;
  "api repos/o/r/collaborators/"*) respond '{"permission": "write"}' ;;
esac
exit 0
`);
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$NODE_LOG"
exec ${JSON.stringify(process.execPath)} "$@"
`);
  chmodSync(join(bin, "gh"), 0o755);
  chmodSync(join(bin, "node"), 0o755);
  return { dir, origin, work, temp, bin, sha, ghLog: join(dir, "gh.log"), nodeLog: join(dir, "node.log") };
}

const wf = loadWorkflow<Workflow>("decision-relay.yml");
const script = (name: string, job = "record") => wf.jobs[job].steps.find(s => s.name === name)?.run ?? "";

function run(r: ReturnType<typeof relayRepo>, name: string, env: Record<string, string>, job = "record") {
  return spawnSync("bash", ["-e", "-c", script(name, job)], { cwd: r.work, encoding: "utf8", env: { ...GIT_ENV, PATH: `${r.bin}:${process.env.PATH}`, GH_LOG: r.ghLog, NODE_LOG: r.nodeLog, RUNNER_TEMP: r.temp, ...env } });
}

/** Runs the pin step, the record step and the last step, as the record job does after it found the blocked report. */
function relay(setup: Setup, said: string, more: Record<string, string> = {}) {
  const r = relayRepo(setup);
  const output = join(r.dir, "output");
  writeFileSync(output, "");
  const outputs = () => Object.fromEntries(readFileSync(output, "utf8").split("\n").filter(Boolean).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const pin = run(r, "Pin jig/bin", { GITHUB_SHA: r.sha, GITHUB_OUTPUT: output, ...more });
  if (pin.status !== 0) throw new Error(`pin: ${pin.stderr}`);
  const record = run(r, "Record the decision on the integration branch", { GH_TOKEN: "t", ISSUE: "42", BODY: said, ACTOR: "octocat", PLAN, BRANCH, LOG: outputs().log, GITHUB_OUTPUT: output, ...more });
  if (record.status !== 0) return { r, pin, record, outputs: outputs() };
  const d = outputs();
  const next = run(r, "Ask the next question, or dispatch the run again", {
    GH_TOKEN: "t", ISSUE: "42", PLAN, BRANCH, BASE: "main", WORKERS: "actions", MAX_PARALLEL: "3",
    STEP: d.step, WAVE: d.wave, REMAINING: d.remaining, OVERRULED: d.overruled, RUN_URL, ...more,
  });
  return { r, pin, record, next, outputs: d };
}

const ghCalls = (r: ReturnType<typeof relayRepo>) => (existsSync(r.ghLog) ? readFileSync(r.ghLog, "utf8").trim().split("\n") : []);
const decideCall = (r: ReturnType<typeof relayRepo>) => readFileSync(r.nodeLog, "utf8").split("\n").find(l => l.includes("/pin/jig/bin/decide.mjs")) ?? "";
const overruled = (r: ReturnType<typeof relayRepo>) => readFileSync(join(r.temp, "overruled.md"), "utf8");
const onBranch = (r: ReturnType<typeof relayRepo>, rel: string) => git(r.origin, ["show", `${BRANCH}:${rel}`]);
const RECORD = (escalations: string[]) => ({ [recordName(escalations)]: `${JSON.stringify({ id: recordName(escalations).slice(0, -5), status: "answered", letter: "B" }, null, 2)}\n` });

describe("decision-relay — an overrule", () => {
  it("labels the issue, comments, posts the next blocked report and never dispatches while a question remains", () => {
    const escalations = [AGENT, OPEN_3];
    const { r, next, outputs } = relay({ escalations, records: RECORD(escalations) }, "/decide 2 A");
    expect(next?.status, next?.stderr).toBe(0);
    expect(outputs).toMatchObject({ step: "2", overruled: "true", remaining: "1" });
    const calls = ghCalls(r);
    expect(calls).toEqual([
      "label create jig-overruled --color B60205 --description A person overruled an agent's answer: the run stops before its next wave",
      "issue edit 42 --add-label jig-overruled",
      `issue comment 42 --body-file ${r.temp}/overruled.md`,
      `issue comment 42 --body-file ${r.temp}/body.md`,
    ]);
    expect(calls.some(c => c.startsWith("workflow run"))).toBe(false);
    const body = readFileSync(join(r.temp, "body.md"), "utf8").split("\n");
    expect(body[0]).toMatch(/^<!-- jig:blocked plan=docs\/plans\/fix\.md /);
    expect(body.slice(1, 3)).toEqual(["Recorded A for Step 2.", ""]);
    expect(body.join("\n")).toContain("Which log level?");
    expect(overruled(r)).toContain("Answering the remaining open questions resumes the run and removes the label, so remove any stamp first.");
  });

  it("labels and comments with no question left, and still dispatches nothing", () => {
    const escalations = [AGENT];
    const { r, next, outputs } = relay({ escalations, records: RECORD(escalations) }, "/decide 2 A");
    expect(next?.status, next?.stderr).toBe(0);
    expect(outputs).toMatchObject({ overruled: "true", remaining: "0", wave: "2" });
    expect(ghCalls(r)).toEqual([
      expect.stringMatching(/^label create jig-overruled /),
      "issue edit 42 --add-label jig-overruled",
      `issue comment 42 --body-file ${r.temp}/overruled.md`,
    ]);
    const text = overruled(r);
    expect(text.split("\n").slice(0, 3)).toEqual(["Recorded A for Step 2.", "", "This overrules the pm agent's B on: `Which retry count?`"]);
    expect(text).toContain("This issue is labelled `jig-overruled`, so the run stops before its next wave, and this answer dispatches nothing.");
    expect(text).toContain("remove its `✅ DONE` stamp from `docs/plans/fix.md` on `anvil/fix` and dispatch its wave again");
    expect(text).toContain("If the run had no wave left, its pull request rests on the overruled answer");
    expect(text).not.toContain("Answering the remaining open questions");
    expect(text).toContain("```\ngh workflow run anvil-graph.yml -f plan=docs/plans/fix.md -f base=main -f wave=2 -f workers=actions -f max_parallel=3\n```");
    expect(text).toContain(`[relay run](${RUN_URL})`);
    expect(text).not.toContain("No decision record was found");
  });

  it("commits the rewritten decision record with the plan", () => {
    const escalations = [AGENT];
    const { r, next } = relay({ escalations, records: RECORD(escalations) }, "/decide 2 A");
    expect(next?.status, next?.stderr).toBe(0);
    const name = recordName(escalations);
    expect(git(r.origin, ["show", "--name-only", "--format=%s", BRANCH]).split("\n").filter(Boolean).sort()).toEqual([`${LOG}/${name}`, "decide(fix): Step 2, option A", PLAN].sort());
    const record = JSON.parse(onBranch(r, `${LOG}/${name}`));
    expect(record).toMatchObject({ status: "overruled", letter: "B", overruled: { letter: "A", by: "octocat" } });
    expect(record.overruled.at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const plan = onBranch(r, PLAN);
    expect(plan).toContain("- **Overrules**: the pm agent's B");
    expect(plan).toContain("· status: decided A by octocat (");
  });

  it("quotes a question holding backticks, a link and a mention in one code span", () => {
    const question = "Use `rm -rf` or [x](https://evil.example) for @team?";
    const tricky = AGENT.replace(RETRY_Q, question);
    const { r, next } = relay({ escalations: [tricky], records: { [recordName([tricky], question)]: "{}\n" } }, "/decide 2 A");
    expect(next?.status, next?.stderr).toBe(0);
    const line = overruled(r).split("\n").find(l => l.startsWith("This overrules")) ?? "";
    expect(line).toBe("This overrules the pm agent's B on: `Use rm -rf or [x](https://evil.example) for @team?`");
    expect(line.split("`").length).toBe(3);
  });

  it("says when no decision record was found to update, and commits only the plan", () => {
    const { r, next } = relay({ escalations: [AGENT] }, "/decide 2 A");
    expect(next?.status, next?.stderr).toBe(0);
    expect(overruled(r)).toContain("No decision record was found to update, so the decision log still shows the agent's answer standing.");
    expect(git(r.origin, ["show", "--name-only", "--format=", BRANCH])).toBe(PLAN);
  });

  it("warns on a failed label write, says the run will not stop by itself, and never dispatches", () => {
    const { r, next } = relay({ escalations: [AGENT] }, "/decide 2 A", { GH_LABEL_FAIL: "1" });
    expect(next?.status, next?.stderr).toBe(0);
    expect(next?.stdout).toContain("::warning::the jig-overruled label could not be added to issue #42, so the run will not stop by itself");
    expect(overruled(r)).toContain("The `jig-overruled` label could not be added, so the run will not stop by itself");
    expect(overruled(r)).not.toContain("This issue is labelled");
    expect(ghCalls(r).some(c => c.startsWith("workflow run"))).toBe(false);
  });
});

describe("decision-relay — an ordinary answer", () => {
  it("removes jig-overruled before it dispatches, so a person's answer resumes a stopped run", () => {
    const { r, next, outputs } = relay({ escalations: [OPEN_2] }, "/decide 2 B");
    expect(next?.status, next?.stderr).toBe(0);
    expect(outputs.overruled).toBe("false");
    const calls = ghCalls(r);
    expect(calls.slice(0, 2)).toEqual(["issue edit 42 --remove-label jig-overruled", "workflow run anvil-graph.yml -f plan=docs/plans/fix.md -f base=main -f wave=2 -f workers=actions -f max_parallel=3"]);
    expect(calls.some(c => c.includes("--add-label"))).toBe(false);
    expect(existsSync(join(r.temp, "overruled.md"))).toBe(false);
  });
});

describe("decision-relay — the decision log", () => {
  it("passes --log only when the default branch's config names a plain log inside the checkout", () => {
    const named = relay({ escalations: [OPEN_2] }, "/decide 2 A");
    expect(named.next?.status, named.next?.stderr).toBe(0);
    expect(named.outputs.log).toBe(LOG);
    expect(decideCall(named.r)).toMatch(/ --by octocat --log docs\/decisions$/);

    const none = relay({ escalations: [OPEN_2], config: { ci: {} } }, "/decide 2 A");
    expect(none.next?.status, none.next?.stderr).toBe(0);
    expect(none.outputs.log).toBe("");
    expect(decideCall(none.r)).toMatch(/ --by octocat$/);

    const climbing = relay({ escalations: [OPEN_2], config: { factory: { log: "docs/../../x" } } }, "/decide 2 A");
    expect(climbing.pin.stdout).toContain("::warning::the default branch's factory.log is not a plain relative path");
    expect(climbing.next?.status, climbing.next?.stderr).toBe(0);
    expect(decideCall(climbing.r)).toMatch(/ --by octocat$/);

    const outside = mkdtempSync(join(tmpRoot, "outside-"));
    const linked = relay({ escalations: [OPEN_2], extra: seed => symlinkSync(outside, join(seed, LOG)) }, "/decide 2 A");
    expect(linked.record.stdout).toContain("::warning::factory.log does not resolve to a plain directory inside the checkout of anvil/fix");
    expect(linked.next?.status, linked.next?.stderr).toBe(0);
    expect(decideCall(linked.r)).toMatch(/ --by octocat$/);

    const throughFile = relay({ escalations: [OPEN_2], config: { factory: { log: "src/one.txt/decisions" } } }, "/decide 2 A");
    expect(throughFile.record.stdout).toContain("::warning::factory.log does not resolve to a plain directory inside the checkout of anvil/fix");
    expect(throughFile.next?.status, throughFile.next?.stderr).toBe(0);
    expect(decideCall(throughFile.r)).toMatch(/ --by octocat$/);

    const gitDir = relay({ escalations: [OPEN_2], extra: seed => symlinkSync("../.git", join(seed, LOG)) }, "/decide 2 A");
    expect(gitDir.next?.status, gitDir.next?.stderr).toBe(0);
    expect(decideCall(gitDir.r)).toMatch(/ --by octocat$/);
  });

  it("passes no --log that resolves to a path git would read as pathspec magic, so the overrule still lands", () => {
    const escalations = [AGENT];
    const magic = ":(x)";
    const { r, record, next } = relay({
      escalations,
      extra: seed => {
        write(seed, { [`${magic}/${recordName(escalations)}`]: "{}\n" });
        symlinkSync(`../${magic}`, join(seed, LOG));
      },
    }, "/decide 2 A");
    expect(record.stdout).toContain("::warning::factory.log does not resolve to a plain directory inside the checkout of anvil/fix");
    expect(next?.status, next?.stderr).toBe(0);
    expect(decideCall(r)).toMatch(/ --by octocat$/);
    expect(onBranch(r, PLAN)).toContain("- **Overrules**: the pm agent's B");
    expect(ghCalls(r)).toContain("issue edit 42 --add-label jig-overruled");
  });

  it("still records an overrule when the log is a file, and says no log was read", () => {
    const { r, record, next } = relay({ escalations: [AGENT], extra: seed => write(seed, { [LOG]: "x\n" }) }, "/decide 2 A");
    expect(record.stdout).toContain("::warning::factory.log does not resolve to a plain directory inside the checkout of anvil/fix");
    expect(next?.status, next?.stderr).toBe(0);
    expect(decideCall(r)).toMatch(/ --by octocat$/);
    expect(overruled(r)).toContain("No decision log was read (none is configured, or the relay run's log says why it was skipped), so the decision log still shows the agent's answer standing.");
    expect(ghCalls(r)).toContain("issue edit 42 --add-label jig-overruled");
  });

  it("records an overrule without the log when its record cannot be read, naming the failure, and never dispatches", () => {
    const escalations = [AGENT];
    const name = recordName(escalations);
    const { r, record, next, outputs } = relay({ escalations, records: { [name]: "not json\n" } }, "/decide 2 A");
    expect(record.status, record.stderr).toBe(0);
    expect(record.stdout).toContain("::warning::decide.mjs failed with --log docs/decisions, so the answer is recorded without updating a decision record");
    expect(next?.status, next?.stderr).toBe(0);
    expect(outputs.overruled).toBe("true");
    const calls = readFileSync(r.nodeLog, "utf8").split("\n").filter(l => l.includes("/pin/jig/bin/decide.mjs"));
    expect(calls.map(c => c.endsWith("--log docs/decisions"))).toEqual([true, false]);
    expect(overruled(r)).toMatch(/^The decision record could not be updated \(`[^`]*cannot be read as JSON[^`]*`\), so the decision log still shows the agent's answer standing\.$/m);
    expect(ghCalls(r)).toContain("issue edit 42 --add-label jig-overruled");
    expect(ghCalls(r).some(c => c.startsWith("workflow run"))).toBe(false);
    expect(onBranch(r, PLAN).split("\n").filter(l => l.startsWith("- **Overrules**:"))).toEqual(["- **Overrules**: the pm agent's B"]);
    expect(onBranch(r, `${LOG}/${name}`)).toBe("not json");
  });

  it("flattens control characters in a failure that quotes the record, so the code span holds", () => {
    const escalations = [AGENT];
    const { r, record, next } = relay({ escalations, records: { [recordName(escalations)]: "x\r\r@someone [b](//e.io)\n" } }, "/decide 2 A");
    expect(record.status, record.stderr).toBe(0);
    expect(next?.status, next?.stderr).toBe(0);
    const line = overruled(r).split("\n").find(l => l.startsWith("The decision record could not be updated")) ?? "";
    expect(line).toMatch(/^The decision record could not be updated \(`[^`\r]*"x  @someon"[^`\r]*`\), so the decision log still shows the agent's answer standing\.$/);
    expect(overruled(r)).not.toContain("\r");
  });

  it("prints decide.mjs's error to the job log with no line a runner reads as a workflow command", () => {
    const escalations = [AGENT];
    for (const planted of ["x\r::error::hi", "##[error]short", "x\n::add-mask::y"]) {
      const { record } = relay({ escalations, records: { [recordName(escalations)]: planted } }, "/decide 2 A");
      expect(record.status, record.stderr).toBe(0);
      expect(record.stderr).toContain("cannot be read as JSON");
      const lines = record.stderr.split(/\r\n|\r|\n/);
      expect(lines.filter(l => l.trimStart().startsWith("::")), planted).toEqual([]);
      expect(record.stderr).not.toContain("##[");
    }
  });

  it("names decide.mjs's failure when it fails without a log, and records nothing", () => {
    const r = relayRepo({ escalations: [OPEN_2], config: {} });
    const output = join(r.dir, "output");
    writeFileSync(output, "");
    expect(run(r, "Pin jig/bin", { GITHUB_SHA: r.sha, GITHUB_OUTPUT: output }).status).toBe(0);
    writeFileSync(output, "");
    const record = run(r, "Record the decision on the integration branch", { GH_TOKEN: "t", ISSUE: "42", BODY: "/decide 2 A", ACTOR: "octocat", PLAN: "docs/plans/gone.md", BRANCH, LOG: "", GITHUB_OUTPUT: output });
    expect(record.status).toBe(1);
    const calls = ghCalls(r);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^issue comment 42 --body Not recorded: decide\.mjs failed \(exit 2\): `ENOENT: no such file or directory[^`]*gone\.md'`\.$/);
    expect(readFileSync(output, "utf8")).toBe("");
  });
});

const outputsOf = (file: string) => Object.fromEntries(readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const tipOf = (r: ReturnType<typeof relayRepo>) => git(r.origin, ["rev-parse", BRANCH]);
const apiFree = (r: ReturnType<typeof relayRepo>) => ghCalls(r).filter(c => !c.startsWith("api "));

/** Runs the pin step and "Mark an overrule at once" from the relay job, on a repo set up by `setup` or given. */
function mark(setup: Setup | ReturnType<typeof relayRepo>, said: string, more: Record<string, string> = {}) {
  const r = "origin" in setup ? setup : relayRepo(setup);
  const output = join(r.dir, "mark-output");
  writeFileSync(output, "");
  const pin = run(r, "Pin jig/bin", { GITHUB_SHA: r.sha, GITHUB_OUTPUT: output }, "relay");
  if (pin.status !== 0) throw new Error(`pin: ${pin.stderr}`);
  const before = tipOf(r);
  const res = run(r, "Mark an overrule at once", { GH_TOKEN: "t", ISSUE: "42", BODY: said, ACTOR: "octocat", PLAN, BRANCH, GITHUB_OUTPUT: output, ...more }, "relay");
  const outputs = outputsOf(output);
  return { r, res, before, outputs, answer: "answer" in outputs ? (JSON.parse(outputs.answer) as string) : undefined };
}

describe("decision-relay — the overrule mark", () => {
  it("labels an overrule at once and leaves the run branch as it was", () => {
    const { r, res, before, answer } = mark({ escalations: [AGENT] }, "/decide 2 A");
    expect(res.status, res.stderr).toBe(0);
    expect(ghCalls(r)).toEqual([
      "label create jig-overruled --color B60205 --description A person overruled an agent's answer: the run stops before its next wave",
      "issue edit 42 --add-label jig-overruled",
    ]);
    expect(tipOf(r)).toBe(before);
    expect(answer).toBe(`/decide 2 A card:${selOf([AGENT])}`);
  });

  it("hands on the card an overrule leaves out", () => {
    const sel = selOf([AGENT]);
    const handed = (said: string) => {
      const { res, answer } = mark({ escalations: [AGENT] }, said);
      expect(res.status, res.stderr).toBe(0);
      return answer;
    };
    expect(handed("/decide 2 A go left\nand keep $& as it is")).toBe(`/decide 2 A card:${sel} go left\nand keep $& as it is`);
    expect(handed("/decide 2 A cards are fine")).toBe(`/decide 2 A card:${sel} cards are fine`);
    for (const said of [`/decide 2 A card:${sel} go`, `/decide 2 A card ${sel} go`, `/decide 2 A\ncard:${sel}`]) expect(handed(said), said).toBe(said);
    const odd = mark({ escalations: [AGENT] }, "/decide 2 A\r\nkeep \u2028 this, \u0085 and \u2029 that");
    expect(odd.answer).toBe(`/decide 2 A card:${sel}\r\nkeep \u2028 this, \u0085 and \u2029 that`);
    expect(odd.outputs.answer).not.toMatch(/[\r\u0085\u2028\u2029]/);
  });

  it("adds no label for an ordinary answer or a refused one", () => {
    for (const [escalations, said] of [[[OPEN_2], "/decide 2 A"], [[AGENT], "/decide 2 Z"]] as const) {
      const { r, res, before, outputs } = mark({ escalations: [...escalations] }, said);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toMatch(/^::notice::/m);
      expect(ghCalls(r)).toEqual([]);
      expect(outputs.answer).toBeUndefined();
      expect(tipOf(r)).toBe(before);
    }
  });

  it("warns and still hands over to the record job when the peek fails", () => {
    const gone = mark({ escalations: [AGENT] }, "/decide 2 A", { BRANCH: "anvil/gone" });
    expect(gone.res.status, gone.res.stderr).toBe(0);
    expect(gone.res.stdout.split("\n").filter(l => l.startsWith("::warning::"))).toHaveLength(1);
    expect(ghCalls(gone.r)).toEqual([]);
    expect(gone.outputs.answer).toBeUndefined();

    const unlabelled = mark({ escalations: [AGENT] }, "/decide 2 A", { GH_LABEL_FAIL: "1" });
    expect(unlabelled.res.status, unlabelled.res.stderr).toBe(0);
    expect(unlabelled.res.stdout.split("\n").filter(l => l.startsWith("::warning::"))).toEqual([
      "::warning::the jig-overruled label could not be added to issue #42 now, so the record job adds it again when it records the overrule",
    ]);
    expect(unlabelled.answer).toBe(`/decide 2 A card:${selOf([AGENT])}`);
  });
});

describe("decision-relay — recording under the graph's lock", () => {
  it("refuses a blocked report for another plan than the lock's", () => {
    const r = relayRepo({ escalations: [AGENT] });
    const other = run(r, "Check the plan matches the lock", { GH_TOKEN: "t", ISSUE: "42", FOUND: "docs/plans/other.md", LOCKED: PLAN });
    expect(other.status).toBe(1);
    expect(ghCalls(r)).toEqual(["issue comment 42 --body Not recorded: the blocked report this answers now names `docs/plans/other.md`, not `docs/plans/fix.md`. Read the open question and answer again."]);
    rmSync(r.ghLog);
    const same = run(r, "Check the plan matches the lock", { GH_TOKEN: "t", ISSUE: "42", FOUND: PLAN, LOCKED: PLAN });
    expect(same.status, same.stderr).toBe(0);
    expect(ghCalls(r)).toEqual([]);
  });
});

describe("decision-relay — a newer question", () => {
  const MARKER = "<!-- jig:blocked plan=docs/plans/fix.md branch=anvil/fix base=main workers=actions max_parallel=3 -->";
  const BOT = "github-actions[bot]";
  const COMMENTS = JSON.stringify([
    { user: { login: BOT }, body: `${MARKER}\nfirst`, created_at: "2026-12-24T09:00:00Z" },
    { user: { login: BOT }, body: `${MARKER}\nnewer`, created_at: "2026-12-24T10:30:00Z" },
  ]);

  /** Runs the record job's pin, find, guard, record and ask steps on an answer written before the newest blocked report. */
  function record(r: ReturnType<typeof relayRepo>, said: string) {
    const output = join(r.dir, "record-output");
    writeFileSync(output, "");
    const pin = run(r, "Pin jig/bin", { GITHUB_SHA: r.sha, GITHUB_OUTPUT: output });
    if (pin.status !== 0) throw new Error(`pin: ${pin.stderr}`);
    const find = run(r, "Find the blocked report this answers", { GH_TOKEN: "t", REPO: "o/r", ISSUE: "42", ACTOR: "octocat", BODY: said, COMMENT_AT: "2026-12-24T10:00:00Z", GH_COMMENTS: COMMENTS, GITHUB_OUTPUT: output });
    if (find.status !== 0) return { find };
    const o = outputsOf(output);
    const guard = run(r, "Check the plan matches the lock", { GH_TOKEN: "t", ISSUE: "42", FOUND: o.plan, LOCKED: PLAN });
    expect(guard.status, guard.stderr).toBe(0);
    const decided = run(r, "Record the decision on the integration branch", { GH_TOKEN: "t", ISSUE: "42", BODY: said, ACTOR: "octocat", PLAN: o.plan, BRANCH: o.branch, LOG: o.log, GITHUB_OUTPUT: output });
    if (decided.status !== 0) return { find, decided };
    const d = outputsOf(output);
    const next = run(r, "Ask the next question, or dispatch the run again", {
      GH_TOKEN: "t", ISSUE: "42", PLAN: o.plan, BRANCH: o.branch, BASE: o.base, WORKERS: o.workers, MAX_PARALLEL: o.max_parallel,
      STEP: d.step, WAVE: d.wave, REMAINING: d.remaining, OVERRULED: d.overruled, RUN_URL,
    });
    return { find, decided, next, outputs: d };
  }

  const expectOverruleRecorded = (r: ReturnType<typeof relayRepo>, result: ReturnType<typeof record>) => {
    expect(result.next?.status, result.next?.stderr ?? result.decided?.stderr ?? result.find.stderr).toBe(0);
    expect(result.outputs).toMatchObject({ step: "2", overruled: "true", remaining: "1" });
    const plan = onBranch(r, PLAN);
    expect(plan).toContain("- **Overrules**: the pm agent's B");
    expect(plan).toContain(`${RETRY_Q} · options: A — use one retry; B — use two retries · default: A · consequence: the run waits · kind: question · status: decided A by octocat (`);
    expect(plan).toContain(OPEN_2);
    const calls = apiFree(r);
    expect(calls).toContain("issue edit 42 --add-label jig-overruled");
    expect(calls.some(c => c.startsWith("workflow run"))).toBe(false);
  };

  it("records an overrule that names its card", () => {
    const r = relayRepo({ escalations: [AGENT, OPEN_2] });
    expectOverruleRecorded(r, record(r, `/decide 2 A card:${selOf([AGENT, OPEN_2])}`));
  });

  it("records an overrule that named no card, through the first job's answer", () => {
    const r = relayRepo({ escalations: [AGENT] });
    const { res, answer } = mark(r, "/decide 2 A");
    expect(res.status, res.stderr).toBe(0);
    expect(answer).toBe(`/decide 2 A card:${selOf([AGENT])}`);
    const seed = join(r.dir, "seed");
    write(seed, { [PLAN]: fixturePlan([AGENT, OPEN_2]) });
    git(seed, ["commit", "-q", "-am", "report(fix): escalate Step 2"]);
    git(seed, ["push", "-q", "origin", BRANCH]);
    git(r.work, ["checkout", "-q", "-f", "main"]);
    rmSync(r.ghLog);
    expectOverruleRecorded(r, record(r, answer!));
  });

  it("refuses an answer that names no card, as today", () => {
    const r = relayRepo({ escalations: [AGENT, OPEN_2] });
    const before = tipOf(r);
    const { find } = record(r, "/decide 2 A");
    expect(find.status).toBe(1);
    expect(apiFree(r)).toEqual([
      "issue comment 42 --body Not recorded: that answer was written before the question now open (asked 2026-12-24T10:30:00Z). Read it and answer again. To overrule an agent's answer, put that answer's `card:<sel>` right after the letter.",
    ]);
    expect(tipOf(r)).toBe(before);
  });
});
