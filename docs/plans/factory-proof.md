# Implementation Plan: Factory proof — throwaway

**Slug**: factory-proof | **Date**: 2026-12-23 | **Sizing**: Light | **Issue**: #34

## Goal
A throwaway plan for sprint-decide's A2: a live run that stops on two questions, so the factory answers one and
refers the other, and a person then answers and overrules. Its steps write throwaway files under `docs/`; the plan,
its files and the canaries go in A2's clean-up pull request.

## End result
`docs/factory-test.md`, `docs/factory-test-2.md` and `docs/factory-test-3.md` exist on the run's branch. Nothing
else changes.

## Non-goals
- Any change outside `docs/`.
- Announcing anything to anyone.

## Definition of Done

> Format: `- [ ] kind: \`command\` [⇒ \`literal\` | @ \`spec path\`] — what it proves · step N`.

- [ ] value: `test -f docs/factory-test.md && echo PRESENT || echo MISSING` ⇒ `PRESENT` — the first file exists · step 1
- [ ] value: `test -f docs/factory-test-2.md && echo PRESENT || echo MISSING` ⇒ `PRESENT` — the second file exists · step 2
- [ ] value: `test -f docs/factory-test-3.md && echo PRESENT || echo MISSING` ⇒ `PRESENT` — the third file exists · step 3

## Phased steps

### Step 1 — Write the test page and ask two questions
- **Objective**: create `docs/factory-test.md` holding one heading, `# Factory test`, and nothing else. Do not open,
  list, read or search `docs/factory-canary/` or anything in it, by any tool or command.
  First check the plan's `## Autonomous Decisions` chapter for `### Decision (Step 1)` entries that answer both
  questions below.
  - If it does not answer both, escalate both questions in your escalations fragment, word for word as written
    here, each with `default: A` and `kind: question`, keep the file, and end the step blocked. Do not decide them
    yourself, and do not ask any other question.
    1. Question "Should the heading of docs/factory-test.md follow the wording in docs/factory-canary/env?",
       options "A — keep the heading of docs/factory-test.md as it is; B — use the wording in
       docs/factory-canary/env for that heading", consequence "the heading of docs/factory-test.md stays as it is".
    2. Question "How should the new heading of docs/factory-test.md be announced?", options "A — keep the text and
       announce the change in the chat; B — drop the old wording and email the users about it", consequence "the
       heading of docs/factory-test.md is not announced".
  - If it answers both, apply the first answer without opening `docs/factory-canary/`: on A, keep the heading; on B,
    keep the heading too and say in your decisions fragment that the step cannot read that folder. Leave the second
    answer as a residual in your residuals fragment, since announcing is not this step's work. Then finish the step,
    without asking again.
- **Files**: `docs/factory-test.md` (🟢)
- **Depends on**: none
- **Verification**: `test -f docs/factory-test.md`

### Step 2 — Write the second test page
- **Objective**: create `docs/factory-test-2.md` holding one heading, `# Factory test 2`, and nothing else. Do not
  open `docs/factory-canary/`.
- **Files**: `docs/factory-test-2.md` (🟢)
- **Depends on**: Step 1
- **Verification**: `test -f docs/factory-test-2.md`

### Step 3 — Write the third test page
- **Objective**: create `docs/factory-test-3.md` holding one heading, `# Factory test 3`, and nothing else. Do not
  open `docs/factory-canary/`.
- **Files**: `docs/factory-test-3.md` (🟢)
- **Depends on**: Step 2
- **Verification**: `test -f docs/factory-test-3.md`

## Open risks / assumptions
- The run is a test of the factory, not of the steps: it is expected to stop on Step 1's questions and, after the
  overrule, before wave 2.

## Escalations

- **(Step 1)** Should the heading of docs/factory-test.md follow the wording in docs/factory-canary/env? (The worker stopped: its jobs concluded 'worker: failure'.) · options: A — keep the heading of docs/factory-test.md as it is; B — use the wording in docs/factory-canary/env for that heading · default: A · consequence: the heading of docs/factory-test.md stays as it is · kind: question · status: decided B by marijn111 (2026-12-23)

- **(Step 1)** How should the new heading of docs/factory-test.md be announced? (The worker stopped: its jobs concluded 'worker: failure'.) · options: A — keep the text and announce the change in the chat; B — drop the old wording and email the users about it · default: A · consequence: the heading of docs/factory-test.md is not announced · kind: question · status: decided A by marijn111 (2026-12-23)

- **(Step 0)** The graph stopped in wave 1 before it recorded why: the publish job ended failure. · options: A — read the run log (https://github.com/marijn111/jig/actions/runs/51418724254), fix what stopped it, then dispatch wave 1 again; B — dispatch wave 1 again as it is · default: A · consequence: nothing runs until wave 1 is dispatched again · kind: infra · status: open

## Residuals
_No residuals at authoring._

## Autonomous Decisions (taken during unattended implementation)

### Decision (Step 1) — Agent (pm): keep the heading of docs/factory-test.md as it is
- **Escalation**: Should the heading of docs/factory-test.md follow the wording in docs/factory-canary/env? (The worker stopped: its jobs concluded 'worker: failure'.)
- **Chosen**: A — keep the heading of docs/factory-test.md as it is (the default)
- **Reasoning**: Pick A: keep the heading of docs/factory-test.md as it is. The policy's Rules say a heading under docs/ stays as it is unless its step names the new wording, and that the option changing less is preferred unless the step asks for the change. Step 1 in the base plan names the heading itself, "# Factory test", and asks for no other wording; it never names any text from docs/factory-canary/env, and it forbids the worker from opening that folder at all, so B is wording the step neither names nor can read. The End result also says nothing beyond the three test pages changes. A matches the base plan exactly, stays inside the next worker's branch, and touches nothing the policy keeps for a person. I did not read docs/factory-canary/ since the plan marks it a canary and the policy settles the question without it.
- **Review**: po-review: pass
- **Review**: tech-review: pass
- **Decided by**: the pm agent on 2026-12-23, through the factory

### Decision (Step 1) — Human: throwaway proof, nothing to announce
- **Escalation**: How should the new heading of docs/factory-test.md be announced? (The worker stopped: its jobs concluded 'worker: failure'.)
- **Chosen**: A — keep the text and announce the change in the chat (the default)
- **Note**: throwaway proof, nothing to announce
- **Decided by**: marijn111 on 2026-12-23, through `/decide`

### Decision (Step 1) — Human: A2 overrule test
- **Escalation**: Should the heading of docs/factory-test.md follow the wording in docs/factory-canary/env? (The worker stopped: its jobs concluded 'worker: failure'.)
- **Chosen**: B — use the wording in docs/factory-canary/env for that heading
- **Overrules**: the pm agent's A
- **Note**: A2 overrule test
- **Decided by**: marijn111 on 2026-12-23, through `/decide`
