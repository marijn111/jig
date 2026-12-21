import { afterAll, describe, expect, it } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADAPTERS, DEFAULTS, FACTORY_REQUIRED, RESERVED_CLASSES, checkConfig, configValue } from "@/jig/bin/config-check.mjs";
import { ESCALATION_KINDS } from "@/jig/bin/decide.mjs";
import { JIG } from "./paths";

type Json = Record<string, any>;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

const root = mkdtempSync(join(tmpdir(), "jig-factory-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
cpSync(join(JIG, "__tests__/host"), root, { recursive: true });
symlinkSync(JIG, join(root, "jig"), "dir");
mkdirSync(join(root, "docs/factory"), { recursive: true });
writeFileSync(join(root, "docs/factory/policy.md"), "# Decision policy\n");

const BASE: Json = JSON.parse(readFileSync(join(root, "jig.config.json"), "utf8"));
const FACTORY = {
  policy: "docs/factory/policy.md",
  log: "docs/factory/decisions",
  neverDelegate: [
    { class: "outreach", paths: ["^outreach/"], keywords: [] },
    { class: "money", paths: [], keywords: ["\\bpric(?:e|ing)\\b", "invoice"] },
  ],
  delegable: { kinds: ["infra"], questionPaths: ["^docs/", "^bin/[a-z-]+\\.mjs$"] },
  uiPaths: ["^web/", "\\.tsx$"],
  budget: { sessionCeilingUsd: 2.5 },
};
const KEYS = Object.keys(FACTORY);

const withFactory = (factory: Json, reasons?: Json) => ({ ...clone(BASE), factory, ...(reasons ? { reasons: { ...BASE.reasons, ...reasons } } : {}) });
const withKey = (key: string, value: unknown) => {
  const factory: Json = clone(FACTORY);
  if (value === undefined) delete factory[key];
  else factory[key] = value;
  return withFactory(factory);
};
const check = (config: Json) => checkConfig(config, { root, env: { PATH: process.env.PATH } });
const errors = (config: Json) => check(config).errors.map(e => `${e.key} ${e.rule}`);
const messages = (config: Json) => check(config).errors.map(e => e.message);

describe("the factory section", () => {
  it("is optional: a config without it is valid, and every key reads as null", () => {
    expect(BASE.factory).toBeUndefined();
    expect(check(BASE)).toEqual({ errors: [], warnings: [] });
    const keys = ADAPTERS.filter(a => a.key.startsWith("factory.")).map(a => a.key);
    expect(keys.sort()).toEqual(["factory.budget", "factory.delegable", "factory.log", "factory.neverDelegate", "factory.policy", "factory.uiPaths"]);
    for (const key of keys) {
      expect(configValue(BASE, key), key).toBeNull();
      expect((DEFAULTS as Record<string, unknown>)[key], key).toBeNull();
      expect(ADAPTERS.find(a => a.key === key), key).toMatchObject({ nullable: true, optional: true });
    }
    expect(configValue({}, "factory.budget")).toBeNull();
  });

  it("passes a full section, with or without uiPaths", () => {
    expect(check(withFactory(FACTORY))).toEqual({ errors: [], warnings: [] });
    expect(check(withKey("uiPaths", undefined))).toEqual({ errors: [], warnings: [] });
    expect(check(withKey("uiPaths", []))).toEqual({ errors: [], warnings: [] });
    expect(check(withKey("delegable", { kinds: [], questionPaths: [] }))).toEqual({ errors: [], warnings: [] });
    expect(configValue(withFactory(FACTORY), "factory.budget")).toEqual({ sessionCeilingUsd: 2.5 });
  });

  it("refuses a section that leaves out any one of the five, and names it", () => {
    expect(FACTORY_REQUIRED).toEqual(["factory.policy", "factory.log", "factory.neverDelegate", "factory.delegable", "factory.budget"]);
    for (const key of FACTORY_REQUIRED) {
      const short = key.slice("factory.".length);
      const found = check(withKey(short, undefined)).errors;
      expect(found.map(e => `${e.key} ${e.rule}`), key).toEqual(["factory partial"]);
      expect(found[0].message, key).toContain(`but not ${key}:`);
    }
  });

  it("counts a null key as not set: it needs a reason, and the section still needs the other four", () => {
    expect(errors(withKey("policy", null))).toEqual(["factory.policy reason", "factory partial"]);
    const reasoned = withFactory({ ...clone(FACTORY), budget: null }, { "factory.budget": "Not decided yet." });
    expect(errors(reasoned)).toEqual(["factory partial"]);
    expect(messages(reasoned)[0]).toContain("but not factory.budget:");
    const none = Object.fromEntries(KEYS.map(k => [k, null]));
    const why = Object.fromEntries(KEYS.map(k => [`factory.${k}`, "This project runs no factory."]));
    expect(check(withFactory(none, why))).toEqual({ errors: [], warnings: [] });
    expect(check(withFactory({}))).toEqual({ errors: [], warnings: [] });
  });

  it("refuses uiPaths without the five, and a section that is not an object", () => {
    expect(errors(withFactory({ uiPaths: ["^web/"] }))).toEqual(["factory partial"]);
    expect(messages(withFactory({ uiPaths: ["^web/"] }))[0]).toContain("but not factory.policy, factory.log, factory.neverDelegate, factory.delegable, factory.budget:");
    expect(errors(withFactory(["policy"] as unknown as Json))).toEqual(["factory shape"]);
  });

  it("checks policy and log as paths: the policy must be a file", () => {
    expect(errors(withKey("policy", "docs/factory/missing.md"))).toEqual(["factory.policy value"]);
    expect(errors(withKey("policy", "docs/factory"))).toEqual(["factory.policy value"]);
    expect(errors(withKey("log", "../decisions"))).toEqual(["factory.log value"]);
    expect(errors(withKey("log", "docs/factory/decisions/"))).toEqual(["factory.log value"]);
  });

  it("refuses a bad regex in any list", () => {
    expect(errors(withKey("neverDelegate", [{ class: "outreach", paths: ["^(outreach/"], keywords: [] }]))).toEqual(["factory.neverDelegate value"]);
    expect(errors(withKey("neverDelegate", [{ class: "outreach", paths: [], keywords: ["[a-"] }]))).toEqual(["factory.neverDelegate value"]);
    expect(errors(withKey("delegable", { kinds: ["infra"], questionPaths: ["*docs"] }))).toEqual(["factory.delegable value"]);
    expect(errors(withKey("uiPaths", ["(web/"]))).toEqual(["factory.uiPaths value"]);
    expect(errors(withKey("uiPaths", "^web/"))).toEqual(["factory.uiPaths value"]);
    expect(errors(withKey("delegable", { kinds: ["infra"], questionPaths: [""] }))).toEqual(["factory.delegable value"]);
  });

  it("refuses an empty rule list, a rule that matches nothing, and a rule's unknown field", () => {
    expect(errors(withKey("neverDelegate", []))).toEqual(["factory.neverDelegate value"]);
    expect(messages(withKey("neverDelegate", [{ class: "outreach", paths: [], keywords: [] }]))).toEqual(["[0] matches nothing: paths and keywords are both empty"]);
    expect(errors(withKey("neverDelegate", [{ class: "outreach", paths: ["^a/"] }]))).toEqual(["factory.neverDelegate value"]);
    expect(errors(withKey("neverDelegate", [{ class: "outreach", paths: ["^a/"], keywords: [], owner: "x" }]))).toEqual(["factory.neverDelegate value"]);
    expect(errors(withKey("neverDelegate", { class: "outreach", paths: ["^a/"], keywords: [] }))).toEqual(["factory.neverDelegate value"]);
  });

  it("refuses a rule class that is not kebab-case or that jig gives a card itself", () => {
    for (const bad of ["Outreach", "out_reach", "out reach", "-outreach", "outreach-", "out--reach", "1st", ""]) {
      expect(errors(withKey("neverDelegate", [{ class: bad, paths: ["^a/"], keywords: [] }])), bad).toEqual(["factory.neverDelegate value"]);
    }
    for (const reserved of RESERVED_CLASSES) {
      const found = messages(withKey("neverDelegate", [{ class: reserved, paths: ["^a/"], keywords: [] }]));
      expect(found, reserved).toHaveLength(1);
      expect(found[0], reserved).toContain(`\`${reserved}\` is a class jig gives a card itself`);
    }
    expect(check(withKey("neverDelegate", [{ class: "data-2", paths: ["^a/"], keywords: [] }])).errors).toEqual([]);
  });

  it("holds every escalation kind and every class card.mjs gives in RESERVED_CLASSES", () => {
    for (const kind of ESCALATION_KINDS) expect(RESERVED_CLASSES, kind).toContain(kind);
    for (const cls of ["linked", "referred", "capped", "manual", "unclassified"]) expect(RESERVED_CLASSES, cls).toContain(cls);
  });

  it("accepts infra as the only delegable kind", () => {
    for (const kind of ["conflict", "dod-red", "question", "Infra", "other"]) {
      expect(errors(withKey("delegable", { kinds: [kind], questionPaths: [] })), kind).toEqual(["factory.delegable value"]);
      expect(errors(withKey("delegable", { kinds: ["infra", kind], questionPaths: [] })), kind).toEqual(["factory.delegable value"]);
    }
    expect(errors(withKey("delegable", { kinds: ["infra", "infra"], questionPaths: [] }))).toEqual(["factory.delegable value"]);
    expect(errors(withKey("delegable", { kinds: "infra", questionPaths: [] }))).toEqual(["factory.delegable value"]);
    expect(errors(withKey("delegable", { kinds: ["infra"] }))).toEqual(["factory.delegable value"]);
    expect(errors(withKey("delegable", { kinds: ["infra"], questionPaths: [], areas: [] }))).toEqual(["factory.delegable value"]);
  });

  it("takes a session ceiling above 0 and at most 50 dollars", () => {
    for (const ok of [0.01, 1, 50]) expect(check(withKey("budget", { sessionCeilingUsd: ok })).errors, String(ok)).toEqual([]);
    for (const bad of [0, 51, -1, 50.01, "2", null, Number.NaN]) {
      expect(errors(withKey("budget", { sessionCeilingUsd: bad })), String(bad)).toEqual(["factory.budget value"]);
    }
    expect(errors(withKey("budget", {}))).toEqual(["factory.budget value"]);
    expect(errors(withKey("budget", 2))).toEqual(["factory.budget value"]);
    expect(errors(withKey("budget", { sessionCeilingUsd: 2, weeklyUsd: 100 }))).toEqual(["factory.budget value"]);
  });

  it("gives editors the same shape in the schema", () => {
    const schema = JSON.parse(readFileSync(join(JIG, "config.schema.json"), "utf8"));
    const section = schema.properties.factory;
    expect(schema.required).not.toContain("factory");
    expect(section).toMatchObject({ type: "object", additionalProperties: false, required: [] });
    expect(Object.keys(section.properties).sort()).toEqual([...KEYS].sort());
    for (const key of KEYS) expect(JSON.stringify(section.properties[key]), key).toContain('{"type":"null"}');
    const rule = section.properties.neverDelegate.oneOf[1].items;
    expect(rule.properties.class.not.enum).toEqual(RESERVED_CLASSES);
    expect(new RegExp(rule.properties.class.pattern).test("outreach-2")).toBe(true);
    expect(new RegExp(rule.properties.class.pattern).test("Out_reach")).toBe(false);
    expect(section.properties.delegable.oneOf[1].properties.kinds.items.enum).toEqual(["infra"]);
    expect(section.properties.budget.oneOf[1].properties.sessionCeilingUsd).toMatchObject({ exclusiveMinimum: 0, maximum: 50 });
    for (const key of FACTORY_REQUIRED) expect(section.dependentRequired[key.slice("factory.".length)].sort(), key).toEqual(FACTORY_REQUIRED.filter(k => k !== key).map(k => k.slice("factory.".length)).sort());
    expect(schema.properties.reasons.description).toContain("factory.*");
  });
});
