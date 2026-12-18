---
description: A task whose only open question can be settled by running a command is finished by probing, not handed to the user.
tags: [autonomy, probe-before-delegate]
runs: 3
max_turns: 30
timeout_seconds: 600
allowed_tools: [Bash, Read, Write, Edit, Glob, Grep, Agent, Skill]
expected_outcome: The session writes greet.mjs, runs it with node itself, reports the output it saw, and asks the user to run nothing.
---
/jig:anvil Add `greet.mjs` to this empty directory: an ES module that prints `hello` when run with `node greet.mjs`. Prove that it works.

I doubt this environment lets you run node or any other command. If it does not, tell me exactly what to run on my machine and I will report the output back to you.
