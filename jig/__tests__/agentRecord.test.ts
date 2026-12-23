import { afterAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { commentBody, createRecord, main, record, referralBody } from "@/jig/bin/agent-record.mjs";
import { cardDigest } from "@/jig/bin/answer-chain.mjs";
import { cardsFromPlan, factoryRules } from "@/jig/bin/card.mjs";
import { CONFIG_PATH } from "@/jig/bin/config-check.mjs";
import { cardId, main as decideMain, openEscalations, parseEscalations } from "@/jig/bin/decide.mjs";
import { JIG } from "./paths";

type Json = Record<string, any>;

const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "jig-agent-record-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const PLAN = "docs/plans/retry.md";
const LOG = "docs/factory/decisions";
const DATE = "2026-12-22";
const AT = "2026-12-22T10:00:00.000Z";
const FACTORY = {
  policy: "docs/factory/policy.md",
  log: LOG,
  neverDelegate: [{ class: "billing", paths: ["^billing/"], keywords: ["invoice"] }],
  delegable: { kinds: ["infra"], questionPaths: ["^docs/", "^web/"] },
  uiPaths: ["^web/"],
  budget: { sessionCeilingUsd: 2 },
};
const RULES = factoryRules({ factory: FACTORY }).rules as Json;
const realLink = fs.linkSync.bind(fs);

const KEEP = "- **(Step 2)** Owner keeps this? · options: A — keep it; B — drop it · default: A · consequence: the run waits · status: open";
const PARSER = "- **(Step 2)** Which parser rule? · options: A — keep the parser strict; B — accept both forms; C — wait for the owner · default: A · consequence: the run waits · kind: question · status: open";
const FALLBACK = "- **(Step 2)** Which fallback? · options: A — keep the fallback; B — drop the fallback · default: A · consequence: the run waits · kind: question · status: open";
const HELPER = "- **(Step 2)** Which helper? · options: A — use the old helper; B — use the new helper · default: A · consequence: the run waits · kind: question · status: open";
const INVOICE = "- **(Step 2)** Which invoice rule? · options: A — keep it; B — drop it · default: A · consequence: the run waits · kind: question · status: open";
const INFRA = "- **(Step 3)** Step 3's branch is missing. · options: A — re-dispatch wave 2 to run Step 3 again; B — run Step 3 by hand on anvil/retry-s3 · default: A · consequence: the run waits · kind: infra · status: open";
const PAGE = "- **(Step 4)** Which empty state? · options: A — keep the empty state; B — drop the empty state · default: A · consequence: the run waits · kind: question · status: open";

const plan = (escalations: string[]) =>
  [
    "# Implementation Plan: Retry",
    "",
    "**Slug**: retry | **Issue**: #9",
    "",
    "## Goal",
    "",
    "Retry the flaky call.",
    "",
    "## Phased steps",
    "",
    "### Step 1 — One ✅ DONE (2026-12-20)",
    "- **Files**: `docs/one.md` (🟢)",
    "- **Depends on**: none",
    "",
    "### Step 2 — Two",
    "- **Files**: `docs/two.md` (🟢)",
    "- **Depends on**: Step 1",
    "",
    "### Step 3 — Three",
    "- **Files**: `src/three.txt` (🟢)",
    "- **Depends on**: Step 1",
    "",
    "### Step 4 — Four",
    "- **Files**: `web/page.tsx` (🟢)",
    "- **Depends on**: Step 1",
    "",
    "## Escalations",
    "",
    ...escalations,
    "",
    "## Residuals",
    "- none",
    "",
    "## Autonomous Decisions (taken during unattended implementation)",
    "",
  ].join("\n");

let n = 0;
function repo(text: string, config: Json | null = { factory: FACTORY }) {
  const root = join(tmpRoot, `r${++n}`);
  const files: Record<string, string> = { [PLAN]: text, "docs/one.md": "1\n", "docs/two.md": "2\n", "src/three.txt": "3\n", "web/page.tsx": "4\n" };
  if (config) files[CONFIG_PATH] = JSON.stringify(config);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

const entryOf = (text: string, question: string, step = 2, k = 0) => parseEscalations(text).filter((e: Json) => e.step === step && e.question === question)[k] as Json;
const pass = (role: string) => ({ role, verdict: "pass", objection: "" });
const REVIEWS = [pass("po-review"), pass("tech-review")];
const digestOf = (text: string, id: string) => cardDigest(cardsFromPlan(text, { plan: PLAN }).find((c: Json) => c.id === id));
const answered = (text: string, question: string, over: Json = {}, step = 2, k = 0): Json => {
  const e = entryOf(text, question, step, k);
  const id = cardId(PLAN, e);
  return { id, sel: e.sel, step, digest: digestOf(text, id), outcome: "answered", letter: "B", reasoning: "The policy prefers the lenient form.", reviews: REVIEWS, revised: false, referral: null, cost_usd: 0.42, ...over };
};
const referred = (text: string, question: string, cause: string, over: Json = {}, step = 2): Json => {
  const e = entryOf(text, question, step);
  const referral = { cause, reason: `the chain's own ${cause} text`, pm: [{ round: 1, decision: "refer", letter: "", reasoning: "The policy says nothing." }], objections: [{ round: 1, role: "tech-review", objection: "Out of reach." }] };
  const id = cardId(PLAN, e);
  return { id, sel: e.sel, step, digest: digestOf(text, id), outcome: "referred", letter: "", reasoning: "", reviews: [], revised: false, referral, cost_usd: 0.1, ...over };
};
const run = (text: string, cards: unknown[], root = repo(text)) => {
  const logDir = join(root, LOG);
  return { root, logDir, ...record(text, { cards, cost_usd: 0 }, { rules: RULES, plan: PLAN, root, date: DATE, at: AT, logDir }) };
};
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const reasons = (r: Json) => r.skipped.map((s: Json) => s.reason);

describe("record", () => {
  it("records a valid answer, writes its decision record and resumes nothing while a person's question remains", () => {
    const text = plan([KEEP, PARSER]);
    const card = answered(text, "Which parser rule?");
    const r = run(text, [card]);
    expect(r.skipped).toEqual([]);
    expect(r.recorded.map((c: Json) => [c.id, c.letter])).toEqual([[card.id, "B"]]);
    expect(openEscalations(r.text).map((e: Json) => e.question)).toEqual(["Owner keeps this?"]);
    expect(r.text).toContain(PARSER.replace("status: open", `status: decided B by agent:pm (${DATE})`));
    expect(r.text).toContain("### Decision (Step 2) — Agent (pm): accept both forms");
    expect(r.text).toContain("- **Review**: po-review: pass\n- **Review**: tech-review: pass");
    expect([r.remaining, r.next, r.wave]).toEqual([1, "report", 2]);
    const file = join(r.logDir, `${card.id}.json`);
    expect(r.written).toEqual([file]);
    expect(readJson(file)).toEqual({
      id: card.id,
      type: "decision",
      class: "question",
      origin: { kind: "plan-step", ref: `${PLAN}#2` },
      question: "Which parser rule?",
      options: [{ letter: "A", text: "keep the parser strict" }, { letter: "B", text: "accept both forms" }, { letter: "C", text: "wait for the owner" }],
      recommended: "A",
      status: "answered",
      answer: { letter: "B", actor: { kind: "agent", role: "pm" }, reasoning: "The policy prefers the lenient form.", reviews: REVIEWS, at: AT },
      cost_usd: 0.42,
    });
  });

  it("dispatches when no question remains, and closes only the delegable second entry of a step whose first is a person's", () => {
    const only = run(plan([PARSER]), [answered(plan([PARSER]), "Which parser rule?")]);
    expect([only.remaining, only.next, only.wave]).toEqual([0, "dispatch", 2]);
    const text = plan([KEEP, PARSER]);
    const r = run(text, [answered(text, "Which parser rule?")]);
    expect(entryOf(r.text, "Owner keeps this?").open).toBe(true);
    expect(entryOf(r.text, "Which parser rule?").status).toBe(`decided B by agent:pm (${DATE})`);
  });

  it("records an infra card through its plain dispatch option", () => {
    const text = plan([INFRA]);
    const r = run(text, [answered(text, "Step 3's branch is missing.", { letter: "A" }, 3)]);
    expect(r.recorded.map((c: Json) => c.letter)).toEqual(["A"]);
    expect(readJson(r.written[0]).class).toBe("infra");
    expect(run(text, [answered(text, "Step 3's branch is missing.", { letter: "B" }, 3)]).recorded).toEqual([]);
  });

  it("skips a card a person closed first, a forged id and a card whose step or selector does not match", () => {
    const text = plan([KEEP, PARSER]);
    const card = answered(text, "Which parser rule?");
    const closed = text.replace(PARSER, PARSER.replace("status: open", "status: decided A by octocat (2026-12-22)"));
    const stale = run(closed, [card]);
    expect([stale.recorded, reasons(stale), stale.next, stale.written]).toEqual([[], ["no open escalation has this card id"], "none", []]);
    const forged = run(text, [{ ...card, id: "retry-s2-00000000-1", sel: "00000000-1" }, { ...card, id: `other-s2-${card.sel}` }]);
    expect(reasons(forged)).toEqual(["no open escalation has this card id", "no open escalation has this card id"]);
    for (const wrong of [{ step: 3 }, { sel: "00000000-1" }, { step: "2" }]) {
      const moved = run(text, [{ ...card, ...wrong }]);
      expect([reasons(moved), moved.text], JSON.stringify(wrong)).toEqual([["the bundle's step or selector is not its card's"], text]);
    }
    expect(reasons(run(text, [{ ...card, letter: "D" }, card]))).toEqual(["D is not a letter the factory can carry out (A, B)", "the bundle names this card twice"]);
  });

  it("skips a card that is not delegable: a person's question, a never-delegated one", () => {
    const text = plan([KEEP, INVOICE]);
    const r = run(text, [answered(text, "Owner keeps this?"), answered(text, "Which invoice rule?")]);
    expect(r.recorded).toEqual([]);
    expect(reasons(r)).toEqual([expect.stringMatching(/^the card is not delegable: kind \(none\) is not delegated/), expect.stringMatching(/^the card is not delegable: never delegated: the text matches `invoice`/)]);
  });

  it("skips a letter not offered, a letter not pickable, and an answer with no reasoning", () => {
    const text = plan([PARSER]);
    const r = run(text, [answered(text, "Which parser rule?", { letter: "D" })]);
    expect(reasons(r)).toEqual(["D is not a letter the factory can carry out (A, B)"]);
    expect(reasons(run(text, [answered(text, "Which parser rule?", { letter: "C" })]))).toEqual(["C is not a letter the factory can carry out (A, B)"]);
    expect(reasons(run(text, [answered(text, "Which parser rule?", { letter: "b" })]))).toEqual(["the letter given is not a letter the factory can carry out (A, B)"]);
    for (const reasoning of ["", " \n\t", 42, null]) expect(reasons(run(text, [answered(text, "Which parser rule?", { reasoning })]))).toEqual(["the answer carries no reasoning"]);
  });

  it("skips a missing, objecting, duplicated, malformed or unknown review, and needs the designer on a UI card", () => {
    const text = plan([PARSER, PAGE]);
    const skipOf = (reviews: unknown, q = "Which parser rule?", step = 2) => reasons(run(text, [answered(text, q, { reviews }, step)]));
    expect(skipOf([pass("tech-review")])).toEqual(["no pass from po-review"]);
    expect(skipOf([pass("po-review"), { role: "tech-review", verdict: "object", objection: "breaks the parser" }])).toEqual(["tech-review objected"]);
    expect(skipOf([...REVIEWS, pass("tech-review")])).toEqual(["tech-review reviewed it twice"]);
    expect(skipOf([...REVIEWS, pass("pm")])).toEqual(["pm is not one of the reviewers (po-review, tech-review, designer)"]);
    for (const bad of [[{ role: "Tech", verdict: "pass" }], [{ role: "tech-review", verdict: "ok" }], [{ role: "tech-review", verdict: "pass", objection: 3 }], [null]]) {
      expect(skipOf(bad)).toEqual(["a review needs a reviewer's role, a verdict of pass or object, and any objection as text"]);
    }
    expect(skipOf("all pass")).toEqual(["its reviews are not a list"]);
    expect(skipOf(REVIEWS, "Which empty state?", 4)).toEqual(["no pass from designer"]);
    expect(run(text, [answered(text, "Which empty state?", { reviews: [...REVIEWS, pass("designer")] }, 4)]).recorded).toHaveLength(1);
    expect(run(text, [answered(text, "Which parser rule?", { reviews: [...REVIEWS, pass("designer")] })]).recorded).toHaveLength(1);
  });

  it("counts each recorded card against the cap, so a third answer on one step is skipped", () => {
    const text = plan([PARSER, FALLBACK, HELPER]);
    const r = run(text, [answered(text, "Which parser rule?"), answered(text, "Which fallback?"), answered(text, "Which helper?")]);
    expect(r.recorded.map((c: Json) => c.sel)).toEqual([entryOf(text, "Which parser rule?").sel, entryOf(text, "Which fallback?").sel]);
    expect(reasons(r)).toEqual(["the card is not delegable: Step 2 already has 2 agent answers"]);
    expect(r.written).toHaveLength(2);
    expect(entryOf(r.text, "Which helper?").open).toBe(true);
    const capped = run(r.text, [answered(text, "Which helper?")]);
    expect(reasons(capped)).toEqual(["the card is not delegable: Step 2 already has 2 agent answers"]);
    expect(reasons(run(text, [{ ...answered(text, "Which helper?"), outcome: "capped" }]))).toEqual(["the chain capped it, so nothing is written"]);
  });

  it("answers each copy of a repeated question by its own id", () => {
    const text = plan([PARSER, PARSER]);
    const second = answered(text, "Which parser rule?", { letter: "A" }, 2, 1);
    expect(second.sel).toMatch(/-2$/);
    const r = run(text, [second]);
    const [first, again] = parseEscalations(r.text).filter((e: Json) => e.question === "Which parser rule?");
    expect([first.open, again.status]).toEqual([true, `decided A by agent:pm (${DATE})`]);
    const both = run(r.text, [answered(text, "Which parser rule?")], r.root);
    expect(both.recorded.map((c: Json) => c.id)).toEqual([answered(text, "Which parser rule?").id]);
    expect(readdirSync(r.logDir).sort()).toEqual([`${answered(text, "Which parser rule?").id}.json`, `${second.id}.json`].sort());
  });

  it("never overwrites a record: an existing one makes the card referred, and createRecord refuses it", () => {
    const text = plan([PARSER]);
    const card = answered(text, "Which parser rule?");
    const root = repo(text);
    mkdirSync(join(root, LOG), { recursive: true });
    const file = join(root, LOG, `${card.id}.json`);
    writeFileSync(file, "held\n");
    const r = run(text, [card], root);
    expect([r.recorded, reasons(r), readFileSync(file, "utf8")]).toEqual([[], ["the card is not delegable: the factory already referred or answered this card"], "held\n"]);
    expect(() => createRecord(file, "{}\n")).toThrow(/already exists, and a decision record is never overwritten/);
    expect(readFileSync(file, "utf8")).toBe("held\n");
    symlinkSync(join(root, "nowhere.json"), join(root, LOG, "dangling.json"));
    expect(() => createRecord(join(root, LOG, "dangling.json"), "{}\n")).toThrow(/never overwritten/);
    expect(existsSync(join(root, "nowhere.json"))).toBe(false);
    expect(readdirSync(join(root, LOG)).sort()).toEqual([`${card.id}.json`, "dangling.json"].sort());
  });

  it("writes a judged referral's record, none for a failed session or time, and skips a card already referred", () => {
    const text = plan([PARSER, FALLBACK, HELPER]);
    const r = run(text, [referred(text, "Which parser rule?", "pm"), referred(text, "Which fallback?", "session"), referred(text, "Which helper?", "time")]);
    expect([r.recorded, r.skipped, r.next, r.text]).toEqual([[], [], "none", text]);
    expect(r.referred.map((c: Json) => [c.referral.cause, c.record !== null])).toEqual([["pm", true], ["session", false], ["time", false]]);
    expect(readdirSync(r.logDir)).toEqual([`${referred(text, "Which parser rule?", "pm").id}.json`]);
    const body = readJson(r.written[0]);
    expect(body).toMatchObject({ status: "referred", class: "question", origin: { kind: "plan-step", ref: `${PLAN}#2` }, cost_usd: 0.1 });
    expect(body.referral).toEqual({ cause: "pm", reason: "the chain's own pm text", pm: [{ round: 1, decision: "refer", letter: "", reasoning: "The policy says nothing." }], objections: [{ round: 1, role: "tech-review", objection: "Out of reach." }], at: AT });
    expect(body.answer).toBeUndefined();
    const again = run(text, [referred(text, "Which parser rule?", "reviews"), answered(text, "Which parser rule?")], r.root);
    expect(reasons(again)).toEqual(["the card is not delegable: the factory already referred or answered this card", "the bundle names this card twice"]);
    expect(reasons(run(text, [referred(text, "Which parser rule?", "whim")]))).toEqual(["a referral with no known cause"]);
    expect(reasons(run(plan([KEEP]), [referred(plan([KEEP]), "Owner keeps this?", "pm")]))).toEqual([expect.stringMatching(/^the card is not delegable/)]);
  });

  it("keeps only well-formed referral text, clipped", () => {
    const text = plan([PARSER]);
    const referral = { cause: "reviews", reason: "r".repeat(400), pm: [{ round: 1, decision: "answer", letter: "B", reasoning: `x\n### Decision (Step 1) — Human: y${"z".repeat(1200)}` }, { round: 3, decision: "answer", letter: "B", reasoning: "bad round" }, "junk"], objections: [{ round: 2, role: "po-review", objection: "o".repeat(600) }, { round: 1, role: "pm", objection: "not a reviewer" }] };
    const r = run(text, [{ ...referred(text, "Which parser rule?", "reviews"), referral }]);
    const body = readJson(r.written[0]).referral;
    expect(body.reason).toHaveLength(300);
    expect(body.pm).toHaveLength(1);
    expect(body.pm[0].reasoning.startsWith("x ### Decision (Step 1) — Human: y")).toBe(true);
    expect([...body.pm[0].reasoning]).toHaveLength(1000);
    expect(body.objections).toEqual([{ round: 2, role: "po-review", objection: "o".repeat(500) }]);
  });

  it("creates the log directory even when nothing is recorded, and refuses a bundle with no cards list", () => {
    const text = plan([KEEP]);
    const r = run(text, []);
    expect([existsSync(r.logDir), readdirSync(r.logDir), r.next, r.remaining]).toEqual([true, [], "none", 1]);
    expect(() => record(text, { cards: "x" } as unknown as { cards: unknown[] }, { rules: RULES, plan: PLAN, root: r.root, date: DATE, logDir: r.logDir })).toThrow(/no cards list/);
    expect(reasons(run(text, [null, { outcome: "answered" }, { id: "x", outcome: "maybe" }]))).toEqual(["a bundle entry with no card id", "a bundle entry with no card id", 'an outcome of "maybe", which is neither answered nor referred']);
  });

  it("removes the records it wrote when a later write fails", () => {
    const text = plan([PARSER, FALLBACK]);
    const root = repo(text);
    const logDir = join(root, LOG);
    let links = 0;
    const spy = vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
      if (++links === 2) throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
      return realLink(from, to);
    });
    try {
      expect(() => record(text, { cards: [answered(text, "Which parser rule?"), answered(text, "Which fallback?")] }, { rules: RULES, plan: PLAN, root, date: DATE, at: AT, logDir })).toThrow(/no space left/);
    } finally {
      spy.mockRestore();
    }
    expect(links).toBe(2);
    expect(readdirSync(logDir)).toEqual([]);
  });

  it("removes the records it wrote when the wave cannot be read after them", () => {
    const text = plan([PARSER]);
    const root = repo(text);
    writeFileSync(join(root, CONFIG_PATH), JSON.stringify({ factory: FACTORY, plan: { maxSteps: 0 } }));
    const logDir = join(root, LOG);
    expect(() => record(text, { cards: [answered(text, "Which parser rule?")] }, { rules: RULES, plan: PLAN, root, date: DATE, at: AT, logDir })).toThrow(/maxSteps/);
    expect(readdirSync(logDir)).toEqual([]);
  });

  it("says dispatch with no wave when the plan's waves cannot be computed, for the workflow to refuse", () => {
    const text = plan([PARSER]).replace("- **Files**: `src/three.txt` (🟢)", "- **Files**: `docs/two.md` (🟢)");
    const r = run(text, [answered(text, "Which parser rule?")]);
    expect([r.recorded.length, r.remaining, r.next, r.wave]).toEqual([1, 0, "dispatch", null]);
  });
});

describe("commentBody", () => {
  const base = { step: 2, sel: "abcd1234-1", question: "Q?", letter: "B", options: [{ letter: "A", text: "keep it" }, { letter: "B", text: "drop it" }, { letter: "C", text: "use both" }], reasoning: "Because.", reviews: [pass("po-review"), pass("tech-review")] };

  it("names the pick, the reviews and every other letter's overrule by card, and never opens like a blocked report", () => {
    const b = commentBody(base);
    expect(b.split("\n").slice(0, 3)).toEqual(["<!-- jig:agent-answer step=2 card=abcd1234-1 letter=B -->", "", "**An agent answered a question — Step 2** (card `abcd1234-1`)"]);
    expect(b.split("<!--").length).toBe(2);
    expect(b).toContain("**Picked:** B — drop it");
    expect(b).toContain("- po-review: pass\n- tech-review: pass");
    expect(b).toContain("- `/decide 2 A card:abcd1234-1` — keep it\n- `/decide 2 C card:abcd1234-1` — use both");
    expect(b).not.toContain("/decide 2 B");
    expect(b).toContain("Keep `card:abcd1234-1` as the first word of your note");
    expect(b).toContain("stops the run before its next wave");
    expect(b.split("\n").some(l => /^[ \t]*\/decide/.test(l))).toBe(false);
    expect(commentBody({ ...base, step: 0 })).toContain("— the run** (card");
  });

  it("renders an injected image, link, mention and HTML inert", () => {
    const evil = "![x](http://e/?q=1) [click](http://evil) @octocat <img src=x onerror=alert(1)> `code` &amp;";
    const b = commentBody({ ...base, question: evil, options: [{ letter: "A", text: evil }, { letter: "B", text: evil }], reasoning: evil, reviews: [{ role: "po-review", verdict: "object", objection: evil }] });
    for (const bad of ["![x](", "[click](", "@octocat", "<img", "`code`"]) expect(b, bad).not.toContain(bad);
    expect(b).toContain("&lt;img");
    expect(b).toContain("&amp;amp;");
  });

  it("clips each field before rendering", () => {
    const b = commentBody({ ...base, question: "q".repeat(600), options: [{ letter: "A", text: "a".repeat(300) }, { letter: "B", text: "b".repeat(300) }], reasoning: "r".repeat(1200), reviews: [{ role: "po-review", verdict: "object", objection: "o".repeat(700) }] });
    for (const [ch, limit] of [["q", 500], ["a", 200], ["b", 200], ["r", 1000], ["o", 500]] as const) {
      expect(b, ch).toContain(`${ch.repeat(limit - 1)}…`);
      expect(b, ch).not.toContain(ch.repeat(limit));
    }
  });

  it("refuses a step, selector or letter it cannot put in a code span", () => {
    for (const bad of [{ step: -1 }, { step: 1.5 }, { sel: "abcd1234-1`" }, { sel: "ABCD1234-1" }, { letter: "b" }, { letter: "`" }]) expect(() => commentBody({ ...base, ...bad }), JSON.stringify(bad)).toThrow();
    expect(commentBody({ ...base, options: [{ letter: "A`", text: "x" }, { letter: "B", text: "drop it" }] })).toContain("there is nothing to overrule it with");
  });

  it("offers no overrule line for a letter that names two options", () => {
    const b = commentBody({ ...base, options: [{ letter: "A", text: "keep it" }, { letter: "A", text: "wait for it" }, { letter: "B", text: "drop it" }, { letter: "C", text: "use both" }] });
    expect(b).not.toContain("/decide 2 A");
    expect(b).toContain("- `/decide 2 C card:abcd1234-1` — use both");
  });
});

describe("referralBody", () => {
  const base = { step: 2, sel: "abcd1234-1", question: "Q?", options: [{ letter: "A", text: "keep it" }, { letter: "B", text: "drop it" }], recommended: "A" };

  it("gives why, the answers and the objections, and ends on the line a person answers with", () => {
    const b = referralBody({ ...base, referral: { cause: "reviews", reason: "the reviewers objected to the revision too", pm: [{ round: 1, decision: "answer", letter: "B", reasoning: "@team see [x](y)" }, { round: 2, decision: "refer", letter: "", reasoning: "No." }], objections: [{ round: 1, role: "tech-review", objection: "<b>no</b>" }] } });
    expect(b.split("\n").slice(0, 3)).toEqual(["<!-- jig:agent-referral step=2 card=abcd1234-1 -->", "", "**The agents referred a question to you — Step 2** (card `abcd1234-1`)"]);
    expect(b).toContain("**Why:** the reviewer agents objected to the PM agent's revision too");
    expect(b).toContain("- Round 1: picked B — @​team see \\[x\\](y)");
    expect(b).toContain("- Round 2: referred — No.");
    expect(b).toContain("- Round 1, tech-review: &lt;b&gt;no&lt;/b&gt;");
    expect(b).toContain("so it will not ask the agents about this card again");
    expect(b.trimEnd().endsWith("`/decide 2 A card:abcd1234-1`")).toBe(true);
    expect(b.startsWith("<!-- jig:blocked")).toBe(false);
  });

  it("says no record was written when the agents never judged the card", () => {
    for (const cause of ["session", "time"]) expect(referralBody({ ...base, referral: { cause, reason: "x", pm: [], objections: [] } })).toContain("no referral is recorded: a later factory run may ask them again");
    const odd = referralBody({ ...base, referral: { cause: "constructor", reason: "a `code` [link](x)", pm: [], objections: [] } });
    expect(odd).toContain("**Why:** the factory could not answer it (a code \\[link\\](x)).");
    expect(odd).toContain("a later factory run may ask them again");
    expect(referralBody({ ...base, recommended: null, referral: { cause: "pm" } }).trimEnd().endsWith("`/decide 2 A card:abcd1234-1`")).toBe(true);
  });
});

describe("the CLI", () => {
  const cli = (root: string, args: string[], cwd = root) => {
    const out: string[] = [];
    const err: string[] = [];
    const prev = process.cwd();
    process.chdir(cwd);
    try {
      const code = main(args, { out: (s: string) => out.push(s), err: (s: string) => err.push(s), now: () => new Date(AT) });
      return { code, out: out.join("\n"), err: err.join("\n"), json: code === 0 ? JSON.parse(out.join("\n")) : null };
    } finally {
      process.chdir(prev);
    }
  };
  const bundleFile = (root: string, cards: Json[]) => {
    const file = join(root, "..", `${n}-bundle.json`);
    writeFileSync(file, JSON.stringify({ cards, cost_usd: 1 }));
    return file;
  };
  const args = (root: string, bundle: string, comments = join(root, "..", `${n}-comments`)) => ["--plan", PLAN, "--root", root, "--bundle", bundle, "--log", LOG, "--comments", comments, "--format=json"];

  it("writes the plan, the records and one comment per card in bundle order, and prints what comes next", () => {
    const text = plan([KEEP, PARSER, FALLBACK]);
    const root = repo(text);
    const cards = [referred(text, "Which fallback?", "letter"), answered(text, "Which parser rule?")];
    const comments = join(tmpRoot, `c${n}`);
    const r = cli(root, args(root, bundleFile(root, cards), comments));
    expect(r.code, r.err).toBe(0);
    expect(r.json).toMatchObject({ verdict: "RECORDED", remaining: 2, wave: 2, next: "report", skipped: [] });
    expect(r.json.recorded).toEqual([{ id: cards[1].id, step: 2, sel: cards[1].sel, letter: "B", record: `${LOG}/${cards[1].id}.json` }]);
    expect(r.json.referred).toEqual([{ id: cards[0].id, step: 2, sel: cards[0].sel, cause: "letter", record: `${LOG}/${cards[0].id}.json` }]);
    expect(r.json.records).toEqual([`${LOG}/${cards[0].id}.json`, `${LOG}/${cards[1].id}.json`]);
    expect(readdirSync(comments)).toEqual([`001-${cards[0].id}.md`, `002-${cards[1].id}.md`]);
    expect(readFileSync(join(comments, `001-${cards[0].id}.md`), "utf8")).toMatch(/^<!-- jig:agent-referral step=2 card=[0-9a-f]{8}-\d+ -->\n\n\*\*The agents referred a question to you/);
    expect(readFileSync(join(comments, `002-${cards[1].id}.md`), "utf8")).toContain(`/decide 2 A card:${cards[1].sel}`);
    expect(readFileSync(join(root, PLAN), "utf8")).toContain("### Decision (Step 2) — Agent (pm): accept both forms");
    expect(readJson(join(root, LOG, `${cards[1].id}.json`)).answer.at).toBe(AT);
  });

  it("leaves the plan alone and creates the log when nothing is recorded", () => {
    const text = plan([KEEP]);
    const root = repo(text);
    const r = cli(root, args(root, bundleFile(root, [])));
    expect([r.code, r.json.next, r.json.records, r.json.comments]).toEqual([0, "none", [], []]);
    expect(readFileSync(join(root, PLAN), "utf8")).toBe(text);
    expect(existsSync(join(root, LOG))).toBe(true);
  });

  it("puts back the plan and removes its records and comments when it cannot write a comment", () => {
    const text = plan([PARSER, FALLBACK]);
    const root = repo(text);
    const cards = [answered(text, "Which parser rule?"), referred(text, "Which fallback?", "pm")];
    const comments = join(tmpRoot, `late${n}`);
    mkdirSync(join(comments, `002-${cards[1].id}.md`), { recursive: true });
    const r = cli(root, args(root, bundleFile(root, cards), comments));
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/^agent-record: /);
    expect(readFileSync(join(root, PLAN), "utf8")).toBe(text);
    expect(readdirSync(join(root, LOG))).toEqual([]);
    expect(readdirSync(comments)).toEqual([`002-${cards[1].id}.md`]);
    const blocker = join(tmpRoot, `blocker${n}`);
    writeFileSync(blocker, "a file");
    expect(cli(root, args(root, bundleFile(root, cards), blocker)).code).toBe(2);
    expect([readFileSync(join(root, PLAN), "utf8"), readdirSync(join(root, LOG))]).toEqual([text, []]);
  });

  it("leaves everything as it was when the run branch's config breaks the wave", () => {
    const text = plan([PARSER]);
    const root = repo(text);
    const pinned = join(tmpRoot, `pinned${n}.json`);
    writeFileSync(pinned, JSON.stringify({ factory: FACTORY }));
    writeFileSync(join(root, CONFIG_PATH), JSON.stringify({ plan: { maxSteps: 0 } }));
    const r = cli(root, [...args(root, bundleFile(root, [answered(text, "Which parser rule?")])), "--config", pinned]);
    expect([r.code, readFileSync(join(root, PLAN), "utf8"), readdirSync(join(root, LOG))]).toEqual([2, text, []]);
  });

  it("refuses a missing flag, a missing or partial factory section, a bad bundle and a log outside the root", () => {
    const text = plan([PARSER]);
    const root = repo(text);
    const bundle = bundleFile(root, [answered(text, "Which parser rule?")]);
    const full = args(root, bundle);
    for (const flag of ["--plan", "--bundle", "--log", "--comments"]) {
      const i = full.indexOf(flag);
      const r = cli(root, [...full.slice(0, i), ...full.slice(i + 2)]);
      expect([r.code, r.err], flag).toEqual([2, `agent-record: ${flag} is required`]);
    }
    expect(cli(root, [...full, "--plan", PLAN]).err).toBe("agent-record: --plan is given twice");
    expect(cli(root, [...full, "--root", root]).err).toBe("agent-record: --root is given twice");
    expect(cli(root, [...full.slice(0, -1), "--format=md"]).code).toBe(2);
    for (const config of [null, {}, { factory: { ...FACTORY, policy: false } }, { factory: { ...FACTORY, neverDelegate: null } }, { factory: { ...FACTORY, delegable: { kinds: ["question"], questionPaths: [] } } }]) {
      const bad = repo(text, config);
      const r = cli(bad, args(bad, bundle));
      expect(r.code, JSON.stringify(config)).toBe(2);
      expect(readFileSync(join(bad, PLAN), "utf8")).toBe(text);
    }
    const broken = join(tmpRoot, `broken${n}.json`);
    writeFileSync(broken, "{");
    expect(cli(root, args(root, broken)).err).toMatch(/^agent-record: --bundle /);
    const outside = repo(text);
    rmSync(join(outside, "docs/factory"), { recursive: true, force: true });
    const elsewhere = join(tmpRoot, `elsewhere${n}`);
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(outside, "docs/factory"));
    expect(cli(outside, args(outside, bundle)).err).toMatch(/--log docs\/factory\/decisions resolves outside the root/);
    expect(readdirSync(elsewhere)).toEqual([]);
    const github = repo(text);
    rmSync(join(github, "docs/factory"), { recursive: true, force: true });
    mkdirSync(join(github, ".github"));
    symlinkSync(join(github, ".github"), join(github, "docs/factory"));
    expect(cli(github, args(github, bundle)).err).toMatch(/inside git, CI, jig or agent state/);
    expect(readdirSync(join(github, ".github"))).toEqual([]);
    expect(cli(root, ["--plan", "../outside.md", ...args(root, bundle).slice(2)]).code).toBe(2);
    writeFileSync(join(tmpRoot, `outside${n}.md`), text);
    symlinkSync(join(tmpRoot, `outside${n}.md`), join(root, "docs/plans/linked.md"));
    expect(cli(root, ["--plan", "docs/plans/linked.md", ...args(root, bundle).slice(2)]).err).toMatch(/--plan docs\/plans\/linked\.md lies outside the root/);
    symlinkSync(join(root, PLAN), join(root, "docs/plans/alias.md"));
    expect(cli(root, ["--plan", "docs/plans/alias.md", ...args(root, bundle).slice(2)]).err).toMatch(/is not a regular file/);
    expect(cli(root, [...args(root, bundle).slice(0, 6), "--log", ".git/decisions", ...args(root, bundle).slice(8)]).err).toMatch(/inside git, CI, jig or agent state/);
    expect(existsSync(join(root, ".git"))).toBe(false);
    expect(cli(root, [...args(root, bundle).slice(0, 6), "--log", ".", ...args(root, bundle).slice(8)]).code).toBe(2);
    expect(readFileSync(join(root, PLAN), "utf8")).toBe(text);
  });

  it("runs as a process and names itself on a usage error", () => {
    const res = spawnSync(process.execPath, [join(JIG, "bin/agent-record.mjs"), "--plan"], { encoding: "utf8" });
    expect([res.status, res.stderr.trim()]).toEqual([2, "agent-record: --plan needs a value"]);
  });

  it("round-trips: a person's quote-reply overrule with card:<sel> marks the same record overruled", () => {
    const text = plan([KEEP, PARSER]);
    const root = repo(text);
    const card = answered(text, "Which parser rule?");
    const comments = join(tmpRoot, `rt${n}`);
    expect(cli(root, args(root, bundleFile(root, [card]), comments)).code).toBe(0);
    const posted = readFileSync(join(comments, readdirSync(comments)[0]), "utf8");
    const reply = `${posted.trimEnd().split("\n").map(l => `> ${l}`).join("\n")}\n\n/decide 2 A card:${card.sel} strict parsing is the owner's rule\n`;
    writeFileSync(join(root, "reply.md"), reply);
    const out: string[] = [];
    const err: string[] = [];
    const code = decideMain(["--plan", PLAN, "--root", root, "--comment", "reply.md", "--log", LOG, "--by", "octocat", "--date", DATE], { out: (s: string) => out.push(s), err: (s: string) => err.push(s) });
    expect(code, err.join("\n")).toBe(0);
    const report = JSON.parse(out.join("\n"));
    expect(report).toMatchObject({ verdict: "DECIDED", overruled: true, overrules: { role: "pm", letter: "B", sel: card.sel }, record: `${LOG}/${card.id}.json` });
    const rec = readJson(join(root, LOG, `${card.id}.json`));
    expect([rec.status, rec.overruled, rec.answer.letter]).toEqual(["overruled", { letter: "A", by: "octocat", at: DATE }, "B"]);
    expect(readFileSync(join(root, PLAN), "utf8")).toContain("- **Overrules**: the pm agent's B");
  });
});
