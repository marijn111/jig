### Decision (Step 1) — The repeated-letter check runs before the see: check
- **Encountered**: the plan places the repeated-letter refusal "after the open-question check" but does not order it against the `see:` check, and an entry can fail both.
- **Options**: A — check the letters first, right after the open-question check; B — check the link first.
- **Chosen**: A — it is the literal reading of the plan ("after the open-question check"), and a malformed options list is the more basic shape fault; either way the fragment is refused and reaches a person.
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: none
- **Revisit if**: a reader needs every problem of an entry reported at once.

### Decision (Step 1) — Review rounds and the logged nits
- **Encountered**: the adversarial review of Step 1 (Medium, no 🔴 file).
- **Options**: A — end on the first quiet clean round and log its nits; B — fix the nits and run another round.
- **Chosen**: A — round 1 (tree d1dc434c9a397dec27b7397239e267a5f2d77ec5, `code-review` at its default model) returned PASS with 0 blockers and 0 should-fix, which is a quiet clean round, and a nit never starts a round. Its two nits, quoted: (1) "Test gap: no neighbouring-entry case (`__tests__/fragmentGuards.test.ts`). The new file never puts a link-less entry next to a linked one." Three wrong slices pass the new file, though `escalationSee.test.ts:139-143` catches all three. (2) "The CHANGELOG understates what now refuses … It doesn't say that a `· see:` in question or option text is now also read and checked, so a fragment that used to fold can now stop the run." The README paragraph does cover that case. Both are carried as follow-up residuals.
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: minor
- **Revisit if**: n/a
