# Implementation Plan: Fixture — DoD lines off the grammar

**Slug**: valid | **Date**: 2026-10-08 | **Sizing**: Light

## Goal
A three-step plan whose Steps 2 and 3 can run in parallel.

## Definition of Done

> Format: `- [ ] kind: \`command\` [⇒ \`literal\` | @ \`spec path\`] — what it proves · step N`.

- [ ] presence: `test -f tool/README.md` — the tool exists · step 1
- [ ] value: `node tool/cli.mjs --format=verdict` ⇒ `TOOL_OK` — the tool runs · step 1
- [ ] spec: `npx vitest run tool/__tests__/parse.test.ts` @ `tool/__tests__/parse.test.ts` — parsing is pinned · step 2
- [ ] regression: `npx vitest run tool/__tests__` — the tool's suite stays green · step 3
- [ ] live: @ `e2e/smoke.spec.ts` — the page still loads · step 3
- [ ] human: A1 — a person reads the output once
- [ ] human: A1 — a person reads it · step 2
- [ ] guess: `true` — not a kind · step 1
- [ ] value: `node tool/cli.mjs` — no literal · step 1
- [ ] spec: `npx vitest run tool/__tests__/parse.test.ts` — no path · step 2
- [ ] live: `npx playwright test` @ `e2e/smoke.spec.ts` — live lines carry no command · step 3
- [ ] regression: `npm run lint` @ `tool/x.ts` — regression takes no path · step 3
- [ ] value: `true` ⇒ `x` — names a missing step · step 9
- value: `true` ⇒ `x` — no checkbox · step 1

## Phased steps
Headings are exactly `### Step N — Title`.

### Step 1 — Skeleton ✅ DONE (2026-10-08)
- **Objective**: create the tool.
- **Files**: `tool/cli.mjs` (🟢), `tool/README.md` (🟢), `package.json` (🟡 — a `tool` script; `docs/x.md` is only mentioned)
- **Depends on**: none
- **Verification**: `npx vitest run tool/__tests__/cli.test.ts`

### Step 2 — Parser
- **Objective**: parse input.
- **Files**: `tool/parse.mjs` (🟢), `tool/__tests__/{parse,grammar}.test.ts` (🟢),
  `tool/__tests__/fixtures/parse/*.md` (🟢)
- **Depends on**: Step 1
- **Attended follow-up**: A1

### Step 3 — Renderer
- **Objective**: render output.
- **Files**: `tool/render.mjs` (🟢), `tool/__tests__/fixtures/render/` (🟢), `package.json` (🟡 — shared with
  Step 1, which Step 3 depends on)
- **Depends on**: Step 1

## Attended follow-up (human)

### A1 — Read the output
- **What**: read it.
- **Verifies**: Step 2
- **Done when**: read.

### A2 — Standalone ops task
- **What**: rotate a key.
- **Verifies**: no step

## Open risks / assumptions
- none

```markdown
## Residuals
a fenced chapter heading is an example, not a chapter
```

## Escalations
- none

## Residuals
- **(→ Step 3)** nothing yet.

## Autonomous Decisions (taken during unattended implementation)

### Decision (Step 1) — a decision heading is not a step lookalike
- **Chosen**: A.
