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
