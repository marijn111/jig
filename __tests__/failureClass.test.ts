import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseEscalations } from "@/jig/bin/decide.mjs";
import { failureClass, logTail, main as classMain, readLog, shutdownSeen } from "@/jig/bin/failure-class.mjs";
import { integrate, limitedEntry, main as integrateMain } from "@/jig/bin/integrate.mjs";
import { JIG } from "./paths";

/**
 * Contract for a step that did not finish: `jig/bin/failure-class.mjs` classes it `limited`, `real`, `infra` (its
 * runner shut down) or `unknown`, and `integrate.mjs --retry` returns RETRY only when every unfinished step of the
 * wave is `infra` and nothing else escalated or asked.
 */

const BIN = join(JIG, "bin/failure-class.mjs");
const FIXTURES = join(JIG, "__tests__/fixtures/failure");
const SHUTDOWN_LOG = join(FIXTURES, "runner-shutdown.log");
const shutdownText = readFileSync(SHUTDOWN_LOG, "utf8");
const SHUTDOWN = "##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.";
const CANCELED = "##[error]The operation was canceled.";

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-failure-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const death = { conclusion: "worker: failure", record: null, fragment: false, artifact: false, log: shutdownText };
const cli = (...args: string[]) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", timeout: 10_000 });

describe("failure-class.mjs: the classes", () => {
  it("classes the measured runner shutdown as infra, and the fixture carries both measured lines last", () => {
    expect(logTail(shutdownText).slice(-2)).toEqual([SHUTDOWN, CANCELED]);
    expect(shutdownSeen(shutdownText)).toBe(true);
    expect(failureClass(death)).toBe("infra");
    const res = cli("--conclusion", "worker: failure", "--log", SHUTDOWN_LOG, "--format=verdict");
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("infra\n");
  });

  it("needs every sign for infra", () => {
    expect(failureClass({ ...death, record: { termination: { decision: "unreadable" } } })).toBe("unknown");
    expect(failureClass({ ...death, record: {} })).toBe("unknown");
    expect(failureClass({ ...death, artifact: true })).toBe("unknown");
    expect(failureClass({ ...death, fragment: true })).toBe("real");
    expect(failureClass({ ...death, log: null })).toBe("unknown");
    for (const conclusion of ["worker: failure, push: failure", "worker: cancelled", "failure", "success", "", null]) {
      expect(failureClass({ ...death, conclusion }), String(conclusion)).toBe("unknown");
    }
    expect(failureClass({ ...death, conclusion: " worker: failure\n" })).toBe("infra");
  });

  it("checks limited before the runner-death signs, then blocked and a fragment", () => {
    const limited = { termination: { decision: "limited", reset_at: "2026-12-04T01:00:00Z", limit: "weekly", at: "2026-12-03T22:00:00Z" } };
    expect(failureClass({ ...death, record: limited })).toBe("limited");
    expect(failureClass({ ...death, record: limited, fragment: true })).toBe("limited");
    expect(failureClass({ conclusion: "worker: failure", record: { termination: { decision: "blocked" } } })).toBe("real");
    expect(failureClass({ conclusion: "success", record: { termination: { decision: "blocked" } }, log: shutdownText })).toBe("real");
    expect(failureClass({ conclusion: "worker: failure", fragment: true })).toBe("real");
    expect(failureClass({ conclusion: "success", record: { termination: { decision: "done" } } })).toBe("unknown");
    expect(failureClass()).toBe("unknown");
  });

  it("classes a timeout, a cancel and a worker that printed the line mid-log as unknown", () => {
    for (const name of ["timeout.log", "cancel.log", "runner-shutdown-mid-log.log"]) {
      const res = cli("--conclusion", "worker: failure", "--log", join(FIXTURES, name));
      expect(res.stdout, name).toBe("unknown\n");
    }
    expect(readFileSync(join(FIXTURES, "runner-shutdown-mid-log.log"), "utf8")).toContain(SHUTDOWN);
  });

  it("reads the line only at the start of one of the last 40 lines, after the timestamp and ANSI escapes", () => {
    const filler = (n: number) => Array.from({ length: n }, (_, i) => `2026-12-03T22:00:00.0000000Z line ${i}`);
    expect(shutdownSeen([`2026-12-03T23:12:03.1044108Z ${SHUTDOWN}`, ...filler(39)].join("\n"))).toBe(true);
    expect(shutdownSeen([`2026-12-03T23:12:03.1044108Z ${SHUTDOWN}`, ...filler(40)].join("\n"))).toBe(false);
    expect(shutdownSeen([`2026-12-03T23:12:03.1044108Z ${SHUTDOWN}`, ...filler(39), "", "", ""].join("\n"))).toBe(true);
    expect(shutdownSeen(`2026-12-03T23:12:03.1044108Z \x1b[31m${SHUTDOWN}\x1b[0m\r\n2026-12-03T23:12:03.2Z ${CANCELED}\r\n`)).toBe(true);
    expect(shutdownSeen(`﻿##[error]The runner has received a shutdown signal.\n`)).toBe(true);
    expect(shutdownSeen(`2026-12-03T23:12:03Z echo ${SHUTDOWN}\n`)).toBe(false);
    expect(shutdownSeen(`2026-12-03T23:12:03Z   ${SHUTDOWN}\n`)).toBe(false);
    expect(shutdownSeen("##[error]The runner has received a shutdown signal\n")).toBe(false);
    expect(shutdownSeen("##[warning]The runner has received a shutdown signal.\n")).toBe(false);
    expect(shutdownSeen(null)).toBe(false);
  });

  it("treats a log it cannot read as no log", () => {
    const dir = join(tmpRoot, "unreadable");
    mkdirSync(dir, { recursive: true });
    symlinkSync(SHUTDOWN_LOG, join(dir, "linked.log"));
    expect(readLog(dir)).toBeNull();
    expect(readLog(join(dir, "missing.log"))).toBeNull();
    expect(readLog(join(dir, "linked.log"))).toBeNull();
    for (const log of [dir, join(dir, "missing.log"), join(dir, "linked.log")]) {
      expect(cli("--conclusion", "worker: failure", "--log", log).stdout, log).toBe("unknown\n");
    }
    const big = join(dir, "big.log");
    writeFileSync(big, `${"x".repeat(1024)}\n`.repeat(600) + shutdownText);
    expect(shutdownSeen(readLog(big))).toBe(true);
  });

  it("reads --record, --fragment and --artifact, and prints json", () => {
    const dir = join(tmpRoot, "cli");
    mkdirSync(dir, { recursive: true });
    const record = (name: string, body: string) => {
      writeFileSync(join(dir, name), body);
      return join(dir, name);
    };
    expect(cli("--conclusion", "worker: failure", "--record", record("limited.json", JSON.stringify({ termination: { decision: "limited" } })), "--log", SHUTDOWN_LOG).stdout).toBe("limited\n");
    expect(cli("--conclusion", "worker: failure", "--record", record("bad.json", "{"), "--log", SHUTDOWN_LOG).stdout).toBe("unknown\n");
    expect(cli("--conclusion", "worker: failure", "--record", join(dir, "absent.json"), "--log", SHUTDOWN_LOG).stdout).toBe("unknown\n");
    expect(cli("--conclusion", "worker: failure", "--fragment", "--log", SHUTDOWN_LOG).stdout).toBe("real\n");
    expect(cli("--conclusion", "worker: failure", "--artifact", "--log", SHUTDOWN_LOG).stdout).toBe("unknown\n");
    const json = cli("--conclusion", "worker: failure", "--log", SHUTDOWN_LOG, "--format=json");
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({ class: "infra", conclusion: "worker: failure", record: false, fragment: false, artifact: false, log: true, shutdown: true });
  });

  it("refuses an unknown argument, a missing value and an unknown format", () => {
    const err: string[] = [];
    const run = (...args: string[]) => classMain(args, { out: () => {}, err: (s: string) => err.push(s) });
    expect(run("--nope")).toBe(1);
    expect(run("--log")).toBe(1);
    expect(run("--log", "--fragment")).toBe(1);
    expect(run("--format=text")).toBe(1);
    expect(err).toHaveLength(4);
    for (const line of err) expect(line).toMatch(/^failure-class: /);
  });
});

const PLAN = "docs/plans/look.md";
const fixturePlan = (escalations: string[] = [], dod = "") => `# Implementation Plan: Two steps

**Slug**: look | **Issue**: #7

## Goal

Two independent steps.
${dod ? `\n## Definition of Done\n\n${dod}\n` : ""}
## Phased steps

### Step 1 — One
- **Files**: \`src/one.txt\` (🟢)
- **Depends on**: none

### Step 2 — Two
- **Files**: \`src/two.txt\` (🟢)
- **Depends on**: none

## Open risks / assumptions
- none
${escalations.length ? `\n## Escalations\n\n${escalations.join("\n")}\n` : ""}
## Residuals
- none

## Autonomous Decisions (taken during unattended implementation)
Seeded empty.
`;

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };

function sh(cwd: string, args: string[]) {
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

type Worker = { files?: Record<string, string>; record?: Record<string, unknown> | null; artifact?: boolean; log?: string | null };

let n = 0;
/** An integration branch `anvil/look`, a pushed worker branch per step with `files`, and its records and log. */
function wave(workers: Record<number, Worker>, dod = "") {
  const dir = join(tmpRoot, `repo${++n}`);
  const work = join(dir, "work");
  mkdirSync(dir, { recursive: true });
  sh(dir, ["init", "-q", "--bare", join(dir, "origin.git")]);
  sh(dir, ["init", "-q", work]);
  sh(work, ["checkout", "-q", "-b", "anvil/look"]);
  write(work, { [PLAN]: fixturePlan([], dod), "src/shared.txt": "base\n" });
  sh(work, ["add", "-A"]);
  sh(work, ["commit", "-q", "-m", "base"]);
  sh(work, ["remote", "add", "origin", join(dir, "origin.git")]);
  sh(work, ["push", "-q", "origin", "anvil/look"]);
  const records = join(dir, "records");
  const logs = join(dir, "logs");
  mkdirSync(records, { recursive: true });
  mkdirSync(logs, { recursive: true });
  for (const [step, w] of Object.entries(workers)) {
    if (w.files) {
      sh(work, ["checkout", "-q", "-b", `anvil/look-s${step}`, "anvil/look"]);
      write(work, w.files);
      sh(work, ["add", "-A"]);
      sh(work, ["commit", "-q", "-m", `step ${step}`]);
      sh(work, ["push", "-q", "origin", `anvil/look-s${step}`]);
      sh(work, ["checkout", "-q", "anvil/look"]);
      sh(work, ["branch", "-q", "-D", `anvil/look-s${step}`]);
    }
    if (w.record) write(records, { [`anvil-step-${step}/look/dod/step-${step}.json`]: JSON.stringify(w.record) });
    else if (w.artifact) write(records, { [`anvil-step-${step}/look/logs/run.log`]: "session log\n" });
    if (typeof w.log === "string") write(logs, { [`step-${step}.log`]: w.log });
  }
  return { work, records, logs };
}

type Report = { verdict: string; retry?: number[]; stamped: number[]; asked: string[]; escalations: string[]; notes: string[]; steps: { step: number; status: string; class?: string }[] };
const run = (fx: ReturnType<typeof wave>, results: Record<number, string>, extra: Record<string, unknown> = {}) =>
  integrate({ root: fx.work, plan: PLAN, steps: Object.keys(results).map(Number), results, records: fx.records, logs: fx.logs, wave: 1, grade: false, date: "2026-12-18", ...extra }) as unknown as Promise<Report>;
const kindOf = (entry: string) => parseEscalations(fixturePlan([entry]))[0].kind;
const DONE = { termination: { decision: "done" } };
const died: Worker = { log: shutdownText };
const finished: Worker = { files: { "src/two.txt": "two\n" }, record: DONE };

describe("integrate.mjs: a step that did not finish, classed", () => {
  it("with --retry, merges what finished and returns RETRY for a lone runner death, asking nothing", async () => {
    const fx = wave({ 1: died, 2: finished });
    const report = await run(fx, { 1: "worker: failure", 2: "success" }, { retry: true });
    expect(report.verdict).toBe("RETRY");
    expect(report.retry).toEqual([1]);
    expect(report.escalations).toEqual([]);
    expect(report.asked).toEqual([]);
    expect(report.steps).toEqual([{ step: 1, status: "failed", reason: "its jobs concluded `worker: failure`", class: "infra" }, { step: 2, status: "merged" }]);
    expect(report.stamped).toEqual([2]);
    const plan = readFileSync(join(fx.work, PLAN), "utf8");
    expect(plan).not.toContain("## Escalations");
    expect(plan).toMatch(/^### Step 2 — Two ✅ DONE \(2026-12-18\)$/m);
    expect(plan).toMatch(/^### Step 1 — One$/m);
    expect(sh(fx.work, ["log", "--format=%s", "-1"])).toBe("integrate(look): stamp Step 2");
    expect(report.notes.join("\n")).toContain("the runner of Step 1 shut down");
  });

  it("without --retry, escalates the runner death as today, kind infra, pointing at the job log", async () => {
    const fx = wave({ 1: died });
    const report = await run(fx, { 1: "worker: failure" });
    expect(report.verdict).toBe("ESCALATED");
    expect(report).not.toHaveProperty("retry");
    expect(report.steps[0].class).toBe("infra");
    expect(report.escalations).toHaveLength(1);
    expect(report.escalations[0]).toContain("A — read the log of Step 1's worker job (it left no record), then re-dispatch wave 1");
    expect(report.escalations[0]).not.toContain("artifact");
    expect(kindOf(report.escalations[0])).toBe("infra");
  });

  it("retries every step of a wave whose runners all shut down", async () => {
    const fx = wave({ 1: died, 2: died });
    const report = await run(fx, { 1: "worker: failure", 2: "worker: failure" }, { retry: true });
    expect(report.verdict).toBe("RETRY");
    expect(report.retry).toEqual([1, 2]);
    expect(report.stamped).toEqual([]);
  });

  it("escalates instead when another step of the wave is real, unknown or limited", async () => {
    const blocked = await run(wave({ 1: died, 2: { record: { termination: { decision: "blocked" } } } }), { 1: "worker: failure", 2: "worker: failure" }, { retry: true });
    expect(blocked.verdict).toBe("ESCALATED");
    expect(blocked.steps.map(s => s.class)).toEqual(["infra", "real"]);
    expect(blocked.escalations.map(kindOf)).toEqual(["infra", "question"]);
    expect(blocked.escalations[1]).toContain("A — read the worker's run log and its `anvil-step-2` artifact");

    const unknown = await run(wave({ 1: died, 2: { log: null } }), { 1: "worker: failure", 2: "worker: failure" }, { retry: true });
    expect(unknown.verdict).toBe("ESCALATED");
    expect(unknown.steps.map(s => s.class)).toEqual(["infra", "unknown"]);
    expect(unknown.escalations).toHaveLength(2);

    const limited = await run(wave({ 1: died, 2: { record: { termination: { decision: "limited", reset_at: "2026-12-19T01:00:00Z", limit: "weekly", at: "2026-12-18T22:00:00Z" } }, log: shutdownText } }), { 1: "worker: failure", 2: "worker: failure" }, { retry: true });
    expect(limited.verdict).toBe("ESCALATED");
    expect(limited.steps.map(s => s.class)).toEqual(["infra", "limited"]);
  });

  it("escalates instead when the wave raised another escalation or a merged step asked a question", async () => {
    const fx = wave({ 1: died, 2: { files: { "src/shared.txt": "two\n" }, record: DONE } });
    write(fx.work, { "src/shared.txt": "moved\n" });
    sh(fx.work, ["commit", "-q", "-am", "moved on"]);
    const conflicted = await run(fx, { 1: "worker: failure", 2: "success" }, { retry: true });
    expect(conflicted.verdict).toBe("ESCALATED");
    expect(conflicted.steps.map(s => s.status)).toEqual(["failed", "conflict"]);
    expect(conflicted.escalations.map(kindOf)).toEqual(["infra", "conflict"]);

    const question = "- **(Step 2)** Which cache? · options: A — old; B — new · default: A · consequence: c · status: open";
    const asking = await run(wave({ 1: died, 2: { files: { "src/two.txt": "two\n", ".jig/fragments/look/s2/escalations.md": `${question}\n` }, record: DONE } }), { 1: "worker: failure", 2: "success" }, { retry: true });
    expect(asking.verdict).toBe("ESCALATED");
    expect(asking.asked).toHaveLength(1);
    expect(asking.escalations.map(kindOf)).toEqual(["infra"]);
  });

  it("classes a worker that left a question as real and asks it, never retrying", async () => {
    const question = "- **(Step 1)** Which cache? · options: A — old; B — new · default: A · consequence: c · status: open";
    const report = await run(wave({ 1: { files: { ".jig/fragments/look/s1/escalations.md": `${question}\n` }, log: shutdownText } }), { 1: "worker: failure" }, { retry: true });
    expect(report.verdict).toBe("ESCALATED");
    expect(report.steps[0].class).toBe("real");
    expect(report.escalations).toHaveLength(1);
    expect(report.escalations[0]).toContain("Which cache? (The worker stopped: its jobs concluded 'worker: failure'.)");

    const unaskable = await run(wave({ 1: { files: { ".jig/fragments/look/s1/escalations.md": "not an entry\n" }, log: shutdownText } }), { 1: "worker: failure" }, { retry: true });
    expect(unaskable.verdict).toBe("ESCALATED");
    expect(unaskable.steps[0].class).toBe("real");
    expect(unaskable.escalations[0]).toContain("the question its worker left could not be asked");
    expect(kindOf(unaskable.escalations[0])).toBe("question");
  });

  it("does not take a fragment the plan already answered for a question, so a runner death on a retried worker still retries", async () => {
    const answered = "- **(Step 1)** Which cache? · options: A — old; B — new · default: A · consequence: c · status: decided B by m (2026-12-18)";
    const fx = wave({ 1: { files: { ".jig/fragments/look/s1/escalations.md": `${answered.replace(/ · status: .*$/, " · status: open")}\n` }, log: shutdownText } });
    write(fx.work, { [PLAN]: fixturePlan([answered]) });
    sh(fx.work, ["commit", "-q", "-am", "decide"]);
    const report = await run(fx, { 1: "worker: failure" }, { retry: true });
    expect(report.steps[0].class).toBe("infra");
    expect(report.verdict).toBe("RETRY");
  });

  it("never retries a step with an artifact, a record or an unreadable log", async () => {
    const artifact = await run(wave({ 1: { artifact: true, log: shutdownText } }), { 1: "worker: failure" }, { retry: true });
    expect(artifact.verdict).toBe("ESCALATED");
    expect(artifact.steps[0].class).toBe("unknown");
    expect(artifact.escalations[0]).toContain("A — read the worker's run log and its `anvil-step-1` artifact, then re-dispatch wave 1");

    const unreadable = await run(wave({ 1: { record: null, log: shutdownText } }), { 1: "worker: failure" }, { retry: true, logs: null });
    expect(unreadable.steps[0].class).toBe("unknown");
    expect(unreadable.verdict).toBe("ESCALATED");

    const fx = wave({ 1: { log: null } });
    symlinkSync(SHUTDOWN_LOG, join(fx.logs, "step-1.log"));
    const linked = await run(fx, { 1: "worker: failure" }, { retry: true });
    expect(linked.steps[0].class).toBe("unknown");
    expect(linked.verdict).toBe("ESCALATED");

    const timeout = await run(wave({ 1: { log: readFileSync(join(FIXTURES, "timeout.log"), "utf8") } }), { 1: "worker: failure" }, { retry: true });
    expect(timeout.steps[0].class).toBe("unknown");
    expect(timeout.verdict).toBe("ESCALATED");
  });

  it("puts a limited step's reset time in its question, kind infra, and never retries it", async () => {
    const record = { termination: { decision: "limited", reset_at: "2026-12-19T01:00:00Z", limit: "weekly", at: "2026-12-18T22:00:00Z" } };
    const report = await run(wave({ 1: { record } }), { 1: "worker: failure" }, { retry: true });
    expect(report.verdict).toBe("ESCALATED");
    expect(report.steps[0]).toMatchObject({ class: "limited", reason: "its jobs concluded `worker: failure`, and its record says `limited`" });
    expect(report.escalations).toEqual(["- **(Step 1)** Step 1 did not finish in wave 1: its jobs concluded `worker: failure`, and its record says `limited`; its worker hit its weekly usage limit, which resets at 2026-12-19T01:00:00Z. · options: A — re-dispatch wave 1 after 2026-12-19T01:00:00Z; B — run Step 1 by hand on anvil/look · default: A · consequence: no step that depends on Step 1 runs until it is done · kind: infra · status: open"]);
    const words = { why: "its jobs concluded `worker: failure, push: failure`", waveName: "wave 1", redispatch: "re-dispatch wave 1", branch: "anvil/look" };
    for (const reset_at of ["tomorrow · see: x", `2026-12-19T01:00:00.${"1".repeat(5000)}Z`, "2026-99-99T99:99:99Z", "2026-12-19T01:00Z", 7]) {
      const unread = limitedEntry(1, { termination: { decision: "limited", reset_at, limit: "monthly" } }, words);
      expect(unread, String(reset_at).slice(0, 40)).toContain("concluded `worker: failure, push: failure`; its worker hit its usage limit, and the reset time could not be read. · options: A — re-dispatch wave 1 once the limit has reset;");
      expect(unread.length).toBeLessThan(500);
      expect(parseEscalations(fixturePlan([unread]))[0]).toMatchObject({ kind: "infra", see: null, open: true });
    }
    expect(limitedEntry(1, { termination: { reset_at: "2026-12-19T01:00:00.123Z" } }, words)).toContain("which resets at 2026-12-19T01:00:00.123Z.");

    const unaskable = await run(wave({ 1: { record, files: { ".jig/fragments/look/s1/escalations.md": "not an entry\n" } } }), { 1: "worker: failure" }, { retry: true });
    expect(unaskable.steps[0].class).toBe("limited");
    expect(unaskable.escalations).toHaveLength(1);
    expect(unaskable.escalations[0]).toContain("which resets at 2026-12-19T01:00:00Z; the question its worker left could not be asked: escalations.md line 1");
  });
});

describe("integrate.mjs: what --retry never retries", () => {
  it("grades nothing on a retried wave, and escalates the grade without --retry", async () => {
    const red = "- [ ] regression: `node -e process.exit(1)` — always red · step 2";
    const retried = await run(wave({ 1: died, 2: finished }, red), { 1: "worker: failure", 2: "success" }, { retry: true, grade: true });
    expect(retried.verdict).toBe("RETRY");
    expect((retried as Report & { dod: unknown }).dod).toBeNull();
    const graded = await run(wave({ 1: died, 2: finished }, red), { 1: "worker: failure", 2: "success" }, { grade: true });
    expect(graded.verdict).toBe("ESCALATED");
    expect(graded.escalations.map(kindOf)).toEqual(["infra", "dod-red"]);
  });

  it("escalates when a merged step's fragment cannot be folded, or a finished step's branch is missing", async () => {
    const unfolded = await run(wave({ 1: died, 2: { files: { "src/two.txt": "two\n", ".jig/fragments/look/s2/escalations.md": "not an entry\n" }, record: DONE } }), { 1: "worker: failure", 2: "success" }, { retry: true });
    expect(unfolded.verdict).toBe("ESCALATED");
    expect(unfolded.steps.map(s => s.status)).toEqual(["failed", "unfolded"]);

    const missing = await run(wave({ 1: died, 2: { record: DONE } }), { 1: "worker: failure", 2: "success" }, { retry: true });
    expect(missing.verdict).toBe("ESCALATED");
    expect(missing.escalations[1]).toContain("Step 2 succeeded, but anvil/look-s2 is not on origin");
  });

  it("needs --records, and counts a records path it cannot read for a step as an artifact", async () => {
    const fx = wave({ 1: died });
    await expect(run(fx, { 1: "worker: failure" }, { retry: true, records: null })).rejects.toThrow("--retry needs --records");
    expect((await run(fx, { 1: "worker: failure" }, { records: null })).steps[0].class).toBe("infra");

    const none = wave({ 1: died });
    rmSync(none.records, { recursive: true });
    expect((await run(none, { 1: "worker: failure" }, { retry: true })).verdict).toBe("RETRY");

    const file = wave({ 1: died });
    rmSync(file.records, { recursive: true });
    writeFileSync(file.records, "not a directory\n");
    const notDir = await run(file, { 1: "worker: failure" }, { retry: true });
    expect(notDir.steps[0].class).toBe("unknown");
    expect(notDir.verdict).toBe("ESCALATED");
  });

  it("never classes a record that parses to no object as no record", async () => {
    for (const body of ["null", "false", "0", "[]"]) {
      const fx = wave({ 1: died });
      write(fx.work, { ".anvil-runs/look/dod/step-1.json": body });
      const report = await run(fx, { 1: "worker: failure" }, { records: null });
      expect(report.steps[0], body).toMatchObject({ class: "unknown", reason: "its jobs concluded `worker: failure`, and its record says `unreadable`" });
    }
  });

  it("never retries a step whose branch could not be fetched from a remote that did not say it has none", async () => {
    const fx = wave({ 1: died });
    sh(fx.work, ["remote", "set-url", "origin", join(tmpRoot, "no-such-remote.git")]);
    const report = await run(fx, { 1: "worker: failure" }, { retry: true });
    expect(report.steps[0].class).toBe("unknown");
    expect(report.verdict).toBe("ESCALATED");
    const local = wave({ 1: died });
    sh(local.work, ["remote", "set-url", "origin", join(tmpRoot, "no-such-remote.git")]);
    expect((await run(local, { 1: "worker: failure" }, { retry: true, fetch: false })).verdict).toBe("RETRY");
  });
});

describe("integrate.mjs: --retry and --logs on the command line", () => {
  const cliRun = (fx: ReturnType<typeof wave>, results: Record<number, string>, ...flags: string[]) => {
    const file = join(fx.records, "..", "results.json");
    writeFileSync(file, JSON.stringify(results));
    const out: string[] = [];
    const err: string[] = [];
    const args = ["--plan", PLAN, "--steps", Object.keys(results).join(","), "--results", file, "--records", fx.records, "--wave", "1", "--no-grade", "--root", fx.work, ...flags];
    return integrateMain(args, { out: (s: string) => out.push(s), err: (s: string) => err.push(s), today: () => "2026-12-18" }).then((code: number) => ({ code, out: out.join("\n"), err: err.join("\n") }));
  };

  it("exits 3 and prints RETRY with --retry and --logs, and escalates without --retry", async () => {
    const fx = wave({ 1: died, 2: finished });
    const verdict = await cliRun(fx, { 1: "worker: failure", 2: "success" }, "--retry", "--logs", fx.logs, "--format=verdict");
    expect(verdict).toMatchObject({ code: 3, out: "RETRY" });
    expect(verdict.err).toContain("retry: Step 1");
    const lone = wave({ 1: died });
    const json = await cliRun(lone, { 1: "worker: failure" }, "--logs", lone.logs, "--retry");
    expect(json.code).toBe(3);
    expect(JSON.parse(json.out)).toMatchObject({ verdict: "RETRY", retry: [1], escalations: [] });
    const again = wave({ 1: died });
    const plain = await cliRun(again, { 1: "worker: failure" }, "--logs", again.logs, "--format=verdict");
    expect(plain).toMatchObject({ code: 1, out: "ESCALATED" });
  });

  it("needs a value for --logs and --records for --retry, and takes no value for --retry", async () => {
    const fx = wave({ 1: died });
    const file = join(fx.records, "..", "results.json");
    writeFileSync(file, JSON.stringify({ 1: "worker: failure" }));
    const err: string[] = [];
    expect(await integrateMain(["--plan", PLAN, "--steps", "1", "--results", file, "--retry", "--root", fx.work, "--no-grade"], { out: () => {}, err: (s: string) => err.push(s) })).toBe(2);
    expect(err).toEqual(["integrate: --retry needs --records, or a step's record and artifact would read as absent"]);
    expect((await cliRun(fx, { 1: "worker: failure" }, "--logs")).err).toBe("integrate: --logs needs a value");
    expect((await cliRun(fx, { 1: "worker: failure" }, "--logs", "--retry")).err).toBe("integrate: --logs needs a value");
    expect((await cliRun(fx, { 1: "worker: failure" }, "--retry=yes")).code).toBe(2);
  });
});
