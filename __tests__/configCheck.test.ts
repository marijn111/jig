import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ADAPTERS, DEFAULTS, checkConfig, configValue, ereProblems, firstCommand, main, missingProgram, readConfigFile, siteProblem, tokenUses } from "@/jig/bin/config-check.mjs";
import { configuredEvidenceDir } from "@/jig/bin/dod-run.mjs";
import { checkFileEdit, planDirs } from "@/jig/bin/guardrail.mjs";
import { planDir } from "@/jig/bin/plan-from-pr.mjs";
import { titlePrefix } from "@/jig/bin/report.mjs";
import { HOST, JIG, hostConfig } from "./paths";

const CHECK = join(JIG, "bin/config-check.mjs");
const REPO_CONFIG = hostConfig();
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-config-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

type Json = Record<string, unknown>;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

let n = 0;
function project(files: Record<string, string> = {}): string {
  const root = join(tmpRoot, `p${++n}`);
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ scripts: { "test:run": "vitest run", build: "next build" } }),
    "package-lock.json": JSON.stringify({ packages: { "node_modules/@aws-amplify/backend-cli": { version: "1.0.0", bin: { ampx: "bin/ampx" } }, "node_modules/lonely": { version: "1.0.0", bin: "cli.js" } } }),
    "web/.keep": "",
    "jig/driver/anvil-orchestrate-ci.sh": "#!/bin/bash\n",
    "jig/driver/lib/anvilPrompts.sh": "\n",
    "scripts/lib/ci-live-gate.sh": "\n",
    "scripts/verify/build-env.sh": "\n",
    "scripts/verify/generate-outputs.sh": "\n",
    "scripts/design/capture-round.mjs": "\n",
    "tsconfig.json": "{}\n",
    "amplify/tsconfig.json": "{}\n",
    "docs/plans/.keep": "",
    "e2e/.keep": "",
    ".claude/memory/.keep": "",
    ".jig/overlays/.keep": "",
    ".github/pull_request_template.md": "New:\n",
    "jig/ci/checks.yml": "name: checks\non: pull_request\njobs:\n  x:\n    steps:\n      - run: {{config.verify.static}} ${{ github.sha }}\n      - run: {{ config.verify.live }} --identifier x\n",
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

const check = (config: Json, root = project(), env: Record<string, string | undefined> = { PATH: process.env.PATH }) => checkConfig(config, { root, env });
const errorsOf = (config: Json, root?: string) => check(config, root).errors.map(e => `${e.key} ${e.rule}`);
const withValue = (key: string, value: unknown, base: Json = REPO_CONFIG) => {
  const c = clone(base);
  const parts = key.split(".");
  let cur = c as Json;
  for (const p of parts.slice(0, -1)) cur = (cur[p] ??= {}) as Json;
  if (value === undefined) delete cur[parts.at(-1)!];
  else cur[parts.at(-1)!] = value;
  return c;
};
const cli = (args: string[]) => spawnSync(process.execPath, [CHECK, ...args], { encoding: "utf8" });

describe("config-check on this repository", () => {
  it("prints CONFIG_OK for jig.config.json, with no warning", () => {
    const res = cli(["--root", HOST, "--format=verdict"]);
    expect(res.stdout.trim()).toBe("CONFIG_OK");
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
  });

  it("names every adapter the core calls, and the schema lists the same keys", () => {
    const schema = JSON.parse(readFileSync(join(JIG, "config.schema.json"), "utf8"));
    const schemaKeys = (["ci", "plan", "memory", "verify", "report", "sync", "guard", "review", "design", "factory"] as const).flatMap(section => Object.keys(schema.properties[section].properties).map(k => `${section}.${k}`)).concat("board");
    expect(schemaKeys.sort()).toEqual(ADAPTERS.map(a => a.key).sort());
    for (const section of ["ci", "plan", "memory", "verify", "report", "sync", "guard", "review", "design", "factory"]) {
      const optional = ADAPTERS.filter(a => a.optional && a.key.startsWith(`${section}.`)).map(a => a.key.slice(section.length + 1));
      expect(schema.properties[section].required.sort()).toEqual(Object.keys(schema.properties[section].properties).filter(k => !optional.includes(k)).sort());
    }
    for (const a of ADAPTERS) expect(configValue(REPO_CONFIG, a.key), a.key).not.toBeUndefined();
  });

  it("covers every {{config.*}} token the CI templates and frontmatter render", () => {
    const keys = new Set(ADAPTERS.map(a => a.key));
    const used = tokenUses(HOST);
    expect(used.size).toBeGreaterThan(0);
    for (const key of used.keys()) expect(keys.has(key), key).toBe(true);
    expect(used.get("ci.install")).toEqual(["jig/ci/anvil-graph.yml", "jig/ci/anvil-step.yml", "jig/ci/dod-checks.yml", "jig/ci/jig-eval.yml", "jig/ci/live-gate.yml"]);
    expect(used.get("ci.installLocked")).toEqual(["jig/ci/anvil-graph.yml", "jig/ci/dod-checks.yml"]);
  });

  it("knows every config key the bins, the templates, the cloud setup and the driver read", () => {
    const files = [
      ...readdirSync(join(JIG, "bin")).filter(f => f.endsWith(".mjs") && f !== "config-check.mjs").map(f => `bin/${f}`),
      ...readdirSync(join(JIG, "ci")).map(f => `ci/${f}`),
      "cloud/setup.sh",
      "driver/anvil-orchestrate-ci.sh",
    ];
    const pattern = /(?:["'`]|\bconfig |jq -r '\.|\?\.)((?:ci|verify|plan|report)(?:\??\.)(?!(?:md|mjs|json|ya?ml|sh|ts|js)\b)[a-z][A-Za-z]+)/g;
    const read = new Set<string>();
    for (const f of files) for (const m of readFileSync(join(JIG, f), "utf8").matchAll(pattern)) read.add(m[1].replace("?.", "."));
    for (const key of ["plan.dir", "plan.maxSteps", "verify.tsc", "verify.tscIgnore", "ci.baseBranch", "ci.install", "ci.nodeVersion"]) expect(read.has(key), key).toBe(true);
    const known = new Set(ADAPTERS.map(a => a.key));
    expect([...read].filter(k => !known.has(k))).toEqual([]);
  });

  it("leaves the plans directory's name to the config default alone in jig/bin", () => {
    const hits = readdirSync(join(JIG, "bin")).filter(f => f.endsWith(".mjs")).flatMap(f => readFileSync(join(JIG, "bin", f), "utf8").split("\n").map((l, i) => ({ f, i, l }))).filter(h => h.l.includes("docs/plans"));
    expect(hits.map(h => `${h.f}: ${h.l.trim()}`)).toEqual(['config-check.mjs: "plan.dir": "docs/plans",']);
  });
});

describe("config-check findings", () => {
  it("prints the key a config is missing, verdict CONFIG_INVALID, exit 1", () => {
    const dir = project();
    const file = join(dir, "missing-live.json");
    writeFileSync(file, JSON.stringify(withValue("verify.live", undefined)));
    const res = cli(["--root", HOST, "--config", file, "--format=verdict"]);
    expect(res.status).toBe(1);
    expect(res.stdout.trim()).toBe("CONFIG_INVALID");
    expect(res.stderr).toContain("jig.config.json: verify.live: [missing] not set — the live-gate command");
    const json = JSON.parse(cli(["--root", HOST, "--config", file, "--format=json"]).stdout);
    expect(json).toMatchObject({ verdict: "CONFIG_INVALID", errors: [{ key: "verify.live", rule: "missing" }] });
  });

  it("refuses empty adapters, a prBranches that is not a flow sequence or lacks the base, and a liveTrigger with a quote", () => {
    expect(errorsOf(withValue("verify.static", ""))).toContain("verify.static value");
    expect(errorsOf(withValue("verify.build", "  "))).toContain("verify.build value");
    expect(errorsOf(withValue("verify.prepare", "npx ampx\nrm -rf /"))).toContain("verify.prepare value");
    expect(errorsOf(withValue("ci.prBranches", "dev"))).toContain("ci.prBranches value");
    expect(errorsOf(withValue("ci.prBranches", "[]"))).toContain("ci.prBranches value");
    expect(check(withValue("ci.prBranches", "[main, staging]")).errors).toContainEqual({ key: "ci.prBranches", rule: "value", message: "does not include ci.baseBranch `dev`" });
    expect(errorsOf(withValue("ci.prBranches", "[dev, bad..name]"))).toContain("ci.prBranches value");
    for (const v of ["[dev,staging]", "[ dev, staging ]", "[dev,  staging]"]) expect(errorsOf(withValue("ci.prBranches", v)), v).toContain("ci.prBranches value");
    expect(errorsOf(withValue("verify.lockPeers", "react-is,typescript"))).toContain("verify.lockPeers value");
    expect(check(withValue("verify.lockPeers", "react-is typescript")).errors).toEqual([]);
    for (const v of [" npm ci", "npm ci ", "\tnpm ci"]) expect(errorsOf(withValue("ci.install", v)), JSON.stringify(v)).toContain("ci.install value");
    expect(errorsOf(withValue("verify.liveTrigger", "^it's/"))).toContain("verify.liveTrigger value");
    expect(errorsOf(withValue("verify.liveTrigger", "^(amplify/"))).toContain("verify.liveTrigger value");
    expect(errorsOf(withValue("verify.liveProfile", "full; rm"))).toContain("verify.liveProfile value");
    expect(errorsOf(withValue("verify.tscIgnore", ["("]))).toContain("verify.tscIgnore value");
    expect(errorsOf(withValue("verify.tsc", []))).toContain("verify.tsc value");
    expect(errorsOf(withValue("verify.tsc", ["missing.json"]))).toContain("verify.tsc value");
    expect(errorsOf(withValue("plan.maxSteps", 0))).toContain("plan.maxSteps value");
    expect(errorsOf(withValue("ci.nodeVersion", "lts"))).toContain("ci.nodeVersion value");
    expect(errorsOf(withValue("ci.awsRegion", "Europe"))).toContain("ci.awsRegion value");
    expect(errorsOf(withValue("verify.lockPeers", "react-is, Bad Name"))).toContain("verify.lockPeers value");
    expect(check(REPO_CONFIG).errors).toEqual([]);
  });

  it("refuses paths outside the repository or that do not exist, and an outputDir inside jig's own directories", () => {
    expect(errorsOf(withValue("plan.dir", "../plans"))).toContain("plan.dir value");
    expect(errorsOf(withValue("plan.dir", "/abs/plans"))).toContain("plan.dir value");
    expect(errorsOf(withValue("plan.dir", "plans"))).toContain("plan.dir value");
    expect(errorsOf(withValue("ci.driver", "scripts/missing.sh"))).toContain("ci.driver value");
    expect(errorsOf(withValue("ci.driverLib", "scripts/nope"))).toContain("ci.driverLib value");
    expect(errorsOf(withValue("report.prTemplate", ".github/none.md"))).toContain("report.prTemplate value");
    expect(errorsOf(withValue("verify.liveEvidence", "a b"))).toContain("verify.liveEvidence value");
    for (const dir of [".", ".claude/ci", ".jig", "jig/ci"]) expect(errorsOf(withValue("ci.outputDir", dir)), dir).toContain("ci.outputDir value");
  });

  it("refuses a memory.dir that covers git, CI, jig or agent-instruction paths, which the merges never union", () => {
    const root = project();
    for (const dir of [".claude", ".github", "jig"]) {
      expect(check(withValue("memory.dir", dir), root).errors.map(e => e.message), dir).toEqual([`${dir} covers git, CI, jig or agent-instruction paths, which the merges never union`]);
    }
    expect(errorsOf(withValue("memory.dir", ".claude/memory"), root)).not.toContain("memory.dir value");
  });

  it("checks that a command adapter names something that exists", () => {
    const root = project();
    const env = { PATH: process.env.PATH };
    const ctx = { root, env };
    expect(missingProgram("bash scripts/verify/build-env.sh", ctx)).toBeNull();
    expect(missingProgram("bash scripts/verify/gone.sh write", ctx)).toBe("scripts/verify/gone.sh does not exist");
    expect(missingProgram("bash ../outside.sh", ctx)).toMatch(/not a relative path inside the repository/);
    expect(missingProgram("npm run test:run", ctx)).toBeNull();
    expect(missingProgram("npm run --silent build", ctx)).toBeNull();
    expect(missingProgram("npm run lint", ctx)).toBe('package.json has no "lint" script');
    expect(missingProgram("npm ci --legacy-peer-deps || { npm install; }", ctx)).toBeNull();
    expect(missingProgram("npx ampx generate outputs", ctx)).toBeNull();
    expect(missingProgram("npx nothere", ctx)).toMatch(/no installed package provides the nothere bin/);
    expect(missingProgram("CI=1 git status", ctx)).toBeNull();
    expect(missingProgram("surely-not-a-program-xyz --flag", ctx)).toBe("surely-not-a-program-xyz is not on PATH");
    writeFileSync(join(root, "tool.sh"), "#!/bin/sh\n");
    expect(missingProgram("./tool.sh run", ctx)).toBe("./tool.sh is not executable");
    chmodSync(join(root, "tool.sh"), 0o755);
    expect(missingProgram("./tool.sh run", ctx)).toBeNull();
    expect(missingProgram("./gone.sh", ctx)).toBe("./gone.sh does not exist");
    expect(missingProgram("cd web && npm test", ctx)).toBeNull();
    expect(missingProgram("bash -c 'echo hi'", ctx)).toBeNull();
    expect(missingProgram("node --import ./setup.mjs scripts/verify/build-env.sh", ctx)).toBeNull();
    expect(missingProgram("node -e 'process.exit(0)'", ctx)).toBeNull();
    expect(missingProgram("npm --prefix web run lint", ctx)).toBe("npm, but there is no web/package.json");
    writeFileSync(join(root, "web/package.json"), JSON.stringify({ scripts: { lint: "x" } }), { flag: "w" });
    expect(missingProgram("npm --prefix web run lint", ctx)).toBeNull();
    expect(missingProgram("npm --prefix=web run build", ctx)).toBe('web/package.json has no "build" script');
    expect(missingProgram("npm -w web run anything", ctx)).toBeNull();
    expect(missingProgram("npx -p @aws-amplify/backend-cli ampx --version", ctx)).toBeNull();
    expect(missingProgram("npx @aws-amplify/backend-cli@1.2.0 --help", ctx)).toBeNull();
    expect(missingProgram("npx lonely", ctx)).toBeNull();
    expect(missingProgram("bash -e scripts/verify/gone.sh", ctx)).toBe("scripts/verify/gone.sh does not exist");
    expect(missingProgram("sh -eu scripts/verify/gone.sh", ctx)).toBe("scripts/verify/gone.sh does not exist");
    expect(missingProgram("bash -ec 'npm ci'", ctx)).toBeNull();
    expect(missingProgram("bash -o pipefail scripts/verify/build-env.sh write", ctx)).toBeNull();
    expect(missingProgram("node scripts/gone.mjs --print", ctx)).toBe("scripts/gone.mjs does not exist");
    expect(missingProgram("node --test scripts/verify", ctx)).toBeNull();
    expect(missingProgram("(cd web && npm ci)", ctx)).toBeNull();
    expect(missingProgram("{ cd web; npm ci; }", ctx)).toBeNull();
    expect(missingProgram("/bin/sh scripts/verify/build-env.sh", ctx)).toBeNull();
    expect(missingProgram("/no/such/bin x", ctx)).toBe("/no/such/bin is not an executable");
    expect(missingProgram("bash -euo pipefail scripts/verify/build-env.sh write", ctx)).toBeNull();
    expect(missingProgram("bash -eo pipefail scripts/gone.sh", ctx)).toBe("scripts/gone.sh does not exist");
    expect(missingProgram("source scripts/gone.sh", ctx)).toBe("scripts/gone.sh does not exist");
    expect(missingProgram(". scripts/verify/build-env.sh", ctx)).toBeNull();
    expect(missingProgram("env FOO=1 bash scripts/gone.sh", ctx)).toBe("scripts/gone.sh does not exist");
    expect(missingProgram("timeout -s KILL 5m node scripts/gone.mjs", ctx)).toBe("scripts/gone.mjs does not exist");
    expect(missingProgram("nice -n 5 npm run nope", ctx)).toBe('package.json has no "nope" script');
    expect(missingProgram("node --test", ctx)).toBeNull();
    expect(missingProgram("node --run build", ctx)).toBeNull();
    expect(missingProgram("node --run nope", ctx)).toBe('package.json has no "nope" script');
    expect(errorsOf(withValue("verify.static", "npm run nope"), root)).toContain("verify.static value");
    expect(errorsOf(withValue("verify.live", "bash scripts/lib/gone.sh"), root)).toContain("verify.live value");
  });

  it("reads the program after command, exec, time, nohup and their options", () => {
    const ctx = { root: project(), env: { PATH: process.env.PATH } };
    expect(missingProgram("command -v jq", ctx)).toBeNull();
    expect(missingProgram("command -V surely-not-a-program-xyz", ctx)).toBeNull();
    expect(missingProgram("command -pv surely-not-a-program-xyz", ctx)).toBeNull();
    expect(missingProgram("command -p bash scripts/gone.sh", ctx)).toBe("scripts/gone.sh does not exist");
    expect(missingProgram("exec >log 2>&1", ctx)).toBeNull();
    expect(missingProgram("exec 3>&1 2>/dev/null", ctx)).toBeNull();
    expect(missingProgram("exec -a worker bash scripts/gone.sh", ctx)).toBe("scripts/gone.sh does not exist");
    expect(missingProgram("exec -cl node scripts/gone.mjs", ctx)).toBe("scripts/gone.mjs does not exist");
    expect(missingProgram("exec bash scripts/verify/build-env.sh", ctx)).toBeNull();
    expect(missingProgram("time CI=1 npm run nope", ctx)).toBe('package.json has no "nope" script');
    expect(missingProgram("time -p CI=1 npm run build", ctx)).toBeNull();
    expect(missingProgram("time -o out.txt -f %e node scripts/gone.mjs", ctx)).toBe("scripts/gone.mjs does not exist");
    expect(missingProgram("nohup bash scripts/gone.sh", ctx)).toBe("scripts/gone.sh does not exist");
    expect(missingProgram("nohup", ctx)).toBe("names no program");
    expect(missingProgram("env -u HOME bash scripts/gone.sh", ctx)).toBe("scripts/gone.sh does not exist");
    expect(missingProgram("env --unset HOME -i FOO=1 npm run build", ctx)).toBeNull();
    expect(missingProgram("env -uHOME -i bash scripts/gone.sh", ctx)).toBe("scripts/gone.sh does not exist");
    expect(missingProgram("env -C web bash scripts/only-in-web.sh", ctx)).toBeNull();
    expect(missingProgram("env --chdir=web bash scripts/only-in-web.sh", ctx)).toBeNull();
    expect(missingProgram("env - PATH=/usr/bin npm run build", ctx)).toBeNull();
    expect(missingProgram("env - npm run nope", ctx)).toBe('package.json has no "nope" script');
    expect(missingProgram("env -S 'bash scripts/gone.sh'", ctx)).toBeNull();
    expect(missingProgram("timeout --signal KILL 5m node scripts/gone.mjs", ctx)).toBe("scripts/gone.mjs does not exist");
    expect(missingProgram("timeout --signal=KILL -k 10s 5m npm run build", ctx)).toBeNull();
    expect(missingProgram("timeout -sKILL --preserve-status 5m npm run nope", ctx)).toBe('package.json has no "nope" script');
    expect(missingProgram("nice --adjustment 5 bash scripts/gone.sh", ctx)).toBe("scripts/gone.sh does not exist");
    expect(missingProgram("nice --adjustment=5 -n5 npm run build", ctx)).toBeNull();
    expect(missingProgram("nice -n -5 npm run nope", ctx)).toBe('package.json has no "nope" script');
    expect(missingProgram("nohup nice -n 5 timeout 1h env FOO=1 bash scripts/gone.sh", ctx)).toBe("scripts/gone.sh does not exist");
  });

  it("accepts node --test with a glob and its value flags", () => {
    const ctx = { root: project(), env: { PATH: process.env.PATH } };
    expect(missingProgram("node --test 'scripts/**/*.test.mjs'", ctx)).toBeNull();
    expect(missingProgram("node --test ./scripts/verify/*.mjs", ctx)).toBeNull();
    expect(missingProgram("node --test '**/*.test.mjs'", ctx)).toBeNull();
    expect(missingProgram("node --test 'gone/**/*.test.mjs'", ctx)).toBe("gone/**/*.test.mjs matches nothing: gone is not a directory inside the repository");
    expect(missingProgram("node --test '../out/*.mjs'", ctx)).toMatch(/matches nothing/);
    for (const flag of ["--test-concurrency 4", "--test-timeout 60000", "--test-shard 1/3", "--test-skip-pattern slow", "--disable-warning ExperimentalWarning", "--watch-path scripts", "--test-reporter-destination stdout"]) {
      expect(missingProgram(`node --test ${flag} scripts/verify`, ctx)).toBeNull();
      expect(missingProgram(`node --test ${flag} scripts/gone`, ctx)).toBe("scripts/gone does not exist");
    }
  });

  it("takes a flag value for any letter of a bash or sh cluster", () => {
    const ctx = { root: project(), env: { PATH: process.env.PATH } };
    expect(missingProgram("bash -oe pipefail scripts/verify/build-env.sh write", ctx)).toBeNull();
    expect(missingProgram("bash -oe pipefail scripts/gone.sh", ctx)).toBe("scripts/gone.sh does not exist");
    expect(missingProgram("sh -oe errexit scripts/verify/build-env.sh", ctx)).toBeNull();
    expect(missingProgram("bash -oOe pipefail extglob scripts/verify/build-env.sh", ctx)).toBeNull();
    expect(missingProgram("bash -oc pipefail 'npm ci'", ctx)).toBeNull();
    expect(missingProgram("bash -eo pipefail scripts/gone.sh", ctx)).toBe("scripts/gone.sh does not exist");
  });

  it("matches a wrapper by its basename", () => {
    const ctx = { root: project(), env: { PATH: process.env.PATH } };
    expect(missingProgram("/usr/bin/env bash scripts/gone.sh", ctx)).toBe("scripts/gone.sh does not exist");
    expect(missingProgram("/usr/bin/env FOO=1 bash scripts/verify/build-env.sh", ctx)).toBeNull();
    expect(missingProgram("/usr/bin/env -u HOME node scripts/gone.mjs", ctx)).toBe("scripts/gone.mjs does not exist");
    expect(missingProgram("/no/such/env bash scripts/verify/build-env.sh", ctx)).toBe("/no/such/env is not an executable");
    expect(missingProgram("./env bash x", ctx)).toBe("./env does not exist");
  });

  it("reads the command after if, while, until and !", () => {
    const ctx = { root: project(), env: { PATH: process.env.PATH } };
    expect(missingProgram("if bash scripts/gone.sh; then echo ok; fi", ctx)).toBe("scripts/gone.sh does not exist");
    expect(missingProgram("while node scripts/gone.mjs; do sleep 1; done", ctx)).toBe("scripts/gone.mjs does not exist");
    expect(missingProgram("until npm run nope; do sleep 1; done", ctx)).toBe('package.json has no "nope" script');
    expect(missingProgram("! surely-not-a-program-xyz", ctx)).toBe("surely-not-a-program-xyz is not on PATH");
    expect(missingProgram("if ! CI=1 bash scripts/gone.sh; then exit 1; fi", ctx)).toBe("scripts/gone.sh does not exist");
    expect(missingProgram("if command -v jq; then jq .; fi", ctx)).toBeNull();
    expect(missingProgram("if bash scripts/verify/build-env.sh; then echo ok; fi", ctx)).toBeNull();
    expect(missingProgram("while true; do sleep 1; done", ctx)).toBeNull();
    expect(missingProgram("if [[ -f x ]]; then echo ok; fi", ctx)).toBeNull();
    expect(missingProgram("if (( 1 > 0 )); then echo ok; fi", ctx)).toBeNull();
    expect(missingProgram("if (cd web && npm run build); then echo ok; fi", ctx)).toBeNull();
    expect(missingProgram("! (npm run build)", ctx)).toBeNull();
    expect(missingProgram("while read -r line; do echo x; done", ctx)).toBeNull();
    expect(missingProgram("while IFS= read -r f; do echo x; done", ctx)).toBeNull();
    expect(missingProgram("if hash jq 2>/dev/null; then jq .; fi", ctx)).toBeNull();
    expect(missingProgram("if type jq; then jq .; fi", ctx)).toBeNull();
  });

  it("throws nothing for a program named like an Object method", () => {
    const root = project();
    const ctx = { root, env: { PATH: process.env.PATH } };
    for (const prog of ["toString", "constructor", "hasOwnProperty", "valueOf", "__proto__"]) {
      expect(() => missingProgram(`${prog} -x`, ctx)).not.toThrow();
      expect(missingProgram(`${prog} -x`, ctx)).toBe(`${prog} is not on PATH`);
    }
    const result = check(withValue("verify.static", "toString -x"), root);
    expect(result.errors.map(e => `${e.key} ${e.rule}`)).toContain("verify.static value");
    expect(result.errors.find(e => e.key === "verify.static")?.message).toMatch(/toString is not on PATH/);
  });

  it("refuses a sourced script that does not exist", () => {
    const ctx = { root: project(), env: { PATH: process.env.PATH } };
    expect(missingProgram(". missing.sh", ctx)).toBe("missing.sh does not exist");
    expect(missingProgram("source ./missing.sh && npm run build", ctx)).toBe("./missing.sh does not exist");
    expect(missingProgram(". scripts/verify/build-env.sh", ctx)).toBeNull();
    expect(missingProgram(".", ctx)).toBe(". names no file");
  });

  it("reads the first simple command of a compound line, quotes removed and assignments dropped", () => {
    expect(firstCommand(`FOO=1 BAR="a b" npm run "test:run" && echo x`)).toEqual(["npm", "run", "test:run"]);
    expect(firstCommand("npm ci || { npm install; }")).toEqual(["npm", "ci"]);
    expect(firstCommand("bash 'scripts/a b.sh' write; rm -rf x")).toEqual(["bash", "scripts/a b.sh", "write"]);
    expect(firstCommand("")).toEqual([]);
    expect(firstCommand("exec 2>&1 >log")).toEqual(["exec"]);
    expect(firstCommand("bash >out 2>'a b' x.sh y &>/dev/null z")).toEqual(["bash", "x.sh", "y", "z"]);
    expect(firstCommand(`printf "2">x`)).toEqual(["printf", "2"]);
    expect(firstCommand("node x.mjs 2>/dev/null && echo y")).toEqual(["node", "x.mjs"]);
    expect(firstCommand("diff <(a) b")).toEqual(["diff"]);
    expect(firstCommand("echo 2&>/dev/null")).toEqual(["echo", "2"]);
  });

  it("lets only the adapters nothing renders be null, each with a reason", () => {
    const root = project();
    expect(ADAPTERS.filter(a => a.nullable).map(a => a.key)).toEqual(["ci.awsRegion", "ci.awsEnvironment", "ci.autoDispatch", "report.prTemplate", "sync.overlays", "board", "guard.sandbox", "design.capture", "factory.policy", "factory.log", "factory.neverDelegate", "factory.delegable", "factory.uiPaths", "factory.budget", "review.cross"]);
    expect(errorsOf(withValue("guard.sandbox", null), root)).toEqual(["guard.sandbox reason"]);
    expect(errorsOf(withValue("design.capture", null), root)).toEqual(["design.capture reason"]);
    expect(check(withValue("reasons", { "design.capture": "No design rounds yet." }, withValue("design.capture", null)), root)).toEqual({ errors: [], warnings: [] });
    expect(check(withValue("design.capture", undefined), root)).toEqual({ errors: [], warnings: [] });
    expect(errorsOf(withValue("review.cross", null), root)).toEqual(["review.cross reason"]);
    expect(check(withValue("reasons", { "review.cross": "No second-opinion models." }, withValue("review.cross", null)), root)).toEqual({ errors: [], warnings: [] });
    expect(errorsOf(withValue("review.cross", { models: ["a/one"], key: "sk" }), root)).toEqual(["review.cross value"]);
    expect(check(withValue("reasons", { "guard.sandbox": "No sandbox tool." }, withValue("guard.sandbox", null)), root)).toEqual({ errors: [], warnings: [] });
    expect(errorsOf(withValue("board", null), root)).toEqual(["board reason"]);
    const reasoned = withValue("reasons", { board: "The loop has no Projects access." }, withValue("board", null));
    expect(check(reasoned, root)).toEqual({ errors: [], warnings: [] });
    expect(errorsOf(withValue("sync.overlays", null), root)).toEqual(["sync.overlays reason"]);
    expect(check(withValue("reasons", { "sync.overlays": "jig's defaults fit this project." }, withValue("sync.overlays", null)), root)).toEqual({ errors: [], warnings: [] });
    expect(errorsOf(withValue("sync.overlays", ".jig/none"), root)).toEqual(["sync.overlays value"]);
    for (const reserved of ["jig/driver", "JIG/driver", ".claude"]) expect(check(withValue("sync.overlays", reserved), root).errors.map(e => e.message), reserved).toEqual([`${reserved} is inside .claude/ or jig/`]);
    const linked = project({ "real/.keep": "" });
    symlinkSync(join(linked, "real"), join(linked, "linked"));
    expect(check(withValue("sync.overlays", "linked"), linked).errors.map(e => e.message)).toEqual(["linked is a symlink; the overlays must be a real directory in the repository"]);
    symlinkSync(join(linked, "jig"), join(linked, "toJig"));
    expect(check(withValue("sync.overlays", "toJig/driver"), linked).errors.map(e => e.message)).toEqual(["toJig/driver resolves inside .claude/ or jig/"]);
    expect(errorsOf(withValue("reasons", { "verify.live": "no live gate" }, withValue("verify.live", null)), root)).toEqual(["verify.live null"]);
    expect(errorsOf(withValue("verify.static", null), root)).toEqual(["verify.static null"]);
    expect(errorsOf(withValue("reasons", { "report.prTemplate": "" }, withValue("report.prTemplate", null)), root)).toEqual(["report.prTemplate reason", "reasons.report.prTemplate reason"]);
    const nulledRendered = project({ "jig/ci/x.yml": "a: '{{config.report.prTemplate}}'\n" });
    expect(errorsOf(withValue("reasons", { "report.prTemplate": "no template" }, withValue("report.prTemplate", null)), nulledRendered)).toEqual(["report.prTemplate null"]);
    expect(check(withValue("verify.lockPeers", ""), root).errors).toEqual([]);
    expect(check(withValue("reasons", { board: "stale" }), root).warnings).toEqual([{ key: "board", rule: "reason", message: "reasons.board is set, but the adapter is not null" }]);
    expect(check(withValue("reasons", { nothing: "x" }), root).warnings).toContainEqual({ key: "reasons.nothing", rule: "unknown", message: "names no adapter" });
  });

  it("checks guard.sandbox's shape: patterns that compile, a pool's reset prefix, and fields that need pool", () => {
    const root = project();
    const sandbox = REPO_CONFIG.guard.sandbox;
    const problems = (value: unknown) => check(withValue("guard.sandbox", value), root).errors.map(e => e.message);
    expect(problems(sandbox)).toEqual([]);
    expect(problems({ cli: ["sbx"], delete: ["rm"], idFlag: "--name", ephemeral: "^tmp-.*$" })).toEqual([]);
    expect(problems("ampx")).toEqual([expect.stringMatching(/^must be an object/)]);
    expect(problems({ ...sandbox, ephemeral: "anvil[a-z0-9]*|ci[0-9][a-z0-9]*" })).toEqual([]);
    expect(problems({ ...sandbox, ephemeral: "anvil[a-z0-9]*)|(.*" })).toEqual([expect.stringMatching(/^ephemeral `anvil\[a-z0-9\]\*\)\|\(\.\*`: /)]);
    expect(problems({ ...sandbox, ephemeral: "" })).toEqual([expect.stringMatching(/^ephemeral must be a regular expression, matched against the whole identifier/)]);
    expect(problems({ ...sandbox, pool: "^anvilpool[$" })).toEqual([expect.stringMatching(/^pool `\^anvilpool\[\$`: /)]);
    expect(problems({ ...sandbox, poolReset: "reset" })).toEqual([expect.stringMatching(/^poolReset must be the `NAME=value` prefix/)]);
    expect(problems({ cli: ["sbx"], delete: ["rm"], idFlag: "--name", ephemeral: "^t$", poolReset: "R=1", deployScript: "d.sh", deployVerbs: ["up"] })).toEqual(["poolReset needs pool", "deployScript needs pool", "deployVerbs needs pool"]);
    expect(problems({ ...sandbox, cli: [], delete: "sandbox delete", idFlag: "identifier" })).toEqual([
      expect.stringMatching(/^cli must be/), expect.stringMatching(/^delete must be/), expect.stringMatching(/^idFlag must be/),
    ]);
    expect(problems({ ...sandbox, deployScript: "scripts/verify/live-verify.sh" })).toEqual([expect.stringMatching(/^deployScript must be the deploy script's file name/)]);
    expect(problems({ ...sandbox, idLength: { max: 10, keep: 10 } })).toEqual([expect.stringMatching(/^idLength must be/)]);
    expect(problems({ ...sandbox, idLength: { max: 15, keep: 10, pad: "0" } })).toEqual([expect.stringMatching(/^idLength must be/)]);
    expect(problems({ ...sandbox, extra: true })).toEqual(["extra is not a guard.sandbox field"]);
  });

  it("lets ci.awsRegion be null only where every template renders it inside its own {{#if}} block", () => {
    const step = "      - name: role\n        with:\n          aws-region: {{config.ci.awsRegion}}\n";
    const guarded = project({ "jig/ci/role.yml": `jobs:\n  x:\n    steps:\n      # {{#if config.ci.awsRegion}}\n${step}      # {{/if}}\n` });
    const nulled = withValue("reasons", { "ci.awsRegion": "No AWS role." }, withValue("ci.awsRegion", null));
    expect(check(nulled, guarded)).toEqual({ errors: [], warnings: [] });
    expect(errorsOf(withValue("ci.awsRegion", null), guarded)).toEqual(["ci.awsRegion reason"]);
    const bare = project({ "jig/ci/role.yml": `jobs:\n  x:\n    steps:\n${step}` });
    expect(errorsOf(nulled, bare)).toEqual(["ci.awsRegion null"]);
    const otherGuard = project({ "jig/ci/role.yml": `jobs:\n  x:\n    steps:\n      # {{#if config.board}}\n${step}      # {{/if}}\n` });
    expect(errorsOf(nulled, otherGuard)).toEqual(["ci.awsRegion null"]);
    expect(errorsOf(clone(REPO_CONFIG), project({ "jig/ci/role.yml": "# {{#if config.ci.nope}}\nx: 1\n# {{/if}}\n" }))).toEqual(["ci.nope token"]);
    expect(check(nulled, project({ "jig/ci/role.yml": readFileSync(join(JIG, "ci/live-gate.yml"), "utf8") })).errors).toEqual([]);
  });

  it("runs the role-assuming jobs in ci.awsEnvironment, and renders no environment when it is null", () => {
    const root = project();
    expect(errorsOf(withValue("ci.awsEnvironment", "cloud anvil"), root)).toEqual(["ci.awsEnvironment value"]);
    expect(errorsOf(withValue("ci.awsEnvironment", ""), root)).toEqual(["ci.awsEnvironment value"]);
    expect(errorsOf(withValue("ci.awsEnvironment", null), root)).toEqual(["ci.awsEnvironment reason"]);
    const { awsEnvironment: _absent, ...olderCi } = clone(REPO_CONFIG).ci;
    expect(check({ ...clone(REPO_CONFIG), ci: olderCi }, root)).toEqual({ errors: [], warnings: [] });
    const nulled = withValue("reasons", { "ci.awsEnvironment": "The role trusts the whole repository." }, withValue("ci.awsEnvironment", null));
    const templates = Object.fromEntries(["anvil-graph", "dod-checks", "live-gate"].map(n => [`jig/ci/${n}.yml`, readFileSync(join(JIG, `ci/${n}.yml`), "utf8")]));
    expect(check(nulled, project(templates)).errors).toEqual([]);
    for (const [file, text] of Object.entries(templates)) {
      const roleJobs = text.split(/\n(?=  [a-z-]+:\n)/).filter(job => job.includes("aws-actions/configure-aws-credentials"));
      expect(roleJobs.length, file).toBeGreaterThan(0);
      for (const job of roleJobs) expect(job, file).toContain("    # {{#if config.ci.awsEnvironment}}\n    environment: {{config.ci.awsEnvironment}}\n    # {{/if}}\n");
    }
  });

  it("ties ci.driverLib to the lib/ directory beside ci.driver", () => {
    const root = project({ "tools/run.sh": "\n", "tools/lib/a.sh": "\n" });
    expect(errorsOf(withValue("ci.driverLib", "docs/plans"), root)).toEqual(["ci.driverLib pair"]);
    expect(check(withValue("ci.driverLib", "tools/lib", withValue("ci.driver", "tools/run.sh")), root).errors).toEqual([]);
  });

  it("refuses a path that is not normalised", () => {
    for (const dir of ["./docs/plans", "docs//plans", ".", "docs/./plans", "docs/plans/"]) expect(errorsOf(withValue("plan.dir", dir)), dir).toContain("plan.dir value");
    expect(errorsOf(withValue("verify.liveEvidence", ".verify/live/evidence/"))).toContain("verify.liveEvidence value");
    expect(errorsOf(withValue("verify.prepareArtifact", "out/amplify_outputs.json"))).toContain("verify.prepareArtifact value");
    expect(errorsOf(withValue("verify.prepareArtifact", ".env.local"))).toContain("verify.prepareArtifact value");
    expect(errorsOf(withValue("verify.tsc", ["./tsconfig.json"]))).toContain("verify.tsc value");
  });

  it("judges a trigger the way grep -E reads it", () => {
    expect(ereProblems("^(amplify|app|components)/")).toEqual([]);
    expect(ereProblems("^(?:amplify)/").join(" ")).toMatch(/`\(\?`/);
    expect(ereProblems("^app/\\d")).toEqual(["uses `\\d`, which `grep -E` reads as a literal `d`; write `[0-9]`"]);
    expect(ereProblems("^(app/")[0]).toMatch(/^grep -E refuses it: /);
    expect(errorsOf(withValue("verify.liveTrigger", "^app/\\d"))).toContain("verify.liveTrigger value");
  });

  it("refuses a value that would break the template line it is rendered into", () => {
    const site = (before: string, after = "") => ({ key: "k", file: "f.yml", line: 3, before, after });
    expect(siteProblem(site("          trap '"), "bash x 'y'", "command")).toMatch(/^f\.yml:3 renders it inside single quotes/);
    expect(siteProblem(site('        description: "Plan ('), "a$b", "path")).toMatch(/inside double quotes/);
    expect(siteProblem(site('        run: echo \\"x '), "a\"b", "command")).toBeNull();
    expect(siteProblem(site("        run: "), 'echo "a: b" && npm test', "command")).toMatch(/plain YAML value/);
    expect(siteProblem(site("        run: "), "npm test # all", "command")).toMatch(/plain YAML value/);
    expect(siteProblem(site("          PROFILE: "), "true", "profile")).toMatch(/reads as a number, boolean or null/);
    expect(siteProblem(site("    branches: "), "[dev, main]", "flowBranches")).toBeNull();
    expect(siteProblem(site("          node-version: "), 24, "version")).toBeNull();
    expect(siteProblem(site("        run: "), "npm run test:run", "command")).toBeNull();
    expect(siteProblem(site("        run: ", " && echo ok"), "echo a: b", "command")).toMatch(/plain YAML value/);
    expect(siteProblem(site("        uses: ./", "/anvil-step.yml"), "scripts/ci", "outputDir")).toBeNull();
    const root = project({ "jig/ci/quoted.yml": "jobs:\n  x:\n    steps:\n      - run: |\n          trap '{{config.verify.buildEnv}} remove' EXIT\n      - env:\n          PROFILE: {{config.verify.liveProfile}}\n" });
    expect(errorsOf(withValue("verify.buildEnv", "bash scripts/verify/build-env.sh 'x'"), root)).toEqual(["verify.buildEnv token"]);
    expect(check(withValue("verify.liveProfile", "1.0"), root).errors).toContainEqual({ key: "verify.liveProfile", rule: "token", message: "jig/ci/quoted.yml:7 renders it as a plain YAML value, which YAML reads as a number, boolean or null; quote the token in the template" });
  });

  it("refuses a template or markdown token that is not an adapter or not a scalar, and warns on unknown keys", () => {
    const root = project({ "jig/ci/extra.yml": "x: {{config.ci.unknownKey}}\ny: {{config.verify.tsc}}\n", "jig/commands/c.md": "---\nmodel: {{config.board}}\n---\nThe body's {{config.inTheBody}} and the project's `{{config.plan.dir}}` (an apostrophe is prose, not YAML).\n" });
    const res = check(REPO_CONFIG, root);
    expect(res.errors.map(e => `${e.key} ${e.rule}`).sort()).toEqual(["board token", "ci.unknownKey token", "inTheBody token", "verify.tsc token"]);
    expect(res.errors.find(e => e.key === "board")?.message).toContain("jig/commands/c.md");
    expect(res.errors.find(e => e.key === "inTheBody")?.message).toContain("jig/commands/c.md");
    expect(check(withValue("verify.extra", 1, withValue("misc", true)), root).warnings.map(w => w.key)).toEqual(["verify.extra", "misc"]);
  });

  it("takes verify.secrets as a list of secret names, refuses reserved prefixes, and expands {{#secrets}} only from such a list", () => {
    expect(check(withValue("verify.secrets", ["SUPABASE_ACCESS_TOKEN", "VERCEL_TOKEN"])).errors).toEqual([]);
    expect(check(withValue("verify.secrets", [])).errors).toEqual([]);
    const messages = (value: unknown) => check(withValue("verify.secrets", value)).errors.map(e => e.message);
    expect(messages("A")).toEqual(["must be a list of repository secret names (`[]` for none)"]);
    const notAName = "is not a secret name (A-Z, 0-9 and _, starting with a letter, at most 100 characters)";
    expect(messages(["lower", "A-B"])).toEqual([`\`lower\` ${notAName}`, `\`A-B\` ${notAName}`]);
    for (const reserved of ["GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "JIG_APP_PRIVATE_KEY", "ANTHROPIC_API_KEY", "ACTIONS_RUNTIME_TOKEN", "RUNNER_TEMP", "GH_TOKEN", "PATH", "HOME", "CI", "PROFILE"]) expect(messages([reserved])[0], reserved).toContain("is a name GitHub, jig, Claude or the runner already uses");
    expect(messages(["GH_TOKEN_EXTRA", "PATHFINDER", "CIRCLE"]), "only the exact runner names are reserved").toEqual([]);
    expect(messages(["A", "A"])).toEqual(["lists a name twice"]);
    expect(messages(["AWS_ACCESS_KEY_ID"]), "an OIDC role is configured").toEqual(["`AWS_ACCESS_KEY_ID` would shadow the credentials the OIDC role (ci.awsRegion) exports to the same step"]);
    expect(check(withValue("verify.secrets", ["AWS_ACCESS_KEY_ID"], withValue("reasons", { "ci.awsRegion": "no AWS" }, withValue("ci.awsRegion", null)))).errors.filter(e => e.key === "verify.secrets")).toEqual([]);
    const schemaPattern = new RegExp(JSON.parse(readFileSync(join(JIG, "config.schema.json"), "utf8")).properties.verify.properties.secrets.items.pattern);
    const names = ["A", "A".repeat(100), "A".repeat(101), "A\n", "", "lower", "1A", "A-B", "GITHUB_X", "ACTIONS_X", "RUNNER_X", "JIG_X", "CLAUDE_X", "ANTHROPIC_X", "GH_TOKEN", "GH_TOKENS", "PATH", "HOME", "CI", "CIX", "PROFILE", "TRUE", "NULL", "OFF", "N", "NO_PROXY_HOST", "SUPABASE_ACCESS_TOKEN"];
    const unawsed = withValue("reasons", { "ci.awsRegion": "no AWS" }, withValue("ci.awsRegion", null));
    for (const name of names) expect(schemaPattern.test(name), JSON.stringify(name)).toBe(check(withValue("verify.secrets", [name], unawsed)).errors.every(e => e.key !== "verify.secrets"));
    const root = project({ "jig/ci/extra.yml": "env:\n  # {{#secrets config.verify.static}}\n  # {{#secrets config.verify.secrets}}\n" });
    expect(check(REPO_CONFIG, root).errors.map(e => `${e.key} ${e.rule}`)).toEqual(["verify.static token"]);
  });

  it("validates the board's ids", () => {
    expect(errorsOf(withValue("board", { owner: "o" }))).toContain("board value");
    expect(check(withValue("board.status", { Live: "nothex12" })).errors).toContainEqual({ key: "board", rule: "value", message: "status.Live must be an 8-hex option id" });
  });

  it("exits 2 with CONFIG_ERROR on an unreadable config, and on usage errors", () => {
    const dir = project({ "bad.json": "{" });
    const bad = cli(["--root", dir, "--config", join(dir, "bad.json"), "--format=verdict"]);
    expect([bad.status, bad.stdout.trim()]).toEqual([2, "CONFIG_ERROR"]);
    expect(bad.stderr).toMatch(/is not valid JSON/);
    expect(cli(["--root", dir, "--format=verdict"]).stdout.trim()).toBe("CONFIG_ERROR");
    expect(cli(["--format=csv"]).status).toBe(2);
    expect(cli(["--bogus"]).status).toBe(2);
    const out: string[] = [];
    const err: string[] = [];
    expect(main(["--root", HOST], { log: s => out.push(s), err: s => err.push(s) })).toBe(0);
    expect(out[0]).toMatch(/names every adapter$/);
  });
});

describe("the bins read their adapters from the config", () => {
  it("falls back to DEFAULTS only for keys the config lacks", () => {
    expect(configValue({}, "plan.dir")).toBe(DEFAULTS["plan.dir"]);
    expect(configValue({ plan: { dir: "plans" } }, "plan.dir")).toBe("plans");
    expect(configValue({}, "verify.live")).toBeUndefined();
    expect(readConfigFile(join(tmpRoot, "absent.json"))).toEqual({});
    const dir = project({ "jig.config.json": "[]" });
    expect(() => readConfigFile(join(dir, "jig.config.json"))).toThrow(/is not a JSON object/);
  });

  it("plan-from-pr, dod-run, report and the guardrail take the configured value, else the default", () => {
    const configured = project({ "jig.config.json": JSON.stringify({ plan: { dir: "plans/" }, verify: { liveEvidence: "out/evidence" }, report: { prTitlePrefix: "New:" } }) });
    const bare = project();
    expect([planDir(configured), planDir(bare)]).toEqual(["plans", DEFAULTS["plan.dir"]]);
    expect([configuredEvidenceDir(configured), configuredEvidenceDir(bare)]).toEqual(["out/evidence", DEFAULTS["verify.liveEvidence"]]);
    expect([titlePrefix(configured), titlePrefix(bare)]).toEqual(["New:", "Changed:"]);
    expect(planDirs(configured)).toEqual([DEFAULTS["plan.dir"], "plans"]);
    expect(planDirs(bare)).toEqual([DEFAULTS["plan.dir"]]);
    const broken = project({ "jig.config.json": "{" });
    expect([configuredEvidenceDir(broken), titlePrefix(broken), planDirs(broken)]).toEqual([DEFAULTS["verify.liveEvidence"], "Changed:", [DEFAULTS["plan.dir"]]]);
    expect(() => planDir(broken)).toThrow(/is not valid JSON/);
  });

  it("the guardrail guards a DoD edit under the configured plans directory and the default one", () => {
    const plan = "# P\n\n## Definition of Done\n\n- [ ] value: `echo OK` ⇒ `OK` — ok · step 1\n";
    const root = project({ "jig.config.json": JSON.stringify({ plan: { dir: "plans" } }), "plans/p.md": plan, "docs/plans/q.md": plan, "notes/r.md": plan });
    const edit = (file: string) => checkFileEdit("Edit", { file_path: join(root, file), old_string: "`OK` — ok", new_string: "`NO` — ok" }, { root, cwd: root, step: null, plan: null });
    expect(edit("plans/p.md")).toMatchObject({ rule: "dod-edit" });
    expect(edit("docs/plans/q.md")).toMatchObject({ rule: "dod-edit" });
    expect(edit("notes/r.md")).toBeNull();
  });
});
