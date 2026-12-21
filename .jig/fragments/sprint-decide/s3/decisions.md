### Decision (Step 3) — Every overlay under roles/ is refused while factory.policy is unset
- **Encountered**: the plan says an overlay at `roles/<name>.md` fails with `roles render only while factory.policy is set` when the factory is off, but not what an overlay under `roles/` that names no role (or a nested path) gets.
- **Options**: A — any overlay path under `roles/` gets the roles message while the factory is off, and the generic "no jig source renders it" (which now lists "a role") while it is on; B — the roles message only for a `roles/<name>.md` whose role exists, the generic message otherwise.
- **Chosen**: A — with the factory off no role renders at all, so the roles message is the true reason for every such overlay and points the adopter at the one switch that matters; with it on, the generic message names the missing source.
- **Effect on plan**: none — contained within Step 3.
- **Plan impact**: none
- **Revisit if**: roles ever render without a factory.

### Decision (Step 3) — The charters' output fields: an empty letter on a referral, an empty objection on a pass, and the clips Step 2 applies
- **Encountered**: the plan names the fields (`decision`, `letter`, `reasoning`; `verdict`, `objection`) but not what `letter` holds on a referral, what `objection` holds on a pass, or how long the text may run.
- **Options**: A — `letter` empty on `refer`, `objection` empty on `pass`, `reasoning` at most 1,000 characters and `objection` at most 500, the clips `decide()` already applies to the `Reasoning` and `Review` lines (Step 2); B — leave the shape to Step 7's schemas.
- **Chosen**: A — the charter is what the model reads, so it has to say it; matching Step 2's clips means nothing the model writes within its charter is cut when recorded. Step 7's schemas must agree (residual to Step 7).
- **Effect on plan**: Step 7's `PM_SCHEMA` must accept an empty `letter` with `refer`, and `REVIEW_SCHEMA` an empty `objection` with `pass`.
- **Plan impact**: minor
- **Revisit if**: Step 7 makes `letter` optional instead; then the charter's wording changes with it.

### Decision (Step 3) — The charters read the owner's word only from the default branch
- **Encountered**: round 1's reviewer showed that the plan's Goal, End result, Non-goals and a step's Objective and Changes are not guarded by integrate (`stepsContract` covers only headings, Depends on and Files), so a step worker can rewrite them on the run branch; and the designer's default slot found its standard through `CLAUDE.md` and the design skill in the working directory, which is the run branch.
- **Options**: A — every charter reads the goal chapters and the step's text from the plan's base copy, uses the run's plan only for the card and the ✅ DONE stamps (reading the rest, worker-folded residuals and decisions included, as a claim), and trusts the base copy where the two differ; the designer takes its standard only from the files the prompt names, including a design-system doc from the default branch, and with none named objects to a pick that brings in a component or pattern the step does not already use; B — keep the plan's looser wording ("the run's plan, for the card's step").
- **Chosen**: A — it is decision 6 of the plan applied to every role, not only the PM; the plan's own Step 3 bullet reads "the plan's goal chapters from the base copy the prompt names". A reviewer that cannot judge leans to an objection, as every charter says ("when in doubt, object").
- **Effect on plan**: Step 7's prompts must name the base copy and, for the designer, a default-branch design-system doc inside the `--add-dir` pin (residual to Step 7).
- **Plan impact**: minor
- **Revisit if**: Step 7 cannot pin a design-system doc; then the designer objects to every new pattern.

### Decision (Step 3) — factory.policy set to false counts as off, as a template's requires line does
- **Encountered**: the plan says roles render while `factory.policy` is "neither absent nor null"; `switchedOff`, which Step 9's `# jig:requires factory.policy` will use, also treats `false` as off. Round 1's reviewer flagged the mismatch (nit).
- **Options**: A — one predicate, `off` (absent, null or `false`), for both gates; B — the plan's literal wording, so a `false` policy renders the roles but not the workflow.
- **Chosen**: A — config-check refuses `false` for a `file` key anyway, so only an unchecked config reaches it, and then the charters and the workflow switch together.
- **Effect on plan**: none — contained within Step 3.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 3) — Review rounds
- **Encountered**: the step's adversarial review. A Medium step with no 🔴 file (`bin/sync-jig.mjs` is 🟡), and no user-facing surface, so one `code-review` per round and no `design-review`.
- **Options**: n/a — this entry logs the rounds.
- **Chosen**:
  - **Round 1** (tree 5a63629), `code-review` at its default model: CHANGES_REQUESTED, 0 blockers, 2 should-fix, 4 nits. Should-fix 1, the charters read the step's Objective and Changes (and po-review and tech-review the goal chapters) from the run's plan, which a worker can edit; should-fix 2, the designer found its standard through `CLAUDE.md` and the design skill in the run branch's checkout. Both fixed (the base-copy decision above). Nits 3 (a false claim in tech-review), 4 (`false` read differently from `switchedOff`) and 5 (no switch-off test) fixed.
  - **Round 2** (tree b74026b), the same reviewer briefed as returning: PASS, 0 blockers; should-fix 1 and 2 "resolved"; only nits left, logged below. Review ended here.
- **Effect on plan**: none — contained within Step 3.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 3) — Review nits left as they are
- **Encountered**: nits from the two rounds that the final round did not fix.
- **Options**: A — log them; B — change the code, which would need another round.
- **Chosen**: A. None is a correctness or shipped-experience risk:
  - Round 1, nit 5's message: "sync prints 'kept … not a sync-jig output', which is untrue for these files" (a role kept after the factory is switched off). It is the message every dropped `.jig/` output already gets (`bin/sync-jig.mjs`'s `kept` report); the behaviour is the plan's, and the test pins it.
  - Round 1, nit 6: "Nothing would catch `roles` being removed from CORE" (`bin/vendor.mjs`). `vendor.test.ts`, outside this step's Files, pins only `bin`.
  - Round 2: "the residual asks Step 7 for the default-branch design-system doc … but no config key or Step 7 flag names that doc". The Step 7 residual now says so, and a follow-up residual proposes the key; with none, the designer objects to new patterns, which fails safe.
  - Round 2: "an adopter overlay of the design-system slot that names a repo path … reopens should-fix 2". The rule "Take your standard only from the files the prompt names" sits outside the slot, so an overlay cannot drop it; an adopter's own overlay text is the adopter's choice.
  - Round 2: "'the owner's earlier answers' has no stated source now that … every decision in the run's plan … is a claim". The prompt's decision records are that source (the charter's input list names them, and an `overruled` one as the owner correcting an agent).
- **Effect on plan**: one follow-up residual (the design-system doc key).
- **Plan impact**: none
- **Revisit if**: a designer session objects to most UI cards for want of a design-system doc.
