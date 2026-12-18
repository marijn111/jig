import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const JIG = realpathSync(fileURLToPath(new URL("..", import.meta.url)));

export const HOST = resolve(process.env.JIG_TEST_HOST ?? process.cwd());

const gitEnv = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined };
export const CHECKOUT = realpathSync(execFileSync("git", ["-C", JIG, "rev-parse", "--show-toplevel"], { encoding: "utf8", env: gitEnv }).trim());

const NOT_PLUGIN = new Set(["__tests__", "node_modules", ".git", ".github"]);

const listedExcludes: unknown = JSON.parse(readFileSync(join(JIG, "package.json"), "utf8")).vendorExclude;
const NOT_SHIPPED = new Set<string>(Array.isArray(listedExcludes) ? listedExcludes : []);

/**
 * A `cpSync` filter that keeps the jig repository's own tests, install, history and CI out of a copy of the plugin,
 * and the top-level names its package.json keeps out of a pinned copy (`vendorExclude`).
 */
export const pluginFile = (src: string) => {
  const segments = relative(JIG, src).split(sep);
  return !NOT_SHIPPED.has(segments[0]) && !segments.some(segment => NOT_PLUGIN.has(segment));
};

export const hostConfig = () => JSON.parse(readFileSync(join(HOST, "jig.config.json"), "utf8"));

export const loadWorkflow = <T = unknown>(name: string) => {
  const yaml = createRequire(import.meta.url)("js-yaml") as { load(text: string): unknown };
  return yaml.load(readFileSync(join(HOST, hostConfig().ci.outputDir, name), "utf8")) as T;
};
