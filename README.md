# jig

A Claude Code plugin that turns a written Definition of Done into a pull request, without a human in the loop
between dispatch and report. A plan names its contract once; one dispatch runs the plan as a graph of headless
workers and verifier nodes on GitHub Actions (or Claude Code cloud sessions); the run ends in exactly one of two
reports: a pull request whose first screen is the graded DoD table, or one closed question for a human.

jig is the core. Everything a project would set differently lives in that project's overlay: `jig.config.json`,
its `CLAUDE.md`, rules, memory, skills and verify scripts.

jig is developed in [`marijn111/jig`](https://github.com/marijn111/jig), under the MIT license (`LICENSE`). A
project that runs it keeps a pinned copy at `jig/` and changes jig there, never in the copy.

## What is in the box

| Path | What |
| --- | --- |
| `.claude-plugin/plugin.json` | the plugin manifest |
| `.claude-plugin/marketplace.json` | the marketplace manifest: one plugin, `jig`, at the repository root |
| `commands/` | `/forge` (plan), `/anvil` (implement, attended), `/anvil-headless` (implement, unattended), `/gauge` (measure), `/survey` (design-system survey) |
| `agents/` | `code-review`, `design-review`, `forge-review` and `verifier`; each ends on a fenced `json` verdict |
| `skills/` | generic engineering skills the commands load |
| `hooks/hooks.json` | the headless gates (below); they act only under `JIG_HEADLESS=1` |
| `bin/` | the tooling, Node built-ins only: `plan-lint`, `dod-run`, `graph`, `integrate`, `fragments`, `report`, `decide`, `metrics`, `step-gate`, `cross-review`, `dispatch-cloud`, `session-digest`, `memory-union`, `tsc-diff`, `plan-from-pr`, `usage-limit`, `failure-class`, `conflict-class`, `config-check`, `sync-jig`, `validate-shim`, `preflight`, `live-contract`, `design-round`, `survey-check`, `vendor` and the hook scripts |
| `live/kit.sh` | the live contract's helpers for a project's `verify.live` script (below) |
| `driver/` | `anvil-orchestrate-ci.sh`, the bash driver a graph worker runs for one step (`ci.driver`), and `lib/anvilPrompts.sh`, the prompts it gives each session (`ci.driverLib`) |
| `ci/` | GitHub Actions templates, rendered into the project by `sync-jig` |
| `cloud/setup.sh`, `routines/anvil-worker.md` | the cloud worker's environment setup script and routine prompt |
| `evals/` | `claude plugin eval` cases for the harness itself |
| `config.schema.json` | the shape of `jig.config.json` |
| `versions.json` | the Claude Code CLI floor and the model and effort tiers the commands and agents pin |

`bin/`, `hooks/`, `cloud/`, `driver/` and `live/` reach a project path only through `jig.config.json`
(`__tests__/selfContained.test.ts` holds them to it), so the directory lifts into its own repository unedited.
The commands still carry some prose written for the first project that used them; making them generic is
follow-up work.

## Install

The repository's root is the plugin, and the repository is its own marketplace, `jig`. To try jig in a repository
that does not run `sync-jig`, add the marketplace at a release and install the plugin there:

```bash
claude plugin marketplace add marijn111/jig#v0.2.0
claude plugin install jig@jig --scope project
```

Its commands and agents are then namespaced: `/jig:anvil`, `jig:code-review`. They are jig's templates as they
are: their `{{models.*}}` and `{{config.*}}` tokens stay unrendered, and they run `node jig/bin/...` from the
project, which needs the copy below. To give everyone who opens such a repository the same version, commit the
marketplace pinned to a release's commit in `.claude/settings.json`:

```json
{
  "extraKnownMarketplaces": {
    "jig": { "source": { "source": "github", "repo": "marijn111/jig", "ref": "<the release's full commit SHA>" } }
  },
  "enabledPlugins": { "jig@jig": true }
}
```

A `ref` that is a commit SHA needs Claude Code 2.1.324 or later on every machine; a tag works on older versions but
can be moved. Each person still runs the install once per clone, after trusting the folder.

An installed plugin cannot run the graph. Cloud sessions and `claude -p` runs never install a plugin a repository
declares: they load only what the clone carries under `.claude/`. And the CI templates, the package scripts, the
cloud routine and the graph's own checks run `jig/bin` from the checkout. A project that runs the graph therefore
keeps a pinned copy of jig at `jig/` ([Adopting jig](#adopting-jig), [Pinned copy](#pinned-copy)), and `sync-jig`
renders its commands, agents, skills and hooks into `.claude/`. Do not also enable the plugin there: its hooks would
fire twice, and `npm run jig:validate` (and `dod-checks`) fails on the pair.

## The contract

A plan is a markdown file under `plan.dir` with these chapters, in this order at the end:
`## Definition of Done`, `## Phased steps`, optionally `## Attended follow-up (human)`, `## Open risks /
assumptions`, `## Escalations`, `## Residuals`, `## Autonomous Decisions (taken during unattended
implementation)`. A plan that a cloud worker or the escalation edge reports on also carries an
`**Issue**: #<n>` header.

Each Definition of Done line is one checkbox:

```markdown
- [ ] value: `<command>` ⇒ `<literal>` — <what it proves> · step <N>
- [ ] spec: `<command>` @ `<test file>` — <what it proves> · step <N>
- [ ] regression: `<command>` — <what must stay green> · step <N>
- [ ] presence: `<command>` — <what exists> · step <N>
- [ ] live: @ `<e2e spec path>` — <what the deployed app does> · step <N>
- [ ] human: A<n> — <what a person confirms>
```

`value:` and `spec:` lines witness a claim, `regression:` lines must stay green, `presence:` lines do not count
toward done, `live:` lines are proven only by live-gate evidence, and `human:` lines name an attended task.
Every step is `### Step <N> — <Title>` with `- **Files**:` (backticked paths) and `- **Depends on**: none |
Step a, Step b`; every step owns at least one DoD line. `node jig/bin/plan-lint.mjs <plan> --format=verdict`
prints `PLAN_OK` or names what it refuses, and `node jig/bin/dod-run.mjs <plan> [--step N]
--format=verdict` grades it (`DOD_GREEN`, `DOD_RED`, `DOD_UNPROVEN`, `DOD_ERROR`).

## The live contract

`verify.live` deploys or starts the change, runs the project's end-to-end tests against it and tears it down. The
live-gate calls it as `<verify.live> --identifier ci<run><attempt> --serve build --profile <verify.liveProfile>
--evidence-dir <dir>`, and `--teardown --identifier <id>` as a backstop. A person (or an attended session) can run it
the same way with an `anvil…` identifier; `/anvil`'s own live tier is the project's to describe. It must:

- print, as its last line starting `LIVE_VERIFY: `, `LIVE_VERIFY: <verdict> — <reason>`, and exit with the verdict's
  code. The verdicts are `PASS` (0), `PASS(hotswap)` (0; a redeploy confirmed on weaker evidence), `FAIL` (1, the
  diff may be at fault), `BLOCKED` (2, infrastructure stopped the run and the diff was not verified) and
  `UNVERIFIED` (3, the truth could not be established). No line reads as `UNVERIFIED`, never as a pass.
- write its evidence to one `<verify.liveEvidence>/<YYYYMMDDTHHMMSSZ>/` directory holding the Playwright JSON
  reports (`results-*.json`) and a `head` file naming the commit it served (`<sha>`, or `<sha>+dirty-<12 hex>` of
  `git diff HEAD` when tracked files differed), and copy that directory to `--evidence-dir`. `dod-run` grades
  `live:` lines from it, only when `head` names the tree being graded.
- exit 0 from `--teardown`, also when there is nothing to tear down, and touch only identifiers that start with
  `anvil` or `ci<digit>`.

`live/kit.sh` does the plumbing in bash 3.2: `jig_live_parse_args`, `jig_live_identifier` (lowercased to `[a-z0-9]`,
throwaway prefixes only, an optional length cap of at least 10 with a checksum), `jig_live_served_head`,
`jig_live_new_evidence` (the stamp directory and its `head`), `jig_live_publish_evidence`, `jig_live_finish <verdict>
<reason>` (a failing `EXIT` trap cannot change its exit code), and `jig_live_verdict_code` and
`jig_live_parse_verdict` for a wrapper that reads another script's verdict. `node jig/bin/live-contract.mjs` runs the
command the way the live-gate does, with an identifier of its own, kills the run's whole process group at its
`--timeout`, always runs the teardown after, checks that a pass leaves evidence `dod-run` can grade (Playwright JSON
reports and a `head` naming the commit served after the run), and prints `CONTRACT_OK` or what it broke. It runs for
real, so point `--command` at a stub to check the plumbing without deploying; a run still leaves its stamp in
`verify.liveEvidence`, where `dod-run` reads the newest.

### Recipe: Supabase run locally, an app built for Vercel

A project on Supabase and Vercel can run its whole live tier on the runner, with no cloud environment to create or
leak: the Supabase CLI starts the stack in Docker (GitHub's Ubuntu runners have it), the migrations apply to a fresh
database, the app builds and serves against it, and Playwright runs. `scripts/live.sh`, with
`"live": "bash scripts/live.sh"`:

```bash
#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/../jig/live/kit.sh"
jig_live_parse_args "$@"
ID="$(jig_live_identifier "$JIG_LIVE_RAW_ID")" || exit 64
allowed=""
if [[ "${CI:-}" == true || "${LIVE_LOCAL_OK:-}" == 1 ]]; then allowed=1; fi
if [[ "$JIG_LIVE_TEARDOWN" == 1 ]]; then
  if [[ -n "$allowed" ]] && command -v supabase >/dev/null; then supabase stop --no-backup >&2 || true; fi
  exit 0
fi
[[ -n "$allowed" ]] || jig_live_finish BLOCKED "this resets and deletes the local Supabase stack: it runs in CI, or locally with LIVE_LOCAL_OK=1"
command -v supabase >/dev/null || jig_live_finish BLOCKED "the Supabase CLI is not on PATH: add supabase/setup-cli to the job, or the supabase dev dependency"
trap 'kill "${server:-}" 2>/dev/null || true; supabase stop --no-backup >&2 || true' EXIT
supabase start >&2 || jig_live_finish BLOCKED "supabase start failed: is Docker running?"
supabase db reset >&2 || jig_live_finish FAIL "the migrations do not apply to a fresh database"
status_env="$(supabase status -o env)" || jig_live_finish BLOCKED "supabase status failed"
eval "$(printf '%s\n' "$status_env" | sed 's/^/export /')"
export NEXT_PUBLIC_SUPABASE_URL="${API_URL:-}" NEXT_PUBLIC_SUPABASE_ANON_KEY="${ANON_KEY:-${PUBLISHABLE_KEY:-}}"
[[ -n "$NEXT_PUBLIC_SUPABASE_URL" && -n "$NEXT_PUBLIC_SUPABASE_ANON_KEY" ]] || jig_live_finish BLOCKED "supabase status named no API URL or anon key: check the names your CLI version prints"
npm run build >&2 || jig_live_finish FAIL "the build failed"
export PORT="${LIVE_PORT:-3417}"
npm run start >&2 & server=$!
npx --yes wait-on -t 60000 "http://127.0.0.1:$PORT" >&2 || jig_live_finish FAIL "the app did not answer on :$PORT"
kill -0 "$server" 2>/dev/null || jig_live_finish FAIL "the app exited before the tests (is :$PORT taken?)"
dir="$(jig_live_new_evidence "$PWD/.verify/live/evidence" "$PWD")" || jig_live_finish BLOCKED "no evidence directory could be created"
code=0
PLAYWRIGHT_BASE_URL="http://127.0.0.1:$PORT" PLAYWRIGHT_JSON_OUTPUT_NAME="$dir/results-e2e.json" npx playwright test --reporter=json >&2 || code=$?
jig_live_publish_evidence "$dir" "$JIG_LIVE_EVIDENCE_OUT"
[[ "$code" == 0 ]] || jig_live_finish FAIL "the end-to-end tests failed on $ID"
jig_live_finish PASS "the end-to-end tests passed on $ID ($JIG_LIVE_PROFILE)"
```

Set `verify.liveTrigger` to the paths that need it (`^(supabase|app)/`), `ci.awsRegion` to `null`, and
`guard.sandbox` to `null`: nothing shared is deployed. This recipe is a starting point, not an adapter; a project
that deploys Vercel previews against a Supabase branch instead writes that against its own accounts, with the
tokens it needs in repository secrets. `supabase db reset` and `supabase stop --no-backup` reset and delete the local
stack whatever the identifier, so the recipe refuses to run outside CI unless `LIVE_LOCAL_OK=1` says the local
Supabase holds nothing you need (any other value, `CI=false` included, counts as no). It serves the app on its own
port (`LIVE_PORT`, default 3417) and hands Playwright that address as `PLAYWRIGHT_BASE_URL`: the project's
`playwright.config` takes `use.baseURL` from it and leaves out `webServer` when it is set, so neither a `next dev`
already on 3000 nor a second server Playwright would start can answer for the build.
`__tests__/adoption.test.ts` sets up such a project from scratch, runs this block as its `verify.live` with the
`supabase`, `npm` and `npx` commands stubbed, and holds it to config-check, clean renders and the contract.

## The graph

1. **Plan.** `/forge` writes the plan and `plan-lint` refuses one that cannot be graded.
2. **Dispatch.** `anvil-graph.yml` computes waves from `Depends on` (`bin/graph.mjs`) and runs one wave per
   Actions run: `plan`, `prepare`, one `anvil-step.yml` worker per step (or a `cloud` job that fires the
   routine), `integrate`, `grade`, `publish`, `report`. `publish` dispatches the next wave. A project that sets
   `ci.autoDispatch: true` can have a merged plan start this step itself ([Dispatch on merge](#dispatch-on-merge)).
3. **Workers.** Each step runs `ci.driver` in single-step mode on `anvil/<slug>-s<N>` with `JIG_HEADLESS=1`.
   The driver exports `NODE_OPTIONS=--max-old-space-size=4096` unless `NODE_OPTIONS` already sets a heap size, so
   the session and the step-gate run a type check that outgrew Node's default heap. The Stop hook (`dod-stop-gate`) keeps the session from ending while the step's static DoD lines are red; the
   PreToolUse hook (`guardrail`) denies force-pushes, deleting a sandbox `guard.sandbox` does not mark ephemeral,
   deleting or deploying over one of its pool members, writes to `jig.config.json`, under `.github/workflows/`,
   to `.claude/settings*.json` and to a `.gitattributes` it can see in the command, and edits to the plan's contract and shared chapters; the
   SubagentStop hook (`review-artifact`) writes each reviewer's verdict, and the model that gave it, under
   `.anvil-runs/`. A worker writes
   residuals, decisions and escalations to `.jig/fragments/<slug>/s<N>/`. After the session `step-gate`, pinned
   from the run's base commit, grades the step again and requires a reviewer verdict that traces to a subagent
   transcript. A session that stops at a usage limit is waited out or stops the step `limited` ([Usage
   limits](#usage-limits)). When `review.cross` is set, a step whose worker passed also gets an advisory second opinion
   (`bin/cross-review.mjs`) from models outside the family that built and reviewed it: they read the step's
   diff and the reviewers' findings and list only what those missed. It runs in `anvil-step.yml`'s
   `cross-review` job, the only job that holds its key, with `jig/bin` and `review.cross` from the run's pinned
   commit and no code from the worker's branch. It never changes a step's outcome; its artifact
   (`anvil-step-<N>-cross`), the PR report and the metrics count what it added. Cloud workers do not get it.
4. **Integrate.** `bin/integrate.mjs` merges each succeeded worker into `anvil/<slug>` with merge drivers from the
   merge base (`git --attr-source`, so git 2.43 or later), refuses a merge that changed a shared plan chapter or a
   `.gitattributes`, folds the fragments, stamps the step `✅ DONE`, and turns a conflict into an
   escalation, except in reviewer memory and the memory directory, which it unions (below), and a worker merge
   whose conflicts only add lines on both sides ([The additions union](#the-additions-union)). It classes each step
   that did not finish with `bin/failure-class.mjs` and, when only a runner died, answers `RETRY`
   ([A retried wave](#a-retried-wave)). `grade` re-runs the merged tree's DoD lines.
5. **Verifier nodes.** `dod-checks.yml` grades a pull request's static DoD with `tsc-diff`, `verify.static` (in
   parallel shards, `verify.unitShards`), `verify.build`, `sync-jig --check` and the plugin validation, and skips
   the type check, the tests and the build when every changed path matches `ci.docsOnly`; `live-gate.yml` deploys through `verify.live`
   when the pull request changes a path matching `verify.liveTrigger` or carries the `live-gate` label.
6. **Report.** `bin/report.mjs` writes the PR body (DoD table, verdicts, decisions, attended checklist, the
   metrics row) or a blocked report with one closed question on the plan's tracking issue. A reply of
   `/decide <step> <option> [note]` records the answer (`decision-relay.yml`) and dispatches the wave again.

**An escalation line.** Each open question in a plan's `## Escalations` chapter, whether a worker wrote it or
integrate did, is one line:

```markdown
- **(Step <N>)** <question> · options: A — <recommended>; B — <alternative> · default: A · consequence: <what stays stopped> · kind: infra · see: <repo-relative file> · status: open
```

`kind:` and `see:` are optional, in that order, between `consequence:` and `status:`. `kind:` is one of four:
- `infra`: a step that stopped at a usage limit, or did not finish with no record or fragment to say why (its
  runner died, it timed out, it was cancelled); a worker branch that cannot be read; a cloud worker whose head
  does not match; fragments that cannot be folded; a wave left ungraded; and the report's "the graph stopped"
  question;
- `conflict`: a conflict merging the base branch or a worker, and a worker merge refused or undone for its
  `.gitattributes` or plan-chapter edits;
- `dod-red`: a red or invalid DoD line on the merged tree;
- `question`: a worker's own question, which integrate always writes as `question` whatever kind the worker gave
  it, and a step whose worker blocked.

Any other value is not a kind: the parser (`bin/decide.mjs`) leaves it, as text, in `consequence`. integrate sets
a kind on every escalation it writes, the report's JSON `question` carries it, and `/decide` keeps it when it
closes the entry.

**The memory union.** Every step appends to `memory.dir`, so the driver's pre-step merge of the base, the worker
job's earlier-attempt merge, the cloud worker's merges and integrate's merges resolve a conflict there as the union of both sides, as they do for
`.claude/agent-memory/`. `bin/memory-union.mjs --ref <ref> [--root <dir>]` prints the `<dir>/** merge=union` line,
or nothing, from `memory.dir` as committed at `<ref>`, never from the working tree a worker can change. The refs are
trusted ones (the driver and the earlier-attempt step run the pinned CLI; the cloud worker and integrate import it): the driver's pinned commit, only when jig/bin was pinned from `origin/<ci.baseBranch>` or
`ANVIL_JIG_PIN_SHA` (its log shows the line it added); the earlier-attempt merge's and the cloud worker's `jig_sha`; integrate's
`<remote>/<merge-base>`, whose report gains `memory` and `notes` fields. The bin reads a missing key as the default
`.claude/memory` and `null` as off, but config-check refuses both, because the commands render `memory.dir`, so a
project that passes config-check has the union on. A value that is not a normalized relative path, or that covers `.git`, `.github`, `.jig`,
`jig`, `.claude` itself or `.claude/{agents,commands,rules,skills}` (config-check's `MEMORY_DIR_REFUSED`,
case-insensitive), is refused with a warning, and config-check reports it too. The bin exits 0 when it printed or
had nothing to print, 2 when the ref cannot be read and 1 on a usage error. Any other conflict escalates, unless it
is a worker merge's conflict that only adds lines ([The additions union](#the-additions-union)).

**What a run records for tuning.** Each verdict file carries `model`: the newest `message.model` in the
reviewer's transcript other than `<synthetic>`, or `null`. After every session the driver writes
`.anvil-runs/<slug>/<log base>.digest.json` with `bin/session-digest.mjs <transcript.jsonl> [--sidechain] [--out <file>]`, from
`${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/*/<session_id>.jsonl`; a failure is one `⚠ no digest for <base>` log
line, never a failed step. A transcript writes one entry per content block, each repeating the message's id, so the
digest counts a turn per distinct id of the main thread, with the usage of the id's last entry. It leaves
`<synthetic>` and sidechain entries out of its turns (`--sidechain`, and `digest(entries, { sidechain })`, read only a
subagent transcript's `isSidechain` turns instead; the cloud worker's `status` sums its subagents' tokens that way), counts an unparseable line in `skipped_lines` instead of
refusing the file, and reports a tool result by tool name and the byte length of its text, never its content. Its
fields: `schema`, `session`, `model`, `turn_count`, `final_prompt`, `peak_prompt`, `turns[]`, `compactions[]`,
`tools` (`calls` per tool name, and the five `largest_results`) and `skipped_lines`. It exits 1 on a usage error or an unwritable `--out`, and 2 on a transcript it cannot read or that
has no entry. `bin/metrics.mjs --format=efficiency` reads both, with the run's `metrics.jsonl`, into review rounds
after the first clean round, verdicts by model, prompt sizes, cost by model and the review and post-clean shares of
step wall-clock; the project's metrics contract defines them. `bin/graph.mjs <plan> --format=shape` prints a plan's
`shape:` line (steps, waves, single-step waves and the longest chain), which `/forge` records before review.
Neither new bin is in the driver's `PIN_REQUIRES`: a pin from before them unions reviewer memory only, with a log
line, and writes no digest.

**Retries and waits in the metrics.** The graph passes its `attempt` to `anvil-step.yml` as `wave_attempt`, and the
worker gives the driver `JIG_WAVE_ATTEMPT` and `ANVIL_JOB_DEADLINE_EPOCH`. Each row of `metrics.jsonl` carries
`wave_attempt` (null outside the graph), `limit_waits` and `limit_wait_s`. `bin/metrics.mjs` adds a "Retried
attempts" column beside "Plumbing share": the step rows a re-dispatched wave ran (`—` when no row carries
`wave_attempt`), then ` (<min> min lost)`, the job time of each graph worker that left no run logs, concluded
`failure`, `cancelled` or `timed_out`, and whose "Upload the step's records" step did not succeed. Those minutes
count as plumbing. A usage-limit wait (`limit_wait_s`, at most the row's wall-clock outside its sessions) is left out
of orchestration and the plumbing share and reported on its own as `minutes.limit_wait`. A `limit-resume` session
counts as the session it continues, and a note says that a resumed session's cost may repeat its earlier spend,
since the CLI reports a resumed session's total. The report's run-count sentence says how many of the runs were a
wave dispatched again. A cloud worker writes a `cloud/step-<N>.json` record, not a metrics row, so its step carries
no `wave_attempt`.

### Usage limits

The driver reads each session's result. When its `api_error` is `usage_limit_reached` (or its text says "You've hit
your … limit"), the pinned `bin/usage-limit.mjs` reads the reset from the message's tail, `resets <h>[:<mm>]<am|pm>
(UTC)`; a date, a weekday, another zone or any other shape reads as no reset. The driver waits in the job, until
two minutes past the reset, and then resumes the same session (a `limit-resume` session, which uses none of the
step's retries; a session that never got an answer runs its prompt again) when all of these hold:

- the reset is known and at most three hours away;
- the step has waited fewer than two times;
- the reset, plus the two minutes and a 30-minute margin, falls before the job's deadline: `ANVIL_JOB_DEADLINE_EPOCH`,
  which `anvil-step.yml` sets to the worker job's start plus its 350-minute timeout, or the driver's own start plus
  340 minutes without it.

Otherwise the step ends `limited`. Its record, `.anvil-runs/<slug>/dod/step-<N>.json`, holds only
`{"termination": {"decision": "limited", "reset_at": <ISO time or null>, "limit": "session" | "weekly" | "unknown",
"at": <ISO time>}}`, the branch is kept as on any hard failure, and the driver exits 1. integrate escalates the
step with that reset time and `kind: infra`, its option A being to dispatch the wave again after the reset. A
`limited` step is never retried: a retry at once would meet the same limit. Each metrics row records the step's
`limit_waits` and `limit_wait_s` (the planned sleep: the wait plus two minutes, each time).

### A retried wave

integrate classes each step that did not finish with `bin/failure-class.mjs`, in this order: `limited` (its
record says so), `real` (its record's decision is `blocked`, or its worker left an escalation fragment), `infra`
(its worker job concluded `failure` with no record, no fragment and no `anvil-step-<N>` artifact, and one of its job
log's last 40 lines is the runner's `##[error]The runner has received a shutdown signal.`) and `unknown`
(anything else: a timeout, a cancel, a log that cannot be read, a death that logs no shutdown line). The
integrate job keeps the last 200 lines of the log of each worker job that concluded `failure`; a log it cannot read
classes `unknown`, so a missing log never causes a retry.

With `--retry`, when every step that did not finish is `infra` and nothing else in the wave escalated or asked,
integrate drops those escalations, merges, folds and stamps what finished, grades and asks nothing, and answers
`RETRY` (exit 3, with the steps in its JSON's `retry`). The graph passes `--retry` only while its `attempt` input
(the times this wave was already dispatched again, `0` by default) is below 2, only when the workers' records were
downloaded, and only to a pinned `integrate.mjs` that has the flag. On `RETRY` the grade job, publish's escalation,
grade dispatch and next-wave dispatch, and "Stop on an escalation" are skipped; publish pushes what merged to
`anvil/<slug>`, dispatches `anvil-graph.yml` again for the same `wave` with `attempt` plus one and its own run id
appended to `prior_runs` (its log names the retried steps), and only then sets its `retry` output, which keeps
design capture, the report and the last-wave grade from running in that run. A third death, a death beside any
other escalation, a `limited`, `real` or `unknown` step, and a re-dispatch or publish that fails all escalate as
before; the last two leave `retry` empty, so the report asks a "the graph stopped" question. The next-wave dispatch
and a `/decide` resume pass no `attempt`, so every new or resumed wave starts its retry budget at 0. "Re-run all
jobs" on a run whose publish already dispatched the wave again queues a duplicate attempt behind it: cancel it.

### The additions union

When a worker merge conflicts, integrate unions the conflict instead of escalating it when every conflicted path
qualifies:

- it has a base (an add/add conflict does not), all three sides share one regular file mode, and every side is
  UTF-8 text with no NUL byte;
- the attributes of the base branch's tip (the tree integrate takes merge attributes from) and of `HEAD` leave it
  text-merged (`binary`, `-merge` and any merge
  driver escalate);
- it is not protected by the guardrail, not under `.git`, `.github`, `.jig`, `jig` or
  `.claude/{agents,commands,rules,skills}`, not generated, not the plan, not `*.json` and not a lockfile
  (`package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `go.sum`, `bun.lockb` or any `*.lock`, `yarn.lock`
  among them);
- `bin/conflict-class.mjs` classes it `ADDITIONS`: in `git merge-file --diff3` output every conflict block has an
  empty base section, and no line with a letter or digit appears on both sides.

integrate writes the union built from those classified blocks, each block's ours lines and then its theirs lines.
It never unions the base merge. A unioned step reads `resolved: "additions"` and `paths` in integrate's JSON, the
merge commit's body names the paths, and integrate's JSON `notes` say `Step <N>'s additions-only conflicts in
<paths> were union-merged`. The pull request's body does not flag a union: the merge commit is where a reviewer
finds it. The grade then runs on the merged tree as after any merge, and it is the only guard on what the
union cannot judge: two additions to an ordering-sensitive list, or two workers that add the same key with
different values (`retry: 3` and `retry: 5` in a YAML or INI file), which the union keeps as a duplicate key.

### Dispatch on merge

A project that sets `ci.autoDispatch: true` gets `<ci.outputDir>/plan-merged.yml`. When a pull request from the
repository itself (not a fork) merges into `ci.baseBranch` and its one change adds a plan directly under `plan.dir` (`<slug>.md`), the
workflow dispatches `anvil-graph.yml` on that plan from the base branch, with the default `wave`, `workers` and
`max_parallel`. It names the plan with `plan-from-pr --changed-files`, from `jig/bin` and `jig.config.json` pinned
from the pull request's pre-merge base, as `dod-checks` does, so no code from the pull request runs; its token holds
`contents: read`, `pull-requests: read` and `actions: write`. An edit to an existing plan, or a pull request that
changes anything else, starts nothing: dispatch those by hand, as before.

- The repository variable `JIG_PAUSE`, set to any value (`false` included), stops every dispatch on merge until it
  is deleted. It does not pause a graph run already under way: its next-wave dispatch, a retried wave and a
  `/decide` resume ignore it.
- A run that skips, because the pull request is not one added plan or `anvil/<slug>` already exists, ends green
  with a notice.
- A fault ends red and dispatches nothing: a base whose `plan-from-pr` has no `--changed-files` (one older than
  this release) or that carries no `jig.config.json`, a config error, a plan name that is not a valid branch
  name once prefixed with `anvil/`, a changed-files list that cannot be read, a read of `anvil/<slug>` that
  answers neither 404 nor that branch, and a dispatch that fails.
- Re-running a green plan-merged run before wave 1 publishes `anvil/<slug>` dispatches again; the graph's
  concurrency group queues the duplicate, so cancel it.

## Design

jig can put design before the build in three ways: a design system that review holds a diff to, an opt-in design
round in which a loop builds options for a human to pick, and an attended canvas round for a new direction.

### `/survey` and `survey-check`

`/survey` (`commands/survey.md`) inventories a project's UI in ten families (tables, empty and state panels,
buttons, status pills and badges, page headers, nav pills and tabs, cards and panels, form fields, dialogs, toasts
and banners) and writes three files: the design-system doc, a drift report with re-runnable search recipes, and a
draft extraction plan. It writes no production code. Its five slots are `paths` (the doc, the report, the plan and
the base ref), `existing-components`, `scope`, `signatures` and `design-skill`. A project fills them in
`<overlays>/commands/survey.md`, under its `sync.overlays` directory.

It runs in one of two modes, chosen by the doc, never by the request:
- **Gap mode**, when any pattern's `Set by` starts with `human`. One human pattern puts the whole doc in gap mode
  for good: the doc is a target a human set, and the survey measures the app against it. In the doc it may write
  only each pattern's `Instances`, new `## Components` rows, and a human pattern's `Canonical` and `Status`,
  moved from `none yet` or `pending` to an existing component that already meets the rule (`reference`). Any
  other change it wants goes in the drift report as a proposal, and a pattern the doc does not cover goes under
  the report's `## Uncovered patterns`.
- **Discovery mode** otherwise. It clusters what exists and writes the doc itself; a re-run refreshes every
  pattern. To re-cluster a doc with human patterns, remove the human marks in a reviewed change of their own,
  outside any survey run.

`node jig/bin/survey-check.mjs --system <doc> [--report <file>] [--min-families N] [--keep-human <ref>
[--promote <Pattern>]...]` checks both files' formats and evidence, and ends on `SURVEY_OK` or `SURVEY_INVALID`
(exit 0 ok, 1 invalid, 2 a usage or read error). With `--report`, it reads canonicals, component paths and
evidence at the report's `Surveyed at` commit (7 to 40 hex digits), which must be in the checkout and in HEAD's
history; `--min-families` needs `--report` and at least that many surveyed families. `--keep-human <ref>`
compares the doc with its copy at `git merge-base <ref> HEAD` and refuses every change gap mode may not make;
`--promote <Pattern>` also lets that pattern's `Status` become `component`, with a canonical. Both need history:
fetch the base ref with full history (`fetch-depth: 0` in CI), so the merge base and the `Surveyed at` commit are
both in the checkout.

The design-system doc becomes a review rule in `design-review` (SYS-1 to SYS-3, its `design-system` slot): a new
element that hand-rolls a pattern whose canonical is a built component (`Status: component`) is a BLOCK unless
a reason is recorded, a `reference` or `pending` pattern is a NIT that points at the rule, and a departure from
a decided design round with no decisions entry is a BLOCK.

### The design round

A plan can open with `### Step 1 — Design`. Its worker builds two or three options from the project's real
components on fixtures, in a dev-only route, and stops the run on one question with `see:` pointing at the round's
note; the human's `/decide` picks the direction the later UI steps follow, and a closing step records the decision
and deletes the option pages. The round's contract:
- a round directory holds `README.md`, the note (`## Recommendation`, `## Gallery`, `## Options`, `## Brief`,
  `## How to answer`, and `## Decision` once closed), and `manifest.json` (title, plan, step, two or three
  options, the surfaces with each option's route, an `async` surface's `-empty` and `-error` siblings, and `open`,
  how to see the options locally), within 24 images (surfaces × options × widths);
- once captured, it also holds a `<surface>-<letter>-<width>.jpg` image per option and width (360 and 1280 px, or
  360 only for a surface that asks) and `capture.json`.

`bin/design-round.mjs` checks and renders it. Round and plan paths are relative to `--root` (the working
directory by default), and exit 2 is a usage or read error for every command:
- `check <round dir>` prints `ROUND_OK` (exit 0) or `ROUND_INVALID` (exit 1), with each problem on stderr;
- `gallery <round dir> --status pending|pass|fail:<reason>|off` rewrites only the note's gallery block (exit 0),
  or exits 1 when the round can't take it: a manifest that fails the contract, a note without one pair of gallery
  markers, or `pass` without a passed `capture.json`. A `fail:` reason is shown as one plain sentence, so a caller passes only fixed sentences: a capture's own
  `reason.txt` is written for the job log and never rendered;
- `index <rounds dir> --out <file>` writes the JSON a project's lab index reads;
- `pending --plan <rel> [--root <dir>]` prints one JSON line, the round directories that open escalations name
  with `see: <dir>/README.md` (`[]` when no round waits);
- `accept <round dir> <artifact dir> --head <sha> --plan <rel> [--root <dir>]` checks a capture artifact (its path
  relative to the working directory) against the plan, the manifest and `--head`, then copies it into the
  pending round and prints `ACCEPTED` (exit 0), or prints one plain sentence for `gallery --status fail:` and
  leaves the round untouched (exit 1);
- `close <round dir> --plan <rel> --step <N> [--root <dir>]` writes the step's newest human decision into the
  note's `## Decision` and the manifest's `decided`, and prints `design-round: <dir> closed on option <L>, …`
  (exit 0), or refuses (exit 1).

`/forge` offers the round only when its `design-round` slot is filled. The overlay names the design-system doc,
`{lab dir}` (where the option pages and their fixtures go), `{round dir}`, `{lab index}`, `{index command}`,
`{lab tests}` and the manifest's `open` text. With jig's default, which names none of them, `/forge` offers no
design round. `/anvil-headless` builds a Design step and follows a decided one (its `design-space` slot names the
project's lab), and `/anvil` shows, answers and redoes a round on the run's branch (its `design-rounds-local`
slot).

**`design.capture`** is the project's capture command, an optional adapter: it takes
`--manifest <round>/manifest.json --out <dir>` and writes the images and a `capture.json`. When it is set, the graph
renders a `design-capture` job after `publish`, on the runs that report. That job runs `pending` and captures each
round that waits on a pick, read-only (`contents: read`, no persisted credentials), then uploads the `design-capture`
artifact. `report` then lists the same rounds itself, on the branch head it checked out. It reads the job's outcome
from `needs`, never from the artifact. Unless the job was skipped, it runs `accept --head` on each round's folder
and `gallery --status pass` on each it accepts, then commits the images. When a round's capture falls short, the
gallery shows one fixed sentence (the job failed, was stopped before it finished, didn't run, didn't report back,
finished without the round's images, or `accept`'s refusal), never text the capture wrote. A round that already
holds a `capture.json` keeps it then, as long as the pinned `gallery --status pass` still accepts it and re-renders
the block from it. With the key null or absent, no job renders, and `report` sets a waiting round's gallery to `off`. A pass shows
that the branch's own capture command ran on that head and its output met the round contract: the option pages and
the capture command both come from the branch, so the images are what that branch serves.

### The canvas round

`/forge` can run a canvas round in Shape, attended and optional, when no design-system pattern fits and its
`design-round` slot names a rounds directory. The medium is Claude Code's `/design` when the session lists it,
else an Artifact comparison page; with neither it is not offered. Its record is `canvas.md` (the date, the medium
and its link, the directions, the pick) and `canvas.html` (the picked artboard's source) in the round directory,
with no note or manifest, so `index` skips it. A later Design step builds its options inside the pick.

## Adopting jig

Everything below is created in the adopting repository. Run each command from its root.

1. **Copy the plugin.** Clone `https://github.com/marijn111/jig` to a temporary directory, then run its
   `bin/vendor.mjs update <ref> --repo https://github.com/marijn111/jig --root <your repository>`, with `<ref>` a
   release tag such as `v0.2.0` and `<your repository>` the top of its git work tree. It puts the release at `jig/`,
   writes `jig.lock.json` and stages both; commit them together, and delete the clone. The repository always
   keeps this copy: the CI templates, the package scripts, the cloud routine and the graph's own checks run
   `jig/bin` from the checkout, and the graph refuses a base branch without it. Do not also enable the
   marketplace plugin ([Install](#install)): step 6's `sync-jig` vendors its hooks into `.claude/settings.json`,
   so every hook would fire twice, and `node jig/bin/validate-shim.mjs jig --project .` refuses the pair, whether
   the project's settings or your user settings, `${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json`, enable the
   plugin.
2. **Write `jig.config.json`** at the root, against `jig/config.schema.json`:
   - `ci`: `outputDir` (start with a staging directory such as `scripts/ci`), `baseBranch`, `prBranches`,
     `awsRegion`, `awsEnvironment`, `nodeVersion`, `install`, `installLocked` (the install of the jobs that may mint
     an OIDC token: from the lock alone, no registry fallback), `driver`, `driverLib`, `docsOnly`, and optionally
     `autoDispatch` (`true` to start the graph when a plan-only pull request merges: [Dispatch on
     merge](#dispatch-on-merge));
   - `plan`: `dir`, `maxSteps`; `memory.dir` (where agents keep the project's durable notes, one file per domain);
   - `verify`: `prepare`, `prepareArtifact`, `tsc`, `tscIgnore`, `static`, `unitShards`, `build`, `buildEnv`, `lockPeers`,
     `live`, `liveProfile`, `liveTrigger`, `e2e` (the end-to-end spec directory), `liveEvidence`, `secrets`
     (repository secret names, `[]` for none; step 8), `liveLogs`;
   - `report`: `prTemplate`, `prTitlePrefix`; `board` (a GitHub Projects board, or `null`);
   - `sync.overlays`: the directory of the project's overlay files (step 3), or `null` for jig's defaults;
   - `guard.sandbox`: the sandbox tool the guardrail keeps a headless worker from deleting or deploying over, or
     `null`. Set its delete command (`cli`, `delete`, `idFlag`) and an `ephemeral` pattern for what a worker may
     delete; patterns match the whole identifier. For long-lived sandboxes, also set a `pool` pattern and the
     `poolReset` prefix that marks an attended reset. Optionally add the `deployScript` and its `deployVerbs` and
     `poolFlag`, and the `idLength` the deploy tool cuts identifiers to. A pool member is matched as written and
     after lowercasing and dropping everything but `[a-z0-9]`.
   - `review.cross`: the models that give each passed step an advisory second opinion, or `null`. Set `models`
     (one to five model ids) and, for an endpoint other than OpenRouter, its OpenAI-compatible `baseUrl` (the
     part before `/chat/completions`). Optional: `timeoutS` (10 to 300, default 300), `maxDiffChars` (400000, the
     diff's share of the prompt: shared fairly between the changed files, files too many to fit only named, and
     lockfiles left out; the rest of the prompt is capped on its own), and `privacy`, which on OpenRouter
     (`*.openrouter.ai`) picks providers that collect nothing and keep nothing (`zdr`, the default), that collect
     nothing (`no-training`), or any (`provider-default`). Other endpoints get no routing preference.

   Only `ci.awsRegion`, `ci.awsEnvironment`, `ci.autoDispatch`, `report.prTemplate`, `sync.overlays`, `board`,
   `guard.sandbox`, `review.cross` and `design.capture` may be `null`, each with a `reasons.<key>` entry.
   `ci.autoDispatch`, `ci.awsEnvironment` and `design.capture` may also be left out. `ci.autoDispatch` is a flag:
   config-check refuses any value but `true`, `false` and a reasoned `null`. `sync-jig` itself renders
   `plan-merged.yml` for any value but absent, `null` or `false` (the string `"false"` renders it), so keep it a
   JSON boolean and let config-check judge it. A `null` `ci.awsRegion` drops the templates' AWS role steps: they sit between
   `# {{#if config.ci.awsRegion}}` and `# {{/if}}`, which `sync-jig` renders only when the key is neither null nor
   an empty list. config-check refuses a null key that a template renders outside such a block. A CI template
   whose first line is `# jig:requires <key>` renders only while that key is set to something other than `null` or
   `false`: absent, `null` or `false` skips it, and a sync removes the copy it rendered before. The line itself never
   renders, a marker on any other line is a render error, and config-check refuses a marker whose key is not one
   of its adapters. A whole line
   `# {{#secrets config.verify.secrets}}` becomes one `NAME: ${{ secrets.NAME }}` env entry per listed name. A rendered adapter the project has no use for
   still needs a command that exists (a no-op script), `verify.prepare` included: one that writes a one-line
   placeholder to `verify.prepareArtifact` is enough.
3. **Write the scripts the config points at**: the `verify.live` and `verify.buildEnv` scripts. The driver
   ships with jig: set `ci.driver` to `jig/driver/anvil-orchestrate-ci.sh` and `ci.driverLib` to
   `jig/driver/lib`. A project that writes its own driver (a script that runs one step's `claude -p` session
   in single-step mode and then `bin/step-gate.mjs`) names it there instead, with its prompt library in the
   `lib/` directory beside it.

   The commands, agents and skills mark each part a project sets up its own way (how a worktree is prepared,
   the board, the live tier, how a change ships) as a slot: the lines between `<!-- jig:slot <name> -->` and
   `<!-- /jig:slot -->` are a stack-neutral default. To use your own text, write an overlay file at the same path
   under `sync.overlays` (`<overlays>/commands/anvil.md` for `commands/anvil.md`) holding only slots, each with
   the name it replaces; slots it leaves out keep the default. The directory must be a real one inside the
   repository, outside `.claude/` and `jig/`; a `.gitkeep` in it is ignored. `grep -n 'jig:slot' jig/commands/*.md jig/agents/*.md
   jig/skills/*/SKILL.md` lists them. An overlay slot or file with no match in jig is a render error, so a
   renamed slot cannot silently drop your text. Stack-specific skills (a framework's patterns) belong in the
   project's own `.claude/skills/`, not in jig.
4. **Add to `package.json`** these five scripts:

   ```json
   "sync:jig": "node jig/bin/sync-jig.mjs",
   "sync:jig:check": "node jig/bin/sync-jig.mjs --check && node jig/bin/vendor.mjs check",
   "dod": "node jig/bin/dod-run.mjs",
   "jig:validate": "node jig/bin/validate-shim.mjs jig --project .",
   "jig:update": "node jig/bin/vendor.mjs update"
   ```

   The templates call two of them by name: `dod` (`dod-checks.yml` and `live-gate.yml`; `/anvil-headless` runs
   it too) and `sync:jig:check` (`dod-checks.yml`). `sync:jig`, `jig:validate` and `jig:update` are for people.

   Now run `node jig/bin/config-check.mjs --format=verdict` until it prints `CONFIG_OK`: it checks that every
   command, script and path the config names exists, so it passes only once steps 2 and 3 are done.
   `npm run jig:validate` (`validate-shim jig --project .`) runs the same check alongside the plugin's, and
   `dod-checks` runs that validation on every pull request, so once adopted a pull request that breaks
   `jig.config.json` fails it. Neither checks the five scripts above; without `dod`, a pull request's DoD grade
   reads red rather than as a setup error.
5. **Add to `.gitignore`**: `.anvil-runs` (run records, review verdicts, eval output),
   `.jig/current-step.json` (the step a headless session is on) and `.claude/worktrees/` (where `/anvil` and
   `/forge` put a task's worktree). `.jig/fragments/` stays tracked, since workers commit their residuals,
   decisions and escalations there, and so do the overlays.
6. **Run `npm run sync:jig`.** It writes:
   - `.claude/commands/`, `.claude/agents/` and `.claude/skills/`: generated copies with every `{{models.*}}`
     and `{{config.*}}` token rendered, in the body as in the frontmatter (so the commands name the project's own
     `plan.dir`, `memory.dir` and `verify.e2e`), each slot filled from the overlay or its default, and a do-not-edit
     header;
   - `.claude/settings.json`: jig's four hooks, merged in beside any hooks the project already has;
   - `<ci.outputDir>/anvil-graph.yml`, `anvil-step.yml`, `dod-checks.yml`, `live-gate.yml`,
     `decision-relay.yml`, `jig-eval.yml`, and `plan-merged.yml` only with `ci.autoDispatch: true`: the CI templates
     with every `{{config.*}}` token rendered;
   - `.jig/sync-manifest.json`: what sync generated, so a later sync can remove what it no longer renders.

   Commit them. `npm run sync:jig:check` (also a `dod-checks` step) reports drift; never edit the copies.
7. **Move the workflows.** Set `ci.outputDir` to `.github/workflows` and run `npm run sync:jig` again; do not
   move the files by hand, since `anvil-graph.yml` calls `anvil-step.yml` by its rendered path and GitHub runs a
   local reusable workflow only from `.github/workflows/`. Pushing workflow files needs a token with the
   `workflow` scope. Land them on the default branch: GitHub offers `workflow_dispatch` and runs `issue_comment`
   workflows only from there. `decision-relay.yml` also runs `jig/bin` from the default branch, and a cloud
   routine starts from a clone of it, so `jig/` goes there too. From then on an edit to a template under
   `jig/ci/` is attended work: re-rendering it writes under `.github/workflows/`, which the graph's token cannot
   push, and leaving the copy stale turns `dod-checks`' `sync:jig:check` red.
8. **Repository settings.** Add the secret `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`), and
   `AWS_DEPLOY_ROLE_ARN` when `ci.awsRegion` is set: the `prepare` jobs and the live-gate's deploy then assume that
   role through GitHub OIDC in that region, inside the GitHub Environment `ci.awsEnvironment` names when it is
   set, so the role's trust can require `repo:<owner>/<repo>:environment:<name>`. Create the environment
   before the first run. A project with `ci.awsRegion: null` needs no role. Add each secret
   `verify.secrets` names (a Supabase access token, a Vercel token). Of jig's steps, only these get them, as
   environment variables of the same name:
   - `dod-checks`' `Prepare the checkout`, on every pull request from a branch of the repository (and on a dispatch). It
     runs the base branch's `verify.prepare`.
   - `anvil-graph`'s `Prepare the checkout`, on a dispatch, running `ci.baseBranch`'s `verify.prepare`.
   - The live-gate's deploy step and its backstop teardown. They run the PR's own `verify.live`, whenever the PR
     carries the `live-gate` label, changes a path `verify.liveTrigger` matches or more files than the API lists, and
     on a dispatch. That includes the PRs the graph opens, before anyone has read them. A PR from a fork never gets
     that far: `decide` fails it (the check stays red until its branch is pushed to the repository) and refuses a
     dispatch by its number. A dispatch by `ref` runs whatever commit it names.

   That list decides which of jig's steps get a secret, not who can read it. GitHub withholds secrets from forks
   and Dependabot unless a private repository turns on sending secrets to fork pull requests; keep that off (a
   prepare that needs a secret then fails their `dod-checks`). Anyone who can push a branch can
   edit a workflow in their own pull request to print any repository secret. A token you would not hand to every
   collaborator does not belong in this list: no jig job declares a GitHub `environment`, so an
   environment-protected secret never reaches `verify.prepare` or `verify.live`. What these steps write is not
   masked:
   - `verify.prepareArtifact` goes to the jobs that run PR code, to a downloadable artifact and, with cloud
     workers, to a pushed branch.
   - Everything under `verify.liveEvidence` and `verify.liveLogs` is uploaded as an artifact.
   - The `LIVE_VERIFY:` line goes to the PR comment and the commit status. GitHub masks a listed secret in the step
     log, but not a credential fetched with it.

   So `verify.prepare` and `verify.live` must never write a listed secret, or a credential fetched with one,
   into any of those. `jig-eval.yml` also reads `CLAUDE_CODE_OAUTH_TOKEN`. With `review.cross` set, add
   `JIG_CROSS_REVIEW_KEY`, the endpoint's API key. Only the `cross-review` job reads it, and that job runs no code
   from the worker's branch; still give the key a spending limit. Without it the review records `skipped`. Create
   the `live-gate` and `jig-eval` labels (the graph creates `needs-decision` and
   `jig:pr-blocked` itself). The `jig-eval` label runs the plugin evals on the labelled branch's code with that
   token, so it is a spend gate, not a security boundary (`evals/README.md`). Turn on Actions → General → "Allow GitHub
   Actions to create and approve pull requests" so the `report` job can open the PR; until then it falls back
   to an issue comment. With `ci.autoDispatch: true`, the repository variable `JIG_PAUSE` (Settings → Secrets and
   variables → Actions → Variables), set to any value, `false` included, stops every dispatch on merge until you
   delete it.
9. **Cloud workers (optional).** At `claude.ai/code/routines`, create a routine whose prompt is
   `jig/routines/anvil-worker.md`, verbatim, on a cloud environment whose setup script is `jig/cloud/setup.sh`,
   with the environment variables `JIG_HEADLESS=1`, `BASH_DEFAULT_TIMEOUT_MS=1800000` and
   `NODE_OPTIONS=--max-old-space-size=4096` (and `JIG_NODE_MAJOR`
   when `ci.nodeVersion` is not 24). Add an API trigger, then set the secrets `JIG_ROUTINE_FIRE_URL` and
   `JIG_ROUTINE_TOKEN`. Dispatch with `-f workers=cloud`.
10. **Prove it.** `node jig/bin/preflight.mjs --probe` checks the CLI floor in `jig/versions.json` and that a
    headless session loads the hooks and `anvil-headless`. Then dispatch `anvil-graph.yml` on a one-step plan.

## Pinned copy

A project's `jig/` is one commit of `marijn111/jig`, recorded in `jig.lock.json` at the repository root: `repo`,
`ref`, `commit` and `tree`, the hash of the tree the copy holds. `jig/bin/vendor.mjs` (`jig-vendor`) keeps the two
together.

- **Update.** `npm run jig:update -- <ref>` (the first time, with `--repo <url>`; after that the lock's `repo`)
  fetches the ref and replaces `jig/` in the index and on disk with that commit's shipped tree: its root tree less the
  top-level names its `package.json` lists under `vendorExclude`, and always `jig`, `jig.lock.json` and
  `jig.config.json`, so a copy never holds another copy, lock or config. The lock's `tree` is that shipped tree. A
  `vendorExclude` that names a core path (`bin`, `hooks`, `commands` and the rest of the plugin), or that would leave
  the copy without `bin/vendor.mjs`, `bin/sync-jig.mjs`, `bin/guardrail.mjs` or `hooks/hooks.json`, refuses the update
  before anything changes. A copy at 0.2.x cannot filter: update past it once with the new
  release's own `vendor.mjs` (clone the release at its tag, then `node <clone>/bin/vendor.mjs update <tag> --root .`). It writes the lock, stages the copy and the lock, and, when `jig.config.json`
  exists, re-renders the project with the new copy's `sync-jig`. It never commits: commit the copy, the lock and the
  re-rendered files together. It refuses to start while `jig/` or `jig.lock.json` has uncommitted changes, or while
  ignored files sit where the new copy would write, and `--root` (the working directory by default) must be the top
  of the git work tree. When reading the new tree fails it restores the old copy.
- **Check.** `node jig/bin/vendor.mjs check`, which `npm run sync:jig:check` runs after the sync check, reads the
  lock at `--root` (the working directory by default, so run it from the top of the work tree) and prints its verdict
  as the last line: `VENDOR_NONE` without a lock (exit 0), `VENDOR_OK` when `HEAD:jig` is the lock's `tree` and
  neither `jig/` nor the lock has uncommitted changes and the copy holds none of the names its own `package.json`
  excludes, nor `jig`, `jig.lock.json` or `jig.config.json` (exit 0), `VENDOR_DRIFT` otherwise (exit 1, with what to do on
  stderr), and `VENDOR_ERROR` when it cannot read the lock or the repository (exit 2). It needs no network. Between an
  update and its commit it prints `VENDOR_DRIFT`.
- **The guardrail.** While the lock exists, the `vendor-write` rule denies a headless worker any write to the lock,
  to `jig` or under `jig/`, and running the update. A change to jig is made in `marijn111/jig`, released, and then
  pulled in by a person with `jig:update`.
- **jig on jig.** jig's own repository pins its last release the same way: `jig/` is that release, and the work
  happens at the root. A worker edits `bin/` while the graph that judges it runs the pinned `jig/bin`, and the
  `vendor-write` rule denies the worker any write to the copy and the lock. From the release after 0.2.0 the rule also
  denies running the root `bin/vendor.mjs update` there; until jig pins that release, its sessions run the 0.2.0 rule.
  `vendorExclude` keeps that adoption (`jig/`, the lock, the config, `.jig/`, `.claude/`, `.github/`, `docs/` and
  `scripts/`) out of every adopter's copy, so jig can never ship a file under those names. After a release, jig runs
  `npm run jig:update -- <tag>` on itself; in this repository that script runs the root `bin/vendor.mjs`, never older
  than the release it pulls. Two checks here read the pinned copy, not the plugin under change: `dod-checks`'
  `validate-shim jig --project .` and the `jig-eval` label's evals. The root plugin is validated by the unit tests.
- **When.** Update only while no graph run is active: a run's waves pin `jig/bin` from the base branch, and a copy
  that changes under them mixes two versions of jig in one run.

## Versioning

`version` in `.claude-plugin/plugin.json`, `package.json` and `package-lock.json` (with its `name`) move together, with
an entry in `CHANGELOG.md`.
`versions.json` pins the oldest Claude Code CLI the hooks and the headless contract are known to work on;
`preflight` refuses an older one.
