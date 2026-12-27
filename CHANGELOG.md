# Changelog

## 0.4.0 (2026-12-27)

- **The relay labels an overrule at once and records it after the wave in progress.** An overrule posted while a
  graph wave ran was recorded on `anvil/<slug>` at once, so the wave's publish push, built on the wave's start, was
  refused as non-fast-forward: its `jig-overruled` check never ran, the run stopped on a "publish job ended failure"
  card, the label stayed, and the wave's work was left on its step branches. `decision-relay.yml` now runs as two
  jobs. `relay` (`contents: read`) asks `decide.mjs` on a scratch checkout whether the answer overrules an agent's
  and, if it does, labels the issue `jig-overruled` right away; it never writes the run branch. `record` waits on the
  graph's lock, `jig-graph-<plan>`, finds the blocked report again, refuses one for another plan than its lock's, and
  records, comments and resumes as before. An answer that names its card is recorded even when the wave ended on a
  newer question, and `relay` adds the overruled card to an overrule that names none; any other answer older than
  the open question is refused, and the refusal says how to repeat an overrule. `factory-decide.yml`'s `record` job
  moves to the same lock, with the same guard, and dispatches nothing when `jig-overruled` lands while it records.
  **Migration:** none; it takes effect once the next jig:update's workflows are on the default branch.
- **One writer at a time on the run branch.** The graph's lock, `jig-graph-<plan>`, gains `queue: max`, as the two
  `record` jobs have, so a wave dispatched behind a waiting recording no longer cancels it, and `anvil-graph.yml`
  gains `run-name: anvil-graph <plan> wave <N>`. A wave that ran no step dispatches no next wave while a run of that
  wave is already waiting, so a duplicate dispatch, which `queue: max` now keeps, does not, in the usual order, run
  every later wave twice; when the runs cannot be listed it dispatches as before. When its push is refused, publish
  fetches the branch: when it holds publish's own commits followed only by `decide(` commits, publish treats it as
  pushed and goes on to the label check; otherwise it fails, saying the branch already carries the wave's work and
  later commits, or that it "moved during this wave" from the wave's start to the tip it names. The stop comment's
  re-run offer now holds once `jig-overruled` is off the issue. `__tests__/oneWriter.test.ts` pins the rule: every job
  outside the graph that pushes the run branch waits on `jig-graph-<plan>` with `queue: max`, and no job of the graph
  names that group.
  **Migration:** none; it takes effect once the next jig:update's workflows are on the default branch.
- **An agent's comment opens with a marker line, and an answer is bound to the card it answered.** Every comment
  `agent-record.mjs` writes now starts with `<!-- jig:agent-answer step=<n> card=<sel> letter=<L> -->` for an
  answer or `<!-- jig:agent-referral step=<n> card=<sel> -->` for a referral, then an empty line, then the body as
  before, so a reader can count the agents' comments without parsing their prose. `answer-chain.mjs` adds `digest`
  to every bundle entry, capped ones included: `cardDigest`, a sha256 of the card's question, kind, options, default
  and consequence, which is what the agents read. `agent-record.mjs` recomputes it on the card it re-derives from
  the plan and skips an answer or a referral whose card changed after the agents answered it, or whose entry carries
  no digest, so the card stays open for a person. A bundle from before this change has no digest, and its entries
  are skipped. **Migration:** none.
- **integrate keeps a worker's `see:` link, and refuses options that repeat a letter.** A worker's `see:` written
  between `default:` and `consequence:`, or after `status:`, was read by no one at the fold: the parser left it in
  the default or the status, integrate rebuilt the entry without it, and the card that would have gone to a person
  as `linked` lost its link. integrate now reads it with the loose reader cards use (`strayLink`, moved from
  `card.mjs` to `decide.mjs`), checks it as it checks a `see:` in its place, and writes it back there. An entry whose
  options repeat a letter (`A — keep it; A — relax it`) used to fold as two letter-A options; integrate now refuses
  it, on the fold and on the ask path of a step that did not finish, naming the letter. A `· see:` in a worker's
  question or option text is now read and checked too, so a fragment whose prose holds a `· see:` that names no file
  is refused where it used to fold. **Migration:** none.
- **An agent can answer a stopped run's delegable questions.** A new optional template, `factory-decide.yml`
  (`# jig:requires factory.policy`), runs on a `workflow_dispatch` with one input, `issue`. Its `answer` job
  (`contents: read`, `issues: read`) reads the newest blocked report on the issue, pins `jig/bin`, the config, the
  charters, the policy and the decision records from the default branch and the plan from the run's base branch,
  reads the run branch's open escalations as cards and runs the agents on the delegable ones. Its `record` job holds
  the write token, runs no model, waits on the graph's lock (`jig-graph-<plan>`), re-derives the cards, records only what still holds,
  commits the plan and the records to `anvil/<slug>`, posts one comment per answer or referral, and then posts the
  next blocked report or dispatches the stopped wave. Both jobs skip while the repository variable `JIG_PAUSE` is
  set, and do nothing while the issue carries `jig-overruled`. The README's "Decisions by an agent"
  says what it needs. **Migration:** none until a project adds a `factory`
  section. To switch it on: write the policy, add the section, run `sync:jig` (which renders `factory-decide.yml`
  and `.jig/roles/`, and re-renders `anvil-graph.yml`), and land it all on the default branch (attended). Keep
  `CLAUDE_CODE_OAUTH_TOKEN` a repository secret.
- **A `factory` section in the config.** Six optional, nullable adapters: `factory.policy` (a file),
  `factory.log` (a directory), `factory.neverDelegate` (`{ class, paths, keywords }` rules, case-insensitive),
  `factory.delegable` (`{ kinds, questionPaths }`, `kinds` holding at most `infra`; `questionPaths` matched as
  written), `factory.uiPaths` (case-insensitive) and `factory.budget` (`{ sessionCeilingUsd }`, above 0 and at most
  50). config-check refuses a section that sets some of `policy`, `log`, `neverDelegate`, `delegable` and `budget`
  but not all five (`uiPaths` may be left out), a rule class jig gives a card
  itself (`RESERVED_CLASSES`), a bad regex, and a `factory.log` inside `.git`, `.github`, `.jig`, `jig`, `.claude` or
  `.anvil-runs` or overlapping `plan.dir` or `memory.dir` (`factoryLogProblem`). **Migration:** none.
- **`decide.mjs` records an agent's answer, and a person overrules it.** Each escalation gains a selector,
  `<sel>`, and a card id, `<slug>-s<step>-<sel>` (`cardId`). An agent answer, which only `agent-record.mjs` writes,
  closes the entry it names with `status: decided <L> by agent:<role> (<date>)` and adds
  `### Decision (Step N) — Agent (<role>): …` with its reasoning and reviews, every model-written field kept on its
  line. A person's `/decide N X card:<sel> [note]` acts on that entry, open or agent-closed; without a selector,
  `/decide N X` answers the step's first open entry as before, and overrules only when the step has none and one
  agent answer stands. An overrule adds an `Overrules` line and reports `overruled: true`, and with `--log <dir>` it
  marks the card's decision record `overruled`. A note that names a card anywhere but as its first word is refused,
  and so is the agent's own letter. `agentActor(status)` reads the role from an agent-closed status. The PR body's
  heading becomes `### Decisions (N autonomous, M by an agent, K by a human)` with an "Answered by an agent" list, and
  the metrics table gains an "Agent decisions" column. `design-round.mjs` still takes only a `— Human:` decision.
  **Migration:** none; a plan with no agent answer reads as before, with `0 by an agent`.
- **Four role charters, rendered only for a factory.** `roles/pm.md`, `roles/po-review.md`,
  `roles/tech-review.md` and `roles/designer.md`, each with Read, Grep and Glob only, render to `.jig/roles/`, which
  Claude Code does not load, only while `factory.policy` is set. Overlays live at `<sync.overlays>/roles/<name>.md`
  (slots `product-context`, `never-delegated` and `design-system`); one while `factory.policy` is unset is a render
  error. `roles` joins the vendored core. **Migration:** none.
- **`card.mjs` (`jig-card`) reads a plan's open escalations as cards and classifies them.** Never-delegated rules
  first, then a `see:` link, an existing decision record, the cap of two agent answers a step, and a letter, digit,
  mark, symbol or space outside ASCII or an invisible character, each a person's; then an `infra` card with a plain
  dispatch option, or a `question` card whose every path is in `questionPaths` with an option that opens with one of
  twelve branch-local verbs and holds nothing `handsOrWait` lists. jig's own "did not finish" and "DoD grade … did
  not finish" entries, and every `conflict` and `dod-red` card, go to a person. **Migration:** none.
- **`session-run.mjs` (`jig-session-run`) runs one confined role session.** `claude -p --restricted` with
  `--add-dir` for the pinned inputs, hooks off, `--permission-mode dontAsk`, the charter's read tools plus
  `StructuredOutput`, `--strict-mcp-config`, `--json-schema`, the charter's turns and effort, `--max-budget-usd`
  (required), `--no-session-persistence` and a wall-clock timeout. It refuses an answer holding a protected token in
  any of six encodings, and writes a `kind: "session"` cost row to `--row-out`, never to `metrics.jsonl`.
  **Migration:** none.
- **`answer-chain.mjs` (`jig-answer-chain`) runs the PM and the reviewers.** The PM answers or refers;
  `po-review`, `tech-review` and, on a UI card, `designer` attack the answer; one revision, then a referral. At most
  two agent answers a step, at most eight sessions a card, none within two minutes of the deadline; the PM reads up
  to 20 earlier `answered` and `overruled` records as precedent. **Migration:** none.
- **`agent-record.mjs` (`jig-agent-record`) records what holds.** It re-derives the cards from the plan and the
  default branch's config, records an answer only on a card still open and delegable, with a pickable letter and a
  `pass` from every reviewer the card needs, writes one decision record per answered card, and per referral the
  agents judged, into `factory.log` (never over an existing one), and writes one comment body per answer or
  referral, with the `/decide <step> <letter> card:<sel>` lines that overrule or answer it. **Migration:** none.
- **No worker path to a decision.** The guardrail's new `decide-run` rule denies a headless worker `decide.mjs`,
  `jig-decide`, `agent-record.mjs` and `jig-agent-record`, and its `decision-log` rule a write under `factory.log`.
  integrate refuses a step branch whose own commits or whose merge touch the merge base's `factory.log`, and the
  fold refuses a fragment holding a `— Human:` or `— Agent (` decision heading. `anvil-headless` tells a worker to
  open an option the next worker can carry out with the change itself, and to word any other plainly.
  **Migration:** none.
- **The relay marks an overrule.** When a person's `/decide` overrules an agent answer, `decision-relay.yml`
  commits the rewritten record with the plan (it passes `--log` on every `/decide` while the default branch's
  `factory.log` is a plain directory in the checkout), labels the issue `jig-overruled`, comments what happens
  next, posts the next blocked report while questions remain, and never dispatches. A person's ordinary answer
  removes the label before it dispatches. **Migration:** re-render `decision-relay.yml` (attended).
- **The graph starts the factory and stops on an overrule.** With `factory.policy` set, the report job dispatches
  `factory-decide.yml` on a blocked run, and publish, which gains `issues: write`, reads `jig-overruled` just before
  it would dispatch a retry or the next wave: with the label it dispatches neither, comments, and removes the label.
  Without a factory section the graph behaves as before, but its two dispatch conditions gain a check that is then
  always true, so the render changes. **Migration:** re-render `anvil-graph.yml` (attended).

## 0.3.0 (2026-12-20)

- **A merged plan can start its own graph run.** A new optional adapter, `ci.autoDispatch`, is a flag: config-check
  refuses any value but `true`, `false` and a reasoned `null`. With `true`, `sync-jig` renders a new template,
  `plan-merged.yml`. When a pull request from the repository merges into `ci.baseBranch` and its one change adds a
  plan directly under `plan.dir`, it dispatches `anvil-graph.yml` on that plan from the base branch, unless
  `anvil/<slug>` already exists. It names the plan with `plan-from-pr`'s new `--changed-files <file>` (one
  `<status>\t<path>` line per file; exit 0 prints the plan, 3 means not one added plan, 2 a malformed list or a config
  error), run from `jig/bin` and `jig.config.json` pinned from the pull request's pre-merge base, so no code from the
  pull request runs. A pull request that is not one added plan, or whose branch exists, ends green with a notice; a
  plan name that is not a valid branch name once prefixed with `anvil/`, a base whose `plan-from-pr` lacks
  `--changed-files` and an unexpected answer when reading the branch end red and dispatch nothing. The repository
  variable `JIG_PAUSE`, set to any value (`false` included), stops every dispatch on merge; it does not pause a graph
  run already under way. **Migration:** none until a project sets the flag: with `ci.autoDispatch` absent, `null` or
  `false`, an adopter's `sync-jig` renders nothing new. To turn it on, set `ci.autoDispatch: true`, render, and commit
  `plan-merged.yml` under `.github/workflows/` (attended, as any workflow change is). The base the pull request merges
  into must already carry this release's `jig/bin`.
- **A CI template can be optional.** A template whose first line is `# jig:requires <key>` renders only while that key
  is set to something other than `null` or `false`; absent, `null` or `false` skips it, and the next sync removes a
  copy it rendered before. The marker line never renders, a marker on any other line is a render error, and
  config-check refuses a marker whose key is not an adapter. `{{#if}}` blocks are unchanged: they still keep a `false`
  value. **Migration:** none.
- **A worker that hits a usage limit waits and resumes, or stops `limited`.** The driver reads each session's result.
  When its `api_error` is `usage_limit_reached`, the pinned `usage-limit.mjs` (`jig-usage-limit`, a new bin) reads the
  reset from the message's `resets <h>[:<mm>]<am|pm> (UTC)` tail. The driver sleeps until two minutes past the reset
  and resumes the same session (a `limit-resume` session) when the reset is at most three hours away, the step has
  waited fewer than two times and the reset, plus the two minutes and a 30-minute margin, falls before the job's
  deadline. Otherwise the step ends `limited`, with a record (`termination.decision: "limited"`, `reset_at`, `limit`,
  `at`), and integrate escalates it with the reset time and `kind: infra`. A pinned copy without `usage-limit.mjs`
  still recognises `usage_limit_reached` and stops `limited` with the reset unknown. **Migration:** re-render
  `anvil-step.yml`, which now passes the job's deadline to the driver as `ANVIL_JOB_DEADLINE_EPOCH`; without it the
  driver takes its own start plus 340 minutes.
- **A wave whose worker's runner died is dispatched again.** integrate classes each step that did not finish with a
  new bin, `failure-class.mjs` (`jig-failure-class`): `limited`, `real` (it blocked or left a question), `infra` (its
  job concluded `failure` with no record, fragment or artifact, and the runner's shutdown line is in the last 40 lines
  of its log) or `unknown`. With the new `--retry` flag (which needs `--records`, and reads the logs from `--logs
  <dir>`), when every unfinished step is `infra` and nothing else escalated, integrate merges what finished and
  answers `RETRY` (exit 3, with the steps in its JSON's `retry`). `anvil-graph.yml` gains an `attempt` input (default
  `0`) and passes `--retry` only below attempt 2. On `RETRY` nothing is graded or asked: publish pushes what merged
  and dispatches the same wave again with `attempt` plus one, and the report, design capture and the last-wave grade
  wait for that run. A third death, a death beside another escalation, and a timeout or cancel escalate as before. A
  step that did not finish no longer offers to read an `anvil-step-<N>` artifact that does not exist. **Migration:**
  re-render `anvil-graph.yml` and `anvil-step.yml` (attended). A graph rendered before this release never retries, and
  the integrate job passes `--retry` only to a pinned `integrate.mjs` that has it. A `/decide` resume and the
  next-wave dispatch pass no `attempt`, so each starts at 0.
- **integrate unions a worker merge whose conflicts only add lines.** A worker merge's conflicts are unioned instead
  of escalated when every conflicted file has a base, keeps one regular mode, is UTF-8 text, is text-merged by its
  attributes, is not protected, generated, the plan, JSON, a lockfile or under `.git`, `.github`, `.jig`, `jig` or
  `.claude/{agents,commands,rules,skills}`, and the new `conflict-class.mjs` (`jig-conflict-class`) classes it
  `ADDITIONS`: every diff3 conflict block has an empty base and no line with a letter or digit is on both sides. The
  union is each block's ours lines, then its theirs lines. The merge commit and integrate's JSON `notes` name the
  paths (the pull request's body does not), integrate's JSON marks the step `resolved: "additions"`, and the grade on
  the merged tree stays the guard. The base merge is never unioned. **Migration:** none. A union keeps every added
  line, so two additions that are wrong together (an ordering-sensitive list, one key given two values) are caught
  only by the grade.
- **An escalation can say what kind of stop it is.** An optional `kind:` field (`infra`, `conflict`, `dod-red` or
  `question`) sits between `consequence:` and `see:`. `decide.mjs` reads only those four and leaves any other value in
  `consequence`, and keeps the field when it closes an entry. integrate sets it on every escalation it writes and
  always writes a worker's question as `question`; the report's Step 0 "the graph stopped" entry is `kind: infra`, and
  the report's JSON `question` gains `kind`. **Migration:** none; an entry without `kind:` reads as before.
- **The metrics count retried waves and usage-limit waits.** `anvil-step.yml` gains a `wave_attempt` input, which the
  graph fills from `attempt`, and each metrics row carries `wave_attempt`, `limit_waits` and `limit_wait_s`.
  `metrics.mjs` adds a "Retried attempts" column beside "Plumbing share" (the step rows a re-dispatched wave ran, then
  the minutes lost to workers that died without run logs, counted as plumbing), keeps usage-limit waits out of
  orchestration and reports them as `minutes.limit_wait`, counts a `limit-resume` session as the session it continues,
  and notes that a resumed session's cost may repeat its earlier spend. The report's run-count sentence counts the
  retried runs. **Migration:** re-render `anvil-graph.yml` and `anvil-step.yml` together: the graph now passes
  `wave_attempt`, which an older `anvil-step.yml` does not accept.
- **A copy of jig never holds jig's own adoption of itself.** `vendor.mjs update` now writes the commit's shipped tree:
  its root tree less the top-level names its `package.json` lists under `vendorExclude`, and always `jig`,
  `jig.lock.json` and `jig.config.json`. The lock's `tree` is that shipped tree. A `vendorExclude` that is not a list of
  top-level names, that names a core path (`bin`, `hooks`, `commands`, `agents`, `skills`, `ci`, `driver`, `cloud`,
  `live`, `routines`, `.claude-plugin`, `package.json`, `versions.json`, `config.schema.json`), or that would leave
  the copy without `bin/vendor.mjs`, `bin/sync-jig.mjs`, `bin/guardrail.mjs` or `hooks/hooks.json`, refuses the
  update before anything changes. Those four paths are now part of jig's contract with its copies: a release that
  moves one is refused by every updater from this one on. `check` now also prints `VENDOR_DRIFT` when the copy holds `jig`,
  `jig.lock.json`, `jig.config.json` or a name its own `package.json` excludes. The tree listing round-trips byte for
  byte, so a top-level name that is not UTF-8 keeps its bytes. The tests' copy filter (`pluginFile`) leaves the same
  names out. jig now never ships `.claude/`, `.github/`, `.jig/`, `docs/` or `scripts/`: a project's next update
  removes `jig/.github/workflows/test.yml`, which 0.2.0 shipped. **Migration:** a copy at 0.2.x cannot filter, so
  update past it once with the new release's own `vendor.mjs`: clone the release at its tag, run
  `node <clone>/bin/vendor.mjs update <tag> --root .` from the project root, commit, and use `npm run jig:update` from
  then on. An update made with the 0.2.x copy puts this repository's `jig/`, lock, config, `.claude/`, `.github/`,
  `.jig/`, `docs/` and `scripts/` inside the project's `jig/`, and `check` then prints `VENDOR_DRIFT`; commit it and run
  `npm run jig:update -- <tag>` once more, which the new copy's `vendor.mjs` runs and cleans up.
- **The guardrail knows jig's own updater.** In jig's own repository (its `package.json` is named `jig` and it holds
  `bin/vendor.mjs`), the `vendor-write` rule also denies the root `bin/vendor.mjs update`, written as a path that
  resolves to it or as a word built by a variable or a command substitution that ends in `bin/vendor.mjs`. Detection
  stays syntactic, as for the other forms: a path built another way, or a clone of jig elsewhere, gets past it.
  **Migration:** none.
- **jig adopts itself.** The repository pins jig 0.2.0 at `jig/` with `jig.lock.json` and a `jig.config.json` (base
  branch `main`, no AWS role, no live tier, no board), renders its commands, agents, skills, hooks and workflows from
  that copy, and keeps plans in `docs/plans/`. Its own tests and type check leave `jig/` out, and its `jig:update`
  script runs the root `bin/vendor.mjs`, so its own first update past 0.2.0 needs no extra step. The first plan is a
  one-step smoke run, `docs/plans/smoke.md`. **Migration:** none for a project that adopts jig.

## 0.2.0 (2026-12-05)

- **A project can pin its copy of jig, move it to a release and prove it has not drifted.** A new bin,
  `vendor.mjs` (`jig-vendor`). `update <ref> [--repo <url>]` fetches the ref, replaces `jig/` in the index and on disk
  with that commit's root tree, restores the old copy if that fails, writes and stages `jig.lock.json` (`repo`, `ref`,
  `commit`, `tree`) and, when `jig.config.json` exists, renders the project with the new copy's `sync-jig`. It refuses
  uncommitted changes to `jig/` or the lock, and ignored files the new copy would overwrite, and never commits. `check`
  prints `VENDOR_NONE` without a lock, `VENDOR_OK` when `HEAD:jig` is the lock's tree and neither `jig/` nor the lock
  has uncommitted changes, `VENDOR_DRIFT` otherwise, and `VENDOR_ERROR` for a lock or a repository it cannot read.
  **Migration:** none; a project without `jig.lock.json` is unaffected.
- **The guardrail keeps workers off a pinned copy of jig.** A new rule, `vendor-write`, applies while the project
  holds `jig.lock.json`: it denies a headless worker any write to the lock, to `jig` or under `jig/`, including
  `rm -rf jig`, `mv jig …`, `git rm -r jig` (with `:/` pathspecs or `git -C`), `git read-tree --prefix=jig/` and
  running jig's own update, which is attended. Every write rule now also expands brace lists (`rm -rf {jig,x}`),
  follows `git -C`, `git --work-tree`, `cd -` and `~/`, counts `find -delete` and a `find -exec` of a writer, and
  reads a trailing-slash `cp`/`mv` source as the directory itself. Detection stays syntactic: a program that writes by
  itself, a script fed to a shell on stdin, `env -C`, `xargs`, a `find` started above `jig` and a path built from a
  variable get past it. For a write the copy check is the backstop; for jig's own update run that way it is not, since
  the update rewrites the copy and the lock together and `check` prints `VENDOR_OK` once that is committed. Without a
  lock the new rule is off. **Migration:** none.
- **jig's tests run with jig as the repository root.** `__tests__/paths.ts` gives every test three roots: `JIG`, the
  plugin, from the helper's own location; `HOST`, the project jig is tested against (`JIG_TEST_HOST`, else the
  working directory); and `CHECKOUT`, the git top level that holds `JIG`. `vitest.config.mjs` runs the suite from
  the plugin directory, and its global setup (`__tests__/setup/host.ts`) copies the fixture host in
  `__tests__/host/` to a temporary git repository, links the plugin in as `jig/`, renders it with `sync-jig` and
  sets `JIG_TEST_HOST`, unless the run already names a host. The cases that read one project's own files left the
  suite. **Migration:** none; a project that runs jig's tests from its own root keeps doing so, with itself as the
  host.
- **The plugin directory is a repository of its own, `marijn111/jig`, under the MIT license.** It gains `LICENSE`,
  a marketplace manifest (`.claude-plugin/marketplace.json`, whose one plugin is the repository root), and
  `plugin.json`'s `author`, `homepage`, `repository` and `license`. `package.json` stays free of runtime
  dependencies and gains a dev-only test runner: `devDependencies` pinned to exact versions (`vitest`, `js-yaml`,
  `typescript`, `@types/node`), the `test` and `typecheck` scripts, a `package-lock.json` and a `tsconfig.json`.
  **Migration:** with `.claude-plugin/marketplace.json` present, `claude plugin validate --strict jig` (the directory
  form) validates only the marketplace manifest, not `plugin.json`. `dod-checks` now validates
  `jig/.claude-plugin/plugin.json` and `jig/.claude-plugin/marketplace.json` by path, so the CLI checks both;
  re-render your `dod-checks.yml` with `sync-jig` to pick it up.
- **The graph screenshots a design round, and the relay quotes the answer back.** A new optional adapter,
  `design.capture`, is the project's capture command (for example `node scripts/design/capture-round.mjs
  --install-browsers`). When it is set, `anvil-graph.yml` gains a read-only `design-capture` job after `publish`,
  on the runs that report. It captures each round that waits on a pick, and `report` accepts each round's folder
  against the head it checked out (`accept --head`) before it renders, after a failed or timed-out job too. A round
  whose capture falls short shows one fixed sentence in the gallery, or keeps a `capture.json` it already holds when
  the pinned `gallery --status pass` still accepts it. With the key
  null or absent, no job renders and `report` sets a waiting round's gallery to `off`. `decide.mjs`'s JSON gains `confirmation`: the relay's comment now reads "Recorded B for Step 1, with your
  note: …", with the note in a code span (clipped at 2,000 characters), and the next question's comment opens with
  the same sentence. **Migration:** none; a project that wants screenshots sets `design.capture`.
- **dod-checks judges with the base's graders, and the jobs that may mint an OIDC token install from the lock
  alone.** A new required adapter, `ci.installLocked`, is the install of the graph's and `dod-checks`' `prepare`
  jobs; it installs from the base's lock with no fallback that resolves from the registry (for example `npm ci
  --no-audit --no-fund`). Install scripts still run there. `dod-checks` extracts the base's `jig/bin` before any
  pull-request code runs, records a hash of it, and runs its `plan-from-pr.mjs`, `tsc-diff.mjs` and `dod-run.mjs`
  for both contracts, the head's included, with the `node` on the step's path rather than one from `node_modules`,
  checking the hash before each use; the base's contract is hashed too. A missing file or a changed hash is an
  error. These checks catch a worker or a dependency that changes the judge by accident; pull-request code that runs
  earlier in the same job can still change it on purpose. A plan that needs a grader change is
  therefore graded by the old grader until that change reaches the base. An edit to the `## Definition of Done` of
  a plan the pull request does not name is reported like a removed contract, unless `origin/<ci.baseBranch>`
  already has it (a promotion); a pure move into `<plan.dir>/archive/` is not, and the plan the branch names is
  graded at its archived path. The report posts only on a pull request it can read. Migration: add
  `ci.installLocked` to `jig.config.json`, or `config-check` refuses the config.

- **A held or unguarded worker branch never reaches origin from the CI lane.** Under `--no-push`, the driver
  re-guards a branch that moved after its last guard on a failed exit, sets the local branch to the last tip a
  guard approved (to the step's start when the step holds, including a hold met while preserving), and writes that
  tip as the run step's `tip` output, even when the branch cannot be moved; `anvil-step`'s bundle step bundles
  that tip, or nothing when it cannot set the branch to it, so a commit made after the driver's last guard is not
  bundled.

- **A `<synthetic>` entry never hides a reviewer's verdict.** `review-artifact`'s `lastReport` skips assistant
  entries whose `message.model` is `<synthetic>`, as `reviewerModel` already did, so a verdict above a trailing
  `<synthetic>` entry (Claude Code's "No response requested.") is read instead of being recorded `UNPARSED`. A
  transcript whose newest real entry carries no verdict is still `UNPARSED`.

- **Metrics: a step with an untimed attempt stays out of both wall shares.** `review_share_of_step_wall` and
  `post_clean_share_of_step_wall` leave a step out, its verdicts included, when any of its attempts left no duration:
  a row without `wall_s` that was interrupted or has a session with no duration, or a cloud attempt that fired and
  left none. A row that ended before its first session without being interrupted, and a cloud attempt that never
  fired, ran nothing and do not count. Neither share can pass 100% any more.

- **The driver bounds every `node` helper and leaves no stray process.** After a session exits, the driver kills its
  process group. The memory union, the plan guard, the digest and `step-gate` run under a forking `perl` wrapper that
  puts the helper in its own process group. Past its limit the helper's group gets TERM, then KILL 10 s later, and
  the wrapper exits 124; it exits 127 when node cannot start. TERM, INT and HUP are forwarded to the helper's group
  (exit 128+n), QUIT is forwarded as TERM (exit 131), a signal the wrapper inherited as ignored stays ignored, and the
  helper's group gets KILL after every exit. Limits: 300 s for the memory union, the guard and the digest; for
  `step-gate`, 302 s per static DoD line of the step, counted in the plan as the step starts, plus 600 s. A guard or
  gate past its limit holds or BLOCKs the step; a memory-union or digest call past it is logged and skipped. A second
  TERM to the driver's group during preservation no longer ends the guard. Two test-only environment overrides only
  ever shorten: `ANVIL_HELPER_LIMIT_S` caps every helper's limit (0 or unset leaves them alone) and
  `ANVIL_RETRY_DELAY_S` sets the retry delay unit (20 s × attempt by default, never more); each must be a
  non-negative integer without leading zeros.

- **The driver guards every tip it preserves, and a plan the step started without.** `preserve_branch` re-guards
  whenever the branch tip differs from the tip the last passing guard approved (before any guard, against the plan
  as the step started, once the driver's own merge is done), and both pushes send the guarded commit,
  `<tip>:refs/heads/<branch>`, rather than the branch name. When the plan is not committed at the pre-session
  commit, the guard still judges HEAD's copy against the untracked snapshot. A plan whose index entry carries the
  skip-worktree or assume-unchanged bit is refused, in the guard and once more before the final `git add -A`; the
  restore clears each bit and holds the push when one survives. The driver's git calls set `core.ignoreStat=false`.
  `preserve_branch` runs only without `--no-push`, so the CI lane is unchanged there.

- **A fenced `## Definition of Done` heading fails closed, and every DONE spelling counts.** When a plan's only such
  heading is inside a code fence, `collectLines` throws "the plan's only `## Definition of Done` heading is inside a
  code fence": dod-run exits 2, and every reader fails closed (the Stop hook blocks, step-gate exits 2, integrate's
  grade escalates) instead of treating the plan as one without a DoD, which step-gate would run in its
  review-skipping legacy mode. `looselyDone` also reads `✅DONE` and `✅ **DONE**`. **Migration:** move a fenced DoD
  heading out of its fence.

- **The step gate counts a deleted reviewed path as a change, and says what a refusal about the plan needs.**
  `checkReviews` takes the step's start, `since`: `stepGate` passes only a full 40-character commit id and treats any
  other value as no `since`, and `reviewedFiles` throws unless it is 7 to 64 hex digits. Every
  existing directory, with its ancestors, that held a reviewed path deleted since then in a first-parent commit
  (`git log --first-parent --no-renames --diff-filter=D`), in the index, or in the working tree now counts as a
  reviewed directory, so an emptied nested directory, a file committed and then deleted, and a staged `git mv`'s old
  directory are changes after a refusal. A failing `git log` throws, and the gate exits 2. A nested file never staged
  or committed and removed with a plain `rm` is still not seen, and its refusal stays. Every refusal's problem text
  adds "the plan and the step fragments are not reviewed files, so a refusal about them clears only together with a
  change to a reviewed file, or is escalated", and the grade-round prompt says the same. The verdict rules and the
  root's mtime are unchanged.

- **A residual aimed at a step that is already done when its fragment folds becomes a follow-up.** Integrate and
  `fragments.mjs fold` rewrite a residuals-fragment entry whose every target step is done to
  `- **(→ follow-up, no step)** (aimed at <its targets>, already done) …`, which the PR body lists under open
  follow-ups with its note. A marker is one of `(→ Step N)`, `(→ Step N, Step M)`, `(→ Steps N–M)` (en dash or
  hyphen) and `(→ Step N/M)`; one that names anything besides steps (`(→ Step 7, pre-merge)`) stays as written. Done
  means stamped before the wave, plus every merged step whose fragments fold in it, so integrate checks every merged
  step's fragments before it folds any; under `fold`, the plan's stamps plus the folded step unless `--no-stamp`.
  Entries already in `## Residuals` are never rewritten. Integrate's JSON report gains `rerouted: [{ step, entry }]`
  and its text output one `rerouted from Step <n>: …` line each; `fold` adds `; rerouted <n> residual(s) aimed at
  steps already done` to its `FOLDED` line when it rerouted one.

- **validate-shim reads user settings and every matcher form.** The duplicate-hooks check merges `enabledPlugins`
  from `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json`, `.claude/settings.json` and `.claude/settings.local.json`
  in Claude Code's order (local over project over user), so a plugin the user enabled and the project vendors is
  refused, and one the project switches off is not. The matcher check finds `<name>:` at the start of any
  alternative: at the string's start, after `^` or `|`, or right after `(`, `(?:` or a named group's opener. The
  hand-off grader is unchanged; its tests gain must-catch messages that kill each of its three surviving mutants.

- **validate-shim reads `hooks:` frontmatter, the component paths `plugin.json` declares, and config tokens.** A
  nested `hooks:` frontmatter block is kept unread, with a warning that its contents are not checked; every other key
  keeps the one-level rule. Commands, agents and skills come from `plugin.json`'s paths, in the checks and in
  `--render`: `commands` and `agents` replace their default directory, with a warning when that directory is left
  out, and `skills` adds to `skills/`. The manifest check refuses an `agents` path that is not a `.md` file, a
  `skills` path that is not a directory, a component path whose realpath leaves the plugin, an inline object for
  `agents`, `skills` or `outputStyles`, and a `commands` object entry without exactly one of `source` and `content`.
  Under a declared skills path only folders holding `SKILL.md` are skills. A `{{config.<key>}}` token in a
  component's frontmatter or body must name a config-check adapter with a scalar value in the `--project`'s config or
  the defaults (rule `token`), so `--render` no longer fails after a passing validation.

- **sync-jig keeps a file renamed only in case.** It removes before it writes, writes a target whose name on disk
  differs from the target's only in letter case even when the bytes match, renames a write's parent directories into
  the target's case, and `--check` reports a case-only mismatch as drift. `analyze(root, { fs })` and
  `sync(root, { fs })` take an `fs`, `node:fs` by default. On a case-sensitive disk nothing changes.

- **config-check reads the command shapes it misread.** `command -v` and `-V`, and an `exec` with only
  redirections, name no program; redirections are skipped rather than ending the command (`exec 2>&1`,
  `bash >out x.sh`). It reads through `exec -a name`, `time` with its options and assignments, `nohup`,
  `env -u VAR`, `timeout --signal X` and `nice --adjustment N`, and matches a wrapper by its basename
  (`/usr/bin/env`); `env -C`/`--chdir` and `env -S` leave nothing to judge. `node --test` takes a glob operand, and
  `--test-concurrency`, `--test-timeout`, `--test-shard`, `--test-skip-pattern`, `--disable-warning` and
  `--watch-path` take values. A bash or sh flag cluster takes a value for any letter that takes one
  (`-oe pipefail`). `if`, `while`, `until` and `!` are followed into the command they run. A program named like an
  Object method (`toString -x`) no longer throws, so it is neither `CONFIG_ERROR` nor validate-shim's
  `PLUGIN_ERROR`.

- **Cloud workers: a rerun fetches its base, the issue comes from the base's plan, and BLOCKED ends the goal.**
  A second `start` run in the same session fetches `+refs/heads/<base>:refs/remotes/origin/<base>` when that ref
  does not resolve. `fire` reads the tracking issue from `**Issue**` in the base's plan at
  `refs/remotes/origin/<base>`, never the start ref's working tree, and refuses before it fires when that copy cannot
  be read; an explicit `--issue` still wins. The routine's `/goal` condition adds "; or a <!-- jig:step N --> BLOCKED
  status comment is posted", and its line 3 says that after a BLOCKED status "the goal above is met".
  **Migration:** paste `jig/routines/anvil-worker.md` into the routine's saved prompt again.

- **Cloud workers: a reused branch gets the wave start's plan back.** When `start` reuses a worker branch (the local
  one, or origin's from an earlier attempt) whose plan differs from the start's where integrate refuses a merge (the
  shared chapters, the ✅ DONE stamps, the steps' headings, `Depends on` and Files, or a plan that is gone or no
  longer a regular file), it writes the start's whole plan back. The restore runs after the start's merge, also when
  that merge conflicts, and before `origin/<base>` is merged, never on a rerun in the same session. It is folded into
  the start's merge commit when that merge made one (`HEAD^2` is the start), and is otherwise committed alone as
  `start: give <branch> the plan of the wave's start back`. `start`'s JSON report carries it as `planRestored`, the
  parts that differed, or null.

- **Cloud workers: the status carries tokens and grade rounds.** `status` gives the step gate `start_ref` as
  `since`. Each gate refusal, a gate that could not grade included, is counted in
  `.anvil-runs/<slug>/cloud/step-<N>.refusals`, and DONE carries the count as `grade_rounds`. DONE and a `--blocked`
  post carry `usage`, `{ prompt, output, transcripts }`: the digest's prompt and output tokens summed over the turns
  of the transcripts of the sessions `stepSessions` names (the done-gate's, the reviewer verdicts' and earlier
  `status` runs'; the newest `projects/*/<id>.jsonl`) and of every
  `agent-*.jsonl` under their `subagents/` and `subagents/workflows/<run>/`, null when none is read. The BLOCKED
  statuses `start` posts itself carry neither. Each field is signed only when present, so a status without them
  verifies as before, and `fire` writes both into `cloud/step-<N>.json` (null when absent). `session-digest.mjs`
  gains `--sidechain`, and `digest(entries, { sidechain })`, which read only a subagent transcript's `isSidechain`
  turns; the default is unchanged.

- **Metrics read a cloud step's grade rounds and tokens.** A cloud step's `grade_rounds` count as grade rounds, and
  a cloud step is first-pass only when its first attempt ended done with none, as for Actions. A separate note names
  the run's cloud tokens, prompt and output, as a lower bound and a token count, not a cost; the cost stays a lower
  bound.

- **A worker session and the step-gate get a 4 GB Node heap.** The driver exports
  `NODE_OPTIONS=--max-old-space-size=4096`, added after any `NODE_OPTIONS` the caller set, unless that already
  sets `--max-old-space-size`. A type check that outgrew Node's default heap (about 2.1 GB on a 2-vCPU runner) no
  longer aborts with exit 134 in the session's done-gate and the pinned step-gate while the graph's grade job, which
  sets its own heap, passes the same line. A cloud worker does not run the driver: add the same variable to an
  existing cloud environment by hand. The headless command's heap-abort retry now names 6144.

- **A worker never changes a `.gitattributes`, and merges take merge drivers from a trusted tree.** Integrate refuses
  a worker branch whose own commits or merge resolutions add, change, rename or delete a `.gitattributes` at any
  depth (a git error refuses it too), undoes a merge that changes one so it differs from the merge base's, and the
  guardrail's new `attributes-write` rule denies the write; a step that needs one is merged by hand. Integrate,
  the driver's pre-step merge, the earlier-attempt merge and the cloud worker run
  `git --no-replace-objects --attr-source=<trusted sha> -c core.attributesFile=/dev/null -c merge.default=text merge`; a value that is not a
  full commit id becomes git's empty tree, a git older than 2.41 fails the merge, and 2.41 and 2.42 crash on a
  content merge, so 2.43 is the working floor. `.git/info/attributes`, where
  the memory union lives, still applies. The cloud worker's merge hints print the same command. The orchestrator
  tests' transcript stubs now write timestamps through Node, so they also pass on macOS.

- **A driver session's hooks run from the pin, and the report trusts the base's plan.** `sync-jig` renders the hook
  commands as `${JIG_HOOK_ROOT:-${CLAUDE_PROJECT_DIR}/jig}/bin/…`, and still recognises the old form so a re-sync
  replaces it. The driver sets `JIG_HOOK_ROOT` to its pinned `jig/bin`, rebuilt before every session and checked
  against the content pinned before the first one, so a worker that edits `jig/bin` no longer changes the guards that
  judge it, and one that rewrites the clone's git objects under `jig/bin` or the plan stops the step. The pin must hold the four hook bins, and
  the guardrail's new `pin-write` and `git-objects` rules deny writes into the pin, under `.git/objects` and to `.git/commondir`, and the driver's own git calls turn off `core.fsmonitor` and commit signing. The
  workflow's preflight probe uses the pin too; a cloud worker still runs the checkout's hooks. `report.mjs
  --trusted-ref <ref>` reads the plan's title, issue, goal and attended tasks from the plan at that ref and exits 2
  when it cannot, and the graph's report job passes `origin/<base>`, so a worker branch cannot choose which issue
  gets the question and the label. Before it renders the body, the report job reads an open pull request's labels
  and dispatches the live gate when it carries `live-gate`, or when the labels cannot be read. A new optional,
  nullable adapter, `ci.awsEnvironment`, names the GitHub Environment the three jobs that assume the OIDC role run
  in (the graph's and `dod-checks`' `prepare`, the live gate's deploy), so the role's trust can require
  `repo:<owner>/<repo>:environment:<name>`; a config without it validates and renders no environment.

- **Design before the build: a design-system survey, a design round, a canvas round.** Escalations gain an optional
  `· see: <repo-relative path>` field right before `status:`; the path must name a regular file in the merged tree
  (the worker's branch for a step that did not finish), holding only letters, digits, `.`, `_`, `-` and `/` (at
  most 300 characters), with no empty, `.`, `..` or `.git` segment and nothing under `.jig/`, or the fold refuses
  the fragment. The blocked report links it on the integration branch when its
  checkout holds the file; a round's `README.md` with a `manifest.json` beside it gets "See the options side by
  side" and a `/decide <step> <default>` reply line that invites a note. A `/decide` note now runs over several
  lines: the rest of the `/decide` line plus every following line that does not start with `>`, up to the next
  `/decide` line, recorded on one `- **Note**:` line (joined with " / ", blank lines dropped, runs of three or
  more backticks made inert, clipped at 2,000 characters with " (clipped)"); the decision heading keeps the first
  200 characters. The new `bin/design-round.mjs` holds the round contract: `check`, `gallery`, `index`, `pending`,
  `accept` and `close`. `gallery --status fail:` shows only the fixed sentence its caller passes, flattened to
  plain text; a capture's own `reason.txt` and its `capture.json` `reason` are for the job log and never rendered.
  The new `bin/survey-check.mjs` checks a design-system doc and its drift report, reads evidence at the report's
  `Surveyed at` commit, and with `--keep-human <ref>` refuses any change a survey may not make to a human's
  patterns, compared at `git merge-base <ref> HEAD`, so both need full history: the merge base and the `Surveyed at`
  commit must be in the checkout. The new
  `/survey` command inventories the UI in ten families, in gap mode against a doc with any `Set by: human`
  pattern and in discovery mode otherwise, through five slots (`paths`, `existing-components`, `scope`,
  `signatures`, `design-skill`). The `design-principles` skill gains SYS-1..3 (v1.4) and `design-review` applies
  them: hand-rolling a pattern whose canonical is a built component, or departing from a decided design option,
  with no recorded reason, is a BLOCK. `/forge` offers a design round for a UI-facing plan once its new
  `design-round` slot names the project's design-system doc, `{lab dir}`, `{round dir}`, `{lab index}`,
  `{index command}`, `{lab tests}` and the manifest's `open` text (jig's default names none, so no round is
  offered), carries the round's contract into the plan's `## Phased steps`, and can run an attended, optional
  canvas round in Shape (`/design`, else an Artifact comparison page; recorded as `canvas.md` and `canvas.html`,
  which `index` skips). `/anvil-headless` gains `## A Design step` (slot `design-space`) and `/anvil` gains
  `## Design rounds, attended` (slot `design-rounds-local`): show, answer and redo a round on `anvil/<slug>`.
  The `design.capture` adapter and the graph's capture and accept jobs are not in this release. **Migration:**
  none. A project that wants design rounds fills `/forge`'s `design-round` slot and, for its own lab, the
  `design-space` and `design-rounds-local` slots.
- **Review rounds end on progress, the loop measures itself, the memory directory merges, and `/forge` fans out.**
  The round rules in `/anvil-headless` and `/anvil` 5c change in three ways. A quiet clean round ends review in a
  Medium step with no 🔴 file: no blocker, `FAIL` or `UNPARSED`, every reviewer whose area the change touches ran,
  and 2 or fewer should-fix items (summed across reviewers, `### A<n>`-owned items skipped), none a correctness or
  shipped-experience risk; the worker logs each with its reviewer and quote and edits nothing more. A Large or 🔴
  step's later rounds run one `code-review` with no `model` override on the fix, briefed with every tier's
  blockers, instead of all three tiers. When nothing changed and a reviewer's verdict was `UNPARSED`, only that
  reviewer reruns, with the same `model`. Round 1 is unchanged. `/anvil-headless` also writes each verification
  command's output to `${TMPDIR:-/tmp}/jig-verify/<slug>/<name>.log` and judges it by exit status and the failing
  block. For measurement, `review-artifact` records the reviewer's `model` in every verdict (the newest
  `message.model` of its transcript other than `<synthetic>`, else `null`; `schema` stays 1); the new
  `bin/session-digest.mjs` turns a session transcript into per-turn prompt sizes, the peak and final prompt,
  compactions and tool use, and the driver writes one `<log base>.digest.json` per session; `metrics.mjs
  --format=efficiency` prints rounds and blockers after the first clean round, should-fix items at it, verdicts by
  model, prompt sizes, cost by model and the review and post-clean shares of step wall-clock. The new
  `bin/memory-union.mjs` reads `memory.dir` from a trusted ref (the driver's pin from the base branch or
  `ANVIL_JIG_PIN_SHA`, the cloud worker's `jig_sha`, integrate's merge base) and prints its `merge=union` line, so
  the driver's pre-step merge, the worker job's earlier-attempt merge (`ci/anvil-step.yml`, read at `jig_sha`), the
  cloud worker's merges and integrate's merges union that directory as they union
  `.claude/agent-memory/`; config-check's new `MEMORY_DIR_REFUSED` refuses a `memory.dir` covering `.git`,
  `.github`, `.jig`, `jig`, `.claude` itself or `.claude/{agents,commands,rules,skills}`, and integrate's report gains
  `memory` and `notes`. `/forge` recalls in an Explore subagent that returns only the matching memory entries,
  fans Investigate out to up to 4 explorers whose rows enter the ledger unverified until **Quote-match promotion**
  greps each load-bearing quote, and in its Step 6, before the reviewers, records the plan's `shape:` line (the new
  `graph.mjs --format=shape`), runs a read-only **DoD falsifiability audit** of each step's `value:`, `spec:` and
  `regression:` lines on today's tree, and launches up to 4 **Claim disprovers** that can only reopen a ledger
  row. Neither new bin is in the driver's `PIN_REQUIRES`: a pin from before them writes no digest and unions
  reviewer memory only. **Migration:** a `memory.dir` in the refused set now fails config-check; move it.
  Otherwise none: the union covers the `memory.dir` a config already sets.
- **An advisory cross-model review after each step's gate.** With the new nullable `review.cross` set,
  `anvil-step.yml` gains a `cross-review` job: once a worker passed, `bin/cross-review.mjs` asks each model in
  `models` (one to five, through any OpenAI-compatible `baseUrl`; OpenRouter by default) for a second opinion. A
  model gets the step's section of the plan, the diff from the step's start to the worker's committed tree
  (lockfiles left out; 20 lines of context, or 3 or none where the diff would not otherwise fit; the diff within
  `maxDiffChars` with every shown file's header kept and cuts named), and the findings the step's reviewers
  recorded on the tree the gate passed or the committed tree, and is asked only for what they missed and for the
  blockers it disputes. The job holds the repository secret `JIG_CROSS_REVIEW_KEY`, reads `jig/bin` and
  `review.cross` from the run's pinned commit, never checks the worker's branch out (it reads it as objects,
  `--head`, which needs `--start`, `--config` and `--records`), runs none of its code, and never changes the step's
  outcome (`continue-on-error`). It uploads `anvil-step-<N>-cross`; `added` counts new findings and new blockers,
  only those that name a file the model was shown (`unanchored` counts the rest), and every dispute, and
  `tree_matches_gate` says whether the committed tree is the one the gate passed. The PR report shows a
  "Cross-model review — advisory" section and the metrics JSON a `cross_review` entry per run. On any
  `*.openrouter.ai` host the request asks for at most 32000 output tokens and goes only to providers that collect
  nothing, and with `privacy: "zdr"` (the default) that keep nothing. `step-gate` takes `--since` and records it
  and the reviewed `tree`, which the driver passes and the job reads; `review-artifact` exports `treeExcludes`
  and `readArtifacts` takes a directory. **Migration:** config-check requires the `review.cross` config key; add
  it, as an object or as `null` with a `reasons["review.cross"]` entry.
- **A project's own secrets reach the prepare and live steps.** `verify.secrets` lists repository secret names; each
  becomes an environment variable of the same name in the two `Prepare the checkout` steps (`anvil-graph`,
  `dod-checks`), the live-gate's `Deploy, verify and tear down` step and its backstop teardown, and nowhere else (no
  install step, no other job). A new whole-line template marker, `# {{#secrets config.<key>}}`, expands to one
  `NAME: ${{ secrets.NAME }}` entry per name, and an `{{#if}}` block now drops on an empty list as on null, so a
  project with `[]` renders byte-identical workflows. A name is `A-Z0-9_`, starts with a letter and has at most 100
  characters, and appears once. config-check and the renderer refuse the prefixes `GITHUB_`, `ACTIONS_`, `RUNNER_`,
  `JIG_`, `CLAUDE_` and `ANTHROPIC_`, the names `GH_TOKEN`, `PATH`, `HOME`, `CI` and `PROFILE`, and the words YAML
  reads as a value (`TRUE`, `NULL`, `OFF`, …). A list can therefore never hand the Claude token or a jig credential to
  the deploy step, which runs the PR's code, nor shadow the step's `PROFILE`, `gh`'s token or the runner's `PATH`,
  `HOME` and `CI`. While `ci.awsRegion` is set, config-check also refuses `AWS_` names, which would shadow the OIDC
  role's credentials. It refuses `{{#secrets}}` on a key that is not such a list, and the renderer refuses any other
  `{{#…}}` or `{{/…}}` that is not a whole, known marker, so a misspelt one cannot pass as a comment. The live-gate
  now refuses to run a fork's code: a dispatch by PR number for a fork's PR, and a fork's PR that would trigger the
  gate, fail in `decide`, so its check stays red until the branch is pushed to the repository. A fork that edits its
  own copy of the workflow can drop that guard, so against a hostile fork the protection is still GitHub withholding
  secrets from fork PRs. The README's step 8 says which events reach which step, and what never to write where. **Migration:** add `"secrets": []` under `verify`, or list the secrets the
  project's `verify.prepare` and `verify.live` need, then re-render.
- **Commands and agents name the project's own paths.** `sync-jig` renders `{{config.*}}` and `{{models.*}}` tokens
  in a markdown body as in its frontmatter, and config-check checks every body token names an adapter. The
  commands and agents now say `{{config.plan.dir}}`, `{{config.memory.dir}}` and `{{config.verify.e2e}}` where
  they said `docs/plans`, `.claude/memory` and `e2e/`, backed by two new adapters: `memory.dir` (where agents
  keep the project's durable notes) and `verify.e2e` (the end-to-end spec directory). A token whose key an older
  config lacks renders from config-check's `DEFAULTS` (`.claude/memory` and `e2e` for the new two), in a CI template
  as in a command, and config-check asks for the key. `validate-shim --render` (the eval copy) renders the config
  tokens too, from `--project`'s config or the defaults. `/gauge`'s argument hint no longer names a person. **Migration:** add
  `"memory": { "dir": "…" }` and `verify.e2e`, then re-render.
- **Commands, agents and skills ship stack-neutral, with slots a project fills.** Each project-specific section of
  a command, an agent or a `SKILL.md` sits between `<!-- jig:slot <name> -->` and `<!-- /jig:slot -->` and holds a
  generic default. `sync-jig` renders the project's text instead wherever the overlay at the same path under the new
  `sync.overlays` key has that slot, and never renders the markers. These are render errors: a broken, nested,
  repeated or unclosed slot; text outside a slot in an overlay; an overlay slot or file that no jig source has; a
  symlinked overlay; and an overlays directory that is missing, a symlink, resolves outside the repository or sits
  in `.claude/` or `jig/` (config-check and sync-jig share that test). The self-contained check now also reads
  `commands/`, `agents/` and `skills/`: no banned name, vendor name, GitHub Projects id or configured board value,
  and no written-out base branch; every command, agent and SKILL.md renders with no overlay, and no other file
  carries a slot marker. The Next.js skill `frontend-architecture` left jig. **Migration:** add
  `"sync": { "overlays": null }` with `reasons["sync.overlays"]` to keep jig's defaults, or point it at a
  directory of overlays, then re-render. A project that wants `frontend-architecture` copies
  `.claude/skills/frontend-architecture/SKILL.md` out of the way, deletes its `# generated from` line and puts it
  back after the sync, which otherwise deletes it. The first project's text moved into its overlay byte for
  byte, so its rendered files are unchanged.
- **A live kit, a contract checker and an adoption test.** `live/kit.sh` gives a project's `verify.live` script the
  contract's plumbing in bash 3.2: argument parsing (`--identifier/--serve/--profile/--evidence-dir`,
  `--teardown`), the throwaway-identifier rule with an optional length cap, the served-commit `head`, the
  `<UTC stamp>/` evidence directory and its copy to `--evidence-dir`, and `jig_live_finish <verdict> <reason>`, which
  prints the verdict line and exits with its code even when an `EXIT` trap fails. A length cap below 10 is refused,
  and the prefix is checked after the cap, so a short cap cannot cut it away. `bin/live-contract.mjs` runs a
  `verify.live` command the way the live-gate does, with an identifier of its own:
  - the run gets a process group of its own, killed whole at `--timeout` or on an interrupt;
  - the teardown always runs after it;
  - a pass must leave evidence `dod-run` can grade: one stamp directory, parseable Playwright reports with a
    `suites` array, and a `head` naming the tree served after the run;
  - it prints `CONTRACT_OK`, or what it broke with the run's last stderr lines.

  `__tests__/adoption.test.ts` sets up a Supabase + Vercel project from scratch. It runs the README's recipe block
  verbatim as that project's `verify.live`, and holds the project to config-check, clean renders, the plugin
  validation and the contract. The README gains "The live contract" and a Supabase-local recipe. The recipe refuses to
  reset a local stack outside CI unless `CI=true` or `LIVE_LOCAL_OK=1` is set, serves on a port of its own and hands
  Playwright that address as `PLAYWRIGHT_BASE_URL`, and tells a broken app (FAIL) from missing infrastructure
  (BLOCKED). The checker's teardown waits until nothing of the run's process group is left. The first project's verdict
  helpers and served-commit stamping now call the kit. `dod-run` exports `treeHead` and `gitHead`. The
  self-contained check covers `live/`.
- **The graph worker's driver ships with jig, under `driver/`.** `driver/anvil-orchestrate-ci.sh` (one step in
  single-step mode, then `bin/step-gate.mjs`) and its prompt library `driver/lib/anvilPrompts.sh` moved in from the
  first project's `scripts/`. A project points `ci.driver` at `jig/driver/anvil-orchestrate-ci.sh` and
  `ci.driverLib` at `jig/driver/lib`, or keeps naming a driver of its own. The self-contained check covers
  `driver/` as it covers `bin/`, `hooks/` and `cloud/`. **Migration:** a project that named the old paths changes
  both keys and re-renders. Until the branch that dispatches the graph (the repository's default branch) carries
  the re-rendered `anvil-step.yml`, its workers archive the old driver path from `ci.baseBranch`, which no longer
  has it, and fail at "Pin the orchestrator".
- **A project without AWS needs no AWS role.** `ci.awsRegion` is now nullable (with `reasons["ci.awsRegion"]`).
  The three `Configure AWS credentials (OIDC)` steps (`anvil-graph`'s and `dod-checks`' `prepare`, `live-gate`'s
  `live`) and every `id-token: write` permission sit in `# {{#if config.ci.awsRegion}}` … `# {{/if}}` blocks. `sync-jig` keeps a block's lines when the
  key is set and drops them when it is null, and never renders the marker lines, so a project that sets the
  region gets byte-identical workflows. A nested, unclosed or stray marker, one naming a missing key, and a marker
  that is not a whole line of its exact form (`# {{ #if … }}`) are render errors. config-check refuses a null key that any template renders outside its own block, and an `#if`
  naming a key that is not an adapter. `verify.prepare` stays required: a project with nothing to prepare sets a
  command that writes a one-line placeholder to `verify.prepareArtifact`.
- **The sandbox-delete guard reads its tool from `jig.config.json`.** The guardrail no longer hard-codes the
  Amplify CLI, its `anvil…`/`ci<digit>…` ephemeral names, the `anvilpool<N>` pool names, `live-verify.sh` or
  `LIVE_VERIFY_POOL_RESET=1`. All of it is the new nullable `guard.sandbox` adapter. A project with no
  `guard.sandbox` (missing, `null`, an unreadable config, or one config-check refuses) has no sandbox rule; every
  other rule still applies. **Migration:** config-check requires the key, so add `guard.sandbox` to an existing
  config, either as an object or as `null` with a `reasons["guard.sandbox"]` entry; a missing key fails it.
  `ephemeral` and `pool` match the whole identifier: each is compiled as `^(?:…)$`, so a top-level `a|b` cannot
  become a prefix match, and an identifier over 256 characters is never ephemeral and always a possible pool member.
  The exports change: `deployIdentifier(words,
  rule)` replaces `liveVerifyIdentifier(words)`; `sandboxDeleteIdentifiers` and `mayBePoolMember` take the rule
  `sandboxRule(root)` compiles; `SANDBOX_ID`, `POOL_ID` and `POOL_RESET` are gone. A pool member is now matched
  against the identifier as written as well as normalised, and a deploy script's `poolFlag` is skipped after any
  deploying verb, not only `full`.
- **A headless worker may not write `jig.config.json`** (rule `config-write`): the file declares the guard and the
  gates, so a worker that could edit it could switch them off. Change it in an attended session. Coverage:
  - **File tools and shell writers**, now including a copy, move or link into a directory: `cp x/jig.config.json .`,
    `cp -rt . x`, and a directory's contents with `cp -r x/. .` or `rsync -a x/ .`. A copy that lands a `.claude/`
    or `.github/` directory counts as writing that protected subtree. A source directory or glob that does not
    exist yet (`cp out/* .` or `cp -r out/. .` before `out/` is made) is treated as matching everything, so it is
    denied. Moving a file into the root (`mv notes.md .`) is no longer read as deleting the root.
  - **Git writes of the path**, with or without `--` and through magic pathspecs: `checkout`, `reset`, `restore`,
    `checkout-index`, `rm --cached`, and `update-index`, including `--cacheinfo`'s comma form.
  - **Restores of a directory or the whole tree from a ref other than `HEAD`**: `checkout <ref> -- .`,
    `reset <ref> -- .`, `restore --source=<ref> .`, `-- .github`, `-- :/` (resolved against the root), and
    `--pathspec-from-file`. A restore from the index or from `HEAD` (`checkout -- .`, `restore .`,
    `checkout HEAD -- .`, `reset HEAD -- .`) cannot bring in a different config and stays allowed.
  - **Whole-index writes into the tree**: `update-index --index-info`, and `checkout-index -a` with no `--prefix`
    or with a last `--prefix` that is the root or a protected directory.
  - **Every protected name, regardless of case.** Paths resolve to their on-disk case, which matters on macOS.

  It does not cover:
  - a whole-tree git operation that names no path (`checkout <branch>`, `switch`, `reset --hard`, `merge`,
    `stash pop`, `apply`). In a worker this reaches a config without the guard only from a ref older than the one
    that added it; a worker's own base carries it once it is merged;
  - a program that writes by itself (`node -e`, `python -c`, `find -exec`);
  - an edit to `jig/bin/guardrail.mjs`, which the hook runs from the working tree.

  It is a net for accidents, not a sandbox: running the hook from a pinned copy, as `step-gate` is, would close the
  last gap. Copying a directory's files into the root (`cp x/* .`) is denied when `x` holds a `jig.config.json`.
- **`verify.loopLiveTrigger` is gone.** Only the sequential loop read it, and that loop is retired. config-check no
  longer knows the key (a config that still sets it gets an "is not an adapter the core reads" warning), and the
  schema refuses it. `null` is now accepted only for `report.prTemplate`, `board` and `guard.sandbox`, each with a `reasons.<key>`.
- **`validate-shim --project` runs config-check.** When the project holds a `jig.config.json`, each config-check
  error is reported as a `config-<rule>` error on `jig.config.json` (its warnings as warnings, an unreadable file as
  `config-read`). The `node jig/bin/validate-shim.mjs jig --project .` step `dod-checks` already runs now fails the
  pull request that breaks the config, with no template change.
- **The PR body keeps the run's metrics.** After the harness metrics row, `report.mjs` adds the metrics report as
  pretty JSON in a collapsed `<details><summary>metrics.json</summary>` block. The JSON is cut at a line break, with
  a `… clipped` line, at 8 192 characters or at what the 65 536-character body limit leaves (the `--out` file's
  trailing newline counted), whichever is smaller. When the metrics were not computed there is no block. The
  `report` job uploads nothing, so this block is where a run's `metrics.json` outlives the runner.
- **The plugin evals run in CI, and the headless cases get their gates again.** `claude plugin eval` refuses a
  case-file `env:` key that is not `EVAL_*`, and it starts the session with an allowlist of the caller's
  environment, so `JIG_HEADLESS`, `JIG_STEP` and `JIG_PLAN` never reached the headless cases' hooks. Those cases
  now set `EVAL_JIG_*` names in their `prompt.md` `env:`. The three hook entry points copy all three to the plain
  names only under `EVAL_JIG_HEADLESS=1` with no `JIG_*` name set (`headlessEnv()` in `bin/guardrail.mjs`), so the
  fallback only switches the gates on. `validate-shim` reports a case `env:` key that is not `EVAL_*`. The new
  `jig-eval-run` bin (`npm run jig:eval`) renders the plugin once, runs one `claude plugin eval` call (flags after
  `--` pass through), forwards SIGINT and SIGTERM to it, and summarizes it in `summary.json` and `summary.md`,
  errored runs and partial results included. The new `ci/jig-eval.yml` template runs it on dispatch or on the
  `jig-eval` pull request label, with the Linux sandbox's `bubblewrap` and `socat` installed. The label is a spend
  gate, not a security boundary: the run executes the labelled branch's code with the OAuth token.
- **Five bins now run when invoked through a symlink.** `jig-tsc-diff`, `jig-preflight`, `jig-sync`, `jig-validate-shim`
  and `jig-plan-from-pr` compared their own URL with the unresolved `argv[1]`. Run through any symlinked path, they
  exited 0 without doing anything. That includes the `node_modules/.bin` links, a symlinked plugin directory and
  macOS's `/var`, and so also the plugin-form `preflight` SessionStart hook. They now compare with the realpath, as
  the other bins already did, and `jig/__tests__/entrypoints.test.ts` runs every bin in `package.json` through a
  symlinked directory.
- **Review rounds run on progress, not a fixed count.** `/anvil`, `/forge` and the headless worker
  (`anvil-headless`) now end review at the first round with no blockers on the final code or plan, so
  every fix gets reviewed. Previously `/anvil` and `/forge` presented after 2 rounds, leaving the last
  round's fixes unreviewed, and the worker stopped at 4 rounds or after two clean rounds in a row.
  - Only blockers start a new round. Should-fix items are fixed in the same pass or logged. One you
    judge a correctness or shipped-experience risk is fixed (one more round) or escalated.
  - A later round reruns every reviewer whose last verdict was not acceptable, `code-review` (or
    `forge-review`) every time, `design-review` when the fix touches UI, and all tiers for Large,
    Deep or 🔴 work.
  - A returning reviewer confirms each previous blocker resolved or not, reviews the fix
    (`git diff --cached <tree from git write-tree>`) and the code it touches, and repeats any
    logged should-fix that still holds, so the PR report keeps it. A first-time reviewer reviews
    the whole diff.
  - `/anvil` starts each review row with the round's tree id, and the tree presented must match
    the last one reviewed.
  - A blocker that is a human's call (authority, product, risk acceptance) is escalated at once. So is
    a blocker or risky should-fix a reviewer calls "not resolved" in two consecutive rounds.
  - The backstop is 6 rounds with no round 7: whatever still needs a round then is escalated.
- **The graph's PR report lists what the run left open.** `### Unfixed review findings` holds the should-fix
  findings of each step's final review round (the round its gate passed on), and `### Open follow-ups` the
  plan's `(→ follow-up, no step)` residuals. When either is non-empty, `You decide:` asks the reviewer to file
  or drop them.
- **Two new required `jig.config.json` keys** (`config-check` fails without them):
  - `ci.docsOnly`: a POSIX ERE. When every changed path of a pull request matches it, `dod-checks` skips
    the type check, the tests and the build. Set `^$` to keep today's behaviour.
  - `verify.unitShards`: a flow sequence such as `[1, 2, 3]`. `verify.static` now runs in a separate
    `unit-tests` matrix job, once per shard, with `JIG_SHARD` and `JIG_SHARDS` set. Set `[1]` for one job.
    A `verify.static` that ignores those variables runs the whole suite in every shard.
- **A dispatched `dod-checks` run grades one commit.** `prepare` resolves the commit it compared, and
  both `dod-checks` and `unit-tests` check that SHA out.
- **`metrics` reports review as its own measure.** A new `Review min` column, after `Feature min`, holds the
  span from a step's first reviewer verdict to its last, inside its first session. `review_share`, and
  `by_step[].review_min` and `review_rounds`, are in the JSON. Feature is that session less its review; repair
  stays retries, grade rounds and later attempts; plumbing share is over feature + review + plumbing.
- **`live-gate` says when a plan has no `live:` lines.** The live DoD verdict is `NO_LIVE_LINES` instead of
  `DOD_UNPROVEN`, and the judge still fails only on `DOD_RED` or `DOD_ERROR`.
- **`prepare` waits longer.** Its timeout is 40 minutes and its AWS session 3600 s, room for a
  `verify.prepare` that waits out a backend deploy.

## 0.1.0

The first version, extracted from the project it was built in.

- The contract: `plan-lint` reads a plan's `## Definition of Done`, steps, `Depends on` and `**Files**`;
  `dod-run` grades `value:`, `spec:`, `regression:` and `presence:` lines and reads `live:` lines from live-gate
  evidence.
- The headless gates: the Stop done-gate, the PreToolUse guardrails, the SubagentStop reviewer verdicts and the
  SessionStart CLI check, active under `JIG_HEADLESS=1`; `step-gate` re-checks a step after its session.
- The graph: `graph`, `integrate`, `fragments`, `report`, `decide` and the `anvil-graph`, `anvil-step`,
  `decision-relay` templates; cloud workers through `dispatch-cloud`, `cloud/setup.sh` and the routine prompt.
- The verifier nodes: the `dod-checks` and `live-gate` templates, `tsc-diff` and `plan-from-pr`.
- Harness metrics (`metrics`), plugin evals and `validate-shim`.
- The project overlay: `jig.config.json`, checked by `config-check` against `config.schema.json`.
- `preflight` falls back to the plugin's own `versions.json` when the project has no `jig/versions.json`.
