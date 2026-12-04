---
description: Design-system survey — inventory the UI into a design-system doc, a drift report and a draft extraction plan, or measure it against a design system a human already wrote
argument-hint: <the families to survey, or "all"; e.g. "tables, buttons" for one part of a survey in parts>
model: {{models.implement}}
---

# Survey

You are running the **Survey** workflow on this request:

> $ARGUMENTS

Survey inventories a project's UI by pattern family and writes three things: the
**design-system doc** (the patterns to build from), the **drift report** (how far the app is
from each pattern, with evidence a reviewer can re-run) and a **draft extraction plan** (build
the parts, move the surfaces onto them). It writes no production code.

**The survey recommends; a human picks.** Every count it writes cites the line it came from,
every choice it makes is a proposal a human reviews, and a rule a human set is never rewritten
by a survey: a disagreement with it goes in the drift report. `survey-check` enforces the
formats and, in gap mode, the rules' text. The judgement (did it cluster well, is the pick
right) is the human review's.

## Where it reads and writes

<!-- jig:slot paths -->
- **The design-system doc**: the one the project's `CLAUDE.md` or design skill names, else
  `docs/design-system.md`.
- **The drift report**: beside the project's other reviews, e.g. `docs/reviews/design-drift.md`.
- **The draft plan**: `<plan dir>/<slug>.md`, in the directory `/forge` writes plans to.
- **The base ref** for `--keep-human`: the remote base branch the doc's human edits land on,
  e.g. `origin/main`. Fetch it with full history first: the merge base and the `Surveyed at`
  commit must both be in the checkout.
<!-- /jig:slot -->

## The ten families

Every pattern belongs to exactly one family, written in the doc and the report as below:

1. `tables`
2. `empty and state panels`
3. `buttons`
4. `status pills and badges`
5. `page headers`
6. `nav pills and tabs`
7. `cards and panels`
8. `form fields`
9. `dialogs`
10. `toasts and banners`

A request may name a subset (a survey in parts). Count every pattern in each family it names,
and leave the others as they are.

## Pick the mode

Read the doc first. Its mode follows from what it holds, never from the request:

- **Gap mode** when any pattern's `Set by` starts with `human`. One human pattern puts the
  whole doc in gap mode, for good: the doc is a target a human set, and the survey measures
  the app against it.
- **Discovery mode** otherwise: there is no doc, or none of its patterns is a human's. The
  survey clusters what exists and writes the doc. A re-run refreshes every pattern.

A project that wants to re-cluster a doc with human patterns removes the human marks first, in
its own reviewed change outside any survey run; `--keep-human` refuses it inside one. Say which
mode you are in, and why, before you start counting.

## The formats

`survey-check` grades both files exactly as written here.

**The doc.**
- Sections: `## Tokens`, `## Components` and `## Patterns` are required, once each.
  `## Exceptions` is optional, and other `##` sections are allowed.
- `## Components` is a table with a header and a separator row, its columns `Component`, `Path`
  and `Pattern` first, then any others. A `Pattern` cell holds one pattern heading word for word,
  without backticks, or names no pattern: `--promote` frees a row's `Path` only by that match. Every backticked value holding a `/`, in any cell of the
  table, must name a regular file at `Surveyed at`: write a directory, or a class such as
  `w-1/2`, without backticks.
- A pattern is a `###` heading under `## Patterns`; a `###` anywhere else is not one. It holds
  its ten fields in this order and nothing else, no text before the first or between them:
  `- **Family**:`, `- **Canonical**:`, `- **Status**:`, `- **Signature**:`, `- **Use when**:`,
  `- **Not when**:`, `- **Usage**:`, `- **States**:`, `- **Instances**:`, `- **Set by**:`.
  A value runs from its label to the next `- **` line or heading, so indented continuation lines
  belong to it. No value is empty.
- `Family` is one of the ten. `Not when` need not name an alternative.
- `Canonical` is `none yet`, with `Status` `pending`; or two code spans, `` `path` `Symbol` ``,
  with `Status` `reference` or `component`. The file declares the symbol as `export function`,
  `export const`, `export class` or `export default function` (`async` allowed).
- `Instances` is `not surveyed yet`, or `<n> (<k> routes)` (`route` when `k` is 1): `k` is 0
  when `n` is 0, otherwise from 1 to `n`. In the doc it counts every instance found, on the rule
  or off it.
- `Set by` starting with `human` marks a human's pattern.

**The drift report.**
- One `Surveyed at: <sha>` line.
- The ranked table, `| Rank | Pattern | Variants | Instances | Evidence | Proposal |`. Ranks read
  1, 2, 3… in row order. Each row names a doc pattern, at most once. `Variants` and `Instances`
  count only what misses the pattern's rule: `Variants` is 0 only for a 0 count and never above
  it, and `Instances` is at most the doc's count for the pattern, routes included.
- Optional `## Uncovered patterns`, `| Pattern | Family | Instances | Evidence | Proposal |`: an
  app pattern no doc pattern covers. Its name matches no doc heading, and its Family is one of
  the ten.
- Optional `## Token gaps`, `| Token | Instances | Evidence | Proposal |`: a token miss that
  belongs to no pattern, such as the page width.
- `## Recipes`, `| Pattern | Recipe | Excludes |`: the search each counted pattern's instances
  came from, one row per pattern, so a reviewer can re-run it. A row names a doc pattern or an
  uncovered one; a token gap's search goes in its own row's `Proposal`.
- Leave out an optional section that would be empty: a section with no table is refused.
- Every pattern with a numeric `Instances` in the doc has a ranked row (a 0 is allowed) and a
  recipe row. Rank only patterns you counted.
- Evidence items are `path:line "snippet"`, separated by `<br>`. The snippet is a verbatim
  substring of that line at `Surveyed at`. A row that counts 0 has `—`; a row that counts more
  cites at least one item.
- `Instances` cells use the doc's form, `<n> (<k> routes)`, so reach is part of the count.

In every table cell of both files, code spans included, write a `|` as `\|` (a regex
alternation, a `||` in a snippet). survey-check reads `\|` back as a pipe; a bare one splits the
cell and drops the row.

## The method, in both modes

1. **Record the commit.** Run `git rev-parse HEAD` before you count and use it as
   `Surveyed at`. It must stay in HEAD's history, and every citation is read at it, so commit
   nothing in between that a citation needs. A re-run or a later part refreshes the sha, and
   every citation is then re-read at the new commit, earlier families' included.
2. **Inventory the shared components and tokens.**
<!-- jig:slot existing-components -->
   List the project's shared components (its UI-kit directory, and every component more than
   one page imports) and its tokens (the theme, the CSS custom properties). A component defined
   inside one file for its own use is a local helper: cite it as evidence, never as a
   `## Components` row.
<!-- /jig:slot -->
3. **Find each family's instances** in the survey's scope, and write the search as you run it
   into `## Recipes`.
<!-- jig:slot scope -->
   The scope is the project's component and page source, minus tests, stories, generated files
   and any dev-only showcase or design-round option page.
<!-- /jig:slot -->

<!-- jig:slot signatures -->
   A Signature is the markup recipe a pattern's root element carries: its element and the
   styling it is recognised by (classes, a styled-component, a component name). Search for it
   with `git grep -n`, and record the exact expression in the recipe.
<!-- /jig:slot -->
4. **Count each element once**, under its most specific pattern. Two patterns that share a
   Signature are told apart by their `Use when`, and the recipe says how. A pattern whose
   Signature is prose is matched by its family and `Use when`; its recipe records the search
   plus the judgement rule you applied.
5. **Count reach.** `k` is the number of distinct routes the instances sit on. A file that
   wraps a route segment (a layout, an error or loading boundary) counts toward the segment's
   own page, or, when it has none, toward one route it wraps. An instance in a shared file counts toward one route that renders it, found by
   following its importers to a page, so `k` never exceeds `n`; the recipe says when you did
   this.
6. **Cluster by structure**: elements whose markup differs only in content are one variant;
   a different element, layout or state treatment is another.
7. **Cap the evidence at eight instances per cluster**, with the full count in `Instances`.

## Discovery mode

- **Rank** by instances × distinct variants × reach.
- **Pick a canonical per pattern**, and say why in the report row's `Proposal`.
<!-- jig:slot design-skill -->
  Judge with the `design-principles` rules, then the project's own design or frontend skill
  when it has one: that skill wins on brand and stack, and the fundamentals win on states,
  labels, contrast and keyboard.
<!-- /jig:slot -->
- **Write the doc in full**: `## Tokens` from the inventory, `## Components` with the shared
  components, and one pattern per cluster worth keeping, with every field. Keep an existing
  `## Exceptions` section exactly as it is: its entries are a human's recorded reasons, and a
  survey never adds, edits or deletes one.
  - `Canonical` and `Status`: `component` for a shared component the instances can use as it
    is; `reference` for an exported component whose structure is the pick but which still needs
    extracting or restyling; `none yet` and `pending` when no exported component fits, and the
    `Signature` carries the pick.
  - `Set by`: `survey (<YYYY-MM-DD>)`, never `human`. A human who corrects a pattern in review
    marks it `human (<date>)`, and the doc is in gap mode from then on.
- **The report** ranks every pattern, counting the instances that miss its canonical. A doc
  written in this mode has no uncovered patterns.

## Gap mode

The doc is the target; the app is what changes. Measure, never redraw.

- **Measure** each instance against its pattern's rule fields (`Signature`, `Use when`,
  `Not when`, `Usage`, `States`) and the doc's tokens. A token miss (a radius, a colour) goes in
  the row of the pattern where it appears.
- **Rank** by off-rule instances × reach.
- **Write in the doc only**:
  - each counted pattern's `Instances`, every instance found;
  - a new `## Components` row, inside the table and with the header's cells, for an existing
    shared component no row names yet;
  - where a human's pattern reads `none yet` / `pending` and an existing component already
    meets its rule: that component as its `Canonical`, and `reference`.

  Never set `component`: the design-review rule SYS-1 would then block every copy of a part
  nobody built to the doc.
- **Put everything else in the report.** Each ranked row's `Proposal` is one of:
  - the migration onto the rule;
  - a better canonical;
  - a case for `component`;
  - a disagreement with the rule, naming its design-principles reason.

  An app pattern no doc pattern covers goes under `## Uncovered patterns`, as a proposal for
  the doc's owner, never into `## Patterns`. A token miss that fits no pattern goes under
  `## Token gaps`.
- **Never edit** the doc's frontmatter (its verified date included), its preamble, any other
  `##` section, `## Exceptions` (never add, edit or delete an exception), the set of pattern
  headings, any other field or continuation line. `survey-check --keep-human` refuses every one
  of those edits.

## The draft plan

Write it in `/forge`'s plan template, at the plan path above, in at most 16 steps:

- **`### Step 1 — Design`**, a design round per the round contract: two or three options built
  from real components, async surfaces with their empty and error states, within 24 images, and
  a DoD line `node jig/bin/design-round.mjs check <round dir>` ⇒ `ROUND_OK`. Every UI step
  depends on it. In gap mode its options vary only what the doc leaves open (list what each
  part's `Signature` and `States` leave unspecified first), and an option that needs a doc
  change lists it under `New` as a proposal.
- **One step per primitive**, or per small group of patterns, ordered by drift rank. Each sets
  its patterns' `Canonical` to the built component and `Status` to `component`, and its DoD
  carries two `value:` lines:
  - `node jig/bin/survey-check.mjs --system <doc> --keep-human <base ref>` with one
    `--promote "<Pattern>"` for **every** pattern the plan builds, the same full list on every
    step's line, ⇒ `SURVEY_OK`. A stamped step's lines are re-graded at every later wave, so a line naming
    only its own patterns goes red at the next promotion;
  - a witness that the step's own patterns now read `component`, for example
    `awk -v p="<Pattern>" '/^## /{s=($0=="## Patterns")} s&&/^### /{h=substr($0,5)} s&&h==p&&/^- \*\*Status\*\*:/{print $3}' <doc>`
    ⇒ `component`.
- **A tokens step** for the `## Token gaps` rows, before the migrations, or those rows named as
  deferred in its Non-goals.
- **Migrations**, grouped by surface and ordered by the drift report's ranks.
- **The closing step**, which depends on every UI step: it closes the design round
  (`design-round.mjs close`, then `index`) and deletes the option pages.

In gap mode the plan builds the doc's patterns: every `pending` pattern, and every `reference`
canonical restyled and promoted. A pattern it does not build is named as deferred in its
Non-goals. Mark it `**Status**: Draft — review with /forge before dispatch`.

## Closing checks

Run both and fix until they pass:

- `node jig/bin/survey-check.mjs --system <doc> --report <report> --min-families <N>`, with
  `--keep-human <base ref>` in gap mode. A family counts as surveyed when the doc has a pattern
  in it, every one of its patterns has a numeric `Instances` and a ranked row, and at least one
  counts 1 or more; a family the app doesn't use, or whose patterns all count 0, never counts.
  Take `N` from the families this run and every earlier part set out to survey, less any with
  no pattern or whose patterns all count 0. The `<x> of 10 families surveyed: …` line the command
  prints must name each family that is left. The last line must be `SURVEY_OK`.
- `node jig/bin/plan-lint.mjs <plan>`, when this run writes the plan: it must print that the
  plan is a gradable contract.

A refusal names the section, pattern or field. Fix the survey's output, never the rule it
measured against.

## Present

Report the mode, the families surveyed, the top five ranked rows, the uncovered patterns and
token gaps, and the two checks' last lines. Name what a human must judge: the clustering, each
proposed canonical, and each case for changing a rule.
