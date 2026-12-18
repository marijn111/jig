#!/usr/bin/env node
/**
 * The merge=union line for the project's memory directory, read from a trusted ref — zero dependencies, node built-ins only.
 *
 *   node jig/bin/memory-union.mjs --ref <ref> [--root <dir>]
 *
 * Reads `memory.dir` from `jig.config.json` as committed at `<ref>`, never from the working tree, which a worker can
 * change. A missing key or a ref without the file gives the default; `null` turns the union off; a value that is not a
 * normalized relative directory, or that covers git, CI, jig or agent-instruction paths, is refused with a warning.
 * Prints `<dir>/** merge=union`, or nothing.
 *
 * Exit codes: 0 printed or nothing to print, 1 usage error, 2 the ref cannot be read.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CONFIG_PATH, DEFAULTS, MEMORY_DIR_REFUSED, SAFE_PATH, isNormal, lookup } from "./config-check.mjs";

const REF = /^(?!-)[^\s:\0]{1,256}$/;
const REGULAR = new Set(["100644", "100755"]);

function git(root, args) {
  const res = spawnSync("git", ["--no-replace-objects", ...args], { cwd: root, encoding: "utf8", maxBuffer: 1 << 24 });
  return { code: res.status ?? 1, raw: res.stdout ?? "", out: (res.stdout ?? "").trim(), err: (res.stderr ?? "").trim() || res.error?.message || "" };
}

/** Why `dir` cannot be a union directory, or null when it can. */
export function memoryDirProblem(dir) {
  if (typeof dir !== "string") return `is ${dir === null ? "null" : typeof dir}, not a string`;
  if (!SAFE_PATH.test(dir) || !isNormal(dir)) return "is not a normalized relative path (letters, digits, . _ / - only)";
  if (MEMORY_DIR_REFUSED.test(dir)) return "covers git, CI, jig or agent-instruction paths";
  return null;
}

/** `{ dir, problem, unreadable }`: the validated memory directory at `ref`, or null with why. Never throws. */
export function readMemoryDir(root, ref) {
  const none = (problem, unreadable = false) => ({ dir: null, problem, unreadable });
  if (typeof ref !== "string" || !REF.test(ref)) return none(`the ref ${JSON.stringify(String(ref)).slice(0, 80)} is not a plain ref`, true);
  const sha = git(root, ["rev-parse", "-q", "--verify", "--end-of-options", `${ref}^{commit}`]);
  if (sha.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha.out)) return none(`${ref} is not a readable commit`, true);
  const listed = git(root, ["ls-tree", "--full-tree", "-z", sha.out, "--", CONFIG_PATH]);
  if (listed.code !== 0) return none(`the tree of ${ref} cannot be listed`, true);
  const entry = /^(\d+) (\w+) ([0-9a-f]+)\t/.exec(listed.raw.split("\0")[0] ?? "");
  let value;
  if (!entry) value = undefined;
  else {
    if (entry[2] !== "blob" || !REGULAR.has(entry[1])) return none(`${CONFIG_PATH} at ${ref} is not a regular file`);
    const blob = git(root, ["cat-file", "blob", entry[3]]);
    if (blob.code !== 0) return none(`${CONFIG_PATH} at ${ref} cannot be read`, true);
    let config;
    try {
      config = JSON.parse(blob.raw);
    } catch {
      return none(`${CONFIG_PATH} at ${ref} is not valid JSON`);
    }
    if (config === null || typeof config !== "object" || Array.isArray(config)) return none(`${CONFIG_PATH} at ${ref} is not a JSON object`);
    value = lookup(config, "memory.dir");
  }
  if (value === undefined) value = DEFAULTS["memory.dir"];
  if (value === null) return none(null);
  const problem = memoryDirProblem(value);
  return problem ? none(`memory.dir ${JSON.stringify(value).slice(0, 80)} at ${ref} ${problem}`) : { dir: value, problem: null, unreadable: false };
}

/** The memory directory to union at `ref`, or null; a refused value or an unreadable ref goes to `warn`. */
export function memoryUnionDir(root, ref, { warn = s => console.error(`memory-union: ${s}`) } = {}) {
  const { dir, problem } = readMemoryDir(root, ref);
  if (problem) warn(problem);
  return dir;
}

export const unionLine = dir => `${dir}/** merge=union`;

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function attrSourceArgs(root, sha) {
  const source = typeof sha === "string" && OID.test(sha) ? sha : git(root, ["hash-object", "-t", "tree", "/dev/null"]).out;
  return ["--no-replace-objects", `--attr-source=${source}`, "-c", "core.attributesFile=/dev/null", "-c", "merge.default=text"];
}

/** True when `file` sits under `dir`, matched literally. */
export const underDir = (dir, file) => typeof dir === "string" && dir !== "" && file.startsWith(`${dir}/`);

function parseArgs(argv) {
  const opts = { root: process.cwd(), ref: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a !== "--ref" && a !== "--root") throw new Error(`unknown argument ${a}`);
    const value = argv[++i];
    if (value === undefined || value === "") throw new Error(`${a} needs a value`);
    if (a === "--ref") {
      if (value.startsWith("-")) throw new Error(`--ref must not start with "-" (got ${JSON.stringify(value.slice(0, 40))})`);
      opts.ref = value;
    } else opts.root = path.resolve(value);
  }
  if (!opts.ref) throw new Error("usage: memory-union.mjs --ref <ref> [--root <dir>]");
  return opts;
}

export function main(argv, { out = console.log, err = console.error } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`memory-union: ${e.message}`);
    return 1;
  }
  const { dir, problem, unreadable } = readMemoryDir(opts.root, opts.ref);
  if (problem) err(`memory-union: ${problem}`);
  if (unreadable) return 2;
  if (dir) out(unionLine(dir));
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
