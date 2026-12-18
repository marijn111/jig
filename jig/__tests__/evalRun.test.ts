import { afterAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BASE_ARGS, caseNames, graded, judgeCall, main, markdown, parseArgs, summarize } from "@/jig/bin/eval-run.mjs";
import { JIG } from "./paths";

const RUNNER = join(JIG, "bin/eval-run.mjs");
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-eval-run-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

type Call = { argv: string[]; cases: string[] };
type Row = { name: string; with: number | null; without: number | null; delta: number | null; costUsd: number; durationSeconds: number; erroredRuns: number; runs: number };
type Summary = { claudeVersion: string; cases: Row[]; call: { error: string | null; signal: string | null }; totals: { cases: number; with: number; without: number; delta: number; costUsd: number; durationSeconds: number; erroredRuns: number; runs: number }; failed: boolean; failures: string[]; partial: boolean };

const STUB = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
const flag = n => { const i = argv.indexOf(n); return i === -1 ? null : argv[i + 1]; };
const glob = flag("--case");
const re = glob ? new RegExp("^" + glob.replace(/\\*/g, ".*").replace(/\\?/g, ".") + "$") : null;
const evalDir = path.join(argv[2], "evals");
const cases = fs.readdirSync(evalDir).filter(n => fs.existsSync(path.join(evalDir, n, "prompt.md")) && (!re || re.test(n))).sort();
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ argv, cases }) + "\\n");
const mode = process.env.STUB_MODE || "ok";
const outDir = flag("--output-dir");
const scores = JSON.parse(process.env.STUB_SCORES || "{}");
const errs = JSON.parse(process.env.STUB_ERRORS || "{}");
const run = (cost, error = null, scored = true) => ({ score: 1, costUsd: cost, judgeCostUsd: 0.01, durationSeconds: 10, error, graders: [{ name: "g", passed: scored, scored }] });
const write = (kept, extra = {}) => {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "aggregate-result.json"), JSON.stringify({
    schemaVersion: 1, claudeVersion: "9.9.9", durationSeconds: 120, costUsd: 4.25, partial: false, ...extra,
    cases: kept.map(name => {
      const [w, wo] = scores[name] || [1, 0.5];
      const e = errs[name];
      return { name, aggregates: { score: w, passRate: w, scoreWithout: wo, passRateWithout: wo, delta: w - wo },
        arms: { with: [run(0.5, e === "with" ? "session crashed" : e === "timeout" ? "timed out after 900s" : null, e !== "with"), run(0.24, e === "with" ? "session crashed again" : e === "timeout" ? "timed out after 900s" : null, e !== "with")], without: [run(0.25, e === "some" ? { message: "turn | limit" } : null)] } };
    }),
  }));
};
if (mode === "nojson") process.exit(1);
if (mode === "auth") { write([], { partial: true, partialReason: "auth_failed" }); process.exit(2); }
if (mode === "ceiling") { write(cases.slice(1), { partial: true, partialReason: "cost_ceiling" }); process.exit(2); }
if (mode === "drop") { write(cases.slice(1)); process.exit(0); }
if (mode === "selfkill") { write(cases.slice(0, 1), { partial: true, partialReason: "interrupted" }); process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000); }
else if (mode === "wait") {
  process.on("SIGTERM", () => { write(cases.slice(0, 1), { partial: true, partialReason: "interrupted" }); process.exit(130); });
  fs.writeFileSync(process.env.STUB_LOG + ".ready", "");
  setInterval(() => {}, 1000);
} else { write(cases); process.exit(cases.some(n => (scores[n] || [1])[0] < 1) ? 1 : 0); }
`;

const PROMPT = "---\nruns: 3\nmax_turns: 10\ntimeout_seconds: 300\nallowed_tools: [Bash]\n---\nSay hello.\n";
const GRADER = "---\ntype: regex\ntarget: last_message\n---\nhello\n";
let seq = 0;

function fixture() {
  const root = join(tmpRoot, `f${++seq}`);
  const files: Record<string, string> = {
    "plugin/.claude-plugin/plugin.json": JSON.stringify({ name: "fx", version: "0.1.0", description: "fixture" }),
    "plugin/evals/README.md": "# evals\n",
    "bin/claude": STUB,
  };
  for (const c of ["alpha", "beta", "gamma-h", "delta-h"]) {
    files[`plugin/evals/${c}/prompt.md`] = PROMPT;
    files[`plugin/evals/${c}/graders/check.md`] = GRADER;
  }
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  chmodSync(join(root, "bin/claude"), 0o755);
  return root;
}

const argsFor = (root: string, extra: string[] = []) => ["--plugin", join(root, "plugin"), "--out", join(root, "out"), "--results", join(root, "results"), "--claude", join(root, "bin/claude"), ...extra];

function collect(root: string) {
  const results = join(root, "results");
  const calls: Call[] = existsSync(join(root, "calls.jsonl")) ? readFileSync(join(root, "calls.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l)) : [];
  const summary: Summary | null = existsSync(join(results, "summary.json")) ? JSON.parse(readFileSync(join(results, "summary.json"), "utf8")) : null;
  const md = existsSync(join(results, "summary.md")) ? readFileSync(join(results, "summary.md"), "utf8") : "";
  return { calls, summary, md, results };
}

async function runIn(root: string, args: string[] = [], env: Record<string, string> = {}) {
  const log: string[] = [];
  const err: string[] = [];
  const code = await main(argsFor(root, args), { log: (m: string) => log.push(m), err: (m: string) => err.push(m) }, {
    env: { ...process.env, GITHUB_ACTIONS: "", STUB_LOG: join(root, "calls.jsonl"), ...env },
    stdio: "ignore",
  });
  return { code, ...collect(root), log: log.join("\n"), err: err.join("\n") };
}

describe("eval-run arguments", () => {
  it("parses the passthrough flags, everything after --, and rejects bad values", () => {
    expect(parseArgs(["--case", "a*", "--max-cost-usd=12.5", "-j", "3", "--trust-plugin", "--", "--model", "m", "--runs", "1"])).toMatchObject({ caseGlob: "a*", maxCost: 12.5, concurrency: 3, trust: true, extra: ["--model", "m", "--runs", "1"] });
    expect(() => parseArgs(["--max-cost-usd", "-1"])).toThrow();
    expect(() => parseArgs(["-j", "9"])).toThrow(/1 to 8/);
    expect(() => parseArgs(["--bogus"])).toThrow(/unknown argument/);
  });

  it("names cases as validate-shim finds them, a frontmatter name first", () => {
    const root = fixture();
    writeFileSync(join(root, "plugin/evals/beta/prompt.md"), PROMPT.replace("runs: 3", "name: renamed\nruns: 3"));
    mkdirSync(join(root, "plugin/evals/group/nested/graders"), { recursive: true });
    writeFileSync(join(root, "plugin/evals/group/nested/prompt.md"), PROMPT);
    expect(caseNames(join(root, "plugin/evals"))).toEqual(["alpha", "delta-h", "gamma-h", "nested", "renamed"]);
  });
});

describe("eval-run against a stub claude", () => {
  it("renders once, makes one call with the passthrough flags and no --json, and merges its result", async () => {
    const root = fixture();
    const res = await runIn(root, ["--trust-plugin", "-j", "2", "--max-cost-usd", "40", "--case", "*a*", "--", "--model", "m1", "--judge-model", "m2"], { STUB_SCORES: JSON.stringify({ beta: [0.5, 0.5] }) });
    expect(res.code, res.err).toBe(0);
    expect(existsSync(join(root, "out/.jig-rendered"))).toBe(true);
    expect(res.calls).toHaveLength(1);
    const { argv, cases } = res.calls[0];
    expect(argv.slice(0, 3)).toEqual(["plugin", "eval", join(root, "out")]);
    expect(argv.join(" ")).toContain(BASE_ARGS.join(" "));
    expect(argv).not.toContain("--json");
    expect(argv.join(" ")).toContain(`--output-dir ${res.results} --case *a* --trust-plugin -j 2 --max-cost-usd 40 --model m1 --judge-model m2`);
    expect(cases).toEqual(["alpha", "beta", "delta-h", "gamma-h"]);

    const s = res.summary!;
    expect(s.claudeVersion).toBe("9.9.9");
    expect(s.cases.map(c => c.name)).toEqual(["alpha", "beta", "delta-h", "gamma-h"]);
    expect(s.cases[1]).toMatchObject({ with: 0.5, without: 0.5, delta: 0, erroredRuns: 0, runs: 3 });
    expect(s.cases[0].costUsd).toBeCloseTo(1.02);
    expect(s.cases[0].durationSeconds).toBe(30);
    expect(s.totals).toMatchObject({ cases: 4, costUsd: 4.25, durationSeconds: 120, runs: 12, erroredRuns: 0 });
    expect(s.totals.with).toBeCloseTo(0.875);
    expect(s.failed).toBe(false);
    expect(res.md).toContain("| Case | WITH | W/OUT | Δ | Errors | Cost | Duration |");
    expect(res.md).toContain("| `beta` | 0.50 | 0.50 | +0.00 | 0/3 | $1.02 | 30 s |");
    expect(res.md).toMatch(/\| \*\*Total\*\* \| 0\.88 \| 0\.50 \| \+0\.38 \| 0\/12 \| \$4\.25 \| 120 s \|/);
    expect(res.md).toContain("CLI 9.9.9");
    expect(res.md).not.toMatch(/PARTIAL|FAILED/);
    expect(res.log).toContain("| `alpha` |");
  });

  it("leaves out the flags that were not given", async () => {
    const { argv } = (await runIn(fixture())).calls[0];
    for (const f of ["--case", "--trust-plugin", "-j", "--max-cost-usd", "--json"]) expect(argv).not.toContain(f);
  });

  it("counts errored runs, warns about them, and fails a case whose every with-plugin run errored before it was graded", async () => {
    const some = await runIn(fixture(), [], { GITHUB_ACTIONS: "true", STUB_ERRORS: JSON.stringify({ beta: "some" }) });
    expect(some.code).toBe(0);
    expect(some.md).toContain("| `beta` | 1.00 | 0.50 | +0.50 | 1/3: turn \\| limit |");
    expect(some.summary!.totals.erroredRuns).toBe(1);
    expect(some.log).toContain("::warning::beta: 1 of 3 run(s) errored: turn | limit");
    const dead = await runIn(fixture(), [], { STUB_ERRORS: JSON.stringify({ "gamma-h": "with" }) });
    expect(dead.code).toBe(1);
    expect(dead.md).toContain("> **FAILED:** every with-plugin run of gamma-h errored before it could be graded");
    expect(dead.md).toContain("2/3: session crashed");
    expect(dead.err).toContain("eval-run: warning: gamma-h: 2 of 3 run(s) errored");
  });

  it("does not fail a case whose with-plugin runs all timed out but were graded, and still warns", async () => {
    const res = await runIn(fixture(), [], { GITHUB_ACTIONS: "true", STUB_ERRORS: JSON.stringify({ "gamma-h": "timeout" }) });
    expect(res.code, res.md).toBe(0);
    expect(res.summary!.failed).toBe(false);
    expect(res.md).toContain("| `gamma-h` | 1.00 | 0.50 | +0.50 | 2/3: timed out after 900s |");
    expect(res.md).not.toContain("FAILED");
    expect(res.log).toContain("::warning::gamma-h: 2 of 3 run(s) errored: timed out after 900s");
  });

  it("judges a timed-out run graded by its graders, and by its error text when it has none", () => {
    expect(graded({ error: "timed out after 900s", graders: [{ scored: true }] })).toBe(true);
    expect(graded({ error: "timed out after 900s", graders: [{ scored: false }] })).toBe(false);
    expect(graded({ error: "timed out after 900s" })).toBe(true);
    expect(graded({ error: "spawn failed" })).toBe(false);
  });

  it("exits 0 on a result the cost ceiling cut short, and shows it as partial", async () => {
    const res = await runIn(fixture(), [], { STUB_MODE: "ceiling", GITHUB_ACTIONS: "true" });
    expect(res.code).toBe(0);
    expect(res.md).toContain("> **PARTIAL:** cost_ceiling");
    expect(res.log).toContain("::warning::partial result: cost_ceiling");
  });

  it("exits 1 when the call leaves no result, a rejected credential or a case out, and never reads a stale result", async () => {
    const root = fixture();
    mkdirSync(join(root, "results"), { recursive: true });
    writeFileSync(join(root, "results/aggregate-result.json"), JSON.stringify({ claudeVersion: "old", cases: [] }));
    const nojson = await runIn(root, [], { STUB_MODE: "nojson" });
    expect(nojson.code).toBe(1);
    expect(nojson.md).toContain("> **FAILED:** claude plugin eval exited 1 without a result");
    const auth = await runIn(fixture(), [], { STUB_MODE: "auth" });
    expect(auth.code).toBe(1);
    expect(auth.md).toContain("> **FAILED:** the call stopped early: auth_failed");
    const drop = await runIn(fixture(), [], { STUB_MODE: "drop" });
    expect(drop.code).toBe(1);
    expect(drop.summary!.call.error).toBe("no result for alpha");
  });

  it("summarizes what a call killed by a signal left, and exits 1", async () => {
    const res = await runIn(fixture(), [], { STUB_MODE: "selfkill" });
    expect(res.code).toBe(1);
    expect(res.summary!.call.signal).toBe("SIGTERM");
    expect(res.summary!.cases.map(c => c.name)).toEqual(["alpha"]);
    expect(res.md).toContain("> **FAILED:** claude plugin eval was stopped by SIGTERM");
    expect(res.md).toContain("> **PARTIAL:** interrupted");
  });

  it("passes SIGTERM on to the CLI and still summarizes its partial result", async () => {
    const root = fixture();
    const log = join(root, "calls.jsonl");
    const child = spawn(process.execPath, [RUNNER, ...argsFor(root)], { env: { ...process.env, STUB_LOG: log, STUB_MODE: "wait" }, stdio: "ignore" });
    const exited = new Promise<number | null>(resolve => child.on("close", code => resolve(code)));
    for (let i = 0; i < 200 && !existsSync(`${log}.ready`); i++) await new Promise(r => setTimeout(r, 50));
    expect(existsSync(`${log}.ready`)).toBe(true);
    child.kill("SIGTERM");
    expect(await exited).toBe(1);
    const { summary, md } = collect(root);
    expect(summary!.cases.map(c => c.name)).toEqual(["alpha"]);
    expect(md).toContain("> **PARTIAL:** interrupted");
  }, 20_000);

  it("exits 1 when claude cannot start, and 2 when no case matches", async () => {
    const root = fixture();
    expect((await runIn(root, ["--case", "zzz"])).code).toBe(2);
    const res = await runIn(root, ["--claude", join(root, "missing-claude")]);
    expect(res.code).toBe(1);
    expect(res.summary!.call.error).toMatch(/could not start claude/);
  });
});

describe("eval-run summary", () => {
  it("shows a one-arm case's missing W/OUT and Δ as a dash", () => {
    const call = judgeCall(["solo"], { status: 0, signal: null }, { claudeVersion: "2.1.294", costUsd: 0.5, durationSeconds: 9, cases: [{ name: "solo" }] }, undefined);
    const result = { cases: [{ name: "solo", aggregates: { score: 1, passRate: 1 }, arms: { with: [{ costUsd: 0.5, durationSeconds: 9 }] } }] };
    expect(markdown(summarize(call, result))).toContain("| `solo` | 1.00 | — | — | 0/1 | $0.50 | 9 s |");
  });

  it("prints its help and refuses an unknown flag as a CLI", () => {
    const help = spawnSync(process.execPath, [RUNNER, "--help"], { encoding: "utf8" });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Exit codes:");
    const bad = spawnSync(process.execPath, [RUNNER, "--nope"], { encoding: "utf8" });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toMatch(/^eval-run: unknown argument: --nope/);
  });
});
