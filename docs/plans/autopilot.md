# Implementation Plan: Autopilot — the graph recovers from its common stops on its own

**Slug**: autopilot | **Date**: 2026-12-18 | **Sizing**: Deep | **Issue**: #7 | **Confidence**: Medium

## Goal
A plan runs from dispatch to a green pull request without a person, unless it meets a real question. Today four
mechanical stops each need a person: a worker that hits a usage limit, a worker whose runner died, a merge conflict
where two parallel steps only added lines, and the dispatch of a plan once its pull request merges. Each stop
becomes either automatic or a precisely classified escalation. This is release 1 of the agent-factory programme
(Mirava-B-V/mirava-app `docs/plans/agent-factory.md`, work packages W1 to W7).

## End result
- A worker that hits a usage limit waits in its job and resumes the same session when the reset falls within the
  job's remaining time, at most twice and at most three hours each. Otherwise the step ends `limited`, and integrate
  escalates it with the reset time and `kind: infra`.
- A wave whose worker died with its runner (no record, no fragment, and the job log's last lines carry the runner's
  shutdown message) is re-dispatched, at most twice. A retried wave pushes what merged, re-dispatches itself and does
  nothing else: it grades nothing, posts no question and opens no pull request. A third death escalates as today.
- A merge conflict where every conflicted hunk adds lines on both sides over an existing base, in a text file that is
  not protected, generated or a lockfile, is union-merged by integrate. The union is named in the merge commit and the
  run's notes, and the grade then runs on the merged tree as for any merge.
- Every escalation line may carry `kind: infra | conflict | dod-red | question`, between `consequence` and `see`.
  integrate's own escalations always carry one, and a worker's question is always `question`.
- A source template may open with `# jig:requires <key>`; `sync-jig` skips it while that key is absent, null or
  `false`.
- A project that sets `ci.autoDispatch: true` gets a workflow that starts the graph when a pull request that only adds
  one new plan merges into its base branch. An edit to an existing plan is dispatched by a person, as today. It starts nothing while the repository variable
  `JIG_PAUSE` is set to any value.

## Non-goals
- Resuming after a reset that does not fit the job. The step stops `limited`; a scheduler that resumes after the
  reset belongs to the sprint runner (R2).
- Any model-session conflict resolver, and any per-session path allowlist in the guardrail. A conflict that is not
  additions-only escalates as today.
- Retrying a step that timed out, was cancelled, stopped with a record, or died alongside another escalation in the
  same wave.
- Rendering these templates into an adopter. An adopter gets them with its next `jig:update`, attended there.

## Current state (verified)
- The driver treats a usage limit as a hard failure. `is_transient` matches only the result text against a regex
  (`driver/anvil-orchestrate-ci.sh:653`). A limit result matches nothing, so `run_resilient` returns 2 (`:688-689`)
  and the step dies (`:843`) with no record. Records are written by `bin/step-gate.mjs:322` (with a
  `termination`) and `bin/dod-stop-gate.mjs:167` (without one). Retries are capped at two with a
  20-second clamp (`:129`, `:246`). The driver has no deadline of its own; the worker job's `timeout-minutes` is 350
  (`ci/anvil-step.yml:59`).
- The measured limit result (Mirava-B-V/mirava-app runs 47111100981 and 38280010124) is one JSON object with
  `"type":"result"`, `"subtype":"success"`, `"is_error":true`, `"api_error_status":429`,
  `"api_error":"usage_limit_reached"`, `"terminal_reason":"api_error"`, a `session_id`, and
  `"result":"You've hit your weekly limit · resets 1am (UTC)"` (or `session limit · resets 5:10pm (UTC)`); the
  process exits 1. A limit hit on the first request carries `num_turns` 1 and `total_cost_usd` 0.
- integrate reads a step's record from `dod/step-<N>.json` and its `termination.decision` (`bin/integrate.mjs:124-141`).
  A decision other than `done` is already reported as "its record's termination decision is …" (`:139`), and the
  report skips non-`done` records (`bin/report.mjs:228-246`).
- integrate knows two verdicts. Its job's check accepts only `0:INTEGRATED|1:ESCALATED` (`ci/anvil-graph.yml:402`).
  Its CLI treats only `--no-fetch` and `--no-grade` as flags without a value (`bin/integrate.mjs:644`). A step that
  did not finish escalates with option A "read the worker's run log and its `anvil-step-N` artifact"
  (`bin/integrate.mjs:486`), even when no artifact exists.
- A runner shutdown leaves the worker job concluded `failure`, no `anvil-step-<N>` artifact, a job annotation that
  says only "The operation was canceled.", and a job log ending with:
  `##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.`
  then `##[error]The operation was canceled.` (Mirava jobs 144962565100 and 143889867916). The integrate job has
  `actions: read` (`ci/anvil-graph.yml:296-298`) and reads only each job's name and conclusion today.
- The graph's gates: the grade job runs when integrate succeeded (`:424`); publish runs when integrate succeeded
  (`:499`); one publish step escalates what the grade found and holds the only push of the integration branch
  (`:552-586`, push at `:585`, `graded` at `:586`); then the grade dispatch (`:589`), the next-wave dispatch (`:603`)
  and "Stop on an escalation" (`:618`); design capture (`:628`); the report job (`:714`), which turns a failed publish
  with no open escalation into a Step 0 "the graph stopped" entry (`:913-916`); and the last-wave grade (`:1029`).
  publish has no job-level outputs. `integrate.mjs escalate` returns only INTEGRATED or ESCALATED, and turns a missing
  grade into a "did not finish" escalation (`bin/integrate.mjs:617-637`).
- integrate already union-merges conflicts in memory paths with `git merge-file --union` (`unionResolve`,
  `bin/integrate.mjs:156-190`). `mergeStep` (`:208-221`) serves both worker merges (`:525-533`) and the base merge
  (`:383`). A conflict outside memory paths aborts and escalates.
- `escalationEntry` (`bin/integrate.mjs:223-225`) has 14 call sites: 12 integrate-authored (407, 412, 459, 485, 494,
  503, 520, 529, 539, 553, 576, 627) and two that rebuild a worker's question (290 `checkedEscalations`, 304
  `workerEscalations`). The parser peels `["status", "see", "consequence", "default", "options"]` from the end of the
  line (`bin/decide.mjs:34`); a ` · kind: x` field today lands inside `consequence`.
- `sync-jig` renders every `ci/*.yml` (`bin/sync-jig.mjs:306-313`) and removes a rendered file whose template no
  longer renders, through its manifest. Its `{{#if}}` keeps a block whose value is `false` (`:123-128`). config-check
  has no boolean type; `ci.awsEnvironment` is the optional, nullable precedent with a `DEFAULTS` null
  (`bin/config-check.mjs:67`).
- `ci/dod-checks.yml:211-241` already pins `jig.config.json` and `jig/bin` from the pull request's pre-merge base with
  `git show` and `git archive`, so a pull request cannot change the code that judges it.
- In this repository the workflows render from the pinned `jig/ci`, not from `ci/`. A step may edit `ci/*.yml`; the
  guardrail protects `.github/workflows/**` (`bin/guardrail.mjs:716`) and `jig/**`.
- Each new bin must satisfy `__tests__/entrypoints.test.ts`: listed exactly in `package.json` `bin`, the
  `invokedPath` main guard, and a non-zero exit with stderr starting `<name>: ` on an unknown flag.

## Approach & key decisions
1. **Limits: wait if it fits, else stop.** The driver reads `api_error`. On `usage_limit_reached` a pure bin parses
   `resets <h>[:<mm>]<am|pm> (<TZ>)` exactly; a message with a date, a weekday or another shape gives no reset. The
   driver waits when the reset plus a 30-minute margin falls inside the job's deadline and the wait is at most three
   hours, at most twice per step, with an interruptible sleep. It then resumes the same session, or re-runs the
   initial prompt when the limited session never got a turn. Otherwise the step ends `limited` with a record. Waited
   time is recorded and kept out of the plumbing share. (Decided by Marijn, 2026-12-18.)
2. **A retry is only for a runner death, alone.** `infra` needs every sign: the worker job concluded `failure`, no
   record, no worker fragment, and the runner's shutdown line in the last 40 lines of the job log. The programme
   named the job's annotations; they carry only "The operation was canceled.", so the log is read instead, and a log
   that cannot be read classes `unknown`. A wave returns `RETRY` only when every unfinished step is `infra` and the run
   raised no other escalation or question. A `limited` step is never retried: an immediate retry meets the same limit.
3. **Retry is opt-in from the template.** integrate returns `RETRY` only with `--retry`. A run resumed through the
   decision relay uses `main`'s template and the base's bins, so without the flag a bin behaves as today. The retry
   budget is per dispatch chain: a person's re-dispatch starts at attempt 0.
4. **Conflicts: deterministic union, additions only.** A conflicted file qualifies when its base blob exists (not
   add/add), it is a regular text file (not binary, not a symlink, no mode change), it is not protected by the
   guardrail's `protectedRule`, not under a directory memory union refuses, not generated, not the plan, not JSON and
   not a lockfile, and every conflict block in `git merge-file --diff3` output has an empty base section and no line
   with a letter or digit common to both sides. Only worker merges use it, never the base merge. (Decided by Marijn,
   2026-12-18, instead of a model-session resolver.)
5. **`kind` is optional on the line and decided by integrate.** integrate sets it on its own escalations; a worker's
   question is always `question`, whatever the worker wrote. The parser accepts only the four values.
6. **Optional templates by marker, not `{{#if}}`.** `{{#if}}` keeps `false`; the marker skips undefined, null and
   `false`, and config-check requires the marker's key to name an adapter.
7. **A plan-only pull request is judged by the base's code.** The plan-merged workflow pins `jig/bin` and the config
   from the pull request's pre-merge base, as `dod-checks` does. It does not reuse `ci.docsOnly`, which a project may
   set wider than its plans directory.

## Definition of Done

> Format: `- [ ] kind: \`command\` [⇒ \`literal\` | @ \`spec path\`] — what it proves · step N`.

- [ ] spec: `npx vitest run --config vitest.config.mjs __tests__/escalationKind.test.ts` @ `__tests__/escalationKind.test.ts` — kind is parsed, written, folded, rendered and survives decide · step 1
- [ ] value: `node --input-type=module -e "import {parseEntryText} from './bin/decide.mjs'; console.log(parseEntryText('Q? · options: A — a; B — b · default: A · consequence: c · kind: infra · see: docs/x.md · status: open').kind)"` ⇒ `infra` — the parser peels kind between consequence and see · step 1
- [ ] value: `node --input-type=module -e "import {parseEntryText} from './bin/decide.mjs'; const ok=parseEntryText('Q? · options: A — a · default: A · consequence: c · kind: dod-red · status: open'); const bad=parseEntryText('Q? · options: A — a · default: A · consequence: c · kind: whatever · status: open'); console.log(ok.kind + '|' + String(bad.kind) + '|' + bad.consequence)"` ⇒ `dod-red|undefined|c · kind: whatever` — a known kind is read and an unknown one stays in the consequence · step 1
- [ ] spec: `npx vitest run --config vitest.config.mjs __tests__/usageLimit.test.ts` @ `__tests__/usageLimit.test.ts` — a limited session waits and resumes, or stops as limited with a record · step 2
- [ ] value: `node bin/usage-limit.mjs --text "You've hit your weekly limit · resets 1am (UTC)" --now 2026-12-03T22:00:00Z --format=json | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).wait_s))"` ⇒ `10800` — the reset time is read from the message · step 2
- [ ] regression: `bash -n driver/anvil-orchestrate-ci.sh && bash -n driver/lib/anvilPrompts.sh` — the driver and its prompts parse · step 2
- [ ] spec: `npx vitest run --config vitest.config.mjs __tests__/optionalTemplates.test.ts` @ `__tests__/optionalTemplates.test.ts` — a marked template is skipped while its key is off and config-check refuses an unknown key · step 3
- [ ] value: `node --input-type=module -e "import {requiredKey} from './bin/sync-jig.mjs'; console.log(requiredKey('# jig:requires ci.autoDispatch\nname: x'))"` ⇒ `ci.autoDispatch` — the marker is read from a template's first line · step 3
- [ ] spec: `npx vitest run --config vitest.config.mjs __tests__/failureClass.test.ts` @ `__tests__/failureClass.test.ts` — unfinished steps are classed and integrate retries only a lone runner death with --retry · step 4
- [ ] value: `node bin/failure-class.mjs --conclusion "worker: failure" --log __tests__/fixtures/failure/runner-shutdown.log --format=verdict` ⇒ `infra` — a measured runner shutdown classes as infra · step 4
- [ ] regression: `node --check bin/integrate.mjs` — integrate parses · step 4
- [ ] spec: `npx vitest run --config vitest.config.mjs __tests__/planOnly.test.ts` @ `__tests__/planOnly.test.ts` — ci.autoDispatch is a flag and plan-from-pr names the plan of a plan-only change · step 5
- [ ] value: `d=$(mktemp -d) && printf 'A\tdocs/plans/x.md\n' > "$d/changed.tsv" && out=$(node bin/plan-from-pr.mjs --root __tests__/host --changed-files "$d/changed.tsv" --format=path); echo "$out $?"` ⇒ `docs/plans/x.md 0` — an added plan names its plan · step 5
- [ ] value: `node --input-type=module -e "import yaml from 'js-yaml'; import fs from 'node:fs'; console.log(Object.keys(yaml.load(fs.readFileSync('ci/anvil-graph.yml','utf8')).on.workflow_dispatch.inputs).sort().join(','))"` ⇒ `attempt,base,max_parallel,plan,prior_runs,wave,workers` — the graph takes an attempt input · step 6
- [ ] spec: `npx vitest run --config vitest.config.mjs __tests__/retryWiring.test.ts` @ `__tests__/retryWiring.test.ts` — the integrate job fetches a dead worker's log and passes --retry only below attempt 2 and only to a bin that has it · step 6
- [ ] spec: `npx vitest run --config vitest.config.mjs __tests__/waveRetry.test.ts` @ `__tests__/waveRetry.test.ts` — every gate that reads the verdict, graded, retry or publish's result handles a retry · step 7
- [ ] value: `node --input-type=module -e "import yaml from 'js-yaml'; import fs from 'node:fs'; const j=yaml.load(fs.readFileSync('ci/anvil-graph.yml','utf8')).jobs.publish; console.log(Boolean(j.outputs && j.outputs.retry) + '|' + j.steps.filter(x => /^(Load|Escalate|Push)/.test(x.name || '')).length)"` ⇒ `true|3` — publish exposes retry and is split into load, escalate and push · step 7
- [ ] spec: `npx vitest run --config vitest.config.mjs __tests__/conflictUnion.test.ts` @ `__tests__/conflictUnion.test.ts` — additions-only conflicts are union-merged and every other kind escalates · step 8
- [ ] value: `node bin/conflict-class.mjs --base __tests__/fixtures/conflict/base.txt --ours __tests__/fixtures/conflict/ours.txt --theirs __tests__/fixtures/conflict/theirs.txt --format=verdict` ⇒ `ADDITIONS` — a both-sides-added hunk classes as additions · step 8
- [ ] regression: `node --check bin/integrate.mjs && node --check bin/guardrail.mjs` — integrate and the guardrail it borrows from parse · step 8
- [ ] spec: `npx vitest run --config vitest.config.mjs __tests__/planMergedWorkflow.test.ts` @ `__tests__/planMergedWorkflow.test.ts` — the plan-merged workflow's trigger, permissions, base pin, guards and dispatch are pinned · step 9
- [ ] value: `head -1 ci/plan-merged.yml` ⇒ `# jig:requires ci.autoDispatch` — the dispatch workflow renders only when switched on · step 9
- [ ] spec: `npx vitest run --config vitest.config.mjs __tests__/waveAttempt.test.ts` @ `__tests__/waveAttempt.test.ts` — the attempt reaches the driver, the metrics row, the metrics column and the report · step 10
- [ ] value: `node --input-type=module -e "import yaml from 'js-yaml'; import fs from 'node:fs'; console.log(Object.keys(yaml.load(fs.readFileSync('ci/anvil-step.yml','utf8')).on.workflow_call.inputs).includes('wave_attempt'))"` ⇒ `true` — the step workflow takes the attempt · step 10
- [ ] value: `n=0; for t in ci.autoDispatch JIG_PAUSE jig:requires usage_limit_reached RETRY 'kind: infra'; do grep -qF -- "$t" README.md && n=$((n+1)); done; echo $n` ⇒ `6` — the README documents each thing an adopter can now set or read · step 11
- [ ] value: `u=$(awk '/^## Unreleased/{on=1;next} /^## /{on=0} on' CHANGELOG.md); n=0; for t in ci.autoDispatch usage_limit_reached RETRY jig:requires; do grep -qF -- "$t" <<<"$u" && n=$((n+1)); done; echo $n` ⇒ `4` — the changelog's Unreleased section names each change · step 11
- [ ] regression: `npx vitest run --config vitest.config.mjs __tests__/selfContained.test.ts __tests__/entrypoints.test.ts __tests__/adoption.test.ts` — the package, its bins and an adopter's render stay sound · step 11
- [ ] human: A1 — the run's pull request is read and merged
- [ ] human: A2 — the release is tagged and jig runs on it
- [ ] human: A3 — a merged plan-only pull request started its own graph run

## Phased steps

### Step 1 — Escalation kind, end to end ✅ DONE (2026-12-18)
- **Objective**: an optional `kind` field (`infra`, `conflict`, `dod-red`, `question`) between `consequence` and
  `see`. `bin/decide.mjs`: add it to `FIELDS` between `see` and `consequence`, accept it only when the value is one of
  the four (otherwise leave the text in `consequence` and the property absent, not null, with a free-text guard like `see`'s at `:69`, and add `kind`
  to `see`'s own guard so `· see: x · kind: question` written in the wrong order still yields both:
  `kind` is peeled, then `see` again), return it from
  `parseEntryText`, and keep it when an entry is closed. `bin/integrate.mjs`: `escalationEntry` takes `kind` as a new
  trailing parameter, so its five- and six-argument calls keep their output; `escalationFragment` carries it only when
  present. All 14 call sites set a kind: `dod-red` for the grade's (407, 412); `conflict` for the base merge, the
  merge conflict, the attributes refusals and the plan-chapter undo (459, 520, 529, 539, 553); `infra` for did not
  finish, the missing branch, the cloud head mismatch, the unfoldable fragments and the ungraded wave (485, 494, 503,
  576, 627); `question` for a worker's own questions (290, 304), whatever kind the worker wrote. `bin/report.mjs`: the
  hand-built Step 0 entry carries `kind: infra`, and the JSON `question` object gains `kind` (never the report's
  top-level `kind`). The line format in `commands/anvil-headless.md`, `commands/forge.md` and `commands/anvil.md` places
  `kind:` before `see:`, and `commands/anvil.md` keeps it when an open question is updated. Update the exact-line
  assertions that change, and write `__tests__/escalationKind.test.ts` on the model of
  `__tests__/escalationSee.test.ts:83-163`, with an unknown value, free text containing ` · kind: `, a worker-written
  `kind: infra` rewritten to `question`, and the fold and decide round trips.
- **Files**: `bin/decide.mjs` (🟡), `bin/integrate.mjs` (🟡), `bin/report.mjs` (🟡), `commands/anvil-headless.md` (🟢),
  `commands/forge.md` (🟢), `commands/anvil.md` (🟢), `__tests__/escalationKind.test.ts` (🟢), `__tests__/graph.test.ts` (🟢),
  `__tests__/escalationSee.test.ts` (🟢), `__tests__/report.test.ts` (🟢), `__tests__/fragments.test.ts` (🟢)
- **Depends on**: none
- **Verification**: `npx vitest run --config vitest.config.mjs __tests__/escalationKind.test.ts __tests__/escalationSee.test.ts __tests__/report.test.ts __tests__/graph.test.ts __tests__/decideNote.test.ts __tests__/fragments.test.ts`

### Step 2 — Usage-limit wait and resume in the driver ✅ DONE (2026-12-18)
- **Objective**: a new pure bin `bin/usage-limit.mjs` (`--result <file>` or `--text <message>`, `--now <ISO time>`,
  `--format=json`) prints `{limited, kind: session|weekly|unknown, reset_at, wait_s}`. It recognises the limit by
  `api_error == "usage_limit_reached"` or the message, and accepts exactly `resets <h>[:<mm>]<am|pm> (<TZ>)`: the reset
  is the next occurrence of that time in `UTC` after now, and `wait_s` is exactly reset minus now. A message with a
  date, a weekday, another zone or another shape gives `reset_at: null`. The driver
  (`driver/anvil-orchestrate-ci.sh`) records `api_error`, `api_error_status` and `terminal_reason` in each
  sessions-log row. In `run_resilient`, before `is_transient`, a limited session calls the bin. When `wait_s` is known,
  at most 10800, the step has waited fewer than two times, and now plus `wait_s` plus 120 plus 1800 is before the
  deadline, it sleeps `wait_s` plus 120 seconds (the bin's `wait_s` stays exact) with an interruptible sleep
  (`sleep N & wait $!`, so the signal traps still preserve the branch, and the traps kill that sleep), then resumes:
  with `--resume "$SID"` and a prompt that says the session hit a usage limit, or with the initial prompt only when
  the limited call was a fresh session that never got an answer (`total_cost_usd` 0 or no session id; the measured
  first-request limit carries `num_turns` 1 and `total_cost_usd` 0). A limited `--resume X` resumes X again. A resume after a wait is session kind `limit-resume`
  and does not use a `RETRIES` attempt. The deadline is `ANVIL_JOB_DEADLINE_EPOCH` when set, else the driver's start
  plus 340 minutes. Otherwise the driver writes the record `$DOD_DIR/step-<N>.json` as
  `{"termination": {"decision": "limited", "reset_at": …, "limit": "session"|"weekly"|"unknown", "at": …}}` with `jq`,
  ends the step with metrics outcome `limited`, and preserves the branch as a hard failure does. Each metrics row
  gains `failure_class` (`limit`, `transient`, `hard` or null), a 200-character `failure_reason`, `limit_waits` and
  `limit_wait_s`; Step 10 makes `bin/metrics.mjs` read them. Move the stubbed `claude` and the `orchestrate` helpers out of `__tests__/anvilGate.test.ts:63-330` into
  `__tests__/helpers/claudeStub.ts`, imported by both files, and add a mode that prints the measured limit object and
  exits 1, built from the measured object under Current state. `__tests__/usageLimit.test.ts` covers: a reset that
  fits (one wait, resumed with `--resume`), a reset that does not (outcome `limited` and the record), over three hours,
  an unknown zone, a dated reset (no wait), a first-request limit (`total_cost_usd` 0, re-run of the initial prompt), a
  limited resume (resumes the same session again), a third limit in one step (stops), a limit during the grade round, and a signal
  during the wait (the branch is preserved). The clock and the sleep are set through environment variables so nothing
  sleeps.
- **Files**: `bin/usage-limit.mjs` (🟢), `driver/anvil-orchestrate-ci.sh` (🟡), `driver/lib/anvilPrompts.sh` (🟡),
  `package.json` (🟢), `__tests__/usageLimit.test.ts` (🟢), `__tests__/helpers/claudeStub.ts` (🟢),
  `__tests__/anvilGate.test.ts` (🟢)
- **Depends on**: none
- **Verification**: `npx vitest run --config vitest.config.mjs __tests__/usageLimit.test.ts __tests__/anvilGate.test.ts __tests__/anvilPrompts.test.ts __tests__/entrypoints.test.ts __tests__/selfContained.test.ts`

### Step 3 — Optional templates ✅ DONE (2026-12-18)
- **Objective**: a source template may open with `# jig:requires <key>`. `bin/sync-jig.mjs` exports
  `requiredKey(text)` (the key, or null) and imports `configValue`. `plan()` (`:306-313`) skips such a template when the
  key's value is undefined, null or `false`; `renderWorkflow` always renders and strips the line, so a test that renders
  every template directly still can; and lets its manifest remove a copy it no longer
  renders. A template without the line always renders; a test pins that the six current templates still do for the
  test host. `bin/config-check.mjs`'s `tokenSites` records the marker as a `marker: true` site, as it does a `{{#if}}` opening
  (`:722`), so a key that names no adapter is an error and a marked template does not count as rendering its key
  (`usedBy`, `:820`): `ci.autoDispatch: null` with a reason stays valid. Tokens inside a marked template count as
  guarded by the marker's key, as tokens inside an `{{#if}}` block do. The
  cases live in `__tests__/optionalTemplates.test.ts`, which renders fixture templates without touching the shared
  host.
- **Files**: `bin/sync-jig.mjs` (🟡), `bin/config-check.mjs` (🟡), `__tests__/optionalTemplates.test.ts` (🟢),
  `__tests__/syncJig.test.ts` (🟢), `__tests__/configCheck.test.ts` (🟢)
- **Depends on**: none
- **Verification**: `npx vitest run --config vitest.config.mjs __tests__/optionalTemplates.test.ts __tests__/syncJig.test.ts __tests__/configCheck.test.ts __tests__/selfContained.test.ts`

### Step 4 — Classify unfinished steps, and RETRY behind a flag ✅ DONE (2026-12-19)
- **Objective**: a new pure bin `bin/failure-class.mjs` (`--conclusion <text>`, `--record <file>`, `--fragment`, `--artifact`,
  `--log <file>`, `--format=verdict|json`; an absent flag means no record, no fragment, no `anvil-step-<N>` artifact
  or no log) classes an unfinished step. `infra` needs every sign: a conclusion of `worker: failure`, no record, no
  fragment, no artifact, and the line
  `##[error]The runner has received a shutdown signal.` (up to the first full stop) at the start of one of the log's
  last 40 lines, after the timestamp prefix and ANSI escape sequences are stripped.
  `limited` when the record's `termination.decision` is `limited`. `real` when a record says `blocked` or the worker left
  an escalation fragment. Everything else, a timeout, a cancel and an unreadable log
  included, is `unknown`. `bin/integrate.mjs` takes `--logs <dir>` (one `step-<N>.log` per step) and `--retry` (a flag
  without a value, added to the branch at `:644`). With `--retry`, when every unfinished step is `infra` and the run
  raised no other escalation and asked no question, it merges what finished, returns verdict `RETRY` with exit code 3
  and `retry: [steps]` in its JSON, and asks nothing. Otherwise it escalates as today. A `real` step's did-not-finish
  escalation becomes `kind: question`; `limited` puts the reset time in its question. The did-not-finish option A
  points at the job log when no record exists, and at the artifact only when one does. The fixture
  `__tests__/fixtures/failure/runner-shutdown.log` carries the two measured lines quoted under Current state; others
  cover a worker that prints the phrase mid-log (not within the last 40 lines), a timeout and a cancel.
- **Files**: `bin/failure-class.mjs` (🔴), `bin/integrate.mjs` (🔴), `package.json` (🟢), `__tests__/failureClass.test.ts` (🟢),
  `__tests__/fixtures/failure/` (🟢)
- **Depends on**: Step 1, Step 2
- **Verification**: `npx vitest run --config vitest.config.mjs __tests__/failureClass.test.ts __tests__/graph.test.ts __tests__/entrypoints.test.ts __tests__/selfContained.test.ts`

### Step 5 — The autoDispatch flag and a plan-only check ✅ DONE (2026-12-19)
- **Objective**: `ci.autoDispatch` becomes a key: boolean-or-null in the closed `ci` object of `config.schema.json`,
  outside `required`, and named in the schema's list of nullable adapters; an `ADAPTERS` entry of a new type `flag`
  (accepts `true` or `false`), optional and nullable, with `DEFAULTS` null, as `ci.awsEnvironment` is. The pinned
  nullable list (`__tests__/configCheck.test.ts:346`) gains it. `bin/plan-from-pr.mjs` gains `--changed-files <file>`,
  one `<status>\t<path>` line per changed file as the pull-request files API reports it: exit 0 and the plan's path when
  the one change is `added` (the letter `A` also accepted), every path is a `.md` directly under
  `plan.dir` whose basename matches the file's existing `SLUG` pattern, and exactly one path is listed; exit 3
  otherwise. It reads no plan file, so it judges an added plan the base does not have yet.
- **Files**: `config.schema.json` (🟡), `bin/config-check.mjs` (🟡), `bin/plan-from-pr.mjs` (🟡), `__tests__/planOnly.test.ts` (🟢),
  `__tests__/configCheck.test.ts` (🟢)
- **Depends on**: Step 3
- **Verification**: `npx vitest run --config vitest.config.mjs __tests__/planOnly.test.ts __tests__/configCheck.test.ts __tests__/selfContained.test.ts`

### Step 6 — Retry a wave: the integrate job ✅ DONE (2026-12-19)
- **Objective**: `ci/anvil-graph.yml` gains an `attempt` input (default `"0"`, checked against `^[0-9]+$` in the plan
  job beside `wave` and `max_parallel`), declared like `prior_runs`. Inside "Read the step jobs' results", the integrate
  job adds each job's `id` as the last column of its jobs read (so the existing `awk` and `jq` column positions hold),
  writes the last 200 lines of each failed worker job's log to `logs/step-<N>.log` through the jobs API (a failed
  read writes nothing, so the step classes `unknown`), passes `--logs`, and passes `--retry` while `attempt` is below
  2, each only when the pinned `integrate.mjs` mentions the flag (the driver probes the pinned bins for `--since` the
  same way). Its verdict check (`:402`) accepts `3:RETRY`, the job concludes success, and its `verdict` output says
  `RETRY`. Nothing downstream changes in this step. The pinned input list (`__tests__/graph.test.ts:587`) changes in
  the same commit, `runPlanJob`'s env (`:883`) gains `ATTEMPT: "0"` (the plan job runs under `set -u`), and the
  failed-worker jobs read (`:850`, `reads: 1`) gets a stub that answers `actions/jobs/<id>/logs` apart from the jobs
  read, so its read count holds. `__tests__/retryWiring.test.ts` runs that step's script and the integrate step's script with a
  stubbed `gh` (as `runPlanJob` does, `__tests__/graph.test.ts:861`): a failed worker job's log lands in
  `logs/step-<N>.log`, `--retry` is passed at attempt 0 and 1 and not at 2, and neither flag is passed when the pinned
  `integrate.mjs` lacks it.
- **Files**: `ci/anvil-graph.yml` (🔴), `__tests__/graph.test.ts` (🟢), `__tests__/retryWiring.test.ts` (🟢)
- **Depends on**: Step 4
- **Verification**: `npx vitest run --config vitest.config.mjs __tests__/retryWiring.test.ts __tests__/graph.test.ts __tests__/ciWorkflows.test.ts`

### Step 7 — Retry a wave: the gates and publish ✅ DONE (2026-12-19)
- **Objective**: the grade job (`:424`) skips when the verdict is `RETRY`. publish splits today's escalate-and-push
  step (`:552-586`) in three: "Load the integrated head" (the bundle fetch, head check and `checkout -B` of
  `:564-575`, run whenever integrate succeeded); "Escalate what the grade found" (skipped when the verdict is
  `RETRY`, still the step that writes `graded`, and keeping `id: publish` so `steps.publish.outputs.graded` and the
  test harness still find it); and "Push the integration branch" on the default `success()`
  condition, so it runs when the escalate step succeeded or was skipped and never after a failed one. After the push,
  on `RETRY`, publish re-dispatches the same wave with `attempt` plus one and its run id appended to `prior_runs`, and
  writes a job output `retry=true` as its last step, after the dispatch succeeded; a publish that fails earlier
  leaves it empty, so the report still runs and the run never ends silently. The grade dispatch (`:589`) and "Stop on
  an escalation" (`:618`) are OR chains, so each is wrapped whole:
  `${{ (<the existing chain>) && needs.integrate.outputs.verdict != 'RETRY' }}`; the next-wave dispatch (`:603`)
  passes no `attempt`, so every new wave starts at 0; design capture (`:628`), the report job (`:714`) and the
  last-wave grade (`:1029`) skip when `needs.publish.outputs.retry == 'true'`. A third death passes no flag and
  escalates as today. `__tests__/waveRetry.test.ts` asserts every gate named here and in Current state (`:402`,
  `:424`, `:499`, `:552-586`, `:589`, `:603`, `:618`, `:628`, `:714`, `:1029`), the three-way publish split, the
  dispatch's inputs and the retry output's ordering, and evaluates each gate's expression with the verdict `RETRY`
  and `graded` empty. These exact pins change: the grade job's `if:` (`__tests__/graph.test.ts:665`), the grade dispatch and "Stop on an
  escalation" (`:676`, `:686`), the last-wave grade (`:678`), the report job (`__tests__/report.test.ts:734`) and design
  capture and report (`__tests__/designCaptureReport.test.ts:97-98`); the publish harness (`:690-745`) runs Load, Escalate and Push in order instead
  of the one `id: publish` script, and the `GH_TOKEN` step list (`:621-623`) gains the re-dispatch.
- **Files**: `ci/anvil-graph.yml` (🔴), `__tests__/waveRetry.test.ts` (🟢), `__tests__/graph.test.ts` (🟢),
  `__tests__/designCaptureReport.test.ts` (🟢), `__tests__/report.test.ts` (🟢)
- **Depends on**: Step 6
- **Verification**: `npx vitest run --config vitest.config.mjs __tests__/waveRetry.test.ts __tests__/graph.test.ts __tests__/ciWorkflows.test.ts __tests__/designCaptureReport.test.ts __tests__/report.test.ts`
- **Attended follow-up**: A1

### Step 8 — Union-merge additions-only conflicts ✅ DONE (2026-12-19)
- **Objective**: a new pure bin `bin/conflict-class.mjs` (`--base`, `--ours`, `--theirs` file paths,
  `--format=verdict`) runs `git merge-file -p --diff3` on temporary copies and prints `ADDITIONS` when there is a
  base, every conflict block's base section is empty, and no line with a letter or digit appears in both sides of a
  block (a blank line or a `});` that both sides end with does not count); else `OTHER`. In `bin/integrate.mjs`, only
  on the worker merge (`:526`), never on the base merge (`:383`): when a merge conflicts and every conflicted path has
  a stage-1 blob, is a regular non-binary file with the same mode on both sides, is not protected by `protectedRule`
  (`bin/guardrail.mjs:714-730`), is not under a directory `MEMORY_DIR_REFUSED` names (`bin/config-check.mjs:46`), is
  not generated (its base blob passes `isGenerated`, `bin/sync-jig.mjs:65`), is not the plan file, is not `*.json`,
  and is not a lockfile (`package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`), and every path
  classes `ADDITIONS`, it resolves each with the `git merge-file --union` path `unionResolve` already uses, commits
  with the resolved paths named in the merge message, and records `resolved: "additions"` and the paths on the step
  and in the run's `notes`. The grade then runs as for any merge. Any other conflict escalates as today with
  `kind: conflict`, and its step record keeps today's fields exactly (`__tests__/graph.test.ts:191`, `:207-211`
  compare them). Three `__tests__/memoryUnion.test.ts` cases prove memory union stays off (`:458-493`); their workers append
  to `.claude/memory/area.md`, which would now class `ADDITIONS`, so each worker's edit changes the `- base` line
  instead, keeping a real conflict, and a separate case shows such a file unioned with `resolved: "additions"` when
  the edits are additions. `__tests__/conflictUnion.test.ts` covers: two steps appending to one list, two imports at
  one spot, two blank-line-separated entries appended under one heading (each unioned); add/add, an identical line
  added on both sides, a change against an addition, a protected file, a `.claude/commands/x.md` addition, a lockfile,
  a binary file and a symlink (each escalates); and a resolved merge whose grade goes red (escalates as a red DoD
  line). Fixtures live in `__tests__/fixtures/conflict/`, named `base.txt`, `ours.txt` and `theirs.txt` for the DoD
  case.
- **Files**: `bin/conflict-class.mjs` (🔴), `bin/integrate.mjs` (🔴), `package.json` (🟢), `__tests__/conflictUnion.test.ts` (🟢),
  `__tests__/memoryUnion.test.ts` (🟢), `__tests__/fixtures/conflict/` (🟢)
- **Depends on**: Step 4
- **Verification**: `npx vitest run --config vitest.config.mjs __tests__/conflictUnion.test.ts __tests__/memoryUnion.test.ts __tests__/graph.test.ts __tests__/entrypoints.test.ts __tests__/selfContained.test.ts`

### Step 9 — The plan-merged workflow ✅ DONE (2026-12-19)
- **Objective**: a new template `ci/plan-merged.yml` whose first line is `# jig:requires ci.autoDispatch`. Trigger:
  `pull_request` `closed` into `{{config.ci.baseBranch}}`. Job condition: the pull request merged, its head repository
  is this repository, and `vars.JIG_PAUSE` is empty. Permissions: `contents: read`, `pull-requests: read`,
  `actions: write`, nothing else. It checks out the pull request's pre-merge base
  (`github.event.pull_request.base.sha`) with `persist-credentials: false`, and pins `jig.config.json` and `jig/bin`
  from that commit with `git show` and `git archive`, as `ci/dod-checks.yml:211-241` does, so no code from the pull
  request runs. It lists the changed files with `gh api repos/<repo>/pulls/<n>/files --paginate` as `<status>\t<path>`,
  runs the pinned `plan-from-pr.mjs --changed-files`, then reads `repos/<repo>/git/ref/heads/anvil/<slug>` with
  `gh api`: a 404 means not started, a hit means skip, and any other answer stops the job without dispatching. On
  exit 0 and a 404 it dispatches `anvil-graph.yml` with `--ref` set to the base branch name and `-f plan=` and `-f base=`, every
  value passed through `env:`. No pull-request title, body or head-ref text appears in a `run:` line, and the template installs nothing. Six of the
  existing templates are unchanged. `__tests__/planMergedWorkflow.test.ts` renders the template with `renderWorkflow`
  and a config that sets the flag, without touching the shared host, and pins the trigger, the job condition, the
  permissions, the base pin, the skip, a non-404 ref read that dispatches nothing, the dispatch
  and the absence of PR text in `run:`. The source-template list
  (`__tests__/selfContained.test.ts:346`) gains the seventh, and an adopter without the flag still renders six
  (`__tests__/adoption.test.ts:140`).
- **Files**: `ci/plan-merged.yml` (🔴), `__tests__/planMergedWorkflow.test.ts` (🟢), `__tests__/selfContained.test.ts` (🟢),
  `__tests__/adoption.test.ts` (🟢)
- **Depends on**: Step 5
- **Verification**: `npx vitest run --config vitest.config.mjs __tests__/planMergedWorkflow.test.ts __tests__/selfContained.test.ts __tests__/adoption.test.ts __tests__/ciWorkflows.test.ts __tests__/syncJig.test.ts __tests__/configCheck.test.ts`
- **Attended follow-up**: A1, A3

### Step 10 — Carry the attempt into the step, the metrics and the report ✅ DONE (2026-12-19)
- **Objective**: the graph's steps job passes `attempt` to `ci/anvil-step.yml`, which gains a `wave_attempt`
  `workflow_call` input and gives the driver `JIG_WAVE_ATTEMPT` and `ANVIL_JOB_DEADLINE_EPOCH` (the worker job's start
  plus its 350-minute timeout, taken in the job's first step). The driver writes `wave_attempt` into each metrics row.
  `bin/metrics.mjs` subtracts each row's `limit_wait_s` from orchestration and reports the waited minutes in their
  own figure, counts a `limit-resume` session as feature time (it continues the initial session), adds a
  "Retried attempts" column beside "Plumbing share", and counts the job minutes of a worker
  that died without run logs as plumbing in that column instead of marking the run's feature minutes unknown
  (`bin/metrics.mjs:660-665`). `bin/report.mjs`'s run-count sentence names retried runs. The pinned `workflow_call`
  inputs (`__tests__/graph.test.ts:923`) change in the same commit. `__tests__/waveAttempt.test.ts` covers the wiring,
  the row field, the column, the dead-worker minutes and a `limit-resume` session counted as feature time.
- **Files**: `ci/anvil-graph.yml` (🔴), `ci/anvil-step.yml` (🟡), `driver/anvil-orchestrate-ci.sh` (🟡), `bin/metrics.mjs` (🟡),
  `bin/report.mjs` (🟡), `__tests__/waveAttempt.test.ts` (🟢), `__tests__/graph.test.ts` (🟢), `__tests__/metrics.test.ts` (🟢),
  `__tests__/report.test.ts` (🟢)
- **Depends on**: Step 7
- **Verification**: `npx vitest run --config vitest.config.mjs __tests__/waveAttempt.test.ts __tests__/graph.test.ts __tests__/metrics.test.ts __tests__/report.test.ts __tests__/usageLimit.test.ts`

### Step 11 — Document the release ✅ DONE (2026-12-19)
- **Objective**: `README.md` documents what an adopter can now set and read: `ci.autoDispatch`, the `JIG_PAUSE`
  variable (any value pauses, `false` included), the `# jig:requires` marker, the `limited` outcome and
  `usage_limit_reached`, the `RETRY` verdict and `attempt` input, additions-only union merges, and the escalation
  `kind` values. Append one entry per change, with its migration, under the existing `## Unreleased` heading of
  `CHANGELOG.md`, including that an adopter's `sync-jig` renders nothing new until it sets the flag.
- **Files**: `README.md` (🟢), `CHANGELOG.md` (🟢)
- **Depends on**: Step 8, Step 9, Step 10
- **Verification**: `npx vitest run --config vitest.config.mjs __tests__/selfContained.test.ts __tests__/entrypoints.test.ts __tests__/adoption.test.ts`

## Attended follow-up (human)

### A1 — Read and merge the run's pull request
- **What**: read the run's pull request, in particular `ci/anvil-graph.yml` and `ci/plan-merged.yml`, and merge it
  into `main` once its checks are green.
- **Verifies**: Step 7, Step 9
- **Done when**: the pull request is merged.

### A2 — Release, and run jig on it
- **What**: tag the release and run `npm run jig:update -- <tag>` here, which uses the root `bin/vendor.mjs`, so jig's
  own graph and checks run on it. Mirava pulls the release with its own first update past 0.2.0 (its plan's A6).
- **Verifies**: no step
- **Done when**: `npm run sync:jig:check` ends `VENDOR_OK` at the new tag.

### A3 — Prove the plan-merged dispatch, live
- **What**: after A2 (jig's own workflows render from its vendored copy, which has `plan-merged.yml` only after the
  update), set `ci.autoDispatch: true` in jig's `jig.config.json`, render, and merge a throwaway pull request that adds
  one plan. Its graph run is real: cancel it once it has started. Confirm the workflow dispatched `anvil-graph.yml` with the workflow token, and that a pull request touching
  any other file did not. Unset the flag again if the dispatch misbehaves.
- **Verifies**: Step 9
- **Done when**: a merged plan pull request started its own graph run, with its run id recorded on #7.

## Open risks / assumptions
- The runner-shutdown line is taken from two measured runs; a lost-communication death was not observed. A death
  that logs no shutdown line classes `unknown` and escalates as today.
- Reading a failed job's log from inside the still-running workflow run is unproven until the first runner death
  after release. A failed read writes no log, which classes `unknown`, so a missing log never causes a retry.
- The reset format was measured only in `(UTC)`. Another zone or shape gives `reset_at: null`, and the step stops
  `limited`.
- A union of two additions can still be wrong code (an ordering-sensitive list). The grade on the merged tree is the
  guard; a red line escalates.
- `GITHUB_TOKEN` may dispatch `workflow_dispatch`; whether it does so from a `pull_request` `closed` run is proven
  only by A3.
- The plan-merged workflow pins `jig/bin` from the pull request's pre-merge base. A base older than this release has
  no `--changed-files`, so `plan-from-pr` exits 2 and nothing is dispatched: it fails closed.

## Escalations
- none

## Residuals
_No residuals at authoring._

- **(→ Step 8)** Step 1 set `kind: conflict` on integrate's merge-conflict, attributes-refusal and plan-chapter-undo escalations, but only the merge conflict has a test asserting it (`__tests__/escalationKind.test.ts`). When Step 8 touches those escalations, assert their `kind:` in `__tests__/conflictUnion.test.ts`; also add `kind?` and `see?` to `escalationFragment`'s doc comment (`bin/integrate.mjs`) if that function is edited.

- **(→ Step 10)** `bin/metrics.mjs`'s `DIGEST_FILE` (`/^step-(\d+)(\.grade)?(?:\.r(\d+))?\.digest\.json$/`) does not match the digest of a session resumed after a usage limit: the driver logs those as `step-<N>.l<k>` and `step-<N>.grade.l<k>` (k is the step's wait count, 1 or 2), so their digests are skipped today. Accept `.l<k>` there when `limit-resume` sessions are counted as feature time.
- **(→ Step 10)** The driver's limit deadline is `ANVIL_JOB_DEADLINE_EPOCH` when set and otherwise the driver's own start plus 340 minutes. `limit_wait_s` is the planned sleep (`wait_s` + 120 per wait), not a measured one, so subtract it as is.
- **(→ Step 4)** A limited step's record is `.anvil-runs/<slug>/dod/step-<N>.json` = `{"termination":{"decision":"limited","reset_at":<ISO or null>,"limit":"session"|"weekly"|"unknown","at":<ISO>}}` and nothing else. The driver exits 1 with no sentinel, so the worker job concludes `failure` but leaves this record in its `anvil-step-<N>` artifact. `failure-class.mjs` must check for `limited` before it checks for the runner-death signs.
- **(→ Step 10)** The pinned claude reports a `--resume` call's `total_cost_usd` (and likely its duration) with the session's earlier spend included. The driver's `flush_metrics` sums `total_cost_usd` across a row's sessions, so every resumed session (`retry`, `grade`, `limit-resume`) counts the earlier spend again. This predates Step 2. When `bin/metrics.mjs` starts counting `limit-resume` sessions, take each resumed session's increase over the previous row of the same `session_id` rather than its raw total, or note the over-count.

- **(→ Step 5)** `# jig:requires <key>` (Step 3) switches a template off only for absent, `null` or `false`. A `ci.autoDispatch` that reaches the config as any other value, the string `"false"` included, renders the template. The `flag` adapter type must therefore refuse every value but `true`, `false` and (nullable) `null`. config-check already refuses a marker whose key is not an adapter, so `ci.autoDispatch` has to be in `ADAPTERS` before Step 9's template lands, or `config-check` turns red on it.
- **(→ follow-up, no step)** Harden the requires marker against near misses, which review round 1 of Step 3 logged as nits: make `sync-jig` refuse a byte-order mark before `# jig:requires` and near-miss spellings (`# jig:require`, `# JIG:requires`, `# jig: requires`), which today render the template always; read the template for the marker inside `add`'s error collection; and make config-check's unknown-key message name only the files whose marker names the key.

- **(→ Step 6)** `integrate.mjs` (Step 4) reads `<logs>/step-<N>.log` only as a regular file reached through no symlink, and only its last 256 KiB; `--logs <dir>` takes a value and `--retry` takes none. RETRY exits 3 with `"verdict": "RETRY"` and `"retry": [<N>, …]` in its JSON (`retry` is absent on any other verdict), so the job reads `jq -r '.retry // [] | join(",")'`. Both flags appear in the pinned bin's usage string and header, which the probe can grep for. The classing needs the results read to keep writing exactly `worker: failure` for a worker that failed beside a push that succeeded. Pass `--retry` only when "Download the step workers' records" succeeded: it is `continue-on-error` and has no `id`, so give it one and test `steps.<id>.outcome == 'success'` (its `conclusion` is always success): `--retry` needs `--records`, and a records directory that is missing altogether reads as "no artifact" for every step.

- **(→ Step 9)** `plan-from-pr --changed-files <file>` (Step 5) reads one `<status>\t<path>` line per file, the path whole after the first tab, so build the list with `gh api repos/<repo>/pulls/<n>/files --paginate --jq '.[] | "\(.status)\t\(.filename)"'`. Exit 0 prints the plan's path, exit 3 means not one added plan (skip, no dispatch), and exit 2 means a malformed or unreadable list, a pinned base whose bin predates the flag, or a config error; dispatch only on 0. Pass the pinned base's config with `--config`, so the plans directory is the base's. `--changed-files` refuses `--branch`, `--body-env`, `--body-file` and `--print-dir`.
- **(→ Step 11)** README's list of the adapters that may be `null` (`README.md`, "Only `ci.awsRegion`, `ci.awsEnvironment`, … may be `null`") does not name `ci.autoDispatch`, which Step 5 made nullable (nor `design.capture`, which already was). Add it when documenting `ci.autoDispatch`, with the rule that only `true` renders the plan-merged workflow and config-check refuses any value but `true`, `false` and a reasoned `null`.
- **(→ Step 9)** `plan-from-pr --changed-files` accepts any name the `SLUG` pattern allows, which includes names that are not valid branch names once prefixed (`x.lock.md` → `anvil/x.lock`, `a..md` → `anvil/a.`, `a..b.md` → `anvil/a..b`, refused by `git check-ref-format`). Before the ref read and the dispatch, refuse a slug whose `anvil/<slug>` fails `git check-ref-format --branch`, so an auto-dispatched run never starts a wave whose integration branch cannot exist.

- **(→ Step 7)** The integrate job (Step 6) ends `success` on `3:RETRY` with `verdict=RETRY` and `head=` in its outputs, and bundles the steps that merged exactly as for INTEGRATED (`integrated.bundle` exists only when the head moved off the wave's start), so "Load the integrated head" works unchanged on a retry. The retried steps are in `integrate.json`'s `retry` array inside the `anvil-integrated-wave-<W>` artifact (`jq -r '.retry // [] | join(",")'`), not in a job output; Step 6 reads it nowhere. The integrate step passes `--retry`, and accepts a RETRY verdict at all, only when `inputs.attempt` matches `^0*[01]$`, the records download's outcome is `success` and the pinned `integrate.mjs` names `"--retry"`. The plan job checks `attempt` only against `^[0-9]+$`, which admits `08` and `09` that bash arithmetic refuses as octal, so compute publish's re-dispatch as `$((10#$ATTEMPT + 1))`; a RETRY only ever reaches publish at attempt 0 or 1. A `/decide` resume (`decision-relay.yml`) and the next-wave dispatch pass no `attempt`, so each starts the wave's retry budget at 0, as Approach 3 intends.

- **(→ Step 11)** Document the additions-only union (Step 8) as it shipped: integrate unions a worker merge's conflict only when every conflicted path has a base, all three sides share one regular mode, every side is UTF-8 text with no NUL byte, the attributes of the merge's source tree and of HEAD leave it text-merged (`binary`, `-merge` and any merge driver escalate), it is not protected, under `.git`, `.github`, `.jig`, `jig` or `.claude/{agents,commands,rules,skills}`, generated, the plan, `*.json` or a lockfile (the four the plan names, `go.sum`, `bun.lockb` and any `*.lock`), and `jig/bin/conflict-class.mjs` classes it `ADDITIONS`, and writes the union built from the classified blocks (each block's ours lines, then its theirs lines). It never unions the base merge. A unioned step reads `resolved: "additions"` and `paths` in integrate's JSON, the merge commit's body names the paths, and the report's notes say `Step <N>'s additions-only conflicts in <paths> were union-merged`.
- **(→ Step 11)** The additions union keeps every line both sides added, so two workers that add the same key with different values (`retry: 3` and `retry: 5` in a YAML or INI file) are unioned into a duplicate key; only the grade on the merged tree catches that. Say so beside the ordering-sensitive-list caveat in Open risks when documenting the union.
- **(→ follow-up, no step)** The memory union (`unionResolve` in `bin/integrate.mjs`, which predates this plan) still writes `git merge-file --union`, which merges at git's ZEALOUS_ALNUM level: two memory appends 3 or fewer lines apart are fused and the base lines between them duplicated, and a trailing line both sides add without a letter or digit is written once. Step 8's additions union avoids this by writing the union `conflict-class.mjs` builds from its diff3 blocks; the memory union could do the same (`additionsUnion` falls back to OTHER on any non-addition, so it would need its own any-change union).
- **(→ follow-up, no step)** `stageText` and `unionResolve` in `bin/integrate.mjs` check the resolved path out with `git checkout -- <file>`, which reads it as a pathspec: a conflicted top-level file whose name starts with `:` (say `:notes.md`, with a `notes.md` beside it) is committed right but leaves the worktree on the conflict-marker copy until the fold commit's reset. Pass `--literal-pathspecs` there, as `mergedAttributes` does for `ls-tree` (Step 8 review round 2, nit).

- **(→ Step 11)** Document what `ci/plan-merged.yml` (Step 9) does for an adopter who sets `ci.autoDispatch: true`. Merging a pull request whose one change adds a plan under `plan.dir` now dispatches `anvil-graph.yml` on that plan from the base branch, with the default `wave`, `workers` and `max_parallel`. Any value of the repository variable `JIG_PAUSE`, `false` included, stops it. A run that skips, because the pull request is not one added plan or `anvil/<slug>` already exists, ends green with a notice. A fault ends red and dispatches nothing: an older base whose `plan-from-pr` lacks `--changed-files`, a plan name that is not a valid branch name once prefixed with `anvil/`, or a ref read that is neither a 404 nor the exact branch. Re-running a green plan-merged run before wave 1 publishes `anvil/<slug>` dispatches again, and the graph's concurrency group queues the duplicate, so cancel it.
- **(→ follow-up, no step)** `bin/sync-jig.mjs`'s `switchedOff` renders a `# jig:requires` template for any value but absent, `null` and `false`, so `"ci.autoDispatch": "false"` renders `plan-merged.yml`. Step 3 pins that rendering for `true`, `"yes"` and `1` (`__tests__/optionalTemplates.test.ts:61`). Only config-check refuses the value, through `validate-shim` in `dod-checks`. Consider making sync-jig refuse a non-boolean value for a marker whose key is a `flag` adapter, with a case for `"false"`, `0` and `"yes"` in `__tests__/planMergedWorkflow.test.ts`. That reverses Step 3's pin, so it needs a person's call.
- **(→ follow-up, no step)** In `ci/plan-merged.yml`'s ref read, write the jq classification as `found="$(… 2> /dev/null)" || found=""` rather than `… || true`. A body of one valid JSON value followed by garbage would then stop red, instead of being classed by its first value. GitHub sends no such body, so this is hardening only.

- **(→ Step 11)** Document the retried wave as it shipped (Step 7): on RETRY the grade job and publish's escalation, grade dispatch, next-wave dispatch and "Stop on an escalation" are skipped; publish pushes what merged to `anvil/<slug>`, dispatches `anvil-graph.yml` again for the same `wave` with `attempt` plus one and its run id appended to `prior_runs` (the log line names the retried steps), and only then sets its `retry` job output, which keeps design capture, the report and the last-wave grade from running in that run. A re-dispatch that fails, or a publish that fails before it, leaves `retry` empty, so the report runs and asks a "the graph stopped" question. The next-wave dispatch and a `/decide` resume pass no `attempt`, so every new wave and every resumed one starts at 0. "Re-run all jobs" on a run whose publish already re-dispatched queues a duplicate attempt behind the first, as the next-wave dispatch does: cancel it.
- **(→ follow-up, no step)** publish writes `retry=true` in a separate last step ("Mark the wave retried"), as Step 7's plan text asks. A runner death or timeout in the seconds between a successful `gh workflow run` and that step leaves `retry` empty, so the report opens a "the graph stopped" question while the retry is already queued. Writing the output inside the re-dispatch step right after `gh workflow run` succeeds would close the window; that changes the plan's wording, so it needs a person's call (Step 7 review round 1, opus nit).

- **(→ Step 11)** Document the metrics added in Step 10 as they shipped. `anvil-step.yml` takes a `wave_attempt` input, which the graph fills from `attempt`. The worker gives the driver `JIG_WAVE_ATTEMPT` and `ANVIL_JOB_DEADLINE_EPOCH` (its start plus 350 minutes). Each metrics row carries `wave_attempt`, which is null outside the graph. `metrics.mjs` adds a "Retried attempts" column beside "Plumbing share": the step rows a re-dispatched wave ran, `—` when no row carries the field, then ` (<min> min lost)`. Those lost minutes are the job time of each graph worker that left no run logs, concluded `failure`, `cancelled` or `timed_out`, and whose "Upload the step's records" step did not succeed, counted as plumbing. A usage-limit wait (`limit_wait_s`, capped at the row's wall-clock outside its sessions) is left out of orchestration and the plumbing share and reported as `minutes.limit_wait`. A `limit-resume` session counts as the session it continues. A note flags that a resumed session's cost may repeat earlier spend. The report's run-count sentence says how many runs were a wave dispatched again.
- **(→ follow-up, no step)** A cloud worker (`workers=cloud`) writes a `cloud/step-<N>.json` record, not a metrics row, so it carries no `wave_attempt`, and a retried cloud wave reads `—` under Retried attempts. Add the attempt to the cloud record when the cloud path learns to retry.

- **(→ follow-up, no step)** `ci/plan-merged.yml`'s header comment (line 7) says the repository variable `JIG_PAUSE` "stops every dispatch", but only the plan-merged job reads it: the graph's next-wave dispatch, a retried wave's re-dispatch and `decision-relay.yml`'s `/decide` resume ignore it. Reword it to "stops every dispatch on merge", as the README now says (Step 11 review round 2, nit); a template edit is outside Step 11's Files.

## Autonomous Decisions (taken during unattended implementation)

### Decision (Step 1) — The report's JSON question carries `kind: null` when the entry has none
- **Encountered**: the plan says the JSON `question` object "gains `kind`" but not what it holds for an entry written without one (every entry folded before this release).
- **Options**: A — `kind: null`, so the object always has the same keys; B — leave the key out, as `parseEntryText` does.
- **Chosen**: A — the report's JSON is read by workflow steps, and a fixed shape is what its other fields already give (`default` and `consequence` are always present). `parseEntryText` keeps the key absent, as the plan and its DoD value line require.
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: none
- **Revisit if**: a consumer needs to tell "no kind" from "kind unknown".

### Decision (Step 1) — A `see:` followed by an unknown `kind:` is not read as `see:`
- **Encountered**: the plan adds `kind` to `see`'s free-text guard so `· see: x · kind: question` still yields both. For `· see: x · kind: bogus` the kind is refused, so the guard also refuses `see`, and the whole tail stays in `consequence`.
- **Options**: A — keep the plain guard (any ` · kind: ` after `see:` refuses it); B — refuse `see` only when the `kind:` after it holds a known value.
- **Chosen**: A — it is the plan's wording, and the line it changes was malformed before too (`see` read as `x · kind: bogus`, which `seePathProblem` already refused at the fold).
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: none
- **Revisit if**: a worker's malformed `see:` should be reported as a path problem rather than kept in the consequence.

### Decision (Step 1) — Adversarial review: one quiet clean round
- **Encountered**: the review rounds for Step 1 (Medium, no 🔴 file).
- **Options**: A — end on the first quiet clean round and log its minor points; B — fix the minor points and run another round.
- **Chosen**: A — round 1 (tree e39f01ab, `code-review` at its default model) returned PASS with 0 blockers and 0 should-fix. Its two prose notes are logged here: "Seven call sites have no test of their kind … Sites 459, 494, 503, 520, 539, 553 and 576" (the reviewer checked them by reading the code; carried to Step 8 as a residual for the conflict ones), and "`escalationFragment`'s comment still lists `{ question, options, fallback, consequence }`, without `kind?` (and `see?`, which was already missing)" (bin/integrate.mjs:252, a doc nit).
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: minor
- **Revisit if**: a later step relies on the kind of one of those untested call sites.

### Decision (Step 2) — What a resume after a limit sends
- **Encountered**: the plan says a limited `--resume X` "resumes X again" but does not say which prompt. The pinned claude (2.1.293) reports a resumed call's `total_cost_usd` with the session's earlier spend included, so cost cannot tell whether a resumed call was answered. A grade round whose first request hit the limit would lose its findings if the call were resumed with a generic prompt.
- **Options**: A — a limited resumed call sends its own prompt again to the same session, after a one-line limit note (`limit_again_prompt`, added once). A limited fresh call that got an answer (cost above 0 and a session id) resumes that session with `limit_resume_prompt`. A fresh call that got no answer reruns its initial prompt. B — always resume with `limit_resume_prompt`. C — judge "answered" from cost for every call.
- **Chosen**: A. It keeps the grade round's findings and follows the plan's rule for a fresh session. B and C drop the findings when the pinned CLI reports cumulative cost. This was raised by code-review round 1 as a should-fix and fixed.
- **Effect on plan**: none — contained within Step 2.
- **Plan impact**: minor
- **Revisit if**: the CLI gains a per-call field that says whether a resumed call was answered.

### Decision (Step 2) — A pin without usage-limit.mjs, and the test knobs
- **Encountered**: the driver runs the bin from the pinned `jig/bin`, which an older base may not have. The plan also says the clock and sleep come from environment variables but does not name them.
- **Options**: A — when the pin lacks the bin (or it fails), still recognise the limit by `api_error == "usage_limit_reached"`, with the reset unknown, so the step stops `limited`; B — treat it as today's hard failure.
- **Chosen**: A. A limited stop with a record is strictly more informative, and it never waits on a guess. The knobs are `ANVIL_LIMIT_NOW_EPOCH` and `ANVIL_LIMIT_SLEEP_S`, beside the existing `ANVIL_RETRY_DELAY_S`. Both are validated as integers and documented in the driver's ENV block. `limit_wait_s` records the planned sleep (`wait_s` + 120).
- **Effect on plan**: none — contained within Step 2.
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 2) — Adversarial review rounds
- **Encountered**: the headless protocol's review of a Medium step with no 🔴 file and no user-facing surface, so one `code-review` reviewer and no `design-review`.
- **Options**: A — work each finding round by round until a clean round; B — log should-fix items instead of fixing them.
- **Chosen**: A. Round 1 (tree eca57a0, code-review at its default model): 0 blockers, 1 should-fix. A resumed call's `total_cost_usd` includes earlier spend, so the grade round's findings could be lost after a limit. This was a correctness risk, so it was fixed (see "What a resume after a limit sends"). Round 2 (tree 868c606, code-review at its default model, as a returning reviewer): the should-fix was resolved, 0 blockers, 0 should-fix, PASS. One 🟢 note was left unfixed: a grade round that runs as a fresh call (only when the DONE session reported no `session_id`, which the pinned CLI does not do), gets an answer and then hits a limit is resumed with `limit_resume_prompt` rather than its own prompt. The round-1 code behaved the same.
- **Effect on plan**: none — contained within Step 2.
- **Plan impact**: none
- **Revisit if**: a DONE result without a `session_id` is ever observed.

### Decision (Step 3) — A misplaced or malformed requires marker is a render error
- **Encountered**: the plan says what a well-formed `# jig:requires <key>` first line does, but not what happens to a `# jig:requires` line anywhere else in a template, or to a first line that starts that way but is malformed (`# jig:requires ci.a extra`).
- **Options**: A — `renderWorkflow` refuses any line that starts `# jig:requires` unless it is a well-formed first line, naming the file and line; B — treat such a line as an ordinary YAML comment and always render the template.
- **Chosen**: A — B would silently install a workflow that its author meant to gate. A follows the existing `renderBlocks` rule that a block marker which is not a whole line is a render error. config-check reads the marker only from line 1 of a `jig/ci` template, using the same exported `REQUIRES_LINE`, so the two bins agree on what counts as a marker.
- **Effect on plan**: none — contained within Step 3. Step 9's template opens with the well-formed line its DoD pins.
- **Plan impact**: minor
- **Revisit if**: a template ever needs the literal text `# jig:requires` on a later line.

### Decision (Step 3) — The marker's key is a separate `requires` field on a token site, not `guard`
- **Encountered**: "tokens inside a marked template count as guarded by the marker's key, as tokens inside an `{{#if}}` block do". A token can sit inside an `{{#if}}` block in a marked template, and a site has only one `guard`.
- **Options**: A — add a `requires` field to every token site after the marker, and have `usedBy` skip a site whose `guard` or `requires` is the key; B — overload `guard` with a list.
- **Chosen**: A — `.guard` has a single reader (`usedBy`), so a new field keeps the existing shape and makes both guards hold at once. The marker site itself is `marker: true` with `requires`, and an unknown key gets its own message, "… open(s) with `# jig:requires <key>`, which is not an adapter config-check knows", under the existing `token` rule. The message avoids the word "require(" because `__tests__/selfContained.test.ts` treats `require(` as a computed load.
- **Effect on plan**: none — contained within Step 3.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 3) — Review rounds
- **Encountered**: the adversarial review this step requires. The step is Medium, and all its files are 🟡/🟢.
- **Options**: A — end on the first quiet clean round; B — run another round for the nits.
- **Chosen**: A — Round 1, tree 975338b32ff14a451643b9784c18f78b463db86f, one `code-review` at its default model: verdict PASS, 0 blockers, 0 should-fix. A nit never starts a round. The four nits are logged here unchanged:
  - "a byte-order mark before the marker, or a near-miss spelling (`# jig:require …`, `# JIG:requires …`, `# jig: requires …`), is not recognised and is not refused either", so the template always renders. Mitigations: the existing YAML parse of every rendered template catches the byte-order-mark case, and Step 9's DoD pins the exact first line.
  - "the file read for `switchedOff` happens outside `add`'s try/catch", so an unreadable template throws a raw `EACCES` that drops the errors gathered so far. The command still exits 2 with the error.
  - "the unknown-key message lists every file that uses the key", including one that only renders `{{config.<key>}}`.
  - "config-check says nothing about a misplaced or malformed marker", while sync-jig refuses it.
- **Effect on plan**: none
- **Plan impact**: minor
- **Revisit if**: a near-miss marker spelling ever reaches a shipped template.

### Decision (Step 4) — What counts as a worker's fragment, an artifact and a `worker: failure` conclusion
- **Encountered**: the step names "no fragment", "no artifact" and "a conclusion of `worker: failure`" as signs of a runner death, without saying how integrate reads them.
- **Options**: A — fragment: the worker branch's `escalations.md` holds an open question the plan does not already hold, or cannot be asked; artifact: anything at `<records>/anvil-step-<N>`; conclusion: exactly `worker: failure` after trimming. B — fragment: any `escalations.md` file on the branch; artifact: only a directory there. C — conclusion: any text containing `worker: failure`.
- **Chosen**: A — a retried worker restarts from the branch its earlier attempt pushed, which still carries its answered question (the case `escalationFragment` already skips), so B would turn a second runner death into a `real` step and never retry it. Anything at the artifact path, a symlink included, counts as an artifact, so a doubtful step is never retried. `worker: failure` alone is what the results read writes when the worker died and push had nothing to push (`ci/anvil-step.yml` push job); `worker: failure, push: failure` is another failure and classes `unknown`. Without `--records`, integrate knows of no artifact.
- **Effect on plan**: none — contained within Step 4. Step 6 writes the logs and passes `--logs` and `--retry`.
- **Plan impact**: minor
- **Revisit if**: a measured runner death leaves a different push conclusion, or an `anvil-step-<N>` artifact.

### Decision (Step 4) — The shapes of the RETRY report, the limited question and option A
- **Encountered**: the step names the RETRY verdict, the limited question and option A's two pointers, but not their exact text or fields.
- **Options**: A — `retry: [steps]` only on a RETRY report, its withheld escalations dropped and a note added; the limited question names the limit and the record's `reset_at` when it is an ISO time, else says the reset could not be read; option A names the `anvil-step-<N>` artifact when a record or an artifact exists, else the step's worker job log. B — `retry: []` on every report.
- **Chosen**: A — no report gains a `retry` key unless it retries, and Step 6's `jq '.retry // []'` reads both. A failed step does gain a `class` key on every report, with or without `--retry`; the graph reads only `verdict`, `head`, `escalations` and `asked` from the report. The plan makes a `real` step's `kind: question`, the limited question and option A's two pointers unconditional, so those change without `--retry` too; only RETRY waits for the flag. The limited question keeps the did-not-finish reason (the job conclusions) and an unaskable fragment's problem before the reset. The record comes from the worker's artifact, so `reset_at` must be exactly `YYYY-MM-DDTHH:MM:SS[.mmm]Z` and parse as a date, and `limit` must be `session` or `weekly`, before either reaches the plan. `failure-class.mjs` reads at most the last 256 KiB of a log, refuses a symlink, and exits 0 on every classing, 1 on usage, as `usage-limit.mjs` does.
- **Effect on plan**: none — contained within Step 4.
- **Plan impact**: minor
- **Revisit if**: Step 6 or 7 needs `retry` on every report.

### Decision (Step 4) — RETRY needs the records, grades nothing, and doubts an unread branch
- **Encountered**: review round 1 found that `--retry` without `--records`, or with a records path that cannot be read, read a step's artifact as absent. It also found that the in-process grade ran before RETRY was decided, and that a failed fetch hid a question left on the worker's branch.
- **Options**: A — refuse `--retry` without `--records` (exit 2), count any `anvil-step-<N>` path error other than "not found" as an artifact, decide RETRY before the grade and skip it, and class a step `unknown` when its branch's fetch failed and `git ls-remote --exit-code` did not answer "no such branch" (exit 2). B — leave these to Step 6's wiring.
- **Chosen**: A — the plan says `infra` needs every sign and a retried wave grades nothing, and the bin is the contract Step 6 wires. A records directory that does not exist at all still means no artifact: download-artifact uploads nothing when every worker of the wave died, which is the case RETRY exists for. Step 6 should therefore pass `--retry` only when the records download step succeeded (residual).
- **Effect on plan**: Step 6 passes `--retry` only after a successful records download.
- **Plan impact**: minor
- **Revisit if**: download-artifact turns out to fail when no artifact matches its pattern.

### Decision (Step 4) — The shutdown line stays a 40-line window, as the plan says
- **Encountered**: review round 1 (code-review, haiku) noted that a worker that prints the shutdown line at the start of a line, leaves no `.anvil-runs` files and fails could class `infra`. It proposed accepting only the line followed by `##[error]The operation was canceled.` or nothing.
- **Options**: A — keep the plan's rule: the line at the start of one of the last 40 lines. B — require it to be the last line but for the cancel line.
- **Chosen**: A — the window is the plan's decided contract (Approach 2 and the Step 4 objective, with a mid-log fixture), and B would refuse a real death whose log gains one more runner line. A forged death also needs no record, no fragment and no artifact. It costs at most the two retries the attempt cap allows, then escalates as today. No merge, push or question is lost: RETRY drops only the forged step's own did-not-finish entry.
- **Effect on plan**: none.
- **Plan impact**: minor
- **Revisit if**: a retry is ever observed on a step whose runner did not die.

### Decision (Step 4) — Review rounds
- **Encountered**: Step 4 has two 🔴 files (`bin/failure-class.mjs`, `bin/integrate.mjs`), so round 1 ran three `code-review` tiers in parallel and later rounds one `code-review` at its default model.
- **Options**: A — the rounds below. B — n/a.
- **Chosen**: A. Round 1, tree cc0d31f0: code-review opus 0 blockers / 1 should-fix; sonnet 0 / 2; haiku 1 / 5. Every blocker and should-fix was fixed except haiku's worker-producible shutdown line, which was declined (the decision above), and haiku's report-shape item, answered by correcting this file. Round 2, tree 56e0fe60: code-review (default model) 0 blockers / 1 should-fix, the declined shutdown-line item repeated. It judged the round-1 blocker and every fixed item resolved; that round is final. Logged and left: code-review round 2, nit, "no test shows a base-merge conflict blocking RETRY". It goes through the same escalation-count guard the worker-merge conflict test covers. Round 1 nits left: `--retry` and `--logs` are accepted silently by `grade` and `escalate`, as `--records` already is; a record's `decision` text reaches the plan through `clean()` and keeps `·` (pre-existing, and the parser still reads its own `kind`); the CLI's `--record` follows a symlink, which integrate never passes it.
- **Effect on plan**: none.
- **Plan impact**: minor
- **Revisit if**: n/a.

### Decision (Step 5) — A malformed or unreadable changed-files list exits 2, and `--changed-files` stands alone
- **Encountered**: the plan says `plan-from-pr --changed-files` exits 0 for one added plan and "exit 3 otherwise", but not what a list line without a `<status>\t<path>` shape, an unreadable file, or `--changed-files` given with `--branch`, `--body-env`, `--body-file` or `--print-dir` does.
- **Options**: A — exit 2 for all of these, the bin's existing "usage or config error" code, and keep 3 for a well-formed list that is not one added plan; B — exit 3 for everything that is not a hit.
- **Chosen**: A — a malformed list means the workflow that wrote it is broken, which is not the same answer as "this pull request is not plan-only", and the bin already separates "no plan named" (3) from an error (2). Both codes dispatch nothing, so the plan-merged workflow (Step 9) fails closed either way. Mixing `--changed-files` with the body or branch sources would make "first hit wins" ambiguous, so the combination is refused rather than ordered.
- **Effect on plan**: Step 9's workflow can tell a skip (3) from a broken list or an older base without the flag (2); a residual for Step 9 records this.
- **Plan impact**: minor
- **Revisit if**: the plan-merged workflow needs a malformed list to be a silent skip.

### Decision (Step 5) — `__tests__/selfContained.test.ts` changes although the step's Files list omits it
- **Encountered**: the plan gives `ci.autoDispatch` a `DEFAULTS` null, as `ci.awsEnvironment` has. `__tests__/selfContained.test.ts` pins the exact set of `DEFAULTS` keys (`DEFAULT_KEYS`), and it is in the step's own Verification command, so it turns red unless the pin gains the key.
- **Options**: A — add `ci.autoDispatch` to `DEFAULT_KEYS`; B — leave `DEFAULTS` without the key.
- **Chosen**: A — the Objective names the `DEFAULTS` entry explicitly, and the pin exists to make that list a reviewed change.
- **Effect on plan**: none — contained within Step 5.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 5) — Review rounds
- **Encountered**: the adversarial review this step requires. The step is Medium, its files are 🟡/🟢 and none is user-facing, so one `code-review` and no `design-review`.
- **Options**: A — end on the first quiet clean round and log its notes; B — fix the notes and run another round.
- **Chosen**: A — Round 1, tree 33646a011fdee6b6340b763ba1f13073abb603c6, one `code-review` at its default model: verdict PASS, 0 blockers, 0 should-fix. A nit never starts a round. Its three 🟢 notes are logged here unchanged:
  - "the slug pattern accepts names that git refuses as branch names": `x.lock.md`, `a..md` and `a..b.md` pass `SLUG` but `anvil/x.lock`, `anvil/a.` and `anvil/a..b` fail `git check-ref-format`. The plan pins "matches SLUG", so the check stays as written; it is carried to Step 9 as a residual.
  - "`added\tdocs/plans/x.md/` exits 0 and prints `docs/plans/x.md/`", because `path.posix.basename` and `dirname` drop a trailing slash. The files API never reports such a path.
  - "no command-line test passes `--config` together with `--changed-files`" (only `planFromChanges` is tested with it; the reviewer probed the command line and got `specs/y.md`, exit 0), and the combination test leaves out `--body-env` (the reviewer probed it: exit 2).
- **Effect on plan**: none — contained within Step 5.
- **Plan impact**: minor
- **Revisit if**: a plan file name that is not a valid branch name ever reaches the plan-merged workflow.

### Decision (Step 6) — `--retry` is wired live although publish handles RETRY only from Step 7
- **Encountered**: round 1's haiku reviewer blocked on the interim state: with `--retry` passed at attempt 0, a lone runner death answers RETRY, and until Step 7 publish still escalates, pushes and stops on it, now with no escalation entry to show.
- **Options**: A — wire `--retry` as Step 6 specifies and leave the downstream gates to Step 7; B — hold `--retry` back until Step 7, against Step 6's Definition of Done line ("passes --retry only below attempt 2").
- **Chosen**: A. The plan says "Nothing downstream changes in this step" and gives every gate to Step 7, in the same run and pull request. The interim state never runs: this repository's workflows render from the vendored `jig/ci` (v0.2.0, whose `jig/bin/integrate.mjs` names no `--retry`), and an adopter gets `ci/anvil-graph.yml` only from a release (A2), which follows Step 7. As a guard, the integrate step now also refuses a RETRY verdict it did not ask for (`--retry` not passed), so the cap of two retries is held by the workflow and not only by the bin. The round 2 reviewer checked this reasoning and answered "resolved".
- **Effect on plan**: none — contained within Step 6; Step 7 must land before any release of this tree (A1 already verifies Step 7).
- **Plan impact**: minor
- **Revisit if**: Step 7 does not finish and a release is cut from the integration branch.

### Decision (Step 6) — The worker-log read gives up after 120 seconds and says why `--retry` was withheld
- **Encountered**: round 1 nits (opus, sonnet): a hung `gh api …/logs` read would spend the integrate job's 30 minutes, and a wave that escalates instead of retrying left no trace of why.
- **Options**: A — `timeout 120` on each log read (a timeout is a failed read: no log, the step classes `unknown`) and one log line naming the attempt, the records download's outcome and the probe when `--retry` is withheld; B — leave both as the plan words them.
- **Chosen**: A — both fail closed and change no verdict; a failed read already classes `unknown` by the plan's own rule.
- **Effect on plan**: none — contained within Step 6.
- **Plan impact**: none
- **Revisit if**: a measured runner death's log takes longer than 120 s to serve.

### Decision (Step 6) — Review rounds
- **Encountered**: Step 6 touches a 🔴 file (`ci/anvil-graph.yml`), so round 1 ran three `code-review` tiers.
- **Options**: n/a — the round log.
- **Chosen**: round 1, tree `b862ea28`: code-review opus PASS (0 blockers, 0 should-fix, 3 nits), sonnet PASS (0, 0, 5 nits), haiku CHANGES_REQUESTED (1 blocker: `--retry` live before Step 7's publish gating; 1 should-fix: the Step 7 residual claimed the plan job's check made `attempt + 1` safe in base 10, while `08`/`09` pass it). Fixed: RETRY refused unless `--retry` was passed, the residual rewritten with the full gate and `$((10#$ATTEMPT + 1))`, `timeout 120` on the log read, the withheld-retry log line, and tests for a `--logs`-only and a `--retry`-only bin. Round 2, tree `ffdfe2b0`: code-review (default model) PASS, 0 blockers, 0 should-fix; blocker and should-fix both "resolved". Nits left as they are (sonnet, round 1 and 2): "`< /dev/null` and the numeric-id guard have no test", "the 'names both flags' test only checks substrings", "the read and integrate steps are not tested end to end" (Step 4's `failureClass.test.ts` covers infra → RETRY in the bin), "the `timeout 120` test only checks the text is present".
- **Effect on plan**: none — contained within Step 6.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 8) — The additions check refuses more than the plan lists, never less
- **Encountered**: the plan lists the path checks (stage-1 blob, regular non-binary file of one mode, not protected, not under `MEMORY_DIR_REFUSED`, not generated, not the plan, not JSON, not a lockfile, ADDITIONS) but not how "non-binary" is decided, whether the base's mode counts, or what a conflict with no conflict block in `git merge-file` classes as.
- **Options**: A — read the plan literally (NUL check only, ours and theirs modes only, zero blocks counts as ADDITIONS); B — refuse anything the union could damage or that the project marked as never auto-merged.
- **Chosen**: B. `additionsResolution` (`bin/integrate.mjs`) also requires all three stages to share one regular mode and each blob to be valid UTF-8 with no NUL byte; it classes the raw bytes, so a byte-order mark on one side only is a change to line 1. The path's `merge` attribute must be unspecified, set or `text` both in the tree the merge read (`attrSourceArgs`) and in HEAD, so `binary`, `-merge`, `merge=lfs` and any custom driver escalate even when integrate runs without `--merge-base`. Every basename ending in `.lock`, plus `go.sum` and `bun.lockb`, counts as a lockfile beside the plan's four. The plan path is compared normalized. Any error while checking (a temporary file that cannot be written, say) means no union, and a stopped merge that `git merge --abort` cannot undo is reset to HEAD or stops integrate. `isGenerated` is checked on all three sides, not only the base. `conflict-class.mjs` prints OTHER when `git merge-file` finds no conflict block, because then git's merge and `merge-file` disagree about the file. Its `--base` is optional: an absent one means add/add, so OTHER. Lines are compared trimmed, across every block of the file (a line both sides add in different blocks is refused too), and "a letter or digit" is Unicode (`\p{L}`, `\p{N}`). Every extra check only turns a union into today's escalation.
- **Effect on plan**: none — contained within Step 8; the escalation path is unchanged.
- **Plan impact**: minor
- **Revisit if**: a real additions-only conflict escalates because of one of the extra checks and a person would have accepted the union.

### Decision (Step 8) — The union written is the one classified, not `git merge-file --union`
- **Encountered**: the plan says to resolve each path "with the `git merge-file --union` path `unionResolve` already uses". Review round 1 (all three tiers) showed that `--union` merges at git's ZEALOUS_ALNUM level while the `--diff3` classification runs at EAGER. The union then fuses blocks 3 or fewer lines apart and duplicates the base lines between them, and writes a shared `});` or blank line once. Those are silent wrong merges of conflicts the classifier had passed.
- **Options**: A — keep `merge-file --union`, as the plan says; B — run `merge-file --union --diff3`, which happens to share the classifier's level; C — write the union `conflict-class.mjs` builds from the very blocks it classed (each block's ours lines, then its theirs lines, everything else as the diff3 output left it), staged through the same index path `unionResolve` ends in (`stageText`).
- **Chosen**: C. It makes "what was classed" and "what is written" one computation, so no git level or config can split them. `unionResolve` keeps `--union` for the memory union, unchanged.
- **Effect on plan**: the merged text differs from the plan's literal mechanism in the cases above, where it is now correct. Nothing else changes.
- **Plan impact**: minor
- **Revisit if**: a project wants a union to share the identical trailing lines both sides add (today it keeps both copies, as each side wrote them).

### Decision (Step 8) — Shape of a resolved step's record and the merge commit
- **Encountered**: the plan says to record `resolved: "additions"` "and the paths" on the step and in the run's notes, and to name the paths in the merge message, without naming the field or the wording.
- **Options**: A — `paths` (the field a conflict step already uses for its paths), with `union` kept for memory-unioned paths only; B — a new field such as `additions`.
- **Chosen**: A. A merged step now reads `{ step, status: "merged", union?, resolved: "additions", paths }`. `union` lists only the paths the memory union resolved and is left out when there are none. The note reads `Step <N>'s additions-only conflicts in <paths> were union-merged`. The merge commit's body is `Union-merged the additions-only conflicts in <paths>.` A conflict step's record is unchanged (`step`, `status`, `paths`, `reason`).
- **Effect on plan**: Step 11's README text can quote these shapes.
- **Plan impact**: minor
- **Revisit if**: the report or metrics start reading `paths` on merged steps and need the two meanings kept apart.

### Decision (Step 8) — Two of the memoryUnion cases change, not three
- **Encountered**: the plan says three `__tests__/memoryUnion.test.ts` cases (`:458-493`) append to `.claude/memory/area.md` and would now class ADDITIONS. Only two failed: "unions only reviewer memory … no merge base" and "unions nothing more when the merge base turns the union off …". The third in that range still unions the file through the memory union, which runs first.
- **Options**: A — change only the two cases that now union as additions; B — change all three.
- **Chosen**: A. Each changed worker now rewrites the `- base` line, so the conflict stays real. A new case, "with the memory union off, still unions a memory file both workers only appended to, as additions", shows the additions union taking such a file.
- **Effect on plan**: none — contained within Step 8.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 8) — Review rounds
- **Encountered**: Step 8 touches two 🔴 files (`bin/conflict-class.mjs`, `bin/integrate.mjs`), so round 1 ran three `code-review` tiers in parallel, and each later round ran one `code-review` at its default model.
- **Options**: n/a (the headless review protocol).
- **Chosen**: two rounds.
  - **Round 1**, tree `43e34d88e87cb5688d9c6ed587ff5d0b490fe80e`:
    - opus: CHANGES_REQUESTED, 1 blocker, 2 should-fix.
    - sonnet: CHANGES_REQUESTED, 2 blockers, 2 should-fix.
    - haiku: CHANGES_REQUESTED, 1 blocker, 2 should-fix.
    - The blockers: the `--union` write disagreed with the `--diff3` classification, and a stripped BOM let a line-1 change class as ADDITIONS.
    - All were fixed, along with every should-fix: exact-output tests, attributes read from HEAD too, a cross-block shared line, and fail-closed errors and abort. See the decisions above.
  - **Round 2**, tree `08da45d8cebb92f1b09b4ddaab3def753f45d57c`: `code-review` (default model) returned PASS, 0 blockers, 0 should-fix, and "resolved" for all nine round-1 items. Its one nit is logged here and not fixed: "`stageText` (`git checkout -- file`) reads the path as a pathspec … for a file named `:notes.md` with a `notes.md` beside it, the probe committed the correct union but checked out `notes.md` instead … Fix: `git(root, ["--literal-pathspecs", "checkout", "--", file])`". The commit is right, and integrate's fold commit resets the worktree to it (`commitText`), so only a later merge in the same run could trip on the stale file. It is carried as a follow-up residual.
  - Also logged, not fixed: the memory union's own `--union` fusing, which predates this step (follow-up residual), and same-key unions in YAML (Step 11 residual).
- **Effect on plan**: none — contained within Step 8.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 9) — How the ref read tells a started plan from a new one
- **Encountered**: the plan says a 404 from `repos/<repo>/git/ref/heads/anvil/<slug>` means "not started", a hit means skip, and any other answer stops. It does not say how the job reads the status from `gh api`, or what counts as a hit. Round 1's haiku reviewer cited GitHub's "Get a reference" docs: a ref that does not exist can answer 200 with an array of the refs it prefixes. A 200 would then skip a new plan `auth` while `anvil/auth-oauth` exists.
- **Options**: A — `gh api --include`, read the status from the first line, and skip only when the 200 body names exactly `refs/heads/anvil/<slug>` (an object with that `.ref`, or an array that holds it). A 200 array without it counts as absent and dispatches; any other 200 body stops. B — read `repos/<repo>/branches/<branch>` instead. C — treat any 200 as a hit.
- **Chosen**: A — it keeps the endpoint the plan names and reads the HTTP status rather than gh's error wording. Only an exact match skips, so a prefix answer cannot hide a new plan. A 200 array without the exact ref says the branch does not exist, so it dispatches. That is a narrow reading of the plan's "any other answer stops": the round-2 reviewer flagged it as a departure from the wording that is defensible. An empty, non-JSON or other-ref 200 body, a 200 with a non-zero gh exit, a 403, a 409, a 500 and a gh that printed nothing each stop red without dispatching. The spec pins every one of these.
- **Effect on plan**: none — contained within Step 9. The singular endpoint may well answer 404 for every miss, in which case the array path is purely defensive. A3 proves the live answer.
- **Plan impact**: minor
- **Revisit if**: A3 shows the endpoint answering an exact miss with anything but 404 or a prefix array.

### Decision (Step 9) — Which outcomes end green, which end red, and no setup-node
- **Encountered**: the plan says dispatch only on exit 0 and a 404, but not whether each non-dispatch ends the job green or red. It also leaves open whether the job sets up Node, given "the template installs nothing".
- **Options**: A — the expected non-dispatches end green with a `::notice::`: plan-from-pr's exit 3 (not one added plan, which is most merged pull requests) and an existing `anvil/<slug>`. Every fault ends red with an `::error::`: a base without `jig.config.json` or `jig/bin/plan-from-pr.mjs`, plan-from-pr's exit 2 (an older base without `--changed-files`, or a malformed list), a changed-files listing that fails, a slug whose `anvil/<slug>` fails `git check-ref-format --branch`, and any other answer to the ref read. B — every non-dispatch ends green.
- **Chosen**: A — a red run is the only signal a person sees when a plan they expected to start did not. The common case, a merged pull request that is not a plan, stays quiet. There is no `actions/setup-node`: the runner's Node runs the pinned zero-dependency bin, as the `dod-checks` job already does when it runs the base's `plan-from-pr.mjs` before its own setup-node. `__tests__/adoption.test.ts` also gains an assertion that the seventh template ships in the adopter's `jig/ci` while six workflows render.
- **Effect on plan**: none — contained within Step 9.
- **Plan impact**: minor
- **Revisit if**: red runs on stale bases become noise once every base carries this release's bins.

### Decision (Step 9) — A non-boolean `ci.autoDispatch` still renders the workflow; config-check stays the guard
- **Encountered**: round 1's haiku reviewer, should-fix: "bin/sync-jig.mjs:159-164,334 — switchedOff renders the workflow for any non-null, non-false ci.autoDispatch ("false", "yes", 0 all render …), while the flag refusal lives only in config-check, which sync never runs; refuse non-boolean flag values in the render path and test it". Also its test half: "the render helper never tries a non-boolean flag".
- **Options**: A — leave sync-jig as Step 3 built it and log it. B — make sync-jig refuse a non-boolean value for a marker whose key is a `flag` adapter.
- **Chosen**: A — Step 3 deliberately renders a marked template for `true`, `"yes"` and `1`, and `__tests__/optionalTemplates.test.ts:61` pins that. Reversing it is outside Step 9's Files. The typo is caught elsewhere. config-check refuses any `ci.autoDispatch` but `true`, `false` and a reasoned `null`, and `dod-checks` runs it on every pull request through `node jig/bin/validate-shim.mjs jig --project .`, which calls `checkConfig`. `config.schema.json` also types the key boolean-or-null, and this step's spec pins that config-check refuses `"true"` for it. The round-2 reviewer confirmed the rationale and repeated the item as should-fix, so it is logged here and carried as a follow-up residual.
- **Effect on plan**: none for Steps 10 and 11; a follow-up residual.
- **Plan impact**: minor
- **Revisit if**: a project renders without running config-check, or a second flag-gated template appears.

### Decision (Step 9) — Review rounds
- **Encountered**: the adversarial review this step requires. `ci/plan-merged.yml` is 🔴, so round 1 ran three `code-review` tiers in parallel, and the later round ran one `code-review` at its default model. No file is user-facing, so there was no `design-review`.
- **Options**: A — the rounds below. B — n/a.
- **Chosen**: A.
  - Round 1, tree e15242e9a7699fcc159e2b9b7078fd9243653e72:
    - opus: PASS, 0 blockers, 0 should-fix.
    - sonnet: PASS, 0 blockers, 0 should-fix.
    - haiku: CHANGES_REQUESTED, 1 blocker (a 200 prefix array would skip a new plan, fixed by the first decision above) and 2 should-fix. The array-body tests were added; the non-boolean flag item was logged in the decision above.
    - Opus's nit about the changed-files listing going red without an `::error::` was fixed in the same pass.
  - Round 2, tree d1d996472dc6c8ecf2d44763220d181e5b3eacf1, code-review at its default model: PASS, 0 blockers. The round-1 blocker and the array-body half of the test item are resolved. The should-fix list repeats only the logged non-boolean flag item, in two parts. That round is final.
  - Logged and left, round 2 nit: "`|| true` throws away jq's exit status", so a body of one valid JSON value followed by garbage is classed by its first value. GitHub sends no such body.
  - Logged and left, round 1 nits:
    - Re-running a green plan-merged run before wave 1 publishes `anvil/<slug>` dispatches again, and the graph's concurrency group queues the duplicate. Carried to Step 11's README.
    - A plan named `foo-s1.md` shares a branch name with plan `foo`'s Step 1 worker. This predates the step: `branchSlugs` already has it.
    - For `pull_request` events the workflow file comes from the merge ref, so a same-repo pull request closed unmerged runs its own copy of this file. Its author already holds write access.
    - `base.sha` on a closed event may be older than the true pre-merge tip. It is still the base's code; an older base fails closed.
    - The step order (pin before dispatch) is not pinned. Swapped, the job stops red.
- **Effect on plan**: none.
- **Plan impact**: minor
- **Revisit if**: n/a.

### Decision (Step 7) — The re-dispatch step checks `attempt` and sits right after the push
- **Encountered**: the plan says publish re-dispatches the same wave "after the push" with `attempt` plus one, but names neither the step nor what it does with an `attempt` that is not a number (the plan job admits only `^[0-9]+$`, but publish reads `inputs.attempt` directly).
- **Options**: A — a step "Dispatch this wave again (a worker's runner died)" right after "Push the integration branch", gated on `verdict == 'RETRY'`, that refuses a non-numeric `attempt` with `::error::` and exits 1, computes `$((10#$ATTEMPT + 1))` (the Step 6 residual) and lets a failed `gh workflow run` fail the step; B — the same, after the grade dispatch and next-wave dispatch; C — warn and go on when the dispatch fails, as the grade dispatch does.
- **Chosen**: A. Both other dispatches the RETRY path could meet are skipped on a retry, so the order changes nothing at run time, and right after the push reads as the plan words it. A failed re-dispatch must fail publish: the plan requires `retry=true` to be written only after the dispatch succeeded, so that a failed one leaves the output empty and the report turns the failed publish into a "the graph stopped" question. C would end the run silently, with neither a retry nor a report. Its name avoids the `Load`/`Escalate`/`Push` prefixes the Step 7 DoD line counts.
- **Effect on plan**: none — contained within Step 7.
- **Plan impact**: none
- **Revisit if**: a re-dispatch is ever meant to survive a failed `gh workflow run`.

### Decision (Step 7) — `waveRetry.test.ts` evaluates the gates with its own expression evaluator and sweeps the workflow for them
- **Encountered**: the plan asks the test to "evaluate each gate's expression with the verdict `RETRY` and `graded` empty"; the repository has no Actions expression evaluator.
- **Options**: A — a small in-test evaluator for the operators and functions the graph's gates use (`!`, `&&`, `||`, comparisons, `fromJSON`, the status functions, with the implicit `success() &&` of a gate that names none), plus a sweep that finds every job and step `if:` reading `needs.integrate.result`, `needs.integrate.outputs.verdict`, `needs.grade.result`, `steps.publish.outputs.graded`, `needs.publish.outputs.retry` or `needs.publish.result` and compares that set with the test's table; B — an npm package that evaluates Actions expressions; C — string pins only.
- **Chosen**: A. B adds a dependency for one test; C proves nothing about how a gate evaluates. The evaluator throws on a context path or a function it does not know, so a swept gate that also reads something new fails loudly rather than evaluating wrong, and the sweep makes a gate added later that reads one of those six fail the test until it is put in the table. A gate that reads none of them is not swept. The evaluator is checked by its own case, and a mutation (the old "Stop on an escalation" and report `if:`) turned two cases red.
- **Effect on plan**: none — contained within Step 7.
- **Plan impact**: none
- **Revisit if**: the graph's gates start using expression features the evaluator lacks (`contains`, `format`, object filters).

### Decision (Step 7) — Review rounds
- **Encountered**: Step 7 touches a 🔴 file (`ci/anvil-graph.yml`), so round 1 ran three `code-review` tiers.
- **Options**: n/a — the round log.
- **Chosen**: round 1, tree `83435cfe`: code-review opus PASS (0 blockers, 0 should-fix, 4 nits); sonnet CHANGES_REQUESTED (0 blockers, 2 should-fix: no pin that Load and Escalate lack `continue-on-error`, so "never pushes after a failed escalate" rested on the evaluator's default; the publish harness gave all three split steps one merged env); haiku CHANGES_REQUESTED (0 blockers, 3 should-fix: the re-dispatch test did not pin the `PLAN`, `BASE`, `WORKERS` and `MAX_PARALLEL` mappings; the same merged-env harness; no run of Load then Push with Escalate skipped, and no check that origin stayed put after a crashed escalate). Fixed all five, plus four nits: publish's "Download the grade" is skipped on RETRY (no red annotation on a healthy retry), the re-dispatch's log line names the retried steps from `integrate.json`'s `retry`, the workflow's header comment describes the retry path, and the sweep also covers `needs.integrate.result` and `needs.grade.result`. Round 2, tree `5f9648fd`: code-review (default model) PASS, 0 blockers, 0 should-fix; all five should-fix "resolved". Nits left as they are: (round 2) "the expressions for Load's `BRANCH`/`START`, Escalate's `PLAN`/`WAVE`/`BRANCH`/`STEPS` and Push's `BRANCH` are pinned nowhere, so the three split steps could disagree on `BRANCH` while green"; (opus) "a publish runner death or timeout between a successful `gh workflow run` and the Mark step leaves `retry` empty, so the report writes an open Step 0 entry while the retry is already queued" (the plan asks for the output as a separate last step; see the follow-up residual); (haiku) "'Re-run all jobs' on a run whose publish already re-dispatched queues a duplicate attempt", the same class as the existing next-wave dispatch; (haiku) "`wf.jobs["design-capture"]` assumes the host renders design capture" (the fixture host does); (sonnet) "no INTEGRATED with `graded=escalated` sweep case, and no chained Load→Push→Dispatch→Mark run on a RETRY" (Load→Push now runs against a real origin; Dispatch and Mark run separately).
- **Effect on plan**: none — contained within Step 7.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 10) — A `limit-resume` session counts as the session it continues
- **Encountered**: the plan counts a `limit-resume` session as feature time "(it continues the initial session)". The driver (Step 2) also writes a `limit-resume` session when a `retry` or the `grade` round hits a usage limit, and that session continues the retry or the grade round, not the initial session.
- **Options**: A — a `limit-resume` session takes the kind of the session before it in the row (feature after the initial session, repair after a retry or a grade round); B — every `limit-resume` session is feature time.
- **Chosen**: A. It follows the plan's stated reason, and B would count grade-round repair as feature work. The review window, which takes the first session's verdicts out of feature time, now runs from the row's start over the feature sessions plus the row's usage-limit wait. The wait is added only when every `limit-resume` session in the row continues the initial session: the row gives one `limit_wait_s` total, not one figure per wait. When the window holds that wait and one gap between the window's verdicts is long enough to hold it, the review span loses the wait. Verdicts on both sides of a wait then do not count the sleep as review (review round 1, sonnet), and review rounds that all fall on one side keep the work between them as review (review round 2). A row that waited twice in its initial work, with neither gap holding the summed wait, keeps the waits in its review span. In a row that waited both in the initial session and in the grade round, review in the resumed initial session stays counted as feature time.
- **Effect on plan**: none — contained within Step 10.
- **Plan impact**: minor
- **Revisit if**: the driver records each wait's length per session.

### Decision (Step 10) — Only a worker job that failed, was cancelled or timed out counts as dead
- **Encountered**: the plan counts "the job minutes of a worker that died without run logs" as plumbing instead of leaving the split unknown (`bin/metrics.mjs`, the orphan-worker branch). A worker job can also leave no run logs when it succeeded and its artifact was not read. There is also a second case: an Actions run with jobs but no run logs at all, which is what a one-step wave whose only worker died leaves.
- **Options**: A — dead means a graph worker job (`step <N> / worker` or `/ cloud`) whose `conclusion` is `failure`, `cancelled` or `timed_out`, and whose "Upload the step's records" step did not succeed. Such a job counts as plumbing under Retried attempts, in both the orphan branch and the run-without-logs branch. Any other worker without logs still leaves the split unknown, as today. That covers a success, no conclusion, an upload that succeeded, or a sequential `loop` job. B — every worker job without run logs counts as plumbing.
- **Chosen**: A. `readJobs` now keeps each job's `conclusion` and whether its records upload succeeded. B, and a conclusion-only test, would count real feature work as plumbing whenever the report's records download failed. A blocked or limited driver also concludes the job `failure` but uploads its records. The upload check was added after review round 1 (opus).
- **Effect on plan**: none — contained within Step 10.
- **Plan impact**: minor
- **Revisit if**: a runner death is ever seen to conclude the worker job `success`.

### Decision (Step 10) — The shapes of the Retried attempts column and the waited figure
- **Encountered**: the plan names a "Retried attempts" column, the dead-worker minutes "in that column", waited minutes "in their own figure", and a run-count sentence that "names retried runs", but gives none of their shapes.
- **Options**: A — per run, `retried: { attempts, runs, dead_workers }`, plus `minutes.retried` and `ms.retried` (the dead workers' job time, which is part of plumbing), `minutes.limit_wait` and `ms.limit_wait` (outside every other figure and the plumbing share), and `limit_waits`. `attempts` counts the step rows with `wave_attempt` above 0 and is null when no row carries the field (a local run, a cloud run, or an older driver). `runs` counts the Actions runs those rows came from. The cell reads `<attempts>` (`—` when null), followed by ` (<min> min lost)` when a worker died. A note gives the waited minutes. The report's sentence says how many of the runs were "a wave dispatched again after a worker's runner died". B — list the retried run ids in the sentence.
- **Chosen**: A. Both pooled and per-run figures follow the existing `minutes`/`ms` pattern. The run directories are Actions run ids only in the report's layout, so the sentence counts the runs rather than naming them. Every waited row's `limit_wait_s` is capped at that row's wall-clock outside its sessions, so a planned sleep that a signal cut short cannot push orchestration below what the jobs show. A row without `wall_s` subtracts none, which the driver never writes. (The residual said to subtract it as is, which this follows wherever the figures agree.) `retried.runs` keys each row on its records directory's first segment under the run, which is the Actions run id in the report's layout. The pooled row sums `minutes.retried` and `minutes.limit_wait` over every run, like the counts beside them. Neither figure depends on the split being known (review round 1, haiku).
- **Effect on plan**: Step 11 can document the column, the `limit_wait` figure and `wave_attempt` as shipped (residual written).
- **Plan impact**: minor
- **Revisit if**: the report should link each retried run.

### Decision (Step 10) — A resumed session's cost is noted as a possible over-count, not deducted
- **Encountered**: the Step 2 residual reports that the pinned claude includes a session's earlier spend in a `--resume` call's `total_cost_usd`. It asks Step 10 to take each resumed session's increase over the earlier figure "or note the over-count". This session cannot run claude to check that, and the claim was not measured in a run log the repository holds.
- **Options**: A — note it: when a step's sessions reuse a session id, the run's notes say how many resumed sessions may report the earlier spend as their own, and the cost stays as the rows give it; B — deduct the earlier figure of the same session id.
- **Chosen**: A. If the claim were wrong, B would silently undercount every grade round and retry, which is worse than a flagged over-count. The note fires on the repair fixture, and its expectation in `__tests__/metrics.test.ts` changed accordingly.
- **Effect on plan**: none — contained within Step 10.
- **Plan impact**: minor
- **Revisit if**: a measured run log shows a resumed call's `total_cost_usd` is cumulative; then deduct, and do the same for `duration_ms` if it is cumulative too.

### Decision (Step 10) — How the worker takes the deadline and the driver reads the attempt
- **Encountered**: the plan says the deadline is "the worker job's start plus its 350-minute timeout, taken in the job's first step", and the driver writes `wave_attempt`, without saying how either value travels or what an invalid one does.
- **Options**: A — a first step `Note the job's deadline` (`id: deadline`) writes `epoch=$(( $(date +%s) + 350 * 60 ))` to its outputs. "Run the step" passes `steps.deadline.outputs.epoch` and `inputs.wave_attempt` in its `env:`. The driver accepts `JIG_WAVE_ATTEMPT` as digits, leading zeros allowed as the graph's check allows them, read in base 10. Anything else stops it with an error, like the driver's other environment values. Unset is `wave_attempt: null`. B — write the deadline to `GITHUB_ENV`, and ignore an invalid attempt.
- **Chosen**: A. A step output is explicit and testable, and `__tests__/waveAttempt.test.ts` pins the script's 350 to the job's `timeout-minutes`. Every other environment value the driver validates stops it the same way, and the graph's plan job already refuses a non-numeric attempt, so the error is reachable only from a misconfigured caller. A digest named `step-<N>(.grade)?.l<K>` (a `limit-resume` session's) is read. Within one session, digests now rank by the grade round, then the turn count, then the `.r<K>`/`.l<K>` number. The driver numbers retries and limit waits independently, and a resumed transcript only grows, so the turn count says which digest is newer (review round 1, opus and sonnet).
- **Effect on plan**: none — contained within Step 10.
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 10) — Review rounds
- **Encountered**: Step 10 touches `ci/anvil-graph.yml` (🔴), so review followed the 🔴 rules. Round 1 ran three `code-review` tiers in parallel. Later rounds ran one `code-review` at its default model, briefed as a returning reviewer. No user-facing surface changed, so `design-review` did not run.
- **Options**: A — fix every risky should-fix, fix or log the rest, and end at the first clean round; B — log the risky items instead.
- **Chosen**: A.
  - Round 1 (tree aedc198; opus, sonnet, haiku): 0 blockers. Sonnet raised 1 should-fix: "the review window is widened by the row's limit wait, but reviewTime measures first-verdict-start to last-verdict-end, so verdicts on both sides of a wait count the sleep as review". Haiku raised 1 should-fix: "minutes.retried and minutes.limit_wait sum only measured runs while retried.dead_workers, retried.attempts/runs and limit_waits sum every run". Both were fixed. Nits fixed in the same pass:
    - a dead worker needs a graph job name and a records upload that did not succeed;
    - digests rank by turn count before the `.r`/`.l` number;
    - a row without `wall_s` subtracts no wait;
    - retried runs are keyed on the run directory.
  - Round 2 (tree 63503f7; code-review, default model): every round-1 item resolved, 0 blockers. 1 new should-fix: "the span loses min(waited, total idle between verdicts) whenever the window holds a wait, even when the wait does not fall between verdicts". It was fixed: only a single gap that can hold the wait loses it. A docstring nit was fixed too.
  - Round 3 (tree 2c2481e; code-review, default model): resolved, 0 blockers. It carried the 5 logged should-fix items below and added 1 nit. Clean, and final.
- **Effect on plan**: none — contained within Step 10.
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 10) — Should-fix items logged rather than fixed
- **Encountered**: five items, none of them a correctness or shipped-experience risk, carried through review rounds 2 and 3, plus one round-3 nit.
- **Options**: A — log them; B — fix each one and buy another review round.
- **Chosen**: A. Each is named here with its reviewer and quote:
  - (haiku, sonnet; code-review rounds 2 and 3) "ci/anvil-graph.yml:121,654 — plan and re-dispatch checks accept an attempt of any length (^[0-9]+$) while driver/anvil-orchestrate-ci.sh:282 refuses more than nine significant digits". A RETRY passes `--retry` only at attempt 0 or 1, so only a hand dispatch with an attempt of 10 digits or more meets the refusal.
  - (haiku; code-review rounds 2 and 3) "bin/report.mjs:532-533 — retried and plain run-count sentences word the 'each Actions run counted once' clause differently". The plain branch keeps its existing wording on purpose. In a run with retries, one wave has several Actions runs, so the retried branch drops "wave's".
  - (haiku; code-review rounds 2 and 3) "bin/report.mjs:537 — only the first five notes print, so the new dead-worker / limit-wait notes can push older notes out". The new notes come after the cost lower-bound notes, and `metrics.json` keeps every note.
  - (opus, haiku; code-review rounds 2 and 3) "__tests__/report.test.ts — listed in Step 10's files but unchanged". The report sentence is covered in `__tests__/waveAttempt.test.ts`, which the step's DoD runs.
  - (code-review rounds 2 and 3) "a worker that failed in setup before the driver wrote anything uploads 'successfully' with no files (if-no-files-found: ignore), so it leaves the split unknown instead of counting as dead; conservative".
  - (code-review round 3, nit) a row that waited twice in its initial work, with verdicts on both sides of both waits, keeps both waits in its review span, because no single gap holds the summed wait. This was already recorded under "A `limit-resume` session counts as the session it continues".
- **Effect on plan**: none — contained within Step 10.
- **Plan impact**: minor
- **Revisit if**: an attempt of ten or more digits is ever dispatched, or the report's notes are seen cut off.

### Decision (Step 11) — Where the release's documentation sits in the README
- **Encountered**: the step lists what to document but not where; four Step 11 residuals ask for the additions union, the plan-merged workflow, the retried wave and the Step 10 metrics "as they shipped", in detail, and one asks for `ci.autoDispatch` in the nullable-adapter list.
- **Options**: A — four `###` subsections at the end of `## The graph` (Usage limits, A retried wave, The additions union, Dispatch on merge), a bold "An escalation line" paragraph after the graph's numbered list, a "Retries and waits in the metrics" paragraph after "What a run records for tuning", and the adopter-facing settings (`ci.autoDispatch`, the `# jig:requires` marker, `plan-merged.yml`, `JIG_PAUSE`) in "Adopting jig" steps 2, 6 and 8; B — one new top-level chapter holding all of it.
- **Chosen**: A — each fact sits beside the behaviour it changes, the way the README already documents the memory union and `design.capture`; the numbered graph list links to the new subsections. The README's bin list also gains the three new bins (`usage-limit`, `failure-class`, `conflict-class`), and the nullable list gains `design.capture`, which the residual noted was already nullable but missing.
- **Effect on plan**: none — contained within Step 11.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 11) — The duplicate-key caveat goes in the README, not in the plan's Open risks
- **Encountered**: a Step 11 residual asks to note the duplicate-key risk of the additions union "beside the ordering-sensitive-list caveat in Open risks". Step 11's Files are `README.md` and `CHANGELOG.md`, and the plan is a contract the integrate job folds into.
- **Options**: A — state both caveats (ordering-sensitive list, one key given two values) in the README's "The additions union" and in the CHANGELOG entry, and leave the plan untouched; B — also add a line to the plan's `## Open risks / assumptions`.
- **Chosen**: A — the residual's intent is that an adopter reads the caveat next to the ordering one, which the shipped docs now do; editing the plan outside its fragments is not this step's to do.
- **Effect on plan**: none — contained within Step 11.
- **Plan impact**: minor
- **Revisit if**: the plan's Open risks chapter is reused as user-facing documentation.

### Decision (Step 11) — Review rounds
- **Encountered**: the adversarial review of a Medium docs-only step with no 🔴 file: one `code-review` per round.
- **Options**: A — fix every should-fix the reviewer raised, since each was a factual error an adopter could act on; B — log them.
- **Chosen**: A. Round 1 (T1 `965c17e`, code-review, default model): 0 blockers, 5 should-fix, all fixed — the union note lives in integrate's JSON `notes`, not the report; `sync-jig` renders `plan-merged.yml` for any value but absent, `null` or `false` (only config-check holds it to a boolean, so the README now says so instead of "only `true` renders"); `JIG_PAUSE` stops only dispatch on merge, not a run under way; the CHANGELOG's union is all-or-nothing per merge, not per file; the report counts retried runs rather than naming them. The round's nits were fixed too: the 2-minute pad in the CHANGELOG, the attribute source named as the base branch's tip, a plan "directly under" `plan.dir`, the fuller list of plan-merged faults, and `failure-class.mjs` named as a bin rather than a command integrate runs. The residual that asked for "the report's notes" wording was itself inexact; the docs follow the code.
- **Effect on plan**: none — contained within Step 11.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 11) — Round 2 closes review; its two nits are logged
- **Encountered**: round 2 (T2 `533296c`, code-review, default model) answered "resolved" for all five round-1 items and returned PASS with 0 blockers and 0 should-fix, plus two nits.
- **Options**: A — end review on the clean round and log the nits; B — edit again, which would need another round.
- **Chosen**: A. Nit 1: "CHANGELOG.md:48-49: strictly, the condition covers every conflicted file *the memory union does not resolve*" — the README states the memory union separately, so the entry is left as is. Nit 2: "`ci/plan-merged.yml:7`: the template's own header comment still says `JIG_PAUSE` 'stops every dispatch'" — outside Step 11's Files; carried as a follow-up residual.
- **Effect on plan**: none — contained within Step 11.
- **Plan impact**: none
- **Revisit if**: n/a
