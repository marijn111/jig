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
