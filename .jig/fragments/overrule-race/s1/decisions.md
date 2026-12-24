### Decision (Step 1) — The mark's handed answer escapes U+0085, U+2028 and U+2029
- **Encountered**: the plan has the mark output `answer` "as one line of `JSON.stringify`". `JSON.stringify` escapes `\n`, `\r` and the other C0 control characters, but leaves NEL (U+0085), LINE SEPARATOR (U+2028) and PARAGRAPH SEPARATOR (U+2029) raw, and a comment may hold them.
- **Options**: A — write `JSON.stringify(answer)` with those three characters replaced by their six-character `\u` escapes; B — write `JSON.stringify(answer)` as it is.
- **Chosen**: A — the escapes are still valid JSON, so the record job's `fromJSON(needs.relay.outputs.answer || …)` reads back the same string, and the output stays on one line whichever line ends the runner reads in its output file. The test "hands on the card an overrule leaves out" pins it with a CRLF comment holding all three characters.
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 1) — How the "names a card" test and the mark's answer run
- **Encountered**: the plan names the test (the pinned `decide.mjs`'s `parseCommand`, then ``/^[`'"*([<]*card(?![0-9a-z])/i`` on its `text`) and asks for a small inline `node --input-type=module` script, but not how bash hands it the comment or reads back its result.
- **Options**: A — feed the script to node on stdin through a quoted heredoc, pass the comment, the pin's path and the selector as environment variables, and read the result from the exit status (the find step) or a file under `$RUNNER_TEMP` (the mark); B — pass the script with `-e` in a single-quoted shell string; C — read the answer back through `$(…)`.
- **Chosen**: A — the quoted heredoc keeps the regex's backtick and quotes as they are, with no shell quoting to get wrong, and the environment carries any comment byte for byte. The find step runs the test only when the answer is older than the marker, so an ordinary answer spawns no node. The mark checks the selector before it builds `answer`, so a missing selector outputs no `answer` and the record job reads the comment, which is the plan's fallback.
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 1) — The "a newer question" tests run the whole record job
- **Encountered**: the plan says the "a newer question" cases run the record job's find, record and ask steps.
- **Options**: A — run "Pin jig/bin", the find step, "Check the plan matches the lock", record and ask, in the job's order; B — run only the three steps it names.
- **Chosen**: A — the record step needs the pin's `log` output and the pinned `decide.mjs`, and running the guard between find and record shows the guard lets the job's own plan through, as the job will run it.
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 1) — Two tests beyond the plan's list pin the relay's copies of Pin and Find
- **Encountered**: all three round-1 reviewers found that no test kept the relay job's "Pin jig/bin" and "Find the blocked report this answers" equal to the record job's copies, and that no test ran the relay job's Find copy. Only the plan's DoD line checked it, outside the suite.
- **Options**: A — add two cases to `__tests__/report.test.ts`'s "decision-relay workflow" block: the copies are equal but for `BODY`, with each `BODY` value pinned, and both jobs' Find copies let through a stale answer that names its card and refuse one that does not; B — rely on the DoD line.
- **Chosen**: A — `factoryDecideWorkflow.test.ts:149` pins factory-decide's two find copies the same way. The new cases sit outside the `-t` filters the DoD counts, so those counts (4, 1, 3) hold.
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 1) — Review: should-fix items logged, not fixed
- **Encountered**: round 2's reviewer repeated these review items as open. None is a correctness risk the plan does not already accept, so they are logged here.
- **Options**: A — log them; B — change the pinned texts or steps.
- **Chosen**: A, item by item:
  - code-review (haiku): "the mark adds jig-overruled even when no answer was produced, and every later refusal in the record job says only 'Not recorded', so the label can stop the run with no comment saying why". The plan has the mark label after a failed `answer` and pins every refusal's text verbatim. Its Risks ("A recording refused after the mark", "An overrule whose mark failed") accept the label staying until publish, a person or the next answer removes it. The person did ask to overrule, and the refusal says how to repeat it with its card.
  - code-review (haiku): "no test evaluates the record job's BODY expression". The expression is GitHub's, and the suite has no engine for it. The DoD line and the new report test pin its exact text, and the "a newer question" case feeds the record steps the mark's parsed `answer`, which is what `fromJSON` returns.
  - Nits, also logged: the names-card regex is written three times, and no test ties it to `SELECTOR` (code-review opus); the "recording under the graph's lock" describe name, which the DoD pins (haiku); the header's "one writer at a time" holds once Steps 2 and 3 land, and Step 3 merges with this step in the run's one pull request (haiku); a relay job cancelled after the label skips `record` (haiku).
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: minor
- **Revisit if**: A2's live repeat shows a label left on with no recording.
- **Review**: Step 1 touches a 🔴 file (`ci/decision-relay.yml`).
  - Round 1, tree 3a133b38c10dbd8d6beb1e74bfd8c0b43218a3fc:
    - code-review (opus): CHANGES_REQUESTED, 0 blockers, 1 should-fix (pin the relay and record copies of Pin and Find equal).
    - code-review (sonnet): CHANGES_REQUESTED, 0 blockers, 1 should-fix (the same item).
    - code-review (haiku): CHANGES_REQUESTED, 1 blocker ("the record job waits on jig-graph-<plan> with queue: max, but the graph holder … is still in the default single queue"), 2 should-fix (the label after a refusal; the same copy item, with the `BODY` expression).
  - Round 2, tree 92877dc5af26882a4dd37eff530abecf8c97d97f, code-review (default model): CHANGES_REQUESTED, 0 blockers.
    - It answered "resolved" to the haiku blocker. Step 3 owns `ci/anvil-graph.yml`'s `queue: max` and depends on this step. The graph opens its pull request only after the last wave. And no workflow runs this template before A2 re-pins jig.
    - It answered "resolved" to the copy should-fix.
    - It repeated the logged items above, plus two fragment-only nits: the residual for Step 3, and the raw separators in this file. Both are fixed in the fragments after the round.
  - design-review was not run: the diff touches no UI surface, only a workflow, its tests and issue-comment texts the plan gives verbatim.
