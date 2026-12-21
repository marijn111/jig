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

### Decision (Step 2) — A person's `card:` selector is read leniently, and a card named anywhere else is refused
- **Encountered**: the first attempt's review kept finding near-miss forms of a person's `card:<sel>` that fell through to the step's other open question, which the plan forbids ("never falls through to another entry"). The step stopped on an escalation, and the human chose A, "keep it, and re-run Step 2 from this branch so a fresh review round checks it" (the plan's `### Decision (Step 2) — Human:` entry). This session's review then found more forms, listed in the review entry below.
- **Options**: A — keep the ratified rule and close each class of near miss it misses; B — the strict selector the human did not choose.
- **Chosen**: A, as the human decided. The rule as built:
  - **A leading selector.** When the note opens with the word `card`, in any case, after any quotes, backticks, brackets or `*`, it is read as a selector, with or without a colon (ASCII or full-width) and with any space or line break after it.
  - **Refused forms.** A note is refused, listing the step's selectors, when:
    - a second card is named after the selector;
    - it opens with a selector written in look-alike characters;
    - it has no leading selector but holds `card:`, a selector-shaped token (`<8 hex>-<any digits>`) or a look-alike of one;
    - it has no leading selector but holds a run within two edits of one of the step's selectors.
  - **How the text is read.** Every check reads the text NFKC-folded, with default-ignorable and format characters dropped and every dash made `-`. The near-match drops everything but ASCII letters and digits, so a look-alike, missing or extra character in a selector still names it.
  - **The rest of the comment.** With no leading selector, a card named anywhere in the rest of the `--comment` (a line above `/decide`, a quote-reply, a second `/decide` line) is refused too.
  - **Accepted costs.** A note that opens with the word "card" ("Card games …") is refused and must be reworded. So is one that holds a token like "build 20261221-1", or the first 7 characters of one of the step's selectors (a short hash that names the card). The round-4 reviewer measured about 1 in 800 comments that paste a 40-line CI log with no selector being refused; starting the note with `card:<sel>` gets past that.
  - **Safe echo.** A refusal echoes a selector only when it is letters, digits and `-`, so a crafted selector cannot put a mention or a link into the relay's comment.
- **Effect on plan**: Step 8's comment should tell a person to start the note with `card:<sel>` (residual to Step 8). Step 10's relay already passes the whole comment through `--comment`, which now also feeds the outside-the-note check.
- **Plan impact**: minor
- **Revisit if**: people need to open a note with the word "card", or to name a card in the body of one.

### Decision (Step 2) — decide() takes the whole comment as `comment`
- **Encountered**: in round 1 the opus reviewer showed that a `card:<sel>` written outside the note was dropped: on a line above `/decide`, in a quote-reply of the agent's comment, or after a second `/decide` line. The answer then went to the step's first open entry. `decide()` only saw the note.
- **Options**: A — give `decide()` an optional `comment`, the whole comment the note came from, checked when the note has no leading selector; `main()` passes it on the `--comment` path; B — check the comment in `main()` after `decide()` returns, outside the function every caller trusts.
- **Chosen**: A — one place decides which entry an answer acts on, and an in-process caller with a comment gets the same check. The option is additive: a caller that passes no `comment` gets the old behaviour.
- **Effect on plan**: none — contained within Step 2.
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 2) — Review rounds
- **Encountered**: the step holds a 🔴 file (`bin/decide.mjs`), so round 1 runs three `code-review` tiers and each later round one `code-review` at its default model. This is the retry the human asked for, so its round 1 reviewed the whole Step 2 diff afresh.
- **Options**: n/a — this entry logs the rounds.
- **Chosen**: the first attempt (trees e675557, f7ee5de, 2ee7539) stopped without converging; see the plan's escalation. This session:
  - **Round 1** (tree 66f4709):
    - opus: CHANGES_REQUESTED, 0 blockers, 2 should-fix (a selector outside the note was dropped; the rest of the note after a selector was not checked).
    - sonnet: PASS, 0 blockers, 0 should-fix, 5 nits.
    - haiku: CHANGES_REQUESTED, 2 blockers (the rest of the note was not checked; detection was ASCII-only, so full-width and zero-width forms fell through), 1 should-fix (the tests covered neither).
    - All fixed, along with these nits: non-string reasoning or objection is refused, a test covers main()'s plan restore when the record write fails (a mutation showed it bites), and the header lists `overruled`.
  - **Round 2** (tree 6dc50a5): 1 blocker, "not resolved" for the ASCII-only blocker (non-`Cf` invisible characters and dashes outside the list still fell through), and 1 should-fix (the look-alike rule refused ordinary non-Latin words such as "проверка-2"). The other round-1 items were resolved. Both fixed.
  - **Round 3** (tree 1267508): round 2's items resolved. 1 new blocker: a non-ASCII digit in the ordinal fell through. Fixed by taking any `\p{Nd}` digit and by matching the step's selectors within two edits, which closes look-alike, missing and extra characters as a class.
  - **Round 4** (tree ddfb002): PASS, 0 blockers, 0 should-fix, 3 nits, logged below. No blocker was answered "not resolved" in two consecutive rounds.
- **Effect on plan**: none — contained within Step 2.
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 2) — Review nits left as they are
- **Encountered**: nits from this session's rounds that the final round did not fix.
- **Options**: A — log them; B — change the code, which would need another round.
- **Chosen**: A. None of them is a correctness or shipped-experience risk:
  - Round-4 reviewer, "Changes of 3 or more still get through": three Cyrillic look-alikes with no `-`, or `lfecBef6-l`, still reach the first open entry. No ordinary typing produces them, and widening further would refuse ordinary non-Latin notes.
  - Round-4 reviewer, "A pasted log is sometimes refused": this is the accepted cost, and a leading `card:<sel>` gets past it.
  - Round-4 reviewer, "The written descriptions lag the code": `bin/decide.mjs`'s header does not mention the two-edit tolerance. The selector decision above does.
  - Round-1 opus, "`--log` is checked on every answer, not only on overrules": a `--log` that is a symlink out of the root makes a plain answer exit 2. That fails safe; carried to Step 10.
  - Round-1 haiku: "the code writes the human status straight over the agent's status and relaxes the post-check … rather than reopening". The output is the same as reopening first, and the post-check still confirms the named entry carries the new status.
  - Round-1 haiku: an agent status the parser cannot read is refused as "already closed … by a human". Only `decide()` writes agent statuses, in the parsed shape.
  - Round-1 sonnet: `decide()` returns the record for `main()` to write rather than writing it. Logged in the first entry of this fragment.
- **Effect on plan**: one residual to Step 10.
- **Plan impact**: none
- **Revisit if**: a person reports a refused note that named no card, or a selector typed in look-alike characters reaches another entry.
