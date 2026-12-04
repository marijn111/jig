import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_VERSION, BETA, HEAD_MISMATCHES, MAX_TEXT, fireError, fireRoutine, fireUrl, latestStatus, main, parseStatus, payloadCheck, postStatus, readPayload, sessionUsage, startStep, statusBody, stepSessions,
} from "@/jig/bin/dispatch-cloud.mjs";
import { findRecord, integrate, notSucceeded } from "@/jig/bin/integrate.mjs";
import { HOST, JIG, hostConfig, loadWorkflow } from "./paths";

const read = (rel: string) => readFileSync(join(HOST, rel), "utf8");
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-cloud-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
let seq = 0;
const tmp = (name: string) => {
  const dir = join(tmpRoot, `${name}-${++seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const PLAN = "docs/plans/demo.md";
const BRANCH = "anvil/demo-s3";
const KEY = "0123456789abcdef".repeat(4);
const START = "a".repeat(40);
const JIG_SHA = "e".repeat(40);
const HEAD = "b".repeat(40);
const PREPARED_REF = "jig-prepared/demo-s3-cafe0001";
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const sh = (cwd: string, args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

function commitPlan(root: string, text: string, { base = true } = {}) {
  writeFileSync(join(root, PLAN), text);
  sh(root, ["add", PLAN]);
  sh(root, ["commit", "-q", "--allow-empty", "-m", "plan"]);
  if (base) sh(root, ["update-ref", "refs/remotes/origin/dev", "HEAD"]);
}

function planRoot() {
  const root = tmp("plan");
  mkdirSync(join(root, "docs/plans"), { recursive: true });
  sh(root, ["init", "-q", "-b", "main"]);
  commitPlan(root, "# Implementation Plan: Demo\n\n**Slug**: demo | **Issue**: #42 | **Branch**: `forge/demo`\n\n## Goal\n\nShip it.\n");
  return root;
}

type Call = { method: string; url: string; headers: IncomingMessage["headers"]; body: string };
type Reply = { status: number; body: unknown; headers?: Record<string, string> };

/** A fixture /fire endpoint on loopback that records each request and answers with the next queued reply. */
function fireServer() {
  const calls: Call[] = [];
  const replies: Reply[] = [];
  let server: Server;
  let url = "";
  return {
    calls,
    replies,
    get url() {
      return url;
    },
    async start() {
      server = createServer((req, res) => {
        let body = "";
        req.on("data", c => (body += c));
        req.on("end", () => {
          calls.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
          const reply = replies.shift() ?? { status: 500, body: { type: "error", error: { type: "api_error", message: "no reply queued" } } };
          res.writeHead(reply.status, { "content-type": "application/json", ...(reply.headers ?? {}) });
          res.end(JSON.stringify(reply.body));
        });
      });
      await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/claude_code/routines/trig_01FIXTURE/fire`;
    },
    stop: () => new Promise<void>(r => server.close(() => r())),
  };
}

type Comment = { id: number; created_at: string; body: string; html_url: string };

/** A fixture `gh` for the REST calls dispatch-cloud makes: issue comments, the git-data API and a branch's head. */
function fakeGh(opts: { comments?: (poll: number) => Comment[]; heads?: (poll: number) => string | null; listFails?: (poll: number) => boolean } = {}) {
  const calls: { args: string[]; input: unknown }[] = [];
  const posted: { path: string; body: string }[] = [];
  const deleted: string[] = [];
  let polls = 0;
  let headReads = 0;
  let nextId = 900;
  let sha = 0;
  const gh = (args: string[], { input }: { input?: string } = {}) => {
    calls.push({ args, input: input === undefined ? undefined : JSON.parse(input) });
    const path = args.find(a => a.startsWith("repos/")) ?? "";
    if (args.includes("DELETE")) {
      deleted.push(path);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args.includes("POST")) {
      if (/\/git\/(?:blobs|trees|commits)$/.test(path)) return { code: 0, stdout: JSON.stringify({ sha: String(++sha).padStart(40, "c") }), stderr: "" };
      if (/\/git\/refs$/.test(path)) return { code: 0, stdout: JSON.stringify({ ref: "refs/heads/x" }), stderr: "" };
      const id = ++nextId;
      posted.push({ path, body: JSON.parse(input ?? "{}").body });
      return { code: 0, stdout: JSON.stringify({ id, html_url: `https://github.com/o/r/issues/42#issuecomment-${id}` }), stderr: "" };
    }
    if (args.includes("--paginate")) {
      const n = polls++;
      if (opts.listFails?.(n)) return { code: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" };
      return { code: 0, stdout: (opts.comments?.(n) ?? []).map(c => JSON.stringify(c)).join("\n"), stderr: "" };
    }
    if (/\/git\/ref\/heads\//.test(path)) {
      const head = opts.heads?.(headReads++) ?? null;
      return head ? { code: 0, stdout: `${head}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "HTTP 404: Not Found" };
    }
    return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
  return { gh, calls, posted, deleted, get polls() {
    return polls;
  } };
}

const clock = () => {
  let t = Date.parse("2026-10-12T10:00:00Z");
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
};

const status = (s: Record<string, unknown>, key = KEY) => statusBody({ step: 3, status: "DONE", branch: BRANCH, head: HEAD, dod: "DOD_GREEN", reviews: [{ agent: "code-review", verdict: "PASS", blockers: 0 }], problems: [], ...s }, key);
const comment = (id: number, body: string, minute = 30): Comment => ({ id, created_at: `2026-10-12T10:${String(minute).padStart(2, "0")}:00Z`, body, html_url: `https://github.com/o/r/issues/42#issuecomment-${id}` });

async function fire(server: ReturnType<typeof fireServer>, root: string, gh: ReturnType<typeof fakeGh>, extra: string[] = [], env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const c = clock();
  const code = await main(
    ["fire", "--plan", PLAN, "--step", "3", "--base", "dev", "--start-ref", START, "--jig-sha", JIG_SHA, "--repo", "o/r", "--root", root, "--poll", "60", "--deadline", "30", ...extra],
    { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: { JIG_ROUTINE_FIRE_URL: server.url, JIG_ROUTINE_TOKEN: "sk-ant-oat01-fixture", ...env }, gh: gh.gh, now: c.now, sleep: c.sleep, key: KEY, id: "cafe0001" },
  );
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const cloudRecord = (root: string) => JSON.parse(readFileSync(join(root, ".anvil-runs/demo/cloud/step-3.json"), "utf8"));
const dodRecord = (root: string) => JSON.parse(readFileSync(join(root, ".anvil-runs/demo/dod/step-3.json"), "utf8"));
const withPrepared = (root: string) => {
  const file = join(root, "amplify_outputs.json");
  writeFileSync(file, "{}");
  return ["--prepared", file];
};

describe("dispatch-cloud.mjs fire", () => {
  const server = fireServer();
  beforeAll(() => server.start());
  afterAll(() => server.stop());
  const ok = { status: 200, body: { type: "routine_fire", claude_code_session_id: "session_01FIXTURE", claude_code_session_url: "https://claude.ai/code/session_01FIXTURE" } };

  it("POSTs the documented /fire request: bearer, beta and version headers, and a JSON text payload naming the step", async () => {
    const root = planRoot();
    const prepared = join(root, "amplify_outputs.json");
    writeFileSync(prepared, JSON.stringify({ data: { url: "https://example.appsync-api.eu-west-1.amazonaws.com/graphql" } }));
    server.replies.push(ok);
    const gh = fakeGh({ comments: () => [comment(1, status({}))], heads: () => HEAD });
    const before = server.calls.length;
    const res = await fire(server, root, gh, ["--prepared", prepared, "--branch", BRANCH]);
    expect(res.code, res.err).toBe(0);
    const call = server.calls[before];
    expect(call.method).toBe("POST");
    expect(call.url).toBe("/v1/claude_code/routines/trig_01FIXTURE/fire");
    expect(call.headers.authorization).toBe("Bearer sk-ant-oat01-fixture");
    expect(call.headers["anthropic-beta"]).toBe("experimental-cc-routine-2026-04-01");
    expect(call.headers["anthropic-version"]).toBe("2023-06-01");
    expect([BETA, API_VERSION]).toEqual(["experimental-cc-routine-2026-04-01", "2023-06-01"]);
    expect(call.headers["content-type"]).toBe("application/json");
    const body = JSON.parse(call.body);
    expect(Object.keys(body)).toEqual(["text"]);
    const payload = JSON.parse(body.text);
    expect(payload).toEqual({ repo: "o/r", plan: PLAN, step: 3, branch: BRANCH, start_ref: START, base: "dev", issue: 42, jig_sha: JIG_SHA, key: KEY, prepared: { ref: PREPARED_REF, commit: `${"c".repeat(39)}3`, file: "amplify_outputs.json" }, check: expect.stringMatching(/^[0-9a-f]{16}$/) });
    const payloadPath = join(root, "payload.json");
    writeFileSync(payloadPath, body.text);
    expect(readPayload(payloadPath).key).toBe(KEY);

    const handOver = gh.calls.filter(c => c.args.includes("POST"));
    expect(handOver.map(c => c.args.find(a => a.startsWith("repos/")))).toEqual(["repos/o/r/git/blobs", "repos/o/r/git/trees", "repos/o/r/git/commits", "repos/o/r/git/refs"]);
    expect(Buffer.from((handOver[0].input as { content: string }).content, "base64").toString()).toBe(readFileSync(prepared, "utf8"));
    expect((handOver[1].input as { tree: unknown[] }).tree).toEqual([{ path: "amplify_outputs.json", mode: "100644", type: "blob", sha: `${"c".repeat(39)}1` }]);
    expect((handOver[2].input as { parents: unknown[] }).parents).toEqual([]);
    expect(handOver[3].input).toEqual({ ref: `refs/heads/${PREPARED_REF}`, sha: `${"c".repeat(39)}3` });
    expect(gh.posted).toEqual([]);
    expect(gh.deleted).toEqual([`repos/o/r/git/refs/heads/${PREPARED_REF}`]);

    const session = cloudRecord(root);
    expect(session).toEqual(expect.objectContaining({ step: 3, branch: BRANCH, issue: 42, session_id: "session_01FIXTURE", session_url: "https://claude.ai/code/session_01FIXTURE", outcome: "done", head: HEAD, fired_at: "2026-10-12T10:00:00.000Z", prepared_ref: PREPARED_REF, prepared_deleted: true }));
    expect(JSON.stringify(session) + JSON.stringify(dodRecord(root)) + res.out + res.err).not.toContain(KEY);
    expect(JSON.parse(res.out)).toEqual(expect.objectContaining({ verdict: "CLOUD_DONE", head: HEAD, session_url: "https://claude.ai/code/session_01FIXTURE" }));
    expect(gh.calls.find(c => c.args.includes("--paginate"))?.args[2]).toBe(`repos/o/r/issues/42/comments?since=${encodeURIComponent("2026-10-12T09:55:00.000Z")}&per_page=100`);
  });

  it("writes the record integrate and report read, in the layout the step's artifact uploads", async () => {
    const root = planRoot();
    server.replies.push(ok);
    const res = await fire(server, root, fakeGh({ comments: () => [comment(1, status({ usage: { prompt: 900, output: 40, transcripts: 2 }, grade_rounds: 1 }))], heads: () => HEAD }));
    expect(res.code, res.err).toBe(0);
    expect(cloudRecord(root)).toMatchObject({ outcome: "done", usage: { prompt: 900, output: 40, transcripts: 2 }, grade_rounds: 1 });
    const record = dodRecord(root);
    expect(record.termination).toEqual({ decision: "done", problems: [], reviews: [{ agent: "code-review", verdict: "PASS", blockers: 0 }], at: expect.any(String) });
    expect(record).toEqual(expect.objectContaining({ verdict: "DOD_GREEN", source: "cloud", cloud: expect.objectContaining({ head: HEAD }) }));
    const records = tmp("records");
    cpSync(join(root, ".anvil-runs"), join(records, "anvil-step-3"), { recursive: true });
    const found = findRecord({ root, records, slug: "demo", step: 3 });
    expect(found?.file).toBe(join(records, "anvil-step-3/demo/dod/step-3.json"));
    expect(notSucceeded(3, { 3: "success" }, record)).toBeNull();
  });

  it("refuses a 401 and a 429 with the documented messages, and deletes the hand-over branch it made", async () => {
    const root = planRoot();
    server.replies.push({ status: 401, body: { type: "error", error: { type: "authentication_error", message: "Invalid bearer token" } } });
    const gh401 = fakeGh();
    const denied = await fire(server, root, gh401, withPrepared(root));
    expect(denied.code).toBe(2);
    expect(denied.err).toContain("the routine refused the token (401 authentication_error: Invalid bearer token); JIG_ROUTINE_TOKEN does not match the routine JIG_ROUTINE_FIRE_URL names");
    expect(gh401.deleted).toEqual([`repos/o/r/git/refs/heads/${PREPARED_REF}`]);
    expect(gh401.polls).toBe(0);
    expect(cloudRecord(root)).toEqual(expect.objectContaining({ outcome: "not-fired", session_url: null, prepared_deleted: true }));
    expect(existsSync(join(root, ".anvil-runs/demo/dod/step-3.json"))).toBe(false);

    server.replies.push({ status: 429, body: { type: "error", error: { type: "rate_limit_error", message: "Rate limit exceeded" } }, headers: { "retry-after": "1800" } });
    const limited = await fire(server, root, fakeGh());
    expect(limited.code).toBe(2);
    expect(limited.err).toContain("the routine's hourly fire limit is reached (429 rate_limit_error: Rate limit exceeded: 30 fires per routine, 100 per account); retry after 1800s");

    const calls = server.calls.length;
    server.replies.push({ status: 503, body: { type: "error", error: { type: "overloaded_error", message: "busy" } } });
    const busy = await fire(server, root, fakeGh());
    expect(busy.err).toContain("not retried, since a retry can start a second session");
    expect(server.calls.length).toBe(calls + 1);
    expect(cloudRecord(root).outcome).toBe("fire-unknown");

    server.replies.push({ status: 200, body: { type: "message", claude_code_session_id: "s", claude_code_session_url: "u" } });
    expect((await fire(server, root, fakeGh())).err).toContain("without a routine_fire body naming the session");
    expect(cloudRecord(root).outcome).toBe("fire-unknown");
  });

  it("names the other documented errors, and refuses an oversized payload without sending it", async () => {
    expect(fireError(400, { error: { type: "invalid_request_error", message: "paused" } })).toBe(`the routine rejected the request (400 invalid_request_error: paused); a paused routine, a payload over ${MAX_TEXT} characters or an unsupported anthropic-version all answer 400`);
    expect(fireError(403, null)).toBe("the account may not fire routines (403)");
    expect(fireError(404, null)).toBe("no routine at JIG_ROUTINE_FIRE_URL (404)");
    expect(fireError(429, null, "soon")).toContain("retry after the window resets");
    let sent = 0;
    const counting = (async () => {
      sent++;
      return new Response("{}");
    }) as typeof fetch;
    expect(await fireRoutine({ url: "https://x/fire", token: "t", text: "x".repeat(MAX_TEXT + 1) }, { fetch: counting })).toEqual(expect.objectContaining({ ok: false, error: `the payload is ${MAX_TEXT + 1} characters; the routine takes at most ${MAX_TEXT}` }));
    expect(sent).toBe(0);
  });

  it("checks the fire URL, the token and the tracking issue before it hands anything over", async () => {
    expect(fireUrl("https://api.anthropic.com/v1/claude_code/routines/trig_01X/fire")).toBe("https://api.anthropic.com/v1/claude_code/routines/trig_01X/fire");
    expect(() => fireUrl("http://api.anthropic.com/v1/claude_code/routines/trig_01X/fire")).toThrow("must be an https URL");
    expect(() => fireUrl("https://api.anthropic.com/v1/claude_code/routines/trig_01X")).toThrow("must end in /fire");
    expect(() => fireUrl(undefined)).toThrow("not set to a URL");
    const root = planRoot();
    const gh = fakeGh();
    const before = server.calls.length;
    expect((await fire(server, root, gh, withPrepared(root), { JIG_ROUTINE_TOKEN: "" })).err).toContain("JIG_ROUTINE_TOKEN is not set");
    expect((await fire(server, root, gh, withPrepared(root), { JIG_ROUTINE_FIRE_URL: "" })).err).toContain("JIG_ROUTINE_FIRE_URL is not set to a URL");
    commitPlan(root, "# Plan: no issue\n");
    expect((await fire(server, root, gh, withPrepared(root))).err).toContain("docs/plans/demo.md on dev names no **Issue**: #<n>");
    expect((await fire(server, planRoot(), gh, ["--branch", "anvil/demo-s4"])).err).toContain("is not Step 3's worker branch anvil/demo-s3");
    expect(server.calls.length).toBe(before);
    expect(gh.calls).toEqual([]);
  });

  it("reads the issue from the base's plan, not the start ref's", async () => {
    const root = planRoot();
    commitPlan(root, "# Implementation Plan: Demo\n\n**Slug**: demo | **Issue**: #7 | **Branch**: `forge/demo`\n", { base: false });
    server.replies.push(ok);
    const gh = fakeGh({ comments: () => [comment(1, status({}))], heads: () => HEAD });
    const res = await fire(server, root, gh);
    expect(res.code, res.err).toBe(0);
    expect(gh.calls.find(c => c.args.includes("--paginate"))?.args[2]).toMatch(/^repos\/o\/r\/issues\/42\/comments\?/);
    expect(cloudRecord(root).issue).toBe(42);

    const before = server.calls.length;
    const refused = fakeGh();
    sh(root, ["update-ref", "-d", "refs/remotes/origin/dev"]);
    const unread = await fire(server, root, refused, withPrepared(root));
    expect(unread.code).toBe(2);
    expect(unread.err).toContain("the tracking issue is read from the base's plan, and docs/plans/demo.md cannot be read at refs/remotes/origin/dev");
    sh(root, ["update-ref", "refs/remotes/origin/dev", "HEAD~1"]);
    sh(root, ["checkout", "-q", "--detach", "HEAD~1"]);
    commitPlan(root, "# Plan: no issue\n");
    sh(root, ["checkout", "-q", "main"]);
    expect((await fire(server, root, refused, withPrepared(root))).err).toContain("docs/plans/demo.md on dev names no **Issue**: #<n>");
    expect(server.calls.length).toBe(before);
    expect(refused.calls).toEqual([]);

    sh(root, ["update-ref", "-d", "refs/remotes/origin/dev"]);
    server.replies.push(ok);
    const named = fakeGh({ comments: () => [comment(1, status({}))], heads: () => HEAD });
    expect((await fire(server, root, named, ["--issue", "9"])).code).toBe(0);
    expect(named.calls.find(c => c.args.includes("--paginate"))?.args[2]).toMatch(/^repos\/o\/r\/issues\/9\/comments\?/);
    expect(cloudRecord(root).issue).toBe(9);
  });
});

describe("dispatch-cloud.mjs polling", () => {
  const server = fireServer();
  beforeAll(() => server.start());
  afterAll(() => server.stop());
  const ok = { status: 200, body: { type: "routine_fire", claude_code_session_id: "session_01P", claude_code_session_url: "https://claude.ai/code/session_01P" } };

  it("resolves BLOCKED from the worker's signed status, ignoring other runs', other steps', forged and malformed ones", async () => {
    const root = planRoot();
    server.replies.push(ok);
    const forged = status({}).replace(/"sig":"[0-9a-f]{64}"/, `"sig":"${"0".repeat(64)}"`);
    const others = [
      comment(1, status({}, "f".repeat(64)), 50),
      comment(2, status({}).replace("jig:step 3 -->", "jig:step 4 -->"), 51),
      comment(3, "<!-- jig:step 3 -->\n<!-- jig:status {not json} -->", 52),
      comment(4, forged, 54),
      comment(5, "Step 3 looks DONE to me", 53),
    ];
    const gh = fakeGh({ comments: n => (n < 2 ? others : [...others, comment(6, status({ status: "BLOCKED", head: null, dod: null, problems: ["merging origin/dev conflicts in package.json"] }), 40)]), heads: () => HEAD });
    const res = await fire(server, root, gh, ["--format=verdict", ...withPrepared(root)]);
    expect(res.code).toBe(1);
    expect(res.out).toBe("CLOUD_BLOCKED");
    expect(gh.polls).toBe(3);
    const record = dodRecord(root);
    expect(record.termination).toEqual(expect.objectContaining({ decision: "blocked", problems: ["merging origin/dev conflicts in package.json"] }));
    expect(record.cloud.head).toBeNull();
    expect(notSucceeded(3, { 3: "cloud: failure" }, record)).toContain("its record says `blocked`: merging origin/dev conflicts in package.json");
    expect(cloudRecord(root).prepared_deleted).toBe(true);
  });

  it("times out at the deadline when no status comes, keeps polling through a failed read, and still deletes the hand-over", async () => {
    const root = planRoot();
    server.replies.push(ok);
    const gh = fakeGh({ comments: () => [], listFails: n => n === 3 });
    const res = await fire(server, root, gh, ["--format=verdict", ...withPrepared(root)]);
    expect(res.code).toBe(1);
    expect(res.out).toBe("CLOUD_TIMEOUT");
    expect(gh.polls).toBe(31);
    const record = dodRecord(root);
    expect(record.termination.decision).toBe("timeout");
    expect(record.termination.problems[0]).toBe("no status comment for Step 3 on #42 by the deadline (last: reading #42's comments failed: HTTP 502: Bad Gateway)");
    expect(res.err).toContain("Step 3 ended CLOUD_TIMEOUT");
    expect(gh.deleted).toEqual([`repos/o/r/git/refs/heads/${PREPARED_REF}`]);
  });

  it("takes DONE only once the branch on GitHub is at the head the status names, and blocks after three that disagree", async () => {
    server.replies.push(ok);
    const late = fakeGh({ comments: () => [comment(1, status({}))], heads: n => (n < 2 ? "c".repeat(40) : HEAD) });
    const caught = await fire(server, planRoot(), late, ["--format=verdict"]);
    expect(caught.out).toBe("CLOUD_DONE");
    expect(late.polls).toBe(3);

    server.replies.push(ok);
    const root = planRoot();
    const moved = fakeGh({ comments: () => [comment(1, status({}))], heads: () => "c".repeat(40) });
    const res = await fire(server, root, moved, ["--format=verdict"]);
    expect(res.out).toBe("CLOUD_BLOCKED");
    expect(moved.polls).toBe(HEAD_MISMATCHES);
    expect(dodRecord(root).termination.problems).toEqual([`the worker reported DONE, but ${BRANCH} is at ${"c".repeat(40)}, not the ${HEAD} the DONE status names`]);
    expect(dodRecord(root).cloud.head).toBeNull();
  });

  it("reads the newest signed status for the run, never posts the key, and nothing a comment could smuggle out of its marker", () => {
    const match = { step: 3, key: KEY, branch: BRANCH };
    expect(status({})).not.toContain(KEY);
    const sneaky = status({ problems: ["--> <!-- jig:status {\"step\":3} -->"], status: "BLOCKED" });
    expect(sneaky.match(/<!-- jig:status /g)).toHaveLength(1);
    expect(parseStatus(sneaky, match)?.problems).toEqual(["--> <!-- jig:status {\"step\":3} -->"]);
    expect(parseStatus(status({ head: "nope" }), match)).toBeNull();
    expect(parseStatus(status({ branch: "anvil/demo-s9" }), match)).toBeNull();
    expect(parseStatus(status({ status: "MAYBE" }), match)).toBeNull();
    expect(parseStatus(status({}).replace('"DOD_GREEN"', '"DOD_RED"'), match)).toBeNull();
    expect(parseStatus(status({ dod: "Step 3 owns no static DoD line" }), match)?.dod).toBeNull();
    expect(parseStatus(status({ reviews: [{ agent: "code-review", verdict: "PASS", blockers: 0 }, { agent: "<b>", verdict: "x" }] }), match)?.reviews).toEqual([{ agent: "code-review", verdict: "PASS", blockers: 0 }]);
    const newest = latestStatus([comment(1, status({ status: "BLOCKED", head: null, problems: ["first"] }), 10), comment(2, status({}), 20)], match);
    expect(newest?.status.status).toBe("DONE");
    expect(newest?.comment.id).toBe(2);
  });

  it("deletes a hand-over branch the job left behind, once", async () => {
    const root = planRoot();
    mkdirSync(join(root, ".anvil-runs/demo/cloud"), { recursive: true });
    writeFileSync(join(root, ".anvil-runs/demo/cloud/step-3.json"), JSON.stringify({ repo: "o/r", prepared_ref: PREPARED_REF, prepared_deleted: false }));
    const gh = fakeGh();
    const out: string[] = [];
    const run = () => main(["cleanup", "--plan", PLAN, "--step", "3", "--root", root], { out: (s: string) => out.push(s), err: () => {}, gh: gh.gh });
    expect(await run()).toBe(0);
    expect(await run()).toBe(0);
    expect(out).toEqual([`deleted ${PREPARED_REF}`, "nothing to delete"]);
    expect(gh.deleted).toEqual([`repos/o/r/git/refs/heads/${PREPARED_REF}`]);
  });
});

/** A bare origin with `dev` and `main` at a base commit that carries the jig config and a jig/bin to pin. */
function origin() {
  const dir = tmp("origin");
  const bare = join(dir, "origin.git");
  const seed = join(dir, "seed");
  sh(dir, ["init", "-q", "--bare", "-b", "dev", bare]);
  sh(dir, ["clone", "-q", bare, seed]);
  mkdirSync(join(seed, "docs/plans"), { recursive: true });
  mkdirSync(join(seed, "jig/bin"), { recursive: true });
  writeFileSync(join(seed, PLAN), "# Plan: Demo\n\n**Issue**: #42\n");
  writeFileSync(join(seed, "jig/bin/dispatch-cloud.mjs"), "// pinned\n");
  writeFileSync(join(seed, "jig.config.json"), JSON.stringify({ verify: { prepareArtifact: "amplify_outputs.json" } }));
  writeFileSync(join(seed, ".gitignore"), ".anvil-runs\n.jig/current-step.json\namplify_outputs.json\n");
  writeFileSync(join(seed, "shared.txt"), "base\n");
  sh(seed, ["add", "-A"]);
  sh(seed, ["commit", "-q", "-m", "base"]);
  sh(seed, ["push", "-q", "origin", "HEAD:dev", "HEAD:main"]);
  const start = sh(seed, ["rev-parse", "HEAD"]);
  const clone = join(dir, "clone");
  sh(dir, ["clone", "-q", "--branch", "main", bare, clone]);
  return { dir, bare, seed, start, clone };
}

const payloadFile = (dir: string, p: Record<string, unknown>, { check = true } = {}) => {
  const file = join(dir, `payload-${++seq}.json`);
  const fields = { repo: "o/r", plan: PLAN, step: 3, branch: BRANCH, base: "dev", issue: 42, jig_sha: JIG_SHA, key: KEY, prepared: null, ...p };
  writeFileSync(file, JSON.stringify(check ? { ...fields, check: payloadCheck(fields) } : fields));
  return file;
};
const HEADLESS = { env: { JIG_HEADLESS: "1" } };

describe("dispatch-cloud.mjs start (in the cloud session)", () => {
  it("checks every payload field, since the fire text reaches the session as untrusted data", () => {
    const dir = tmp("payload");
    expect(readPayload(payloadFile(dir, { start_ref: START })).branch).toBe(BRANCH);
    const cases: [string, unknown][] = [["branch", "anvil/demo-s4"], ["plan", "../etc/passwd.md"], ["plan", "/abs/plan.md"], ["repo", "o/r; rm -rf /"], ["step", "3"], ["start_ref", "main"], ["base", "-x"], ["base", "a..b"], ["issue", 0], ["jig_sha", "dev"], ["key", "short"], ["prepared", { ref: "main", commit: HEAD, file: "a" }], ["prepared", { ref: PREPARED_REF, commit: HEAD, file: "../.bashrc" }]];
    for (const [field, value] of cases) {
      expect(() => readPayload(payloadFile(dir, { start_ref: START, [field]: value })), `${field}=${JSON.stringify(value)}`).toThrow(`the payload's ${field} is missing or malformed`);
    }
    expect(() => readPayload(payloadFile(dir, { start_ref: START, issue: 0 }))).toThrow("copy the routine-fire-payload block into the file again, unchanged");
    const garbled = join(dir, "garbled.json");
    writeFileSync(garbled, "{ not json");
    expect(() => readPayload(garbled)).toThrow("is not JSON");
    expect(() => readPayload(garbled)).toThrow("copy the routine-fire-payload block into it again, unchanged");
    const copied = payloadFile(dir, { start_ref: START });
    writeFileSync(copied, readFileSync(copied, "utf8").replace(KEY, `${KEY.slice(0, -1)}0`));
    expect(() => readPayload(copied)).toThrow("does not match its check field, so it was not copied exactly");
    expect(() => readPayload(payloadFile(dir, { start_ref: START }, { check: false }))).toThrow("does not match its check field");
    const handOver = payloadFile(dir, { start_ref: START, prepared: { ref: PREPARED_REF, commit: HEAD, file: "amplify_outputs.json" } });
    writeFileSync(handOver, readFileSync(handOver, "utf8").replace(HEAD, JIG_SHA));
    expect(() => readPayload(handOver)).toThrow("does not match its check field");
  });

  it("writes the step file first, checks out the worker branch at the wave's start, merges the base, pins jig/bin and takes the hand-over", () => {
    const { seed, start, clone, dir } = origin();
    writeFileSync(join(seed, "later.txt"), "on dev\n");
    sh(seed, ["add", "-A"]);
    sh(seed, ["commit", "-q", "-m", "dev moved"]);
    sh(seed, ["push", "-q", "origin", "HEAD:dev"]);
    sh(seed, ["checkout", "-q", "--orphan", "handover"]);
    sh(seed, ["rm", "-rqf", "."]);
    writeFileSync(join(seed, "amplify_outputs.json"), '{"version":"1.4"}');
    sh(seed, ["add", "-f", "amplify_outputs.json"]);
    sh(seed, ["commit", "-q", "-m", "hand-over"]);
    const commit = sh(seed, ["rev-parse", "HEAD"]);
    sh(seed, ["push", "-q", "origin", `HEAD:refs/heads/${PREPARED_REF}`]);
    const pin = join(dir, "pin");
    const payload = (p: Record<string, unknown>) => readPayload(payloadFile(dir, { start_ref: start, jig_sha: start, ...p }));
    const report = startStep({ root: clone, pinDir: pin, payload: payload({ prepared: { ref: PREPARED_REF, commit, file: "amplify_outputs.json" } }) }, HEADLESS);
    expect(report).toEqual(expect.objectContaining({ ready: true, stepFile: ".jig/current-step.json", checkout: "new", base: "merged", prepared: "amplify_outputs.json", pinned: join(pin, "jig/bin"), problem: null }));
    expect(JSON.parse(readFileSync(join(clone, ".jig/current-step.json"), "utf8"))).toEqual({ plan: PLAN, step: 3 });
    expect(sh(clone, ["symbolic-ref", "--short", "HEAD"])).toBe(BRANCH);
    expect(readFileSync(join(clone, "later.txt"), "utf8")).toBe("on dev\n");
    expect(readFileSync(join(clone, ".git/info/attributes"), "utf8").split("\n")).toContain(".claude/agent-memory/** merge=union");
    expect(readFileSync(join(clone, "amplify_outputs.json"), "utf8")).toBe('{"version":"1.4"}');
    expect(readFileSync(join(pin, "jig/bin/dispatch-cloud.mjs"), "utf8")).toBe("// pinned\n");
    expect(sh(clone, ["status", "--porcelain"])).toBe("");
    expect(startStep({ root: clone, pinDir: pin, payload: payload({ prepared: { ref: PREPARED_REF, commit: HEAD, file: "amplify_outputs.json" } }) }, HEADLESS).checkout).toBe("rerun");
    rmSync(join(clone, "amplify_outputs.json"));
    expect(() => startStep({ root: clone, pinDir: pin, payload: payload({ prepared: { ref: PREPARED_REF, commit: HEAD, file: "amplify_outputs.json" } }) }, HEADLESS)).toThrow(`${PREPARED_REF} is at ${commit}, not the commit ${HEAD} the payload names`);
    expect(() => startStep({ root: clone, pinDir: pin, payload: payload({ prepared: { ref: PREPARED_REF, commit, file: "jig.config.json" } }) }, HEADLESS)).toThrow("but jig.config.json verify.prepareArtifact names amplify_outputs.json");
    expect(() => startStep({ root: clone, pinDir: pin, payload: payload({ step: 4, branch: "anvil/demo-s4" }) }, HEADLESS)).toThrow(".jig/current-step.json already names");
  });

  it("is safe to run again: a second run leaves the branch, its commits and its uncommitted work alone", () => {
    const { seed, start, clone, dir } = origin();
    const payload = readPayload(payloadFile(dir, { start_ref: start, jig_sha: start }));
    startStep({ root: clone, pinDir: join(dir, "pin"), payload }, HEADLESS);
    writeFileSync(join(clone, "work.txt"), "kept\n");
    sh(clone, ["add", "-A"]);
    sh(clone, ["commit", "-q", "-m", "work"]);
    const work = sh(clone, ["rev-parse", "HEAD"]);
    writeFileSync(join(clone, "shared.txt"), "editing\n");
    writeFileSync(join(seed, "later.txt"), "on dev\n");
    sh(seed, ["add", "-A"]);
    sh(seed, ["commit", "-q", "-m", "dev moved"]);
    sh(seed, ["push", "-q", "origin", "HEAD:dev"]);
    const again = startStep({ root: clone, pinDir: join(dir, "pin"), payload }, HEADLESS);
    expect(again).toEqual(expect.objectContaining({ ready: true, checkout: "rerun", head: work, base: null }));
    expect(readFileSync(join(clone, "work.txt"), "utf8")).toBe("kept\n");
    expect(readFileSync(join(clone, "shared.txt"), "utf8")).toBe("editing\n");
    expect(existsSync(join(clone, "later.txt"))).toBe(false);
  });

  it("does not merge a base that changes .github/workflows/, on the first run, a rerun or DONE, and refuses a tracked hand-over file", async () => {
    const { seed, start, clone, dir } = origin();
    mkdirSync(join(seed, ".github/workflows"), { recursive: true });
    writeFileSync(join(seed, ".github/workflows/ci.yml"), "on: push\n");
    sh(seed, ["add", "-A"]);
    sh(seed, ["commit", "-q", "-m", "workflow"]);
    sh(seed, ["push", "-q", "origin", "HEAD:dev"]);
    const report = startStep({ root: clone, pinDir: join(dir, "pin"), payload: readPayload(payloadFile(dir, { start_ref: start, jig_sha: start })) }, HEADLESS);
    expect(report).toEqual(expect.objectContaining({ ready: true, base: "skipped: it changes .github/workflows/" }));
    expect(existsSync(join(clone, ".github/workflows/ci.yml"))).toBe(false);
    const payload = readPayload(payloadFile(dir, { start_ref: start, jig_sha: start }));
    expect(startStep({ root: clone, pinDir: join(dir, "pin"), payload }, HEADLESS)).toEqual(expect.objectContaining({ ready: true, checkout: "rerun", base: "skipped: it changes .github/workflows/" }));
    writeFileSync(join(clone, "work.txt"), "done\n");
    sh(clone, ["add", "-A"]);
    sh(clone, ["commit", "-q", "-m", "step 3"]);
    expect((await postStatus({ root: clone, payload }, { gh: fakeGh().gh, gate: async () => ({ ok: true, problems: [], dod: { verdict: "DOD_GREEN", graded: 1 }, reviews: [] }) })).status).toBe("DONE");

    const tracked = origin();
    writeFileSync(join(tracked.seed, "amplify_outputs.json"), "{}");
    sh(tracked.seed, ["add", "-f", "amplify_outputs.json"]);
    sh(tracked.seed, ["commit", "-q", "-m", "tracked outputs"]);
    sh(tracked.seed, ["push", "-q", "origin", "HEAD:dev", "HEAD:main"]);
    const head = sh(tracked.seed, ["rev-parse", "HEAD"]);
    expect(() => startStep({ root: tracked.clone, pinDir: join(tracked.dir, "pin"), payload: readPayload(payloadFile(tracked.dir, { start_ref: head, jig_sha: head, prepared: { ref: PREPARED_REF, commit: HEAD, file: "amplify_outputs.json" } })) }, HEADLESS)).toThrow("amplify_outputs.json is tracked");
  });

  it("resumes an earlier attempt's branch with a newer wave start merged in, on a single-branch clone too", () => {
    const { seed, start, dir, bare } = origin();
    sh(seed, ["checkout", "-q", "-b", "attempt"]);
    writeFileSync(join(seed, "attempt.txt"), "worker\n");
    sh(seed, ["add", "-A"]);
    sh(seed, ["commit", "-q", "-m", "attempt"]);
    sh(seed, ["push", "-q", "origin", `HEAD:${BRANCH}`]);
    sh(seed, ["checkout", "-q", "-b", "integration", start]);
    writeFileSync(join(seed, "integrated.txt"), "an earlier wave\n");
    sh(seed, ["add", "-A"]);
    sh(seed, ["commit", "-q", "-m", "integrated"]);
    sh(seed, ["push", "-q", "origin", "HEAD:anvil/demo"]);
    const wave = sh(seed, ["rev-parse", "HEAD"]);
    const single = join(dir, "single");
    sh(dir, ["clone", "-q", "--single-branch", "--branch", "main", bare, single]);
    const report = startStep({ root: single, pinDir: join(dir, "pin"), payload: readPayload(payloadFile(dir, { start_ref: wave, jig_sha: start })) }, HEADLESS);
    expect(report).toEqual(expect.objectContaining({ ready: true, checkout: "origin", startMerged: true, base: "current" }));
    expect(readFileSync(join(single, "attempt.txt"), "utf8")).toBe("worker\n");
    expect(readFileSync(join(single, "integrated.txt"), "utf8")).toBe("an earlier wave\n");
  });

  it("gives a reused branch the start's plan back", () => {
    const plan = [
      "# Plan: Demo", "", "**Issue**: #42", "", "## Definition of Done", "", "- [ ] value: `echo 1` ⇒ `1` — one · step 3", "",
      "## Phased steps", "", "### Step 3 — Ship it", "- **Files**: `a.txt`", "- **Depends on**: none", "- **Changes**: ship it.", "",
      "## Residuals", "", "## Autonomous Decisions (taken during unattended implementation)", "",
    ].join("\n");
    type Setup = { merge: boolean; local: boolean; attempt?: (seed: string) => void; wave?: (seed: string) => void; dev?: (seed: string) => void; tipMergesWave?: boolean };
    const commitAll = (dir: string, message: string) => {
      sh(dir, ["add", "-A"]);
      sh(dir, ["commit", "-q", "-m", message]);
    };
    const edit = (dir: string, from: string, to: string) => writeFileSync(join(dir, PLAN), readFileSync(join(dir, PLAN), "utf8").replace(from, to));
    const reused = (change: (text: string) => string, o: Setup) => {
      const { seed, clone, dir, start } = origin();
      writeFileSync(join(seed, PLAN), plan);
      commitAll(seed, "the plan");
      sh(seed, ["push", "-q", "origin", "HEAD:dev", "HEAD:main"]);
      const planned = sh(seed, ["rev-parse", "HEAD"]);
      sh(seed, ["checkout", "-q", "-b", "attempt"]);
      writeFileSync(join(seed, PLAN), change(plan));
      writeFileSync(join(seed, "attempt.txt"), "worker\n");
      commitAll(seed, "attempt");
      o.attempt?.(seed);
      sh(seed, ["push", "-q", "origin", `HEAD:${BRANCH}`]);
      let attempt = sh(seed, ["rev-parse", "HEAD"]);
      let wave = planned;
      if (o.merge) {
        sh(seed, ["checkout", "-q", "-b", "integration", planned]);
        writeFileSync(join(seed, "integrated.txt"), "an earlier wave\n");
        o.wave?.(seed);
        commitAll(seed, "integrated");
        sh(seed, ["push", "-q", "origin", "HEAD:anvil/demo"]);
        wave = sh(seed, ["rev-parse", "HEAD"]);
      }
      if (o.tipMergesWave) {
        sh(seed, ["checkout", "-q", "attempt"]);
        sh(seed, ["merge", "-q", "--no-ff", "--no-edit", wave]);
        sh(seed, ["push", "-q", "origin", `HEAD:${BRANCH}`]);
        attempt = sh(seed, ["rev-parse", "HEAD"]);
      }
      if (o.dev) {
        sh(seed, ["checkout", "-q", "dev"]);
        o.dev(seed);
        commitAll(seed, "dev moved");
        sh(seed, ["push", "-q", "origin", "HEAD:dev"]);
      }
      if (o.local) sh(clone, ["fetch", "-q", "origin", `${BRANCH}:${BRANCH}`]);
      const report = startStep({ root: clone, pinDir: join(dir, "pin"), payload: readPayload(payloadFile(dir, { start_ref: wave, jig_sha: start })) }, HEADLESS);
      const parents = sh(clone, ["rev-list", "--parents", "-n", "1", "HEAD"]).split(" ").slice(1);
      return { report, clone, wave, attempt, parents, text: readFileSync(join(clone, PLAN), "utf8"), clean: sh(clone, ["status", "--porcelain"]), subject: sh(clone, ["log", "-1", "--format=%s"]), kept: readFileSync(join(clone, "attempt.txt"), "utf8") };
    };
    const editDod = (text: string) => text.replace("`echo 1` ⇒ `1`", "`echo 2` ⇒ `2`");
    const alone = `start: give ${BRANCH} the plan of the wave's start back`;

    const merged = reused(editDod, { merge: true, local: false });
    expect(merged.report).toEqual(expect.objectContaining({ ready: true, checkout: "origin", startMerged: true, base: "current", planRestored: ["## Definition of Done"] }));
    expect(merged.text).toBe(plan);
    expect(merged.parents).toEqual([merged.attempt, merged.wave]);
    expect(merged.subject).toMatch(/^Merge /);
    expect([merged.clean, merged.kept]).toEqual(["", "worker\n"]);

    const ancestor = reused(editDod, { merge: false, local: true });
    expect(ancestor.report).toEqual(expect.objectContaining({ ready: true, checkout: "local", startMerged: false, base: "current", planRestored: ["## Definition of Done"] }));
    expect(ancestor.text).toBe(plan);
    expect(ancestor.parents).toEqual([ancestor.attempt]);
    expect(ancestor.subject).toBe(alone);
    expect([ancestor.clean, ancestor.kept]).toEqual(["", "worker\n"]);

    const tipMerge = reused(editDod, { merge: false, local: false, attempt: seed => {
      sh(seed, ["checkout", "-q", "-b", "side", "HEAD~1"]);
      writeFileSync(join(seed, "side.txt"), "side\n");
      commitAll(seed, "side");
      sh(seed, ["checkout", "-q", "attempt"]);
      sh(seed, ["merge", "-q", "--no-ff", "--no-edit", "side"]);
    } });
    expect(tipMerge.report).toEqual(expect.objectContaining({ ready: true, startMerged: false, planRestored: ["## Definition of Done"] }));
    expect([tipMerge.parents, tipMerge.subject, tipMerge.text]).toEqual([[tipMerge.attempt], alone, plan]);

    const startMerge = reused(editDod, { merge: true, local: false, tipMergesWave: true });
    expect(startMerge.report).toEqual(expect.objectContaining({ ready: true, startMerged: false, planRestored: ["## Definition of Done"] }));
    expect([startMerge.parents, startMerge.subject, startMerge.text]).toEqual([[startMerge.attempt], alone, plan]);

    const baseMoved = reused(editDod, { merge: true, local: false, wave: seed => edit(seed, "## Residuals\n", "## Residuals\n\n- **(→ Step 4)** from the wave.\n"), dev: seed => edit(seed, "**Issue**: #42", "**Issue**: #42 | **Status**: from dev") });
    expect(baseMoved.report).toEqual(expect.objectContaining({ ready: true, startMerged: true, base: "merged", planRestored: ["## Definition of Done"] }));
    expect(baseMoved.text).toBe(plan.replace("**Issue**: #42", "**Issue**: #42 | **Status**: from dev").replace("## Residuals\n", "## Residuals\n\n- **(→ Step 4)** from the wave.\n"));

    const conflict = reused(editDod, { merge: true, local: true, attempt: seed => {
      writeFileSync(join(seed, "shared.txt"), "worker\n");
      commitAll(seed, "attempt edits shared");
    }, wave: seed => writeFileSync(join(seed, "shared.txt"), "an earlier wave\n") });
    expect(conflict.report).toEqual(expect.objectContaining({ ready: false, startMerged: false, planRestored: ["## Definition of Done"], problem: expect.stringContaining("conflicts in shared.txt") }));
    expect([conflict.parents, conflict.subject, conflict.text, conflict.clean]).toEqual([[conflict.attempt], alone, plan, ""]);
    spawnSync("git", ["merge", "-q", conflict.wave], { cwd: conflict.clone, env: GIT_ENV });
    expect(sh(conflict.clone, ["diff", "--name-only", "--diff-filter=U"])).toBe("shared.txt");
    writeFileSync(join(conflict.clone, "shared.txt"), "settled\n");
    sh(conflict.clone, ["commit", "-qam", "settle the start"]);
    expect(readFileSync(join(conflict.clone, PLAN), "utf8")).toBe(plan);

    const contract = reused(text => text.replace("- **Depends on**: none", "- **Depends on**: Step 1").replace("## Residuals\n", "## Residuals\n\n- **(→ Step 4)** later.\n"), { merge: true, local: true });
    expect(contract.report).toEqual(expect.objectContaining({ checkout: "local", planRestored: ["## Residuals", "## Phased steps (a heading, Depends on or Files)"] }));
    expect(contract.text).toBe(plan);

    const stamped = reused(text => text.replace("### Step 3 — Ship it", "### Step 3 — Ship it ✅ DONE (2026-11-24)"), { merge: false, local: false });
    expect([stamped.report.planRestored, stamped.text]).toEqual([["### Step headings (✅ DONE)"], plan]);
    const gone = reused(text => text, { merge: true, local: false, attempt: seed => {
      sh(seed, ["rm", "-q", PLAN]);
      commitAll(seed, "attempt drops the plan");
    } });
    expect([gone.report.planRestored, gone.text, gone.clean]).toEqual([["file (it is gone or no longer a regular file)"], plan, ""]);

    const body = reused(text => text.replace("ship it.", "ship it twice."), { merge: true, local: false });
    expect(body.report).toEqual(expect.objectContaining({ ready: true, startMerged: true, planRestored: null }));
    expect(body.text).toBe(plan.replace("ship it.", "ship it twice."));
    expect(body.parents).toEqual([body.attempt, body.wave]);
  }, 60_000);

  it("reports a conflict with the base, a missing base and a session without JIG_HEADLESS as problems, not as ready", async () => {
    const { seed, start, clone, dir } = origin();
    sh(seed, ["checkout", "-q", "-b", "attempt"]);
    writeFileSync(join(seed, "shared.txt"), "worker\n");
    sh(seed, ["commit", "-q", "-am", "attempt"]);
    sh(seed, ["push", "-q", "origin", `HEAD:${BRANCH}`]);
    sh(seed, ["checkout", "-q", "dev"]);
    writeFileSync(join(seed, "shared.txt"), "base moved\n");
    sh(seed, ["commit", "-q", "-am", "dev moved"]);
    sh(seed, ["push", "-q", "origin", "HEAD:dev"]);
    const out: string[] = [];
    const err: string[] = [];
    const file = payloadFile(dir, { start_ref: start, jig_sha: start });
    const code = await main(["start", "--payload", file, "--root", clone, "--pin-dir", join(dir, "pin"), "--format=verdict"], { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: { JIG_HEADLESS: "1" } });
    expect(code).toBe(1);
    expect(out).toEqual(["CLOUD_BLOCKED"]);
    expect(err.join("\n")).toContain("merging origin/dev into the worker branch conflicts in shared.txt");
    expect(err.join("\n")).toContain('status --payload <file> --blocked "<reason>"');
    expect(readFileSync(join(clone, "shared.txt"), "utf8")).toBe("worker\n");
    expect(sh(clone, ["status", "--porcelain"])).toBe("");

    const payload = readPayload(file);
    const rerun = startStep({ root: clone, pinDir: join(dir, "pin"), payload }, HEADLESS);
    expect(rerun).toEqual(expect.objectContaining({ ready: false, checkout: "rerun", problem: `origin/dev is not merged into ${BRANCH}; merge it (git --no-replace-objects --attr-source=${payload.jig_sha} -c core.attributesFile=/dev/null -c merge.default=text merge origin/dev), settle any conflict, commit, and run start again` }));
    spawnSync("git", ["merge", "-q", "origin/dev"], { cwd: clone, env: GIT_ENV });
    writeFileSync(join(clone, "shared.txt"), "settled\n");
    sh(clone, ["commit", "-qam", "settle the base"]);
    expect(startStep({ root: clone, pinDir: join(dir, "pin"), payload }, HEADLESS)).toEqual(expect.objectContaining({ ready: true, checkout: "rerun", problem: null }));

    const other = origin();
    expect(startStep({ root: other.clone, pinDir: join(other.dir, "pin"), payload: readPayload(payloadFile(dir, { start_ref: other.start, jig_sha: other.start, base: "staging" })) }, HEADLESS)).toEqual(expect.objectContaining({ ready: false, fatal: true, problem: "origin has no branch staging to merge before the step" }));
    expect(existsSync(join(other.dir, "pin/jig/bin/dispatch-cloud.mjs"))).toBe(true);
  });

  it("reports a wave start that conflicts with an earlier attempt, on the first run and on a rerun", () => {
    const { seed, start, clone, dir } = origin();
    sh(seed, ["checkout", "-q", "-b", "attempt"]);
    writeFileSync(join(seed, "shared.txt"), "worker\n");
    sh(seed, ["commit", "-q", "-am", "attempt"]);
    sh(seed, ["push", "-q", "origin", `HEAD:${BRANCH}`]);
    sh(seed, ["checkout", "-q", "-b", "integration", start]);
    writeFileSync(join(seed, "shared.txt"), "an earlier wave\n");
    sh(seed, ["commit", "-q", "-am", "integrated"]);
    sh(seed, ["push", "-q", "origin", "HEAD:anvil/demo"]);
    const wave = sh(seed, ["rev-parse", "HEAD"]);
    const payload = readPayload(payloadFile(dir, { start_ref: wave, jig_sha: start }));
    expect(startStep({ root: clone, pinDir: join(dir, "pin"), payload }, HEADLESS).problem).toBe(`merging the wave's start ${wave} into the worker branch conflicts in shared.txt; settle it only with git --no-replace-objects --attr-source=${payload.jig_sha} -c core.attributesFile=/dev/null -c merge.default=text merge ${wave}`);
    expect(startStep({ root: clone, pinDir: join(dir, "pin"), payload }, HEADLESS)).toEqual(expect.objectContaining({ ready: false, checkout: "rerun", problem: `the wave's start ${wave} is not merged into ${BRANCH}; merge it (git --no-replace-objects --attr-source=${payload.jig_sha} -c core.attributesFile=/dev/null -c merge.default=text merge ${wave}), settle any conflict, commit, and run start again` }));
  });

  it("posts BLOCKED itself for a session without JIG_HEADLESS, after pinning, and leaves git alone", async () => {
    const { start, clone, dir } = origin();
    const gh = fakeGh();
    const err: string[] = [];
    const code = await main(["start", "--payload", payloadFile(dir, { start_ref: start, jig_sha: start }), "--root", clone, "--pin-dir", join(dir, "pin")], { out: () => {}, err: (s: string) => err.push(s), env: {}, gh: gh.gh });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("posted a BLOCKED status for the step");
    expect(parseStatus(gh.posted[0].body, { step: 3, key: KEY, branch: BRANCH })?.problems[0]).toContain("JIG_HEADLESS is not 1 in this session");
    expect(existsSync(join(clone, ".jig/current-step.json"))).toBe(true);
    expect(existsSync(join(dir, "pin/jig/bin/dispatch-cloud.mjs"))).toBe(true);
    expect(sh(clone, ["symbolic-ref", "--short", "HEAD"])).toBe("main");
  });

  it("posts BLOCKED itself when it fails, so the poller is not left waiting", async () => {
    const { start, clone, dir } = origin();
    const gh = fakeGh();
    const err: string[] = [];
    const code = await main(["start", "--payload", payloadFile(dir, { start_ref: start, jig_sha: "9".repeat(40) }), "--root", clone, "--pin-dir", join(dir, "pin")], { out: () => {}, err: (s: string) => err.push(s), env: { JIG_HEADLESS: "1" }, gh: gh.gh });
    expect(code).toBe(2);
    expect(err.join("\n")).toContain(`fetching the pinned jig commit ${"9".repeat(40)} failed`);
    expect(gh.posted.map(p => p.path)).toEqual(["repos/o/r/issues/42/comments"]);
    const posted = parseStatus(gh.posted[0].body, { step: 3, key: KEY, branch: BRANCH });
    expect(posted?.status).toBe("BLOCKED");
    expect(posted?.problems[0]).toContain("start failed: fetching the pinned jig commit");
  });

  it("checks out an existing local branch without resetting it, and posts nothing when a later run fails", async () => {
    const { start, clone, dir } = origin();
    const file = payloadFile(dir, { start_ref: start, jig_sha: start });
    startStep({ root: clone, pinDir: join(dir, "pin"), payload: readPayload(file) }, HEADLESS);
    writeFileSync(join(clone, "work.txt"), "kept\n");
    sh(clone, ["add", "-A"]);
    sh(clone, ["commit", "-q", "-m", "work"]);
    const work = sh(clone, ["rev-parse", "HEAD"]);
    sh(clone, ["checkout", "-q", "main"]);
    const back = startStep({ root: clone, pinDir: join(dir, "pin"), payload: readPayload(file) }, HEADLESS);
    expect(back).toEqual(expect.objectContaining({ ready: true, checkout: "local", head: work }));

    sh(clone, ["checkout", "-q", "--detach", "HEAD"]);
    writeFileSync(join(clone, "shared.txt"), "half-done\n");
    const gh = fakeGh();
    const err: string[] = [];
    const code = await main(["start", "--payload", file, "--root", clone, "--pin-dir", join(dir, "pin")], { out: () => {}, err: (s: string) => err.push(s), env: { JIG_HEADLESS: "1" }, gh: gh.gh });
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("this session ran start before, so nothing was posted");
    expect(gh.posted).toEqual([]);
    expect(readFileSync(join(clone, "shared.txt"), "utf8")).toBe("half-done\n");

    rmSync(join(clone, ".jig"), { recursive: true });
    expect(await main(["start", "--payload", file, "--root", clone, "--pin-dir", join(dir, "pin")], { out: () => {}, err: (s: string) => err.push(s), env: { JIG_HEADLESS: "1" }, gh: gh.gh })).toBe(2);
    expect(gh.posted).toEqual([]);
  });

  it("fetches a missing base ref on a rerun and posts nothing", async () => {
    const { seed, start, clone, dir, bare } = origin();
    const file = payloadFile(dir, { start_ref: start, jig_sha: start });
    const gh = fakeGh();
    const err: string[] = [];
    const run = () => main(["start", "--payload", file, "--root", clone, "--pin-dir", join(dir, "pin")], { out: () => {}, err: (s: string) => err.push(s), env: { JIG_HEADLESS: "1" }, gh: gh.gh });
    expect(await run(), err.join("\n")).toBe(0);
    sh(clone, ["update-ref", "-d", "refs/remotes/origin/dev"]);
    expect(await run(), err.join("\n")).toBe(0);
    expect(sh(clone, ["rev-parse", "refs/remotes/origin/dev"])).toBe(start);

    writeFileSync(join(seed, "later.txt"), "on dev\n");
    sh(seed, ["add", "-A"]);
    sh(seed, ["commit", "-q", "-m", "dev moved"]);
    sh(seed, ["push", "-q", "origin", "HEAD:dev"]);
    const moved = sh(seed, ["rev-parse", "HEAD"]);
    sh(clone, ["update-ref", "-d", "refs/remotes/origin/dev"]);
    expect(startStep({ root: clone, pinDir: join(dir, "pin"), payload: readPayload(file) }, HEADLESS)).toEqual(expect.objectContaining({ ready: false, checkout: "rerun", problem: expect.stringContaining(`origin/dev is not merged into ${BRANCH}`) }));
    expect(sh(clone, ["rev-parse", "refs/remotes/origin/dev"])).toBe(moved);

    sh(bare, ["update-ref", "-d", "refs/heads/dev"]);
    sh(clone, ["update-ref", "-d", "refs/remotes/origin/dev"]);
    expect(await run()).toBe(2);
    expect(err.join("\n")).toContain("fetching origin/dev failed");
    expect(err.join("\n")).toContain("this session ran start before, so nothing was posted");
    expect(gh.posted).toEqual([]);
  });

  it("refuses a worker branch that edits a workflow while the base moves without one", async () => {
    const { seed, start, clone, dir } = origin();
    sh(seed, ["checkout", "-q", "-b", "attempt"]);
    mkdirSync(join(seed, ".github/workflows"), { recursive: true });
    writeFileSync(join(seed, ".github/workflows/ci.yml"), "on: push\n");
    sh(seed, ["add", "-A"]);
    sh(seed, ["commit", "-q", "-m", "attempt edits a workflow"]);
    sh(seed, ["push", "-q", "origin", `HEAD:${BRANCH}`]);
    sh(seed, ["checkout", "-q", "dev"]);
    const moveDev = (name: string) => {
      writeFileSync(join(seed, name), "on dev\n");
      sh(seed, ["add", "-A"]);
      sh(seed, ["commit", "-q", "-m", `dev moved: ${name}`]);
      sh(seed, ["push", "-q", "origin", "HEAD:dev"]);
    };
    moveDev("later.txt");
    const payload = readPayload(payloadFile(dir, { start_ref: start, jig_sha: start }));
    expect(startStep({ root: clone, pinDir: join(dir, "pin"), payload }, HEADLESS)).toEqual(expect.objectContaining({ ready: true, checkout: "origin", base: "merged" }));
    expect(readFileSync(join(clone, "later.txt"), "utf8")).toBe("on dev\n");

    moveDev("later2.txt");
    sh(clone, ["fetch", "-q", "origin", "+refs/heads/dev:refs/remotes/origin/dev"]);
    const problem = `origin/dev is not merged into ${BRANCH}`;
    expect(startStep({ root: clone, pinDir: join(dir, "pin"), payload }, HEADLESS)).toEqual(expect.objectContaining({ ready: false, checkout: "rerun", base: null, problem: expect.stringContaining(problem) }));
    writeFileSync(join(clone, "work.txt"), "done\n");
    sh(clone, ["add", "-A"]);
    sh(clone, ["commit", "-q", "-m", "step 3"]);
    const gh = fakeGh();
    await expect(postStatus({ root: clone, payload }, { gh: gh.gh, gate: async () => ({ ok: true, problems: [], dod: { verdict: "DOD_GREEN", graded: 1 }, reviews: [] }) })).rejects.toThrow(`${problem}; merge it`);
    expect(gh.posted).toEqual([]);
  });
});

describe("dispatch-cloud.mjs status (in the cloud session)", () => {
  const ready = () => {
    const o = origin();
    const payload = readPayload(payloadFile(o.dir, { start_ref: o.start, jig_sha: o.start }));
    startStep({ root: o.clone, pinDir: join(o.dir, "pin"), payload }, HEADLESS);
    return { ...o, payload };
  };
  const commitAndPush = (clone: string) => {
    writeFileSync(join(clone, "work.txt"), "done\n");
    sh(clone, ["add", "-A"]);
    sh(clone, ["commit", "-q", "-m", "step 3"]);
    sh(clone, ["push", "-q", "origin", BRANCH]);
  };
  const passing = async () => ({ ok: true, problems: [], dod: { verdict: "DOD_GREEN", graded: 1 }, reviews: [{ agent: "code-review", state: "ok", verdict: "PASS", reviewers: 1, blockers: 0 }] });

  it("posts DONE only from a committed, pushed, checked-out branch past the start, as a signed status the poller reads back", async () => {
    const { clone, payload, bare } = ready();
    const gh = fakeGh();
    await expect(postStatus({ root: clone, payload }, { gh: gh.gh, gate: passing })).rejects.toThrow(`${BRANCH} has no commit of its own past the wave's start and dev`);
    writeFileSync(join(clone, "work.txt"), "done\n");
    await expect(postStatus({ root: clone, payload }, { gh: gh.gh, gate: passing })).rejects.toThrow("uncommitted changes");
    sh(clone, ["add", "-A"]);
    sh(clone, ["commit", "-q", "-m", "step 3"]);
    const head = sh(clone, ["rev-parse", "HEAD"]);
    sh(clone, ["checkout", "-q", "--detach", "HEAD~1"]);
    await expect(postStatus({ root: clone, payload }, { gh: gh.gh, gate: passing })).rejects.toThrow(`the checkout is not on ${BRANCH}`);
    sh(clone, ["checkout", "-q", BRANCH]);
    expect(gh.posted).toEqual([]);
    expect(sh(bare, ["rev-parse", BRANCH])).toBe(head);
    const posted = await postStatus({ root: clone, payload }, { gh: gh.gh, gate: passing });
    expect(posted).toEqual(expect.objectContaining({ status: "DONE", head, comment_url: "https://github.com/o/r/issues/42#issuecomment-901" }));
    expect(gh.posted[0].body.split("\n")[0]).toBe("<!-- jig:step 3 -->");
    expect(gh.posted[0].body).not.toContain(KEY);
    expect(parseStatus(gh.posted[0].body, { step: 3, key: KEY, branch: BRANCH })).toEqual({ status: "DONE", head, dod: "DOD_GREEN", reviews: [{ agent: "code-review", verdict: "PASS", blockers: 0 }], problems: [], usage: null, grade_rounds: 0 });

    const refused = async () => ({ ok: false, problems: ["DoD RED for Step 3: L1 (line 9) spec: `npx vitest run x` — got: exit 1"], dod: { verdict: "DOD_RED", graded: 1 }, reviews: [] });
    await expect(postStatus({ root: clone, payload }, { gh: gh.gh, gate: refused })).rejects.toThrow("the step gate refused Step 3, so nothing was posted:\n- DoD RED for Step 3");
    expect(gh.posted).toHaveLength(1);
  });

  it("hands the gate the sessions the done-gate and the reviewers name, and drops the done-gate's mid-session record first", async () => {
    const { clone, payload, dir } = ready();
    const configDir = join(dir, "claude");
    commitAndPush(clone);
    const dod = join(clone, ".anvil-runs/demo/dod/step-3.json");
    mkdirSync(join(clone, ".anvil-runs/demo/reviews"), { recursive: true });
    mkdirSync(join(clone, ".anvil-runs/demo/dod"), { recursive: true });
    writeFileSync(dod, JSON.stringify({ verdict: "DOD_RED", gate: { decision: "block", session: "sess-stop" } }));
    writeFileSync(join(clone, ".anvil-runs/demo/reviews/step-3-code-review-1.json"), JSON.stringify({ step: 3, agent: "code-review", verdict: "PASS", blockers: [], session: "sess-review", agentId: "a1", tree: "t" }));
    expect(stepSessions(clone, PLAN, 3).sort()).toEqual(["sess-review", "sess-stop"]);
    let seen: { sessions?: string[]; recordLeft?: boolean } = {};
    const gate = async (args: { sessions: string[] }) => {
      seen = { sessions: [...args.sessions].sort(), recordLeft: existsSync(dod) };
      return passing();
    };
    const refusing = async (args: { sessions: string[] }) => {
      seen = { sessions: [...args.sessions].sort(), recordLeft: existsSync(dod) };
      return { ok: false, problems: ["a reviewer refused"], dod: { verdict: "DOD_GREEN", graded: 1 }, reviews: [] };
    };
    await expect(postStatus({ root: clone, payload }, { gh: fakeGh().gh, gate: refusing, configDir })).rejects.toThrow("the step gate refused");
    expect(seen).toEqual({ sessions: ["sess-review", "sess-stop"], recordLeft: false });
    rmSync(join(clone, ".anvil-runs/demo/reviews"), { recursive: true });
    expect((await postStatus({ root: clone, payload }, { gh: fakeGh().gh, gate, configDir })).status).toBe("DONE");
    expect(seen).toEqual({ sessions: ["sess-review", "sess-stop"], recordLeft: false });
  });

  it("signs the session's token usage and grade rounds into the status", async () => {
    const { clone, payload, dir } = ready();
    commitAndPush(clone);
    mkdirSync(join(clone, ".anvil-runs/demo/dod"), { recursive: true });
    writeFileSync(join(clone, ".anvil-runs/demo/dod/step-3.json"), JSON.stringify({ verdict: "DOD_GREEN", gate: { decision: "allow", session: "sess-main" } }));
    const configDir = join(dir, "claude");
    const fixtures = join(JIG, "__tests__/fixtures/session-digest");
    const project = join(configDir, "projects/-work-repo");
    mkdirSync(join(project, "sess-main/subagents/workflows/run-1"), { recursive: true });
    cpSync(join(fixtures, "session.jsonl"), join(project, "sess-main.jsonl"));
    cpSync(join(fixtures, "agent-reviewer.jsonl"), join(project, "sess-main/subagents/agent-a1.jsonl"));
    cpSync(join(fixtures, "agent-reviewer.jsonl"), join(project, "sess-main/subagents/workflows/run-1/agent-b2.jsonl"));
    cpSync(join(fixtures, "agent-reviewer.jsonl"), join(project, "sess-main/subagents/journal.jsonl"));
    expect(sessionUsage(configDir, ["sess-main"])).toEqual({ prompt: 329280 + 2 * 24508, output: 457 + 2 * 450, transcripts: 3 });
    expect(sessionUsage(configDir, ["sess-other", "../-work-repo/sess-main"])).toBeNull();
    expect(sessionUsage(configDir, ["sess-main", "sess-main"])?.transcripts).toBe(3);
    expect(sessionUsage(join(dir, "nowhere"), ["sess-main"])).toBeNull();

    const gh = fakeGh();
    let calls = 0;
    const gate = async () => (++calls <= 2 ? { ok: false, problems: ["a reviewer refused"], dod: { verdict: "DOD_GREEN", graded: 1 }, reviews: [] } : passing());
    for (let k = 0; k < 2; k++) await expect(postStatus({ root: clone, payload }, { gh: gh.gh, gate, configDir })).rejects.toThrow("the step gate refused Step 3");
    expect(readFileSync(join(clone, ".anvil-runs/demo/cloud/step-3.refusals"), "utf8")).toBe("2\n");
    expect(sh(clone, ["status", "--porcelain"])).toBe("");
    expect((await postStatus({ root: clone, payload }, { gh: gh.gh, gate, configDir })).status).toBe("DONE");
    const usage = { prompt: 378296, output: 1357, transcripts: 3 };
    const parsed = parseStatus(gh.posted[0].body, { step: 3, key: KEY, branch: BRANCH });
    expect(parsed).toMatchObject({ status: "DONE", usage, grade_rounds: 2 });
    expect(gh.posted[0].body).toContain(`"usage":${JSON.stringify(usage)},"grade_rounds":2,"sig":`);
    expect(parseStatus(gh.posted[0].body.replace('"grade_rounds":2', '"grade_rounds":0'), { step: 3, key: KEY, branch: BRANCH })).toBeNull();
    expect(parseStatus(gh.posted[0].body.replace('"output":1357', '"output":1'), { step: 3, key: KEY, branch: BRANCH })).toBeNull();

    const old = parseStatus(status({}), { step: 3, key: KEY, branch: BRANCH });
    expect(old).toEqual({ status: "DONE", head: HEAD, dod: "DOD_GREEN", reviews: [{ agent: "code-review", verdict: "PASS", blockers: 0 }], problems: [] });
    expect(parseStatus(status({ usage: null }), { step: 3, key: KEY, branch: BRANCH })).toMatchObject({ usage: null });
    expect(parseStatus(status({ usage: { prompt: -1, output: 2, transcripts: 1 }, grade_rounds: 1.5 }), { step: 3, key: KEY, branch: BRANCH })).toMatchObject({ usage: null, grade_rounds: null });

    await postStatus({ root: clone, payload, blocked: "stuck" }, { gh: gh.gh, configDir });
    const blocked = parseStatus(gh.posted[1].body, { step: 3, key: KEY, branch: BRANCH });
    expect(blocked).toMatchObject({ status: "BLOCKED", usage });
    expect(blocked).not.toHaveProperty("grade_rounds");
  });

  it("gives the step gate the wave's start as since", async () => {
    const { clone, payload } = ready();
    commitAndPush(clone);
    let seen: Record<string, unknown> = {};
    const gate = async (args: Record<string, unknown>) => {
      seen = args;
      return passing();
    };
    expect((await postStatus({ root: clone, payload }, { gh: fakeGh().gh, gate, configDir: join(clone, "no-config") })).status).toBe("DONE");
    expect(seen).toMatchObject({ root: clone, plan: PLAN, step: 3, since: payload.start_ref, configDir: join(clone, "no-config") });
    expect(seen.since).toMatch(/^[0-9a-f]{40}$/);
  });

  it("does not count the base it merged as the worker's commit", async () => {
    const { seed, start, clone, dir } = origin();
    sh(seed, ["checkout", "-q", "-b", "integration"]);
    writeFileSync(join(seed, "integrated.txt"), "an earlier wave\n");
    sh(seed, ["add", "-A"]);
    sh(seed, ["commit", "-q", "-m", "integrated"]);
    sh(seed, ["push", "-q", "origin", "HEAD:anvil/demo"]);
    const wave = sh(seed, ["rev-parse", "HEAD"]);
    sh(seed, ["checkout", "-q", "-b", "moved", start]);
    writeFileSync(join(seed, "later.txt"), "on dev\n");
    sh(seed, ["add", "-A"]);
    sh(seed, ["commit", "-q", "-m", "dev moved"]);
    sh(seed, ["push", "-q", "origin", "HEAD:dev"]);
    const payload = readPayload(payloadFile(dir, { start_ref: wave, jig_sha: start }));
    expect(startStep({ root: clone, pinDir: join(dir, "pin"), payload }, HEADLESS).base).toBe("merged");
    expect(sh(clone, ["rev-list", "--count", "--merges", `${wave}..HEAD`])).toBe("1");
    sh(clone, ["push", "-q", "origin", BRANCH]);
    await expect(postStatus({ root: clone, payload }, { gh: fakeGh().gh, gate: passing })).rejects.toThrow("has no commit of its own past the wave's start and dev (merges do not count)");
    commitAndPush(clone);
    expect((await postStatus({ root: clone, payload }, { gh: fakeGh().gh, gate: passing })).status).toBe("DONE");
  });

  it("does not count a base that fast-forwarded the branch as the worker's commit", async () => {
    const { seed, start, clone, dir } = origin();
    writeFileSync(join(seed, "later.txt"), "on dev\n");
    sh(seed, ["add", "-A"]);
    sh(seed, ["commit", "-q", "-m", "dev moved"]);
    sh(seed, ["push", "-q", "origin", "HEAD:dev"]);
    const payload = readPayload(payloadFile(dir, { start_ref: start, jig_sha: start }));
    expect(startStep({ root: clone, pinDir: join(dir, "pin"), payload }, HEADLESS).base).toBe("merged");
    expect(sh(clone, ["rev-list", "--count", "--merges", `${start}..HEAD`])).toBe("0");
    await expect(postStatus({ root: clone, payload }, { gh: fakeGh().gh, gate: passing })).rejects.toThrow("has no commit of its own past the wave's start and dev");
    commitAndPush(clone);
    expect((await postStatus({ root: clone, payload }, { gh: fakeGh().gh, gate: passing })).status).toBe("DONE");
  });

  it("does not count work merged in from a side branch, only the branch's own commits", async () => {
    const { clone, payload } = ready();
    sh(clone, ["checkout", "-q", "-b", "side"]);
    writeFileSync(join(clone, "side.txt"), "side\n");
    sh(clone, ["add", "-A"]);
    sh(clone, ["commit", "-q", "-m", "side"]);
    sh(clone, ["checkout", "-q", BRANCH]);
    sh(clone, ["merge", "-q", "--no-ff", "--no-edit", "side"]);
    await expect(postStatus({ root: clone, payload }, { gh: fakeGh().gh, gate: passing })).rejects.toThrow("has no commit of its own");
  });

  it("refuses DONE while the base start reported as conflicting is still unmerged, and takes it once settled", async () => {
    const { seed, start, clone, dir } = origin();
    sh(seed, ["checkout", "-q", "-b", "attempt"]);
    writeFileSync(join(seed, "shared.txt"), "worker\n");
    sh(seed, ["commit", "-q", "-am", "attempt"]);
    sh(seed, ["push", "-q", "origin", `HEAD:${BRANCH}`]);
    sh(seed, ["checkout", "-q", "dev"]);
    writeFileSync(join(seed, "shared.txt"), "base moved\n");
    sh(seed, ["commit", "-q", "-am", "dev moved"]);
    sh(seed, ["push", "-q", "origin", "HEAD:dev"]);
    const payload = readPayload(payloadFile(dir, { start_ref: start, jig_sha: start }));
    expect(startStep({ root: clone, pinDir: join(dir, "pin"), payload }, HEADLESS).base).toBe("conflict");
    commitAndPush(clone);
    const gh = fakeGh();
    await expect(postStatus({ root: clone, payload }, { gh: gh.gh, gate: passing })).rejects.toThrow(`origin/dev is not merged into ${BRANCH}; merge it (git --no-replace-objects --attr-source=${payload.jig_sha} -c core.attributesFile=/dev/null -c merge.default=text merge origin/dev), settle any conflict, commit, and run status again`);
    expect(gh.posted).toEqual([]);
    spawnSync("git", ["merge", "-q", "origin/dev"], { cwd: clone, env: GIT_ENV });
    writeFileSync(join(clone, "shared.txt"), "settled\n");
    sh(clone, ["commit", "-qam", "settle the base"]);
    expect((await postStatus({ root: clone, payload }, { gh: gh.gh, gate: passing })).status).toBe("DONE");
  });

  it("posts BLOCKED without a head when origin cannot be read, and refuses DONE then", async () => {
    const { clone, payload, dir } = ready();
    commitAndPush(clone);
    sh(clone, ["remote", "set-url", "origin", join(dir, "gone.git")]);
    const gh = fakeGh();
    await expect(postStatus({ root: clone, payload }, { gh: gh.gh, gate: passing })).rejects.toThrow("git ls-remote origin failed");
    const blocked = await postStatus({ root: clone, payload, blocked: "lost the remote" }, { gh: gh.gh });
    expect(blocked.head).toBeNull();
    expect(parseStatus(gh.posted[0].body, { step: 3, key: KEY, branch: BRANCH })?.problems).toEqual(["lost the remote", expect.stringMatching(new RegExp(`^${BRANCH} could not be read from origin .*, so whether its escalation fragment is there could not be confirmed$`))]);
  });

  it("refuses DONE when the base was never fetched, since its merge cannot be told", async () => {
    const { clone, payload } = ready();
    commitAndPush(clone);
    sh(clone, ["update-ref", "-d", "refs/remotes/origin/dev"]);
    await expect(postStatus({ root: clone, payload }, { gh: fakeGh().gh, gate: passing })).rejects.toThrow("origin/dev was never fetched into this clone, so whether it is merged cannot be told; run start, which fetches and merges it");
  });

  it("lets the real step gate pass a green tree whatever an earlier Stop recorded", async () => {
    const { clone, payload } = ready();
    commitAndPush(clone);
    mkdirSync(join(clone, ".anvil-runs/demo/dod"), { recursive: true });
    writeFileSync(join(clone, ".anvil-runs/demo/dod/step-3.json"), JSON.stringify({ verdict: "DOD_RED", gate: { decision: "block", session: "s1" } }));
    expect((await postStatus({ root: clone, payload }, { gh: fakeGh().gh })).status).toBe("DONE");
  });

  it("posts BLOCKED with the worker's reason, but never over an uncommitted or unpushed escalation fragment", async () => {
    const { clone, payload, dir } = ready();
    const gh = fakeGh();
    mkdirSync(join(clone, ".jig/fragments/demo/s3"), { recursive: true });
    writeFileSync(join(clone, ".jig/fragments/demo/s3/escalations.md"), "- **(Step 3)** Which? · options: A — this; B — that · default: A · consequence: stuck · status: open\n");
    await expect(postStatus({ root: clone, payload, blocked: "a fork" }, { gh: gh.gh })).rejects.toThrow("uncommitted changes");
    sh(clone, ["add", "-A"]);
    sh(clone, ["commit", "-q", "-m", "escalate"]);
    const out: string[] = [];
    const file = payloadFile(dir, { start_ref: payload.start_ref, jig_sha: payload.jig_sha });
    const code = await main(["status", "--payload", file, "--root", clone, "--blocked", "a fork", "--format=verdict"], { out: (s: string) => out.push(s), err: () => {}, gh: gh.gh });
    expect(code).toBe(0);
    expect(out).toEqual(["CLOUD_STATUS_BLOCKED"]);
    expect(parseStatus(gh.posted[0].body, { step: 3, key: KEY, branch: BRANCH })).toEqual({ status: "BLOCKED", head: sh(clone, ["rev-parse", "HEAD"]), dod: null, reviews: [], problems: ["a fork"], usage: null });

    const fresh = ready();
    expect((await postStatus({ root: fresh.clone, payload: fresh.payload, blocked: "nothing to commit" }, { gh: gh.gh })).head).toBeNull();
  });

  it("posts BLOCKED without a head when the branch cannot be pushed, and refuses DONE then", async () => {
    const { clone, payload, seed } = ready();
    sh(seed, ["checkout", "-q", "-b", "other", payload.start_ref]);
    writeFileSync(join(seed, "elsewhere.txt"), "another session\n");
    sh(seed, ["add", "-A"]);
    sh(seed, ["commit", "-q", "-m", "another session"]);
    sh(seed, ["push", "-q", "origin", `HEAD:${BRANCH}`]);
    writeFileSync(join(clone, "work.txt"), "done\n");
    sh(clone, ["add", "-A"]);
    sh(clone, ["commit", "-q", "-m", "step 3"]);
    const gh = fakeGh();
    await expect(postStatus({ root: clone, payload }, { gh: gh.gh, gate: passing })).rejects.toThrow(`${BRANCH} could not be pushed`);
    const blocked = await postStatus({ root: clone, payload, blocked: "the branch moved under me" }, { gh: gh.gh });
    expect(blocked.head).toBeNull();
    const posted = parseStatus(gh.posted[0].body, { step: 3, key: KEY, branch: BRANCH });
    expect(posted?.problems[0]).toBe("the branch moved under me");
    expect(posted?.problems[1]).toMatch(new RegExp(`^${BRANCH} could not be pushed .*, so its escalation fragment is not on origin$`));
  });

  it("refuses arguments it does not know, and --blocked outside status", async () => {
    const err: string[] = [];
    const run = (argv: string[]) => main(argv, { out: () => {}, err: (s: string) => err.push(s) });
    expect(await run(["fire", "--plan", PLAN])).toBe(2);
    expect(err.pop()).toContain("fire needs --step");
    expect(await run(["fire", "--plan", PLAN, "--step", "3", "--start-ref", START, "--base", "dev", "--repo", "o/r"])).toBe(2);
    expect(err.pop()).toContain("fire needs --jig-sha");
    expect(await run(["start", "--payload", "x", "--blocked", "why"])).toBe(2);
    expect(err.pop()).toContain("--blocked takes the reason the step stopped, and only with status");
    expect(await run(["poll"])).toBe(2);
    expect(await run(["fire", "--step", "0"])).toBe(2);
    expect(err.pop()).toContain("--step needs a positive whole number");
  });
});

describe("integrate.mjs with a cloud worker's record", () => {
  it("merges the branch at the head the DONE status named, and escalates one pushed to after it", async () => {
    const dir = tmp("integrate");
    const work = join(dir, "work");
    mkdirSync(join(work, "docs/plans"), { recursive: true });
    sh(dir, ["init", "-q", "-b", "anvil/demo", work]);
    sh(work, ["config", "user.name", "t"]);
    sh(work, ["config", "user.email", "t@example.com"]);
    writeFileSync(join(work, PLAN), "# Plan: Demo\n\n## Phased steps\n\n### Step 3 — Cloud\n- **Files**: `src/a.txt` (🟢)\n- **Depends on**: none\n");
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "base"]);
    const base = sh(work, ["rev-parse", "HEAD"]);
    sh(work, ["checkout", "-q", "-b", "worker"]);
    mkdirSync(join(work, "src"), { recursive: true });
    writeFileSync(join(work, "src/a.txt"), "a\n");
    sh(work, ["add", "-A"]);
    sh(work, ["commit", "-q", "-m", "step 3"]);
    const done = sh(work, ["rev-parse", "HEAD"]);
    writeFileSync(join(work, "src/a.txt"), "after\n");
    sh(work, ["commit", "-q", "-am", "after DONE"]);
    const later = sh(work, ["rev-parse", "HEAD"]);
    sh(work, ["checkout", "-q", "anvil/demo"]);
    const records = join(dir, "records");
    mkdirSync(join(records, "anvil-step-3/demo/dod"), { recursive: true });
    writeFileSync(join(records, "anvil-step-3/demo/dod/step-3.json"), JSON.stringify({ source: "cloud", cloud: { head: done }, termination: { decision: "done" } }));
    const run = () => integrate({ root: work, plan: PLAN, steps: [3], results: { 3: "success" }, records, fetch: false, grade: false, date: "2026-10-12" });

    sh(work, ["update-ref", `refs/remotes/origin/${BRANCH}`, later]);
    const moved = await run();
    expect(moved.verdict).toBe("ESCALATED");
    expect(moved.steps).toEqual([expect.objectContaining({ step: 3, status: "failed", reason: `${BRANCH} is at ${later}, not the ${done} its DONE status named, so something was pushed after it` })]);
    sh(work, ["reset", "-q", "--hard", base]);

    writeFileSync(join(records, "anvil-step-3/demo/dod/step-3.json"), JSON.stringify({ source: "cloud", cloud: { head: null }, termination: { decision: "done" } }));
    sh(work, ["update-ref", `refs/remotes/origin/${BRANCH}`, done]);
    expect((await run()).steps).toEqual([expect.objectContaining({ status: "failed", reason: "its cloud record names no head" })]);
    sh(work, ["reset", "-q", "--hard", base]);
    writeFileSync(join(records, "anvil-step-3/demo/dod/step-3.json"), JSON.stringify({ source: "cloud", cloud: { head: done }, termination: { decision: "done" } }));
    const merged = await run();
    expect(merged.steps).toEqual([expect.objectContaining({ step: 3, status: "merged" })]);
    expect(merged.stamped).toEqual([3]);
    expect(readFileSync(join(work, "src/a.txt"), "utf8")).toBe("a\n");
  });
});

describe("jig/cloud/setup.sh", () => {
  const script = join(JIG, "cloud/setup.sh");

  it("passes bash -n, and its dry run lists the VM's Node step and, with --checkout, the checkout's install", () => {
    expect(spawnSync("bash", ["-n", script], { encoding: "utf8" }).status).toBe(0);
    const vm = spawnSync("bash", [script, "--dry-run"], { cwd: tmp("vm"), encoding: "utf8" });
    expect(vm.status, vm.stderr).toBe(0);
    expect(vm.stdout).toContain("would: download the newest node-v24.*-linux-");
    expect(vm.stdout).toContain("check it against SHASUMS256.txt, and unpack it to /opt/node24");
    expect(vm.stdout).not.toContain("npm ci");
    const config = hostConfig();
    const packages = JSON.parse(read("package-lock.json")).packages;
    const peers = String(config.verify.lockPeers).split(/[\s,]+/).filter(p => p && packages[`node_modules/${p}`]);
    const co = spawnSync("bash", [script, "--checkout", "--dry-run"], { cwd: HOST, encoding: "utf8" });
    expect(co.status, co.stderr).toBe(0);
    expect(co.stdout.split("\n").filter(l => l.startsWith("would: "))).toHaveLength(4 + peers.length);
    expect(co.stdout).toContain(`would: ${config.ci.install}, then restore package-lock.json`);
    for (const peer of peers) expect(co.stdout).toContain(`would: npm install ${peer}@${packages[`node_modules/${peer}`].version} --no-save --legacy-peer-deps`);
    expect(co.stdout).toContain(`would: ${config.verify.buildEnv} write`);
  });

  it("takes the Node major and the install command from jig.config.json, and refuses a checkout whose config names no install", () => {
    const dir = tmp("configured");
    writeFileSync(join(dir, "jig.config.json"), JSON.stringify({ ci: { nodeVersion: "22.4", install: "npm ci --omit=dev" }, verify: {} }));
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ packages: {} }));
    const vm = spawnSync("bash", [script, "--dry-run"], { cwd: dir, encoding: "utf8" });
    expect(vm.stdout).toContain("unpack it to /opt/node22");
    const co = spawnSync("bash", [script, "--checkout", "--dry-run"], { cwd: dir, encoding: "utf8" });
    expect(co.status, co.stdout + co.stderr).toBe(0);
    expect(co.stdout).toContain("would: npm ci --omit=dev, then restore package-lock.json");
    expect(spawnSync("bash", [script, "--dry-run"], { cwd: tmp("unconfigured"), encoding: "utf8", env: { ...process.env, JIG_NODE_MAJOR: "26" } }).stdout).toContain("/opt/node26");
    writeFileSync(join(dir, "jig.config.json"), JSON.stringify({ ci: {}, verify: {} }));
    const none = spawnSync("bash", [script, "--checkout", "--dry-run"], { cwd: dir, encoding: "utf8" });
    expect(none.status).toBe(1);
    expect(none.stdout).toContain("jig.config.json names no ci.install command");
  });

  it("installs a release only when its checksum matches, never fails the session start, and is a no-op the second time", () => {
    const dir = tmp("setup");
    const dist = join(dir, "dist");
    const pkg = join(dist, "node-v24.9.9-linux-x64");
    mkdirSync(join(pkg, "bin"), { recursive: true });
    writeFileSync(join(pkg, "bin/node"), "#!/bin/sh\necho v24.9.9\n");
    chmodSync(join(pkg, "bin/node"), 0o755);
    expect(spawnSync("tar", ["-cJf", join(dist, "node-v24.9.9-linux-x64.tar.xz"), "-C", dist, "node-v24.9.9-linux-x64"]).status).toBe(0);
    const sum = createHash("sha256").update(readFileSync(join(dist, "node-v24.9.9-linux-x64.tar.xz"))).digest("hex");
    const fakeBin = join(dir, "fakebin");
    mkdirSync(fakeBin);
    writeFileSync(join(fakeBin, "curl"), `#!/bin/sh\nout=""; url=""\nwhile [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; http*) url="$1" ;; esac; shift; done\ncp "${dist}/$(basename "$url")" "$out"\n`);
    chmodSync(join(fakeBin, "curl"), 0o755);
    writeFileSync(join(fakeBin, "uname"), `#!/bin/sh\n[ "$1" = "-m" ] && { echo x86_64; exit 0; }\nexec /usr/bin/uname "$@"\n`);
    chmodSync(join(fakeBin, "uname"), 0o755);
    if (!/GNU/.test(spawnSync("sha256sum", ["--version"], { encoding: "utf8" }).stdout ?? "")) {
      writeFileSync(join(fakeBin, "sha256sum"), `#!/bin/sh\n[ "$1" = "-c" ] && exec shasum -a 256 -c -s\nexec shasum -a 256 "$@"\n`);
      chmodSync(join(fakeBin, "sha256sum"), 0o755);
    }
    const copy = join(dir, "setup.sh");
    writeFileSync(copy, readFileSync(script, "utf8").replace('NODE_DIR="/opt/node$NODE_MAJOR"', `NODE_DIR="${dir}/node24"`).replaceAll("/usr/local/bin", `${dir}/bin`).replaceAll("/etc/profile.d", `${dir}/profile.d`));
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "profile.d"));
    const run = () => spawnSync("bash", [copy], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` } });

    writeFileSync(join(dist, "SHASUMS256.txt"), `${"0".repeat(64)}  node-v24.9.9-linux-x64.tar.xz\n`);
    const corrupt = run();
    expect(corrupt.status).toBe(0);
    expect(corrupt.stdout).toContain("downloading or unpacking node-v24.9.9-linux-x64.tar.xz failed");
    expect(corrupt.stdout).toContain("the session starts on the image's Node");
    expect(existsSync(join(dir, "node24/bin/node"))).toBe(false);

    writeFileSync(join(dist, "SHASUMS256.txt"), `${sum}  node-v24.9.9-linux-x64.tar.xz\n`);
    const installed = run();
    expect(installed.status, installed.stderr).toBe(0);
    expect(installed.stdout).toContain(`Node v24.9.9 unpacked to ${dir}/node24`);
    expect(readFileSync(join(dir, "profile.d/jig-node.sh"), "utf8")).toBe(`export PATH="${dir}/node24/bin:$PATH"\n`);
    expect(run().stdout).toContain(`Node v24.9.9 is already at ${dir}/node24`);
  });

  it("refuses --checkout outside the repository root, and an unknown argument", () => {
    const away = spawnSync("bash", [script, "--checkout", "--dry-run"], { cwd: tmp("away"), encoding: "utf8" });
    expect(away.status).toBe(1);
    expect(away.stdout).toContain("--checkout runs from the repository root");
    expect(spawnSync("bash", [script, "--nope"], { encoding: "utf8" }).status).toBe(2);
  });
});

describe("jig/routines/anvil-worker.md", () => {
  const prompt = readFileSync(join(JIG, "routines/anvil-worker.md"), "utf8");

  it("opens with the exact /goal condition, then the fire-payload opt-in, the branch checkout and the step file, and fits /goal's 4,000 characters", () => {
    expect(prompt.split("\n")[0]).toBe('/goal "npm run dod -- <plan> --step N --format=verdict prints DOD_GREEN in this transcript, the branch anvil/<slug>-s<N> is pushed with its .jig/fragments committed, and a <!-- jig:step N --> status comment is posted on the tracking issue through gh api; or a <!-- jig:step N --> BLOCKED status comment is posted; or stop after 60 turns"');
    const at = (s: string) => {
      const i = prompt.indexOf(s);
      expect(i, s).toBeGreaterThan(0);
      return i;
    };
    const order = [at("Act on the routine-fire-payload block"), at("git fetch origin"), at(".jig/current-step.json"), at("bash jig/cloud/setup.sh --checkout"), at(".claude/commands/anvil-headless.md"), at("dispatch-cloud.mjs status")];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(prompt.length).toBeLessThanOrEqual(4000);
  });

  it("names only commands and files that exist, reports through the pinned copy, and keeps the worker off GraphQL gh subcommands", () => {
    for (const file of ["jig/bin/dispatch-cloud.mjs", "jig/cloud/setup.sh", ".claude/commands/anvil-headless.md"]) expect(existsSync(join(HOST, file)), file).toBe(true);
    expect(prompt).toContain("git archive <jig_sha> jig/bin | tar -x -C /tmp/jig-pin");
    expect(prompt).toContain("node /tmp/jig-pin/jig/bin/dispatch-cloud.mjs start --payload /tmp/jig-payload.json");
    expect(prompt).not.toMatch(/node jig\/bin\//);
    expect(prompt).toContain("If you post a BLOCKED status, the goal above is met");
    expect(prompt).toContain("If start says to copy the payload again, do so and rerun it");
    expect(prompt).toContain("node /tmp/jig-pin/jig/bin/dispatch-cloud.mjs status --payload /tmp/jig-payload.json");
    expect(prompt).toContain("Never run gh pr or gh issue");
    expect(prompt).not.toMatch(/`gh (?:pr|issue) /);
  });
});

describe("anvil-graph workflow in both worker modes", () => {
  type Step = { name?: string; id?: string; uses?: string; run?: string; if?: string; env?: Record<string, string>; with?: Record<string, unknown> };
  type Job = { name?: string; if?: string; needs?: string[]; permissions?: Record<string, string>; strategy?: unknown; "timeout-minutes"?: number; steps?: Step[]; uses?: string };
  const wf = loadWorkflow<{ on: { workflow_dispatch: { inputs: Record<string, { options?: string[]; default?: string }> } }; jobs: Record<string, Job> }>("anvil-graph.yml");
  const cloud = wf.jobs.cloud;
  const steps = cloud.steps ?? [];
  const runs = steps.map(s => s.run ?? "").join("\n");

  it("offers workers=actions|cloud, and each mode runs exactly one of the steps and cloud jobs", () => {
    expect(wf.on.workflow_dispatch.inputs.workers).toEqual(expect.objectContaining({ type: "choice", options: ["actions", "cloud"], default: "actions" }));
    const evaluate = (expr: string, workers: string) => {
      const js = expr.replace(/^\$\{\{\s*|\s*\}\}$/g, "").replace(/inputs\.workers/g, JSON.stringify(workers)).replace(/needs\.plan\.outputs\.count/g, "'1'").replace(/==/g, "===").replace(/!=(?!=)/g, "!==");
      return Function(`return (${js});`)() as boolean;
    };
    for (const mode of ["actions", "cloud"]) {
      expect([evaluate(wf.jobs.steps.if ?? "", mode), evaluate(cloud.if ?? "", mode)], mode).toEqual([mode === "actions", mode === "cloud"]);
    }
    expect(cloud.strategy).toEqual(wf.jobs.steps.strategy);
    expect(cloud.needs).toEqual(wf.jobs.steps.needs);
    expect(wf.jobs.integrate.needs).toEqual(["plan", "steps", "cloud", "prepare"]);
  });

  it("names the cloud leg so integrate counts it, holds no OIDC, and runs only the pinned jig/bin", () => {
    expect(cloud.name).toBe("step ${{ matrix.step }} / cloud");
    expect(cloud.permissions).toEqual({ contents: "write", issues: "read" });
    expect(cloud["timeout-minutes"]).toBe(355);
    expect(runs).toContain('node "$RUNNER_TEMP/pin/jig/bin/dispatch-cloud.mjs" fire --plan "$PLAN" --step "$STEP" --branch "$BRANCH"');
    expect(runs).toContain('--jig-sha "$JIG_SHA"');
    expect(runs).toContain("--deadline 340");
    expect(runs).toContain(`--prepared "$RUNNER_TEMP/prepared/${hostConfig().verify.prepareArtifact}"`);
    expect(runs).not.toMatch(/\b(?:npm|npx|bash \S+\.sh)\b|\bnode (?!"\$RUNNER_TEMP\/pin\/jig\/bin\/)/);
    expect(steps.find(s => s.uses?.startsWith("actions/checkout@"))?.with).toEqual(expect.objectContaining({ "fetch-depth": 0, "persist-credentials": false }));
    expect(steps.find(s => s.name === "Pin jig/bin")?.env?.JIG_SHA).toBe("${{ needs.plan.outputs.jig_sha }}");
    expect(steps.find(s => s.name?.startsWith("Fire"))?.env?.JIG_SHA).toBe("${{ needs.plan.outputs.jig_sha }}");
    const secrets = steps.filter(s => JSON.stringify(s.env ?? {}).includes("secrets.")).map(s => [s.name, Object.keys(s.env ?? {}).filter(k => s.env?.[k].includes("secrets."))]);
    expect(secrets).toEqual([["Fire the routine and wait for the step's status", ["JIG_ROUTINE_FIRE_URL", "JIG_ROUTINE_TOKEN"]]]);
    const download = steps.find(s => s.uses?.startsWith("actions/download-artifact@"));
    expect(download?.with).toEqual({ name: "graph-prepared-${{ inputs.wave }}", path: "${{ runner.temp }}/prepared" });
  });

  it("deletes the hand-over branch after a cancel or a timeout too, and uploads the records whatever the outcome", () => {
    const cleanup = steps.find(s => s.run?.includes('dispatch-cloud.mjs" cleanup'));
    expect(cleanup?.if).toBe("${{ always() && steps.pin.outcome == 'success' }}");
    expect(steps.find(s => s.name === "Pin jig/bin")?.id).toBe("pin");
    const upload = steps.find(s => s.name === "Upload the step's records");
    expect(upload?.if).toBe("always()");
    expect(upload?.with).toEqual(expect.objectContaining({ name: "anvil-step-${{ matrix.step }}", path: ".anvil-runs/**", "include-hidden-files": true }));
    expect(steps.indexOf(cleanup as Step)).toBeLessThan(steps.indexOf(upload as Step));
  });

  it("counts one successful cloud job as a step that succeeded, and a mixed or failed set as one that did not", () => {
    const run = (wf.jobs.integrate.steps ?? []).find(s => s.name === "Read the step jobs' results")?.run ?? "";
    const filter = /--jq '([^']+)'/.exec(run)?.[1] ?? "";
    const jobs = { jobs: [
      { name: "step 12 / cloud", conclusion: "success" },
      { name: "step 13 / cloud", conclusion: "failure" },
      { name: "step 14 / cloud", conclusion: "success" }, { name: "step 14 / worker", conclusion: "success" }, { name: "step 14 / push", conclusion: "success" },
      { name: "step 15 / worker", conclusion: "success" }, { name: "step 15 / push", conclusion: "success" },
      { name: "step ${{ matrix.step }} / cloud", conclusion: "skipped" },
    ] };
    const tsv = spawnSync("jq", ["-r", filter], { input: JSON.stringify(jobs), encoding: "utf8" });
    expect(tsv.status, tsv.stderr).toBe(0);
    const slurp = /\| (jq -Rn '[^']+')/.exec(run)?.[1] ?? "";
    const results = spawnSync("bash", ["-c", slurp], { input: tsv.stdout, encoding: "utf8" });
    expect(results.status, results.stderr).toBe(0);
    expect(JSON.parse(results.stdout)).toEqual({ 12: "success", 13: "cloud: failure", 14: "no worker and push pair, nor one cloud job", 15: "success" });
  });
});
