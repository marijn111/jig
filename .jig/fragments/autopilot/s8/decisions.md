### Decision (Step 8) — The additions check refuses more than the plan lists, never less
- **Encountered**: the plan lists the path checks (stage-1 blob, regular non-binary file of one mode, not protected, not under `MEMORY_DIR_REFUSED`, not generated, not the plan, not JSON, not a lockfile, ADDITIONS) but not how "non-binary" is decided, whether the base's mode counts, or what a conflict with no conflict block in `git merge-file` classes as.
- **Options**: A — read the plan literally (NUL check only, ours and theirs modes only, zero blocks counts as ADDITIONS); B — refuse anything the union could damage or that the project marked as never auto-merged.
- **Chosen**: B. `additionsResolution` (`bin/integrate.mjs`) also requires all three stages to share one regular mode and each blob to be valid UTF-8 with no NUL byte; it classes the raw bytes, so a byte-order mark on one side only is a change to line 1. The path's `merge` attribute must be unspecified, set or `text` both in the tree the merge read (`attrSourceArgs`) and in HEAD, so `binary`, `-merge`, `merge=lfs` and any custom driver escalate even when integrate runs without `--merge-base`. Every basename ending in `.lock`, plus `go.sum` and `bun.lockb`, counts as a lockfile beside the plan's four. The plan path is compared normalized. Any error while checking (a temporary file that cannot be written, say) means no union, and a stopped merge that `git merge --abort` cannot undo is reset to HEAD or stops integrate. `isGenerated` is checked on all three sides, not only the base. `conflict-class.mjs` prints OTHER when `git merge-file` finds no conflict block, because then git's merge and `merge-file` disagree about the file. Its `--base` is optional: an absent one means add/add, so OTHER. Lines are compared trimmed, across every block of the file (a line both sides add in different blocks is refused too), and "a letter or digit" is Unicode (`\p{L}`, `\p{N}`). Every extra check only turns a union into today's escalation.
- **Effect on plan**: none — contained within Step 8; the escalation path is unchanged.
- **Plan impact**: minor
- **Revisit if**: a real additions-only conflict escalates because of one of the extra checks and a person would have accepted the union.

### Decision (Step 8) — The union written is the one classified, not `git merge-file --union`
- **Encountered**: the plan says to resolve each path "with the `git merge-file --union` path `unionResolve` already uses". Review round 1 (all three tiers) showed that `--union` merges at git's ZEALOUS_ALNUM level while the `--diff3` classification runs at EAGER. The union then fuses blocks 3 or fewer lines apart and duplicates the base lines between them, and writes a shared `});` or blank line once. Those are silent wrong merges of conflicts the classifier had passed.
- **Options**: A — keep `merge-file --union`, as the plan says; B — run `merge-file --union --diff3`, which happens to share the classifier's level; C — write the union `conflict-class.mjs` builds from the very blocks it classed (each block's ours lines, then its theirs lines, everything else as the diff3 output left it), staged through the same index path `unionResolve` ends in (`stageText`).
- **Chosen**: C. It makes "what was classed" and "what is written" one computation, so no git level or config can split them. `unionResolve` keeps `--union` for the memory union, unchanged.
- **Effect on plan**: the merged text differs from the plan's literal mechanism in the cases above, where it is now correct. Nothing else changes.
- **Plan impact**: minor
- **Revisit if**: a project wants a union to share the identical trailing lines both sides add (today it keeps both copies, as each side wrote them).

### Decision (Step 8) — Shape of a resolved step's record and the merge commit
- **Encountered**: the plan says to record `resolved: "additions"` "and the paths" on the step and in the run's notes, and to name the paths in the merge message, without naming the field or the wording.
- **Options**: A — `paths` (the field a conflict step already uses for its paths), with `union` kept for memory-unioned paths only; B — a new field such as `additions`.
- **Chosen**: A. A merged step now reads `{ step, status: "merged", union?, resolved: "additions", paths }`. `union` lists only the paths the memory union resolved and is left out when there are none. The note reads `Step <N>'s additions-only conflicts in <paths> were union-merged`. The merge commit's body is `Union-merged the additions-only conflicts in <paths>.` A conflict step's record is unchanged (`step`, `status`, `paths`, `reason`).
- **Effect on plan**: Step 11's README text can quote these shapes.
- **Plan impact**: minor
- **Revisit if**: the report or metrics start reading `paths` on merged steps and need the two meanings kept apart.

### Decision (Step 8) — Two of the memoryUnion cases change, not three
- **Encountered**: the plan says three `__tests__/memoryUnion.test.ts` cases (`:458-493`) append to `.claude/memory/area.md` and would now class ADDITIONS. Only two failed: "unions only reviewer memory … no merge base" and "unions nothing more when the merge base turns the union off …". The third in that range still unions the file through the memory union, which runs first.
- **Options**: A — change only the two cases that now union as additions; B — change all three.
- **Chosen**: A. Each changed worker now rewrites the `- base` line, so the conflict stays real. A new case, "with the memory union off, still unions a memory file both workers only appended to, as additions", shows the additions union taking such a file.
- **Effect on plan**: none — contained within Step 8.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 8) — Review rounds
- **Encountered**: Step 8 touches two 🔴 files (`bin/conflict-class.mjs`, `bin/integrate.mjs`), so round 1 ran three `code-review` tiers in parallel, and each later round ran one `code-review` at its default model.
- **Options**: n/a (the headless review protocol).
- **Chosen**: two rounds.
  - **Round 1**, tree `43e34d88e87cb5688d9c6ed587ff5d0b490fe80e`:
    - opus: CHANGES_REQUESTED, 1 blocker, 2 should-fix.
    - sonnet: CHANGES_REQUESTED, 2 blockers, 2 should-fix.
    - haiku: CHANGES_REQUESTED, 1 blocker, 2 should-fix.
    - The blockers: the `--union` write disagreed with the `--diff3` classification, and a stripped BOM let a line-1 change class as ADDITIONS.
    - All were fixed, along with every should-fix: exact-output tests, attributes read from HEAD too, a cross-block shared line, and fail-closed errors and abort. See the decisions above.
  - **Round 2**, tree `08da45d8cebb92f1b09b4ddaab3def753f45d57c`: `code-review` (default model) returned PASS, 0 blockers, 0 should-fix, and "resolved" for all nine round-1 items. Its one nit is logged here and not fixed: "`stageText` (`git checkout -- file`) reads the path as a pathspec … for a file named `:notes.md` with a `notes.md` beside it, the probe committed the correct union but checked out `notes.md` instead … Fix: `git(root, ["--literal-pathspecs", "checkout", "--", file])`". The commit is right, and integrate's fold commit resets the worktree to it (`commitText`), so only a later merge in the same run could trip on the stale file. It is carried as a follow-up residual.
  - Also logged, not fixed: the memory union's own `--union` fusing, which predates this step (follow-up residual), and same-key unions in YAML (Step 11 residual).
- **Effect on plan**: none — contained within Step 8.
- **Plan impact**: none
- **Revisit if**: n/a
