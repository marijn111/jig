# Implementation Plan: One writer at a time on the run branch

**Slug**: overrule-race | **Date**: 2026-12-24 | **Sizing**: Deep | **Issue**: #36 | **Confidence**: High

## Goal
A person's overrule posted while a graph wave runs breaks that wave. The relay records the overrule on `anvil/<slug>`
at once, so the wave's publish job, which pushes a head built on the wave's start, is refused as non-fast-forward.
Its check for the `jig-overruled` label never runs: the run stops on a "publish job ended failure" card, the label
stays, and the wave's work is left on its step branches. The sprint-decide live proof (A2) hit this on its overrule
leg. Any other answer recorded while a wave runs does the same. The fix must land before 0.4.0 is tagged
(sprint-decide A3), so no release carries it.

## End result
- **The relay labels an overrule at once.** Its first job checks the comment, finds the blocked report, and asks
  `decide.mjs` on a scratch checkout whether the answer overrules an agent's. If it does, the job labels the issue
  `jig-overruled` right away. It never writes the run branch: its token can only read contents.
- **The relay records after the wave in progress.** Its second job, `record`, waits on the graph's own lock,
  `jig-graph-<plan>`, which a graph run of that plan holds from its first job to its last. It then records,
  comments and resumes exactly as the relay does today. So the wave's publish pushes cleanly, sees the label and
  stops with its usual comment, and the overrule's confirmation comes when the run ends, minutes later.
- **The factory's recording joins the same lock.** `factory-decide.yml`'s `record` job waits on `jig-graph-<plan>`
  too, so the run branch has one writer at a time: the graph run, the relay's `record` job or the factory's. While the
  issue carries `jig-overruled` the factory records nothing, as today; when the label lands after it began to record,
  it finishes recording but dispatches nothing.
- **An overrule survives a newer question.** When the wave in progress ends on a new blocked report, `record` still
  records an answer that names its card (`card:<sel>`). When an overrule names none, the first job adds the card it
  overrules to the answer it hands to `record`. Any other answer older than the open question is refused, as today,
  and the refusal says how to repeat an overrule.
- **No waiter is cancelled.** The graph's lock gains `queue: max`, as the two record jobs have, so a wave
  dispatched behind a waiting record job no longer cancels it.
- **A duplicate wave stops.** A wave that runs no step, because every step in it is already stamped `✅ DONE`,
  dispatches no next wave while a run of that next wave is already waiting. `queue: max` keeps a duplicate dispatch
  that `single` used to drop, and it stops there. Otherwise it goes on to the next wave, as today.
- **Publish copes with the recording.** When the branch carries publish's own commits followed only by recorded
  answers, a re-run of publish treats it as pushed and goes on to its label check. The stop comment says to take
  `jig-overruled` off first, since recording the overrule puts it back. When anything else moved the branch during
  the wave, publish says so, with both commits, instead of failing on a bare git error.

Confirmed by the owner on 2026-12-23: forge a fix plan before A3, and take "one writer at a time" (the relay labels
at once, and its recording waits on the graph's lock) over having publish merge a moved branch. Two probes on
2026-12-24, which the owner approved, settled how the lock behaves (Current state).

## Non-goals
- Merging or replaying a moved branch in publish. A plain merge of the overrule commit into the wave's integrated
  head conflicts in the plan, since both append to the end of `## Autonomous Decisions` (replayed locally on the
  A2 commits, see Current state).
- #25 (publish's two promises in the overrule comment). It stays its own issue; Step 3 only adds the condition this
  plan makes necessary to the stop comment's re-run offer.
- Any change to `bin/decide.mjs`, `bin/agent-record.mjs`, `bin/graph.mjs`, or to the scripts of the relay's record and ask steps.
- Re-running publish past a blocked report. When the report job has pushed its `report(` commit, the run waits on
  that report's question, and answering it is the way on, as today.
- Serialising a person's own `git push` to `anvil/<slug>`. Publish only names it.
- Editing `jig/`, `jig.lock.json` or `.github/workflows/`. jig runs on its pinned copy: the rendered workflows come
  from `jig/` at the lock's commit, so these `ci/` changes reach jig's own runs only after A2 re-pins it.

## Current state (verified)
- **The graph's lock.** `ci/anvil-graph.yml:78-80`: workflow-level `concurrency: group: jig-graph-${{ inputs.plan }}`,
  `cancel-in-progress: false`, no `queue`. `__tests__/graph.test.ts:589` pins exactly that.
- **The wave's start.** The plan job pins `start` to the run branch's tip when the wave is computed
  (`ci/anvil-graph.yml:129`, or the base's head on a first wave, `:132`). integrate merges the step branches onto it.
- **A finished wave runs empty.** `waveMatrix` (`bin/graph.mjs:85-91`) keeps only a wave's steps not stamped
  `✅ DONE`, and the plan job outputs their `count` (`ci/anvil-graph.yml:142`). The worker jobs skip on a count of 0
  (`:154`, `:176`), and publish still dispatches the next wave. jig's own cards rely on that: "re-dispatch wave N"
  (`bin/integrate.mjs:839`) and "dispatch wave N again" (`bin/report.mjs:340`) can name a finished wave. The graph has
  no `run-name`, so its runs are all titled `anvil-graph`, and nothing in the repository reads the title. `decide.mjs`'s `resumeWave` (`bin/decide.mjs:167-176`)
  resumes at the first wave with an unstamped step, else the last wave, so no relay or factory resume names an
  earlier finished wave.
- **Publish.** "Load the integrated head" (`:595`) checks out integrate's head; "Push the integration branch"
  (`:637-642`) is a plain `git push origin "refs/heads/$BRANCH:refs/heads/$BRANCH"`, with no fetch, lease or retry.
  The label check, "Stop before a dispatch when a person overruled an agent's answer" (`:645-689`), comes after
  the push, so a refused push skips it. It runs only when the next wave would be dispatched (its `if:`), comments
  that the run stopped, removes the label and dispatches nothing. Its comment (`:684`) says that re-running the run's
  publish job dispatches the stopped wave. "Dispatch the next wave" is at `:727`; its `if:` is pinned by
  `__tests__/waveRetry.test.ts:240` and `__tests__/graph.test.ts:671`, its `run:` only by `toContain`.
  `waveRetry.test.ts:183-185` pins the push step: no `if:`, the exact push line, and publish's only push.
  `overruleGraph.test.ts:149` pins the label check right after it, and `:215-217` pins parts of its comment. Before the
  push, "Escalate what the grade found" may add an `integrate(<slug>): escalate …` commit to integrate's head
  (`bin/integrate.mjs:844`), so what publish pushes can be ahead of `needs.integrate.outputs.head`.
- **The relay.** `ci/decision-relay.yml` has one job, `relay` (`:22`), with a job-level lock
  `decision-relay-${{ github.event.issue.number }}`, `queue: max` (`:27-30`), and `contents`, `issues` and
  `actions: write`. Its steps:
  - "Pin jig/bin" (`:45`) archives `jig/bin` from the default branch and reads `factory.log`.
  - "Find the blocked report this answers" (`:59-115`) checks the app and the commenter's write access, takes the
    bot's newest `<!-- jig:blocked … -->` marker, refuses an answer written before it, and outputs plan, branch,
    base, workers and max_parallel. Each refusal comments "Not recorded: …" and exits 1.
  - An answer older than the newest marker is refused with "Read it and answer again" (`:88-91`), whichever card it
    names. `decide.mjs` takes a card from a note that starts with `card:<sel>` and refuses an unknown card or one a
    person closed (`bin/decide.mjs:239-262`, `:379`). Without a card it takes the step's open escalation first, so an
    overrule that names none would answer a newer question on the same step (run on 2026-12-24: it closed the newer
    question; with the card it overruled the right one).
  - For an overrule `decide.mjs` prints the card it overruled as `overrules.sel`. Its note is the rest of the
    `/decide` line plus the lines after it (`parseCommand`, exported, `:180-188`). `SELECTOR` (`:54`) takes a note that
    starts with `card`, after any of the characters `` `'"*([< ``, as naming a card. The colon is optional, and a
    letter or digit right after `card` makes it an ordinary word. The comments jig posts for an agent's answer
    or referral give `/decide` lines with `card:<sel>` (`bin/agent-record.mjs:283`, `:330`); a blocked report's do not.
  - "Record the decision on the integration branch" (`:117-192`) runs `decide.mjs`, commits as `decide(<slug>): …`
    and pushes (`:182-186`).
  - "Ask the next question, or dispatch the run again" (`:194-275`) labels an overrule (`:212-218`), posts the next
    blocked report, or removes the label and dispatches the graph with the marker's plan (`:268-270`).
- **The access check needs no write token.** GitHub lists `GET /repos/{owner}/{repo}/collaborators/{username}/permission`
  under the Metadata repository permission, read, for installation tokens ("Permissions required for GitHub Apps",
  docs.github.com, read 2026-12-24), and every
  `GITHUB_TOKEN` holds Metadata read. So the find step works under `contents: read`.
- **The factory.** `ci/factory-decide.yml`'s `answer` job outputs only `answered` (`:38-39`). Its `record` job
  (timeout 15) takes the relay's lock, `decision-relay-${{ inputs.issue }}` with `queue: max` (`:238-241`), and
  re-reads the blocked marker with an identical copy of the `answer` job's find step (`:97-149` and `:302-354`,
  pinned equal by `__tests__/factoryDecideWorkflow.test.ts:149`). That step stands down while the issue carries
  `jig-overruled`, reading the label once, at the step (`:311-320`). The job commits as `decide(<slug>): …` and pushes
  the run branch at `:407-411`, then "Post the answers, then ask the next question or dispatch the run again"
  (`:413`) dispatches at `:449-455`. Its header comment (`:9`) and its test (`:16`, `:113-118`) say "the relay's lock".
- **The marker carries the graph's plan.** `report.mjs` writes `plan=` from the graph's `inputs.plan`
  (`bin/report.mjs:345-349`), and the relay dispatches with it, so `jig-graph-<marker's plan>` is the lock of the
  run that posted it.
- **Only two jobs outside the graph push the run branch**: the relay's record step and factory-decide's `record`
  job (`grep -nE 'git.*push|git/refs' ci/*.yml`). Inside the graph, publish (`:642`) and the report job (`:994`,
  `:1094`) push it, and `anvil-step.yml:259` pushes the step branch it is given. `anvil-step.yml` has no concurrency
  group (`__tests__/graph.test.ts:941-944`).
- **Text between jobs.** `fromJSON` returns "a JSON object or JSON data type", strings included, and `toJSON` the JSON of
  any value (docs.github.com, expressions, read 2026-12-24), so a whole comment travels as a one-line job output.
- **A run's title.** For a dispatched run of a workflow with a `run-name`, the runs API returns the evaluated
  `run-name` as `display_title` (read 2026-12-24 from five dispatched runs of cli/cli's `deployment.yml`, whose
  `run-name` uses `inputs`). The runs are the array `.workflow_runs`, and `.id` is a number.
- **The report's commit.** When a job before it failed, the report job pushes `report(<slug>): escalate …` to the run
  branch and posts a blocked report (`ci/anvil-graph.yml:1089-1106`). It does not run after publish's overrule stop,
  which ends publish green before the last wave (`:844`).
- **What A2 saw.** In run 51418724254 the overrule's commit `e48e763` (relay run 51418915925, 19:27:56Z) landed while
  wave 1's worker ran. Publish's push of `7bc5db2`, built on `89ec834`, was refused as non-fast-forward. No stop
  comment followed, the label stayed, and report posted a Step 0 "publish job ended failure" card. Replaying
  integrate on `89ec834` plus the step branch and merging `e48e763` conflicts in the plan.
- **GitHub's locks** (docs read 2026-12-23):
  - Job-level and workflow-level groups share one namespace. The concurrency guide says "at most one running job or
    workflow in a concurrency group at any time". A job whose group equals its own workflow's is cancelled with
    "deadlock … between 'top level workflow' and '<job>'" (github/vscode-github-actions#135, and several PRs that
    fixed it).
  - `jobs.<job_id>.concurrency` may read `github`, `needs`, `strategy`, `matrix`, `inputs` and `vars`; the
    workflow-level key only `github`, `inputs` and `vars`.
  - `queue: max` keeps up to 100 pending, FIFO by the time each began waiting, ordering not guaranteed. The default,
    `single`, cancels an existing pending job or run when a new one queues.
  - `timeout-minutes` is "the maximum number of minutes to let a job run". A wait for the lock is not said to count.
- **Two probes settled the rest** (2026-12-24, throwaway branches in the jig repository with two small workflows,
  deleted afterwards; the waiters had `timeout-minutes: 1` or `5`):
  - All members `queue: max`. A job-level waiter queued at 08:28:41 behind a workflow-level run holding the group
    from 08:27:57 to 08:30:30; it started at 08:30:37 and succeeded (runs 51545581443, 51545581372). On a second push,
    a workflow-level run queued at 08:29:11 behind that pending job did not cancel it. The four ran in the order they
    began waiting, and the second job waited 212 s and still succeeded (runs 51545801270, 51545801151).
  - Holder `single`, waiter `queue: max`. A job-level waiter pending since 08:42:50 was cancelled at 08:43:23, as the
    second holder run queued (runs 51547932803, 51548156052). The next waiter, pending since 08:44:11 behind that
    pending run, was cancelled at 08:44:40, as the run took the group (run 51548155953).
  - So a job-level group waits for a workflow-level run of the same name until the run ends, a wait does not count
    against `timeout-minutes`, a `single` member cancels a waiting `queue: max` job, and a group with `queue: max`
    everywhere keeps every waiter.
- **Tests.** `__tests__/overruleRelay.test.ts:128-130` runs the relay's steps by name from `wf.jobs.relay`, on a
  fixture whose Step 2 entry is `decided B by agent:pm` (`:20`). `__tests__/report.test.ts:926-944` reads Find, Record
  and Ask, the permissions and the lock from `wf.jobs.relay`. The suite renders a throwaway host from the working
  tree (`__tests__/setup/host.ts:23-25`), so tests see `ci/` edits; that host has no factory section, so
  `factory-decide.yml` is read raw. The relay and factory workflow tests need bash 4 or later and GNU `realpath`
  (`mapfile`, empty arrays under `set -u`, `realpath -m`): they pass on the Actions runner and fail on macOS, before
  and after this plan. Every `ci/*.yml` template parses as YAML as it is.

## Approach & key decisions
- **One writer at a time** (the owner's choice, 2026-12-23). The run branch is written by a graph run, the relay's
  `record` job or the factory's `record` job, and all three hold `jig-graph-<plan>`. A wave therefore never sees
  its branch move, and an answer is recorded on top of the wave's result.
- **The relay splits into two jobs, as factory-decide is split.**
  - `relay` keeps its name, its `if:`, its lock (`decision-relay-<issue>`) and its steps up to the find step. Its
    permissions drop to `contents: read`, `issues: write`. It adds one step, "Mark an overrule at once", and outputs
    `plan` and `answer`.
  - `record` (`needs: relay`) waits on `jig-graph-${{ needs.relay.outputs.plan }}`, `cancel-in-progress: false`,
    `queue: max`. It keeps `contents`, `issues` and `actions: write` and a 10-minute timeout, and holds copies of "Pin
    jig/bin" and "Find the blocked report this answers", then a guard, then today's record and ask steps. Only the
    env value `BODY` differs from the originals: it reads the first job's `answer`, a JSON string on one line, else the
    comment.
  - The find step runs again in `record` because a wave can post a newer blocked report while the job waits. That is
    the normal end of a wave that escalates or fails, so refusing every older answer there would lose the overrule,
    and the person's next ordinary answer would remove the label and resume on the agent's answer.
  - So the find step (both copies) skips the "written before the question now open" refusal when the answer
    names a card. Such an answer cannot fall through to the question that follows: `decide.mjs` acts on that card or
    refuses. This covers every answer that names its card, not only overrules. An answer with no card is refused as
    today, with one clause added on how to repeat an overrule, for when the mark could not run.
  - **One test for "names a card"**, in the mark and in the find step: the note, read by the pinned `decide.mjs`'s own
    `parseCommand`, starts as `SELECTOR` does. A narrower test (the first line only, or a required colon) was rejected:
    it refuses overrules `decide.mjs` accepts, and adds a second card to one named on the next line. Run on 15 wordings
    on 2026-12-24, this rule landed each on the overruled card with the same decision text as today.
  - An overrule that names no card gets one: `answer` is the comment with `card:<sel>` put after the letter, `<sel>`
    being the card `decide.mjs` named in the peek. Skipping the refusal for such an overrule without adding the card
    was rejected: its letter would close the newer question.
  - The guard, "Check the plan matches the lock", refuses to record when the find copy now names another plan than
    the one whose lock the job holds. Only a person editing or deleting the bot's marker makes that happen; the guard
    keeps the job from writing a branch it does not hold the lock for.
- **The mark is read-only and never decides alone.** It runs `decide.mjs` on a detached checkout of the run branch,
  without `--log`, and keeps nothing. It labels only when `decide.mjs` exits 0 with `overruled: true`. Anything
  else (a refusal, a failed fetch, a failed label write) prints a notice or a warning and exits 0, so `record`
  still runs and reports; the step is `continue-on-error: true`, so not even a crash costs the answer. All of `decide.mjs`'s messages stay in `record`, so a refusal is reported once, in one
  wording, even though it comes after the wave in progress.
- **The label is added twice, on purpose.** The mark adds it so publish sees it at the wave boundary. publish's
  stop then removes it, and `record` adds it again with today's code, so its comment ("This issue is labelled
  `jig-overruled` …") is true. From there the label is removed as today: by a person, by the answer that resumes the
  run, or by publish when it stops a run at a wave boundary. When a factory recording ahead of it
  closed the card in the meantime, the mark saw no overrule and `record`'s add is the only one.
- **The factory moves to the same lock.** `answer` outputs `plan` from its find step, and `record`'s group becomes
  `jig-graph-${{ needs.answer.outputs.plan }}`, with the same guard after its find copy. The label can now appear
  while the factory records (the mark holds no `jig-graph` lock), so the factory re-reads it just before it
  dispatches and, while it is on, comments that its answers are recorded and dispatches nothing. Recording its
  answers stays harmless: the overrule names a card that was already closed, and the person's recording lands on top.
- **The graph's lock gains `queue: max`.** With `single`, the next wave publish dispatches would cancel a record
  job already waiting (the second probe). Every member of the group now sets `queue: max`.
- **An empty wave defers to a waiting run.** With `single`, a duplicate dispatch of a wave (a hand dispatch, a re-run)
  waiting behind the running wave was cancelled when that wave dispatched the next one. With `queue: max` it runs
  after it, finds every step done, and would dispatch the next wave a second time, so every later wave and the final
  report would run twice.
  - The graph gets a `run-name` that carries its plan and wave. When the wave's count is 0, "Dispatch the next wave"
    lists the workflow's runs and stops with a notice when another run titled with this plan and the next wave is not
    completed: that is the dispatch it would repeat, waiting on the lock.
  - Stopping every empty wave was rejected: a person following a card may re-dispatch a finished wave to grade it
    again and go on, and that run would end green with only a log line.
- **Publish copes with a branch that moved.** On a refused push it fetches the branch and compares it with the commit
  it tried to push (the local branch, which may hold an escalation on top of integrate's head).
  - When the tip contains that commit and every commit after it is a `decide(` commit, the work is there and only
    recordings followed: publish prints a notice and succeeds.
  - Otherwise it fails. When integrate made a new head and the tip contains it, publish says the wave's work is
    already on the branch, and to answer the blocked report if one followed. When the tip is not the wave's start, it
    prints `::error::<branch> moved during this wave (<start> to <tip>) …`, which also covers what an earlier attempt of
    this run pushed. An integrate head equal to the start is in
    every later tip, so it proves nothing and counts as moved.
  - The stop comment's offer gains its condition: a re-run dispatches the stopped wave "once `jig-overruled` is off
    this issue". Without it, a re-run after the recording would stop a second time.
  - The push line stays as it is and remains publish's only push.
- **A test pins the rule.** `__tests__/oneWriter.test.ts` scans the raw `ci/*.yml`. Every job outside
  `anvil-graph.yml` and `anvil-step.yml` with a step that pushes (`git … push`, or `gh api …git/refs`) must hold a
  `jig-graph-${{ needs.… }}` group with `queue: max`, and the scan must find exactly the two record jobs. Every
  `jig-graph-` group anywhere, at workflow or job level, must set `queue: max`, since one member at the default
  cancels the others' waiting jobs (the second probe). No job in
  `anvil-graph.yml` or `anvil-step.yml` may name a `jig-graph-` group, which would deadlock against its own run.
- **Three steps in two waves.** Step 1 (the relay) and Step 2 (the factory) name disjoint files and run side by
  side. Step 3 (the graph, the scan and the docs) depends on both: its scan reads both record jobs, and it documents
  all three changes in `README.md` and `CHANGELOG.md`.

## Risks & mitigations
- **🔴 Concurrency.** If a job-level group did not wait on a workflow-level run, the race would remain. Mitigation:
  the documented namespace, the deadlock reports, the two probes, and A2's live repeat.
- **A waiting record job's timeout.** If a wait counted against `timeout-minutes`, a wave longer than ten minutes
  would cancel the recording. The probes' waiters outlasted a one-minute timeout by up to 152 s, so the relay's
  `record` keeps 10 minutes and the factory's 15, as limits on the job's own work. If one were ever cancelled after publish stopped the run, the run
  stays stopped but the overrule is not recorded and the label is gone: the person sees publish's stop comment, no
  confirmation, and answers again.
- **The mark can lose the race to publish.** An overrule labelled after publish read the label, or between that read
  and the dispatch, lets that dispatch through. The new run waits behind the relay's `record` job when the job began
  waiting first, and then runs on the person's answer; otherwise it runs one wave on the agent's, and its publish
  stops the run. That is today's rule for an overrule recorded after publish read the label.
- **An overrule whose mark failed.** When the peek could not run, `answer` is empty and an overrule that names no card
  is refused once a newer question is open. The refusal says to repeat it with its card, and nothing claimed it was
  taken.
- **A stale card.** An answer that names its card is recorded whatever was asked since. `decide.mjs` refuses it when
  a person already closed that card, and an open card it names is still the question it was written for.
- **Two answers on one issue.** The relay's lock now covers only finding and marking, so two recordings run in the
  order they began to wait, which GitHub does not guarantee. When the second is recorded first and posts a new
  question, the first is refused unless it names its card, and the person answers again.
- **An overrule during the last wave.** publish does not read the label there, and the report opens or updates the pull
  request before the recording lands. The recording's push starts no workflow, so the pull request's body and grade
  describe the plan without it, as they do today for an overrule after the run. The overrule's comment says the pull
  request rests on the overruled answer.
- **A recording refused after the mark.** `decide.mjs` can refuse in `record` what it accepted in the peek, when
  another answer closed the card in between. The refusal is on the issue. If publish has stopped the run by then, it
  also removed the label and the run stays stopped. If not, the label stays and stops the run at its next wave
  boundary, or a person removes it.
- **An empty duplicate is not free.** It still runs the prepare and grade jobs before it stops, and its publish reads
  the overrule label like any wave. When the runs cannot be listed it dispatches as today: a duplicate costs time, a
  lost dispatch costs the run. If the waiting run it defers to is then cancelled, the run ends there; the notice names
  the wave to dispatch by hand.
- **A duplicate that runs last.** Were GitHub to run the duplicate after the next wave had finished, with nothing
  waiting, it would go on. Each later wave would run empty, and the report would run twice. The order makes it rare,
  and a person who re-dispatches a finished wave of a finished plan gets the same, as today.
- **A different spelling of the plan path** names a different lock. The marker, the relay and the factory reuse the
  spelling the run was dispatched with, so only a person dispatching by hand with another spelling, while a run
  is active, escapes the lock (as today).
- **Adoption.** Projects get the change on their next `jig:update`, which re-renders all their workflows together. The relay and the
  factory run from the default branch, so the fix takes effect once the re-rendered files are there.

## Definition of Done

> Format: `- [ ] kind: \`command\` [⇒ \`literal\` | @ \`spec path\`] — what it proves · step N`.

- [ ] value: `node -e "const w=require('js-yaml').load(require('fs').readFileSync('ci/decision-relay.yml','utf8'));const r=w.jobs.record||{};console.log(Object.keys(w.jobs).join('+'),r.needs,JSON.stringify(r.concurrency))"` ⇒ `relay+record relay {"group":"jig-graph-${{ needs.relay.outputs.plan }}","cancel-in-progress":false,"queue":"max"}` — the relay records in a second job that waits on the graph's lock for the plan · step 1
- [ ] value: `node -e "const w=require('js-yaml').load(require('fs').readFileSync('ci/decision-relay.yml','utf8'));const j=w.jobs.relay;console.log(JSON.stringify(j.permissions),JSON.stringify(j.outputs),j.steps.map(s=>s.name).filter(Boolean).join('|'),j.steps.some(s=>/(^|[\s;&|(])git(\s+-c\s+\S+)*\s+(push|commit)\b/m.test(s.run||'')))"` ⇒ `{"contents":"read","issues":"write"} {"plan":"${{ steps.blocked.outputs.plan }}","answer":"${{ steps.mark.outputs.answer }}"} Checkout the default branch|Pin jig/bin|Find the blocked report this answers|Mark an overrule at once false` — the first job only reads the branch, labels, and hands on the plan and the answer · step 1
- [ ] value: `node -e "const w=require('js-yaml').load(require('fs').readFileSync('ci/decision-relay.yml','utf8'));const g=(j,n)=>((w.jobs[j]||{}).steps||[]).find(x=>x.name===n)||{};const s=(j,n)=>JSON.stringify(g(j,n),(k,v)=>k==='BODY'?undefined:v);const F='Find the blocked report this answers';console.log(['Pin jig/bin',F].map(n=>s('record',n)!=='{}'&&s('relay',n)===s('record',n)).join(','),[['relay',F],['record',F],['record','Record the decision on the integration branch']].map(([j,n])=>(g(j,n).env||{}).BODY).join(','),((w.jobs.record||{}).steps||[]).map(x=>x.name).filter(Boolean).join('|'))"` ⇒ `true,true ${{ github.event.comment.body }},${{ fromJSON(needs.relay.outputs.answer || toJSON(github.event.comment.body)) }},${{ fromJSON(needs.relay.outputs.answer || toJSON(github.event.comment.body)) }} Checkout the default branch|Pin jig/bin|Find the blocked report this answers|Check the plan matches the lock|Record the decision on the integration branch|Ask the next question, or dispatch the run again` — the record job holds the same pin and find steps, reading the handed answer, then the guard, then today's two steps · step 1
- [ ] value: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/overruleRelay.test.ts -t 'the overrule mark' --reporter=json 2>/dev/null | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(r.numPassedTests,r.numFailedTests)"` ⇒ `4 0` — the mark labels an overrule, hands on its card, leaves other answers alone, and hands over on a failure · step 1
- [ ] value: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/overruleRelay.test.ts -t 'recording under the graph' --reporter=json 2>/dev/null | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(r.numPassedTests,r.numFailedTests)"` ⇒ `1 0` — the relay's record job refuses a blocked report for another plan than its lock's · step 1
- [ ] value: `node -e "const w=require('js-yaml').load(require('fs').readFileSync('ci/decision-relay.yml','utf8'));const h=n=>require('crypto').createHash('sha256').update(JSON.stringify(((w.jobs.record||{}).steps||[]).find(s=>s.name===n)||null,(k,v)=>k==='BODY'?undefined:v)).digest('hex').slice(0,12);console.log(h('Record the decision on the integration branch'),h('Ask the next question, or dispatch the run again'))"` ⇒ `0a6620fcf2d8 5e60f973eafb` — the record and ask steps moved with nothing changed but where `BODY` comes from · step 1
- [ ] value: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/overruleRelay.test.ts -t 'a newer question' --reporter=json 2>/dev/null | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(r.numPassedTests,r.numFailedTests)"` ⇒ `3 0` — an overrule is recorded after a newer blocked report whether or not it named its card, and any other answer is refused as today · step 1
- [ ] regression: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/overruleRelay.test.ts __tests__/report.test.ts __tests__/ciWorkflows.test.ts` — the relay still records, comments, asks and dispatches as before; these need bash 4 or later and GNU `realpath`, as on the Actions runner · step 1
- [ ] value: `node -e "const w=require('js-yaml').load(require('fs').readFileSync('ci/factory-decide.yml','utf8'));const n=w.jobs.record.steps.map(s=>s.name);console.log(w.jobs.answer.outputs.plan,JSON.stringify(w.jobs.record.concurrency),n.indexOf('Check the plan matches the lock')-n.indexOf('Find the blocked report this answers'))"` ⇒ `${{ steps.blocked.outputs.plan }} {"group":"jig-graph-${{ needs.answer.outputs.plan }}","cancel-in-progress":false,"queue":"max"} 1` — the factory's recording waits on the graph's lock, with the guard right after its find copy · step 2
- [ ] value: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/factoryDecideWorkflow.test.ts -t 'recording under the graph' --reporter=json 2>/dev/null | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(r.numPassedTests,r.numFailedTests)"` ⇒ `2 0` — the factory refuses another plan than its lock's, and dispatches nothing once the issue carries `jig-overruled` · step 2
- [ ] value: `cat ci/factory-decide.yml __tests__/factoryDecideWorkflow.test.ts | grep -c "relay's lock"` ⇒ `0` — neither the workflow's header nor its test still gives the factory the relay's lock · step 2
- [ ] regression: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/factoryDecideWorkflow.test.ts` — the factory still answers and records; it needs bash 4 or later (`mapfile`), as on the Actions runner · step 2
- [ ] value: `node -e "console.log(JSON.stringify(require('js-yaml').load(require('fs').readFileSync('ci/anvil-graph.yml','utf8')).concurrency))"` ⇒ `{"group":"jig-graph-${{ inputs.plan }}","cancel-in-progress":false,"queue":"max"}` — a wave dispatched behind a waiting record job no longer cancels it · step 3
- [ ] spec: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/oneWriter.test.ts` @ `__tests__/oneWriter.test.ts` — every job outside the graph that pushes the run branch waits on `jig-graph-<plan>` with `queue: max`, the graph names no such job group, every `jig-graph-` group keeps its waiters, publish treats recordings on top of its commits as pushed and names a branch that moved otherwise, and an empty wave defers to a waiting run of the next wave · step 3
- [ ] value: `node -e "console.log(require('js-yaml').load(require('fs').readFileSync('ci/anvil-graph.yml','utf8'))['run-name'])"` ⇒ `anvil-graph ${{ inputs.plan }} wave ${{ inputs.wave }}` — a run's title names its plan and wave · step 3
- [ ] value: `cat README.md CHANGELOG.md | grep -c "takes the relay's lock"` ⇒ `0` — the docs no longer give the factory the relay's lock · step 3
- [ ] value: `tr '\n' ' ' < README.md | tr -s ' ' | grep -qF 'at once, before the recording' && echo DOCUMENTED || echo MISSING` ⇒ `DOCUMENTED` — the README says the label comes first and the recording waits · step 3
- [ ] value: `tr '\n' ' ' < README.md | tr -s ' ' | grep -qiF 'one writer at a time' && echo DOCUMENTED || echo MISSING` ⇒ `DOCUMENTED` — the README states the rule · step 3
- [ ] value: `grep -cF -e '**The relay labels an overrule at once' -e '**One writer at a time on the run branch.**' CHANGELOG.md` ⇒ `2` — the changelog records both changes · step 3
- [ ] regression: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/graph.test.ts __tests__/overruleGraph.test.ts __tests__/waveRetry.test.ts __tests__/ciWorkflows.test.ts` — the graph's jobs, its overrule stop and its retried waves keep their pins · step 3
- [ ] human: A1 — the owner reads and merges the run's pull request and closes the plan's issue
- [ ] human: A2 — a live overrule posted during a wave is labelled at once and recorded after the run, with no refused push

## Phased steps

### Step 1 — The relay labels at once and records under the graph's lock ✅ DONE (2026-12-24)
- **Objective**: split `decision-relay.yml` into a read-only `relay` job that labels an overrule at once and a
  `record` job that waits on `jig-graph-<plan>` before it writes.
- **Files**: `ci/decision-relay.yml` (🔴 — a write token, and the lock order), `__tests__/overruleRelay.test.ts` (🟢), `__tests__/report.test.ts` (🟢)
- **Changes**:
  - Job `relay`: keep its name, `if:`, `runs-on`, `timeout-minutes: 10` and concurrency. Set `permissions:` to
    `contents: read` and `issues: write`. Add outputs, in this order: `plan: ${{ steps.blocked.outputs.plan }}`,
    `answer: ${{ steps.mark.outputs.answer }}`. Keep the steps
    "Checkout the default branch", `actions/setup-node`, "Pin jig/bin" and "Find the blocked report this answers"
    (changed below), then add "Mark an overrule at once" (id `mark`, `continue-on-error: true`):
    - env: `GH_TOKEN`, `ISSUE` (`github.event.issue.number`), `BODY` (`github.event.comment.body`), `ACTOR`
      (`github.event.comment.user.login`), `PLAN` and `BRANCH` from `steps.blocked.outputs`. No `${{ }}` in `run:`,
      and no bash-4-only construct (`mapfile`, an empty array under `set -u`).
    - Fetch `+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH` and check it out detached, with
      `core.hooksPath=/dev/null`. Write `$BODY` to `$RUNNER_TEMP/peek.txt` and run the pinned
      `decide.mjs --plan "$PLAN" --comment "$RUNNER_TEMP/peek.txt" --by "$ACTOR"` (no `--log`), stdout to
      `$RUNNER_TEMP/peek.json`, stderr to `/dev/null` (the record job prints its own, made safe).
    - A failed fetch or checkout prints `::warning::` and exits 0. A non-zero `decide.mjs` exit, or output whose
      `.overruled` is not `true`, prints a `::notice::` and exits 0.
    - On an overrule: `gh label create jig-overruled` with today's colour and description (`|| true`), then
      `gh issue edit "$ISSUE" --add-label jig-overruled`. If the add fails, print a `::warning::` saying the record
      job adds it again, and go on. Never commit or push.
    - On an overrule, output `answer` before the label calls, so a failed label write does not lose it: the comment,
      with ` card:<overrules.sel>` added unless it names a card already, as one line of `JSON.stringify`. Do it in a
      small inline `node --input-type=module` script that imports `parseCommand` from
      `$RUNNER_TEMP/pin/jig/bin/decide.mjs` and reads the comment and the selector from the environment or files:
      - it names a card when `parseCommand(body).text` matches ``/^[`'"*([<]*card(?![0-9a-z])/i``;
      - otherwise insert right after the letter on the first line matching
        `/^([ \t]*\/decide[ \t]+\d+[ \t]+[A-Za-z])(?=[ \t]|\r?$)/m`, with a replacer function (a note may hold `$&`),
        and keep every other byte.
      A selector that is not `[0-9a-f]{8}-[0-9]+`, or a failure here, prints a `::warning::` and outputs no `answer`.
  - "Find the blocked report this answers", in both copies: add env `BODY`. When the answer is older than the marker,
    first test whether it names a card, with the same `parseCommand` and expression as the mark, and go on when it does.
    A test that fails to run counts as no card. Otherwise refuse as today, the comment being:
    ``Not recorded: that answer was written before the question now open (asked $asked_at). Read it and answer again. To overrule an agent's answer, put that answer's `card:<sel>` right after the letter.``
  - New job `record`, after `relay`: `name: record`, `needs: relay`, `runs-on: ubuntu-latest`,
    `timeout-minutes: 10`, concurrency with the keys in this order: `group: jig-graph-${{ needs.relay.outputs.plan }}`,
    `cancel-in-progress: false`, `queue: max`; permissions `contents`, `issues`, `actions: write`. Steps:
    - "Checkout the default branch" and `actions/setup-node`, as in `relay`;
    - copies of "Pin jig/bin" and "Find the blocked report this answers", identical but for the env value `BODY`:
      `${{ github.event.comment.body }}` in `relay`, `${{ fromJSON(needs.relay.outputs.answer || toJSON(github.event.comment.body)) }}` here;
    - "Check the plan matches the lock": env `GH_TOKEN`, `ISSUE`, `FOUND` (`steps.blocked.outputs.plan`) and `LOCKED`
      (`needs.relay.outputs.plan`). When they differ, comment
      ``Not recorded: the blocked report this answers now names `$FOUND`, not `$LOCKED`. Read the open question and answer again.``
      and exit 1;
    - "Record the decision on the integration branch" and "Ask the next question, or dispatch the run again", moved
      from `relay` unchanged, but for the record step's `BODY`, which takes the same expression as the find copy's.
  - Comment texts in this plan are shown as they read on the issue. In a double-quoted shell string their backticks are
    escaped, as at `ci/decision-relay.yml:184`.
  - Rewrite the file's opening comment to describe the two jobs and why `record` waits on `jig-graph-<plan>`.
  - `__tests__/overruleRelay.test.ts`:
    - Read the record and ask steps from `wf.jobs.record` (`:129`).
    - The `gh` fake (`:110-118`) answers no `gh api`. For the cases that run the find step, let it answer the
      collaborator permission and the comments list, as `ciRepo`'s fake in `report.test.ts` does. Pass `GITHUB_OUTPUT`
      to every case that runs the mark or the find step (`run()`, `:132-134`, sets none).
    - Add `describe("decision-relay — the overrule mark", …)`, running "Mark an overrule at once" from
      `wf.jobs.relay` on the existing fixture, with these cases, named exactly:
      - `labels an overrule at once and leaves the run branch as it was`: `/decide 2 A` against the agent-closed
        entry. gh is called exactly `label create jig-overruled …` and `issue edit 42 --add-label jig-overruled`, the
        origin's `anvil/fix` is the same commit as before, and the exit is 0.
      - `hands on the card an overrule leaves out`: the parsed `answer` of `/decide 2 A go left` with a second note line
        is `/decide 2 A card:<sel> go left` and that line, and a note starting `cards …` gains the card too. These are
        handed on unchanged: `/decide 2 A card:<sel> go`, `/decide 2 A card <sel> go`, and `/decide 2 A` with
        `card:<sel>` on the next line.
      - `adds no label for an ordinary answer or a refused one`: `/decide 2 A` against an open entry, and
        `/decide 2 Z`. No gh call, no `answer`, the branch unchanged, exit 0.
      - `warns and still hands over to the record job when the peek fails`: a `BRANCH` origin lacks, and a failed
        label write (`GH_LABEL_FAIL`), which still outputs `answer`. Exit 0 with a `::warning::` line each.
    - Add `describe("decision-relay — recording under the graph's lock", …)` with one case,
      `refuses a blocked report for another plan than the lock's`: "Check the plan matches the lock" with `FOUND`
      and `LOCKED` differing exits 1 after one "Not recorded" comment, and with them equal exits 0 with no gh call.
    - Add `describe("decision-relay — a newer question", …)`, running the `record` job's find, record and ask steps on
      an answer older than the newest marker, while a newer escalation is open on the same step. Three cases, named
      exactly:
      - `records an overrule that names its card`: `/decide 2 A card:<sel>` against the agent-closed entry. It is
        recorded and labelled, the newer escalation stays open, and nothing is dispatched.
      - `records an overrule that named no card, through the first job's answer`: run "Mark an overrule at once" on
        `/decide 2 A` before the newer escalation exists, add that escalation to the run branch, then run the three
        steps with `BODY` set to the mark's parsed `answer`. The same result.
      - `refuses an answer that names no card, as today`: `/decide 2 A` as `BODY`. One comment, which says how to repeat
        an overrule, exit 1, the branch unchanged.
  - `__tests__/report.test.ts`, the "decision-relay workflow" block (`:926`):
    - Read Find, Record and Ask from `wf.jobs.record`, and give the find step `BODY: said` (`relay()` passes it only to
      the record step today, `:953-957`).
    - Keep the trigger, `if:` and lock assertions on `wf.jobs.relay`. The relay's permissions become
      `{ contents: "read", issues: "write" }`.
    - Add the `record` job's lock, needs and permissions.
    - The refusal pinned at `:1012-1016` takes the new comment.
    - The last-step and add-label assertions move to `record`, and the no-`${{` check covers both jobs.
- **Depends on**: none
- **Acceptance criteria**: the step's DoD lines are green on the Actions runner. The record and ask steps' scripts
  are unchanged, which the hash line pins (it leaves out only the env value `BODY`).
- **Verification**: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/overruleRelay.test.ts __tests__/report.test.ts __tests__/ciWorkflows.test.ts` (the relay cases need bash 4 or later and GNU `realpath`, as on the runner; on macOS they fail before and after this step); `npm run typecheck` (clean today).
- **Attended follow-up**: A1, A2

### Step 2 — The factory records under the graph's lock ✅ DONE (2026-12-24)
- **Objective**: put factory-decide's `record` job on `jig-graph-<plan>`, refuse another plan than its lock's, and
  dispatch nothing once the issue carries `jig-overruled`.
- **Files**: `ci/factory-decide.yml` (🔴 — a write token, and the lock order), `__tests__/factoryDecideWorkflow.test.ts` (🟢)
- **Changes**:
  - The `answer` job's `outputs` gain `plan: ${{ steps.blocked.outputs.plan }}`.
  - The `record` job's group becomes `jig-graph-${{ needs.answer.outputs.plan }}`, `cancel-in-progress` and `queue`
    as they are, its timeout stays 15.
  - Right after the `record` job's find copy, add "Check the plan matches the lock", `if:
    ${{ steps.blocked.outputs.go == 'true' }}`, env `FOUND` (`steps.blocked.outputs.plan`) and `LOCKED`
    (`needs.answer.outputs.plan`). When they differ it prints
    `::error::the blocked report now names $FOUND, not $LOCKED, whose lock this job holds, so nothing is recorded` and
    exits 1. The two find copies stay identical.
  - "Post the answers, then ask the next question or dispatch the run again", case `dispatch)`: after the wave check
    and before `gh workflow run`, read the issue's labels as the find step does (add env `REPO: ${{ github.repository }}`). When `jig-overruled` is on, comment
    ``The factory's answers are recorded, but this issue now carries `jig-overruled`, so the run is not dispatched again. A person resumes it.`` (backticks escaped in the shell string)
    and exit 0. When the labels cannot be read, comment that the run is not dispatched because they could not be
    read, and exit 1.
  - The header comment (`:9`): "under the relay's lock" becomes "under the graph's lock (`jig-graph-<plan>`), after
    any wave in progress".
  - `__tests__/factoryDecideWorkflow.test.ts`:
    - `resolve()` (`:343`) throws on an expression it does not know, and every `runJob(o, "record")` now meets
      `needs.answer.outputs.plan`: resolve it to the fixture's plan path. Give the `tail()` helper (`:733`) `REPO`.
    - The file comment (`:16`) and the title at `:113` say "the graph's lock"; the record lock becomes
      `jig-graph-${{ needs.answer.outputs.plan }}`, and `answer.outputs` gains `plan`.
    - Add `describe("factory-decide — recording under the graph's lock", …)` with two cases, named exactly:
      - `refuses a blocked report for another plan than the lock's`: the guard with `FOUND` and `LOCKED` differing
        exits 1 with the `::error::` line, and with them equal exits 0.
      - `records the answers but dispatches nothing when the issue carries jig-overruled by then`: the post step with
        `NEXT=dispatch` and a gh fake whose label read lists `jig-overruled` posts the answer comments and the
        not-dispatched comment, runs no `workflow run`, and exits 0; with the label off it dispatches as before.
- **Depends on**: none
- **Acceptance criteria**: the step's DoD lines are green on the Actions runner. The two find copies stay equal
  (`factoryDecideWorkflow.test.ts:149`).
- **Verification**: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/factoryDecideWorkflow.test.ts __tests__/ciWorkflows.test.ts` (`factoryDecideWorkflow.test.ts` needs bash 4 or later, as on the runner); `npm run typecheck` (clean today).
- **Attended follow-up**: A1, A2

### Step 3 — The graph keeps every waiter, and the rule is pinned ✅ DONE (2026-12-24)
- **Objective**: give the graph's lock `queue: max`, let an empty wave defer to a waiting run, let publish cope with a
  moved branch, pin the one-writer rule with a test, and document all three steps.
- **Files**: `ci/anvil-graph.yml` (🔴 — the run-wide lock), `__tests__/oneWriter.test.ts` (🟢), `__tests__/graph.test.ts` (🟢), `README.md` (🟢), `CHANGELOG.md` (🟢)
- **Changes**:
  - `ci/anvil-graph.yml:78-80`: add `queue: max` after `cancel-in-progress: false`. Under `name:`, add
    `run-name: anvil-graph ${{ inputs.plan }} wave ${{ inputs.wave }}`.
  - "Push the integration branch" (`:637-642`): keep the push line, no `if:`, and no other push. Add env
    `START: ${{ needs.plan.outputs.start_ref }}`, `HEAD_SHA: ${{ needs.integrate.outputs.head }}` and
    `WAVE: ${{ inputs.wave }}`. When the push fails:
    - fetch `+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH` with `|| true`, and read the tip with
      `git rev-parse -q --verify "refs/remotes/origin/$BRANCH" || true`, so a first wave whose branch origin lacks reads
      an empty tip. Never read the tip from `refs/heads`, which is the commit being pushed;
    - read the commit it tried to push, `git rev-parse "refs/heads/$BRANCH"`, as `$local`;
    - when the tip differs from `$local`, contains it, and every commit in `$local..$tip` has a subject starting `decide(`, print
      `::notice::$BRANCH already carries this wave's work, followed only by recorded answers ($tip)` and exit 0;
    - otherwise, when `$HEAD_SHA` differs from `$START` and the tip differs from `$HEAD_SHA` but contains it, print
      `::error::$BRANCH already carries this wave's work and later commits ($tip), so this re-run pushes nothing; if a
      blocked report followed, answer it to go on`;
    - otherwise, when the tip is not empty and differs from `$START`, print
      `::error::$BRANCH moved during this wave ($START to $tip): something outside the graph's lock, or
      an earlier attempt of this run, pushed to it, so nothing is pushed now. The steps' work stays on their branches. If
      a blocked report followed, answer it; otherwise dispatch wave $WAVE again once the branch is settled`;
    - exit 1.
  - The stop comment (`:684`): "Re-running this run's publish job dispatches that wave too, as resuming by hand does."
    becomes "Re-running this run's publish job dispatches that wave too, once `jig-overruled` is off this issue:
    recording the overrule puts it back." The rest stays.
  - "Dispatch the next wave" (`:727`): keep its `if:` and its dispatch. Add env `COUNT:
    ${{ needs.plan.outputs.count }}` and `REPO: ${{ github.repository }}`. Before `gh workflow run`, when `COUNT` is `0`:
    - list `repos/$REPO/actions/workflows/anvil-graph.yml/runs?per_page=100` with `gh api`, and count the entries of
      `.workflow_runs` whose `status` is not `completed`, whose `.id | tostring` is not `$GITHUB_RUN_ID` and whose
      `display_title` equals `anvil-graph $PLAN wave $((WAVE + 1))`, compared as a plain string (`gh api --jq` takes no
      `--arg`, so read the values through `env.` in the filter);
    - when there is one, print `::notice::wave $WAVE ran no step and wave $((WAVE + 1)) of $PLAN is already waiting, so
      this run dispatches nothing; should that run be cancelled, dispatch wave $((WAVE + 1)) by hand` and exit 0;
    - when the list cannot be read, print a `::warning::` and dispatch.
  - `__tests__/graph.test.ts:589`: the pin gains `queue: "max"`.
  - New `__tests__/oneWriter.test.ts`. The scans read the raw `ci/*.yml` templates with `js-yaml` (the rendered
    test host has no factory section); the scripts run through bash against a bare origin and a work clone, as
    `overruleRelay.test.ts`'s fixture does. Cases:
    - `every job outside the graph that pushes the run branch waits on the graph's lock`: each job outside
      `anvil-graph.yml` and `anvil-step.yml` with a step whose `run` matches `\bgit\b[^\n]*\bpush\b` or
      `gh api[^\n]*git/refs` holds a group starting `jig-graph-${{ needs.`, with `cancel-in-progress: false` and
      `queue: "max"`. The set of such jobs is exactly `decision-relay.yml#record` and `factory-decide.yml#record`.
    - `every jig-graph group keeps its waiters, and the graph's own jobs name none`: every workflow-level and job-level
      group starting `jig-graph-`, in any `ci/*.yml`, has `queue: "max"` and `cancel-in-progress: false`; no job in `anvil-graph.yml` or
      `anvil-step.yml` has a group starting `jig-graph-`, and `anvil-graph.yml`'s own group is
      `jig-graph-${{ inputs.plan }}` with `queue: "max"`.
    - `publish treats recorded answers on top of its commits as pushed`: origin's `anvil/fix` is the local branch plus
      one `decide(fix): …` commit. Exit 0 with the notice, and origin unchanged. With a `report(fix): …` commit between
      the two, exit 1 with the "already carries" error, which says to answer the report.
    - `publish never takes an unpushed escalation as pushed`: the local branch is `HEAD_SHA` plus an escalation commit.
      With origin at another escalation commit on `HEAD_SHA`, exit 1 with the "already carries" error and no "moved"
      line; with origin at `HEAD_SHA` and a pre-receive hook that refuses, exit 1.
    - `publish names a branch that moved during the wave`: origin's `anvil/fix` moved past `START` by a commit, without
      `HEAD_SHA`. Exit 1, and one `::error::anvil/fix moved during this wave (` line names both commits. The same when
      `HEAD_SHA` equals `START`, although the tip then contains it. The work clone's `refs/remotes/origin/anvil/fix`
      starts out stale in these cases, so a step that forgets the fetch or reads the local branch fails them. A refusal
      while the tip still equals `START`, and a first wave whose branch origin lacks (both by a pre-receive hook), print
      no "moved" line and exit 1.
    - `an empty wave defers to a waiting run of the next wave`: "Dispatch the next wave" with `COUNT=0` and a queued run
      titled with the same plan and the next wave prints the notice and runs no `workflow run`. It dispatches as today
      when the only other runs are completed, are this run, or name another plan or another wave (`wave 20`
      does not match `wave 2`); when the list cannot be read; and with `COUNT=2`. The fake answers `{"workflow_runs": […]}`
      with numeric ids, and applies the step's own `--jq` filter to it with `jq`.
  - `README.md`:
    - The overrule paragraph ("A person overrules an agent answer …", around line 540): the relay runs as two jobs.
      The first labels the issue `jig-overruled` at once, before the recording; write that phrase exactly. It never
      writes the run branch. `record` waits on `jig-graph-<plan>`, which a graph run holds from its first job to its
      last, then records, comments and resumes as before; an answer posted while a wave runs is confirmed when that
      run ends. An overrule, and any answer that names its card, is recorded even when that run ended on a newer
      question; any other answer older than the open question is refused, and an overrule is then repeated with its card.
    - "`jig-overruled` is the stop" (around line 557): a re-run of publish after the recording landed treats the
      branch as pushed, and dispatches once `jig-overruled` is off the issue; the factory, which now may see the label appear while it records, dispatches nothing then;
      and "An overrule recorded after publish read the label" becomes "An overrule labelled after publish read the
      label".
    - The factory paragraph (around line 403): "It takes the relay's lock (`decision-relay-<issue>`)" becomes the
      graph's lock, `jig-graph-<plan>`.
    - Add a short "One writer at a time" paragraph near the graph's numbered list. A graph run holds
      `jig-graph-<plan>` from its first job to its last, with `queue: max`; the relay's and the factory's `record`
      jobs take the same lock, so the run branch has one writer at a time. A wave that ran no step dispatches none while a
      run of the next wave is already waiting.
      A push from anywhere else during a wave makes publish fail with "moved during this wave", and the wave's work
      stays on its step branches.
  - `CHANGELOG.md`, `## Unreleased`:
    - The factory-decide bullet (`:28`): "takes the relay's lock" becomes "waits on the graph's lock
      (`jig-graph-<plan>`)".
    - A bullet opening `**The relay labels an overrule at once and records it after the wave in progress.**`, saying
      what happened before (a refused publish push, no stop), the factory's move to the same lock, and ending
      `**Migration:** none; it takes effect once the next jig:update's workflows are on the default branch.`
    - A bullet opening `**One writer at a time on the run branch.**`, covering the graph's `queue: max` and
      `run-name`, the empty wave's stop, publish's handling of a moved branch and the new test, and ending
      `**Migration:** none; it takes effect once the next jig:update's workflows are on the default branch.`
- **Depends on**: Step 1, Step 2
- **Acceptance criteria**: the step's DoD lines are green on the Actions runner; `overruleGraph.test.ts` and
  `waveRetry.test.ts` pass unchanged.
- **Verification**: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/oneWriter.test.ts __tests__/graph.test.ts __tests__/overruleGraph.test.ts __tests__/waveRetry.test.ts __tests__/ciWorkflows.test.ts`; `npm run typecheck` (clean today).
- **Attended follow-up**: A1, A2

## Attended follow-up (human)

### A1 — Merge the run's pull request ✅ DONE (2026-12-24)
- **What**: read the run's pull request (the `ci/` diff above all) and merge it into `main`. Then close this plan's
  issue: the graph's PR body says only `Refs #<issue>`.
- **Why a human**: a merge into jig's `main` is the owner's call.
- **Verifies**: Step 1, Step 2, Step 3
- **When**: pre-merge
- **Done when**: the pull request is merged and the issue is closed.

### A2 — Re-pin jig and repeat the overrule live ✅ DONE (2026-12-24)
- **What**:
  1. With no graph run active, run `npm run jig:update -- main` at the merge commit. Commit the copy, the lock and
     the re-rendered workflows in one pull request, and merge it.
  2. Add a fresh throwaway plan with at least two waves (publish checks the label only while a wave remains), whose
     Step 1 escalates a question the factory may answer, then dispatch it.
  3. Once the factory has answered, let the run resume, and post the overrule
     (`/decide <step> <other letter> card:<sel>`) while the resumed wave's worker runs, before the last
     wave. Post it early, so the recording waits several minutes.
  4. Remove the throwaway plan afterwards.
- **Why a human**: every `/decide` posts under the owner's account and needs his go-ahead, and the run is billed.
  `jig:update` is attended by rule, and its merge into `main` is the owner's. Only a live run shows GitHub's lock on
  a real wave's length.
- **Verifies**: Step 1, Step 2, Step 3
- **When**: post-merge, before sprint-decide A3 tags 0.4.0
- **Done when**:
  - the label appears within a minute of the overrule;
  - the graph runs' titles name their plan and wave;
  - the relay's `record` job starts after the wave's run has completed, and no job or run is cancelled;
  - that wave's publish pushed and posted its stop comment;
  - the overrule's comment and its `overruled` record follow;
  - the run ids and times are in sprint-decide's A2 notes.
- **Result**: every line above holds. The run ids and times are in `docs/plans/sprint-decide.md`, A2.

## Open risks / assumptions
- GitHub documents FIFO by the time each waiter began waiting, but "ordering is not guaranteed". The plan does not
  rely on the order for correctness: whichever of a waiting record job and a dispatched wave runs first, the other
  starts from the branch it left (Risks names what each order costs).
- The probes measured GitHub-hosted runners on a public repository, as jig runs, and waits of up to 212 s. A project
  on self-hosted runners is not measured, nor is a wait longer than the job's timeout of ten minutes. The one-minute
  timeout was outlasted, and A2 adds a real wave's wait, however long that is.

## Residuals
- None yet. The headless loop appends `- **(→ Step N)** …` entries here.

- **(→ Step 3)** The relay's new `record` job (`ci/decision-relay.yml`) waits on `jig-graph-${{ needs.relay.outputs.plan }}` with `queue: max`, and relies on Step 3 giving the graph's own group `queue: max` too. While `ci/anvil-graph.yml:78-80` stays at the default `single`, the next wave publish dispatches cancels a waiting record job (the plan's second probe), which then records and comments nothing. Step 3's `oneWriter.test.ts` scan should find `decision-relay.yml#record`'s group as Step 1 wrote it. Only the relay job's lock is `decision-relay-<issue>` now, and it holds no `jig-graph-` group, so the "every jig-graph group keeps its waiters" case sees exactly one job-level `jig-graph-` group in `decision-relay.yml`.

- **(→ Step 3)** The factory's `record` job now waits on `jig-graph-<plan>`, so it can wait a whole wave, and `JIG_PAUSE` is read only in its `if:`, before the wait. When the README's factory or "One writer at a time" paragraph describes the wait, say that a recording already waiting on the lock is not stopped by setting `JIG_PAUSE`. Also, when the factory's guard ("Check the plan matches the lock") refuses, it writes nothing on the issue, only an `::error::` in the run's log, as Step 2 specified.
- **(→ follow-up, no step)** Every `jig-overruled` read in `ci/factory-decide.yml` (both find copies and the new re-read before the dispatch) and in `ci/anvil-graph.yml`'s stop reads `issues/<n>/labels?per_page=100` without `--paginate`, so an issue with more than 100 labels could hide the label. Change them together (the two find copies must stay identical) if that ever matters.

- **(→ follow-up, no step)** publish's "Push the integration branch" (`ci/anvil-graph.yml`) treats a refused push as done when every commit after its own has a subject starting `decide(`, as the plan specifies, without checking which files those commits change. If a hand-pushed `decide(` commit carrying code ever matters, also require `git diff --name-only "$ours" "$tip"` to list only the plan and files under the default branch's `factory.log`, read as the relay's "Pin jig/bin" step reads it.
- **(→ follow-up, no step)** With `queue: max` on `jig-graph-<plan>`, a hand dispatch of an earlier, finished wave made while a later wave runs is now kept rather than dropped. It runs empty, finds no waiting run of the wave after it (that one already ran), and dispatches it again, so a shadow chain of empty waves and a second report follow. It belongs with the plan's accepted "A duplicate that runs last" risk. If it is seen in practice, have an empty wave also defer when a run of a later wave of the same plan completed after this run was created.

## Autonomous Decisions (taken during unattended implementation)
- None yet. Each headless session appends its decisions here.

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

### Decision (Step 2) — The wording of the factory's "labels could not be read" comment
- **Encountered**: the plan fixes the text of the not-dispatched comment for `jig-overruled`, but says only that the factory comments "that the run is not dispatched because they could not be read" when the label read fails just before the dispatch.
- **Options**: A — say the answers are recorded, the labels could not be read so the run is not dispatched, link the factory run, and name the by-hand dispatch (plan and wave) to do unless the issue carries `jig-overruled`; B — a bare "not dispatched" sentence with no next action.
- **Chosen**: A — it follows the step's neighbouring failure comments ("dispatching wave N failed … Dispatch anvil-graph.yml by hand with plan `…` and wave N"), so a person reading the issue knows what to do and when not to.
- **Effect on plan**: none — contained within Step 2.
- **Plan impact**: none
- **Revisit if**: Step 3's README text quotes this comment and wants it shorter.

### Decision (Step 2) — Adversarial review: one clean round, nits logged
- **Encountered**: `ci/factory-decide.yml` is a 🔴 file, so three `code-review` reviewers ran in parallel on the whole staged diff (tree T1 `787752c8`).
- **Options**: A — fix the reviewers' nits and run another round; B — log them and end review on the clean round.
- **Chosen**: B — the only items raised were nits, and a nit never starts a round. Per-round counts: round 1, T1, code-review sonnet PASS (0 blockers, 0 should-fix), code-review haiku PASS (0, 0), code-review opus first attempt ended on an API error with no verdict, then a rerun on the same tree PASS (0, 0). The logged nits: (sonnet, haiku, opus) "`resolve()` maps `needs.answer.outputs.plan` to the fixed `PLAN`", so the job runs pin the wiring only structurally, which the plan prescribes; (opus) "the unread case matches only the comment prefix … nothing tests a read that succeeds but returns neither `true` nor `false`", and "nothing checks that the label read comes after the comments are posted"; (haiku) "`gh api …/labels?per_page=100` has no `--paginate`", which the find step's copies share; (haiku, opus) the guard posts nothing on the issue, as the plan specifies; (sonnet) "a pause set during that wait is not re-checked".
- **Effect on plan**: none — contained within Step 2. The label pagination and the pause both apply beyond this step and are carried as residuals.
- **Plan impact**: minor
- **Revisit if**: a project's issues carry more than 100 labels, or a refused factory recording goes unnoticed because it leaves no comment.

### Decision (Step 3) — A failed fetch in publish's push step clears the stale tip
- **Encountered**: the plan has the push step fetch the branch with `|| true` and read the tip from `refs/remotes/origin/$BRANCH`. When the fetch fails (origin lacks the branch, or the network fails), that ref keeps whatever the job's checkout fetched, so the step would read an old tip as origin's.
- **Options**: A — on a failed fetch, delete `refs/remotes/origin/$BRANCH` (`|| git update-ref -d … || true`), so the tip reads empty; B — `|| true` as written, keeping a possibly stale tip.
- **Chosen**: A — the plan's stated intent is that a first wave whose branch origin lacks "reads an empty tip", and that the tip comes from origin only. An empty tip goes straight to `exit 1` with no "moved" line, so a failed fetch can never pass as "already pushed". The "a refusal … on a first wave" test plants a stale tracking ref to pin it. The step also captures `git log --format=%s` into a variable before `grep -qv '^decide('`, instead of piping it, so a `grep -q` that closes the pipe early cannot turn git's SIGPIPE, under `pipefail`, into a false "only recorded answers".
- **Effect on plan**: none — contained within Step 3.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 3) — Cases in `oneWriter.test.ts` beyond the plan's list
- **Encountered**: the plan lists the test's cases; a few more pin parts of the same behaviour it does not name.
- **Options**: A — add them in the same file; B — keep to the listed cases.
- **Chosen**: A — they cost nothing and close gaps the listed cases leave: the push step's env and its single push line; an unmoved branch pushes as before with no annotation; the "recorded answers" case also runs with an escalation commit under the `decide(` commits (the local branch, not integrate's head, is what must be contained); "never takes an unpushed escalation as pushed" also runs with a `decide(` commit on integrate's head that lacks the local escalation; the empty-wave notice is checked for the `queued`, `pending`, `waiting` and `in_progress` statuses, and the plain-string title match against `docs/plans/fix.md.bak` and an untitled `anvil-graph` run; an unreadable list is checked both as a failing `gh` and as an answer with no `workflow_runs`; with `COUNT=2` no run list is read at all. After review round 1 the file also pins the stop comment's new clause, a `report(fix): re-decide(fix) …` subject (so the `^decide(` anchor matters), no "already carries" line when origin sits at integrate's head, and the warning on a failed fetch, and it scans `ci/*.yaml` too. Each branch of both scripts was mutated once (no fetch, the tip read from `refs/heads`, no ref deletion, every subject accepted, an unanchored `decide(`, no `HEAD_SHA != START` check, no `tip != HEAD_SHA` check, no run-id filter, a prefix title match, every count treated as empty, the old stop-comment clause) and each mutation fails the file. Only `rc == 1` → `rc != 0` survives: it differs only on a grep error (exit 2), which a here-string never produces.
- **Effect on plan**: none — contained within Step 3.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 3) — Where the README's new text sits, and the residuals it folds
- **Encountered**: the plan asks for a short "One writer at a time" paragraph "near the graph's numbered list", and two residuals directed at Step 3 ask the README to say that `JIG_PAUSE` does not stop a recording already waiting on the lock, and that the factory's plan guard writes nothing on the issue.
- **Options**: A — a bold-led paragraph (`**One writer at a time.**`) right after the numbered list, as the section's other paragraphs are (`**An escalation line.**`), and both residual points in the factory paragraph that now describes its wait; B — a new `###` subsection.
- **Chosen**: A — it matches the section's style and the plan's "paragraph". The factory paragraph links to `#the-graph` for the rule. The first residual (the relay record job's group as Step 1 wrote it) is pinned by `oneWriter.test.ts`, which finds exactly `decision-relay.yml#record` and `factory-decide.yml#record` as the job-level `jig-graph-` groups.
- **Effect on plan**: none — contained within Step 3.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 3) — Adversarial review: three rounds, should-fix items logged
- **Encountered**: `ci/anvil-graph.yml` is a 🔴 file, so round 1 ran three `code-review` tiers in parallel on the whole staged diff; later rounds ran one `code-review` at its default model on each fix.
- **Options**: A — fix the doc and test items, log the rest, and end on the first clean round; B — also change publish's `decide(` test to check the paths the commits change.
- **Chosen**: A. Per round:
  - Round 1, tree f4521d400e4e2495155e61e2437a282da3fee28c: code-review opus PASS (0 blockers, 0 should-fix, 5 nits); sonnet PASS (0, 0, 7 nits); haiku CHANGES_REQUESTED (0 blockers, 2 should-fix). Fixed: haiku's "'one writer at a time and a wave never sees it move' and 'so later waves do not run twice' are stated unconditionally", and these nits: the stop comment's new clause was unpinned; the unanchored `decide(` and a dropped `"$tip" != "$HEAD_SHA"` survived mutation; a grep error read as "all decide("; a failed fetch printed no annotation; the scan read only `.yml`; the README's "(a hand dispatch or a re-run queued behind it)" was ambiguous.
  - Round 2, tree 7abe73c757ee2782bcad82e415cd0bbf14fbf737, code-review (default model): CHANGES_REQUESTED, 0 blockers. It answered "resolved" to every fixed nit and the README half of the haiku item, and "not resolved" to the CHANGELOG half ("does not run every later wave twice" was still unconditional). New nit: the README tied the "treated as pushed" outcome to a foreign push rather than to a re-run of publish. Both fixed.
  - Round 3, tree e3d9534184954e214d3345f2e551cdfbcfc1bce6, code-review (default model): CHANGES_REQUESTED, 0 blockers, both round-2 items "resolved". It repeated the logged items below and one new optional nit. No item is a correctness or shipped-experience risk, so review ends here.
- **Logged, not fixed**:
  - code-review (haiku), should-fix: "The decide-only notice accepts any tip whose commits after the local branch all have subjects starting decide(, without checking what they change or who made them … Require the changed paths to be the plan and the factory.log records only, or get the plan owner to accept subject-only." The plan prescribes the subject-only test, and it opens nothing new: a person with push access can already push anything between waves, and the next wave, the grade and the pull request's review see it. Carried as a follow-up residual.
  - code-review (opus), nit: "If the push fails transiently after the server accepted it, the tip equals `ours`, and the step prints that the branch 'moved during this wave' when it is our own commit." This follows the plan's order and fails safe.
  - code-review (opus), nit: "If a person re-dispatches wave N−1 by hand while wave N runs, `queue: max` now keeps it … It finds no waiting 'wave N' run and dispatches wave N, which starts an empty shadow chain one wave behind, ending in a second report." Same class as the plan's accepted "A duplicate that runs last" risk. Carried as a follow-up residual.
  - code-review (sonnet), nit: "When the tip equals `HEAD_SHA` but differs from START, the 'moved … something outside the graph's lock, or an earlier attempt of this run' error fires on any refusal." This follows the plan, and the wording covers it.
  - code-review (round 3), nit: "On a first attempt of a wave that ran no step (HEAD_SHA == START == ours), a hand-pushed decide(-only tip gets the 'followed only by recorded answers' notice and exit 0, not 'moved'. On a re-run of an escalated wave the new escalation commit … makes a branch holding the first attempt's escalation plus decide( commits fail with 'already carries … and later commits'". The behaviour is right in both cases (an escalated wave stops at "Stop on an escalation" either way); only the README's split by first attempt and re-run is approximate there.
  - design-review was not run: the diff touches no UI surface, only a workflow, a test and the docs.
- **Effect on plan**: none — contained within Step 3.
- **Plan impact**: minor
- **Revisit if**: A2's live repeat shows a publish that stopped on "moved during this wave" or "already carries" when only jig's own recordings followed, or a project needs publish to refuse a hand-pushed `decide(` commit.
