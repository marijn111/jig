import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { evaluate as record } from "@/jig/bin/review-artifact.mjs";
import { checkReviews, reviewedFiles, stepGate } from "@/jig/bin/step-gate.mjs";

/**
 * The step gate's answer to a refusal: a deleted reviewed path counts as a change, and the problem text says what a
 * refusal about an excluded path needs. A test cannot set ctime, so every transcript time sits after the fixture's
 * real ctimes, and file and directory mtimes are pinned with utimesSync.
 */

type Run = { id: string; verdict: string; blockers: string[] };
type Fx = { root: string; cfg: string };

const PLAN = "docs/plans/x.md";
const STEP = 1;
const SESSION = "s-1";
const BASE = Date.now() + 3_600_000;
const at = (s: number) => new Date(BASE + s * 1000);
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-step-gate-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const git = (root: string, ...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" });

let seq = 0;
function fixture(files: Record<string, string>): Fx {
  const root = join(tmpRoot, `r${++seq}`);
  const cfg = join(tmpRoot, `cfg${seq}`);
  for (const [rel, body] of Object.entries({ [PLAN]: "# Plan\n", "src.ts": "export const a = 1;\n", ...files })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  return { root, cfg };
}

function pin(fx: Fx, s: number, ...also: string[]) {
  for (const f of reviewedFiles(fx.root, PLAN)) utimesSync(join(fx.root, f.rel), at(s), at(s));
  for (const rel of also) utimesSync(join(fx.root, rel), at(s), at(s));
}

function review(fx: Fx, run: Run, start: number, end: number) {
  git(fx.root, "add", "-A");
  const dir = join(fx.cfg, "projects/p", SESSION, "subagents");
  mkdirSync(dir, { recursive: true });
  const transcript = join(dir, `agent-${run.id}.jsonl`);
  const text = `Reviewed.\n\n\`\`\`json\n${JSON.stringify({ verdict: run.verdict, blockers: run.blockers, should_fix: [], evidence: ["fixture"] })}\n\`\`\``;
  const entries = [
    { type: "user", sessionId: SESSION, agentId: run.id, timestamp: at(start).toISOString(), message: { role: "user", content: "Review the staged diff." } },
    { type: "assistant", sessionId: SESSION, agentId: run.id, timestamp: at(end).toISOString(), message: { model: "claude-opus-5-5", content: [{ type: "text", text }] } },
  ];
  writeFileSync(transcript, `${entries.map(e => JSON.stringify(e)).join("\n")}\n`);
  writeFileSync(join(dir, `agent-${run.id}.meta.json`), JSON.stringify({ agentType: "code-review" }));
  const env = { JIG_HEADLESS: "1", CLAUDE_PROJECT_DIR: fx.root, JIG_STEP: String(STEP), JIG_PLAN: PLAN } as unknown as NodeJS.ProcessEnv;
  const payload = { session_id: SESSION, cwd: fx.root, agent_id: run.id, agent_type: "code-review", agent_transcript_path: transcript, stop_hook_active: false };
  record(payload, env, { now: () => new Date(at(end).getTime() + 500), err: () => {} });
}

const check = checkReviews as unknown as (root: string, plan: string, step: number, configDir: string, opts: { sessions: string[]; since?: string | null }) => { problems: string[] };
const gate = (fx: Fx, since: string | null = null) => check(fx.root, PLAN, STEP, fx.cfg, { sessions: [SESSION], since }).problems;
const refuse = (id: string, blocker: string): Run => ({ id, verdict: "CHANGES_REQUESTED", blockers: [blocker] });
const pass = (id: string): Run => ({ id, verdict: "PASS", blockers: [] });
const listed = reviewedFiles as (root: string, plan: string, since?: string | null) => { rel: string; dir?: boolean }[];
const dirs = (fx: Fx, since: string | null = null) => listed(fx.root, PLAN, since).filter(f => f.dir).map(f => f.rel);

describe("the step gate counts a deleted reviewed path as a change", () => {
  it("counts the deletion of a nested directory's only reviewed file as a change", () => {
    const fx = fixture({ "lib/util/only.ts": "export const b = 2;\n" });
    pin(fx, 0);
    review(fx, refuse("r1", "lib/util/only.ts — remove it"), 10, 60);
    rmSync(join(fx.root, "lib/util/only.ts"));
    git(fx.root, "add", "-A");
    pin(fx, 0, "lib");
    utimesSync(join(fx.root, "lib/util"), at(120), at(120));
    review(fx, pass("r2"), 180, 240);
    expect(dirs(fx)).toEqual(expect.arrayContaining(["./", "lib/", "lib/util/"]));
    expect(gate(fx)).toEqual([]);
  });

  it("counts a nested reviewed file committed and then deleted since the step started as a change", () => {
    const fx = fixture({});
    const since = git(fx.root, "rev-parse", "HEAD").stdout.trim();
    mkdirSync(join(fx.root, "lib/util"), { recursive: true });
    writeFileSync(join(fx.root, "lib/util/extra.ts"), "export const c = 3;\n");
    git(fx.root, "add", "-A");
    git(fx.root, "commit", "-qm", "add lib/util/extra.ts");
    pin(fx, 0);
    review(fx, refuse("r1", "lib/util/extra.ts — remove it"), 10, 60);
    rmSync(join(fx.root, "lib/util/extra.ts"));
    git(fx.root, "add", "-A");
    git(fx.root, "commit", "-qm", "remove lib/util/extra.ts");
    pin(fx, 0, "lib");
    utimesSync(join(fx.root, "lib/util"), at(120), at(120));
    review(fx, pass("r2"), 180, 240);
    expect(dirs(fx)).toEqual(["./"]);
    expect(gate(fx).join("\n")).toContain("ended on CHANGES_REQUESTED with 1 blocker(s); first: lib/util/extra.ts — remove it, and nothing it reviews changed after it");
    expect(dirs(fx, since)).toEqual(expect.arrayContaining(["./", "lib/", "lib/util/"]));
    expect(gate(fx, since)).toEqual([]);
  });

  it("still counts a staged file removed after the refusal as a change", () => {
    const fx = fixture({});
    writeFileSync(join(fx.root, "stray.ts"), "export const d = 4;\n");
    pin(fx, 0);
    review(fx, refuse("r1", "stray.ts — remove it"), 10, 60);
    rmSync(join(fx.root, "stray.ts"));
    pin(fx, 0);
    utimesSync(fx.root, at(120), at(120));
    review(fx, pass("r2"), 180, 240);
    expect(gate(fx)).toEqual([]);
  });

  it("counts a staged rename's old directory as a change", () => {
    const fx = fixture({ "lib/util/only.ts": "export const b = 2;\n" });
    pin(fx, 0);
    review(fx, refuse("r1", "lib/util/only.ts — move it"), 10, 60);
    git(fx.root, "mv", "lib/util/only.ts", "moved.ts");
    mkdirSync(join(fx.root, "lib/util"), { recursive: true });
    pin(fx, 0, "lib");
    utimesSync(join(fx.root, "lib/util"), at(120), at(120));
    review(fx, pass("r2"), 180, 240);
    expect(dirs(fx)).toContain("lib/util/");
    expect(gate(fx)).toEqual([]);
  });

  it("reads deletions on the first-parent line only", () => {
    const fx = fixture({});
    const since = git(fx.root, "rev-parse", "HEAD").stdout.trim();
    const main = git(fx.root, "branch", "--show-current").stdout.trim();
    git(fx.root, "checkout", "-qb", "side");
    mkdirSync(join(fx.root, "lib/util"), { recursive: true });
    writeFileSync(join(fx.root, "lib/util/tmp.ts"), "export const e = 5;\n");
    git(fx.root, "add", "-A");
    git(fx.root, "commit", "-qm", "add tmp");
    rmSync(join(fx.root, "lib/util/tmp.ts"));
    writeFileSync(join(fx.root, "src.ts"), "export const a = 2;\n");
    git(fx.root, "add", "-A");
    git(fx.root, "commit", "-qm", "remove tmp");
    git(fx.root, "checkout", "-q", main);
    expect(git(fx.root, "merge", "-q", "--no-ff", "-m", "merge side", "side").status).toBe(0);
    expect(dirs(fx, since)).toEqual(["./"]);
  });

  it("gives checkReviews the step's start from stepGate", async () => {
    const plan = "# Plan\n\n## Definition of Done\n\n## Phased steps\n\n### Step 1 — x\n";
    const fx = fixture({ [PLAN]: plan });
    const since = git(fx.root, "rev-parse", "HEAD").stdout.trim();
    mkdirSync(join(fx.root, "lib/util"), { recursive: true });
    writeFileSync(join(fx.root, "lib/util/extra.ts"), "export const c = 3;\n");
    git(fx.root, "add", "-A");
    git(fx.root, "commit", "-qm", "add lib/util/extra.ts");
    pin(fx, 0);
    review(fx, refuse("r1", "lib/util/extra.ts — remove it"), 10, 60);
    rmSync(join(fx.root, "lib/util/extra.ts"));
    git(fx.root, "add", "-A");
    git(fx.root, "commit", "-qm", "remove lib/util/extra.ts");
    pin(fx, 0, "lib");
    utimesSync(join(fx.root, "lib/util"), at(120), at(120));
    review(fx, pass("r2"), 180, 240);
    const run = (s: string) => stepGate({ root: fx.root, plan: PLAN, step: STEP, configDir: fx.cfg, sessions: [SESSION], since: s });
    const started = await run(since);
    expect(started.problems).toEqual([]);
    expect(started.record.since).toBe(since);
    const named = await run("HEAD");
    expect(named.problems.join("\n")).toContain("nothing it reviews changed after it");
    expect(named.record.since).toBeNull();
  });

  it("fails closed when the step's start is not a commit", () => {
    const fx = fixture({});
    expect(() => listed(fx.root, PLAN, "--output=x")).toThrow("is not a commit id");
    expect(() => listed(fx.root, PLAN, "0".repeat(40))).toThrow("git log failed");
  });
});

describe("the step gate's problem text", () => {
  it("says a refusal about the plan or a fragment needs a reviewed file to change", () => {
    const fx = fixture({});
    pin(fx, 0);
    review(fx, refuse("r1", "docs/plans/x.md — the residual names the wrong step"), 10, 60);
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nfixed\n");
    mkdirSync(join(fx.root, ".jig/fragments/x/s1"), { recursive: true });
    writeFileSync(join(fx.root, ".jig/fragments/x/s1/residuals.md"), "- **(→ Step 2)** the residual\n");
    pin(fx, 0);
    utimesSync(join(fx.root, PLAN), at(120), at(120));
    review(fx, pass("r2"), 180, 240);
    expect(gate(fx)).toContain(
      "the code-review run agent-r1 ended on CHANGES_REQUESTED with 1 blocker(s); first: docs/plans/x.md — the residual names the wrong step, and nothing it reviews changed after it — fix them and run code-review again; the plan and the step fragments are not reviewed files, so a refusal about them clears only together with a change to a reviewed file, or is escalated",
    );
    writeFileSync(join(fx.root, "src.ts"), "export const a = 2;\n");
    utimesSync(join(fx.root, "src.ts"), at(300), at(300));
    review(fx, pass("r3"), 360, 400);
    expect(gate(fx)).toEqual([]);
  });
});
