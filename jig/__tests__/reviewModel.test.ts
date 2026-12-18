import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { evaluate as record, reviewerModel } from "@/jig/bin/review-artifact.mjs";
import { JIG } from "./paths";

const FIXTURES = join(JIG, "__tests__/fixtures/review-model");
const fixture = (name: string) => join(FIXTURES, name);
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-review-model-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const PLAN = "docs/plans/fixture.md";
const env = (root: string) => ({ JIG_HEADLESS: "1", CLAUDE_PROJECT_DIR: root, JIG_STEP: "1", JIG_PLAN: PLAN }) as unknown as NodeJS.ProcessEnv;
const PASS = 'Done.\n\n```json\n{"verdict":"PASS","blockers":[],"should_fix":[],"evidence":["payload"]}\n```';

let seq = 0;
function repo() {
  const root = join(tmpRoot, `r${++seq}`);
  mkdirSync(dirname(join(root, PLAN)), { recursive: true });
  writeFileSync(join(root, PLAN), "# Plan\n");
  writeFileSync(join(root, "src.ts"), "export const x = 1;\n");
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "init");
  return root;
}

function stop(root: string, transcript: string, message: string | null = PASS) {
  const payload = { session_id: "s-1", cwd: root, hook_event_name: "SubagentStop", stop_hook_active: false, agent_id: "r1", agent_type: "code-review", agent_transcript_path: transcript, ...(message === null ? {} : { last_assistant_message: message }) };
  const { artifact, file } = record(payload, env(root), { now: () => new Date("2026-11-01T10:01:00.000Z"), err: () => {} });
  expect(file).not.toBeNull();
  const onDisk = JSON.parse(readFileSync(file!, "utf8"));
  expect(onDisk).toEqual(artifact);
  return onDisk as { model: string | null; verdict: string; schema: number };
}

describe("reviewerModel", () => {
  it("returns the newest assistant model, skipping <synthetic> and lines that do not parse", () => {
    expect(reviewerModel(fixture("model.jsonl"))).toBe("claude-opus-5-5");
  });

  it("is null when the transcript has only <synthetic> or no model at all", () => {
    expect(reviewerModel(fixture("synthetic-only.jsonl"))).toBeNull();
    expect(reviewerModel(fixture("no-model.jsonl"))).toBeNull();
  });

  it("is null for a missing, unreadable or unnamed transcript", () => {
    expect(reviewerModel(join(tmpRoot, "absent.jsonl"))).toBeNull();
    expect(reviewerModel(FIXTURES)).toBeNull();
    expect(reviewerModel(undefined)).toBeNull();
    expect(reviewerModel("")).toBeNull();
  });

  it("ignores a model on a non-assistant entry and an empty model string", () => {
    const file = join(tmpRoot, "odd.jsonl");
    const lines = [
      { type: "assistant", message: { model: "claude-haiku-5-5", content: [] } },
      { type: "assistant", message: { model: "", content: [] } },
      { type: "user", message: { model: "claude-sonnet-5-5", content: "hi" } },
    ];
    writeFileSync(file, lines.map(l => JSON.stringify(l)).join("\n"));
    expect(reviewerModel(file)).toBe("claude-haiku-5-5");
  });
});

describe("the SubagentStop hook records the reviewer's model", () => {
  it("writes the model beside the verdict, schema unchanged", () => {
    expect(stop(repo(), fixture("model.jsonl"))).toMatchObject({ schema: 1, model: "claude-opus-5-5", verdict: "PASS" });
  });

  it("reads the verdict above a trailing <synthetic> entry", () => {
    expect(stop(repo(), fixture("model.jsonl"), null)).toMatchObject({ model: "claude-opus-5-5", verdict: "PASS" });
    expect(stop(repo(), fixture("no-model.jsonl"), null)).toMatchObject({ model: null, verdict: "PASS" });
  });

  it("writes the model on an UNPARSED stop when the last real entry carries no verdict", () => {
    expect(stop(repo(), fixture("no-verdict.jsonl"), null)).toMatchObject({ model: "claude-opus-5-5", verdict: "UNPARSED", excerpt: "Reviewed the staged diff; nothing to add." });
  });

  it("writes model null when the transcript holds only <synthetic> or no model", () => {
    expect(stop(repo(), fixture("synthetic-only.jsonl"))).toMatchObject({ model: null, verdict: "PASS" });
    expect(stop(repo(), fixture("no-model.jsonl"))).toMatchObject({ model: null, verdict: "PASS" });
  });

  it("still writes the verdict, model null, when the transcript cannot be read", () => {
    const root = repo();
    expect(stop(root, join(root, "missing.jsonl"))).toMatchObject({ model: null, verdict: "PASS" });
    expect(stop(root, FIXTURES)).toMatchObject({ model: null, verdict: "PASS" });
  });
});
