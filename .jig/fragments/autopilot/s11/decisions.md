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
