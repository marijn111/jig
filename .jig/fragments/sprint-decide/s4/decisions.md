### Decision (Step 4) — How each regex list is matched, by case
- **Encountered**: Step 1's residual asks `classify` to compile `factory.neverDelegate` the way config-check does (flag `i`), and leaves the case of `questionPaths` and `uiPaths` to Step 4.
- **Options**: A — never-delegated paths and keywords with `i`, `questionPaths` case-sensitive, `uiPaths` with `i`; B — all three with `i`; C — all three case-sensitive.
- **Chosen**: A — each choice fails toward a person or more review. A case-sensitive `questionPaths` delegates `Docs/a.md` only when the project's regex says so, and `i` on `uiPaths` brings the designer in more often, never less. Never-delegated keywords are also matched against the text NFKC-folded with invisible characters dropped, so `in​voice` still matches `invoice`.
- **Effect on plan**: none — contained within Step 4. `README.md` (Step 12) should say which lists ignore case.
- **Plan impact**: minor
- **Revisit if**: a project needs a case-insensitive question area.

### Decision (Step 4) — A text the rules cannot read is never delegable, and a split stem is read joined
- **Encountered**: the plan lists `handsOrWait`'s stems and phrases over "a run of letters", and matches never-delegated keywords and paths against a card's text. It does not say how invisible, full-width or look-alike characters are read. It names `edit`, `change`, `amend`, `rewrite` or `update` followed by `the plan`, and `delete` followed by a token holding a `/`.
- **Options**: A — treat a text holding an invisible character (`\p{Cf}`, `\p{DI}`) or a letter, mark, digit, symbol or space outside ASCII as unreadable: `handsOrWait` is true for such an option, and `classify` gives `unclassified` to a card whose question, options, consequence or paths hold one (after the never-delegated, linked, referred and capped checks). Also read every `handsOrWait` rule, and every never-delegated keyword, a second time on the text with a word's inner punctuation removed (`re-try`, `re-write the plan`, `b-y hand`, `in-voice`; once more keeping `/`, so `de-lete anvil/x` is still a delete of a branch), and the plan-edit and delete rules by stem (`edit`, `chang`, `amend`, `rewrit`, `rewrot`, `updat` followed later by any word starting `plan`; `delet` followed later by a path holding a `/`, read through `textPaths`). B — fold the text (NFKC, invisible characters dropped) and read it. C — read the ASCII words of the raw text exactly as listed.
- **Chosen**: A — B was this step's first version. Round 1's review of the first attempt showed that dropping an invisible character glues two words (`then\u200bpush` reads `thenpush`), that NFKC leaves Cyrillic look-alikes (`іnvoice`) alone, and that full-width glue defeats a `\b` keyword. C lets `mer\u200bge` through. Round 2 showed that a stem split by `-` or a hair space, and a keyword split by `-`, `.` or `·`, still passed; A reads them joined. Round 3 showed that a phrase or a plan edit chained with punctuation between its words (`b-y-hand`, `re-write-the-plan`) still passes. The first attempt then read those rules on the text's letters alone, which refused innocent options such as "update the explanation"; the owner chose on 2026-12-22 to drop that reading and leave such chained spellings to the reviewer agents, as the plan's risk "An out-of-reach option the lists miss" accepts (`### Decision (Step 4) — Human:`). This attempt drops it, and `card.test.ts` pins that "update the explanation" is pickable. The costs of A are that a card in a language with accents, or with an emoji in its text, goes to a person, and only punctuation outside ASCII (`—`, `’`, `…`) is read as usual. Keywords are still also matched against the folded text first, so `in\u200bvoice` gets the rule's own class. The stem forms of the plan-edit and delete rules are a superset of the plan's wording ("apply the changes to the plans"). Each refusal only costs an agent answer.
- **Effect on plan**: none — contained within Step 4. Step 5's guidance tells workers to word options plainly.
- **Plan impact**: minor
- **Revisit if**: workers write escalations in a language other than English, or a chained spelling slips past the reviewer agents.

### Decision (Step 4) — Option B is read as dropping only the letters-only reading
- **Encountered**: the owner's answer B says "drop the letters-only reading, leave split spellings to the reviewer agents". The first attempt held two readings of split spellings: the joined reading (a word's inner punctuation removed, rounds 1 and 2, which every reviewer of round 3 saw resolved) and the letters-only reading (the `by hand`, `pull request` and plan-edit rules on the text's letters run together, added after round 3, unreviewed).
- **Options**: A — drop only the letters-only reading (`FLAT_RULES`), keeping the joined reading; B — also drop the joined reading, so no split spelling is read.
- **Chosen**: A — the answer names the letters-only reading, the joined reading refuses no innocent option the escalation named, and every refusal only sends a card to a person. The chained spellings the letters-only reading caught (`b-y-hand`, `pu-ll-request`, `re-write-the-plan`) now pass, as the answer accepts.
- **Effect on plan**: none — contained within Step 4.
- **Plan impact**: minor
- **Revisit if**: the owner meant every split spelling to be left to the reviewer agents.

### Decision (Step 4) — A card's paths include normalised forms and Files spans filePaths skips
- **Encountered**: round 1's review showed that `./outreach/x.md`, `/outreach/x.md` and `docs/../outreach/x.md` in a card's text escaped a `^outreach/` rule, a full-width `／` split a path, and a Files entry such as `` `Makefile` `` never became a path, because `filePaths` keeps only spans holding a `/` or a `.`.
- **Options**: A — `textPaths` also reads the NFKC-folded text, and also reads it with `\` as `/`, and adds the normalised forms of each path with a `/` (leading `./` and `/` dropped, `path.posix.normalize`, then any leading `../` dropped) beside the token as written; a step's paths add every top-level Files code span `filePaths` skips, and pass through the same forms; B — keep the plan's literal readers.
- **Chosen**: A — every added path can only match a never-delegated rule or fail a question area, so a card only becomes harder to delegate. The DoD line's `textPaths` output is unchanged, since none of its tokens has another form. `textPaths` is not run over the Files text, where `docs/{a,b}.md` would yield `docs/` and `.md`.
- **Effect on plan**: none — contained within Step 4.
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 4) — A letter that names two options is never pickable
- **Encountered**: round 1's review (sonnet) showed that a worker's fragment can give two options the same letter, and that `decide()` records the first. A card with `A — wait for the owner; A — keep the parser strict` was delegable on `A`, and the answer recorded the hands option.
- **Options**: A — `pickable` never lists a letter that names more than one option; B — list it when every option with that letter passes.
- **Chosen**: A — it is the simpler rule, and the PM never sees two texts under one letter. Refusing duplicate letters in `decide()` or integrate's fold is outside Step 4's files and is carried as a residual.
- **Effect on plan**: a follow-up residual (integrate's fold could refuse a fragment whose entry repeats a letter); Step 5 ran without it.
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 4) — What counts as an option's first word
- **Encountered**: `branchLocal` takes "the text's first word"; the plan does not say how punctuation next to it is read.
- **Options**: A — the leading run of ASCII letters, after trimming, when it is not followed by a letter, digit, `_`, `.`, `/`, `'` or `-`; B — the first whitespace-separated token with punctuation stripped.
- **Chosen**: A — `keep, as before` and `Fix: …` still count, while `fix-up`, `keep/drop`, `` `keep` `` and an option opening with an invisible or full-width character fail closed to a person.
- **Effect on plan**: none — contained within Step 4.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 4) — classify honours only `infra` from `delegable.kinds`
- **Encountered**: config-check refuses any delegable kind but `infra`, but `classify` also takes rules from callers that did not run config-check.
- **Options**: A — read `kinds` through the list `["infra"]`, so a `question`, `conflict` or `dod-red` there delegates nothing; B — trust `kinds` as given.
- **Chosen**: A — under B, a `question` in `kinds` would delegate a question without the path rule, which decision 11 forbids.
- **Effect on plan**: none — contained within Step 4.
- **Plan impact**: none
- **Revisit if**: a later release delegates another kind; config-check and `card.mjs` then change together.

### Decision (Step 4) — card.mjs refuses a config it cannot read safely
- **Encountered**: the plan says the CLI exits 2 "on a read or config error", but not what a config error is. `readConfigFile` returns `{}` for a missing file.
- **Options**: A — exit 2 when the config file is missing or not a JSON object, or when the factory section is not an object. Also exit 2 when it sets some of its keys without all five required ones (`uiPaths` counted, as config-check counts it), when `factory.log` is not a normalised relative path (config-check's `SAFE_PATH` and `isNormal`), or when a rule, `delegable` or `uiPaths` fails config-check's own checks (`checkDelegationRules`, `checkDelegable`, a regex compile). A config with no factory section prints every card as not delegable. An empty option value, a `--log` that resolves to `--root` itself, and a `--log` path whose parent is not a directory are errors; only a missing log directory holds no record. `--log` defaults to the config's `factory.log`, and `--config`, like `--plan` and `--log`, is relative to `--root` (round 1's review: leaving `--log` out silently turned the referred check off, and a relative `--config` read the caller's directory). B — classify with whatever the config holds, and read `--log` only when given.
- **Chosen**: A — under B, a partial section with `delegable` set and `neverDelegate` missing would delegate without the never-delegated rules. A wrong `--root` would also go unnoticed. The checks are an exported `factoryRules(config)`, so Step 8's record job re-derives the cards the same way.
- **Effect on plan**: Step 8 and Step 9 call `card.mjs`, or `factoryRules` with `cardsFromPlan` and `classify`, and treat a problem as a stop (residuals to Steps 8 and 9).
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 4) — card.mjs exports beyond the plan's list
- **Encountered**: the plan lists nine exports. The test and later steps need the person classes, the own-entry prefixes and the rule reader.
- **Options**: A — also export `PERSON_CLASSES` (pinned by `card.test.ts` as a subset of config-check's `RESERVED_CLASSES`, as Step 1's residual asks), `OWN_QUESTIONS` and `factoryRules`; B — keep them private.
- **Chosen**: A — the test pins that each class `card.mjs` gives is reserved, and Step 8 reuses `factoryRules`. None of them changes a listed export.
- **Effect on plan**: none.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 4) — A see: written anywhere in an entry makes its card linked
- **Encountered**: round 1's review (haiku) showed that `parseEntryText` reads `see:` only after `kind:` or `consequence:`, so a worker's `see:` written before `options:` or after the options left the card's `see` null and the card delegable, against decision 11.
- **Options**: A — `cardsFromPlan` reads a `see:` field (any case, any spacing) anywhere in the entry's raw lines, continuation lines included, when the parser read none, and gives the card that link; B — leave it to integrate, outside Step 4's Files.
- **Chosen**: A, and B as a follow-up residual. A covers every placement integrate's fold keeps in the plan. A `see:` between `default:` and `consequence:`, or after `status:`, is dropped by the fold before the plan holds it, so only integrate can close that case (round 2's review). The residual says so.
- **Effect on plan**: none — contained within Step 4; a follow-up residual for integrate.
- **Plan impact**: minor
- **Revisit if**: integrate starts refusing a misplaced `see:`; the stray-link read then only backs it up.

### Decision (Step 4) — Review rounds
- **Encountered**: the step holds a 🔴 file (`bin/card.mjs`), so round 1 runs three `code-review` tiers on the whole step diff against `origin/anvil/sprint-decide`, and each later round one `code-review` at its default model. The first attempt's three rounds (trees 0ebbe6c, 5c3ff91, 042c3b5) stopped as not converging on split spellings, and the owner answered option B; every tier of this attempt was briefed that split or chained spellings are accepted risk under that answer.
- **Options**: n/a — this entry logs the rounds.
- **Chosen**: the rounds:
  - **Round 1** (tree 7373637, the letters-only reading dropped):
    - opus: PASS, 0 blockers, 0 should-fix, 2 nits (a `paths` that is not an array read as none; `hasRecord` private).
    - sonnet: CHANGES_REQUESTED, 0 blockers, 2 should-fix (a `--`-prefixed flag value taken as the value, so `--log --format=json` silently turned the referred check off; no CLI test that `main` passes `neverDelegate` to `classify`), 4 nits.
    - haiku: CHANGES_REQUESTED, 1 blocker (a `see:` written off the template was not read as a link), 2 should-fix (the `@@ROUNDS@@` placeholder in this fragment; a residual labelled done), 1 nit.
    - Fixed: the blocker, all four should-fix, and opus's first nit.
  - **Round 2** (tree be8d6fe), one `code-review` at its default model: CHANGES_REQUESTED, 0 blockers. Every round-1 should-fix was "resolved". The blocker was resolved in `card.mjs` and "not resolved end to end", because integrate drops a `see:` written between `default:` and `consequence:`, or after `status:`, before the plan holds it (outside Step 4's Files). 1 should-fix: the residual for that case overstated what `card.mjs` catches, now reworded in this fragment. 2 nits, logged below. Review ends here: no blocker, and the one should-fix touched only a fragment.
- **Effect on plan**: none.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 4) — Review nits left as they are
- **Encountered**: nits from the rounds that the code does not change.
- **Options**: A — log them; B — change the code.
- **Chosen**: A. None of them lets a card be delegated that the plan sends to a person:
  - First attempt, round 1, haiku: "a second action clause after the dispatch or a branch verb is accepted (`keep the parser and notify the lead`)". The plan accepts that the stem list cannot name everything out of reach and leaves the rest to the reviewer agents. Its own DoD line needs `keep the parser and add a test` to be pickable.
  - First attempt, round 1, opus: "a never-delegated path named bare or in a parenthetical in Files is missed". Files are plan-authored top-level code spans, the shape plan-lint and integrate read.
  - First attempt, round 1, sonnet: "`PERSON_CLASSES` is a local copy". `card.test.ts` pins it as a subset of config-check's `RESERVED_CLASSES`.
  - First attempt, round 3: "every `\` is read as `/`, so a docs-area question quoting `\r\n` or `\d+` gets a path". This fails safe: such a card goes to a person.
  - First attempt, round 3: "Files `outreach\x.md` or `outreach／x.md` stay unread". Files are plan-authored; `filePaths` reads them as plan-lint does.
  - First attempt, round 2: "only ASCII space and tab still split a word" (`me rge`). That spelling is visible to the reviewer agents and the person reading the comment.
  - This attempt, round 1, sonnet: "an escalation for a step that is not in the plan gets no Files". integrate writes entries only for a plan's own steps, from the worker's own step number.
  - This attempt, round 1, sonnet: "a Files span padded with spaces is dropped", as plan-lint drops it; Files are plan-authored.
  - This attempt, round 1, sonnet: "no test pins the NFKC fold in classify's keyword reading". Dropping it changes only which person class a card gets.
  - This attempt, round 1, opus: "`hasRecord` is private, so Step 8 may write its own copy". The Step 8 residual says how `card.mjs` reads a record.
  - This attempt, round 1, haiku: "a bare file name like `Makefile` in a card's text is not a path". It follows the plan's path shape; a keyword rule covers it.
  - This attempt, round 2: "`paths: ''` or `{}` now counts as one path, and `ui()` throws on a string `paths`". Only a direct caller of the library can pass one; `cardsFromPlan` always gives an array of non-empty paths.
  - This attempt, round 2: "the duplicate-letter decision's Effect on plan still names Step 5". Fixed in this fragment.
- **Effect on plan**: none.
- **Plan impact**: none
- **Revisit if**: a pick that slips through one of these reaches a worker.
