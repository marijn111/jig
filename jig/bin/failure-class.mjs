#!/usr/bin/env node
/**
 * Classes a step that did not finish — zero dependencies, node built-ins only.
 *
 *   node jig/bin/failure-class.mjs [--conclusion <text>] [--record <file>] [--fragment] [--artifact] [--log <file>]
 *     [--format=verdict|json]
 *
 * --conclusion is the step's result as integrate reads it from the workflow run's jobs (`worker: failure` when only
 * the worker job failed). An absent --record, --fragment, --artifact or --log means the step left no record, no
 * escalation fragment, no `anvil-step-<N>` artifact or no readable job log. Classes, checked in this order:
 *   limited  the record's `termination.decision` is `limited` (the driver stopped at a usage limit).
 *   real     the record's `termination.decision` is `blocked`, or the worker left an escalation fragment.
 *   infra    the runner died: the conclusion is `worker: failure`, with no record, no fragment and no artifact,
 *            and one of the log's last 40 lines starts with `##[error]The runner has received a shutdown signal.`
 *            once its timestamp prefix and ANSI escape sequences are stripped.
 *   unknown  anything else: a timeout, a cancel, an unreadable record or log, a death that logs no shutdown line.
 *
 * Prints the class (`verdict`, the default) or `{"class", "conclusion", "record", "fragment", "artifact", "log",
 * "shutdown"}` (`json`).
 *
 * Exit codes: 0 printed, 1 usage error.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const RUNNER_DEATH = "worker: failure";
export const SHUTDOWN_LINE = "##[error]The runner has received a shutdown signal.";
export const TAIL_LINES = 40;
const MAX_LOG_BYTES = 256 * 1024;
const FORMATS = ["verdict", "json"];

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;
// CSI sequences (colours, cursor moves) and the two-byte ESC forms.
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

/** The last `count` lines of a log, each without its ANSI escape sequences and timestamp prefix. */
export function logTail(text, count = TAIL_LINES) {
  const lines = String(text ?? "").replace(/^\uFEFF/, "").replace(/(?:\r?\n)+$/, "").split(/\r?\n/);
  return lines.slice(-count).map(l => l.replace(ANSI, "").replace(TIMESTAMP, ""));
}

/** True when one of the log's last 40 lines starts with the runner's shutdown line. */
export function shutdownSeen(text) {
  return typeof text === "string" && logTail(text).some(l => l.startsWith(SHUTDOWN_LINE));
}

/** The log's text, at most its last 256 KiB, or null when `file` is not a readable regular file. */
export function readLog(file) {
  let fd;
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, MAX_LOG_BYTES);
    const buf = Buffer.alloc(length);
    const read = fs.readSync(fd, buf, 0, length, size - length);
    return buf.subarray(0, read).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * The class of a step that did not finish.
 * @param {{ conclusion?: string | null, record?: any, fragment?: boolean, artifact?: boolean, log?: string | null }} signs
 *   `record` is the parsed record, `{}` for one that exists but cannot be read, or null for none; `log` the job
 *   log's text, or null when there is none or it cannot be read.
 */
export function failureClass({ conclusion = null, record = null, fragment = false, artifact = false, log = null } = {}) {
  const decision = record && typeof record === "object" ? record.termination?.decision : undefined;
  if (decision === "limited") return "limited";
  if (decision === "blocked" || fragment) return "real";
  if (String(conclusion ?? "").trim() === RUNNER_DEATH && !record && !artifact && shutdownSeen(log)) return "infra";
  return "unknown";
}

function parseArgs(argv) {
  const opts = { conclusion: null, record: null, fragment: false, artifact: false, log: null, format: "verdict" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--fragment" || a === "--artifact") {
      opts[a.slice(2)] = true;
      continue;
    }
    if (a.startsWith("--format=")) {
      opts.format = a.slice("--format=".length);
      if (!FORMATS.includes(opts.format)) throw new Error(`unknown format: ${opts.format} (expected ${FORMATS.join("|")})`);
      continue;
    }
    if (!["--conclusion", "--record", "--log"].includes(a)) throw new Error(`unknown argument ${a}`);
    if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Error(`${a} needs a value`);
    opts[a.slice(2)] = argv[++i];
  }
  return opts;
}

function readRecord(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function main(argv, { out = console.log, err = console.error } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`failure-class: ${e.message}`);
    return 1;
  }
  const record = opts.record === null ? null : readRecord(opts.record);
  const log = opts.log === null ? null : readLog(opts.log);
  const cls = failureClass({ conclusion: opts.conclusion, record, fragment: opts.fragment, artifact: opts.artifact, log });
  if (opts.format === "verdict") out(cls);
  else out(JSON.stringify({ class: cls, conclusion: opts.conclusion, record: record !== null, fragment: opts.fragment, artifact: opts.artifact, log: log !== null, shutdown: shutdownSeen(log) }));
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
