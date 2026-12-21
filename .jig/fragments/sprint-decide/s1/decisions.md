### Decision (Step 1) — A factory section holding only uiPaths is refused as partial
- **Encountered**: the plan's all-or-none rule names five keys and says `uiPaths` "may be absent", but not whether `uiPaths` alone, with none of the five, is a valid section.
- **Options**: A — refuse it as partial, naming the five it lacks; B — accept it, since it sets none of the five.
- **Chosen**: A — `uiPaths` only selects the designer for a card the factory answers, so with no factory it is dead config that suggests a factory exists; refusing it matches the rule's intent ("a project without one sets none"). A `uiPaths: null` with its reason still counts as not set.
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: none
- **Revisit if**: a project needs uiPaths before it switches the factory on.

### Decision (Step 1) — A non-object factory section is an error, and the schema mirrors all-or-none
- **Encountered**: config-check only warns on an unknown top-level key, so `"factory": "on"` would pass with a warning; and the plan did not say whether the schema expresses the all-or-none rule.
- **Options**: A — config-check refuses a `factory` that is not an object (rule `shape`), and the schema carries `dependentRequired` between the five (and from `uiPaths` to the five), as `guard.sandbox` does for its paired fields; B — leave both to the adapter checks alone.
- **Chosen**: A — the schema already refuses a non-object section, so config-check agreeing with it is the safe side; `dependentRequired` gives editors the partial-section error. The schema counts a key set to null as present, so the two diverge both ways: a lone `"policy": null` draws an editor warning that config-check, the authority, does not raise; and all five keys present with one of them null (with its reason) passes the schema, while config-check refuses it as partial.
- **Effect on plan**: none — contained within Step 1.
- **Plan impact**: none
- **Revisit if**: an editor's warning on a null-only factory section confuses an adopter.

### Decision (Step 1) — Adversarial review: one quiet clean round
- **Encountered**: the step's review, as the headless protocol requires.
- **Options**: A — end on a quiet clean round and log its nits; B — change the code for the nits, which would take another round.
- **Chosen**: A — round 1, tree `b20cdc8473f0c63e8f38171809a8b915ed3fc406`, `code-review` (default model): PASS, 0 blockers, 0 should-fix, 3 nits. Nit 1, "Decision 2 misses a second schema/config-check divergence", is fixed in this fragment by rewording it. Nit 2, "`regexProblems` repeats the `regexList` check … two copies can drift apart", is left as it is: `regexProblems` compiles with the `i` flag that the never-delegate rules are matched with, and it prefixes each message with the field name, so it differs on purpose from the `regexList` case. Nit 3, "`factory.log` accepts directories that later steps treat as off-limits" (`.git`, `.jig/…`, `jig/…`, the plan and memory directories), is the plain `path` type Step 1 asks for; it is carried to Step 5 as a residual.
- **Effect on plan**: none — contained within Step 1, with one residual for Step 5.
- **Plan impact**: minor
- **Revisit if**: n/a
