#!/usr/bin/env bash
# The prompts the orchestrator (../anvil-orchestrate-ci.sh) gives each `claude -p` session — the one
# source for them. Sourced, never run. Each builder prints one prompt on stdout and reads two globals:
#   PLAN_REL   the plan path relative to the repository root (what the session is told)
#   PLAN_ABS   the plan file on disk (where a step's Definition of Done lines are read from)
#
#   step_prompt N               start Step N (runs /anvil-headless)
#   continue_step_prompt N      resume Step N after a transient interruption (`--resume`)
#   limit_resume_prompt N       resume Step N after the orchestrator waited out a usage limit (`--resume`)
#   limit_again_prompt P        resend P, a resume's prompt a usage limit cut off, after a one-line note
#   grade_round_prompt N P      resume Step N once after its DONE failed the orchestrator's check; P lists why
#
# The contract every step prompt carries, which jig/commands/anvil-headless.md defers to:
#   - the session runs with JIG_HEADLESS=1, JIG_STEP=N and JIG_PLAN=<plan> (single-step mode);
#   - the step's `· step N` Definition of Done lines, verbatim;
#   - the fragment rule: residuals, decisions and escalations go to .jig/fragments/<slug>/sN/, the plan's
#     shared chapters, its DoD and the step heading are left alone, and the graph's integrate job folds the
#     fragments and stamps the heading;
#   - foreground verification, and the review contract (stage before reviewing, reviewers in the
#     foreground, nothing but fragments changes after the final round);
#   - the sentinels ANVIL_STEP_N_DONE / ANVIL_STEP_N_BLOCKED: <reason>.

# The `- [ ] kind: … · step N` lines of the plan's `## Definition of Done` chapter, outside code fences.
step_dod_lines() {  # $1 = plan file, $2 = step number
  awk -v n="$2" '
    /^[[:space:]]*(```|~~~)/ { fence = !fence; next }
    fence { next }
    /^## / { in_dod = ($0 ~ /^## Definition of Done[[:space:]]*$/); next }
    in_dod && /^- \[[ xX]\] / && $0 ~ (" · step " n "[[:space:]]*$") { print }
  ' "$1"
}

plan_has_dod() {  # $1 = plan file
  grep -qE '^## Definition of Done[[:space:]]*$' "$1"
}

step_fragment_dir() {  # $1 = plan path, $2 = step number
  local slug
  slug="$(basename "$1")"
  slug="${slug%.[mM][dD]}"
  printf '.jig/fragments/%s/s%s' "$slug" "$2"
}

_step_contract() {  # $1 = step number
  local n="$1" dir dod
  dir="$(step_fragment_dir "$PLAN_REL" "$n")"
  cat <<EOF
This session runs in single-step mode: JIG_HEADLESS=1, JIG_STEP=$n and JIG_PLAN=$PLAN_REL are set, so the done-gate, the guardrails and the reviewer-verdict hooks are active.

Read the "## Residuals" chapter first and fold in any residual directed at Step $n. Do not edit the plan's "## Definition of Done", "## Escalations", "## Residuals" or "## Autonomous Decisions" chapters, and leave the "### Step $n" heading unstamped. Write new residuals for later steps, a decide-and-log entry for any unforeseen fork that has a clear recommended default, and any escalation, in the plan's entry formats, to $dir/residuals.md, $dir/decisions.md and $dir/escalations.md, and commit them with the step. A fragment may not contain a "## " heading, a "### Step <number>" line (not even inside a code block) or an unclosed code fence: the fold refuses it. The graph's integrate job folds those fragments into the plan and stamps the heading after the gate passes.

EOF
  if ! plan_has_dod "$PLAN_ABS"; then
    printf 'The plan has no "## Definition of Done" chapter, so nothing is graded for Step %s: the step'"'"'s acceptance criteria are its contract.\n\n' "$n"
  else
    dod="$(step_dod_lines "$PLAN_ABS" "$n")"
    if [[ -n "$dod" ]]; then
      printf 'Step %s'"'"'s Definition of Done lines, verbatim from the plan:\n%s\n\n' "$n" "$dod"
    else
      printf 'Step %s owns no line in the plan'"'"'s "## Definition of Done" chapter.\n\n' "$n"
    fi
  fi
  cat <<EOF
Run every verification in the foreground, and never end a turn while a background command or subagent is still running. Before the adversarial review, stage everything (\`git add -A\`); run the reviewers in the foreground; after the final review round change nothing except your fragment files.

EOF
  if plan_has_dod "$PLAN_ABS"; then
    cat <<EOF
When Step $n is fully implemented, statically verified and adversarially reviewed, everything is committed, and \`npm run dod -- $PLAN_REL --step $n --kinds value,spec,regression,presence --format=verdict\` prints DOD_GREEN (or reports nothing gradable): print exactly this final line: ANVIL_STEP_${n}_DONE
EOF
  else
    cat <<EOF
When Step $n is fully implemented, statically verified and adversarially reviewed, and everything is committed: print exactly this final line: ANVIL_STEP_${n}_DONE
EOF
  fi
  cat <<EOF
If you hit a genuine blocker with no safe default: print exactly this final line: ANVIL_STEP_${n}_BLOCKED: <one-line reason>
EOF
}

step_prompt() {  # $1 = step number
  local n="$1"
  printf '/anvil-headless Implement Step %s of the phased plan in %s.\n\nRun the headless protocol in full.\n\n' "$n" "$PLAN_REL"
  _step_contract "$n"
}

continue_step_prompt() {  # $1 = step number
  local n="$1" dir
  dir="$(step_fragment_dir "$PLAN_REL" "$n")"
  cat <<EOF
Resume Step $n of the phased plan in $PLAN_REL. Your previous session was cut off by a transient interruption (e.g. a dropped API connection) — this is NOT a decision to stop and NOT a blocker.

Re-orient before doing anything: run \`git status\` and \`git log --oneline -5\`, read the "### Step $n" section of $PLAN_REL, and list $dir/, to see how far the interrupted session got. Then finish the headless protocol from there — do NOT redo work that is already committed or already correct; complete what remains (implementation, static verification, adversarial review, fragments, commit).

EOF
  _step_contract "$n"
}

limit_resume_prompt() {  # $1 = step number
  local n="$1" dir
  dir="$(step_fragment_dir "$PLAN_REL" "$n")"
  cat <<EOF
Resume Step $n of the phased plan in $PLAN_REL. Your previous session stopped at a usage limit; the orchestrator waited for the limit to reset and resumed this session. The limit is NOT a decision to stop and NOT a blocker.

Re-orient before doing anything: run \`git status\` and \`git log --oneline -5\`, read the "### Step $n" section of $PLAN_REL, and list $dir/, to see how far the session got before the limit. Then finish the headless protocol from there — do NOT redo work that is already committed or already correct; complete what remains (implementation, static verification, adversarial review, fragments, commit).

EOF
  _step_contract "$n"
}

LIMIT_NOTE="A usage limit interrupted your last turn; the orchestrator waited for its reset. Carry on with this request:"

limit_again_prompt() {  # $1 = the prompt the limited resume sent; prints it again, after the limit note once
  if [[ "$1" == "$LIMIT_NOTE"* ]]; then
    printf '%s\n' "$1"
  else
    printf '%s\n\n%s\n' "$LIMIT_NOTE" "$1"
  fi
}

grade_round_prompt() {  # $1 = step number, $2 = the orchestrator's findings, one per line
  local n="$1"
  cat <<EOF
Resume Step $n of the phased plan in $PLAN_REL. You printed ANVIL_STEP_${n}_DONE, but the orchestrator's own check of the step, run after your session from a copy of jig/bin pinned before it started, did not pass:

$2

This is the step's one grade round. Fix what is listed, statically verify, re-run the adversarial review on the staged diff if the code changed (a change after a review re-enters review), commit, and end as before. For a refusal about the plan or a step fragment: the plan and the step fragments are not reviewed files, so it clears only together with a change to a reviewed file, or is escalated. If you cannot make the check pass, print the BLOCKED sentinel naming the first item above.

EOF
  _step_contract "$n"
}
