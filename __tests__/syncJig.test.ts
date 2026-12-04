import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as nodeFs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, sep } from "node:path";
import { createRequire } from "node:module";
import { MANIFEST_PATH, drift, generatedHeader, overlaySlots, renderBlocks, renderMarkdown, renderSlots, renderTokens, renderWorkflow, sync as syncTree } from "@/jig/bin/sync-jig.mjs";
import { expectedStartupHooks, judgeProbe, parseEvents } from "@/jig/bin/preflight.mjs";
import { HOST, JIG, hostConfig } from "./paths";

const yaml = createRequire(import.meta.url)("js-yaml") as { load(text: string): unknown };
const SYNC = join(JIG, "bin/sync-jig.mjs");
const PREFLIGHT = join(JIG, "bin/preflight.mjs");
const FIXTURES = join(JIG, "__tests__/fixtures/preflight");
const tmpRoot = mkdtempSync(join(tmpdir(), "sync-jig-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

type Files = Record<string, string>;

const VERSIONS = {
  claude: "2.1.293",
  models: { plan: "claude-fable-5-1", implement: "claude-opus-5-5", review: "claude-opus-5-5", mechanical: "claude-haiku-4-5-20251001" },
};

const BASE: Files = {
  "jig/versions.json": JSON.stringify(VERSIONS),
  "jig.config.json": JSON.stringify({ ci: { outputDir: "scripts/ci" } }),
  "jig/commands/build.md": "---\ndescription: Build it\nmodel: {{models.implement}}\n---\n\n# Build\n\nBody renders {{models.implement}} and `{{config.ci.outputDir}}`, and `{{config.plan.dir}}` from the defaults.\n",
  "jig/agents/reviewer.md": "---\nname: reviewer\ntools: Read\nmodel: {{models.review}}\n---\n\n# Reviewer\n",
  "jig/skills/patterns/SKILL.md": "---\nname: patterns\ndescription: Patterns\n---\n\n# Patterns\n",
  "jig/skills/patterns/references/notes.md": "plain notes, no frontmatter\n",
  "jig/skills/patterns/scripts/run.sh": "#!/bin/sh\necho hi\n",
  "jig/ci/checks.yml":
    "name: checks\non: pull_request\njobs:\n  run:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ${{ github.sha }} ${{ format('{{models.review}}') }} {{config.ci.outputDir}} {{ models.review }}\n",
};

let counter = 0;
function fixture(files: Files = BASE): string {
  const root = join(tmpRoot, `r${counter++}`);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

function run(script: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const res = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

const sync = (root: string, ...args: string[]) => run(SYNC, ["--root", root, ...args]);
const read = (root: string, rel: string) => readFileSync(join(root, rel), "utf8");

describe("sync-jig render", () => {
  it("inserts the header inside the frontmatter and renders tokens in the frontmatter and the body, a key an older config lacks from the defaults", () => {
    const root = fixture();
    expect(sync(root).status).toBe(0);
    expect(read(root, ".claude/commands/build.md")).toBe(
      `---\n${generatedHeader("jig/commands/build.md")}\ndescription: Build it\nmodel: claude-opus-5-5\n---\n\n# Build\n\nBody renders claude-opus-5-5 and \`scripts/ci\`, and \`docs/plans\` from the defaults.\n`,
    );
    const missing = fixture({ ...BASE, "jig/commands/build.md": "---\ndescription: x\n---\n\nUses {{config.verify.nothing}}.\n" });
    expect(sync(missing).stderr).toContain("jig/commands/build.md: missing key config.verify.nothing");
    expect(read(root, ".claude/agents/reviewer.md").split("\n").slice(0, 2)).toEqual(["---", generatedHeader("jig/agents/reviewer.md")]);
    expect(read(root, ".claude/agents/reviewer.md")).toContain("\nmodel: claude-opus-5-5\n");
  });

  it("vendors whole skill directories, copying non-frontmatter files byte-for-byte", () => {
    const root = fixture();
    sync(root);
    expect(read(root, ".claude/skills/patterns/SKILL.md")).toContain(generatedHeader("jig/skills/patterns/SKILL.md"));
    expect(read(root, ".claude/skills/patterns/references/notes.md")).toBe(BASE["jig/skills/patterns/references/notes.md"]);
    expect(read(root, ".claude/skills/patterns/scripts/run.sh")).toBe(BASE["jig/skills/patterns/scripts/run.sh"]);
  });

  it("renders CI templates into ci.outputDir without touching GitHub expressions", () => {
    const root = fixture();
    sync(root);
    const out = read(root, "scripts/ci/checks.yml");
    expect(out.split("\n")[0]).toBe(generatedHeader("jig/ci/checks.yml"));
    expect(out).toContain("echo ${{ github.sha }} ${{ format('{{models.review}}') }} scripts/ci claude-opus-5-5\n");
  });

  it("fails naming the key when a token has no value", () => {
    const root = fixture({ ...BASE, "jig/ci/checks.yml": "x: {{config.ci.missingKey}} {{models.nope}}\n" });
    const res = sync(root, "--check", "--format=verdict");
    expect(res.status).toBe(2);
    expect(res.stdout.trim()).toBe("SYNC_ERROR");
    expect(res.stderr).toContain("missing key config.ci.missingKey");
    expect(res.stderr).toContain("missing key models.nope");
    expect(existsSync(join(root, "scripts/ci/checks.yml"))).toBe(false);
    const multi = fixture({ ...BASE, "jig.config.json": JSON.stringify({ ci: { outputDir: "scripts/ci", cmd: "a\nrm -rf /" } }), "jig/ci/checks.yml": "x: {{config.ci.cmd}}\n" });
    const refused = sync(multi);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain("missing key config.ci.cmd (no single-line scalar value in jig.config.json)");
  });

  it("keeps an {{#if}} block's lines when its key is set and drops them when it is null, never leaving the markers", () => {
    const template = "a: 1\n    # {{#if config.ci.region}}\nb: {{config.ci.region}}\n\n    # {{/if}}\nc: 3\n";
    const ctx = (region: unknown) => ({ config: { ci: { region } }, versions: { models: {} } });
    expect(renderBlocks(template, ctx("eu-west-1"), "t.yml")).toBe("a: 1\nb: {{config.ci.region}}\n\nc: 3\n");
    expect(renderWorkflow(template, ctx("eu-west-1"), "t.yml")).toBe(`${generatedHeader("t.yml")}\na: 1\nb: eu-west-1\n\nc: 3\n`);
    expect(renderWorkflow(template, ctx(null), "t.yml")).toBe(`${generatedHeader("t.yml")}\na: 1\nc: 3\n`);
    expect(() => renderBlocks(template, { config: { ci: {} }, versions: { models: {} } }, "t.yml")).toThrow("t.yml:2: missing key config.ci.region");
    const env = "a: 1\n# {{#if config.ci.awsEnvironment}}\nenvironment: x\n# {{/if}}\n";
    expect(renderBlocks(env, { config: { ci: {} }, versions: { models: {} } }, "t.yml")).toBe("a: 1\n");
    const capture = "a: 1\n# {{#if config.design.capture}}\ndesign-capture: x\n# {{/if}}\n";
    expect(renderBlocks(capture, { config: {}, versions: { models: {} } }, "t.yml")).toBe("a: 1\n");
    expect(() => renderBlocks("# {{#if config.a}}\n# {{#if config.b}}\n# {{/if}}\n# {{/if}}\n", { config: { a: 1, b: 2 }, versions: { models: {} } }, "t.yml")).toThrow("inside the {{#if config.a}} opened at line 1");
    expect(() => renderBlocks("# {{#if config.a}}\nx\n", { config: { a: 1 }, versions: { models: {} } }, "t.yml")).toThrow("t.yml:1: {{#if config.a}} is never closed");
    expect(() => renderBlocks("x\n# {{/if}}\n", { config: {}, versions: { models: {} } }, "t.yml")).toThrow("t.yml:2: {{/if}} with no {{#if}} open");
    expect(() => renderBlocks("# {{ #if config.a }}\nx\n# {{ /if }}\n", { config: { a: null }, versions: { models: {} } }, "t.yml")).toThrow("t.yml:1: a block marker must be a whole line");
    expect(() => renderBlocks("x: 1 # {{#if config.a}}\n", { config: { a: 1 }, versions: { models: {} } }, "t.yml")).toThrow("t.yml:1: a block marker must be a whole line");
    expect(() => renderMarkdown("---\nname: x\n# {{/if}}\n---\nbody\n", { config: {}, versions: { models: {} } }, "t.md")).toThrow("t.md:3: {{/if}} with no {{#if}} open");
  });

  it("expands a {{#secrets}} line into one env entry per secret at its indent, and drops an {{#if}} block on an empty list", () => {
    const template = "env:\n  A: 1\n  # {{#secrets config.verify.secrets}}\nstep:\n  # {{#if config.verify.secrets}}\n  env:\n    # {{#secrets config.verify.secrets}}\n  # {{/if}}\n  run: x\n";
    const ctx = (secrets: unknown) => ({ config: { verify: { secrets } }, versions: { models: {} } });
    expect(renderBlocks(template, ctx(["SUPA_TOKEN", "VERCEL_TOKEN"]), "t.yml")).toBe(
      "env:\n  A: 1\n  SUPA_TOKEN: ${{ secrets.SUPA_TOKEN }}\n  VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}\nstep:\n  env:\n    SUPA_TOKEN: ${{ secrets.SUPA_TOKEN }}\n    VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}\n  run: x\n",
    );
    expect(renderBlocks(template, ctx([]), "t.yml")).toBe("env:\n  A: 1\nstep:\n  run: x\n");
    for (const bad of ["X", [1], ["lower"], ["CLAUDE_CODE_OAUTH_TOKEN"], ["GITHUB_TOKEN"], ["JIG_CROSS_REVIEW_KEY"], ["PROFILE"], ["GH_TOKEN"], ["A", "A"]]) {
      expect(() => renderBlocks("# {{#secrets config.verify.secrets}}\n", ctx(bad), "t.yml"), JSON.stringify(bad)).toThrow("t.yml:1: config.verify.secrets must be a list of distinct secret names");
    }
    expect(() => renderBlocks("# {{#secrets config.verify.secrets}}\n", { config: { verify: {} }, versions: { models: {} } }, "t.yml")).toThrow("t.yml:1: missing key config.verify.secrets");
    for (const typo of ["env: # {{#secrets config.verify.secrets}}", "  # {{#secret config.verify.secrets}}", "  # {{#Secrets config.verify.secrets}}", "  # {{/endif}}"]) {
      expect(() => renderBlocks(`${typo}\n`, ctx([]), "t.yml"), typo).toThrow("t.yml:1: a block marker must be a whole line");
    }
    expect(() => renderBlocks("# {{#secrets config.verify.secrets}}\n", ctx(["TRUE"]), "t.yml")).toThrow("must be a list of distinct secret names");
  });

  it("gives verify.secrets to the prepare steps, the live step and its backstop teardown only, never to an install", () => {
    const config = hostConfig();
    const ctx = { config: { ...config, verify: { ...config.verify, secrets: ["SUPABASE_ACCESS_TOKEN", "VERCEL_TOKEN"] } }, versions: JSON.parse(readFileSync(join(JIG, "versions.json"), "utf8")) };
    type Step = { name?: string; run?: string; env?: Record<string, string> };
    const holders: string[] = [];
    for (const name of readdirSync(join(JIG, "ci")).filter(f => f.endsWith(".yml"))) {
      const out = renderWorkflow(readFileSync(join(JIG, "ci", name), "utf8"), ctx, `jig/ci/${name}`);
      const doc = yaml.load(out) as { jobs: Record<string, { steps?: Step[] }> };
      for (const [job, def] of Object.entries(doc.jobs)) {
        for (const step of def.steps ?? []) {
          const env = step.env ?? {};
          const has = ["SUPABASE_ACCESS_TOKEN", "VERCEL_TOKEN"].filter(n => env[n] === `\${{ secrets.${n} }}`);
          if (!has.length) continue;
          expect(has, `${name} ${job} ${step.name}`).toEqual(["SUPABASE_ACCESS_TOKEN", "VERCEL_TOKEN"]);
          expect(step.run ?? "", `${name} ${job} ${step.name}`).not.toContain(config.ci.install);
          holders.push(`${name} ${job}: ${step.name}`);
        }
      }
      expect(out.match(/secrets\.SUPABASE_ACCESS_TOKEN/g)?.length ?? 0, name).toBe(holders.filter(h => h.startsWith(name)).length);
    }
    expect(holders).toEqual([
      "anvil-graph.yml prepare: Prepare the checkout",
      "dod-checks.yml prepare: Prepare the checkout",
      "live-gate.yml live: Deploy, verify and tear down",
      "live-gate.yml live: Tear down the sandbox (backstop)",
    ]);
  });

  it("renders a slot's default without its markers, or the overlay's lines in its place, byte for byte", () => {
    const source = "# Ship\n\n<!-- jig:slot base -->\nMerge into the base branch.\n<!-- /jig:slot -->\nThen report.\n<!-- jig:slot board -->\nMove it on the board.\n<!-- /jig:slot -->\n";
    expect(renderSlots(source, "s.md")).toBe("# Ship\n\nMerge into the base branch.\nThen report.\nMove it on the board.\n");
    const overlay = "\n<!-- jig:slot base -->\nMerge into `dev`, never `main`.\n\n  - and keep this indent\n<!-- /jig:slot -->\n\n<!-- jig:slot board -->\n<!-- /jig:slot -->\n";
    expect(renderSlots(source, "s.md", overlay, "o.md")).toBe("# Ship\n\nMerge into `dev`, never `main`.\n\n  - and keep this indent\nThen report.\n");
    expect(renderSlots(source, "s.md", "<!-- jig:slot board -->\nOurs.\n<!-- /jig:slot -->\n", "o.md")).toBe("# Ship\n\nMerge into the base branch.\nThen report.\nOurs.\n");
    expect([...overlaySlots(overlay, "o.md").keys()]).toEqual(["base", "board"]);
  });

  it("refuses a broken slot in a source or an overlay, naming the file and line", () => {
    const fail = (text: string) => () => renderSlots(text, "s.md");
    expect(fail("<!-- jig:slot a -->\n<!-- jig:slot b -->\n<!-- /jig:slot -->\n<!-- /jig:slot -->\n")).toThrow("s.md:2: slot b inside slot a, opened at line 1");
    expect(fail("<!-- jig:slot a -->\n<!-- /jig:slot -->\n<!-- jig:slot a -->\n<!-- /jig:slot -->\n")).toThrow("s.md:3: slot a appears twice");
    expect(fail("x\n<!-- jig:slot a -->\ny\n")).toThrow("s.md:2: slot a is never closed");
    expect(fail("x\n<!-- /jig:slot -->\n")).toThrow("s.md:2: a slot closes with none open");
    expect(fail("text <!-- jig:slot a -->\n")).toThrow("s.md:1: a slot marker must be a whole line");
    expect(fail("<!--jig:slot A -->\n")).toThrow("s.md:1: a slot marker must be a whole line");
    expect(() => renderSlots("<!-- jig:slot a -->\nx\n<!-- /jig:slot -->\n", "s.md", "stray\n<!-- jig:slot a -->\n<!-- /jig:slot -->\n", "o.md")).toThrow("o.md:1: text outside a slot");
    expect(() => renderSlots("<!-- jig:slot a -->\nx\n<!-- /jig:slot -->\n", "s.md", "<!-- jig:slot gone -->\ny\n<!-- /jig:slot -->\n", "o.md")).toThrow("o.md: slot gone is not in s.md");
  });

  it("renders a command, an agent and a SKILL.md through the overlay at its path under sync.overlays, and nothing else", () => {
    const slotted = "---\ndescription: Build it\nmodel: {{models.implement}}\n---\n\n# Build\n\n<!-- jig:slot where -->\nIn the project.\n<!-- /jig:slot -->\n";
    const files = {
      ...BASE,
      "jig.config.json": JSON.stringify({ ci: { outputDir: "scripts/ci" }, sync: { overlays: ".jig/overlays" } }),
      "jig/commands/build.md": slotted,
      "jig/agents/reviewer.md": "---\nname: reviewer\n---\n\n<!-- jig:slot rules -->\nGeneric rules.\n<!-- /jig:slot -->\n",
      "jig/skills/patterns/SKILL.md": "---\nname: patterns\n---\n\n<!-- jig:slot layers -->\nNone.\n<!-- /jig:slot -->\n",
      ".jig/overlays/commands/build.md": "<!-- jig:slot where -->\nIn `apps/web`.\n<!-- /jig:slot -->\n",
      ".jig/overlays/skills/patterns/SKILL.md": "<!-- jig:slot layers -->\nOurs.\n<!-- /jig:slot -->\n",
    };
    const root = fixture(files);
    expect(sync(root).status).toBe(0);
    expect(read(root, ".claude/commands/build.md")).toBe(`---\n${generatedHeader("jig/commands/build.md")}\ndescription: Build it\nmodel: claude-opus-5-5\n---\n\n# Build\n\nIn \`apps/web\`.\n`);
    expect(read(root, ".claude/agents/reviewer.md")).toMatch(/\n\nGeneric rules\.\n$/);
    expect(read(root, ".claude/skills/patterns/SKILL.md")).toMatch(/\n\nOurs\.\n$/);
    writeFileSync(join(root, ".jig/overlays/commands/build.md"), "<!-- jig:slot where -->\nElsewhere.\n<!-- /jig:slot -->\n");
    expect(sync(root, "--check", "--format=verdict").stdout.trim(), "an overlay edit is drift").toBe("SYNC_DRIFT");
    expect(read(root, ".claude/commands/build.md"), "check writes nothing").toContain("In `apps/web`.");

    const refused = (extra: Files, config?: unknown) => {
      const r = fixture({ ...files, ...extra, ...(config === undefined ? {} : { "jig.config.json": JSON.stringify({ ci: { outputDir: "scripts/ci" }, sync: { overlays: config } }) }) });
      const res = sync(r);
      expect(existsSync(join(r, ".claude/commands/build.md")), res.stderr).toBe(false);
      return { status: res.status, stderr: res.stderr };
    };
    expect(refused({ ".jig/overlays/commands/gone.md": "" })).toMatchObject({ status: 2, stderr: expect.stringContaining(".jig/overlays/commands/gone.md: no jig source renders it") });
    expect(refused({ ".jig/overlays/skills/patterns/references/notes.md": "" }).stderr).toContain("no jig source renders it");
    expect(refused({}, ".jig/none").stderr).toContain("sync.overlays: .jig/none is not a directory");
    for (const bad of ["jig/overlays", ".claude/overlays", "JIG/overlays"]) expect(refused({}, bad).stderr, bad).toContain(`sync.overlays: ${bad} is inside .claude/ or jig/`);
    for (const bad of ["../x", "/abs", "./x", 3]) expect(refused({}, bad).stderr, String(bad)).toContain("is not a normalised relative path inside the repository");
    const outside = fixture({ "x.md": "" });
    const escaped = fixture(files);
    symlinkSync(outside, join(escaped, "ovl"));
    mkdirSync(join(outside, "sub"));
    writeFileSync(join(escaped, "jig.config.json"), JSON.stringify({ ci: { outputDir: "scripts/ci" }, sync: { overlays: "ovl/sub" } }));
    expect(sync(escaped).stderr).toContain("sync.overlays: ovl/sub resolves outside the repository");
    const linkedDir = fixture(files);
    rmSync(join(linkedDir, ".jig/overlays"), { recursive: true });
    mkdirSync(join(linkedDir, "real-overlays"));
    symlinkSync(join(linkedDir, "real-overlays"), join(linkedDir, ".jig/overlays"));
    expect(sync(linkedDir).stderr).toContain("sync.overlays: .jig/overlays is a symlink");
    const kept = fixture({ ...files, ".jig/overlays/.gitkeep": "" });
    expect(sync(kept).status, "a .gitkeep is not an overlay").toBe(0);
    const linked = fixture({ ...files, "elsewhere.md": "<!-- jig:slot where -->\nx\n<!-- /jig:slot -->\n" });
    rmSync(join(linked, ".jig/overlays/commands/build.md"));
    symlinkSync(join(linked, "elsewhere.md"), join(linked, ".jig/overlays/commands/build.md"));
    expect(sync(linked).stderr).toContain(".jig/overlays/commands/build.md: an overlay must be a plain file, not a symlink");
    const unset = fixture({ ...files, "jig.config.json": JSON.stringify({ ci: { outputDir: "scripts/ci" } }) });
    expect(sync(unset).status).toBe(0);
    expect(read(unset, ".claude/commands/build.md"), "no sync.overlays renders the defaults").toMatch(/\n\nIn the project\.\n$/);
  });

  it("renders every CI template for a project with no AWS role: valid YAML with no credentials step", () => {
    const config = hostConfig();
    const ctx = { config: { ...config, ci: { ...config.ci, awsRegion: null } }, versions: JSON.parse(readFileSync(join(JIG, "versions.json"), "utf8")) };
    for (const name of readdirSync(join(JIG, "ci")).filter(f => f.endsWith(".yml"))) {
      const out = renderWorkflow(readFileSync(join(JIG, "ci", name), "utf8"), ctx, `jig/ci/${name}`);
      expect(out, name).not.toContain("configure-aws-credentials");
      expect(out, name).not.toContain("id-token: write");
      expect(out, name).not.toMatch(/\{\{\s*(?:config|models)\.|\{\{[#/]/);
      expect(() => yaml.load(out), name).not.toThrow();
    }
  });

  it("renders no cross-review job and no cross-review key for a project with review.cross null", () => {
    const config = hostConfig();
    const ctx = { config: { ...config, review: { cross: null } }, versions: JSON.parse(readFileSync(join(JIG, "versions.json"), "utf8")) };
    for (const name of readdirSync(join(JIG, "ci")).filter(f => f.endsWith(".yml"))) {
      const out = renderWorkflow(readFileSync(join(JIG, "ci", name), "utf8"), ctx, `jig/ci/${name}`);
      expect(out.split("\n").filter(l => !/^\s*#/.test(l)).join("\n"), name).not.toContain("JIG_CROSS_REVIEW_KEY");
      expect(out, name).not.toMatch(/^ {2}cross-review:/m);
      expect(() => yaml.load(out), name).not.toThrow();
    }
  });
});

describe("sync-jig --check", () => {
  it("is SYNC_DRIFT before a sync, SYNC_OK after, and SYNC_DRIFT after a one-byte edit to a generated file", () => {
    const root = fixture();
    const before = sync(root, "--check", "--format=verdict");
    expect(before.status).toBe(1);
    expect(before.stdout.trim()).toBe("SYNC_DRIFT");

    expect(sync(root).status).toBe(0);
    const after = sync(root, "--check", "--format=verdict");
    expect(after).toMatchObject({ status: 0, stdout: "SYNC_OK\n", stderr: "" });

    writeFileSync(join(root, ".claude/commands/build.md"), `${read(root, ".claude/commands/build.md")}x`);
    const edited = sync(root, "--check", "--format=verdict");
    expect(edited.status).toBe(1);
    expect(edited.stdout.trim()).toBe("SYNC_DRIFT");
    expect(edited.stderr).toContain("drift: .claude/commands/build.md");
  });

  it("reports a stray file inside a vendored skill directory, and sync refuses to delete it", () => {
    const root = fixture();
    sync(root);
    writeFileSync(join(root, ".claude/skills/patterns/stray.md"), "hand-added\n");
    expect(sync(root, "--check").stderr).toContain("drift: .claude/skills/patterns/stray.md");
    const res = sync(root);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("refusing to delete .claude/skills/patterns/stray.md");
    expect(read(root, ".claude/skills/patterns/stray.md")).toBe("hand-added\n");
  });

  it("leaves overlay files beside the generated ones alone", () => {
    const root = fixture({ ...BASE, ".claude/commands/overlay.md": "---\ndescription: mine\n---\n", ".claude/skills/brand/SKILL.md": "x\n" });
    sync(root);
    expect(sync(root, "--check").status).toBe(0);
    expect(read(root, ".claude/commands/overlay.md")).toBe("---\ndescription: mine\n---\n");
    expect(read(root, ".claude/skills/brand/SKILL.md")).toBe("x\n");
  });
});

describe("sync-jig ownership", () => {
  it("moves rendered CI files when ci.outputDir changes", () => {
    const root = fixture();
    sync(root);
    writeFileSync(join(root, "jig.config.json"), JSON.stringify({ ci: { outputDir: ".github/workflows" } }));
    expect(sync(root, "--check").stderr).toContain("drift: scripts/ci/checks.yml");
    sync(root);
    expect(existsSync(join(root, "scripts/ci/checks.yml"))).toBe(false);
    expect(read(root, ".github/workflows/checks.yml")).toContain("}} .github/workflows claude-opus-5-5");
    expect(JSON.parse(read(root, MANIFEST_PATH)).generated).toContain(".github/workflows/checks.yml");
  });

  it("removes a generated copy whose source was deleted", () => {
    const root = fixture();
    sync(root);
    rmSync(join(root, "jig/agents/reviewer.md"));
    expect(sync(root, "--check").stderr).toContain("drift: .claude/agents/reviewer.md");
    sync(root);
    expect(existsSync(join(root, ".claude/agents/reviewer.md"))).toBe(false);
    expect(sync(root, "--check").status).toBe(0);
  });

  it("keeps a file renamed only in case", () => {
    let calls = 0;
    const fold = (abs: string) =>
      abs.slice(parse(abs).root.length).split(sep).filter(Boolean).reduce((dir, part) => {
        if (existsSync(join(dir, part))) return join(dir, part);
        const names = existsSync(dir) && statSync(dir).isDirectory() ? readdirSync(dir) : [];
        return join(dir, names.find(n => n.toLowerCase() === part.toLowerCase()) ?? part);
      }, parse(abs).root);
    const folding = new Proxy({ ...nodeFs }, {
      get: (target, key) => {
        const real = Reflect.get(target, key);
        if (typeof real !== "function") return real;
        return (first: unknown, ...rest: unknown[]) => {
          calls++;
          return real(typeof first === "string" ? fold(first) : first, ...rest);
        };
      },
    }) as typeof nodeFs;
    const probe = join(tmpRoot, "case-probe");
    writeFileSync(probe, "");
    const caseInsensitive = existsSync(join(tmpRoot, "CASE-PROBE"));
    const disks: { label: string; fs?: typeof nodeFs }[] = [{ label: "folding fs", fs: folding }, ...(caseInsensitive ? [{ label: "real disk" }] : [])];
    for (const { label, fs } of disks) {
      const root = fixture();
      const opts = fs ? { fs } : {};
      syncTree(root, opts);
      writeFileSync(join(root, ".claude/skills/patterns/.DS_Store"), "x");
      renameSync(join(root, "jig/agents/reviewer.md"), join(root, "jig/agents/Reviewer.md"));
      renameSync(join(root, "jig/skills/patterns"), join(root, "jig/skills/Patterns"));
      expect(drift(root, opts), label).toEqual(expect.arrayContaining([".claude/agents/Reviewer.md", ".claude/skills/Patterns/references/notes.md", ".claude/skills/Patterns/scripts/run.sh"]));
      syncTree(root, opts);
      expect(readdirSync(join(root, ".claude/agents")), label).toEqual(["Reviewer.md"]);
      expect(read(root, ".claude/agents/Reviewer.md"), label).toContain(generatedHeader("jig/agents/Reviewer.md"));
      expect(readdirSync(join(root, ".claude/skills")), label).toEqual(["Patterns"]);
      expect(read(root, ".claude/skills/Patterns/references/notes.md"), label).toBe(BASE["jig/skills/patterns/references/notes.md"]);
      expect(read(root, ".claude/skills/Patterns/scripts/run.sh"), label).toBe(BASE["jig/skills/patterns/scripts/run.sh"]);
      expect(drift(root, opts), label).toEqual([]);
      expect(drift(root), label).toEqual([]);

      renameSync(join(root, ".claude/skills/Patterns"), join(root, ".claude/skills/patterns"));
      syncTree(root, opts);
      expect(readdirSync(join(root, ".claude/skills")), `${label}: a directory left in its old case`).toEqual(["Patterns"]);
      expect(drift(root, opts), label).toEqual([]);

      renameSync(join(root, "jig/skills/Patterns/references/notes.md"), join(root, "jig/skills/Patterns/references/NOTES.md"));
      renameSync(join(root, ".claude/skills/Patterns/references/notes.md"), join(root, ".claude/skills/Patterns/references/NOTES.md"));
      syncTree(root, opts);
      expect(readdirSync(join(root, ".claude/skills/Patterns/references")), `${label}: a target already renamed on disk is never the removal`).toEqual(["NOTES.md"]);
      expect(drift(root, opts), label).toEqual([]);

      renameSync(join(root, ".claude/skills/Patterns/references/NOTES.md"), join(root, ".claude/skills/Patterns/references/notes.md"));
      rmSync(join(root, "jig/skills/Patterns/references/NOTES.md"));
      syncTree(root, opts);
      expect(existsSync(join(root, ".claude/skills/Patterns/references")), `${label}: a stale copy the manifest names in other case`).toBe(false);

      rmSync(join(root, MANIFEST_PATH));
      renameSync(join(root, "jig/agents/Reviewer.md"), join(root, "jig/agents/reviewer.md"));
      syncTree(root, opts);
      expect(readdirSync(join(root, ".claude/agents")), `${label}: a header-marked file the manifest no longer lists`).toEqual(["reviewer.md"]);
      expect(drift(root, opts), label).toEqual([]);

      const listed = fixture({ ...BASE, ".claude/commands/Foo.md": "hand-written\n", [MANIFEST_PATH]: JSON.stringify({ generated: [".claude/commands/foo.md"] }) });
      expect(syncTree(listed, opts).removed, `${label}: a hand-written file a manifest path names in other case is kept`).toEqual([]);
      expect(read(listed, ".claude/commands/Foo.md"), label).toBe("hand-written\n");
    }
    const variant = `---\n${generatedHeader("jig/commands/foo.md")}\n---\n`;
    const stale = fixture({ ...BASE, ".claude/commands/Foo.md": variant, [MANIFEST_PATH]: JSON.stringify({ generated: [".claude/commands/foo.md"] }) });
    expect(sync(stale).status).toBe(0);
    expect(existsSync(join(stale, ".claude/commands/Foo.md")) && read(stale, ".claude/commands/Foo.md"), "a stale manifest path never reaches a file that differs from it in case").toBe(caseInsensitive ? false : variant);
    expect(calls, "the folding fs is the one sync reads and writes through").toBeGreaterThan(0);
  });

  it.skipIf(process.platform === "win32")("keeps a vendored file's mode and reports mode drift", () => {
    const root = fixture();
    chmodSync(join(root, "jig/skills/patterns/scripts/run.sh"), 0o755);
    sync(root);
    expect(statSync(join(root, ".claude/skills/patterns/scripts/run.sh")).mode & 0o777).toBe(0o755);
    chmodSync(join(root, ".claude/skills/patterns/scripts/run.sh"), 0o644);
    expect(sync(root, "--check").stderr).toContain("drift: .claude/skills/patterns/scripts/run.sh");
  });

  it("removes a byte-for-byte skill file whose source was deleted", () => {
    const root = fixture();
    sync(root);
    rmSync(join(root, "jig/skills/patterns/scripts/run.sh"));
    sync(root);
    expect(existsSync(join(root, ".claude/skills/patterns/scripts"))).toBe(false);
    expect(sync(root, "--check").status).toBe(0);
  });

  it("records a sha256 for each byte-for-byte copy, and keeps a file moved back into the overlay at the same path", () => {
    const root = fixture();
    sync(root);
    const manifest = JSON.parse(read(root, MANIFEST_PATH));
    expect(Object.keys(manifest.sha256)).toEqual([".claude/skills/patterns/references/notes.md", ".claude/skills/patterns/scripts/run.sh"]);
    expect(manifest.sha256[".claude/skills/patterns/references/notes.md"]).toMatch(/^[0-9a-f]{64}$/);
    rmSync(join(root, "jig/commands/build.md"));
    writeFileSync(join(root, ".claude/commands/build.md"), read(root, ".claude/commands/build.md").split("\n").filter(l => !l.includes("by sync-jig")).join("\n"));
    rmSync(join(root, "jig/skills/patterns/references/notes.md"));
    writeFileSync(join(root, ".claude/skills/patterns/references/notes.md"), "plain notes, now the overlay's\n");
    const res = sync(root);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain("kept .claude/commands/build.md");
    expect(res.stderr).toContain("kept .claude/skills/patterns/references/notes.md");
    expect(read(root, ".claude/commands/build.md")).toContain("# Build");
    expect(read(root, ".claude/skills/patterns/references/notes.md")).toBe("plain notes, now the overlay's\n");
    expect(JSON.parse(read(root, MANIFEST_PATH)).generated).not.toContain(".claude/commands/build.md");
    expect(sync(root, "--check").stderr).not.toContain(".claude/commands/build.md");
  });

  it("refuses to overwrite a byte-for-byte copy edited by hand, and a manifest entry with no hash is not proof", () => {
    const root = fixture();
    sync(root);
    writeFileSync(join(root, ".claude/skills/patterns/references/notes.md"), "edited by hand\n");
    writeFileSync(join(root, "jig/skills/patterns/references/notes.md"), "new upstream notes\n");
    const res = sync(root);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("refusing to overwrite .claude/skills/patterns/references/notes.md: it is not a sync-jig output, or it changed since sync-jig wrote it");
    expect(read(root, ".claude/skills/patterns/references/notes.md")).toBe("edited by hand\n");
    const legacy = fixture();
    sync(legacy);
    const manifest = JSON.parse(read(legacy, MANIFEST_PATH));
    writeFileSync(join(legacy, MANIFEST_PATH), JSON.stringify({ generated: manifest.generated }));
    rmSync(join(legacy, "jig/skills/patterns/scripts/run.sh"));
    expect(sync(legacy).stderr).toContain("kept .claude/skills/patterns/scripts/run.sh");
    expect(existsSync(join(legacy, ".claude/skills/patterns/scripts/run.sh"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("never writes through a symlinked target", () => {
    const root = fixture();
    const outside = join(tmpRoot, `link-target-${counter}.md`);
    writeFileSync(outside, "outside\n");
    mkdirSync(join(root, ".claude/agents"), { recursive: true });
    symlinkSync(outside, join(root, ".claude/agents/reviewer.md"));
    const res = sync(root);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("refusing to write .claude/agents/reviewer.md: it is a symlink");
    expect(readFileSync(outside, "utf8")).toBe("outside\n");

    const dirLinked = fixture();
    const elsewhere = join(tmpRoot, `elsewhere-${counter}`);
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(dirLinked, ".claude"));
    const viaDir = sync(dirLinked);
    expect(viaDir.status).toBe(2);
    expect(viaDir.stderr).toContain("refusing to write .claude/commands/build.md: it is a symlink, or under one that leaves the repository");
    expect(readdirSync(elsewhere)).toEqual([]);

    const settingsLinked = fixture({ ...BASE, "jig/hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/bin/x.mjs" }] }] } }) });
    mkdirSync(join(settingsLinked, ".claude"), { recursive: true });
    const settingsOut = join(tmpRoot, `settings-${counter}.json`);
    writeFileSync(settingsOut, "{}\n");
    symlinkSync(settingsOut, join(settingsLinked, ".claude/settings.json"));
    const viaSettings = sync(settingsLinked);
    expect(viaSettings.status).toBe(2);
    expect(viaSettings.stderr).toContain("refusing to write .claude/settings.json: it is a symlink");
    expect(readFileSync(settingsOut, "utf8")).toBe("{}\n");
  });

  it("refuses to overwrite a hand-written file it does not own, before writing anything", () => {
    const root = fixture({ ...BASE, ".claude/agents/reviewer.md": "hand-written\n" });
    const res = sync(root);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("refusing to overwrite .claude/agents/reviewer.md");
    expect(read(root, ".claude/agents/reviewer.md")).toBe("hand-written\n");
    expect(existsSync(join(root, ".claude/commands/build.md"))).toBe(false);
    expect(existsSync(join(root, MANIFEST_PATH))).toBe(false);
  });

  it("never deletes an unmarked repo file a tampered manifest names", () => {
    const root = fixture({ ...BASE, "package.json": "{}\n", ".claude/settings.json": "{}\n" });
    sync(root);
    mkdirSync(join(root, "jig/bin"), { recursive: true });
    writeFileSync(join(root, "jig/bin/tool.mjs"), `// ${generatedHeader("x")}\n`);
    writeFileSync(join(root, "notes.md"), `prose quoting ${generatedHeader("x")}\n`);
    writeFileSync(join(root, MANIFEST_PATH), JSON.stringify({ generated: ["package.json", ".claude/settings.json", "jig/bin/tool.mjs", "notes.md"] }));
    const res = sync(root);
    expect(res.status).toBe(0);
    expect(res.stderr).toContain("kept package.json");
    expect(read(root, "package.json")).toBe("{}\n");
    expect(read(root, ".claude/settings.json")).toBe("{}\n");
    expect(existsSync(join(root, "jig/bin/tool.mjs"))).toBe(true);
    expect(existsSync(join(root, "notes.md"))).toBe(true);
    expect(JSON.parse(read(root, MANIFEST_PATH)).generated).not.toContain("package.json");
    expect(sync(root, "--check").status).toBe(0);
  });

  it("ignores manifest entries that escape the repository", () => {
    const root = fixture();
    sync(root);
    const outside = join(tmpRoot, `outside-${counter}.txt`);
    writeFileSync(outside, "keep\n");
    writeFileSync(join(root, MANIFEST_PATH), JSON.stringify({ generated: [`../${basename(outside)}`, outside] }));
    expect(sync(root).status).toBe(0);
    expect(readFileSync(outside, "utf8")).toBe("keep\n");
  });

  it("rejects a ci.outputDir inside the repo root, .claude/ or jig/", () => {
    for (const outputDir of [".", ".claude/ci", "jig/out", "../elsewhere"]) {
      const root = fixture({ ...BASE, "jig.config.json": JSON.stringify({ ci: { outputDir } }) });
      const res = sync(root);
      expect(res.status, outputDir).toBe(2);
      expect(res.stderr, outputDir).toContain("ci.outputDir must be a relative directory");
    }
  });

  it("copies skill files other than SKILL.md byte-for-byte even when they start with a rule", () => {
    const body = "---\nintro\n---\n-----\n";
    const root = fixture({ ...BASE, "jig/skills/patterns/references/rule.md": body });
    expect(sync(root).status).toBe(0);
    expect(read(root, ".claude/skills/patterns/references/rule.md")).toBe(body);
  });

  it("skips OS and editor junk on both sides", () => {
    const root = fixture({ ...BASE, "jig/skills/patterns/.DS_Store": "x" });
    sync(root);
    expect(existsSync(join(root, ".claude/skills/patterns/.DS_Store"))).toBe(false);
    writeFileSync(join(root, ".claude/skills/patterns/.SKILL.md.swp"), "x");
    expect(sync(root, "--check").status).toBe(0);
  });

  it("headers an empty frontmatter block and refuses a byte-order-marked one", () => {
    const empty = fixture({ ...BASE, "jig/commands/empty.md": "---\n---\nbody\n" });
    sync(empty);
    expect(read(empty, ".claude/commands/empty.md")).toBe(`---\n${generatedHeader("jig/commands/empty.md")}\n---\nbody\n`);
    const bom = fixture({ ...BASE, "jig/commands/bom.md": "\uFEFF---\nmodel: {{models.review}}\n---\n" });
    const res = sync(bom);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("jig/commands/bom.md: frontmatter is not parseable");
  });

  it("names the manifest when it is not JSON", () => {
    const root = fixture();
    sync(root);
    writeFileSync(join(root, MANIFEST_PATH), "{");
    const res = sync(root, "--check");
    expect(res.status).toBe(2);
    expect(res.stderr).toContain(`${MANIFEST_PATH} is not valid JSON`);
  });
});

const PLUGIN_HOOKS = {
  hooks: {
    Stop: [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/dod-stop-gate.mjs"', timeout: 1200 }] }],
    PreToolUse: [{ matcher: "Bash|Write|Edit", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/guardrail.mjs"', timeout: 30 }] }],
  },
};

const FOREIGN_SETTINGS = {
  permissions: { allow: ["Bash(npm run *)"] },
  hooks: {
    SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "bash scripts/gc.sh", timeout: 30 }] }],
    PreToolUse: [{ matcher: "Write|Edit", hooks: [{ type: "command", command: "node scripts/prose-hook.mjs" }] }],
  },
};

describe("sync-jig hooks → .claude/settings.json", () => {
  const withHooks = (settings: unknown = FOREIGN_SETTINGS, hooks: unknown = PLUGIN_HOOKS) =>
    fixture({ ...BASE, "jig/hooks/hooks.json": JSON.stringify(hooks), ".claude/settings.json": JSON.stringify(settings, null, 2) + "\n" });
  const settingsOf = (root: string) => JSON.parse(read(root, ".claude/settings.json"));

  it("merges additively: a foreign PreToolUse entry and every other key are kept", () => {
    const root = withHooks();
    expect(sync(root).status).toBe(0);
    const s = settingsOf(root);
    expect(s.permissions).toEqual(FOREIGN_SETTINGS.permissions);
    expect(s.hooks.SessionStart).toEqual(FOREIGN_SETTINGS.hooks.SessionStart);
    expect(s.hooks.PreToolUse[0]).toEqual(FOREIGN_SETTINGS.hooks.PreToolUse[0]);
    expect(s.hooks.PreToolUse[1].hooks[0].command).toBe('node "${JIG_HOOK_ROOT:-${CLAUDE_PROJECT_DIR}/jig}/bin/guardrail.mjs"');
    expect(s.hooks.Stop[0].hooks[0]).toEqual({ type: "command", command: 'node "${JIG_HOOK_ROOT:-${CLAUDE_PROJECT_DIR}/jig}/bin/dod-stop-gate.mjs"', timeout: 1200 });
  });

  it("replaces an entry rendered before JIG_HOOK_ROOT, never keeping it beside the new one", () => {
    const legacy = structuredClone(FOREIGN_SETTINGS) as typeof FOREIGN_SETTINGS & { hooks: Record<string, unknown[]> };
    legacy.hooks.Stop = [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PROJECT_DIR}/jig/bin/dod-stop-gate.mjs"', timeout: 1200 }] }];
    const root = withHooks(legacy);
    expect(sync(root).status).toBe(0);
    const commands = settingsOf(root).hooks.Stop.flatMap((g: { hooks: { command: string }[] }) => g.hooks.map(h => h.command));
    expect(commands).toEqual(['node "${JIG_HOOK_ROOT:-${CLAUDE_PROJECT_DIR}/jig}/bin/dod-stop-gate.mjs"']);
  });

  it("is idempotent and reported as drift until synced", () => {
    const root = withHooks();
    expect(sync(root, "--check").stderr).toContain("drift: .claude/settings.json");
    sync(root);
    const once = read(root, ".claude/settings.json");
    expect(sync(root, "--check", "--format=verdict").stdout.trim()).toBe("SYNC_OK");
    sync(root);
    expect(read(root, ".claude/settings.json")).toBe(once);
  });

  it("replaces its own entries when hooks.json changes, never duplicating them", () => {
    const root = withHooks();
    sync(root);
    const changed = structuredClone(PLUGIN_HOOKS);
    changed.hooks.Stop[0].hooks[0].timeout = 600;
    writeFileSync(join(root, "jig/hooks/hooks.json"), JSON.stringify(changed));
    sync(root);
    const s = settingsOf(root);
    expect(s.hooks.Stop).toHaveLength(1);
    expect(s.hooks.Stop[0].hooks[0].timeout).toBe(600);
    expect(s.hooks.PreToolUse).toHaveLength(2);
  });

  it("removes only its own entries when hooks.json is gone", () => {
    const root = withHooks();
    sync(root);
    rmSync(join(root, "jig/hooks/hooks.json"));
    sync(root);
    expect(settingsOf(root)).toEqual(FOREIGN_SETTINGS);
  });

  it("keeps a foreign hook that shares a group with a jig one", () => {
    const root = withHooks();
    sync(root);
    const s = settingsOf(root);
    s.hooks.Stop[0].hooks.push({ type: "command", command: "echo mine" });
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify(s));
    sync(root);
    const after = settingsOf(root);
    expect(after.hooks.Stop.flatMap((g: { hooks: { command: string }[] }) => g.hooks.map(h => h.command))).toEqual(["echo mine", 'node "${JIG_HOOK_ROOT:-${CLAUDE_PROJECT_DIR}/jig}/bin/dod-stop-gate.mjs"']);
  });

  it("creates the settings file when missing, and never lists it in the manifest", () => {
    const root = fixture({ ...BASE, "jig/hooks/hooks.json": JSON.stringify(PLUGIN_HOOKS) });
    expect(sync(root).status).toBe(0);
    expect(settingsOf(root).hooks.Stop).toHaveLength(1);
    expect(JSON.parse(read(root, MANIFEST_PATH)).generated).not.toContain(".claude/settings.json");
  });

  it("refuses a settings file or hooks.json it cannot parse, writing nothing", () => {
    const bad = fixture({ ...BASE, "jig/hooks/hooks.json": JSON.stringify(PLUGIN_HOOKS), ".claude/settings.json": "{ nope" });
    const res = sync(bad);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain(".claude/settings.json is not valid JSON");
    expect(existsSync(join(bad, MANIFEST_PATH))).toBe(false);
    const shape = withHooks(FOREIGN_SETTINGS, { hooks: { Stop: { hooks: [] } } });
    expect(sync(shape).stderr).toContain("jig/hooks/hooks.json: expected");
  });
});

describe("sync-jig against this repository", () => {
  it("the vendored .claude copies and rendered CI files match jig/", () => {
    const res = run(SYNC, ["--root", HOST, "--check", "--format=verdict"]);
    expect(res.stderr).toBe("");
    expect(res.stdout.trim()).toBe("SYNC_OK");
  });

  it("each vendored copy differs from its jig source, slots filled from the overlay, only in the header and the rendered tokens", () => {
    const manifest: string[] = JSON.parse(readFileSync(join(HOST, MANIFEST_PATH), "utf8")).generated;
    const vendored = manifest.filter(rel => rel.startsWith(".claude/") && rel.endsWith(".md"));
    expect(vendored.length).toBeGreaterThan(0);
    const config = hostConfig();
    const ctx = { config, versions: JSON.parse(readFileSync(join(JIG, "versions.json"), "utf8")) };
    const overlays: string | null = config.sync?.overlays ?? null;
    for (const rel of vendored) {
      const source = rel.replace(/^\.claude\//, "jig/");
      const overlay = overlays && join(HOST, overlays, source.replace(/^jig\//, ""));
      const raw = readFileSync(join(HOST, source), "utf8");
      const src = (overlay && existsSync(overlay) ? renderSlots(raw, source, readFileSync(overlay, "utf8"), overlay) : renderSlots(raw, source)).split("\n");
      const out = readFileSync(join(HOST, rel), "utf8").split("\n");
      expect(out[1], rel).toBe(generatedHeader(source));
      const rest = [out[0], ...out.slice(2)];
      expect(rest.length, rel).toBe(src.length);
      rest.forEach((line, k) => {
        if (line !== src[k]) expect(renderTokens(src[k], ctx, source), `${rel}:${k + 1}`).toBe(line);
      });
    }
  });
});

const SETTINGS = {
  hooks: {
    SessionStart: [
      { matcher: "startup", hooks: [{ type: "command", command: "true" }, { type: "command", command: "true" }] },
      { matcher: "resume", hooks: [{ type: "command", command: "true" }] },
    ],
  },
};

const SHIM = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "$FAKE_VERSION (Claude Code)"; exit 0; fi
cat "$FAKE_PROBE"
exit 1
`;

function preflightRoot(): { root: string; bin: string } {
  const root = fixture({ "jig/versions.json": JSON.stringify(VERSIONS), ".claude/settings.json": JSON.stringify(SETTINGS), "bin/claude": SHIM });
  const bin = join(root, "bin/claude");
  chmodSync(bin, 0o755);
  return { root, bin };
}

function preflight(version: string, args: string[] = [], probe = join(FIXTURES, "probe-full.jsonl")) {
  const { root, bin } = preflightRoot();
  return run(PREFLIGHT, ["--root", root, ...args], { ...process.env, JIG_CLAUDE_BIN: bin, FAKE_VERSION: version, FAKE_PROBE: probe });
}

function probeVariant(edit: (events: Record<string, unknown>[]) => Record<string, unknown>[]): string {
  const events = parseEvents(readFileSync(join(FIXTURES, "probe-full.jsonl"), "utf8"));
  const path = join(tmpRoot, `probe-${counter++}.jsonl`);
  writeFileSync(path, edit(events).map(e => JSON.stringify(e)).join("\n"));
  return path;
}

describe("preflight", () => {
  it("exits 2 with the install hint below the floor", () => {
    const res = preflight("2.1.100");
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("2.1.100 is below the pinned floor 2.1.293");
    expect(res.stderr).toContain("npm i -g @anthropic-ai/claude-code@2.1.293");
  });

  it("exits 2 with the install hint when the CLI is missing", () => {
    const res = run(PREFLIGHT, ["--root", preflightRoot().root], { ...process.env, JIG_CLAUDE_BIN: join(tmpRoot, "no-such-claude") });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("npm i -g @anthropic-ai/claude-code@2.1.293");
  });

  it("reads the plugin's own versions.json when the project has no jig/versions.json, and the project's when it has one", () => {
    const plugin = fixture({ "bin/preflight.mjs": readFileSync(PREFLIGHT, "utf8"), "versions.json": JSON.stringify({ ...VERSIONS, claude: "9.9.9" }) });
    const { root, bin } = preflightRoot();
    const env = { ...process.env, JIG_CLAUDE_BIN: bin, FAKE_VERSION: "2.1.300", FAKE_PROBE: join(FIXTURES, "probe-full.jsonl") };
    const project = run(join(plugin, "bin/preflight.mjs"), ["--root", root], env);
    expect([project.status, project.stdout.trim()]).toEqual([0, "preflight: claude 2.1.300 ≥ 2.1.293"]);
    rmSync(join(root, "jig"), { recursive: true });
    const own = run(join(plugin, "bin/preflight.mjs"), ["--root", root], env);
    expect(own.status).toBe(2);
    expect(own.stderr).toContain("2.1.300 is below the pinned floor 9.9.9");
    rmSync(join(plugin, "versions.json"));
    const none = run(join(plugin, "bin/preflight.mjs"), ["--root", root], env);
    expect(none.status).toBe(1);
    expect(none.stderr).toContain(`jig/versions.json not found under ${root}, and the plugin has no `);
    expect(none.stderr.trim()).toMatch(/\/versions\.json$/);
  });

  it("--quiet is silent at the floor and on a missing CLI outside a headless run, never below the floor", () => {
    const ok = preflight("2.1.293", ["--quiet"]);
    expect([ok.status, ok.stdout, ok.stderr]).toEqual([0, "", ""]);
    const root = preflightRoot().root;
    const missing = (headless: string) => run(PREFLIGHT, ["--root", root, "--quiet"], { ...process.env, JIG_CLAUDE_BIN: join(tmpRoot, "no-such-claude"), JIG_HEADLESS: headless });
    expect([missing("").status, missing("").stderr]).toEqual([0, ""]);
    expect(missing("1").status).toBe(2);
    const old = preflight("2.1.100", ["--quiet"]);
    expect(old.status).toBe(2);
    expect(old.stderr).toContain("below the pinned floor");
  });

  it("exits 0 at the floor and above", () => {
    expect(preflight("2.1.293").status).toBe(0);
    expect(preflight("2.2.0").status).toBe(0);
  });

  it("passes a probe whose init lists anvil-headless and fires every startup hook (captured from a real 2.1.293 session)", () => {
    const res = preflight("2.1.293", ["--probe"]);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
  });

  it("exits 3 on a --bare session (captured from a real 2.1.293 session)", () => {
    const res = preflight("2.1.293", ["--probe"], join(FIXTURES, "probe-bare.jsonl"));
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("does not list the anvil-headless command");
    expect(res.stderr).toContain("0 of 2 SessionStart hook(s)");
  });

  it("exits 3 when init lacks the skill", () => {
    const probe = probeVariant(events =>
      events.map(e => (e.subtype === "init" ? { ...e, slash_commands: ["anvil"], skills: ["anvil"] } : e)),
    );
    const res = preflight("2.1.293", ["--probe"], probe);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("does not list the anvil-headless command");
  });

  it("exits 3 when a startup hook did not fire", () => {
    let dropped = false;
    const probe = probeVariant(events =>
      events.filter(e => {
        if (!dropped && e.subtype === "hook_started") return !(dropped = true);
        return true;
      }),
    );
    const res = preflight("2.1.293", ["--probe"], probe);
    expect(res.status).toBe(3);
    expect(res.stderr).toContain("1 of 2 SessionStart hook(s)");
  });

  it("exits 3 when the output has no init event", () => {
    const probe = probeVariant(() => []);
    expect(preflight("2.1.293", ["--probe"], probe).status).toBe(3);
  });

  it("counts only command hooks whose matcher fires on startup", () => {
    expect(expectedStartupHooks(SETTINGS)).toBe(2);
    expect(expectedStartupHooks({ hooks: { SessionStart: [{ hooks: [{ type: "command" }] }, { matcher: "startup|resume", hooks: [{ type: "command" }, { type: "prompt" }] }] } })).toBe(2);
    expect(expectedStartupHooks({})).toBe(0);
  });

  it("judges the probe against the required command name", () => {
    const events = parseEvents(readFileSync(join(FIXTURES, "probe-full.jsonl"), "utf8"));
    expect(judgeProbe(events, { requireCommand: "forge", expectedHooks: 2 })).toEqual([]);
    expect(judgeProbe(events, { requireCommand: "nope", expectedHooks: 2 })).toHaveLength(1);
  });
});
