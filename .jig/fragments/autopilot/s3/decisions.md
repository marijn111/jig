### Decision (Step 3) — A misplaced or malformed requires marker is a render error
- **Encountered**: the plan says what a well-formed `# jig:requires <key>` first line does, but not what happens to a `# jig:requires` line anywhere else in a template, or to a first line that starts that way but is malformed (`# jig:requires ci.a extra`).
- **Options**: A — `renderWorkflow` refuses any line that starts `# jig:requires` unless it is a well-formed first line, naming the file and line; B — treat such a line as an ordinary YAML comment and always render the template.
- **Chosen**: A — B would silently install a workflow that its author meant to gate. A follows the existing `renderBlocks` rule that a block marker which is not a whole line is a render error. config-check reads the marker only from line 1 of a `jig/ci` template, using the same exported `REQUIRES_LINE`, so the two bins agree on what counts as a marker.
- **Effect on plan**: none — contained within Step 3. Step 9's template opens with the well-formed line its DoD pins.
- **Plan impact**: minor
- **Revisit if**: a template ever needs the literal text `# jig:requires` on a later line.

### Decision (Step 3) — The marker's key is a separate `requires` field on a token site, not `guard`
- **Encountered**: "tokens inside a marked template count as guarded by the marker's key, as tokens inside an `{{#if}}` block do". A token can sit inside an `{{#if}}` block in a marked template, and a site has only one `guard`.
- **Options**: A — add a `requires` field to every token site after the marker, and have `usedBy` skip a site whose `guard` or `requires` is the key; B — overload `guard` with a list.
- **Chosen**: A — `.guard` has a single reader (`usedBy`), so a new field keeps the existing shape and makes both guards hold at once. The marker site itself is `marker: true` with `requires`, and an unknown key gets its own message, "… open(s) with `# jig:requires <key>`, which is not an adapter config-check knows", under the existing `token` rule. The message avoids the word "require(" because `__tests__/selfContained.test.ts` treats `require(` as a computed load.
- **Effect on plan**: none — contained within Step 3.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 3) — Review rounds
- **Encountered**: the adversarial review this step requires. The step is Medium, and all its files are 🟡/🟢.
- **Options**: A — end on the first quiet clean round; B — run another round for the nits.
- **Chosen**: A — Round 1, tree 975338b32ff14a451643b9784c18f78b463db86f, one `code-review` at its default model: verdict PASS, 0 blockers, 0 should-fix. A nit never starts a round. The four nits are logged here unchanged:
  - "a byte-order mark before the marker, or a near-miss spelling (`# jig:require …`, `# JIG:requires …`, `# jig: requires …`), is not recognised and is not refused either", so the template always renders. Mitigations: the existing YAML parse of every rendered template catches the byte-order-mark case, and Step 9's DoD pins the exact first line.
  - "the file read for `switchedOff` happens outside `add`'s try/catch", so an unreadable template throws a raw `EACCES` that drops the errors gathered so far. The command still exits 2 with the error.
  - "the unknown-key message lists every file that uses the key", including one that only renders `{{config.<key>}}`.
  - "config-check says nothing about a misplaced or malformed marker", while sync-jig refuses it.
- **Effect on plan**: none
- **Plan impact**: minor
- **Revisit if**: a near-miss marker spelling ever reaches a shipped template.
