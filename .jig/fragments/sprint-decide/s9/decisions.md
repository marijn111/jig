### Decision (Step 9) — The two jobs open alike, and only `answer` pins the base plan
- **Encountered**: the plan's "Both jobs" bullet lists the input check, the checkout, the pin, the marker read and the label check, then "pin the base plan … before any session". Only the `answer` job starts a session.
- **Options**: A — both jobs open with the same five steps: the input check, the checkout, setup-node, the pin, and the marker and label read. The input check, the pin and the read are byte for byte the same, and the checkouts differ only in `answer` dropping its credentials. Only `answer` pins the base plan. B — `record` pins the base plan too.
- **Chosen**: A — `record` never reads the base plan, so pinning it there only adds a way for a recorded answer to be lost. The spec pins the shared script steps equal, so the two jobs cannot drift. Both pin the same files, so a `record` run checks the config the same way the `answer` run did.
- **Effect on plan**: none — contained within Step 9.
- **Plan impact**: none
- **Revisit if**: `record` ever needs the goal chapters.

### Decision (Step 9) — How the scripts end on what the plan left open
- **Encountered**: the plan does not say what happens when the issue has no blocked report, when a comment body cannot be posted, when agent-record fails, or what to do with the comment bodies of a run that stages nothing (the Step 9 residual from Step 8 leaves that to this step).
- **Options**: A — no marker fails the job with an error. agent-record's failure is an error with no issue comment, since the blocked report already asks the person. With nothing staged the bodies are still posted, then the notice. A body that cannot be posted fails the job before the tail, so the run is never resumed on an answer the issue does not show. After a dispatch, one short comment says the wave was dispatched again, as the relay does. B — no marker or a failed post is a notice. Drop the bodies when nothing is staged.
- **Chosen**: A — a dispatch with no marker can only come from a mistaken or hand-made dispatch, and an error makes that visible. The bodies for a failed session or a timeout tell the person why no agent answered, and that a later run may ask again. Every answer must be visible on the issue before the run moves on: the overrule depends on that comment.
- **Effect on plan**: none — contained within Step 9.
- **Plan impact**: minor
- **Revisit if**: comment spam from repeated failed sessions becomes a problem.

### Decision (Step 9) — The CLI is installed outside the run branch's checkout, and the run branch comes from the checkout's own fetch
- **Encountered**: the `answer` job checks out the default branch without credentials, then must reach `origin/anvil/<slug>` and `origin/<base>`, and install the pinned Claude Code while the workspace may hold the run branch, which a worker writes.
- **Options**: A — the run branch and the base come from the refs the checkout's `fetch-depth: 0` fetched, with no later fetch (which would need credentials on a private repository). The install runs `npm i -g` from `$RUNNER_TEMP`, sets no `JIG_CLAUDE_BIN`, and fails unless `claude` resolves on an absolute PATH entry (the Step 9 residual from Step 6). B — fetch again with a token, and install from the workspace.
- **Chosen**: A — no token reaches the `answer` job's git, and no file from the run branch (such as an `.npmrc`) is in the install's working directory.
- **Effect on plan**: none — contained within Step 9.
- **Plan impact**: none
- **Revisit if**: actions/checkout stops fetching every branch at `fetch-depth: 0`.

### Decision (Step 9) — Smaller shapes the plan left open
- **Encountered**: the plan names the artifact but not its retention or what an empty one does. It says the policy is pinned into the pin directory beside `base-plan.md`, and gives no commit message for answers on several steps.
- **Options**: A — the artifact keeps 30 days and ignores missing files, so a failed chain still uploads its rows. A `factory.policy` named `base-plan.md` is refused, since the base plan would overwrite it. The commit names every step with a record, `decide(<slug>): agent answers, Step 2, 3` or `…: referrals, Step 3`. B — the defaults, and the first step only.
- **Chosen**: A — the rows are the cost evidence A2 reads, and the rest keep the pin and the history honest.
- **Effect on plan**: none — contained within Step 9.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 9) — Step 3's `roleCharters.test.ts` now lists the workflow a factory renders
- **Encountered**: `roleCharters.test.ts` pins every file a factory host renders, apart from the roles, and what drifts when the factory is switched off. The new template renders only for a factory, so both lists gain `.github/workflows/factory-decide.yml`. The file is outside Step 9's Files, and without the change Step 3's spec line goes red when this step is integrated.
- **Options**: A — update both pins in this step, and assert the workflow is absent without a factory and present with one; B — leave it, and let integrate's DoD grade stop the run.
- **Chosen**: A — the change is what this step is for, and the Step 3 human decision took the same fix forward for Step 11's `anvil-graph.yml`.
- **Effect on plan**: none — `roleCharters.test.ts` keeps its cases; one list gains the template and one case gains two lines.
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 9) — No design-review
- **Encountered**: the step's only user-facing text is the issue comments and notices the workflow posts, in jig's plain voice like the relay's.
- **Options**: A — the `code-review` agents only, three in parallel, since the workflow holds a write token (🔴); B — add `design-review`.
- **Chosen**: A — no component, page or style changes, so `design-review` has nothing in its scope to judge. Steps 8 and 10 decided the same.
- **Effect on plan**: none.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 9) — Decision records are staged by name, forced, and checked before the commit
- **Encountered**: round 1 (all three reviewers) found that staging the log directory as a pathspec silently skips a record that a `.gitignore` on the run branch matches. A worker may change `.gitignore`, since integrate guards only `.gitattributes` and `factory.log`. The answer would then be pushed, commented on and dispatched without its record.
- **Options**: A — stage each path in agent-record's `records` list by name with `git add -f`, then fail the step unless every one is in `git diff --cached --name-only`; B — stage them by name without `-f`, so an ignored record fails the job; C — stage the directory, as before.
- **Chosen**: A — a record must reach the branch whatever an ignore rule says, because the overrule and the referral's "will not ask again" depend on it. The check catches anything else that keeps a record out, before the push.
- **Effect on plan**: none — contained within Step 9.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 9) — A re-run after a failed comment or dispatch warns, and does not resume
- **Encountered**: round 1 (haiku, and a sonnet nit) found that when posting a comment or dispatching fails after the push, a re-run of `record` finds the cards closed, so agent-record writes no bodies and says `next: none`. The run then stays stopped, and the job goes green.
- **Options**: A — the record step outputs how many bundle cards agent-record skipped. On a re-run (`GITHUB_RUN_ATTEMPT` above 1) with `next: none` and a skip, the tail warns that an earlier attempt's comments or dispatch may be missing and says to dispatch by hand. Its notice no longer claims no answer was recorded. A first attempt never warns (round 2): its skips come from a person answering first, not from an earlier attempt. B — have agent-record re-emit the bodies and the tail for answers an earlier attempt of the same bundle recorded. C — leave it.
- **Chosen**: A — B changes `bin/agent-record.mjs` (Step 8's file, outside Step 9's Files) and its contract, which is filed as a follow-up residual. The first failure already names the hand dispatch, and with A a re-run no longer reports a false all-clear. The warning prints only a count, never the untrusted bundle's ids or reasons, so no bundle text can reach a workflow command.
- **Effect on plan**: a follow-up residual for agent-record.
- **Plan impact**: minor
- **Revisit if**: A2 or a live run shows comment posts failing in practice.

### Decision (Step 9) — Round 1 findings taken, and those left
- **Encountered**: round 1 also raised a re-run's artifact name clash (sonnet), a zero-padded issue number missing the relay's lock (opus and sonnet nits), a fragment claim that the opening steps were byte for byte the same though the checkouts differ (haiku nit), spec gaps (all three), and a label read without `--paginate` (haiku nit).
- **Options**: A — fix the first four: `overwrite: true` on the upload, the input checked as `^[1-9][0-9]*$`, the fragment corrected, and spec cases added for an ignored record, a card a person closes between the jobs, a chain that answers nothing, a chain that fails after sessions, the config checks, an unreadable comment list, the skip warning and a report that cannot be rendered. Leave the label read as it is. B — fix everything.
- **Chosen**: A — the label read matches publish's check (Step 11) word for word, and an issue with more than 100 labels is not a case R2a meets. Keeping the two reads the same matters more.
- **Effect on plan**: none — contained within Step 9.
- **Plan impact**: none
- **Revisit if**: a project labels issues heavily.

### Decision (Step 9) — Review rounds
- **Encountered**: the step adds a workflow that holds a write token (🔴), so round 1 ran three `code-review` tiers in parallel, and each later round ran one `code-review` at its default model on the fix.
- **Options**: per round, fix every blocker and every risky should-fix, and fix or log the rest.
- **Chosen**: three rounds, ending on a clean one.
  - Round 1, tree `e4e3e55`: `code-review` opus, sonnet and haiku. 0 blockers. Should-fix: opus 1, sonnet 2, haiku 2, the ignored-record item counted once per tier. All taken: records staged by name, forced and checked; `overwrite: true`; the re-run warning.
  - Round 2, tree `78344b2`: `code-review` (default). 0 blockers. 1 should-fix, fixed: the re-run warning also fired on a first attempt. 1 nit, fixed: the forced add had no error annotation of its own. Round 1's items: two resolved, and the re-run item accepted as deferred to the follow-up residual.
  - Round 3, tree `0821806`: `code-review` (default). PASS, 0 blockers, 0 should-fix, 2 nits (below).
- **Effect on plan**: none.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 9) — Round 3 nits left as they are
- **Encountered**: round 3 (`code-review`) left two nits: "a re-run whose first attempt failed before pushing … and whose bundle holds only capped cards, prints the warning anyway", since agent-record counts `capped` entries as skips; and "No test runs the new `git add -f` failure message".
- **Options**: A — leave both; B — count only some skip reasons, and add a test that forces `git add -f` to fail.
- **Chosen**: A — the warning prints only a count and says "if an earlier attempt … recorded them", so a stray one is noise, not a wrong action. Matching agent-record's reason strings would couple the workflow to the bin's prose. The guard is one bash line whose behaviour under `-e` is well defined.
- **Effect on plan**: none.
- **Plan impact**: none
- **Revisit if**: the agent-record follow-up residual lands. Then the re-run resumes and the warning can go.
