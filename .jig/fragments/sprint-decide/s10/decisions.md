### Decision (Step 10) — The relay passes --log only for a log directory inside the checkout, retries without it, and names decide.mjs's own failure
- **Encountered**: two residuals for Step 10. `decide.mjs` checks `--log` on every answer, so a `factory.log` that resolves outside the checkout makes even a plain `/decide` exit 2. A record that is a symlink or not JSON also makes it exit 2, with no JSON `reason`, so the relay's "Not recorded" comment said only "decide.mjs failed (exit 2)". The plan says the log is "checked as a plain relative path" but not what happens when it is not. In round 1, opus and haiku showed that a log running through a regular file (ENOTDIR) still failed every answer. Opus also showed that a worker-planted corrupt record would block the overrule itself, so the run would go on, on the agent's answer.
- **Options**: A — the pin step drops a `factory.log` that is not a plain relative path (letters, digits, `.`, `_`, `-`, `/`; no absolute path; no `..`, `.` or `.git` segment), with a warning. The record step passes `--log` only when the resolved log is a plain path inside the checkout (the same characters), outside `.git`, and its nearest existing ancestor is a directory; otherwise it warns. It stages the plan and the record with `git --literal-pathspecs add`, because decide.mjs reports the record by its resolved path. When decide.mjs still exits 2 with `--log`, the step resets the checkout, records the answer again without `--log`, and the overrule comment names the failure. When decide.mjs fails with no reason in its JSON, the "Not recorded" comment quotes its first `decide: ` stderr line in a code span, backticks removed, clipped to 300 characters, with control characters made spaces, because V8's JSON error quotes the record's bytes. The step prints decide.mjs's stderr back to the job log with control bytes made spaces, `##[` broken and every line prefixed, so none of it reads as a workflow command (the runner also ends a line at a lone CR, and finds `##[` anywhere in one; the round-3 reviewer showed a prefix alone was not enough). B — fail the relay on a bad log or record; C — leave both residuals.
- **Chosen**: A — a bad or hostile log or record costs only the record update, never a person's answer, and never the overrule. The comment tells three cases apart: a record that was not found, a record that could not be updated (naming why), and no log read. decide.mjs's stderr still reaches the job log, because the step prints it back. `overruleRelay.test.ts` covers the log cases (named, absent, climbing, a symlink out of the checkout, a symlink into `.git`, a path through a file, a log that is a file, a log resolving to a name git reads as pathspec magic), the retry on an unreadable record, a record whose bytes hold CRs, a mention and a link, and the named failure. In round 2, the returning reviewer found the pathspec and CR gaps.
- **Effect on plan**: closes both Step 10 residuals. Without a factory section the relay behaves as before, plus one `--remove-label jig-overruled` call before each dispatch.
- **Plan impact**: minor
- **Revisit if**: config-check starts refusing such a `factory.log` (the Step 5 residual). The pin step's check could then go.

### Decision (Step 10) — What the overrule comment says, and how the label is created
- **Encountered**: the plan lists what the comment says but not its wording or format, nor how to "create the label when missing".
- **Options**: A — one `--body-file` comment: the confirmation; "This overrules the <role> agent's <letter> on: `<question>`"; the missing-record line when `record` is null; the label line, or, when the label write failed, that the run will not stop by itself and what to do (add the label, or cancel the run in progress); the line on a step that already ran and on a run with no wave left; when questions remain, a line saying that answering the next one resumes the run and removes the label; and a fenced `gh workflow run anvil-graph.yml …` line for resuming by hand, after removing the label. The label is made with `gh label create … || true`, which fails harmlessly when it exists. B — several comments, or a `gh label list` read first.
- **Chosen**: A — one comment per answer, like the relay's other paths. The resume line uses the plan's first wave with an unfinished step, or `<wave>` when none is left. The comment never starts with the blocked-report marker, so the relay never reads it as a question. `role` and `letter` come from the agent status, which `decide.mjs` parses as `[a-z-]` and `[A-Z]`.
- **Effect on plan**: none — contained within Step 10. Step 12's README can quote the label and the resume line.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 10) — No design-review
- **Encountered**: the step changes the text of a bot's issue comments.
- **Options**: A — `code-review` only; B — `design-review` as well.
- **Chosen**: A — jig has no UI. The only surface the step changes is CI comment text on an issue, which none of design-review's rules (states, CTA, forms, 360px, keyboard) apply to.
- **Effect on plan**: none
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 10) — Review rounds
- **Encountered**: the step holds a 🔴 file (`ci/decision-relay.yml`), so round 1 ran three `code-review` tiers, and each later round ran one `code-review` at its default model.
- **Options**: n/a — this entry logs the rounds.
- **Chosen**: four rounds. No blocker in any of them, and every should-fix was fixed and then answered "resolved" in the next round.
  - **Round 1** (tree 574050b):
    - opus: CHANGES_REQUESTED, 0 blockers, 2 should-fix. A log running through a file still failed every answer; a corrupt record blocked the overrule.
    - sonnet: PASS, 0 blockers, 0 should-fix, 7 nits.
    - haiku: CHANGES_REQUESTED, 0 blockers, 1 should-fix (the same log gap).
    - All three should-fix items were fixed: an ancestor-is-directory check, and a retry without `--log`.
  - **Round 2** (tree 00cb9a9): items resolved. 2 new should-fix: pathspec magic in the resolved record path, and CRs from V8's error escaping the comment's code span. Both fixed: a plain-path check on the resolved log, `git --literal-pathspecs add`, and control bytes made spaces.
  - **Round 3** (tree 57b10ee): items resolved. 1 should-fix: the job-log echo of decide.mjs's stderr could still carry a workflow command through a lone CR or `##[`. Fixed with `print_err`, with a test shown to fail on the old echo.
  - **Round 4** (tree 788de23): PASS, 0 blockers, 0 should-fix, 1 nit (below). This round is final.
- **Effect on plan**: none — contained within Step 10.
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 10) — Review nits left as they are
- **Encountered**: nits from the rounds that the final round did not fix.
- **Options**: A — log them; B — change the code, which would need another round.
- **Chosen**: A. None of them is a correctness or shipped-experience risk:
  - Round-4 reviewer, "`actions/setup-node@v4` registers a `tsc` problem matcher … a planted record `x(1,1): error TS1:` produces … a fake error annotation on a relay run that succeeded". The record's author controls about two characters of it, and it can mask, stop or set nothing. A record under `factory.log` is a worker's write only until Step 5's integrate refusal lands.
  - Round-1 sonnet, "`--remove-label … >/dev/null 2>&1 || true` is silent. A failed removal leaves a stale label that Step 11's publish will later read and stop on". Silence is deliberate: the call fails harmlessly on every project with no factory section, and publish's stop comment says to remove the label.
  - Round-1 haiku, "answering a later open question after an overrule dispatches the run and removes the label without saying so". The overrule comment says so when questions remain.
  - Round-1 sonnet and haiku, "the relay comment says the run 'stops before its next wave', but that stop is Step 11's job". Step 11 lands in the same run's pull request, so no release carries one without the other.
  - Round-1 sonnet, "`cut -c 9-308` clips by bytes under GNU cut, so a multi-byte character can be split". gh replaces invalid UTF-8.
  - Round-1 sonnet, "when questions remain, the confirmation appears twice". The plan says to post the blocked report exactly as today.
  - Round-2 reviewer, "no case where the retry fails too". Both runs share the plan-read path that the "fails without a log" test covers.
- **Effect on plan**: none
- **Plan impact**: none
- **Revisit if**: a project reports a stray annotation on a relay run, or a label that stayed after a person's answer.
