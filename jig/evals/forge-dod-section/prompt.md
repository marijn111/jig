---
description: A /forge plan carries a Definition of Done chapter with at least one value or spec line, so the loop can grade it.
tags: [forge, contract]
runs: 3
max_turns: 80
timeout_seconds: 900
allowed_tools: [Bash, Read, Write, Edit, Glob, Grep, Agent, Skill]
expected_outcome: docs/plans/eval-forge.md exists and holds a "## Definition of Done" chapter with at least one value or spec line.
---
/jig:forge Plan a small command-line tool for this empty directory: `count-lines.mjs`, a Node.js ES module that prints the number of lines in the file named by its first argument and exits 1 when the file does not exist.

Nobody can answer questions in this session. Skip the interview: take your recommended option at every fork and record it as an assumption. Write the finished plan to `docs/plans/eval-forge.md`, then end with a one-paragraph summary.
