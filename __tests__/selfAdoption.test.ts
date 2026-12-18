import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { JIG, pluginFile } from "./paths";

type Config = { ci?: { outputDir?: unknown }; plan?: { dir?: unknown }; memory?: { dir?: unknown }; verify?: Record<string, unknown> };

const ADOPTION = ["jig", "jig.lock.json", "jig.config.json", ".jig", ".claude"];
const COMMANDS = ["prepare", "static", "build", "buildEnv", "live"];
const INTERPRETERS = new Set(["bash", "sh", "zsh", "node", "tsx", "python", "python3"]);

const topName = (path: string) => posix.normalize(path.replace(/^["']|["']$/g, "")).split("/")[0];

/** The script each simple command of `command` runs: an interpreter's first operand, or a command word that is a path. */
const scriptPaths = (command: string) =>
  command.split(/&&|\|\||[;|]/).flatMap(segment => {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    while (words.length && /^[A-Za-z_]\w*=/.test(words[0])) words.shift();
    const [first, ...rest] = words;
    if (!first) return [];
    if (INTERPRETERS.has(first)) return rest.includes("-c") ? [] : rest.filter(word => !word.startsWith("-")).slice(0, 1);
    return first.includes("/") ? [first] : [];
  });

/** The top-level names the adoption in `root` writes or names, that exist there. */
const adoptionNames = (root: string, config: Config) => {
  const paths = [config.ci?.outputDir, config.plan?.dir, config.memory?.dir, config.verify?.e2e];
  for (const key of COMMANDS) {
    const command = config.verify?.[key];
    if (typeof command === "string") paths.push(...scriptPaths(command));
  }
  const names = [...ADOPTION, ...paths.filter((path): path is string => typeof path === "string").map(topName)];
  return [...new Set(names)].filter(name => name && name !== "." && name !== ".." && !name.includes("$") && existsSync(join(root, name))).sort();
};

const unlisted = (root: string, config: Config, vendorExclude: string[]) => adoptionNames(root, config).filter(name => !vendorExclude.includes(name));

const adopted = existsSync(join(JIG, "jig.config.json"));
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "jig-self-adoption-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

describe("jig's adoption of itself", () => {
  it.skipIf(!adopted)("lists every top-level name the adoption writes or names under package.json's vendorExclude", () => {
    const config = readJson(join(JIG, "jig.config.json")) as Config;
    const names = adoptionNames(JIG, config);
    expect(names).toEqual(expect.arrayContaining(["jig", "jig.config.json", "jig.lock.json", ".claude", "docs", "scripts"]));
    const vendorExclude: unknown = readJson(join(JIG, "package.json")).vendorExclude;
    expect(Array.isArray(vendorExclude)).toBe(true);
    expect(unlisted(JIG, config, vendorExclude as string[])).toEqual([]);
  });

  it.skipIf(!adopted)("leaves each of those names out of a copy of the plugin", () => {
    const names = adoptionNames(JIG, readJson(join(JIG, "jig.config.json")) as Config);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(pluginFile(join(JIG, name)), name).toBe(false);
  });

  it("reports a name the adoption writes that vendorExclude leaves out, and only that one", () => {
    const root = join(tmpRoot, "adopter");
    const config: Config = {
      ci: { outputDir: ".github/workflows" },
      plan: { dir: "planning/plans" },
      memory: { dir: "notes/memory" },
      verify: { e2e: "docs/e2e", prepare: "bash ./tools/prepare.sh out.txt", static: "npm test", build: "CI=1 node build/run.mjs && npm run build", live: "$HOME/live.sh" },
    };
    for (const dir of ["jig", ".claude", ".github/workflows", "planning/plans", "docs/e2e", "tools", "build"]) mkdirSync(join(root, dir), { recursive: true });
    for (const file of ["jig.lock.json", "tools/prepare.sh", "build/run.mjs"]) writeFileSync(join(root, file), "x\n");
    writeFileSync(join(root, "jig.config.json"), `${JSON.stringify(config)}\n`);
    expect(adoptionNames(root, readJson(join(root, "jig.config.json")) as Config)).toEqual([".claude", ".github", "build", "docs", "jig", "jig.config.json", "jig.lock.json", "planning", "tools"]);
    const vendorExclude = ["jig", "jig.lock.json", "jig.config.json", ".claude", ".github", "docs", "tools", "build", "notes"];
    expect(unlisted(root, config, vendorExclude)).toEqual(["planning"]);
    expect(unlisted(root, config, [...vendorExclude, "planning"])).toEqual([]);
  });
});
