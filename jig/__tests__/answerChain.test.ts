import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PM_SCHEMA, REVIEW_SCHEMA, answerCards, cardDigest, precedents, processRunner, prompt, readRecords } from "@/jig/bin/answer-chain.mjs";
import { classify, pickable } from "@/jig/bin/card.mjs";
import { checkSchema, validate } from "@/jig/bin/session-run.mjs";
import { JIG } from "./paths";

type Json = Record<string, any>;
type Call = Json & { role: string; prompt: string; timeoutSec: number; round: number };

const BIN = join(JIG, "bin/answer-chain.mjs");
const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "jig-chain-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
let n = 0;
const fresh = () => {
  const dir = join(tmpRoot, `t${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const ask = [
  { letter: "A", text: "keep the parser strict" },
  { letter: "B", text: "accept both forms" },
  { letter: "C", text: "wait for the owner" },
];
const card = (over: Json = {}): Json => ({
  id: `sprint-decide-s${over.step ?? 2}-abcd1234-${over.k ?? 1}`,
  sel: `abcd1234-${over.k ?? 1}`,
  step: 2,
  kind: "question",
  question: "Which parser rule?",
  options: ask,
  recommended: "A",
  consequence: "Step 2 waits",
  see: null,
  paths: ["docs/a.md"],
  delegable: true,
  ui: false,
  agent_answers: 0,
  ...over,
});

const pm = (letter: string, reasoning = `The policy supports ${letter}.`) => ({ decision: "answer", letter, reasoning });
const refer = (reasoning = "The policy says nothing on this.") => ({ decision: "refer", letter: "", reasoning });
const pass = { verdict: "pass", objection: "" };
const object = (objection: string) => ({ verdict: "object", objection });
const ok = (output: Json, cost = 0.1) => ({ verdict: "OK", reason: "structured output valid", output, row: { total_cost_usd: cost } });

/** A runner that answers each role, round by round, from `script[role]` (a list, last item repeated), logging every call. */
function scripted(script: Record<string, Json[]>) {
  const calls: Call[] = [];
  const seen: Record<string, number> = {};
  const run = async (args: Call) => {
    calls.push(args);
    const list = script[args.role] ?? [];
    const i = seen[args.role] = (seen[args.role] ?? 0) + 1;
    return list[Math.min(i, list.length) - 1] ?? ok(pass);
  };
  return { run, calls };
}

const chain = (cards: Json[], o: Json) => answerCards(cards, o as Parameters<typeof answerCards>[1]) as Promise<{ cards: Json[]; cost_usd: number }>;

const T0 = 1_000_000_000_000;
const opts = (run: any, over: Json = {}) => ({
  run,
  charters: "/pin/.jig/roles",
  policy: "/pin/policy.md",
  records: [],
  basePlan: "/pin/base-plan.md",
  plan: "/run/plan.md",
  addDir: "/pin",
  ceiling: "2",
  cwd: "/run",
  deadline: T0 + 2400_000,
  timeoutSec: 600,
  now: () => T0,
  ...over,
});

describe("the schemas", () => {
  it("let the PM refer with no letter and a reviewer pass with no objection, as the charters say", () => {
    for (const s of [PM_SCHEMA, REVIEW_SCHEMA]) expect(() => checkSchema(s)).not.toThrow();
    expect(PM_SCHEMA.properties.decision.enum).toEqual(["answer", "refer"]);
    expect(REVIEW_SCHEMA.properties.verdict.enum).toEqual(["pass", "object"]);
    expect(validate(PM_SCHEMA, refer())).toBeNull();
    expect(validate(PM_SCHEMA, pm("B"))).toBeNull();
    expect(validate(PM_SCHEMA, pm("BB"))).not.toBeNull();
    expect(validate(PM_SCHEMA, { ...pm("B"), reasoning: "" })).not.toBeNull();
    expect(validate(PM_SCHEMA, { ...pm("B"), reasoning: " \n\t " })).not.toBeNull();
    expect(validate(PM_SCHEMA, { ...pm("B"), reasoning: "x".repeat(1001) })).not.toBeNull();
    expect(validate(PM_SCHEMA, { ...pm("B"), extra: 1 })).not.toBeNull();
    expect(validate(REVIEW_SCHEMA, pass)).toBeNull();
    expect(validate(REVIEW_SCHEMA, object("y".repeat(500)))).toBeNull();
    expect(validate(REVIEW_SCHEMA, object("y".repeat(501)))).not.toBeNull();
  });
});

describe("answerCards", () => {
  it("answers a card when every reviewer passes, with the PM's letter, reasoning and the reviews", async () => {
    const { run, calls } = scripted({ pm: [ok(pm("B"), 0.5)], "po-review": [ok(pass, 0.2)], "tech-review": [ok(pass, 0.3)] });
    const b = await chain([card()], opts(run));
    expect(b.cards).toEqual([
      {
        id: "sprint-decide-s2-abcd1234-1",
        sel: "abcd1234-1",
        step: 2,
        digest: cardDigest(card()),
        outcome: "answered",
        letter: "B",
        reasoning: "The policy supports B.",
        reviews: [
          { role: "po-review", verdict: "pass", objection: "" },
          { role: "tech-review", verdict: "pass", objection: "" },
        ],
        revised: false,
        referral: null,
        cost_usd: 1,
      },
    ]);
    expect(b.cost_usd).toBe(1);
    expect(calls.map(c => c.role)).toEqual(["pm", "po-review", "tech-review"]);
    expect(calls.map(c => c.round)).toEqual([1, 1, 1]);
    expect(calls[0].charter).toBe("/pin/.jig/roles/pm.md");
    expect(calls[1].charter).toBe("/pin/.jig/roles/po-review.md");
    expect(calls[0].schema).toBe(PM_SCHEMA);
    expect(calls[1].schema).toBe(REVIEW_SCHEMA);
    for (const c of calls) expect(c).toMatchObject({ addDir: "/pin", cwd: "/run", plan: "/run/plan.md", step: 2, card: "sprint-decide-s2-abcd1234-1" });
  });

  it("revises once on an objection, gives the PM its answer and the objection, and answers when the reviewers then pass", async () => {
    const { run, calls } = scripted({
      pm: [ok(pm("A")), ok(pm("B", "B meets the objection."))],
      "po-review": [ok(object("A breaks the policy's rule 2.")), ok(pass)],
      "tech-review": [ok(pass), ok(pass)],
    });
    const [c] = (await chain([card()], opts(run))).cards;
    expect(c).toMatchObject({ outcome: "answered", letter: "B", reasoning: "B meets the objection.", revised: true, referral: null });
    expect(c.reviews.map((r: Json) => r.verdict)).toEqual(["pass", "pass"]);
    expect(calls.map(x => `${x.role}:${x.round}`)).toEqual(["pm:1", "po-review:1", "tech-review:1", "pm:2", "po-review:2", "tech-review:2"]);
    const revision = calls[3].prompt;
    expect(revision).toContain("This is a revision.");
    expect(revision).toContain("letter A, an answer. Reasoning: The policy supports A.");
    expect(revision).toContain("po-review: A breaks the policy's rule 2.");
    expect(calls[4].prompt).toContain("The PM's answer: letter B, an answer. Reasoning: B meets the objection.");
    expect(calls[4].prompt).toContain("po-review: A breaks the policy's rule 2.");
    expect(calls[0].prompt).not.toContain("revision");
  });

  it("refers the card with both answers and every objection when the reviewers object twice", async () => {
    const { run, calls } = scripted({
      pm: [ok(pm("A")), ok(pm("B"))],
      "po-review": [ok(object("first")), ok(pass)],
      "tech-review": [ok(pass), ok(object("second"))],
    });
    const [c] = (await chain([card()], opts(run))).cards;
    expect(c).toMatchObject({ outcome: "referred", letter: "", reasoning: "", reviews: [], revised: true });
    expect(c.referral).toEqual({
      cause: "reviews",
      reason: "the reviewers objected to the revision too",
      pm: [
        { round: 1, decision: "answer", letter: "A", reasoning: "The policy supports A." },
        { round: 2, decision: "answer", letter: "B", reasoning: "The policy supports B." },
      ],
      objections: [
        { round: 1, role: "po-review", objection: "first" },
        { round: 2, role: "tech-review", objection: "second" },
      ],
    });
    expect(calls).toHaveLength(6);
  });

  it("refers a card the PM refers, with no review", async () => {
    const { run, calls } = scripted({ pm: [ok(refer("Out of the policy."))] });
    const [c] = (await chain([card()], opts(run))).cards;
    expect(c.outcome).toBe("referred");
    expect(c.referral).toMatchObject({ cause: "pm", reason: "the PM referred it in round 1", pm: [{ decision: "refer", letter: "", reasoning: "Out of the policy." }] });
    expect(calls.map(x => x.role)).toEqual(["pm"]);
  });

  it("refers a letter the card does not offer, and one it offers that the next worker cannot carry out", async () => {
    for (const letter of ["D", "C", ""]) {
      const { run, calls } = scripted({ pm: [ok({ decision: "answer", letter, reasoning: "x." })] });
      const [c] = (await chain([card()], opts(run))).cards;
      expect(c.outcome, letter).toBe("referred");
      expect(c.referral).toMatchObject({ cause: "letter", reason: expect.stringContaining("not a letter the factory can carry out (A, B)") });
      expect(calls).toHaveLength(1);
    }
  });

  it("refers an infra pick of a letter that is not a plain dispatch, and answers one that is", async () => {
    const infra = card({ kind: "infra", options: [{ letter: "A", text: "re-dispatch wave 2 once the limit has reset" }, { letter: "B", text: "re-dispatch wave 2 to run Step 2 again" }] });
    expect(pickable(infra)).toEqual(["B"]);
    const refused = scripted({ pm: [ok(pm("A"))] });
    expect((await chain([infra], opts(refused.run))).cards[0]).toMatchObject({ outcome: "referred", referral: { reason: expect.stringContaining("picked A") } });
    const taken = scripted({ pm: [ok(pm("B"))] });
    expect((await chain([infra], opts(taken.run))).cards[0]).toMatchObject({ outcome: "answered", letter: "B" });
  });

  it("refers a question pick of an option outside the verb allow-list, whatever the card's own pickable field says", async () => {
    const q = card({ options: [{ letter: "A", text: "keep the parser strict" }, { letter: "B", text: "make the parser strict" }], pickable: ["A", "B"] });
    const { run } = scripted({ pm: [ok(pm("B"))] });
    expect((await chain([q], opts(run))).cards[0]).toMatchObject({ outcome: "referred", referral: { reason: expect.stringContaining("(A)") } });
  });

  it("keeps a failed session's text out of the referral, and refers on any session that is not OK", async () => {
    const leaky = { verdict: "FAILED", reason: "turn cap reached", output: { decision: "answer", letter: "B", reasoning: "SECRET-PM" }, row: { total_cost_usd: 0.4 } };
    const a = await chain([card()], opts(scripted({ pm: [leaky] }).run));
    expect(a.cards[0]).toMatchObject({ outcome: "referred", cost_usd: 0.4, referral: { cause: "session", reason: "the pm session in round 1 was FAILED: turn cap reached", pm: [], objections: [] } });
    expect(JSON.stringify(a)).not.toContain("SECRET");

    const refused = { verdict: "REFUSED", reason: "the output holds a form of CLAUDE_CODE_OAUTH_TOKEN", output: { verdict: "object", objection: "SECRET-REVIEW" }, row: null };
    const b = await chain([card()], opts(scripted({ pm: [ok(pm("B"))], "po-review": [ok(object("kept"))], "tech-review": [refused] }).run));
    expect(b.cards[0].outcome).toBe("referred");
    expect(b.cards[0].referral.reason).toBe("the tech-review session in round 1 was REFUSED: the output holds a form of CLAUDE_CODE_OAUTH_TOKEN");
    expect(b.cards[0].referral.objections).toEqual([{ round: 1, role: "po-review", objection: "kept" }]);
    expect(JSON.stringify(b)).not.toContain("SECRET");

    const malformed = await chain([card()], opts(scripted({ pm: [ok({ decision: "answer", letter: "B" })] }).run));
    expect(malformed.cards[0].referral).toMatchObject({ cause: "session", reason: "the pm session in round 1 was OK, but its output does not match the schema", pm: [] });
    const badReview = await chain([card()], opts(scripted({ pm: [ok(pm("B"))], "po-review": [ok({ verdict: "maybe", objection: "SECRET-X" })] }).run));
    expect(badReview.cards[0].referral).toMatchObject({ cause: "session", reason: "the po-review session in round 1 was OK, but its output does not match the schema", objections: [] });
    expect(JSON.stringify(badReview)).not.toContain("SECRET");

    const thrown = await chain([card()], opts(async () => Promise.reject(new Error("spawn EACCES"))));
    expect(thrown.cards[0]).toMatchObject({ outcome: "referred", referral: { reason: "the pm session in round 1 was FAILED: the runner failed: spawn EACCES" } });
  });

  it("runs the designer only on a UI card, in both rounds", async () => {
    const plain = scripted({});
    await chain([card({ ui: false })], opts(plain.run));
    expect(plain.calls.map(c => c.role)).not.toContain("designer");
    const uiRun = scripted({ pm: [ok(pm("A")), ok(pm("B"))], designer: [ok(object("a new pattern")), ok(pass)] });
    const [c] = (await chain([card({ ui: true })], opts(uiRun.run))).cards;
    expect(uiRun.calls.map(x => `${x.role}:${x.round}`)).toEqual(["pm:1", "po-review:1", "tech-review:1", "designer:1", "pm:2", "po-review:2", "tech-review:2", "designer:2"]);
    expect(c).toMatchObject({ outcome: "answered", letter: "B", revised: true });
    expect(c.reviews.map((r: Json) => r.role)).toEqual(["po-review", "tech-review", "designer"]);
    expect(uiRun.calls[3].prompt).toContain("No design-system doc is named.");
    expect(uiRun.calls[1].prompt).not.toContain("design-system");
  });

  it("leaves a non-delegable card untouched and out of the bundle", async () => {
    const { run, calls } = scripted({});
    const b = await chain([card({ delegable: false, k: 1 }), card({ k: 2 })], opts(run));
    expect(b.cards.map((c: Json) => c.sel)).toEqual(["abcd1234-2"]);
    expect(calls.every(c => c.card === "sprint-decide-s2-abcd1234-2")).toBe(true);
  });

  it("names the answered and overruled records, newest answer first, at most 20, and never a referral", async () => {
    const rec = (status: string, at: string) => ({ type: "decision", status, ...(status === "referred" ? { referral: { at } } : { answer: { at } }) });
    const records = [
      { path: "/pin/log/old.json", record: rec("answered", "2026-12-01T10:00:00Z") },
      { path: "/pin/log/ref.json", record: rec("referred", "2026-12-21T10:00:00Z") },
      { path: "/pin/log/new.json", record: rec("overruled", "2026-12-20T10:00:00Z") },
      { path: "/pin/log/mid.json", record: rec("answered", "2026-12-10T10:00:00Z") },
    ];
    expect(precedents(records)).toEqual(["/pin/log/new.json", "/pin/log/mid.json", "/pin/log/old.json"]);
    const many = Array.from({ length: 25 }, (_, i) => ({ path: `/pin/log/r${i}.json`, record: rec("answered", `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00Z`) }));
    expect(precedents(many)).toHaveLength(20);
    expect(precedents(many)[0]).toBe("/pin/log/r24.json");
    const { run, calls } = scripted({ pm: [ok(pm("B"))] });
    await chain([card()], opts(run, { records }));
    const p = calls[0].prompt;
    expect(p.indexOf("/pin/log/new.json")).toBeLessThan(p.indexOf("/pin/log/mid.json"));
    expect(p.indexOf("/pin/log/mid.json")).toBeLessThan(p.indexOf("/pin/log/old.json"));
    expect(p).not.toContain("ref.json");
    for (const c of calls) expect(c.prompt).toContain("/pin/log/new.json");
  });

  it("passes the ceiling to every session and sums the cost of each card and the bundle", async () => {
    const { run, calls } = scripted({ pm: [ok(pm("A"), 0.25), ok(pm("B"), 0.5)], "po-review": [ok(object("no"), 0.125), ok(pass, 0.125)], "tech-review": [ok(pass, 1)] });
    const b = await chain([card({ k: 1 }), card({ k: 2, step: 3 })], opts(run, { ceiling: "1.5" }));
    expect(calls.length).toBeGreaterThan(6);
    for (const c of calls) expect(c.ceiling).toBe("1.5");
    expect(b.cards[0].cost_usd).toBe(0.25 + 0.125 + 1 + 0.5 + 0.125 + 1);
    expect(b.cost_usd).toBe(b.cards[0].cost_usd + b.cards[1].cost_usd);
  });

  it("answers one card of a step that already has one agent answer and caps the next, with no session", async () => {
    const { run, calls } = scripted({ pm: [ok(pm("B"))] });
    const b = await chain([card({ k: 1, agent_answers: 1 }), card({ k: 2, agent_answers: 1 })], opts(run));
    expect(b.cards.map((c: Json) => c.outcome)).toEqual(["answered", "capped"]);
    expect(b.cards[1]).toEqual({ id: "sprint-decide-s2-abcd1234-2", sel: "abcd1234-2", step: 2, digest: cardDigest(card({ k: 2, agent_answers: 1 })), outcome: "capped", letter: "", reasoning: "", reviews: [], revised: false, referral: null, cost_usd: 0 });
    expect(calls.every(c => c.card.endsWith("-1"))).toBe(true);
    expect(classify({ ...card(), paths: ["docs/a.md"] }, { neverDelegate: [], delegable: { kinds: ["infra"], questionPaths: ["^docs/"] }, uiPaths: [] }, { agentAnswers: 2 }).class).toBe("capped");
  });

  it("lets a PM referral free its slot for the step's next card, in step order", async () => {
    const { run, calls } = scripted({ pm: [ok(refer()), ok(pm("B")), ok(pm("A")), ok(pm("A"))] });
    const cards = [card({ k: 1, step: 4, agent_answers: 0 }), card({ k: 1, agent_answers: 1 }), card({ k: 2, agent_answers: 1 }), card({ k: 3, agent_answers: 1 })];
    const b = await chain(cards, opts(run));
    expect(b.cards.map((c: Json) => `${c.step}:${c.sel}:${c.outcome}`)).toEqual(["2:abcd1234-1:referred", "2:abcd1234-2:answered", "2:abcd1234-3:capped", "4:abcd1234-1:answered"]);
    expect(calls.filter(c => c.role === "pm").map(c => c.card)).toEqual(["sprint-decide-s2-abcd1234-1", "sprint-decide-s2-abcd1234-2", "sprint-decide-s4-abcd1234-1"]);
  });

  it("clamps each session's timeout to the time left before the deadline, less 30 seconds", async () => {
    let t = T0;
    const calls: Call[] = [];
    const run = async (a: Call) => {
      calls.push(a);
      t += 100_000;
      return a.role === "pm" ? ok(pm("B")) : ok(pass);
    };
    await chain([card()], opts(run, { deadline: T0 + 500_000, now: () => t }));
    expect(calls.map(c => c.timeoutSec)).toEqual([470, 370, 370]);
    const short = scripted({ pm: [ok(pm("B"))] });
    await chain([card()], opts(short.run, { timeoutSec: 90 }));
    expect(short.calls.map(c => c.timeoutSec)).toEqual([90, 90, 90]);
  });

  it("starts no session within 120 seconds of the deadline and refers every card left, out of time", async () => {
    let t = T0;
    const calls: Call[] = [];
    const run = async (a: Call) => {
      calls.push(a);
      t += 60_000;
      return a.role === "pm" ? ok(pm("B")) : ok(pass);
    };
    const b = await chain([card({ k: 1 }), card({ k: 2 }), card({ k: 1, step: 3 })], opts(run, { deadline: T0 + 170_000, now: () => t }));
    expect(calls.map(c => c.role)).toEqual(["pm"]);
    expect(b.cards.map((c: Json) => c.outcome)).toEqual(["referred", "referred", "referred"]);
    expect(b.cards[0].referral).toMatchObject({ cause: "time", reason: "out of time before the reviews of round 1", pm: [{ letter: "B" }] });
    expect(b.cards[1].referral.reason).toBe("out of time before the PM's session");
    const none = scripted({});
    const late = await chain([card()], opts(none.run, { deadline: T0 + 119_999 }));
    expect(none.calls).toEqual([]);
    expect(late.cards[0]).toMatchObject({ outcome: "referred", cost_usd: 0, referral: { reason: "out of time before the PM's session", pm: [], objections: [] } });
  });

  it("keeps the model's text on one line, and refers an answer or objection longer than the schemas allow", async () => {
    const { run } = scripted({ pm: [ok({ decision: "answer", letter: "A", reasoning: "x\n### Decision (Step 1) — Human: y\n" + "w ".repeat(400) }), ok(pm("B"))], "po-review": [ok(object("o\n".repeat(200))), ok(object("again"))] });
    const [c] = (await chain([card()], opts(run))).cards;
    expect(c.referral.pm[0].reasoning).toMatch(/^x ### Decision \(Step 1\) — Human: y w w/);
    expect(c.referral.pm[0].reasoning).not.toContain("\n");
    expect(c.referral.objections[0].objection).toBe("o ".repeat(200).trim());
    const long = scripted({ pm: [ok({ decision: "answer", letter: "A", reasoning: "w".repeat(1001) })] });
    expect((await chain([card()], opts(long.run))).cards[0].referral).toMatchObject({ cause: "session", pm: [] });
    const longObjection = scripted({ pm: [ok(pm("A"))], "tech-review": [ok(object("o".repeat(501)))] });
    expect((await chain([card()], opts(longObjection.run))).cards[0].referral).toMatchObject({ cause: "session", objections: [] });
  });
});

describe("prompt", () => {
  it("opens on a line of text and names the card, its pickable letters, the base plan, the run's plan, the policy and the records", () => {
    const text = prompt({ role: "pm", card: card({ question: "-rm\nx" }), letters: ["A", "B"], basePlan: "/pin/base-plan.md", runPlan: "/run/plan.md", policy: "/pin/policy.md", records: ["/pin/log/a.json"] });
    expect(text).toMatch(/^You are the factory's pm agent/);
    expect(text.split(/\s+/).length).toBeGreaterThan(1);
    for (const s of ["Step 2", "abcd1234-1", "Question: -rm x", "  A — keep the parser strict", "  C — wait for the owner", "Default: A", "Consequence: Step 2 waits", "can carry out: A, B.", "/pin/base-plan.md", "/run/plan.md", "/pin/policy.md", "  /pin/log/a.json"]) expect(text).toContain(s);
    expect(prompt({ role: "pm", card: card(), letters: ["A"], basePlan: "b", runPlan: "r", policy: "p", records: [] })).toContain("There are no decision records to read.");
  });
});

describe("readRecords", () => {
  it("reads every JSON record of a directory, skips what does not parse, and holds none for a missing directory", () => {
    const dir = fresh();
    writeFileSync(join(dir, "a.json"), JSON.stringify({ status: "answered", answer: { at: "2026-12-01T00:00:00Z" } }));
    writeFileSync(join(dir, "b.json"), "{not json");
    writeFileSync(join(dir, "c.txt"), "{}");
    mkdirSync(join(dir, "d.json"));
    expect(readRecords(dir).map(r => r.path)).toEqual([join(dir, "a.json")]);
    expect(readRecords(join(dir, "missing"))).toEqual([]);
  });
});

describe("processRunner", () => {
  const FAKE = join(tmpRoot, "fake-session-run.cjs");
  writeFileSync(
    FAKE,
    `const fs = require("node:fs");
fs.writeFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)));
const mode = process.env.FAKE_MODE;
const ok = { verdict: "OK", reason: "structured output valid", output: { decision: "answer", letter: "B", reasoning: "r." }, row: { total_cost_usd: 0.5 } };
if (mode === "ok") { process.stdout.write(JSON.stringify(ok)); process.exit(0); }
if (mode === "ok-row-failed") { process.stdout.write(JSON.stringify(ok)); process.stderr.write("session-run: could not write the row to /x: EACCES\\n"); process.exit(2); }
if (mode === "failed") { process.stdout.write(JSON.stringify({ verdict: "FAILED", reason: "turn cap reached", output: { reasoning: "SECRET" }, row: { total_cost_usd: 0.25 } })); process.exit(1); }
if (mode === "usage") { process.stderr.write("session-run: neither token is set\\nsession-run: --add-dir /x does not exist\\n"); process.exit(2); }
process.stdout.write("not json"); process.exit(0);
`,
  );
  const call = async (mode: string, over: Json = {}) => {
    const dir = fresh();
    const log = join(dir, "argv.json");
    const options: Json = { scratch: dir, rows: join(dir, "rows"), protect: ["MY_TOKEN"], env: { ...process.env, FAKE_MODE: mode, FAKE_LOG: log }, sessionRun: FAKE };
    const run = processRunner(options as Parameters<typeof processRunner>[0]);
    const res = await run({ role: "pm", charter: "/pin/roles/pm.md", schema: PM_SCHEMA, prompt: "You are the pm.\n", addDir: "/pin", cwd: dir, ceiling: "2", timeoutSec: 470, plan: join(dir, "plans", "p.md"), step: 2, card: "s-s2-abcd1234-1", round: 1, ...over });
    return { res, argv: JSON.parse(readFileSync(log, "utf8")) as string[] };
  };
  const flag = (argv: string[], f: string) => argv[argv.indexOf(f) + 1];

  it("passes the session's flags, its own row file, and --step only for a step above 0", async () => {
    const { res, argv } = await call("ok");
    expect(res).toEqual({ verdict: "OK", reason: "structured output valid", output: { decision: "answer", letter: "B", reasoning: "r." }, row: { total_cost_usd: 0.5 } });
    expect([flag(argv, "--ceiling-usd"), flag(argv, "--timeout-sec"), flag(argv, "--add-dir"), flag(argv, "--plan"), flag(argv, "--step"), flag(argv, "--card"), flag(argv, "--protect")]).toEqual(["2", "470", "/pin", "plans/p.md", "2", "s-s2-abcd1234-1", "MY_TOKEN"]);
    expect(flag(argv, "--row-out")).toMatch(/rows\/s-s2-abcd1234-1-pm-1\.json$/);
    expect(argv).toContain("--format=json");
    const zero = await call("ok", { step: 0, card: "s-s0-abcd1234-1" });
    expect(zero.argv).not.toContain("--step");
    expect(zero.res.verdict).toBe("OK");
  });

  it("reads an OK verdict only from a run that exits 0, and keeps a failed run's output out", async () => {
    expect((await call("ok-row-failed")).res).toEqual({ verdict: "FAILED", reason: "session-run exited 2: could not write the row to /x: EACCES", output: null, row: { total_cost_usd: 0.5 } });
    expect((await call("failed")).res).toEqual({ verdict: "FAILED", reason: "turn cap reached", output: null, row: { total_cost_usd: 0.25 } });
    expect((await call("usage")).res).toEqual({ verdict: "FAILED", reason: "session-run exited 2: --add-dir /x does not exist", output: null, row: null });
    expect((await call("garbage")).res).toEqual({ verdict: "FAILED", reason: "session-run exited 0", output: null, row: null });
  });
});

describe("the CLI", () => {
  const STUB = join(tmpRoot, "claude");
  writeFileSync(
    STUB,
    `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
const role = argv[argv.indexOf("--agent") + 1];
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ role, budget: argv[argv.indexOf("--max-budget-usd") + 1], addDir: argv[argv.indexOf("--add-dir") + 1], cwd: process.cwd() }) + "\\n");
const out = role === "pm" ? { decision: "answer", letter: "B", reasoning: "The policy supports B." } : { verdict: "pass", objection: "" };
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 2, total_cost_usd: 0.25, structured_output: out }));
`,
  );
  chmodSync(STUB, 0o755);

  function setup() {
    const dir = fresh();
    const pin = join(dir, "pin");
    const work = join(dir, "work");
    mkdirSync(join(pin, "roles"), { recursive: true });
    mkdirSync(join(pin, "log"), { recursive: true });
    mkdirSync(join(work, "plans"), { recursive: true });
    for (const role of ["pm", "po-review", "tech-review", "designer"]) {
      writeFileSync(join(pin, "roles", `${role}.md`), readFileSync(join(JIG, "roles", `${role}.md`), "utf8").replace(/\{\{models\.\w+\}\}/g, "sonnet"));
    }
    writeFileSync(join(pin, "policy.md"), "# Policy\n");
    writeFileSync(join(pin, "base-plan.md"), "# Plan\n");
    writeFileSync(join(pin, "log", "x.json"), JSON.stringify({ status: "answered", answer: { at: "2026-12-01T00:00:00Z" } }));
    writeFileSync(join(pin, "log", "y.json"), JSON.stringify({ status: "referred", referral: { at: "2026-12-02T00:00:00Z" } }));
    writeFileSync(join(work, "plans", "p.md"), "# Plan\n");
    writeFileSync(join(dir, "cards.json"), JSON.stringify({ cards: [card(), card({ k: 2, delegable: false })] }));
    const args = ["--cards", join(dir, "cards.json"), "--plan", "plans/p.md", "--charters", join(pin, "roles"), "--policy", join(pin, "policy.md"), "--log", join(pin, "log"), "--base-plan", join(pin, "base-plan.md"), "--add-dir", pin, "--ceiling-usd", "1.5", "--out", join(dir, "out", "bundle.json"), "--rows", join(dir, "rows")];
    return { dir, pin, work, args };
  }
  const cli = (args: string[], cwd: string, log: string, env: Json = {}) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", timeout: 60_000, env: { ...process.env, JIG_CLAUDE_BIN: STUB, STUB_LOG: log, CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_API_KEY: "", ...env } });

  it("runs every session through session-run in the run's checkout, writes the bundle and one row per session", () => {
    const { dir, pin, work, args } = setup();
    const log = join(dir, "stub.log");
    const res = cli(args, work, log);
    expect(res.status, res.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(join(dir, "out", "bundle.json"), "utf8"));
    expect(JSON.parse(res.stdout)).toEqual(bundle);
    expect(bundle).toMatchObject({ cost_usd: 0.75, cards: [{ id: "sprint-decide-s2-abcd1234-1", outcome: "answered", letter: "B", cost_usd: 0.75 }] });
    const sessions = readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l));
    expect(sessions[0].role).toBe("pm");
    expect(sessions.map(s => s.role).sort()).toEqual(["pm", "po-review", "tech-review"]);
    for (const s of sessions) expect(s).toMatchObject({ budget: "1.5", addDir: pin, cwd: work });
    expect(readdirSync(join(dir, "rows")).sort()).toEqual(["sprint-decide-s2-abcd1234-1-pm-1.json", "sprint-decide-s2-abcd1234-1-po-review-1.json", "sprint-decide-s2-abcd1234-1-tech-review-1.json"]);
    expect(JSON.parse(readFileSync(join(dir, "rows", "sprint-decide-s2-abcd1234-1-pm-1.json"), "utf8"))).toMatchObject({ kind: "session", role: "pm", card: "sprint-decide-s2-abcd1234-1", step: 2, outcome: "OK", total_cost_usd: 0.25 });
  });

  it("runs a Step 0 infra card's plain dispatch through session-run, and still prints the bundle when --out cannot be written", () => {
    const { dir, work, args } = setup();
    const log = join(dir, "stub.log");
    const zero = card({ step: 0, kind: "infra", question: "The run stopped before wave 2.", options: [{ letter: "A", text: "read the run log, then dispatch wave 2" }, { letter: "B", text: "dispatch wave 2 again as it is" }], paths: [] });
    writeFileSync(join(dir, "cards.json"), JSON.stringify({ cards: [zero] }));
    writeFileSync(join(dir, "blocker"), "a file where --out wants a directory\n");
    const res = cli(args.map((a, i) => (args[i - 1] === "--out" ? join(dir, "blocker", "bundle.json") : a)), work, log);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/^answer-chain: /m);
    expect(JSON.parse(res.stdout)).toMatchObject({ cards: [{ id: "sprint-decide-s0-abcd1234-1", step: 0, outcome: "answered", letter: "B" }] });
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(3);
  });

  it("refuses a missing ceiling, a policy or base plan outside --add-dir, a missing charter and a bad cards file, before any session", () => {
    const { dir, work, args } = setup();
    const log = join(dir, "stub.log");
    const without = (flag: string) => {
      const i = args.indexOf(flag);
      return [...args.slice(0, i), ...args.slice(i + 2)];
    };
    const swap = (flag: string, value: string) => args.map((a, i) => (args[i - 1] === flag ? value : a));
    const outside = join(dir, "outside.md");
    writeFileSync(outside, "x\n");
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ cards: [{ delegable: true, id: "x" }] }));
    const cases: [string[], RegExp][] = [
      [without("--ceiling-usd"), /--ceiling-usd is required/],
      [without("--plan"), /--plan is required/],
      [swap("--ceiling-usd", "1e3"), /--ceiling-usd must be/],
      [swap("--policy", outside), /--policy .* lies outside --add-dir/],
      [swap("--base-plan", outside), /--base-plan .* lies outside --add-dir/],
      [swap("--charters", join(dir, "nowhere")), /--charters .* does not exist/],
      [swap("--cards", bad), /lacks an id/],
      [swap("--plan", "plans/missing.md"), /--plan .* does not exist/],
      [[...args, "--protect", "UNSET_FOR_TEST"], /--protect UNSET_FOR_TEST names a variable that is unset/],
    ];
    for (const [a, re] of cases) {
      const res = cli(a, work, log);
      expect(res.status, a.join(" ")).toBe(2);
      expect(res.stderr).toMatch(/^answer-chain: /);
      expect(res.stderr).toMatch(re);
    }
    expect(existsSync(log)).toBe(false);
  });

  it("refuses a log whose precedent records lie outside --add-dir, and reads a missing log as none", () => {
    const { dir, work, args } = setup();
    const log = join(dir, "stub.log");
    const outsideLog = join(dir, "log-outside");
    mkdirSync(outsideLog);
    writeFileSync(join(outsideLog, "z.json"), JSON.stringify({ status: "overruled", answer: { at: "2026-12-01T00:00:00Z" } }));
    const swap = (value: string) => args.map((a, i) => (args[i - 1] === "--log" ? value : a));
    const res = cli(swap(outsideLog), work, log);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/holds decision records outside --add-dir \(z\.json\)/);
    const empty = cli(swap(join(dir, "no-log")), work, log);
    expect(empty.status, empty.stderr).toBe(0);
  });
});
