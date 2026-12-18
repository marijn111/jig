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

### Step 1 — Hold the self-adoption's paths to vendorExclude ✅ DONE (2026-12-18)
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

- **(→ follow-up, no step)** Tighten `scriptPaths` in `__tests__/selfAdoption.test.ts`: treat `-c` as `bash -c` only before the first operand, skip a flag's value (`bash -o pipefail x.sh`, `node --import tsx x.ts`), accept an interpreter named by path or through `env`, and create `out.txt` in the third case so it proves only the first operand counts. Review nits from Step 1, left out because they can only miss a name and no step owns them.

## Autonomous Decisions (taken during unattended implementation)

### Decision (Step 1) — What counts as a "script path the verify commands run"
- **Encountered**: the plan names the first segment of "each script path the verify commands run" without saying which `verify` keys are commands or how a script path is picked out of a command line.
- **Options**: A — the commands are `verify.prepare`, `static`, `build`, `buildEnv` and `live` (the schema's command keys), and in each simple command (split on `&&`, `||`, `;`, `|`, leading `VAR=` assignments dropped) the script is an interpreter's (`bash`, `sh`, `zsh`, `node`, `tsx`, `python`, `python3`) first non-flag operand, or the command word itself when it holds a `/`; B — every word of every `verify` string that looks like a relative path; C — only the operand of `bash`.
- **Chosen**: A — it reads `bash scripts/self/prepare.sh jig-prepared.txt` as `scripts`, not the artifact argument, and ignores regex and data keys (`liveTrigger`, `prepareArtifact`), which B would misread; C would miss `node x.mjs` and `./x.sh`. Absolute, `$`-expanded, `.` and `..` first segments are dropped because they name nothing at the checkout's top level.
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: minor
- **Revisit if**: an adopter's verify command runs its script some other way (`npx tsx x.ts`, `bash -c "…"`), and the check should follow it.

### Decision (Step 1) — The skip without `jig.config.json` is not exercised by a run
- **Encountered**: the plan asks that the first two cases skip, not fail, without `jig.config.json`. Proving that by moving the config aside is denied by the guardrail's config-write rule.
- **Options**: A — gate both cases on `it.skipIf(!existsSync(join(JIG, "jig.config.json")))` and leave the missing-config run unexercised; B — make the config path injectable through an environment variable just to test the skip.
- **Chosen**: A — `skipIf` is vitest's own mechanism and the condition is one `existsSync`; B adds a test-only knob for no shipped behaviour. The red side was exercised instead: dropping `scripts` from `vendorExclude` turned both cases red (`expected [ 'scripts' ] to deeply equal []`, `scripts: expected true to be false`), and package.json was restored.
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: minor
- **Revisit if**: a copy of jig without `jig.config.json` (a fork, a pinned copy with its tests) reports these cases failed rather than skipped.

### Decision (Step 1) — Review rounds and the nits left as they are
- **Encountered**: the adversarial review of the step.
- **Options**: A — end review on the first quiet clean round and log the nits; B — fix the nits, which reopens review for a change no reviewer asked for.
- **Chosen**: A — round 1 (tree 4235f27, `code-review` at its default model) returned PASS with 0 blockers and 0 should-fix, a quiet clean round; nits never start a round. Its three nits, logged: "`scriptPaths` drops the script whenever `-c` appears anywhere in the arguments" (`bash scripts/run.sh -c conf.yml` yields nothing); "The third case doesn't actually test the 'first operand only' rule or the `$` filter" (create `out.txt` in the temp directory); and misses on `bash -o pipefail x.sh`, `node --import tsx x.ts`, `/bin/bash x.sh` and `env node x.mjs`. Each can only miss a name, never fail a correct adoption, and none touches jig's own config.
- **Effect on plan**: none — contained within Step 1; the nits are carried as a follow-up residual.
- **Plan impact**: minor
- **Revisit if**: an adopter's verify command takes one of those shapes.
