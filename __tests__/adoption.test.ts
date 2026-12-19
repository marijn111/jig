import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { JIG, pluginFile } from "./paths";

/**
 * A Supabase + Vercel project adopting jig from scratch, the way the README's "Adopting jig" steps say: the plugin
 * copied in, its own jig.config.json, its own scripts, then config-check, sync-jig, the plugin validation and a
 * live run through the contract checker. Its verify.live is the README's Supabase-local recipe, taken verbatim
 * from the README, with the `supabase`, `npm` and `npx` commands stubbed so the run needs no Docker.
 */
const yaml = createRequire(import.meta.url)("js-yaml") as { load(text: string): unknown };
const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "jig-adopt-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const CONFIG = {
  $schema: "./jig/config.schema.json",
  ci: { outputDir: ".github/workflows", baseBranch: "main", prBranches: "[main]", awsRegion: null, nodeVersion: 22, install: "npm ci", installLocked: "npm ci", driver: "jig/driver/anvil-orchestrate-ci.sh", driverLib: "jig/driver/lib", docsOnly: "^docs/" },
  plan: { dir: "docs/plans", maxSteps: 12 },
  memory: { dir: ".claude/memory" },
  sync: { overlays: null },
  verify: {
    prepare: "bash scripts/prepare.sh",
    prepareArtifact: "prepared.env",
    tsc: ["tsconfig.json"],
    tscIgnore: [],
    static: "npm run test:run",
    unitShards: "[1]",
    build: "npm run build",
    buildEnv: "bash scripts/build-env.sh",
    lockPeers: "",
    live: "bash scripts/live.sh",
    liveProfile: "smoke",
    liveTrigger: "^(supabase|app)/",
    e2e: "e2e",
    liveEvidence: ".verify/live/evidence",
    secrets: [],
    liveLogs: ".verify/live/logs",
  },
  report: { prTemplate: null, prTitlePrefix: "Changed:" },
  guard: { sandbox: null },
  review: { cross: null },
  design: { capture: null },
  board: null,
  reasons: {
    "ci.awsRegion": "Supabase and Vercel; no AWS role.",
    "report.prTemplate": "The repository has no pull request template.",
    "guard.sandbox": "The live tier runs a local Supabase on the runner; there is no shared sandbox to protect.",
    board: "The team tracks work in Linear.",
    "sync.overlays": "The team runs jig's generic command text, with no overlays.",
    "review.cross": "The team runs no second-opinion models.",
    "design.capture": "The team runs no design rounds yet.",
  },
};

const README = readFileSync(join(JIG, "README.md"), "utf8");
const RECIPE = /```bash\n([\s\S]*?)```/.exec(README.slice(README.indexOf("### Recipe: Supabase run locally")))?.[1] ?? "";

const STUBS: Record<string, string> = {
  supabase: `#!/usr/bin/env bash
echo "supabase $*" >> "$STUB_LOG"
case "$1 \${2:-}" in
  "db reset") exit "\${FAIL_MIGRATION:-0}" ;;
  "status -o") printf 'API_URL="http://127.0.0.1:54321"\\nANON_KEY="anon-key"\\n' ;;
esac
`,
  npm: `#!/usr/bin/env bash
echo "npm $*" >> "$STUB_LOG"
case "$1 \${2:-}" in
  "run build") [[ -z "\${DIRTY_BUILD:-}" ]] || echo '// rewritten by the build' >> tsconfig.json ;;
  "run start") exec sleep 60 ;;
esac
`,
  npx: `#!/usr/bin/env bash
echo "npx $*" >> "$STUB_LOG"
[[ "$1" != playwright ]] || echo "playwright base \${PLAYWRIGHT_BASE_URL:-none}" >> "$STUB_LOG"
[[ "$1" != playwright ]] || printf '%s' '{"suites":[{"title":"home.spec.ts","specs":[]}],"stats":{"expected":1,"unexpected":0}}' > "$PLAYWRIGHT_JSON_OUTPUT_NAME"
`,
};

let n = 0;
function adopter() {
  const root = join(tmpRoot, `p${++n}`);
  cpSync(JIG, join(root, "jig"), { recursive: true, filter: pluginFile });
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "adopter", private: true, scripts: { "test:run": "vitest run", build: "next build", "sync:jig": "node jig/bin/sync-jig.mjs", "sync:jig:check": "node jig/bin/sync-jig.mjs --check", dod: "node jig/bin/dod-run.mjs", "jig:validate": "node jig/bin/validate-shim.mjs jig --project ." } }, null, 2),
    "package-lock.json": JSON.stringify({ name: "adopter", lockfileVersion: 3, packages: {} }),
    "tsconfig.json": "{}\n",
    "docs/plans/.keep": "",
    ".claude/memory/.keep": "",
    "e2e/.keep": "",
    "app/page.tsx": "export default function Page() { return null; }\n",
    "supabase/config.toml": 'project_id = "adopter"\n',
    "supabase/migrations/0001_init.sql": "create table notes (id bigint primary key);\n",
    "scripts/prepare.sh": "#!/usr/bin/env bash\nset -euo pipefail\necho 'NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321' > prepared.env\n",
    "scripts/build-env.sh": '#!/usr/bin/env bash\nset -euo pipefail\ncase "${1:-}" in write) echo "NEXT_PUBLIC_SUPABASE_ANON_KEY=dummy" > .env.local ;; remove) rm -f .env.local ;; *) exit 64 ;; esac\n',
    "scripts/live.sh": RECIPE,
    ".gitignore": ".verify/\nnode_modules/\n.anvil-runs\n.jig/current-step.json\n.claude/worktrees/\nstub/\nstub.log\n",
    "jig.config.json": JSON.stringify(CONFIG, null, 2),
    ...Object.fromEntries(Object.entries(STUBS).map(([name, body]) => [`stub/${name}`, body])),
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  for (const name of Object.keys(STUBS)) chmodSync(join(root, "stub", name), 0o755);
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("add", "-A");
  git("commit", "-qm", "adopt jig");
  return root;
}

const node = (root: string, args: string[], env: NodeJS.ProcessEnv = process.env) => spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", env });

describe("a Supabase + Vercel project adopting jig", { timeout: 120_000 }, () => {
  it("takes its live script from the README's recipe", () => {
    expect(RECIPE).toContain('source "$(dirname "$0")/../jig/live/kit.sh"');
    expect(RECIPE).toContain("jig_live_finish PASS");
  });

  it("passes config-check with no AWS role, no PR template, no sandbox guard and no board", () => {
    const res = node(adopter(), ["jig/bin/config-check.mjs", "--format=verdict"]);
    expect(res.stderr).toBe("");
    expect(res.stdout.trim()).toBe("CONFIG_OK");
  });

  it("renders its commands, agents, skills, hooks and workflows, every workflow valid YAML with no AWS step", () => {
    const root = adopter();
    const sync = node(root, ["jig/bin/sync-jig.mjs"]);
    expect(sync.status, sync.stderr).toBe(0);
    for (const dir of [".claude/commands", ".claude/agents", ".claude/skills"]) expect(readdirSync(join(root, dir)).length, dir).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8")).hooks).toBeTruthy();
    const workflows = readdirSync(join(root, ".github/workflows")).sort();
    expect(workflows).toEqual(["anvil-graph.yml", "anvil-step.yml", "decision-relay.yml", "dod-checks.yml", "jig-eval.yml", "live-gate.yml"]);
    expect(existsSync(join(root, "jig/ci/plan-merged.yml")), "the seventh template ships but renders only with ci.autoDispatch").toBe(true);
    for (const wf of workflows) {
      const text = readFileSync(join(root, ".github/workflows", wf), "utf8");
      expect(() => yaml.load(text), wf).not.toThrow();
      expect(text, wf).not.toContain("configure-aws-credentials");
      expect(text, wf).not.toMatch(/\{\{\s*(?:config|models)\.|\{\{[#/]/);
    }
    expect(readFileSync(join(root, ".github/workflows/live-gate.yml"), "utf8")).toContain("bash scripts/live.sh --identifier");
    expect(node(root, ["jig/bin/sync-jig.mjs", "--check", "--format=verdict"]).stdout.trim()).toBe("SYNC_OK");
    const noUser = mkdtempSync(join(tmpRoot, "no-user-"));
    expect(node(root, ["jig/bin/validate-shim.mjs", "jig", "--project", "."], { ...process.env, CLAUDE_CONFIG_DIR: noUser }).status).toBe(0);
  });

  const contract = (extra: Record<string, string> = {}) => {
    const root = adopter();
    const log = join(root, "stub.log");
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${join(root, "stub")}:${process.env.PATH}`, STUB_LOG: log, CI: "", LIVE_LOCAL_OK: "1", ...extra };
    const res = node(root, ["jig/bin/live-contract.mjs", "--format=json", "--timeout", "60"], env);
    return { result: JSON.parse(res.stdout), calls: existsSync(log) ? readFileSync(log, "utf8") : "" };
  };

  it("refuses to touch a local Supabase stack outside CI unless LIVE_LOCAL_OK=1 says so, and keeps the contract doing it", () => {
    const refusals: Record<string, string>[] = [{ LIVE_LOCAL_OK: "" }, { LIVE_LOCAL_OK: "0" }, { LIVE_LOCAL_OK: "", CI: "false" }];
    for (const env of refusals) {
      const { result, calls } = contract(env);
      expect(result, JSON.stringify(env)).toMatchObject({ ok: true, verdict: "BLOCKED", problems: [] });
      expect(calls, `${JSON.stringify(env)}: neither the run nor its teardown reached the CLI`).toBe("");
    }
  });

  it("keeps the live contract with the recipe on a pass: start, migrate, build, serve, test, stop", () => {
    const { result, calls } = contract();
    expect(result).toMatchObject({ ok: true, verdict: "PASS", problems: [] });
    for (const call of ["supabase start", "supabase db reset", "supabase status -o env", "npm run build", "npm run start", "wait-on -t 60000 http://127.0.0.1:3417", "npx playwright test", "playwright base http://127.0.0.1:3417"]) expect(calls, call).toContain(call);
    expect(calls.match(/supabase stop --no-backup/g)?.length, "the run's trap and the teardown each stop it").toBe(2);
  });

  it("keeps the contract on a failing migration, which fails the run before the build", () => {
    const { result, calls } = contract({ FAIL_MIGRATION: "1" });
    expect(result).toMatchObject({ ok: true, verdict: "FAIL", problems: [] });
    expect(calls).not.toContain("npm run build");
    expect(calls.match(/supabase stop --no-backup/g)?.length).toBe(2);
  });

  it("keeps the contract when the build rewrites a tracked file: the head names the tree served after the run", () => {
    const { result } = contract({ DIRTY_BUILD: "1" });
    expect(result).toMatchObject({ ok: true, verdict: "PASS", problems: [] });
  });
});
