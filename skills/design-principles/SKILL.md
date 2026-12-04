---
name: design-principles
description: The UI/UX/CRO principles and rule kit (the [B]/[N] rule catalog) for every user-facing surface. Read before building OR planning any UI surface (components, pages, flows, conversion surfaces) - it defines what a good end-to-end experience is. The review GATE that enforces these rules (on a Forge plan's experience, or on a diff before a PR) now lives in the design-review agent. Triggers - building or planning frontend work, "design principles", "UX", "CRO".
---

# Design principles

The design contract for every UI surface, for humans and agents alike — the principles and the rule catalog, applied **while building and while planning**, not after. Goal: a feature passes design review the first time, with zero human feedback rounds on basics.

The review GATE that enforces these rules — on a Forge plan's end-to-end experience, or on a diff before a PR — lives in the **design-review agent** (`.claude/agents/design-review.md`), which loads this file as its rulebook. This skill *is* the rules; the agent is the enforcement.

- **Severity**: **[B] BLOCK** = do not ship. It will cost a human feedback round or measurable conversion. **[N] NIT** = polish. Note it, do not block on it.
<!-- jig:slot precedence -->
- **Precedence**: repo brand and stack conventions (colors, spacing tokens, component library, existing shell) override the examples here; the project's `CLAUDE.md` names its own design and voice skills. The fundamentals (states, labels, contrast, confirmation, mobile, keyboard) override everything, including deadlines.
<!-- /jig:slot -->

# The principles

## The ten non-negotiables

1. **Four states.** Every async surface ships loading, empty, error, and populated. Missing one means the feature is unfinished.
<!-- jig:slot cta-example -->
2. **One primary CTA** per view, verb-first and specific. "Connect your account", never "Submit" or "OK".
<!-- /jig:slot -->
3. **Forms are labeled and forgiving.** Visible label, correct input type and autocomplete, errors next to the field that say how to fix, input survives failure.
4. **No double-submit.** Submitting shows a loading state and locks the button.
5. **Destructive actions** name the object and the consequence before acting, or offer undo.
6. **Works at 360px.** No horizontal scroll, touch targets 44px or larger on touch surfaces, inputs 16px or larger.
7. **Contrast meets WCAG AA** and color is never the only carrier of meaning.
8. **Full keyboard path.** Semantic HTML, logical tab order, visible focus ring, Esc closes overlays.
9. **Instant, stable feedback.** Every click answers within 100ms and nothing shifts layout when data lands.
10. **Conversion surfaces earn their traffic.** Pass the 5-second test, one goal per page, real trust signals only, analytics events firing before merge.

## LAY — Layout and hierarchy

- **LAY-1 [B]** Exactly one visually dominant primary action per view. Everything else is clearly secondary.
- **LAY-2 [B]** No layout shift when async content lands. Skeletons match the final layout, images and embeds have reserved dimensions.
- **LAY-3 [N]** One spacing scale (the framework grid). No arbitrary one-off pixel values.
- **LAY-4 [N]** Status, key metric, and primary action sit in the natural scan path (top-left to top-right). Users scan, they do not read.
- **LAY-5 [N]** Text-heavy content capped at a readable width (roughly 70 characters per line).
- **LAY-6 [N]** Related controls are grouped. An action lives next to the thing it acts on.
- **LAY-7 [N]** Layout survives max-length content. Long user strings truncate with ellipsis and expose the full value on hover or tap.

## TYPE — Typography and color

- **TYPE-1 [B]** Contrast meets WCAG AA: 4.5:1 for body text, 3:1 for large text, meaningful icons, and UI component boundaries (input borders, focus indicators).
- **TYPE-2 [B]** Meaning is never encoded in color alone. Pair color with an icon, label, or pattern.
- **TYPE-3 [N]** At most 4 text sizes per view, with a clear hierarchy.
- **TYPE-4 [N]** Semantic colors are consistent app-wide: green success, amber warning, red error and destructive, one accent for primary actions.
- **TYPE-5 [N]** Body text at least 14px on desktop.

## FORM — Forms

- **FORM-1 [B]** Every input has a visible label, programmatically associated. A placeholder is not a label.
- **FORM-2 [B]** Correct `type` and `inputmode` on every field, and `autocomplete` on every field that has a standard token (email, name, tel, passwords, address, payment). Mobile keyboards and autofill depend on it.
- **FORM-3 [B]** Errors appear next to the field, in plain words, and say how to fix the problem. Never a bare "Invalid input".
- **FORM-4 [B]** No errors before first interaction. Validate on blur or submit, then live-revalidate only the fields that already errored.
- **FORM-5 [B]** Submit shows a loading state and double-submit is impossible.
- **FORM-6 [B]** User input survives an error. Never clear a form on failure.
- **FORM-7 [B]** Multi-step flows show progress, and going back preserves entered data.
- **FORM-8 [N]** Ask the minimum. Infer what you can. Mark optional fields "(optional)" instead of marking required ones with an asterisk.
- **FORM-9 [N]** Sensible defaults preselected for the most common case.
- **FORM-10 [N]** A disabled submit explains why it is disabled.

## CTA — Buttons and calls to action

- **CTA-1 [B]** Primary buttons are verb-first and specific: "Save changes", "Start free audit". Banned as primary labels: "Submit", "OK", "Click here".
- **CTA-2 [B]** Touch targets at least 44x44px on mobile and touch surfaces, via size or padded hit area. Desktop pointer targets at least 24x24px or equivalently spaced (WCAG 2.2).
- **CTA-3 [B]** Icon-only buttons carry an aria-label. Primary actions always carry text. A tooltip on pointer surfaces is a nice-to-have.
- **CTA-4 [B]** Destructive actions are styled distinctly and are never the focused default in a dialog.
- **CTA-5 [N]** Button loading keeps the width stable: spinner inside the button, no text jump.

## ST — States

- **ST-1 [B]** Every async surface ships four states before PR: loading, empty, error, populated. This includes tables, lists, dashboards, and widgets.
- **ST-2 [N]** Loading: skeletons that mirror the final layout for content areas. Spinners only for sub-second operations. Past roughly 3 seconds, show progress text ("Analyzing your file...").
- **ST-3 [B]** A bare "No data found" is banned anywhere. First-run empty states sell the next step: visual + benefit-framed headline + one-line explanation + primary CTA. Filtered or search empties are distinct: say nothing matched and offer to clear the filters, never the onboarding sell.
- **ST-4 [B]** Errors say what happened in user words, what to do next, and offer a retry or a way out. Never raw codes, stack traces, or dead ends.
- **ST-5 [B]** Every user action visibly confirms: toast, inline check, state change, or redirect. Silence after a click is a bug.
- **ST-6 [N]** Partial states are designed: some rows failed, data is stale, a limit was hit. Stale data shows "last updated X".
- **ST-7 [B]** A component crash renders a designed error, never a blank screen. New routes ship a route-level error boundary.

## NAV — Navigation and flow

- **NAV-1 [B]** The current location is always visible: active nav state and page title. Breadcrumbs past two levels are advisory, not a block.
- **NAV-2 [B]** Browser back never breaks or loses work. Any form or editor holding unsaved state registers a navigation guard or autosaves.
- **NAV-3 [B]** Dialogs close via Esc and an X, trap focus while open, and return focus to the trigger on close. Destructive confirms may disable backdrop-close.
- **NAV-4 [B]** Nothing essential sits behind hover-only. Touch devices have no hover.
- **NAV-5 [N]** Shareable state (active tab, filters, page) lives in the URL.

## COPY — Copy and microcopy

- **COPY-1 [B]** Plain language a first-time user understands. Internal jargon, table names, and enum values never leak into the UI.
- **COPY-2 [B]** Dates are unambiguous ("2 Jul 2026", not 02/07/26). Numbers are locale-formatted. Units are explicit.
- **COPY-3 [B]** No placeholder copy (lorem ipsum, TODO, "Text here") reaches a PR.
- **COPY-4 [N]** Sentence case everywhere, unless the repo convention says otherwise.
- **COPY-5 [N]** Microcopy answers doubt at the point of doubt ("No credit card required" under the trial CTA).
- **COPY-6 [B]** Money always shows an explicit currency (symbol or ISO code) with consistent decimals. Percent change and percentage-point change are never conflated.
- **COPY-7 [N]** Counts pluralize and handle zero: no "1 items", and zero renders the designed empty state, not "0 items found".

Readability floor — every user-facing sentence, everywhere:

<!-- jig:slot caption-example -->
- **COPY-8 [B]** Every visible sentence has a verb and survives being read aloud once. A metric caption is a sentence about the reader, never a bare definition ("Share of orders shipped within 2 days" fails; "Only 30% of your orders ship within 2 days" passes). The precise definition moves to a tooltip or info affordance.
<!-- /jig:slot -->
- **COPY-9 [B]** Sentences stay under roughly 16 words with at most one comma, and carry at most one hedge ("likely", "typically", "may"). Banned constructions: "is one where", "is something that", and noun stacks of three or more chained qualifiers. Split the sentence instead of qualifying it.

<!-- jig:slot report-surfaces -->
Storytelling bar — stat, score, and report surfaces (reports, dashboards, insight cards):
<!-- /jig:slot -->

- **COPY-10 [B]** The reader's numbers, not our definitions. When the component receives a value (count, score, direction split, average), the visible copy uses it. Static generic copy where a dynamic sentence is buildable from available data fails review.
- **COPY-11 [B]** Each stat section reads finding → stakes → next step, and ends by handing the reader onward ("your biggest gaps are just below"), so the page tells one story converging on its single conversion goal (CRO-2). Dynamic slots ship designed zero/edge variants (COPY-7 applies).
- **COPY-12 [B]** Banded surfaces (score bands, severity states) get one copy template per band — celebrate, nudge, or alarm with the data. One-size-fits-all copy on a banded surface is unfinished.
<!-- jig:slot copy-compliance -->
- **COPY-13 [B]** Required compliance framings (a hedged claim, a scope caveat, a data-handling line) are woven into the narrative sentence using the project's approved phrasings, never appended as a standalone disclaimer sentence.
<!-- /jig:slot -->

## RESP — Responsive and mobile

- **RESP-1 [B]** Verified at 360px wide: no horizontal scroll, nothing overlaps, the primary action is reachable. Evidence: the PR carries a 360px screenshot of every changed view.
- **RESP-2 [B]** Inputs render at 16px or larger on mobile, which prevents iOS auto-zoom.
- **RESP-3 [B]** Tables degrade deliberately: stack, prioritize columns, or scroll inside their own container. Never let a table stretch the page.
- **RESP-4 [N]** On key screens the primary CTA is visible without scrolling, sticky if needed.

## A11Y — Accessibility

- **A11Y-1 [B]** Semantic HTML first: real `button`, `a`, `nav`, `main`, headings in order. No div-with-onClick.
- **A11Y-2 [B]** Complete keyboard path: logical tab order, visible focus ring, Esc closes overlays.
- **A11Y-3 [B]** Images have descriptive alt text, or `alt=""` when decorative.
- **A11Y-4 [N]** Nontrivial animation respects `prefers-reduced-motion`.
- **A11Y-5 [N]** ARIA fills gaps only. Fix the markup before reaching for `aria-*`.

## PERF — Perceived performance

- **PERF-1 [B]** Every interaction answers within 100ms. Checkable form: no async handler in the diff lacks a visible pending state (disabled, spinner, or pressed) set before the await.
- **PERF-2 [N]** Below-the-fold images lazy-load. Media dimensions are reserved (that part is LAY-2 and blocks).
- **PERF-3 [N]** Optimistic UI for low-risk mutations: apply immediately, revert and notify on failure.
- **PERF-4 [N]** Partial data renders. One slow widget must not blank the whole page.

## CRO — Conversion surfaces

Applies to landing pages, pricing, signup, onboarding, checkout, and upgrade flows.

- **CRO-1 [B]** The 5-second test above the fold, in checkable form: one headline naming the outcome, one line saying who it is for, one primary CTA, all visible in the screenshot.
- **CRO-2 [B]** One conversion goal per page. Competing CTAs and escape links are removed or demoted on the conversion path.
- **CRO-3 [B]** Minimum fields on signup and checkout. Every extra field is measurable conversion loss. No optional data-collection fields at signup. Legally required consent checkboxes are exempt.
- **CRO-4 [B]** Value before ask: the screen demanding data, effort, or payment shows a preview, sample, or result, on that screen or the step directly before it.
- **CRO-5 [B]** Real trust signals adjacent to the ask: true numbers, verifiable proof, security cues. Fabricated proof is banned. This is a compliance rule, not a style choice.
- **CRO-6 [B]** Every new conversion surface ships instrumented: the diff contains the event definitions and trigger points, and the PR description lists the event names. Unmeasured CRO work is guesswork.
- **CRO-7 [B]** No dark patterns, ever: no hidden costs, confirm-shaming, obscured cancellation, fake urgency, or fake scarcity.
- **CRO-8 [N]** Onboarding drives to the first value moment as fast as possible: progress visible, non-essential steps skippable or deferred.
- **CRO-9 [N]** The recommended plan is visually anchored. Annual savings are explicit.
- **CRO-10 [N]** Upgrade prompts appear only at high-intent moments (limit hit, feature gate, value moment) and name the specific value unlocked.
- **CRO-11 [B]** Analytics events carry no PII or PHI in names, payloads, or URLs: no emails, no user or patient identifiers, no health values.

## DATA — Tables, lists, dashboards

- **DATA-1 [B]** Tables and dashboards are async surfaces: all four ST-1 states apply.
- **DATA-2 [N]** Numbers right-aligned with consistent decimals. Tabular figures where the stack supports them.
- **DATA-3 [B]** Timestamps are unambiguous: absolute with timezone, or relative with the absolute on hover. On clinical and audit data an ambiguous timestamp attributes events to the wrong day, which is a correctness bug.
- **DATA-4 [N]** A destructive row action never sits adjacent to a frequent action.
- **DATA-5 [N]** Sort and filter state is visible, ideally in the URL.
- **DATA-6 [B]** Charts ship labeled axes with explicit units, and series remain distinguishable without color alone. A text summary or table fallback is advisory.

## DES — Destructive and irreversible actions

- **DES-1 [B]** Confirmation names the object and the consequence: "Delete 'Q3 report'? This can't be undone." A bare "Are you sure?" is banned.
- **DES-2 [N]** Undo beats confirm. Where undo is feasible, use it and skip the dialog.
- **DES-3 [N]** Bulk or catastrophic operations use type-to-confirm.

## SYS — Design system

Applies when the project keeps a design-system doc, named by its `CLAUDE.md`, its design skill or the design-review agent. Each pattern under the doc's `## Patterns` carries a `Family`, a `Canonical` (a component path and symbol, or `none yet`), a `Status` (`component`, `reference` or `pending`), a `Signature` and a `Use when`. With no doc, SYS-1 and SYS-2 do not apply; SYS-3 applies whenever a plan opts into a design round. A design round's option pages and the dev-only showcases the design-review agent names are out of scope.

A new element is in a pattern's scope when it sits in the pattern's `Family` and fits its `Use when`. When two patterns fit, their `Use when` and `Not when` decide which applies.

- **SYS-1 [B]** New UI uses the documented pattern. Severity follows the pattern's `Status`:
  - `component`: an element that carries the pattern's `Signature` (for a prose Signature, any element in scope) but is hand-rolled instead of using the canonical is a BLOCK, unless a reason is recorded. An element in scope with neither the canonical nor the Signature is a NIT: use the canonical.
  - `reference`: an element in scope that departs from the canonical's structure is a NIT. Note "extraction pending".
  - `pending` (no canonical yet): an element in scope that misses the `Signature` is a NIT. Note "component pending" and name the Signature it should carry.
- **SYS-2 [N]** A new shared component, or a new variant of a canonical, enters the design-system doc in the same change: a row in its components list and the pattern it serves. Extend the canonical rather than fork it.
- **SYS-3 [B]** A design round is followed. A plan that opts into one has its Design step, every UI step depends on it, and a closing step that depends on every UI step records the decision and deletes the option pages; a gap in any of these is a BLOCK. A build that departs from the decided option carries a decisions entry saying what departs and why. The chosen option's pages, images and note are guidance, not a pixel contract: a departure is a different structure, component or direction, not a pixel difference. A departure with no entry is a BLOCK.
- **Where a reason goes** (SYS-1's reason, SYS-3's entry). It names the element: its file, and the pattern or option it departs from. In a plan, only an entry for the step under review counts.
  - Headless: the step's decisions fragment, which the plan's Autonomous Decisions chapter receives as a `### Decision (Step <n>)` entry.
  - Attended: a SYS-1 reason goes in the doc's `## Exceptions`, or in a line of the planned commit message the caller passes to the reviewer. A SYS-3 entry goes in the plan's Autonomous Decisions chapter as a `### Decision (Step <n>)` entry.
  - Headless, a worker's reason counts only when it was recorded before the review round. A BLOCK stays on the tree it was found on, so a reason the worker writes afterwards does not clear it. Fix a BLOCK found anyway in code, by using the canonical or the decided option, or escalate it. A human's answer that accepts the departure clears it: a `### Decision (Step <n>) — Human:` entry in the plan itself, with the `Decided by … through /decide` line the relay writes, never one in a worker's fragment.
- **Precedence**: the fundamentals (states, labels, contrast, confirmation, mobile, keyboard) win over a documented pattern. When a canonical fails one, fix or extend the canonical (SYS-2) rather than fork it.

# Changelog

<!-- jig:slot changelog-history -->
- **v1.4 (2026-11-06)** — a SYS family (SYS-1..3) makes the project's design-system doc a review rule: reuse a pattern's canonical component, document a new one, follow a design round and log a departure from its decided option. The design-review agent applies SYS-1 in both modes.
- **v1.3 (2026-07-27)** — COPY grew a readability floor (COPY-8..9) and a storytelling bar for stat/report surfaces (COPY-10..13). The design-review agent now extracts changed user-facing strings and reviews them as rendered prose.
- **v1.2 (2026-07-06)** — the review gate and pre-PR checklist moved to the `design-review` agent, which loads this file as its rulebook and also reviews Forge plans' end-to-end experience.
- **v1.1 (2026-07-03)** — single-file restructure: handbook, auto-rule and review skill merged into this one file.
<!-- /jig:slot -->
- **v1.0 (2026-07-02)** — initial: 13 sections, ~90 rules, ten non-negotiables, 13-item pre-PR checklist, hardened by an adversarial critic pass.