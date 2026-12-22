### Decision (Step 12) — The factory also appears in the README's adoption steps and the graph's overview
- **Encountered**: the plan's Changes name one README subsection, `### Decisions by an agent`, after `### Dispatch on merge`. The README's "Adopting jig" steps list every config section, the adapters that may be null, every file `sync-jig` renders and every secret's readers; left alone, they would say a `factory` key is unknown, that no `factory.*` key may be null, and that sync renders no `factory-decide.yml` or `.jig/roles/`.
- **Options**: A — write the subsection and add a cross-reference to each of those lists, and one sentence to the graph's step 6 (Report); B — write only the subsection.
- **Chosen**: A — the Objective is that "an adopter can switch the factory on from the README alone", and an adopter reads the adoption steps first. Each addition is one line or one list item pointing at the new subsection; nothing else in those steps changed.
- **Effect on plan**: none — contained within Step 12's Files.
- **Plan impact**: minor
- **Revisit if**: n/a

### Decision (Step 12) — The changelog names the README section in words, not as a link
- **Encountered**: the factory-decide entry points the reader at the README's new subsection. A3 tags the release with the changelog's section as its release notes, where a relative `README.md#…` link does not resolve, and no entry in `CHANGELOG.md` uses a link today.
- **Options**: A — name the section in quotes; B — a relative markdown link.
- **Chosen**: A — it reads the same in the file and in the release notes, and matches the changelog's style.
- **Effect on plan**: none — contained within Step 12.
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 12) — No design-review
- **Encountered**: the protocol adds `design-review` when the diff touches a user-facing surface. This step changes only `README.md` and `CHANGELOG.md`: reference documentation, with no component, page, style or product copy the design-principles rule kit judges (states, CTAs, forms, layouts).
- **Options**: A — `code-review` alone, briefed to check every claim in the new text against the code; B — add `design-review`.
- **Chosen**: A — as Steps 8, 9 and 10 decided for their non-UI diffs. The risk in a docs step is a wrong claim about behaviour, which `code-review` checks against the bins and workflows.
- **Effect on plan**: none
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 12) — Review rounds
- **Encountered**: the protocol's adversarial review. Step 12 is a Medium step with two 🟢 files, so one `code-review` reviewer at its default model each round.
- **Options**: A — run rounds until the first clean one; B — n/a.
- **Chosen**: A. Round 1, tree `6fba614`, `code-review` (default model): CHANGES_REQUESTED, 3 blockers (the changelog named the wrong five required keys; it said the graph's render is unchanged without a factory, though two dispatch conditions change; "text outside plain ASCII" overstated the `unclassified` rule, which lets non-ASCII punctuation through), 2 should-fix (the new sentence "no jig job declares a GitHub `environment`" is false; "What is in the box" lacked the four factory bins and `roles/`), 3 nits (the referral-only record job does not resume the run; the relay passes `--log` on every `/decide`; switching off with role overlays). All fixed, except that the same false claim already in adoption step 8 was left and written as a follow-up residual. Round 2, tree `3229101`, `code-review` (default model): PASS, 0 blockers, 0 should-fix, every round-1 item resolved. It was a quiet clean round, so review ended there.
- **Effect on plan**: none
- **Plan impact**: none
- **Revisit if**: n/a

### Decision (Step 12) — Round 2 nits left as they are
- **Encountered**: round 2's two nits, logged rather than fixed because they came from the final clean round.
- **Options**: A — log them; B — fix them and run another round.
- **Chosen**: A. (1) "CHANGELOG.md:11-12, first entry … still says the record job 'then posts the next blocked report or dispatches the stopped wave', with no condition … Fix: add 'when it recorded an answer'." The README section states the condition in full. (2) "config-check counts `uiPaths` among the keys a section has set, so a section that sets only `uiPaths` is also refused. The wording only covers sections that set some of the five." Nothing stated is wrong, and Step 1's decision "A factory section holding only uiPaths is refused as partial" records the rule.
- **Effect on plan**: none
- **Plan impact**: none
- **Revisit if**: an editor touches the changelog's Unreleased section before the release (A3); both are one-clause fixes.
