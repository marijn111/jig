### Decision (Step 5) — A malformed or unreadable changed-files list exits 2, and `--changed-files` stands alone
- **Encountered**: the plan says `plan-from-pr --changed-files` exits 0 for one added plan and "exit 3 otherwise", but not what a list line without a `<status>\t<path>` shape, an unreadable file, or `--changed-files` given with `--branch`, `--body-env`, `--body-file` or `--print-dir` does.
- **Options**: A — exit 2 for all of these, the bin's existing "usage or config error" code, and keep 3 for a well-formed list that is not one added plan; B — exit 3 for everything that is not a hit.
- **Chosen**: A — a malformed list means the workflow that wrote it is broken, which is not the same answer as "this pull request is not plan-only", and the bin already separates "no plan named" (3) from an error (2). Both codes dispatch nothing, so the plan-merged workflow (Step 9) fails closed either way. Mixing `--changed-files` with the body or branch sources would make "first hit wins" ambiguous, so the combination is refused rather than ordered.
- **Effect on plan**: Step 9's workflow can tell a skip (3) from a broken list or an older base without the flag (2); a residual for Step 9 records this.
- **Plan impact**: minor
- **Revisit if**: the plan-merged workflow needs a malformed list to be a silent skip.

### Decision (Step 5) — `__tests__/selfContained.test.ts` changes although the step's Files list omits it
- **Encountered**: the plan gives `ci.autoDispatch` a `DEFAULTS` null, as `ci.awsEnvironment` has. `__tests__/selfContained.test.ts` pins the exact set of `DEFAULTS` keys (`DEFAULT_KEYS`), and it is in the step's own Verification command, so it turns red unless the pin gains the key.
- **Options**: A — add `ci.autoDispatch` to `DEFAULT_KEYS`; B — leave `DEFAULTS` without the key.
- **Chosen**: A — the Objective names the `DEFAULTS` entry explicitly, and the pin exists to make that list a reviewed change.
- **Effect on plan**: none — contained within Step 5.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 5) — Review rounds
- **Encountered**: the adversarial review this step requires. The step is Medium, its files are 🟡/🟢 and none is user-facing, so one `code-review` and no `design-review`.
- **Options**: A — end on the first quiet clean round and log its notes; B — fix the notes and run another round.
- **Chosen**: A — Round 1, tree 33646a011fdee6b6340b763ba1f13073abb603c6, one `code-review` at its default model: verdict PASS, 0 blockers, 0 should-fix. A nit never starts a round. Its three 🟢 notes are logged here unchanged:
  - "the slug pattern accepts names that git refuses as branch names": `x.lock.md`, `a..md` and `a..b.md` pass `SLUG` but `anvil/x.lock`, `anvil/a.` and `anvil/a..b` fail `git check-ref-format`. The plan pins "matches SLUG", so the check stays as written; it is carried to Step 9 as a residual.
  - "`added\tdocs/plans/x.md/` exits 0 and prints `docs/plans/x.md/`", because `path.posix.basename` and `dirname` drop a trailing slash. The files API never reports such a path.
  - "no command-line test passes `--config` together with `--changed-files`" (only `planFromChanges` is tested with it; the reviewer probed the command line and got `specs/y.md`, exit 0), and the combination test leaves out `--body-env` (the reviewer probed it: exit 2).
- **Effect on plan**: none — contained within Step 5.
- **Plan impact**: minor
- **Revisit if**: a plan file name that is not a valid branch name ever reaches the plan-merged workflow.
