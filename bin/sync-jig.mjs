#!/usr/bin/env node
/**
 * Vendors the jig core into the project — zero dependencies, node built-ins only.
 *
 *   node jig/bin/sync-jig.mjs [--root <dir>]                     write the generated copies
 *   node jig/bin/sync-jig.mjs --check [--format=verdict]         report drift, write nothing
 *
 * Sources → targets:
 *   jig/commands/*.md   → .claude/commands/   (slots filled, tokens substituted, header inserted)
 *   jig/agents/*.md     → .claude/agents/     (same)
 *   jig/roles/*.md      → .jig/roles/         (same, and only while jig.config.json `factory.policy` is on: a role is
 *                         a factory session's charter, which Claude Code must not load as a subagent)
 *   jig/skills/<name>/  → .claude/skills/<name>/ (whole directory; SKILL.md as above, other files byte-for-byte;
 *                         OS and editor junk such as .DS_Store or swap files is skipped on both sides)
 *   jig/ci/*.yml|yaml   → <jig.config.json ci.outputDir>/ (every `{{models.*}}` / `{{config.*}}` token rendered)
 *   jig/hooks/hooks.json → merged into .claude/settings.json additively: hook entries whose command runs from
 *                         `${CLAUDE_PROJECT_DIR}/jig/` are jig's and replaced, every other key and hook is kept.
 *                         `${CLAUDE_PLUGIN_ROOT}` is rewritten to `${JIG_HOOK_ROOT:-${CLAUDE_PROJECT_DIR}/jig}`. The settings file
 *                         is never listed in the manifest, so sync never deletes it.
 *
 * Tokens: `{{models.<key>}}` reads jig/versions.json `models`, `{{config.<path>}}` reads jig.config.json (else
 * config-check's DEFAULTS, for a key an older config lacks), in a markdown body as in its frontmatter, and the lines
 * between `# {{#if config.<path>}}` and `# {{/if}}` render only when it is neither null nor an empty list. A whole line
 * `# {{#secrets config.<path>}}` becomes one `NAME: ${{ secrets.NAME }}` entry per name the list holds, at its indent.
 * GitHub's `${{ … }}` is never touched; a missing key is a render error naming it. A CI template whose first line is
 * `# jig:requires <path>` is not rendered while that key is absent, null or `false` (so a copy it rendered before is
 * removed), and the line itself never renders.
 *
 * Slots: in a command, an agent, a role or a SKILL.md, the lines between `<!-- jig:slot <name> -->` and `<!-- /jig:slot -->`
 * are a generic default. The overlay at the same path under jig.config.json `sync.overlays` (`commands/anvil.md`, …)
 * holds the project's own text for any of them, as slots too; the markers never render. An overlay slot or file that
 * no source has is a render error.
 *
 * Every generated path is recorded in .jig/sync-manifest.json, and a byte-for-byte copy (no header) with the
 * sha256 of what was written, so a later sync removes outputs whose source is gone (or whose outputDir moved)
 * and `--check` reports them as drift.
 * Sync never overwrites or deletes a file it cannot prove it generated: one that carries the header, or still
 * matches the hash the manifest recorded for it. It refuses before writing anything, and never writes or
 * deletes through a symlink: not a symlinked file, and not a path whose directory resolves outside the root.
 *
 * Exit codes: 0 in sync / written, 1 drift (--check), 2 usage, config, render error or refusal.
 */

import crypto from "node:crypto";
import nodeFs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BLOCK_CLOSE, BLOCK_OPEN, DEFAULTS, REQUIRES_LINE, RESERVED_SECRET, SECRETS_LINE, SECRET_NAME, configValue, overlaysProblem } from "./config-check.mjs";

export const MARKER = "by sync-jig — do not edit";
export const MANIFEST_PATH = ".jig/sync-manifest.json";
export const VERSIONS_PATH = "jig/versions.json";
export const CONFIG_PATH = "jig.config.json";
export const HOOKS_PATH = "jig/hooks/hooks.json";
export const SETTINGS_PATH = ".claude/settings.json";
export const PLUGIN_ROOT = "${CLAUDE_PLUGIN_ROOT}";
export const VENDORED_HOOK_ROOT = "${JIG_HOOK_ROOT:-${CLAUDE_PROJECT_DIR}/jig}";
const LEGACY_HOOK_ROOT = "${CLAUDE_PROJECT_DIR}/jig/";

const TOKEN = /\$\{\{[\s\S]*?\}\}|\{\{\s*(models|config)\.([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\s*\}\}/g;
const HEADER_LINE = /^# generated from \S+ by sync-jig — do not edit\r?$/;
const FRONTMATTER = /^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/;

export function generatedHeader(source) {
  return `# generated from ${source} ${MARKER}`;
}

/** True when line 1 (rendered CI) or line 2 (inside markdown frontmatter) is a sync-jig header. */
export function isGenerated(text) {
  const [first = "", second = ""] = text.split("\n", 2);
  return HEADER_LINE.test(first) || (/^---\r?$/.test(first) && HEADER_LINE.test(second));
}

function readJson(fs, root, rel) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) throw new Error(`${rel} not found`);
  try {
    return JSON.parse(fs.readFileSync(abs, "utf8"));
  } catch (err) {
    throw new Error(`${rel} is not valid JSON: ${err.message}`);
  }
}

function lookup(obj, dotted) {
  let cur = obj;
  for (const part of dotted.split(".")) {
    if (cur === null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

export function renderTokens(text, ctx, source) {
  const missing = [];
  const out = text.replace(TOKEN, (match, scope, key) => {
    if (!scope) return match;
    const found = lookup(scope === "models" ? ctx.versions.models : ctx.config, key);
    const value = found === undefined && scope === "config" ? DEFAULTS[key] : found;
    if (typeof value === "string" && /[\r\n]/.test(value)) {
      missing.push(`${scope}.${key}`);
      return match;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
    missing.push(`${scope}.${key}`);
    return match;
  });
  if (missing.length) {
    const fileOf = token => (token.startsWith("models.") ? VERSIONS_PATH : CONFIG_PATH);
    throw new Error(missing.map(m => `${source}: missing key ${m} (no single-line scalar value in ${fileOf(m)})`).join("\n"));
  }
  return out;
}

export function renderBlocks(text, ctx, source, offset = 0) {
  const out = [];
  let open = null;
  text.split("\n").forEach((line, k) => {
    const i = k + offset;
    const opening = BLOCK_OPEN.exec(line);
    const secrets = SECRETS_LINE.exec(line);
    if (!opening && !secrets && !BLOCK_CLOSE.test(line) && /\{\{\s*[#/]\s*[A-Za-z]/.test(line)) throw new Error(`${source}:${i + 1}: a block marker must be a whole line, \`# {{#if config.<key>}}\`, \`# {{#secrets config.<key>}}\` or \`# {{/if}}\``);
    if (secrets) {
      const names = lookup(ctx.config, secrets[2]);
      if (names === undefined) throw new Error(`${source}:${i + 1}: missing key config.${secrets[2]} (no value in ${CONFIG_PATH})`);
      if (!Array.isArray(names) || new Set(names).size !== names.length || !names.every(n => typeof n === "string" && SECRET_NAME.test(n) && !RESERVED_SECRET.test(n))) throw new Error(`${source}:${i + 1}: config.${secrets[2]} must be a list of distinct secret names (A-Z, 0-9, _), none of them reserved`);
      if (!open || open.keep) for (const n of names) out.push(`${secrets[1]}${n}: \${{ secrets.${n} }}`);
    } else if (opening) {
      if (open) throw new Error(`${source}:${i + 1}: {{#if config.${opening[1]}}} inside the {{#if config.${open.key}}} opened at line ${open.line}`);
      const found = lookup(ctx.config, opening[1]);
      const value = found === undefined ? DEFAULTS[opening[1]] : found;
      if (value === undefined) throw new Error(`${source}:${i + 1}: missing key config.${opening[1]} (no value in ${CONFIG_PATH})`);
      open = { key: opening[1], line: i + 1, keep: value !== null && !(Array.isArray(value) && value.length === 0) };
    } else if (BLOCK_CLOSE.test(line)) {
      if (!open) throw new Error(`${source}:${i + 1}: {{/if}} with no {{#if}} open`);
      open = null;
    } else if (!open || open.keep) out.push(line);
  });
  if (open) throw new Error(`${source}:${open.line}: {{#if config.${open.key}}} is never closed`);
  return out.join("\n");
}

export function renderMarkdown(text, ctx, source) {
  const fm = FRONTMATTER.exec(text);
  if (!fm) {
    if (/^\uFEFF?---\r?(?:\n|$)/.test(text)) throw new Error(`${source}: frontmatter is not parseable (a byte-order mark, or no closing ---)`);
    return renderTokens(text, ctx, source);
  }
  const eol = fm[0].startsWith("---\r\n") ? "\r\n" : "\n";
  const head = fm[0].slice(3 + eol.length);
  return `---${eol}${generatedHeader(source)}${eol}${renderTokens(renderBlocks(head, ctx, source, 1), ctx, source)}${renderTokens(text.slice(fm[0].length), ctx, source)}`;
}

const REQUIRES_MARK = /^[ \t]*#[ \t]*jig:requires\b/;

/** The config key a CI template's first line, `# jig:requires <key>`, names, or null. */
export function requiredKey(text) {
  return REQUIRES_LINE.exec(text.split("\n", 1)[0])?.[1] ?? null;
}

/** True when a switch's value in a config (else DEFAULTS) is absent, null or `false`. */
const off = value => value === undefined || value === null || value === false;

/** True when `text` names a required key whose value in `config` (else DEFAULTS) is absent, null or `false`. */
function switchedOff(text, config) {
  const key = requiredKey(text);
  return key !== null && off(configValue(config, key));
}

export function renderWorkflow(text, ctx, source) {
  const marked = requiredKey(text) !== null;
  const lines = text.split("\n");
  const misplaced = lines.findIndex((line, i) => REQUIRES_MARK.test(line) && !(marked && i === 0));
  if (misplaced !== -1) throw new Error(`${source}:${misplaced + 1}: a requires marker must be the template's first line, \`# jig:requires <key>\``);
  const body = marked ? lines.slice(1).join("\n") : text;
  return `${generatedHeader(source)}\n${renderTokens(renderBlocks(body, ctx, source, marked ? 1 : 0), ctx, source)}`;
}

export const SLOT_OPEN = /^<!-- jig:slot ([a-z0-9][a-z0-9-]*) -->\r?$/;
export const SLOT_CLOSE = /^<!-- \/jig:slot -->\r?$/;
const SLOT_MARK = /<!--\s*\/?\s*jig:slot\b/;

/** `text` as `{ open: name } | { close: true } | { line, inside }` items, refusing a broken, nested, repeated or unclosed slot. */
function slotItems(text, source) {
  const items = [];
  const names = new Set();
  let open = null;
  text.split("\n").forEach((line, k) => {
    const opening = SLOT_OPEN.exec(line);
    if (opening) {
      if (open) throw new Error(`${source}:${k + 1}: slot ${opening[1]} inside slot ${open.name}, opened at line ${open.line}`);
      if (names.has(opening[1])) throw new Error(`${source}:${k + 1}: slot ${opening[1]} appears twice`);
      names.add(opening[1]);
      open = { name: opening[1], line: k + 1 };
      items.push({ open: open.name });
    } else if (SLOT_CLOSE.test(line)) {
      if (!open) throw new Error(`${source}:${k + 1}: a slot closes with none open`);
      open = null;
      items.push({ close: true });
    } else if (SLOT_MARK.test(line)) throw new Error(`${source}:${k + 1}: a slot marker must be a whole line, \`<!-- jig:slot <name> -->\` or \`<!-- /jig:slot -->\``);
    else items.push({ line, inside: open?.name ?? null, k });
  });
  if (open) throw new Error(`${source}:${open.line}: slot ${open.name} is never closed`);
  return items;
}

/** An overlay's slots as a Map of name to lines; an overlay holds nothing but slots and blank lines. */
export function overlaySlots(text, source) {
  const slots = new Map();
  for (const item of slotItems(text, source)) {
    if (item.open) slots.set(item.open, []);
    else if (item.inside) slots.get(item.inside).push(item.line);
    else if (!item.close && item.line.trim()) throw new Error(`${source}:${item.k + 1}: text outside a slot`);
  }
  return slots;
}

/**
 * `text` with its slot markers dropped and each slot's lines replaced by the overlay's, when the overlay has that slot.
 * @param {string} text
 * @param {string} source
 * @param {string | null} [overlay]
 * @param {string | null} [overlaySource]
 */
export function renderSlots(text, source, overlay = null, overlaySource = null) {
  const own = overlay === null ? new Map() : overlaySlots(overlay, overlaySource);
  const out = [];
  const seen = new Set();
  for (const item of slotItems(text, source)) {
    if (item.open) {
      seen.add(item.open);
      if (own.has(item.open)) out.push(...own.get(item.open));
    } else if (!item.close && !(item.inside && own.has(item.inside))) out.push(item.line);
  }
  const unknown = [...own.keys()].filter(name => !seen.has(name));
  if (unknown.length) throw new Error(`${overlaySource}: slot ${unknown.join(", ")} is not in ${source}`);
  return out.join("\n");
}

const JUNK = /^(?:\.DS_Store|Thumbs\.db|desktop\.ini|__pycache__|node_modules|\..*\.sw[a-p]|.*~)$/;

function listFiles(fs, dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (JUNK.test(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(fs, abs));
    else if (entry.isFile()) out.push(abs);
  }
  return out.sort();
}

function toPosix(p) {
  return p.split(path.sep).join("/");
}

/** Every file under the overlay directory `dir`, relative to it, but a `.gitkeep`; a symlink or other non-file is an error. */
function overlayFiles(fs, dir, label, errors, rel = "") {
  const out = [];
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (JUNK.test(entry.name) || entry.name === ".gitkeep" || entry.name.startsWith(".#")) continue;
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...overlayFiles(fs, dir, label, errors, child));
    else if (entry.isFile()) out.push(child);
    else errors.push(`${label}/${child}: an overlay must be a plain file, not a symlink`);
  }
  return out.sort();
}

function safeRelative(rel) {
  return typeof rel === "string" && rel !== "" && !path.isAbsolute(rel) && !toPosix(path.normalize(rel)).split("/").includes("..");
}

/** Every file sync-jig owns: `{ source, target, content: Buffer }`, plus the skill directories it owns whole. */
export function plan(root, { fs = nodeFs } = {}) {
  const ctx = { versions: readJson(fs, root, VERSIONS_PATH), config: readJson(fs, root, CONFIG_PATH) };
  const outputDir = lookup(ctx.config, "ci.outputDir");
  const jig = path.join(root, "jig");
  const entries = [];
  const ownedDirs = [];
  const errors = [];

  const add = (abs, target, render) => {
    const source = toPosix(path.relative(root, abs));
    try {
      const raw = fs.readFileSync(abs);
      const mode = fs.statSync(abs).mode & 0o111 ? 0o755 : 0o644;
      entries.push({ source, target: toPosix(target), mode, content: render ? Buffer.from(render(raw.toString("utf8"), ctx, source)) : raw });
    } catch (err) {
      errors.push(err.message);
    }
  };

  const overlayDir = lookup(ctx.config, "sync.overlays") ?? null;
  const overlays = new Map();
  if (overlayDir !== null) {
    const problem = overlaysProblem(root, overlayDir);
    if (problem) errors.push(`${CONFIG_PATH}: sync.overlays: ${problem}`);
    else for (const rel of overlayFiles(fs, path.join(root, overlayDir), overlayDir, errors)) overlays.set(rel, path.join(root, overlayDir, rel));
  }
  const usedOverlays = new Set();
  const renderDoc = (text, c, source) => {
    const rel = source.slice("jig/".length);
    if (!overlays.has(rel)) return renderMarkdown(renderSlots(text, source), c, source);
    usedOverlays.add(rel);
    const overlay = overlays.get(rel);
    return renderMarkdown(renderSlots(text, source, fs.readFileSync(overlay, "utf8"), toPosix(path.relative(root, overlay))), c, source);
  };

  for (const kind of ["commands", "agents"]) {
    for (const abs of listFiles(fs, path.join(jig, kind))) {
      if (path.dirname(abs) === path.join(jig, kind) && abs.endsWith(".md")) add(abs, path.join(".claude", kind, path.basename(abs)), renderDoc);
    }
  }

  const factory = !off(configValue(ctx.config, "factory.policy"));
  if (factory) {
    for (const abs of listFiles(fs, path.join(jig, "roles"))) {
      if (path.dirname(abs) === path.join(jig, "roles") && abs.endsWith(".md")) add(abs, path.join(".jig", "roles", path.basename(abs)), renderDoc);
    }
  }

  const skillsDir = path.join(jig, "skills");
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      ownedDirs.push(toPosix(path.join(".claude", "skills", entry.name)));
      for (const abs of listFiles(fs, path.join(skillsDir, entry.name))) {
        const rel = path.relative(skillsDir, abs);
        add(abs, path.join(".claude", "skills", rel), path.basename(abs) === "SKILL.md" ? renderDoc : null);
      }
    }
  }
  for (const rel of overlays.keys()) {
    if (usedOverlays.has(rel)) continue;
    if (!factory && rel.startsWith("roles/")) errors.push(`${overlayDir}/${rel}: roles render only while factory.policy is set`);
    else errors.push(`${overlayDir}/${rel}: no jig source renders it (jig/${rel} is not a command, an agent, a role or a skill's SKILL.md)`);
  }

  const templates = listFiles(fs, path.join(jig, "ci")).filter(abs => /\.ya?ml$/.test(abs) && path.dirname(abs) === path.join(jig, "ci"));
  if (templates.length) {
    const reserved = typeof outputDir === "string" && /^(?:\.|\.claude|\.jig|jig)(?:\/|$)/.test(toPosix(path.normalize(outputDir)));
    if (typeof outputDir !== "string" || !safeRelative(outputDir) || reserved) {
      errors.push(`${CONFIG_PATH}: ci.outputDir must be a relative directory inside the repository, outside .claude/, .jig/ and jig/`);
    }
    else for (const abs of templates) if (!switchedOff(fs.readFileSync(abs, "utf8"), ctx.config)) add(abs, path.join(outputDir, path.basename(abs)), renderWorkflow);
  }

  const seen = new Map();
  for (const e of entries) {
    if (seen.has(e.target)) errors.push(`${e.target}: generated from both ${seen.get(e.target)} and ${e.source}`);
    seen.set(e.target, e.source);
  }
  if (errors.length) throw new Error(errors.join("\n"));
  return { entries, ownedDirs };
}

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);

/** True for a settings hook entry sync-jig generated from jig/hooks/hooks.json. */
export function ownsHook(hook) {
  return typeof hook?.command === "string" && (hook.command.includes(`${VENDORED_HOOK_ROOT}/`) || hook.command.includes(LEGACY_HOOK_ROOT));
}

function vendorHook(hook) {
  return typeof hook?.command === "string" ? { ...hook, command: hook.command.split(PLUGIN_ROOT).join(VENDORED_HOOK_ROOT) } : { ...hook };
}

/** `settings` with jig's hook entries replaced by `pluginHooks` (the `hooks` object of jig/hooks/hooks.json). */
export function mergeSettings(settings, pluginHooks) {
  const merged = { ...settings };
  const hooks = isObject(settings.hooks) ? { ...settings.hooks } : {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = [];
    for (const group of groups) {
      if (!isObject(group) || !Array.isArray(group.hooks) || !group.hooks.some(ownsHook)) kept.push(group);
      else {
        const rest = group.hooks.filter(h => !ownsHook(h));
        if (rest.length) kept.push({ ...group, hooks: rest });
      }
    }
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  for (const [event, groups] of Object.entries(pluginHooks)) {
    const vendored = groups.map(g => ({ ...g, hooks: g.hooks.map(vendorHook) }));
    hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []), ...vendored];
  }
  if (Object.keys(hooks).length || isObject(settings.hooks)) merged.hooks = hooks;
  return merged;
}

/** The settings file a sync would leave, or null when it already matches (compared as JSON, not bytes). */
export function planSettings(root, { fs = nodeFs } = {}) {
  const hooksAbs = path.join(root, HOOKS_PATH);
  const settingsAbs = path.join(root, SETTINGS_PATH);
  let pluginHooks = {};
  if (fs.existsSync(hooksAbs)) {
    const parsed = readJson(fs, root, HOOKS_PATH);
    const valid = isObject(parsed?.hooks) && Object.values(parsed.hooks).every(gs => Array.isArray(gs) && gs.every(g => isObject(g) && Array.isArray(g.hooks) && g.hooks.every(isObject)));
    if (!valid) throw new Error(`${HOOKS_PATH}: expected { "hooks": { "<Event>": [ { "hooks": [ … ] } ] } }`);
    pluginHooks = parsed.hooks;
  }
  const exists = fs.existsSync(settingsAbs);
  if (!exists && !Object.keys(pluginHooks).length) return null;
  const current = exists ? readJson(fs, root, SETTINGS_PATH) : {};
  if (!isObject(current)) throw new Error(`${SETTINGS_PATH} is not a JSON object`);
  const merged = mergeSettings(current, pluginHooks);
  if (exists && JSON.stringify(merged) === JSON.stringify(current)) return null;
  return `${JSON.stringify(merged, null, 2)}\n`;
}

const sha256 = buf => crypto.createHash("sha256").update(buf).digest("hex");

/** `{ paths, hashes }`: the paths the previous sync generated, and the sha256 it recorded for each (if any). */
function readManifest(fs, root) {
  const abs = path.join(root, MANIFEST_PATH);
  if (!fs.existsSync(abs)) return { paths: [], hashes: new Map() };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(abs, "utf8"));
  } catch (err) {
    throw new Error(`${MANIFEST_PATH} is not valid JSON: ${err.message}`);
  }
  const generated = Array.isArray(parsed?.generated) ? parsed.generated : [];
  const recorded = isObject(parsed?.sha256) ? parsed.sha256 : {};
  const hashes = new Map();
  for (const [rel, hash] of Object.entries(recorded)) {
    if (safeRelative(rel) && typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)) hashes.set(toPosix(path.normalize(rel)), hash);
  }
  return { paths: generated.filter(safeRelative).map(rel => toPosix(path.normalize(rel))), hashes };
}

export function manifestContent(entries) {
  const sorted = [...entries].sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
  const unmarked = sorted.filter(e => !isGenerated(e.content.toString("utf8")));
  return `${JSON.stringify({ generated: sorted.map(e => e.target), sha256: Object.fromEntries(unmarked.map(e => [e.target, sha256(e.content)])) }, null, 2)}\n`;
}

const CHECK_MODE = process.platform !== "win32";

const isSymlink = (fs, abs) => {
  try {
    return fs.lstatSync(abs).isSymbolicLink();
  } catch {
    return false;
  }
};

/** True when `rel` is a symlink, or its nearest existing directory resolves outside `root`. */
function linked(fs, root, rel) {
  const abs = path.join(root, rel);
  if (isSymlink(fs, abs)) return true;
  let dir = path.dirname(abs);
  while (!fs.existsSync(dir) && dir !== path.dirname(dir)) dir = path.dirname(dir);
  try {
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(dir);
    return real !== realRoot && !real.startsWith(realRoot + path.sep);
  } catch {
    return true;
  }
}

/** `rel` in the letter case the disk holds it, which a case-insensitive disk may not share with `rel`; else `rel` itself. */
function onDisk(fs, root, rel) {
  const parts = [];
  for (const part of rel.split("/")) {
    let names;
    try {
      names = fs.readdirSync(path.join(root, ...parts));
    } catch {
      return rel;
    }
    const name = names.includes(part) ? part : names.find(n => n.toLowerCase() === part.toLowerCase());
    if (name === undefined) return rel;
    parts.push(name);
  }
  return parts.join("/");
}

/**
 * What a sync would do, without doing it. A path is sync-jig's when it carries the generated header, or when the
 * previous manifest recorded a hash its content still matches (byte-for-byte copies carry no header, and a file moved
 * back into the overlay at the same path no longer matches). A stale path of ours is removed; anything else is refused
 * (a stray file in a vendored skill directory, a hand-written file at a generated target, a symlink) or kept (a manifest entry not ours).
 */
export function analyze(root, { fs = nodeFs } = {}) {
  const { entries, ownedDirs } = plan(root, { fs });
  const prior = readManifest(fs, root);
  const previous = new Set(prior.paths);
  const ours = (rel, buf) => isGenerated(buf.toString("utf8")) || (previous.has(rel) && prior.hashes.get(rel) === sha256(buf));
  const expected = new Set(entries.map(e => e.target));
  const candidates = new Map();
  const nominate = (rel, ...names) => candidates.set(rel, new Set([...(candidates.get(rel) ?? []), rel, ...names]));
  for (const rel of previous) if (!expected.has(rel)) nominate(rel);
  const writes = [];
  const removals = [];
  const refusals = [];
  const kept = [];

  for (const e of entries) {
    const abs = path.join(root, e.target);
    if (linked(fs, root, e.target)) {
      refusals.push({ rel: e.target, reason: `refusing to write ${e.target}: it is a symlink, or under one that leaves the repository (delete it first)` });
      continue;
    }
    if (!fs.existsSync(abs)) {
      writes.push(e);
      continue;
    }
    const current = fs.readFileSync(abs);
    const held = onDisk(fs, root, e.target);
    if (!ours(held, current) && !ours(e.target, current) && !(held === e.target && current.equals(e.content))) {
      const named = held === e.target ? e.target : `${e.target} (on disk as ${held})`;
      refusals.push({ rel: e.target, reason: `refusing to overwrite ${named}: it is not a sync-jig output, or it changed since sync-jig wrote it (move it into jig/ or delete it first)` });
    } else if (held !== e.target) {
      writes.push(e);
      nominate(held, e.target);
    } else if (!current.equals(e.content) || (CHECK_MODE && (fs.statSync(abs).mode & 0o111 ? 0o755 : 0o644) !== e.mode)) writes.push(e);
  }

  for (const dir of ownedDirs) {
    for (const abs of listFiles(fs, path.join(root, dir))) {
      const rel = toPosix(path.relative(root, abs));
      if (!expected.has(rel)) nominate(rel);
    }
  }
  const onDiskNames = new Map();
  for (const [listed, names] of candidates) {
    const rel = fs.existsSync(path.join(root, listed)) ? onDisk(fs, root, listed) : listed;
    if (!expected.has(rel)) onDiskNames.set(rel, new Set([...(onDiskNames.get(rel) ?? []), rel, ...names]));
  }
  for (const rel of [...onDiskNames.keys()].sort()) {
    const names = [...onDiskNames.get(rel)];
    const abs = path.join(root, rel);
    if (linked(fs, root, rel)) {
      kept.push(rel);
      continue;
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const protectedPath = /^(?:jig|\.jig)\//.test(rel);
    const buf = fs.readFileSync(abs);
    const owned = names.some(name => ours(name, buf));
    if (owned && !protectedPath) removals.push(rel);
    else if (names.some(name => previous.has(name))) kept.push(rel);
    else refusals.push({ rel, reason: `refusing to delete ${rel}: it is not a sync-jig output inside a vendored directory (move it into jig/ or delete it first)` });
  }

  const manifest = manifestContent(entries);
  const manifestAbs = path.join(root, MANIFEST_PATH);
  const manifestChanged = !fs.existsSync(manifestAbs) || fs.readFileSync(manifestAbs, "utf8") !== manifest;
  const settings = planSettings(root, { fs });
  for (const [rel, changed] of [[MANIFEST_PATH, manifestChanged], [SETTINGS_PATH, settings !== null]]) {
    if (changed && linked(fs, root, rel)) refusals.push({ rel, reason: `refusing to write ${rel}: it is a symlink, or under one that leaves the repository (delete it first)` });
  }
  return { writes, removals, refusals, kept, manifest, manifestChanged, settings };
}

/** Paths that differ from what a sync would write, in sorted order. */
export function drift(root, { fs = nodeFs } = {}) {
  const a = analyze(root, { fs });
  const drifted = new Set([...a.writes.map(e => e.target), ...a.removals, ...a.refusals.map(r => r.rel)]);
  if (a.manifestChanged) drifted.add(MANIFEST_PATH);
  if (a.settings !== null) drifted.add(SETTINGS_PATH);
  return [...drifted].sort();
}

function removeEmptyParents(fs, root, rel) {
  let dir = path.dirname(path.join(root, rel));
  while (dir.startsWith(root + path.sep) && dir !== root) {
    if (fs.readdirSync(dir).length) return;
    fs.rmdirSync(dir);
    dir = path.dirname(dir);
  }
}

function settleCase(fs, root, dir) {
  const parts = dir.split("/");
  for (let k = 1; k <= parts.length && dir !== "."; k++) {
    const rel = parts.slice(0, k).join("/");
    if (!fs.existsSync(path.join(root, rel))) return;
    const disk = onDisk(fs, root, rel);
    if (disk !== rel) fs.renameSync(path.join(root, disk), path.join(root, rel));
  }
}

/** Removes outputs sync-jig no longer owns, then writes every generated file; refuses before touching anything. */
export function sync(root, { fs = nodeFs } = {}) {
  const a = analyze(root, { fs });
  if (a.refusals.length) throw new Error(a.refusals.map(r => r.reason).join("\n"));
  for (const rel of a.removals) {
    fs.rmSync(path.join(root, rel));
    removeEmptyParents(fs, root, rel);
  }
  for (const e of a.writes) {
    const abs = path.join(root, e.target);
    settleCase(fs, root, path.posix.dirname(e.target));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, e.content);
    if (CHECK_MODE) fs.chmodSync(abs, e.mode);
  }
  if (a.manifestChanged) {
    const manifestAbs = path.join(root, MANIFEST_PATH);
    fs.mkdirSync(path.dirname(manifestAbs), { recursive: true });
    fs.writeFileSync(manifestAbs, a.manifest);
  }
  if (a.settings !== null) {
    const settingsAbs = path.join(root, SETTINGS_PATH);
    fs.mkdirSync(path.dirname(settingsAbs), { recursive: true });
    fs.writeFileSync(settingsAbs, a.settings);
  }
  return {
    written: [...a.writes.map(e => e.target), ...(a.manifestChanged ? [MANIFEST_PATH] : []), ...(a.settings !== null ? [SETTINGS_PATH] : [])],
    removed: a.removals,
    kept: a.kept,
  };
}

export function parseArgs(argv) {
  const opts = { check: false, verdict: false, root: process.cwd() };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === "--check") opts.check = true;
    else if (a === "--format=verdict") opts.verdict = true;
    else if (a === "--root") {
      const value = argv[++k];
      if (!value || value.startsWith("--")) throw new Error(`${a} needs a value`);
      opts.root = path.resolve(value);
    } else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

export function main(argv, out = { log: console.log, err: console.error }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    out.err(`sync-jig: ${err.message}`);
    return 2;
  }
  try {
    if (opts.check) {
      const drifted = drift(opts.root);
      for (const rel of drifted) out.err(`drift: ${rel}`);
      if (opts.verdict) out.log(drifted.length ? "SYNC_DRIFT" : "SYNC_OK");
      else out.log(drifted.length ? `sync-jig: ${drifted.length} path(s) drifted — run npm run sync:jig` : "sync-jig: in sync");
      return drifted.length ? 1 : 0;
    }
    const { written, removed, kept } = sync(opts.root);
    for (const rel of written) out.log(`wrote ${rel}`);
    for (const rel of removed) out.log(`removed ${rel}`);
    for (const rel of kept) out.err(`kept ${rel}: listed in ${MANIFEST_PATH} but not a sync-jig output; dropped from the manifest`);
    out.log(`sync-jig: ${written.length} written, ${removed.length} removed`);
    return 0;
  } catch (err) {
    out.err(`sync-jig: ${err.message}`);
    if (opts.verdict) out.log("SYNC_ERROR");
    return 2;
  }
}

const invokedPath = () => {
  try {
    return nodeFs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(process.argv[1]);
  }
};
if (process.argv[1] && import.meta.url === pathToFileURL(invokedPath()).href) {
  process.exitCode = main(process.argv.slice(2));
}
