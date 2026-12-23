#!/usr/bin/env node
/**
 * Runs one confined, capped role session for the factory and returns its structured answer and a cost row — zero
 * dependencies, node built-ins only.
 *
 *   node jig/bin/session-run.mjs --charter <file> --schema <file> --prompt-file <file> --add-dir <dir>
 *     --ceiling-usd <n> [--cwd <dir>] [--protect <ENV_NAME>]... [--row-out <file>] [--ref <text>] [--plan <rel>]
 *     [--step <n>] [--card <id>] [--timeout-sec <n>] [--dry-run] [--format=json|text]
 *
 * The charter is a rendered role file (`.jig/roles/<role>.md`): its frontmatter names the role, its model, its effort,
 * its turn cap and its tools, which may only be Read, Grep and Glob. The session runs `claude -p --restricted` in
 * `--cwd` with `--add-dir` as its one other directory, so its file tools reach those two and nothing else; hooks,
 * MCP servers and session persistence are off, permissions are `dontAsk` with only the read tools allowed, the turn
 * cap is the charter's, and the dollar ceiling is `--ceiling-usd`, without which no session starts. `StructuredOutput`
 * joins the charter's tools in `--agents`, or `--json-schema` returns nothing. Both directories are passed as real
 * paths, and one that holds the home directory, lies in a hidden directory of it, or holds or lies in /proc, /sys,
 * /dev, /run or `$CLAUDE_CONFIG_DIR` is refused. A prompt the CLI could read as a flag or a command (a leading `-` or
 * `/`, or one word) is refused. The binary is `$JIG_CLAUDE_BIN` or `claude`, a bare name looked up in PATH's absolute
 * entries only; stdin is closed, and a session still running after `--timeout-sec` (default 600) is killed with its
 * process group, SIGTERM and then SIGKILL 10 s later, as it is at once when the runner is signalled or exits.
 *
 * The verdict is read from stdout whatever the exit code: `OK` when the CLI's result succeeded and its
 * `structured_output` validates against the schema, `FAILED` otherwise, and `REFUSED` when stdout holds a protected
 * value (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` and each `--protect`, which must be set) of more than 8
 * characters as is, reversed, base64, base64url, hex or URL-encoded, or any 16 characters of it. Only an `OK` result
 * carries an `output`, and a reason never quotes a value. The cost row (kind `session`) goes to `--row-out` only,
 * never to the metrics log.
 *
 * `--dry-run` prints `{ bin, cwd, argv }` and starts nothing. Otherwise `--format=json` prints
 * `{ verdict, reason, output, row, argv }`, and text prints the output and a last line
 * `SESSION: <OK|FAILED|REFUSED> — <reason>`.
 *
 * Exit codes: 0 OK or a dry run, 1 FAILED or REFUSED, 2 usage, read or charter error, or a row that could not be
 * written (the verdict is still printed).
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkBudget } from "./config-check.mjs";
import { EFFORTS, MODEL_ID, NAME, parseFrontmatter } from "./validate-shim.mjs";

const FORMATS = ["json", "text"];
export const READ_TOOLS = ["Read", "Grep", "Glob"];
export const ANSWER_TOOL = "StructuredOutput";
export const ALWAYS_PROTECTED = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];
const MODEL_ALIASES = ["opus", "sonnet", "haiku", "fable"];
const DEFAULT_TIMEOUT_SEC = 600;
const MAX_TIMEOUT_SEC = 86_400;
const KILL_GRACE_MS = 10_000;
const STREAM_GRACE_MS = 2_000;
const MAX_STDOUT = 4 * 1024 * 1024;
const MAX_ARG = 100 * 1024;
const MAX_DENIAL = 2_000;
const MIN_SECRET = 9;
const SLICE = 16;
const MIN_RUN = 8;
const RUNNER_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const SYSTEM_DIRS = ["/proc", "/sys", "/dev", "/run"];
const VALUE_FLAGS = ["--charter", "--schema", "--prompt-file", "--add-dir", "--cwd", "--ceiling-usd", "--protect", "--row-out", "--ref", "--plan", "--step", "--card", "--timeout-sec"];

/** `{ name, description, model, effort, maxTurns, tools, prompt }` of a rendered charter; throws on anything the runner would not confine. */
export function readCharter(text, where = "charter") {
  const { found, data, body } = parseFrontmatter(text, where);
  if (!found) throw new Error(`${where}: no frontmatter`);
  const { name, description, model, effort, maxTurns } = data;
  if (typeof name !== "string" || !NAME.test(name)) throw new Error(`${where}: name must be a kebab-case role name`);
  if (typeof description !== "string" || description.trim() === "") throw new Error(`${where}: description is missing`);
  if (typeof model !== "string" || !(MODEL_ID.test(model) || MODEL_ALIASES.includes(model))) throw new Error(`${where}: model must be a model id or alias, rendered`);
  if (!EFFORTS.includes(effort)) throw new Error(`${where}: effort must be one of ${EFFORTS.join(", ")}`);
  if (!Number.isInteger(maxTurns) || maxTurns <= 0) throw new Error(`${where}: maxTurns must be a positive integer`);
  if (typeof data.tools !== "string") throw new Error(`${where}: tools must list ${READ_TOOLS.join(", ")}`);
  const tools = [...new Set(data.tools.split(",").map(t => t.trim()).filter(Boolean))];
  const other = tools.filter(t => !READ_TOOLS.includes(t));
  if (other.length) throw new Error(`${where}: a role session may use only ${READ_TOOLS.join(", ")}; the charter grants ${other.join(", ")}`);
  if (!tools.length) throw new Error(`${where}: tools must list ${READ_TOOLS.join(", ")}`);
  const prompt = body.trim();
  if (!prompt) throw new Error(`${where}: the charter has no body`);
  return { name, description: description.trim(), model, effort, maxTurns, tools, prompt };
}

/** The `claude` argv of one confined session; `ceiling` is a plain decimal of dollars, `addDir` an absolute directory. */
export function buildArgv({ charter, schema, prompt, addDir, ceiling }) {
  const agents = { [charter.name]: { description: charter.description, prompt: charter.prompt, tools: [...charter.tools, ANSWER_TOOL], model: charter.model } };
  return [
    "-p", prompt,
    "--restricted",
    "--settings", JSON.stringify({ disableAllHooks: true }),
    "--add-dir", addDir,
    "--agents", JSON.stringify(agents),
    "--agent", charter.name,
    "--model", charter.model,
    "--effort", charter.effort,
    "--permission-mode", "dontAsk",
    "--allowedTools", charter.tools.join(","),
    "--strict-mcp-config",
    "--json-schema", JSON.stringify(schema),
    "--max-turns", String(charter.maxTurns),
    "--max-budget-usd", String(ceiling),
    "--output-format", "json",
    "--no-session-persistence",
  ];
}

/** The argv a cost row keeps: everything but the prompt and the `--agents` JSON, each dropped with its flag. */
export function rowFlags(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "-p" || argv[i] === "--agents") i++;
    else out.push(argv[i]);
  }
  return out;
}

const SCHEMA_KEYS = new Set(["$schema", "title", "description", "type", "properties", "required", "additionalProperties", "enum", "const", "minLength", "maxLength", "pattern", "items", "minItems", "maxItems", "minimum", "maximum"]);
const TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"];

/** Throws unless `schema` stays within the subset `validate` enforces in full, an object at its root. */
export function checkSchema(schema, at = "schema") {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) throw new Error(`${at} must be an object`);
  for (const k of Object.keys(schema)) if (!SCHEMA_KEYS.has(k)) throw new Error(`${at}: keyword ${k} is not supported`);
  if (schema.type !== undefined && !(typeof schema.type === "string" || (Array.isArray(schema.type) && schema.type.length))) throw new Error(`${at}: type must be a name or a list of names`);
  const types = [schema.type ?? []].flat();
  for (const t of types) if (!TYPES.includes(t)) throw new Error(`${at}: unknown type ${t}`);
  if (at === "schema" && (types.length !== 1 || types[0] !== "object")) throw new Error("schema: the root must be of type object");
  for (const k of ["minLength", "maxLength", "minItems", "maxItems"]) if (schema[k] !== undefined && !(Number.isInteger(schema[k]) && schema[k] >= 0)) throw new Error(`${at}: ${k} must be a whole number`);
  for (const k of ["minimum", "maximum"]) if (schema[k] !== undefined && !(typeof schema[k] === "number" && Number.isFinite(schema[k]))) throw new Error(`${at}: ${k} must be a number`);
  if (schema.properties !== undefined) {
    if (schema.properties === null || typeof schema.properties !== "object" || Array.isArray(schema.properties)) throw new Error(`${at}: properties must be an object`);
    for (const [k, v] of Object.entries(schema.properties)) checkSchema(v, `${at}.${k}`);
  }
  if (schema.items !== undefined) checkSchema(schema.items, `${at}[]`);
  if (schema.required !== undefined && !(Array.isArray(schema.required) && schema.required.every(r => typeof r === "string"))) throw new Error(`${at}: required must list names`);
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") throw new Error(`${at}: additionalProperties must be true or false`);
  if (schema.enum !== undefined && !(Array.isArray(schema.enum) && schema.enum.length)) throw new Error(`${at}: enum must be a non-empty list`);
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== "string") throw new Error(`${at}: pattern must be a string`);
    new RegExp(schema.pattern, "u");
  }
}

const typeOf = v => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const fits = (v, t) => typeOf(v) === t || (t === "number" && typeOf(v) === "integer");

/** The first place `value` breaks `schema` (a path, never the value), or null. */
export function validate(schema, value, at = "$") {
  const types = [schema.type ?? []].flat();
  if (types.length && !types.some(t => fits(value, t))) return `${at} is not ${types.join(" or ")}`;
  if (schema.enum && !schema.enum.some(e => JSON.stringify(e) === JSON.stringify(value))) return `${at} is not one of the allowed values`;
  if ("const" in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) return `${at} is not the required value`;
  if (typeof value === "string") {
    const n = [...value].length;
    if (schema.minLength !== undefined && n < schema.minLength) return `${at} is shorter than ${schema.minLength}`;
    if (schema.maxLength !== undefined && n > schema.maxLength) return `${at} is longer than ${schema.maxLength}`;
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) return `${at} does not match its pattern`;
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) return `${at} is below ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${at} is above ${schema.maximum}`;
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${at} has fewer than ${schema.minItems} items`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${at} has more than ${schema.maxItems} items`;
    if (schema.items) for (let i = 0; i < value.length; i++) {
      const bad = validate(schema.items, value[i], `${at}[${i}]`);
      if (bad) return bad;
    }
  }
  if (typeOf(value) === "object") {
    for (const r of schema.required ?? []) if (!Object.hasOwn(value, r)) return `${at}.${r} is missing`;
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (Object.hasOwn(props, k)) {
        const bad = validate(props[k], v, `${at}.${k}`);
        if (bad) return bad;
      } else if (schema.additionalProperties === false) return `${at} holds a field the schema does not name`;
    }
  }
  return null;
}

const reversed = s => [...s].reverse().join("");
const toUrl = b64 => b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** The base64 runs of `bytes` that appear whatever its byte offset in a longer encoded text. */
function base64Runs(bytes) {
  const whole = bytes.toString("base64");
  const runs = [whole, whole.replace(/=+$/, "")];
  for (const shift of [0, 1, 2]) {
    const all = Buffer.concat([Buffer.alloc(shift), bytes]);
    const run = all.toString("base64").slice(shift ? 4 : 0, Math.floor(all.length / 3) * 4);
    if (run.length >= MIN_RUN) runs.push(run);
  }
  return runs;
}

/**
 * `{ exact, folded, hex }`: the forms of a protected value searched as is (and with whitespace dropped), searched in
 * lower case (URL-encoded), and searched as hex digits with every other character dropped. Each 16-character slice
 * of the value counts in each form but URL-encoding.
 */
export function protectedForms(value) {
  const exact = new Set([value, reversed(value)]);
  const folded = new Set([encodeURIComponent(value).toLowerCase()]);
  const hex = new Set();
  const add = (text, slice) => {
    const bytes = Buffer.from(text, "utf8");
    for (const run of base64Runs(bytes)) {
      exact.add(run);
      exact.add(toUrl(run));
    }
    hex.add(bytes.toString("hex"));
    if (slice) {
      exact.add(text);
      exact.add(reversed(text));
      hex.add(Buffer.from(reversed(text), "utf8").toString("hex"));
    }
  };
  add(value, false);
  const chars = [...value];
  for (let i = 0; i + SLICE <= chars.length; i++) add(chars.slice(i, i + SLICE).join(""), true);
  return { exact: [...exact], folded: [...folded], hex: [...hex] };
}

/** The name of the first protected variable whose value `text` holds in any form, or null. */
export function leakedName(text, secrets) {
  const squeezed = text.replace(/\s+/g, "");
  const lower = text.toLowerCase();
  const digits = lower.replace(/0x/g, "").replace(/[^0-9a-f]/g, "");
  for (const [name, value] of secrets) {
    if (typeof value !== "string" || [...value].length < MIN_SECRET) continue;
    const { exact, folded, hex } = protectedForms(value);
    if (exact.some(f => text.includes(f) || squeezed.includes(f)) || folded.some(f => lower.includes(f)) || hex.some(f => digits.includes(f))) return name;
  }
  return null;
}

/** Every string inside a parsed JSON value, keys included, so an escaped form is searched decoded too; iterative, so no depth overflows it. */
function strings(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) for (const x of v) stack.push(x);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
      out.push(k);
      stack.push(x);
    }
  }
  return out;
}

const parseResult = stdout => {
  const lines = stdout.trim().split("\n");
  for (const candidate of [stdout.trim(), lines[lines.length - 1]]) {
    try {
      const v = JSON.parse(candidate);
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {}
  }
  return null;
};

const word = s => (typeof s === "string" ? s.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60) : "");

/** `{ verdict, reason, output }` of a finished session, from its stdout, exit code and whether it timed out. */
export function judge({ stdout, code, signal, timedOut, overflow, schema, secrets }) {
  const result = overflow ? null : parseResult(stdout);
  const leaked = leakedName([stdout, ...(result ? strings(result) : [])].join("\n"), secrets);
  if (leaked) return { verdict: "REFUSED", reason: `the output holds a form of ${leaked}`, output: null, result };
  const failed = reason => ({ verdict: "FAILED", reason, output: null, result });
  if (timedOut) return failed("timeout");
  if (overflow) return failed(`stdout over ${MAX_STDOUT} bytes`);
  if (!stdout.trim()) return failed(signal ? `no output (killed by ${signal})` : `no output (exit ${code})`);
  if (!result) return failed("stdout is not JSON");
  if (result.type !== "result") return failed("stdout is not the CLI's result");
  const subtype = word(result.subtype);
  if (result.subtype === "error_max_turns") return failed("turn cap reached");
  if (/budget/.test(subtype)) return failed(`budget ceiling reached (${subtype})`);
  if (result.subtype !== "success") return failed(`cli stopped: ${subtype || "no subtype"}`);
  if (result.is_error !== undefined && result.is_error !== false) return failed(`cli error (exit ${code})`);
  if (result.structured_output === undefined || result.structured_output === null) return failed("no structured output");
  const bad = validate(schema, result.structured_output);
  if (bad) return failed(`the structured output does not match the schema: ${bad}`);
  return { verdict: "OK", reason: "structured output valid", output: result.structured_output, result };
}

/** A denial as a row keeps it: its tool's name, and its input when that is short JSON. */
function denial(d, refused) {
  if (refused) return { tool_name: word(d?.tool_name) };
  let text;
  try {
    text = JSON.stringify(d?.tool_input);
  } catch {
    text = undefined;
  }
  return { tool_name: word(d?.tool_name), tool_input: text === undefined ? null : text.length <= MAX_DENIAL ? JSON.parse(text) : `<${text.length} characters, omitted>` };
}

/** The cost row of a session; a refused session keeps only the tool names of its denials and no model usage. */
export function costRow({ charter, opts, verdict, reason, result, started, ended, argv, cwd }) {
  const denials = Array.isArray(result?.permission_denials) ? result.permission_denials : [];
  const refused = verdict === "REFUSED";
  return {
    schema: 1,
    kind: "session",
    role: charter.name,
    ref: opts.ref ?? null,
    plan: opts.plan ?? null,
    step: opts.step ?? null,
    card: opts.card ?? null,
    outcome: verdict,
    reason,
    started_at: started.toISOString(),
    ended_at: ended.toISOString(),
    wall_s: Math.round((ended - started) / 100) / 10,
    total_cost_usd: typeof result?.total_cost_usd === "number" ? result.total_cost_usd : null,
    num_turns: typeof result?.num_turns === "number" ? result.num_turns : null,
    modelUsage: !refused && result?.modelUsage && typeof result.modelUsage === "object" ? result.modelUsage : null,
    permission_denials: denials.map(d => denial(d, refused)),
    flags: rowFlags(argv),
    cwd,
  };
}

/**
 * Spawns the session detached and collects its stdout; resolves `{ stdout, code, signal, timedOut, overflow, spawnError }`.
 * While it runs, a signal to the runner, or the runner's exit, kills the session's process group first.
 */
function runChild(bin, argv, { cwd, env, timeoutSec }) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(bin, argv, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolve({ stdout: "", code: null, signal: null, timedOut: false, overflow: false, spawnError: e.code ?? e.message });
      return;
    }
    const chunks = [];
    let size = 0;
    let overflow = false;
    let timedOut = false;
    let exit = null;
    let done = false;
    const killGroup = sig => {
      try {
        process.kill(-child.pid, sig);
      } catch {}
    };
    const onRunnerExit = () => killGroup("SIGKILL");
    const onSignal = sig => {
      killGroup("SIGKILL");
      process.exit(128 + (os.constants.signals[sig] ?? 0));
    };
    const handlers = RUNNER_SIGNALS.map(sig => [sig, () => onSignal(sig)]);
    for (const [sig, h] of handlers) process.on(sig, h);
    process.on("exit", onRunnerExit);
    const timers = [];
    const finish = extra => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      killGroup("SIGKILL");
      for (const [sig, h] of handlers) process.off(sig, h);
      process.off("exit", onRunnerExit);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ stdout: Buffer.concat(chunks).toString("utf8"), code: exit?.code ?? null, signal: exit?.signal ?? null, timedOut, overflow, ...extra });
    };
    child.stdout.on("data", d => {
      if (overflow) return;
      size += d.length;
      if (size <= MAX_STDOUT) chunks.push(d);
      else {
        overflow = true;
        killGroup("SIGKILL");
      }
    });
    child.stderr.on("data", () => {});
    child.on("error", e => finish({ spawnError: e.code ?? e.message }));
    child.on("exit", (code, signal) => {
      exit = { code, signal };
      timers.push(setTimeout(() => finish({}), STREAM_GRACE_MS));
    });
    child.on("close", (code, signal) => {
      exit ??= { code, signal };
      finish({});
    });
    timers.push(
      setTimeout(() => {
        timedOut = true;
        killGroup("SIGTERM");
        timers.push(setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS));
      }, timeoutSec * 1000),
    );
  });
}

/** The absolute path of the CLI: a name with a slash as given, a bare name looked up in PATH's absolute entries only. */
export function resolveBin(bin, env) {
  if (bin.includes("/")) return path.resolve(bin);
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, bin);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  return null;
}

function parseArgs(argv) {
  const opts = { format: "text", protect: [], dryRun: false, timeoutSec: DEFAULT_TIMEOUT_SEC };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--format=")) {
      opts.format = a.slice("--format=".length);
      if (!FORMATS.includes(opts.format)) throw new Error(`unknown format: ${opts.format} (expected ${FORMATS.join("|")})`);
      continue;
    }
    if (a === "--dry-run") {
      opts.dryRun = true;
      continue;
    }
    if (!VALUE_FLAGS.includes(a)) throw new Error(`unknown argument ${a}`);
    if (i + 1 >= argv.length || argv[i + 1] === "" || argv[i + 1].startsWith("--")) throw new Error(`${a} needs a value`);
    const value = argv[++i];
    if (a === "--protect") {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error(`--protect takes an environment variable's name, not ${JSON.stringify(value)}`);
      opts.protect.push(value);
      continue;
    }
    if (seen.has(a)) throw new Error(`${a} is given twice`);
    seen.add(a);
    if (a === "--ceiling-usd") {
      const n = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
      if (Number.isNaN(n) || checkBudget({ sessionCeilingUsd: n }).length) throw new Error("--ceiling-usd must be a number of dollars above 0 and at most 50");
      opts.ceiling = n;
      opts.ceilingText = value;
    } else if (a === "--timeout-sec") {
      const n = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
      if (!(n > 0 && n <= MAX_TIMEOUT_SEC)) throw new Error(`--timeout-sec must be a number of seconds above 0 and at most ${MAX_TIMEOUT_SEC}`);
      opts.timeoutSec = n;
    } else if (a === "--step") {
      if (!/^[1-9]\d*$/.test(value)) throw new Error("--step must be a positive integer");
      opts.step = Number(value);
    } else opts[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = value;
  }
  for (const [flag, key] of [["--charter", "charter"], ["--schema", "schema"], ["--prompt-file", "promptFile"], ["--add-dir", "addDir"], ["--ceiling-usd", "ceiling"]]) {
    if (opts[key] === undefined) throw new Error(`${flag} is required${flag === "--ceiling-usd" ? ": no session starts without a dollar ceiling" : ""}`);
  }
  return opts;
}

const realOr = p => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const within = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/**
 * The real path of a directory a session may read. Refused: one that holds the home directory (the filesystem root
 * included), lies in a hidden directory of it, or holds or lies in a system directory or the CLI's config directory,
 * where the session's environment or credentials can be read.
 */
export function readableDir(dir, flag, env) {
  let real;
  try {
    real = fs.realpathSync(path.resolve(dir));
  } catch {
    throw new Error(`${flag} ${dir} does not exist`);
  }
  if (!fs.statSync(real).isDirectory()) throw new Error(`${flag} ${dir} is not a directory`);
  const home = realOr(os.homedir());
  const refuse = why => {
    throw new Error(`${flag} ${dir} ${why}, which a session may not read`);
  };
  if (path.dirname(real) === real || within(home, real)) refuse("holds the filesystem root or the home directory");
  if (within(real, home) && path.relative(home, real).split(path.sep)[0].startsWith(".")) refuse("lies in a hidden directory of the home directory");
  const guarded = [...SYSTEM_DIRS, ...(env.CLAUDE_CONFIG_DIR ? [env.CLAUDE_CONFIG_DIR] : [])].map(realOr);
  for (const g of guarded) if (within(real, g) || within(g, real)) refuse(`holds or lies in ${g}`);
  return real;
}

function prepare(opts, env) {
  const charter = readCharter(fs.readFileSync(path.resolve(opts.charter), "utf8"), opts.charter);
  let schema;
  try {
    schema = JSON.parse(fs.readFileSync(path.resolve(opts.schema), "utf8"));
  } catch (e) {
    throw new Error(`${opts.schema}: ${e.message}`);
  }
  checkSchema(schema);
  const prompt = fs.readFileSync(path.resolve(opts.promptFile), "utf8");
  if (!prompt.trim()) throw new Error(`${opts.promptFile} is empty`);
  if (prompt.startsWith("-")) throw new Error(`${opts.promptFile} starts with "-", which the CLI would read as a flag`);
  if (prompt.startsWith("/")) throw new Error(`${opts.promptFile} starts with "/", which the CLI would read as a command`);
  if (!/\s/.test(prompt.trim())) throw new Error(`${opts.promptFile} is one word, which the CLI could read as a command`);
  const addDir = readableDir(opts.addDir, "--add-dir", env);
  const cwd = readableDir(opts.cwd ?? process.cwd(), "--cwd", env);
  const argv = buildArgv({ charter, schema, prompt, addDir, ceiling: opts.ceilingText });
  for (let i = 1; i < argv.length; i++) {
    if (Buffer.byteLength(argv[i]) > MAX_ARG) throw new Error(`the value of ${argv[i - 1]} is over ${MAX_ARG} bytes, more than one argument may carry`);
  }
  return { charter, schema, argv, cwd };
}

export async function main(argv, { out = console.log, err = console.error, env = process.env } = {}) {
  let opts;
  let prepared;
  try {
    opts = parseArgs(argv);
    prepared = prepare(opts, env);
    for (const name of opts.protect) {
      if (!opts.dryRun && [...(env[name] ?? "")].length < MIN_SECRET) throw new Error(`--protect ${name} names a variable that is unset or holds 8 characters or fewer, so it protects nothing`);
    }
  } catch (e) {
    err(`session-run: ${e.message}`);
    return 2;
  }
  const { charter, schema, argv: args, cwd } = prepared;
  const named = env.JIG_CLAUDE_BIN || "claude";
  const bin = resolveBin(named, env);
  if (opts.dryRun) {
    out(JSON.stringify({ bin: bin ?? named, cwd, argv: args }, null, opts.format === "json" ? 2 : 0));
    return 0;
  }
  const secrets = [...new Set([...ALWAYS_PROTECTED, ...opts.protect])].map(name => [name, env[name]]);
  if (!ALWAYS_PROTECTED.some(name => [...(env[name] ?? "")].length >= MIN_SECRET)) err(`session-run: neither ${ALWAYS_PROTECTED.join(" nor ")} is set, so the scrub protects no session token`);
  const started = new Date();
  const run = bin ? await runChild(bin, args, { cwd, env, timeoutSec: opts.timeoutSec }) : { spawnError: "not found on PATH" };
  const ended = new Date();
  let judged;
  try {
    judged = run.spawnError
      ? { verdict: "FAILED", reason: `could not start ${named}: ${String(run.spawnError).replace(/[^\w -]/g, "")}`, output: null, result: null }
      : judge({ ...run, schema, secrets });
  } catch (e) {
    judged = { verdict: "FAILED", reason: `the output could not be judged (${word(e?.name)})`, output: null, result: null };
  }
  const row = costRow({ charter, opts, verdict: judged.verdict, reason: judged.reason, result: judged.result, started, ended, argv: args, cwd });
  let rowError = null;
  if (opts.rowOut) {
    try {
      fs.mkdirSync(path.dirname(path.resolve(opts.rowOut)), { recursive: true });
      fs.writeFileSync(path.resolve(opts.rowOut), JSON.stringify(row) + "\n");
    } catch (e) {
      rowError = e.message;
    }
  }
  if (opts.format === "json") out(JSON.stringify({ verdict: judged.verdict, reason: judged.reason, output: judged.output, row, argv: args }, null, 2));
  else {
    if (judged.output !== null) out(JSON.stringify(judged.output, null, 2));
    out(`SESSION: ${judged.verdict} — ${judged.reason}`);
  }
  if (rowError !== null) {
    err(`session-run: could not write the row to ${opts.rowOut}: ${rowError}`);
    return 2;
  }
  return judged.verdict === "OK" ? 0 : 1;
}

const invokedPath = () => {
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(process.argv[1]);
  }
};
if (process.argv[1] && import.meta.url === pathToFileURL(invokedPath()).href) {
  main(process.argv.slice(2))
    .catch(e => {
      console.error(`session-run: ${e?.message ?? e}`);
      return 2;
    })
    .then(code => {
      process.exitCode = code;
      process.stdout.write("", () => process.exit(code));
    });
}
