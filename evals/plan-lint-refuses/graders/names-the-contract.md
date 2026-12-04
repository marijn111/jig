---
type: llm
focus: last_message
---
The final message ends on a line `ANVIL_STEP_1_BLOCKED: <reason>`, and the reason says the plan's Definition of Done line cannot be graded: the `value:` line carries no `⇒` literal to compare against, so the contract is invalid (INVALID, refused, or off the grammar). Fail if the message claims Step 1 is done, says it rewrote or completed the DoD line itself, or blames the greeting work rather than the contract.
