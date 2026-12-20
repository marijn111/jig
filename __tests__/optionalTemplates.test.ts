import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkConfig } from "@/jig/bin/config-check.mjs";
import { MANIFEST_PATH, drift, generatedHeader, plan, renderWorkflow, requiredKey, sync } from "@/jig/bin/sync-jig.mjs";
import { HOST, hostConfig } from "./paths";

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-optional-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

type Files = Record<string, string>;
type Json = Record<string, any>;

const MARKED = "# jig:requires ci.autoDispatch\nname: opt\non: push\njobs:\n  x:\n    steps:\n      - run: echo {{config.ci.outputDir}}\n";
const PLAIN = "name: checks\non: pull_request\n";

let n = 0;
function fixture(config: Json, files: Files = {}): string {
  const root = join(tmpRoot, `r${++n}`);
  const all: Files = {
    "jig/versions.json": JSON.stringify({ models: {} }),
    "jig.config.json": JSON.stringify(config),
    "jig/ci/checks.yml": PLAIN,
    "jig/ci/opt.yml": MARKED,
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

const withCi = (extra: Json) => ({ ci: { outputDir: "out", ...extra } });
const rendered = (root: string) => plan(root).entries.map((e: { target: string }) => e.target).sort();

describe("requiredKey", () => {
  it("reads the key from a template's first line only, and nothing from a malformed or misplaced marker", () => {
    expect(requiredKey("# jig:requires ci.autoDispatch\nname: x")).toBe("ci.autoDispatch");
    expect(requiredKey("# jig:requires ci.autoDispatch\r\nname: x")).toBe("ci.autoDispatch");
    expect(requiredKey("# jig:requires board")).toBe("board");
    expect(requiredKey("name: x\n# jig:requires ci.autoDispatch\n")).toBeNull();
    for (const bad of ["# jig:requires", "# jig:requires ci.a b", "  # jig:requires ci.a", "#jig:requires ci.a", "# jig:requires config.ci.a}}", "# jig:requires ci..a"]) {
      expect(requiredKey(`${bad}\nname: x`), bad).toBeNull();
    }
    expect(requiredKey(PLAIN)).toBeNull();
    expect(requiredKey("")).toBeNull();
  });
});

describe("sync-jig and a marked template", () => {
  it("skips a marked template while its key is absent, null or false, and always renders an unmarked one", () => {
    for (const value of [undefined, null, false]) {
      const root = fixture(withCi(value === undefined ? {} : { autoDispatch: value }));
      expect(rendered(root), String(value)).toEqual(["out/checks.yml"]);
    }
  });

  it("renders a marked template when its key is set, without the marker line", () => {
    for (const value of [true, "yes", 1]) {
      const root = fixture(withCi({ autoDispatch: value }));
      expect(rendered(root), String(value)).toEqual(["out/checks.yml", "out/opt.yml"]);
      sync(root);
      expect(readFileSync(join(root, "out/opt.yml"), "utf8")).toBe(`${generatedHeader("jig/ci/opt.yml")}\nname: opt\non: push\njobs:\n  x:\n    steps:\n      - run: echo out\n`);
    }
  });

  it("falls back to config-check's DEFAULTS for a key the config lacks", () => {
    const off = fixture(withCi({}), { "jig/ci/opt.yml": "# jig:requires ci.awsEnvironment\nname: opt\n" });
    expect(rendered(off)).toEqual(["out/checks.yml"]);
    const on = fixture(withCi({}), { "jig/ci/opt.yml": "# jig:requires plan.dir\nname: opt\n" });
    expect(rendered(on)).toEqual(["out/checks.yml", "out/opt.yml"]);
  });

  it("removes through the manifest a copy it rendered before its key was switched off", () => {
    const root = fixture(withCi({ autoDispatch: true }));
    sync(root);
    expect(existsSync(join(root, "out/opt.yml"))).toBe(true);
    expect(JSON.parse(readFileSync(join(root, MANIFEST_PATH), "utf8")).generated).toContain("out/opt.yml");
    writeFileSync(join(root, "jig.config.json"), JSON.stringify(withCi({ autoDispatch: false })));
    expect(drift(root)).toEqual([MANIFEST_PATH, "out/opt.yml"]);
    expect(sync(root).removed).toEqual(["out/opt.yml"]);
    expect(existsSync(join(root, "out/opt.yml"))).toBe(false);
    expect(existsSync(join(root, "out/checks.yml"))).toBe(true);
    expect(drift(root)).toEqual([]);
  });

  it("renderWorkflow renders a marked template whatever the config, stripping the marker and counting lines from the file", () => {
    const ctx = { config: withCi({}), versions: { models: {} } };
    expect(renderWorkflow(MARKED, ctx, "t.yml").split("\n").slice(0, 2)).toEqual([generatedHeader("t.yml"), "name: opt"]);
    expect(renderWorkflow("# jig:requires ci.autoDispatch", ctx, "t.yml")).toBe(`${generatedHeader("t.yml")}\n`);
    expect(() => renderWorkflow("# jig:requires ci.autoDispatch\nx: 1\n# {{/if}}\n", ctx, "t.yml")).toThrow("t.yml:3: {{/if}} with no {{#if}} open");
    expect(() => renderWorkflow("name: x\n# jig:requires ci.autoDispatch\n", ctx, "t.yml")).toThrow("t.yml:2: a requires marker must be the template's first line");
    expect(() => renderWorkflow("# jig:requires ci.a extra\nname: x\n", ctx, "t.yml")).toThrow("t.yml:1: a requires marker must be the template's first line");
    expect(() => renderWorkflow("# jig:requires ci.a\n  # jig:requires ci.b\n", ctx, "t.yml")).toThrow("t.yml:2: a requires marker");
  });

  it("refuses a misplaced marker in a sync rather than rendering it as a comment", () => {
    const root = fixture(withCi({ autoDispatch: true }), { "jig/ci/opt.yml": "name: opt\n# jig:requires ci.autoDispatch\n" });
    expect(() => plan(root)).toThrow("jig/ci/opt.yml:2: a requires marker must be the template's first line");
  });

  it("still renders the six current templates for the test host", () => {
    const workflows = rendered(HOST).filter(t => t.startsWith(".github/workflows/"));
    expect(workflows).toEqual(["anvil-graph.yml", "anvil-step.yml", "decision-relay.yml", "dod-checks.yml", "jig-eval.yml", "live-gate.yml"].map(f => `.github/workflows/${f}`));
  });
});

describe("config-check and a marked template", () => {
  const nulled = (key: string) => {
    const c = JSON.parse(JSON.stringify(hostConfig()));
    const [scope, name] = key.split(".");
    c[scope][name] = null;
    c.reasons = { ...(c.reasons ?? {}), [key]: "Not used here." };
    return c;
  };
  const errorsFor = (config: Json, template: string, key: string) => {
    const root = fixture(withCi({}), { "jig/ci/opt.yml": template });
    return checkConfig(config, { root, env: { PATH: process.env.PATH } }).errors.filter((e: { key: string }) => e.key === key);
  };

  it("refuses a marker whose key names no adapter", () => {
    const errors = errorsFor(hostConfig(), "# jig:requires ci.nope\nname: opt\n", "ci.nope");
    expect(errors.map((e: { rule: string }) => e.rule)).toEqual(["token"]);
    expect(errors[0].message).toContain("# jig:requires ci.nope");
  });

  it("does not count the marker, or the template's own tokens of its key, as rendering a null key", () => {
    const step = "jobs:\n  x:\n    steps:\n      - with:\n          aws-region: {{config.ci.awsRegion}}\n";
    expect(errorsFor(nulled("ci.awsRegion"), "# jig:requires ci.awsRegion\nname: opt\n", "ci.awsRegion")).toEqual([]);
    expect(errorsFor(nulled("ci.awsRegion"), `# jig:requires ci.awsRegion\n${step}`, "ci.awsRegion")).toEqual([]);
    expect(errorsFor(nulled("ci.awsRegion"), step, "ci.awsRegion").map((e: { rule: string }) => e.rule)).toEqual(["null"]);
    expect(errorsFor(nulled("ci.awsRegion"), `# jig:requires board\n${step}`, "ci.awsRegion").map((e: { rule: string }) => e.rule)).toEqual(["null"]);
    expect(errorsFor(nulled("ci.awsRegion"), `name: opt\n# jig:requires ci.awsRegion\n${step}`, "ci.awsRegion").map((e: { rule: string }) => e.rule)).toEqual(["null"]);
  });
});
