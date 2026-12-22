### Decision (Step 7) — The CLI takes `--plan <rel>`, the run's plan relative to the current directory
- **Encountered**: the PM prompt must name the run's plan path, but the step's CLI list has no flag for it, and `card.mjs`'s output names each card's id, not the plan's path.
- **Options**: A — a required `--plan <rel>`, resolved against the current directory (the run branch's checkout) and refused unless it is a file inside it; B — derive the path from the card ids and the plan directory, which would mean reading the config.
- **Chosen**: A — the workflow already holds the plan's path (it gave it to `card.mjs`), and a file checked inside the checkout is the one the session can read. Each session's row gets the path as given, the prompt gets it absolute.
- **Effect on plan**: Step 9's `answer` job passes `--plan` (residual).
- **Plan impact**: minor
- **Revisit if**: `card.mjs`'s output ever carries the plan's path.

### Decision (Step 7) — A round's reviewers run in parallel, and the deadline is checked before every session
- **Encountered**: the plan lists the reviewers but does not say whether they run one after another, or where the 120-second rule applies within a card's chain.
- **Options**: A — the reviewers of one round run at once, each with the same clamped timeout, and the time left is checked before the PM's session and before each round of reviews; B — run them one after another, checking before each.
- **Chosen**: A — a card's chain takes at most four session slots (PM, reviews, PM, reviews) instead of eight, so one full chain at the 600-second cap fits the 40-minute deadline, where run one after another it would not. Cards still run one after another, so a slow first card can leave the later ones referred with cause `time` (Step 8 residual). The reviewers' verdicts stay separate sessions, as decision 4 needs. A card that runs out of time mid-chain is `referred` with cause `time` and keeps the text of the sessions that were OK. A capped card stays `capped` even when time is short, because a cap is checked first and needs no session.
- **Effect on plan**: none — contained within Step 7.
- **Plan impact**: none
- **Revisit if**: A2 shows parallel sessions hit a rate or usage limit.

### Decision (Step 7) — The bundle's shapes the plan left open
- **Encountered**: the plan fixes the bundle's fields but not what a referral, a capped card or an answered card after a revision holds.
- **Options**: A — the shapes below; B — the plan's field list only, with no cause on a referral.
- **Chosen**: A —
  `referral` is `{ cause, reason, pm, objections }`. `cause` is `pm` (the PM referred), `letter` (a letter the factory cannot carry out), `reviews` (an objection to the revision), `session` (a session not OK, or OK with output outside its schema) or `time`. `reason` is the chain's own text, clipped to 300 characters, holding the session runner's reason and never model text. `pm` is every OK PM answer as `{ round, decision, letter, reasoning }`, and `objections` is every OK reviewer's objection as `{ round, role, objection }`;
  an answered card's `reviews` are the final round's, each `{ role, verdict, objection }` with an empty objection on a pass, so Step 8 finds a pass from every reviewer it requires. Round 1's objections to a revised answer stay out of the bundle;
  `revised` is true once the reviewers objected in round 1;
  `letter` and `reasoning` are empty on a referred or capped card, and a capped card has `referral: null` and `cost_usd: 0`;
  a card that is not delegable stays out of the bundle;
  `cost_usd` sums each session's `row.total_cost_usd`, with a missing one as 0, rounded to a millionth;
  the chain re-validates each session's output against its schema and recomputes `pickable(card)`, trusting neither the runner nor the card's own `pickable` field;
  `PM_SCHEMA.letter` is `^[A-Z]?$` (empty on a refer, as Step 3's charter says), `reasoning` 1 to 1,000 characters, `REVIEW_SCHEMA.objection` at most 500, and every field is required with no others.
- **Effect on plan**: Step 8 reads `referral.cause` to tell an agent's referral from a session that failed or ran out of time (residual).
- **Plan impact**: minor
- **Revisit if**: Step 8 needs the round-1 objections of an answered card for its comment.

### Decision (Step 7) — The CLI checks its inputs before any session, and refuses a precedent outside --add-dir
- **Encountered**: Step 8 records a `referred` card so that no later run asks the agents again. A broken setup (a missing charter, a policy outside the pin, an unset protected variable) would therefore refer every card for good if the chain started sessions and let each fail. The plan also says every path the prompt names, except the run's plan, lies under `addDir`.
- **Options**: A — exit 2 with no session started on a malformed cards file, a charter of the four roles that `session-run.mjs`'s `readCharter` refuses, a policy or base plan that is not a file under `--add-dir` (real paths), a run plan outside the current directory, a `--protect` variable that is unset or holds 8 characters or fewer, or a log holding a precedent record outside `--add-dir`. A missing or empty log outside it is fine; B — check nothing and let `session-run.mjs` refuse each session.
- **Chosen**: A — a setup fault fails the job, where a person sees it, and does not turn every card into a person's for good. The log is read as regular `*.json` files only, so a symlink is skipped, and a file that does not parse is no precedent. A record with no readable `answer.at` sorts last. Step 9 gives the chain an empty log directory under `$RUNNER_TEMP` on a factory's first answer, which this allows.
- **Effect on plan**: none — contained within Step 7.
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 7) — How the CLI reads a session-run result, and its own exit codes
- **Encountered**: `session-run.mjs` prints an `OK` verdict and then exits 2 when it cannot write `--row-out`. It refuses `--step 0`, while `report.mjs` writes Step 0 `infra` cards that the factory may answer. The plan gives the chain only exit 2 for errors.
- **Options**: A — read a session as OK only when session-run printed `OK` and exited 0, keep a non-OK verdict's row for its cost, and pass `--step` only for a step above 0 (the card id still names `s0`); exit 0 when the bundle was printed and written, 1 when sessions may have run but the chain failed or `--out` could not be written (the bundle is still printed first), 2 when no session ran; B — trust the printed verdict, and exit 2 on any error.
- **Chosen**: A — round 1's reviewer found both faults: an `OK` with no cost row, and every Step 0 card referred before a session ran. A distinct exit 1 tells Step 9 that sessions spent money even though no bundle file exists.
- **Effect on plan**: Step 9 reads exit 1 apart from exit 2 (residual).
- **Plan impact**: minor
- **Revisit if**: `session-run.mjs` ever accepts step 0.

### Decision (Step 7) — Review rounds
- **Encountered**: the step's adversarial review. A Medium step with no 🔴 file (`bin/answer-chain.mjs` is 🟡) and no user-facing surface, so one `code-review` per round and no `design-review`.
- **Options**: n/a — this entry logs the rounds.
- **Chosen**:
  - **Round 1** (tree `dedaac4`), `code-review` at its default model: CHANGES_REQUESTED, 1 blocker, 1 should-fix, 3 nits. Blocker: "processRunner always passes --step String(step); session-run.mjs:450 requires ^[1-9]\d*$, so every delegable Step 0 infra card … is referred with cause 'session' before any session runs". Should-fix: "processRunner ignores session-run's exit code: session-run prints verdict OK and exits 2 when --row-out cannot be written". Both fixed and tested (the exit-code decision above). Nits fixed: whitespace-only reasoning (`pattern: "\\S"`), this fragment's deadline arithmetic, and the `--out` failure, which now prints the bundle first and exits 1.
  - **Round 2** (tree `1fd431c`), the same reviewer briefed as returning: PASS, 0 blockers, 0 should-fix; it answered "resolved" for the blocker and the should-fix, and found 2 nits, logged below. That was a quiet clean round, so review ended there.
- **Effect on plan**: none — contained within Step 7.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 7) — Round 2 nits left as they are
- **Encountered**: round 2's reviewer listed two nits. Round 2 was the final round, so after it only the plan and the fragments may change.
- **Options**: A — log them; B — change the code and run another round.
- **Chosen**: A —
  "when session-run prints a non-OK verdict and also exits 2 because it could not write the row, the reason is `res.reason` alone … a missing row file under `--rows` goes unexplained in the bundle": the card is referred either way and its cost is still counted from the printed row;
  "If the `fs.rmSync(scratch)` in `finally` throws after sessions ran, `main` rejects and the top-level `.catch` exits 2": the scratch directory is one this process made under the temp directory, so the removal does not fail in practice; Step 9 fails the job on exit 1 and 2 alike (residual).
- **Effect on plan**: none.
- **Plan impact**: none
- **Revisit if**: Step 9 ever treats exit 2 differently from exit 1.
