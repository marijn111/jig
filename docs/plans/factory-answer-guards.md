# Implementation Plan: Guard the factory's answers before 0.4.0

**Slug**: factory-answer-guards | **Date**: 2026-12-23 | **Sizing**: Standard | **Issue**: #28 | **Confidence**: High

## Goal
The sprint-decide run (#18) left four defects in the factory's question path, filed as #16, #19, #21 and #22. Each
lets a question reach the wrong reader, or an answer be recorded against text it never saw. All four must land
before 0.4.0 is tagged (sprint-decide A3), so no release carries them into a project that switches the factory on.

## End result
- **#19.** integrate keeps a worker's `see:` link wherever the worker's entry holds it, including between
  `default:` and `consequence:` and after `status:`. It checks the link the way it checks a `see:` in its proper
  place, and writes it back in that place. A linked card then goes to a person, as it should.
- **#22.** integrate refuses a worker's question whose options repeat a letter (`A — …; A — …`), on the fold path
  and the ask path alike. The run stops with the usual repair question to a person.
- **#16.** Every comment `agent-record.mjs` writes opens with one marker line: `<!-- jig:agent-answer step=<n>
  card=<sel> letter=<L> -->` for an answer, `<!-- jig:agent-referral step=<n> card=<sel> -->` for a referral. The
  text is exactly #16's proposal. A downstream project already keys on `<!-- jig:agent-answer`, so the marker is
  a contract.
- **#21.** Each bundle entry carries a digest of the card the agents saw: its question, kind, options, default and
  consequence. `agent-record.mjs` skips an entry whose re-derived card has a different digest, or has none, for
  answers and referrals alike. The card stays open for a person.

Confirmed by the owner on 2026-12-23: two graph steps, and for #19 keep the link rather than refuse the question.

## Non-goals
- #20, the `--restricted` skills and commands probe. It stays with sprint-decide A2.
- Any change to `parseEntryText` or `parseEscalations` (`bin/decide.mjs`). The parser keeps a ` · see: ` inside the
  free text of integrate's own entries as question text (`__tests__/escalationSee.test.ts:91`), and that stays.
- Stripping the stray `see:` text from the field it landed in. The rebuild already drops it from `default:` and
  `status:`. In question or option text it stays as text, next to the link written in its proper place.
- Any change to `ci/factory-decide.yml`, `ci/decision-relay.yml` or the vendored copy under `jig/`.
- Closing the four issues from the run's pull request. The graph's PR body says only `Refs #<issue>`
  (`bin/report.mjs:480`), so A1 closes them.

## Current state (verified)
- `parseEntryText` (`bin/decide.mjs:90`) peels fields from the end in the order of
  `FIELDS = ["status", "see", "kind", "see", "consequence", "default", "options"]` (`bin/decide.mjs:46`). It skips a
  `see` that has `kind:`, `consequence:`, `default:` or `options:` after it (`:97`).
  - A `see:` between `default:` and `consequence:` lands in `default`, and only its letter is read (`:103`).
  - A `see:` after `status:` lands in `status`, which still reads as open (`:104`).
  - A `see:` before `options:` stays in the question. One between `options:` and `default:` stays in the last
    option's text, because options split on `;\s+(?=[A-Z] — )` (`:102`).
- `card.mjs` rescues such a link for a card with a private loose reader, `strayLink(lines, e)`
  (`bin/card.mjs:185-188`, `/·\s*see\s*:\s*([^·]*)/i` over the entry's lines). It is used at `:197`:
  `see: e.see ?? strayLink(lines, e)`.
- integrate checks the entries of a worker's `escalations.md` fragment in one place, `escalationFragment`
  (`bin/integrate.mjs:367-394`). The fold path (`checkedEscalations`, `:401-405`, called at `:766` and by
  `fragments.mjs fold`) and the ask path (`workerEscalations`, `:411-418`) both use it. Before the fold,
  `readFragments` also runs `fragmentProblem` on the raw file (headings, decisions, fences; `:455`).
  - A problem reaches a person on both paths. On the fold path, the step is left unfolded with a repair question
    (`:771-776`). On the ask path, integrate writes "Step N did not finish …; the question its worker left could
    not be asked: <problem>" in place of the worker's question (`:659-662`).
  - It pushes `see` only when the parser read one (`:390`), and checks it with `seePathProblem` plus the tree
    lookup (`:386-389`).
  - The entries come back rebuilt by `escalationEntry` (`:336-338`): the `see:` in its place, `default:` as the
    letter alone, `status: open`. So a link the parser did not read is gone from the plan.
  - Its entries' `start`/`end` are 1-based lines of the fragment body, since it parses
    `` `## Escalations\n${body}` `` (`:370`). `lines.slice(e.start - 1, e.end)` is an entry's own lines.
  - It has no check for options that repeat a letter (`:367-394`). `A — a; A — b` parses as two letter-A options
    (`bin/decide.mjs:102`).
- integrate imports `parseEscalations` from `decide.mjs` (`bin/integrate.mjs:87`), and `card.mjs` imports
  `cardId`/`openEscalations` from it (`bin/card.mjs:34`). So `decide.mjs` is a reader both already depend on.
- `commentBody` and `referralBody` (`bin/agent-record.mjs:251`, `:289`) open with a bold heading. `checkedHead`
  (`:237-240`) checks `step` (a whole number ≥ 0) and `sel` (`SEL`, `:43`), and `commentBody` checks the letter
  (`LETTER`, `:44`). Only `__tests__/agentRecord.test.ts` pins the bodies' openings: `:319`, `:320`
  (`expect(b).not.toContain("<!--")`), `:364`, `:371` and `:415`.
- No reader keys on a bare `<!-- jig:` comment prefix. The workflows read `<!-- jig:blocked `
  (`ci/factory-decide.yml:118`, `:323`; `ci/decision-relay.yml:82`), and the relay starts only on a comment that
  begins with `/decide` (`ci/decision-relay.yml:24`).
- `answerCards` builds each bundle entry from the card it received (`bin/answer-chain.mjs:182`). Those cards are
  `card.mjs`'s JSON (`ci/factory-decide.yml:174`, `:210`). `__tests__/answerChain.test.ts:106-121` and `:285`
  pin answered and capped entries' full shape with `toEqual`.
- `record()` re-derives the card by id, skips a step or selector mismatch (`bin/agent-record.mjs:163-171`), then
  re-classifies both outcomes (`:174`, `:193`). So a `see:` added after the answer already sends the card to a
  person.
  - An edited question cannot slip through either. The selector hashes the question (`bin/decide.mjs:141-144`),
    and the card id carries the selector (`cardId`, `:148-150`), so the lookup fails with "no open escalation has
    this card id" (`bin/agent-record.mjs:163-166`).
  - What can change unseen is what the agents read besides the question: the options, the kind, the default and
    the consequence (`cardBlock`, `bin/answer-chain.mjs:123-133`).
- Both factory jobs pin `jig/bin` from `$GITHUB_SHA` (`ci/factory-decide.yml:69-71`), which is fixed for a run and
  its re-runs, so one run never mixes an old `answer-chain` with a new `agent-record`.
- `__tests__/agentRecord.test.ts` builds bundle entries with `answered()` and `referred()` (`:97`, `:102`), which
  carry no digest. `__tests__/factoryDecideWorkflow.test.ts` runs the real `answer-chain.mjs` with a stub
  session (`:278`), so its bundles come from the real code.
- `agent-record.mjs` already imports `answer-chain.mjs` (`ROLES`, `bin/agent-record.mjs:34`). A digest exported
  there adds no new import edge.
- Baseline on 2026-12-23: `escalationSee`, `fragments`, `escalationKind`, `card`, `agentRecord`, `answerChain`
  and `agentDecision` are green locally. `factoryDecideWorkflow.test.ts` fails on macOS only
  (`mapfile: command not found`, bash 3.2) and is green on the Actions runner. `npm run typecheck` is clean.
- Edit `bin/`, `__tests__/`, `README.md` and `CHANGELOG.md`. `jig/` is the pinned v0.3.0 copy the graph runs
  (`jig.lock.json`), and a step never writes it.

## Approach & key decisions
- **#19: keep the link, don't refuse.** The owner chose this on 2026-12-23. Refusing stops the run for a format slip
  a person then repairs by hand. Keeping it reads the link the way `card.mjs` already reads it from a plan, so
  integrate and the card agree on what counts as a link.
- **One loose reader.** `card.mjs`'s private `strayLink` moves to `bin/decide.mjs` as an exported
  `strayLink(text)`, taking the entry's text. `card.mjs` and integrate both call it. Two readers that disagree on
  a link are the bug class #19 belongs to.
- **A stray link is checked like a proper one.** A stray `see:` whose path `seePathProblem` refuses, or which names
  no file, fails the fragment with the same problem text a proper `see:` gets today (`bin/integrate.mjs:386-389`).
  The `see` integrate checks and writes is `e.see ?? strayLink(<the entry's lines>)`, so a proper `see:` still wins
  (`__tests__/escalationSee.test.ts:102`).
- **The fix sits in `escalationFragment`, not the parser.** The parser's reading of integrate's own entries stays
  pinned (Non-goals). Both the fold and the ask path pass through `escalationFragment`, so both are covered.
- **#22: a repeated letter fails the fragment** in `escalationFragment`, after the open-question check, naming
  the letter. Failing closed sends it to a person through the existing questions: the fold's repair question
  (`bin/integrate.mjs:771-776`) or the ask path's "could not be asked" entry (`:659-662`).
- **#16: the marker is the first line, then an empty line, then today's body unchanged.** It is built only after
  `checkedHead` and the letter check, so no value can close the comment early.
- **#21: the digest lives in `answer-chain.mjs`.** It is an exported `cardDigest(card)`: sha256, hex, over
  `JSON.stringify([question, kind, options as [letter, text] pairs, recommended, consequence])`, with a missing
  value normalized to `""`, `[]` or `null`.
  - It covers every card field `cardBlock` shows the agents (`bin/answer-chain.mjs:123-133`). #21 names the
    question, the options and the consequence; the kind and the default are added because the agents read them
    too, and an answer should be bound to all it was given. The question is also bound by the card id.
  - It is computed from the card JSON the agents were shown, not in `card.mjs`. That binds the answer to what the
    agents read, and keeps Step 2 off `card.mjs`, which Step 1 changes.
  - Every bundle entry carries `digest`, capped ones included.
  - `record()` recomputes it on the re-derived card, right after the step and selector check. It skips a missing
    digest ("the bundle entry carries no digest of its card") and a different one ("the card changed after the
    agents answered it").
  - A changed `see:` is left to the re-classification, which already sends a linked card to a person.
- **Two sequential steps.** Each step documents its own change in `README.md` and `CHANGELOG.md`. Those shared
  files make Step 2 depend on Step 1, since `plan-lint` refuses shared **Files** between steps that may run in
  parallel. The alternative, a third docs-only step, costs a session for the same two waves.

## Risks & mitigations
- **A bundle made before this change** has no digest, and `agent-record` skips its entries. One run pins both jobs
  to the same commit, so this happens only to a bundle from an older run replayed by hand. It fails closed: the
  cards wait for a person.
- **A worker's prose holding `· see:` is now read as a link** and checked. A bad path refuses the fragment where
  today it was carried as text (and `card.mjs` already read it as a link). Either way it reaches a person, so it
  is accepted.
- **The marker text is a downstream contract.** A project already keys on `<!-- jig:agent-answer`. Step 2 writes exactly #16's
  proposal, and the DoD pins the whole first line of both comments.
- **Many `agentRecord.test.ts` cases build bundles with no digest** (`:97`, `:102`). Step 2 adds `cardDigest` of
  the plan-derived card to those helpers. Otherwise every recording test fails as skipped.

## Definition of Done

> Format: `- [ ] kind: \`command\` [⇒ \`literal\` | @ \`spec path\`] — what it proves · step N`.

- [ ] spec: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/fragmentGuards.test.ts` @ `__tests__/fragmentGuards.test.ts` — a worker's `see:` is kept wherever its entry holds it and checked like a proper one, and options that repeat a letter are refused, on the fold and the ask path · step 1
- [ ] value: `node --input-type=module -e "import {checkedEscalations} from './bin/integrate.mjs'; const q=s=>'- **(Step 2)** Keep the parser? · options: A — keep it; B — relax it · '+s+'\n'; console.log(['default: A · see: README.md · consequence: c · status: open', 'default: A · consequence: c · status: open · see: README.md'].map(s=>{const x=checkedEscalations(q(s),'',2,p=>p==='README.md'); return x.problem ?? (/ · see: (\S+) · status: open$/.exec(x.entries[0])?.[1] ?? 'NO_LINK')}).join(','))"` ⇒ `README.md,README.md` — a `see:` between `default:` and `consequence:`, or after `status:`, is written back in its place · step 1
- [ ] value: `node --input-type=module -e "import {checkedEscalations} from './bin/integrate.mjs'; const f=s=>checkedEscalations('- **(Step 2)** Keep the parser? · options: '+s+'\n','',2,p=>p==='README.md').problem ? 'REFUSED' : 'FOLDED'; console.log([f('A — keep it; A — relax it · default: A · consequence: c · status: open'), f('A — keep it; B — relax it · default: A · see: ../x.md · consequence: c · status: open'), f('A — keep it; B — relax it · default: A · see: docs/none.md · consequence: c · status: open'), f('A — keep it; B — relax it · default: A · consequence: c · status: open'), f('A — keep it; B — relax it · default: A · consequence: c · see: README.md · status: open')].join(','))"` ⇒ `REFUSED,REFUSED,REFUSED,FOLDED,FOLDED` — a repeated letter and a bad or missing stray link are refused, and a plain or properly linked question still folds · step 1
- [ ] value: `node --input-type=module -e "import {strayLink} from './bin/decide.mjs'; console.log(strayLink('Q? · options: A — a · default: A · see: docs/x.md · consequence: c · status: open'))"` ⇒ `docs/x.md` — decide.mjs exports the one loose reader · step 1
- [ ] value: `grep -c 'function strayLink' bin/card.mjs` ⇒ `0` — card.mjs no longer keeps its own copy · step 1
- [ ] value: `grep -qF "integrate keeps a worker's" CHANGELOG.md && echo FOUND || echo MISSING` ⇒ `FOUND` — the changelog records the fold fixes · step 1
- [ ] regression: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/escalationSee.test.ts __tests__/fragments.test.ts __tests__/escalationKind.test.ts __tests__/card.test.ts` — the parser, the fold, the kinds and the cards keep their pins · step 1
- [ ] spec: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/answerBinding.test.ts` @ `__tests__/answerBinding.test.ts` — both comments open with their marker; an answer or referral whose card changed, or that carries no digest, is skipped; an unchanged one is recorded · step 2
- [ ] value: `node --input-type=module -e "import {commentBody, referralBody} from './bin/agent-record.mjs'; const c={step:2,sel:'abcd1234-1',question:'Q?',letter:'B',options:[{letter:'A',text:'a'},{letter:'B',text:'b'}],reasoning:'r.',reviews:[],recommended:'A',referral:{cause:'pm'}}; console.log(commentBody(c).split('\n')[0]+' '+referralBody(c).split('\n')[0])"` ⇒ `<!-- jig:agent-answer step=2 card=abcd1234-1 letter=B --> <!-- jig:agent-referral step=2 card=abcd1234-1 -->` — each comment's first line is #16's marker, verbatim · step 2
- [ ] value: `node --input-type=module -e "import {cardDigest} from './bin/answer-chain.mjs'; const c={question:'Q?',kind:'question',options:[{letter:'A',text:'a'},{letter:'B',text:'b'}],recommended:'A',consequence:'c'}; const d=cardDigest(c); console.log([d===cardDigest(JSON.parse(JSON.stringify(c))), d===cardDigest({...c,options:[{letter:'A',text:'a'},{letter:'B',text:'b2'}]}), d===cardDigest({...c,question:'Q2?'}), d===cardDigest({...c,kind:'infra'}), d===cardDigest({...c,recommended:'B'}), d===cardDigest({...c,consequence:'c2'}), /^[0-9a-f]{64}$/.test(d)].join(','))"` ⇒ `true,false,false,false,false,false,true` — the digest survives JSON and changes with the question, an option, the kind, the default or the consequence · step 2
- [ ] value: `grep -qF '<!-- jig:agent-answer step=' README.md && echo DOCUMENTED || echo MISSING` ⇒ `DOCUMENTED` — the README names the marker a reader counts · step 2
- [ ] value: `grep -qF 'opens with a marker line' CHANGELOG.md && echo FOUND || echo MISSING` ⇒ `FOUND` — the changelog records the marker and the digest · step 2
- [ ] regression: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/agentRecord.test.ts __tests__/answerChain.test.ts __tests__/agentDecision.test.ts` — recording, the chain and the overrule keep working with the digest in every bundle · step 2
- [ ] regression: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/factoryDecideWorkflow.test.ts` — the workflow's record job still records what the real chain answered; it needs bash 4 or later (`mapfile`), as on the Actions runner, and fails on macOS's bash 3.2 before and after this plan · step 2
- [x] human: A1 — the owner reads and merges the run's pull request and closes #16, #19, #21 and #22

## Phased steps

### Step 1 — integrate keeps a worker's link and refuses a repeated letter ✅ DONE (2026-12-23)
- **Objective**: fix #19 and #22 in integrate's one check of a worker's escalation fragment.
- **Files**: `bin/decide.mjs` (🟡), `bin/card.mjs` (🟡), `bin/integrate.mjs` (🟡), `__tests__/fragmentGuards.test.ts` (🟢), `README.md` (🟢), `CHANGELOG.md` (🟢)
- **Changes**:
  - Move `strayLink` from `bin/card.mjs:185-188` to `bin/decide.mjs` as an exported `strayLink(text)` over an
    entry's text. Same regex; return the trimmed capture or `null`. In `cardsFromPlan`, call it with
    `lines.slice(e.start, e.end + 1).join(" ")` and import it from `./decide.mjs`. Leave `parseEntryText` and
    `parseEscalations` as they are.
  - In `escalationFragment` (`bin/integrate.mjs:367`), for each entry let
    `see = e.see ?? strayLink(lines.slice(e.start - 1, e.end).join(" "))`. Check and push that `see` where the code
    checks and pushes `e.see` today (`:386-389`, `:390`), with the same problem text.
  - In the same loop, after the open-question check, fail when two options share a letter. Problem:
    `` the entry on escalations.md line <n> offers option <L> twice; give each option its own letter ``.
  - Do not touch `checkedEscalations`, `workerEscalations` or `escalationEntry`. They carry what
    `escalationFragment` returns.
  - New `__tests__/fragmentGuards.test.ts`:
    - A link between `default:` and `consequence:`, and one after `status:`, is written back as
      ` · see: <path> · status: open`, by `checkedEscalations` and by `workerEscalations` (a git fixture, as
      `escalationSee.test.ts` builds one, or `escalationFragment` directly for the ask path).
    - A stray link with a bad path (`../x.md`) or no file is refused, with the problem text a proper `see:` gets.
    - A proper `see:` beats a stray one in the question.
    - Options `A — …; A — …` are refused and the problem names `A`. Distinct letters still fold.
    - `cardsFromPlan` still reads a stray link from a plan entry, through `decide.mjs`'s `strayLink`.
    - `fragments.mjs fold` refuses a fragment with a repeated letter.
  - `README.md`, the "An escalation line" paragraph (around line 229): say that integrate reads a worker's `see:`
    wherever its entry holds it, checks it, and writes it back between `consequence:` and `status:`, and that it
    refuses an entry whose options repeat a letter.
  - `CHANGELOG.md`, `## Unreleased`: add a bullet that opens
    `` **integrate keeps a worker's `see:` link, and refuses options that repeat a letter.** ``, saying what each
    did before and ending `**Migration:** none.`
- **Depends on**: none
- **Acceptance criteria**: the step's DoD lines are green; `escalationSee.test.ts:91` and `:102` pass unchanged.
- **Verification**: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/fragmentGuards.test.ts __tests__/escalationSee.test.ts __tests__/fragments.test.ts __tests__/escalationKind.test.ts __tests__/card.test.ts __tests__/report.test.ts` (`report.test.ts`'s decision-relay cases need bash 4 or later, as on the Actions runner: on macOS's bash 3.2 five of them fail before and after this step); `npm run typecheck` (clean today).
- **Attended follow-up**: A1

### Step 2 — Marked comments and answers bound to their card ✅ DONE (2026-12-23)
- **Objective**: fix #16 and #21 in the factory's recording path.
- **Files**: `bin/agent-record.mjs` (🟡), `bin/answer-chain.mjs` (🟡), `__tests__/answerBinding.test.ts` (🟢), `__tests__/agentRecord.test.ts` (🟢), `__tests__/answerChain.test.ts` (🟢), `README.md` (🟢), `CHANGELOG.md` (🟢)
- **Changes**:
  - `commentBody` (`bin/agent-record.mjs:251`): after `checkedHead` and the letter check, put
    `<!-- jig:agent-answer step=${step} card=${sel} letter=${letter} -->` and an empty line before today's lines.
  - `referralBody` (`:289`): after `checkedHead`, put `<!-- jig:agent-referral step=${step} card=${sel} -->` and an
    empty line before today's lines. Use exactly these texts: a downstream project keys on them.
  - `bin/answer-chain.mjs`: export `cardDigest(card)`, sha256 hex (`node:crypto`) of
    `JSON.stringify([question, kind, options.map(o => [o.letter, o.text]), recommended, consequence])`, the fields
    `cardBlock` shows the agents. Normalize each missing value to `""`, `[]` or `null`, so a malformed card still
    digests. In `answerCards`, add `digest: cardDigest(card)` to every entry (`:182`).
  - `record()` (`bin/agent-record.mjs`): right after the step and selector check (`:168-171`), skip an entry
    whose `digest` is not a string ("the bundle entry carries no digest of its card") or differs from
    `cardDigest(card)` ("the card changed after the agents answered it"). This applies to answers and referrals
    alike. Import `cardDigest` beside `ROLES`.
  - `__tests__/agentRecord.test.ts`:
    - Have `answered()` and `referred()` (`:97`, `:102`) add `digest: cardDigest(<the plan-derived card>)`.
    - Update the heading pins (`:319`, `:364`, `:415`) to the marker first line, with the heading as the third
      line.
    - Replace `:320`'s `expect(b).not.toContain("<!--")` with: the body holds exactly one `<!--`, on its first
      line. That keeps its point, that model text puts no HTML comment in the body.
    - Change `:371` to assert the body does not start with `<!-- jig:blocked`.
  - `__tests__/answerChain.test.ts:106-121` and `:285`: the answered and capped entries gain their `digest`.
  - New `__tests__/answerBinding.test.ts`:
    - Both markers verbatim, for a step-0 card as well.
    - An answer and a referral whose card's option text, kind, default letter or consequence was edited after the
      bundle was made are skipped with the digest reason, and nothing is written. The card's default is only the
      letter of `default:`, so the edit changes the letter.
    - A bundle made by `answerCards` from a card shaped like `card.mjs`'s printed JSON (with `delegable`, `class`,
      `ui` and `agent_answers`) is recorded. This pins that the digest reads only the five card fields, and it is
      the one local check of that: `factoryDecideWorkflow.test.ts` needs bash 4.
    - An answer whose question was edited is skipped with "no open escalation has this card id", since the id
      carries the question's hash.
    - An entry with no digest is skipped.
    - An unchanged card is recorded.
    - `answerCards` puts the digest of the card it was given in each entry, capped ones included.
  - `README.md`, "**The comment and the overrule.**" (around line 518): say that each comment opens with its
    marker, naming both texts in code spans (GitHub hides a bare HTML comment), and that `agent-record` skips an
    entry whose card differs from what the agents saw.
  - `CHANGELOG.md`, `## Unreleased`: add a bullet that opens
    `**An agent's comment opens with a marker line, and an answer is bound to the card it answered.**`, ending
    `**Migration:** none.`
- **Depends on**: Step 1
- **Acceptance criteria**: the step's DoD lines are green; no other test that names `agent-record` or
  `answer-chain` goes red.
- **Verification**: `npx vitest run --config vitest.config.mjs --testTimeout=30000 __tests__/answerBinding.test.ts __tests__/agentRecord.test.ts __tests__/answerChain.test.ts __tests__/agentDecision.test.ts __tests__/factoryDecideWorkflow.test.ts` (the last needs bash 4 or later, as on the Actions runner); `npm run typecheck` (clean today).
- **Attended follow-up**: A1

## Attended follow-up (human)

### A1 — Read and merge the run's pull request, and close the four issues ✅ DONE (2026-12-23)
- **What**: read the run's pull request into `main`, merge it, then close #16, #19, #21 and #22 with a link to the
  merge commit.
- **Why a human**: merging into jig's `main` is the owner's call, and the graph's PR body only says
  `Refs #<issue>` (`bin/report.mjs:480`), so nothing closes the four issues.
- **Verifies**: Step 1, Step 2
- **When**: at merge
- **Done when**: the pull request is merged and the four issues are closed.

## Open risks / assumptions
- The digest goes beyond #21's three fields to the kind and the default, which the agents also read. A default
  letter edited after the answer now sends the card to a person rather than recording the answer. That is the stricter
  reading and is accepted.
- sprint-decide's A2 (the live proof) and A3 (the release) run after this plan merges. A2 then exercises the
  marker and the digest live.

## Residuals
Empty at authoring.

- **(→ follow-up, no step)** Add a neighbouring-entry case to `__tests__/fragmentGuards.test.ts`: a link-less entry next to one whose `see:` sits after `status:`, asserting the link-less entry folds without a link. Today only `escalationSee.test.ts:139-143` pins the `lines.slice(e.start - 1, e.end)` window in `escalationFragment`, and it does so indirectly (Step 1 code-review nit; Step 1 ended on a quiet clean round, so it was logged, not fixed).
- **(→ Step 2)** While editing `CHANGELOG.md`'s `## Unreleased`, extend Step 1's "integrate keeps a worker's `see:` link" bullet with one clause: a `· see:` in a worker's question or option text is now read and checked too, so a fragment whose prose holds a `· see:` that names no file is refused where it used to fold (Step 1 code-review nit; the README paragraph already says so).

- **(→ follow-up, no step)** Reword `bin/answer-chain.mjs`'s header line on `digest` ("`cardDigest` of the card the agents were shown") to "of the card the chain was given": a capped entry carries the digest too, though no agent saw its card (Step 2 code-review nit; Step 2 ended on a quiet clean round, so it was logged, not fixed).
- **(→ follow-up, no step)** Add a Step 0 card to `__tests__/answerBinding.test.ts`'s recording cases, through `answerCards` and `record()`, not only the markers. Today only the reviewer's in-memory check covers a Step 0 card's digest round trip (Step 2 code-review nit; logged, not fixed).

## Autonomous Decisions (taken during unattended implementation)
Empty at authoring.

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

### Decision (Step 2) — Which empty value each missing card field digests as
- **Encountered**: the plan says `cardDigest` normalizes "each missing value to `""`, `[]` or `null`" but does not say which field takes which, or what a malformed option becomes.
- **Options**: A — question `""`, options `[]`, kind, default and consequence `null`, and each option `[letter ?? null, text ?? null]`; B — `""` for every text field.
- **Chosen**: A — it mirrors what the parser and `card.mjs` already produce for an absent field (`kind: e.kind ?? null`, `default` and `consequence` `null` when the entry has none), so a card digests the same whether it comes from `card.mjs`'s printed JSON (where `JSON.stringify` drops an `undefined` field) or from `cardsFromPlan` in `agent-record`. Both sides normalize the same way, so the choice only has to be stable, and `__tests__/answerBinding.test.ts` pins it.
- **Effect on plan**: none — contained within Step 2.
- **Plan impact**: none
- **Revisit if**: a card field gains a non-null "absent" value in `card.mjs`.

### Decision (Step 2) — Review rounds and the logged nits
- **Encountered**: the adversarial review of Step 2 (Medium, no 🔴 file).
- **Options**: A — end on the first quiet clean round and log its nits; B — fix the nits and run another round.
- **Chosen**: A — round 1 (tree f2d60688b4ed14fb8c156e4b17a9a14f9baa17cb, `code-review` at its default model) returned PASS with 0 blockers and 0 should-fix, which is a quiet clean round, and a nit never starts a round. Its two nits, quoted: (1) "`bin/answer-chain.mjs:26-28`: the header says `digest` is \"`cardDigest` of the card the agents were shown\", but capped entries carry it without the agents ever seeing the card. A doc wording point only." (2) "`__tests__/answerBinding.test.ts`: the Step 0 card is pinned only for the markers, not through `answerCards` and `record()`." The reviewer checked a Step 0 card's digest round trip in memory and found it matched. Both are carried as follow-up residuals.
- **Effect on plan**: none — contained within Step 2.
- **Plan impact**: minor
- **Revisit if**: n/a
