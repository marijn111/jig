#!/usr/bin/env node
/**
 * Per-turn usage from a Claude Code session transcript — zero dependencies, node built-ins only.
 *
 *   node jig/bin/session-digest.mjs <transcript.jsonl> [--sidechain] [--out <file>]
 *
 * A transcript writes one entry per content block, each repeating the message's `message.id`, so a turn is one
 * distinct id of the main thread's assistant entries; its usage comes from the id's last entry. `<synthetic>`
 * entries and sidechain entries are not turns; `--sidechain`, for a subagent's `agent-*.jsonl`, reads only the
 * sidechain's. Tool results are reported by tool name and byte length, never by content. Unparseable lines are
 * counted, not fatal.
 *
 * Exit codes: 0 digest written, 1 usage error, 2 transcript unreadable or with no entry.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SYNTHETIC = "<synthetic>";
const LARGEST_RESULTS = 5;

const count = n => (Number.isFinite(n) ? n : 0);
const orNull = n => (Number.isFinite(n) ? n : null);
const mainThread = e => e.isSidechain !== true;
const sidechainOnly = e => e.isSidechain === true;
const blocks = e => (Array.isArray(e.message?.content) ? e.message.content : []);

function resultBytes(content) {
  if (typeof content === "string") return Buffer.byteLength(content);
  if (!Array.isArray(content)) return content == null ? 0 : Buffer.byteLength(JSON.stringify(content));
  return content.reduce((sum, b) => sum + (typeof b?.text === "string" ? Buffer.byteLength(b.text) : Buffer.byteLength(JSON.stringify(b ?? null))), 0);
}

export function parseTranscript(text) {
  const entries = [];
  let skipped = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      entry = null;
    }
    if (entry && typeof entry === "object" && !Array.isArray(entry)) entries.push(entry);
    else skipped++;
  }
  return { entries, skipped };
}

/** The digest of parsed transcript entries (`sidechain`: a subagent's, not the main thread's); `fallbackSession` names a transcript whose entries carry no `sessionId`. */
export function digest(entries, { fallbackSession = "", skipped = 0, sidechain = false } = {}) {
  const thread = sidechain ? sidechainOnly : mainThread;
  const turns = new Map();
  const toolNames = new Map();
  const tools = {};
  const seenToolUses = new Set();
  const results = new Map();
  const compactions = [];
  let session = null;

  for (const e of entries) {
    if (!thread(e)) continue;
    session ??= typeof e.sessionId === "string" && e.sessionId ? e.sessionId : null;
    if (e.type === "system" && e.subtype === "compact_boundary") {
      const m = e.compactMetadata ?? {};
      compactions.push({ trigger: m.trigger ?? null, preTokens: orNull(m.preTokens), postTokens: orNull(m.postTokens) });
      continue;
    }
    if (e.type === "assistant" && e.message && e.message.model !== SYNTHETIC) {
      const id = e.message.id ?? e.uuid;
      if (!id) continue;
      const turn = turns.get(id) ?? { id, model: null, usage: null, tools: [] };
      if (e.message.model) turn.model = e.message.model;
      if (e.message.usage) turn.usage = e.message.usage;
      for (const b of blocks(e)) {
        if (b?.type !== "tool_use" || typeof b.name !== "string") continue;
        if (b.id) {
          toolNames.set(b.id, b.name);
          if (seenToolUses.has(b.id)) continue;
          seenToolUses.add(b.id);
        }
        turn.tools.push(b.name);
        tools[b.name] = (tools[b.name] ?? 0) + 1;
      }
      turns.set(id, turn);
    } else if (e.type === "user") {
      for (const b of blocks(e)) {
        if (b?.type === "tool_result" && b.tool_use_id) results.set(b.tool_use_id, resultBytes(b.content));
      }
    }
  }

  const rows = [...turns.values()].map(t => {
    const u = t.usage ?? {};
    return { id: t.id, model: t.model, prompt: count(u.input_tokens) + count(u.cache_read_input_tokens) + count(u.cache_creation_input_tokens), output: count(u.output_tokens), tools: t.tools };
  });
  const byModel = new Map();
  for (const r of rows) if (r.model) byModel.set(r.model, (byModel.get(r.model) ?? 0) + 1);
  const model = [...byModel].reduce((best, cur) => (best && best[1] >= cur[1] ? best : cur), null)?.[0] ?? null;
  const largest = [...results]
    .map(([id, bytes]) => ({ tool: toolNames.get(id) ?? null, bytes }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, LARGEST_RESULTS);

  return {
    schema: 1,
    session: session ?? (fallbackSession || null),
    model,
    turn_count: rows.length,
    final_prompt: rows.length ? rows[rows.length - 1].prompt : null,
    peak_prompt: rows.length ? Math.max(...rows.map(r => r.prompt)) : null,
    turns: rows,
    compactions,
    tools: { calls: Object.fromEntries(Object.entries(tools).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))), largest_results: largest },
    skipped_lines: skipped,
  };
}

export function parseArgs(argv) {
  const opts = { transcript: null, out: null, sidechain: false };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === "--sidechain") opts.sidechain = true;
    else if (a === "--out") {
      const value = argv[++k];
      if (!value || value.startsWith("--")) throw new Error("--out needs a value");
      opts.out = value;
    } else if (a.startsWith("-")) throw new Error(`unknown argument: ${a}`);
    else if (opts.transcript) throw new Error(`one transcript at a time (got ${opts.transcript} and ${a})`);
    else opts.transcript = a;
  }
  if (!opts.transcript) throw new Error("usage: session-digest.mjs <transcript.jsonl> [--sidechain] [--out <file>]");
  return opts;
}

export function main(argv, out = { log: console.log, err: console.error }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    out.err(`session-digest: ${err.message}`);
    return 1;
  }
  let text;
  try {
    text = fs.readFileSync(opts.transcript, "utf8");
  } catch (err) {
    out.err(`session-digest: cannot read ${opts.transcript}: ${err.code ?? err.message}`);
    return 2;
  }
  const { entries, skipped } = parseTranscript(text);
  if (!entries.length) {
    out.err(`session-digest: ${opts.transcript} has no transcript entry`);
    return 2;
  }
  const body = JSON.stringify(digest(entries, { fallbackSession: path.basename(opts.transcript).replace(/\.jsonl$/, ""), skipped, sidechain: opts.sidechain }), null, 2);
  if (!opts.out) {
    out.log(body);
    return 0;
  }
  try {
    fs.writeFileSync(opts.out, `${body}\n`);
  } catch (err) {
    out.err(`session-digest: cannot write ${opts.out}: ${err.code ?? err.message}`);
    return 1;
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
  process.exitCode = main(process.argv.slice(2));
}
