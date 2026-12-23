#!/usr/bin/env node
/**
 * PreToolUse guardrail for headless sessions — zero dependencies, node built-ins only.
 *
 *   node jig/bin/guardrail.mjs < <PreToolUse payload JSON>
 *
 * Active only when JIG_HEADLESS=1 is in the hook process's environment; otherwise it exits 0 silently.
 * Denies, each with a `permissionDecisionReason` naming the rule:
 *   force-push      `git push` with --force, a --force-with-lease prefix, --mirror, a -f cluster or a `+refspec`.
 *   sandbox-delete  jig.config.json `guard.sandbox`: its delete without exactly one identifier matching `ephemeral`;
 *                   that delete or its deploy script naming a `pool` member or a computed identifier, unless the
 *                   command's own prefix sets `poolReset`. A project with no `guard.sandbox` has no such rule.
 *   config-write    any write to jig.config.json, which declares this guard and the session's gates.
 *   workflow-write  any write under .github/workflows/; settings-write any write to .claude/settings*.json.
 *   vendor-write    while jig.lock.json exists: any write to it, to jig, or under jig/ (a pinned copy of jig).
 *   attributes-write any write to a .gitattributes, at any depth; pin-write any write into, or delete holding, JIG_HOOK_ROOT.
 *   git-objects     any write under .git/objects/ or to .git/commondir, or a delete of .git: the pin is rebuilt from them.
 *   step-file       a write to .jig/current-step.json once it exists (a worker may create it, not re-point it).
 *   decide-run      running decide.mjs / jig-decide or agent-record.mjs / jig-agent-record (by node, npx, npm exec or
 *                   directly): a decision is recorded by the relay or the factory, never by a step worker.
 *   decision-log    any write under jig.config.json `factory.log`, or a delete holding it (a project with no
 *                   factory, or a config that cannot be read, has no such rule).
 *   dod-edit        a Write/Edit that changes a plan's `## Definition of Done` chapter(s): the session's plan, or
 *                   with none known any markdown file under jig.config.json `plan.dir` or the default plans dir.
 *   plan-chapter    a Write/Edit that changes the plan's `## Residuals` or `## Autonomous Decisions` chapter
 *                   while a step is known (JIG_STEP, or .jig/current-step.json); fragments go to
 *                   .jig/fragments/<slug>/s<N>/ instead.
 *   unparsed        a command nesting shells or substitutions too deeply, or a write whose brace lists make too many words, to check.
 * Bash commands are matched syntactically: quotes, separators, redirections, heredoc bodies, `$(…)` and
 * backticks (quoted or not), `bash -c` / `eval` strings, brace lists, and literal `cd` / `git -C` / `--work-tree` targets. The write rules catch the shell's
 * own writers (redirection, tee, cp, mv, rm, sed -i, find -delete/-exec, git mv/rm/checkout/reset/restore/checkout-index/update-index/read-tree, …), not a program that
 * writes by itself, a script fed to a shell on stdin, a whole-tree git operation that names no path, or a path built from a variable. Plan chapters are guarded on Write/Edit/MultiEdit only; a `sed -i` on the
 * plan is left to the done-gate's comparison with HEAD.
 *
 * Exit code is always 0. An internal error prints to stderr and lets the call through.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CONFIG_PATH, DEFAULTS, SAFE_PATH, checkSandboxGuard, configValue, loadConfig } from "./config-check.mjs";
import { parsePlan } from "./plan-lint.mjs";

export const CURRENT_STEP_PATH = ".jig/current-step.json";
export const VENDOR_LOCK_PATH = "jig.lock.json";
const MAX_DEPTH = 8;
const MAX_ID = 256;

export const HEADLESS_KEYS = ["JIG_HEADLESS", "JIG_STEP", "JIG_PLAN"];

export function headlessEnv(env = process.env) {
  if (env.EVAL_JIG_HEADLESS !== "1" || HEADLESS_KEYS.some(key => env[key] !== undefined)) return env;
  const out = { ...env };
  for (const key of HEADLESS_KEYS) if (typeof env[`EVAL_${key}`] === "string") out[key] = env[`EVAL_${key}`];
  return out;
}

/**
 * The step a headless worker is on. JIG_STEP / JIG_PLAN when either is set (both from the environment),
 * else .jig/current-step.json; never a mix of the two.
 */
export function resolveStep(root, env = process.env) {
  const parse = raw => (/^[1-9]\d*$/.test(String(raw ?? "")) ? Number(raw) : null);
  if (env.JIG_STEP || env.JIG_PLAN) return { step: parse(env.JIG_STEP), plan: env.JIG_PLAN || null, source: "env" };
  let file = null;
  try {
    file = JSON.parse(fs.readFileSync(path.join(root, CURRENT_STEP_PATH), "utf8"));
  } catch {}
  if (!file || typeof file !== "object") return { step: null, plan: null, source: null };
  return { step: parse(file.step), plan: typeof file.plan === "string" && file.plan ? file.plan : null, source: CURRENT_STEP_PATH };
}

class DepthError extends Error {}
class BraceError extends Error {}

const OPERATORS = ["&&", "||", ";;", ";", "|&", "|", "&", "\n", "(", ")"];

function readHeredocDelimiter(command, i) {
  let j = i;
  let strip = false;
  if (command[j] === "-") {
    strip = true;
    j++;
  }
  while (command[j] === " " || command[j] === "\t") j++;
  let delim = "";
  while (j < command.length && !/[\s;&|<>()]/.test(command[j])) {
    if (command[j] !== "'" && command[j] !== '"' && command[j] !== "\\") delim += command[j];
    j++;
  }
  return { end: j, strip, delim };
}

function skipHeredocBodies(command, from, pending) {
  let i = from;
  while (pending.length) {
    const { strip, delim } = pending.shift();
    for (;;) {
      if (i >= command.length) return command.length;
      const nl = command.indexOf("\n", i);
      const line = command.slice(i, nl === -1 ? command.length : nl);
      i = nl === -1 ? command.length : nl + 1;
      if ((strip ? line.replace(/^\t+/, "") : line) === delim) break;
    }
  }
  return i;
}

/** Index of the `)` closing a `$(` whose body starts at `i` (quotes, nested substitutions and heredocs skipped). */
export function matchParen(command, i) {
  let depth = 1;
  const pending = [];
  while (i < command.length) {
    const c = command[i];
    if (c === "\\") i += 2;
    else if (c === "'") {
      const end = command.indexOf("'", i + 1);
      i = end === -1 ? command.length : end + 1;
    } else if (c === '"') i = matchQuote(command, i + 1) + 1;
    else if (c === "`") i = matchBacktick(command, i + 1) + 1;
    else if (c === "$" && command[i + 1] === "(") {
      i = matchParen(command, i + 2) + 1;
    } else if (c === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      const h = readHeredocDelimiter(command, i + 2);
      if (h.delim) pending.push(h);
      i = h.end;
    } else if (c === "\n" && pending.length) i = skipHeredocBodies(command, i + 1, pending);
    else if (c === "(") {
      depth++;
      i++;
    } else if (c === ")") {
      if (--depth === 0) return i;
      i++;
    } else i++;
  }
  return command.length;
}

function matchQuote(command, i) {
  while (i < command.length && command[i] !== '"') {
    if (command[i] === "\\") i += 2;
    else if (command[i] === "$" && command[i + 1] === "(") i = matchParen(command, i + 2) + 1;
    else if (command[i] === "`") i = matchBacktick(command, i + 1) + 1;
    else i++;
  }
  return i;
}

function matchBacktick(command, i) {
  while (i < command.length && command[i] !== "`") i += command[i] === "\\" ? 2 : 1;
  return i;
}

function matchArithmetic(command, i) {
  let depth = 2;
  while (i < command.length) {
    if (command[i] === "(") depth++;
    else if (command[i] === ")" && --depth === 0) return i;
    i++;
  }
  return command.length;
}

/**
 * Splits a shell command into segments of words; redirection targets are kept apart from the words.
 * Heredoc bodies and `<` inputs are dropped; `$(…)`, backticks, `bash -c` and `eval` bodies are split too
 * and follow their parent segment.
 */
export function segments(command, depth = 0) {
  if (depth > MAX_DEPTH) throw new DepthError("nested too deeply");
  const out = [];
  let words = [];
  let redirects = [];
  let inner = [];
  let word = null;
  let pending = null;
  const heredocs = [];
  const endWord = () => {
    if (word === null) return;
    if (pending === "out") redirects.push(word);
    else if (pending !== "in") words.push(word);
    pending = null;
    word = null;
  };
  const endSegment = () => {
    endWord();
    if (words.length || redirects.length) out.push({ words, redirects });
    for (const body of inner) out.push(...segments(body, depth + 1));
    words = [];
    redirects = [];
    inner = [];
    pending = null;
  };
  const substitution = (start, end, bodyStart) => {
    inner.push(command.slice(bodyStart, end));
    word = (word ?? "") + command.slice(start, Math.min(end + 1, command.length));
    return end + 1;
  };
  for (let i = 0; i < command.length; ) {
    const c = command[i];
    if (c === "\\" && i + 1 < command.length) {
      if (command[i + 1] !== "\n") word = (word ?? "") + command[i + 1];
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end === -1 ? command.length : end;
      word = (word ?? "") + command.slice(i + 1, stop);
      i = stop + 1;
      continue;
    }
    if (c === "$" && command[i + 1] === "'") {
      let j = i + 2;
      let s = "";
      while (j < command.length && command[j] !== "'") {
        if (command[j] === "\\" && j + 1 < command.length) {
          s += command[j + 1];
          j += 2;
        } else s += command[j++];
      }
      word = (word ?? "") + s;
      i = j + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let s = "";
      while (j < command.length && command[j] !== '"') {
        if (command[j] === "\\" && j + 1 < command.length && '"\\$`'.includes(command[j + 1])) {
          s += command[j + 1];
          j += 2;
        } else if (command[j] === "$" && command[j + 1] === "(" && command[j + 2] === "(") {
          const end = matchArithmetic(command, j + 3);
          s += command.slice(j, end + 1);
          j = end + 1;
        } else if (command[j] === "$" && command[j + 1] === "(") {
          const end = matchParen(command, j + 2);
          inner.push(command.slice(j + 2, end));
          s += command.slice(j, end + 1);
          j = end + 1;
        } else if (command[j] === "`") {
          const end = matchBacktick(command, j + 1);
          inner.push(command.slice(j + 1, end));
          s += command.slice(j, end + 1);
          j = end + 1;
        } else s += command[j++];
      }
      word = (word ?? "") + s;
      i = j + 1;
      continue;
    }
    if (c === "$" && command[i + 1] === "(" && command[i + 2] === "(") {
      const end = matchArithmetic(command, i + 3);
      word = (word ?? "") + command.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (c === "$" && command[i + 1] === "(") {
      i = substitution(i, matchParen(command, i + 2), i + 2);
      continue;
    }
    if (c === "`") {
      i = substitution(i, matchBacktick(command, i + 1), i + 1);
      continue;
    }
    if (c === "$" && command[i + 1] === "{") {
      const end = command.indexOf("}", i);
      const stop = end === -1 ? command.length : end + 1;
      word = (word ?? "") + command.slice(i, stop);
      i = stop;
      continue;
    }
    if (c === "#" && word === null) {
      const nl = command.indexOf("\n", i);
      i = nl === -1 ? command.length : nl;
      continue;
    }
    if (c === " " || c === "\t") {
      endWord();
      i++;
      continue;
    }
    if (c === "<") {
      if (word !== null && /^\d+$/.test(word)) word = null;
      else endWord();
      if (command.startsWith("<<<", i)) {
        pending = "in";
        i += 3;
      } else if (command.startsWith("<<", i)) {
        const h = readHeredocDelimiter(command, i + 2);
        if (h.delim) heredocs.push(h);
        i = h.end;
      } else if (command.startsWith("<>", i)) {
        pending = "out";
        i += 2;
      } else {
        pending = "in";
        i += command[i + 1] === "&" ? 2 : 1;
      }
      continue;
    }
    if (c === ">" || (c === "&" && command[i + 1] === ">")) {
      if (word !== null && /^\d+$/.test(word)) word = null;
      else endWord();
      let j = i + (c === "&" ? 2 : 1);
      if (command[j] === ">" || command[j] === "|") j++;
      if (command[j] === "&") {
        j++;
        while (j < command.length && /[0-9-]/.test(command[j])) j++;
        i = j;
        continue;
      }
      pending = "out";
      i = j;
      continue;
    }
    const op = OPERATORS.find(o => command.startsWith(o, i));
    if (op) {
      endSegment();
      i += op.length;
      if (op === "\n" && heredocs.length) i = skipHeredocBodies(command, i, heredocs);
      continue;
    }
    word = (word ?? "") + c;
    i++;
  }
  endSegment();
  return out.flatMap(seg => [seg, ...nested(seg.words, depth)]);
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);

function nested(words, depth) {
  const [cmd, ...rest] = unwrap(words, depth);
  if (!cmd) return [];
  if (SHELLS.has(path.basename(cmd))) {
    const k = rest.findIndex(w => /^-[a-z]*c[a-z]*$/.test(w));
    if (k !== -1 && rest[k + 1] !== undefined) return segments(rest[k + 1], depth + 1);
  }
  if (cmd === "eval" && rest.length) return segments(rest.join(" "), depth + 1);
  return [];
}

const WRAPPER_VALUE_OPTIONS = {
  sudo: new Set(["-u", "-g", "-C", "-h", "-p", "-U", "-r", "-t", "-D"]),
  doas: new Set(["-u", "-C"]),
  nice: new Set(["-n"]),
  ionice: new Set(["-c", "-n", "-p"]),
  stdbuf: new Set(["-i", "-o", "-e"]),
  exec: new Set(["-a"]),
  command: new Set(),
  nohup: new Set(),
  time: new Set(["-f", "-o"]),
  builtin: new Set(),
};
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}"]);

/** Drops leading `VAR=value` assignments, shell keywords and command wrappers (env, timeout, sudo, …). */
export function unwrap(words, depth = 0) {
  let w = [...words];
  for (;;) {
    if (!w.length) return w;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]) || KEYWORDS.has(w[0])) w = w.slice(1);
    else if (Object.hasOwn(WRAPPER_VALUE_OPTIONS, w[0])) {
      const valued = WRAPPER_VALUE_OPTIONS[w[0]];
      w = w.slice(1);
      while (w.length && w[0].startsWith("-")) {
        if (w[0] === "--") {
          w = w.slice(1);
          break;
        }
        w = w.slice(valued.has(w[0]) ? 2 : 1);
      }
    } else if (w[0] === "env") {
      w = w.slice(1);
      while (w.length && (w[0].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) {
        if (w[0] === "-S" || w[0] === "--split-string") {
          const split = segments(w[1] ?? "", depth + 1)[0]?.words ?? [];
          w = [...split, ...w.slice(2)];
          break;
        }
        w = w.slice(w[0] === "-u" || w[0] === "-C" || w[0] === "--unset" || w[0] === "--chdir" ? 2 : 1);
      }
    } else if (w[0] === "timeout") {
      w = w.slice(1);
      while (w.length && w[0].startsWith("-")) w = w.slice(w[0] === "-s" || w[0] === "-k" ? 2 : 1);
      w = w.slice(1);
    } else return w;
  }
}

const GIT_GLOBAL_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

/** `git` words → { sub, args, chdir, workTree } with global options skipped (`chdir`: the `-C` directories, in order), or null. */
export function gitCommand(words, assigned = prefixEnv(words)) {
  const env = assigned.find(a => a.startsWith("GIT_WORK_TREE="));
  const w = unwrap(words);
  if (path.basename(w[0] ?? "") !== "git") return null;
  let k = 1;
  const chdir = [];
  let workTree = env?.slice("GIT_WORK_TREE=".length) ?? null;
  while (k < w.length && w[k].startsWith("-")) {
    if (w[k] === "-C" && k + 1 < w.length) chdir.push(w[k + 1]);
    else if (w[k] === "--work-tree" && k + 1 < w.length) workTree = w[k + 1];
    else if (w[k].startsWith("--work-tree=")) workTree = w[k].slice("--work-tree=".length);
    k += GIT_GLOBAL_WITH_VALUE.has(w[k]) ? 2 : 1;
  }
  return k < w.length ? { sub: w[k], args: w.slice(k + 1), chdir, workTree } : null;
}

const GIT_WRITES = new Set(["mv", "rm", "read-tree", "checkout", "reset", "restore", "checkout-index", "update-index"]);

const LEASE = "--force-with-lease";

export function isForcePush(args) {
  let remoteSeen = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === "--") continue;
    const flag = a.split("=")[0];
    if (flag === "--force" || flag === "--mirror" || (flag.length >= "--force-w".length && LEASE.startsWith(flag))) return true;
    if (a === "-o" || a === "--push-option" || a === "--repo" || a === "--receive-pack" || a === "--exec") {
      k++;
      continue;
    }
    if (/^-[A-Za-z]+$/.test(a) && a.slice(1).includes("f")) return true;
    if (a.startsWith("-")) continue;
    if (!remoteSeen) {
      remoteSeen = true;
      if (a.startsWith("+")) return true;
      continue;
    }
    if (a.startsWith("+")) return true;
  }
  return false;
}

const stripVersion = bin => bin.replace(/(.)@[^/@]*$/, "$1");

const DECISION_BINS = ["decide.mjs", "jig-decide", "agent-record.mjs", "jig-agent-record"];
const LAUNCHERS = new Set(["npx", "bunx", "pnpm", "yarn", "npm"]);
const NODE_INLINE = /^(?:-[a-z]*[cep][a-z]*|--(?:check|eval|print)(?:=.*)?)$/;
const NODE_VALUE = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--input-type", "--env-file", "--env-file-if-exists", "--title", "--watch-path", "--inspect-port", "--redirect-warnings", "--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-skip-pattern"]);
const SCRIPT_FILE = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i;

/** The recording bin `word` names, a glob or brace list that may expand to one included; with `computed`, a name built from a variable counts. */
function decisionBin(word, { computed = false } = {}) {
  if (typeof word !== "string" || word === "") return null;
  for (const one of braceWords(stripVersion(word))) {
    const base = path.basename(one);
    const hit = DECISION_BINS.find(name => base === name || (/[*?[]/.test(base) && segMatches(base, name)));
    if (hit) return hit;
    if (computed && /[$`]/.test(base)) return `a script named by a variable (${base})`;
  }
  return null;
}

/** For a launcher's words (npx, npm exec, pnpm, yarn, bunx): `{ hit }` when its flags or call string run a recording bin, else `{ rest }` from its program on, or null when it runs none. */
function launched(w, depth) {
  const npm = path.basename(w[0]) === "npm";
  let exec = !npm;
  let maybeValue = false;
  const call = body => {
    for (const seg of segments(body ?? "", depth + 1)) {
      const hit = decisionProgram(seg.words, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  for (let k = 1; k < w.length; k++) {
    const a = w[k];
    if (a === "--") return { rest: w.slice(k + 1) };
    if (a === "-c" || a === "--call" || /^-[a-z]*c[a-z]*$/.test(a) || a.startsWith("--call=")) {
      const hit = call(a.startsWith("--call=") ? a.slice("--call=".length) : w[++k]);
      if (hit) return { hit };
      maybeValue = false;
      continue;
    }
    if (a.startsWith("-")) {
      maybeValue = !a.includes("=");
      continue;
    }
    if (!exec) {
      if (a === "exec" || a === "x") exec = true;
      else if (!maybeValue) return null;
      maybeValue = false;
      continue;
    }
    if (maybeValue) {
      maybeValue = false;
      const hit = decisionBin(a);
      if (hit) return { hit };
      continue;
    }
    if (a === "dlx" || a === "exec") continue;
    return { rest: w.slice(k) };
  }
  return null;
}

/** The script a `node` command runs, as a recording bin it names, or null; an option's value is skipped unless it names a script file. */
function nodeScript(w) {
  let maybeValue = false;
  for (let k = 1; k < w.length; k++) {
    const a = w[k];
    if (a === "--") return decisionBin(w[k + 1], { computed: true });
    if (NODE_INLINE.test(a)) return null;
    if (a.startsWith("-")) {
      if (NODE_VALUE.has(a)) k++;
      maybeValue = !NODE_VALUE.has(a) && !a.includes("=");
      continue;
    }
    const hit = decisionBin(a, { computed: true });
    if (hit || !maybeValue || SCRIPT_FILE.test(a)) return hit;
    maybeValue = false;
  }
  return null;
}

/**
 * The recording bin a segment executes (decide.mjs, agent-record.mjs or their package bins), or null; a file it only
 * reads or checks is none, and so is code node reads from `-e`, `-p` or stdin (decision 12's accepted bypass).
 * Throws the parser's errors for a call string nested or braced past its limits.
 */
export function decisionProgram(words, depth = 0) {
  const head = words.filter(x => !ASSIGNMENT.test(x));
  if (head[0] === "command" && /^-[a-zA-Z]*[vV]/.test(head[1] ?? "")) return null;
  let w = unwrap(words);
  if (LAUNCHERS.has(path.basename(w[0] ?? ""))) {
    const run = launched(w, depth);
    if (!run) return null;
    if (run.hit) return run.hit;
    w = run.rest;
  }
  if (/^node(?:js)?$/.test(path.basename(stripVersion(w[0] ?? "")))) return nodeScript(w);
  return decisionBin(w[0]);
}

/** jig.config.json `factory.log` at `root`, normalized; null when it names none or the config cannot be read. Never throws. */
export function decisionLogDir(root) {
  try {
    const log = configValue(loadConfig(root), "factory.log");
    if (typeof log !== "string" || !SAFE_PATH.test(log)) return null;
    const dir = path.posix.normalize(log).replace(/\/+$/, "");
    return dir && dir !== "." ? dir : null;
  } catch {
    return null;
  }
}

/** jig.config.json `guard.sandbox`, compiled; null when the project declares none, or its config is unreadable or invalid. */
export function sandboxRule(root) {
  let g;
  try {
    g = configValue(loadConfig(root), "guard.sandbox");
  } catch {
    return null;
  }
  if (g == null || checkSandboxGuard(g).length) return null;
  return {
    cli: g.cli,
    delete: g.delete,
    idFlag: g.idFlag,
    ephemeral: new RegExp(`^(?:${g.ephemeral})$`),
    pool: g.pool === undefined ? null : new RegExp(`^(?:${g.pool})$`),
    poolReset: g.poolReset ?? null,
    deployScript: g.deployScript ?? null,
    deployVerbs: new Set(g.deployVerbs ?? []),
    poolFlag: g.poolFlag ?? null,
    idLength: g.idLength ?? null,
  };
}

const inOrder = (words, wanted) => {
  let at = 0;
  for (const w of wanted) {
    at = words.indexOf(w, at) + 1;
    if (at === 0) return false;
  }
  return true;
};

/** For the rule's delete command: every identifier its flag names (empty when none), or null when not that command. */
export function sandboxDeleteIdentifiers(words, rule) {
  if (!rule) return null;
  let w = unwrap(words);
  if (w[0] === "npx" || (w[0] === "npm" && w[1] === "exec") || w[0] === "pnpm" || w[0] === "yarn") {
    w = w.slice(w[0] === "npm" ? 2 : 1);
    while (w.length && (w[0].startsWith("-") || w[0] === "dlx" || w[0] === "exec")) w = w.slice(1);
  }
  const bin = stripVersion(w[0] ?? "");
  if (!rule.cli.some(c => bin === c || path.basename(bin) === c)) return null;
  const rest = w.slice(1).filter(x => x !== "--");
  if (!inOrder(rest, rule.delete)) return null;
  const ids = [];
  for (let k = 0; k < rest.length; k++) {
    if (rest[k] === rule.idFlag) ids.push(rest[++k] ?? "");
    else if (rest[k].startsWith(`${rule.idFlag}=`)) ids.push(rest[k].slice(rule.idFlag.length + 1));
  }
  return ids;
}

/** For the rule's deploy script with a deploying verb: the identifier argument (empty when none), or null when not one. */
export function deployIdentifier(words, rule) {
  if (!rule?.deployScript) return null;
  let w = unwrap(words);
  if (SHELLS.has(path.basename(w[0] ?? ""))) {
    w = w.slice(1);
    while (w.length && w[0].startsWith("-")) w = w.slice(w[0] === "-o" || w[0] === "-O" ? 2 : 1);
  }
  if (path.basename(w[0] ?? "") !== rule.deployScript || !rule.deployVerbs.has(w[1])) return null;
  const k = rule.poolFlag && w[2] === rule.poolFlag ? 3 : 2;
  return w[k] ?? "";
}

/** Whether an identifier may name a pool member as written, or once the deploy tool has normalised it; any computed value may. */
export function mayBePoolMember(raw, rule) {
  if (!rule?.pool) return false;
  if (/[$`]/.test(raw) || String(raw).length > MAX_ID) return true;
  const id = String(raw).toLowerCase().replace(/[^a-z0-9]/g, "");
  const { max, keep } = rule.idLength ?? {};
  const cut = max && id.length > max ? `${id.slice(0, keep)}${"0".repeat(max - keep)}` : id;
  return rule.pool.test(String(raw)) || rule.pool.test(cut);
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** The variables a command's leading assignments and `env` wrapper set for it, as `NAME=value` words. */
export function prefixEnv(words) {
  const env = new Map();
  const set = w => env.set(w.slice(0, w.indexOf("=")), w);
  let k = 0;
  while (k < words.length && ASSIGNMENT.test(words[k])) set(words[k++]);
  if (words[k] !== "env") return [...env.values()];
  for (k++; k < words.length; k++) {
    const w = words[k];
    if (ASSIGNMENT.test(w)) set(w);
    else if (w === "-i" || w === "-" || w === "--ignore-environment") env.clear();
    else if (w === "-u" || w === "--unset") env.delete(words[++k]);
    else if (w.startsWith("--unset=")) env.delete(w.slice("--unset=".length));
    else if (/^-u./.test(w)) env.delete(w.slice(2));
    else break;
  }
  return [...env.values()];
}

function optionless(args) {
  const out = [];
  let ended = false;
  for (const a of args) {
    if (!ended && a === "--") ended = true;
    else if (ended || !a.startsWith("-") || a === "-") out.push(a);
  }
  return out;
}

const WRITES_ALL = new Set(["rm", "rmdir", "touch", "mkdir", "truncate", "chmod", "chown", "unlink", "shred", "tee", "mv"]);
const WRITES_LAST = new Set(["cp", "install", "rsync", "ln"]);
const ANCESTOR_DELETE = new Set(["rm", "mv"]);
const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const MAX_BRACE_WORDS = 64;

/** The words bash's brace expansion makes of `p` (comma lists, nested; `${…}` and sequences stay literal); throws past MAX_BRACE_WORDS. */
export function braceWords(p) {
  for (let i = 0; i < p.length; i++) {
    if (p[i] !== "{" || p[i - 1] === "$") continue;
    let depth = 0;
    const commas = [];
    for (let j = i; j < p.length; j++) {
      if (p[j] === "{") depth++;
      else if (p[j] === "}" && --depth === 0) {
        if (!commas.length) break;
        const bounds = [i, ...commas, j];
        const out = [];
        for (let c = 0; c + 1 < bounds.length; c++) {
          out.push(...braceWords(p.slice(0, i) + p.slice(bounds[c] + 1, bounds[c + 1]) + p.slice(j + 1)));
          if (out.length > MAX_BRACE_WORDS) throw new BraceError(`more than ${MAX_BRACE_WORDS} words`);
        }
        return out;
      } else if (p[j] === "," && depth === 1) commas.push(j);
    }
  }
  return [p];
}

const tilde = p => (p === "~" ? os.homedir() : p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);

/** Paths a shell segment writes to (its redirections and its file-writing command's targets). */
export function writeTargets(seg, dir = process.cwd(), root = dir) {
  const targets = seg.redirects.flatMap(braceWords).map(p => ({ path: p, ancestor: false }));
  const raw = unwrap(seg.words);
  const cmd = path.basename(raw[0] ?? "");
  const inPlace = raw.slice(1).some(a => /^-[A-Za-z]*i/.test(a) || a.startsWith("--in-place"));
  const writer =
    WRITES_ALL.has(cmd) || WRITES_LAST.has(cmd) || cmd === "dd" || (["sed", "perl"].includes(cmd) && inPlace) ||
    (cmd === "find" && raw.some(a => a === "-delete" || FIND_EXEC.has(a))) || GIT_WRITES.has(gitCommand(raw, [])?.sub);
  const w = writer ? raw.flatMap(braceWords) : raw;
  const args = w.slice(1);
  const add = (list, ancestor = false, holder = false) => targets.push(...list.map(p => ({ path: p, ancestor, holder })));
  const listing = d => {
    try {
      return fs.readdirSync(path.resolve(dir, d));
    } catch {
      return null;
    }
  };
  const names = s => {
    const base = path.basename(s);
    if (/\/$/.test(s) && cmd !== "rsync" && base !== "." && base !== "") return [base, ...(listing(s) ?? [])];
    if (/\/\.?$/.test(s)) return listing(s) ?? [base];
    if (/[*?[]/.test(base)) return listing(path.dirname(s))?.filter(n => segMatches(base, n) && (!n.startsWith(".") || base.startsWith("."))) ?? [base];
    return [base];
  };
  const into = (dest, sources) => add(sources.flatMap(names).map(n => path.join(dest, n)), true);
  if (cmd === "mv") {
    const t = args.findIndex(a => a === "-t" || a === "--target-directory" || /^-[A-Za-z]+t$/.test(a));
    const inline = args.find(a => a.startsWith("--target-directory="));
    const positional = optionless(args);
    const dest = t !== -1 && args[t + 1] ? args[t + 1] : inline ? inline.slice("--target-directory=".length) : positional.at(-1);
    const sources = t !== -1 || inline ? positional.filter(p => p !== dest) : positional.slice(0, -1);
    add(sources, true);
    if (dest !== undefined) add([dest]);
    if (dest !== undefined) into(dest, sources);
  } else if (WRITES_ALL.has(cmd)) {
    add(optionless(args), ANCESTOR_DELETE.has(cmd));
  } else if (WRITES_LAST.has(cmd)) {
    const t = cmd === "rsync" ? -1 : args.findIndex(a => a === "-t" || a === "--target-directory" || /^-[A-Za-z]+t$/.test(a));
    const inline = args.find(a => a.startsWith("--target-directory="));
    const dest = t !== -1 && args[t + 1] ? args[t + 1] : inline ? inline.slice("--target-directory=".length) : optionless(args).at(-1);
    const positional = optionless(args);
    const sources = t !== -1 || inline ? positional.filter(p => p !== dest) : positional.slice(0, -1);
    if (dest !== undefined) add([dest], false, cmd === "rsync" && args.some(a => /^--del(?:ete(?:-.*)?)?$/.test(a)));
    if (dest !== undefined) into(dest, sources);
    if (cmd === "rsync" && args.includes("--remove-source-files")) add(sources, false, true);
  } else if ((cmd === "sed" || cmd === "perl") && args.some(a => /^-[A-Za-z]*i/.test(a) || a.startsWith("--in-place"))) {
    add(optionless(args));
  } else if (cmd === "dd") add(args.filter(a => a.startsWith("of=")).map(a => a.slice(3)));
  else if (cmd === "find") {
    let first = 0;
    while (/^-(?:[HLP]|D|O\d*)$/.test(args[first] ?? "")) first += args[first] === "-D" ? 2 : 1;
    if (args[first] === "--") first++;
    const start = args.findIndex((a, k) => k >= first && (a.startsWith("-") || a === "(" || a === "!"));
    const roots = args.slice(first, start === -1 ? args.length : start);
    const exec = args.flatMap((a, k) => (FIND_EXEC.has(a) ? [args.slice(k + 1)] : []));
    const writes = ([bin = "", ...rest]) => {
      const name = path.basename(bin);
      return WRITES_ALL.has(name) || WRITES_LAST.has(name) || (/^(?:sed|perl)$/.test(name) && rest.some(a => /^-[A-Za-z]*i/.test(a)));
    };
    if (args.includes("-delete") || exec.some(writes)) add(roots.length ? roots : ["."], false, true);
  } else {
    const git = gitCommand(w, prefixEnv(seg.words));
    const prefixes = a => a.flatMap((x, k) => (x.startsWith("--prefix=") ? [x.slice(9)] : x === "--prefix" && k + 1 < a.length ? [a[k + 1]] : []));
    const spec = p => {
      const top = /^:(?:\/|\([^)]*top[^)]*\))/.test(p);
      const rest = p.replace(/^:\([^)]*\)/, "").replace(/^:\/?/, "") || ".";
      return top ? path.join(root, rest) : path.posix.normalize(rest).replace(/(.)\/+$/, "$1");
    };
    const at = git?.chdir.reduce((d, c) => path.resolve(d, tilde(c)), dir);
    const bases = git ? [at, ...(git.workTree === null ? [] : [path.resolve(at, tilde(git.workTree)), root])] : [];
    const addGit = (list, ancestor = false) => add(list.flatMap(p => bases.map(b => (b === dir ? p : path.resolve(b, p)))), ancestor);
    if (git?.sub === "mv") addGit(optionless(git.args).map(spec), true);
    else if (git?.sub === "rm") addGit(optionless(git.args).map(spec), !git.args.includes("--cached"));
    else if (git?.sub === "read-tree") addGit(prefixes(git.args).map(x => x || "."), true);
    else if (git && ["checkout", "reset", "restore", "checkout-index", "update-index"].includes(git.sub)) {
      const a = git.args;
      const dashed = a.indexOf("--");
      const positional = optionless(dashed !== -1 ? a.slice(0, dashed) : a);
      const paths = (dashed !== -1 ? a.slice(dashed + 1) : positional).map(spec);
      const cacheinfo = a.flatMap((x, k) => (x === "--cacheinfo" ? [a[k + 1] ?? ""] : x.startsWith("--cacheinfo=") ? [x.slice(12)] : []));
      const fromFile = a.some(x => x.startsWith("--pathspec-from-file"));
      const source = a.flatMap((x, k) => (x === "-s" || x === "--source" ? [a[k + 1]] : x.startsWith("--source=") ? [x.slice(9)] : /^-s./.test(x) ? [x.slice(2)] : []))[0];
      const ref = git.sub === "restore" ? source : ["checkout", "reset"].includes(git.sub) && (dashed !== -1 || fromFile ? positional[0] : positional.length > 1 ? positional[0] : undefined);
      const fromRef = typeof ref === "string" && !/^(?:HEAD|@)$/.test(ref);
      addGit(paths, fromRef);
      addGit(cacheinfo.map(v => v.split(",")[2]).filter(Boolean));
      const prefix = prefixes(a).at(-1);
      const all = git.sub === "checkout-index" && a.some(x => x === "--all" || /^-[A-Za-z]*a[A-Za-z]*$/.test(x));
      if ((fromRef && fromFile) || a.includes("--index-info") || (all && prefix === undefined)) addGit(["."], true);
      if (git.sub === "checkout-index" && prefix !== undefined) addGit([prefix || "."], true);
    }
  }
  return targets.map(t => ({ path: tilde(t.path), ancestor: t.ancestor, holder: t.holder ?? false }));
}

/** The directory a `cd` / `pushd` segment moves to, or undefined when the segment is not one. */
function cdTarget(seg, cwd, previous = cwd) {
  const w = unwrap(seg.words);
  if (w[0] !== "cd" && w[0] !== "pushd") return undefined;
  const arg = optionless(w.slice(1))[0];
  if (arg === "-") return previous;
  if (arg === undefined || arg === "~") return os.homedir();
  if (/[$`]/.test(arg)) return cwd;
  return path.resolve(cwd, arg.startsWith("~/") ? path.join(os.homedir(), arg.slice(2)) : arg);
}

/** `abs` with symlinks in its longest existing prefix resolved. */
function realish(abs) {
  let head = abs;
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(head), ...tail.reverse());
    } catch {
      const parent = path.dirname(head);
      if (parent === head) return abs;
      tail.push(path.basename(head));
      head = parent;
    }
  }
}

export function relTo(root, cwd, p) {
  const rel = path.relative(realish(path.resolve(root)), realish(path.resolve(cwd, p)));
  return rel.split(path.sep).join("/");
}

function segMatches(pattern, name) {
  if (!/[*?[]/.test(pattern)) return pattern.toLowerCase() === name.toLowerCase();
  const re = pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  try {
    return new RegExp(`^${re}$`, "i").test(name);
  } catch {
    return false;
  }
}

/** "under" when `parts` name factory.log or a path under it, "holds" when they name a directory holding it, else null. */
function logRelation(parts, root) {
  const log = root ? decisionLogDir(root) : null;
  if (!log) return null;
  const held = log.split("/");
  if (!parts.slice(0, held.length).every((p, k) => segMatches(p, held[k]))) return null;
  return parts.length >= held.length ? "under" : "holds";
}

/** Whether a repository-relative path is factory.log or holds it, so deleting what it holds can delete records. */
export function holdsDecisionLog(rel, root) {
  return logRelation(rel === "" || rel === "." ? [] : rel.split("/"), root) !== null;
}

/**
 * The protected-path rule a repository-relative path (globs allowed) falls under, or null.
 * @param {string} rel
 * @param {{ ancestor?: boolean, root?: string | null }} [opts]
 */
export function protectedRule(rel, { ancestor = false, root = null } = {}) {
  const parts = rel === "" || rel === "." ? [] : rel.split("/");
  if (parts.length >= 2 && segMatches(parts[0], ".github") && segMatches(parts[1], "workflows")) return "workflow-write";
  if (parts.length === 2 && segMatches(parts[0], ".claude") && (/^settings[^/]*\.json$/i.test(parts[1]) || ["settings.json", "settings.local.json"].some(n => segMatches(parts[1], n)))) return "settings-write";
  if (parts.length === 1 && segMatches(parts[0], CONFIG_PATH)) return "config-write";
  if (parts.length >= 1 && parts[0] !== ".." && !path.isAbsolute(rel) && parts.at(-1).startsWith(".") && segMatches(parts.at(-1), ".gitattributes")) return "attributes-write";
  if (parts.length >= 1 && segMatches(parts[0], ".git") && (parts.length === 1 ? ancestor : segMatches(parts[1], "objects") || (parts.length === 2 && segMatches(parts[1], "commondir")))) return "git-objects";
  if (rel.toLowerCase() === CURRENT_STEP_PATH && root && fs.existsSync(path.join(root, CURRENT_STEP_PATH))) return "step-file";
  if (parts.length >= 1 && (segMatches(parts[0], "jig") || (parts.length === 1 && segMatches(parts[0], VENDOR_LOCK_PATH))) && root && fs.existsSync(path.join(root, VENDOR_LOCK_PATH))) return "vendor-write";
  if (ancestor) {
    if (parts.length === 0) return "workflow-write";
    if (parts.length === 1 && segMatches(parts[0], ".github")) return "workflow-write";
    if (parts.length === 2 && segMatches(parts[0], ".github") && segMatches(parts[1], "workflows")) return "workflow-write";
    if (parts.length === 1 && segMatches(parts[0], ".claude")) return "settings-write";
  }
  const log = logRelation(parts, root);
  if (log === "under" || (log === "holds" && ancestor)) return "decision-log";
  return null;
}

const REASONS = {
  "force-push": "force-pushing rewrites history the loop and reviewers rely on; push normally, or print the BLOCKED sentinel",
  "sandbox-delete": "a sandbox delete needs exactly one identifier naming an ephemeral sandbox (jig.config.json `guard.sandbox.ephemeral`); a bare delete removes the developer's own sandbox, and a pool member (`guard.sandbox.pool`) is long-lived: deploying over or deleting one is a pool reset, an attended runbook a headless step never runs; print the BLOCKED sentinel",
  "config-write": "jig.config.json declares the gates and guards this session runs under; a worker may not edit it (change it in an attended session)",
  "workflow-write": "files under .github/workflows/ are never written by a numbered step (the loop's token cannot push them); change jig/ci/ in an attended session and run npm run sync:jig there",
  "settings-write": ".claude/settings*.json carries the hooks that gate this session; a worker may not edit them",
  "attributes-write": "a .gitattributes can turn a merge conflict into a silent union or change how files check out; a worker may not edit one (change it in an attended session)",
  "pin-write": "JIG_HOOK_ROOT holds the pinned jig/bin this session's hooks run; a worker may not change it",
  "git-objects": "the pinned jig/bin and the plan's baseline are read from .git/objects (and .git/commondir points at them); a worker may not write there",
  "vendor-write": "jig is a pinned copy of the repository in jig.lock.json; change it there and run npm run jig:update in an attended session (a worker prints the BLOCKED sentinel)",
  "step-file": ".jig/current-step.json tells the gates which step and plan this session is on; once written it is not the worker's to change",
  "decide-run": "a decision is recorded by the decision relay (a person's /decide) or the factory, never by a step worker; write the question to .jig/fragments/<slug>/s<N>/escalations.md and print the BLOCKED sentinel",
  "decision-log": "jig.config.json `factory.log` holds the factory's decision records, written only by its record job and the relay; a worker may not write there",
  "dod-edit": "a worker may not edit its own contract: the plan's `## Definition of Done` chapter is read-only here",
  "plan-chapter": "in single-step mode residuals, decisions and escalations go to .jig/fragments/<slug>/s<N>/{residuals,decisions,escalations}.md, never to the plan's shared chapters",
  unparsed: "the command nests shells or substitutions too deeply, or expands braces into too many words, for the guardrail to check; split it into plain commands",
};

export function deny(rule, detail) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `jig guardrail [${rule}]: ${detail ? `${detail} — ` : ""}${REASONS[rule]}`,
    },
  };
}

/** The first deny rule a Bash command hits, as `{ rule, detail }`, or null. */
export function pinRule(pin, dir, p, ancestor = false) {
  if (!pin) return null;
  if (/\$\{?JIG_HOOK_ROOT\b/.test(p)) return "pin-write";
  const target = realish(path.resolve(dir, p));
  const held = realish(path.resolve(pin));
  const within = (outer, inner) => {
    const rel = path.relative(outer, inner);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  return within(held, target) || (ancestor && within(target, held)) ? "pin-write" : null;
}

/** Whether a segment runs jig's own update (`npm run jig:update`, or `vendor.mjs` / `jig-vendor` with `update`, by any launcher). */
/** True in jig's own repository, whose root `bin/vendor.mjs` rewrites the pinned copy as `jig/bin/vendor.mjs` does. */
function hostsItself(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).name === "jig" && fs.existsSync(path.join(root, "bin/vendor.mjs"));
  } catch {
    return false;
  }
}

export function runsVendorUpdate(words, dir = process.cwd(), root = dir) {
  const w = unwrap(words);
  const selfHosted = hostsItself(root);
  const manager = w.findIndex(x => /^(?:npm|pnpm|yarn|bun)$/.test(path.basename(x)));
  if (manager !== -1 && w.slice(manager + 1).includes("jig:update")) return true;
  const script = x =>
    /(?:^|\/)jig-vendor$/.test(x) ||
    (x.endsWith("vendor.mjs") &&
      (/(?:^|\/)jig\/bin\/vendor\.mjs$/.test(path.posix.normalize(x)) ||
        relTo(root, dir, tilde(x)) === "jig/bin/vendor.mjs" ||
        (selfHosted && (relTo(root, dir, tilde(x)) === "bin/vendor.mjs" || (/[$`]/.test(x) && /(?:^|\/)bin\/vendor\.mjs$/.test(x))))));
  const bin = w.findIndex(script);
  const rest = w.slice(bin + 1).filter((a, k, all) => !a.startsWith("-") && !/^--(?:root|repo)$/.test(all[k - 1] ?? ""));
  return bin !== -1 && rest[0] === "update";
}

export function checkBash(command, { root, cwd, pin = null }) {
  let segs;
  try {
    segs = segments(typeof command === "string" ? command : "");
  } catch (err) {
    if (err instanceof DepthError) return { rule: "unparsed", detail: `more than ${MAX_DEPTH} levels` };
    throw err;
  }
  let dir = cwd;
  let previous = cwd;
  const sandbox = sandboxRule(root);
  const locked = fs.existsSync(path.join(root, VENDOR_LOCK_PATH));
  for (const seg of segs) {
    const next = cdTarget(seg, dir, previous);
    if (next !== undefined) {
      previous = dir;
      dir = next;
      continue;
    }
    if (locked && runsVendorUpdate(seg.words, dir, root)) return { rule: "vendor-write", detail: "runs jig's update" };
    let recorder;
    try {
      recorder = decisionProgram(seg.words);
    } catch (err) {
      if (err instanceof DepthError) return { rule: "unparsed", detail: `more than ${MAX_DEPTH} levels` };
      if (err instanceof BraceError) return { rule: "unparsed", detail: `a brace list of ${err.message}` };
      if (err instanceof RangeError) return { rule: "unparsed", detail: "brace lists nested too deeply" };
      throw err;
    }
    if (recorder) return { rule: "decide-run", detail: `runs ${recorder}` };
    const git = gitCommand(seg.words);
    if (git?.sub === "push" && isForcePush(git.args)) return { rule: "force-push", detail: "`git push` with a force flag, --mirror or a +refspec" };
    const ids = sandboxDeleteIdentifiers(seg.words, sandbox);
    if (ids !== null && (ids.length !== 1 || ids[0].length > MAX_ID || !sandbox.ephemeral.test(ids[0]))) {
      return { rule: "sandbox-delete", detail: ids.length ? `identifier ${ids.map(id => `"${id}"`).join(", ")}` : `no ${sandbox.idFlag}` };
    }
    const target = ids?.[0] ?? deployIdentifier(seg.words, sandbox);
    if (target != null && mayBePoolMember(target, sandbox) && !prefixEnv(seg.words).includes(sandbox.poolReset)) {
      return { rule: "sandbox-delete", detail: `${/[$`]/.test(target) ? "computed identifier" : "pool member"} "${target}"` };
    }
    let targets;
    try {
      targets = writeTargets(seg, dir, root);
    } catch (err) {
      if (err instanceof BraceError) return { rule: "unparsed", detail: `a brace list of ${err.message}` };
      if (err instanceof RangeError) return { rule: "unparsed", detail: "brace lists nested too deeply" };
      throw err;
    }
    for (const t of targets) {
      const rel = relTo(root, dir, t.path);
      const rule = pinRule(pin, dir, t.path, t.ancestor) ?? protectedRule(rel, { ancestor: t.ancestor, root }) ?? (t.holder && holdsDecisionLog(rel, root) ? "decision-log" : null);
      if (rule) return { rule, detail: `writes ${rel || "."}` };
    }
  }
  return null;
}

/** The text of every chapter whose heading matches, joined; null when there is none. */
export function chapterText(text, match) {
  const { lines, chapters } = parsePlan(text);
  const parts = [];
  chapters.forEach((c, k) => {
    if (!match(c.title)) return;
    const end = k + 1 < chapters.length ? chapters[k + 1].line - 1 : lines.length;
    parts.push(lines.slice(c.line - 1, end).join("\n").trimEnd());
  });
  return parts.length ? parts.join("\n\n") : null;
}

export const isDod = t => t === "## Definition of Done";
export const isResiduals = t => t === "## Residuals";
export const isDecisions = t => t.startsWith("## Autonomous Decisions");

export function dodChapter(text) {
  return chapterText(text, isDod);
}

/** The file content a Write / Edit / MultiEdit would leave, or null when the edit cannot apply. */
export function applyEdit(tool, input, before) {
  if (tool === "Write") return typeof input.content === "string" ? input.content : null;
  const edits = tool === "MultiEdit" ? input.edits : [input];
  if (!Array.isArray(edits)) return null;
  let text = before;
  for (const e of edits) {
    if (typeof e?.old_string !== "string" || typeof e?.new_string !== "string") return null;
    if (e.old_string === "") {
      if (text !== "") return null;
      text = e.new_string;
      continue;
    }
    if (!text.includes(e.old_string)) return null;
    text = e.replace_all ? text.split(e.old_string).join(e.new_string) : text.replace(e.old_string, () => e.new_string);
  }
  return text;
}

/** Where plans live when the session names none: jig.config.json `plan.dir` and the default, which a config edit cannot drop. */
export function planDirs(root) {
  const dirs = new Set([DEFAULTS["plan.dir"]]);
  try {
    const dir = configValue(loadConfig(root), "plan.dir");
    const norm = typeof dir === "string" ? path.posix.normalize(dir).replace(/\/+$/, "") : "";
    if (norm && norm !== "." && !norm.startsWith("../")) dirs.add(norm);
  } catch {
    // An unreadable config leaves the default directory guarded.
  }
  return [...dirs];
}

/** The first deny rule a file edit hits, or null. */
export function checkFileEdit(tool, input, { root, cwd, step, plan, pin = null }) {
  const file = input?.file_path ?? input?.notebook_path;
  if (typeof file !== "string" || !file) return null;
  const rel = relTo(root, cwd, file);
  const rule = pinRule(pin, cwd, file) ?? protectedRule(rel, { root });
  if (rule) return { rule, detail: `writes ${rel}` };

  const planRel = plan ? relTo(root, root, plan) : null;
  const isPlan = planRel ? rel === planRel : rel.endsWith(".md") && planDirs(root).some(dir => rel.startsWith(`${dir}/`));
  if (!isPlan || tool === "NotebookEdit") return null;
  let before;
  try {
    before = fs.readFileSync(path.join(root, rel), "utf8");
  } catch {
    return null;
  }
  const after = applyEdit(tool, input, before);
  if (after === null) return null;
  if (dodChapter(before) !== dodChapter(after)) return { rule: "dod-edit", detail: `edits ${rel}` };
  if (step !== null) {
    for (const [name, match] of [["## Residuals", isResiduals], ["## Autonomous Decisions", isDecisions]]) {
      if (chapterText(before, match) !== chapterText(after, match)) return { rule: "plan-chapter", detail: `edits ${name} in ${rel} during Step ${step}` };
    }
  }
  return null;
}

/** The hook's decision for one payload: a deny object, or null to let the call through. */
export function evaluate(payload, env = process.env) {
  if (env.JIG_HEADLESS !== "1") return null;
  const root = path.resolve(env.CLAUDE_PROJECT_DIR || payload?.cwd || process.cwd());
  const cwd = path.resolve(root, typeof payload?.cwd === "string" ? payload.cwd : root);
  const tool = payload?.tool_name;
  const input = payload?.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
  let hit = null;
  const pin = env.JIG_HOOK_ROOT || null;
  if (tool === "Bash") hit = checkBash(input.command, { root, cwd, pin });
  else if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(tool)) hit = checkFileEdit(tool, input, { root, cwd, pin, ...resolveStep(root, env) });
  return hit ? deny(hit.rule, hit.detail) : null;
}

export function main(stdin, out = { log: console.log, err: console.error }, env = process.env) {
  if (env.JIG_HEADLESS !== "1") return 0;
  try {
    const decision = evaluate(JSON.parse(stdin), env);
    if (decision) out.log(JSON.stringify(decision));
  } catch (err) {
    out.err(`guardrail: ${err.message}`);
  }
  return 0;
}

const invokedPath = () => {
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(process.argv[1]);
  }
};
if (process.argv[1] && import.meta.url === pathToFileURL(invokedPath()).href) {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", c => (input += c));
  process.stdin.on("end", () => {
    process.exitCode = main(input, undefined, headlessEnv());
  });
}
