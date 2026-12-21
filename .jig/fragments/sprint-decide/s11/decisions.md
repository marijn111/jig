### Decision (Step 11) — The overrule step reads the verdict from `env:` to name the wave it stopped before
- **Encountered**: the plan lists `GH_TOKEN`, `PLAN`, `BASE` and `WAVE` for the new publish step's `env:`, yet its comment names wave N on a retry and N+1 before the next wave, which needs integrate's verdict.
- **Options**: A — add `VERDICT: ${{ needs.integrate.outputs.verdict }}` to the step's `env:`; B — read `.verdict` from `$RUNNER_TEMP/integrated/integrate.json`, as the retry dispatch reads `.retry`.
- **Chosen**: A — the step's own `if:` already reads that output, so the comment cannot disagree with the gate, and `env:` keeps `${{` out of the `run:` script as every other publish step does. A missing or odd file (B) would need its own failure path.
- **Effect on plan**: none — contained within Step 11; `overruleGraph.test.ts` pins the five `env:` keys.
- **Plan impact**: minor
- **Revisit if**: integrate's verdict output is renamed.

### Decision (Step 11) — publish's label read also fails closed on an unreadable answer, a non-numeric issue or a non-numeric wave
- **Encountered**: the plan names a failed `gh` read and a failing or silent `report.mjs` as the fail-closed cases; `gh` could also exit 0 with something other than `true` or `false`, `report.mjs` could print JSON whose issue is not a number, and the wave is a workflow input.
- **Options**: A — treat each as the plan's failed read (`overruled=true`, an error, exit 1, labels untouched); B — treat them as no label and dispatch.
- **Chosen**: A — the plan fails closed on every read it names, and a dispatch on an unread label is the one outcome the step exists to prevent. The wave is checked as digits and read base-10 before the comment, so no step exits non-zero after the comment is posted.
- **Effect on plan**: none — contained within Step 11.
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 11) — `report.test.ts`'s count of the graph's `report.mjs` calls now counts publish's
- **Encountered**: `__tests__/report.test.ts` ("is passed the base by … report runs") counts the raw template's lines that call the pinned `report.mjs` and expected two; the overrule step's read, which the plan requires to go through `report.mjs --trusted-ref`, is a third. The file is not in Step 11's **Files**.
- **Options**: A — update the pin to three calls, each of the first two passing `--trusted-ref "refs/remotes/origin/$BASE"`; B — write the call so the test's line filter misses it.
- **Chosen**: A — the test's intent (every read of the issue comes from the trusted base) holds and is now checked for the new call too; B would hide a call from the check that exists to cover it.
- **Effect on plan**: none — Step 10 edits the relay pins of the same file at a different place.
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 11) — publish reads the label through the REST labels endpoint, in any case
- **Encountered**: round 1 found that `.name == "jig-overruled"` misses a label GitHub matched case-insensitively (an existing `Jig-Overruled` that the relay's `--add-label` reuses), so the run would dispatch; and that `gh issue view` has no precedent under a token without `pull-requests`, which publish lacks (the DoD pins its permissions to `actions,contents,issues`).
- **Options**: A — `gh api "repos/$GITHUB_REPOSITORY/issues/$issue/labels?per_page=100" --jq 'any(.[]; (.name | ascii_downcase) == "jig-overruled")'`; B — keep `gh issue view --json labels` with an exact match.
- **Chosen**: A — the REST labels endpoint needs only `issues` access, as the relay's own `gh api …/issues/$ISSUE/comments` read does, and a case-insensitive match is how GitHub itself treats label names. The comment and the removal stay `gh issue comment` and `gh issue edit`, which the relay already runs under the same permissions.
- **Effect on plan**: none — contained within Step 11. Step 9's label check has the same case question (see the residual for Step 9).
- **Plan impact**: minor
- **Revisit if**: A2 shows the REST read refused under publish's token.

### Decision (Step 11) — The stop comment warns that re-running publish dispatches the wave
- **Encountered**: round 1 (code-review, haiku) should-fix: "the overrule step removes jig-overruled and exits 0, so the stop is one-shot: a re-run of the publish job reads no label and then dispatches wave N+1 or the retry".
- **Options**: A — keep decision 8's removal and say in the comment that re-running the publish job dispatches that wave, as resuming by hand does; B — leave the label on until a person resumes, which reverses decision 8 and the step's spec.
- **Chosen**: A — re-running a job is a person's deliberate act, the same go-ahead as resuming by hand; the plan removes the label so that a later run of the same plan is not stopped by a stale label. The comment now names the re-run.
- **Effect on plan**: none — contained within Step 11.
- **Plan impact**: minor
- **Revisit if**: R2b automates re-runs of failed or stopped jobs.

### Decision (Step 11) — Review should-fix items logged, not fixed
- **Encountered**: round 1 should-fix and nit items left as they are.
- **Options**: A — log each with its reviewer; B — change the step beyond its spec.
- **Chosen**: A, for each:
  - code-review (sonnet): "A fail-closed stop skips the integrated branch's grade dispatch … A transient `gh issue view` failure … turns an automatic retry into a human-facing stop … retry the `gh issue view` up to three times". The plan fails closed on a failed read by design; a stop on a transient read costs one `/decide` or manual dispatch, a missed overrule costs a wave on an overruled answer.
  - code-review (haiku): "`Mark the wave retried (after its dispatch succeeded)` … still runs on an overruled retry whose dispatch was skipped on purpose … the name is now false". The plan keeps that step as it is (decision 8), and its name is pinned across several suites.
  - code-review (haiku): "`:739` `-f wave=\"$((WAVE + 1))\"` … Bash evaluates arithmetic on the unvalidated `workflow_dispatch` input". Pre-existing, outside this step; the plan job checks the wave input against `^[1-9][0-9]*$` before publish runs.
  - code-review (haiku): "a label applied in the gap [between the read and the dispatch] does not stop that dispatch". Accepted by the plan ("The label's window" under Open risks).
- **Effect on plan**: none
- **Plan impact**: minor
- **Revisit if**: a stop on a transient label read is seen in practice.

### Decision (Step 11) — Review rounds
- **Encountered**: Step 11 touches a 🔴 file (`ci/anvil-graph.yml`), so round 1 ran three `code-review` tiers and later rounds one `code-review` at its default model.
- **Options**: A — stop at the first clean round with every risky should-fix fixed; B — keep reviewing the logged carry-overs.
- **Chosen**: A. Round 1, tree `11a20c9`: code-review opus PASS (0 blockers, 0 should-fix, 3 nits), sonnet PASS (0 blockers, 0 should-fix, 3 minor gaps), haiku CHANGES_REQUESTED (0 blockers, 1 should-fix: the one-shot stop on a publish re-run; plus nits). Fixed: the re-run warning in the comment, the REST and case-insensitive label read, the output written once, and the tests. Round 2, tree `f1a3156`: code-review (default model) CHANGES_REQUESTED, 0 blockers, every round-1 item "resolved", and 4 should-fix that are the carry-overs logged above, none new.
- **Effect on plan**: none
- **Plan impact**: none
- **Revisit if**: n/a
