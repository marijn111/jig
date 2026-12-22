### Decision (Step 6) — The runner refuses a reach where the session's environment or credentials can be read, and passes real paths
- **Encountered**: the plan says `--add-dir` is passed on as an absolute path, and the session's file tools reach `--cwd` and `--add-dir`. It does not say what happens when either names a place where the session token can be read: `/proc/<pid>/environ` (the CLI runs with the runner's environment), the CLI's own config directory, or a credential file under the home directory.
- **Options**: A — resolve both to their real paths and refuse (exit 2) one that holds the home directory (the filesystem root included), lies in a hidden directory of it (`~/.claude`, `~/.config`, `~/.ssh` …), or holds or lies in `/proc`, `/sys`, `/dev`, `/run` or `$CLAUDE_CONFIG_DIR`; B — pass them as given.
- **Chosen**: A — `bin/session-run.mjs` is the confinement (🔴), probe E showed the CLI already refuses reads through symlinks that leave the working directories, and a real path makes the row's `flags` and `cwd` say exactly what the session could read. A runner's workspace lives under the home directory in a visible directory, so the workflow's checkout passes. Round 1's haiku reviewer found the first version refused only `/` and the home directory itself; this is the fix.
- **Effect on plan**: none — contained within Step 6.
- **Plan impact**: none
- **Revisit if**: a runner's checkout ever sits at or above `$HOME`, in a hidden directory of it, or inside `$CLAUDE_CONFIG_DIR`.

### Decision (Step 6) — A prompt the CLI could read as a flag or a command is a usage error
- **Encountered**: in Claude Code 2.1.293 `-p` is a boolean (`-p, --print`) and the prompt is the positional `[prompt]` argument (`claude --help`), so a prompt file whose text starts with `-` (a markdown list, say) would be read as a flag, one that starts with `/` as a slash command or skill, and a prompt of one word (`doctor`, `update`) possibly as a subcommand. One argument also carries at most 128 KiB on Linux.
- **Options**: A — refuse each with exit 2 and a message saying why, and refuse any argument over 100 KiB by name; B — prepend a newline to such a prompt; C — pass it through.
- **Chosen**: A — fails closed and visibly, changes no prompt text behind the caller's back, and Step 7 builds every prompt, so a residual tells it to open on a line of text.
- **Effect on plan**: Step 7's prompt builder must not start a prompt with `-` (residual).
- **Plan impact**: minor
- **Revisit if**: the CLI gains a way to pass the prompt that no flag parser reads (stdin is closed by design).

### Decision (Step 6) — A charter must carry a rendered model, an effort and a turn cap
- **Encountered**: the plan builds `--model`, `--effort` and `--max-turns` from the charter but does not say what happens when one is missing.
- **Options**: A — refuse the charter (exit 2) unless `name` is kebab-case, `model` is a model id (`MODEL_ID`) or one of opus, sonnet, haiku, fable, `effort` is one of `EFFORTS` and `maxTurns` a positive integer, all from `bin/validate-shim.mjs`; B — leave the flag out and let the CLI default.
- **Chosen**: A — no session starts uncapped, and an unrendered `{{models.*}}` token (a charter read from `jig/roles/` rather than `.jig/roles/`) fails at once instead of reaching the CLI. Step 3's charters carry all three.
- **Effect on plan**: none — contained within Step 6.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 6) — The scrub reads all of stdout, decoded too, and a refused row keeps only the denied tools' names
- **Encountered**: the plan says `REFUSED` "when the output holds a protected value" in six forms or any 16 characters of it. stdout also carries the CLI's `result` text and `permission_denials` (with each denied tool's input), and the row carries the denials to `--row-out`.
- **Options**: A — search the whole raw stdout and every string and key of the parsed result (so a JSON `\u` escape is read decoded), and on `REFUSED` reduce the row's denials to `{ tool_name }` and drop its `modelUsage`; B — search only `structured_output`.
- **Chosen**: A — a superset of the plan's rule that keeps the row from carrying what the output may not. The forms, for the whole value and for each of its 16-character slices: as is and reversed; base64 and base64url at each of the three byte offsets a longer encoded text can put it at (runs of 8 characters or more, plus the whole encoding with and without padding); hex, matched against the text's hex digits with every other character dropped (so `%xx`, `\x`, `0x`, spaces and any case are read); and, for the whole value, URL-encoding in any case. The text is also searched with whitespace dropped, so wrapped base64 counts. Values of 8 characters or fewer, and unset ones, are not searched. Round 1's opus and haiku reviewers found base64 of halves and slices, wrapped base64, separated hex, lower-case `%xx` and short values at offsets missed by the first version; this covers them.
- **Effect on plan**: none — contained within Step 6.
- **Plan impact**: none
- **Revisit if**: a CLI release prints the session's environment or a token in its normal JSON result (it would refuse every session; A2 would show it).

### Decision (Step 6) — Shapes the plan left open: the row, the dry run, the schema subset, the caps and the process
- **Encountered**: several output shapes, limits and process rules are not fixed by the plan.
- **Options**: A — the choices below; B — the plan's field lists only.
- **Chosen**: A —
  the cost row carries a `reason` after `outcome` and a `cwd` after `flags` (A2 reads why a session failed and what it could read off the row); `flags` drops `-p` and `--agents` with their values, so it keeps no prompt and no charter body while `--allowedTools` still shows the tools; a denial keeps its tool's name and its input when that is JSON of at most 2,000 characters, else a `<N characters, omitted>` note;
  `--dry-run` prints `{ bin, cwd, argv }`, and `--format=json` adds `reason` to `{ verdict, output, row, argv }`; text is the default format;
  the schema is checked against a subset `validate` enforces in full (`type`, `properties`, `required`, `additionalProperties`, `enum`, `const`, string lengths and `pattern`, `items` and their counts, `minimum`/`maximum`), each keyword's value type-checked, with an object at its root; any other keyword is a usage error rather than an unchecked rule;
  `OK` needs a JSON object with `type: "result"`, `subtype: "success"` and an `is_error` that is `false` or absent, read from stdout whatever the exit code, as the plan says;
  `--ceiling-usd` is a plain decimal above 0 and at most 50, through config-check's `checkBudget`, as `factory.budget` is, and is passed on as written; `--timeout-sec` is above 0 and at most 86,400;
  a `--protect` whose variable is unset or holds 8 characters or fewer is a usage error, and the runner warns on stderr when neither `CLAUDE_CODE_OAUTH_TOKEN` nor `ANTHROPIC_API_KEY` is set;
  `$JIG_CLAUDE_BIN`, or `claude`, is looked up in PATH's absolute entries only, so an empty or `.` entry never runs a `claude` from the worker-written checkout; the child gets the `env` `main` was given;
  after the CLI exits, the runner SIGKILLs what is left of its process group and waits at most 2 s for stdout to close; stdout over 4 MiB is `FAILED` and kills the group at once; a signal to the runner (INT, TERM, HUP) or its exit kills the group first; an exception while judging is `FAILED`; a row that cannot be written still prints the verdict and exits 2;
  a binary that cannot start is `FAILED` with its error code, and its row is written.
- **Effect on plan**: Step 7 reads `{ verdict, reason, output, row }` and gives each session its own `--row-out` file, which the runner overwrites (residual).
- **Plan impact**: minor
- **Revisit if**: Step 7 or Step 9 needs the plan's exact row fields.

### Decision (Step 6) — Round 1 findings not taken
- **Encountered**: round 1 raised items this step leaves as they are.
- **Options**: A — leave each, with its reason; B — change the runner for each.
- **Chosen**: A —
  an environment allow-list for the child (haiku): the CLI's needs (auth, proxy, CA, config variables) are not probed, and the plan already keeps the session step's environment to the session token (Step 9); the reach guard keeps `/proc` out of the session's file tools;
  keeping the CLI's stderr for diagnostics (sonnet): stderr is dropped, so nothing the session prints there can reach a log or a row; A2 runs a session by hand when it needs the CLI's own words;
  `--disable-slash-commands` (haiku, sonnet): no probe shows it leaves `--agents` working, and the plan's argv is pinned by the DoD; a leading `/` and a one-word prompt are refused instead, and whether a checkout's skills or commands load under `--restricted` goes to a follow-up residual for A2;
  an upper bound on the charter's `maxTurns` and a bounded scrub cost on a huge stdout (sonnet, haiku): the dollar ceiling bounds the cost, the charters set 40, and stdout over 4 MiB is `FAILED` before the scrub reads it;
  a test of the SIGTERM sent on a timeout apart from the SIGKILL that follows the CLI's exit (sonnet): both end the group, and the SIGKILL 10 s after an ignored SIGTERM, the runner's own signals and the stray grandchild are each tested.
- **Effect on plan**: none.
- **Plan impact**: minor
- **Revisit if**: A2 shows the CLI needs a variable the runner should pass explicitly, or that skills in the checkout load under `--restricted`.

### Decision (Step 6) — Review rounds
- **Encountered**: `bin/session-run.mjs` is 🔴, so round 1 ran three `code-review` tiers in parallel and later rounds one `code-review` at its default model.
- **Options**: A — the rounds below; B — n/a.
- **Chosen**: A —
  round 1, tree `2d75ada`: opus 0 blockers, 4 should-fix; sonnet 0 blockers, 3 should-fix; haiku 1 blocker (the reach guard admitted `/proc`, `/proc/self` and `~/.claude`), 8 should-fix. All were fixed, except the items in "Round 1 findings not taken";
  round 2, tree `99d439e`: `code-review` (default model) returned PASS with 0 blockers and 0 should-fix. It answered "resolved" for the blocker and every should-fix item, and it agreed with each item left. Review ended there.
- **Effect on plan**: none.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 6) — Round 2 nits left as they are
- **Encountered**: round 2's reviewer listed four minor points, none a should-fix item. The 🔴 rules say each is fixed or logged, and after the final round only the plan and the fragments may change.
- **Options**: A — log them; B — change the code and run another round.
- **Chosen**: A —
  "Signal handlers are registered after `spawn()` returns … A signal in that microsecond window would still orphan the CLI": the window is one synchronous call, and the job's own cleanup ends the CLI;
  "the home directory comes from `os.homedir()`, which reads `process.env.HOME`, while `CLAUDE_CONFIG_DIR` and the child's environment come from the injected `env`": this matters only for an in-process caller that passes its own `HOME`, and Step 7 calls the bin as a process;
  "the guard accepts the runner's temp directory itself": Step 9 passes `$RUNNER_TEMP/pin`, never `$RUNNER_TEMP`;
  "The overflow test passes even without the kill … `modelUsage: null` on a REFUSED row is not asserted": both are test gaps, and the code does both.
- **Effect on plan**: none.
- **Plan impact**: none
- **Revisit if**: Step 7 runs sessions in-process, or Step 9 pins inputs straight into `$RUNNER_TEMP`.
