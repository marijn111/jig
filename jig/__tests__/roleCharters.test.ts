import { afterAll, describe, expect, it } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AGENT_KEYS, parseFrontmatter } from "@/jig/bin/validate-shim.mjs";
import { SLOT_OPEN, drift, generatedHeader, plan, renderSlots, sync } from "@/jig/bin/sync-jig.mjs";
import { JIG } from "./paths";

type Json = Record<string, any>;

const ROLES = ["designer", "pm", "po-review", "tech-review"];
const SLOTS: Record<string, string[]> = { pm: ["never-delegated", "product-context"], "po-review": ["product-context"], "tech-review": [], designer: ["design-system"] };
const FIELDS: Record<string, string[]> = {
  pm: ["decision", "answer", "refer", "letter", "reasoning"],
  "po-review": ["verdict", "pass", "object", "objection"],
  "tech-review": ["verdict", "pass", "object", "objection"],
  designer: ["verdict", "pass", "object", "objection"],
};
const REACH = ["pm", "po-review", "tech-review"];
const PHRASE = "outside the next worker's branch";

const source = (role: string) => readFileSync(join(JIG, "roles", `${role}.md`), "utf8");
const versions = JSON.parse(readFileSync(join(JIG, "versions.json"), "utf8"));

describe("the role charters", () => {
  it("are exactly the four roles", () => {
    expect(readdirSync(join(JIG, "roles")).sort()).toEqual(ROLES.map(r => `${r}.md`));
  });

  it.each(ROLES)("%s: frontmatter within AGENT_KEYS, read tools only, its model tier, and the runner it runs under", role => {
    const fm = parseFrontmatter(source(role)) as { data: Json; warnings: string[] };
    expect(fm.warnings).toEqual([]);
    expect(Object.keys(fm.data).filter(k => !AGENT_KEYS.includes(k))).toEqual([]);
    expect(fm.data).toMatchObject({ name: role, tools: "Read, Grep, Glob", model: role === "pm" ? "{{models.plan}}" : "{{models.review}}", effort: "xhigh", maxTurns: 40 });
    expect(fm.data.description).toContain("runs only under the factory's session runner");
    expect(source(role).split("\n").filter(l => /^tools:/.test(l))).toEqual(["tools: Read, Grep, Glob"]);
  });

  it.each(ROLES)("%s: renders with no overlay, holds its slots, and takes no config token", role => {
    const text = source(role);
    const rendered = renderSlots(text, `roles/${role}.md`);
    expect(rendered).not.toContain("jig:slot");
    const slots = text.split("\n").flatMap(l => SLOT_OPEN.exec(l)?.[1] ?? []);
    expect(slots.sort()).toEqual(SLOTS[role]);
    expect(text).not.toMatch(/\{\{\s*config\./);
  });

  it.each(ROLES)("%s: names the fields of its one structured answer", role => {
    const { body } = parseFrontmatter(source(role));
    for (const field of FIELDS[role]) expect(body, field).toContain(`\`${field}\``);
  });

  it.each(REACH)("%s: carries the rule on what the next worker can carry out, on one line", role => {
    const lines = source(role).split("\n");
    expect(lines.filter(l => l.includes(PHRASE)).length).toBeGreaterThanOrEqual(2);
    const text = source(role);
    for (const what of ["Definition of Done", "Escalations", "Residuals", "Decisions chapters", "stamps", "Depends on or Files", "the base branch included", "secrets", "any system outside the repository", "a person's hands", "a wait"]) {
      expect(text, what).toContain(what);
    }
  });

  it.each(ROLES)("%s: reads the owner's word from the base copy, and the run's plan only for the card and the stamps", role => {
    const text = source(role).replace(/\n\s*/g, " ");
    expect(text).toContain("The path of the plan's base copy, from the default branch");
    expect(text).toContain("Use it only for the card and for which steps are stamped done");
    expect(text).toContain("trust the base copy where the two differ");
  });

  it("has the designer take its standard only from the files the prompt names", () => {
    const text = source("designer").replace(/\n\s*/g, " ");
    expect(text).toContain("The path of the project's design-system doc, from the default branch");
    expect(text).toContain("Take your standard only from the files the prompt names.");
    expect(text).not.toMatch(/the one the project's `CLAUDE\.md`/);
  });

  it("has the PM refer a pick that needs the next worker to reach outside its branch, and the reviewers object to one", () => {
    expect(source("pm")).toContain(`the pick needs work ${PHRASE}, a person's hands or a wait;`);
    for (const role of ["po-review", "tech-review"]) expect(source(role), role).toContain(`Object to a pick that needs work ${PHRASE}, a person's hands or a wait`);
  });
});

describe("sync renders the roles only for a factory", () => {
  const tmp = mkdtempSync(join(tmpdir(), "jig-roles-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  let n = 0;

  const FACTORY = {
    policy: "docs/factory/policy.md",
    log: "docs/factory/decisions",
    neverDelegate: [{ class: "outreach", paths: ["^outreach/"], keywords: [] }],
    delegable: { kinds: ["infra"], questionPaths: ["^docs/"] },
    budget: { sessionCeilingUsd: 2 },
  };

  /** A copy of the test host with `factory` as its section (left out when undefined) and `files` written into it. */
  function host(factory: Json | null | undefined, files: Record<string, string> = {}) {
    const root = join(tmp, `h${n++}`);
    cpSync(join(JIG, "__tests__/host"), root, { recursive: true });
    symlinkSync(JIG, join(root, "jig"), "dir");
    const config: Json = JSON.parse(readFileSync(join(root, "jig.config.json"), "utf8"));
    if (factory !== undefined) {
      config.factory = factory;
      if (factory === null) config.reasons = { ...config.reasons, factory: "no factory yet" };
    }
    writeFileSync(join(root, "jig.config.json"), JSON.stringify(config, null, 2));
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), content);
    }
    return root;
  }
  const targets = (root: string) => plan(root).entries.map((e: { target: string }) => e.target);
  const roleTargets = (root: string) => targets(root).filter((t: string) => t.startsWith(".jig/roles/"));

  it("renders the four to .jig/roles/ when factory.policy is set, and none to .claude/agents/", () => {
    const on = host(FACTORY);
    expect(roleTargets(on)).toEqual(ROLES.map(r => `.jig/roles/${r}.md`));
    const agents = (root: string) => targets(root).filter((t: string) => t.startsWith(".claude/agents/"));
    expect(agents(on)).toEqual(agents(host(undefined)));
    for (const role of ROLES) expect(agents(on)).not.toContain(`.claude/agents/${role}.md`);
    const pm = plan(on).entries.find((e: { target: string }) => e.target === ".jig/roles/pm.md")!.content.toString("utf8");
    expect(pm.split("\n").slice(0, 3)).toEqual(["---", generatedHeader("jig/roles/pm.md"), "name: pm"]);
    expect(pm).toContain(`\nmodel: ${versions.models.plan}\n`);
    expect(pm).toContain("\ntools: Read, Grep, Glob\n");
    expect(pm).not.toContain("jig:slot");
  });

  it("renders none with factory.policy null or no factory section, and the rest as before", () => {
    const off = host(undefined);
    expect(roleTargets(off)).toEqual([]);
    expect(roleTargets(host({ ...FACTORY, policy: null }))).toEqual([]);
    expect(roleTargets(host(null))).toEqual([]);
    expect(roleTargets(host({ ...FACTORY, policy: false })), "false is off, as for a template's requires line").toEqual([]);
    expect(targets(host(FACTORY)).filter((t: string) => !t.startsWith(".jig/roles/") && t !== ".github/workflows/factory-decide.yml")).toEqual(targets(off));
    expect(targets(off)).not.toContain(".github/workflows/factory-decide.yml");
    expect(targets(host(FACTORY))).toContain(".github/workflows/factory-decide.yml");
  });

  it("fills a role's slot from its overlay, and refuses a role overlay while factory.policy is unset", () => {
    const overlay = { ".jig/overlays/roles/pm.md": "<!-- jig:slot product-context -->\nOur buyers are clinics.\n<!-- /jig:slot -->\n" };
    const on = plan(host(FACTORY, overlay)).entries.find((e: { target: string }) => e.target === ".jig/roles/pm.md")!.content.toString("utf8");
    expect(on).toContain("\nOur buyers are clinics.\n");
    expect(on).not.toContain("Your product context is");
    expect(() => plan(host(undefined, overlay))).toThrow(".jig/overlays/roles/pm.md: roles render only while factory.policy is set");
    expect(() => plan(host({ ...FACTORY, policy: null }, overlay))).toThrow("roles render only while factory.policy is set");
    expect(() => plan(host(FACTORY, { ".jig/overlays/roles/cfo.md": "" }))).toThrow(".jig/overlays/roles/cfo.md: no jig source renders it");
  });

  it("writes the roles on a sync and then reports no drift", () => {
    const root = host(FACTORY);
    sync(root);
    expect(readFileSync(join(root, ".jig/roles/tech-review.md"), "utf8")).toContain(`\nmodel: ${versions.models.review}\n`);
    expect(drift(root)).toEqual([]);
  });

  it("keeps the roles it wrote on disk when the factory is switched off, and settles after one sync", () => {
    const root = host(FACTORY);
    sync(root);
    const config: Json = JSON.parse(readFileSync(join(root, "jig.config.json"), "utf8"));
    delete config.factory;
    writeFileSync(join(root, "jig.config.json"), JSON.stringify(config, null, 2));
    expect(drift(root)).toEqual([".github/workflows/anvil-graph.yml", ".github/workflows/factory-decide.yml", ".jig/sync-manifest.json"]);
    expect(sync(root).kept).toEqual(ROLES.map(r => `.jig/roles/${r}.md`));
    for (const role of ROLES) expect(existsSync(join(root, `.jig/roles/${role}.md`)), role).toBe(true);
    expect(drift(root)).toEqual([]);
  });
});
