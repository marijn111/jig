import { afterAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CHECKOUT, JIG, pluginFile } from "./paths";

const HELPER = fileURLToPath(new URL("./paths.ts", import.meta.url));
const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "jig-paths-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const env = (vars: Record<string, string> = {}) => ({ PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...vars }) as unknown as NodeJS.ProcessEnv;
type Roots = { JIG: string; HOST: string; CHECKOUT: string; keepsBin: boolean };

let n = 0;
const dir = (name: string) => {
  const d = join(tmpRoot, `${name}-${++n}`);
  mkdirSync(d, { recursive: true });
  return d;
};

/** Loads a copy of the helper in a fresh node process, so its load-time reads see exactly this cwd and env. */
function load(helper: string, cwd: string, vars: Record<string, string> = {}, flags: string[] = []): Roots {
  const script = `import * as p from ${JSON.stringify(pathToFileURL(helper).href)}; console.log(JSON.stringify({ JIG: p.JIG, HOST: p.HOST, CHECKOUT: p.CHECKOUT, keepsBin: p.pluginFile(p.JIG + "/bin/x.mjs") }));`;
  const res = spawnSync(process.execPath, [...flags, "--input-type=module", "-e", script], { cwd, env: env(vars), encoding: "utf8", timeout: 10_000 });
  expect(res.status, res.stderr).toBe(0);
  return JSON.parse(res.stdout) as Roots;
}

/** A copy of the helper at `<root>/<plugin>/__tests__/paths.ts`, in a git repository whose top level is `root`. */
function planted(plugin: string) {
  const root = dir("repo");
  const pluginDir = join(root, plugin);
  mkdirSync(join(pluginDir, "__tests__"), { recursive: true });
  writeFileSync(join(pluginDir, "package.json"), '{ "type": "module" }\n');
  copyFileSync(HELPER, join(pluginDir, "__tests__/paths.ts"));
  execFileSync("git", ["init", "-q", root], { env: env() });
  return { root, pluginDir };
}

describe("JIG", () => {
  it("is the plugin root, found from the helper's own location whatever the working directory", () => {
    expect(JIG).toBe(realpathSync(fileURLToPath(new URL("..", import.meta.url))));
    expect(existsSync(join(JIG, ".claude-plugin/plugin.json"))).toBe(true);
    expect(load(HELPER, dir("elsewhere")).JIG).toBe(JIG);
  });

  it("is the real path when the helper is loaded through a symlink", () => {
    const { pluginDir } = planted("jig");
    const link = join(dir("link"), "plugin");
    symlinkSync(pluginDir, link, "dir");
    expect(load(join(link, "__tests__/paths.ts"), tmpRoot, {}, ["--preserve-symlinks"]).JIG).toBe(pluginDir);
  });
});

describe("HOST", () => {
  it("is JIG_TEST_HOST when it is set, resolved against the working directory", () => {
    const cwd = dir("cwd");
    const host = dir("host");
    expect(load(HELPER, cwd, { JIG_TEST_HOST: host }).HOST).toBe(host);
    expect(load(HELPER, cwd, { JIG_TEST_HOST: "nested/host" }).HOST).toBe(join(cwd, "nested", "host"));
  });

  it("is the working directory when JIG_TEST_HOST is unset", () => {
    const cwd = dir("cwd");
    expect(load(HELPER, cwd).HOST).toBe(cwd);
  });
});

describe("CHECKOUT", () => {
  it("is the git top level holding JIG, whatever the working directory", () => {
    expect(CHECKOUT).toBe(realpathSync(execFileSync("git", ["-C", JIG, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()));
    expect(relative(CHECKOUT, JIG).startsWith("..")).toBe(false);
    expect(load(HELPER, dir("elsewhere")).CHECKOUT).toBe(CHECKOUT);
  });

  it("is the host repository when the plugin sits in its jig/", () => {
    const { root, pluginDir } = planted("jig");
    expect(load(join(pluginDir, "__tests__/paths.ts"), dir("elsewhere"))).toMatchObject({ JIG: pluginDir, CHECKOUT: root });
    expect(load(join(pluginDir, "__tests__/paths.ts"), dir("elsewhere"), { GIT_DIR: join(root, ".git") }).CHECKOUT).toBe(root);
  });

  it("is JIG itself when the plugin is the root of its own repository, also through a symlink", () => {
    const { root } = planted("");
    const link = join(dir("link"), "jig");
    symlinkSync(root, link, "dir");
    expect(load(join(link, "__tests__/paths.ts"), dir("elsewhere"), {}, ["--preserve-symlinks"])).toMatchObject({ JIG: root, CHECKOUT: root });
  });
});

describe("pluginFile", () => {
  it("leaves the repository's tests, install, history and CI out of a copy, matching whole segments under JIG", () => {
    for (const out of ["__tests__", "__tests__/paths.ts", "node_modules/vitest/x.js", ".git/HEAD", ".github/workflows/test.yml", "bin/node_modules/x"]) {
      expect(pluginFile(join(JIG, ...out.split("/"))), out).toBe(false);
    }
    for (const kept of ["", "bin/sync-jig.mjs", "ci/dod-checks.yml", ".claude-plugin/plugin.json", "bin/__tests__x.mjs", "github/x"]) {
      expect(pluginFile(join(JIG, ...kept.split("/").filter(Boolean))), kept).toBe(true);
    }
    const { pluginDir } = planted("__tests__/.github/jig");
    expect(load(join(pluginDir, "__tests__/paths.ts"), dir("elsewhere")).keepsBin).toBe(true);
  });

  it("leaves out the top-level names package.json lists under vendorExclude, and only at the top", () => {
    const listed = (JSON.parse(readFileSync(join(JIG, "package.json"), "utf8")) as { vendorExclude?: string[] }).vendorExclude ?? [];
    expect(listed).toEqual(expect.arrayContaining(["jig", "jig.lock.json", "jig.config.json", ".claude", "docs"]));
    for (const name of listed) expect(pluginFile(join(JIG, name)), name).toBe(false);
    expect(pluginFile(join(JIG, "jig/bin/vendor.mjs"))).toBe(false);
    expect(pluginFile(join(JIG, "skills/docs/SKILL.md"))).toBe(true);
    expect(pluginFile(join(JIG, "bin/jig.config.json"))).toBe(true);
  });
});

describe("hostConfig and loadWorkflow", () => {
  it("read the host's config and a workflow it rendered into ci.outputDir, from JIG_TEST_HOST", () => {
    const host = dir("host");
    mkdirSync(join(host, "ci/out"), { recursive: true });
    writeFileSync(join(host, "jig.config.json"), '{ "ci": { "outputDir": "ci/out" } }\n');
    writeFileSync(join(host, "ci/out/w.yml"), "on: push\njobs:\n  a: { runs-on: x }\n");
    const script = `import * as p from ${JSON.stringify(pathToFileURL(HELPER).href)}; console.log(JSON.stringify([p.hostConfig(), p.loadWorkflow("w.yml")]));`;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: dir("cwd"), env: env({ JIG_TEST_HOST: host }), encoding: "utf8", timeout: 10_000 });
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual([{ ci: { outputDir: "ci/out" } }, { on: "push", jobs: { a: { "runs-on": "x" } } }]);
  });
});
