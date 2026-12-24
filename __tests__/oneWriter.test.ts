import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JIG } from "./paths";

/**
 * Contract for one writer at a time on the run branch: a graph run holds `jig-graph-<plan>` from its first job to its
 * last, the only jobs outside it that push the run branch (the relay's and the factory's `record`) wait on the same
 * group, and every member of it keeps its waiters (`queue: max`). Publish copes with a branch that moved anyway, and a
 * wave that ran no step defers to a run of the next wave already waiting. The scans read the raw `ci/*.yml` templates;
 * publish's push and its next-wave dispatch run under bash against a bare origin, with `gh` stubbed.
 */

type Concurrency = string | { group?: string; "cancel-in-progress"?: boolean; queue?: string };
type Step = { name?: string; run?: string; env?: Record<string, string> };
type Job = { concurrency?: Concurrency; steps?: Step[] };
type Workflow = { "run-name"?: string; concurrency?: Concurrency; jobs: Record<string, Job> };

const yaml = createRequire(import.meta.url)("js-yaml") as { load(text: string): unknown };
const TEMPLATES = readdirSync(join(JIG, "ci")).filter(name => /\.ya?ml$/.test(name)).sort();
const wfs = Object.fromEntries(TEMPLATES.map(name => [name, yaml.load(readFileSync(join(JIG, "ci", name), "utf8")) as Workflow]));
const GRAPH = ["anvil-graph.yml", "anvil-step.yml"];
const PUSHES = /\bgit\b[^\n]*\bpush\b|gh api[^\n]*git\/refs/;

const groupOf = (c: Concurrency | undefined) => (typeof c === "string" ? c : c?.group);
const jobs = () => TEMPLATES.flatMap(name => Object.entries(wfs[name].jobs ?? {}).map(([id, job]) => ({ name, id, job })));
const step = (name: string) => {
  const found = (wfs["anvil-graph.yml"].jobs.publish.steps ?? []).find(s => s.name === name);
  if (!found) throw new Error(`publish has no step named ${name}`);
  return found;
};

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-one-writer-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

describe("one writer at a time on the run branch", () => {
  it("every job outside the graph that pushes the run branch waits on the graph's lock", () => {
    const pushers = jobs().filter(({ name, job }) => !GRAPH.includes(name) && (job.steps ?? []).some(s => PUSHES.test(s.run ?? "")));
    expect(pushers.map(({ name, id }) => `${name}#${id}`)).toEqual(["decision-relay.yml#record", "factory-decide.yml#record"]);
    for (const { name, id, job } of pushers) {
      const c = job.concurrency;
      expect(typeof c, `${name}#${id}`).toBe("object");
      expect(groupOf(c), `${name}#${id}`).toMatch(/^jig-graph-\$\{\{ needs\./);
      expect(c, `${name}#${id}`).toMatchObject({ "cancel-in-progress": false, queue: "max" });
    }
  });

  it("every jig-graph group keeps its waiters, and the graph's own jobs name none", () => {
    const members = [
      ...TEMPLATES.map(name => ({ at: name, c: wfs[name].concurrency })),
      ...jobs().map(({ name, id, job }) => ({ at: `${name}#${id}`, c: job.concurrency })),
    ].filter(({ c }) => groupOf(c)?.startsWith("jig-graph-"));
    expect(members.map(({ at }) => at)).toEqual(["anvil-graph.yml", "decision-relay.yml#record", "factory-decide.yml#record"]);
    for (const { at, c } of members) {
      expect(typeof c, at).toBe("object");
      expect(c, at).toMatchObject({ "cancel-in-progress": false, queue: "max" });
    }
    for (const { name, id, job } of jobs().filter(({ name }) => GRAPH.includes(name))) {
      expect(groupOf(job.concurrency) ?? "", `${name}#${id}`).not.toMatch(/^jig-graph-/);
    }
    expect(wfs["anvil-graph.yml"].concurrency).toEqual({ group: "jig-graph-${{ inputs.plan }}", "cancel-in-progress": false, queue: "max" });
    expect(wfs["anvil-graph.yml"]["run-name"]).toBe("anvil-graph ${{ inputs.plan }} wave ${{ inputs.wave }}");
  });
});

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };
function git(cwd: string, args: string[]) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

const BRANCH = "anvil/fix";
const PUSH = "Push the integration branch";
const MOVED = `::error::${BRANCH} moved during this wave (`;
const CARRIES = `::error::${BRANCH} already carries this wave's work and later commits (`;
const RECORDED = `::notice::${BRANCH} already carries this wave's work, followed only by recorded answers (`;

/** A bare origin whose `main` (and, unless `fresh`, `anvil/fix`) is the wave's start, and a work clone that fetched both. */
function publishRepo({ fresh = false } = {}) {
  const dir = mkdtempSync(join(tmpRoot, "p"));
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  git(dir, ["init", "-q", "--bare", origin]);
  git(dir, ["init", "-q", "-b", "main", work]);
  writeFileSync(join(work, "a.txt"), "a\n");
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "start"]);
  git(work, ["remote", "add", "origin", origin]);
  const start = git(work, ["rev-parse", "HEAD"]);
  git(work, ["push", "-q", "origin", "main"]);
  if (!fresh) git(work, ["push", "-q", "origin", `main:refs/heads/${BRANCH}`]);
  git(work, ["fetch", "-q", "origin"]);
  /** A commit with `subject` on `parent`, changing nothing. */
  const commit = (parent: string, subject: string) => git(work, ["commit-tree", `${parent}^{tree}`, "-p", parent, "-m", subject]);
  /** Moves origin's `anvil/fix` to `sha` and leaves the work clone's `origin/anvil/fix` at the wave's start, stale. */
  const moveOrigin = (sha: string) => {
    git(work, ["push", "-q", "origin", `${sha}:refs/objects/${sha}`]);
    git(origin, ["update-ref", `refs/heads/${BRANCH}`, sha]);
    git(work, ["update-ref", `refs/remotes/origin/${BRANCH}`, start]);
  };
  const refuse = () => {
    mkdirSync(join(origin, "hooks"), { recursive: true });
    writeFileSync(join(origin, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  };
  const originTip = () => spawnSync("git", ["rev-parse", "-q", "--verify", `refs/heads/${BRANCH}`], { cwd: origin, encoding: "utf8" }).stdout.trim();
  /** Runs publish's push step with the local `anvil/fix` at `ours`. */
  const push = (ours: string, headSha: string) => {
    git(work, ["update-ref", `refs/heads/${BRANCH}`, ours]);
    const res = spawnSync("bash", ["-c", step(PUSH).run ?? ""], { cwd: work, encoding: "utf8", env: { ...GIT_ENV, BRANCH, START: start, HEAD_SHA: headSha, WAVE: "2" } });
    const lines = res.stdout.split("\n");
    return { status: res.status, out: res.stdout, lines, moved: lines.filter(l => l.startsWith(MOVED)) };
  };
  return { start, commit, moveOrigin, refuse, originTip, push, work };
}

describe("publish's push when the branch moved", () => {
  it("keeps its one push line and reads where the wave began and what integrate made", () => {
    const push = step(PUSH);
    expect(push.env).toEqual({ BRANCH: "${{ needs.plan.outputs.branch }}", START: "${{ needs.plan.outputs.start_ref }}", HEAD_SHA: "${{ needs.integrate.outputs.head }}", WAVE: "${{ inputs.wave }}" });
    const pushes = (push.run ?? "").split("\n").filter(line => /\bgit\b[^\n]*\bpush\b/.test(line));
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toContain('git -c core.hooksPath=/dev/null push origin "refs/heads/$BRANCH:refs/heads/$BRANCH"');
  });

  it("pushes as before when the branch did not move", () => {
    const r = publishRepo();
    const head = r.commit(r.start, "integrate(fix): wave 2");
    const res = r.push(head, head);
    expect(res.status, res.out).toBe(0);
    expect(r.originTip()).toBe(head);
    expect(res.out).not.toContain("::");
  });

  it("publish treats recorded answers on top of its commits as pushed", () => {
    const r = publishRepo();
    const head = r.commit(r.start, "integrate(fix): wave 2");
    const tip = r.commit(head, "decide(fix): Step 2 B (overrules agent:pm)");
    r.moveOrigin(tip);
    const res = r.push(head, head);
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain(`${RECORDED}${tip})`);
    expect(r.originTip()).toBe(tip);

    const escalated = r.commit(head, "integrate(fix): escalate Step 2");
    const twice = r.commit(r.commit(escalated, "decide(fix): Step 2 A"), "decide(fix): Step 3 B");
    r.moveOrigin(twice);
    const both = r.push(escalated, head);
    expect(both.status, both.out).toBe(0);
    expect(both.out).toContain(`${RECORDED}${twice})`);
    expect(r.originTip()).toBe(twice);

    for (const subject of ["report(fix): escalate Step 3", "report(fix): re-decide(fix) Step 3"]) {
      const reported = r.commit(r.commit(head, subject), "decide(fix): Step 3 A");
      r.moveOrigin(reported);
      const after = r.push(head, head);
      expect(after.status, after.out).toBe(1);
      expect(after.out).toContain(`${CARRIES}${reported}), so this re-run pushes nothing; if a blocked report followed, answer it to go on`);
      expect(after.out).not.toContain(RECORDED);
      expect(after.moved).toEqual([]);
      expect(r.originTip()).toBe(reported);
    }
  });

  it("publish never takes an unpushed escalation as pushed", () => {
    const r = publishRepo();
    const head = r.commit(r.start, "integrate(fix): wave 2");
    const ours = r.commit(head, "integrate(fix): escalate Step 2");
    for (const other of [r.commit(head, "integrate(fix): escalate Step 3"), r.commit(head, "decide(fix): Step 2 A")]) {
      r.moveOrigin(other);
      const res = r.push(ours, head);
      expect(res.status, res.out).toBe(1);
      expect(res.out).toContain(`${CARRIES}${other})`);
      expect(res.out).not.toContain(RECORDED);
      expect(res.moved).toEqual([]);
      expect(r.originTip()).toBe(other);
    }
    r.moveOrigin(head);
    r.refuse();
    const refused = r.push(ours, head);
    expect(refused.status, refused.out).toBe(1);
    expect(refused.out).not.toContain(RECORDED);
    expect(refused.out).not.toContain(CARRIES);
    expect(r.originTip()).toBe(head);
  });

  it("publish names a branch that moved during the wave", () => {
    const r = publishRepo();
    const head = r.commit(r.start, "integrate(fix): wave 2");
    const tip = r.commit(r.start, "a person's own push");
    r.moveOrigin(tip);
    const res = r.push(head, head);
    expect(res.status, res.out).toBe(1);
    expect(res.moved).toEqual([`${MOVED}${r.start} to ${tip}): something outside the graph's lock, or an earlier attempt of this run, pushed to it, so nothing is pushed now. The steps' work stays on their branches. If a blocked report followed, answer it; otherwise dispatch wave 2 again once the branch is settled`]);
    expect(res.out).not.toContain(CARRIES);
    expect(r.originTip()).toBe(tip);

    const empty = r.push(r.start, r.start);
    expect(empty.status, empty.out).toBe(1);
    expect(empty.moved).toHaveLength(1);
    expect(empty.moved[0]).toContain(`(${r.start} to ${tip})`);
    expect(empty.out).not.toContain(CARRIES);
    expect(empty.out).not.toContain(RECORDED);
  });

  it("a refusal while the branch is still at the wave's start, or on a first wave, names no move", () => {
    const r = publishRepo();
    const head = r.commit(r.start, "integrate(fix): wave 2");
    r.refuse();
    const res = r.push(head, head);
    expect(res.status, res.out).toBe(1);
    expect(res.moved).toEqual([]);
    expect(res.out).not.toContain(CARRIES);
    expect(r.originTip()).toBe(r.start);

    const first = publishRepo({ fresh: true });
    const made = first.commit(first.start, "integrate(fix): wave 1");
    git(first.work, ["update-ref", `refs/remotes/origin/${BRANCH}`, first.commit(first.start, "a branch origin no longer has")]);
    first.refuse();
    const lone = first.push(made, made);
    expect(lone.status, lone.out).toBe(1);
    expect(lone.moved).toEqual([]);
    expect(lone.out).not.toContain(CARRIES);
    expect(lone.out).not.toContain(RECORDED);
    expect(lone.out).toContain(`::warning::the push of ${BRANCH} was refused, and origin's ${BRANCH} could not be fetched to see why`);
    expect(first.originTip()).toBe("");
  });
});

const NEXT = "Dispatch the next wave";
const PLAN = "docs/plans/fix.md";
const run = (id: number, status: string, title: string) => ({ id, status, display_title: title });

/** Runs "Dispatch the next wave" for wave 1 of `PLAN` as run 900, with `gh api` answering `runs` (or failing, when null) through the step's own `--jq`. */
function dispatchNext(count: string, runs: unknown) {
  const dir = mkdtempSync(join(tmpRoot, "d"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "gh.log");
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_LOG"
filter="" prev=""
for a in "$@"; do [[ "$prev" == --jq ]] && filter="$a"; prev="$a"; done
case "$1" in
  api) [[ -n "\${GH_RUNS:-}" ]] || exit 1; jq -r "$filter" <<< "$GH_RUNS" ;;
esac
`);
  chmodSync(join(bin, "gh"), 0o755);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    GH_LOG: log,
    GH_RUNS: runs === null ? "" : JSON.stringify(runs),
    GH_TOKEN: "t",
    GITHUB_RUN_ID: "900",
    GITHUB_REF_NAME: "main",
    PLAN,
    BASE: "main",
    WAVE: "1",
    WORKERS: "actions",
    MAX_PARALLEL: "2",
    PRIOR_RUNS: "700",
    COUNT: count,
    REPO: "o/r",
  };
  const res = spawnSync("bash", ["-c", step(NEXT).run ?? ""], { encoding: "utf8", env });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { status: res.status, out: res.stdout, calls, dispatched: calls.filter(c => c.startsWith("workflow run")) };
}

const DISPATCH = "workflow run anvil-graph.yml --ref main -f plan=docs/plans/fix.md -f base=main -f wave=2 -f workers=actions -f max_parallel=2 -f prior_runs=700,900";

describe("the overrule stop's re-run offer", () => {
  it("dispatches the stopped wave on a re-run only once jig-overruled is off the issue", () => {
    expect(step("Stop before a dispatch when a person overruled an agent's answer").run).toContain(
      "Re-running this run's publish job dispatches that wave too, once \\`jig-overruled\\` is off this issue: recording the overrule puts it back.",
    );
  });
});

describe("the next-wave dispatch of a wave that ran no step", () => {
  it("reads the wave's count and the repository, and keeps its gate", () => {
    const next = step(NEXT);
    expect(next.env).toMatchObject({ COUNT: "${{ needs.plan.outputs.count }}", REPO: "${{ github.repository }}" });
    expect(next.run).toContain('gh api "repos/$REPO/actions/workflows/anvil-graph.yml/runs?per_page=100"');
  });

  it("an empty wave defers to a waiting run of the next wave", () => {
    for (const status of ["queued", "pending", "waiting", "in_progress"]) {
      const r = dispatchNext("0", { workflow_runs: [run(899, "completed", `anvil-graph ${PLAN} wave 2`), run(901, status, `anvil-graph ${PLAN} wave 2`)] });
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain(`::notice::wave 1 ran no step and wave 2 of ${PLAN} is already waiting, so this run dispatches nothing; should that run be cancelled, dispatch wave 2 by hand`);
      expect(r.dispatched, status).toEqual([]);
    }
  });

  it("dispatches as before when no other run of the next wave waits, the runs cannot be listed, or the wave ran steps", () => {
    const lists: unknown[] = [
      { workflow_runs: [] },
      { workflow_runs: [run(899, "completed", `anvil-graph ${PLAN} wave 2`)] },
      { workflow_runs: [run(900, "in_progress", `anvil-graph ${PLAN} wave 2`)] },
      { workflow_runs: [run(901, "queued", "anvil-graph docs/plans/other.md wave 2"), run(902, "queued", "anvil-graph docs/plans/fix.md.bak wave 2")] },
      { workflow_runs: [run(901, "queued", `anvil-graph ${PLAN} wave 20`), run(902, "queued", `anvil-graph ${PLAN} wave 1`), run(903, "queued", "anvil-graph")] },
    ];
    for (const runs of lists) {
      const r = dispatchNext("0", runs);
      expect(r.status, JSON.stringify(runs)).toBe(0);
      expect(r.out, JSON.stringify(runs)).not.toContain("::notice::");
      expect(r.dispatched, JSON.stringify(runs)).toEqual([DISPATCH]);
    }
    for (const runs of [null, { message: "Not Found" }]) {
      const r = dispatchNext("0", runs);
      expect(r.status, JSON.stringify(runs)).toBe(0);
      expect(r.out).toContain("::warning::could not list the runs of anvil-graph.yml");
      expect(r.dispatched).toEqual([DISPATCH]);
    }
    const ran = dispatchNext("2", { workflow_runs: [run(901, "queued", `anvil-graph ${PLAN} wave 2`)] });
    expect(ran.status).toBe(0);
    expect(ran.calls).toEqual([DISPATCH]);
  });
});
