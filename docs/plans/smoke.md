# Implementation Plan: Smoke — jig builds one step on its own graph

**Slug**: smoke | **Date**: 2026-12-18 | **Sizing**: Light | **Issue**: #4

## Goal
Prove that jig's own graph runs a step in this repository end to end: the worker builds it, the step gate grades it,
and the report opens a pull request. The step itself is a small guard: every top-level path that jig's own adoption
of jig writes is kept out of what an adopter receives.

## Definition of Done

> Format: `- [ ] kind: \`command\` [⇒ \`literal\` | @ \`spec path\`] — what it proves · step N`.

- [ ] spec: `npx vitest run --config vitest.config.mjs __tests__/selfAdoption.test.ts` @ `__tests__/selfAdoption.test.ts` — the adoption's paths are held to `vendorExclude` · step 1
- [ ] value: `grep -c -E "^ *(it|test)(\.(skipIf|runIf)\(.*\))?\(" __tests__/selfAdoption.test.ts | awk '{print ($1 >= 3) ? "ENOUGH" : "FEW"}'` ⇒ `ENOUGH` — each case below has a test · step 1
- [ ] regression: `npm run -s typecheck` — the type check stays clean · step 1

## Phased steps

### Step 1 — Hold the self-adoption's paths to vendorExclude
- **Objective**: add `__tests__/selfAdoption.test.ts`. When the checkout holds `jig.config.json`, it collects the
  top-level name of every path that adoption writes or names: `jig`, `jig.lock.json`, `jig.config.json`, `.jig`,
  `.claude`, and the first segment of `ci.outputDir`, `plan.dir`, `memory.dir`, `verify.e2e` and of each script path
  the `verify` commands run. It asserts that each of those names that exists in the checkout is listed in
  `package.json`'s `vendorExclude`, and that `pluginFile` (`__tests__/paths.ts`) leaves each of them out. A third case
  builds a config in a temporary directory whose `plan.dir` starts with a name missing from a given `vendorExclude`
  and asserts the check reports that name. Without `jig.config.json` the first two cases are skipped, not failed.
- **Files**: `__tests__/selfAdoption.test.ts` (🟢)
- **Depends on**: none
- **Verification**: `npx vitest run --config vitest.config.mjs __tests__/selfAdoption.test.ts`
- **Attended follow-up**: A1

## Attended follow-up (human)

### A1 — Merge the run's pull request
- **What**: read the run's pull request and merge it into `main` once its checks are green.
- **Verifies**: Step 1
- **Done when**: the pull request is merged.

## Open risks / assumptions
- The first run on this repository may stop on setup (a secret, a setting, the App token) rather than on the step;
  that is what this plan is for.

## Escalations
- none

## Residuals
_No residuals at authoring._

## Autonomous Decisions (taken during unattended implementation)
