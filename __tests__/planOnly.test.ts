import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ADAPTERS, DEFAULTS, checkConfig, configValue } from "@/jig/bin/config-check.mjs";
import { parseChangedFiles, planFromChanges } from "@/jig/bin/plan-from-pr.mjs";
import { HOST, JIG, hostConfig } from "./paths";

const PLAN_FROM_PR = join(JIG, "bin/plan-from-pr.mjs");
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-plan-only-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

type Json = Record<string, any>;

let n = 0;
function fixture(files: Record<string, string> = {}): string {
  const root = join(tmpRoot, `r${++n}`);
  mkdirSync(root, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

const withAutoDispatch = (value: unknown, reasons?: Json): Json => {
  const c = hostConfig();
  if (value === undefined) delete c.ci.autoDispatch;
  else c.ci.autoDispatch = value;
  if (reasons) c.reasons = { ...(c.reasons ?? {}), ...reasons };
  return c;
};
const findings = (config: Json) => {
  const { errors, warnings } = checkConfig(config, { root: HOST, env: { PATH: process.env.PATH } });
  return [...errors, ...warnings].filter(e => e.key === "ci.autoDispatch").map(e => `${e.rule}: ${e.message}`);
};

const cli = (args: string[]) => spawnSync(process.execPath, [PLAN_FROM_PR, ...args], { encoding: "utf8" });
const listFile = (text: string) => {
  const file = join(fixture(), "changed.tsv");
  writeFileSync(file, text);
  return file;
};

describe("ci.autoDispatch", () => {
  it("is an optional, nullable flag that defaults to null, as ci.awsEnvironment is", () => {
    const adapter = ADAPTERS.find(a => a.key === "ci.autoDispatch");
    expect(adapter).toMatchObject({ type: "flag", nullable: true, optional: true });
    expect(DEFAULTS["ci.autoDispatch"]).toBeNull();
    expect(configValue({}, "ci.autoDispatch")).toBeNull();
    expect(configValue({ ci: { autoDispatch: true } }, "ci.autoDispatch")).toBe(true);
  });

  it("is a boolean-or-null key of the closed ci object, outside required, and named among the nullable adapters", () => {
    const schema = JSON.parse(readFileSync(join(JIG, "config.schema.json"), "utf8"));
    expect(schema.properties.ci.additionalProperties).toBe(false);
    expect(schema.properties.ci.properties.autoDispatch.type).toEqual(["boolean", "null"]);
    expect(schema.properties.ci.required).not.toContain("autoDispatch");
    expect(schema.properties.reasons.description).toContain("ci.autoDispatch");
  });

  it("accepts true, false and absent, and null only with a reason", () => {
    for (const value of [true, false, undefined]) expect(findings(withAutoDispatch(value)), String(value)).toEqual([]);
    expect(findings(withAutoDispatch(null))).toEqual(["reason: is null with no reasons.ci.autoDispatch saying why"]);
    expect(findings(withAutoDispatch(null, { "ci.autoDispatch": "Plans are dispatched by hand." }))).toEqual([]);
  });

  it("refuses every other value, the strings a requires marker would read as on included", () => {
    for (const value of ["false", "true", "", 0, 1, "no", [], {}]) {
      expect(findings(withAutoDispatch(value)), JSON.stringify(value)).toEqual(["value: must be `true` or `false`"]);
    }
  });
});

describe("parseChangedFiles", () => {
  it("reads one status and path per line, the path whole after the first tab", () => {
    expect(parseChangedFiles("added\tdocs/plans/x.md\nmodified\ta b\tc.md\r\n\n")).toEqual([
      { status: "added", path: "docs/plans/x.md" },
      { status: "modified", path: "a b\tc.md" },
    ]);
    expect(parseChangedFiles("")).toEqual([]);
  });

  it("refuses a line that is not a status, a tab and a path", () => {
    for (const bad of ["docs/plans/x.md", "\tdocs/plans/x.md", "added\t", "added docs/plans/x.md"]) {
      expect(() => parseChangedFiles(`${bad}\n`), bad).toThrow("changed files line 1 is not <status>\\t<path>");
    }
    expect(() => parseChangedFiles("added\tdocs/plans/x.md\noops\n")).toThrow("changed files line 2");
  });
});

describe("planFromChanges", () => {
  const root = fixture();
  const judge = (lines: [string, string][]) => planFromChanges({ root, changes: lines.map(([status, path]) => ({ status, path })) });

  it("names the plan of one added plan, which the checkout does not have", () => {
    expect(judge([["added", "docs/plans/x.md"]])).toEqual({ plan: "docs/plans/x.md", source: "changed files", notes: [], error: null });
    expect(judge([["A", "docs/plans/agent-factory.v2.md"]]).plan).toBe("docs/plans/agent-factory.v2.md");
  });

  it.each([
    ["an edit to a plan", [["modified", "docs/plans/x.md"]], "docs/plans/x.md is modified, not added"],
    ["a removed plan", [["removed", "docs/plans/x.md"]], "is removed, not added"],
    ["a renamed plan", [["renamed", "docs/plans/y.md"]], "is renamed, not added"],
    ["a status in another case", [["Added", "docs/plans/x.md"]], "is Added, not added"],
    ["a plan and another file", [["added", "docs/plans/x.md"], ["modified", "README.md"]], "2 changed files, not one added plan"],
    ["two plans", [["added", "docs/plans/x.md"], ["added", "docs/plans/y.md"]], "2 changed files"],
    ["no change", [], "0 changed files"],
    ["a plan in a sub-directory", [["added", "docs/plans/old/x.md"]], "docs/plans/old/x.md is not a plan directly under docs/plans/"],
    ["a file outside the plans directory", [["added", "docs/x.md"]], "is not a plan directly under"],
    ["a path that climbs out and back", [["added", "docs/plans/../plans/x.md"]], "is not a plan directly under"],
    ["a file that is not markdown", [["added", "docs/plans/x.txt"]], "is not a plan directly under"],
    ["an upper-case extension", [["added", "docs/plans/x.MD"]], "is not a plan directly under"],
    ["a name that is not a slug", [["added", "docs/plans/-x.md"]], "is not a plan directly under"],
    ["a bare extension", [["added", "docs/plans/.md"]], "is not a plan directly under"],
    ["a name with a space", [["added", "docs/plans/a b.md"]], "is not a plan directly under"],
  ] as [string, [string, string][], string][])("names no plan for %s", (_label, lines, note) => {
    const result = judge(lines);
    expect(result).toMatchObject({ plan: null, source: null, error: null });
    expect(result.notes.join("\n")).toContain(note);
  });

  it("reads the plans directory from the config, or from --config", () => {
    const custom = fixture({ "jig.config.json": JSON.stringify({ plan: { dir: "plans/" } }) });
    expect(planFromChanges({ root: custom, changes: [{ status: "added", path: "plans/y.md" }] }).plan).toBe("plans/y.md");
    expect(planFromChanges({ root: custom, changes: [{ status: "added", path: "docs/plans/y.md" }] }).plan).toBeNull();
    const base = join(fixture({ "base.json": JSON.stringify({ plan: { dir: "specs" } }) }), "base.json");
    expect(planFromChanges({ root: custom, config: base, changes: [{ status: "added", path: "specs/y.md" }] }).plan).toBe("specs/y.md");
  });
});

describe("plan-from-pr --changed-files", () => {
  it("prints an added plan's path and exits 0, against the test host", () => {
    const res = cli(["--root", join(JIG, "__tests__/host"), "--changed-files", listFile("A\tdocs/plans/x.md\n"), "--format=path"]);
    expect([res.stdout, res.status, res.stderr]).toEqual(["docs/plans/x.md\n", 0, ""]);
  });

  it("exits 3 with the reason on stderr when the change is not one added plan", () => {
    const root = fixture({ "docs/plans/x.md": "# X\n" });
    const res = cli(["--root", root, "--changed-files", listFile("modified\tdocs/plans/x.md\n")]);
    expect([res.stdout, res.status]).toEqual(["", 3]);
    expect(res.stderr).toBe("plan-from-pr: docs/plans/x.md is modified, not added\n");
    const json = cli(["--root", root, "--changed-files", listFile("added\tdocs/plans/x.md\nadded\tbin/x.mjs\n"), "--format=json"]);
    expect(json.status).toBe(3);
    expect(JSON.parse(json.stdout)).toEqual({ plan: null, source: null, notes: ["2 changed files, not one added plan"], error: null });
  });

  it("prints the JSON result of a hit", () => {
    const res = cli(["--root", fixture(), "--changed-files", listFile("added\tdocs/plans/x.md\n"), "--format=json"]);
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ plan: "docs/plans/x.md", source: "changed files", notes: [], error: null });
  });

  it("exits 2 on a malformed or unreadable list, and when combined with another source", () => {
    const root = fixture();
    const malformed = cli(["--root", root, "--changed-files", listFile("docs/plans/x.md\n")]);
    expect([malformed.stdout, malformed.status]).toEqual(["", 2]);
    expect(malformed.stderr).toMatch(/^plan-from-pr: changed files line 1/);
    expect(cli(["--root", root, "--changed-files", join(root, "absent.tsv")]).status).toBe(2);
    expect(cli(["--root", root, "--changed-files"]).status).toBe(2);
    const list = listFile("added\tdocs/plans/x.md\n");
    for (const extra of [["--branch", "anvil/x"], ["--body-file", list], ["--print-dir"]]) {
      const res = cli(["--root", root, "--changed-files", list, ...extra]);
      expect(res.status, extra.join(" ")).toBe(2);
      expect(res.stderr).toContain("--changed-files does not combine with");
    }
  });
});
