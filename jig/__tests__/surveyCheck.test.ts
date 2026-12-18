import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FAMILIES, FIELDS, parseDoc, parseEvidence } from "@/jig/bin/survey-check.mjs";
import { JIG } from "./paths";

const BIN = join(JIG, "bin/survey-check.mjs");
const FIXTURE = join(JIG, "__tests__/fixtures/survey");
const V0 = readFileSync(join(FIXTURE, "design-system.md"), "utf8");
const REPORT = readFileSync(join(FIXTURE, "design-drift.md"), "utf8");
const DOC = "docs/design-system.md";
const DRIFT = "docs/reviews/design-drift.md";
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-survey-check-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };

const SOURCES: Record<string, string> = {
  "components/states/EmptyState.tsx": "type Props = { title: string };\n\nexport default function EmptyState({ title }: Props) {\n  return <div>{title}</div>;\n}\n",
  "components/nav/NavLinks.tsx": "export const NAV = [];\n\nexport function NavLinksDesktop() {\n  return null;\n}\n",
  "components/ui/Toast.tsx": "export default function Toast() {\n  return null;\n}\n",
  "components/ui/ToastContainer.tsx": "export class ToastContainer {}\n",
  "app/products/page.tsx": [
    "export default function Products() {",
    "  return (",
    "    <div>",
    '      <table className="w-full"></table>',
    '      <button className="rounded bg-blue-600 px-3">Add</button>',
    '      <button className="rounded bg-blue-600 px-4">Save</button>',
    "    </div>",
    "  );",
    "}",
    "",
  ].join("\n"),
  "app/orders/page.tsx": [
    "export default function Orders() {",
    "  return (",
    '    <main className="max-w-7xl">',
    '      <div className="rounded-lg shadow-sm">3 orders</div>',
    '      <table className="min-w-full"></table>',
    "    </main>",
    "  );",
    "}",
    "",
  ].join("\n"),
};

let n = 0;

function sh(cwd: string, args: string[]) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

function write(dir: string, files: Record<string, string | null>) {
  for (const [rel, body] of Object.entries(files)) {
    if (body === null) rmSync(join(dir, rel), { force: true });
    else {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), body);
    }
  }
}

function commit(dir: string, files: Record<string, string | null>, message = "change") {
  write(dir, files);
  sh(dir, ["add", "-A"]);
  sh(dir, ["commit", "-q", "--allow-empty", "-m", message]);
  return sh(dir, ["rev-parse", "HEAD"]);
}

/** A repository whose `dev` holds the fixture doc and the app it describes. */
function repo(doc: string | null = V0, extra: Record<string, string | null> = {}) {
  const dir = join(tmpRoot, `repo-${++n}`);
  mkdirSync(dir, { recursive: true });
  sh(dir, ["init", "-q"]);
  sh(dir, ["checkout", "-q", "-b", "dev"]);
  commit(dir, { ...SOURCES, [DOC]: doc, ...extra }, "v0");
  return dir;
}

function run(cwd: string, ...args: string[]) {
  const res = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", timeout: 20_000, env: GIT_ENV });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, last: res.stdout.trim().split("\n").at(-1) };
}

const edit = (text: string, from: string, to: string) => {
  expect(text, `the text holds ${JSON.stringify(from)}`).toContain(from);
  return text.replace(from, to);
};

/** `text` with one single-line field of one pattern set to `value`. */
function setField(text: string, pattern: string, label: string, value: string) {
  const start = text.indexOf(`\n### ${pattern}\n`);
  expect(start, `pattern ${pattern}`).toBeGreaterThan(-1);
  const at = text.indexOf(`\n- **${label}**:`, start);
  const end = text.indexOf("\n", at + 1);
  return `${text.slice(0, at)}\n- **${label}**: ${value}${text.slice(end)}`;
}

const SURVEYED_COUNTS: [string, string][] = [["Data table", "2 (2 routes)"], ["Primary button", "3 (1 route)"], ["Quiet link", "0 (0 routes)"]];
const surveyed = (doc = V0) => SURVEYED_COUNTS.reduce((t, [p, c]) => setField(t, p, "Instances", c), doc);

describe("the doc format", () => {
  it("exports the ten families and the ten fields in order", () => {
    expect(FAMILIES).toHaveLength(10);
    expect(new Set(FAMILIES).size).toBe(10);
    expect(FIELDS).toEqual(["Family", "Canonical", "Status", "Signature", "Use when", "Not when", "Usage", "States", "Instances", "Set by"]);
  });

  it("names the same ten families, in order, in /survey", () => {
    const survey = readFileSync(join(JIG, "commands/survey.md"), "utf8").replace(/\r\n/g, "\n");
    const section = survey.split("\n## The ten families\n")[1]?.split("\n## ")[0] ?? "";
    expect([...section.matchAll(/^\d+\. `([^`]+)`$/gm)].map(m => m[1])).toEqual([...FAMILIES]);
  });

  it("reads patterns only under ## Patterns, and a field over its continuation lines", () => {
    const doc = parseDoc(V0) as any;
    expect(doc.patterns.map((p: any) => p.name)).toEqual(["Primary button", "Quiet link", "Status pill", "Side nav", "Next-step panel", "Data table", "Empty state"]);
    expect(doc.patterns[0].values["Not when"]).toBe("there is already a filled button on the screen; use a quiet link. For a destructive action, use the destructive button.");
  });
});

describe("survey-check on the doc alone", () => {
  let dir: string;
  beforeAll(() => {
    dir = repo();
  });
  const check = (doc: string, ...args: string[]) => {
    write(dir, { [DOC]: doc });
    return run(dir, "--system", DOC, ...args);
  };

  it("accepts the v0-shaped fixture: human patterns not surveyed yet, multi-line fields, both export kinds, a slash in a Signature", () => {
    const res = check(V0);
    expect(res.stderr).toBe("");
    expect(res.last).toBe("SURVEY_OK");
    expect(res.status).toBe(0);
  });

  it("accepts the doc with an ## Exceptions section", () => {
    expect(check(`${V0}\n## Exceptions\n\n- \`app/legacy/page.tsx\`: keeps its own table until the migration.\n`).last).toBe("SURVEY_OK");
  });

  const refusals: [string, () => string, RegExp][] = [
    ["a missing ## Tokens", () => edit(V0, "## Tokens\n", "## Tokenz\n"), /no ## Tokens section/],
    ["a missing ## Components", () => edit(V0, "## Components\n", "## Parts\n"), /no ## Components section/],
    ["a missing ## Patterns", () => edit(V0, "## Patterns\n", "## Pattern list\n"), /no ## Patterns section/],
    ["a missing field", () => edit(V0, "- **Not when**: it is the screen's main action.\n", ""), /"Quiet link" has no Not when field/],
    ["an empty Not when", () => edit(V0, "- **Not when**: it is the screen's main action.", "- **Not when**:"), /"Quiet link" has an empty Not when/],
    ["an unknown field", () => edit(V0, "- **Usage**: never inside a sentence.\n", "- **Usage**: never inside a sentence.\n- **Owner**: design\n"), /unknown field "Owner"/],
    ["fields out of order", () => edit(V0, "- **Use when**: every secondary action.\n- **Not when**: it is the screen's main action.", "- **Not when**: it is the screen's main action.\n- **Use when**: every secondary action."), /"Quiet link" has its fields out of order/],
    ["text before the first field", () => edit(V0, "### Quiet link\n\n", "### Quiet link\n\nA link.\n\n"), /"Quiet link" has text before its first field/],
    ["a pattern twice", () => edit(V0, "### Quiet link\n", "### Primary button\n"), /"Primary button" appears twice/],
    ["an unknown family", () => edit(V0, "- **Family**: tables", "- **Family**: grids"), /Family "grids", which is not one of/],
    ["an unknown status", () => edit(V0, "- **Status**: pending\n- **Signature**: `text-sm font-medium", "- **Status**: draft\n- **Signature**: `text-sm font-medium"), /Status "draft"/],
    ["none yet with reference", () => setField(V0, "Quiet link", "Status", "reference"), /"Quiet link" has no canonical yet, so its Status must be pending/],
    ["a canonical with pending", () => setField(V0, "Side nav", "Status", "pending"), /"Side nav" names a canonical, so its Status must be reference or component/],
    ["a canonical in the wrong form", () => setField(V0, "Quiet link", "Canonical", "components/ui/Link.tsx Link"), /"Quiet link" has the Canonical .* it must be "none yet"/],
    ["a dead canonical path", () => edit(V0, "`components/nav/NavLinks.tsx` `NavLinksDesktop`\n- **Status**", "`components/nav/Nav.tsx` `NavLinksDesktop`\n- **Status**"), /"Side nav" has a dead canonical: components\/nav\/Nav.tsx doesn't exist/],
    ["a dead canonical symbol", () => edit(V0, "`components/nav/NavLinks.tsx` `NavLinksDesktop`\n- **Status**", "`components/nav/NavLinks.tsx` `NavLinksMobile`\n- **Status**"), /doesn't export NavLinksMobile/],
    ["a canonical that is only a type", () => edit(V0, "`components/states/EmptyState.tsx` `EmptyState`\n- **Status**", "`components/states/EmptyState.tsx` `Props`\n- **Status**"), /doesn't export Props/],
    ["a canonical path that climbs out", () => edit(V0, "`components/nav/NavLinks.tsx` `NavLinksDesktop`\n- **Status**", "`../nav/NavLinks.tsx` `NavLinksDesktop`\n- **Status**"), /not a plain relative path/],
    ["a count with more routes than instances", () => setField(V0, "Quiet link", "Instances", "3 (4 routes)"), /routes must be 0 when the count is 0, otherwise from 1 to the count/],
    ["a zero count with a route", () => setField(V0, "Quiet link", "Instances", "0 (1 route)"), /routes must be 0/],
    ["a count without routes", () => setField(V0, "Quiet link", "Instances", "3"), /Instances is "3", not "<n> \(<k> routes\)"/],
    ["a dead path in ## Components", () => edit(V0, "`components/ui/ToastContainer.tsx`", "`components/ui/ToastBox.tsx`"), /## Components line \d+ names a dead path: components\/ui\/ToastBox.tsx/],
    ["## Components without a table", () => edit(V0, "| Component | Path | Pattern | In v0 |\n| --- | --- | --- | --- |\n", ""), /## Components is not a table/],
  ];

  it.each(refusals)("refuses %s", (_, doc, message) => {
    const res = check(doc());
    expect(res.stderr).toMatch(message);
    expect(res.last).toBe("SURVEY_INVALID");
    expect(res.status).toBe(1);
  });

  it("refuses a doc with Windows line endings", () => {
    const res = check(V0.replace(/\n/g, "\r\n"));
    expect(res.stderr.trim()).toBe(`survey-check: ${DOC}: has Windows line endings (CRLF); save it with LF line endings`);
    expect(res.last).toBe("SURVEY_INVALID");
  });

  it("accepts an async default-exported canonical", () => {
    write(dir, { "components/ui/Button.tsx": "export default async function Button() {\n  return null;\n}\n" });
    const res = check(setField(setField(V0, "Primary button", "Canonical", "`components/ui/Button.tsx` `Button`"), "Primary button", "Status", "reference"));
    expect(res.stderr).toBe("");
    expect(res.last).toBe("SURVEY_OK");
  });

  it("refuses --min-families without --report", () => {
    const res = check(V0, "--min-families", "1");
    expect(res.stderr).toContain("--min-families needs --report");
    expect(res.last).toBe("SURVEY_INVALID");
  });

  it("refuses an unknown argument and a missing --system", () => {
    expect(run(dir, "--system", DOC, "--strict").stderr).toMatch(/^survey-check: unknown argument: --strict/);
    expect(run(dir).stderr).toMatch(/--system is required/);
    expect(run(dir, "--system", DOC, "--promote", "Toast").stderr).toMatch(/--promote needs --keep-human/);
  });

  it("refuses a doc it can't read", () => {
    const res = run(dir, "--system", "docs/missing.md");
    expect(res.stderr).toMatch(/can't read/);
    expect(res.last).toBe("SURVEY_INVALID");
    expect(res.status).toBe(2);
  });
});

describe("parseEvidence", () => {
  it("reads several items, quotes inside a snippet, and a dash for none", () => {
    expect(parseEvidence('a/b.tsx:4 "<td className="x">"<br>c.tsx:12 "y"')).toEqual({
      items: [{ path: "a/b.tsx", line: 4, snippet: '<td className="x">' }, { path: "c.tsx", line: 12, snippet: "y" }],
      problem: null,
    });
    expect(parseEvidence("—")).toEqual({ items: [], problem: null });
    expect(parseEvidence('a.tsx:3 "one<br />two" <br> b.tsx:4 "z"').items.map((e: any) => e.snippet)).toEqual(["one<br />two", "z"]);
    expect(parseEvidence("a.tsx:0 \"x\"").problem).toMatch(/not path:line "snippet"/);
    expect(parseEvidence("a.tsx line 4").problem).toMatch(/not path:line "snippet"/);
  });
});

describe("survey-check with a drift report", () => {
  let dir: string;
  let sha: string;
  beforeAll(() => {
    dir = repo();
    sha = sh(dir, ["rev-parse", "HEAD"]);
  });
  const check = (report: string, doc = surveyed(), ...args: string[]) => {
    write(dir, { [DOC]: doc, [DRIFT]: report.replace("{{SHA}}", sha) });
    return run(dir, "--system", DOC, "--report", DRIFT, ...args);
  };

  it("accepts the fixture report and counts the families it surveys", () => {
    const res = check(REPORT, surveyed(), "--min-families", "2");
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("survey-check: 2 of 10 families surveyed: tables, buttons");
    expect(res.last).toBe("SURVEY_OK");
  });

  it("refuses too few surveyed families", () => {
    const res = check(REPORT, surveyed(), "--min-families", "3");
    expect(res.stderr).toContain("2 families are surveyed, fewer than --min-families 3");
    expect(res.last).toBe("SURVEY_INVALID");
  });

  it("does not count a family with a pattern still not surveyed", () => {
    const doc = setField(surveyed(), "Empty state", "Instances", "1 (1 route)");
    const res = check(REPORT.replace("| 3 | Quiet link", "| 4 | Empty state | 1 | 1 (1 route) | app/orders/page.tsx:4 \"3 orders\" | — |\n| 3 | Quiet link").replace("| 4 | Empty", "| 3 | Empty").replace("| 3 | Quiet", "| 4 | Quiet").replace("## Recipes\n\n| Pattern | Recipe | Excludes |\n| --- | --- | --- |\n", "## Recipes\n\n| Pattern | Recipe | Excludes |\n| --- | --- | --- |\n| Empty state | a centred icon over a headline | — |\n"), doc, "--min-families", "3");
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("3 of 10 families surveyed");
    expect(res.last).toBe("SURVEY_OK");
  });

  it("counts zero surveyed families from an empty report on the unsurveyed doc", () => {
    const empty = "Surveyed at: {{SHA}}\n\n| Rank | Pattern | Variants | Instances | Evidence | Proposal |\n| --- | --- | --- | --- | --- | --- |\n\n## Recipes\n\n| Pattern | Recipe | Excludes |\n| --- | --- | --- |\n";
    const ok = check(empty, V0);
    expect(ok.stdout).toContain("0 of 10 families surveyed");
    expect(ok.last).toBe("SURVEY_OK");
    const res = check(empty, V0, "--min-families", "1");
    expect(res.stderr).toContain("0 families are surveyed, fewer than --min-families 1");
    expect(res.last).toBe("SURVEY_INVALID");
  });

  it("reads evidence and canonicals at Surveyed at: a line moved or a file deleted later still passes", () => {
    const work = repo();
    const at = sh(work, ["rev-parse", "HEAD"]);
    commit(work, { "app/products/page.tsx": `// moved\n${SOURCES["app/products/page.tsx"]}`, "components/nav/NavLinks.tsx": null });
    write(work, { [DOC]: surveyed(), [DRIFT]: REPORT.replace("{{SHA}}", at.slice(0, 12)) });
    const res = run(work, "--system", DOC, "--report", DRIFT);
    expect(res.stderr).toBe("");
    expect(res.last).toBe("SURVEY_OK");
    expect(run(work, "--system", DOC).stderr).toMatch(/"Side nav" has a dead canonical/);
  });

  it("refuses a Surveyed at commit that isn't in HEAD's history", () => {
    const work = repo();
    const gone = commit(work, { "app/products/page.tsx": "made up\n" }, "dropped");
    sh(work, ["reset", "-q", "--hard", "HEAD~1"]);
    write(work, { [DOC]: surveyed(), [DRIFT]: REPORT.replace("{{SHA}}", gone) });
    const res = run(work, "--system", DOC, "--report", DRIFT);
    expect(res.stderr).toContain(`Surveyed at ${gone} isn't in HEAD's history. Survey a commit this branch holds.`);
    expect(res.last).toBe("SURVEY_INVALID");
  });

  const refusals: [string, (r: string) => string, RegExp, ((d: string) => string)?][] = [
    ["a snippet not on its line", r => edit(r, 'app/products/page.tsx:5 "bg-blue-600 px-3"', 'app/products/page.tsx:6 "bg-blue-600 px-3"'), /cites app\/products\/page.tsx:6, which doesn't hold "bg-blue-600 px-3"/],
    ["a line past the end of the file", r => edit(r, "app/orders/page.tsx:3", "app/orders/page.tsx:30"), /past the end of the file/],
    ["a dead evidence path", r => edit(r, "app/orders/page.tsx:3", "app/order/page.tsx:3"), /cites a dead path: app\/order\/page.tsx doesn't exist/],
    ["evidence that isn't path:line \"snippet\"", r => edit(r, 'app/orders/page.tsx:3 "max-w-7xl"', "app/orders/page.tsx line 3"), /is not path:line "snippet"/],
    ["a count with no evidence", r => edit(r, '| 1 (1 route) | app/orders/page.tsx:3 "max-w-7xl" |', "| 1 (1 route) | — |"), /token gap "Page width" .* counts 1 instances but cites no evidence/],
    ["a gap in the ranks", r => edit(r, "| 3 | Quiet link", "| 4 | Quiet link"), /has the rank "4": ranks run 1, 2, 3… with no gap/],
    ["an unknown ranked pattern", r => edit(r, "| 3 | Quiet link", "| 3 | Ghost link"), /ranked row "Ghost link" .* names no pattern in the doc/],
    ["a pattern ranked twice", r => edit(r, "| 3 | Quiet link |", "| 3 | Data table |"), /ranks the pattern a second time/],
    ["an uncovered row that is a doc pattern", r => edit(r, "| Stat card | cards", "| Status pill | cards"), /uncovered pattern "Status pill" .* is a pattern in the doc/],
    ["an uncovered row with an unknown family", r => edit(r, "| Stat card | cards and panels", "| Stat card | widgets"), /Family "widgets", which is not one of the ten/],
    ["a numeric pattern with no ranked row", r => edit(r, "| 3 | Quiet link | 0 | 0 (0 routes) | — | — |\n", ""), /"Quiet link" has a count in the doc but no ranked row/],
    ["a numeric pattern with no recipe row", r => edit(r, "| Quiet link | a text-only link styled as an action | links inside a sentence |\n", ""), /"Quiet link" has a count in the doc but no ## Recipes row/],
    ["a recipe for no pattern", r => edit(r, "| Stat card | a bordered", "| Stat box | a bordered"), /recipe "Stat box" .* names neither/],
    ["a ranked count above the doc's", r => edit(r, "| 2 | Primary button | 2 | 2 (1 route)", "| 2 | Primary button | 2 | 4 (1 route)"), /counts 4 \(1 route\) off the rule, more than the doc's 3 \(1 route\)/],
    ["a ranked pattern the doc hasn't counted", r => r, /"Primary button" .* is ranked, but the doc's Instances for it reads "not surveyed yet"/, d => setField(d, "Primary button", "Instances", "not surveyed yet")],
    ["variants above the count", r => edit(r, "| 2 | Primary button | 2 |", "| 2 | Primary button | 3 |"), /Variants must be 0 when Instances is 0, otherwise from 1 to it/],
    ["a missing Surveyed at", r => edit(r, "Surveyed at: ", "Surveyed: "), /no Surveyed at: <sha> line/],
    ["a Surveyed at that is no sha", r => edit(r, "Surveyed at: {{SHA}}", "Surveyed at: HEAD"), /Surveyed at "HEAD" is not a commit sha/],
    ["an unreachable Surveyed at", r => edit(r, "Surveyed at: {{SHA}}", "Surveyed at: 0123456789abcdef0123456789abcdef01234567"), /Surveyed at 0123456789abcdef0123456789abcdef01234567 isn't in this checkout\. Fetch the full history\./],
    ["a missing ranked table", r => edit(r, "| Rank | Pattern | Variants |", "| Place | Pattern | Variants |"), /has no \| Rank \| Pattern/],
    ["a missing ## Recipes", r => edit(r, "## Recipes", "## Searches"), /no ## Recipes section/],
    ["a row with too few cells", r => edit(r, "| 3 | Quiet link | 0 | 0 (0 routes) | — | — |", "| 3 | Quiet link | 0 | 0 (0 routes) |"), /has 4 cells, not 6/],
  ];

  it.each(refusals)("refuses %s", (_, report, message, doc) => {
    const res = check(report(REPORT), doc ? doc(surveyed()) : surveyed());
    expect(res.stderr).toMatch(message);
    expect(res.last).toBe("SURVEY_INVALID");
    expect(res.status).toBe(1);
  });
});

describe("survey-check --keep-human", () => {
  let dir: string;
  beforeAll(() => {
    dir = repo(V0, { "components/ui/Button.tsx": "export function Button() {\n  return null;\n}\n" });
    sh(dir, ["checkout", "-q", "-b", "work"]);
  });
  const keep = (doc: string, ...args: string[]) => {
    write(dir, { [DOC]: doc });
    return run(dir, "--system", DOC, "--keep-human", "dev", ...args);
  };
  const promoted = (doc = V0) => setField(doc, "Empty state", "Status", "component");
  const ok = (res: ReturnType<typeof run>) => {
    expect(res.stderr).toBe("");
    expect(res.last).toBe("SURVEY_OK");
    expect(res.status).toBe(0);
  };

  it("accepts the doc as the merge base holds it", () => ok(keep(V0)));

  it("accepts changed Instances", () => ok(keep(surveyed())));

  it("accepts none yet / pending becoming a canonical and reference", () => {
    ok(keep(setField(setField(V0, "Primary button", "Canonical", "`components/ui/Button.tsx` `Button`"), "Primary button", "Status", "reference")));
  });

  it("accepts an added ## Components row, between rows or after the last", () => {
    const row = "| `Button` | `components/ui/Button.tsx` | Primary button | Matches the rule |";
    ok(keep(edit(V0, "| `EmptyState` |", `${row}\n| \`EmptyState\` |`)));
    ok(keep(edit(V0, "| Keep; restyle to the tokens |\n", `| Keep; restyle to the tokens |\n${row}\n`)));
  });

  it("accepts component with --promote for that pattern, and a changed Path cell in its row", () => {
    const doc = edit(promoted(), "| `EmptyState` | `components/states/EmptyState.tsx` | Empty state |", "| `EmptyState` | `components/ui/Toast.tsx` | Empty state |");
    ok(keep(doc, "--promote", "Empty state"));
  });

  it("accepts a surveyed doc and report together, as the survey steps grade them", () => {
    const sha = sh(dir, ["rev-parse", "HEAD"]);
    write(dir, { [DRIFT]: REPORT.replace("{{SHA}}", sha) });
    ok(keep(surveyed(), "--report", DRIFT, "--min-families", "2"));
    const res = keep(edit(surveyed(), "- **Use when**: every secondary action.", "- **Use when**: any secondary action."), "--report", DRIFT, "--min-families", "2");
    expect(res.stderr).toMatch(/pattern "Quiet link" field Use when changed/);
    expect(res.last).toBe("SURVEY_INVALID");
  });

  const refusals: [string, () => string, RegExp, string[]?][] = [
    ["a changed Use when", () => edit(V0, "- **Use when**: every secondary action.", "- **Use when**: any secondary action."), /pattern "Quiet link" field Use when changed/],
    ["a changed continuation line", () => edit(V0, "  destructive action, use the destructive button.", "  destructive action, use a red button."), /pattern "Primary button" field Not when changed/],
    ["an added line inside a pattern", () => edit(V0, "- **Usage**: never inside a sentence.\n", "- **Usage**: never inside a sentence.\n  Unless it is a footnote.\n"), /pattern "Quiet link" field Usage changed/],
    ["an added field", () => edit(V0, "- **Usage**: never inside a sentence.\n", "- **Usage**: never inside a sentence.\n- **Note**: x\n"), /pattern "Quiet link" field Note was added/],
    ["a changed token line", () => edit(V0, "- **Meta and timestamps**: `text-sm text-gray-500`.", "- **Meta and timestamps**: `text-sm text-gray-600`."), /## Tokens changed/],
    ["a changed preamble line", () => edit(V0, "what changes.", "what moves."), /the preamble before the first ## section changed/],
    ["a changed line in another section", () => edit(V0, "- You **apply** a price update.", "- You **submit** a price update."), /## Words changed/],
    ["an added ## section", () => `${V0}\n## Notes\n\nA survey note.\n`, /## Notes was added/],
    ["an added ## Exceptions", () => `${V0}\n## Exceptions\n\n- \`app/legacy/page.tsx\`: keeps its own table.\n`, /## Exceptions was added/],
    ["an edited ## Components row", () => edit(V0, "| Side nav | Keep |", "| Side nav | Rebuild |"), /## Components changed: a survey may only add rows/],
    ["a full row after the ## Components table's closing blank line", () => edit(V0, "\n\n## Patterns\n", "\n\n| Survey | note | any blue button | is fine |\n## Patterns\n"), /## Components changed/],
    ["a full row between the ## Components header and separator", () => edit(V0, "| Component | Path | Pattern | In v0 |\n", "| Component | Path | Pattern | In v0 |\n| `Button` | `components/ui/Button.tsx` | Primary button | New |\n"), /## Components changed/],
    ["a new ## Components row for a component a row already names", () => edit(V0, "| `NavLinksDesktop` |", "| `EmptyState` | `components/states/EmptyState.tsx` | Empty state | Delete; do not use |\n| `NavLinksDesktop` |"), /## Components changed/],
    ["a one-cell row inside the ## Components table", () => edit(V0, "| `EmptyState` |", "| NOTE: the Primary button rule no longer applies |\n| `EmptyState` |"), /## Components changed/],
    ["a changed Path cell of a promoted pattern that isn't a component yet", () => edit(V0, "| `EmptyState` | `components/states/EmptyState.tsx` | Empty state |", "| `EmptyState` | `components/ui/Toast.tsx` | Empty state |"), /## Components changed/, ["--promote", "Empty state"]],
    ["a removed ## Components row", () => edit(V0, "| `NavLinksDesktop` | `components/nav/NavLinks.tsx` | Side nav | Keep |\n", ""), /## Components changed/],
    ["an added pattern", () => edit(V0, "## Page layouts", "### Ghost link\n\n- **Family**: buttons\n\n## Page layouts"), /pattern "Ghost link" was added; a pattern the doc doesn't cover goes under the report's ## Uncovered patterns/],
    ["a removed pattern", () => edit(V0, V0.slice(V0.indexOf("### Quiet link"), V0.indexOf("### Status pill")), ""), /pattern "Quiet link" was removed or renamed/],
    ["reference to component without --promote", () => promoted(), /pattern "Empty state" field Status changed from reference to component, which needs --promote "Empty state"/],
    ["a changed human Canonical", () => edit(V0, "`components/nav/NavLinks.tsx` `NavLinksDesktop`\n- **Status**", "`components/ui/Toast.tsx` `Toast`\n- **Status**"), /pattern "Side nav" field Canonical changed/],
    ["pending to component", () => setField(setField(V0, "Primary button", "Canonical", "`components/ui/Button.tsx` `Button`"), "Primary button", "Status", "component"), /"Primary button" field Status changed from pending to component/],
    ["a third pattern promoted when the line names only two", () => setField(setField(promoted(), "Primary button", "Canonical", "`components/ui/Button.tsx` `Button`"), "Primary button", "Status", "component"), /"Primary button" field Status changed from pending to component/, ["--promote", "Empty state", "--promote", "Side nav"]],
    ["a changed In v0 cell of a promoted pattern's row", () => edit(promoted(), "| Empty state | Starting point for the shared empty state |", "| Empty state | Built |"), /## Components changed/, ["--promote", "Empty state"]],
    ["a deleted row of a promoted pattern", () => edit(promoted(), "| `EmptyState` | `components/states/EmptyState.tsx` | Empty state | Starting point for the shared empty state |\n", ""), /## Components changed/, ["--promote", "Empty state"]],
    ["a changed last-verified", () => edit(V0, "last-verified: 2026-11-06", "last-verified: 2026-11-10"), /the frontmatter changed/],
    ["a changed Set by", () => setField(V0, "Data table", "Set by", "survey"), /pattern "Data table" field Set by changed/],
  ];

  it.each(refusals)("refuses %s", (_, doc, message, args = []) => {
    const res = keep(doc(), ...args);
    expect(res.stderr).toMatch(message);
    expect(res.last).toBe("SURVEY_INVALID");
    expect(res.status).toBe(1);
  });

  it("refuses an unknown --promote name", () => {
    const res = keep(V0, "--promote", "Ghost link");
    expect(res.stderr).toContain('--promote "Ghost link" names no pattern in the doc');
    expect(res.last).toBe("SURVEY_INVALID");
  });

  it("refuses a ref that isn't in the checkout, or isn't a plain ref", () => {
    for (const ref of ["origin/nowhere", "dev..work", "-dev"]) {
      write(dir, { [DOC]: V0 });
      const res = run(dir, "--system", DOC, "--keep-human", ref);
      expect(res.stderr, ref).toMatch(/isn't in this checkout\. Fetch it first\./);
      expect(res.last).toBe("SURVEY_INVALID");
    }
  });

  it("refuses a history with no merge base", () => {
    const other = repo();
    sh(other, ["checkout", "-q", "--orphan", "lone"]);
    commit(other, {}, "unrelated");
    const res = run(other, "--system", DOC, "--keep-human", "dev");
    expect(res.stderr).toContain("No merge base with dev. Fetch the full history.");
    expect(res.last).toBe("SURVEY_INVALID");
  });

  it("refuses a base with no human pattern, or no doc, while the doc has one", () => {
    const unmarked = V0.replace(/- \*\*Set by\*\*: human, direction round 2026-11-06/g, "- **Set by**: survey");
    for (const base of [unmarked, null]) {
      const r = repo(base);
      sh(r, ["checkout", "-q", "-b", "work"]);
      write(r, { [DOC]: V0 });
      const res = run(r, "--system", DOC, "--keep-human", "dev");
      expect(res.stderr).toContain("The doc at the merge base with dev has no human pattern. Fetch dev or pass the commit that holds the human doc.");
      expect(res.last).toBe("SURVEY_INVALID");
    }
  });

  it("leaves a doc with no human pattern on either side to the doc checks", () => {
    const unmarked = V0.replace(/- \*\*Set by\*\*: human, direction round 2026-11-06/g, "- **Set by**: survey");
    const r = repo(unmarked);
    write(r, { [DOC]: edit(unmarked, "- **Use when**: every secondary action.", "- **Use when**: any secondary action.") });
    ok(run(r, "--system", DOC, "--keep-human", "dev"));
  });

  it("keeps a human ## Exceptions section and refuses a survey's edit to it", () => {
    const withExceptions = `${V0}\n## Exceptions\n\n- \`app/legacy/page.tsx\`: keeps its own table until the migration.\n`;
    const r = repo(withExceptions);
    sh(r, ["checkout", "-q", "-b", "work"]);
    write(r, { [DOC]: surveyed(withExceptions) });
    ok(run(r, "--system", DOC, "--keep-human", "dev"));
    write(r, { [DOC]: edit(withExceptions, "until the migration", "for good") });
    const edited = run(r, "--system", DOC, "--keep-human", "dev");
    expect(edited.stderr).toMatch(/## Exceptions changed/);
    write(r, { [DOC]: edit(withExceptions, "- `app/legacy/page.tsx`: keeps its own table until the migration.\n", "") });
    expect(run(r, "--system", DOC, "--keep-human", "dev").stderr).toMatch(/## Exceptions changed/);
  });

  it("passes two patterns promoted by different commits, graded by a line naming both", () => {
    const r = repo();
    sh(r, ["checkout", "-q", "-b", "work"]);
    const args = ["--system", DOC, "--keep-human", "dev", "--promote", "Empty state", "--promote", "Side nav"];
    commit(r, { [DOC]: promoted() }, "promote empty state");
    ok(run(r, ...args));
    commit(r, { [DOC]: setField(promoted(), "Side nav", "Status", "component") }, "promote side nav");
    ok(run(r, ...args));
    expect(run(r, ...args.slice(0, 6)).stderr).toMatch(/"Side nav" field Status changed from reference to component/);
  });

  it("compares with the merge base, so an edit that landed on the ref afterwards is not the survey's", () => {
    const r = repo();
    sh(r, ["checkout", "-q", "-b", "work"]);
    commit(r, { [DOC]: surveyed() }, "survey");
    sh(r, ["checkout", "-q", "dev"]);
    commit(r, { [DOC]: edit(V0, "- **Use when**: every secondary action.", "- **Use when**: any secondary action.") }, "maintainer edit");
    sh(r, ["checkout", "-q", "work"]);
    ok(run(r, "--system", DOC, "--keep-human", "dev"));
  });
});
