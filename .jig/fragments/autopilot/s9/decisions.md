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
