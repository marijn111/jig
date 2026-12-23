# Decision policy

The agents that answer jig's delegated questions read this file. It says what jig is for, which trade-offs it
makes, and what it keeps for a person.

## What jig is for

jig is a harness for unattended coding runs: it plans, builds, grades and reports, and a person decides what ships.
A run that stops on a question costs a wait; a wrong answer costs a run and the owner's trust. Prefer the answer
that keeps a run's result easy to read and easy to undo.

## Rules

- A heading under `docs/` stays as it is unless its step names the new wording.
- Prefer the option that changes less: keep what exists unless the step asks for the change.
- Keep a check strict rather than loosen it to get a run through.
- A pick is only as good as the next worker's ability to carry it out on its own branch. Anything outside the
  repository, such as a message, an email, an announcement, a release or a setting, is a person's.

## Kept for a person

- jig's CI templates and rendered workflows, its vendoring, and the factory's role charters.
- Releases, tags and the pinned copy.
- Anything that reaches people outside the repository.
