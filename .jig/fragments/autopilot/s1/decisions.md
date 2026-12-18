### Decision (Step 1) — The report's JSON question carries `kind: null` when the entry has none
- **Encountered**: the plan says the JSON `question` object "gains `kind`" but not what it holds for an entry written without one (every entry folded before this release).
- **Options**: A — `kind: null`, so the object always has the same keys; B — leave the key out, as `parseEntryText` does.
- **Chosen**: A — the report's JSON is read by workflow steps, and a fixed shape is what its other fields already give (`default` and `consequence` are always present). `parseEntryText` keeps the key absent, as the plan and its DoD value line require.
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: none
- **Revisit if**: a consumer needs to tell "no kind" from "kind unknown".

### Decision (Step 1) — A `see:` followed by an unknown `kind:` is not read as `see:`
- **Encountered**: the plan adds `kind` to `see`'s free-text guard so `· see: x · kind: question` still yields both. For `· see: x · kind: bogus` the kind is refused, so the guard also refuses `see`, and the whole tail stays in `consequence`.
- **Options**: A — keep the plain guard (any ` · kind: ` after `see:` refuses it); B — refuse `see` only when the `kind:` after it holds a known value.
- **Chosen**: A — it is the plan's wording, and the line it changes was malformed before too (`see` read as `x · kind: bogus`, which `seePathProblem` already refused at the fold).
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: none
- **Revisit if**: a worker's malformed `see:` should be reported as a path problem rather than kept in the consequence.

### Decision (Step 1) — Adversarial review: one quiet clean round
- **Encountered**: the review rounds for Step 1 (Medium, no 🔴 file).
- **Options**: A — end on the first quiet clean round and log its minor points; B — fix the minor points and run another round.
- **Chosen**: A — round 1 (tree e39f01ab, `code-review` at its default model) returned PASS with 0 blockers and 0 should-fix. Its two prose notes are logged here: "Seven call sites have no test of their kind … Sites 459, 494, 503, 520, 539, 553 and 576" (the reviewer checked them by reading the code; carried to Step 8 as a residual for the conflict ones), and "`escalationFragment`'s comment still lists `{ question, options, fallback, consequence }`, without `kind?` (and `see?`, which was already missing)" (bin/integrate.mjs:252, a doc nit).
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: minor
- **Revisit if**: a later step relies on the kind of one of those untested call sites.
