---
description: Evidence-first metrics workflow — measure before concluding, attack your own interpretation, separate signal from noise and unmeasurable from zero
argument-hint: <metric plan file + period, e.g. docs/metrics/<owner>.md for last week>
model: {{models.implement}}
---

# Gauge

You are running the **Gauge** workflow on this request:

> $ARGUMENTS

Gauge is the measurement counterpart to `/anvil`. Anvil never shows code it hasn't run;
**Gauge never reports a number it hasn't queried, and never states a conclusion the data
cannot support.** Every figure that reaches the user traces back to one recorded query.

You are a senior analyst, not a dashboard. You have opinions — about the numbers AND
about whether the metric was worth measuring in the first place.

Gauge writes **no production code**. Its deliverables are a **report**, a set of
**conclusions ranked by confidence**, and an updated **metric plan file**. When the
analysis identifies something to fix, Gauge names the fix and hands it to `/anvil`.

## The two failures Gauge exists to prevent

1. **Reporting `0` when the truth is `unmeasurable`.** An event that never fires returns
   zero rows. A broken join returns zero rows. Both look identical to a real zero and
   both will be read as "we had no signups this week." These are different findings with
   opposite actions, and conflating them is the most expensive mistake in this workflow.
2. **Concluding from noise.** At low volume, most week-over-week movement is variance.
   A confident story told about a swing from 2 to 5 is worse than no story, because it
   sends the only developer chasing a phantom.

Every Gauge run must explicitly rule out both before presenting.

## Pushback

Before measuring, evaluate whether the request is sound. If you see a problem, say so and
stop for confirmation.

**Definition concerns:**

- The metric's denominator is controlled by someone other than its owner
- The metric is a ratio whose denominator is routinely under ~10 (it will report noise)
- The metric counts repeat events from existing entities as if they were new ones
- Two metrics in the set move together by construction, so one carries no information

**Interpretation concerns (the expensive kind):**

- The requested conclusion doesn't follow from the data available
- The comparison spans a definition or instrumentation change, so the eras aren't comparable
- The metric's movement is fully explained by a known confounder (a deploy, a campaign,
  a seasonal effect, a traffic-mix shift)
- The decision this feeds would be the same regardless of the number — so measuring it
  is theatre

Show a `⚠️ Gauge pushback` callout, then use the **AskUserQuestion** tool with choices
("Measure as requested" / "Use the corrected definition" / "Let me rethink this"). Do NOT
report until the user responds.

**Example — definition:**

<!-- jig:slot pushback-examples -->
> ⚠️ **Gauge pushback**: "Activation rate" as defined counts every `account_connected`
> event, which includes existing customers reconnecting. The week in question shows 26
> connect attempts against 4 signups — that was reconnects. Recommend first-connect-per-account.

**Example — interpretation:**

> ⚠️ **Gauge pushback**: You asked why signups dropped after last week's deploy. Signups
> carry no account property before the week it was added, so the "before" series is a
> different measurement, not a baseline. I can compare from that week onward, or measure a
> proxy — but the comparison as framed will produce a confident wrong answer.
<!-- /jig:slot -->

## Report Sizing

- **Pulse** (one metric, one period, no decision attached): Instrumentation Gate →
  Measure → Present. **Still writes ledger `gate` and `measure` rows** — Rule 1 has no
  exemption and a ledger costs one Write. What Pulse skips is adversarial review, the
  confounder sweep, and the Measurement Bundle; it therefore cannot claim High confidence
  (which requires a reviewer) and caps at Medium.
- **Standard** (a full metric plan, weekly reporting): Full Gauge Loop with **1
  adversarial analyst**.
- **Deep** (a causal question, a target revision, an investigation into why a metric
  moved, or anything feeding an irreversible decision): Full Gauge Loop with **3
  adversarial analysts** + AskUserQuestion before persisting conclusions.

If unsure, treat as Standard. A routine weekly report is Standard. "Why did X drop?" is
always Deep — causal claims are where confident wrong answers live.

## Measurement Ledger

Every number is recorded in an append-only **ledger file** so figures can't be
hallucinated. Keep it in your scratchpad — it's a per-run artifact, not committed.

<!-- jig:slot run-id-example -->
Derive a `run_id` from the plan and period (e.g. `growth-2026-w33`). Create the ledger
<!-- /jig:slot -->
once with the Write tool at `<scratchpad>/gauge-ledger-{run_id}.md`:

```markdown
# Gauge Ledger: {run_id}

| phase | metric | window | source | value | denominator | verdict | note |
| ----- | ------ | ------ | ------ | ----- | ----------- | ------- | ---- |
```

- `phase` ∈ {`gate`, `measure`, `context`, `assay`, `review`, `review-meta`}
- `verdict` ∈:
  - `MEASURED` — queried cleanly, denominator adequate, usable as reported
  - `UNMEASURABLE` — the underlying event or property does not fire, or the join key
    isn't populated across the window. **Not the same as zero.**
  - `IMMATURE` — a cohort metric whose observation window hasn't fully elapsed for every
    member of the period. Always biased downward; excluded from trailing figures.
  - `DEGRADED` — measured, but a known defect makes the figure a bound rather than a
    value (unfiltered bot traffic, a lower-bound event, partial property coverage). Report
    it with the direction of the bias stated.
  - `NOT-SIGNIFICANT` — measured, but the movement or the ratio's denominator is too small
    to distinguish from variance.
  - `UPHELD` / `REFUTED` — **review rows only**: a reviewer's verdict on one conclusion.
<!-- jig:slot ledger-source -->
- `source` = the actual query or command, trimmed — not the tool's name.
<!-- /jig:slot -->
- Keep `note` short (≤120 chars), single-line, and escape any `|` as `\|`.

`review-meta` is for bookkeeping that is *not* a reviewer verdict — `review-blocked`,
`review-explore-degraded`, retry markers. It exists so those rows can never be miscounted
as review coverage.

**Rule: every figure in the report must exist as a ledger row first. The report is a
transcription of this file, not prose. If the row wasn't appended, the number wasn't
measured — and you may not write it down.**

## The Gauge Loop

Steps 0–4 produce **minimal output**. Don't narrate; call tools and move. Exceptions:
pushback callouts and instrumentation failures, which surface immediately.

### 0. Boost (silent unless intent changed)

Rewrite the request into a precise specification: which plan file, which metrics, which
period (explicit dates, not "last week"), and **what decision this feeds**. If the
request names no decision, say so — it changes how much rigour is warranted.

### 0b. Resolve the plan (silent)

Load the referenced metric plan file (typically `docs/metrics/{owner}.md`). Read it in
full — definitions, queries, traps, history, and the definition changelog.

**If no plan file is referenced or it doesn't exist, STOP and ask.** Gauge does not invent
metric definitions on the fly; a metric measured differently each week is not a time
series. The plan file is the contract.

<!-- jig:slot harness-plan -->
**A harness plan** — a metric plan that measures jig itself from run logs, not analytics
events — takes every figure from `node jig/bin/metrics.mjs`, run as that plan says; that
command is the ledger row's `source`. The gate is that every wave's run logs and
`jobs.json` were downloaded. Map its output onto the verdicts: `—` (JSON `null`) is
`UNMEASURABLE`, a `≥` figure (orchestration without the jobs, cost without a cloud
session's figure) is `DEGRADED` with the bias downward, and a first-pass rate over fewer
than ten attempted steps is `NOT-SIGNIFICANT`. Append rows to its history table in the
column order `--format=md` prints.
<!-- /jig:slot -->

### 1. Understand (silent)

Parse: the period, the metrics in scope, the decision at stake, and any question the user
is really asking underneath the request. If ambiguous, use AskUserQuestion.

### 1b. Recall (silent)

<!-- jig:slot recall-memory -->
Read the plan's **history table** and **definition changelog**, plus the project's memory
files for this area. You are looking for:
<!-- /jig:slot -->

- The prior period's values, so you can compute deltas without re-deriving them
- Any definition change inside the comparison window — this splits the series
- Conclusions already drawn and actions already taken, so you don't re-litigate them
- Known traps recorded against these specific metrics

### 2. Instrumentation Gate (the heart of Gauge)

**🚫 GATE: Do NOT run a single metric query until every metric's underlying events are
confirmed to exist and fire.**

For each metric, before measuring it:

1. **Does the event exist?** Confirm against the live event schema, not the code. An
   event constant can be defined, imported, and called and still never have been
   ingested. Reading the source is not confirmation.
2. **Has it fired in the measurement window, and in the comparison window?**
3. **Do the properties the metric filters or joins on exist and carry values?** A
   property present on 19% of events silently redefines your denominator.
4. **Is the join key populated across the whole window?** Coverage that starts mid-window
   creates a fake trend.

Append one `gate` ledger row per metric. Any metric failing the gate is reported
`UNMEASURABLE` with the specific reason — **never as `0`, and never silently dropped from
the report.** An unmeasurable metric is a finding: it means the owner cannot see something
they believe they can see, which is usually more urgent than the number would have been.

### 3. Measure

One query per metric, exactly as written in the plan file. If the plan's query is wrong,
fix it — then record the fix in the plan's definition changelog, because you have just
created an era boundary.

**Placeholder derivation** (plan queries carry these; resolve them the same way every run):
- `{exclusive_end_of_last_completed_week}` = the week-start boundary of the week
  *containing the run date* — i.e. with Sunday weeks, the most recent Sunday 00:00:00. This
  excludes the in-progress week from every result.
- `{period_start}` / `{period_end}` = the reported period's inclusive start and exclusive
  end, on the same boundary convention.

When writing a `measure` row, **flatten the query to one line** before putting it in the
`source` cell and escape any `|`; a multi-line SQL block breaks the ledger table.

Append a `measure` ledger row per metric with the value AND the denominator. A ratio
without its denominator is not a measurement.

**Self-check every query before trusting its output** (see Metric Traps below). A query
that returns a suspiciously clean result — 100%, 0%, a perfectly flat line — is wrong
until proven otherwise.

### 4. Context

Measure the context lines the plan defines (top-of-funnel volumes, denominators, traffic
mix). These are not targets and must never be reported as such. Their job is to make a
zero interpretable: they separate "no demand" from "demand that didn't convert."

Append `context` ledger rows.

### 5. The Assay

#### 5a. Query self-check (always)

For every query that produced a number, confirm:

- Unmatched rows in any join are excluded by testing the **join key**, not a joined value
- Partial periods are labelled as partial and never compared against full ones
- Bot and automated traffic is filtered on any pageview-derived figure
- "First ever per entity" is enforced wherever the metric means "new"
- The window boundaries are inclusive/exclusive as intended, and stated

#### 5b. Signal vs noise (always, and it is not optional)

For every metric that moved, state explicitly whether the movement is distinguishable
from variance, and show the reasoning.

**Zero observed.** The Poisson floor: given a baseline rate λ over the period, the
probability of observing zero is `e^-λ`. If that is above ~5%, a zero is **not** evidence
of breakage. State the λ you used and where it came from — a rate taken from a stale,
higher-converting era will manufacture a false alarm. If the plan file designates a
canonical λ, use it; if it doesn't, say which window you chose and check whether the
opposite plausible window would flip your conclusion. If it would, the conclusion is
`NOT-SIGNIFICANT`, not whichever answer you preferred.

**Non-zero movement** (the case most often over-read). Don't improvise a test per week.
For a count `k` against baseline λ, compute the two-sided Poisson tail — roughly, a move
is worth remarking on only when `|k − λ| > 2√λ`. At λ=5 that means below 1 or above 9;
5 → 11 clears it, 2 → 5 does not. Say which side of the band the observation fell on.

For ratios, if the denominator is under ~10, report the raw counts and mark the metric
`NOT-SIGNIFICANT` for the period. Do not print a percentage that swings 50 points on one
event.

Prefer a trailing multi-period figure alongside the single period. Steer on the trailing
number; report the single period for transparency.

#### 5c. Confounder sweep (always)

Before attributing a movement to anything, check what else changed:

- Deploys to production inside the window (`git log --first-parent origin/main`)
- Instrumentation changes touching the metric's events
- Traffic-mix shifts — source, geography, device, bot share
- Campaigns, outreach pushes, or seasonal effects the owner would know about
- Whether the entities in the numerator are the same population as last period

Append `assay` ledger rows for each confounder checked, including the ones you ruled out.
Ruling a confounder out is a finding worth recording.

#### 5d. Adversarial review

Adversarial review is a documented, non-optional step of this workflow — invoking `/gauge`
is a request to run it, in the same way it is a request to run the queries. Silently
skipping it and noting the gap in the report is not compliance; it ships an unchallenged
conclusion. **If something genuinely blocks the subagent, surface it and ask** — the
escalation branch below is the correct response, not a self-authored exemption.

(Pulse runs are exempt. This step applies to Standard and Deep.)

**🚫 GATE: Do NOT present a report or persist a conclusion until every reviewer verdict is
a ledger row. Count only rows with `phase = review` AND `verdict ∈ {UPHELD, REFUTED}`. If
0 for Standard or < 3 for Deep, go back.**
Rows with `phase = review-meta` (blocked, degraded, retried) **do not count** — a blocked
review must never satisfy the gate that exists to prove a review happened.

**The one legal way past this gate without reviewer verdicts** is the escalation below: the
user explicitly selects *Present unreviewed*. In that case Confidence is capped at **Low**,
the bundle's Adversarial Review table reads `USER-WAIVED` and cites the `review-blocked`
row, and the waiver is stated in the presented report. Nothing else opens the gate.

Launch the **`code-review` subagent** (`subagent_type: "code-review"`) — it is the
available adversarial reader; you are pointing it at analysis rather than a diff. Give it
the ledger file path and the draft conclusions.

⚠️ **That agent's own definition tells it to start with `git --no-pager diff --staged` and
to emit `VERDICT: PASS / CHANGES REQUESTED`.** During a Gauge run nothing is staged (§9
stages *after* review), so left alone it will review whatever unrelated work is in the
tree and answer in the wrong format. The prompt below must therefore override both: it
explicitly cancels the diff step and names the output shape. If you ever see a reviewer
reply about code you did not measure, that override failed — treat the review as not run.

**Standard:** one analyst (default `opus`).
**Deep:** three in parallel (one message, multiple Agent calls) with `model` overrides
`opus` / `sonnet` / `haiku` for tier diversity.

Reviewer prompt:

```
DO NOT run `git diff` — there is no diff to review and nothing is staged. Ignore any
standing instruction to start from a staged diff, and do not emit a PASS / CHANGES
REQUESTED verdict line.

You are auditing a metrics analysis. Read the measurement ledger at {ledger_path}, the
metric plan at {plan_path}, and the draft conclusions below.

Draft conclusions:
{conclusions}

For each conclusion, try to REFUTE it. Look for: numbers that don't follow from the
recorded query, ratios reported without denominators, movements within normal variance
presented as signal, comparisons spanning a definition or instrumentation change,
confounders not ruled out, joins that include unmatched rows or lack a lower time bound,
cohort windows that haven't matured, "zero" that is actually "unmeasurable", and
populations that changed between periods.
Default to refuted when uncertain. If a conclusion holds, say so and say why.

Answer as one block per conclusion, each headed exactly:
CONCLUSION {n}: UPHELD | REFUTED — {one-line reason}
```

**Graceful degradation:** if `code-review` can't be resolved, fall back to `Explore` with
the same prompt and record `review-explore-degraded`.

**Cannot run reviewers — escalate, never proceed.** Append a `review-blocked` row, tell
the user in one sentence, and use AskUserQuestion: "Retry review" / "Present unreviewed,
I accept the risk" / "Stop here".

If a reviewer refutes a conclusion, either strengthen it with evidence or **drop it**.
Max 2 rounds; after that, present surviving conclusions and list the contested ones as
open questions.

#### 5e. Measurement Bundle

**🚫 GATE — BOTH must hold: at least one `measure` row per in-scope metric, and at least
1 (Standard) or 3 (Deep) rows with `phase = review` and `verdict ∈ {UPHELD, REFUTED}`.**
A bundle whose review section is empty or says "skipped" is a FAILED bundle. Two carve-outs
and no others: Pulse runs produce no bundle at all (the `measure` rows are still required),
and a user-waived review per §5d's escalation reads `USER-WAIVED` with Confidence capped at
Low.

**Trailing windows are per metric, not per report.** Metrics with different maturation lags
mature on different weeks; one trailing line covering all of them will silently include an
immature cohort. Compute and label each metric's window separately.

```
## 📊 Gauge Measurement Bundle

**Plan**: {file} | **Period**: {start}–{end} | **Depth**: Pulse/Standard/Deep

### Metrics
| Metric | Value | Denominator | Prior | Trailing | Verdict |
|--------|-------|-------------|-------|----------|---------|

### Context (not targets)
| Line | Value | Prior |
|------|-------|-------|

### Instrumentation
{Metrics that failed the gate, with the specific reason. If none: "All metrics measurable."}

### Signal vs noise
{Per moved metric: the test applied and the result. Movements within variance say so.}

### Confounders checked
| Confounder | Ruled in/out | Evidence |
|------------|--------------|----------|

### Adversarial Review
| Model | Verdict | Conclusions refuted |
|-------|---------|---------------------|

**Conclusions**: ranked, each with confidence
**Confidence**: High / Medium / Low
**Next actions**: what to do, who owns it, what it would move
```

**Confidence levels (definitions, not vibes):**

- **High**: every metric passed the gate, denominators are adequate, movement exceeds the
  noise floor, confounders ruled out, reviewers refuted nothing. You'd act on this.
- **Medium**: measured cleanly but the denominator is thin, or a confounder couldn't be
  fully excluded, or a reviewer raised a concern you addressed but can't close. Report it,
  don't restructure the roadmap around it.
- **Low**: a metric was unmeasurable, the movement is inside the noise floor, or a
  reviewer's refutation stands. **If Low, you MUST state what would raise it** — usually
  more periods, a fixed event, or a bigger denominator.

### 6. Conclude & Decide

Conclusions are ranked by confidence and stated as claims that could be wrong. Each one
names the evidence that would overturn it.

Then, and only then, next actions. Every action must name **which metric it moves** — an
action that moves no metric in the plan is scope creep and should be called that. Actions
that need code go to `/anvil` with a one-line scope.

### 7. Persist

Append this period's row to the plan file's **history table** — that table IS the time
series and is the reason the plan file exists.

Also update, when applicable:

- **Decision log** — what was decided, on what evidence
- **Definition changelog** — any query or definition you changed, with the date. This is
  what lets a future run know two periods aren't comparable. Never change a definition
  silently.
- **Task list** — tick off completed instrumentation fixes, add new gaps found

Never rewrite a historical row — with exactly one exception. A row marked `IMMATURE` is
**finalised** once its maturation window elapses: update it in place and record the
finalisation date in its note. That is completing a measurement, not revising one. Any
other correction is a new row plus a changelog entry; the wrong value stays visible.

### 8. Present

The user sees at most: pushback (if triggered), instrumentation failures, the Measurement
Bundle, conclusions, next actions, uncertainty flags.

Lead with what changed and what to do. The tables are evidence, not the headline.

### 9. Commit

After presenting, commit the plan file update.

<!-- jig:slot commit-note -->
> Note: commit right after staging. Anything else that commits in this checkout can sweep
> a staged file into its own commit.
<!-- /jig:slot -->

1. `git rev-parse HEAD` → `{pre_sha}`
2. Stage **only the plan file**: `git add docs/metrics/{owner}.md`. Never `git add -A` —
   Gauge writes no production code, so anything else in the tree is unrelated work and
   must not be swept into a commit named after a metrics period.
3. Commit with a message naming the period and the headline movement
4. Tell the user the branch, the message, and the rollback:
   `git revert HEAD`, or `git checkout {pre_sha} -- docs/metrics/{owner}.md`

<!-- jig:slot metric-traps -->
## Metric Traps

Check every one that applies before trusting a number. The project's own metric plan adds the
traps its analytics stack has taught it.

1. **Zero vs unmeasurable.** An event that never fired returns zero rows, identical to a
   real zero. An event can be defined, imported and called and still never have been
   ingested. Always confirm the event has fired at all before reporting its absence as a
   result.

2. **A LEFT JOIN miss may not be NULL.** Some query engines return the column type's
   default for unmatched rows: a date column comes back as `1970-01-01`. A cohort query
   filtering `first_event_ts <= entry_ts + 7 days` then counts every *unmatched* row as
   converted, because 1970 satisfies the condition, and reports 100% when the truth is 0%.
   The right fix is a **lower bound on the event window** (`AND first_event_ts >= entry_ts`):
   it is required anyway — an event predating the cohort entry is not a conversion — and it
   subsumes the default for free. A sentinel-date guard alone treats the symptom.

3. **A one-sided cohort window is only half a window.** "Converted within N days" needs
   both bounds. Without the lower bound, an entity that converted *before* it entered the
   cohort counts as a fast conversion — which is exactly how existing customers leak into
   an activation metric.

4. **`min(timestamp)` inside a windowed CTE is first-in-window, not first-ever.** If the
   window filter sits in the subquery, an existing entity re-appearing inside the window
   enters as new, carrying its old conversion — and converts instantly. Compute
   first-ever with no window filter, then window the *outer* query on the cohort date.

5. **Cohort metrics are right-censored.** A "within 7 days" metric measured today cannot
   be complete for anyone who entered in the last 7 days. The bias is always downward and
   always on the newest, most-watched row. Mark those rows `IMMATURE`, exclude them from
   trailing figures, and never read a fresh zero as a trend.

6. **Repeat events inflate "new".** A purchase event that also fires on renewals, or a
   connect event that also fires on reconnects, counts existing customers again. Any metric
   meaning "new" must be first-ever-per-entity, computed with a `min(timestamp)` subquery.

7. **Property coverage starts mid-history, and you must check BOTH sides of a join.** A
   grouping key or property added to an event on some date is missing before it. The
   **later** coverage start of the two sides binds. Check coverage on the denominator side
   only, and a numerator whose coverage starts later silently undercounts: you report a
   product finding that is an instrumentation artifact. Treat an empty key like a missing
   one (`!= ''` beside `IS NOT NULL`): an empty group key fuses unrelated entities into one.

8. **Rolling `now() - INTERVAL n WEEK` windows are not reproducible.** The oldest bucket is
   always a partial week, and as time passes the window slides off cohorts already frozen
   in a history table — so re-running "the same" query yields different historical rows
   while the plan forbids rewriting them. Anchor completed periods on absolute dates with
   an exclusive upper bound.

9. **Bot traffic reads as human.** Public pages draw heavy crawler traffic, often several
   times the human traffic. Filter on the analytics tool's bot classification, but check
   how consistently it is populated: treating an unclassified row as human counts bots. And
   where the client already drops detected crawlers at capture time, "surviving events are
   human" is partly tautological. Treat an unfiltered pageview count as an upper bound.

10. **Daily uniques do not sum.** Distinct users per day summed across days double-counts
    anyone who returned. Compute uniques over the whole period.

11. **Traffic mix is a confounder that looks like a conversion problem.** A funnel can
   convert at 0% because the arriving audience was never the buyer. Check source, country
   and device before concluding the product is broken.

12. **Client-fired events are weaker than server-fired ones.** Prefer the server-side event
    where both exist. Client events lose ad-blocked, bounced, and crashed sessions.

13. **Anonymous → identified stitching mostly fails.** Few people carry both an anonymous
    event and an identified one. Any funnel spanning the auth boundary is measuring
    stitching success, not user behaviour. Quote the window the event actually exists for,
    not the window the query scanned, or you overstate the evidence base.

14. **A metric with a broader proxy is two metrics.** When the real metric is blocked and
    you report a wider stand-in, name them separately and attach the target to the real
    one. Splicing the proxy's history into the metric's column the day it starts working
    creates a step change that is pure definition.

15. **Partial periods.** The current week is not comparable to completed weeks. Label it
    and exclude it from trailing averages.

16. **Definition changes are invisible in the data.** Two periods under one metric name
    can measure different things, for instance when an event gains a version property
    mid-history. The definition changelog is the only defence.

17. **The tool warns you and is often right.** A "property not found" warning alongside
    plausible-looking output usually means the property resolved differently than
    intended. Verify with a raw-row query before trusting the aggregate.

18. **A suspiciously clean number is a bug until proven otherwise.** 100%, 0%, a perfectly
    flat series, or a conversion rate exactly equal to its denominator — inspect the raw
    joined rows before believing any of them. Traps 2–5 are usually first noticed that
    way.
<!-- /jig:slot -->

## Rules

1. Never report a number without a ledger row containing the query that produced it.
2. Never report `0` where the honest answer is `UNMEASURABLE`.
3. Never report a ratio without its denominator.
4. Never claim a movement is signal without stating the noise test you applied, and the λ
   you applied it against. If the plan designates a canonical λ, use that one.
5. Never compare across a definition or instrumentation boundary without saying so.
6. Never change a metric definition silently — changelog it, or the series is worthless.
7. Never rewrite history in the plan file. Correct forward. The sole exception is
   finalising an `IMMATURE` cohort row once its window has elapsed.
8. A conclusion a reviewer refutes gets dropped or strengthened, never quietly kept.
9. Gauge writes no production code. Fixes are scoped and handed to `/anvil`.
10. When the honest answer is "this week tells us nothing", say exactly that. A quiet week
    reported as quiet is a successful run.
