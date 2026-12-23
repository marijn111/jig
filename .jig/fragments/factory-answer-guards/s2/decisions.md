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
