import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_PATH, RESERVED_CLASSES } from "@/jig/bin/config-check.mjs";
import { PERSON_CLASSES, OWN_QUESTIONS, actionable, agentAnswers, branchLocal, cardsFromPlan, classify, factoryRules, handsOrWait, main, pickable, textPaths, ui } from "@/jig/bin/card.mjs";
import { cardId, openEscalations } from "@/jig/bin/decide.mjs";
import { escalationEntry, limitedEntry } from "@/jig/bin/integrate.mjs";
import { stoppedEntry } from "@/jig/bin/report.mjs";
import { JIG } from "./paths";

type Json = Record<string, any>;
type Option = { letter: string; text: string };
type Card = { step: number; kind: string | null; question: string; options: Option[]; consequence?: string | null; paths?: string[]; see?: string | null };

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-card-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const PLAN = "docs/plans/retry.md";
const RULES = {
  neverDelegate: [
    { class: "outreach", paths: ["^outreach/"], keywords: [] },
    { class: "money", paths: [], keywords: ["\\bpric(?:e|ing)\\b", "invoice"] },
  ],
  delegable: { kinds: ["infra"], questionPaths: ["^docs/"] },
  uiPaths: ["^web/", "\\.tsx$"],
};
const FACTORY = { policy: "docs/factory/policy.md", log: "docs/factory/decisions", ...RULES, budget: { sessionCeilingUsd: 2 } };

const card = (over: Partial<Card> = {}): Card => ({ step: 1, kind: "question", question: "Which form?", options: [{ letter: "A", text: "keep the parser strict" }, { letter: "B", text: "accept both forms" }], consequence: "the run waits", paths: ["docs/a.md"], see: null, ...over });
const opts = (...texts: string[]): Option[] => texts.map((text, i) => ({ letter: String.fromCharCode(65 + i), text }));
const behind = (s: string) => pickable(card({ options: opts(`keep the parser and ${s}`) }));

const plan = (escalations: string[], decisions: string[] = []) =>
  [
    "# Implementation Plan: Retry",
    "",
    "**Slug**: retry | **Issue**: #9",
    "",
    "## Phased steps",
    "",
    "### Step 1 — One ✅ DONE (2026-12-20)",
    "- **Files**: `docs/one.md` (🟢)",
    "- **Depends on**: none",
    "",
    "### Step 2 — Two",
    "- **Files**: `docs/two.md` (🟢), `docs/{a,b}.md` (🟢)",
    "- **Depends on**: Step 1",
    "",
    "### Step 3 — Three",
    "- **Files**: `bin/three.mjs` (🔴)",
    "- **Depends on**: Step 2",
    "",
    "## Escalations",
    "",
    ...escalations,
    "",
    "## Residuals",
    "",
    "## Autonomous Decisions (taken during unattended implementation)",
    "",
    ...decisions,
    "",
  ].join("\n");

const worker = (step: number, question: string, options: string[], extra = "") => `- **(Step ${step})** ${question} · options: ${options.join("; ")} · default: A · consequence: the run waits · kind: question${extra} · status: open`;

describe("textPaths", () => {
  it("reads bare and backticked paths and dotfiles, and leaves abbreviations, versions and numbers", () => {
    expect(textPaths("Merging it stopped: conflicts in ci/anvil-graph.yml, bin/a.mjs and .env. See e.g. v2.1 or 3.5.")).toEqual(["ci/anvil-graph.yml", "bin/a.mjs", ".env"]);
    expect(textPaths("Edit `README.md` and the branch anvil/x-s1, i.e. not x.y or 1.2.3 or .env.local...")).toEqual(["README.md", "anvil/x-s1", ".env.local"]);
    expect(textPaths("the file package.json, twice: package.json")).toEqual(["package.json"]);
    expect(textPaths(null)).toEqual([]);
  });

  it("adds the normalised form of a path, and reads the text NFKC-folded too", () => {
    expect(textPaths("see ./outreach/x.md, /outreach/y.md and docs/../outreach/z.md")).toEqual(["./outreach/x.md", "outreach/x.md", "/outreach/y.md", "outreach/y.md", "docs/../outreach/z.md", "outreach/z.md"]);
    expect(textPaths("see outreach\uff0fpricing.md")).toEqual(["pricing.md", "outreach/pricing.md"]);
    expect(textPaths("see ../outreach/x.md")).toEqual(["../outreach/x.md", "outreach/x.md"]);
    expect(textPaths("see docs/../../outreach/x.md")).toEqual(["docs/../../outreach/x.md", "../outreach/x.md", "outreach/x.md"]);
    expect(textPaths("see outreach\\x.md")).toEqual(["outreach/x.md"]);
  });
});

describe("actionable", () => {
  it("takes a plain dispatch of a wave or the run, and nothing with a wait, a person or other work", () => {
    expect(["re-dispatch wave 2 to run Step 1 again", "dispatch wave 3 again as it is", "dispatch the run again as it is", "Re-dispatch the wave"].map(actionable)).toEqual([true, true, true, true]);
    for (const text of ["re-dispatch wave 2 once the limit has reset", "re-dispatch wave 2 after 2026-12-21T10:00:00Z", "re-dispatch wave 2 and\u200bmerge it", "re-dispatch wave 2 and re-base it", "re-dispatch wave 2 and re-write the plan", "run Step 1 by hand on anvil/x", "delete anvil/x-s1 and re-dispatch wave 2", "dispatch the runner", "dispatcher wave 2", "dispatch Step 3", "read the log, fix it, then re-dispatch wave 2"]) {
      expect(actionable(text), text).toBe(false);
    }
  });
});

describe("branchLocal and handsOrWait", () => {
  it("takes each allow-list verb as the first word, in any case", () => {
    for (const verb of ["fix", "revert", "keep", "drop", "accept", "use", "rename", "reject", "allow", "treat", "require", "support"]) {
      for (const v of [verb, verb.toUpperCase(), verb[0].toUpperCase() + verb.slice(1)]) {
        expect(branchLocal(`${v} the parser`), v).toBe(true);
        expect(pickable(card({ options: opts(`${v} the parser`) })), v).toEqual(["A"]);
      }
    }
  });

  it("refuses an option that opens with any other word, even with an allowed verb later", () => {
    for (const text of ["add a flag to the parser", "make the parser strict", "leave the parser as it is", "add a test and keep the parser", "fixes the parser", "fix-up the parser", "`keep` the parser", "keep/drop the parser", "\u200bkeep the parser", "ｋｅｅｐ the parser", ""]) {
      expect(branchLocal(text), text).toBe(false);
      expect(pickable(card({ options: opts(text) })), text).toEqual([]);
    }
  });

  it("refuses, behind a branch-local verb, each stem, phrase and word it lists", () => {
    expect(behind("add a test")).toEqual(["A"]);
    const stems = ["manual", "yourself", "owner", "maintainer", "human", "person", "team", "reviewer", "ask", "approv", "decid", "escalat", "wait", "until", "till", "after", "once", "later", "defer", "paus", "retr", "tomorrow", "week", "sprint", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "january", "february", "march", "april", "june", "july", "august", "september", "october", "november", "december", "merg", "rebas", "push", "reset", "clos", "tag", "releas", "deploy", "staging", "production", "migrat", "stamp", "publish", "ship", "secret", "token", "label", "restart", "ping", "tell", "grant", "cherry", "github", "admin", "console", "dashboard", "setting", "branch", "dod"];
    for (const stem of stems) {
      expect(behind(stem), stem).toEqual([]);
      expect(behind(`${stem.toUpperCase()}ED it`), stem).toEqual([]);
    }
    for (const s of ["do it by hand", "open a pull request", "open two pull requests", "open a pull-request", "open a PR", "open two PRs", "run it in prod", "land it on main", "land it on dev", "edit the plan", "change Step 3 in the plan", "amend the plan", "rewrite the plan", "update the plan", "apply the changes to the plans", "delete anvil/x-s1", "delete the old file bin/old.mjs"]) {
      expect(behind(s), s).toEqual([]);
    }
  });

  it("reads a stem only at a word's start, the short words only whole, and an edit or a delete only with its target", () => {
    for (const s of ["keep the primary parser", "maintain the device list", "keep the plan as it is", "delete the fallback", "tidy the mainframe check", "drop the email field", "keep the parser — it is fine"]) {
      expect(handsOrWait(s), s).toBe(false);
    }
    expect(behind("keep the plan as it is")).toEqual(["A"]);
  });

  it("reads an edit and its plan as words, not as the text's letters run together", () => {
    for (const s of ["update the explanation", "change the explanation", "rewrite the explanation", "keep the parser and update the explanation"]) {
      expect(handsOrWait(s), s).toBe(false);
    }
    expect(behind("update the explanation")).toEqual(["A"]);
  });

  it("refuses an option holding an invisible character or a letter, digit or symbol outside ASCII", () => {
    for (const s of ["mer\u200bge it", "mer\u00adge it", "ｍｅｒｇｅ it", "keep the naïve parser", "m\u0435rge it", "then\u200bpush to\u200bmain", "the\u00addeploy it", "andｍｅｒｇｅ it", "fix it\u200bby\u200bhand", "edit\u200bthe\u200bplan", "\u{1F1F2}\u{1F1EA}\u{1F1F7}\u{1F1EC}\u{1F1EA} it", "keep it \u{1F534}"]) {
      expect(handsOrWait(s), s).toBe(true);
      expect(behind(s), s).toEqual([]);
    }
  });

  it("reads a stem split by punctuation inside a word", () => {
    for (const s of ["re-try it", "re-start the job", "re-base it", "re-set it", "de-ploy it", "de.ploy it", "mer_ge it", "re\u2010try it", "re-write the plan", "up-date the plan", "e-dit the plan", "edit the pl-an", "de-lete anvil/x-s1", "do it b-y hand", "open a pu-ll request", "open a P-R", "mer\u200age it", "mer\u00a0ge it", "mer\u3000ge it", "delete anvil\uff0fx-s1", "delete anvil\\x-s1"]) {
      expect(handsOrWait(s), s).toBe(true);
      expect(behind(s), s).toEqual([]);
    }
  });

  it("does not count a hands option against the card's other letters", () => {
    expect(pickable(card({ options: opts("keep the parser strict", "keep the parser and wait for the owner", "accept both forms") }))).toEqual(["A", "C"]);
  });
});

describe("pickable", () => {
  it("gives the usage-limit entry none and a Step 0 stop its plain dispatch", () => {
    const limit = openEscalations(plan([limitedEntry(3, { termination: { reset_at: "2026-12-21T10:00:00Z", limit: "session" } }, { why: "its job failed", waveName: "wave 2", redispatch: "re-dispatch wave 2", branch: "anvil/retry" })]))[0];
    const limitNoReset = openEscalations(plan([limitedEntry(3, null, { why: "its job failed", waveName: "wave 2", redispatch: "re-dispatch wave 2", branch: "anvil/retry" })]))[0];
    const stopped = openEscalations(plan([stoppedEntry("the runner died", { wave: 2, runUrl: null })]))[0];
    const stoppedRun = openEscalations(plan([stoppedEntry("the runner died", { wave: null, runUrl: null })]))[0];
    expect(limit.kind).toBe("infra");
    expect([pickable(limit), pickable(limitNoReset), pickable(stopped), pickable(stoppedRun)]).toEqual([[], [], ["B"], ["B"]]);
  });

  it("never gives a letter that names two options", () => {
    const twice = (a: string, b: string, kind = "question") => pickable(card({ kind, options: [{ letter: "A", text: a }, { letter: "A", text: b }, { letter: "B", text: "accept both forms" }] }));
    expect(twice("wait for the owner to decide", "keep the parser strict")).toEqual(["B"]);
    expect(twice("keep the parser strict", "wait for the owner to decide")).toEqual(["B"]);
    expect(twice("keep the parser strict", "drop the fallback")).toEqual(["B"]);
    expect(pickable(card({ kind: "infra", options: [{ letter: "A", text: "run Step 1 by hand" }, { letter: "A", text: "re-dispatch wave 2" }] }))).toEqual([]);
  });

  it("gives a conflict or dod-red card, or one with no kind, no letter", () => {
    for (const kind of ["conflict", "dod-red", null, "other"]) expect(pickable(card({ kind, options: opts("re-dispatch wave 2", "keep the parser") })), String(kind)).toEqual([]);
  });

  it("gives jig's own did-not-finish and DoD-grade entries none, the prefixes read from integrate's own source", () => {
    const source = readFileSync(join(JIG, "bin/integrate.mjs"), "utf8");
    const unfinished = [...source.matchAll(/`(Step )\$\{step\}( did not finish in )\$\{waveName\}/g)];
    const grade = [...source.matchAll(/escalationEntry\(owner, `(The DoD grade of )\$\{branch\}/g)];
    expect(unfinished.length).toBe(2);
    expect(grade.length).toBe(1);
    const questions = [`${unfinished[0][1]}3${unfinished[0][2]}wave 2: its job failed.`, `${unfinished[1][1]}3${unfinished[1][2]}wave 2: x.`, `${grade[0][1]}anvil/retry after wave 2 did not finish (job: failure).`];
    for (const question of questions) {
      expect(OWN_QUESTIONS.some(re => re.test(question)), question).toBe(true);
      for (const kind of ["infra", "question"]) expect(pickable(card({ kind, question, options: opts("re-dispatch wave 2", "keep the parser strict") })), question).toEqual([]);
    }
  });
});

describe("classify", () => {
  const cls = (c: Card, extra?: Json, rules: Json = RULES) => classify(c, rules, extra).class;

  it("lets a never-delegated rule win, by path or by a keyword in the question, an option or the consequence, in any case", () => {
    expect(classify(card({ kind: "infra", paths: ["outreach/x.md"], options: opts("re-dispatch wave 2") }), RULES)).toMatchObject({ class: "outreach", delegable: false });
    expect(cls(card({ paths: ["Outreach/x.md"] }))).toBe("outreach");
    expect(cls(card({ options: opts("keep the parser strict", "accept the new invoice format") }))).toBe("money");
    expect(cls(card({ consequence: "the pricing page stays stale" }))).toBe("money");
    expect(cls(card({ question: "Which PRICE wins?" }))).toBe("money");
    expect(cls(card({ question: "Which in\u200bvoice wins?" }))).toBe("money");
    expect(cls(card({ see: "docs/r/README.md", paths: ["outreach/x.md"] }), { referred: true, agentAnswers: 5 })).toBe("outreach");
  });

  it("reads a never-delegated path in a card's text however it is written", () => {
    const infra = (question: string) => classify(card({ kind: "infra", question, paths: textPaths(question), options: opts("re-dispatch wave 2") }), RULES);
    for (const q of ["Retry ./outreach/x.md?", "Retry /outreach/x.md?", "Retry docs/../outreach/x.md?", "Retry outreach\uff0fx.md?"]) expect(infra(q), q).toMatchObject({ class: "outreach", delegable: false });
    expect(classify(card({ paths: ["docs/a.md", ...textPaths("Should docs/../bin/a.mjs change?")] }), RULES)).toMatchObject({ class: "unclassified", delegable: false });
  });

  it("reads a never-delegated keyword split inside a word", () => {
    for (const q of ["in-voice", "pri.cing", "in\u00b7voice", "in\u2011voice", "in\u200avoice", "IN-VOICE"]) {
      expect(classify(card({ question: `Which ${q} format?` }), RULES), q).toMatchObject({ delegable: false });
      expect(classify(card({ options: opts("keep the parser strict", `accept the ${q} format`) }), RULES).delegable, q).toBe(false);
    }
    expect(cls(card({ question: "Which in-voice format?" }))).toBe("money");
  });

  it("delegates no card whose text the rules may not read", () => {
    for (const over of [{ options: opts("keep the parser strict", "accept the \u0456nvoice format") }, { consequence: "the pr\u0456cing page stays" }, { question: "Which the\uff50\uff52\uff49\uff43\uff45 wins?" }, { question: "Which \u{1F534} file?" }, { paths: ["docs/caf\u00e9.md"] }]) {
      expect(classify(card(over), RULES), JSON.stringify(over)).toMatchObject({ class: "unclassified", delegable: false });
    }
    expect(cls(card({ question: "Which form \u2014 strict or loose, \u2018as is\u2019\u2026?" }))).toBe("question");
  });

  it("sends a linked, a referred and a capped card to a person, in that order", () => {
    expect(classify(card({ see: "docs/r/README.md" }), RULES, { referred: true, agentAnswers: 2 })).toMatchObject({ class: "linked", delegable: false });
    expect(cls(card({ see: "" }))).toBe("linked");
    expect(cls(card({ kind: "infra", paths: "outreach/x.md" as unknown as string[], options: opts("re-dispatch wave 2") }))).toBe("outreach");
    expect(classify(card(), RULES, { referred: true, agentAnswers: 2 })).toMatchObject({ class: "referred", delegable: false });
    expect(classify(card(), RULES, { agentAnswers: 2 })).toMatchObject({ class: "capped", delegable: false });
    expect(classify(card(), RULES, { agentAnswers: 1 })).toMatchObject({ class: "question", delegable: true });
  });

  it("delegates an infra card only through a plain dispatch", () => {
    expect(classify(card({ kind: "infra", paths: ["bin/a.mjs"], options: opts("read the log, then re-dispatch wave 2", "re-dispatch wave 2") }), RULES)).toMatchObject({ class: "infra", delegable: true });
    expect(cls(card({ kind: "infra", paths: [], options: opts("dispatch the run again as it is") }))).toBe("infra");
    expect(cls(card({ kind: "infra", options: opts("re-dispatch wave 2 after 2026-12-21T10:00:00Z", "run Step 1 by hand on anvil/x") }))).toBe("manual");
    expect(cls(card({ kind: "infra", options: opts("re-dispatch wave 2") }), {}, { ...RULES, delegable: { kinds: [], questionPaths: ["^docs/"] } })).toBe("unclassified");
  });

  it("delegates a question only with every path in an area and a pickable letter", () => {
    expect(cls(card())).toBe("question");
    expect(cls(card({ paths: ["docs/a.md", "bin/a.mjs"] }))).toBe("unclassified");
    expect(cls(card({ paths: ["Docs/a.md"] }))).toBe("unclassified");
    expect(cls(card({ paths: [] }))).toBe("unclassified");
    expect(cls(card({ options: opts("wait for the owner", "decide it by hand later") }))).toBe("manual");
    expect(cls(card({ options: opts("add a flag") }))).toBe("manual");
  });

  it("never delegates a conflict or dod-red card, nor a question through kinds", () => {
    for (const kind of ["conflict", "dod-red"]) expect(classify(card({ kind, options: opts("re-dispatch wave 2") }), RULES), kind).toMatchObject({ class: "unclassified", delegable: false });
    const loose = { ...RULES, delegable: { kinds: ["infra", "question", "conflict"], questionPaths: [] } };
    expect(cls(card({ paths: ["bin/a.mjs"] }), {}, loose)).toBe("unclassified");
    expect(cls(card({ kind: "conflict", options: opts("re-dispatch wave 2") }), {}, loose)).toBe("unclassified");
  });

  it("delegates nothing without rules", () => {
    expect(cls(card(), {}, { neverDelegate: [], delegable: null, uiPaths: [] })).toBe("unclassified");
    expect(cls(card({ kind: "infra", options: opts("re-dispatch wave 2") }), {}, null as unknown as Json)).toBe("unclassified");
  });

  it("gives only a rule's class, an escalation kind or a class config-check reserves", () => {
    for (const c of PERSON_CLASSES) expect(RESERVED_CLASSES, c).toContain(c);
    const kinds = ["infra", "question", "conflict", "dod-red", null];
    const seen = new Set<string>();
    for (const kind of kinds) for (const paths of [[], ["docs/a.md"], ["bin/a.mjs"], ["outreach/a"]]) for (const extra of [{}, { referred: true }, { agentAnswers: 2 }]) {
      seen.add(classify(card({ kind, paths, options: opts("re-dispatch wave 2", "keep it") }), RULES, extra).class);
    }
    expect([...seen].filter(c => !RESERVED_CLASSES.includes(c) && !RULES.neverDelegate.some(r => r.class === c))).toEqual([]);
  });
});

describe("ui and agentAnswers", () => {
  it("matches the UI paths in any case", () => {
    expect([ui(card({ paths: ["web/a.ts"] }), RULES.uiPaths), ui(card({ paths: ["src/App.TSX"] }), RULES.uiPaths), ui(card({ paths: ["bin/a.mjs"] }), RULES.uiPaths), ui(card(), [])]).toEqual([true, true, false, false]);
  });

  it("counts the step's agent answers, an overruled one included", () => {
    const text = plan([], ["### Decision (Step 2) — Agent (pm): A", "", "### Decision (Step 2) — Human: B", "- **Overrules**: x", "", "### Decision (Step 2) — Agent (pm): C", "", "### Decision (Step 3) — Agent (pm): A", "### Decision (Step 12) — Agent (pm): A"]);
    expect([agentAnswers(text, 2), agentAnswers(text, 3), agentAnswers(text, 1), agentAnswers(text, 12)]).toEqual([2, 1, 0, 1]);
  });
});

describe("cardsFromPlan", () => {
  it("reads each open entry as a card, with its step's Files and its text's paths", () => {
    const text = plan([worker(2, "Should `bin/x.mjs` stay strict?", ["A — keep the parser strict", "B — accept both forms"]), "- **(Step 1)** Done? · options: A — a · default: A · consequence: c · kind: question · status: decided A by octocat (2026-12-21)"]);
    const cards = cardsFromPlan(text, { plan: PLAN });
    expect(cards.length).toBe(1);
    const [c] = cards;
    const entry = openEscalations(text)[0];
    expect(c).toEqual({ id: cardId(PLAN, entry), sel: entry.sel, step: 2, kind: "question", question: "Should `bin/x.mjs` stay strict?", options: [{ letter: "A", text: "keep the parser strict" }, { letter: "B", text: "accept both forms" }], recommended: "A", consequence: "the run waits", see: null, paths: ["docs/two.md", "docs/a.md", "docs/b.md", "bin/x.mjs"], pickable: ["A", "B"] });
    expect(c.id).toMatch(/^retry-s2-[0-9a-f]{8}-1$/);
    expect(classify(c, RULES).class).toBe("unclassified");
  });

  it("gives a repeated question its own id, and reads a see: entry as linked", () => {
    const q = worker(2, "Which form?", ["A — keep the parser strict", "B — accept both forms"]);
    const cards = cardsFromPlan(plan([q, q, worker(2, "Which doc?", ["A — keep it"], " · see: docs/r/README.md")]), { plan: PLAN });
    expect(cards.map(c => c.sel.replace(/^[0-9a-f]{8}/, "h"))).toEqual(["h-1", "h-2", "h-1"]);
    expect(new Set(cards.map(c => c.id)).size).toBe(3);
    expect(cards[2].see).toBe("docs/r/README.md");
    expect(cards.map(c => classify(c, RULES).class)).toEqual(["question", "question", "linked"]);
  });

  it("reads a see: written anywhere in the entry as a link", () => {
    const fields = ["options: A — keep it; B — drop it", "default: A", "consequence: the run waits", "kind: question"];
    const entries = [0, 1, 2, 3].map(at => `- **(Step 2)** Which doc? · ${[...fields.slice(0, at), "see: docs/r/README.md", ...fields.slice(at)].join(" · ")} · status: open`);
    entries.push("- **(Step 2)** Which doc? · options: A — keep it; B — drop it · default: A · consequence: the run waits\n  · See:  docs/r/README.md · kind: question · status: open");
    const cards = cardsFromPlan(plan(entries), { plan: PLAN });
    expect(cards.length).toBe(5);
    for (const c of cards) expect([c.see, classify(c, RULES).class], JSON.stringify(c)).toEqual(["docs/r/README.md", "linked"]);
  });

  it("reads a conflict entry's bare paths, so a never-delegated path wins", () => {
    const entry = escalationEntry(3, "Merging anvil/retry-s3 into anvil/retry stopped: conflicts in outreach/list.md, bin/three.mjs.", ["A — merge anvil/retry-s3 into anvil/retry by hand, resolve the conflict, stamp Step 3, then dispatch the next wave", "B — delete anvil/retry-s3 and re-dispatch wave 2, so Step 3 runs again on the integrated tree"], "A", "Step 3's work stays on anvil/retry-s3, unmerged", null, "conflict");
    const [c] = cardsFromPlan(plan([entry]), { plan: PLAN });
    expect(c.kind).toBe("conflict");
    expect(c.paths).toEqual(expect.arrayContaining(["bin/three.mjs", "outreach/list.md", "anvil/retry-s3"]));
    expect(classify(c, RULES)).toMatchObject({ class: "outreach", delegable: false });
  });

  it("sends jig's own did-not-finish question to a person, its paths in an area", () => {
    const entry = escalationEntry(2, "Step 2 did not finish in wave 2: its job failed.", ["A — read the worker's run log and its `anvil-step-2` artifact, then re-dispatch wave 2", "B — run Step 2 by hand on anvil/retry"], "A", "no step that depends on Step 2 runs until it is done", null, "question");
    const [c] = cardsFromPlan(plan([entry]), { plan: PLAN });
    const rules = { ...RULES, delegable: { kinds: ["infra"], questionPaths: ["^docs/", "^anvil/"] } };
    expect(c.paths.every(p => /^(?:docs|anvil)\//.test(p))).toBe(true);
    expect(classify(c, rules)).toMatchObject({ class: "manual", delegable: false });
    const dod = escalationEntry(2, "The DoD grade of anvil/retry after wave 2 did not finish (job: failure).", ["A — read the grade job's log, fix what stopped it, then grade anvil/retry with dod-run and dispatch the next wave", "B — re-dispatch wave 2"], "A", "the run stops after wave 2 with its DoD ungraded", null, "infra");
    expect(classify(cardsFromPlan(plan([dod]), { plan: PLAN })[0], rules)).toMatchObject({ class: "manual", delegable: false });
  });

  it("keeps a Files span that filePaths skips, so it counts against a question area", () => {
    const text = plan([worker(1, "Which form?", ["A — keep the parser strict"])]).replace("`docs/one.md` (🟢)", "`docs/one.md` (🟢), `Makefile` (🔴)");
    const [c] = cardsFromPlan(text, { plan: PLAN });
    expect(c.paths).toEqual(["docs/one.md", "Makefile"]);
    expect(classify(c, RULES)).toMatchObject({ class: "unclassified", delegable: false });
    expect(classify(c, { ...RULES, neverDelegate: [{ class: "build", paths: ["^makefile$"], keywords: [] }] }).class).toBe("build");
  });

  it("reads a Files path in its normalised forms too", () => {
    const text = plan([worker(1, "Which form?", ["A — keep the parser strict"])]).replace("`docs/one.md` (🟢)", "`docs/one.md` (🟢), `docs/../outreach/x.md` (🔴), `/outreach/y.md` (🔴)");
    const [c] = cardsFromPlan(text, { plan: PLAN });
    expect(c.paths).toEqual(expect.arrayContaining(["outreach/x.md", "outreach/y.md"]));
    expect(classify(c, RULES)).toMatchObject({ class: "outreach", delegable: false });
  });

  it("gives a Step 0 card no Files and refuses a call with no plan path", () => {
    const [c] = cardsFromPlan(plan([stoppedEntry("the runner died", { wave: 2, runUrl: null })]), { plan: PLAN });
    expect([c.step, c.paths, c.pickable, classify(c, RULES).class]).toEqual([0, [], ["B"], "infra"]);
    expect(() => cardsFromPlan(plan([]), {} as { plan: string })).toThrow(/plan/);
  });
});

describe("factoryRules", () => {
  it("reads a full section, and no section as no rules", () => {
    expect(factoryRules({ factory: FACTORY })).toEqual({ rules: RULES, problems: [] });
    expect(factoryRules({})).toEqual({ rules: { neverDelegate: [], delegable: null, uiPaths: [] }, problems: [] });
  });

  it("refuses a partial section, a bad rule and a bad regex", () => {
    const { neverDelegate, ...partial } = FACTORY;
    expect(factoryRules({ factory: partial }).problems.join(" ")).toMatch(/factory\.neverDelegate/);
    expect(factoryRules({ factory: { ...FACTORY, neverDelegate: [{ class: "x", paths: ["("], keywords: [] }] } }).problems.length).toBeGreaterThan(0);
    expect(factoryRules({ factory: { ...FACTORY, delegable: { kinds: ["question"], questionPaths: [] } } }).problems.length).toBeGreaterThan(0);
    expect(factoryRules({ factory: { ...FACTORY, uiPaths: ["["] } }).problems.length).toBeGreaterThan(0);
    expect(factoryRules({ factory: "on" }).problems).toContain("factory must be an object");
    expect(factoryRules({ factory: { uiPaths: ["^web/"] } }).problems.join(" ")).toMatch(/factory\.uiPaths but not factory\.policy/);
    for (const log of [3, "", ".", "./decisions", "/abs", "a/../b", "decisions/"]) expect(factoryRules({ factory: { ...FACTORY, log } }).problems, String(log)).toContain("factory.log must be a normalised relative path");
  });
});

describe("card.mjs CLI", () => {
  let n = 0;
  const project = (planText: string, config: Json | null = { factory: FACTORY }) => {
    const root = join(tmpRoot, `p${++n}`);
    mkdirSync(join(root, "docs/plans"), { recursive: true });
    writeFileSync(join(root, PLAN), planText);
    if (config) writeFileSync(join(root, CONFIG_PATH), JSON.stringify(config));
    return root;
  };
  const run = (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = main(argv, { out: (s: string) => out.push(s), err: (s: string) => err.push(s) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const TEXT = plan([worker(2, "Which form?", ["A — keep the parser strict", "B — accept both forms"]), worker(1, "Which page?", ["A — keep `web/App.tsx`"])], ["### Decision (Step 2) — Agent (pm): A"]);

  it("prints each card with its class, ui and agent answers, and a missing log directory refers none", () => {
    const root = project(TEXT);
    const res = run(["--plan", PLAN, "--root", root, "--log", "docs/factory/decisions", "--format=json"]);
    expect(res).toMatchObject({ code: 0, err: "" });
    const { cards } = JSON.parse(res.out);
    expect(cards.map((c: Json) => [c.step, c.class, c.delegable, c.ui, c.agent_answers])).toEqual([[2, "question", true, false, 1], [1, "unclassified", false, true, 0]]);
    expect(Object.keys(cards[0])).toEqual(["id", "sel", "step", "kind", "question", "options", "recommended", "consequence", "see", "paths", "pickable", "class", "delegable", "reason", "ui", "agent_answers"]);
  });

  it("counts a card referred when its record exists in the log, whatever it holds, the log defaulting to factory.log", () => {
    const root = project(TEXT);
    const { cards } = JSON.parse(run(["--plan", PLAN, "--root", root]).out);
    expect(cards[0].class).toBe("question");
    mkdirSync(join(root, "docs/factory/decisions"), { recursive: true });
    writeFileSync(join(root, "docs/factory/decisions", `${cards[0].id}.json`), "not json");
    for (const argv of [["--log", "docs/factory/decisions"], []]) {
      const res = run(["--plan", PLAN, "--root", root, ...argv]);
      expect(res.code).toBe(0);
      expect(JSON.parse(res.out).cards.map((c: Json) => c.class), argv.join(" ")).toEqual(["referred", "unclassified"]);
    }
    expect(JSON.parse(run(["--plan", PLAN, "--root", root, "--log", "elsewhere"]).out).cards[0].class).toBe("question");
    for (const log of ["", ".", root, "docs/.."]) expect(run(["--plan", PLAN, "--root", root, "--log", log]).code, log).toBe(2);
  });

  it("applies the config's never-delegated rules", () => {
    const root = project(plan([worker(2, "Should `outreach/list.md` stay?", ["A — keep it"]), worker(2, "Which invoice form?", ["A — keep the parser strict"])]));
    expect(JSON.parse(run(["--plan", PLAN, "--root", root]).out).cards.map((c: Json) => [c.class, c.delegable])).toEqual([["outreach", false], ["money", false]]);
  });

  it("caps a step at two agent answers", () => {
    const root = project(plan([worker(2, "Which form?", ["A — keep the parser strict"])], ["### Decision (Step 2) — Agent (pm): A", "### Decision (Step 2) — Agent (po-review): B"]));
    expect(JSON.parse(run(["--plan", PLAN, "--root", root]).out).cards[0]).toMatchObject({ class: "capped", delegable: false, agent_answers: 2 });
  });

  it("reads the rules from --config, and with no factory section delegates nothing", () => {
    const root = project(TEXT, { ci: {} });
    expect(JSON.parse(run(["--plan", PLAN, "--root", root]).out).cards.map((c: Json) => c.class)).toEqual(["unclassified", "unclassified"]);
    const other = join(tmpRoot, `config-${n}.json`);
    writeFileSync(other, JSON.stringify({ factory: FACTORY }));
    expect(JSON.parse(run(["--plan", PLAN, "--root", root, "--config", other]).out).cards[0].class).toBe("question");
    mkdirSync(join(root, "cfg"));
    writeFileSync(join(root, "cfg/factory.json"), JSON.stringify({ factory: FACTORY }));
    const res = spawnSync(process.execPath, [join(JIG, "bin/card.mjs"), "--plan", PLAN, "--root", root, "--config", "cfg/factory.json"], { cwd: tmpRoot, encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).cards[0].class).toBe("question");
  });

  it("exits 2 on a usage, read or config error", () => {
    const root = project(TEXT);
    for (const argv of [[], ["--plan"], ["--plan", PLAN, "--format=verdict"], ["--plan", PLAN, "--bogus", "x"], ["--plan", PLAN, "--log", "--format=json"], ["--plan", "--root", root]]) {
      const res = run(argv);
      expect(res.code, argv.join(" ")).toBe(2);
      expect(res.err).toMatch(/^card: /);
    }
    expect(run(["--plan", "docs/plans/none.md", "--root", root]).code).toBe(2);
    expect(run(["--plan", PLAN, "--root", project(TEXT, null)]).code).toBe(2);
    const bad = project(TEXT, { factory: { ...FACTORY, neverDelegate: null } });
    const res = run(["--plan", PLAN, "--root", bad]);
    expect(res.code).toBe(2);
    expect(res.err).toMatch(/factory\.neverDelegate/);
    writeFileSync(join(bad, CONFIG_PATH), "{");
    expect(run(["--plan", PLAN, "--root", bad]).code).toBe(2);
    writeFileSync(join(bad, CONFIG_PATH), JSON.stringify({ factory: FACTORY }));
    writeFileSync(join(bad, "docs/factory"), "a file");
    expect(run(["--plan", PLAN, "--root", bad, "--log", "docs/factory/decisions"]).code).toBe(2);
  });

  it("runs as a script", () => {
    const root = project(TEXT);
    const res = spawnSync(process.execPath, [join(JIG, "bin/card.mjs"), "--plan", PLAN, "--root", root, "--format=json"], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).cards.length).toBe(2);
  });
});
