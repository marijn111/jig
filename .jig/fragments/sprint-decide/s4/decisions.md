### Decision (Step 4) — How each regex list is matched, by case
- **Encountered**: Step 1's residual asks `classify` to compile `factory.neverDelegate` the way config-check does (flag `i`), and leaves the case of `questionPaths` and `uiPaths` to Step 4.
- **Options**: A — never-delegated paths and keywords with `i`, `questionPaths` case-sensitive, `uiPaths` with `i`; B — all three with `i`; C — all three case-sensitive.
- **Chosen**: A — each choice fails toward a person or more review. A case-sensitive `questionPaths` delegates `Docs/a.md` only when the project's regex says so, and `i` on `uiPaths` brings the designer in more often, never less. Never-delegated keywords are also matched against the text NFKC-folded with invisible characters dropped, so `in​voice` still matches `invoice`.
- **Effect on plan**: none — contained within Step 4. `README.md` (Step 12) should say which lists ignore case.
- **Plan impact**: minor
- **Revisit if**: a project needs a case-insensitive question area.

### Decision (Step 4) — A text the rules cannot read is never delegable, and a split stem is read joined
- **Encountered**: the plan lists `handsOrWait`'s stems and phrases over "a run of letters", and matches never-delegated keywords and paths against a card's text. It does not say how invisible, full-width or look-alike characters are read. It names `edit`, `change`, `amend`, `rewrite` or `update` followed by `the plan`, and `delete` followed by a token holding a `/`.
- **Options**: A — treat a text holding an invisible character (`\p{Cf}`, `\p{DI}`) or a letter, mark, digit, symbol or space outside ASCII as unreadable: `handsOrWait` is true for such an option, and `classify` gives `unclassified` to a card whose question, options, consequence or paths hold one (after the never-delegated, linked, referred and capped checks). Also read every `handsOrWait` rule, and every never-delegated keyword, a second time on the text with a word's inner punctuation removed (`re-try`, `re-write the plan`, `b-y hand`, `in-voice`; once more keeping `/`, so `de-lete anvil/x` is still a delete of a branch), and the plan-edit and delete rules by stem (`edit`, `chang`, `amend`, `rewrit`, `rewrot`, `updat` followed later by any word starting `plan`; `delet` followed later by a `/`). B — fold the text (NFKC, invisible characters dropped) and read it. C — read the ASCII words of the raw text exactly as listed.
- **Chosen**: A — B was this step's first version. Round 1's review showed that dropping an invisible character glues two words (`then\u200bpush` reads `thenpush`), that NFKC leaves Cyrillic look-alikes (`іnvoice`) alone, and that full-width glue defeats a `\b` keyword. C lets `mer\u200bge` through. Round 2 showed that a stem split by `-` or a hair space, and a keyword split by `-`, `.` or `·`, still passed; A now reads them joined. Round 3 showed that a phrase or a plan edit chained with punctuation between its words (`b-y-hand`, `re-write-the-plan`) still passed; A now also reads the `by hand`, `pull request` and plan-edit rules on the text's letters alone (`byhand`, `pullrequest`, an edit stem anywhere before `plan`), and the delete rule reads its target through `textPaths`, so `anvil／x` and `anvil\x` count as branches. The letters-only reading also refuses an option such as "update the explanation". A refuses all of them. The costs are that a card in a language with accents, or with an emoji in its text, goes to a person, and only punctuation outside ASCII (`—`, `’`, `…`) is read as usual. Keywords are still also matched against the folded text first, so `in\u200bvoice` gets the rule's own class. The stem forms of the plan-edit and delete rules are a superset of the plan's wording ("apply the changes to the plans"). Each refusal only costs an agent answer.
- **Effect on plan**: none — contained within Step 4. Step 5's guidance tells workers to word options plainly.
- **Plan impact**: minor
- **Revisit if**: workers write escalations in a language other than English.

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
- **Effect on plan**: residual to Step 5 (integrate's fold could refuse a fragment whose entry repeats a letter).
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

### Decision (Step 4) — Review rounds, and why the step stops
- **Encountered**: the step holds a 🔴 file (`bin/card.mjs`), so round 1 runs three `code-review` tiers and each later round one `code-review` at its default model.
- **Options**: n/a — this entry logs the rounds.
- **Chosen**: the rounds:
  - **Round 1** (tree 0ebbe6c):
    - opus: CHANGES_REQUESTED, 1 blocker (an invisible or full-width character glued a stem onto the word before it), 3 should-fix (keywords and full-width glue, unnormalised paths, a missing `--log` turning the referred check off).
    - sonnet: CHANGES_REQUESTED, 1 blocker (a letter naming two options let a hands option be recorded), 2 should-fix (Files spans `filePaths` skips; hyphen-split stems).
    - haiku: CHANGES_REQUESTED, 3 blockers (unnormalised and look-alike paths; Cyrillic look-alike keywords; the missing `--log`), 2 should-fix (dotless Files names; `--config` relative to the caller's directory).
    - All fixed.
  - **Round 2** (tree 5c3ff91): 0 blockers, 4 should-fix. Every round-1 item was resolved except sonnet's hyphen-split stems, which was "not resolved (partial)": the phrase, plan-edit and delete rules still read unjoined words. The other three were keywords split inside a word with non-ASCII spaces readable, a leading `../`, and an empty or root `--log`. All fixed, with two nits (backslash paths, Files forms).
  - **Round 3** (tree 042c3b5): 0 blockers, 1 should-fix. Round 2's items B, C and D were resolved, and A was "not resolved (partial)": `b-y-hand`, `pu-ll-request` and `re-write-the-plan` still passed. That was the second consecutive "not resolved" on the same risky should-fix, so under the protocol the fix has not converged and the step stops on an escalation.
  - **After round 3**: this branch adds the letters-only reading of the phrase and plan-edit rules that round 3 proposed, and reads the delete rule's target through `textPaths`, with tests. The spec, the DoD grade (DOD_GREEN), tsc-diff (TSC_OK) and the full suite (1780 tests) pass on it. No review round has seen this last change, which is what the escalation asks about.
- **Effect on plan**: Step 4 waits for a person's answer; Steps 6, 7, 8, 9 and 12 depend on it.
- **Plan impact**: notable
- **Revisit if**: n/a

### Decision (Step 4) — Review nits left as they are
- **Encountered**: nits from the rounds that the code does not change.
- **Options**: A — log them; B — change the code.
- **Chosen**: A. None of them lets a card be delegated that the plan sends to a person:
  - Round-1 haiku, "a second action clause after the dispatch or a branch verb is accepted (`keep the parser and notify the lead`)". The plan accepts that the stem list cannot name everything out of reach and leaves the rest to the reviewer agents. Its own DoD line needs `keep the parser and add a test` to be pickable.
  - Round-1 opus, "a never-delegated path named bare or in a parenthetical in Files is missed". Files are plan-authored top-level code spans, the shape plan-lint and integrate read.
  - Round-1 sonnet, "`PERSON_CLASSES` is a local copy". `card.test.ts` pins it as a subset of config-check's `RESERVED_CLASSES`.
  - Round-3, "every `\` is read as `/`, so a docs-area question quoting `\r\n` or `\d+` gets a path". This fails safe: such a card goes to a person.
  - Round-3, "Files `outreach\x.md` or `outreach／x.md` stay unread". Files are plan-authored; `filePaths` reads them as plan-lint does.
  - Round-2, "only ASCII space and tab still split a word" (`me rge`). That spelling is visible to the reviewer agents and the person reading the comment.
- **Effect on plan**: none.
- **Plan impact**: none
- **Revisit if**: a pick that slips through one of these reaches a worker.
