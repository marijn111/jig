#!/usr/bin/env node
/**
 * The project overlay's adapters — zero dependencies, node built-ins only.
 *
 *   node jig/bin/config-check.mjs [--root <dir>] [--config <file>] [--format=text|json|verdict]
 *
 * jig.config.json names everything project-specific the core calls: the commands that verify, the paths it reads
 * and writes, the branches it targets. This checks that every adapter in ADAPTERS is present and well-formed, and
 * that each `{{config.<key>}}` token a CI template (jig/ci/*.yml) or a command, agent or skill (frontmatter or body) renders
 * resolves to a single-line scalar. A command adapter must name something that exists: `bash|sh|node <file>` a
 * file, `npm run <script>` a package.json script, `npx <bin>` a bin package-lock.json or node_modules provides, a
 * path a file, anything else an executable on PATH; only the first simple command of a compound line is read.
 * An adapter marked nullable may be `null` when `reasons.<key>` says why, unless a template renders it. A template's
 * `# jig:requires <key>` first line must name an adapter, and the template's own tokens of that key do not render it.
 * Unknown keys are warnings.
 *
 * The module is also the one reader the other bins share: `readConfigFile`, `loadConfig` and `configValue`, which
 * falls back to DEFAULTS for the keys an older config may lack.
 *
 * Verdict: CONFIG_OK (no errors; warnings go to stderr), CONFIG_INVALID, CONFIG_ERROR.
 * Exit codes: 0 valid, 1 invalid, 2 usage or read error.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const CONFIG_PATH = "jig.config.json";
export const EXIT = { OK: 0, INVALID: 1, ERROR: 2 };

/** Values a bin falls back to when the config predates the key. config-check still requires the key. */
export const DEFAULTS = {
  "plan.dir": "docs/plans",
  "plan.maxSteps": 16,
  "verify.liveEvidence": ".verify/live/evidence",
  "verify.e2e": "e2e",
  "memory.dir": ".claude/memory",
  "report.prTitlePrefix": "Changed:",
  "verify.tsc": ["tsconfig.json"],
  "ci.awsEnvironment": null,
  "ci.autoDispatch": null,
  "design.capture": null,
  "factory.policy": null,
  "factory.log": null,
  "factory.neverDelegate": null,
  "factory.delegable": null,
  "factory.uiPaths": null,
  "factory.budget": null,
};

export const SAFE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]+$/;
/** Directories a merge=union line may never cover: git and CI state, jig, its overlays and the agent instructions it renders. */
export const MEMORY_DIR_REFUSED = /^(?:(?:\.git|\.github|\.jig|jig|\.claude\/(?:agents|commands|rules|skills))(?:\/|$)|\.claude$)/i;
const BRANCH = /^(?![-/.])(?!.*(?:\.\.|\/\/|@\{|\.lock$|\/$|\.$))[A-Za-z0-9._/-]{1,200}$/;
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const NODE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const OPTION_ID = /^[0-9a-f]{8}$/;
const RESERVED_OUTPUT = /^(?:\.|\.claude|\.jig|jig)(?:\/|$)/;

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const singleLine = v => typeof v === "string" && v.trim() !== "" && v === v.trim() && !/[\r\n]/.test(v);

/**
 * Every adapter the core calls: `{ key, type, what, nullable?, optional? }` (an optional one may be absent). `type` picks the check: `command`, `file`, `dir`
 * (must exist), `path` (a safe relative path that need not exist yet), `outputDir`, `branch`, `flowBranches`,
 * `region`, `environment`, `version`, `text`, `integer`, `flag`, `regexList`, `tsconfigs`, `packages`, `ere`, `shards`, `profile`, `board`, `sandboxGuard`,
 * `secretNames`, `overlaysDir`, `crossReview`, `delegationRules`, `delegable`, `budget`.
 */
export const ADAPTERS = [
  { key: "ci.outputDir", type: "outputDir", what: "where sync-jig renders jig/ci/*.yml" },
  { key: "ci.baseBranch", type: "branch", what: "the integration branch the loop merges and pins jig/bin from" },
  { key: "ci.prBranches", type: "flowBranches", what: "the PR base branches, a YAML flow sequence rendered into `branches:`" },
  { key: "ci.awsRegion", type: "region", what: "the AWS region the OIDC role is assumed in", nullable: true },
  { key: "ci.awsEnvironment", type: "environment", what: "the GitHub Environment every job that assumes the OIDC role runs in, so the role's trust can name it", nullable: true, optional: true },
  { key: "ci.nodeVersion", type: "version", what: "the Node version CI jobs and cloud workers install" },
  { key: "ci.install", type: "command", what: "the dependency install every CI job runs" },
  { key: "ci.installLocked", type: "command", what: "the lock-only dependency install of the jobs that may mint an OIDC token" },
  { key: "ci.driver", type: "file", what: "the headless orchestrator a graph worker runs" },
  { key: "ci.driverLib", type: "dir", what: "the `lib/` directory beside ci.driver that it sources, pinned with it" },
  { key: "ci.docsOnly", type: "ere", what: "a POSIX ERE that every changed path of a docs-only pull request matches; dod-checks then skips the type check, the tests and the build (`^$` for never)" },
  { key: "ci.autoDispatch", type: "flag", what: "whether a merged pull request that only adds one plan starts the graph on that plan; `false`, null or absent leaves every dispatch to a person", nullable: true, optional: true },
  { key: "plan.dir", type: "dir", what: "where plans live" },
  { key: "plan.maxSteps", type: "integer", what: "the most steps plan-lint accepts in one plan" },
  { key: "memory.dir", type: "dir", what: "where agents keep the project's durable notes (one file per domain, indexed in CLAUDE.md); the commands name it" },
  { key: "verify.prepare", type: "command", what: "the command that prepares a checkout (build outputs a fresh clone lacks)" },
  { key: "verify.prepareArtifact", type: "path", bare: true, what: "the file verify.prepare writes, handed to the jobs that run PR code" },
  { key: "verify.tsc", type: "tsconfigs", what: "the tsconfig projects tsc-diff type-checks" },
  { key: "verify.tscIgnore", type: "regexList", what: "type errors tsc-diff leaves out (`TS<code>: <message>` regexes)" },
  { key: "verify.static", type: "command", what: "the static test suite the dod-checks `unit-tests` job runs, once per shard with JIG_SHARD and JIG_SHARDS set" },
  { key: "verify.unitShards", type: "shards", what: "the shards the dod-checks `unit-tests` job runs verify.static in, a YAML flow sequence `[1, 2, 3]` (`[1]` for one job); a verify.static that ignores JIG_SHARD runs the whole suite in every shard" },
  { key: "verify.build", type: "command", what: "the production build dod-checks runs" },
  { key: "verify.buildEnv", type: "command", what: "writes (`write`) and removes (`remove`) the dummy env the build needs" },
  { key: "verify.lockPeers", type: "packages", what: "space-separated packages the install leaves out, installed at the lock's version (`\"\"` for none)" },
  { key: "verify.live", type: "command", what: "the live-gate command (`--identifier/--serve/--profile/--evidence-dir`, `--teardown`)" },
  { key: "verify.liveProfile", type: "profile", what: "the deploy profile the live-gate passes to verify.live" },
  { key: "verify.liveTrigger", type: "ere", what: "a POSIX ERE over changed paths that makes a PR need the live-gate" },
  { key: "verify.e2e", type: "dir", what: "the directory of the end-to-end specs verify.live runs; a plan's `live:` lines name a spec under it (the key names the path for the commands; it does not move the runner)" },
  { key: "verify.liveEvidence", type: "path", what: "where verify.live's toolkit writes Playwright evidence: dod-run reads `live:` lines and the live-gate uploads reports from it (the key names the path; it does not move the writer)" },
  { key: "verify.secrets", type: "secretNames", what: "the repository secrets the prepare steps, the live-gate's live step and its backstop teardown get as environment variables of the same name (`[]` for none); verify.prepare and verify.live never write one into verify.prepareArtifact, the live evidence or the live logs" },
  { key: "verify.liveLogs", type: "path", what: "where verify.live writes its logs, which the live-gate uploads (the key names the path; it does not move the writer)" },
  { key: "report.prTemplate", type: "file", what: "the pull request template PR bodies follow", nullable: true },
  { key: "report.prTitlePrefix", type: "text", what: "the prefix of a graph PR's title" },
  { key: "sync.overlays", type: "overlaysDir", what: "the project's overlays: files at a jig command's, agent's or skill's SKILL.md path whose slots replace jig's generic defaults when sync-jig renders them", nullable: true },
  { key: "board", type: "board", what: "the GitHub Projects board the interactive commands write Status and Size to", nullable: true },
  { key: "guard.sandbox", type: "sandboxGuard", what: "the sandbox tool the headless guardrail keeps a worker from deleting or deploying over: its delete command, the ephemeral and pool identifier patterns, the deploy script and the attended reset prefix", nullable: true },
  { key: "design.capture", type: "command", what: "the design round capture the graph's design-capture job runs, read-only, per round that waits on a pick: it takes `--manifest <round>/manifest.json --out <dir>` and writes the images and a capture.json (null or absent: a round's gallery says the project takes no screenshots)", nullable: true, optional: true },
  { key: "factory.policy", type: "file", what: "the decision policy the factory's PM agent reads", nullable: true, optional: true },
  { key: "factory.log", type: "path", what: "the directory of the factory's decision records, one JSON file per answered card", nullable: true, optional: true },
  { key: "factory.neverDelegate", type: "delegationRules", what: "the rules whose cards always go to a person: a non-empty list of `{ class, paths, keywords }`, paths and keywords being regexes matched case-insensitively", nullable: true, optional: true },
  { key: "factory.delegable", type: "delegable", what: "what an agent may answer: `{ kinds, questionPaths }`, kinds holding at most `infra`, questionPaths the regexes every path of a delegable question matches", nullable: true, optional: true },
  { key: "factory.uiPaths", type: "regexList", what: "regexes over a card's paths that bring the designer into its review", nullable: true, optional: true },
  { key: "factory.budget", type: "budget", what: "the factory's spend: `{ sessionCeilingUsd }`, the dollar ceiling of one model session, above 0 and at most 50", nullable: true, optional: true },
  { key: "review.cross", type: "crossReview", what: "the models outside the implementing family that give each passed step an advisory second opinion: an OpenAI-compatible `baseUrl` and its `models`, the key in JIG_CROSS_REVIEW_KEY", nullable: true },
];

const KNOWN = new Set(["$schema", "reasons", ...ADAPTERS.map(a => a.key)]);

/** The object at `dotted` in `obj`, or undefined. Own properties only. */
export function lookup(obj, dotted) {
  let cur = obj;
  for (const part of dotted.split(".")) {
    if (!isObject(cur) || !Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/** The parsed config at `file`: `{}` when it does not exist; throws when it is not a JSON object. */
export function readConfigFile(file) {
  if (!fs.existsSync(file)) return {};
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${err.message}`);
  }
  if (!isObject(parsed)) throw new Error(`${file} is not a JSON object`);
  return parsed;
}

export function loadConfig(root) {
  return readConfigFile(path.join(root, CONFIG_PATH));
}

/** `key` from `config`, else its DEFAULTS value, else undefined. */
export function configValue(config, key) {
  const value = lookup(config, key);
  return value === undefined ? DEFAULTS[key] : value;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

function withoutAssignments(words) {
  let i = 0;
  while (i < words.length && ASSIGNMENT.test(words[i])) i++;
  return words.slice(i);
}

function redirectionEnd(cmd, i) {
  let j = i + /^(?:<<<|<<-?|<>|<&|>&|>>|>\||&>>|&>|<|>)/.exec(cmd.slice(i))[0].length;
  while (j < cmd.length && /[ \t]/.test(cmd[j])) j++;
  let quote = null;
  for (; j < cmd.length; j++) {
    if (quote) {
      if (cmd[j] === quote) quote = null;
    } else if (cmd[j] === "'" || cmd[j] === '"') quote = cmd[j];
    else if (/[\s;&|(){}<>]/.test(cmd[j])) break;
  }
  return j - 1;
}

/** The words of a command up to its first operator, quotes removed, redirections skipped and leading `VAR=value` dropped. */
export function firstCommand(cmd) {
  const words = [];
  let cur = "";
  let quote = null;
  let quoted = false;
  let started = false;
  const opener = /^\s*(?:\(\s*|\{\s+)*/.exec(cmd)[0].length;
  for (let i = opener; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      quoted = true;
      started = true;
      continue;
    }
    if (/[<>]/.test(c) ? cmd[i + 1] !== "(" : c === "&" && cmd[i + 1] === ">") {
      if (started && (quoted || c === "&" || !/^\d+$/.test(cur))) words.push(cur);
      cur = "";
      quoted = false;
      started = false;
      i = redirectionEnd(cmd, i);
      continue;
    }
    if (/[;&|(){}<>\n]/.test(c)) break;
    if (/\s/.test(c)) {
      if (started) words.push(cur);
      cur = "";
      quoted = false;
      started = false;
      continue;
    }
    cur += c;
    started = true;
  }
  if (started) words.push(cur);
  return withoutAssignments(words);
}

function lockBins(root) {
  const bins = new Set();
  for (const name of ["package-lock.json", "npm-shrinkwrap.json"]) {
    const abs = path.join(root, name);
    if (!fs.existsSync(abs)) continue;
    try {
      const lock = JSON.parse(fs.readFileSync(abs, "utf8"));
      for (const [key, pkg] of Object.entries(lock?.packages ?? {})) {
        if (key.includes("node_modules/")) bins.add(`package:${key.replace(/^.*node_modules\//, "")}`);
        if (typeof pkg?.bin === "string") bins.add(String(pkg.name ?? key.replace(/^.*node_modules\//, "")).replace(/^@[^/]+\//, ""));
        else if (isObject(pkg?.bin)) for (const b of Object.keys(pkg.bin)) bins.add(b);
      }
    } catch {
      continue;
    }
  }
  return bins;
}

function onPath(name, env) {
  for (const dir of String(env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

function isFile(root, rel) {
  try {
    return fs.statSync(path.join(root, rel)).isFile();
  } catch {
    return false;
  }
}

function isDir(root, rel) {
  try {
    return fs.statSync(path.join(root, rel)).isDirectory();
  } catch {
    return false;
  }
}

function isExecutable(root, rel) {
  try {
    fs.accessSync(path.join(root, rel), fs.constants.X_OK);
    return isFile(root, rel);
  } catch {
    return false;
  }
}

/** Shell builtins and keywords: present wherever the line runs, so there is nothing to look up. */
const BUILTINS = new Set(["cd", "export", "set", "unset", "true", "false", "test", "[", "[[", "echo", "printf", ":", "eval", "for", "case", "read", "type", "hash", "local", "declare", "typeset", "getopts", "exit", "return", "shift", "trap", "wait", "let", "shopt", "readonly", "ulimit", "umask", "alias", "builtin", "mapfile", "readarray", "break", "continue"]);
const KEYWORDS = new Set(["if", "while", "until", "!"]);
/** Programs that run the command after their own words, by program: value options, options naming no program, operands. */
const WRAPPERS = {
  env: { values: ["-u", "--unset"], opaque: ["-S", "--split-string", "-C", "--chdir"], assignments: true, dash: true },
  exec: { values: ["-a"] },
  command: { values: [], opaque: ["-v", "-V"] },
  time: { values: ["-o", "--output", "-f", "--format"], assignments: true },
  nohup: { values: [] },
  nice: { values: ["-n", "--adjustment"] },
  timeout: { values: ["-s", "--signal", "-k", "--kill-after"], operands: 1 },
};
/** Flags that take the next word as their value, per program. */
const VALUE_FLAGS = {
  bash: new Set(["-o", "-O", "--rcfile", "--init-file"]),
  sh: new Set(["-o"]),
  node: new Set(["--import", "--require", "-r", "--loader", "--experimental-loader", "--env-file", "--conditions", "-C", "--input-type", "--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-skip-pattern", "--test-concurrency", "--test-timeout", "--test-shard", "--disable-warning", "--watch-path", "--run", "--title", "--stack-size"]),
  npm: new Set(["--prefix", "-C", "--workspace", "-w", "--userconfig", "--cache", "--registry", "--loglevel"]),
  npx: new Set(["-p", "--package", "-c", "--call"]),
};

function wrapped(spec, words) {
  let i = 1;
  for (; i < words.length; i++) {
    const w = words[i];
    if (w === "--") {
      i++;
      break;
    }
    if (w === "-" && spec.dash) continue;
    if (!w.startsWith("-") || w === "-") break;
    const long = w.startsWith("--");
    const names = long ? [w.split("=")[0]] : [...w.slice(1)].map(c => `-${c}`);
    for (const [k, name] of names.entries()) {
      if (spec.opaque?.includes(name)) return null;
      if (!spec.values.includes(name)) continue;
      if (long ? !w.includes("=") : k === names.length - 1) i++;
      break;
    }
  }
  const rest = words.slice(i + (spec.operands ?? 0));
  return spec.assignments ? withoutAssignments(rest) : rest;
}

function absoluteProblem(prog) {
  try {
    fs.accessSync(prog, fs.constants.X_OK);
    return null;
  } catch {
    return `${prog} is not an executable`;
  }
}

/**
 * `{ operands, flags }` for the words after a program, with the values VALUE_FLAGS names. For bash, sh and node
 * the flags stop at the first operand (later words are the script's own arguments), and a combined short flag of
 * bash or sh (`-oe`) counts as each of its letters, each taking the next word if it takes a value; npm and npx anywhere.
 */
function operandsOf(prog, rest) {
  const takesValue = Object.hasOwn(VALUE_FLAGS, prog) ? VALUE_FLAGS[prog] : new Set();
  const interpreter = prog === "bash" || prog === "sh" || prog === "node";
  const flags = new Map();
  const operands = [];
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w === "--") {
      operands.push(...rest.slice(i + 1));
      break;
    }
    if (!w.startsWith("-") || w === "-") {
      if (interpreter) {
        operands.push(...rest.slice(i));
        break;
      }
      operands.push(w);
      continue;
    }
    const [name, inline] = w.includes("=") ? [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)] : [w, null];
    if (inline === null && takesValue.has(name)) flags.set(name, rest[++i] ?? "");
    else if (prog !== "node" && interpreter && /^-[A-Za-z]{2,}$/.test(name)) {
      for (const c of name.slice(1)) flags.set(`-${c}`, takesValue.has(`-${c}`) ? (rest[++i] ?? "") : true);
    }
    else flags.set(name, inline ?? true);
  }
  return { operands, flags };
}

/** Why `<dir>/package.json` has no `script`, or null when it has. */
function packageScript(root, dir, script) {
  const pkgFile = path.join(dir, "package.json");
  if (!isFile(root, pkgFile)) return `there is no ${pkgFile}`;
  let scripts = {};
  try {
    scripts = JSON.parse(fs.readFileSync(path.join(root, pkgFile), "utf8"))?.scripts ?? {};
  } catch {
    return `${pkgFile} is not valid JSON`;
  }
  return Object.prototype.hasOwnProperty.call(scripts, script) ? null : `${pkgFile} has no "${script}" script`;
}

/**
 * Why the command's first program does not exist, or null when it does (or cannot be judged: a builtin, inline
 * code, an npm workspace).
 * @param {string} cmd
 * @param {{ root: string, env?: Record<string, string | undefined>, bins?: Set<string> | null }} ctx
 * @returns {string | null}
 */
export function missingProgram(cmd, { root, env = process.env, bins = null }) {
  let words = firstCommand(cmd);
  for (let guard = 0; words.length && guard < 16; guard++) {
    if (KEYWORDS.has(words[0])) {
      words = withoutAssignments(words.slice(1));
      if (!words.length) return null;
      continue;
    }
    const name = words[0].startsWith("/") ? path.posix.basename(words[0]) : words[0];
    if (!Object.hasOwn(WRAPPERS, name)) break;
    const problem = name === words[0] ? null : absoluteProblem(words[0]);
    if (problem) return problem;
    const after = wrapped(WRAPPERS[name], words);
    if (after === null || (!after.length && name === "exec")) return null;
    words = after;
  }
  if (!words.length) return "names no program";
  let [prog, ...rest] = words;
  if (BUILTINS.has(prog)) return null;
  if (prog === "source" || prog === ".") {
    if (!rest[0]) return `${prog} names no file`;
    const rel = rest[0].replace(/^\.\//, "");
    if (!SAFE_PATH.test(rel)) return `${prog}'s file ${rest[0]} is not a relative path inside the repository`;
    return isFile(root, rel) ? null : `${rest[0]} does not exist`;
  }
  if (prog.startsWith("/")) {
    const problem = absoluteProblem(prog);
    if (problem) return problem;
    prog = path.posix.basename(prog);
  }
  const { operands, flags } = operandsOf(prog, rest);
  if (["bash", "sh", "node"].includes(prog)) {
    const inline = prog === "node" ? ["-e", "--eval", "-p", "--print"] : ["-c"];
    if (inline.some(f => flags.has(f))) return null;
    if (prog === "node" && flags.has("--run")) return packageScript(root, ".", String(flags.get("--run")));
    const script = operands[0];
    if (!script && prog === "node" && flags.has("--test")) return null;
    if (!script) return `runs ${prog} with no script`;
    if (prog === "node" && flags.has("--test") && /[*?[{]/.test(script)) {
      const parts = script.replace(/^\.\//, "").split("/");
      const base = parts.slice(0, parts.findIndex(p => /[*?[{]/.test(p))).join("/");
      if (base && (!SAFE_PATH.test(base) || !isDir(root, base))) return `${script} matches nothing: ${base} is not a directory inside the repository`;
      return null;
    }
    const rel = script.replace(/^\.\//, "");
    if (!SAFE_PATH.test(rel)) return `${prog}'s script ${script} is not a relative path inside the repository`;
    if (prog === "node" && flags.has("--test")) return isFile(root, rel) || isDir(root, rel) ? null : `${script} does not exist`;
    return isFile(root, rel) ? null : `${script} does not exist`;
  }
  if (prog === "npm") {
    if (flags.has("--workspace") || flags.has("-w") || flags.has("--workspaces") || flags.has("-ws")) return null;
    const prefix = flags.get("--prefix") ?? flags.get("-C") ?? ".";
    const pkgFile = path.join(String(prefix), "package.json");
    if (!SAFE_PATH.test(path.posix.normalize(pkgFile)) || !isFile(root, pkgFile)) return `npm, but there is no ${pkgFile}`;
    const sub = operands[0];
    if (sub !== "run" && sub !== "run-script") return null;
    if (!operands[1]) return "npm run names no script";
    return packageScript(root, String(prefix), operands[1]);
  }
  if (prog === "npx") {
    if (flags.has("-c") || flags.has("--call")) return null;
    if (!operands[0]) return "npx names no bin";
    const pkg = operands[0].replace(/(.)@[^/@]*$/, "$1");
    const bin = pkg.replace(/^@[^/]+\//, "");
    if (fs.existsSync(path.join(root, "node_modules", ".bin", bin))) return null;
    const known = bins ?? lockBins(root);
    return known.has(bin) || known.has(`package:${pkg}`) ? null : `no installed package provides the ${bin} bin (package-lock.json, node_modules/.bin)`;
  }
  if (prog.includes("/")) {
    const rel = prog.replace(/^\.\//, "");
    if (!SAFE_PATH.test(rel)) return `${prog} is not a relative path inside the repository`;
    if (!isFile(root, rel)) return `${prog} does not exist`;
    return isExecutable(root, rel) ? null : `${prog} is not executable`;
  }
  return onPath(prog, env) ? null : `${prog} is not on PATH`;
}

const FACTORY_LOG_REFUSED = /^(?:\.git|\.github|\.jig|jig|\.claude|\.anvil-runs)(?:\/|$)/i;

/**
 * Why `log` cannot be `factory.log`, or null. integrate refuses a step branch that changes anything under it, so it
 * may not hold, or sit inside, git, CI, jig or agent state, the plans or the memory directory that steps change.
 */
export function factoryLogProblem(log, config) {
  if (FACTORY_LOG_REFUSED.test(log)) return `${log} is inside git, CI, jig or agent state (.git, .github, .jig, jig, .claude, .anvil-runs)`;
  const own = log.toLowerCase();
  for (const key of ["plan.dir", "memory.dir"]) {
    const dir = configValue(config, key);
    if (typeof dir !== "string") continue;
    const other = path.posix.normalize(dir).replace(/\/+$/, "").toLowerCase();
    if (own === other || own.startsWith(`${other}/`) || other.startsWith(`${own}/`) || other === ".") {
      return `${log} overlaps ${key} (${dir}): integrate refuses a step branch that changes anything under factory.log, and steps change what ${key} holds`;
    }
  }
  return null;
}

/** A path with no `.` or `..` segment, no `./` prefix, no doubled slash and no trailing slash (templates append `/…`). */
export function isNormal(value) {
  return value !== "." && path.posix.normalize(value) === value && !value.endsWith("/");
}

/**
 * Why `value` cannot be `sync.overlays` for the checkout at `root`, or null. config-check and sync-jig both call it:
 * a real directory (not a symlink) that resolves inside the repository, outside .claude/ and jig/ in any letter case.
 */
export function overlaysProblem(root, value) {
  const reserved = /^(?:\.claude|jig)(?:\/|$)/i;
  if (!singleLine(value) || !SAFE_PATH.test(value) || !isNormal(value)) return `\`${value}\` is not a normalised relative path inside the repository`;
  if (reserved.test(value)) return `${value} is inside .claude/ or jig/`;
  const abs = path.join(root, value);
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) return `${value} is a symlink; the overlays must be a real directory in the repository`;
  if (!st?.isDirectory()) return `${value} is not a directory`;
  const realRoot = fs.realpathSync(root);
  const real = fs.realpathSync(abs);
  if (!real.startsWith(`${realRoot}${path.sep}`)) return `${value} resolves outside the repository`;
  if (reserved.test(path.relative(realRoot, real).split(path.sep).join("/"))) return `${value} resolves inside .claude/ or jig/`;
  return null;
}

/**
 * Why `value` is not an ERE that `grep -E` reads as intended: GNU grep's own verdict (exit 2, or a "stray \"
 * warning), plus the Perl and JavaScript forms it accepts but means something else by (`(?…)`, `\d`).
 */
export function ereProblems(value, env = process.env) {
  const out = [];
  if (/\(\?/.test(value)) out.push("uses `(?`, which POSIX `grep -E` does not read as a group modifier");
  if (/\\[dD]/.test(value)) out.push("uses `\\d`, which `grep -E` reads as a literal `d`; write `[0-9]`");
  const res = spawnSync("grep", ["-E", "-e", value], { input: "", encoding: "utf8", env: { PATH: env.PATH ?? process.env.PATH, LC_ALL: "C" } });
  if (res.error) {
    try {
      new RegExp(value);
    } catch (err) {
      out.push(`does not compile: ${err.message}`);
    }
  } else if (res.status === 2 || /warning/i.test(res.stderr ?? "")) {
    out.push(`grep -E refuses it: ${String(res.stderr ?? "").trim().split("\n")[0] || `exit ${res.status}`}`);
  }
  return out;
}

/** The names in `[a, b]`, written with `, ` between them and no other space, as the templates split it; else null. */
function parseFlowSequence(text) {
  if (text === "[]") return [];
  return /^\[[^\s,[\]]+(?:, [^\s,[\]]+)*\]$/.test(text ?? "") ? text.slice(1, -1).split(", ") : null;
}

/** Problems with `value` as adapter `a`: an array of messages. */
function checkValue(a, value, ctx) {
  const { root } = ctx;
  const out = [];
  const needLine = () => {
    if (!singleLine(value)) out.push("must be a non-empty single-line string with no leading or trailing space");
    return out.length === 0;
  };
  switch (a.type) {
    case "command":
      if (needLine()) {
        const missing = missingProgram(value, ctx);
        if (missing) out.push(`\`${value}\`: ${missing}`);
      }
      break;
    case "file":
    case "dir":
    case "path":
    case "outputDir":
      if (!needLine()) break;
      if (!SAFE_PATH.test(value)) out.push(`\`${value}\` is not a relative path inside the repository (letters, digits, . _ / - only)`);
      else if (!isNormal(value)) out.push(`\`${value}\` is not a normalised path (no \`.\`, \`./\`, \`//\` or trailing \`/\`; write \`${path.posix.normalize(value).replace(/\/+$/, "")}\`)`);
      else if (a.type === "path" && a.bare && (value.includes("/") || value.startsWith("."))) out.push(`\`${value}\` must be a file name at the root that does not start with \`.\`: the jobs that hand it over keep only its name, and upload no hidden file`);
      else if (a.type === "file" && !isFile(root, value)) out.push(`${value} is not a file`);
      else if (a.type === "dir" && !isDir(root, value.replace(/\/+$/, ""))) out.push(`${value} is not a directory`);
      else if (a.type === "outputDir" && RESERVED_OUTPUT.test(path.posix.normalize(value))) out.push(`${value} is inside .claude/, .jig/ or jig/, or is the root`);
      else if (a.key === "memory.dir" && MEMORY_DIR_REFUSED.test(value)) out.push(`${value} covers git, CI, jig or agent-instruction paths, which the merges never union`);
      else if (a.key === "factory.log" && factoryLogProblem(value, ctx.config)) out.push(factoryLogProblem(value, ctx.config));
      break;
    case "secretNames":
      if (!Array.isArray(value)) out.push("must be a list of repository secret names (`[]` for none)");
      else {
        for (const name of value) {
          if (typeof name !== "string" || !SECRET_NAME.test(name)) out.push(`\`${name}\` is not a secret name (A-Z, 0-9 and _, starting with a letter, at most 100 characters)`);
          else if (RESERVED_SECRET.test(name)) out.push(`\`${name}\` is a name GitHub, jig, Claude or the runner already uses: listing it would shadow that variable, or hand a jig or Claude credential to a step`);
          else if (name.startsWith("AWS_") && lookup(ctx.config, "ci.awsRegion")) out.push(`\`${name}\` would shadow the credentials the OIDC role (ci.awsRegion) exports to the same step`);
        }
        if (new Set(value).size !== value.length) out.push("lists a name twice");
      }
      break;
    case "overlaysDir": {
      const problem = overlaysProblem(root, value);
      if (problem) out.push(problem);
      break;
    }
    case "branch":
      if (needLine() && !BRANCH.test(value)) out.push(`\`${value}\` is not a branch name`);
      break;
    case "flowBranches": {
      if (!needLine()) break;
      const list = parseFlowSequence(value);
      if (!list || !list.length) out.push(`\`${value}\` is not a YAML flow sequence written as \`[main, dev]\` (\`, \` between names, no other space)`);
      else {
        const bad = list.filter(b => !BRANCH.test(b));
        if (bad.length) out.push(`\`${value}\` names ${bad.map(b => `\`${b}\``).join(", ")}, not branch names`);
        const base = lookup(ctx.config, "ci.baseBranch");
        if (typeof base === "string" && !list.includes(base)) out.push(`does not include ci.baseBranch \`${base}\``);
      }
      break;
    }
    case "region":
      if (needLine() && !/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(value)) out.push(`\`${value}\` is not an AWS region`);
      break;
    case "environment":
      if (needLine() && !/^[A-Za-z0-9._-]{1,255}$/.test(value)) out.push(`\`${value}\` is not a GitHub Environment name (letters, digits, \`.\`, \`_\` and \`-\`)`);
      break;
    case "version":
      if (!(typeof value === "number" && Number.isInteger(value) && value > 0) && !(typeof value === "string" && /^\d+(?:\.\d+){0,2}$/.test(value))) {
        out.push("must be a Node version such as `24` or `24.4.1`");
      }
      break;
    case "text":
      needLine();
      break;
    case "integer":
      if (!Number.isInteger(value) || value < 1) out.push("must be a positive integer");
      break;
    case "flag":
      if (typeof value !== "boolean") out.push("must be `true` or `false`");
      break;
    case "regexList":
      if (!Array.isArray(value) || !value.every(p => typeof p === "string" && p)) out.push("must be an array of non-empty regular expressions");
      else for (const p of value) {
        try {
          new RegExp(p);
        } catch (err) {
          out.push(`\`${p}\`: ${err.message}`);
        }
      }
      break;
    case "tsconfigs":
      if (!Array.isArray(value) || !value.length || !value.every(p => typeof p === "string" && SAFE_PATH.test(p) && isNormal(p))) out.push("must be a non-empty array of normalised relative tsconfig paths");
      else for (const p of value) if (!isFile(root, p)) out.push(`${p} is not a file`);
      break;
    case "packages":
      if (value === "") break;
      if (needLine()) {
        const bad = value.split(/ +/).filter(Boolean).filter(p => !PACKAGE.test(p));
        if (bad.length) out.push(`names ${bad.map(p => `\`${p}\``).join(", ")}, not npm package names`);
      }
      break;
    case "ere":
      if (!needLine()) break;
      if (value.includes("'")) out.push("must not contain `'` (it is rendered inside YAML single quotes)");
      out.push(...ereProblems(value, ctx.env));
      break;
    case "shards": {
      const list = singleLine(value) ? parseFlowSequence(value) : null;
      if (!list || !list.length || list.some((n, i) => n !== String(i + 1))) out.push(`\`${value}\` is not a YAML flow sequence of shard numbers counting up from 1, written as \`[1, 2, 3]\``);
      break;
    }
    case "profile":
      if (needLine() && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) out.push(`\`${value}\` is not a profile name`);
      break;
    case "board":
      out.push(...checkBoard(value));
      break;
    case "sandboxGuard":
      out.push(...checkSandboxGuard(value));
      break;
    case "crossReview":
      out.push(...checkCrossReview(value));
      break;
    case "delegationRules":
      out.push(...checkDelegationRules(value));
      break;
    case "delegable":
      out.push(...checkDelegable(value));
      break;
    case "budget":
      out.push(...checkBudget(value));
      break;
    default:
      out.push(`unknown adapter type ${a.type}`);
  }
  return out;
}

function checkBoard(board) {
  if (!isObject(board)) return ["must be an object (owner, number, project, statusField, sizeField, status, size)"];
  const out = [];
  if (!singleLine(board.owner)) out.push("owner must be the board's owning login");
  if (!Number.isInteger(board.number) || board.number < 1) out.push("number must be the board's positive number");
  for (const k of ["project", "statusField", "sizeField"]) if (typeof board[k] !== "string" || !NODE_ID.test(board[k])) out.push(`${k} must be a node id`);
  for (const k of ["status", "size"]) {
    if (!isObject(board[k]) || !Object.keys(board[k]).length) out.push(`${k} must map option names to option ids`);
    else for (const [name, id] of Object.entries(board[k])) if (typeof id !== "string" || !OPTION_ID.test(id)) out.push(`${k}.${name} must be an 8-hex option id`);
  }
  return out;
}

const SANDBOX_FIELDS = ["cli", "delete", "idFlag", "ephemeral", "pool", "poolReset", "deployScript", "deployVerbs", "poolFlag", "idLength"];

export function checkSandboxGuard(g) {
  if (!isObject(g)) return [`must be an object (${SANDBOX_FIELDS.join(", ")})`];
  const out = [];
  const word = v => typeof v === "string" && /^\S+$/.test(v);
  const words = v => Array.isArray(v) && v.length > 0 && v.every(word);
  const flag = v => word(v) && /^-/.test(v);
  const pattern = (k, required) => {
    if (g[k] === undefined && !required) return;
    if (typeof g[k] !== "string" || !g[k]) return out.push(`${k} must be a regular expression, matched against the whole identifier`);
    try {
      new RegExp(g[k]);
      new RegExp(`^(?:${g[k]})$`);
    } catch (err) {
      out.push(`${k} \`${g[k]}\`: ${err.message}`);
    }
  };
  if (!words(g.cli)) out.push("cli must be a non-empty array of the sandbox tool's program names (a bare name, or an npm package name)");
  if (!words(g.delete)) out.push("delete must be a non-empty array of the subcommand words that make a delete, in order");
  if (!flag(g.idFlag)) out.push("idFlag must be the flag that names the sandbox, such as `--identifier`");
  pattern("ephemeral", true);
  pattern("pool", false);
  if (g.pool === undefined) {
    for (const k of ["poolReset", "deployScript", "deployVerbs", "poolFlag", "idLength"]) if (g[k] !== undefined) out.push(`${k} needs pool`);
  } else if (typeof g.poolReset !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*=\S+$/.test(g.poolReset)) out.push("poolReset must be the `NAME=value` prefix that marks an attended pool reset");
  if (g.deployScript !== undefined && !(word(g.deployScript) && !g.deployScript.includes("/") && words(g.deployVerbs))) out.push("deployScript must be the deploy script's file name, with deployVerbs listing its subcommands that deploy or delete");
  if (g.deployScript === undefined && g.deployVerbs !== undefined) out.push("deployVerbs needs deployScript");
  if (g.poolFlag !== undefined && !flag(g.poolFlag)) out.push("poolFlag must be a flag such as `--pool`");
  const len = g.idLength;
  if (len !== undefined && !(isObject(len) && Object.keys(len).every(k => k === "max" || k === "keep") && Number.isInteger(len.max) && Number.isInteger(len.keep) && len.keep > 0 && len.keep < len.max)) out.push("idLength must be `{ max, keep }`, integers with 0 < keep < max: the length the deploy tool cuts a long identifier to, and how much of it survives the cut");
  for (const k of Object.keys(g)) if (!SANDBOX_FIELDS.includes(k)) out.push(`${k} is not a guard.sandbox field`);
  return out;
}

const CROSS_FIELDS = ["baseUrl", "models", "timeoutS", "maxDiffChars", "privacy"];
const CROSS_PRIVACY = ["zdr", "no-training", "provider-default"];
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/;
export const CROSS_BASE_URL = "^(?:https://[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?|http://(?:localhost|127\\.0\\.0\\.1|\\[::1\\])(?::[0-9]{1,5})?)(?:/[A-Za-z0-9._~%!$&'()*+,;=:@/-]*)?$";

export function checkCrossReview(c) {
  if (!isObject(c)) return [`must be an object (${CROSS_FIELDS.join(", ")})`];
  const out = [];
  const between = (k, lo, hi) => {
    if (c[k] !== undefined && !(Number.isInteger(c[k]) && c[k] >= lo && c[k] <= hi)) out.push(`${k} must be a whole number from ${lo} to ${hi}`);
  };
  if (c.baseUrl !== undefined && !(typeof c.baseUrl === "string" && new RegExp(CROSS_BASE_URL).test(c.baseUrl))) {
    out.push("baseUrl must be a lowercase https URL of an OpenAI-compatible API (the part before /chat/completions), with no query, fragment or credentials; plain http only on localhost");
  }
  if (!Array.isArray(c.models) || !c.models.length || c.models.length > 5 || !c.models.every(m => typeof m === "string" && MODEL_ID.test(m)) || new Set(c.models).size !== c.models.length) {
    out.push("models must list one to five different model ids, such as `openai/gpt-6.1-terra`");
  }
  between("timeoutS", 10, 300);
  between("maxDiffChars", 1000, 2000000);
  if (c.privacy !== undefined && !CROSS_PRIVACY.includes(c.privacy)) out.push(`privacy must be one of ${CROSS_PRIVACY.join(", ")}`);
  for (const k of Object.keys(c)) if (!CROSS_FIELDS.includes(k)) out.push(`${k} is not a review.cross field`);
  return out;
}

/** The classes card.mjs gives a card of its own: the four escalation kinds, then the ones that send a card to a person. A rule may not take one. */
export const RESERVED_CLASSES = ["infra", "conflict", "dod-red", "question", "linked", "referred", "capped", "manual", "unclassified"];
/** The factory keys a section sets all of or none of; factory.uiPaths may be absent. */
export const FACTORY_REQUIRED = ["factory.policy", "factory.log", "factory.neverDelegate", "factory.delegable", "factory.budget"];
const DELEGABLE_KINDS = ["infra"];
const RULE_CLASS = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** Problems with `list` as a list of regexes matched case-insensitively, each message led by `name`. */
function regexProblems(name, list) {
  if (!Array.isArray(list) || !list.every(p => typeof p === "string" && p)) return [`${name} must be an array of non-empty regular expressions`];
  const out = [];
  for (const p of list) {
    try {
      new RegExp(p, "i");
    } catch (err) {
      out.push(`${name} \`${p}\`: ${err.message}`);
    }
  }
  return out;
}

export function checkDelegationRules(rules) {
  if (!Array.isArray(rules) || !rules.length) return ["must be a non-empty array of `{ class, paths, keywords }` rules"];
  const out = [];
  rules.forEach((rule, i) => {
    const at = `[${i}]`;
    if (!isObject(rule)) return out.push(`${at} must be an object (class, paths, keywords)`);
    if (typeof rule.class !== "string" || !RULE_CLASS.test(rule.class)) out.push(`${at}.class must be a lowercase kebab-case name, such as \`outreach\``);
    else if (RESERVED_CLASSES.includes(rule.class)) out.push(`${at}.class \`${rule.class}\` is a class jig gives a card itself (${RESERVED_CLASSES.join(", ")})`);
    for (const k of ["paths", "keywords"]) out.push(...regexProblems(`${at}.${k}`, rule[k]));
    if (Array.isArray(rule.paths) && Array.isArray(rule.keywords) && !rule.paths.length && !rule.keywords.length) out.push(`${at} matches nothing: paths and keywords are both empty`);
    for (const k of Object.keys(rule)) if (!["class", "paths", "keywords"].includes(k)) out.push(`${at}.${k} is not a rule field`);
  });
  return out;
}

export function checkDelegable(d) {
  if (!isObject(d)) return ["must be an object (kinds, questionPaths)"];
  const out = [];
  if (!Array.isArray(d.kinds) || !d.kinds.every(k => DELEGABLE_KINDS.includes(k)) || new Set(d.kinds).size !== d.kinds.length) {
    out.push(`kinds must list at most ${DELEGABLE_KINDS.map(k => `\`${k}\``).join(", ")}, each once: the factory carries out an answer only by dispatching the run, so a conflict or dod-red stop is a person's, and a question is delegable only through questionPaths`);
  }
  out.push(...regexProblems("questionPaths", d.questionPaths));
  for (const k of Object.keys(d)) if (!["kinds", "questionPaths"].includes(k)) out.push(`${k} is not a factory.delegable field`);
  return out;
}

export function checkBudget(b) {
  if (!isObject(b)) return ["must be an object (sessionCeilingUsd)"];
  const out = [];
  const c = b.sessionCeilingUsd;
  if (typeof c !== "number" || !Number.isFinite(c) || c <= 0 || c > 50) out.push("sessionCeilingUsd must be a number of dollars above 0 and at most 50");
  for (const k of Object.keys(b)) if (k !== "sessionCeilingUsd") out.push(`${k} is not a factory.budget field`);
  return out;
}

const TOKEN = /\$\{\{[\s\S]*?\}\}|\{\{\s*config\.([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\s*\}\}/g;
const FRONTMATTER = /^---\r?\n([\s\S]*?\r?\n)?---(?:\r?\n|$)/;
export const BLOCK_OPEN = /^[ \t]*# \{\{#if config\.([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\}\}[ \t]*\r?$/;
export const BLOCK_CLOSE = /^[ \t]*# \{\{\/if\}\}[ \t]*\r?$/;
/** A CI template's first line that keeps sync-jig from rendering it while the key is absent, null or `false`. */
export const REQUIRES_LINE = /^# jig:requires ([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)[ \t]*\r?$/;
/** A whole line that sync-jig expands into one `NAME: ${{ secrets.NAME }}` env entry per name the key lists. */
export const SECRETS_LINE = /^([ \t]*)# \{\{#secrets config\.([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\}\}[ \t]*\r?$/;
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,99}$/;
/**
 * Names a project secret may not take: GitHub's own variables, jig's and Claude's credentials, the token `gh` reads,
 * the runner's PATH, HOME and CI, PROFILE, which the live step already sets, and the words YAML reads as a value.
 */
export const RESERVED_SECRET = /^(?:GITHUB_|ACTIONS_|RUNNER_|JIG_|CLAUDE_|ANTHROPIC_|(?:GH_TOKEN|PATH|HOME|CI|PROFILE|TRUE|FALSE|NULL|YES|NO|ON|OFF|Y|N)$)/;

/**
 * Every `{{config.<key>}}` token jig/ci templates and markdown (frontmatter and body) render:
 * `{ key, file, line, before, after }`, with the text of its line before and after it; a markdown body's sites are
 * `prose`, which no YAML quoting rule applies to. A template's `# jig:requires <key>` is a `marker` site, and every
 * token after it carries that key as `requires`.
 */
export function tokenSites(root) {
  const sites = [];
  const note = (text, rel, offset = 0, prose = false, template = false) => {
    let guard = null;
    let requires = null;
    text.split("\n").forEach((lineText, i) => {
      if (prose) {
        for (const m of lineText.matchAll(TOKEN)) if (m[1]) sites.push({ key: m[1], file: rel, line: i + 1 + offset, before: "", after: "", prose: true });
        return;
      }
      const required = template && i === 0 ? REQUIRES_LINE.exec(lineText) : null;
      if (required) {
        requires = required[1];
        sites.push({ key: requires, file: rel, line: 1, before: "", after: "", marker: true, requires });
        return;
      }
      const opening = BLOCK_OPEN.exec(lineText);
      if (opening) {
        guard = opening[1];
        sites.push({ key: guard, file: rel, line: i + 1 + offset, before: "", after: "", marker: true });
        return;
      }
      const secrets = SECRETS_LINE.exec(lineText);
      if (secrets) {
        sites.push({ key: secrets[2], file: rel, line: i + 1 + offset, before: "", after: "", marker: true, secrets: true });
        return;
      }
      if (BLOCK_CLOSE.test(lineText)) guard = null;
      for (const m of lineText.matchAll(TOKEN)) {
        if (!m[1]) continue;
        sites.push({ key: m[1], file: rel, line: i + 1 + offset, before: lineText.slice(0, m.index), after: lineText.slice(m.index + m[0].length), guard, requires });
      }
    });
  };
  const list = (dir, test) => {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) return [];
    return fs.readdirSync(abs, { withFileTypes: true }).filter(e => e.isFile() && test(e.name)).map(e => `${dir}/${e.name}`).sort();
  };
  for (const rel of list("jig/ci", n => /\.ya?ml$/.test(n))) note(fs.readFileSync(path.join(root, rel), "utf8"), rel, 0, false, true);
  const markdown = [...list("jig/commands", n => n.endsWith(".md")), ...list("jig/agents", n => n.endsWith(".md"))];
  const skills = path.join(root, "jig/skills");
  if (fs.existsSync(skills)) {
    for (const e of fs.readdirSync(skills, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory() && isFile(root, `jig/skills/${e.name}/SKILL.md`)) markdown.push(`jig/skills/${e.name}/SKILL.md`);
    }
  }
  for (const rel of markdown) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    const fm = FRONTMATTER.exec(text);
    if (fm) note(fm[1] ?? "", rel, 1);
    note(fm ? text.slice(fm[0].length) : text, rel, fm ? fm[0].split("\n").length - 1 : 0, true);
  }
  return sites;
}

/** `{ key → [file] }` for every `{{config.<key>}}` token jig/ci templates and markdown render. */
export function tokenUses(root) {
  const uses = new Map();
  for (const site of tokenSites(root)) {
    if (!uses.has(site.key)) uses.set(site.key, new Set());
    uses.get(site.key).add(site.file);
  }
  return new Map([...uses].map(([k, v]) => [k, [...v].sort()]));
}

const PLAIN_VALUE = /^\s*(?:-\s+)?[A-Za-z0-9_.-]+:\s*$/;
const YAML_TYPED = /^(?:[-+]?(?:[0-9][0-9_]*)?\.?[0-9]+(?:[eE][-+]?[0-9]+)?|0x[0-9a-fA-F]+|0o[0-7]+|true|false|yes|no|on|off|y|n|null|~)$/i;
const odd = (text, ch) => (text.split(ch).length - 1) % 2 === 1;

/** Why `value` breaks the line it is rendered into at `site`, or null. */
export function siteProblem(site, value, type) {
  if (typeof value !== "string") return null;
  const where = `${site.file}:${site.line}`;
  if (odd(site.before, "'") && value.includes("'")) return `${where} renders it inside single quotes, so it must not contain \`'\``;
  if (odd(site.before.replace(/\\"/g, ""), '"') && /["\\$`]/.test(value)) return `${where} renders it inside double quotes, so it must not contain \`"\`, \`\\\`, \`$\` or a backtick`;
  if (PLAIN_VALUE.test(site.before) && type !== "flowBranches" && type !== "shards") {
    const rendered = `${value}${site.after}`.trimEnd();
    if (/^[-?:,[\]{}#&*!|>'"%@`\s]/.test(value) || /: |\s#|:$/.test(rendered)) return `${where} renders it as a plain YAML value, which it would not survive (a leading indicator, \`: \` or \` #\`)`;
    if (site.after.trim() === "" && YAML_TYPED.test(value)) return `${where} renders it as a plain YAML value, which YAML reads as a number, boolean or null; quote the token in the template`;
  }
  return null;
}

function unknownKeys(config) {
  const out = [];
  const walk = (obj, prefix) => {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (KNOWN.has(key)) continue;
      if (isObject(v) && [...KNOWN].some(known => known.startsWith(`${key}.`))) walk(v, key);
      else out.push(key);
    }
  };
  walk(config, "");
  return out;
}

/**
 * Checks `config` (parsed) against ADAPTERS and the tokens under `root`: `{ errors, warnings }`, each
 * `{ key, rule, message }`.
 * @param {Record<string, any>} config
 * @param {{ root: string, env?: Record<string, string | undefined> }} ctx
 * @returns {{ errors: Array<{ key: string, rule: string, message: string }>, warnings: Array<{ key: string, rule: string, message: string }> }}
 */
export function checkConfig(config, { root, env = process.env }) {
  const errors = [];
  const warnings = [];
  const err = (key, rule, message) => errors.push({ key, rule, message });
  const warn = (key, rule, message) => warnings.push({ key, rule, message });
  const ctx = { root, env, config, bins: lockBins(root) };
  const sites = tokenSites(root);
  const uses = new Map();
  for (const site of sites) uses.set(site.key, [...new Set([...(uses.get(site.key) ?? []), site.file])].sort());
  const reasons = config.reasons === undefined ? {} : config.reasons;
  if (!isObject(reasons)) err("reasons", "shape", "must map adapter keys to the reason each is null");
  const reasonOf = key => (isObject(reasons) && singleLine(reasons[key]) ? reasons[key] : null);
  const usedBy = key => [...new Set(sites.filter(s => s.key === key && !s.marker && s.guard !== key && s.requires !== key).map(s => s.file))].sort();

  for (const a of ADAPTERS) {
    const value = lookup(config, a.key);
    if (value === undefined) {
      if (!a.optional) err(a.key, "missing", `not set — ${a.what}`);
      continue;
    }
    if (value === null) {
      if (!a.nullable) err(a.key, "null", `is null, but the core always calls it: ${a.what}`);
      else if (usedBy(a.key).length) err(a.key, "null", `is null, but ${usedBy(a.key).join(", ")} render(s) it`);
      else if (!reasonOf(a.key)) err(a.key, "reason", `is null with no reasons.${a.key} saying why`);
      continue;
    }
    for (const message of checkValue(a, value, ctx)) err(a.key, "value", message);
    if (reasonOf(a.key)) warn(a.key, "reason", `reasons.${a.key} is set, but the adapter is not null`);
  }

  const factory = lookup(config, "factory");
  if (factory !== undefined && !isObject(factory)) err("factory", "shape", `must be an object (${ADAPTERS.filter(a => a.key.startsWith("factory.")).map(a => a.key.slice(8)).join(", ")})`);
  const set = ADAPTERS.filter(a => a.key.startsWith("factory.") && lookup(config, a.key) != null).map(a => a.key);
  const unset = FACTORY_REQUIRED.filter(key => !set.includes(key));
  if (set.length && unset.length) err("factory", "partial", `sets ${set.join(", ")} but not ${unset.join(", ")}: a factory needs all of ${FACTORY_REQUIRED.join(", ")}, and a project without one sets none of them`);

  const driver = lookup(config, "ci.driver");
  const driverLib = lookup(config, "ci.driverLib");
  if (typeof driver === "string" && typeof driverLib === "string" && driverLib.replace(/\/+$/, "") !== path.posix.join(path.posix.dirname(driver), "lib")) {
    err("ci.driverLib", "pair", `must be \`${path.posix.join(path.posix.dirname(driver), "lib")}\`, the lib/ directory beside ci.driver: the driver sources its libraries from there`);
  }

  const adapters = new Map(ADAPTERS.map(a => [a.key, a]));
  for (const [key, files] of uses) {
    if (!adapters.has(key) && sites.some(s => s.key === key && s.marker && s.requires === key)) err(key, "token", `${files.join(", ")} open(s) with \`# jig:requires ${key}\`, which is not an adapter config-check knows`);
    else if (!adapters.has(key)) err(key, "token", `${files.join(", ")} render(s) {{config.${key}}}, which is not an adapter config-check knows`);
    else if (sites.some(s => s.key === key && s.secrets) && adapters.get(key).type !== "secretNames") err(key, "token", `${files.join(", ")} expand(s) {{#secrets config.${key}}}, which is not a list of secret names`);
    else {
      const value = lookup(config, key);
      const rendersValue = sites.some(s => s.key === key && !s.marker);
      if (value !== undefined && value !== null && rendersValue && !["string", "number", "boolean"].includes(typeof value)) err(key, "token", `${files.join(", ")} render(s) it, but it is not a scalar`);
    }
  }
  const seen = new Set();
  for (const site of sites) {
    const problem = adapters.has(site.key) && !site.marker && !site.prose ? siteProblem(site, lookup(config, site.key), adapters.get(site.key).type) : null;
    if (problem && !seen.has(`${site.key}\0${problem}`)) {
      seen.add(`${site.key}\0${problem}`);
      err(site.key, "token", problem);
    }
  }

  if (isObject(reasons)) {
    for (const key of Object.keys(reasons)) {
      if (!adapters.has(key)) warn(`reasons.${key}`, "unknown", "names no adapter");
      else if (!singleLine(reasons[key])) err(`reasons.${key}`, "reason", "must be a non-empty single-line string");
    }
  }
  for (const key of unknownKeys(config)) warn(key, "unknown", "is not an adapter the core reads");
  return { errors, warnings };
}

/* ---------- CLI ---------- */

export function parseArgs(argv) {
  const opts = { root: process.cwd(), config: null, format: "text" };
  for (let k = 0; k < argv.length; k++) {
    let a = argv[k];
    let inline = null;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq !== -1) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const take = () => {
      if (inline !== null) return inline;
      const v = argv[++k];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--format") {
      opts.format = take();
      if (!["text", "json", "verdict"].includes(opts.format)) throw new Error(`unknown format: ${opts.format}`);
    } else if (a === "--root") opts.root = path.resolve(take());
    else if (a === "--config") opts.config = path.resolve(take());
    else throw new Error(`unknown argument: ${argv[k]}`);
  }
  return opts;
}

const line = f => `${CONFIG_PATH}: ${f.key}: [${f.rule}] ${f.message}`;

/**
 * @param {string[]} argv
 * @param {{ log: (s: string) => void, err: (s: string) => void }} [out]
 * @param {Record<string, string | undefined>} [env]
 */
export function main(argv, out = { log: console.log, err: console.error }, env = process.env) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    out.err(`config-check: ${e.message}`);
    out.err("usage: config-check.mjs [--root <dir>] [--config <file>] [--format=text|json|verdict]");
    return EXIT.ERROR;
  }
  let result;
  const file = opts.config ?? path.join(opts.root, CONFIG_PATH);
  try {
    if (!fs.existsSync(file)) throw new Error(`${file} not found`);
    result = checkConfig(readConfigFile(file), { root: opts.root, env });
  } catch (e) {
    out.err(`config-check: ${e.message}`);
    if (opts.format === "verdict") out.log("CONFIG_ERROR");
    return EXIT.ERROR;
  }
  const verdict = result.errors.length ? "CONFIG_INVALID" : "CONFIG_OK";
  if (opts.format === "json") {
    out.log(JSON.stringify({ verdict, config: file, errors: result.errors, warnings: result.warnings }, null, 2));
  } else {
    for (const f of result.errors) out.err(line(f));
    for (const f of result.warnings) out.err(`warning: ${line(f)}`);
    if (opts.format === "verdict") out.log(verdict);
    else out.log(result.errors.length ? `config-check: ${result.errors.length} error(s) in ${file}` : `config-check: ${file} names every adapter${result.warnings.length ? ` (${result.warnings.length} warning(s))` : ""}`);
  }
  return result.errors.length ? EXIT.INVALID : EXIT.OK;
}

const invokedPath = () => {
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(process.argv[1]);
  }
};
if (process.argv[1] && import.meta.url === pathToFileURL(invokedPath()).href) {
  process.exitCode = main(process.argv.slice(2));
}
