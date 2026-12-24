### Decision (Step 2) — The wording of the factory's "labels could not be read" comment
- **Encountered**: the plan fixes the text of the not-dispatched comment for `jig-overruled`, but says only that the factory comments "that the run is not dispatched because they could not be read" when the label read fails just before the dispatch.
- **Options**: A — say the answers are recorded, the labels could not be read so the run is not dispatched, link the factory run, and name the by-hand dispatch (plan and wave) to do unless the issue carries `jig-overruled`; B — a bare "not dispatched" sentence with no next action.
- **Chosen**: A — it follows the step's neighbouring failure comments ("dispatching wave N failed … Dispatch anvil-graph.yml by hand with plan `…` and wave N"), so a person reading the issue knows what to do and when not to.
- **Effect on plan**: none — contained within Step 2.
- **Plan impact**: none
- **Revisit if**: Step 3's README text quotes this comment and wants it shorter.

### Decision (Step 2) — Adversarial review: one clean round, nits logged
- **Encountered**: `ci/factory-decide.yml` is a 🔴 file, so three `code-review` reviewers ran in parallel on the whole staged diff (tree T1 `787752c8`).
- **Options**: A — fix the reviewers' nits and run another round; B — log them and end review on the clean round.
- **Chosen**: B — the only items raised were nits, and a nit never starts a round. Per-round counts: round 1, T1, code-review sonnet PASS (0 blockers, 0 should-fix), code-review haiku PASS (0, 0), code-review opus first attempt ended on an API error with no verdict, then a rerun on the same tree PASS (0, 0). The logged nits: (sonnet, haiku, opus) "`resolve()` maps `needs.answer.outputs.plan` to the fixed `PLAN`", so the job runs pin the wiring only structurally, which the plan prescribes; (opus) "the unread case matches only the comment prefix … nothing tests a read that succeeds but returns neither `true` nor `false`", and "nothing checks that the label read comes after the comments are posted"; (haiku) "`gh api …/labels?per_page=100` has no `--paginate`", which the find step's copies share; (haiku, opus) the guard posts nothing on the issue, as the plan specifies; (sonnet) "a pause set during that wait is not re-checked".
- **Effect on plan**: none — contained within Step 2. The label pagination and the pause both apply beyond this step and are carried as residuals.
- **Plan impact**: minor
- **Revisit if**: a project's issues carry more than 100 labels, or a refused factory recording goes unnoticed because it leaves no comment.
