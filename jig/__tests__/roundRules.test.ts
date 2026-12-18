import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { evaluate as record, reviewStatus, treeState } from "@/jig/bin/review-artifact.mjs";
import { checkReviews, reviewedFiles } from "@/jig/bin/step-gate.mjs";
import { JIG } from "./paths";

/**
 * Today's gate, driven through the round shape the review rules prescribe: three code-review tiers and a
 * design-review in round 1, then one default-model code-review on the fix. The verdict files come from the real
 * SubagentStop hook, and step-gate traces them to subagent transcripts under a temporary config dir. Every
 * timestamp sits in the past and file mtimes are pinned with utimesSync, so each check reads a known order.
 */

type Run = { id: string; end?: number; agent: string; model: string; verdict: string; blockers: string[]; should_fix: string[] };
const FIXTURE = JSON.parse(readFileSync(join(JIG, "__tests__/fixtures/round-rules/rounds.json"), "utf8")) as {
  round1: Run[];
  rerun: Run;
  quiet: Run;
  medium: Run;
  files: { before: string; after: string; later: string };
};

const PLAN = "docs/plans/x.md";
const STEP = 1;
const SESSION = "s-1";
const BASE = Date.parse("2026-01-05T09:00:00.000Z");
const at = (s: number) => new Date(BASE + s * 1000);
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-round-rules-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

let seq = 0;
function fixture() {
  const root = join(tmpRoot, `r${++seq}`);
  const cfg = join(tmpRoot, `cfg${seq}`);
  for (const [rel, body] of [[PLAN, "# Plan\n"], ["src.ts", FIXTURE.files.before]]) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  pin(root, 0);
  return { root, cfg };
}

const git = (root: string, ...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" });

function pin(root: string, s: number) {
  for (const f of reviewedFiles(root, PLAN)) if (!f.dir) utimesSync(join(root, f.rel), at(s), at(s));
}

function review(fx: { root: string; cfg: string }, run: Run, start: number, end: number) {
  git(fx.root, "add", "-A");
  const dir = join(fx.cfg, "projects/p", SESSION, "subagents");
  mkdirSync(dir, { recursive: true });
  const transcript = join(dir, `agent-${run.id}.jsonl`);
  const text = `Reviewed.\n\n\`\`\`json\n${JSON.stringify({ verdict: run.verdict, blockers: run.blockers, should_fix: run.should_fix, evidence: ["fixture"] })}\n\`\`\``;
  const entries = [
    { type: "user", sessionId: SESSION, agentId: run.id, timestamp: at(start).toISOString(), message: { role: "user", content: "Review the staged diff." } },
    { type: "assistant", sessionId: SESSION, agentId: run.id, timestamp: at(end).toISOString(), message: { model: run.model, content: [{ type: "text", text }] } },
  ];
  writeFileSync(transcript, `${entries.map(e => JSON.stringify(e)).join("\n")}\n`);
  writeFileSync(join(dir, `agent-${run.id}.meta.json`), JSON.stringify({ agentType: run.agent }));
  const env = { JIG_HEADLESS: "1", CLAUDE_PROJECT_DIR: fx.root, JIG_STEP: String(STEP), JIG_PLAN: PLAN } as unknown as NodeJS.ProcessEnv;
  const payload = { session_id: SESSION, cwd: fx.root, agent_id: run.id, agent_type: run.agent, agent_transcript_path: transcript, stop_hook_active: false };
  const { artifact } = record(payload, env, { now: () => new Date(at(end).getTime() + 500), err: () => {} });
  return artifact as { model: string | null; verdict: string; tree: string };
}

/** Round 1 starts at 10 s and ends by 80 s, then the fix to the refused blocker, staged, every reviewed file pinned at 120 s. */
function afterRoundOneAndFix(runs = FIXTURE.round1) {
  const fx = fixture();
  const round1 = runs.map(run => review(fx, run, 10, run.end ?? 60));
  writeFileSync(join(fx.root, "src.ts"), FIXTURE.files.after);
  git(fx.root, "add", "-A");
  pin(fx.root, 120);
  return { ...fx, round1 };
}

type Review = { agent: string; state: string; verdict: string; reviewers: number; blockers: number; file: string };
const check = checkReviews as unknown as (root: string, plan: string, step: number, configDir: string, opts: { sessions: string[] }) => { problems: string[]; reviews: Review[] };
const status = reviewStatus as (root: string, plan: string, step: number, currentTree: string | null) => { ok: boolean };
const gate = (fx: { root: string; cfg: string }) => check(fx.root, PLAN, STEP, fx.cfg, { sessions: [SESSION] });

describe("round rules on today's gate: a Large or 🔴 step", () => {
  it("records each tier's model in round 1, and the opus refusal holds the step until a later run answers it", () => {
    const fx = afterRoundOneAndFix();
    expect(fx.round1.map(a => [a.model, a.verdict])).toEqual([
      ["claude-opus-5-5", "CHANGES_REQUESTED"],
      ["claude-sonnet-5-5", "PASS"],
      ["claude-haiku-5-5", "PASS"],
      ["claude-opus-5-5", "PASS"],
    ]);
    const { problems } = gate(fx);
    expect(problems.join("\n")).toContain("the code-review run agent-r1opus ended on CHANGES_REQUESTED with 1 blocker(s)");
    expect(problems.join("\n")).toContain("no code-review review after it passed");
  });

  it("(i) one default-model code-review on the fixed tree answers the opus refusal: passes", () => {
    const fx = afterRoundOneAndFix();
    const rerun = review(fx, FIXTURE.rerun, 180, 240);
    expect(rerun).toMatchObject({ model: "claude-opus-5-5", verdict: "PASS" });
    expect(rerun.tree).not.toBe(fx.round1[0].tree);
    const { problems, reviews } = gate(fx);
    expect(problems).toEqual([]);
    expect(reviews).toEqual([
      expect.objectContaining({ agent: "code-review", state: "ok", verdict: "PASS", reviewers: 1, blockers: 0 }),
      expect.objectContaining({ agent: "design-review", state: "stale", verdict: "PASS" }),
    ]);
    expect(status(fx.root, PLAN, STEP, treeState(fx.root, PLAN).tree).ok).toBe(true);
  });

  it("(i) the default model answers another tier's refusal the same way: passes", () => {
    const sonnetRefuses = FIXTURE.round1.map(r => (r.id === "r1sonnet" ? { ...r, verdict: "CHANGES_REQUESTED", blockers: ["src.ts:2 — mean() divides by zero on an empty list"] } : r.id === "r1opus" ? { ...r, verdict: "PASS", blockers: [] } : r));
    const fx = afterRoundOneAndFix(sonnetRefuses);
    expect(gate(fx).problems.join("\n")).toContain("the code-review run agent-r1sonnet ended on CHANGES_REQUESTED with 1 blocker(s)");
    review(fx, FIXTURE.rerun, 180, 240);
    expect(gate(fx).problems).toEqual([]);
  });

  it("(ii) a quiet clean round, no blocker and two should-fix items, with no edit after it: passes", () => {
    const fx = afterRoundOneAndFix();
    review(fx, FIXTURE.quiet, 180, 240);
    const { problems, reviews } = gate(fx);
    expect(problems).toEqual([]);
    expect(reviews[0]).toMatchObject({ agent: "code-review", state: "ok", verdict: "CHANGES_REQUESTED", blockers: 0 });
  });

  it("(iii) an edit after the clean round fails as stale, whether it changes the tree or only touches a file", () => {
    const fx = afterRoundOneAndFix();
    review(fx, FIXTURE.quiet, 180, 240);
    writeFileSync(join(fx.root, "src.ts"), FIXTURE.files.later);
    expect(gate(fx).problems.join("\n")).toContain("no review of the current tree for Step 1: code-review, design-review reviewed an earlier tree");

    const touched = afterRoundOneAndFix();
    review(touched, FIXTURE.quiet, 180, 240);
    writeFileSync(join(touched.root, "src.ts"), FIXTURE.files.after);
    const { problems } = gate(touched);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("src.ts changed after the newest code-review verdict on this tree (agent-r2quiet");
  });
});

describe("round rules on today's gate: a Medium step", () => {
  it("one code-review round with no blocker and two should-fix items ends review: passes", () => {
    const fx = fixture();
    expect(review(fx, FIXTURE.medium, 10, 60).model).toBe("claude-opus-5-5");
    expect(gate(fx).problems).toEqual([]);
  });
});
