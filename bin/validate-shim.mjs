#!/usr/bin/env node
/**
 * Structural validation of a Claude Code plugin directory — zero dependencies, node built-ins only.
 *
 *   node jig/bin/validate-shim.mjs <plugin dir> [--project <dir>] [--format=text|json|verdict]
 *   node jig/bin/validate-shim.mjs <plugin dir> --render <out dir>
 *
 * The fallback for `claude plugin validate`, and the check for what that command does not read. Errors:
 *   manifest   .claude-plugin/plugin.json is a JSON object with a kebab-case `name`, a semver `version` when
 *              present, and component paths that start with `./` and exist (`agents` .md files, `skills` directories).
 *   frontmatter a component's frontmatter is outside the YAML subset read here: `key: value` scalars (plain, quoted,
 *              flow `[…]` / `{…}`), block lists, one level of block map (a `hooks:` block is kept unread, with a
 *              warning), `|` / `>`. plugin.json's `commands` and `agents` replace commands/ and agents/; `skills` adds.
 *   agent      `name` (kebab-case, unique) and `description` present; `effort`, `maxTurns`, `memory`,
 *              `permissionMode` in range; `skills` a list of skills this plugin ships.
 *   skill      each skill directory holds SKILL.md, its `name` is the directory's, its `description` 1–1024 characters.
 *   model      an alias, a `claude-…` id, or `{{models.<tier>}}` naming a tier in the plugin's versions.json.
 *   token      a `{{config.<key>}}` names an adapter config-check knows, with a value --render can fill.
 *   hooks      <plugin>/hooks/hooks.json is `{ hooks: { <Event>: [ { matcher?, hooks: [ { type, command|prompt|url,
 *              timeout? } ] } ] } }`; a matcher compiles as a regex; a `${CLAUDE_PLUGIN_ROOT}/<path>` a command
 *              names exists; a matcher's `<plugin>:` prefix, bare or in a group, is this plugin's name.
 *   eval       every case under the eval directory (plugin.json `experimental.evals`, else evals/) has a
 *              prompt.md whose frontmatter keys `claude plugin eval` accepts and whose body is not the blank
 *              template, and ≥1 graders/*.md with a valid `type`, only that type's keys, a regex that compiles,
 *              and at least one grader that is not `tool_used` / `tool_order`.
 *   duplicate-hooks  (--project) the project's .claude/settings*.json or ${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json
 *              enable this plugin while the project carries the hooks sync-jig vendors, so every hook fires twice.
 *   config-<rule>  (--project) config-check's findings on <project>/jig.config.json, its warnings as warnings.
 * Unknown manifest or frontmatter keys, unknown hook events and case.yaml cases (not read here) are warnings.
 *
 * --render validates, then writes a copy of the plugin to <out dir> with every `{{models.<tier>}}` token in a
 * component's frontmatter rendered, and every `{{config.<key>}}` token in it from the --project's config (else
 * config-check's DEFAULTS), for tools that load the plugin directory itself
 * (`claude plugin eval`); the plugin's own __tests__/ and <eval dir>/results/ are left out. It refuses an <out dir>
 * inside the plugin or around it, or one it did not write; re-rendering keeps the copy's <eval dir>/results/.
 *
 * Verdict: PLUGIN_OK (no errors; warnings go to stderr), PLUGIN_INVALID, PLUGIN_ERROR.
 * Exit codes: 0 valid / rendered, 1 invalid, 2 usage or read error.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ADAPTERS, CONFIG_PATH, checkConfig, configValue, loadConfig } from "./config-check.mjs";
import { ownsHook } from "./sync-jig.mjs";

export const EXIT = { OK: 0, INVALID: 1, ERROR: 2 };
export const MANIFEST = ".claude-plugin/plugin.json";
export const RENDER_MARK = ".jig-rendered";
export const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const MODEL_ALIASES = ["inherit", "default", "opus", "sonnet", "haiku", "fable", "opusplan"];
export const MODEL_ID = /^claude-[a-z0-9][a-z0-9.-]*(?:\[1m\])?$/;
export const MODEL_TOKEN = /^\{\{\s*models\.([A-Za-z0-9_-]+)\s*\}\}$/;
const CONFIG_TOKEN = /\{\{\s*config\.([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\s*\}\}/g;
const ADAPTER_KEYS = new Set(ADAPTERS.map(a => a.key));
export const JIG_TOKEN = /^\{\{\s*(?:models|config)\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\s*\}\}$/;
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const MEMORY_SCOPES = ["user", "project", "local"];
export const PERMISSION_MODES = ["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk", "auto"];
export const HOOK_EVENTS = [
  "SessionStart", "SessionEnd", "Setup", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
  "PermissionRequest", "Notification", "Stop", "StopFailure", "SubagentStart", "SubagentStop", "PreCompact",
  "PostCompact", "TeammateIdle", "TaskCompleted", "ConfigChange", "InstructionsLoaded", "WorktreeCreate",
  "WorktreeRemove", "Elicitation", "ElicitationResult",
];
export const HOOK_TYPES = { command: "command", prompt: "prompt", agent: "prompt", http: "url" };
export const MANIFEST_KEYS = [
  "name", "version", "description", "author", "homepage", "repository", "license", "keywords", "commands", "agents",
  "skills", "hooks", "mcpServers", "outputStyles", "lspServers", "experimental", "dependencies", "userConfig", "channels",
];
export const COMPONENT_PATHS = ["commands", "agents", "skills", "hooks", "mcpServers", "outputStyles", "lspServers"];
export const NESTED_KEYS = ["hooks"];
const PATH_ONLY = ["agents", "skills", "outputStyles"];
export const COMMAND_KEYS = [
  "description", "argument-hint", "allowed-tools", "model", "disable-model-invocation", "name", "when_to_use", "effort",
  "context", "agent", "hooks", "user-invocable", "paths", "shell", "arguments",
];
export const AGENT_KEYS = [
  "name", "description", "tools", "disallowedTools", "model", "permissionMode", "maxTurns", "skills", "mcpServers",
  "hooks", "memory", "background", "effort", "isolation", "color", "initialPrompt",
];
export const SKILL_KEYS = [
  "name", "description", "license", "allowed-tools", "metadata", "model", "effort", "argument-hint", "compatibility",
  "disable-model-invocation", "user-invocable", "when_to_use", "context", "agent", "hooks", "paths", "shell", "version",
];
export const EVAL_TOP_KEYS = ["schema_version", "name", "description", "tags", "plugins", "runs", "expected_outcome"];
export const EVAL_EXEC_KEYS = [
  "model", "max_turns", "timeout_seconds", "allowed_tools", "artifact_publish", "growthbook_overrides",
  "append_system_prompt", "env",
];
export const EVAL_ENV_KEY = /^EVAL_[A-Z0-9_]*$/;
const COMMON_GRADER_KEYS = ["type", "name", "weight", "arm"];
export const GRADER_KEYS = {
  regex: ["target", "pattern", "flags", "match"],
  tool_order: ["before", "after"],
  tool_used: ["tool", "input_match", "min", "max"],
  file_exists: ["path", "exists"],
  llm: ["criteria", "focus"],
  baseline: ["baseline_file", "criteria"],
};
const BODY_FIELD = { regex: "pattern", llm: "criteria", baseline: "criteria" };
const TARGETS = ["trace", "last_message", "files", "mock_calls"];
const SKIPPED_EVAL_DIRS = new Set(["results", "mocks", "node_modules"]);
export const TEMPLATE = { prompt: "TODO: describe what the agent should do", grader: "TODO: describe what a successful response looks like" };
const RESERVED_FIRST = /^[`@%*&!|>,\]}]|^-(?:\s|$)|^\?\s/;
const JUNK = /^(?:\.DS_Store|Thumbs\.db|desktop\.ini|__pycache__|node_modules|\..*\.sw[a-p]|.*~)$/;

const FRONTMATTER_BLOCK = /^(\uFEFF?---\r?\n)([\s\S]*?\r?\n)(---(?:\r?\n|$))/;

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const toPosix = p => p.split(path.sep).join("/");

/* ---------- frontmatter: a YAML subset ---------- */

function splitFlow(inner, where) {
  const parts = [];
  let cur = "";
  let quote = null;
  for (const ch of inner) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "[" || ch === "{") throw new Error(`${where}: nested flow collections are not read`);
    else if (ch === ",") {
      parts.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (quote) throw new Error(`${where}: unterminated quote`);
  if (cur.trim() !== "") parts.push(cur.trim());
  else if (parts.length) throw new Error(`${where}: trailing comma`);
  return parts;
}

/** One YAML scalar or flow collection, as written after `key: ` or `- `. */
export function parseScalar(raw, where = "value") {
  let s = raw.trim();
  if (JIG_TOKEN.test(s)) return s;
  const trailing = /^((?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[[{].*[\]}]))\s+#.*$/.exec(s);
  if (trailing) s = trailing[1];
  else if (!/^["'[{]/.test(s)) s = s.replace(/\s+#.*$/, "");
  if (s === "" || s === "~" || /^(?:null|Null|NULL)$/.test(s)) return null;
  if (s.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(s)) throw new Error(`${where}: malformed double-quoted string`);
    return JSON.parse(s);
  }
  if (s.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(s)) throw new Error(`${where}: malformed single-quoted string`);
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith("[")) {
    if (!s.endsWith("]")) throw new Error(`${where}: unterminated flow sequence`);
    return splitFlow(s.slice(1, -1), where).map(p => parseScalar(p, where));
  }
  if (s.startsWith("{")) {
    if (!s.endsWith("}")) throw new Error(`${where}: unterminated flow mapping`);
    const out = {};
    for (const p of splitFlow(s.slice(1, -1), where)) {
      const m = /^([A-Za-z_][\w-]*)\s*:(?:\s+(.*))?$/.exec(p);
      if (!m) throw new Error(`${where}: flow mapping entry "${p}" is not key: value`);
      out[m[1]] = parseScalar(m[2] ?? "", where);
    }
    return out;
  }
  if (/^(?:true|True|TRUE)$/.test(s)) return true;
  if (/^(?:false|False|FALSE)$/.test(s)) return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  const plain = s;
  if (RESERVED_FIRST.test(plain)) throw new Error(`${where}: a plain value cannot start with "${plain[0]}"; quote it`);
  if (/:(?:\s|$)/.test(plain)) throw new Error(`${where}: a plain value cannot hold ": "; quote it`);
  return plain;
}

/**
 * `{ found, data, body }` for a markdown file. `found` is false when the text does not open on `---`.
 * Throws on frontmatter outside the subset (see the file header).
 */
export function parseFrontmatter(text, where = "frontmatter") {
  const src = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!/^---\n/.test(src)) {
    if (/^---\s*$/.test(src)) throw new Error(`${where}: unterminated frontmatter`);
    return { found: false, data: {}, body: src, warnings: [] };
  }
  const close = /\n---(?:\n|$)/.exec(src.slice(3));
  if (!close) throw new Error(`${where}: unterminated frontmatter (no closing ---)`);
  return parseFrontmatterBlock(src.slice(4, 3 + close.index + 1), src.slice(3 + close.index + close[0].length), where);
}

function parseFrontmatterBlock(block, body, where) {
  const lines = block.split("\n");
  const data = {};
  const warnings = [];
  let k = 0;
  const indentOf = l => /^ */.exec(l)[0].length;
  const blank = l => l.trim() === "" || /^\s*#/.test(l);
  while (k < lines.length) {
    const line = lines[k];
    if (blank(line)) {
      k++;
      continue;
    }
    if (/^\s/.test(line)) throw new Error(`${where}: line ${k + 2} is indented with no key above it`);
    const m = /^([A-Za-z_][\w.-]*)\s*:(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
    if (!m) throw new Error(`${where}: line ${k + 2} is not \`key: value\``);
    const key = m[1];
    if (Object.prototype.hasOwnProperty.call(data, key)) throw new Error(`${where}: duplicate key "${key}"`);
    const rest = m[2] ?? "";
    k++;
    if (/^[|>][+-]?$/.test(rest)) {
      const collected = [];
      let indent = null;
      while (k < lines.length && (lines[k].trim() === "" || /^\s/.test(lines[k]))) {
        if (lines[k].trim() !== "") indent ??= indentOf(lines[k]);
        collected.push(lines[k]);
        k++;
      }
      const text = collected.map(l => l.slice(indent ?? 0));
      data[key] = rest.startsWith(">") ? text.join(" ").replace(/\s+/g, " ").trim() : text.join("\n").trimEnd();
      continue;
    }
    if (rest !== "" && !rest.startsWith("#")) {
      data[key] = parseScalar(rest, `${where}: ${key}`);
      continue;
    }
    if (NESTED_KEYS.includes(key)) {
      const nested = [];
      while (k < lines.length && (blank(lines[k]) || /^\s/.test(lines[k]))) nested.push(lines[k++]);
      data[key] = nested.some(l => !blank(l)) ? nested.join("\n").replace(/^\s*\n/, "").trimEnd() : null;
      if (data[key] !== null) warnings.push(`\`${key}\` is a nested block; its contents are not checked`);
      continue;
    }
    const child = [];
    while (k < lines.length && (blank(lines[k]) || /^\s/.test(lines[k]) || /^-(?:\s|$)/.test(lines[k]))) {
      if (!blank(lines[k])) child.push(lines[k]);
      k++;
    }
    if (!child.length) {
      data[key] = null;
      continue;
    }
    if (child.every(l => /^\s*-(?:\s|$)/.test(l))) {
      data[key] = child.map(l => parseScalar(l.replace(/^\s*-\s?/, ""), `${where}: ${key}`));
      continue;
    }
    const indent = indentOf(child[0]);
    const map = {};
    for (const l of child) {
      const e = /^([A-Za-z_][\w.-]*)\s*:(?:[ \t]+(.*?))?[ \t]*$/.exec(l.slice(indent));
      if (indentOf(l) !== indent || !e || e[2] === undefined) throw new Error(`${where}: ${key} nests deeper than one level of \`key: value\``);
      map[e[1]] = parseScalar(e[2], `${where}: ${key}.${e[1]}`);
    }
    data[key] = map;
  }
  return { found: true, data, body, warnings };
}

/* ---------- checks ---------- */

function readText(abs) {
  return fs.readFileSync(abs, "utf8");
}

function listMarkdown(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (JUNK.test(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listMarkdown(abs));
    else if (entry.isFile() && entry.name.endsWith(".md")) out.push(abs);
  }
  return out.sort();
}

class Report {
  constructor(dir) {
    this.dir = dir;
    this.errors = [];
    this.warnings = [];
  }
  rel(abs) {
    return toPosix(path.relative(this.dir, abs)) || ".";
  }
  error(abs, rule, message) {
    this.errors.push({ file: this.rel(abs), rule, message });
  }
  warn(abs, rule, message) {
    this.warnings.push({ file: this.rel(abs), rule, message });
  }
}

function frontmatterOf(report, abs, { required }) {
  let fm;
  try {
    fm = parseFrontmatter(readText(abs), report.rel(abs));
  } catch (err) {
    report.error(abs, "frontmatter", err.message.replace(`${report.rel(abs)}: `, ""));
    return null;
  }
  if (!fm.found && required) {
    report.error(abs, "frontmatter", "no frontmatter (the file must open on ---)");
    return null;
  }
  for (const message of fm.warnings) report.warn(abs, "frontmatter", message);
  return fm;
}

function unknownKeys(report, abs, data, known, rule) {
  for (const key of Object.keys(data)) if (!known.includes(key)) report.warn(abs, rule, `unknown frontmatter key "${key}"`);
}

function checkModel(report, abs, value, versions) {
  if (value === undefined || value === null) return;
  if (typeof value !== "string") return report.error(abs, "model", "`model` must be a string");
  if (MODEL_ALIASES.includes(value) || MODEL_ID.test(value)) return;
  const token = MODEL_TOKEN.exec(value);
  if (!token) return report.error(abs, "model", `\`${value}\` is not a model alias, a claude-… id or a {{models.<tier>}} token`);
  if (!versions) return report.error(abs, "model", `${value} needs versions.json in the plugin directory`);
  if (typeof versions.models?.[token[1]] !== "string") report.error(abs, "model", `${value}: versions.json has no models.${token[1]}`);
}

/** What `{{config.<key>}}` renders to from `config`, else config-check's DEFAULTS; undefined when it has no scalar. */
function configToken(config, key) {
  const value = configValue(config, key);
  return ["string", "number", "boolean"].includes(typeof value) ? String(value) : undefined;
}

function checkTokens(report, abs, { versions, config }) {
  let text;
  try {
    text = readText(abs);
  } catch {
    return;
  }
  const fm = FRONTMATTER_BLOCK.exec(text);
  for (const line of fm ? fm[2].split(/\r?\n/) : []) {
    if (/^model\s*:/.test(line)) continue;
    for (const m of line.matchAll(/\{\{\s*models\.([A-Za-z0-9_-]+)\s*\}\}/g)) {
      if (typeof versions?.models?.[m[1]] !== "string") report.error(abs, "model", `${m[0]} in "${line.trim()}" names no models.${m[1]} in versions.json`);
    }
  }
  const seen = new Set();
  for (const [token, key] of text.matchAll(CONFIG_TOKEN)) {
    if (seen.has(key)) continue;
    seen.add(key);
    if (!ADAPTER_KEYS.has(key)) report.error(abs, "token", `${token} names config.${key}, which is not an adapter config-check knows`);
    else if (config !== undefined && configToken(config, key) === undefined) {
      report.error(abs, "token", `${token} has no value to render: config.${key} is no scalar in ${config ? "the --project's jig.config.json or " : ""}config-check's DEFAULTS`);
    }
  }
}

const stringList = v => typeof v === "string" || (Array.isArray(v) && v.every(x => typeof x === "string"));

function checkManifest(report, dir) {
  const abs = path.join(dir, MANIFEST);
  if (!fs.existsSync(abs)) {
    report.error(abs, "manifest", `${MANIFEST} not found`);
    return null;
  }
  let manifest;
  try {
    manifest = JSON.parse(readText(abs));
  } catch (err) {
    report.error(abs, "manifest", `not valid JSON: ${err.message}`);
    return null;
  }
  if (!isObject(manifest)) {
    report.error(abs, "manifest", "must be a JSON object");
    return null;
  }
  if (typeof manifest.name !== "string" || !NAME.test(manifest.name)) report.error(abs, "manifest", "`name` must be a kebab-case string");
  if (manifest.version !== undefined && (typeof manifest.version !== "string" || !SEMVER.test(manifest.version))) {
    report.error(abs, "manifest", "`version` must be a semver string");
  }
  if (manifest.description !== undefined && typeof manifest.description !== "string") report.error(abs, "manifest", "`description` must be a string");
  if (manifest.author !== undefined && typeof manifest.author !== "string" && !(isObject(manifest.author) && typeof manifest.author.name === "string")) {
    report.error(abs, "manifest", "`author` must be a string or an object with a `name`");
  }
  for (const key of Object.keys(manifest)) if (!MANIFEST_KEYS.includes(key)) report.warn(abs, "manifest", `unknown key "${key}"`);
  for (const key of COMPONENT_PATHS) {
    const v = manifest[key];
    if (v === undefined) continue;
    if (isObject(v)) {
      if (PATH_ONLY.includes(key)) report.error(abs, "manifest", `\`${key}\` must be a path or a list of paths`);
      if (key !== "commands") continue;
      for (const [name, entry] of Object.entries(v)) {
        if (!isObject(entry) || ("source" in entry) === ("content" in entry)) report.error(abs, "manifest", `\`commands.${name}\` must set exactly one of \`source\` and \`content\``);
        else if ("source" in entry) {
          const problem = typeof entry.source === "string" ? pathProblem(dir, "commands", entry.source, { file: true }) : "must be a path";
          if (problem) report.error(abs, "manifest", `\`commands.${name}.source\` ${problem}`);
        }
      }
      continue;
    }
    if (!stringList(v)) {
      report.error(abs, "manifest", `\`${key}\` must be a path, a list of paths or an inline object`);
      continue;
    }
    for (const p of [v].flat()) {
      const problem = pathProblem(dir, key, p);
      if (problem) report.error(abs, "manifest", `\`${key}\` ${problem}`);
    }
  }
  const evals = manifest.experimental?.evals;
  if (evals !== undefined && (typeof evals !== "string" || path.isAbsolute(evals) || toPosix(path.normalize(evals)).split("/").includes(".."))) {
    report.error(abs, "manifest", "`experimental.evals` must be a directory inside the plugin");
  }
  return manifest;
}

/** Why plugin.json's component path `p` under `key` cannot be read, or null. */
function pathProblem(dir, key, p, { file = false } = {}) {
  if (!(p.startsWith("./") || (key === "skills" && p === ".")) || toPosix(path.normalize(p)).split("/").includes("..")) return `path ${p} must start with ./ and stay inside the plugin`;
  const abs = path.join(dir, p);
  if (!fs.existsSync(abs)) return `path ${p} does not exist`;
  if (!inside(fs.realpathSync(abs), fs.realpathSync(dir))) return `path ${p} resolves outside the plugin`;
  const isDir = fs.statSync(abs).isDirectory();
  if ((file || key === "agents") && (isDir || !p.endsWith(".md"))) return `path ${p} must be a .md file`;
  if (key === "commands" && !isDir && !p.endsWith(".md")) return `path ${p} must be a .md file or a directory`;
  if (key === "skills" && !isDir) return `path ${p} must be a directory`;
  return null;
}

/** The paths plugin.json declares for `key` that can be read, or null when it declares none. */
function declared(dir, manifest, key) {
  const v = isObject(manifest) ? manifest[key] : undefined;
  let paths;
  if (key === "commands" && isObject(v)) paths = Object.values(v).flatMap(e => (isObject(e) && typeof e.source === "string" && !("content" in e) ? [e.source] : []));
  else if (stringList(v)) paths = [v].flat();
  else return null;
  return paths.filter(p => !pathProblem(dir, key, p, { file: isObject(v) })).map(p => path.resolve(dir, p));
}

/**
 * The plugin's component files: `{ commands, agents, skills, ignored }`, each skill `{ dir, file, name }` (`name` the
 * one SKILL.md must carry, null for the plugin root), `ignored` the default directories a declared path replaces.
 */
export function components(dir, manifest) {
  const base = path.resolve(dir);
  const unique = list => [...new Set(list)];
  const markdown = abs => (fs.statSync(abs).isDirectory() ? listMarkdown(abs) : [abs]);
  const ignored = [];
  const files = key => {
    const paths = declared(base, manifest, key);
    const fallback = path.join(base, key);
    if (!paths) return listMarkdown(fallback);
    if (fs.existsSync(fallback) && !paths.some(p => inside(p, fallback))) ignored.push(key);
    return unique(paths.flatMap(markdown));
  };
  const skills = new Map();
  const fallback = path.join(base, "skills");
  for (const root of unique([fallback, ...(declared(base, manifest, "skills") ?? [])])) {
    if (!fs.existsSync(root)) continue;
    const own = root !== fallback;
    if (own && fs.existsSync(path.join(root, "SKILL.md"))) {
      skills.set(root, { dir: root, file: path.join(root, "SKILL.md"), name: root === base ? null : path.basename(root) });
      continue;
    }
    for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (JUNK.test(entry.name)) continue;
      const abs = path.join(root, entry.name);
      if (!own) skills.set(abs, entry.isDirectory() ? { dir: abs, file: path.join(abs, "SKILL.md"), name: entry.name } : { dir: abs, file: null, name: null });
      else if (entry.isDirectory() && !entry.name.startsWith(".") && fs.existsSync(path.join(abs, "SKILL.md"))) skills.set(abs, { dir: abs, file: path.join(abs, "SKILL.md"), name: entry.name });
    }
  }
  return { commands: files("commands"), agents: files("agents"), skills: [...skills.values()], ignored };
}

function readVersions(dir) {
  const abs = path.join(dir, "versions.json");
  if (!fs.existsSync(abs)) return null;
  try {
    const v = JSON.parse(readText(abs));
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

function checkCommands(report, found, ctx) {
  for (const abs of found.commands) {
    checkTokens(report, abs, ctx);
    const fm = frontmatterOf(report, abs, { required: false });
    if (!fm?.found) continue;
    unknownKeys(report, abs, fm.data, COMMAND_KEYS, "command");
    if (fm.data.description !== undefined && typeof fm.data.description !== "string") report.error(abs, "command", "`description` must be a string");
    if (fm.data["allowed-tools"] !== undefined && !stringList(fm.data["allowed-tools"])) report.error(abs, "command", "`allowed-tools` must be a string or a list");
    checkModel(report, abs, fm.data.model, ctx.versions);
  }
}

function checkAgents(report, found, ctx, shipped) {
  const seen = new Map();
  for (const abs of found.agents) {
    checkTokens(report, abs, ctx);
    const fm = frontmatterOf(report, abs, { required: true });
    if (!fm) continue;
    const d = fm.data;
    unknownKeys(report, abs, d, AGENT_KEYS, "agent");
    if (typeof d.name !== "string" || !NAME.test(d.name)) report.error(abs, "agent", "`name` must be a kebab-case string");
    else if (seen.has(d.name)) report.error(abs, "agent", `name "${d.name}" is also used by ${seen.get(d.name)}`);
    else seen.set(d.name, report.rel(abs));
    if (typeof d.description !== "string" || !d.description.trim()) report.error(abs, "agent", "`description` is required");
    for (const key of ["tools", "disallowedTools"]) if (d[key] !== undefined && !stringList(d[key])) report.error(abs, "agent", `\`${key}\` must be a string or a list`);
    checkModel(report, abs, d.model, ctx.versions);
    if (d.effort !== undefined && !EFFORTS.includes(d.effort)) report.error(abs, "agent", `\`effort\` must be one of ${EFFORTS.join(", ")}`);
    if (d.maxTurns !== undefined && !(Number.isInteger(d.maxTurns) && d.maxTurns > 0)) report.error(abs, "agent", "`maxTurns` must be a positive integer");
    if (d.memory !== undefined && !MEMORY_SCOPES.includes(d.memory)) report.error(abs, "agent", `\`memory\` must be one of ${MEMORY_SCOPES.join(", ")}`);
    if (d.permissionMode !== undefined && !PERMISSION_MODES.includes(d.permissionMode)) report.error(abs, "agent", `\`permissionMode\` must be one of ${PERMISSION_MODES.join(", ")}`);
    if (d.background !== undefined && typeof d.background !== "boolean") report.error(abs, "agent", "`background` must be true or false");
    if (d.skills !== undefined) {
      if (!Array.isArray(d.skills) || !d.skills.every(s => typeof s === "string")) report.error(abs, "agent", "`skills` must be a list of skill names");
      else for (const s of d.skills) if (!shipped.includes(s)) report.error(abs, "agent", `\`skills\` preloads "${s}", which this plugin does not ship`);
    }
  }
}

function checkSkills(report, found, ctx) {
  const seen = new Map();
  for (const skill of found.skills) {
    if (!skill.file) {
      report.warn(skill.dir, "skill", "a file directly under a skills directory is not a skill (skills are <skills dir>/<name>/SKILL.md)");
      continue;
    }
    const file = skill.file;
    if (!fs.existsSync(file)) {
      report.error(file, "skill", "SKILL.md not found");
      continue;
    }
    checkTokens(report, file, ctx);
    const fm = frontmatterOf(report, file, { required: true });
    if (!fm) continue;
    unknownKeys(report, file, fm.data, SKILL_KEYS, "skill");
    const name = fm.data.name;
    if (skill.name !== null && name !== skill.name) report.error(file, "skill", `\`name\` must be "${skill.name}", the directory's name`);
    else if (typeof name !== "string" || !NAME.test(name) || name.length > 64) report.error(file, "skill", "`name` must be kebab-case, at most 64 characters");
    else if (seen.has(name)) report.error(file, "skill", `name "${name}" is also used by ${seen.get(name)}`);
    else seen.set(name, report.rel(file));
    const desc = fm.data.description;
    if (typeof desc !== "string" || !desc.trim()) report.error(file, "skill", "`description` is required");
    else if (desc.length > 1024) report.error(file, "skill", `\`description\` is ${desc.length} characters; the limit is 1024`);
    checkModel(report, file, fm.data.model, ctx.versions);
  }
  return [...seen.keys()];
}

function compiles(source) {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

function checkHooks(report, dir, manifest) {
  const ref = typeof manifest?.hooks === "string" ? manifest.hooks : "./hooks/hooks.json";
  const abs = path.join(dir, ref);
  if (!fs.existsSync(abs) || isObject(manifest?.hooks)) return;
  let parsed;
  try {
    parsed = JSON.parse(readText(abs));
  } catch (err) {
    return report.error(abs, "hooks", `not valid JSON: ${err.message}`);
  }
  if (!isObject(parsed) || !isObject(parsed.hooks)) return report.error(abs, "hooks", 'expected { "hooks": { "<Event>": [ … ] } }');
  if (parsed.description !== undefined && typeof parsed.description !== "string") report.error(abs, "hooks", "`description` must be a string");
  const name = typeof manifest?.name === "string" ? manifest.name : null;
  for (const [event, groups] of Object.entries(parsed.hooks)) {
    if (!HOOK_EVENTS.includes(event)) report.warn(abs, "hooks", `unknown event "${event}"`);
    if (!Array.isArray(groups)) {
      report.error(abs, "hooks", `${event} must be a list of matcher groups`);
      continue;
    }
    groups.forEach((group, g) => {
      const at = `${event}[${g}]`;
      if (!isObject(group)) return report.error(abs, "hooks", `${at} must be an object`);
      if (group.matcher !== undefined) {
        if (typeof group.matcher !== "string") report.error(abs, "hooks", `${at}.matcher must be a string`);
        else if (group.matcher !== "*" && group.matcher !== "" && !compiles(group.matcher)) report.error(abs, "hooks", `${at}.matcher does not compile as a regex`);
        else if (name) {
          for (const m of group.matcher.matchAll(/(?:^|(?<!\\)[|^]|(?<!\\)\((?:\?(?::|<[A-Za-z_]\w*>))?)([a-z0-9][a-z0-9-]*):/g)) {
            if (m[1] !== name) report.error(abs, "hooks", `${at}.matcher assumes the plugin is named "${m[1]}"; plugin.json names it "${name}"`);
          }
        }
      }
      if (!Array.isArray(group.hooks) || !group.hooks.length) return report.error(abs, "hooks", `${at}.hooks must be a non-empty list`);
      group.hooks.forEach((hook, h) => {
        const where = `${at}.hooks[${h}]`;
        if (!isObject(hook)) return report.error(abs, "hooks", `${where} must be an object`);
        const field = HOOK_TYPES[hook.type];
        if (!field) return report.error(abs, "hooks", `${where}.type must be one of ${Object.keys(HOOK_TYPES).join(", ")}`);
        if (typeof hook[field] !== "string" || !hook[field].trim()) return report.error(abs, "hooks", `${where} needs a \`${field}\` string`);
        if (hook.timeout !== undefined && !(typeof hook.timeout === "number" && hook.timeout > 0)) report.error(abs, "hooks", `${where}.timeout must be a positive number of seconds`);
        if (hook.type !== "command") return;
        for (const m of hook.command.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^\s"'`;|&)]+)/g)) {
          if (!fs.existsSync(path.join(dir, m[1]))) report.error(abs, "hooks", `${where} runs \${CLAUDE_PLUGIN_ROOT}/${m[1]}, which does not exist`);
        }
      });
    });
  }
}

function checkTarget(v) {
  if (v === undefined) return true;
  if (typeof v === "string") return TARGETS.includes(v);
  return isObject(v) && v.source === "file" && typeof v.path === "string" && v.path !== "" && Object.keys(v).length === 2;
}

function checkGrader(report, abs, fm) {
  const d = { ...fm.data };
  const type = d.type;
  if ("name" in d && (typeof d.name !== "string" || !d.name)) report.error(abs, "eval", "`name` must be a non-empty string");
  const keys = GRADER_KEYS[type];
  if (!keys) return report.error(abs, "eval", `\`type\` must be one of ${Object.keys(GRADER_KEYS).join(", ")}`);
  for (const key of Object.keys(d)) if (!COMMON_GRADER_KEYS.includes(key) && !keys.includes(key)) report.error(abs, "eval", `a ${type} grader takes no \`${key}\``);
  const body = fm.body.trim();
  const field = BODY_FIELD[type];
  if (field && d[field] === undefined && body) d[field] = body;
  if (d.weight !== undefined && !(typeof d.weight === "number" && d.weight > 0)) report.error(abs, "eval", "`weight` must be a positive number");
  if (d.arm !== undefined && !["with-only", "both"].includes(d.arm)) report.error(abs, "eval", "`arm` must be with-only or both");
  if (field && (typeof d[field] !== "string" || !d[field].trim())) return report.error(abs, "eval", `a ${type} grader needs its ${field} (frontmatter or body)`);
  if (field && d[field].includes(TEMPLATE.grader)) report.error(abs, "eval", `the ${field} is still the blank template`);
  if (type === "regex") {
    const flags = d.flags === undefined ? "" : d.flags;
    if (typeof flags !== "string" || !/^[dgimsuvy]*$/.test(flags)) report.error(abs, "eval", "`flags` must be JS RegExp flags");
    else {
      try {
        new RegExp(d.pattern, flags);
      } catch (err) {
        report.error(abs, "eval", `pattern does not compile: ${err.message}`);
      }
    }
    if ("match" in d && !(typeof d.match === "string" && /^(?:contains|not_contains|count:\d+)$/.test(d.match))) report.error(abs, "eval", "`match` must be contains, not_contains or count:N");
    if (!checkTarget(d.target)) report.error(abs, "eval", "`target` must be trace, last_message, files, mock_calls or { source: file, path }");
  }
  if (type === "llm" && !checkTarget(d.focus)) report.error(abs, "eval", "`focus` must be trace, last_message, files, mock_calls or { source: file, path }");
  if (type === "file_exists") {
    if (typeof d.path !== "string" || !d.path) report.error(abs, "eval", "a file_exists grader needs a `path`");
    if (d.exists !== undefined && typeof d.exists !== "boolean") report.error(abs, "eval", "`exists` must be true or false");
  }
  if (type === "tool_used") {
    if (typeof d.tool !== "string" || !d.tool) report.error(abs, "eval", "a tool_used grader needs a `tool`");
    for (const key of ["min", "max"]) if (d[key] !== undefined && !(Number.isInteger(d[key]) && d[key] >= 0)) report.error(abs, "eval", `\`${key}\` must be a non-negative integer`);
  }
  if (type === "tool_order") {
    const ok = v => (typeof v === "string" && v) || (isObject(v) && typeof v.tool === "string");
    if (!ok(d.before) || !ok(d.after)) report.error(abs, "eval", "a tool_order grader needs `before` and `after`");
  }
  if (type === "baseline" && (typeof d.baseline_file !== "string" || !d.baseline_file)) report.error(abs, "eval", "a baseline grader needs a `baseline_file`");
}

/** Every directory under the eval dir that holds prompt.md, case.yaml or graders/. */
export function evalCases(evalDir) {
  const out = [];
  const walk = (abs, depth) => {
    const names = fs.readdirSync(abs, { withFileTypes: true });
    const isCase = names.some(e => (e.isFile() && (e.name === "prompt.md" || e.name === "case.yaml")) || (e.isDirectory() && e.name === "graders"));
    if (isCase && depth > 0) return out.push(abs);
    for (const e of names) {
      if (!e.isDirectory() || e.name.startsWith(".") || SKIPPED_EVAL_DIRS.has(e.name) || JUNK.test(e.name)) continue;
      walk(path.join(abs, e.name), depth + 1);
    }
  };
  if (fs.existsSync(evalDir) && fs.statSync(evalDir).isDirectory()) walk(evalDir, 0);
  return out.sort();
}

function inRange(v, max) {
  return Number.isInteger(v) && v > 0 && v <= max;
}

function checkEvals(report, dir, manifest) {
  const rel = typeof manifest?.experimental?.evals === "string" ? manifest.experimental.evals : "evals";
  for (const caseDir of evalCases(path.join(dir, rel))) {
    const prompt = path.join(caseDir, "prompt.md");
    if (fs.existsSync(path.join(caseDir, "case.yaml"))) report.warn(path.join(caseDir, "case.yaml"), "eval", "case.yaml is not read by the shim; `claude plugin eval` validates it");
    else if (!fs.existsSync(prompt)) report.error(prompt, "eval", "the case has no prompt.md");
    if (fs.existsSync(prompt)) {
      const fm = frontmatterOf(report, prompt, { required: false });
      if (fm) {
        const d = fm.data;
        for (const key of Object.keys(d)) {
          if (!EVAL_TOP_KEYS.includes(key) && !EVAL_EXEC_KEYS.includes(key)) report.error(prompt, "eval", `unknown frontmatter key "${key}" (claude plugin eval refuses it)`);
        }
        if (d.runs !== undefined && !inRange(d.runs, 50)) report.error(prompt, "eval", "`runs` must be an integer from 1 to 50");
        if (d.max_turns !== undefined && !inRange(d.max_turns, 200)) report.error(prompt, "eval", "`max_turns` must be an integer from 1 to 200");
        if (d.timeout_seconds !== undefined && !inRange(d.timeout_seconds, 3600)) report.error(prompt, "eval", "`timeout_seconds` must be an integer from 1 to 3600");
        for (const key of ["allowed_tools", "tags", "plugins"]) {
          if (d[key] !== undefined && !(Array.isArray(d[key]) && d[key].every(x => typeof x === "string"))) report.error(prompt, "eval", `\`${key}\` must be a list of strings`);
        }
        if (d.env !== undefined && !(isObject(d.env) && Object.values(d.env).every(x => typeof x === "string"))) report.error(prompt, "eval", "`env` must map names to quoted strings");
        if (isObject(d.env)) for (const key of Object.keys(d.env)) if (!EVAL_ENV_KEY.test(key)) report.error(prompt, "eval", `env key "${key}" is not EVAL_*: claude plugin eval refuses it, and the session receives only EVAL_* names, so rename it EVAL_${key}`);
        if (!fm.body.trim()) report.error(prompt, "eval", "the prompt body is empty");
        else if (fm.body.includes(TEMPLATE.prompt)) report.error(prompt, "eval", "the prompt is still the blank template");
      }
    }
    const gradersDir = path.join(caseDir, "graders");
    const graders = fs.existsSync(gradersDir) ? fs.readdirSync(gradersDir).filter(n => n.endsWith(".md")).sort() : [];
    if (!graders.length && !fs.existsSync(path.join(caseDir, "case.yaml"))) {
      report.error(gradersDir, "eval", "the case has no graders/*.md");
      continue;
    }
    const names = new Map();
    let outcome = false;
    for (const name of graders) {
      const abs = path.join(gradersDir, name);
      const fm = frontmatterOf(report, abs, { required: true });
      if (!fm) continue;
      const graderName = typeof fm.data.name === "string" ? fm.data.name : name.replace(/\.md$/, "");
      if (names.has(graderName)) report.error(abs, "eval", `grader name "${graderName}" is also used by ${names.get(graderName)}`);
      names.set(graderName, name);
      if (!["tool_used", "tool_order"].includes(fm.data.type)) outcome = true;
      checkGrader(report, abs, fm);
    }
    if (graders.length && !outcome) report.error(gradersDir, "eval", "every grader is tool_used / tool_order; a case needs one that grades the outcome");
  }
}

function checkProject(report, dir, manifest, project, configDir) {
  if (!project || typeof manifest?.name !== "string") return;
  const own = [".claude/settings.json", ".claude/settings.local.json"].map(f => path.resolve(project, f));
  const candidate = path.resolve(configDir || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "settings.json");
  const user = own.includes(candidate) ? null : candidate;
  const files = [user, ...own].filter(f => f && fs.existsSync(f));
  const enabled = new Map();
  let vendoredIn = null;
  for (const abs of files) {
    let settings;
    try {
      settings = JSON.parse(readText(abs));
    } catch {
      continue;
    }
    if (!isObject(settings)) continue;
    for (const [id, on] of Object.entries(isObject(settings.enabledPlugins) ? settings.enabledPlugins : {})) {
      if (id === manifest.name || id.startsWith(`${manifest.name}@`)) enabled.set(id, on ? abs : null);
    }
    if (abs === user) continue;
    const hooks = isObject(settings.hooks) ? Object.values(settings.hooks).flat() : [];
    if (hooks.some(g => isObject(g) && Array.isArray(g.hooks) && g.hooks.some(ownsHook))) vendoredIn ??= abs;
  }
  const enabledIn = [...enabled.values()].find(Boolean);
  if (enabledIn && vendoredIn) {
    const message = `enables the ${manifest.name} plugin while ${path.relative(project, vendoredIn)} carries its vendored hooks: every hook would fire twice; keep one`;
    if (enabledIn === user) report.errors.push({ file: user, rule: "duplicate-hooks", message });
    else report.error(enabledIn, "duplicate-hooks", message);
  }
}

/** `{ config }` from the --project's jig.config.json (null with no project or file), or `{ error }` when it cannot be read. */
function projectConfig(project) {
  if (!project || !fs.existsSync(path.join(project, CONFIG_PATH))) return { config: null };
  try {
    return { config: loadConfig(project) };
  } catch (error) {
    return { error };
  }
}

function checkProjectConfig(report, project, loaded) {
  if (loaded.error) return report.errors.push({ file: CONFIG_PATH, rule: "config-read", message: loaded.error.message });
  if (!loaded.config) return;
  const result = checkConfig(loaded.config, { root: project });
  for (const f of result.errors) report.errors.push({ file: CONFIG_PATH, rule: `config-${f.rule}`, message: `${f.key}: ${f.message}` });
  for (const f of result.warnings) report.warnings.push({ file: CONFIG_PATH, rule: `config-${f.rule}`, message: `${f.key}: ${f.message}` });
}

/** `{ errors, warnings, manifest }` for the plugin at `dir`. */
export function validate(dir, { project = null, configDir = "" } = {}) {
  const report = new Report(dir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  const manifest = checkManifest(report, dir);
  const loaded = projectConfig(project);
  const ctx = { versions: readVersions(dir), config: loaded.error ? undefined : loaded.config };
  const found = components(dir, manifest);
  for (const key of found.ignored) report.warn(path.join(dir, MANIFEST), "manifest", `the default ${key}/ directory is not read, because plugin.json sets \`${key}\``);
  checkCommands(report, found, ctx);
  const shipped = checkSkills(report, found, ctx);
  checkAgents(report, found, ctx, shipped);
  checkHooks(report, dir, manifest);
  checkEvals(report, dir, manifest);
  checkProject(report, dir, manifest, project, configDir);
  checkProjectConfig(report, project, loaded);
  return { errors: report.errors, warnings: report.warnings, manifest };
}

/* ---------- render ---------- */

/**
 * `text` with the `{{models.<tier>}}` tokens of its frontmatter replaced from `models`, and every `{{config.<key>}}`
 * token from `config` (the --project's), else config-check's DEFAULTS.
 * @param {string} text
 * @param {Record<string, string> | null | undefined} models
 * @param {string} where
 * @param {Record<string, any> | null} [config]
 */
export function renderModels(text, models, where, config = null) {
  const fromConfig = s =>
    s.replace(CONFIG_TOKEN, (token, key) => {
      const value = configToken(config, key);
      if (value === undefined) throw new Error(`${where}: no value for config.${key} in the --project config or config-check's DEFAULTS`);
      return value;
    });
  const m = FRONTMATTER_BLOCK.exec(text);
  if (!m) return fromConfig(text);
  const fm = m[2].replace(/\{\{\s*models\.([A-Za-z0-9_-]+)\s*\}\}/g, (token, tier) => {
    if (typeof models?.[tier] !== "string") throw new Error(`${where}: versions.json has no models.${tier}`);
    return models[tier];
  });
  return fromConfig(`${m[1]}${fm}${m[3]}${text.slice(m[0].length)}`);
}

function inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** `p` with its longest existing prefix resolved through symlinks. */
function realish(p) {
  const abs = path.resolve(p);
  let head = abs;
  const tail = [];
  while (!fs.existsSync(head) && path.dirname(head) !== head) {
    tail.unshift(path.basename(head));
    head = path.dirname(head);
  }
  return path.join(fs.realpathSync(head), ...tail);
}

/** Copies the plugin at `dir` to `out` with model tokens rendered; returns the number of files written. */
export function render(dir, out, manifest, config = null) {
  const src = fs.realpathSync(dir);
  const dest = realish(out);
  if (inside(dest, src)) throw new Error(`${out} is inside the plugin directory`);
  if (inside(src, dest)) throw new Error(`${out} contains the plugin directory`);
  const evalRel = typeof manifest?.experimental?.evals === "string" ? manifest.experimental.evals : "evals";
  const kept = path.join(dest, evalRel, "results");
  if (fs.existsSync(dest)) {
    const entries = fs.readdirSync(dest);
    if (entries.length && !entries.includes(RENDER_MARK)) throw new Error(`${out} exists and was not written by --render; remove it or pick another directory`);
    const clear = abs => {
      for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
        const child = path.join(abs, e.name);
        if (child === kept || child === path.join(dest, RENDER_MARK)) continue;
        if (e.isDirectory() && inside(kept, child)) clear(child);
        else fs.rmSync(child, { recursive: true, force: true });
      }
    };
    clear(dest);
  }
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, RENDER_MARK), `rendered from ${src} by validate-shim --render\n`);
  const models = readVersions(dir)?.models ?? {};
  const skip = new Set([path.join(src, evalRel, "results"), path.join(src, "__tests__")]);
  const found = components(src, manifest);
  const targets = new Set([...found.commands, ...found.agents, ...found.skills.map(s => s.file).filter(Boolean)]);
  const rendered = abs => targets.has(abs);
  let written = 0;
  const copy = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      const abs = path.join(from, e.name);
      if (JUNK.test(e.name) || skip.has(abs)) continue;
      const target = path.join(to, e.name);
      if (e.isDirectory()) copy(abs, target);
      else if (e.isFile()) {
        if (rendered(abs)) fs.writeFileSync(target, renderModels(readText(abs), models, toPosix(path.relative(src, abs)), config));
        else fs.copyFileSync(abs, target);
        fs.chmodSync(target, fs.statSync(abs).mode & 0o777);
        written++;
      }
    }
  };
  copy(src, dest);
  return written;
}

/* ---------- CLI ---------- */

export function parseArgs(argv) {
  const opts = { dir: null, project: null, format: "text", render: null };
  const value = (a, k) => {
    const v = argv[k];
    if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
    return v;
  };
  for (let k = 0; k < argv.length; k++) {
    let a = argv[k];
    let inline = null;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq !== -1) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const take = () => inline ?? value(a, ++k);
    if (a === "--format") {
      opts.format = take();
      if (!["text", "json", "verdict"].includes(opts.format)) throw new Error(`unknown format: ${opts.format}`);
    } else if (a === "--project") opts.project = path.resolve(take());
    else if (a === "--render") opts.render = take();
    else if (a.startsWith("-")) throw new Error(`unknown argument: ${argv[k]}`);
    else if (opts.dir === null) opts.dir = path.resolve(a);
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (opts.dir === null) throw new Error("usage: validate-shim.mjs <plugin dir> [--project <dir>] [--format=text|json|verdict] [--render <out dir>]");
  return opts;
}

const line = f => `${f.file}: [${f.rule}] ${f.message}`;

export function main(argv, out = { log: console.log, err: console.error }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    out.err(`validate-shim: ${err.message}`);
    return EXIT.ERROR;
  }
  let result;
  try {
    result = validate(opts.dir, { project: opts.project });
  } catch (err) {
    out.err(`validate-shim: ${err.message}`);
    if (opts.format === "verdict") out.log("PLUGIN_ERROR");
    return EXIT.ERROR;
  }
  const verdict = result.errors.length ? "PLUGIN_INVALID" : "PLUGIN_OK";
  if (opts.format === "json") {
    out.log(JSON.stringify({ verdict, plugin: opts.dir, errors: result.errors, warnings: result.warnings }, null, 2));
  } else {
    for (const f of result.errors) out.err(line(f));
    for (const f of result.warnings) out.err(`warning: ${line(f)}`);
    if (opts.format === "verdict") out.log(verdict);
    else out.log(result.errors.length ? `validate-shim: ${result.errors.length} error(s) in ${opts.dir}` : `validate-shim: ${opts.dir} is a valid plugin${result.warnings.length ? ` (${result.warnings.length} warning(s))` : ""}`);
  }
  if (result.errors.length) return EXIT.INVALID;
  if (opts.render) {
    try {
      const n = render(opts.dir, opts.render, result.manifest, opts.project ? loadConfig(opts.project) : null);
      out.err(`validate-shim: rendered ${n} file(s) into ${opts.render}`);
    } catch (err) {
      out.err(`validate-shim: ${err.message}`);
      return EXIT.ERROR;
    }
  }
  return EXIT.OK;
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
