#!/usr/bin/env node
/**
 * Reads a usage-limit stop from a `claude -p` result — zero dependencies, node built-ins only.
 *
 *   node jig/bin/usage-limit.mjs (--result <file> | --text <message>) [--now <ISO time>] [--format=json]
 *
 * A result is limited when its `api_error` is `usage_limit_reached` or its message says "You've hit your … limit".
 * The reset is read only from a message ending `resets <h>[:<mm>]<am|pm> (UTC)`: it is the next occurrence of that
 * time after now, and `wait_s` is the reset minus now, in seconds. A date, a weekday, another zone or any other shape
 * gives `reset_at: null`.
 *
 * Prints `{"limited", "kind": "session"|"weekly"|"unknown"|null, "reset_at", "wait_s"}`.
 *
 * Exit codes: 0 printed, 1 usage error, 2 the result file cannot be read.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const LIMIT_ERROR = "usage_limit_reached";

const LIMIT_MESSAGE = /\byou(?:'|’)ve hit your\b[^\n]*?\blimit\b/i;
const KIND = /\b(session|weekly) limit\b/i;
const RESET_TAIL = /(?:^|\s)resets\s+([^\n]*?)\s*$/;
const RESET = /^(\d{1,2})(?::([0-5]\d))?(am|pm) \(([^()\s]+)\)$/i;
const DAY_S = 86400;

/** The next UTC time after `now` named by the message's `resets …` tail, or null when the tail is not exactly that shape. */
export function resetAt(text, now) {
  const tail = RESET_TAIL.exec(typeof text === "string" ? text : "");
  const m = tail && RESET.exec(tail[1]);
  if (!m || m[4] !== "UTC") return null;
  const hour = Number(m[1]);
  if (hour < 1 || hour > 12) return null;
  const h24 = (hour % 12) + (m[3].toLowerCase() === "pm" ? 12 : 0);
  const nowS = Math.floor(now.getTime() / 1000);
  const dayStart = nowS - (((nowS % DAY_S) + DAY_S) % DAY_S);
  let at = dayStart + h24 * 3600 + Number(m[2] ?? 0) * 60;
  if (at <= nowS) at += DAY_S;
  return new Date(at * 1000);
}

const iso = d => d.toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * `{ limited, kind, reset_at, wait_s }` for a result's `api_error` and message at `now`.
 * @param {{ apiError?: string | null, text?: string }} [input]
 * @param {Date} [now]
 */
export function usageLimit({ apiError = null, text = "" } = {}, now = new Date()) {
  const message = typeof text === "string" ? text : "";
  const limited = apiError === LIMIT_ERROR || LIMIT_MESSAGE.test(message);
  if (!limited) return { limited: false, kind: null, reset_at: null, wait_s: null };
  const kind = KIND.exec(message)?.[1].toLowerCase() ?? "unknown";
  const reset = resetAt(message, now);
  if (!reset) return { limited: true, kind, reset_at: null, wait_s: null };
  return { limited: true, kind, reset_at: iso(reset), wait_s: Math.floor(reset.getTime() / 1000) - Math.floor(now.getTime() / 1000) };
}

function parseArgs(argv) {
  const opts = { result: null, text: null, now: null, format: "json" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf("=");
    const flag = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
    if (!["--result", "--text", "--now", "--format"].includes(flag)) throw new Error(`unknown argument ${a}`);
    const value = eq > 0 && flag !== a ? a.slice(eq + 1) : argv[++i];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    opts[flag.slice(2)] = value;
  }
  if ((opts.result === null) === (opts.text === null)) throw new Error("give exactly one of --result <file> and --text <message>");
  if (opts.format !== "json") throw new Error(`--format must be json (got ${JSON.stringify(opts.format)})`);
  if (opts.now !== null) {
    const d = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(opts.now) ? new Date(opts.now) : null;
    if (!d || Number.isNaN(d.getTime())) throw new Error(`--now must be an ISO time with a zone (got ${JSON.stringify(opts.now.slice(0, 60))})`);
    opts.now = d;
  }
  return opts;
}

export function main(argv, { out = console.log, err = console.error } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`usage-limit: ${e.message}`);
    return 1;
  }
  let input = { text: opts.text };
  if (opts.result !== null) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(opts.result, "utf8"));
    } catch (e) {
      err(`usage-limit: cannot read ${opts.result}: ${e.message}`);
      return 2;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      err(`usage-limit: ${opts.result} is not a JSON object`);
      return 2;
    }
    input = { apiError: parsed.api_error ?? null, text: typeof parsed.result === "string" ? parsed.result : "" };
  }
  out(JSON.stringify(usageLimit(input, opts.now ?? new Date())));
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
