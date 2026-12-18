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
