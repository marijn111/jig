### Decision (Step 4) — What counts as a worker's fragment, an artifact and a `worker: failure` conclusion
- **Encountered**: the step names "no fragment", "no artifact" and "a conclusion of `worker: failure`" as signs of a runner death, without saying how integrate reads them.
- **Options**: A — fragment: the worker branch's `escalations.md` holds an open question the plan does not already hold, or cannot be asked; artifact: anything at `<records>/anvil-step-<N>`; conclusion: exactly `worker: failure` after trimming. B — fragment: any `escalations.md` file on the branch; artifact: only a directory there. C — conclusion: any text containing `worker: failure`.
- **Chosen**: A — a retried worker restarts from the branch its earlier attempt pushed, which still carries its answered question (the case `escalationFragment` already skips), so B would turn a second runner death into a `real` step and never retry it. Anything at the artifact path, a symlink included, counts as an artifact, so a doubtful step is never retried. `worker: failure` alone is what the results read writes when the worker died and push had nothing to push (`ci/anvil-step.yml` push job); `worker: failure, push: failure` is another failure and classes `unknown`. Without `--records`, integrate knows of no artifact.
- **Effect on plan**: none — contained within Step 4. Step 6 writes the logs and passes `--logs` and `--retry`.
- **Plan impact**: minor
- **Revisit if**: a measured runner death leaves a different push conclusion, or an `anvil-step-<N>` artifact.

### Decision (Step 4) — The shapes of the RETRY report, the limited question and option A
- **Encountered**: the step names the RETRY verdict, the limited question and option A's two pointers, but not their exact text or fields.
- **Options**: A — `retry: [steps]` only on a RETRY report, its withheld escalations dropped and a note added; the limited question names the limit and the record's `reset_at` when it is an ISO time, else says the reset could not be read; option A names the `anvil-step-<N>` artifact when a record or an artifact exists, else the step's worker job log. B — `retry: []` on every report.
- **Chosen**: A — no report gains a `retry` key unless it retries, and Step 6's `jq '.retry // []'` reads both. A failed step does gain a `class` key on every report, with or without `--retry`; the graph reads only `verdict`, `head`, `escalations` and `asked` from the report. The plan makes a `real` step's `kind: question`, the limited question and option A's two pointers unconditional, so those change without `--retry` too; only RETRY waits for the flag. The limited question keeps the did-not-finish reason (the job conclusions) and an unaskable fragment's problem before the reset. The record comes from the worker's artifact, so `reset_at` must be exactly `YYYY-MM-DDTHH:MM:SS[.mmm]Z` and parse as a date, and `limit` must be `session` or `weekly`, before either reaches the plan. `failure-class.mjs` reads at most the last 256 KiB of a log, refuses a symlink, and exits 0 on every classing, 1 on usage, as `usage-limit.mjs` does.
- **Effect on plan**: none — contained within Step 4.
- **Plan impact**: minor
- **Revisit if**: Step 6 or 7 needs `retry` on every report.

### Decision (Step 4) — RETRY needs the records, grades nothing, and doubts an unread branch
- **Encountered**: review round 1 found that `--retry` without `--records`, or with a records path that cannot be read, read a step's artifact as absent. It also found that the in-process grade ran before RETRY was decided, and that a failed fetch hid a question left on the worker's branch.
- **Options**: A — refuse `--retry` without `--records` (exit 2), count any `anvil-step-<N>` path error other than "not found" as an artifact, decide RETRY before the grade and skip it, and class a step `unknown` when its branch's fetch failed and `git ls-remote --exit-code` did not answer "no such branch" (exit 2). B — leave these to Step 6's wiring.
- **Chosen**: A — the plan says `infra` needs every sign and a retried wave grades nothing, and the bin is the contract Step 6 wires. A records directory that does not exist at all still means no artifact: download-artifact uploads nothing when every worker of the wave died, which is the case RETRY exists for. Step 6 should therefore pass `--retry` only when the records download step succeeded (residual).
- **Effect on plan**: Step 6 passes `--retry` only after a successful records download.
- **Plan impact**: minor
- **Revisit if**: download-artifact turns out to fail when no artifact matches its pattern.

### Decision (Step 4) — The shutdown line stays a 40-line window, as the plan says
- **Encountered**: review round 1 (code-review, haiku) noted that a worker that prints the shutdown line at the start of a line, leaves no `.anvil-runs` files and fails could class `infra`. It proposed accepting only the line followed by `##[error]The operation was canceled.` or nothing.
- **Options**: A — keep the plan's rule: the line at the start of one of the last 40 lines. B — require it to be the last line but for the cancel line.
- **Chosen**: A — the window is the plan's decided contract (Approach 2 and the Step 4 objective, with a mid-log fixture), and B would refuse a real death whose log gains one more runner line. A forged death also needs no record, no fragment and no artifact. It costs at most the two retries the attempt cap allows, then escalates as today. No merge, push or question is lost: RETRY drops only the forged step's own did-not-finish entry.
- **Effect on plan**: none.
- **Plan impact**: minor
- **Revisit if**: a retry is ever observed on a step whose runner did not die.

### Decision (Step 4) — Review rounds
- **Encountered**: Step 4 has two 🔴 files (`bin/failure-class.mjs`, `bin/integrate.mjs`), so round 1 ran three `code-review` tiers in parallel and later rounds one `code-review` at its default model.
- **Options**: A — the rounds below. B — n/a.
- **Chosen**: A. Round 1, tree cc0d31f0: code-review opus 0 blockers / 1 should-fix; sonnet 0 / 2; haiku 1 / 5. Every blocker and should-fix was fixed except haiku's worker-producible shutdown line, which was declined (the decision above), and haiku's report-shape item, answered by correcting this file. Round 2, tree 56e0fe60: code-review (default model) 0 blockers / 1 should-fix, the declined shutdown-line item repeated. It judged the round-1 blocker and every fixed item resolved; that round is final. Logged and left: code-review round 2, nit, "no test shows a base-merge conflict blocking RETRY". It goes through the same escalation-count guard the worker-merge conflict test covers. Round 1 nits left: `--retry` and `--logs` are accepted silently by `grade` and `escalate`, as `--records` already is; a record's `decision` text reaches the plan through `clean()` and keeps `·` (pre-existing, and the parser still reads its own `kind`); the CLI's `--record` follows a symlink, which integrate never passes it.
- **Effect on plan**: none.
- **Plan impact**: minor
- **Revisit if**: n/a.
