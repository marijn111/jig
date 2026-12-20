import { describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main, resetAt, usageLimit } from "@/jig/bin/usage-limit.mjs";
import { JIG } from "./paths";
import { PLAN, type Row, dodRecord, fixture, git, killGroup, lines, orchestrate, orchestrateEnv, tmpRoot } from "./helpers/claudeStub";

/**
 * Contract for a usage limit met by a step's session: `jig/bin/usage-limit.mjs` reads the reset from the measured
 * limit message, and `jig/driver/anvil-orchestrate-ci.sh` either waits for it in the job and resumes the session, or
 * ends the step `limited` with a record. The clock and the sleep are set through ANVIL_LIMIT_NOW_EPOCH and
 * ANVIL_LIMIT_SLEEP_S, so nothing here sleeps until a reset.
 */

const BIN = join(JIG, "bin/usage-limit.mjs");
const NOW = "2026-12-03T22:00:00Z";
const NOW_S = Date.parse(NOW) / 1000;
const WEEKLY = "You've hit your weekly limit · resets 1am (UTC)";
const LIMIT_ENV = { ANVIL_LIMIT_NOW_EPOCH: String(NOW_S), ANVIL_LIMIT_SLEEP_S: "0", ANVIL_RETRY_DELAY_S: "0" };
const NOTE = "A usage limit interrupted your last turn; the orchestrator waited for its reset. Carry on with this request:";
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const cli = (...args: string[]) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: { ...process.env, NODE_ENV: "test" } });
const at = (iso: string) => new Date(iso);
const stepRow = (metrics: Row[]) => {
  const rows = metrics.filter(r => r.kind === "step");
  expect(rows).toHaveLength(1);
  return rows[0];
};

describe("usage-limit.mjs", () => {
  it("reads the measured weekly message: the reset is the next 1am UTC, and wait_s is exactly the reset minus now", () => {
    const res = cli("--text", WEEKLY, "--now", NOW, "--format=json");
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ limited: true, kind: "weekly", reset_at: "2026-12-04T01:00:00Z", wait_s: 10800 });
  });

  it.each([
    ["You've hit your session limit · resets 5:10pm (UTC)", "2026-12-03T16:00:00Z", "session", "2026-12-03T17:10:00Z", 4200],
    ["You've hit your weekly limit · resets 1am (UTC)", "2026-12-04T00:59:30Z", "weekly", "2026-12-04T01:00:00Z", 30],
    ["You've hit your weekly limit · resets 1am (UTC)", "2026-12-04T01:00:00Z", "weekly", "2026-12-05T01:00:00Z", 86400],
    ["You've hit your session limit · resets 12am (UTC)", "2026-12-03T23:30:00Z", "session", "2026-12-04T00:00:00Z", 1800],
    ["You've hit your session limit · resets 12pm (UTC)", "2026-12-03T11:00:00Z", "session", "2026-12-03T12:00:00Z", 3600],
    ["You’ve hit your Opus limit · resets 3am (UTC)", "2026-12-03T02:00:00Z", "unknown", "2026-12-03T03:00:00Z", 3600],
  ])("%s at %s resets at the next occurrence after now", (text, now, kind, reset, wait) => {
    expect(usageLimit({ text }, at(now))).toEqual({ limited: true, kind, reset_at: reset, wait_s: wait });
  });

  it.each([
    "You've hit your weekly limit · resets Dec 4, 1am (UTC)",
    "You've hit your weekly limit · resets Mon 1am (UTC)",
    "You've hit your weekly limit · resets 1am (PST)",
    "You've hit your weekly limit · resets 1am (Europe/Amsterdam)",
    "You've hit your weekly limit · resets 1am",
    "You've hit your weekly limit · resets 1am (UTC) on Monday",
    "You've hit your weekly limit · resets 13pm (UTC)",
    "You've hit your weekly limit · resets 0am (UTC)",
    "You've hit your weekly limit · resets 1:60am (UTC)",
    "You've hit your weekly limit · resets 01:00 (UTC)",
    "You've hit your weekly limit",
  ])("gives no reset for another shape: %s", text => {
    expect(usageLimit({ text }, at(NOW))).toEqual({ limited: true, kind: "weekly", reset_at: null, wait_s: null });
    expect(resetAt(text, at(NOW))).toBeNull();
  });

  it("knows a limit by its api_error alone, and nothing else as one", () => {
    expect(usageLimit({ apiError: "usage_limit_reached", text: "Usage limit reached" }, at(NOW))).toEqual({ limited: true, kind: "unknown", reset_at: null, wait_s: null });
    expect(usageLimit({ apiError: "overloaded_error", text: "API Error: 529 Overloaded" }, at(NOW))).toEqual({ limited: false, kind: null, reset_at: null, wait_s: null });
    expect(usageLimit({ text: "Implemented.\nANVIL_STEP_1_DONE" }, at(NOW)).limited).toBe(false);
  });

  it("reads a result file's api_error and message", () => {
    const dir = join(tmpRoot, "usage-limit-cli");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "result.json");
    writeFileSync(file, JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 429, api_error: "usage_limit_reached", terminal_reason: "api_error", session_id: "s", result: "You've hit your session limit · resets 5:10pm (UTC)" }));
    const res = cli("--result", file, "--now", "2026-12-03T17:00:00Z");
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ limited: true, kind: "session", reset_at: "2026-12-03T17:10:00Z", wait_s: 600 });
    writeFileSync(file, "not json");
    expect(cli("--result", file).status).toBe(2);
    writeFileSync(file, "[]");
    expect(cli("--result", file).status).toBe(2);
  });

  it.each([
    [["--text", WEEKLY, "--now", "tomorrow"], "--now must be an ISO time"],
    [["--text", WEEKLY, "--now", "2026-12-03T22:00:00"], "--now must be an ISO time"],
    [["--text", WEEKLY, "--result", "x.json"], "give exactly one of"],
    [["--now", NOW], "give exactly one of"],
    [["--text", WEEKLY, "--format=verdict"], "--format must be json"],
    [["--text"], "--text needs a value"],
  ])("refuses %j", (args, message) => {
    const errs: string[] = [];
    expect(main(args, { out: () => undefined, err: (s: string) => errs.push(s) })).toBe(1);
    expect(errs.join("\n")).toMatch(new RegExp(`^usage-limit: ${message.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")}`));
  });
});

describe("anvilPrompts.sh limit_resume_prompt", () => {
  it("says the session stopped at a usage limit that is not a blocker, and carries the step's contract", () => {
    const dir = join(tmpRoot, "limit-prompt");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "x.md"), PLAN);
    const text = execFileSync("bash", ["-c", 'set -euo pipefail; source "$1"; limit_resume_prompt 1', "_", join(JIG, "driver/lib/anvilPrompts.sh")], {
      encoding: "utf8",
      env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", PLAN_REL: "docs/plans/x.md", PLAN_ABS: join(dir, "x.md") },
    });
    expect(text).toMatch(/^Resume Step 1 of the phased plan in docs\/plans\/x\.md\. Your previous session stopped at a usage limit;/);
    expect(text).toContain("NOT a decision to stop and NOT a blocker");
    expect(text).toContain("list .jig/fragments/x/s1/");
    expect(text).toContain("JIG_STEP=1 and JIG_PLAN=docs/plans/x.md");
    expect(text).toContain("- [ ] spec: `test -f file-1.txt` @ `file-1.txt` — step 1 wrote its file · step 1");
    expect(text.trimEnd().split("\n").at(-1)).toBe("If you hit a genuine blocker with no safe default: print exactly this final line: ANVIL_STEP_1_BLOCKED: <one-line reason>");
  });

  it("limit_again_prompt puts the limit note before a resume's prompt once", () => {
    const again = (p: string) => execFileSync("bash", ["-c", 'set -euo pipefail; source "$1"; limit_again_prompt "$2"', "_", join(JIG, "driver/lib/anvilPrompts.sh"), p], {
      encoding: "utf8",
      env: { NODE_ENV: "test", PATH: process.env.PATH ?? "" },
    }).replace(/\n$/, "");
    const once = again("Resume Step 1.\n\nthe findings");
    expect(once).toBe(`${NOTE}\n\nResume Step 1.\n\nthe findings`);
    expect(again(once)).toBe(once);
  });
});

describe("anvil-orchestrate-ci.sh: a session that hits a usage limit", { timeout: 60000 }, () => {
  it("waits for a reset that fits the job, once, and resumes the session with --resume", () => {
    const fx = fixture();
    const { status, out, calls, metrics } = orchestrate(fx, ["--step", "1", "--no-push"], { ...LIMIT_ENV, STUB_LIMIT: "1", STUB_LIMIT_COST: "0.5" });
    expect(status, out).toBe(0);
    expect(out).toContain("⏸ weekly usage limit, resets 2026-12-04T01:00:00Z: waiting 10920s (wait 1/2)");
    expect(calls.map(c => c.resume)).toEqual(["", "sid-1"]);
    expect(calls[0].head).toBe("/anvil-headless Implement Step 1 of the phased plan in docs/plans/x.md.");
    expect(calls[1].head).toMatch(/^Resume Step 1 of the phased plan in docs\/plans\/x\.md\. Your previous session stopped at a usage limit;/);
    expect(dodRecord(fx, 1).termination.decision).toBe("done");
    const row = stepRow(metrics);
    expect(row).toMatchObject({ outcome: "done", limit_waits: 1, limit_wait_s: 10920, transient_retries: 0, failure_class: null, failure_reason: null });
    expect(row.sessions.map(s => s.kind)).toEqual(["initial", "limit-resume"]);
    expect(row.sessions[0]).toMatchObject({ api_error: "usage_limit_reached", api_error_status: 429, terminal_reason: "api_error", rc: 1, is_error: true });
    expect(row.sessions[1]).toMatchObject({ api_error: null, api_error_status: null, terminal_reason: null });
  });

  it.each([
    ["one second inside the deadline waits", 10800 + 120 + 1800 + 1, 0],
    ["a reset whose margin ends on the deadline stops", 10800 + 120 + 1800, 1],
  ])("%s", (_name, offset, expected) => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { ...LIMIT_ENV, STUB_LIMIT: "1", STUB_LIMIT_COST: "0.5", ANVIL_JOB_DEADLINE_EPOCH: String(NOW_S + offset) });
    expect(status, out).toBe(expected);
  });

  it("stops as limited, with a record, when the reset does not fit the job's deadline", () => {
    const fx = fixture();
    const { status, out, calls, metrics } = orchestrate(fx, ["--step", "1", "--no-push"], { ...LIMIT_ENV, STUB_LIMIT: "1", ANVIL_JOB_DEADLINE_EPOCH: String(NOW_S + 3600) });
    expect(status, out).toBe(1);
    expect(out).toContain("✖ weekly usage limit (resets 2026-12-04T01:00:00Z): not waiting, as its reset plus a 30-minute margin falls after the job's deadline");
    expect(out).toContain("ERROR: Step 1: stopped at a weekly usage limit that resets 2026-12-04T01:00:00Z");
    expect(out).not.toContain("ANVIL_STEP_1_BLOCKED");
    expect(calls).toHaveLength(1);
    const rec = dodRecord(fx, 1);
    expect(Object.keys(rec)).toEqual(["termination"]);
    expect(rec.termination).toEqual({ decision: "limited", reset_at: "2026-12-04T01:00:00Z", limit: "weekly", at: expect.stringMatching(ISO) });
    expect(stepRow(metrics)).toMatchObject({ outcome: "limited", failure_class: "limit", failure_reason: WEEKLY, limit_waits: 0, limit_wait_s: 0 });
  });

  it.each([
    ["over three hours away", "You've hit your weekly limit · resets 2am (UTC)", "weekly", "2026-12-04T02:00:00Z", "its reset is 14400s away, more than 10800s"],
    ["in another zone", "You've hit your weekly limit · resets 1am (PST)", "weekly", null, "its message names no reset time the loop reads"],
    ["dated", "You've hit your session limit · resets Dec 4, 1am (UTC)", "session", null, "its message names no reset time the loop reads"],
  ])("does not wait for a reset %s", (_name, text, limit, reset, why) => {
    const fx = fixture();
    const { status, out, calls, metrics } = orchestrate(fx, ["--step", "1", "--no-push"], { ...LIMIT_ENV, STUB_LIMIT: "1", STUB_LIMIT_TEXT: text });
    expect(status, out).toBe(1);
    expect(out).toContain(`not waiting, as ${why}`);
    expect(calls).toHaveLength(1);
    expect(dodRecord(fx, 1).termination).toMatchObject({ decision: "limited", reset_at: reset, limit });
    expect(stepRow(metrics)).toMatchObject({ outcome: "limited", failure_class: "limit", limit_waits: 0 });
  });

  it.each([
    ["never got an answer", { STUB_LIMIT_COST: "0" }],
    ["reported no session id", { STUB_LIMIT_COST: "0.5", STUB_LIMIT_SID: "" }],
  ])("re-runs the initial prompt in a fresh session when the limited session %s", (_name, env) => {
    const fx = fixture();
    const { status, out, calls, metrics } = orchestrate(fx, ["--step", "1", "--no-push"], { ...LIMIT_ENV, STUB_LIMIT: "1", ...env });
    expect(status, out).toBe(0);
    expect(out).toContain("the limited session never got an answer — running its prompt again");
    expect(calls).toHaveLength(2);
    expect(calls[1].prompt).toBe(calls[0].prompt);
    expect(calls.map(c => c.resume)).toEqual(["", ""]);
    expect(stepRow(metrics)).toMatchObject({ outcome: "done", limit_waits: 1, transient_retries: 0 });
  });

  it("resumes the same session again when the resumed session is limited too", () => {
    const fx = fixture();
    const { status, out, calls, metrics } = orchestrate(fx, ["--step", "1", "--no-push"], { ...LIMIT_ENV, STUB_LIMIT: "1,2", STUB_LIMIT_COST: "0.5" });
    expect(status, out).toBe(0);
    expect(calls.map(c => c.resume)).toEqual(["", "sid-1", "sid-1"]);
    expect(calls[2].prompt).toBe(`${NOTE}\n\n${calls[1].prompt}`);
    expect(out).toContain("↻ resuming session sid-1 again after the usage limit, with the same request");
    const row = stepRow(metrics);
    expect(row).toMatchObject({ outcome: "done", limit_waits: 2, limit_wait_s: 2 * 10920, transient_retries: 0 });
    expect(row.sessions.map(s => s.kind)).toEqual(["initial", "limit-resume", "limit-resume"]);
  });

  it("stops at a third limit in one step", () => {
    const fx = fixture();
    const { status, out, calls, metrics } = orchestrate(fx, ["--step", "1", "--no-push"], { ...LIMIT_ENV, STUB_LIMIT: "1,2,3", STUB_LIMIT_COST: "0.5" });
    expect(status, out).toBe(1);
    expect(out).toContain("not waiting, as the step already waited out 2 usage limits");
    expect(calls).toHaveLength(3);
    expect(dodRecord(fx, 1).termination).toMatchObject({ decision: "limited", reset_at: "2026-12-04T01:00:00Z", limit: "weekly" });
    expect(stepRow(metrics)).toMatchObject({ outcome: "limited", failure_class: "limit", limit_waits: 2, limit_wait_s: 2 * 10920 });
  });

  it("waits out a limit during the grade round and sends the grade round's prompt again, though the resumed session reports its earlier cost", () => {
    const fx = fixture();
    const { status, out, calls, metrics } = orchestrate(fx, ["--step", "1", "--no-push"], { ...LIMIT_ENV, STUB_MODE: "fix-in-grade", STUB_LIMIT: "2", STUB_LIMIT_COST: "0.25" });
    expect(status, out).toBe(0);
    expect(calls).toHaveLength(3);
    expect(calls[1].head).toMatch(/^Resume Step 1 of the phased plan in docs\/plans\/x\.md\. You printed ANVIL_STEP_1_DONE/);
    expect(calls[2].prompt).toBe(`${NOTE}\n\n${calls[1].prompt}`);
    expect(calls.map(c => c.resume)).toEqual(["", "sid-1", "sid-1"]);
    const row = stepRow(metrics);
    expect(row).toMatchObject({ outcome: "done", grade_rounds: 1, limit_waits: 1 });
    expect(row.sessions.map(s => s.kind)).toEqual(["initial", "grade", "limit-resume"]);
  });

  it("still knows the limit, with no reset, when the pinned jig/bin has no usage-limit.mjs", () => {
    const fx = fixture();
    git(fx.root, "rm", "-q", "jig/bin/usage-limit.mjs");
    git(fx.root, "commit", "-qm", "a base without usage-limit.mjs");
    git(fx.root, "push", "-q", "origin", "dev");
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--no-push"], { ...LIMIT_ENV, STUB_LIMIT: "1" });
    expect(status, out).toBe(1);
    expect(out).toContain("usage limit: the pinned jig/bin cannot read its reset");
    expect(calls).toHaveLength(1);
    expect(dodRecord(fx, 1).termination).toMatchObject({ decision: "limited", reset_at: null, limit: "unknown" });
  });

  it("classes a non-transient error that is no limit as hard, and a green step as no failure", () => {
    const hard = fixture();
    const failed = orchestrate(hard, ["--step", "1", "--no-push"], { ...LIMIT_ENV, STUB_LIMIT: "1", STUB_LIMIT_API: "", STUB_LIMIT_TEXT: "the model refused the request" });
    expect(failed.status, failed.out).toBe(1);
    expect(failed.out).toContain("hard (non-transient) failure");
    expect(stepRow(failed.metrics)).toMatchObject({ outcome: "failed", failure_class: "hard", failure_reason: "the model refused the request", limit_waits: 0, limit_wait_s: 0 });
    const green = orchestrate(fixture(), ["--step", "1", "--no-push"]);
    expect(green.status, green.out).toBe(0);
    expect(stepRow(green.metrics)).toMatchObject({ outcome: "done", failure_class: null, failure_reason: null, limit_waits: 0, limit_wait_s: 0 });
  });

  it("a signal during the wait kills the sleep, preserves the branch and exits 143", async () => {
    const fx = fixture();
    const nap = String(3000 + Math.floor(Math.random() * 900));
    const sleeping = () => spawnSync("ps", ["-eo", "args="], { encoding: "utf8" }).stdout.split("\n").some(l => l.trim() === `sleep ${nap}`);
    const child = spawn("bash", ["jig/driver/anvil-orchestrate-ci.sh", "--step", "1", "docs/plans/x.md"], {
      cwd: fx.root,
      detached: true,
      env: orchestrateEnv(fx, { ...LIMIT_ENV, STUB_LIMIT: "1", STUB_LIMIT_COST: "0.5", STUB_LIMIT_WORK: "1", ANVIL_LIMIT_SLEEP_S: nap }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { out += d; });
    const exited = new Promise<number | null>(res => child.on("exit", (code, sig) => res(code ?? (sig ? 128 : null))));
    try {
      for (let i = 0; i < 300 && !sleeping(); i++) await new Promise(r => setTimeout(r, 100));
      expect(sleeping(), out).toBe(true);
      process.kill(child.pid!, "SIGTERM");
      expect(await exited, out).toBe(143);
      for (let i = 0; i < 50 && sleeping(); i++) await new Promise(r => setTimeout(r, 100));
      expect(sleeping(), "the wait's sleep outlived the driver").toBe(false);
      expect(out).toContain("▲ received signal 15 — preserving work before termination");
      expect(git(fx.root, "--git-dir", fx.origin, "show", "refs/heads/anvil/x-s1:limit-1.txt")).toBe("before the limit");
      const row = stepRow(lines(join(fx.root, ".anvil-runs/x/metrics.jsonl")) as Row[]);
      expect(row).toMatchObject({ outcome: "interrupted", limit_waits: 1 });
    } finally {
      killGroup(child.pid!);
    }
  });
});
