#!/usr/bin/env node
/**
 * A project's pinned copy of jig — zero dependencies, node built-ins only.
 *
 *   node jig/bin/vendor.mjs check [--root <dir>]
 *   node jig/bin/vendor.mjs update <ref> [--repo <url>] [--root <dir>]
 *
 * check   without `<root>/jig.lock.json` prints VENDOR_NONE. With it, prints VENDOR_OK when `HEAD:jig` is the lock's
 *         `tree` and `git status` lists nothing under `jig/` or the lock, else VENDOR_DRIFT and what to do instead;
 *         VENDOR_ERROR when the lock or the repository cannot be read.
 * update  fetches <ref> from --repo (else the lock's `repo`) into a temporary ref, replaces `jig/` in the index and on
 *         disk with that commit's shipped tree (`git rm -r jig`, `git read-tree --prefix=jig/ -u`; a failed read-tree
 *         restores the old copy from HEAD), writes and stages the lock `{ repo, ref, commit, tree }`, then renders the
 *         project with the new copy's `bin/sync-jig.mjs` when `<root>/jig.config.json` exists. Refuses uncommitted
 *         changes to `jig/` or the lock, and ignored files the new copy would overwrite. Never commits.
 *         The shipped tree is the commit's root tree less the top-level names its package.json lists under
 *         `vendorExclude` and, always, `jig`, `jig.lock.json` and `jig.config.json`: a repository that pins a copy of
 *         jig itself never passes that copy, its lock or its config on.
 *
 * Exit codes: 0 none / ok / updated, 1 drift or a failed update, 2 usage or an unreadable lock.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const LOCK_PATH = "jig.lock.json";
export const COPY_DIR = "jig";
const CONFIG_PATH = "jig.config.json";
const REF = /^(?!-)[^\s:\0^~]{1,256}$/;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TOP_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,255}$/;
export const ALWAYS_EXCLUDED = [COPY_DIR, LOCK_PATH, CONFIG_PATH];
const KEPT = ["bin/vendor.mjs", "bin/sync-jig.mjs", "bin/guardrail.mjs", "hooks/hooks.json"];
const CORE = new Set([".claude-plugin", "agents", "bin", "ci", "cloud", "commands", "config.schema.json", "driver", "hooks", "live", "package.json", "roles", "routines", "skills", "versions.json"]);

function git(root, args) {
  const res = spawnSync("git", ["--no-replace-objects", ...args], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  return { code: res.status ?? 1, out: (res.stdout ?? "").trim(), err: (res.stderr ?? "").trim() || res.error?.message || "" };
}

function must(root, args) {
  const res = git(root, args);
  if (res.code !== 0) throw new Error(`git ${args.join(" ")}: ${res.err || `exit ${res.code}`}`);
  return res.out;
}

/** git with output and input as latin1, so a tree listing round-trips byte for byte whatever its names' encoding. */
function gitBytes(root, args, input) {
  const res = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd: root,
    encoding: "latin1",
    maxBuffer: 1 << 26,
    input: input === undefined ? undefined : Buffer.from(input, "latin1"),
  });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${(res.stderr ?? "").trim() || res.error?.message || `exit ${res.status ?? 1}`}`);
  return res.stdout;
}

/** The lock at `<root>/jig.lock.json`, or null when there is none; throws on one that cannot be read. */
export function readLock(root) {
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${root} is not a directory`);
  const abs = path.join(root, LOCK_PATH);
  if (!fs.existsSync(abs)) return null;
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(abs, "utf8"));
  } catch (err) {
    throw new Error(`${LOCK_PATH}: ${err.message}`);
  }
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) throw new Error(`${LOCK_PATH}: not a JSON object`);
  for (const key of ["repo", "ref", "commit", "tree"]) {
    if (typeof lock[key] !== "string" || !lock[key]) throw new Error(`${LOCK_PATH}: "${key}" must be a non-empty string`);
  }
  for (const key of ["commit", "tree"]) {
    if (!OID.test(lock[key])) throw new Error(`${LOCK_PATH}: "${key}" is not a full object id`);
  }
  return lock;
}

function requireTopLevel(root) {
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) throw new Error(`${root} is not a git work tree: ${top.err}`);
  if (fs.realpathSync(top.out) !== fs.realpathSync(root)) throw new Error(`--root must be the top of its git work tree (${top.out})`);
}

const copyStatus = root => must(root, ["status", "--porcelain", "--untracked-files=all", "--", COPY_DIR, LOCK_PATH]);

/** The valid names a package.json blob lists under `vendorExclude`; none when it is absent or unreadable. */
function listedExcludes(root, blob) {
  const shown = git(root, ["cat-file", "blob", blob]);
  if (shown.code !== 0) return [];
  try {
    const listed = JSON.parse(shown.out)?.vendorExclude;
    return Array.isArray(listed) ? listed.filter(name => typeof name === "string" && TOP_NAME.test(name)) : [];
  } catch {
    return [];
  }
}

/** `{ verdict, lines }`: VENDOR_NONE, VENDOR_OK or VENDOR_DRIFT, and what explains a drift. */
export function check(root) {
  const lock = readLock(root);
  if (!lock) return { verdict: "VENDOR_NONE", lines: [] };
  requireTopLevel(root);
  const lines = [];
  const head = git(root, ["rev-parse", "--verify", "-q", `HEAD:${COPY_DIR}`]);
  if (head.code !== 0) lines.push(`HEAD holds no ${COPY_DIR}/ tree; ${LOCK_PATH} pins ${lock.tree}`);
  else {
    if (head.out !== lock.tree) lines.push(`HEAD:${COPY_DIR} is ${head.out}; ${LOCK_PATH} pins ${lock.tree}`);
    const nested = [...new Set([...ALWAYS_EXCLUDED, ...listedExcludes(root, `HEAD:${COPY_DIR}/package.json`)])]
      .filter(name => git(root, ["cat-file", "-e", `HEAD:${COPY_DIR}/${name}`]).code === 0)
      .map(name => `${COPY_DIR}/${name}`);
    if (nested.length) {
      lines.push(`HEAD:${COPY_DIR} holds ${nested.join(", ")}: an older vendor.mjs copied a release's own adoption of jig into the copy; run npm run jig:update -- ${lock.ref} again, since this copy's vendor.mjs leaves it out`);
    }
  }
  const status = copyStatus(root);
  if (status) lines.push(`uncommitted changes to ${COPY_DIR}/ or ${LOCK_PATH}:`, ...status.split("\n").map(l => `  ${l}`));
  if (!lines.length) return { verdict: "VENDOR_OK", lines };
  lines.push(`${COPY_DIR}/ is a pinned copy of ${lock.repo} at ${lock.ref}: change jig in ${lock.repo}, then run npm run jig:update -- <ref>`);
  return { verdict: "VENDOR_DRIFT", lines };
}

/** Ignored files under the copy that the new tree would overwrite or delete (git's read-tree replaces them silently). */
function inTheWay(root, tree) {
  const incoming = new Set(must(root, ["ls-tree", "-r", "--name-only", "-z", tree]).split("\0").filter(Boolean));
  const dirs = new Set([...incoming].flatMap(p => p.split("/").slice(0, -1).map((_, k, parts) => parts.slice(0, k + 1).join("/"))));
  const prefix = `${COPY_DIR}/`;
  const ignored = must(root, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", COPY_DIR]).split("\0").filter(Boolean);
  return ignored.filter(abs => {
    const rel = abs.slice(prefix.length);
    const parents = rel.split("/").slice(0, -1).map((_, k, parts) => parts.slice(0, k + 1).join("/"));
    return incoming.has(rel) || dirs.has(rel) || parents.some(d => incoming.has(d));
  });
}

/** The top-level names `commit` keeps out of a copy: its package.json `vendorExclude`, and ALWAYS_EXCLUDED. */
export function excludedNames(root, commit) {
  const shown = git(root, ["cat-file", "blob", `${commit}:package.json`]);
  if (shown.code !== 0) return [...ALWAYS_EXCLUDED];
  let listed;
  try {
    listed = JSON.parse(shown.out)?.vendorExclude;
  } catch (err) {
    throw new Error(`the new copy's package.json: ${err.message}`);
  }
  if (listed === undefined) return [...ALWAYS_EXCLUDED];
  if (!Array.isArray(listed) || listed.some(name => typeof name !== "string" || !TOP_NAME.test(name))) {
    throw new Error("the new copy's package.json: \"vendorExclude\" must be a list of top-level file or directory names");
  }
  const core = listed.filter(name => CORE.has(name));
  if (core.length) throw new Error(`the new copy's package.json: "vendorExclude" names ${core.join(", ")}, which a copy of jig needs`);
  return [...new Set([...ALWAYS_EXCLUDED, ...listed])];
}

/** `tree` without its top-level entries named in `names`; the same tree when it holds none of them. */
export function shippedTree(root, tree, names) {
  const drop = new Set(names);
  const entries = gitBytes(root, ["ls-tree", "-z", tree]).split("\0").filter(Boolean);
  const kept = entries.filter(entry => !drop.has(entry.slice(entry.indexOf("\t") + 1)));
  if (kept.length === entries.length) return { tree, dropped: [] };
  const dropped = entries.filter(entry => !kept.includes(entry)).map(entry => entry.slice(entry.indexOf("\t") + 1)).sort();
  return { tree: gitBytes(root, ["mktree", "-z"], kept.map(entry => `${entry}\0`).join("")).trim(), dropped };
}

const fromCwd = (repo, cwd) => (!path.isAbsolute(repo) && !/^[a-z][a-z0-9+.-]*:/i.test(repo) && fs.existsSync(path.resolve(cwd, repo)) ? path.resolve(cwd, repo) : repo);

/** Replaces the copy with `ref` from `repo` and writes the lock; returns `{ lock, synced, sync }`. Never commits. */
export function update(root, { ref, repo = null, cwd = process.cwd(), log = () => {} }) {
  if (!REF.test(ref)) throw new Error(`not a ref: ${JSON.stringify(ref)}`);
  if (repo !== null && (!repo || repo.startsWith("-"))) throw new Error(`not a repository: ${JSON.stringify(repo)}`);
  requireTopLevel(root);
  const previous = readLock(root);
  if (repo === null && !previous) throw new Error(`there is no ${LOCK_PATH} yet: name the repository with --repo <url>`);
  const source = repo === null ? previous.repo : fromCwd(repo, cwd);
  const dirty = copyStatus(root);
  if (dirty) throw new Error(`${COPY_DIR}/ or ${LOCK_PATH} has uncommitted changes; commit or discard them first:\n${dirty}`);

  const temp = `refs/jig-vendor/${process.pid}-${Date.now()}`;
  let commit, full;
  try {
    const fetched = git(root, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--", source, `+${ref}:${temp}`]);
    if (fetched.code !== 0) throw new Error(`cannot fetch ${ref} from ${source}: ${fetched.err}`);
    commit = must(root, ["rev-parse", "--verify", `${temp}^{commit}`]);
    full = must(root, ["rev-parse", "--verify", `${commit}^{tree}`]);
  } finally {
    git(root, ["update-ref", "-d", temp]);
  }

  const { tree, dropped } = shippedTree(root, full, excludedNames(root, commit));
  const lost = dropped.length ? KEPT.filter(file => git(root, ["cat-file", "-e", `${tree}:${file}`]).code !== 0) : [];
  if (lost.length) {
    throw new Error(`${ref} would leave no ${lost.join(", ")} in the copy once ${dropped.join(", ")} ${dropped.length === 1 ? "is" : "are"} left out, and the copy could not update, render or guard itself`);
  }
  const blocked = inTheWay(root, tree);
  if (blocked.length) throw new Error(`ignored files under ${COPY_DIR}/ are in the new copy's way; move them first:\n${blocked.join("\n")}`);

  const hadCopy = git(root, ["rev-parse", "--verify", "-q", `HEAD:${COPY_DIR}`]).code === 0;
  must(root, ["rm", "-r", "-q", "--ignore-unmatch", "--", COPY_DIR]);
  const read = git(root, ["read-tree", `--prefix=${COPY_DIR}/`, "-u", tree]);
  if (read.code !== 0) {
    if (hadCopy) git(root, ["checkout", "HEAD", "--", COPY_DIR]);
    git(root, ["clean", "-fdq", "--", COPY_DIR]);
    const left = git(root, ["status", "--porcelain", "--untracked-files=all", "--", COPY_DIR]);
    const restored = left.code === 0 && !left.out;
    throw new Error(`git read-tree failed: ${read.err}; ${restored ? "the old copy is restored" : `restoring the old copy failed, run git checkout HEAD -- ${COPY_DIR} && git clean -fd -- ${COPY_DIR}`}`);
  }

  const lock = { repo: source, ref, commit, tree };
  fs.writeFileSync(path.join(root, LOCK_PATH), `${JSON.stringify(lock, null, 2)}\n`);
  must(root, ["add", "--", LOCK_PATH]);
  const without = dropped.length ? `, without ${dropped.join(", ")}` : "";
  log(`vendor: ${COPY_DIR}/ is ${source} at ${ref} (commit ${commit}, tree ${tree}${without}); ${LOCK_PATH} written, nothing committed`);

  if (!fs.existsSync(path.join(root, CONFIG_PATH))) return { lock, synced: false, sync: null };
  const res = spawnSync(process.execPath, [path.join(root, COPY_DIR, "bin/sync-jig.mjs"), "--root", root], { cwd: root, encoding: "utf8" });
  return { lock, synced: res.status === 0, sync: { code: res.status ?? 1, out: (res.stdout ?? "").trim(), err: (res.stderr ?? "").trim() || res.error?.message || "" } };
}

export function parseArgs(argv) {
  const opts = { command: null, ref: null, repo: null, root: process.cwd() };
  const positional = [];
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === "--root" || a === "--repo") {
      const value = argv[++k];
      if (!value || value.startsWith("--")) throw new Error(`${a} needs a value`);
      if (a === "--root") opts.root = path.resolve(value);
      else opts.repo = value;
    } else if (a.startsWith("-")) throw new Error(`unknown argument: ${a}`);
    else positional.push(a);
  }
  const [command, ...rest] = positional;
  if (command === "check" && !rest.length && opts.repo === null) opts.command = command;
  else if (command === "update" && rest.length === 1) Object.assign(opts, { command, ref: rest[0] });
  else throw new Error("usage: vendor.mjs check [--root <dir>] | vendor.mjs update <ref> [--repo <url>] [--root <dir>]");
  return opts;
}

export function main(argv, out = { log: console.log, err: console.error }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    out.err(`vendor: ${err.message}`);
    return 2;
  }
  if (opts.command === "check") {
    let result;
    try {
      result = check(opts.root);
    } catch (err) {
      out.err(`vendor: ${err.message}`);
      out.log("VENDOR_ERROR");
      return 2;
    }
    for (const line of result.lines) out.err(`vendor: ${line}`);
    out.log(result.verdict);
    return result.verdict === "VENDOR_DRIFT" ? 1 : 0;
  }
  let result;
  try {
    result = update(opts.root, { ref: opts.ref, repo: opts.repo, log: out.log });
  } catch (err) {
    out.err(`vendor: ${err.message}`);
    return 1;
  }
  if (!result.sync) {
    out.log(`vendor: no ${CONFIG_PATH} yet, so nothing was rendered: write ${CONFIG_PATH}, then run node jig/bin/sync-jig.mjs --root .`);
    return 0;
  }
  if (result.sync.out) out.log(result.sync.out);
  if (result.synced && result.sync.err) out.err(result.sync.err);
  if (!result.synced) {
    out.err(`vendor: the copy and ${LOCK_PATH} are written, but sync-jig failed (exit ${result.sync.code}): ${result.sync.err}`);
    out.err(`vendor: fix that, then run node ${COPY_DIR}/bin/sync-jig.mjs --root ${opts.root}`);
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
