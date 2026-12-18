import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, main, parseTranscript } from "@/jig/bin/session-digest.mjs";
import { JIG } from "./paths";

const BIN = join(JIG, "bin/session-digest.mjs");
const FIXTURE = join(JIG, "__tests__/fixtures/session-digest/session.jsonl");
const SUBAGENT = join(JIG, "__tests__/fixtures/session-digest/agent-reviewer.jsonl");
const tmp = mkdtempSync(join(tmpdir(), "jig-digest-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const fixture = readFileSync(FIXTURE, "utf8");
const parsed = parseTranscript(fixture);
const fixtureDigest = digest(parsed.entries);
const run = (args: string[]) => spawnSync(process.execPath, [BIN, ...args], { cwd: tmp, encoding: "utf8", timeout: 10_000 });
const write = (name: string, text: string) => {
  const file = join(tmp, name);
  writeFileSync(file, text);
  return file;
};
const capture = () => {
  const logs: string[] = [];
  const errs: string[] = [];
  return { out: { log: (s: string) => logs.push(s), err: (s: string) => errs.push(s) }, logs, errs };
};

describe("session-digest", () => {
  it("groups a message split over three entries into one turn, with its usage once and output from the last entry", () => {
    expect(fixture.split("\n").filter(l => l.includes('"id":"msg_A"'))).toHaveLength(3);
    expect(fixtureDigest.turns[0]).toEqual({ id: "msg_A", model: "claude-opus-5-5", prompt: 151003, output: 292, tools: ["Read"] });
  });

  it("reports every main-thread turn's prompt, the peak and the final prompt, and the most common model", () => {
    expect(fixtureDigest.turns.map(t => [t.id, t.prompt, t.output])).toEqual([
      ["msg_A", 151003, 292],
      ["msg_B", 160205, 40],
      ["msg_C", 9010, 100],
      ["msg_D", 9062, 25],
    ]);
    expect(fixtureDigest).toMatchObject({ schema: 1, session: "fixture-session-0001", model: "claude-opus-5-5", turn_count: 4, peak_prompt: 160205, final_prompt: 9062, skipped_lines: 0 });
  });

  it("leaves out <synthetic> and sidechain entries", () => {
    const ids = fixtureDigest.turns.map(t => t.id);
    expect(ids).not.toContain("msg_syn");
    expect(ids).not.toContain("msg_S");
    expect(fixtureDigest.tools.largest_results.map(r => r.bytes)).not.toContain(9999);
  });

  it("digests a subagent transcript's sidechain turns when asked", () => {
    const sub = parseTranscript(readFileSync(SUBAGENT, "utf8"));
    expect(digest(sub.entries)).toMatchObject({ turn_count: 0, turns: [] });
    const side = digest(sub.entries, { sidechain: true });
    expect(side.turns).toEqual([
      { id: "msg_R1", model: "claude-sonnet-5-5", prompt: 12005, output: 50, tools: ["Read"] },
      { id: "msg_R2", model: "claude-sonnet-5-5", prompt: 12503, output: 400, tools: [] },
    ]);
    expect(side).toMatchObject({ session: "fixture-session-0001", model: "claude-sonnet-5-5", turn_count: 2, peak_prompt: 12503, tools: { calls: { Read: 1 }, largest_results: [{ tool: "Read", bytes: 700 }] } });
    expect(digest(parsed.entries, { sidechain: true }).turns.map(t => [t.id, t.prompt, t.output])).toEqual([["msg_S", 500001, 9]]);
    const res = run([SUBAGENT, "--sidechain"]);
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(side);
    expect(JSON.parse(run([SUBAGENT]).stdout).turn_count).toBe(0);
  });

  it("reports each compaction with its trigger and token counts", () => {
    expect(fixtureDigest.compactions).toEqual([{ trigger: "auto", preTokens: 167000, postTokens: 9000 }]);
    const bare = digest([{ type: "system", subtype: "compact_boundary" }]);
    expect(bare.compactions).toEqual([{ trigger: null, preTokens: null, postTokens: null }]);
  });

  it("counts tool calls by name and keeps only the largest results' tool and byte length", () => {
    expect(fixtureDigest.tools.calls).toEqual({ Bash: 2, Grep: 1, Read: 1 });
    expect(fixtureDigest.turns[1].tools).toEqual(["Bash", "Bash"]);
    expect(fixtureDigest.tools.largest_results).toEqual([
      { tool: "Read", bytes: 4000 },
      { tool: "Grep", bytes: 900 },
      { tool: "Bash", bytes: 120 },
      { tool: "Bash", bytes: 30 },
    ]);
    expect(JSON.stringify(fixtureDigest)).not.toMatch(/aaaa|cccc|Reading the plan/);
  });

  it("keeps the five largest results", () => {
    const entries = [1, 2, 3, 4, 5, 6, 7].map(k => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${k}`, content: "x".repeat(k) }] } }));
    expect(digest(entries).tools.largest_results.map(r => r.bytes)).toEqual([7, 6, 5, 4, 3]);
  });

  it("digests a transcript with no turn, naming the session from the file when no entry carries it", () => {
    const empty = digest([{ type: "user", message: { role: "user", content: "hello" } }], { fallbackSession: "abc" });
    expect(empty).toMatchObject({ session: "abc", model: null, turn_count: 0, final_prompt: null, peak_prompt: null, turns: [], compactions: [] });
  });

  it("counts unparseable lines and digests the rest", () => {
    const { entries, skipped } = parseTranscript(`${fixture}{"type":"assistant","message":{"id":"msg_E"\n42\n`);
    expect(skipped).toBe(2);
    expect(digest(entries, { skipped })).toMatchObject({ turn_count: 4, skipped_lines: 2 });
  });

  it("prints the digest, or writes it with --out", () => {
    const res = run([FIXTURE]);
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(fixtureDigest);
    const outFile = join(tmp, "step-2.digest.json");
    const written = run([FIXTURE, "--out", outFile]);
    expect(written.status, written.stderr).toBe(0);
    expect(written.stdout).toBe("");
    expect(JSON.parse(readFileSync(outFile, "utf8"))).toEqual(fixtureDigest);
  });

  it("refuses an unreadable, empty or unparseable transcript with exit 2", () => {
    for (const file of [join(tmp, "missing.jsonl"), write("empty.jsonl", ""), write("blank.jsonl", "\n\n"), write("garbage.jsonl", "not json\n[1,2]\n")]) {
      const res = run([file]);
      expect(res.status, file).toBe(2);
      expect(res.stderr).toMatch(/^session-digest: /);
      expect(res.stdout).toBe("");
    }
  });

  it("refuses an unknown flag, a missing --out value and a second transcript", () => {
    for (const args of [["--verbose", FIXTURE], [FIXTURE, "--out"], [FIXTURE, FIXTURE], []]) {
      const c = capture();
      expect(main(args, c.out), args.join(" ")).not.toBe(0);
      expect(c.errs.join("\n")).toMatch(/^session-digest: /);
      expect(c.logs).toEqual([]);
    }
  });
});
