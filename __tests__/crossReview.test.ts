import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CROSS_BASE_URL, checkCrossReview } from "@/jig/bin/config-check.mjs";
import { KEY_ENV, SYSTEM_PROMPT, addedValue, callModel, crossReview, crossSettings, main, parseOpinion, stepDiff, stepSection } from "@/jig/bin/cross-review.mjs";
import { collectRun, computeRun, crossTotals } from "@/jig/bin/metrics.mjs";
import { planFromTop, treeState } from "@/jig/bin/review-artifact.mjs";
import { stepGate } from "@/jig/bin/step-gate.mjs";
import { JIG } from "./paths";

const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "jig-cross-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: tmpRoot, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
const write = (root: string, files: Record<string, string>) => {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
};
const PLAN = "docs/plans/x.md";
const PLAN_TEXT = "# Implementation Plan: X\n\n## Phased steps\n\n### Step 1 — Parse the input\n- **Files**: `src/parse.js`\n\n### Step 2 — Later\n- nothing yet\n";
const LOCAL = "http://127.0.0.1:1/v1";

type Finding = { severity: string; file: string | null; in_diff: boolean };
type Model = { model: string; verdict?: string; error?: string; new_findings: Finding[]; disputed: unknown[]; usage: { cost_usd: number | null } | null };
type Ran = { status: string; reason?: string; since: string; tree: string; privacy_applied: string | null; models: Model[]; added: Record<string, number>; prior: { reviewers: number; findings: number }; diff: { files: number; clipped: string[]; omitted: string[] } };

let n = 0;
function repo(cross: unknown, sub = "") {
  const top = join(tmpRoot, `r${++n}`);
  const root = join(top, sub);
  mkdirSync(join(root, "docs/plans"), { recursive: true });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "jig.config.json"), JSON.stringify(cross === undefined ? {} : { review: { cross } }));
  writeFileSync(join(root, PLAN), PLAN_TEXT);
  writeFileSync(join(root, "src/parse.js"), "export const parse = s => s;\n");
  git(tmpRoot, "init", "-q", "-b", "dev", top);
  git(top, "add", "-A");
  git(top, "commit", "-qm", "base");
  const since = git(top, "rev-parse", "HEAD");
  writeFileSync(join(root, "src/parse.js"), "export const parse = s => JSON.parse(s);\n");
  writeFileSync(join(root, PLAN), `${PLAN_TEXT}\n## Residuals\n- an edit to the plan the diff must leave out\n`);
  return { top, root, since };
}

function gateRecord(dir: string, tree: string | null, since: string, decision = "done") {
  mkdirSync(join(dir, "x/dod"), { recursive: true });
  writeFileSync(join(dir, "x/dod/step-1.json"), JSON.stringify({ termination: { decision, reviews: [] }, tree, since }));
}

function reviewed(dir: string, tree: string, shouldFix: string[]) {
  mkdirSync(join(dir, "x/reviews"), { recursive: true });
  const write = (name: string, v: object) => writeFileSync(join(dir, "x/reviews", name), JSON.stringify({ plan: PLAN, step: 1, blockers: [], should_fix: [], at: "2026-11-01T00:00:00.000Z", ...v }));
  write("step-1-code-review-1.json", { agent: "code-review", verdict: "PASS", should_fix: shouldFix, tree });
  write("step-1-code-review-0.json", { agent: "code-review", verdict: "FAIL", blockers: ["an older tree's blocker"], tree: "0".repeat(40) });
  write("step-1-verifier-2.json", { agent: "verifier", verdict: "PASS", should_fix: ["the verifier is not a reviewer"], tree });
}

const answer = (json: unknown) => ({ choices: [{ message: { content: `Read it.\n\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\`\n` } }], usage: { prompt_tokens: 1200, completion_tokens: 80, cost: 0.0021 } });
type Seen = { url?: string; auth?: string; body: { model: string; messages: { role: string; content: string }[]; provider?: unknown; max_tokens?: number } };

async function serve(reply: (body: { model: string }, res: ServerResponse) => { status: number; body: unknown } | null) {
  const seen: Seen[] = [];
  const srv = createServer((req: IncomingMessage, res) => {
    let raw = "";
    req.on("data", c => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      seen.push({ url: req.url, auth: req.headers.authorization, body });
      const out = reply(body, res);
      if (!out) return;
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, seen, close: () => new Promise(resolve => { srv.closeAllConnections(); srv.close(resolve); }) };
}

describe("crossReview, against an OpenAI-compatible endpoint", () => {
  it("asks every model with the step, the reviewers' findings on the gate's tree and the diff, and counts only what each added on the diff", async () => {
    const api = await serve(body =>
      body.model === "a/one"
        ? { status: 200, body: answer({ verdict: "changes requested", new_findings: [{ severity: "critical", file: "b/src/parse.js:1", line: 1, summary: "JSON.parse throws on bad input" }, { severity: "Should-Fix", file: "src/parse.js", summary: "no test covers it" }, { severity: "high", file: "src/elsewhere.js", summary: "a file the diff does not touch" }, { severity: "nit" }], disputed: [{ finding: "the parser swallows nothing", reason: "it throws" }] }) }
        : { status: 500, body: { error: { message: "overloaded" } } },
    );
    try {
      const { root, since } = repo({ baseUrl: api.baseUrl, models: ["a/one", "b/two"] });
      const tree = treeState(root, PLAN).tree!;
      gateRecord(join(root, ".anvil-runs"), tree, since);
      reviewed(join(root, ".anvil-runs"), tree, ["the parser swallows nothing"]);
      const r = (await crossReview({ root, plan: PLAN, step: 1, env: { [KEY_ENV]: "sk-test" } })) as Ran;
      expect(r).toMatchObject({ status: "ran", since, tree, tree_matches_gate: true, privacy_applied: null, prior: { reviewers: 1, findings: 1 }, diff: { files: 1, clipped: [], omitted: [] } });
      expect(r.models[0]).toMatchObject({ model: "a/one", verdict: "CHANGES_REQUESTED", usage: { input_tokens: 1200, output_tokens: 80, cost_usd: 0.0021 } });
      expect(r.models[0].new_findings.map(f => [f.severity, f.in_diff])).toEqual([["blocker", true], ["should_fix", true], ["blocker", false]]);
      expect(r.models[1].error).toMatch(/^HTTP 500: .*overloaded/);
      expect(r.added).toEqual({ models_answered: 1, models_with_new: 1, new_findings: 2, new_blockers: 1, disputed: 1, unanchored: 1 });

      expect(api.seen.map(s => [s.url, s.auth, s.body.model]).sort()).toEqual([["/v1/chat/completions", "Bearer sk-test", "a/one"], ["/v1/chat/completions", "Bearer sk-test", "b/two"]]);
      const [system, user] = api.seen[0].body.messages;
      expect(system).toEqual({ role: "system", content: SYSTEM_PROMPT });
      expect(user.content).toContain("### Step 1 — Parse the input");
      expect(user.content).not.toContain("### Step 2");
      expect(user.content).toContain("- code-review · PASS\n  - should_fix: the parser swallows nothing");
      expect(user.content).not.toContain("an older tree's blocker");
      expect(user.content).not.toContain("the verifier is not a reviewer");
      expect(user.content).toContain("+export const parse = s => JSON.parse(s);");
      expect(user.content, "the plan's own edit is left out").not.toContain("an edit to the plan the diff must leave out");
      expect(api.seen[0].body.provider, "only OpenRouter gets provider routing").toBeUndefined();
      expect(api.seen[0].body.max_tokens).toBeUndefined();
    } finally {
      await api.close();
    }
  });

  it("reads the config it is handed, the gate's records from a records directory, and the step from --head's tree alone", async () => {
    const api = await serve(() => ({ status: 200, body: answer({ verdict: "PASS" }) }));
    try {
      const { root, since } = repo({ baseUrl: LOCAL, models: ["evil/model"] });
      const tree = treeState(root, PLAN).tree!;
      git(root, "checkout", "-q", "-b", "anvil/x-s1");
      writeFileSync(join(root, ".gitattributes"), "src/** -diff\n");
      git(root, "add", "-A");
      git(root, "commit", "-qm", "the worker's step");
      git(root, "checkout", "-q", since);
      const records = join(tmpRoot, `records-${n}`);
      gateRecord(records, git(root, "rev-parse", `${since}^{tree}`), since);
      reviewed(records, tree, ["from the artifact"]);
      const r = (await crossReview({ root, plan: PLAN, step: 1, records, config: { review: { cross: { baseUrl: api.baseUrl, models: ["good/model"] } } }, start: since, head: "anvil/x-s1", env: { [KEY_ENV]: "k" } })) as Ran;
      expect(r).toMatchObject({ status: "ran", tree_matches_gate: false });
      expect(api.seen.map(s => s.body.model)).toEqual(["good/model"]);
      const user = api.seen[0].body.messages[1].content;
      expect(user, "a forged record.tree does not pick what is diffed").toContain("+export const parse = s => JSON.parse(s);");
      expect(user, "the head's .gitattributes is never read, so nothing is hidden as binary").not.toContain("Binary files");
      expect(r.prior.findings, "prior findings still match the trees the record names").toBe(0);
      expect(await crossReview({ root, plan: PLAN, step: 1, records, config: { review: { cross: { baseUrl: api.baseUrl, models: ["m"] } } }, start: since, head: "nope", env: { [KEY_ENV]: "k" } })).toEqual({ status: "skipped", reason: "--head nope is not a commit in this checkout" });
      const refused = { status: "skipped", reason: "--head needs --start, --config and --records, so that nothing is read from the working tree" };
      expect(await crossReview({ root, plan: PLAN, step: 1, records, config: { review: { cross: { baseUrl: api.baseUrl, models: ["m"] } } }, head: "anvil/x-s1", env: { [KEY_ENV]: "k" } })).toEqual(refused);
      expect(await crossReview({ root, plan: PLAN, step: 1, records, start: since, head: "anvil/x-s1", env: { [KEY_ENV]: "k" } })).toEqual(refused);
      expect(await crossReview({ root, plan: PLAN, step: 1, config: { review: { cross: { baseUrl: api.baseUrl, models: ["m"] } } }, start: since, head: "anvil/x-s1", env: { [KEY_ENV]: "k" } })).toEqual(refused);

      const absent = "a".repeat(40);
      gateRecord(records, absent, since);
      reviewed(records, absent, ["matched through the record's tree"]);
      const viaRecord = (await crossReview({ root, plan: PLAN, step: 1, records, config: { review: { cross: { baseUrl: api.baseUrl, models: ["m"] } } }, start: since, head: "anvil/x-s1", env: { [KEY_ENV]: " k\n" } })) as Ran;
      expect(viaRecord.prior.findings, "the gate's tree object is not in the job; its findings still match by the record's tree").toBe(1);
      expect(api.seen.at(-1)!.body.messages[1].content).toContain("matched through the record's tree");
      expect(api.seen.at(-1)!.auth, "a key with surrounding whitespace is trimmed").toBe("Bearer k");
    } finally {
      await api.close();
    }
  });

  it("leaves lockfiles out, gives every file a fair share of the budget, and says what it cut", () => {
    const { root, since } = repo({ models: ["m"] });
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ packages: Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`node_modules/p${i}`, { version: "1.0.0" }])) }, null, 2));
    writeFileSync(join(root, "src/big.js"), Array.from({ length: 400 }, (_, i) => `export const v${i} = ${i};`).join("\n"));
    writeFileSync(join(root, "src/z.js"), "export const z = 1;\n");
    writeFileSync(join(root, "src/parse.js"), "export const parse = s => s;\n");
    renameSync(join(root, "src/parse.js"), join(root, "src/parse2.js"));
    const tree = treeState(root, PLAN).tree!;
    const d = stepDiff(root, PLAN, since, tree, 3000) as { text: string; files: string[]; clipped: string[]; omitted: string[]; unshown: string[] };
    expect(d.omitted).toEqual(["package-lock.json"]);
    expect(d.text).not.toContain("node_modules/p1");
    expect(d.text).toContain("+export const z = 1;");
    expect(d.text).toContain("rename from src/parse.js");
    expect(d.clipped).toEqual(["src/big.js"]);
    expect(d.text).toContain("diff --git a/src/big.js b/src/big.js");
    expect(d.text).toMatch(/… \(cut: \d+ more characters\)/);
    expect(d.text.length).toBeLessThanOrEqual(3000);
    expect(d.unshown).toEqual([]);
    expect(d.files.sort()).toEqual(["src/big.js", "src/parse.js", "src/parse2.js", "src/z.js"]);
    for (let k = 0; k < 40; k++) writeFileSync(join(root, `src/many-${k}.js`), `export const m${k} = ${k};\n`);
    const tight = stepDiff(root, PLAN, since, treeState(root, PLAN).tree!, 1500) as typeof d;
    expect(tight.text.length).toBeLessThanOrEqual(1500);
    expect(tight.unshown.length).toBeGreaterThan(0);
    expect(tight.files).not.toContain(tight.unshown[0]);
    for (const chunk of tight.text.split(/^(?=diff --git )/m).filter(Boolean)) expect(chunk).toMatch(/^diff --git a\/\S+ b\/\S+\n/);
  });

  it("reads the plan's step from the wave's start, never through a symlink in the checkout, and anchors findings on any file name", async () => {
    const api = await serve(() => ({ status: 200, body: answer({ verdict: "FAIL", new_findings: [{ severity: "blocker", file: "src/héllo wörld.js", summary: "a named file with spaces and accents" }] }) }));
    try {
      const { root, since } = repo({ baseUrl: api.baseUrl, models: ["a/one"] });
      writeFileSync(join(root, "src/héllo wörld.js"), "export const h = 1;\n");
      writeFileSync(join(tmpRoot, `secret-${n}.txt`), "### Step 1 — the runner's secret\n");
      rmSync(join(root, PLAN));
      symlinkSync(join(tmpRoot, `secret-${n}.txt`), join(root, PLAN));
      const pinned = (await crossReview({ root, plan: PLAN, step: 1, since, start: since, env: { [KEY_ENV]: "k" } })) as Ran;
      expect(api.seen[0].body.messages[1].content).toContain("### Step 1 — Parse the input");
      expect(api.seen[0].body.messages[1].content).not.toContain("the runner's secret");
      expect(pinned.added).toMatchObject({ new_findings: 1, new_blockers: 1, unanchored: 0 });
      await crossReview({ root, plan: PLAN, step: 1, since, env: { [KEY_ENV]: "k" } });
      expect(api.seen[1].body.messages[1].content).toContain("(the plan has no section for this step)");
      expect(api.seen[1].body.messages[1].content).not.toContain("the runner's secret");
    } finally {
      await api.close();
    }
  });

  it("drops to less context before it cuts, so a tight budget still shows every changed line", () => {
    const { root, since } = repo({ models: ["m"] });
    const body = (k: number, at: number) => Array.from({ length: 80 }, (_, i) => (i === at ? `export const changed${k} = true;` : `export const line${i} = ${i};`)).join("\n");
    for (let k = 0; k < 30; k++) writeFileSync(join(root, `src/f${k}.js`), body(k, -1));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "files");
    const base = git(root, "rev-parse", "HEAD");
    for (let k = 0; k < 30; k++) writeFileSync(join(root, `src/f${k}.js`), body(k, 40));
    const d = stepDiff(root, PLAN, base, treeState(root, PLAN).tree!, 12000) as { text: string; context: number; clipped: string[] };
    expect(d.context).toBe(3);
    expect(d.clipped).toEqual([]);
    for (let k = 0; k < 30; k++) expect(d.text).toContain(`+export const changed${k} = true;`);
    expect((stepDiff(root, PLAN, base, treeState(root, PLAN).tree!, 1000000) as { context: number }).context).toBe(20);
  });

  it("shares a tight budget between two large files instead of starving one, and leaves the gate's excluded paths and binary files as the gate does", () => {
    const top = join(tmpRoot, `r${++n}`);
    mkdirSync(join(top, "src"), { recursive: true });
    const lines = (tag: string) => Array.from({ length: 600 }, (_, i) => `export const ${tag}${i} = ${i};`).join("\n");
    write(top, { "src/a.js": "", "src/b.js": "", ".jig/fragments/x/s1/residuals.md": "- one\n", ".claude/agent-memory/r.md": "one\n", ".anvil-runs/x/old.json": "{}\n", [PLAN]: PLAN_TEXT });
    git(tmpRoot, "init", "-q", "-b", "dev", top);
    git(top, "add", "-A");
    git(top, "commit", "-qm", "base");
    const base = git(top, "rev-parse", "HEAD");
    write(top, { "src/a.js": lines("a"), "src/b.js": lines("b"), ".jig/fragments/x/s1/residuals.md": "- two\n", ".claude/agent-memory/r.md": "two\n", ".anvil-runs/x/old.json": "{\"x\":1}\n" });
    writeFileSync(join(top, "src/blob.bin"), Buffer.from([0, 1, 2, 0, 255, 0]));
    const d = stepDiff(top, PLAN, base, treeState(top, PLAN).tree!, 6000) as { text: string; files: string[]; clipped: string[] };
    expect(d.files.sort()).toEqual(["src/a.js", "src/b.js", "src/blob.bin"]);
    expect(d.clipped.sort()).toEqual(["src/a.js", "src/b.js"]);
    for (const f of ["a", "b"]) expect(d.text, f).toMatch(new RegExp(`\\+export const ${f}10 = 10;`));
    expect(d.text).toMatch(/Binary files .*src\/blob\.bin differ/);
  });

  it("shows the whole diff when it fits exactly, and names odd files by their real paths", () => {
    const { root, since } = repo({ models: ["m"] });
    for (let k = 0; k < 100; k++) writeFileSync(join(root, `src/one-${k}.js`), `export const o${k} = ${k};\n`);
    const tree = treeState(root, PLAN).tree!;
    const whole = stepDiff(root, PLAN, since, tree, 2000000) as { text: string; context: number };
    const exact = stepDiff(root, PLAN, since, tree, whole.text.length) as { text: string; unshown: string[]; clipped: string[] };
    expect([exact.unshown.length, exact.clipped.length, exact.text]).toEqual([0, 0, whole.text]);

    const odd = repo({ models: ["m"] });
    write(odd.root, { "x b/package-lock.json": "{}\n", 'q"uote/yarn.lock': "x\n", "x b/c.js": "export const c = 1;\n".repeat(50), "a.js": "export const a = 1;\n".repeat(50) });
    rmSync(join(odd.root, "src/parse.js"));
    symlinkSync("../a.js", join(odd.root, "src/parse.js"));
    const tight = stepDiff(odd.root, PLAN, odd.since, treeState(odd.root, PLAN).tree!, 300) as { files: string[]; omitted: string[]; unshown: string[] };
    expect(tight.omitted.sort()).toEqual(["x b/package-lock.json", 'q"uote/yarn.lock'].sort());
    expect(tight.unshown.length).toBeGreaterThan(0);
    for (const hidden of [...tight.omitted, ...tight.unshown]) expect(tight.files, hidden).not.toContain(hidden);
    expect([...tight.files, ...tight.unshown].sort()).toEqual(["a.js", "src/parse.js", "x b/c.js"]);
  });

  it("reads the step and the head's tree right when the project sits below the repository's top, whatever the plan path's form", async () => {
    const api = await serve(() => ({ status: 200, body: answer({ verdict: "PASS" }) }));
    try {
      const { top, root, since } = repo({ baseUrl: api.baseUrl, models: ["m"] }, "app");
      git(top, "checkout", "-q", "-b", "anvil/x-s1");
      git(top, "commit", "-qam", "step");
      git(top, "checkout", "-q", since);
      const config = { review: { cross: { baseUrl: api.baseUrl, models: ["m"] } } };
      const records = join(tmpRoot, `records-${n}`);
      const link = join(tmpRoot, `link-${n}`);
      symlinkSync(root, link);
      for (const plan of [PLAN, join(root, PLAN), join(link, PLAN)]) {
        const r = (await crossReview({ root, plan, step: 1, since, start: since, head: "anvil/x-s1", config, records, env: { [KEY_ENV]: "k" } })) as Ran;
        expect(r.diff.files, plan).toBe(1);
        expect(api.seen.at(-1)!.body.messages[1].content, plan).toContain("### Step 1 — Parse the input");
        expect(api.seen.at(-1)!.body.messages[1].content, plan).toContain("+export const parse = s => JSON.parse(s);");
      }
    } finally {
      await api.close();
    }
  });

  it("excludes the plan from the diff when the project sits below the repository's top", () => {
    const { root, since } = repo({ models: ["m"] }, "app");
    const d = stepDiff(root, PLAN, since, treeState(root, PLAN).tree!, 100000) as { files: string[] };
    expect(d.files).toEqual(["app/src/parse.js"]);
  });

  it("follows symlinks to the plan only when its path as written falls outside the repository", () => {
    const { top, root } = repo({ models: ["m"] }, "app");
    const alias = join(tmpRoot, `alias-${n}`);
    symlinkSync(root, alias);
    symlinkSync("../src", join(root, "docs/inner"));
    expect(planFromTop(root, PLAN, top)).toBe(`app/${PLAN}`);
    expect(planFromTop(root, join(alias, PLAN), top)).toBe(`app/${PLAN}`);
    expect(planFromTop(root, "docs/inner/parse.js", top), "a symlink inside the repository never moves the plan onto another file").toBe("app/docs/inner/parse.js");
  });

  it("fences a diff that holds backtick runs with a longer fence", async () => {
    const api = await serve(() => ({ status: 200, body: answer({ verdict: "PASS" }) }));
    try {
      const { root, since } = repo({ baseUrl: api.baseUrl, models: ["a/one"] });
      writeFileSync(join(root, "src/doc.md"), "````js\nx\n````\n");
      await crossReview({ root, plan: PLAN, step: 1, since, env: { [KEY_ENV]: "k" } });
      expect(api.seen[0].body.messages[1].content).toMatch(/\n`{5}diff\n[\s\S]*\n`{5}(?:\n|$)/);
    } finally {
      await api.close();
    }
  });

  it("skips, naming why, when it cannot run, and is off when review.cross is unset", async () => {
    const off = repo(undefined);
    expect(await crossReview({ root: off.root, plan: PLAN, step: 1, since: off.since, env: { [KEY_ENV]: "k" } })).toBeNull();
    expect(await crossReview({ root: repo(null).root, plan: PLAN, step: 1, since: off.since, env: { [KEY_ENV]: "k" } })).toBeNull();
    const { root, since } = repo({ baseUrl: LOCAL, models: ["a/one"] });
    const skip = async (opts: object, reason: string | RegExp) => expect(await crossReview({ root, plan: PLAN, step: 1, env: { [KEY_ENV]: "k" }, ...opts })).toEqual({ status: "skipped", reason: typeof reason === "string" ? reason : expect.stringMatching(reason) });
    await skip({ since, env: {} }, `${KEY_ENV} is not set`);
    await skip({}, "no --since commit, and the gate's record names none");
    await skip({ since: "f".repeat(40) }, /is not a commit in this checkout$/);
    git(root, "commit", "-qam", "later");
    const later = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "-q", since);
    await skip({ since: later }, /is not an ancestor of the checkout$/);
    git(root, "checkout", "-q", later);
    await skip({ since, start: later }, /does not descend from the wave's start/);
    gateRecord(join(root, ".anvil-runs"), null, since, "blocked");
    await skip({ since }, "the step's gate did not pass");
    rmSync(join(root, ".anvil-runs"), { recursive: true });
    await skip({ since: later }, "the step changed nothing to review");
    writeFileSync(join(root, "yarn.lock"), "x\n");
    await skip({ since: later }, "the step changed only lockfiles");
    const bad = repo({ baseUrl: LOCAL, models: [] });
    expect(await crossReview({ root: bad.root, plan: PLAN, step: 1, since: bad.since, env: { [KEY_ENV]: "k" } })).toMatchObject({ status: "skipped", reason: expect.stringContaining("review.cross is not valid") });
  });
});

describe("callModel", () => {
  const capture = () => {
    const calls: { url: string; init: { body: string; headers: Record<string, string>; redirect: string } }[] = [];
    const fetchImpl = async (url: string, init: { body: string; headers: Record<string, string>; redirect: string }) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(answer({ verdict: "PASS" })), { status: 200 });
    };
    return { calls, fetchImpl };
  };
  const base = { key: "sk-secret", model: "openai/x", system: "s", user: "u", timeoutS: 10 };
  const local = { ...base, baseUrl: "https://api.example.com/v1", privacy: "zdr" };

  it("routes OpenRouter requests, regional hosts included, to providers that collect and keep nothing, caps the output, and refuses redirects", async () => {
    for (const [host, privacy, provider] of [["openrouter.ai", "zdr", { data_collection: "deny", zdr: true }], ["eu.openrouter.ai", "zdr", { data_collection: "deny", zdr: true }], ["openrouter.ai", "no-training", { data_collection: "deny" }], ["openrouter.ai", "provider-default", undefined]] as const) {
      const { calls, fetchImpl } = capture();
      const r = await callModel({ ...base, baseUrl: `https://${host}/api/v1`, privacy, fetchImpl });
      expect(r.content).toContain("```json");
      const body = JSON.parse(calls[0].init.body);
      expect(calls[0].url).toBe(`https://${host}/api/v1/chat/completions`);
      expect(body.provider, `${host} ${privacy}`).toEqual(provider);
      expect(body.usage).toEqual({ include: true });
      expect(body.max_tokens).toBe(32000);
      expect(calls[0].init.redirect).toBe("error");
      expect(calls[0].init.headers.authorization).toBe("Bearer sk-secret");
    }
    const { calls, fetchImpl } = capture();
    await callModel({ ...local, fetchImpl });
    expect(JSON.parse(calls[0].init.body)).toEqual({ model: "openai/x", messages: [{ role: "system", content: "s" }, { role: "user", content: "u" }] });
  });

  it("never puts the key in an error, on any path", async () => {
    const res = (body: string, status = 200) => async () => new Response(body, { status });
    expect((await callModel({ ...local, fetchImpl: res("bad key sk-secret for you", 401) })).error).toBe("HTTP 401: bad key [key] for you");
    expect((await callModel({ ...local, fetchImpl: res(JSON.stringify({ error: { message: "key sk-secret\nrevoked" } })) })).error).toBe("the endpoint answered with an error: key [key] revoked");
    const thrown = async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: new Error("connect refused for sk-secret") });
    };
    expect((await callModel({ ...local, fetchImpl: thrown })).error).toBe("the request failed: connect refused for [key]");
    expect((await callModel({ ...local, fetchImpl: res("<html>") })).error).toBe("the answer is not JSON");
    expect((await callModel({ ...local, fetchImpl: res(JSON.stringify({ id: "x" })) })).error).toBe("the answer has no message content");
    expect((await callModel({ ...local, fetchImpl: res(JSON.stringify({ choices: [{ message: { content: [{ type: "reasoning", text: "x" }, { type: "text", text: "the answer" }] } }] })) })).content).toBe("the answer");
    const undici = async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }) });
    };
    expect((await callModel({ ...local, fetchImpl: undici })).error).toBe("no answer within 10s");
    const connect = async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
    };
    expect((await callModel({ ...local, fetchImpl: connect })).error).toBe("could not connect to the endpoint in time");
    const cut = res(JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "Thinking about the diff at length and" } }] }));
    expect((await callModel({ ...local, fetchImpl: cut })).error).toBe("the answer hit the output token limit before its verdict");
  });

  it("gives up when a real endpoint stops sending, before its headers or mid-answer", async () => {
    for (const midAnswer of [false, true]) {
      const api = await serve((_, res) => {
        if (midAnswer) {
          res.writeHead(200, { "content-type": "application/json" });
          res.write('{"choices": [');
        }
        return null;
      });
      try {
        const started = Date.now();
        const r = await callModel({ ...base, baseUrl: api.baseUrl, privacy: "zdr", timeoutS: 1 });
        expect(r.error).toBe("no answer within 1s");
        expect(Date.now() - started).toBeLessThan(10000);
      } finally {
        await api.close();
      }
    }
    const unanswered = () => new Promise<Response>(() => {});
    const silent = async () => ({ ok: true, status: 200, text: unanswered }) as unknown as Response;
    for (const [shape, fetchImpl] of [["headers", unanswered], ["body", silent]] as const) {
      const started = Date.now();
      expect((await callModel({ ...base, baseUrl: LOCAL, privacy: "zdr", timeoutS: 1, fetchImpl })).error, `a fetch deaf to its signal before its ${shape}`).toBe("no answer within 1s");
      expect(Date.now() - started).toBeLessThan(5000);
    }
  }, 30000);
});

describe("parseOpinion", () => {
  const fenced = (v: unknown) => `text\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;

  it("refuses an answer it cannot read, naming why on one line", () => {
    expect(parseOpinion("no block").error).toMatch(/no fenced/);
    expect(parseOpinion("```json\n{nope\n```").error).toMatch(/^the json block does not parse: [^\n]+$/);
    expect(parseOpinion(fenced({ verdict: "MAYBE" })).error).toMatch(/is not one of/);
    expect(parseOpinion(fenced({ verdict: "PASS", new_findings: {} })).error).toMatch(/must be arrays/);
  });

  it("keeps findings with a summary, maps severity words, marks findings off the diff, clips to one line and caps the lists", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ summary: `finding ${i}\n  on two lines`, severity: "BLOCKER", file: "./src/a.ts", line: 2.5 }));
    const r = parseOpinion(fenced({ verdict: "fail", new_findings: [null, "text", { file: "a.ts" }, { summary: "low", severity: "low" }, { summary: "odd", severity: "spicy", file: "b/src/a.ts:12" }, ...many], disputed: [{ reason: "no finding named" }, { finding: "x".repeat(900) }] }), ["src/a.ts"]);
    expect(r.verdict).toBe("FAIL");
    expect(r.new_findings).toHaveLength(30);
    expect(r.new_findings!.slice(0, 3)).toEqual([
      { severity: "nit", file: null, line: null, summary: "low", why: null, fix: null, in_diff: false },
      { severity: "should_fix", file: "b/src/a.ts:12", line: null, summary: "odd", why: null, fix: null, in_diff: true },
      { severity: "blocker", file: "./src/a.ts", line: null, summary: "finding 0 on two lines", why: null, fix: null, in_diff: true },
    ]);
    expect(r.disputed).toHaveLength(1);
    expect(r.disputed![0].finding!.length).toBe(600);
    expect(addedValue([{ ...r, model: "m" }, { model: "n", error: "x" }] as never)).toEqual({ models_answered: 1, models_with_new: 1, new_findings: 29, new_blockers: 28, disputed: 1, unanchored: 1 });
  });

  it("anchors file names however a model writes them, and maps the usual severity words", () => {
    const r = parseOpinion(fenced({ verdict: "PASS", new_findings: [
      { summary: "a real a/ directory", file: "a/foo.js", severity: "p0" },
      { summary: "a GitHub line anchor", file: "src/x.ts#L12-L20", severity: "suggestion" },
      { summary: "a line range", file: "./src/x.ts:12-20", severity: "severe" },
      { summary: "a prefixed path", file: "b/src/x.ts", severity: "trivial" },
      { summary: "a lockfile it never saw", file: "package-lock.json", severity: "p1" },
    ] }), ["a/foo.js", "src/x.ts"]);
    expect(r.new_findings!.map(f => [f.severity, f.in_diff])).toEqual([["blocker", true], ["nit", true], ["blocker", true], ["nit", true], ["should_fix", false]]);
  });

  it("cuts the step's own section out of the plan", () => {
    expect(stepSection(PLAN_TEXT, 1)).toBe("### Step 1 — Parse the input\n- **Files**: `src/parse.js`");
    expect(stepSection(PLAN_TEXT, 3)).toBe("");
  });
});

describe("review.cross in jig.config.json", () => {
  it("takes an OpenAI-compatible endpoint, one to five model ids and bounded limits, and fills the defaults", () => {
    expect(checkCrossReview({ models: ["openai/gpt-6.1-terra", "moonshotai/kimi-k3.1-pro"] })).toEqual([]);
    expect(checkCrossReview({ baseUrl: "http://localhost:4000/v1", models: ["m"], timeoutS: 60, maxDiffChars: 5000, privacy: "no-training" })).toEqual([]);
    for (const models of [[], ["a", "a"], ["a", "b", "c", "d", "e", "f"], ["has space"]]) expect(checkCrossReview({ models })[0], JSON.stringify(models)).toMatch(/^models must list/);
    expect(checkCrossReview({ models: ["m"], timeoutS: 301 })).toEqual(["timeoutS must be a whole number from 10 to 300"]);
    expect(checkCrossReview({ models: ["m"], privacy: "none" })).toEqual(["privacy must be one of zdr, no-training, provider-default"]);
    expect(checkCrossReview({ models: ["m"], key: "sk" })).toEqual(["key is not a review.cross field"]);
    expect(crossSettings({ review: { cross: { baseUrl: "https://openrouter.ai/api/v1/", models: ["m"] } } })).toEqual({ baseUrl: "https://openrouter.ai/api/v1", models: ["m"], timeoutS: 300, maxDiffChars: 400000, privacy: "zdr" });
    expect(crossSettings({})).toBeNull();
  });

  it("accepts and refuses the same baseUrls as the schema", () => {
    const schema = JSON.parse(readFileSync(join(JIG, "config.schema.json"), "utf8"));
    const pattern = new RegExp(schema.properties.review.properties.cross.oneOf[1].properties.baseUrl.pattern);
    expect(pattern.source).toBe(new RegExp(CROSS_BASE_URL).source);
    const good = ["https://openrouter.ai/api/v1", "https://eu.openrouter.ai/api/v1", "https://api.example.com:8443/v1", "https://h", "http://localhost", "http://127.0.0.1:4000/v1", "http://[::1]/v1"];
    const bad = ["http://api.example.com/v1", "HTTPS://api.example.com/v1", "https:///v1", "https://", "https://u:p@api.example.com/v1", "https://api.example.com/v1?x=1", "https://api.example.com/v1#f", "https://api.example.com/v1?", "https://exa mple.com/v1", "ftp://h/v1"];
    for (const url of good) expect([pattern.test(url), checkCrossReview({ baseUrl: url, models: ["m"] })], url).toEqual([true, []]);
    for (const url of bad) {
      expect(pattern.test(url), url).toBe(false);
      expect(checkCrossReview({ baseUrl: url, models: ["m"] })[0], url).toMatch(/^baseUrl must be/);
    }
  });
});

describe("the step gate leaves what the review needs", () => {
  it("records the step's start and the tree it passed, never a review of its own", async () => {
    const { root, since } = repo({ baseUrl: LOCAL, models: ["a/one"] });
    const g = await stepGate({ root, plan: PLAN, step: 1, configDir: tmpRoot, since });
    expect(g.ok).toBe(true);
    expect(g.record).toMatchObject({ since, tree: null });
    expect("crossReview" in g.record).toBe(false);
    rmSync(join(root, ".anvil-runs/x/dod/step-1.json"));
    expect((await stepGate({ root, plan: PLAN, step: 1, configDir: tmpRoot, since: "main" })).record.since).toBeNull();
  });
});

describe("what it added, counted", () => {
  it("sums each run's new findings, blockers and disputes over the steps it ran on, and its cost", () => {
    expect(crossTotals([])).toBeNull();
    expect(crossTotals([
      { status: "ran", added: { new_findings: 2, new_blockers: 1, disputed: 0, unanchored: 1 }, models: [{ usage: { cost_usd: 0.0041 } }, { usage: null }] },
      { status: "ran", added: { new_findings: 0, new_blockers: 0, disputed: 1, unanchored: 0 }, models: [{ usage: { cost_usd: 0.002 } }] },
      { status: "skipped", reason: "no key" },
    ])).toEqual({ steps: 3, ran: 2, new_findings: 2, new_blockers: 1, disputed: 1, unanchored: 1, steps_with_new: 1, cost_usd: 0.0061 });
  });

  it("reads them from the cross-review artifacts into each run's metrics", () => {
    const dir = join(tmpRoot, `metrics-${++n}`);
    mkdirSync(join(dir, "anvil-step-1-cross/demo/cross"), { recursive: true });
    writeFileSync(join(dir, "anvil-step-1-cross/demo/cross/step-1.json"), JSON.stringify({ status: "ran", added: { new_findings: 3, new_blockers: 0, disputed: 2 }, models: [] }));
    const run = computeRun(collectRun({ dir, slug: "demo" }), { label: "t" });
    expect(run.cross_review).toEqual({ steps: 1, ran: 1, new_findings: 3, new_blockers: 0, disputed: 2, unanchored: 0, steps_with_new: 1, cost_usd: null });
    expect(computeRun(collectRun({ dir: join(tmpRoot, "nothing-here"), slug: "demo" }), { label: "t" }).cross_review).toBeNull();
    mkdirSync(join(dir, "anvil-step-1/demo/cross"), { recursive: true });
    writeFileSync(join(dir, "anvil-step-1/demo/cross/step-1.json"), JSON.stringify({ status: "ran", added: { new_findings: 99, new_blockers: 99, disputed: 0 }, models: [] }));
    expect(computeRun(collectRun({ dir, slug: "demo" }), { label: "t" }).cross_review, "a cross file inside a worker's own records is ignored").toMatchObject({ new_findings: 3 });
  });
});

describe("cross-review.mjs on the command line", () => {
  it("writes the review where the job uploads it, prints null when review.cross is unset, and refuses bad arguments", async () => {
    const api = await serve(() => ({ status: 200, body: answer({ verdict: "PASS" }) }));
    try {
      const { root, since } = repo({ baseUrl: api.baseUrl, models: ["a/one"] });
      const outDir = join(tmpRoot, `out-${n}`);
      const out: string[] = [];
      expect(await main(["--plan", PLAN, "--step", "1", "--since", since, "--root", root, "--out-dir", outDir], { out: (s: string) => out.push(s), err: () => {}, env: { [KEY_ENV]: "k" } })).toBe(0);
      const written = JSON.parse(readFileSync(join(outDir, "x/cross/step-1.json"), "utf8"));
      expect(written).toMatchObject({ plan: PLAN, step: 1, status: "ran", added: { models_answered: 1 } });
      expect(JSON.parse(out[0]).status).toBe("ran");
    } finally {
      await api.close();
    }
    const off = repo(undefined);
    const quiet: string[] = [];
    expect(await main(["--plan", PLAN, "--step", "1", "--since", off.since, "--root", off.root, "--out-dir", join(tmpRoot, "unwritten")], { out: (s: string) => quiet.push(s), err: () => {} })).toBe(0);
    expect(quiet).toEqual(["null"]);
    expect(existsSync(join(tmpRoot, "unwritten"))).toBe(false);
    const broken: string[] = [];
    expect(await main(["--plan", PLAN, "--step", "1", "--root", off.root, "--config", join(tmpRoot, "no-such.json")], { out: (s: string) => broken.push(s), err: () => {} })).toBe(0);
    expect(JSON.parse(broken[0])).toEqual({ status: "error", reason: `--config ${join(tmpRoot, "no-such.json")} does not exist` });
    const err: string[] = [];
    expect(await main(["--plan", PLAN, "--step", "x"], { out: () => {}, err: (s: string) => err.push(s) })).toBe(2);
    expect(err[0]).toBe("cross-review: --step must be a positive integer");
  });
});
