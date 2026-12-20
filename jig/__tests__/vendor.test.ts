import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { shippedTree } from "@/jig/bin/vendor.mjs";
import { JIG, pluginFile } from "./paths";

const BIN = join(JIG, "bin/vendor.mjs");
const FIXTURE_HOST = join(JIG, "__tests__/host");
const V2_MARKER = "vendor.test v2 marker line";
const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "jig-vendor-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
let seq = 0;
const tmp = (name: string) => {
  const dir = join(tmpRoot, `${name}-${++seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const ENV = {
  ...process.env,
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = (cwd: string, args: string[], input?: string | Buffer) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: ENV, input });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const vendor = (cwd: string, args: string[]) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", env: ENV, timeout: 60_000 });
const commitAll = (root: string, message: string) => {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "--allow-empty", "-m", message]);
};
const lockOf = (root: string) => JSON.parse(readFileSync(join(root, "jig.lock.json"), "utf8"));
const indexTree = (root: string) => git(root, ["write-tree", "--prefix=jig/"]);
const tempRefs = (root: string) => git(root, ["for-each-ref", "refs/jig-vendor"]);

let UP = "";
let V1 = "";
let V1_TREE = "";
let V2 = "";
let V2_TREE = "";
let V3_TREE = "";

beforeAll(() => {
  const work = tmp("upstream");
  cpSync(JIG, work, { recursive: true, filter: pluginFile });
  writeFileSync(join(work, "extra.txt"), "only in v1\n");
  git(work, ["init", "-q", "-b", "main"]);
  commitAll(work, "v1");
  git(work, ["tag", "-a", "v1", "-m", "v1"]);
  rmSync(join(work, "extra.txt"));
  appendFileSync(join(work, "commands/anvil.md"), `\n${V2_MARKER}\n`);
  commitAll(work, "v2");
  git(work, ["tag", "v2"]);
  const blob = git(work, ["hash-object", "-w", "--stdin"], "x\n");
  const dotGit = git(work, ["mktree"], `100644 blob ${blob}\tconfig\n`);
  const bad = git(work, ["mktree"], `100644 blob ${blob}\tREADME.md\n040000 tree ${dotGit}\t.git\n`);
  git(work, ["update-ref", "refs/tags/bad", git(work, ["commit-tree", bad, "-m", "a tree read-tree refuses"])]);
  const ro = git(work, ["mktree"], `100644 blob ${blob}\tnew.txt\n`);
  const early = [1, 2, 3, 4, 5].map(n => `100644 blob ${blob}\taa${n}.txt\n`).join("");
  const partial = git(work, ["mktree"], `${early}040000 tree ${ro}\tro\n`);
  git(work, ["update-ref", "refs/tags/partial", git(work, ["commit-tree", partial, "-m", "a tree read-tree fails halfway through"])]);
  const pkg = JSON.parse(readFileSync(join(work, "package.json"), "utf8"));
  const withPkg = (vendorExclude: unknown) => writeFileSync(join(work, "package.json"), `${JSON.stringify({ ...pkg, vendorExclude }, null, 2)}\n`);
  const own: Record<string, string> = {
    "jig/README.md": "a pinned copy of jig\n",
    "jig.lock.json": "{}\n",
    "jig.config.json": "{}\n",
    ".claude/commands/x.md": "rendered\n",
    "docs/plans/p.md": "a plan\n",
    "scripts/self/x.sh": "exit 0\n",
  };
  for (const [rel, text] of Object.entries(own)) {
    mkdirSync(join(work, dirname(rel)), { recursive: true });
    writeFileSync(join(work, rel), text);
  }
  withPkg([".claude", "docs", "scripts"]);
  commitAll(work, "v3: jig pins a copy of itself");
  git(work, ["tag", "v3"]);
  withPkg(undefined);
  commitAll(work, "v4: no vendorExclude");
  git(work, ["tag", "v4"]);
  withPkg(["../up"]);
  commitAll(work, "a vendorExclude that names a path");
  git(work, ["tag", "badexclude"]);
  withPkg(["bin"]);
  commitAll(work, "a vendorExclude that drops the updater");
  git(work, ["tag", "dropsbin"]);
  UP = join(tmpRoot, "jig.git");
  git(tmpRoot, ["init", "-q", "--bare", UP]);
  git(work, ["push", "-q", UP, "main", "--tags"]);
  V1 = git(work, ["rev-parse", "v1^{commit}"]);
  V1_TREE = git(work, ["rev-parse", "v1^{tree}"]);
  V2 = git(work, ["rev-parse", "v2^{commit}"]);
  V2_TREE = git(work, ["rev-parse", "v2^{tree}"]);
  V3_TREE = git(work, ["rev-parse", "v3^{tree}"]);
}, 60_000);

function host({ config = false }: { config?: boolean | string } = {}) {
  const root = tmp("host");
  if (config === true) cpSync(FIXTURE_HOST, root, { recursive: true });
  else if (typeof config === "string") writeFileSync(join(root, "jig.config.json"), config);
  writeFileSync(join(root, "README.md"), "host\n");
  git(root, ["init", "-q", "-b", "main"]);
  commitAll(root, "host");
  return root;
}

function installed(version: "v1" | "v2" | "v3" = "v1", opts: { config?: boolean } = {}) {
  const root = host(opts);
  const r = vendor(root, ["update", version, "--repo", UP]);
  expect(r.status, r.stderr).toBe(0);
  commitAll(root, `jig ${version}`);
  return root;
}

describe("vendor.mjs update", () => {
  it("installs a first copy without a config: the copy and the lock written, the sync skipped, nothing committed", () => {
    const root = host();
    const head = git(root, ["rev-parse", "HEAD"]);
    const r = vendor(root, ["update", "v1", "--repo", UP]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("write jig.config.json, then run node jig/bin/sync-jig.mjs --root .");
    expect(readFileSync(join(root, "jig.lock.json"), "utf8")).toBe(`${JSON.stringify({ repo: UP, ref: "v1", commit: V1, tree: V1_TREE }, null, 2)}\n`);
    expect(indexTree(root)).toBe(V1_TREE);
    expect(readFileSync(join(root, "jig/extra.txt"), "utf8")).toBe("only in v1\n");
    expect(existsSync(join(root, ".jig/sync-manifest.json"))).toBe(false);
    expect(git(root, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(root, ["status", "--porcelain", "--", "jig.lock.json"])).toBe("A  jig.lock.json");
    expect(tempRefs(root)).toBe("");
  });

  it("stages the lock with the copy, so a plain commit records both", () => {
    const root = installed("v1");
    expect(vendor(root, ["update", "v2"]).status).toBe(0);
    git(root, ["commit", "-q", "-m", "jig v2"]);
    expect(git(root, ["status", "--porcelain", "--", "jig", "jig.lock.json"])).toBe("");
    expect(JSON.parse(git(root, ["show", "HEAD:jig.lock.json"])).tree).toBe(V2_TREE);
    expect(vendor(root, ["check"]).stdout.trim()).toBe("VENDOR_OK");
  });

  it("installs a first copy with a config and renders the generated files through the copy's sync-jig", () => {
    const root = host({ config: true });
    const r = vendor(root, ["update", "v1", "--repo", UP]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("write jig.config.json");
    expect(existsSync(join(root, ".jig/sync-manifest.json"))).toBe(true);
    expect(readFileSync(join(root, ".claude/commands/anvil.md"), "utf8")).not.toContain(V2_MARKER);
    const inSync = spawnSync(process.execPath, [join(root, "jig/bin/sync-jig.mjs"), "--check", "--root", root], { encoding: "utf8", env: ENV });
    expect(inSync.status, inSync.stderr).toBe(0);
  });

  it("re-renders the generated files when it moves the copy to a new ref, taking the repository from the lock", () => {
    const root = installed("v1", { config: true });
    const r = vendor(root, ["update", "v2"]);
    expect(r.status, r.stderr).toBe(0);
    expect(lockOf(root)).toEqual({ repo: UP, ref: "v2", commit: V2, tree: V2_TREE });
    expect(readFileSync(join(root, ".claude/commands/anvil.md"), "utf8")).toContain(V2_MARKER);
    const inSync = spawnSync(process.execPath, [join(root, "jig/bin/sync-jig.mjs"), "--check", "--root", root], { encoding: "utf8", env: ENV });
    expect(inSync.status, inSync.stderr).toBe(0);
  });

  it("exits 1 with the sync's error when the render fails, and keeps the copy and the lock written", () => {
    const root = host({ config: "{ not json" });
    const r = vendor(root, ["update", "v1", "--repo", UP]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/the copy and jig\.lock\.json are written, but sync-jig failed \(exit 2\): sync-jig: .*JSON/);
    expect(r.stderr).toContain(`fix that, then run node jig/bin/sync-jig.mjs --root ${root}`);
    expect(lockOf(root).tree).toBe(V1_TREE);
    expect(indexTree(root)).toBe(V1_TREE);
  });

  it("restores the old copy when read-tree fails, and leaves the lock alone", () => {
    const root = installed("v1");
    const before = readFileSync(join(root, "jig.lock.json"), "utf8");
    const r = vendor(root, ["update", "bad"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/git read-tree failed: [\s\S]*invalid path 'jig\/\.git\/config'[\s\S]*the old copy is restored/);
    expect(git(root, ["status", "--porcelain"])).toBe("");
    expect(readFileSync(join(root, "jig.lock.json"), "utf8")).toBe(before);
    expect(existsSync(join(root, "jig/extra.txt"))).toBe(true);
    expect(tempRefs(root)).toBe("");
  });

  it.skipIf(process.getuid?.() === 0)("cleans up the files a read-tree that fails halfway through wrote", () => {
    const root = installed("v1");
    appendFileSync(join(root, ".gitignore"), "jig/ro/\n");
    commitAll(root, "ignore jig/ro");
    mkdirSync(join(root, "jig/ro"));
    writeFileSync(join(root, "jig/ro/keep.txt"), "mine\n");
    chmodSync(join(root, "jig/ro"), 0o555);
    try {
      const r = vendor(root, ["update", "partial"]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/git read-tree failed: [\s\S]*the old copy is restored/);
    } finally {
      chmodSync(join(root, "jig/ro"), 0o755);
    }
    expect(git(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("");
    expect(existsSync(join(root, "jig/aa1.txt"))).toBe(false);
    expect(readFileSync(join(root, "jig/ro/keep.txt"), "utf8")).toBe("mine\n");
    expect(lockOf(root).ref).toBe("v1");
  });

  it("refuses ignored files the new copy would overwrite or delete, and changes nothing", () => {
    for (const [rel, body] of [["jig/extra.txt", "my notes\n"], ["jig/extra.txt/mine.txt", "my cache\n"]]) {
      const root = installed("v2");
      appendFileSync(join(root, ".gitignore"), "jig/extra.txt\n");
      commitAll(root, "ignore jig/extra.txt");
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), body);
      const r = vendor(root, ["update", "v1"]);
      expect(r.status, rel).toBe(1);
      expect(r.stderr, rel).toContain(`ignored files under jig/ are in the new copy's way; move them first:\n${rel}`);
      expect(readFileSync(join(root, rel), "utf8"), rel).toBe(body);
      expect(git(root, ["status", "--porcelain"]), rel).toBe("");
      expect(lockOf(root).ref, rel).toBe("v2");
    }
  });

  it("leaves no copy and no lock when read-tree fails on a first install", () => {
    const root = host();
    const r = vendor(root, ["update", "bad", "--repo", UP]);
    expect(r.status).toBe(1);
    expect(git(root, ["status", "--porcelain"])).toBe("");
    expect(existsSync(join(root, "jig"))).toBe(false);
    expect(existsSync(join(root, "jig.lock.json"))).toBe(false);
  });

  it("replaces an unlocked hand copy, so a file removed upstream is gone from disk and index", () => {
    const root = host();
    mkdirSync(join(root, "jig"));
    const archive = spawnSync("git", ["archive", "--format=tar", "v1"], { cwd: UP, env: ENV, maxBuffer: 1 << 28 });
    expect(archive.status).toBe(0);
    expect(spawnSync("tar", ["-xf", "-", "-C", join(root, "jig")], { input: archive.stdout }).status).toBe(0);
    writeFileSync(join(root, "jig/local-edit.txt"), "a hand edit\n");
    commitAll(root, "hand copy");
    const r = vendor(root, ["update", "v2", "--repo", UP]);
    expect(r.status, r.stderr).toBe(0);
    for (const gone of ["jig/extra.txt", "jig/local-edit.txt"]) {
      expect(existsSync(join(root, gone)), gone).toBe(false);
      expect(git(root, ["ls-files", "--", gone]), gone).toBe("");
    }
    expect(indexTree(root)).toBe(V2_TREE);
  });

  it("pins a full commit id, and resolves a relative --repo against the working directory", () => {
    const root = host();
    const r = vendor(tmpRoot, ["update", V2, "--repo", relative(tmpRoot, UP), "--root", root]);
    expect(r.status, r.stderr).toBe(0);
    expect(lockOf(root)).toEqual({ repo: UP, ref: V2, commit: V2, tree: V2_TREE });
  });

  it("refuses uncommitted changes to jig/ or the lock, edited or added, and changes nothing", () => {
    const edits = [
      (root: string) => appendFileSync(join(root, "jig/README.md"), "edit\n"),
      (root: string) => writeFileSync(join(root, "jig/new.txt"), "x\n"),
      (root: string) => appendFileSync(join(root, "jig.lock.json"), " "),
    ];
    for (const dirty of edits) {
      const root = installed("v1");
      dirty(root);
      const status = git(root, ["status", "--porcelain"]);
      const r = vendor(root, ["update", "v2"]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/jig\/ or jig\.lock\.json has uncommitted changes/);
      expect(git(root, ["status", "--porcelain"])).toBe(status);
      expect(lockOf(root).ref).toBe("v1");
    }
  });

  it("fails an unknown ref with the fetch's reason, and changes nothing", () => {
    const root = installed("v1");
    const r = vendor(root, ["update", "no-such-ref"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/cannot fetch no-such-ref from .*couldn't find remote ref no-such-ref/);
    expect(git(root, ["status", "--porcelain"])).toBe("");
    expect(tempRefs(root)).toBe("");
  });

  it("needs --repo when there is no lock yet, and a root at the top of its work tree", () => {
    const root = host();
    const noRepo = vendor(root, ["update", "v1"]);
    expect(noRepo.status).toBe(1);
    expect(noRepo.stderr).toMatch(/no jig\.lock\.json yet: name the repository with --repo/);
    mkdirSync(join(root, "sub"));
    const nested = vendor(root, ["update", "v1", "--repo", UP, "--root", "sub"]);
    expect(nested.status).toBe(1);
    expect(nested.stderr).toMatch(/--root must be the top of its git work tree/);
    expect(existsSync(join(root, "sub/jig"))).toBe(false);
  });
});

describe("vendor.mjs update from a release that pins a copy of jig itself", () => {
  it("leaves the release's copy, lock, config and vendorExclude names out, and pins the tree it wrote", () => {
    const root = host();
    const r = vendor(root, ["update", "v3", "--repo", UP]);
    expect(r.status, r.stderr).toBe(0);
    for (const rel of ["jig/jig", "jig/jig.lock.json", "jig/jig.config.json", "jig/.claude", "jig/docs", "jig/scripts"]) {
      expect(existsSync(join(root, rel)), rel).toBe(false);
    }
    expect(existsSync(join(root, "jig/bin/vendor.mjs"))).toBe(true);
    expect(lockOf(root).tree).toBe(indexTree(root));
    expect(lockOf(root).tree).not.toBe(V3_TREE);
    expect(r.stdout).toContain("without .claude, docs, jig, jig.config.json, jig.lock.json, scripts");
    commitAll(root, "jig v3");
    const check = vendor(root, ["check"]);
    expect(check.stdout.trim().split("\n").pop(), check.stderr).toBe("VENDOR_OK");
  });

  it("does not nest a second jig/ when a copy moves from such a release to another and back", () => {
    const root = installed("v1");
    for (const ref of ["v3", "v2", "v3"]) {
      const r = vendor(root, ["update", ref]);
      expect(r.status, r.stderr).toBe(0);
      commitAll(root, `jig ${ref}`);
      expect(git(root, ["ls-files", "--", "jig/jig", "jig/jig.lock.json"]), ref).toBe("");
      expect(git(root, ["rev-parse", "HEAD:jig"]), ref).toBe(lockOf(root).tree);
    }
  });

  it("still leaves out the copy, the lock and the config when the release lists no vendorExclude", () => {
    const root = host();
    const r = vendor(root, ["update", "v4", "--repo", UP]);
    expect(r.status, r.stderr).toBe(0);
    for (const rel of ["jig/jig", "jig/jig.lock.json", "jig/jig.config.json"]) expect(existsSync(join(root, rel)), rel).toBe(false);
    for (const rel of ["jig/.claude/commands/x.md", "jig/docs/plans/p.md"]) expect(existsSync(join(root, rel)), rel).toBe(true);
  });

  it("refuses a release whose vendorExclude names a path, not a top-level name, and changes nothing", () => {
    const root = host();
    const r = vendor(root, ["update", "badexclude", "--repo", UP]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('"vendorExclude" must be a list of top-level file or directory names');
    expect(existsSync(join(root, "jig"))).toBe(false);
    expect(existsSync(join(root, "jig.lock.json"))).toBe(false);
    expect(git(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("");
    expect(tempRefs(root)).toBe("");
  });

  it("refuses a release whose vendorExclude names a core path such as bin, and changes nothing", () => {
    const root = host();
    const r = vendor(root, ["update", "dropsbin", "--repo", UP]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('"vendorExclude" names bin, which a copy of jig needs');
    expect(existsSync(join(root, "jig"))).toBe(false);
    expect(git(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("");
  });

  it("carries executables, symlinks, gitlinks and a name that is not UTF-8 through byte for byte", () => {
    const root = host();
    const blob = git(root, ["hash-object", "-w", "--stdin"], "x\n");
    const sub = git(root, ["mktree"], `100644 blob ${blob}\tp.md\n`);
    const odd = `${Buffer.from([0xff, 0xfe]).toString("latin1")}name`;
    const entries = [`100755 blob ${blob}\trun.sh`, `120000 blob ${blob}\tlink`, `160000 commit ${"1".repeat(40)}\tsub`, `100644 blob ${blob}\t${odd}`];
    const mk = (list: string[]) => {
      const r = spawnSync("git", ["mktree", "-z"], { cwd: root, env: ENV, input: Buffer.from(list.map(e => `${e}\0`).join(""), "latin1") });
      if (r.status !== 0) throw new Error(String(r.stderr));
      return r.stdout.toString().trim();
    };
    const full = mk([...entries, `040000 tree ${sub}\tdocs`]);
    expect(shippedTree(root, full, ["docs"])).toEqual({ tree: mk(entries), dropped: ["docs"] });
    expect(shippedTree(root, full, ["absent"])).toEqual({ tree: full, dropped: [] });
  });
});

describe("vendor.mjs check", () => {
  it("prints VENDOR_OK after an update is committed, with HEAD:jig equal to the lock's tree, an ignored node_modules aside", () => {
    const root = installed("v2");
    mkdirSync(join(root, "jig/node_modules/pkg"), { recursive: true });
    writeFileSync(join(root, "jig/node_modules/pkg/index.js"), "x\n");
    const r = vendor(root, ["check"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("VENDOR_OK");
    expect(git(root, ["rev-parse", "HEAD:jig"])).toBe(lockOf(root).tree);
    expect(lockOf(root).tree).toBe(V2_TREE);
  });

  it("prints VENDOR_DRIFT for a committed hand edit, and says where to change jig", () => {
    const root = installed("v1");
    appendFileSync(join(root, "jig/README.md"), "a hand edit\n");
    commitAll(root, "hand edit");
    const r = vendor(root, ["check"]);
    expect(r.status).toBe(1);
    expect(r.stdout.trim()).toBe("VENDOR_DRIFT");
    expect(r.stderr).toContain(`HEAD:jig is ${git(root, ["rev-parse", "HEAD:jig"])}; jig.lock.json pins ${V1_TREE}`);
    expect(r.stderr).toContain(`change jig in ${UP}, then run npm run jig:update -- <ref>`);
  });

  it("prints VENDOR_DRIFT for an uncommitted edit, a staged one, a new file and an edited lock", () => {
    const edits = [
      (root: string) => appendFileSync(join(root, "jig/README.md"), "edit\n"),
      (root: string) => {
        appendFileSync(join(root, "jig/README.md"), "edit\n");
        git(root, ["add", "jig/README.md"]);
      },
      (root: string) => writeFileSync(join(root, "jig/bin/new.mjs"), "x\n"),
      (root: string) => writeFileSync(join(root, "jig.lock.json"), `${JSON.stringify({ ...lockOf(root), ref: "v9" }, null, 2)}\n`),
    ];
    for (const edit of edits) {
      const root = installed("v1");
      edit(root);
      const r = vendor(root, ["check"]);
      expect(r.status).toBe(1);
      expect(r.stdout.trim()).toBe("VENDOR_DRIFT");
      expect(r.stderr).toMatch(/uncommitted changes to jig\/ or jig\.lock\.json:\n.*jig(\/|\.lock\.json)/);
      expect(r.stderr).not.toContain("HEAD:jig is");
    }
  });

  it("prints VENDOR_DRIFT when the copy holds a nested jig/, lock or config, even with HEAD:jig equal to the lock's tree", () => {
    const root = installed("v1");
    mkdirSync(join(root, "jig/jig"), { recursive: true });
    writeFileSync(join(root, "jig/jig/README.md"), "nested\n");
    writeFileSync(join(root, "jig/jig.lock.json"), "{}\n");
    commitAll(root, "an older updater nested the adoption");
    writeFileSync(join(root, "jig.lock.json"), `${JSON.stringify({ ...lockOf(root), tree: git(root, ["rev-parse", "HEAD:jig"]) }, null, 2)}\n`);
    commitAll(root, "the lock follows");
    const r = vendor(root, ["check"]);
    expect(r.status).toBe(1);
    expect(r.stdout.trim().split("\n").pop()).toBe("VENDOR_DRIFT");
    expect(r.stderr).toContain("HEAD:jig holds jig/jig, jig/jig.lock.json: an older vendor.mjs copied a release's own adoption of jig into the copy; run npm run jig:update -- v1 again");
    expect(r.stderr).not.toContain(" pins ");
  });

  it("prints VENDOR_DRIFT when the copy holds a name its own package.json lists under vendorExclude", () => {
    const root = installed("v3");
    mkdirSync(join(root, "jig/docs/plans"), { recursive: true });
    writeFileSync(join(root, "jig/docs/plans/p.md"), "a plan\n");
    commitAll(root, "an older updater kept docs/");
    writeFileSync(join(root, "jig.lock.json"), `${JSON.stringify({ ...lockOf(root), tree: git(root, ["rev-parse", "HEAD:jig"]) }, null, 2)}\n`);
    commitAll(root, "the lock follows");
    const r = vendor(root, ["check"]);
    expect(r.stdout.trim().split("\n").pop()).toBe("VENDOR_DRIFT");
    expect(r.stderr).toContain("HEAD:jig holds jig/docs:");
  });

  it("prints VENDOR_DRIFT when HEAD holds no jig/ at all", () => {
    const root = installed("v1");
    git(root, ["rm", "-r", "-q", "jig"]);
    commitAll(root, "drop jig");
    const r = vendor(root, ["check"]);
    expect(r.status).toBe(1);
    expect(r.stdout.trim()).toBe("VENDOR_DRIFT");
    expect(r.stderr).toContain("HEAD holds no jig/ tree");
  });

  it("prints VENDOR_NONE without a lock, in a copy and outside any git repository", () => {
    const root = installed("v1");
    rmSync(join(root, "jig.lock.json"));
    for (const cwd of [root, tmp("not-a-repo")]) {
      const r = vendor(cwd, ["check"]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.trim()).toBe("VENDOR_NONE");
    }
  });

  it("exits 2 with VENDOR_ERROR for a root that is not a directory", () => {
    const r = vendor(tmpRoot, ["check", "--root", join(tmpRoot, "no-such-dir")]);
    expect(r.status).toBe(2);
    expect(r.stdout.trim()).toBe("VENDOR_ERROR");
    expect(r.stderr).toMatch(/^vendor: .*no-such-dir is not a directory/);
  });

  it("exits 2 with VENDOR_ERROR on a lock it cannot read", () => {
    for (const body of ["{ nope", "[]", JSON.stringify({ repo: "r", ref: "v1", commit: "abc", tree: V1_TREE })]) {
      const root = installed("v1");
      writeFileSync(join(root, "jig.lock.json"), body);
      const r = vendor(root, ["check"]);
      expect(r.status).toBe(2);
      expect(r.stdout.trim()).toBe("VENDOR_ERROR");
      expect(r.stderr).toMatch(/^vendor: jig\.lock\.json: /);
    }
  });
});

describe("vendor.mjs usage", () => {
  it.each([[[]], [["check", "extra"]], [["check", "--repo", "x"]], [["update"]], [["update", "a", "b"]], [["update", "-x"]], [["update", "v1", "--root"]], [["sync"]], [["--no-such-flag"]]])(
    "exits 2 on %j",
    args => {
      const r = vendor(tmpRoot, args as string[]);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/^vendor: /);
    },
  );

  it("refuses a ref that is not a plain ref name, before it fetches", () => {
    const root = installed("v1");
    for (const ref of ["main:refs/heads/x", "v1~1", "a b"]) {
      const r = vendor(root, ["update", ref]);
      expect(r.status, ref).toBe(1);
      expect(r.stderr, ref).toMatch(/^vendor: not a ref: /);
    }
  });
});
