### Decision (Step 8) — A referral from a failed session or from running out of time writes no record
- **Encountered**: the Step 8 residual from Step 7 asks whether a referral with `referral.cause` `session` or `time` writes a referral record. Such a referral comes from a failed CLI, an unset token, a budget stop or a slow run, not from an agent's judgement. A record makes the card a person's for good (Step 4's `referred` class).
- **Options**: A — only a referral the agents judged (`pm`, `letter`, `reviews`) writes a record, and a `session` or `time` referral writes none; B — every referral writes one, as the plan's first wording says.
- **Chosen**: A — under B one bad setup or slow run would hand every card it touched to a person for good. Both kinds still get a comment, and it says which: a judged referral "will not ask the agents about this card again", while an unjudged one says "a later factory run may ask them again". A run that re-asks costs at most one more chain, bounded by the cap and the ceiling. An unknown cause is skipped, with no record and no comment.
- **Effect on plan**: Step 9's `record` job may find nothing staged after a run that only had `session` or `time` referrals, while `--comments` still holds their bodies (residual to Step 9). The README (Step 12) should say which referrals are recorded.
- **Plan impact**: minor
- **Revisit if**: a project wants every referral to stick, failed sessions included.

### Decision (Step 8) — What a referral record and a recorded review must hold
- **Encountered**: the plan gives a referral record `referral: { pm, objections, at }`. It asks for "a pass from `po-review` and `tech-review`, and from `designer`" on a recorded answer, without saying how other review entries are read. The bundle is untrusted.
- **Options**: A — a referral record also keeps `cause` and `reason`, and only well-formed entries are kept: at most two PM answers with round 1 or 2, a decision of answer or refer, a letter `^[A-Z]?$` and text, and objections from the three reviewer roles, all clipped as the chain clips them. A referral is written only while its card is open, has no record yet, and was delegable on the plan as the bundle found it. A recorded answer's reviews may name only `po-review`, `tech-review` and `designer`, each once, all `pass`; any objection, an unknown role or a duplicate skips the card. B — copy the bundle's referral as it is, and accept any reviews that include the required passes.
- **Chosen**: A — `cause` is what tells an agent's referral apart from a failed session, and the Step 7 residual says `reason` holds no model text. A forged referral can only make a card a person's, but checking that it was delegable keeps a stray bundle from posting comments on a person's question. Reading the reviews strictly fails closed on the one path that writes an agent answer (🔴).
- **Effect on plan**: none — contained within Step 8.
- **Plan impact**: minor
- **Revisit if**: a fourth reviewer role is added; `REVIEWERS` here then grows with `ROLES` in `answer-chain.mjs`.

### Decision (Step 8) — How the bin writes, and undoes, a record
- **Encountered**: the plan says an existing record is never overwritten and that `record` creates the log directory. It does not say the order of the plan, record and comment writes, or what happens when one fails.
- **Options**: A — `createRecord` writes a temporary sibling and hard-links it to `<id>.json`, so the file appears whole and an existing name (a dangling symlink included) fails with `EEXIST`; the temporary file is removed whatever happens. `record()` writes each record as it goes and removes those it wrote when anything after them throws, the wave's computation included (round 1: `resumeWave` reads the run branch's config, which a worker writes). The CLI then writes the plan, then the comment bodies (`wx`, so an old body is never replaced). On any failure it removes the bodies and records it wrote, restores the plan (marked before the write, so a partial write is restored too) and exits 2. B — `decide.mjs`'s `writeRecord`, which renames over an existing file.
- **Chosen**: A — a rename replaces a record, which the plan forbids. A job that exits 2 leaves the checkout and `--comments` as it found them, apart from the log directory it created.
- **Effect on plan**: none — Step 9 fails the job on exit 2, before anything is staged.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 8) — The CLI's paths, and the configs it refuses
- **Encountered**: the plan lists the flags `--plan --bundle --log [--config] [--root] --comments --format=json`, without saying what each is relative to or what a bad log directory or config does.
- **Options**: A — as `card.mjs` does, `--plan`, `--log` and `--config` are relative to `--root`, and the config defaults to the config file there. `--bundle` and `--comments`, which the workflow keeps outside the checkout, are relative to the current directory. Every flag but `--format` is given once, `--root` included, and `--log` is required. Exit 2, with nothing written, for a missing config, a `factoryRules` problem (the Step 8 residual), or a config whose `factory.policy` is unset or `false` (off, as Step 3 reads it). Also exit 2 for a `--log` that is the root, lies outside it, or lies where config-check refuses `factory.log` (`factoryLogProblem`). The log is judged on its real path, through the deepest part that exists, before any directory is created, and again after. B — trust the given paths and classify with whatever the config holds.
- **Chosen**: A — every refusal fails closed before an agent answer is written. `--plan` must be a regular file, not a symlink, whose real path lies inside the root (round 1: a lexical check let a symlinked plan path take the write). Each card's `origin.ref` names the plan relative to the root.
- **Effect on plan**: Step 9 passes the pinned config and the run branch's log directory (residual).
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 8) — A bundle entry must match its card, once
- **Encountered**: the plan re-derives each card by id. A bundle entry also carries `step` and `sel`, and a forged bundle can name one card twice.
- **Options**: A — skip an entry whose `step` or `sel` differs from the re-derived card's, and skip a second entry for an id already seen; B — trust the id alone.
- **Chosen**: A — both cases can only come from a bundle the chain did not write, and a second entry would add a second comment for one card.
- **Effect on plan**: none — contained within Step 8.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 8) — The comment bodies: shape, refusals and extra exports
- **Encountered**: the plan fixes what `commentBody` holds. It does not say what a referral body is called, which letter its closing `/decide` line takes, or what happens when a step, selector or letter cannot sit safely in a code span.
- **Options**: A — export `referralBody` beside `commentBody`, and `createRecord` for its test. Close a referral with the default's letter, or the first option's when the default is not offered. Throw on a step that is not a whole number, a selector that is not `<8 hex>-<n>` or a letter that is not one capital. Leave out an option whose letter is malformed, and offer no overrule line for a letter that names two options, since `decide()` would act on the first. A referral's `reason` passes `prose`, like the model text, so it carries no backticks. Start every `/decide` line with `- ` inside a code span, so no line of a body opens with `/decide`. Name the `card:` rule from the Step 2 residual in both bodies. B — render whatever comes in.
- **Chosen**: A — those three fields are the only text placed in code spans, where `plain` cannot escape anything. `record()` gives the bodies only values it has re-derived from the plan.
- **Effect on plan**: none — Step 9 posts the files in `--comments`.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 8) — No design-review
- **Encountered**: the step adds the text of the factory's issue comments.
- **Options**: A — `code-review` only; B — `design-review` as well.
- **Chosen**: A — as in Step 10's decision: jig has no UI, and none of design-review's rules (states, CTA, forms, 360px, keyboard) apply to a bot's issue comment.
- **Effect on plan**: none
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 8) — `next` stays `dispatch` when the waves cannot be computed, with `wave: null`
- **Encountered**: round 1 (sonnet, haiku) showed that `resumeWave` returns null when the plan's graph has a finding, such as two steps of one wave sharing a file. With nothing left open, `record` then says `next: "dispatch"` with `wave: null`.
- **Options**: A — keep the plan's rule for `next` and report `wave: null`, which the Step 9 workflow must refuse to dispatch, as the relay does ("waves could not be computed, not dispatched", `ci/decision-relay.yml`); B — change `next` to `report` or `none` there; C — exit 2 and record nothing.
- **Chosen**: A — `report` would ask `report.mjs --blocked` for a question when none is open, and it exits 2 on that. `none` means nothing was recorded, which would give the commit the wrong message. Refusing would throw away a valid, reviewed answer because of a plan fault the graph run trips over anyway. A test pins `wave: null`, and a residual tells Step 9 to treat it as the relay does.
- **Effect on plan**: Step 9's `record` job checks `wave` before it dispatches (residual).
- **Plan impact**: minor
- **Revisit if**: the relay's handling of a null wave changes.

### Decision (Step 8) — Round 1 findings not taken
- **Encountered**: round 1 raised items this step leaves as they are.
- **Options**: A — leave each, with its reason; B — change the bin for each.
- **Chosen**: A —
  - "the bundle carries no option text or consequence, so an option edited between answer and record keeps the id and letter" (haiku, should-fix). The edit needs a person to push a change to an open escalation's options on the run branch while the factory's two jobs run. People answer with `/decide`, which changes only the status, and integrate guards the chapter against workers. The comment shows the recorded option's text, and the person can overrule it. Binding the text needs a digest in the bundle, a Step 7 shape change, so it goes to a follow-up residual.
  - "the referred branch counts agent answers from the plan as the bundle found it, the answered branch from the plan as it now stands" (haiku, sonnet, nit). Deliberate: a referral records the chain's judgement on the card it saw. Writing it cannot make a card delegable.
  - "a designer objection blocks on a card that is not a UI card" (haiku, nit). It fails closed, and the chain runs the designer only on a UI card.
  - "`#123` and `org/repo#9` still link" (all three tiers, nit). The plan's risk list names HTML, links, images and mentions, and `prose` is the renderer every jig comment uses.
  - "`hasRecord`, `oneLine`, `inert` and the limits copy card.mjs's and decide.mjs's" (sonnet, haiku, nit). Neither of those files is in Step 8's Files, and none exports them. `agentRecord.test.ts` pins that the record's reasoning is the plan's.
  - "`--log` is not compared with the config's `factory.log`" (opus, nit). Step 9 passes both from the same pinned config, and a log elsewhere is still refused when config-check would refuse it.
  - "a referred card's record stays `referred` after a person answers it" (haiku, nit). No reader needs it to change, and Step 4 reads any record as a person's card.
- **Effect on plan**: a follow-up residual for the option digest.
- **Plan impact**: minor
- **Revisit if**: people start editing open escalations by hand while the factory runs.


### Decision (Step 8) — Review rounds
- **Encountered**: the step holds a 🔴 file (`bin/agent-record.mjs`), so round 1 ran three `code-review` tiers in parallel on the whole staged diff, and later rounds one `code-review` at its default model. No `design-review` (decision above).
- **Options**: n/a — this entry logs the rounds.
- **Chosen**:
  - **Round 1** (tree `7f5bfde`):
    - opus: CHANGES_REQUESTED, 0 blockers, 2 should-fix (comment bodies left behind on a failed run; the "puts back the plan" test failed before the plan was written), 8 nits.
    - sonnet: CHANGES_REQUESTED, 0 blockers, 3 should-fix (records left on disk when the wave's computation threw after the loop; five guards no test pinned; `next: dispatch` with `wave: null`), 7 nits.
    - haiku: CHANGES_REQUESTED, 0 blockers, 5 should-fix (the same rollback gap and null wave, the same test, the option text not bound to the bundle, a lexical `--plan` check), 10 nits.
    - Fixed: every should-fix but the option-text binding (logged in "Round 1 findings not taken"), with the null wave kept and handed to Step 9 (its own decision above), plus most nits. A mutation check then killed each guard the reviewers had found unpinned.
  - **Round 2** (tree `31cdf00`), one `code-review` at its default model, briefed as returning: PASS, 0 blockers, 0 should-fix, 3 nits. It answered "resolved" for every round-1 should-fix and nit the worker fixed, "acceptable" for the null wave, and agreed that the option digest belongs in a follow-up residual. Review ended there: a clean round with no risky should-fix.
- **Effect on plan**: none.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 8) — Round 2 nits left as they are
- **Encountered**: round 2's reviewer listed three nits. Round 2 was the final round, so after it only the fragments may change.
- **Options**: A — log them; B — change the code and run another round.
- **Chosen**: A —
  - "one `try` wraps all the undo steps, and the plan is restored last. If removing any body or record throws, the plan is not restored": this needs a second failure during the undo, and Step 9 fails the job on exit 2 before anything is staged, so the checkout is thrown away.
  - "a partial body stays in `--comments` if the write fails after `wx` has created the file": the job fails on exit 2, and Step 9 posts bodies only after a successful run.
  - "four new guards no test pins (the `wx` flag on bodies, `planWritten` set before the write, createRecord's temp file on a failed write, the second log check after the directory is created)": the code does each, as the reviewer confirmed by reading it. They are test gaps, not defects.
- **Effect on plan**: none.
- **Plan impact**: none
- **Revisit if**: Step 9 starts posting bodies from a run that exited 2.
