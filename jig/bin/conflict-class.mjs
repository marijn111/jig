#!/usr/bin/env node
/**
 * Classes a three-way text conflict — zero dependencies, node built-ins and git only.
 *
 *   node jig/bin/conflict-class.mjs [--base <file>] --ours <file> --theirs <file> [--format=verdict|json]
 *
 * Runs `git merge-file -p --diff3` on temporary copies of the three files and prints:
 *   ADDITIONS  there is a base (--base names a file), no side holds a NUL byte, the merge has at least one conflict
 *              block, every block's base section is empty, and no line holding a letter or digit appears, once
 *              trimmed, on both sides (in any of the blocks; a blank line or a `});` both sides end with does not
 *              count).
 *   OTHER      anything else: add/add, a change on either side, a line both sides added, binary content, no
 *              conflict at all, or a merge git could not run.
 * The bytes are compared as given (a byte-order mark on one side only is a change to line 1). integrate.mjs unions a
 * worker merge's conflicted file only when it classes ADDITIONS, and writes `additionsUnion`: every block's ours lines
 * then its theirs lines, from the same diff3 output, so what is written is what was classed.
 *
 * Prints the class (`verdict`, the default) or `{"class", "blocks"}` (`json`).
 *
 * Exit codes: 0 printed, 1 usage error, 2 a file cannot be read.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const FORMATS = ["verdict", "json"];
const MEANINGFUL = /[\p{L}\p{N}]/u;
const MARKER_RUN = /^([<|=>])\1*/;

/** A marker size longer than every run of `<`, `|`, `=` or `>` that opens a line in any input, so no content line reads as a marker. */
function markerSize(texts) {
  let longest = 0;
  for (const text of texts) {
    for (const line of text.split("\n")) longest = Math.max(longest, MARKER_RUN.exec(line)?.[0].length ?? 0);
  }
  return Math.max(7, longest + 1);
}

/**
 * `git merge-file --diff3` output read back: `{ blocks, union }`, its conflict blocks as `{ ours, base, theirs }` line
 * lists and the text with each block replaced by its ours lines then its theirs lines, or null when it does not parse.
 */
export function parseMerge(merged, size) {
  const open = `${"<".repeat(size)} ours`;
  const mid = `${"|".repeat(size)} base`;
  const sep = "=".repeat(size);
  const close = `${">".repeat(size)} theirs`;
  const blocks = [];
  const out = [];
  let block = null;
  let section = null;
  for (const raw of merged.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line === open) {
      if (block) return null;
      block = { ours: [], base: [], theirs: [] };
      section = "ours";
    } else if (line === mid) {
      if (section !== "ours") return null;
      section = "base";
    } else if (line === sep) {
      if (section !== "base") return null;
      section = "theirs";
    } else if (line === close) {
      if (section !== "theirs") return null;
      blocks.push(block);
      out.push(...block.ours, ...block.theirs);
      block = null;
      section = null;
    } else if (block) block[section].push(raw);
    else out.push(raw);
  }
  return block ? null : { blocks, union: out.join("\n") };
}

/**
 * The class of a conflict between `ours` and `theirs` over `base` (null when there is none): `ADDITIONS` or `OTHER`.
 * @param {{ base: string | Buffer | null, ours: string | Buffer, theirs: string | Buffer }} sides
 */
export function conflictClass(sides) {
  return classify(sides).class;
}

/**
 * The union of an ADDITIONS conflict, built from the very blocks it was classed on (each block's ours lines, then its
 * theirs lines, every other line as the merge left it), or null when the conflict is not ADDITIONS.
 * @param {{ base: string | Buffer | null, ours: string | Buffer, theirs: string | Buffer }} sides
 */
export function additionsUnion(sides) {
  const verdict = classify(sides);
  return verdict.class === "ADDITIONS" ? verdict.union : null;
}

function classify({ base, ours, theirs }) {
  const other = (blocks = 0) => ({ class: "OTHER", blocks, union: null });
  if ([base, ours, theirs].some(s => s === null || s === undefined)) return other();
  const bufs = [ours, base, theirs].map(b => (Buffer.isBuffer(b) ? b : Buffer.from(String(b), "utf8")));
  if (bufs.some(b => b.includes(0))) return other();
  const size = markerSize(bufs.map(b => b.toString("utf8")));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jig-conflict-"));
  let output;
  try {
    const files = ["ours", "base", "theirs"].map(n => path.join(tmp, n));
    files.forEach((f, i) => fs.writeFileSync(f, bufs[i]));
    const r = spawnSync("git", ["merge-file", "-p", "--diff3", `--marker-size=${size}`, "-L", "ours", "-L", "base", "-L", "theirs", ...files], { encoding: "utf8", maxBuffer: 1 << 28 });
    if (r.error || r.status === null || r.status < 1 || r.status > 127) return other();
    output = r.stdout;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const parsed = parseMerge(output, size);
  if (!parsed || !parsed.blocks.length) return other();
  const { blocks } = parsed;
  const key = l => l.replace(/\r$/, "").trim();
  const mine = new Set(blocks.flatMap(b => b.ours.map(key)).filter(l => MEANINGFUL.test(l)));
  if (blocks.some(b => b.base.length) || blocks.some(b => b.theirs.map(key).some(l => mine.has(l)))) return other(blocks.length);
  return { class: "ADDITIONS", blocks: blocks.length, union: parsed.union };
}

function parseArgs(argv) {
  const opts = { base: null, ours: null, theirs: null, format: "verdict" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--format=")) {
      opts.format = a.slice("--format=".length);
      if (!FORMATS.includes(opts.format)) throw new Error(`unknown format: ${opts.format} (expected ${FORMATS.join("|")})`);
      continue;
    }
    if (!["--base", "--ours", "--theirs"].includes(a)) throw new Error(`unknown argument ${a}`);
    if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Error(`${a} needs a value`);
    opts[a.slice(2)] = argv[++i];
  }
  if (opts.ours === null || opts.theirs === null) throw new Error("usage: conflict-class.mjs [--base <file>] --ours <file> --theirs <file> [--format=verdict|json]");
  return opts;
}

export function main(argv, { out = console.log, err = console.error } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`conflict-class: ${e.message}`);
    return 1;
  }
  const sides = {};
  for (const side of ["base", "ours", "theirs"]) {
    if (opts[side] === null) {
      sides[side] = null;
      continue;
    }
    try {
      sides[side] = fs.readFileSync(opts[side]);
    } catch (e) {
      err(`conflict-class: cannot read --${side} ${opts[side]}: ${e.code ?? e.message}`);
      return 2;
    }
  }
  const verdict = classify(sides);
  out(opts.format === "verdict" ? verdict.class : JSON.stringify({ class: verdict.class, blocks: verdict.blocks }));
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
