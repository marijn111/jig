### Decision (Step 2) — decide() reads the overrule's record and main() writes it after the plan
- **Encountered**: the plan gives `decide()` the `log` and `plan` parameters and has an overrule rewrite `<log>/<cardId>.json`, but `decide()` is the pure core and the CLI writes the plan in `main()`. In round 1, a reviewer (haiku) objected to the first version, which wrote the record inside `decide()` before the plan.
- **Options**: A — `decide()` reads and checks the record and returns its path and new body (`record`, `recordText`), and `main()` writes the plan first, then the record through a temporary file and a rename; B — `decide()` writes the record itself, before `main()` writes the plan; C — only `main()` knows about records.
- **Chosen**: A — it keeps the plan's parameters on `decide()`, keeps `decide()` free of writes, and orders the writes so a plan that failed to write never sits beside a record that says `overruled`. The record is read with `lstat` and refused when it is not a regular file, so a planted symlink cannot redirect the write. A record that cannot be parsed, or holds no JSON object, makes the run exit 2, naming the file, before anything is written. A missing record reports `record: null`, as the plan says. `agentDecision.test.ts` pins each of these.
- **Effect on plan**: Step 10's relay calls `decide.mjs --log <dir>` and reads `record`, a path relative to `--root`, from the JSON report; it must stage that file as well as the plan (residual to Step 10). An in-process caller that passes `log` writes `recordText` itself, with the exported `writeRecord`.
- **Plan impact**: minor
- **Revisit if**: a caller needs `decide()` to write the record itself.

### Decision (Step 2) — Which entries count as "agent-closed and not yet overruled"
- **Encountered**: the plan says a person's `/decide` without a selector, on a step with no open entry, overrules "the step's one agent-closed entry that no `Overrules` line names yet".
- **Options**: A — an entry whose status still reads `decided <L> by agent:<role> (<date>)`; B — also scan the Decisions chapter for `Overrules` lines that name the entry.
- **Chosen**: A — an overrule reopens the entry and closes it again with the person's status, and an agent answer on a closed entry is refused. So an entry whose status still names an agent has never been overruled, and A reads the same set as B with less parsing.
- **Effect on plan**: none — contained within Step 2.
- **Plan impact**: none
- **Revisit if**: anything other than `decide()` starts rewriting an escalation's status.

### Decision (Step 2) — An agent answer with no reasoning, or a malformed review, is refused
- **Encountered**: the plan lists the agent record's lines, including `Reasoning` and one `Review` line per review, but does not say what happens when the reasoning is empty or a review has no valid role or verdict.
- **Options**: A — refuse (`refused: true`): no reasoning after `oneLine` and `inert`, a review whose role does not match `^[a-z][a-z-]*$`, or a verdict other than `pass` or `object`; B — record whatever came in, writing an empty `Reasoning` line.
- **Chosen**: A — this fails closed on the path that writes a record every reader trusts, and Step 8's `agent-record.mjs` validates the bundle before it calls `decide()` anyway. An `object` review with an empty objection is written as `<role>: object`.
- **Effect on plan**: Step 8 must pass non-empty reasoning and well-formed reviews; it validates them already, per decision 2.
- **Plan impact**: minor
- **Revisit if**: the PM is allowed to answer without reasoning.

### Decision (Step 2) — Which keys decide.mjs's JSON report carries
- **Encountered**: the plan says the report "gains `overruled: true` (`false` otherwise) and `overrules: {…}`", and `record` with `--log`.
- **Options**: A — `overruled` always; `overrules` only on an overrule; `record` only on an overrule run with `--log`; B — every key always, null when it does not apply.
- **Chosen**: A — an ordinary answer's report gains one key, and `report.test.ts`'s exact pin adds only `overruled: false`. The relay (Step 10) tests `overruled` first.
- **Effect on plan**: none — Step 10 reads `overruled`, then `overrules` and `record`.
- **Plan impact**: none
- **Revisit if**: a reader wants every key present.

### Decision (Step 2) — planFacts' decisions carry `actor` in place of `human`
- **Encountered**: the plan gives each decision `actor`. The old `human` boolean was read only by `renderPr`.
- **Options**: A — replace `human` with `actor`; B — keep both.
- **Chosen**: A — no other reader exists (checked with grep over `bin/` and `__tests__/`), and two fields that say the same thing could drift apart.
- **Effect on plan**: none — contained within Step 2.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 2) — A person's `card:` selector is read leniently, and a near miss is refused
- **Encountered**: in round 1, the opus and sonnet reviewers showed that `Card:<sel>`, `` `card:<sel>` `` and `(card:<sel>)` were not read as selectors, and the haiku reviewer that `fine card:<sel>` was not either. In round 2, the reviewer showed the same for `card: <sel>` and a bare `card:`. Each answer then went to the step's first open entry, which the plan forbids ("never falls through to another entry").
- **Options**: A — when the note opens with the word `card`, in any case, after any quotes, backticks, brackets or `*`, read it as a selector attempt, with or without a colon (an ASCII or full-width one) and any space or line break after it; the next word, with trailing punctuation stripped, is the selector. Refuse an empty or unknown selector, and refuse a note that opens any other way but holds `card:` or a selector-shaped token (`<8 hex>-<n>`); B — accept only an exact `card:<sel>` first word and refuse everything else that holds `card:`.
- **Chosen**: A — a phone capitalises the first word of a line, a person retyping the selector may put a space after the colon, and the agent's comment prints the selector in a code span that a person may copy with its backticks. Every other near miss is refused, listing the step's selectors, so none falls through. After round 3 the rule is wider still: any note that opens otherwise but holds a selector-shaped token, or one of the step's own selectors anywhere (`card1fec8ef6-1` included), is refused. The cost is that a note opening with the word "card" (as in "Card games …"), or holding a token shaped like `<8 hex>-<n>` (as in "build 20261221-1"), is refused and must be reworded. A refusal echoes a selector only when it is made of letters, digits and `-` (otherwise it reads "the card: selector given"), so a crafted selector cannot put a mention or a link into the relay's "Not recorded" comment.
- **Effect on plan**: none — contained within Step 2. Step 8's comment can print the selector as `` `card:<sel>` ``.
- **Plan impact**: minor
- **Revisit if**: people need to open a note with the word "card", or to write `card:` in the body of one.

### Decision (Step 2) — Review rounds, and why review stopped
- **Encountered**: the step holds a 🔴 file (`bin/decide.mjs`), so round 1 ran three `code-review` tiers, and each later round one `code-review` at its default model.
- **Options**: n/a — this entry logs the rounds.
- **Chosen**: round 1 (tree e675557): opus 1 blocker and 1 should-fix, sonnet 0 and 2, haiku 1 and 2. They were a wrapped agent-closed entry losing the lines after it on an overrule, a near-miss `card:` selector falling through, the record written before the plan, and `fine card:<sel>` falling through; all fixed. Round 2 (tree f7ee5de): 1 blocker (`card: <sel>` and a bare `card:` fell through), plus minor notes; all fixed. Round 3 (tree 2ee7539): 1 blocker (`card<sel>` glued fell through). The reviewer answered "not resolved" for the round-1 near-miss item in rounds 2 and 3, which is the protocol's non-convergence rule, so the step stops here on an escalation. The round-3 fix (refusing any note that holds one of the step's selectors, plus a lookbehind for a selector glued to `card`) and round 3's minor notes (`--log` containment by `path.relative`, `writeRecord` closing and removing its temporary file on any failure) are on the branch, unreviewed, for the retry to review.
- **Effect on plan**: Step 2 is blocked on the escalation; the retry starts from this branch.
- **Plan impact**: notable
- **Revisit if**: n/a
