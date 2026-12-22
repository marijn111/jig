import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { ADAPTERS, CONFIG_PATH, DEFAULTS } from "@/jig/bin/config-check.mjs";
import { renderSlots } from "@/jig/bin/sync-jig.mjs";
import { CHECKOUT, JIG } from "./paths";

const PLUGIN = relative(CHECKOUT, JIG);
const PLUGIN_AT_ROOT = PLUGIN === "";
const inPlugin = (path: string) => (PLUGIN ? `${PLUGIN}/${path}` : path);

/** The plugin's directory (the root in a repository of its own), its core that must lift out unedited, and its CI templates. */
const CORE = ["bin", "hooks", "cloud", "driver", "live"].map(inPlugin);
const TEMPLATES = inPlugin("ci");

/**
 * Top-level entries that are not the project's: jig's own (the plugin, its state and run records, the config it
 * reads, the lock that pins a copy of it) and the conventions of the platforms it plugs into (git's ignore and
 * attribute files, npm's manifest, lockfiles and install directory).
 */
const NOT_PROJECT = new Set([
  "jig", ".jig", ".anvil-runs", CONFIG_PATH, "jig.lock.json",
  ".gitignore", ".gitattributes",
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "node_modules",
]);

/**
 * Paths under a project root that belong to a platform jig plugs into: Claude Code's settings, vendored components
 * and reviewer memory, and GitHub's workflows directory. Anything else under `.claude/` or `.github/` (a rule, a
 * memory file, the PR template) is the project's, and a core file reaches it only through the config.
 */
const PLATFORM_PATHS: Record<string, string> = {
  ".claude": "(?:settings[\\w.*-]*\\.json|commands|agents|skills|agent-memory[\\w-]*)(?![\\w-])",
  ".github": "workflows(?![\\w-])",
};

/** Project paths the plan names, checked even where this checkout does not track them (`.verify/` is ignored). */
const NAMED_DIRS = ["scripts", "docs", "amplify", ".verify"];

/** Words no core file may carry at all: the project's name, its backend framework and that framework's CLI. */
const NAMES = /amplify|mirava|ampx/gi;

/** The fallbacks config-check keeps for keys an older config lacks; each one is a config read's default. */
const DEFAULT_KEYS = ["ci.autoDispatch", "ci.awsEnvironment", "design.capture", "factory.budget", "factory.delegable", "factory.log", "factory.neverDelegate", "factory.policy", "factory.uiPaths", "memory.dir", "plan.dir", "plan.maxSteps", "report.prTitlePrefix", "verify.e2e", "verify.liveEvidence", "verify.tsc"];

type Root = { name: string; dir: boolean };
type Hit = { file: string; line: number; text: string; what: string };

function projectRoots(files: string[], pluginAtRoot: boolean): Root[] {
  const roots = new Map<string, boolean>();
  for (const f of pluginAtRoot ? Object.keys(PLATFORM_PATHS).map(p => `${p}/`) : files) {
    const [head, ...rest] = f.split("/");
    roots.set(head, (roots.get(head) ?? false) || rest.length > 0);
  }
  for (const d of NAMED_DIRS) roots.set(d, true);
  return [...roots].filter(([name]) => !NOT_PROJECT.has(name)).map(([name, dir]) => ({ name, dir }));
}

function trackedRoots(): Root[] {
  const files = PLUGIN_AT_ROOT ? [] : execFileSync("git", ["ls-files", "-z"], { cwd: CHECKOUT, encoding: "utf8" }).split("\0").filter(Boolean);
  return projectRoots(files.filter(f => !f.startsWith(`${PLUGIN}/`)), PLUGIN_AT_ROOT);
}

const FIXTURE_ROOTS: Root[] = [...NAMED_DIRS, ".claude", ".github", "e2e", "public", "hooks", "context"]
  .map(name => ({ name, dir: true }))
  .concat({ name: "tsconfig.json", dir: false });

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A directory root counts in path form (`scripts/x`, `"scripts/"`, `./scripts`, `${root}/docs`, `working-directory:
 * scripts`), a file root as the whole name (`tsconfig.json`). Under a platform root only a non-platform sub-path counts.
 */
function rootPattern(r: Root): RegExp {
  const name = escape(r.name);
  if (!r.dir) return new RegExp(`${name}(?![\\w.-])`, "g");
  const platform = PLATFORM_PATHS[r.name];
  const sub = platform ? `${name}/(?!${platform})(?=[\\w.*<>{$-])` : `${name}/(?=[\\w.*<>{$"'\`-])`;
  return new RegExp(`${sub}|(?:(?<=/)|(?<=working-directory:\\s*["']?))${name}(?![\\w./-])`, "g");
}

/**
 * Whether the match at `at` is part of a longer name rather than a project path: inside a word (`pkg.scripts/`), a
 * sub-path of a named directory (`jig/hooks/`), or inside the plugin (`${CLAUDE_PLUGIN_ROOT}/`; in a JS file, one `../`
 * off a file's own directory). A cwd-relative path, a variable or an interpolation (`./`, `../../`, `${root}/`) counts.
 */
function insideLongerName(line: string, at: number, fileRelative: boolean): boolean {
  const prev = line[at - 1];
  if (prev === undefined) return false;
  if (/[\w.@$-]/.test(prev)) return true;
  if (prev !== "/") return false;
  const before = line.slice(0, at);
  if (/\$\{?CLAUDE_PLUGIN_ROOT\}?\/$/.test(before)) return true;
  const offPluginRoot = /(?:\$\{?CLAUDE_PLUGIN_ROOT\}?|\$\{[\w.]*(?:plugin|jig)\w*\})\/\.\.\/$|(?:join|resolve)\(\s*[\w.]*(?:plugin|jig)\w*\s*,\s*["'`]\.\.\/$/i;
  if (fileRelative && /(?:^|[^\w./]|\}\/)\.\.\/$/.test(before) && !offPluginRoot.test(before)) return true;
  const seg = /([^\s"'`(/,=:]*)\/$/.exec(line.slice(0, at))?.[1] ?? "";
  return !(seg === "" || seg === "." || seg === ".." || seg.endsWith("}") || seg.startsWith("$"));
}

/**
 * `join(root, "docs", …)` and its kin: a project root as the first segment joined onto a root, cwd, repo, project or
 * workspace, or after `..` segments that climb out of the plugin (two from a core directory, one from a plugin-root
 * base). A segment with a slash is judged by the path patterns; a platform root counts unless the next segment is one of its platform paths.
 */
const ROOT_JOIN = /\b(?:join|resolve)\(\s*(?![\w.]*plugin)[\w.]*(?:root|cwd|repo(?!rt)|project|workspace)\w*(?:\(\))?\s*,\s*["'`]([^"'`/]+)["'`](?:\s*,\s*["'`]([^"'`]*)["'`])?/gi;
const UP_JOIN = /\b(?:join|resolve)\(([^"'`;]*?)((?:\s*,\s*["'`]\.\.(?:\/\.\.)*\/?["'`])+)\s*,\s*["'`]([^"'`/]+)["'`](?:\s*,\s*["'`]([^"'`]*)["'`])?/gi;

/** Every project root or banned name a text names, line by line. */
function projectReach(file: string, text: string, roots: Root[]): Hit[] {
  const patterns = roots.map(r => ({ what: r.name, re: rootPattern(r) }));
  const names = new Set(roots.map(r => r.name));
  const fileRelative = /\.(?:mjs|cjs|js)$/.test(file);
  const hits: Hit[] = [];
  text.split("\n").forEach((line, k) => {
    const seen = new Set<string>();
    const hit = (what: string) => {
      if (!seen.has(what)) hits.push({ file, line: k + 1, text: line.trim(), what });
      seen.add(what);
    };
    for (const p of patterns) for (const m of line.matchAll(p.re)) if (!insideLongerName(line, m.index, fileRelative)) hit(p.what);
    const joined = (segment: string, next: string | undefined) => {
      const platform = PLATFORM_PATHS[segment];
      if (names.has(segment) && !(platform && new RegExp(`^${platform}`).test(next ?? ""))) hit(segment);
    };
    for (const m of line.matchAll(ROOT_JOIN)) joined(m[1], m[2]);
    for (const m of line.matchAll(UP_JOIN)) if ((m[2].match(/\.\./g) ?? []).length >= (/plugin|\bjig\b/i.test(m[1]) ? 1 : 2)) joined(m[3], m[4]);
    for (const m of line.matchAll(NAMES)) hit(m[0]);
  });
  return hits;
}

/** Module specifiers a JS file loads by string literal: static and dynamic imports, re-exports, and `require`. */
function specifiers(text: string): string[] {
  const out: string[] = [];
  for (const re of [/^\s*(?:import|export)\s[^;]*?\sfrom\s+["']([^"']+)["']/gm, /^\s*import\s+["']([^"']+)["']/gm, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g]) {
    for (const m of text.matchAll(re)) out.push(m[1]);
  }
  return out;
}

/** Loads whose target is not a plain string literal: a computed or template `import()`/`require()`, a `createRequire` or its alias. */
function computedLoads(text: string): string[] {
  const aliases = [...text.matchAll(/\bcreateRequire\s*(?:as|:)\s*(\w+)|\b(\w+)\s*=\s*[\w.]*\bcreateRequire\b(?!\s*\()/g)].map(m => m[1] ?? m[2]);
  const viaAlias = aliases.length ? new RegExp(`\\b(?:${aliases.join("|")})\\s*\\(`) : null;
  const load = (gap: string) => new RegExp(`\\b(?:import|require)${gap}\\(\\s*(?!["'][^"'\`$]*["']\\s*\\))`);
  const [tight, spaced, comment] = [load(""), load("\\s+"), /^\s*(?:\/\/|\/?\*)/];
  return text.split("\n").filter(l => tight.test(l) || (spaced.test(l) && !comment.test(l)) || /\bcreateRequire\(/.test(l) || !!viaAlias?.test(l)).map(l => l.trim());
}

function walk(dir: string): string[] {
  const abs = join(CHECKOUT, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

/** A DEFAULTS entry in config-check.mjs: the fallback a config read takes when the config predates the key. */
function isDefaultsEntry(hit: Hit): boolean {
  if (hit.file !== inPlugin("bin/config-check.mjs")) return false;
  const m = /^"([\w.]+)":\s*(.+?),?$/.exec(hit.text);
  return !!m && Object.hasOwn(DEFAULTS, m[1]) && m[2] === JSON.stringify(DEFAULTS[m[1] as keyof typeof DEFAULTS]);
}

/**
 * Reach the core keeps on purpose, each with its reason. An entry that no longer matches anything fails the
 * test, so the list cannot outlive what it excuses.
 */
const ALLOWED: { file: string; text: RegExp; why: string; root?: string }[] = [
  {
    file: inPlugin("bin/validate-shim.mjs"),
    text: /: "\.\/hooks\/hooks\.json";$/,
    root: "hooks",
    why: "the manifest's default hooks file, relative to the plugin directory being validated, not to the project; it reads as reach only where the project has a hooks/ of its own",
  },
  {
    file: inPlugin("bin/report.mjs"),
    text: /path\.posix\.basename\(rel\) === "README\.md" && /,
    root: "README.md",
    why: "a design round's note, named by jig's round contract inside the directory an escalation's `see:` path names, not the project's top-level README; it reads as reach only where the project has a README.md of its own",
  },
  {
    file: inPlugin("bin/design-round.mjs"),
    text: /^export const NOTE = "README\.md";$/,
    root: "README.md",
    why: "the note's name inside a design round's directory, fixed by jig's round contract, not the project's top-level README; it reads as reach only where the project has a README.md of its own",
  },
  {
    file: inPlugin("driver/anvil-orchestrate-ci.sh"),
    text: /^for f in "\$\{CLAUDE_CONFIG_DIR:-\$\{HOME:-\}\/\.claude\}"\/projects\/\*\/"\$SID"\.jsonl; do$/,
    why: "Claude Code's own config directory under $HOME, where a session's transcript lives (step-gate.mjs reads the same default through os.homedir()), not the project's .claude/",
  },
];

/** The one computed load: tsc-diff resolves the project's own TypeScript compiler to spawn it, never to import it. */
const COMPUTED_LOADS = [`${inPlugin("bin/tsc-diff.mjs")}: return createRequire(path.join(root, "package.json")).resolve("typescript/bin/tsc");`];

const roots = trackedRoots();
const coreFiles = CORE.flatMap(walk);
const templateFiles = walk(TEMPLATES).filter(f => f.endsWith(".yml"));
const JIG_TOKEN = /\{\{(?!\s)([^{}]*?)\}\}/g;

describe("the scanner", () => {
  it("finds a project path in each form it checks", () => {
    const planted = [
      'const live = "scripts/verify/live-verify.sh";',
      "const dir = `docs/plans/${slug}.md`;",
      "// reads tsconfig.json",
      'spawnSync("bash", ["./scripts/verify/live-verify.sh"]);',
      'const lib = "../../scripts/lib/x.sh";',
      "const plan = `${root}/docs/plans/${slug}.md`;",
      'run: bash "$GITHUB_WORKSPACE/scripts/lib/x.sh"',
      "      run: ./scripts/verify/build-env.sh write",
      'const dir = path.join(root, "docs", "plans");',
      'const p = path.resolve(process.cwd(), "amplify_outputs.json");',
      'const cfg = path.join(root, "tsconfig.json");',
      'if (file.startsWith("scripts/")) return;',
      'const tpl = ".github/pull_request_template.md";',
      'const rule = path.join(opts.root, ".claude/rules/x.md");',
      "      run: bash ${{ github.workspace }}/scripts/lib/x.sh",
      'const e = path.resolve(process.cwd(), "e2e");',
      'const t = join(ROOT, "public");',
      'const rule = path.join(root, ".claude", "rules", "x.md");',
      'const tpl = join(root, ".github", "pull_request_template.md");',
      "const abs = `/scripts/x.sh`;",
      'const d = path.join(repoRoot(), "docs");',
      "const plan = `${root}/docs`;",
      'const dir = "./scripts";',
      "        working-directory: scripts",
      'const lib = join(here, "..", "..", "scripts");',
      'const lib = path.resolve(here, "../..", "scripts", "lib");',
      'const d = join(repo, "docs");',
      'const lib = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts");',
      'const lib = join(here, "../../", "scripts");',
      'spawnSync("node", ["${CLAUDE_PLUGIN_ROOT}/../scripts/lib/x.sh"]);',
      "const p = `${pluginDir}/../docs/plans`;",
      'const s = path.join(pluginDir, "../scripts");',
      'const s = path.join(pluginDir, "..", "scripts");',
      'const d = join(process.env.CLAUDE_PLUGIN_ROOT, "..", "docs");',
    ].join("\n");
    expect(projectReach("x.mjs", planted, FIXTURE_ROOTS).map(h => [h.line, h.what])).toEqual([
      [1, "scripts"], [2, "docs"], [3, "tsconfig.json"], [4, "scripts"], [5, "scripts"], [6, "docs"], [7, "scripts"], [8, "scripts"],
      [9, "docs"], [10, "amplify"], [11, "tsconfig.json"], [12, "scripts"], [13, ".github"], [14, ".claude"],
      [15, "scripts"], [16, "e2e"], [17, "public"], [18, ".claude"], [19, ".github"], [20, "scripts"], [21, "docs"],
      [22, "docs"], [23, "scripts"], [24, "scripts"], [25, "scripts"], [26, "scripts"], [27, "docs"], [28, "scripts"], [29, "scripts"],
      [30, "scripts"], [31, "docs"], [32, "scripts"], [33, "scripts"], [34, "docs"],
    ]);
    const steps = "        run: cd .verify && bash ../scripts/verify/x.sh\n        run: bash ../scripts/lib/x.sh";
    expect(projectReach(inPlugin("ci/x.yml"), steps, FIXTURE_ROOTS).map(h => [h.line, h.what])).toEqual([[1, "scripts"], [2, "scripts"]]);
  });

  it("finds a banned name, an import outside jig/ and a computed load", () => {
    expect(projectReach("x.mjs", "the Mirava backend\nnpx ampx sandbox", FIXTURE_ROOTS).map(h => h.what)).toEqual(["Mirava", "ampx"]);
    expect(specifiers('import a from "../../utils/a.mjs";\nexport { b } from "./b.mjs";\nconst c = await import("lodash");\nconst d = await import ("../../utils/d.mjs");\nconst e = require ("../../utils/e.cjs");')).toEqual(["../../utils/a.mjs", "./b.mjs", "lodash", "../../utils/d.mjs", "../../utils/e.cjs"]);
    const loads = ["const m = await import(`../../scripts/${name}.mjs`);", "await import(pathToFileURL(file).href);", 'createRequire(import.meta.url)("../../utils/y.cjs");', "const n = await import (name);", "const o = require (name);", 'const ok = await import("./dod-run.mjs");', "// a static import (or a re-export) is fine"];
    expect(computedLoads(loads.join("\n"))).toEqual(loads.slice(0, 5));
    const aliased = ['import { createRequire as mkReq } from "node:module";', 'mkReq(import.meta.url)("../../utils/y.cjs");', "const cr = createRequire;", 'cr(import.meta.url)("./z.cjs");', 'const { createRequire: mk2 } = await import("node:module");', 'mk2(import.meta.url)("../../a.cjs");', "const r2 = mod.createRequire;", 'r2(import.meta.url)("../../b.cjs");'];
    expect(computedLoads(aliased.join("\n"))).toEqual([aliased[1], aliased[3], aliased[5], aliased[7]]);
  });

  it("does not read a word, a jig-owned path or a platform path as a project root", () => {
    const fine = [
      'const scripts = pkg.scripts; const hooks = "jig/hooks/hooks.json"; path.join(root, ".anvil-runs", slug); "context"',
      " *   hooks      <plugin>/hooks/hooks.json is",
      'path.join(root, ".claude/settings.json"); ".claude/agent-memory/**"; ".github/workflows/"; inside .claude/, .jig/ or jig/',
      'path.join(root, "node_modules", ".bin", bin); config?.verify?.tsc',
      'path.join(root, ".claude", "settings.json"); join(root, ".github", "workflows"); path.join(root, ".claude", "agent-memory-local")',
      'const s = pkg["scripts"]; path.join(here, "..", "hooks", "hooks.json"); "https://example.com/docs"; the docs and scripts',
      'path.join(here, "../hooks"); `${here}/../hooks`; new URL("../hooks", import.meta.url); node "${CLAUDE_PLUGIN_ROOT}/hooks"',
      'join(reportDir, "context"); join(process.env.CLAUDE_PLUGIN_ROOT, "hooks"); join(pluginRoot, "hooks"); $CLAUDE_PLUGIN_ROOT/hooks',
    ].join("\n");
    expect(projectReach("x.mjs", fine, FIXTURE_ROOTS)).toEqual([]);
  });

  it("knows the project's roots from the checkout, the plan's named ones and the platform roots included", () => {
    const names = roots.map(r => r.name);
    expect(names).toEqual(expect.arrayContaining([...NAMED_DIRS, ".claude", ".github"]));
    for (const own of NOT_PROJECT) expect(names).not.toContain(own);
    expect(PLUGIN.startsWith(".."), `${CHECKOUT} does not hold the plugin at ${JIG}`).toBe(false);
  });

  it("takes only the plan's and the platforms' roots when the plugin is the repository's root", () => {
    const own = projectRoots(["bin/guardrail.mjs", "hooks/hooks.json", "ci/dod-checks.yml", "README.md", ".claude-plugin/plugin.json"], true);
    expect(own.map(r => r.name).sort()).toEqual([...NAMED_DIRS, ...Object.keys(PLATFORM_PATHS)].sort());
    expect(own.every(r => r.dir)).toBe(true);
  });
});

describe("jig/bin, jig/hooks, jig/cloud and jig/driver reach project paths only through jig.config.json", () => {
  it("covers every core file", () => {
    expect(coreFiles.filter(f => f.startsWith(inPlugin("bin/"))).length).toBeGreaterThan(10);
    expect(coreFiles).toEqual(expect.arrayContaining(["hooks/hooks.json", "cloud/setup.sh", "driver/anvil-orchestrate-ci.sh", "driver/lib/anvilPrompts.sh", "live/kit.sh"].map(inPlugin)));
  });

  it("imports only node built-ins and files inside jig/", () => {
    const bad: string[] = [];
    for (const f of coreFiles.filter(f => /\.(?:mjs|js|cjs)$/.test(f))) {
      for (const s of specifiers(readFileSync(join(CHECKOUT, f), "utf8"))) {
        if (s.startsWith("node:")) continue;
        const target = s.startsWith(".") ? resolve(dirname(join(CHECKOUT, f)), s) : null;
        if (!target || relative(JIG, target).startsWith("..") || !existsSync(target)) bad.push(`${f}: ${s}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("names no project path and neither banned name, outside config-check's DEFAULTS and the allowlist", () => {
    const hits = coreFiles.flatMap(f => projectReach(f, readFileSync(join(CHECKOUT, f), "utf8"), roots));
    const used = new Set<number>();
    const unexcused = hits.filter(h => {
      if (isDefaultsEntry(h)) return false;
      const k = ALLOWED.findIndex(a => a.file === h.file && a.text.test(h.text));
      if (k === -1) return true;
      used.add(k);
      return false;
    });
    expect(unexcused.map(h => `${h.file}:${h.line} [${h.what}] ${h.text}`)).toEqual([]);
    expect(ALLOWED.filter((a, k) => !used.has(k) && (!a.root || roots.some(r => r.name === a.root))).map(a => `${a.file} ${a.text}`)).toEqual([]);
  });

  it("loads nothing by a computed path, except the project's TypeScript compiler", () => {
    const loads = coreFiles.filter(f => /\.(?:mjs|js|cjs)$/.test(f)).flatMap(f => computedLoads(readFileSync(join(CHECKOUT, f), "utf8")).map(l => `${f}: ${l}`));
    expect(loads).toEqual(COMPUTED_LOADS);
  });

  it("keeps the plan's project paths in DEFAULTS, the one place a bin may name them, and DEFAULTS to its known keys", () => {
    expect(DEFAULTS["plan.dir"]).toBe("docs/plans");
    expect(Object.keys(DEFAULTS).sort()).toEqual(DEFAULT_KEYS);
    for (const key of Object.keys(DEFAULTS)) expect(ADAPTERS.map(a => a.key)).toContain(key);
  });

  it("runs every hook from the plugin root and reaches the project only as --root", () => {
    const hooks = JSON.parse(readFileSync(join(JIG, "hooks/hooks.json"), "utf8")) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    const commands = Object.values(hooks.hooks).flat().flatMap(g => g.hooks.map(h => h.command));
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) {
      const m = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/(bin\/[\w-]+\.mjs)"(.*)$/.exec(c);
      expect(m, c).not.toBeNull();
      expect(existsSync(join(JIG, m![1])), c).toBe(true);
      expect(m![2].replaceAll('--root "${CLAUDE_PROJECT_DIR}"', ""), c).not.toMatch(/CLAUDE_PROJECT_DIR|\//);
    }
  });
});

describe("jig/ci templates reach project paths only through {{config.*}} tokens", () => {
  it("covers every template", () => {
    expect(templateFiles.map(f => f.replace(`${TEMPLATES}/`, "")).sort()).toEqual(["anvil-graph.yml", "anvil-step.yml", "decision-relay.yml", "dod-checks.yml", "factory-decide.yml", "jig-eval.yml", "live-gate.yml", "plan-merged.yml"]);
  });

  it("uses only config tokens, each naming a key config-check knows", () => {
    const keys = new Set(ADAPTERS.map(a => a.key));
    const bad: string[] = [];
    for (const f of templateFiles) {
      for (const m of readFileSync(join(CHECKOUT, f), "utf8").matchAll(JIG_TOKEN)) {
        if (m[1] === "/if") continue;
        const key = /^(?:#if |#secrets )?config\.([\w.]+)$/.exec(m[1])?.[1];
        if (!key || !keys.has(key)) bad.push(`${f}: {{${m[1]}}}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("names no project path and neither banned name once the tokens are taken out", () => {
    const hits = templateFiles.flatMap(f => projectReach(f, readFileSync(join(CHECKOUT, f), "utf8").replace(JIG_TOKEN, "TOKEN"), roots));
    expect(hits.map(h => `${h.file}:${h.line} [${h.what}] ${h.text}`)).toEqual([]);
  });
});

/** Every string in the project's configured board: its owner, node ids and option ids. */
function boardValues(): string[] {
  const configFile = join(CHECKOUT, CONFIG_PATH);
  const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
  return existsSync(configFile) ? strings(JSON.parse(readFileSync(configFile, "utf8")).board) : [];
}

/** What only one project's commands would name: a banned name, a vendor, a board id or value, a base branch written out. */
const STACK_WORDS = new RegExp(
  ["amplify", "mirava", "ampx", "posthog", "clickhouse", "next\\.?js", "cognito", "appsync", "supabase", "vercel", "stripe", "\\bPVT[A-Z]*_\\w+", "origin/dev\\b", ...boardValues().map(escape)].join("|"),
  "gi",
);

/** Stack words a file keeps on purpose, each with its reason; an entry that matches nothing fails the test. */
const STACK_ALLOWED: { file: string; word: RegExp; why: string }[] = [
  { file: inPlugin("skills/code-quality/SKILL.md"), word: /^stripe$/i, why: "a textbook payment-gateway example of the strategy and dependency-inversion patterns" },
];
const promptFiles = ["commands", "agents", "roles", "skills"].map(inPlugin).flatMap(walk);
const rendered = (f: string) => /^(?:commands|agents|roles)\/[^/]+\.md$|^skills\/[^/]+\/SKILL\.md$/.test(PLUGIN ? f.slice(PLUGIN.length + 1) : f);

describe("jig's commands, agents, roles and skills leave the project's stack to its overlays", () => {
  it("covers every command, agent, role and skill file, and catches each kind of stack word", () => {
    for (const kind of ["commands", "agents", "roles", "skills"]) expect(promptFiles.some(f => f.startsWith(inPlugin(`${kind}/`))), kind).toBe(true);
    const planted = ["the PostHog event", "a ClickHouse join", "Next.js routes", "`--field-id PVTSSF_x1`", "project PVT_kw1", "git fetch origin/dev", "on Supabase", ...boardValues().slice(0, 3)];
    for (const line of planted) expect(line.match(STACK_WORDS), line).not.toBeNull();
  });

  it("names no banned name, vendor, board id or value and no base branch in a default", () => {
    const used = new Set<(typeof STACK_ALLOWED)[number]>();
    const hits = promptFiles.flatMap(f =>
      readFileSync(join(CHECKOUT, f), "utf8")
        .split("\n")
        .flatMap((line, k) =>
          [...line.matchAll(STACK_WORDS)]
            .filter(m => {
              const allowed = STACK_ALLOWED.find(a => a.file === f && a.word.test(m[0]));
              if (allowed) used.add(allowed);
              return !allowed;
            })
            .map(m => `${f}:${k + 1} [${m[0]}] ${line.trim()}`),
        ),
    );
    expect(hits).toEqual([]);
    expect(STACK_ALLOWED.filter(a => !used.has(a)).map(a => `${a.file} ${a.word}`)).toEqual([]);
  });

  it("renders every command, agent, role and SKILL.md with no overlay, and leaves no slot marker in a file sync copies as is", () => {
    for (const f of promptFiles.filter(rendered)) expect(() => renderSlots(readFileSync(join(CHECKOUT, f), "utf8"), f), f).not.toThrow();
    for (const f of promptFiles.filter(p => !rendered(p))) expect(readFileSync(join(CHECKOUT, f), "utf8"), f).not.toContain("jig:slot");
  });
});

describe("the plugin is a package of its own", () => {
  const pkg = JSON.parse(readFileSync(join(JIG, "package.json"), "utf8")) as Record<string, unknown> & { bin: Record<string, string> };
  const manifest = JSON.parse(readFileSync(join(JIG, ".claude-plugin/plugin.json"), "utf8")) as Record<string, unknown>;

  it("is an ES module package with no runtime dependencies, only dev dependencies, versioned with the plugin manifest", () => {
    expect(pkg.type).toBe("module");
    expect(pkg.private).toBe(true);
    for (const k of ["dependencies", "peerDependencies", "optionalDependencies", "bundleDependencies", "bundledDependencies"]) expect(pkg[k], k).toBeUndefined();
    expect(pkg.name).toBe(manifest.name);
    expect(pkg.version).toBe(manifest.version);
    expect(manifest.author).toMatchObject({ name: expect.any(String) });
  });

  it("pins each dev dependency to an exact version, and its lockfile records the same pins", () => {
    const dev = pkg.devDependencies as Record<string, string>;
    for (const [name, version] of Object.entries(dev)) expect(version, name).toMatch(/^\d+\.\d+\.\d+$/);
    const lock = JSON.parse(readFileSync(join(JIG, "package-lock.json"), "utf8")) as { name: string; version: string; packages: Record<string, { version?: string; devDependencies?: Record<string, string> }> };
    expect([lock.name, lock.version]).toEqual([pkg.name, pkg.version]);
    expect(lock.packages[""].devDependencies).toEqual(dev);
    for (const [name, version] of Object.entries(dev)) expect(lock.packages[`node_modules/${name}`]?.version, name).toBe(version);
  });

  it("maps a bin to every script in jig/bin, each runnable by node", () => {
    const scripts = readdirSync(join(JIG, "bin")).filter(f => f.endsWith(".mjs")).sort();
    expect(Object.values(pkg.bin).sort()).toEqual(scripts.map(f => `bin/${f}`));
    for (const [name, rel] of Object.entries(pkg.bin)) {
      expect(name).toMatch(/^jig-[a-z-]+$/);
      expect(readFileSync(join(JIG, rel), "utf8").startsWith("#!/usr/bin/env node\n"), rel).toBe(true);
    }
  });

  it("has a changelog entry for its version, and a README that names every file an adopting repository creates", () => {
    expect(readFileSync(join(JIG, "CHANGELOG.md"), "utf8")).toMatch(new RegExp(`^## ${escape(String(manifest.version))}\\b`, "m"));
    const readme = readFileSync(join(JIG, "README.md"), "utf8");
    const adoption = readme.slice(readme.indexOf("## Adopting jig"));
    expect(adoption.length).toBeLessThan(readme.length);
    for (const file of [CONFIG_PATH, ".jig/sync-manifest.json", ".claude/settings.json", ".claude/commands/", ".claude/agents/", ".claude/skills/", ".gitignore", "package.json", ".github/workflows/", ".jig/fragments/"]) {
      expect(adoption, file).toContain(file);
    }
  });
});
