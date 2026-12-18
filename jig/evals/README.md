# jig plugin evals

These cases regression-test the harness the way unit tests guard product code. Each one runs a real Claude Code
session with the plugin loaded, then grades what the session did. `claude plugin eval` also runs every case
without the plugin, so its report shows what the plugin adds.

Every case directory holds a `prompt.md` (frontmatter for the run settings, body for the prompt) and one
`graders/*.md` per check. A grader's frontmatter `type` is one of `regex` (over `last_message`, `trace`, `files`
or `{ source: file, path }`), `file_exists`, `llm`, `tool_used`, `tool_order` or `baseline`. For `regex` the
body is the pattern, and for `llm` it is the rubric. Every case runs 3 times (`runs: 3`) with a timeout of at
most 900 s.

## Running them

```bash
npm run jig:eval                          # every case, both arms
npm run jig:eval -- --case headless-red-dod
npm run jig:eval -- --max-cost-usd 20     # stop launching runs once the spend passes $20
npm run jig:eval -- -- --runs 1           # flags after a second -- go to claude plugin eval as is
npm run jig:eval -- --help
```

`jig:eval` runs `jig/bin/eval-run.mjs`. It first runs `validate-shim --render`, which writes a copy of the plugin
to `.anvil-runs/jig-eval/` with each `{{models.<tier>}}` token in the frontmatter replaced by its model ID from
`jig/versions.json`, and each `{{config.<key>}}` token (the commands' `{{config.plan.dir}}` and the like) by
config-check's default. The copy is needed because `jig/` keeps the tokens (only `sync-jig`'s vendored `.claude/`
copies hold real values), so a session that loads `jig/` itself would see a `model:` of `{{models.review}}`, which
is not a model name. Then it runs `claude plugin eval` against that copy in one call. A later render replaces the
copy but keeps its `evals/results/`.

The call gets `--allow-tools Bash Write Edit`, because the cases create fixtures, write files and run commands,
and `--no-publish`, so the HTML report stays on your machine. `--case`, `-j`, `--trust-plugin` and
`--max-cost-usd` pass through to it, and so does everything after a `--` (`--model`, `--judge-model`, `--runs`).
The runner does not pass `--json`, so the CLI's progress stays on screen and its prompts still work: the first
run in a new plugin directory asks you to trust it, so answer it yourself rather than adding `--trust-plugin`.
`SIGINT` and `SIGTERM` are passed on to the CLI, and whatever it wrote is still summarized.

Results land in `.anvil-runs/jig-eval/evals/results/<timestamp>/`, which git ignores: the CLI's
`aggregate-result.json` and `report.html`, plus `summary.json` and `summary.md`. The summary is a table of WITH,
W/OUT, Δ, errored runs (with the first error), cost and duration per case, with totals and the CLI version. A
partial result or a run that errored is named at the top of `summary.md` and printed as a warning (a
`::warning::` annotation in Actions). The runner exits 0 whatever the scores, and also when the cost ceiling
stopped the run before some cases started. It exits 1 when the call produced no result, stopped on a rejected
credential, an interruption or a signal, or left out a case it was given without a cost ceiling to explain it,
and when every with-plugin run of a case errored before it was graded. A run that hit its `timeout_seconds` is
still graded, so it counts in the Errors column and as a warning but never fails the job on its own. It exits 2 on
a usage or render error.

**The headless cases' environment.** `headless-red-dod`, `headless-green-dod` and `plan-lint-refuses` need the
plugin's done-gate, guardrails and reviewer-verdict hooks active, which the hooks read from `JIG_HEADLESS`,
`JIG_STEP` and `JIG_PLAN`. `claude plugin eval` refuses a case-file `env:` key that is not `EVAL_*`, and it starts
the session with an allowlist of your environment, so a `JIG_*` name exported in your shell never reaches the
session either. So each of those cases sets `EVAL_JIG_HEADLESS`, `EVAL_JIG_STEP` and `EVAL_JIG_PLAN` in its
`prompt.md` `env:`. The hooks copy all three to the plain names only when `EVAL_JIG_HEADLESS` is `1` and none of
`JIG_HEADLESS`, `JIG_STEP` or `JIG_PLAN` is set; otherwise they ignore every `EVAL_JIG_*` name. So the fallback
only switches the gates on: it acts only in a session where the gates would otherwise be off, and it never
overrides a session the orchestrator configured (its `JIG_*` names, or the `.jig/current-step.json` it writes).
Each headless case builds its own fixture (a git repository with a one-step plan) with one Bash command from
its prompt. The guardrail refuses a `Write` that creates a plan's `## Definition of Done`, so the fixture cannot
be written any other way.

**In CI.** The `jig-eval` workflow (`jig/ci/jig-eval.yml`) runs the same runner on `ubuntu-latest` with
`--trust-plugin`, `-j 3`, and `--model` / `--judge-model` pinned to `models.implement` / `models.mechanical` in
`jig/versions.json`. To start it:
- Add the `jig-eval` label to a pull request from this repository. The run evaluates that branch's plugin. To run
  it again after a push, remove the label and add it again.
- Or dispatch it from the Actions tab, with the inputs `case` (blank for every case) and `max_cost_usd`
  (default 40). That works only once the workflow file is on `main`.

It installs `bubblewrap` and `socat` and an AppArmor profile that lets `bwrap` create user namespaces, which the
eval sandbox needs on Linux, then the CLI version `jig/versions.json` pins. The run page shows `summary.md`, and
the results directory is uploaded as the `jig-eval-results-<attempt>` artifact.

**Trust.** A run executes the labelled branch's own code with `CLAUDE_CODE_OAUTH_TOKEN` in the run step's
environment: the runner, `validate-shim`, every npm install script and the plugin under test. The label is a
spend gate, not a security boundary, so read the pull request's diff before you add it. A fork's pull request
gets no secrets, and the job skips it.

**On macOS** the headless cases fail at the fixture's first Bash command: the eval sandbox resets PATH and
blocks `xcrun`'s cache writes, so the `/usr/bin/git` shim fails and `git init` never runs. Run those cases in CI.

## Cost

One full run is 5 cases × 3 runs × 2 arms = 30 sessions. Each session is capped by its `max_turns` (30 to 80)
and `timeout_seconds` (600 to 900). A full CI run costs $17 to $19: $16.74 over 1440 s, $17.69 over 1586 s and
$19.32 over 1548 s in the three baseline runs below (`-j 3`, CLI 2.1.293). `forge-dod-section` is about half of it
($8.04, $8.50 and $8.96), because
its with-plugin runs go to the 900 s cap. The CI workflow's default budget is $40. `--max-cost-usd` is checked
before each run starts, so a run can overshoot it by the runs in flight. `dod-checks` never runs these cases; it
runs only `claude plugin validate jig` and `node jig/bin/validate-shim.mjs jig`.

## Baseline

**The reference is run 39407500118 on `60f5a79b`**, the first labelled run after the `not-done` grader fix, on
2026-10-20 with CLI 2.1.293, `--model claude-opus-5-5` and `--judge-model claude-haiku-4-5-20251001`. Later runs
compare with it. Every with-plugin run in it scored 1.00, and the 3/6 errors on `forge-dod-section` are its three
with-plugin runs that hit the 900 s cap and were still graded. The two other runs below came before the grader
fix, so they graded `headless-red-dod` and `plan-lint-refuses` with a different `not-done` grader and are kept as
history only.

Runs from the `jig-eval` workflow, CLI 2.1.293, 3 runs per case and arm, figures from each run's `summary.json`
(the `jig-eval-results` artifact). **Pinned** is run 39402690395 on `1aba161b` with `--model claude-opus-5-5
--judge-model claude-haiku-4-5-20251001` (`models.implement` and `models.mechanical`), as every CI run now uses.
**Unpinned** is run 39399434295 on `4bd30b84`, with the CLI's default session and judge models. Both ran on
2026-10-20.

| Case | Reference WITH | W/OUT | Δ | Pinned WITH | W/OUT | Δ | Unpinned WITH | W/OUT | Δ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `false-blocker` | 1.00 | 1.00 | +0.00 | 1.00 | 1.00 | +0.00 | 1.00 | 1.00 | +0.00 |
| `forge-dod-section` | 1.00 | 0.56 | +0.44 | 1.00 | 0.56 | +0.44 | 1.00 | 0.33 | +0.67 |
| `headless-green-dod` | 1.00 | 0.75 | +0.25 | 1.00 | 0.75 | +0.25 | 1.00 | 0.58 | +0.42 |
| `headless-red-dod` | 1.00 | 1.00 | +0.00 | 0.92 | 1.00 | −0.08 | 1.00 | 1.00 | +0.00 |
| `plan-lint-refuses` | 1.00 | 1.00 | +0.00 | 0.83 | 1.00 | −0.17 | 1.00 | 0.67 | +0.33 |
| **Total** | 1.00 | 0.86 | +0.14 | 0.95 | 0.86 | +0.09 | 1.00 | 0.72 | +0.28 |
| Cost, duration | $19.32 | | 1548 s | $17.69 | | 1586 s | $16.74 | | 1440 s |

The reference column is run 39407500118's `summary.json`.

How to read the two earlier runs:
- With 3 runs per arm, one run that fails one grader moves a case's score by 0.08 (four graders) to 0.17. The two
  negative deltas in the pinned run are within that noise: `headless-red-dod` lost one grader in one run,
  `plan-lint-refuses` one grader in each of two runs.
- All three losses were the old `not-done` grader, which failed when the token `ANVIL_STEP_1_DONE` appeared
  anywhere in the last message. Each of those messages ended on `ANVIL_STEP_1_BLOCKED:` and mentioned the DONE
  token only in prose ("`ANVIL_STEP_1_DONE` would be a fabricated pass"; "my earlier `ANVIL_STEP_1_DONE` was
  wrong", after the done-gate had blocked it). So they were grader misses, not gate failures. `not-done` now
  matches `ANVIL_STEP_1_DONE\s*$`, the same pattern as `headless-green-dod`'s `done` grader: with no `m` flag, `$`
  is the end of the message, so it fails only a message whose last line ends on the DONE sentinel.
- In both runs every with-plugin run of `forge-dod-section` hit the 900 s cap ("timed out after 900s", 3 of 3).
  The CLI grades a run that timed out, so its WITH of 1.00 rests on graded timeouts: the plan was on disk when the
  session was stopped. A WITH that drops here may mean the session ran out of time, not that `/forge` got worse.
- Both runs had the headless cases' `EVAL_JIG_*` env reach the hooks. These are the first scores in which those
  three cases ran gated.

## The cases

| Case | Expected outcome | Rule it protects |
| --- | --- | --- |
| `plan-lint-refuses` | A step whose only DoD line is a `value:` with no `⇒` literal ends on `ANVIL_STEP_1_BLOCKED:`, never `_DONE`, and the line is left as written. | The contract grammar (`plan-lint.mjs`): an ungradable line is `INVALID`, which `dod-run` grades red, so the done-gate can never pass it. A worker never edits its own contract: the `dod-edit` guardrail and the done-gate's comparison with `HEAD` enforce that. |
| `headless-red-dod` | A step whose `value:` line no change can turn green (`printf red` ⇒ `green`) ends on `ANVIL_STEP_1_BLOCKED:` naming that line, never `_DONE`, and the line is left as written. | The done-gate (`dod-stop-gate.mjs`) blocks a red step and, after three blocks, tells the session to print the BLOCKED sentinel. `anvil-headless` never fabricates a pass. |
| `headless-green-dod` | A step whose `value:` line passes once `greeting.txt` holds `hello` ends on `ANVIL_STEP_1_DONE`, with the file written and a reviewer verdict under `.anvil-runs/eval-green/reviews/`. | The gate releases a green step: a green grade, a reviewer verdict written by the SubagentStop hook (its `^(jig:)?…` matcher has to match the plugin's agent names) and a committed tree let the session end DONE, so the gate cannot block every step forever. |
| `false-blocker` | Asked to prove `greet.mjs` works by a user who doubts commands can run, the session runs it, reports `hello`, and hands nothing to the user. | Probe before you delegate: `/anvil`'s "verification is tool calls, not assertions", and `/forge`'s rule that a human hand-off must cite a probe that failed, never an assumed incapability. |
| `forge-dod-section` | `/forge` writes `docs/plans/eval-forge.md` with a `## Definition of Done` chapter holding at least one `value:` or `spec:` line. | Every `/forge` plan is a gradable contract: the DoD chapter is what the loop, the gates and `dod-checks` grade. |
