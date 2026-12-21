### Decision (Step 5) — The forged-heading refusal covers every fragment, fenced or not
- **Encountered**: the plan says `fragmentProblem` refuses a fragment holding a `— Human:` or `— Agent (` heading, without saying which fragment kinds, or whether a heading inside a code fence counts.
- **Options**: A — refuse it in every fragment (escalations, residuals, decisions), inside a fence too, with up to three leading spaces; B — refuse it only in `decisions.md` and outside fences.
- **Chosen**: A — `fragmentProblem` is one check for all three kinds (`readFragments` in `bin/integrate.mjs` maps it over every fragment), and the readers (`report.mjs`, `metrics.mjs`, Step 4's `agentAnswers`) count headings without regard to fences, as the `### Step` rule already assumes. An honest worker never writes either heading, so nothing honest is refused. `__tests__/decideNote.test.ts`, which is outside Step 5's Files, used `fragmentProblem` to check that decide's own `— Human:` entry adds no structure; it now checks the lines after that heading, because the heading itself is what the new rule refuses.
- **Effect on plan**: none — contained within Step 5.
- **Plan impact**: minor
- **Revisit if**: a reader starts skipping fenced headings, or a fragment kind legitimately needs to quote an answer heading.

### Decision (Step 5) — integrate's factory.log check trusts the merge base's commits, compares in any case and counts the log path itself
- **Encountered**: the plan reads "its own commits" as `git log <ref> ^HEAD`. Three edge cases were left open: a worker that merged `origin/<base>` while the integration branch's own merge of it stopped, a record path spelled in another letter case, and a commit that replaces the log directory with a symlink.
- **Options**: A — `git log <ref> ^HEAD ^<merge base>`, case-insensitive, matching the directory path itself as well as anything under it; B — `^HEAD` only, matching exact case and only paths under the directory.
- **Chosen**: A — the default branch is trusted (decision 6), so its records are never a worker's forgery; a case twin or a symlink in the log's place could still mislead a reader on a case-insensitive checkout or through a link. `attributeFiles` and the new `decisionLogFiles` share one `ownFiles` helper. When the merge base cannot be read, no extra note is added (the memory note already says so, and `memoryUnion.test.ts` pins the notes), and the check is skipped, as it is without `--merge-base`.
- **Effect on plan**: none — contained within Step 5.
- **Plan impact**: minor
- **Revisit if**: records ever reach the run branch through a worker merge rather than through the relay or the record job.

### Decision (Step 5) — config-check refuses a factory.log in jig's state or overlapping plan.dir or memory.dir (the Step 5 residual)
- **Encountered**: the residual asks config-check to refuse a `factory.log` under `.git`, `.jig/…`, `jig/…`, `plan.dir` or `memory.dir`, because integrate now refuses a step branch that touches it. `bin/config-check.mjs` is not in Step 5's Files, and the residual does not say whether a log that *contains* the plan directory counts, or what to do about `.claude/agent-memory` or `.anvil-runs`.
- **Options**: A — a new exported `factoryLogProblem`: refuse `.git`, `.github`, `.jig`, `jig`, `.claude` and `.anvil-runs` (any case) and any overlap with `plan.dir` or `memory.dir`, in either direction; B — reuse `MEMORY_DIR_REFUSED` and refuse only a log inside those directories.
- **Chosen**: A — a log that holds `plan.dir` (say `docs`) refuses every step just as one inside it does, and `.claude/agent-memory` is written by every worker's reviewers, which `MEMORY_DIR_REFUSED` does not cover. The comparison ignores case, as the guardrail's does.
- **Effect on plan**: closes the Step 5 residual. A project that already set such a log (none has one yet; the factory section first ships in this plan) is refused by config-check.
- **Plan impact**: minor
- **Revisit if**: a project needs its decision log inside `.claude/` or beside its plans.

### Decision (Step 5) — How the guardrail finds a recording bin, and where the log rule reads its directory
- **Encountered**: the plan names the forms to catch, but not which `npx`, `npm` and `node` options take a value, nor what to do with a glob, a computed script name or an unusable `factory.log`. Round 1's reviewers showed that a scan which stops at the first word after an unlisted option lets `node --disable-warning X bin/decide.mjs` run.
- **Options**: A — fail closed. For `node`, after an option the scan does not know takes no value, a word that is not a script file (`.js`, `.mjs`, `.cjs`, `.ts`, …) is read as that option's value and the scan goes on. Launchers (`npx`, `bunx`, `pnpm`, `yarn`, and `npm` up to `exec`/`x`) read each word after a flag as a possible value, and check it as a recorder. Every `-c`, `--call`, `--call=` and `-…c` call string is checked as a command. A glob or brace list matching a recorder counts, and so does a `node` script whose file name (its last path part) is built from a variable; B — read the first word after the flags as the program, with fixed lists of value-taking options.
- **Chosen**: A — B lets any unlisted option hide the script. A's cost is a rare false denial, such as `npx --yes cowsay decide.mjs` or `node $SCRIPT`; a worker writes the name literally instead. `command -v <bin>` is allowed, and so are `node -c/-e/-p`, a heredoc or stdin fed to `node` and `node <script> bin/decide.mjs`: inline or stdin code is the bypass decision 12 accepts. So is a path the shell computes in full (`node "$(echo bin/decide.mjs)"`, `node ${X:-bin/decide.mjs}`) and an interpreter named by a variable (`$NODE bin/decide.mjs`, `$(which node) …`). Those are deliberate evasion, like `node -e`, and integrate's refusals of the plan chapters and of `factory.log` still hold. A call string nested or braced past the parser's limits is `unparsed`. `decisionLogDir` reads `<root>/jig.config.json` on each call and strips a trailing slash. It gives no rule for a missing, non-string, unsafe or `.` value, or for an unreadable config. The rule runs whether or not `jig.lock.json` exists. The log check comes after the existing path rules, so a path already protected keeps its rule's name.
- **Effect on plan**: Step 8 must name its bin `bin/agent-record.mjs`, with the package bin `jig-agent-record`.
- **Plan impact**: minor
- **Revisit if**: a project runs the recording bins under another name or launcher, or the false denials get in workers' way.

### Decision (Step 5) — A find or rsync delete whose root holds factory.log is denied, the repository root included
- **Encountered**: round 1 (haiku) showed that `find docs -type f -delete` and `rsync -a --delete empty/ docs/factory/` delete records, while `rm -rf docs` was already denied. `writeTargets` gives find roots and rsync destinations no ancestor flag, and adding it for every rule would also deny `find . -delete` as a workflow write in every project.
- **Options**: A — mark a deleting find's roots, an `rsync --delete*` destination and `--remove-source-files` sources as holders, which only the `decision-log` rule reads (`holdsDecisionLog`); B — set the ancestor flag on them for every rule; C — leave it to integrate's refusals.
- **Chosen**: A — it closes the gap, and the holder mark is read only by the `decision-log` rule. In a project with a factory, `find . -name '*.tmp' -delete` and any `find <root holding the log> -exec <writer>` (`sed -i`, `cp`) are denied too, because find's filters and exec targets cannot be judged statically; a worker narrows the root (`find src …`). `rsync --remove-source-files` now lists its sources as write targets for every rule, which also denies it a source under `.github/workflows/` or `jig.config.json`; that is the existing rules applying to a delete they missed before. A project without a factory sees no other change.
- **Effect on plan**: none — contained within Step 5.
- **Plan impact**: minor
- **Revisit if**: workers in factory projects keep hitting the root-level find denial.

### Decision (Step 5) — integrate also checks the merge's result under factory.log
- **Encountered**: round 1 (opus and sonnet, should-fix, reproduced): `git log --cc` leaves out a merge commit's path that equals one of its parents. So a worker branch that merges the run branch with `-s ours` deletes or rewinds a record the relay or the factory committed, and its own log lists nothing.
- **Options**: A — after merging, undo the merge and escalate as a conflict when it deletes a path at the log or leaves one different from the merge base's, as `mergedAttributes` does for `.gitattributes`; B — the own-commits check only, as the plan words it.
- **Chosen**: A — decision 12 makes integrate the backstop, and deleting a referral record would make its card delegable again. An honest merge never deletes or rewrites a record, and a record from the default branch matches the merge base. Both checks also flag a file or link put in place of a directory holding the log, and a refusal lists at most five paths.
- **Effect on plan**: none — contained within Step 5.
- **Plan impact**: minor
- **Revisit if**: the factory starts rewriting records on the default branch while a run is open.

### Decision (Step 5) — Round 1 findings not taken
- **Encountered**: round 1's haiku reviewer raised two should-fix items, and opus and sonnet raised nits, that this step does not change.
- **Options**: A — take each as described below; B — widen Step 5 to cover them.
- **Chosen**: A.
  - haiku, should-fix, "the backstop reads factory.log only from the base config … a branch that relocates the log in its own config and commits a record under the new directory passes integrate". Not taken. The factory reads its config, charters and records from the default branch (decision 6), so records in a relocated directory on the run branch are never read. The guardrail's `config-write` rule denies the edit, and the run's pull request shows it to the person who merges it (A1).
  - haiku, should-fix, "a stdin-fed node … `node < bin/decide.mjs` and `cat bin/decide.mjs | node`". Not taken. Code that `node` reads from stdin is the same class as `node -e`, the bypass decision 12 accepts, and denying it would also deny the heredoc scripts workers use.
  - opus, nit: `anvilPrompts.sh` does not name the new fragment refusal. Logged as a follow-up residual, since that file is outside Step 5.
  - sonnet, nit: `ln -s` then a write through the new link in one command. Not taken: the guardrail resolves only links that exist when it checks, a limit every path rule already has, and integrate refuses the committed result.
- **Effect on plan**: none.
- **Plan impact**: minor
- **Revisit if**: R2b reads any factory configuration from the run branch.

### Decision (Step 5) — Review rounds
- **Encountered**: Step 5 touches a 🔴 file (`bin/guardrail.mjs`), so round 1 ran three `code-review` tiers and later rounds one `code-review` at its default model.
- **Options**: A — the rounds below; B — n/a.
- **Chosen**: A.
  - Round 1, tree `9628fc81`. Opus: 0 blockers, 2 should-fix (unlisted node and launcher value options; `--cc` hides a merge commit's record delete or rewind), 3 nits. Sonnet: 0 blockers, 1 should-fix (the same `--cc` gap, reproduced), 5 nits. Haiku: 3 blockers (B1 unlisted value options and `--call=`/`-yc` forms; B2 glob, brace and variable script names; B3 `find`/`rsync` deletes holding the log), 2 should-fix (S1 a relocated log in the branch's own config; S2 stdin-fed node), 4 nits. All 3 blockers and the `--cc` should-fix were fixed. S1 and S2 were not taken (entry above).
  - Round 2, tree `0e43e12b`, code-review at its default model: every round-1 blocker and the fixed should-fix resolved; 0 blockers, 1 should-fix, 3 nits. A clean round. The should-fix is logged below, not fixed, and review ended.
- **Effect on plan**: none.
- **Plan impact**: minor
- **Revisit if**: n/a.

### Decision (Step 5) — Round 2 findings logged, not fixed
- **Encountered**: round 2's reviewer, after resolving every round-1 item, left one should-fix and three nits.
- **Options**: A — log them; B — fix them, at the cost of another round.
- **Chosen**: A. None is a correctness or shipped-experience risk; the reviewer itself calls the should-fix not a blocker, because integrate's refusals still hold.
  - Should-fix: "decide-run still misses a recorder named through a substitution or variable that holds a '/', or a variable interpreter: `node ${X:-bin/decide.mjs}`, `node "$(echo bin/decide.mjs)"`, `node $(ls bin/dec*)`, `$(which node) bin/decide.mjs`, `$NODE bin/decide.mjs` are allowed … contradicting the decision's 'a node script name built from a variable counts'; integrate's plan-chapter and factory.log refusals still backstop it". The guardrail decision above now states which computed forms count (a computed file name) and which are the accepted evasion class (a fully computed path, a variable interpreter), like `node -e` in decision 12.
  - Nit: "`if command -v jig-decide >/dev/null; then …` and `! command -v jig-decide` are denied as `decide-run`". A false denial of an existence probe behind a shell keyword. A worker writes the probe on its own line, or uses `which`.
  - Nit: "the decision says the new `holder` flag changes no existing rule, but it does, in the fail-closed direction". The find/rsync decision above now says so.
  - Nit: "the check compares the merged file only with the base branch's copy. A merge that resets a run-branch record back to the default branch's copy of the same path passes. This only matters if a record path exists on both branches". A record's id names its plan, step and card, and the factory writes it only on the run branch, so the default branch holds the same path only after that run's pull request merged.
- **Effect on plan**: none.
- **Plan impact**: minor
- **Revisit if**: a worker is seen evading the guardrail through a computed path, or the factory starts writing records on the default branch during a run.
