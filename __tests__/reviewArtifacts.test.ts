import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { agentName, entryText, evaluate as record, lastJsonFence, lastReport, main as artifactMain, parseVerdict, readArtifacts, reviewStatus, treeState } from "@/jig/bin/review-artifact.mjs";
import { evaluate as gate } from "@/jig/bin/dod-stop-gate.mjs";
import { renderSlots, renderTokens } from "@/jig/bin/sync-jig.mjs";
import { HOST, JIG, hostConfig } from "./paths";

const VALID_PLAN = readFileSync(join(JIG, "__tests__/fixtures/plans/valid.md"), "utf8");
const FIXTURE = readFileSync(join(JIG, "__tests__/fixtures/hook-payloads/subagent-stop.json"), "utf8");
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-reviews-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

type Artifact = { schema: number; plan: string; step: number; agent: string; agentType: string | null; agentId: string | null; session: string | null; at: string; head: string | null; tree: string | null; verdict: string; blockers: unknown[]; should_fix: unknown[]; evidence: unknown[]; error?: string; excerpt?: string };
type GateRecord = { gate: { decision: string; reason?: string; reviews?: { agent: string; state: string; verdict: string; reviewers: number; blockers: number; file: string }[] } };

const asEnv = (vars: Record<string, string>) => vars as unknown as NodeJS.ProcessEnv;
const stepKnown = (root: string) => asEnv({ JIG_HEADLESS: "1", CLAUDE_PROJECT_DIR: root, JIG_STEP: "2", JIG_PLAN: "docs/plans/fixture.md" });

let seq = 0;
function gitRepo(files: Record<string, string> = {}) {
  const root = join(tmpRoot, `r${++seq}`);
  for (const [rel, content] of Object.entries({ "docs/plans/fixture.md": VALID_PLAN, "jig.config.json": "{}\n", ...files })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  git(root, "init", "-q");
  commit(root, "init");
  return root;
}

const git = (root: string, ...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
function commit(root: string, message: string) {
  git(root, "-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
  git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", message);
}

function payload(root: string, overrides: Record<string, unknown> = {}) {
  return { ...JSON.parse(FIXTURE.split("$ROOT").join(root)), ...overrides } as Record<string, unknown>;
}

const block = (v: Record<string, unknown>) => `Findings above.\n\n\`\`\`json\n${JSON.stringify(v, null, 2)}\n\`\`\``;
const PASS = block({ verdict: "PASS", blockers: [], should_fix: [], evidence: ["git diff --staged → 3 files"] });
const BLOCKING = block({ verdict: "CHANGES_REQUESTED", blockers: ["jig/bin/x.mjs:1 — crashes on empty input"], should_fix: [], evidence: [] });

let clock = Date.parse("2026-10-08T10:00:00.000Z");
const tick = () => new Date((clock += 1000));

let transcripts = 0;
function review(root: string, agent: string, message: string, extra: Record<string, unknown> = {}, deps: Record<string, unknown> = {}, opts: { stage?: boolean; started?: Date } = {}) {
  if (opts.stage !== false) git(root, "add", "-A");
  const transcript = join(tmpRoot, `transcript-${++transcripts}.jsonl`);
  writeFileSync(transcript, `${JSON.stringify({ type: "user", timestamp: (opts.started ?? tick()).toISOString() })}\n`);
  const p = payload(root, { agent_type: agent, agent_id: `${agent}-1`, agent_transcript_path: transcript, last_assistant_message: message, ...extra });
  return record(p, stepKnown(root), { now: tick, err: () => {}, ...deps });
}

const GREEN = { lines: [{ id: "D1", status: "GREEN", kind: "spec", command: "npx vitest run t.test.ts", expected: "t.test.ts", got: "exit 0", line: 10 }], graded: 1, verdict: "DOD_GREEN" };

async function stop(root: string, last = "working") {
  const { output, record: rec } = await gate({ session_id: "s", cwd: root, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: last }, stepKnown(root), { grade: async () => GREEN, err: () => {} });
  return { output: output as { decision: string; reason: string } | null, record: rec as GateRecord | null };
}

describe("review-artifact — parsing the final message", () => {
  it("reads the last fenced json block, not an earlier example", () => {
    const text = `Template:\n\`\`\`json\n{ "verdict": "PASS | FAIL" }\n\`\`\`\n\nVERDICT: PASS\n\n${PASS}`;
    expect(parseVerdict(text)).toEqual({ verdict: "PASS", blockers: [], should_fix: [], evidence: ["git diff --staged → 3 files"] });
    expect(lastJsonFence("~~~json\n{\"verdict\":\"FAIL\"}\n~~~")).toBe('{"verdict":"FAIL"}\n');
    expect(lastJsonFence("````JSON\n{}\n````\n")).toBe("{}\n");
    expect(lastJsonFence("```json\n{}\n`````\n")).toBe("{}\n");
    expect(lastJsonFence("```json\n{\"a\": 1}\n\nnever closed\n```json\n{\"verdict\": \"PASS\"}\n```")).toBe('{"verdict": "PASS"}\n');
    expect(lastJsonFence("```json\n{}\n~~~\n")).toBeNull();
  });

  it("never lets an indented example after the verdict block override it", () => {
    const example = "\n\n    ```json\n    {\"verdict\": \"PASS\", \"blockers\": []}\n    ```";
    expect(parseVerdict(`${BLOCKING}${example}`)).toMatchObject({ verdict: "CHANGES_REQUESTED", blockers: ["jig/bin/x.mjs:1 — crashes on empty input"] });
  });

  it("normalises the verdict spelling and defaults missing lists to empty", () => {
    expect(parseVerdict(block({ verdict: "changes requested" }))).toEqual({ verdict: "CHANGES_REQUESTED", blockers: [], should_fix: [], evidence: [] });
  });

  it("is UNPARSED, with the reason, for every malformed shape", () => {
    const cases: [string, RegExp][] = [
      ["VERDICT: PASS — no block at all", /no fenced ```json block/],
      ["```json\n{ verdict: PASS }\n```", /does not parse/],
      ["```json\n[1, 2]\n```", /not an object/],
      [block({ verdict: "PASS | CHANGES_REQUESTED | FAIL" }), /is not one of PASS, CHANGES_REQUESTED, FAIL/],
      [block({ verdict: "LGTM" }), /is not one of/],
      [block({ verdict: "PASS", blockers: "none" }), /`blockers` is not an array/],
      ["```json\n{\"verdict\": \"PASS\"}\n", /no fenced/],
    ];
    for (const [text, why] of cases) {
      const v = parseVerdict(text);
      expect(v.verdict, text).toBe("UNPARSED");
      expect(v.error, text).toMatch(why);
    }
  });

  it("names the agent without its plugin namespace", () => {
    expect(agentName("jig:code-review")).toBe("code-review");
    expect(agentName("Design Review")).toBe("design-review");
    expect(agentName(undefined)).toBe("unknown");
    expect(agentName("../../etc")).toBe("etc");
    expect(agentName("jig:verifier")).toBe("verifier");
  });
});

describe("review-artifact — the SubagentStop hook", () => {
  it("writes a verdict file for the fixture payload", () => {
    const root = gitRepo();
    const { output, artifact, file } = record(payload(root), stepKnown(root), { now: () => new Date("2026-10-08T12:34:56.789Z") });
    expect(output).toBeNull();
    expect(file).toBe(join(root, ".anvil-runs/fixture/reviews/step-2-code-review-20261008T123456789Z.json"));
    const onDisk = JSON.parse(readFileSync(file!, "utf8")) as Artifact;
    expect(onDisk).toEqual(artifact);
    expect(onDisk).toMatchObject({
      schema: 1,
      plan: "docs/plans/fixture.md",
      step: 2,
      agent: "code-review",
      agentType: "code-review",
      agentId: "agent-7f3a",
      session: "session-a",
      verdict: "CHANGES_REQUESTED",
      blockers: [],
      should_fix: ["jig/bin/x.mjs:12 — the timeout is not cleared"],
      evidence: ["npx vitest run jig/__tests__/x.test.ts → exit 0"],
    });
    expect(onDisk.head).toMatch(/^[0-9a-f]{40}$/);
    expect(onDisk.tree).toMatch(/^[0-9a-f]{40}$/);
    expect(onDisk.error).toBeUndefined();
  });

  it("fingerprints the reviewed content: same for a second reviewer and after a commit, changed by any other edit", () => {
    const root = gitRepo();
    const plan = "docs/plans/fixture.md";
    const a = review(root, "code-review", PASS).artifact as Artifact;
    const b = review(root, "design-review", PASS).artifact as Artifact;
    expect(b.tree).toBe(a.tree);
    writeFileSync(join(root, "src.ts"), "x\n");
    const edited = treeState(root, plan).tree;
    expect(edited).not.toBe(a.tree);
    git(root, "add", "src.ts");
    expect(treeState(root, plan).tree).toBe(edited);
    commit(root, "src");
    expect(treeState(root, plan).tree).toBe(edited);
    writeFileSync(join(root, "src.ts"), "y\n");
    expect(treeState(root, plan).tree).not.toBe(edited);
  });

  it("leaves the plan, .jig/, .anvil-runs/ and reviewer memory out of the fingerprint, and never touches the real index", () => {
    const root = gitRepo();
    const plan = "docs/plans/fixture.md";
    const before = treeState(root, plan).tree;
    writeFileSync(join(root, plan), `${VALID_PLAN}\n## extra\n`);
    mkdirSync(join(root, ".jig/fragments/fixture/s2"), { recursive: true });
    writeFileSync(join(root, ".jig/current-step.json"), "{}\n");
    writeFileSync(join(root, ".jig/fragments/fixture/s2/decisions.md"), "- d\n");
    mkdirSync(join(root, ".claude/agent-memory/code-review"), { recursive: true });
    writeFileSync(join(root, ".claude/agent-memory/code-review/MEMORY.md"), "- lesson\n");
    git(root, "add", plan);
    expect(treeState(root, plan).tree).toBe(before);
    commit(root, "plan and memory");
    expect(treeState(root, plan).tree).toBe(before);
    expect(treeState(root).tree).not.toBe(before);
    writeFileSync(join(root, ".jig/sync-manifest.json"), "{}\n");
    expect(treeState(root, plan).tree).not.toBe(before);
    rmSync(join(root, ".jig/sync-manifest.json"));
    writeFileSync(join(root, "staged.ts"), "s\n");
    git(root, "add", "staged.ts");
    writeFileSync(join(root, "loose.ts"), "l\n");
    treeState(root, plan);
    expect(git(root, "diff", "--cached", "--name-only").stdout.trim()).toBe("staged.ts");
    expect(treeState(join(tmpRoot, "..", "no-such-repo-anywhere"), plan)).toEqual({ head: null, tree: null });
  });

  it("fingerprints a tree whose excluded path is staged with content that differs from both HEAD and the file", () => {
    const root = gitRepo();
    const plan = "docs/plans/fixture.md";
    const before = treeState(root, plan, { staged: true }).tree;
    mkdirSync(join(root, ".jig/fragments/fixture/s2"), { recursive: true });
    writeFileSync(join(root, ".jig/fragments/fixture/s2/residuals.md"), "- staged\n");
    writeFileSync(join(root, plan), `${VALID_PLAN}\n- staged edit\n`);
    git(root, "add", "-A");
    writeFileSync(join(root, ".jig/fragments/fixture/s2/residuals.md"), "- edited after staging\n");
    writeFileSync(join(root, plan), `${VALID_PLAN}\n- edited after staging\n`);
    expect(treeState(root, plan, { staged: true })).toEqual({ head: expect.any(String), tree: before });
    expect(treeState(root, plan)).toEqual({ head: expect.any(String), tree: before });
  });

  it("writes UNPARSED, never nothing, and asks the subagent for the block once", () => {
    const root = gitRepo();
    const first = review(root, "design-review", "VERDICT: PASS");
    const a = first.artifact as Artifact;
    expect(a.verdict).toBe("UNPARSED");
    expect(a.error).toContain("no fenced ```json block");
    expect(a.excerpt).toBe("VERDICT: PASS");
    expect(existsSync(first.file!)).toBe(true);
    expect(first.output).toMatchObject({ decision: "block" });
    expect((first.output as { reason: string }).reason).toContain('"verdict": "PASS|CHANGES_REQUESTED|FAIL"');
    const again = review(root, "design-review", "still no block", { stop_hook_active: true });
    expect(again.output).toBeNull();
    expect((again.artifact as Artifact).verdict).toBe("UNPARSED");
  });

  it("reads a SubagentHandback report from the transcript before the payload's rendering of it", () => {
    const root = gitRepo();
    const entries = [
      { type: "user", message: { role: "user", content: "review the staged diff" } },
      { type: "assistant", message: { content: [{ type: "thinking", thinking: "..." }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "SubagentHandback", input: { message: BLOCKING } }] } },
      { type: "user", message: { content: [{ type: "tool_result", content: [{ type: "text", text: "delivered" }] }] } },
    ];
    writeFileSync(join(root, "agent-transcript.jsonl"), entries.map(e => JSON.stringify(e)).join("\n"));
    const rendered = `[Subagent hand-back] The report follows:\n${BLOCKING.split("\n").map(l => `      ${l}`).join("\n")}`;
    const { artifact, output } = record(payload(root, { last_assistant_message: rendered }), stepKnown(root), { now: tick });
    expect(artifact as Artifact).toMatchObject({ verdict: "CHANGES_REQUESTED", blockers: ["jig/bin/x.mjs:1 — crashes on empty input"] });
    expect((artifact as Artifact).error).toBeUndefined();
    expect(output).toBeNull();
    expect(entryText(entries[2])).toBe(BLOCKING);
    expect(entryText({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { message: PASS } }] } })).toBe("");
  });

  it("reads only the transcript's current turn, so a resumed subagent's earlier verdict never counts", () => {
    const root = gitRepo();
    const file = join(root, "agent-transcript.jsonl");
    const entries = [
      { type: "user", message: { content: "first review" } },
      { type: "assistant", message: { content: [{ type: "text", text: PASS }] } },
      { type: "user", message: { content: [{ type: "text", text: "re-review after the fix" }] } },
      { type: "assistant", message: { content: [{ type: "thinking", thinking: "..." }] } },
    ];
    writeFileSync(file, entries.map(e => JSON.stringify(e)).join("\n"));
    expect(lastReport(file)).toBe("");
    const { artifact } = record(payload(root, { last_assistant_message: "VERDICT: PASS" }), stepKnown(root), { now: tick });
    expect(artifact as Artifact).toMatchObject({ verdict: "UNPARSED", excerpt: "VERDICT: PASS" });
  });

  it("reads the subagent's transcript when the payload has no last message", () => {
    const root = gitRepo();
    const transcript = [
      { type: "assistant", message: { content: [{ type: "text", text: "thinking out loud" }] } },
      { type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } },
      { type: "assistant", message: { content: [{ type: "text", text: PASS }] } },
    ].map(e => JSON.stringify(e)).join("\n");
    writeFileSync(join(root, "agent-transcript.jsonl"), transcript);
    const { artifact } = record(payload(root, { last_assistant_message: undefined }), stepKnown(root), { now: tick });
    expect((artifact as Artifact).verdict).toBe("PASS");
  });

  it("never overwrites a verdict written in the same millisecond", () => {
    const root = gitRepo();
    const now = () => new Date("2026-10-08T12:00:00.000Z");
    const a = review(root, "code-review", PASS, { agent_id: "x" }, { now });
    const b = review(root, "code-review", BLOCKING, { agent_id: "y" }, { now });
    expect(a.file).not.toBe(b.file);
    expect(readdirSync(join(root, ".anvil-runs/fixture/reviews"))).toHaveLength(2);
  });

  it("is a no-op without JIG_HEADLESS=1, with no step known, and for other agents", () => {
    const root = gitRepo();
    for (const agent_type of ["general-purpose", "Explore", "live-verifier"]) expect(record(payload(root, { agent_type }), stepKnown(root))).toEqual({ output: null, artifact: null, file: null });
    expect(record(payload(root), asEnv({ CLAUDE_PROJECT_DIR: root, JIG_STEP: "2", JIG_PLAN: "docs/plans/fixture.md" }))).toEqual({ output: null, artifact: null, file: null });
    expect(record(payload(root), asEnv({ JIG_HEADLESS: "1", CLAUDE_PROJECT_DIR: root }))).toEqual({ output: null, artifact: null, file: null });
    expect(existsSync(join(root, ".anvil-runs"))).toBe(false);
  });

  it("takes the step from .jig/current-step.json", () => {
    const root = gitRepo({ ".jig/current-step.json": JSON.stringify({ plan: "docs/plans/fixture.md", step: 3 }) });
    const { file } = record(payload(root), asEnv({ JIG_HEADLESS: "1", CLAUDE_PROJECT_DIR: root }), { now: tick });
    expect(file).toContain(".anvil-runs/fixture/reviews/step-3-code-review-");
  });

  it("survives a malformed payload and an unwritable directory, and always exits 0", () => {
    const root = gitRepo();
    writeFileSync(join(root, ".anvil-runs"), "not a directory\n");
    const out: string[] = [];
    const errs: string[] = [];
    const io = { log: (m: string) => out.push(m), err: (m: string) => errs.push(m) };
    expect(artifactMain("{not json", io, stepKnown(root))).toBe(0);
    expect(errs.join("\n")).toContain("unreadable payload");
    expect(out).toEqual([]);
    expect(artifactMain(JSON.stringify(payload(root, { last_assistant_message: "no block" })), io, stepKnown(root))).toBe(0);
    expect(errs.join("\n")).toContain("could not write the code-review verdict for Step 2");
    expect(JSON.parse(out[0]).decision).toBe("block");
  });

  it("runs as a hook process: reads stdin, writes the file, prints nothing for a parsed verdict", () => {
    const root = gitRepo();
    const res = spawnSync(process.execPath, [join(JIG, "bin/review-artifact.mjs")], {
      input: JSON.stringify(payload(root)),
      encoding: "utf8",
      env: { ...process.env, JIG_HEADLESS: "1", CLAUDE_PROJECT_DIR: root, JIG_STEP: "2", JIG_PLAN: "docs/plans/fixture.md" },
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("");
    expect(readArtifacts(root, "docs/plans/fixture.md", 2).map(a => a.verdict)).toEqual(["CHANGES_REQUESTED"]);
  });

  it("as a hook process, writes the verdict when only the EVAL_JIG_* names an eval session gets are set", () => {
    const root = gitRepo();
    const { JIG_HEADLESS: _h, JIG_STEP: _s, JIG_PLAN: _p, ...base } = process.env;
    const res = spawnSync(process.execPath, [join(JIG, "bin/review-artifact.mjs")], {
      input: JSON.stringify(payload(root)),
      encoding: "utf8",
      env: { ...base, CLAUDE_PROJECT_DIR: root, EVAL_JIG_HEADLESS: "1", EVAL_JIG_STEP: "2", EVAL_JIG_PLAN: "docs/plans/fixture.md" },
    });
    expect(res.status).toBe(0);
    expect(readArtifacts(root, "docs/plans/fixture.md", 2).map(a => a.verdict)).toEqual(["CHANGES_REQUESTED"]);
  });
});

describe("the done-gate requires a parsed verdict", () => {
  it("blocks a green DoD with no verdict file on disk, and counts toward the bounce cap", async () => {
    const root = gitRepo();
    const { output, record: rec } = await stop(root);
    expect(output?.decision).toBe("block");
    expect(output?.reason).toContain("no reviewer verdict on disk for Step 2 (.anvil-runs/fixture/reviews/step-2-*.json)");
    expect(output?.reason).toContain("block 1 of 3");
    expect(rec?.gate.reviews).toEqual([]);
  });

  it("allows once a reviewer passes, and records the verdicts in the step's DoD file", async () => {
    const root = gitRepo();
    review(root, "code-review", PASS);
    const { output, record: rec } = await stop(root);
    expect(output).toBeNull();
    expect(rec?.gate.decision).toBe("allow");
    expect(rec?.gate.reviews).toEqual([{ agent: "code-review", state: "ok", verdict: "PASS", reviewers: 1, blockers: 0, file: expect.stringMatching(/^\.anvil-runs\/fixture\/reviews\/step-2-code-review-.*\.json$/) }]);
    const file = JSON.parse(readFileSync(join(root, ".anvil-runs/fixture/dod/step-2.json"), "utf8"));
    expect(file.gate.reviews[0].verdict).toBe("PASS");
  });

  it("accepts CHANGES_REQUESTED with empty blockers, refuses it with blockers", async () => {
    const root = gitRepo();
    review(root, "code-review", BLOCKING);
    const red = await stop(root);
    expect(red.output?.reason).toContain("code-review returned CHANGES_REQUESTED with 1 blocker(s) for Step 2 (first: jig/bin/x.mjs:1 — crashes on empty input;");
    writeFileSync(join(root, "x.mjs"), "handles empty input\n");
    review(root, "code-review", block({ verdict: "CHANGES_REQUESTED", blockers: [], should_fix: ["a nit"] }));
    expect((await stop(root)).output).toBeNull();
  });

  it("blocks on an UNPARSED artifact with a reason naming the agent, even beside a pass", async () => {
    const root = gitRepo();
    review(root, "code-review", PASS);
    review(root, "design-review", "VERDICT: PASS (no block)");
    const { output } = await stop(root);
    expect(output?.decision).toBe("block");
    expect(output?.reason).toContain("the newest design-review verdict for Step 2 is UNPARSED (no fenced ```json block in the final message");
    expect(output?.reason).toContain("run design-review again");
  });

  it("lets a later parsed verdict of the same agent clear an UNPARSED one, from the same subagent or a rerun", async () => {
    const root = gitRepo();
    review(root, "code-review", "forgot the block");
    expect((await stop(root)).output?.reason).toContain("UNPARSED");
    review(root, "code-review", PASS);
    expect((await stop(root)).output).toBeNull();
    review(root, "code-review", "forgot again", { agent_id: "rerun-1", stop_hook_active: true });
    expect((await stop(root)).output?.reason).toContain("UNPARSED");
    review(root, "code-review", PASS, { agent_id: "rerun-2" });
    expect((await stop(root)).output).toBeNull();
  });

  it("keeps a blocker on its tree even when the same reviewer is resumed into a PASS", async () => {
    const root = gitRepo();
    review(root, "code-review", BLOCKING, { agent_id: "x" });
    review(root, "code-review", PASS, { agent_id: "x" });
    expect((await stop(root)).output?.reason).toContain("code-review returned CHANGES_REQUESTED with 1 blocker(s)");
    writeFileSync(join(root, "x.mjs"), "fixed\n");
    review(root, "code-review", PASS, { agent_id: "x" });
    expect((await stop(root)).output).toBeNull();
  });

  it("outside git, reads only each agent's newest verdict", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-nogit-"));
    try {
      mkdirSync(join(dir, "docs/plans"), { recursive: true });
      writeFileSync(join(dir, "docs/plans/fixture.md"), VALID_PLAN);
      review(dir, "code-review", BLOCKING, { agent_id: "a" }, {}, { stage: false });
      review(dir, "code-review", PASS, { agent_id: "b" }, {}, { stage: false });
      expect(treeState(dir, "docs/plans/fixture.md")).toEqual({ head: null, tree: null });
      expect(reviewStatus(dir, "docs/plans/fixture.md", 2, null).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never lets a parallel sibling that finished later clear another reviewer's UNPARSED verdict", async () => {
    const root = gitRepo();
    const started = tick();
    review(root, "code-review", "found a blocker, broke the block", { agent_id: "opus", stop_hook_active: true }, {}, { started });
    review(root, "code-review", PASS, { agent_id: "haiku" }, {}, { started });
    expect((await stop(root)).output?.reason).toContain("the newest code-review verdict for Step 2 is UNPARSED");
  });

  it("treats parallel reviewers of one agent on one tree as a round that must be clean", async () => {
    const root = gitRepo();
    review(root, "code-review", BLOCKING, { agent_id: "opus" });
    review(root, "code-review", PASS, { agent_id: "sonnet" });
    review(root, "code-review", PASS, { agent_id: "haiku" });
    const red = await stop(root);
    expect(red.output?.reason).toContain("code-review returned CHANGES_REQUESTED with 1 blocker(s) for Step 2");
    writeFileSync(join(root, "fix.ts"), "fixed\n");
    review(root, "code-review", PASS, { agent_id: "opus-2" });
    const green = await stop(root);
    expect(green.output).toBeNull();
    expect(green.record?.gate.reviews?.[0]).toMatchObject({ agent: "code-review", state: "ok", reviewers: 1 });
  });

  it("holds the step on any agent's blockers, even beside another agent's pass", async () => {
    const root = gitRepo();
    review(root, "code-review", PASS);
    review(root, "design-review", block({ verdict: "FAIL", blockers: ["page.tsx:9 — LAY-3 — overlaps at 360px"] }));
    const { output, record: rec } = await stop(root);
    expect(output?.reason).toContain("design-review returned FAIL with 1 blocker(s) for Step 2 (first: page.tsx:9 — LAY-3 — overlaps at 360px;");
    expect(rec?.gate.reviews?.find(r => r.agent === "design-review")).toMatchObject({ state: "refused", verdict: "FAIL", blockers: 1 });
  });

  it("treats a review of an earlier tree as stale: an edit after it re-enters review, a commit does not", async () => {
    const root = gitRepo();
    review(root, "code-review", PASS);
    commit(root, "nothing new");
    writeFileSync(join(root, "docs/plans/fixture.md"), `${VALID_PLAN}\n`);
    expect((await stop(root)).output).toBeNull();
    writeFileSync(join(root, "late.ts"), "unreviewed\n");
    const stale = await stop(root);
    expect(stale.output?.reason).toContain("no review of the current tree for Step 2: code-review reviewed an earlier tree");
    expect(stale.record?.gate.reviews?.[0]).toMatchObject({ agent: "code-review", state: "stale" });
    review(root, "code-review", PASS);
    expect((await stop(root)).output).toBeNull();
  });

  it("counts an edit left unstaged during the review as unreviewed", async () => {
    const root = gitRepo();
    writeFileSync(join(root, "seen.ts"), "staged\n");
    git(root, "add", "-A");
    writeFileSync(join(root, "unseen.ts"), "never staged\n");
    review(root, "code-review", PASS, {}, {}, { stage: false });
    expect((await stop(root)).output?.reason).toContain("no review of the current tree");
    git(root, "add", "-A");
    commit(root, "both");
    expect((await stop(root, "ANVIL_STEP_2_DONE")).output?.reason).toContain("no review of the current tree");
  });

  it("blocks when the working tree cannot be fingerprinted, instead of trusting the newest review", async () => {
    const root = gitRepo();
    review(root, "code-review", PASS);
    writeFileSync(join(root, "locked.txt"), "secret\n");
    chmodSync(join(root, "locked.txt"), 0o000);
    try {
      const { output } = await stop(root);
      expect(output?.reason).toContain("could not fingerprint the working tree");
    } finally {
      chmodSync(join(root, "locked.txt"), 0o644);
    }
  });

  it("leaves the excluded paths out under a project root below the repository top", async () => {
    const top = gitRepo();
    const sub = join(top, "app");
    mkdirSync(join(sub, "docs/plans"), { recursive: true });
    writeFileSync(join(sub, "docs/plans/fixture.md"), VALID_PLAN);
    writeFileSync(join(sub, "jig.config.json"), "{}\n");
    commit(top, "sub project");
    const before = treeState(sub, "docs/plans/fixture.md").tree;
    mkdirSync(join(sub, ".claude/agent-memory/code-review"), { recursive: true });
    writeFileSync(join(sub, ".claude/agent-memory/code-review/MEMORY.md"), "- lesson\n");
    mkdirSync(join(sub, ".anvil-runs/fixture/reviews"), { recursive: true });
    writeFileSync(join(sub, ".anvil-runs/fixture/reviews/x.json"), "{}\n");
    writeFileSync(join(sub, "docs/plans/fixture.md"), `${VALID_PLAN}\nmore\n`);
    expect(treeState(sub, "docs/plans/fixture.md").tree).toBe(before);
    writeFileSync(join(sub, ".jig-sync-manifest-sibling.json"), "{}\n");
    expect(treeState(sub, "docs/plans/fixture.md").tree).not.toBe(before);
  });

  it("will not let a fix skip the reviewer that found the blocker", async () => {
    const root = gitRepo();
    review(root, "design-review", block({ verdict: "FAIL", blockers: ["form.tsx:3 — FORM-1 — no label"] }));
    writeFileSync(join(root, "form.tsx"), "fixed\n");
    review(root, "code-review", PASS);
    const { output } = await stop(root);
    expect(output?.reason).toContain("design-review last returned FAIL for Step 2 (first: form.tsx:3 — FORM-1 — no label) on an earlier tree");
    review(root, "design-review", PASS);
    expect((await stop(root)).output).toBeNull();
  });

  it("does not count the verifier alone as a review", async () => {
    const root = gitRepo();
    review(root, "verifier", PASS);
    expect((await stop(root)).output?.reason).toContain("only verifier ran; run the code-review subagent");
    review(root, "code-review", PASS);
    expect((await stop(root)).output).toBeNull();
  });

  it("blocks, inside the bounce cap, when the review check itself throws", async () => {
    const root = gitRepo();
    review(root, "code-review", PASS);
    const { output } = await gate({ session_id: "s", cwd: root, last_assistant_message: "working" }, stepKnown(root), {
      grade: async () => GREEN,
      treeState: () => {
        throw new Error("git exploded");
      },
      err: () => {},
    });
    expect(output?.reason).toContain("the review verdicts for Step 2 could not be read: git exploded");
    expect(output?.reason).toContain("block 1 of 3");
  });

  it("refuses a PASS that carries blockers", () => {
    const root = gitRepo();
    review(root, "code-review", block({ verdict: "PASS", blockers: ["x — y"] }));
    expect(reviewStatus(root, "docs/plans/fixture.md", 2)).toMatchObject({ ok: false });
  });

  it("reads only this step's verdicts, and skips unreadable files", async () => {
    const root = gitRepo();
    const dir = join(root, ".anvil-runs/fixture/reviews");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "step-3-code-review-20261008T000000000Z.json"), JSON.stringify({ step: 3, agent: "code-review", verdict: "PASS", blockers: [], at: "2026-10-08T00:00:00.000Z" }));
    writeFileSync(join(dir, "step-2-code-review-garbage.json"), "{");
    writeFileSync(join(dir, "step-2-general-purpose-x.json"), JSON.stringify({ step: 2, agent: "general-purpose", verdict: "PASS", blockers: [], at: "2026-10-08T00:00:00.000Z", tree: treeState(root, "docs/plans/fixture.md").tree }));
    writeFileSync(join(dir, "step-20-code-review-20261008T000000000Z.json"), JSON.stringify({ step: 20, agent: "code-review", verdict: "PASS", blockers: [], at: "2026-10-08T00:00:00.000Z" }));
    expect((await stop(root)).output?.reason).toContain("no reviewer verdict on disk for Step 2");
  });

  it("checks the review before the uncommitted-tree rule", async () => {
    const root = gitRepo();
    writeFileSync(join(root, "untracked.txt"), "x\n");
    expect((await stop(root, "ANVIL_STEP_2_DONE")).output?.reason).toContain("no reviewer verdict");
    review(root, "code-review", PASS);
    expect((await stop(root, "ANVIL_STEP_2_DONE")).output?.reason).toContain("the tree is not committed");
  });
});

describe("registration and the agent files", () => {
  type Hook = { type: string; command: string; timeout?: number };
  type Group = { matcher?: string; hooks: Hook[] };
  const hooksJson = JSON.parse(readFileSync(join(JIG, "hooks/hooks.json"), "utf8")) as { hooks: Record<string, Group[]> };
  const settings = JSON.parse(readFileSync(join(HOST, ".claude/settings.json"), "utf8")) as { hooks: Record<string, Group[]> };
  const REVIEWERS = ["code-review", "design-review", "forge-review"];

  function frontmatter(text: string) {
    const m = /^---\n([\s\S]*?)\n---\n/.exec(text)!;
    const fields: Record<string, string | string[]> = {};
    let list: string | null = null;
    for (const line of m[1].split("\n")) {
      const item = /^\s+-\s+(.+)$/.exec(line);
      if (item && list) (fields[list] as string[]).push(item[1]);
      else {
        const kv = /^([\w-]+):\s*(.*)$/.exec(line);
        if (!kv) continue;
        list = kv[2] === "" ? kv[1] : null;
        fields[kv[1]] = kv[2] === "" ? [] : kv[2];
      }
    }
    return { fields, body: text.slice(m[0].length) };
  }

  it("registers the SubagentStop hook for the four agents, in plugin form and vendored", () => {
    for (const [src, prefix] of [[hooksJson, "${CLAUDE_PLUGIN_ROOT}/"], [settings, "${JIG_HOOK_ROOT:-${CLAUDE_PROJECT_DIR}/jig}/"]] as const) {
      const groups = (src.hooks.SubagentStop ?? []).filter(g => g.hooks.some(h => h.command.includes("review-artifact.mjs")));
      expect(groups).toHaveLength(1);
      const matcher = new RegExp(groups[0].matcher!);
      for (const agent of [...REVIEWERS, "verifier", "jig:code-review"]) expect(matcher.test(agent), agent).toBe(true);
      for (const agent of ["general-purpose", "Explore", "live-verifier", "my-code-review-helper", "code-reviewer"]) expect(matcher.test(agent), agent).toBe(false);
      expect(groups[0].hooks[0].command).toContain(`${prefix}bin/review-artifact.mjs`);
    }
    expect(existsSync(join(JIG, "bin/review-artifact.mjs"))).toBe(true);
  });

  it("the three reviewers pin effort, turns and skills, keep no memory, and end on the verdict block", () => {
    for (const name of REVIEWERS) {
      const { fields, body } = frontmatter(readFileSync(join(JIG, "agents", `${name}.md`), "utf8"));
      expect(fields.effort, name).toBe("xhigh");
      expect(Number(fields.maxTurns), name).toBeGreaterThan(0);
      expect(Number.isInteger(Number(fields.maxTurns)), name).toBe(true);
      expect(fields.memory, name).toBeUndefined();
      expect(Array.isArray(fields.skills) && fields.skills.length > 0, name).toBe(true);
      for (const skill of fields.skills as string[]) expect(existsSync(join(HOST, ".claude/skills", skill, "SKILL.md")), `${name} → ${skill}`).toBe(true);
      const last = body.trimEnd().split(/\n## /).pop()!;
      expect(last.startsWith("Verdict block"), name).toBe(true);
      const example = lastJsonFence(body)!;
      expect(example, name).toContain('"verdict"');
      for (const key of ["blockers", "should_fix", "evidence"]) expect(example, name).toContain(`"${key}"`);
    }
  });

  it("verifier.md is read-only: Read, Grep, Glob, Bash, no Agent, no memory", () => {
    const { fields, body } = frontmatter(readFileSync(join(JIG, "agents/verifier.md"), "utf8"));
    expect(fields.name).toBe("verifier");
    expect(String(fields.tools).split(/,\s*/)).toEqual(["Read", "Grep", "Glob", "Bash"]);
    expect(fields.memory).toBeUndefined();
    expect(fields.model).toBe("{{models.review}}");
    expect(body).toContain("dod-run.mjs <plan> --step <n> --kinds value,spec,regression,presence");
    expect(body.trimEnd().split(/\n## /).pop()!.startsWith("Verdict block")).toBe(true);
  });

  it("sync-jig vendors each agent byte-for-byte, slots filled from the overlay, apart from the header and its rendered tokens", () => {
    const versions = JSON.parse(readFileSync(join(JIG, "versions.json"), "utf8"));
    const config = hostConfig();
    const overlays: string | null = config.sync?.overlays ?? null;
    for (const name of [...REVIEWERS, "verifier"]) {
      const source = `jig/agents/${name}.md`;
      const overlay = overlays && join(HOST, overlays, "agents", `${name}.md`);
      const raw = readFileSync(join(HOST, source), "utf8");
      const src = overlay && existsSync(overlay) ? renderSlots(raw, source, readFileSync(overlay, "utf8"), overlay) : renderSlots(raw, source);
      const out = readFileSync(join(HOST, ".claude/agents", `${name}.md`), "utf8").split("\n");
      expect(out[1]).toBe(`# generated from jig/agents/${name}.md by sync-jig — do not edit`);
      expect([out[0], ...out.slice(2)].join("\n")).toBe(renderTokens(src, { config, versions }, source));
    }
  });
});
