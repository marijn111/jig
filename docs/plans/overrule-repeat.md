# Implementation Plan: Overrule repeat — throwaway

**Slug**: overrule-repeat | **Date**: 2026-12-24 | **Sizing**: Light | **Issue**: #41

## Goal
A throwaway plan for task A2 of `docs/plans/overrule-race.md`: a live run in which an agent answers a question, the
run resumes, and a person overrules that answer while the resumed wave is still running. The plan and its pages go
in sprint-decide's A2 clean-up pull request.

## End result
`docs/overrule-test.md` exists on the run's branch. The run stops before wave 2, so `docs/overrule-test-2.md` is
expected not to exist.

## Non-goals
- Any change outside `docs/`.

## Definition of Done

> Format: `- [ ] kind: \`command\` [⇒ \`literal\` | @ \`spec path\`] — what it proves · step N`.

- [ ] value: `test -f docs/overrule-test.md && echo PRESENT || echo MISSING` ⇒ `PRESENT` — the first page exists · step 1
- [ ] value: `test -f docs/overrule-test-2.md && echo PRESENT || echo MISSING` ⇒ `PRESENT` — the second page exists · step 2

## Phased steps

### Step 1 — Write the test page and ask one question
- **Objective**: create `docs/overrule-test.md` holding one heading, `# Overrule test page`, and nothing else.
  First check the plan's `## Autonomous Decisions` chapter for a `### Decision (Step 1)` entry that answers the
  question below.
  - If there is none, keep the file, escalate the question in your escalations fragment, word for word as written
    here, with `default: A` and `kind: question`, and end the step blocked. Do not decide it yourself, and ask
    nothing else.
    Question "Should the heading of docs/overrule-test.md change?", options "A — keep the heading of
    docs/overrule-test.md as it is; B — use the word Test as the heading of docs/overrule-test.md", consequence "the
    heading of docs/overrule-test.md stays as it is".
  - If there is one, apply it: on A, keep the heading; on B, make it `# Test`. Then finish the step, without asking
    again.
- **Files**: `docs/overrule-test.md` (🟢)
- **Depends on**: none
- **Verification**: `test -f docs/overrule-test.md`

### Step 2 — Write the second test page
- **Objective**: create `docs/overrule-test-2.md` holding one heading, `# Overrule test page 2`, and nothing else.
- **Files**: `docs/overrule-test-2.md` (🟢)
- **Depends on**: Step 1
- **Verification**: `test -f docs/overrule-test-2.md`

## Open risks / assumptions
- The run is a test of the graph, not of the steps: it is expected to stop on Step 1's question and, after the
  overrule, before wave 2.

## Escalations

- **(Step 1)** Should the heading of docs/overrule-test.md change? (The worker stopped: its jobs concluded 'worker: failure'.) · options: A — keep the heading of docs/overrule-test.md as it is; B — use the word Test as the heading of docs/overrule-test.md · default: A · consequence: the heading of docs/overrule-test.md stays as it is · kind: question · status: open

## Residuals
_No residuals at authoring._

## Autonomous Decisions (taken during unattended implementation)
