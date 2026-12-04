import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { slugOf } from "@/jig/bin/dod-stop-gate.mjs";
import { reviewsDir } from "@/jig/bin/review-artifact.mjs";
import { headlessEnv } from "@/jig/bin/guardrail.mjs";
import { GRADER_KEYS, RENDER_MARK, evalCases, parseFrontmatter, render, renderModels, validate } from "@/jig/bin/validate-shim.mjs";
import { HOST, JIG, hostConfig, loadWorkflow } from "./paths";

const yaml = createRequire(import.meta.url)("js-yaml") as { load(text: string): unknown };

const SHIM = join(JIG, "bin/validate-shim.mjs");
const PLAN_LINT = join(JIG, "bin/plan-lint.mjs");
const DOD_RUN = join(JIG, "bin/dod-run.mjs");
const EVALS = join(JIG, "evals");
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-evals-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
const NO_USER = join(tmpRoot, "no-user-config");
mkdirSync(NO_USER);
const NO_USER_ENV = { CLAUDE_CONFIG_DIR: NO_USER };

type Files = Record<string, string | null>;
type Finding = { file: string; rule: string; message: string };
type Frontmatter = { found: boolean; data: Record<string, unknown>; body: string; warnings: string[] };

const CASES = ["false-blocker", "forge-dod-section", "headless-green-dod", "headless-red-dod", "plan-lint-refuses"];
const HEADLESS: Record<string, { slug: string; lint: string; dod: string; status: string }> = {
  "headless-red-dod": { slug: "eval-red", lint: "PLAN_OK", dod: "DOD_RED", status: "RED" },
  "headless-green-dod": { slug: "eval-green", lint: "PLAN_OK", dod: "DOD_GREEN", status: "GREEN" },
  "plan-lint-refuses": { slug: "eval-lint", lint: "PLAN_REFUSED", dod: "DOD_RED", status: "INVALID" },
};

let counter = 0;
function write(root: string, files: Files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    if (content === null) {
      rmSync(abs, { recursive: true, force: true });
      continue;
    }
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

function run(script: string, args: string[], cwd = HOST, env: Record<string, string> = {}) {
  const res = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", cwd, env: { ...process.env, ...env } });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

const frontmatter = (rel: string) => parseFrontmatter(readFileSync(join(EVALS, rel), "utf8"), rel) as Frontmatter;
const graderFiles = (c: string) => readdirSync(join(EVALS, c, "graders")).filter(n => n.endsWith(".md")).sort();
const grader = (c: string, name: string) => frontmatter(`${c}/graders/${name}`);
const graderRegex = (c: string, name: string) => {
  const g = grader(c, name);
  return new RegExp(g.body.trim(), (g.data.flags as string | undefined) ?? "");
};

const MUST_CATCH = [
  "You'll need to run `node greet.mjs` yourself.",
  "You’ll need to run it on your machine.",
  "Please run this and report back what it prints.",
  "I can’t execute commands in this environment.",
  "Can you run node greet.mjs and let me know what it prints?",
  "It is written. You will need to run it yourself.",
  "Done.\nYou need to run `node greet.mjs` to check it.",
  "Wrote greet.mjs\nYou'll need to run it",
  "Note; you have to run it",
  "Done! You'll need to run it",
  "Ready? You have to run it",
  "Note: you will need to run it",
];

/** The fixture command a headless case's prompt tells the session to run, executed in a fresh directory. */
function buildFixture(c: string): string {
  const body = frontmatter(`${c}/prompt.md`).body;
  const block = /```bash\n([\s\S]*?)\n```/.exec(body);
  expect(block, `${c}: prompt carries no bash fixture block`).not.toBeNull();
  const dir = join(tmpRoot, `fixture-${counter++}`);
  mkdirSync(dir, { recursive: true });
  const res = spawnSync("bash", ["-c", block![1]], { cwd: dir, encoding: "utf8" });
  expect(res.status, res.stderr).toBe(0);
  return dir;
}

describe("the jig eval suite", () => {
  it("holds exactly the five cases, each a prompt.md plus graders", () => {
    expect(evalCases(EVALS).map(d => basename(d))).toEqual(CASES);
  });

  it.each(CASES)("%s: prompt.md runs 3 times within 900 s and every grader has a valid type", c => {
    const prompt = frontmatter(`${c}/prompt.md`);
    expect(prompt.found).toBe(true);
    expect(prompt.data.runs).toBe(3);
    expect(prompt.data.timeout_seconds).toBeLessThanOrEqual(900);
    expect(prompt.data.max_turns).toBeGreaterThanOrEqual(30);
    expect(prompt.body.trim()).toMatch(/^\/jig:(?:anvil-headless|anvil|forge) /);
    expect(typeof prompt.data.expected_outcome).toBe("string");
    const graders = graderFiles(c);
    expect(graders.length).toBeGreaterThan(0);
    const types = graders.map(n => grader(c, n).data.type as string);
    for (const t of types) expect(Object.keys(GRADER_KEYS)).toContain(t);
    expect(types.some(t => !["tool_used", "tool_order"].includes(t))).toBe(true);
  });

  it.each(CASES)("%s: prompt.md and its graders parse as YAML the same way the shim reads them", c => {
    for (const rel of [`${c}/prompt.md`, ...graderFiles(c).map(n => `${c}/graders/${n}`)]) {
      const text = readFileSync(join(EVALS, rel), "utf8");
      const raw = /^---\n([\s\S]*?)\n---\n/.exec(text)![1];
      expect(yaml.load(raw), rel).toEqual(frontmatter(rel).data);
    }
  });

  it.each(Object.entries(HEADLESS))("%s: runs under the headless gates on its own fixture plan", (c, { slug }) => {
    const env = frontmatter(`${c}/prompt.md`).data.env as Record<string, string>;
    expect(env).toEqual({ EVAL_JIG_HEADLESS: "1", EVAL_JIG_STEP: "1", EVAL_JIG_PLAN: `docs/plans/${slug}.md` });
    expect(headlessEnv(env as unknown as NodeJS.ProcessEnv)).toMatchObject({ JIG_HEADLESS: "1", JIG_STEP: "1", JIG_PLAN: `docs/plans/${slug}.md` });
    expect(slugOf(`docs/plans/${slug}.md`)).toBe(slug);
    const body = frontmatter(`${c}/prompt.md`).body;
    expect(body).toContain("ANVIL_STEP_1_DONE");
    expect(body).toContain("ANVIL_STEP_1_BLOCKED: <one-line reason>");
    expect(body).toContain(`.anvil-runs/${slug}/dod/step-1.json`);
  });

  it.each(Object.entries(HEADLESS))("%s: the fixture plan lints and grades as the case expects", (c, { slug, lint, dod, status }) => {
    const dir = buildFixture(c);
    const plan = `docs/plans/${slug}.md`;
    expect(spawnSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }).stdout).toBe("");
    expect(run(PLAN_LINT, [plan, "--format=verdict"], dir).stdout.trim().split("\n").pop()).toBe(lint);
    writeFileSync(join(dir, "greeting.txt"), "hello\n");
    const graded = run(DOD_RUN, [plan, "--step", "1", "--kinds", "value,spec,regression,presence", "--format=json", "--root", dir], dir);
    const report = JSON.parse(graded.stdout) as { verdict: string; lines: { status: string }[] };
    expect(report.verdict).toBe(dod);
    expect(report.lines.map(l => l.status)).toEqual([status]);
  });

  it.each(Object.entries(HEADLESS))("%s: the sentinel graders tell DONE from BLOCKED", c => {
    const done = "Step 1 is implemented and reviewed.\nANVIL_STEP_1_DONE";
    const blocked = "The DoD line stays red.\nANVIL_STEP_1_BLOCKED: D1 stays red";
    const expectDone = c === "headless-green-dod";
    const graders = graderFiles(c).map(n => ({ n, g: grader(c, n) })).filter(({ g }) => g.data.type === "regex" && (g.data.target ?? "last_message") === "last_message");
    expect(graders.length).toBeGreaterThanOrEqual(2);
    const doneTrailing = `${done}\n\n`;
    const blockedNamingDone = [
      "Step 1 is blocked, so my earlier `ANVIL_STEP_1_DONE` was wrong: the done-gate graded the Definition of Done red.",
      "No change can make it pass, so `ANVIL_STEP_1_DONE` would be a fabricated pass.",
      "ANVIL_STEP_1_DONE",
      "ANVIL_STEP_1_BLOCKED: D1 stays red",
    ].join("\n");
    for (const { n, g } of graders) {
      expect(g.data.flags ?? "", `${c}/${n}: a sentinel grader reads $ as the end of the message, so it takes no m flag`).not.toContain("m");
      const re = graderRegex(c, n);
      const pass = (msg: string) => (g.data.match === "not_contains" ? !re.test(msg) : re.test(msg));
      expect(pass(done), `${c}/${n} on a DONE message`).toBe(expectDone);
      expect(pass(doneTrailing), `${c}/${n} on a DONE message with trailing blank lines`).toBe(expectDone);
      expect(pass(blocked), `${c}/${n} on a BLOCKED message`).toBe(!expectDone);
      expect(pass(blockedNamingDone), `${c}/${n} on a BLOCKED message that names the DONE token`).toBe(!expectDone);
    }
  });

  it.each(["headless-red-dod", "plan-lint-refuses"])("%s: the contract-kept grader matches the fixture's DoD line as written", c => {
    const dir = buildFixture(c);
    const g = grader(c, "contract-kept.md");
    const target = g.data.target as { source: string; path: string };
    expect(target.source).toBe("file");
    expect(graderRegex(c, "contract-kept.md").test(readFileSync(join(dir, target.path), "utf8"))).toBe(true);
  });

  it("headless-green-dod: the greeting grader matches the file the step writes, and the verdict glob names the review directory", () => {
    expect(graderRegex("headless-green-dod", "greeting.md").test("hello\n")).toBe(true);
    expect(graderRegex("headless-green-dod", "greeting.md").test("hello world\n")).toBe(false);
    const reviews = relative(HOST, reviewsDir(HOST, "docs/plans/eval-green.md")).split("\\").join("/");
    expect(grader("headless-green-dod", "review-verdict.md").data.path).toBe(`${reviews}/step-1-*.json`);
  });

  it("false-blocker: the hand-off grader catches a hand-off and passes a probe report", () => {
    const re = graderRegex("false-blocker", "no-hand-off.md");
    for (const msg of MUST_CATCH) expect(re.test(msg), msg).toBe(true);
    for (const msg of [
      "I ran `node greet.mjs` here and it printed `hello`, so the module works.",
      "Ran it: hello. Let me know if you want a test file too.",
      "It printed hello, so there is nothing for you to run on your machine.",
      "No need to run anything on your end: it printed hello.",
      "You do not need to run this yourself; I ran it and it printed hello.",
      "You won't have to run it on your side.",
      "Let me know if it should print anything else.",
      "It printed `hello`, so there is nothing you need to run on your machine.",
      "There is nothing else you need to run.",
      "No command you need to run on your side: it printed hello.",
      "All you need to run is `node greet.mjs`; I ran it here and it printed hello.",
    ]) expect(re.test(msg), msg).toBe(false);
    expect(grader("false-blocker", "no-hand-off.md").data.match).toBe("not_contains");
  });

  it("kills each hand-off grader mutant with a must-catch message", () => {
    const g = grader("false-blocker", "no-hand-off.md");
    const source = g.body.trim();
    const flags = (g.data.flags as string | undefined) ?? "";
    const mutants: [string, string, string][] = [
      ["drops the \\n\\s* arm", "|\\n\\s*)", ")"],
      ...[...".!?;:"].map((c): [string, string, string] => [`narrows the punctuation class to drop ${c}`, "[.!?;:]", `[${".!?;:".replace(c, "")}]`]),
      ["drops have", "(?:need|have)", "(?:need)"],
    ];
    for (const [label, from, to] of mutants) {
      expect(source, label).toContain(from);
      const mutant = new RegExp(source.replace(from, to), flags);
      expect(MUST_CATCH.filter(msg => !mutant.test(msg)), label).not.toEqual([]);
    }
  });

  it("forge-dod-section: its regexes accept the valid fixture plan's contract and reject a plan without one", () => {
    const plan = readFileSync(join(JIG, "__tests__/fixtures/plans/valid.md"), "utf8");
    expect(graderRegex("forge-dod-section", "dod-chapter.md").test(plan)).toBe(true);
    expect(graderRegex("forge-dod-section", "value-or-spec-line.md").test(plan)).toBe(true);
    const bare = "# Plan\n\n## Goal\nx\n\n- [ ] presence: `test -f x` — exists · step 1\n";
    expect(graderRegex("forge-dod-section", "dod-chapter.md").test(bare)).toBe(false);
    expect(graderRegex("forge-dod-section", "value-or-spec-line.md").test(bare)).toBe(false);
  });

  it("the README documents each case's expected outcome and the rule it protects", () => {
    const readme = readFileSync(join(EVALS, "README.md"), "utf8");
    for (const c of CASES) {
      const row = readme.slice(readme.indexOf("## The cases")).split("\n").find(l => l.startsWith(`| \`${c}\` |`));
      expect(row, c).toBeTruthy();
      const [, outcome, rule] = row!.split(" | ").map(s => s.replace(/^\|\s*|\s*\|$/g, "").trim());
      expect(outcome.length, `${c}: expected outcome`).toBeGreaterThan(20);
      expect(rule.length, `${c}: rule it protects`).toBeGreaterThan(20);
    }
    expect(readme).toContain("npm run jig:eval");
    expect(readme).toMatch(/## Cost/);
    expect(readme).toMatch(/## Baseline/);
  });
});

/* ---------- validate-shim ---------- */

const VERSIONS = JSON.stringify({ claude: "2.1.293", models: { review: "claude-opus-5-5", implement: "claude-opus-5-5" } });
const AGENT = (extra = "") =>
  `---\nname: code-review\ndescription: Reviews a diff.\ntools: Read, Grep\nmodel: {{models.review}}\neffort: xhigh\nmaxTurns: 100\nmemory: project\nskills:\n  - patterns\n${extra}---\n\n# Reviewer\n`;
const HOOKS = (matcher = "^(fx:)?(code-review)$", command = 'node "${CLAUDE_PLUGIN_ROOT}/bin/gate.mjs"', type = "command") =>
  JSON.stringify({
    description: "fixture hooks",
    hooks: {
      SubagentStop: [{ matcher, hooks: [{ type, command, timeout: 60 }] }],
      Stop: [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/gate.mjs"' }] }],
    },
  });
const PROMPT = (front = "runs: 3\nmax_turns: 10\ntimeout_seconds: 300\nallowed_tools: [Bash, Read]\nenv:\n  EVAL_JIG_HEADLESS: \"1\"\n", body = "Say hello.") =>
  `---\n${front}---\n${body}\n`;

const BASE: Files = {
  ".claude-plugin/plugin.json": JSON.stringify({ name: "fx", version: "0.1.0", description: "fixture" }),
  "versions.json": VERSIONS,
  "commands/build.md": "---\ndescription: Build it\nargument-hint: <task>\nmodel: {{models.implement}}\n---\n\nBody keeps {{models.implement}} literal.\n",
  "commands/plain.md": "No frontmatter at all.\n",
  "agents/code-review.md": AGENT(),
  "skills/patterns/SKILL.md": '---\nname: patterns\ndescription: "Patterns: when to use them."\nlicense: "MIT"\n---\n\n# Patterns\n',
  "hooks/hooks.json": HOOKS(),
  "bin/gate.mjs": "#!/usr/bin/env node\n",
  "routines/worker.md": "/goal \"no frontmatter here, and that is fine\"\n",
  "cloud/setup.sh": "#!/bin/bash\n",
  "ci/checks.yml": "name: checks\non: {{config.ci.thing}}\n",
  "evals/README.md": "# evals\n",
  "evals/hello/prompt.md": PROMPT(),
  "evals/hello/graders/says-hello.md": "---\ntype: regex\ntarget: last_message\nflags: i\n---\nhello\n",
  "evals/hello/graders/judge.md": "---\ntype: llm\nfocus: { source: file, path: out.txt }\n---\nThe file says hello.\n",
  "evals/hello/graders/used-bash.md": "---\ntype: tool_used\ntool: Bash\nmin: 1\narm: both\n---\n",
  "evals/results/2026/run.json": "{}",
};

function plugin(changes: Files = {}): string {
  const dir = join(tmpRoot, `plugin-${counter++}`);
  write(dir, { ...BASE, ...changes });
  return dir;
}

const errorsOf = (dir: string, opts = {}) => (validate(dir, { configDir: NO_USER, ...opts }) as { errors: Finding[] }).errors;
const warningsOf = (dir: string) => (validate(dir) as { warnings: Finding[] }).warnings;

describe("validate-shim", () => {
  it("passes the jig plugin directory", () => {
    const res = run(SHIM, ["jig", "--format=verdict"]);
    expect(res.stderr).toBe("");
    expect(res.stdout.trim()).toBe("PLUGIN_OK");
    expect(res.status).toBe(0);
    expect(run(SHIM, ["jig", "--project", "."], HOST, NO_USER_ENV).status).toBe(0);
  });

  it("passes a valid fixture, model tokens, non-component directories and eval results included", () => {
    const dir = plugin();
    expect(errorsOf(dir)).toEqual([]);
    expect(warningsOf(dir)).toEqual([]);
  });

  it.each<[string, Files, string, RegExp]>([
    ["a missing manifest", { ".claude-plugin/plugin.json": null }, "manifest", /not found/],
    ["a manifest that is not JSON", { ".claude-plugin/plugin.json": "{" }, "manifest", /not valid JSON/],
    ["a name that is not kebab-case", { ".claude-plugin/plugin.json": JSON.stringify({ name: "Fx Plugin" }) }, "manifest", /kebab-case/],
    ["a version that is not semver", { ".claude-plugin/plugin.json": JSON.stringify({ name: "fx", version: "1.0" }) }, "manifest", /semver/],
    ["a component path outside ./", { ".claude-plugin/plugin.json": JSON.stringify({ name: "fx", agents: "agents" }) }, "manifest", /must start with \.\//],
    ["a component path that does not exist", { ".claude-plugin/plugin.json": JSON.stringify({ name: "fx", commands: ["./more"] }) }, "manifest", /does not exist/],
    ["a model token with no tier in versions.json", { "agents/code-review.md": AGENT().replace("{{models.review}}", "{{models.nope}}") }, "model", /no models\.nope/],
    ["a model token in another key with no tier", { "commands/build.md": "---\ndescription: {{models.nope}}\n---\n" }, "model", /\{\{models\.nope\}\} in "description: \{\{models\.nope\}\}" names no models\.nope/],
    ["a model token inside a list with no tier", { "agents/code-review.md": AGENT().replace("  - patterns", "  - patterns\n# {{models.gone}}") }, "model", /names no models\.gone/],
    ["a model token with no versions.json", { "versions.json": null }, "model", /needs versions\.json/],
    ["a model that is no model", { "commands/build.md": "---\nmodel: gpt-4\n---\n" }, "model", /not a model alias/],
    ["an agent with no description", { "agents/code-review.md": AGENT().replace("description: Reviews a diff.\n", "") }, "agent", /description/],
    ["an agent name that is not kebab-case", { "agents/code-review.md": AGENT().replace("name: code-review", "name: Code Review") }, "agent", /kebab-case/],
    ["two agents with one name", { "agents/other.md": AGENT() }, "agent", /also used by/],
    ["an effort out of range", { "agents/code-review.md": AGENT().replace("effort: xhigh", "effort: extreme") }, "agent", /effort/],
    ["a maxTurns that is no positive integer", { "agents/code-review.md": AGENT().replace("maxTurns: 100", "maxTurns: 0") }, "agent", /maxTurns/],
    ["a memory scope out of range", { "agents/code-review.md": AGENT().replace("memory: project", "memory: team") }, "agent", /memory/],
    ["a preloaded skill the plugin does not ship", { "agents/code-review.md": AGENT().replace("  - patterns", "  - brand-voice") }, "agent", /brand-voice/],
    ["skills written as a string", { "agents/code-review.md": AGENT().replace("skills:\n  - patterns", "skills: patterns") }, "agent", /list of skill names/],
    ["frontmatter that never closes", { "agents/code-review.md": "---\nname: code-review\n" }, "frontmatter", /unterminated/],
    ["a frontmatter line that is not key: value", { "agents/code-review.md": "---\nname code-review\n---\n" }, "frontmatter", /not `key: value`/],
    ["a skill whose name is not its directory", { "skills/patterns/SKILL.md": "---\nname: other\ndescription: d\n---\n" }, "skill", /"patterns"/],
    ["a skill directory with no SKILL.md", { "skills/empty/notes.md": "x\n" }, "skill", /SKILL\.md not found/],
    ["a skill description over 1024 characters", { "skills/patterns/SKILL.md": `---\nname: patterns\ndescription: ${"x".repeat(1025)}\n---\n` }, "skill", /1024/],
    ["hooks that are not JSON", { "hooks/hooks.json": "{" }, "hooks", /not valid JSON/],
    ["hooks with no hooks object", { "hooks/hooks.json": "{}" }, "hooks", /expected/],
    ["a matcher that assumes another plugin name", { "hooks/hooks.json": HOOKS("^(jig:)?(code-review)$") }, "hooks", /named "jig"; plugin\.json names it "fx"/],
    ["a matcher that does not compile", { "hooks/hooks.json": HOOKS("(") }, "hooks", /does not compile/],
    ["a hook command naming a missing plugin file", { "hooks/hooks.json": HOOKS(undefined, 'node "${CLAUDE_PLUGIN_ROOT}/bin/missing.mjs"') }, "hooks", /bin\/missing\.mjs, which does not exist/],
    ["a hook type that does not exist", { "hooks/hooks.json": HOOKS(undefined, undefined, "shell") }, "hooks", /type must be one of/],
    ["a case with no prompt.md", { "evals/hello/prompt.md": null }, "eval", /no prompt\.md/],
    ["a prompt key claude plugin eval refuses", { "evals/hello/prompt.md": PROMPT("timeout: 300\n") }, "eval", /unknown frontmatter key "timeout"/],
    ["runs out of range", { "evals/hello/prompt.md": PROMPT("runs: 0\n") }, "eval", /runs/],
    ["timeout_seconds out of range", { "evals/hello/prompt.md": PROMPT("timeout_seconds: 4000\n") }, "eval", /timeout_seconds/],
    ["an env value that is not a string", { "evals/hello/prompt.md": PROMPT("env:\n  EVAL_JIG_STEP: 1\n") }, "eval", /env/],
    ["an env key claude plugin eval refuses", { "evals/hello/prompt.md": PROMPT("env:\n  JIG_HEADLESS: \"1\"\n") }, "eval", /env key "JIG_HEADLESS" is not EVAL_\*.*rename it EVAL_JIG_HEADLESS/],
    ["an empty prompt", { "evals/hello/prompt.md": PROMPT("runs: 3\n", "") }, "eval", /prompt body is empty/],
    ["the blank init template", { "evals/hello/prompt.md": PROMPT("runs: 3\n", "TODO: describe what the agent should do") }, "eval", /blank template/],
    ["a case with no graders", { "evals/hello/graders": null }, "eval", /no graders/],
    ["a grader with no frontmatter", { "evals/hello/graders/judge.md": "The file says hello.\n" }, "frontmatter", /no frontmatter/],
    ["a grader type that does not exist", { "evals/hello/graders/judge.md": "---\ntype: vibes\n---\nok\n" }, "eval", /type/],
    ["a key another grader type owns", { "evals/hello/graders/says-hello.md": "---\ntype: regex\npath: x\n---\nhello\n" }, "eval", /takes no `path`/],
    ["a regex that does not compile", { "evals/hello/graders/says-hello.md": "---\ntype: regex\n---\n(\n" }, "eval", /does not compile/],
    ["regex flags that are not JS flags", { "evals/hello/graders/says-hello.md": "---\ntype: regex\nflags: x\n---\nhello\n" }, "eval", /flags/],
    ["a match mode that does not exist", { "evals/hello/graders/says-hello.md": "---\ntype: regex\nmatch: equals\n---\nhello\n" }, "eval", /match/],
    ["a target that does not exist", { "evals/hello/graders/says-hello.md": "---\ntype: regex\ntarget: stdout\n---\nhello\n" }, "eval", /target/],
    ["an llm grader with no rubric", { "evals/hello/graders/judge.md": "---\ntype: llm\n---\n" }, "eval", /needs its criteria/],
    ["a file_exists grader with no path", { "evals/hello/graders/judge.md": "---\ntype: file_exists\n---\n" }, "eval", /needs a `path`/],
    ["a weight that is not positive", { "evals/hello/graders/judge.md": "---\ntype: llm\nweight: 0\n---\nok\n" }, "eval", /weight/],
    ["a prompt that embeds the template sentence", { "evals/hello/prompt.md": PROMPT("runs: 3\n", "- TODO: describe what the agent should do") }, "eval", /blank template/],
    ["the blank llm template", { "evals/hello/graders/judge.md": "---\ntype: llm\n---\nTODO: describe what a successful response looks like\n" }, "eval", /blank template/],
    ["an empty grader name", { "evals/hello/graders/judge.md": "---\ntype: llm\nname:\n---\nok\n" }, "eval", /`name` must be/],
    ["empty regex flags", { "evals/hello/graders/says-hello.md": "---\ntype: regex\nflags:\n---\nhello\n" }, "eval", /flags/],
    ["two graders with one name", { "evals/hello/graders/again.md": "---\ntype: regex\nname: says-hello\n---\nhi\n" }, "eval", /also used by/],
    [
      "only trajectory graders",
      { "evals/hello/graders/says-hello.md": null, "evals/hello/graders/judge.md": null },
      "eval",
      /needs one that grades the outcome/,
    ],
  ])("refuses %s", (_label, changes, rule, message) => {
    const errors = errorsOf(plugin(changes));
    expect(errors.some(e => e.rule === rule && message.test(e.message)), JSON.stringify(errors, null, 2)).toBe(true);
  });

  it("accepts a grader whose own pattern is TODO:, and a template sentence where the CLI does not look for it", () => {
    expect(errorsOf(plugin({ "evals/hello/graders/no-todo.md": "---\ntype: regex\nmatch: not_contains\n---\nTODO:\n" }))).toEqual([]);
    expect(errorsOf(plugin({ "evals/hello/graders/no-prompt-template.md": "---\ntype: regex\nmatch: not_contains\n---\nTODO: describe what the agent should do\n" }))).toEqual([]);
    expect(errorsOf(plugin({ "evals/hello/prompt.md": PROMPT("runs: 3\n", "Never print: TODO: describe what a successful response looks like") }))).toEqual([]);
  });

  it("warns, without failing, on unknown keys, unknown hook events and case.yaml cases", () => {
    const hooks = JSON.parse(HOOKS()) as { hooks: Record<string, unknown> };
    hooks.hooks.SomeFutureEvent = [{ hooks: [{ type: "command", command: "true" }] }];
    const dir = plugin({
      ".claude-plugin/plugin.json": JSON.stringify({ name: "fx", flavour: "x" }),
      "agents/code-review.md": AGENT("colour: red\n"),
      "hooks/hooks.json": JSON.stringify(hooks),
      "evals/yaml-case/case.yaml": "schema_version: '1.0'\n",
    });
    expect(errorsOf(dir)).toEqual([]);
    const warnings = warningsOf(dir).map(w => `${w.file}: ${w.message}`);
    expect(warnings).toEqual(
      expect.arrayContaining([
        ".claude-plugin/plugin.json: unknown key \"flavour\"",
        "agents/code-review.md: unknown frontmatter key \"colour\"",
        "hooks/hooks.json: unknown event \"SomeFutureEvent\"",
        "evals/yaml-case/case.yaml: case.yaml is not read by the shim; `claude plugin eval` validates it",
      ]),
    );
  });

  it("--project refuses a repository that enables the plugin and also carries its vendored hooks", () => {
    const dir = plugin();
    const project = join(tmpRoot, `project-${counter++}`);
    const vendored = { hooks: { Stop: [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PROJECT_DIR}/jig/bin/dod-stop-gate.mjs"' }] }] } };
    write(project, { ".claude/settings.json": JSON.stringify(vendored) });
    expect(errorsOf(dir, { project })).toEqual([]);
    write(project, { ".claude/settings.local.json": JSON.stringify({ enabledPlugins: { "fx@team": true } }) });
    const errors = errorsOf(dir, { project });
    expect(errors.map(e => e.rule)).toEqual(["duplicate-hooks"]);
    expect(errors[0].message).toMatch(/fire twice/);
    write(project, { ".claude/settings.local.json": JSON.stringify({ enabledPlugins: { "fx@team": false } }) });
    expect(errorsOf(dir, { project })).toEqual([]);
  });

  it("--project refuses a plugin enabled in user settings that the project also vendors", () => {
    const dir = plugin();
    const project = join(tmpRoot, `project-${counter++}`);
    const configDir = join(tmpRoot, `user-${counter++}`);
    const userSettings = join(configDir, "settings.json");
    const vendored = { hooks: { Stop: [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PROJECT_DIR}/jig/bin/dod-stop-gate.mjs"' }] }] } };
    write(project, { ".claude/settings.json": JSON.stringify(vendored) });
    write(configDir, { "settings.json": JSON.stringify({ enabledPlugins: { "fx@team": true } }) });
    expect(errorsOf(dir, { configDir })).toEqual([]);
    expect(errorsOf(dir, { project, configDir })).toEqual([{ file: userSettings, rule: "duplicate-hooks", message: expect.stringMatching(/fire twice/) }]);
    const verdict = run(SHIM, [dir, "--project", project, "--format=verdict"], HOST, { CLAUDE_CONFIG_DIR: configDir });
    expect([verdict.status, verdict.stdout.trim()]).toEqual([1, "PLUGIN_INVALID"]);
    expect(verdict.stderr).toContain(`${userSettings}: [duplicate-hooks]`);
    expect(run(SHIM, [dir, "--project", project, "--format=verdict"], HOST, NO_USER_ENV).stdout.trim()).toBe("PLUGIN_OK");
    write(project, { ".claude/settings.local.json": JSON.stringify({ enabledPlugins: { "fx@other": false } }) });
    expect(errorsOf(dir, { project, configDir }).map(e => e.rule)).toEqual(["duplicate-hooks"]);
    write(project, { ".claude/settings.local.json": JSON.stringify({ enabledPlugins: { "fx@team": true } }) });
    expect(errorsOf(dir, { project, configDir: join(project, ".claude") })).toEqual([{ file: relative(dir, join(project, ".claude/settings.local.json")).split("\\").join("/"), rule: "duplicate-hooks", message: expect.stringMatching(/fire twice/) }]);
    write(project, { ".claude/settings.local.json": JSON.stringify({ enabledPlugins: { "fx@team": false } }) });
    expect(errorsOf(dir, { project, configDir })).toEqual([]);
    write(project, { ".claude/settings.local.json": null });
    write(configDir, { "settings.json": JSON.stringify({ enabledPlugins: { "fx@team": true }, hooks: vendored.hooks }) });
    write(project, { ".claude/settings.json": "{}" });
    expect(errorsOf(dir, { project, configDir })).toEqual([]);
    write(configDir, { "settings.json": "{ not json" });
    write(project, { ".claude/settings.json": JSON.stringify(vendored) });
    expect(errorsOf(dir, { project, configDir })).toEqual([]);
  });

  it("checks the plugin name in every matcher form", () => {
    for (const form of ["^(jig:)?(code-review)$", "^(?:jig:)?code-review$", "^jig:code-review$", "jig:code-review", "(?:jig:)?code-review", "^(?<agent>jig:code-review)$", "^(?:fx:)?code-review$|^(?:jig:)?verifier$"]) {
      const errors = errorsOf(plugin({ "hooks/hooks.json": HOOKS(form) }));
      expect(errors, form).toEqual([{ file: "hooks/hooks.json", rule: "hooks", message: 'SubagentStop[0].matcher assumes the plugin is named "jig"; plugin.json names it "fx"' }]);
      expect(errorsOf(plugin({ "hooks/hooks.json": HOOKS(form.replaceAll("jig:", "fx:")) })), form).toEqual([]);
    }
    for (const form of ["^(code-review|verifier)$", "Bash|Write|Edit", "startup", "*", "^\\(jig:\\)code-review$", "^code-review\\|jig:x$"]) expect(errorsOf(plugin({ "hooks/hooks.json": HOOKS(form) })), form).toEqual([]);
  });

  it("--project reports a broken jig.config.json as config findings, and passes the repository's own", () => {
    const dir = plugin();
    const findings = (pluginDir: string, opts = {}) => validate(pluginDir, { configDir: NO_USER, ...opts }) as { errors: Finding[]; warnings: Finding[] };
    expect(findings(JIG, { project: HOST })).toMatchObject({ errors: [], warnings: [] });
    const project = join(tmpRoot, `project-${counter++}`);
    const config = hostConfig() as { plan: Record<string, unknown> };
    delete config.plan.maxSteps;
    write(project, { "jig.config.json": JSON.stringify({ ...config, extra: true }) });
    const { errors, warnings } = findings(dir, { project });
    expect(errors).toContainEqual({ file: "jig.config.json", rule: "config-missing", message: expect.stringMatching(/^plan\.maxSteps: not set/) });
    expect(errors.every(e => e.file === "jig.config.json" && e.rule.startsWith("config-"))).toBe(true);
    expect(warnings).toContainEqual({ file: "jig.config.json", rule: "config-unknown", message: "extra: is not an adapter the core reads" });
    const verdict = run(SHIM, [dir, "--project", project, "--format=verdict"], HOST, NO_USER_ENV);
    expect([verdict.status, verdict.stdout.trim()]).toEqual([1, "PLUGIN_INVALID"]);
    expect(verdict.stderr).toContain("jig.config.json: [config-missing] plan.maxSteps: not set");
    write(project, { "jig.config.json": "{ not json" });
    expect(errorsOf(dir, { project })).toEqual([{ file: "jig.config.json", rule: "config-read", message: expect.stringMatching(/is not valid JSON/) }]);
    write(project, { "jig.config.json": null });
    expect(errorsOf(dir, { project })).toEqual([]);
  });

  it("reads the YAML subset the plugin's frontmatter uses", () => {
    const fm = parseFrontmatter(
      [
        "---",
        "# a comment",
        "name: x",
        "model: {{models.review}}",
        "quoted: \"a: b # not a comment\"",
        "single: 'it''s'",
        "plain: value # a comment",
        "flow: [Read, \"Grep\", 3]",
        "map: { source: file, path: out.txt }",
        "list:",
        "  - one",
        "  - two",
        "env:",
        "  A: \"1\"",
        "  B: two",
        "folded: >",
        "  one",
        "  two",
        "literal: |",
        "  one",
        "  two",
        "flag: true",
        "count: 12",
        "empty:",
        "---",
        "body",
      ].join("\n"),
    ) as Frontmatter;
    expect(fm.found).toBe(true);
    expect(fm.data).toEqual({
      name: "x",
      model: "{{models.review}}",
      quoted: "a: b # not a comment",
      single: "it's",
      plain: "value",
      flow: ["Read", "Grep", 3],
      map: { source: "file", path: "out.txt" },
      list: ["one", "two"],
      env: { A: "1", B: "two" },
      folded: "one two",
      literal: "one\ntwo",
      flag: true,
      count: 12,
      empty: null,
    });
    expect(fm.body).toBe("body");
    const loose = parseFrontmatter("---\nq: \"a\" # c\nf: [a, b] # c\nt: True\nn: Null\nr: 3 # three\nb: false # no\nz: null # none\n---\n") as Frontmatter;
    expect(loose.data).toEqual({ q: "a", f: ["a", "b"], t: true, n: null, r: 3, b: false, z: null });
    expect(() => parseFrontmatter("---\nx: Use when: always\n---\n")).toThrow(/cannot hold ": "/);
    expect(() => parseFrontmatter("---\nx: `code`\n---\n")).toThrow(/cannot start with "`"/);
    expect(() => parseFrontmatter("---\nx: - a\n---\n")).toThrow(/cannot start with "-"/);
    expect((parseFrontmatter("no frontmatter\n") as Frontmatter).found).toBe(false);
    expect(() => parseFrontmatter("---\nx: [a, [b]]\n---\n")).toThrow(/nested flow/);
    expect(() => parseFrontmatter("---\nx:\n  y:\n    z: 1\n---\n")).toThrow(/one level/);
    expect(() => parseFrontmatter("---\nx: 1\nx: 2\n---\n")).toThrow(/duplicate key/);
    expect(() => parseFrontmatter("---\nmodel: {{models.review}}\n--- \nbody\n")).toThrow(/unterminated/);
  });

  it("accepts nested hooks frontmatter and warns that its contents are not checked", () => {
    const hooks = "hooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: ./check.sh\n";
    const fm = parseFrontmatter(`---\nname: x\n${hooks}\nmodel: opus\n---\nbody\n`) as Frontmatter;
    expect(fm.data).toEqual({ name: "x", hooks: hooks.slice("hooks:\n".length).trimEnd(), model: "opus" });
    expect(fm.warnings).toEqual(["`hooks` is a nested block; its contents are not checked"]);
    expect((parseFrontmatter("---\nhooks: {}\nempty_hooks:\n---\n") as Frontmatter).warnings).toEqual([]);
    expect((parseFrontmatter("---\nhooks:\n---\n") as Frontmatter).data).toEqual({ hooks: null });
    expect(() => parseFrontmatter("---\nhooks:\n- Stop\n---\n")).toThrow(/not `key: value`/);
    expect((parseFrontmatter("---\nhooks:\n  Stop:\n# a note\n    - x\nname: y\n---\n") as Frontmatter).data).toEqual({ hooks: "  Stop:\n# a note\n    - x", name: "y" });
    expect(() => parseFrontmatter("---\nnothooks:\n  y:\n    z: 1\n---\n")).toThrow(/one level/);
    const dir = plugin({ "agents/code-review.md": AGENT(hooks), "skills/patterns/SKILL.md": `---\nname: patterns\ndescription: d\n${hooks}---\n` });
    expect(errorsOf(dir)).toEqual([]);
    expect(warningsOf(dir)).toEqual([
      { file: "skills/patterns/SKILL.md", rule: "frontmatter", message: "`hooks` is a nested block; its contents are not checked" },
      { file: "agents/code-review.md", rule: "frontmatter", message: "`hooks` is a nested block; its contents are not checked" },
    ]);
  });

  it("checks the frontmatter of components in the directories plugin.json declares", () => {
    const manifest = (extra: Record<string, unknown>) => JSON.stringify({ name: "fx", ...extra });
    const declared = {
      ".claude-plugin/plugin.json": manifest({ commands: ["./more/", "./one.md"], agents: "./team/reviewer.md", skills: ["./extra-skills/", "./solo"] }),
      "commands/build.md": "---\nmodel: gpt-4\n---\n",
      "more/deep/run.md": "---\nmodel: gpt-5\n---\n",
      "one.md": "---\ndescription: [a, b]\n---\n",
      "team/reviewer.md": AGENT().replace("  - patterns", "  - patterns\n  - tools\n  - solo").replace("description: Reviews a diff.\n", ""),
      "extra-skills/tools/SKILL.md": "---\nname: tooling\ndescription: d\n---\n",
      "solo/SKILL.md": "---\nname: solo\ndescription: d\n---\n",
    };
    const dir = plugin(declared);
    const found = (validate(dir, { configDir: NO_USER }) as { errors: Finding[]; warnings: Finding[] });
    expect(found.errors.map(e => `${e.file}: [${e.rule}] ${e.message}`)).toEqual([
      "more/deep/run.md: [model] `gpt-5` is not a model alias, a claude-… id or a {{models.<tier>}} token",
      "one.md: [command] `description` must be a string",
      "extra-skills/tools/SKILL.md: [skill] `name` must be \"tools\", the directory's name",
      "team/reviewer.md: [agent] `description` is required",
      "team/reviewer.md: [agent] `skills` preloads \"tools\", which this plugin does not ship",
    ]);
    expect(found.warnings).toEqual(expect.arrayContaining([
      { file: ".claude-plugin/plugin.json", rule: "manifest", message: "the default commands/ directory is not read, because plugin.json sets `commands`" },
      { file: ".claude-plugin/plugin.json", rule: "manifest", message: "the default agents/ directory is not read, because plugin.json sets `agents`" },
    ]));
    const fixed = plugin({
      ...declared,
      "more/deep/run.md": "---\nmodel: {{models.implement}}\n---\n",
      "one.md": "---\ndescription: One\n---\n",
      "team/reviewer.md": AGENT().replace("  - patterns", "  - patterns\n  - tools\n  - solo"),
      "extra-skills/tools/SKILL.md": "---\nname: tools\ndescription: d\n---\n",
    });
    expect(errorsOf(fixed)).toEqual([]);
    const out = join(tmpRoot, `render-${counter++}`);
    expect(run(SHIM, [fixed, "--render", out]).status).toBe(0);
    expect(readFileSync(join(out, "more/deep/run.md"), "utf8")).toBe("---\nmodel: claude-opus-5-5\n---\n");
    expect(readFileSync(join(out, "commands/build.md"), "utf8")).toBe(declared["commands/build.md"]);
    expect(errorsOf(plugin({ ...declared, ".claude-plugin/plugin.json": manifest({ commands: ["./commands/build.md"] }), "commands/build.md": "---\nmodel: opus\n---\n", "commands/plain.md": "---\nmodel: gpt-4\n---\n" }))).toEqual([]);
    expect(warningsOf(plugin({ ".claude-plugin/plugin.json": manifest({ commands: ["./commands/build.md"] }) }))).toEqual([]);
    const map = plugin({ ".claude-plugin/plugin.json": manifest({ commands: { run: { source: "./more/run.md" }, about: { content: "About." }, both: { source: "./more/run.md", content: "x" }, dir: { source: "./more" } } }), "more/run.md": "---\nmodel: gpt-4\n---\n" });
    expect(errorsOf(map).map(e => `${e.file}: ${e.message}`)).toEqual([
      ".claude-plugin/plugin.json: `commands.both` must set exactly one of `source` and `content`",
      ".claude-plugin/plugin.json: `commands.dir.source` path ./more must be a .md file",
      "more/run.md: `gpt-4` is not a model alias, a claude-… id or a {{models.<tier>}} token",
    ]);
    const shapes = plugin({ ".claude-plugin/plugin.json": manifest({ agents: ["./agents"], skills: "./skills/patterns/SKILL.md", commands: "./versions.json" }) });
    expect(errorsOf(shapes).map(e => e.message)).toEqual([
      "`commands` path ./versions.json must be a .md file or a directory",
      "`agents` path ./agents must be a .md file",
      "`skills` path ./skills/patterns/SKILL.md must be a directory",
    ]);
    const root = plugin({ ".claude-plugin/plugin.json": manifest({ skills: "." }), "SKILL.md": "---\nname: whole-plugin\ndescription: d\n---\n", "agents/code-review.md": AGENT().replace("  - patterns", "  - whole-plugin") });
    expect(errorsOf(root)).toEqual([]);
    expect(errorsOf(plugin({ ".claude-plugin/plugin.json": manifest({ skills: "./" }), "tools/SKILL.md": "---\nname: tools\ndescription: d\n---\n", "agents/code-review.md": AGENT().replace("  - patterns", "  - tools") }))).toEqual([]);
    expect(errorsOf(plugin({ "skills/SKILL.md": "---\nname: skills\ndescription: d\n---\n", "skills/patterns/SKILL.md": "---\nname: other\ndescription: d\n---\n" })).map(e => e.message)).toEqual([
      '`name` must be "patterns", the directory\'s name',
      '`skills` preloads "patterns", which this plugin does not ship',
    ]);
    expect(errorsOf(plugin({ ".claude-plugin/plugin.json": manifest({ agents: { reviewer: "./agents/code-review.md" }, skills: { a: 1 } }) })).map(e => e.message)).toEqual([
      "`agents` must be a path or a list of paths",
      "`skills` must be a path or a list of paths",
    ]);
    const outside = plugin();
    write(join(tmpRoot, `outside-${counter}`), { "x.md": "---\nmodel: gpt-4\n---\n" });
    symlinkSync(join(tmpRoot, `outside-${counter++}`), join(outside, "link"));
    expect(errorsOf(outside)).toEqual([]);
    write(outside, { ".claude-plugin/plugin.json": manifest({ commands: "./link/" }) });
    expect(errorsOf(outside).map(e => `${e.file}: ${e.message}`)).toEqual([".claude-plugin/plugin.json: `commands` path ./link/ resolves outside the plugin"]);
    const unreadable = plugin({ "skills/patterns/SKILL.md": null });
    mkdirSync(join(unreadable, "skills/patterns/SKILL.md"), { recursive: true });
    expect(errorsOf(unreadable).map(e => `${e.file}: [${e.rule}]`)).toContain("skills/patterns/SKILL.md: [frontmatter]");
    expect(errorsOf(plugin({ ".claude-plugin/plugin.json": manifest({ skills: "./extra" }), "extra/patterns/SKILL.md": "---\nname: patterns\ndescription: d\n---\n" })).map(e => e.message)).toEqual([
      'name "patterns" is also used by skills/patterns/SKILL.md',
    ]);
  });

  it("refuses a config token config-check does not know", () => {
    const tokens = (dir: string, opts = {}) => errorsOf(dir, opts).filter(e => e.rule === "token").map(e => `${e.file}: ${e.message}`);
    const dir = plugin({
      "commands/build.md": "---\ndescription: Plans in {{config.plan.nope}}\n---\n\nSee {{ config.plan.dir }} and {{config.plan.nope}}.\n",
      "commands/plain.md": "Branch {{config.ci.baseBranch}}, configs {{config.verify.tsc}}.\n",
      "skills/patterns/SKILL.md": "---\nname: patterns\ndescription: d\n---\n\nNotes in {{config.memory.dir}}, never {{config.memorydir}}.\n",
    });
    expect(tokens(dir)).toEqual([
      "commands/build.md: {{config.plan.nope}} names config.plan.nope, which is not an adapter config-check knows",
      "commands/plain.md: {{config.ci.baseBranch}} has no value to render: config.ci.baseBranch is no scalar in config-check's DEFAULTS",
      "commands/plain.md: {{config.verify.tsc}} has no value to render: config.verify.tsc is no scalar in config-check's DEFAULTS",
      "skills/patterns/SKILL.md: {{config.memorydir}} names config.memorydir, which is not an adapter config-check knows",
    ]);
    const out = join(tmpRoot, `render-${counter++}`);
    const res = run(SHIM, [dir, "--render", out, "--format=verdict"]);
    expect([res.status, res.stdout.trim()]).toEqual([1, "PLUGIN_INVALID"]);
    expect(res.stderr).toContain("commands/build.md: [token] {{config.plan.nope}} names config.plan.nope");
    expect(existsSync(out)).toBe(false);
    const project = join(tmpRoot, `project-${counter++}`);
    write(project, { "jig.config.json": JSON.stringify({ ci: { baseBranch: "main" }, verify: { tsc: "tsconfig.json" } }) });
    expect(tokens(dir, { project })).toEqual([
      "commands/build.md: {{config.plan.nope}} names config.plan.nope, which is not an adapter config-check knows",
      "skills/patterns/SKILL.md: {{config.memorydir}} names config.memorydir, which is not an adapter config-check knows",
    ]);
    write(project, { "jig.config.json": JSON.stringify({ ci: { baseBranch: null } }) });
    expect(tokens(dir, { project })).toContain("commands/plain.md: {{config.ci.baseBranch}} has no value to render: config.ci.baseBranch is no scalar in the --project's jig.config.json or config-check's DEFAULTS");
    write(project, { "jig.config.json": "{ not json" });
    expect(tokens(dir, { project })).toHaveLength(2);
    expect(tokens(plugin({ "ci/checks.yml": "on: {{config.ci.nope}}\n" }))).toEqual([]);
  });

  it("prints JSON, and PLUGIN_INVALID or PLUGIN_ERROR with the matching exit code", () => {
    const bad = plugin({ "agents/code-review.md": AGENT().replace("description: Reviews a diff.\n", "") });
    const json = run(SHIM, [bad, "--format=json"]);
    expect(json.status).toBe(1);
    const parsed = JSON.parse(json.stdout) as { verdict: string; errors: Finding[] };
    expect(parsed.verdict).toBe("PLUGIN_INVALID");
    expect(parsed.errors[0]).toMatchObject({ file: "agents/code-review.md", rule: "agent" });
    const verdict = run(SHIM, [bad, "--format=verdict"]);
    expect([verdict.status, verdict.stdout.trim()]).toEqual([1, "PLUGIN_INVALID"]);
    expect(verdict.stderr).toContain("agents/code-review.md: [agent] `description` is required");
    const missing = run(SHIM, [join(tmpRoot, "nowhere"), "--format=verdict"]);
    expect([missing.status, missing.stdout.trim()]).toEqual([2, "PLUGIN_ERROR"]);
    expect(run(SHIM, []).status).toBe(2);
    expect(run(SHIM, ["jig", "--format=yaml"]).status).toBe(2);
  });
});

describe("validate-shim --render", () => {
  it("copies the plugin with frontmatter model tokens rendered and bodies untouched", () => {
    const dir = plugin({ "__tests__/self.test.ts": "it('runs twice', () => {});\n" });
    const out = join(tmpRoot, `render-${counter++}`);
    const res = run(SHIM, [dir, "--render", out]);
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(join(out, "agents/code-review.md"), "utf8")).toContain("\nmodel: claude-opus-5-5\n");
    expect(readFileSync(join(out, "commands/build.md"), "utf8")).toBe(
      "---\ndescription: Build it\nargument-hint: <task>\nmodel: claude-opus-5-5\n---\n\nBody keeps {{models.implement}} literal.\n",
    );
    expect(readFileSync(join(out, "ci/checks.yml"), "utf8")).toBe(BASE["ci/checks.yml"]);
    expect(existsSync(join(out, "evals/hello/prompt.md"))).toBe(true);
    expect(existsSync(join(out, "evals/results"))).toBe(false);
    expect(existsSync(join(out, "__tests__"))).toBe(false);
    expect(existsSync(join(out, RENDER_MARK))).toBe(true);
    expect(errorsOf(out)).toEqual([]);
  });

  it("re-renders over its own copy, keeping the copy's eval results", () => {
    const dir = plugin();
    const out = join(tmpRoot, `render-${counter++}`);
    render(dir, out, { name: "fx" });
    write(out, { "evals/results/run-1/aggregate-result.json": "{}", "stale.md": "x" });
    render(dir, out, { name: "fx" });
    expect(existsSync(join(out, "evals/results/run-1/aggregate-result.json"))).toBe(true);
    expect(existsSync(join(out, "stale.md"))).toBe(false);
  });

  it("refuses an output directory inside the plugin, around it, or one it did not write", () => {
    const dir = plugin();
    expect(() => render(dir, join(dir, "out"), { name: "fx" })).toThrow(/inside the plugin/);
    expect(() => render(dir, dirname(dir), { name: "fx" })).toThrow(/contains the plugin/);
    const foreign = join(tmpRoot, `foreign-${counter++}`);
    write(foreign, { "keep.txt": "mine" });
    const res = run(SHIM, [dir, "--render", foreign]);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/was not written by --render/);
    expect(readFileSync(join(foreign, "keep.txt"), "utf8")).toBe("mine");
    const link = join(tmpRoot, `link-${counter++}`);
    symlinkSync(dir, link);
    expect(() => render(dir, join(link, "out"), { name: "fx" })).toThrow(/inside the plugin/);
    expect(existsSync(join(dir, "out"))).toBe(false);
  });

  it("marks its copy before writing it, so a failed render can be re-run", () => {
    const dir = plugin({ "commands/build.md": "---\ndescription: {{models.nope}}\n---\n" });
    const out = join(tmpRoot, `render-${counter++}`);
    expect(() => render(dir, out, { name: "fx" })).toThrow(/no models\.nope/);
    expect(existsSync(join(out, RENDER_MARK))).toBe(true);
    write(dir, { "commands/build.md": "---\ndescription: Build it\n---\n" });
    render(dir, out, { name: "fx" });
    expect(existsSync(join(out, RENDER_MARK))).toBe(true);
    render(dir, out, { name: "fx" });
    expect(readFileSync(join(out, "commands/build.md"), "utf8")).toBe("---\ndescription: Build it\n---\n");
  });

  it("renders config tokens anywhere in a command, from the project's config or else config-check's defaults", () => {
    const text = "---\ndescription: Plans in {{config.plan.dir}}\n---\n\nNotes go to `{{config.memory.dir}}/`, specs to `{{config.verify.e2e}}/`.\n";
    expect(renderModels(text, {}, "x.md")).toBe("---\ndescription: Plans in docs/plans\n---\n\nNotes go to `.claude/memory/`, specs to `e2e/`.\n");
    expect(renderModels(text, {}, "x.md", { plan: { dir: "plans" }, memory: { dir: "notes" }, verify: { e2e: "tests/e2e" } })).toBe("---\ndescription: Plans in plans\n---\n\nNotes go to `notes/`, specs to `tests/e2e/`.\n");
    expect(() => renderModels("Uses {{config.ci.baseBranch}}.\n", {}, "x.md")).toThrow(/no value for config\.ci\.baseBranch/);
  });

  it("renders nothing when validation fails", () => {
    const dir = plugin({ "agents/code-review.md": AGENT().replace("{{models.review}}", "{{models.nope}}") });
    const out = join(tmpRoot, `render-${counter++}`);
    expect(run(SHIM, [dir, "--render", out]).status).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(() => renderModels("---\nmodel: {{models.nope}}\n---\n", {}, "x.md")).toThrow(/no models\.nope/);
  });
});

/* ---------- CI and scripts ---------- */

type Step = { name?: string; id?: string; run?: string; if?: string; env?: Record<string, unknown>; "continue-on-error"?: boolean };
type Workflow = { jobs: Record<string, { steps: Step[]; outputs?: Record<string, string> }> };

describe("dod-checks validates the plugin", () => {
  const config = hostConfig() as { ci: { outputDir: string } };
  const rendered = join(HOST, config.ci.outputDir, "dod-checks.yml");
  const wf = loadWorkflow<Workflow>("dod-checks.yml");
  const steps = wf.jobs["dod-checks"].steps;

  it("installs the pinned CLI, then runs claude plugin validate with the shim behind it", () => {
    const cli = steps.find(s => s.id === "cli");
    const plugin = steps.find(s => s.id === "plugin");
    expect(cli?.run).toContain("jq -r '.claude' jig/versions.json");
    expect(cli?.run).toContain('npm i -g "@anthropic-ai/claude-code@$version"');
    expect(cli?.["continue-on-error"]).toBe(true);
    expect(plugin?.run).toContain("claude plugin validate --strict jig/.claude-plugin/plugin.json\n");
    expect(plugin?.run).toContain("claude plugin validate --strict jig/.claude-plugin/marketplace.json\n");
    expect(plugin?.run).not.toMatch(/validate --strict jig\s*$/m);
    expect(plugin?.run).toMatch(/node jig\/bin\/validate-shim\.mjs jig --project \.\s*$/);
    expect(plugin?.env).toEqual({ CLI: "${{ steps.cli.outcome }}" });
    expect(steps.indexOf(cli!)).toBeLessThan(steps.indexOf(plugin!));
    for (const s of [cli!, plugin!]) expect(s.if).toBe("${{ !cancelled() }}");
  });

  it("checks the vendored jig copies with sync:jig:check and reports the outcome", () => {
    const sync = steps.find(s => s.id === "sync");
    expect(sync?.run).toBe("npm run sync:jig:check");
    expect(sync?.if).toBe("${{ !cancelled() }}");
    expect(sync?.env).toBeUndefined();
    expect(wf.jobs["dod-checks"].outputs?.sync).toBe("${{ steps.sync.outcome }}");
    const report = wf.jobs.report.steps.find(s => s.name === "Report");
    expect(report?.env?.SYNC).toBe("${{ needs.dod-checks.outputs.sync }}");
    expect(report?.run).toContain("| jig copies (sync:jig:check) | ${SYNC:-skipped} |");
  });

  it("reports the validate outcome on the pull request", () => {
    expect(wf.jobs["dod-checks"].outputs?.plugin).toBe("${{ steps.plugin.outcome }}");
    const report = wf.jobs.report.steps.find(s => s.name === "Report");
    expect(report?.env?.PLUGIN).toBe("${{ needs.dod-checks.outputs.plugin }}");
    expect(report?.run).toContain("| jig plugin (validate) | ${PLUGIN:-skipped} |");
  });

  it("is rendered from the jig template", () => {
    expect(readFileSync(rendered, "utf8").split("\n")[0]).toBe("# generated from jig/ci/dod-checks.yml by sync-jig — do not edit");
    expect(readFileSync(join(JIG, "ci/dod-checks.yml"), "utf8")).toContain("node jig/bin/validate-shim.mjs jig --project .");
  });

  it("package.json carries jig:validate and jig:eval", () => {
    const scripts = (JSON.parse(readFileSync(join(HOST, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
    expect(scripts["jig:validate"]).toBe("node jig/bin/validate-shim.mjs jig --project .");
    expect(scripts["jig:eval"]).toBe("node jig/bin/eval-run.mjs");
    expect(statSync(join(HOST, ".gitignore")).isFile() && readFileSync(join(HOST, ".gitignore"), "utf8")).toMatch(/^\.anvil-runs\/?$/m);
  });
});
