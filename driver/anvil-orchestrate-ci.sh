#!/usr/bin/env bash
#
# anvil-orchestrate-ci.sh — the graph worker's driver for one plan step
# ---------------------------------------------------------------------------
# Runs ONE phased step of a plan doc in a FRESH `claude -p` session running
# /anvil-headless, on a GitHub Actions runner (anvil-graph.yml's step workers):
#
#   • NO git worktree. The runner is already an ephemeral, isolated fresh clone,
#     so the step runs IN-PLACE on the checked-out repo.
#   • NO node_modules clone / config copy. The WORKFLOW downloads the prepared file
#     (verify.prepareArtifact) and runs ci.install before this runs.
#   • Creates or continues branch anvil/<slug>-s<N> (or --branch) off the checked-out
#     HEAD, commits the step there and pushes it, unless --no-push (a graph worker
#     passes it; the graph's push job pushes the branch from a bundle). No review,
#     no live-gate, no PR: the graph's integrate job merges the step's branch, folds
#     its fragments and stamps its heading.
#   • Preserves the work on failure: an EXIT trap pushes the branch if the step
#     dies (hard failure, session/usage cap, set -e), so a second run of the same
#     step continues it from origin. No-op with --no-push.
#   • Uses the Max SUBSCRIPTION via CLAUDE_CODE_OAUTH_TOKEN (from `claude
#     setup-token`), set as a secret by the workflow — NOT pay-per-use API.
#
# A run without --step exits 64 and names anvil-graph.yml, which runs every step
# of a plan.
#
# USAGE (from the repo root, inside the workflow; ci.driver names this script):
#   bash <ci.driver> --step N [--branch B] [options] <plan.dir>/<slug>.md
#
# Each run copies this script to ${RUNNER_TEMP:-$TMPDIR}/anvil-orchestrate-<pid>.sh and
# execs the copy, so a step may edit this file while it runs. The copy sources
# its prompt library (lib/anvilPrompts.sh) from the original's directory,
# ANVIL_SCRIPT_DIR.
#
# The step session runs with JIG_HEADLESS=1, JIG_STEP and JIG_PLAN set (the jig
# hooks read them) and writes its residuals, decisions and escalations to
# .jig/fragments/<slug>/s<N>/. Before the step the driver merges origin/<base>,
# unioning .claude/agent-memory/ and the memory.dir the pinned memory-union.mjs
# reads at a trusted pin; a conflict aborts the merge and blocks the step, naming
# the paths. After every
# session the driver refuses one that changed the plan's Definition of Done,
# Escalations, Residuals or Autonomous Decisions chapters or a ✅ DONE stamp,
# restoring the plan before it stops. A DONE sentinel alone does not finish a step:
# jig/bin/step-gate.mjs then grades the step's static DoD lines itself, reads the
# done-gate's record (.anvil-runs/<slug>/dod/step-<N>.json) and requires a reviewer
# verdict on the current tree that traces to a subagent transcript. When that check
# fails, the session is resumed once with what failed (the grade round); when it
# fails again, the step is BLOCKED. The JS checker the guard and the termination
# check run is jig/bin as committed on origin/<ci.baseBranch> (or, when that has no
# jig/bin/fragments.mjs and jig/bin/step-gate.mjs yet, at the dispatch commit),
# extracted again before each use. A graph worker runs this script and its lib/ from
# a copy archived at the run's jig_sha; a run by hand, from the checkout.
#
# The step appends one row to .anvil-runs/<slug>/metrics.jsonl: outcome, wall
# time, grade rounds, transient retries, the failure's class and reason, the
# usage-limit waits and the seconds they took, and the summed duration_ms,
# duration_api_ms, total_cost_usd and modelUsage of its sessions, each also listed.
#
# A session that stops at a usage limit is read by the pinned usage-limit.mjs.
# When its reset is known, at most three hours away, the step has waited fewer
# than two times, and the reset plus a 30-minute margin falls before the job's
# deadline, the driver sleeps until two minutes past the reset and resumes the
# session (a `limit-resume` session, which uses no retry). Otherwise the step
# ends `limited`: .anvil-runs/<slug>/dod/step-<N>.json records the reset and the
# limit's kind, and the branch is preserved as on a hard failure.
# After each session the pinned session-digest.mjs, when the pin has it, writes
# .anvil-runs/<slug>/<log base>.digest.json from the session's transcript.
#
# OPTIONS
#   --step N         The step to run (required): run step N only on --branch
#                    (default anvil/<slug>-s<N>), push it, and stop; the fragments
#                    stay unfolded and the heading unstamped.
#   --no-push        Run the step but do NOT push the branch (validation-only run).
#   --dry-run        Print what it would do (branch, the step's prompt) and exit —
#                    no claude, no branch, no push.
#   --model NAME     Model for the session (default: jig/versions.json
#                    models.implement).
#   --effort LEVEL   Effort for the session (default: jig/versions.json
#                    effort.implement).
#   --fallback-model NAME
#                    Fallback model if the primary is overloaded (default:
#                    jig/versions.json models.fallback). --fallback is an alias.
#   --budget USD     Per-session spend cap via --max-budget-usd (optional).
#   --retries N      Auto-retry the step on a TRANSIENT API failure by resuming
#                    the same session. Default 2; 0 disables.
#   --branch NAME    Branch to create/use (default: anvil/<slug>-s<N>).
#   -h, --help       Show this help.
#
# ENV (set by the workflow):
#   CLAUDE_CODE_OAUTH_TOKEN  Subscription token (required unless ANTHROPIC_API_KEY set).
#   ANVIL_BASE_BRANCH        The branch merged before the step (falls back to the checked-out branch).
#   ANVIL_JIG_PIN_SHA        The run's jig commit, which jig/bin is pinned from (optional).
#   ANVIL_JOB_DEADLINE_EPOCH When the job is killed, in epoch seconds (default: the driver's start + 340 minutes).
#   ANVIL_LIMIT_NOW_EPOCH    The clock a usage-limit wait is judged by, in epoch seconds (tests; default: now).
#   ANVIL_LIMIT_SLEEP_S      Seconds a usage-limit wait sleeps instead of until the reset (tests).
#   JIG_WAVE_ATTEMPT         The wave's attempt, how many times the graph re-dispatched it (optional; the
#                            metrics row's wave_attempt, null without it).
#
# Requires on the runner: claude, jq, git, node (all present on ubuntu-latest
# after `npm i -g @anthropic-ai/claude-code`). Static verification only — no
# sandbox, no deploy.

# Bash reads a script as it runs, so this block must stay first and whole: it
# re-runs the script from a private copy before anything else executes.
if [[ "${ANVIL_EXECED:-}" != 1 || "${ANVIL_SELF_COPY:-}" != "${BASH_SOURCE[0]}" \
      || ! "${BASH_SOURCE[0]##*/}" =~ ^anvil-orchestrate-[0-9]+\.sh$ ]]; then
  ANVIL_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  ANVIL_SELF_COPY="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/anvil-orchestrate-$$.sh"
  cp "${BASH_SOURCE[0]}" "$ANVIL_SELF_COPY" || { printf 'ERROR: cannot copy %s to %s\n' "${BASH_SOURCE[0]}" "$ANVIL_SELF_COPY" >&2; exit 1; }
  export ANVIL_SCRIPT_DIR ANVIL_SELF_COPY
  ANVIL_EXECED=1 exec bash "$ANVIL_SELF_COPY" "$@"
fi
export -n ANVIL_EXECED ANVIL_SCRIPT_DIR ANVIL_SELF_COPY
unset JIG_CROSS_REVIEW_KEY
rm -f "$ANVIL_SELF_COPY"
trap 'rm -rf "${JIG_PIN:-}"' EXIT

set -euo pipefail

[[ "${NODE_OPTIONS:-}" =~ --max[-_]old[-_]space[-_]size= ]] || export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=4096"

# The loop's own git calls run no hook a session may have planted (.git/hooks, core.hooksPath, core.fsmonitor, a
# signing program) and read no object a session swapped with `git replace`. Not exported: `claude` sessions keep their git.
git() { command git --no-replace-objects -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.ignoreStat=false -c commit.gpgSign=false "$@"; }

# The prompt builders are unit-tested in jig/__tests__/anvilPrompts.test.ts.
LIBS_SOURCED=()
for lib in anvilPrompts.sh; do
  # shellcheck source=/dev/null
  source "$ANVIL_SCRIPT_DIR/lib/$lib"
  LIBS_SOURCED+=( "$ANVIL_SCRIPT_DIR/lib/$lib" )
done

# ---------------------------------------------------------------------------
# Args & defaults
# ---------------------------------------------------------------------------
STEP=""
DO_PUSH=1
DRY_RUN=0
MODEL=""
EFFORT=""
FALLBACK=""
BUDGET=""
RETRIES=2
BRANCH=""
PLAN_INPUT=""

usage() { awk 'NR==1{next} /^#/{sub(/^# ?/,"");print;next} {exit}' "$ANVIL_SCRIPT_DIR/anvil-orchestrate-ci.sh"; }
retired() {
  echo "anvil-orchestrate-ci: sequential mode was retired; dispatch anvil-graph.yml (gh workflow run anvil-graph.yml -f plan=<plan> -f base=<ci.baseBranch>)" >&2
  exit 64
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --step)      STEP="$2"; shift 2 ;;
    --start|--end|--no-review|--live-gate|--synth-gate|--force-gate|--force-synth) retired ;;
    --no-push)   DO_PUSH=0; shift ;;
    --dry-run)   DRY_RUN=1; shift ;;
    --model)     MODEL="$2"; shift 2 ;;
    --effort)    EFFORT="$2"; shift 2 ;;
    --fallback|--fallback-model) FALLBACK="$2"; shift 2 ;;
    --budget)    BUDGET="$2"; shift 2 ;;
    --retries)   RETRIES="$2"; shift 2 ;;
    --branch)    BRANCH="$2"; shift 2 ;;
    -h|--help)   usage; exit 0 ;;
    -*)          echo "Unknown option: $1" >&2; usage; exit 2 ;;
    *)           PLAN_INPUT="$1"; shift ;;
  esac
done
[[ -n "$STEP" ]] || retired

log()  { printf '%s %s\n' "$(date -u '+%H:%M:%SZ')" "$*"; }
die()  { printf 'ERROR: %s\n' "$*" >&2; flush_metrics "${STEP_OUTCOME:-failed}"; exit 1; }

block_step() {  # $1 = step, $2 = one-line reason for the sentinel, $3 = the error to die with
  printf 'ANVIL_STEP_%s_BLOCKED: %s\n' "$1" "$2"
  STEP_OUTCOME=blocked
  die "$3"
}

# One metrics row for the step, owed from the moment it starts (METRICS_PENDING = "step:<N>") and written
# once, by whichever path ends it. Each `claude` run appends its result's figures to SESSIONS_LOG, which
# the row lists and sums.
METRICS_PENDING=""
SESSIONS_LOG=""
SESSION_KIND=""
GRADE_ROUNDS=0
STEP_OUTCOME=""
FAILURE_CLASS=""; FAILURE_REASON=""
LIMIT_WAITS=0; LIMIT_WAIT_S=0
metrics_start() {  # $1 = "step:<N>", $2 = sessions log
  METRICS_PENDING="$1"; SESSIONS_LOG="$2"; GRADE_ROUNDS=0; STEP_OUTCOME=""
  FAILURE_CLASS=""; FAILURE_REASON=""; LIMIT_WAITS=0; LIMIT_WAIT_S=0
  METRICS_T0="$(date +%s)"; METRICS_STARTED="$(date -u +%FT%TZ)"
  : > "$SESSIONS_LOG"
}
flush_metrics() {  # $1 = outcome; never fails
  [[ -n "${METRICS_PENDING:-}" && -n "${LOG_DIR:-}" ]] || return 0
  local what="$METRICS_PENDING" sessions='[]'
  METRICS_PENDING=""
  if [[ -s "$SESSIONS_LOG" ]]; then sessions="$(jq -cs . "$SESSIONS_LOG" 2>/dev/null)" || sessions='[]'; fi
  jq -cn --argjson s "$sessions" --arg plan "${PLAN_REL:-}" --arg kind "${what%%:*}" --arg step "${what#*:}" \
    --arg outcome "$1" --argjson rounds "${GRADE_ROUNDS:-0}" --arg started "${METRICS_STARTED:-}" \
    --arg fclass "${FAILURE_CLASS:-}" --arg freason "${FAILURE_REASON:-}" \
    --argjson waits "${LIMIT_WAITS:-0}" --argjson waited "${LIMIT_WAIT_S:-0}" --argjson attempt "${WAVE_ATTEMPT:-null}" \
    --arg ended "$(date -u +%FT%TZ)" --argjson wall "$(( $(date +%s) - ${METRICS_T0:-$(date +%s)} ))" '
    def total(f): [ $s[] | f | numbers ] | add // 0;
    { schema: 1, plan: $plan, kind: $kind, step: (if $step == "" then null else ($step | tonumber) end),
      outcome: $outcome, started_at: $started, ended_at: $ended, wall_s: $wall,
      duration_ms: total(.duration_ms), duration_api_ms: total(.duration_api_ms),
      total_cost_usd: total(.total_cost_usd), num_turns: total(.num_turns),
      grade_rounds: $rounds, transient_retries: ([ $s[] | select(.kind == "retry") ] | length),
      failure_class: (if $fclass == "" then null else $fclass end),
      failure_reason: (if $freason == "" then null else $freason[0:200] end),
      limit_waits: $waits, limit_wait_s: $waited, wave_attempt: $attempt,
      modelUsage: (reduce ($s[] | (.modelUsage // {}) | objects | to_entries[]) as $m ({};
        .[$m.key] = (reduce ($m.value | objects | to_entries[]) as $f (.[$m.key] // {};
          .[$f.key] = (if ($f.value | type) != "number" or ((.[$f.key] // 0) | type) != "number" then $f.value
                       elif $f.key == "contextWindow" or $f.key == "maxOutputTokens" then ([ (.[$f.key] // 0), $f.value ] | max)
                       else (.[$f.key] // 0) + $f.value end))))),
      sessions: $s }' >> "$LOG_DIR/metrics.jsonl" 2>/dev/null \
    || printf 'WARN: could not append the %s metrics row to %s\n' "$what" "$LOG_DIR/metrics.jsonl" >&2
  return 0
}

# ---------------------------------------------------------------------------
# Preflight
# ---------------------------------------------------------------------------
[[ -n "$PLAN_INPUT" ]] || { usage; die "no plan file given"; }
command -v claude >/dev/null || die "claude CLI not found (workflow must 'npm i -g @anthropic-ai/claude-code')"
command -v jq     >/dev/null || die "jq not found on PATH"
type -P git       >/dev/null || die "git not found on PATH"
command -v node   >/dev/null || die "node not found on PATH"
if [[ "$DRY_RUN" != 1 && -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" && -z "${ANTHROPIC_API_KEY:-}" ]]; then
  die "no Claude auth: set CLAUDE_CODE_OAUTH_TOKEN (from 'claude setup-token') as a repo secret"
fi

WORK_DIR="$(git rev-parse --show-toplevel)"
[[ -n "$WORK_DIR" ]] || die "not inside a git repository"

PLAN_ABS="$(cd "$(dirname "$PLAN_INPUT")" && pwd)/$(basename "$PLAN_INPUT")"
[[ -f "$PLAN_ABS" ]] || die "plan file not found: $PLAN_INPUT"
PLAN_REL="${PLAN_ABS#"$WORK_DIR"/}"
[[ "$PLAN_REL" != /* ]] || die "plan must live inside the repo ($WORK_DIR)"

cd "$WORK_DIR"
SLUG="$(basename "$PLAN_ABS" .md)"
FRAGMENT_ROOT="$(dirname "$(step_fragment_dir "$PLAN_REL" 1)")"
# Validate as an integer BEFORE any (( … )) arithmetic: bash arithmetic evaluates a
# variable's string value recursively, so a non-numeric value like `TOTAL[$(cmd)]`
# would execute `cmd` (an injection sink). Mirror the RETRIES guard.
[[ "$STEP" =~ ^[1-9][0-9]*$ ]] || die "--step must be a positive integer (got: $STEP)"
[[ -n "$BRANCH" ]] || BRANCH="anvil/${SLUG}-s${STEP}"
# The branch merged before the step = the one the workflow checked out (env is robust to a detached HEAD).
BASE_BRANCH="${ANVIL_BASE_BRANCH:-$(git rev-parse --abbrev-ref HEAD)}"

# Count phased steps ONCE, now, before the session edits the plan doc (so the
# count is immune to the `### Decision (Step N)` headings a session may append).
TOTAL="$(grep -cE '^### Step [0-9]+' "$PLAN_ABS" || true)"
[[ "$TOTAL" -gt 0 ]] || die "no '### Step N' headings found in $PLAN_REL"
(( STEP <= TOTAL )) || die "--step $STEP out of range (1..$TOTAL)"
[[ "$BRANCH" != "$BASE_BRANCH" ]] || die "--step pushes its branch; --branch must differ from the base ($BASE_BRANCH)"
[[ "$RETRIES" =~ ^[0-9]+$ ]] || die "--retries must be a non-negative integer (got: $RETRIES)"
HELPER_LIMIT_S="${ANVIL_HELPER_LIMIT_S:-0}"
RETRY_DELAY_S="${ANVIL_RETRY_DELAY_S:-20}"
[[ "$HELPER_LIMIT_S" =~ ^(0|[1-9][0-9]{0,8})$ ]] || die "ANVIL_HELPER_LIMIT_S must be a non-negative integer without leading zeros (got: $HELPER_LIMIT_S)"
[[ "$RETRY_DELAY_S" =~ ^(0|[1-9][0-9]{0,8})$ ]] || die "ANVIL_RETRY_DELAY_S must be a non-negative integer without leading zeros (got: $RETRY_DELAY_S)"
(( RETRY_DELAY_S <= 20 )) || RETRY_DELAY_S=20
LIMIT_NOW_EPOCH="${ANVIL_LIMIT_NOW_EPOCH:-}"
LIMIT_SLEEP_S="${ANVIL_LIMIT_SLEEP_S:-}"
[[ -z "$LIMIT_NOW_EPOCH" || "$LIMIT_NOW_EPOCH" =~ ^[1-9][0-9]{0,11}$ ]] || die "ANVIL_LIMIT_NOW_EPOCH must be epoch seconds (got: $LIMIT_NOW_EPOCH)"
[[ -z "$LIMIT_SLEEP_S" || "$LIMIT_SLEEP_S" =~ ^(0|[1-9][0-9]{0,8})$ ]] || die "ANVIL_LIMIT_SLEEP_S must be a non-negative integer without leading zeros (got: $LIMIT_SLEEP_S)"
limit_now() { if [[ -n "$LIMIT_NOW_EPOCH" ]]; then printf '%s\n' "$LIMIT_NOW_EPOCH"; else date +%s; fi; }
DEADLINE_EPOCH="${ANVIL_JOB_DEADLINE_EPOCH:-}"
if [[ -z "$DEADLINE_EPOCH" ]]; then
  DEADLINE_EPOCH=$(( $(limit_now) + 340 * 60 ))
elif [[ ! "$DEADLINE_EPOCH" =~ ^[1-9][0-9]{0,11}$ ]]; then
  die "ANVIL_JOB_DEADLINE_EPOCH must be epoch seconds (got: $DEADLINE_EPOCH)"
fi
WAVE_ATTEMPT=null
if [[ -n "${JIG_WAVE_ATTEMPT:-}" ]]; then
  [[ "$JIG_WAVE_ATTEMPT" =~ ^0*([0-9]{1,9})$ ]] || die "JIG_WAVE_ATTEMPT must be a non-negative integer (got: $JIG_WAVE_ATTEMPT)"
  WAVE_ATTEMPT=$(( 10#${BASH_REMATCH[1]} ))
fi

VERSIONS="$WORK_DIR/jig/versions.json"
[[ -f "$VERSIONS" ]] || die "no $VERSIONS (the pinned models live there)"
version_of() { jq -r "$1 // empty | tostring" "$VERSIONS" 2>/dev/null || true; }
STEP_MODEL="${MODEL:-$(version_of .models.implement)}"
STEP_EFFORT="${EFFORT:-$(version_of .effort.implement)}"
[[ -n "$FALLBACK" ]] || FALLBACK="$(version_of .models.fallback)"
SUBAGENT_MODEL="$(version_of .models.review)"
AUTO_COMPACT="$(version_of .autoCompactWindow)"
[[ -n "$STEP_MODEL" ]] || die "$VERSIONS names no models.implement (or pass --model)"

LOG_DIR="$WORK_DIR/.anvil-runs/$SLUG"
mkdir -p "$LOG_DIR"
JIG_PIN=""
PIN_FROM=""
FRAGMENTS_JS=""
CONFIG_BASE="$(jq -r '.ci.baseBranch // empty' "$WORK_DIR/jig.config.json" 2>/dev/null || true)"
[[ "$CONFIG_BASE" != "$BRANCH" ]] || CONFIG_BASE=""
MERGE_BASE="$BASE_BRANCH"
if [[ "$MERGE_BASE" == "HEAD" || -z "$MERGE_BASE" ]]; then
  MERGE_BASE="$CONFIG_BASE"
fi
PIN_BASE="$CONFIG_BASE"

log "Plan:      $PLAN_REL ($TOTAL steps; running step $STEP)"
log "Branch:    $BRANCH  (merged before the step: ${MERGE_BASE:+origin/}${MERGE_BASE:-nothing})"
log "Model:     $STEP_MODEL/${STEP_EFFORT:-default}${FALLBACK:+ (fallback: $FALLBACK)}"
log "Push:      $([[ $DO_PUSH == 1 ]] && echo yes || echo no)"
log "Auth:      $([[ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]] && echo 'subscription (CLAUDE_CODE_OAUTH_TOKEN)' || echo 'ANTHROPIC_API_KEY (pay-per-use)')"

DOD_STEP_TIMEOUT_S=300
RUN_NODE_PL='use POSIX ();
my ($limit, @cmd) = @ARGV;
my ($pid, $got);
my %num = (HUP => 1, INT => 2, QUIT => 3, TERM => 15);
my $old = POSIX::SigSet->new;
POSIX::sigprocmask(POSIX::SIG_BLOCK(), POSIX::SigSet->new(POSIX::SIGHUP(), POSIX::SIGINT(), POSIX::SIGQUIT(), POSIX::SIGTERM(), POSIX::SIGALRM()), $old);
for my $s (grep { ($SIG{$_} // "") ne "IGNORE" } keys %num) { $SIG{$s} = sub { $got //= $s; kill $s eq "QUIT" ? "TERM" : $s, -$pid if $pid; }; }
$SIG{ALRM} = sub {
  print STDERR ((($cmd[1] // $cmd[0]) =~ s{.*/}{}r) . " outlived its time limit of $limit s\n");
  kill "TERM", -$pid;
  for (1 .. 50) { waitpid $pid, POSIX::WNOHANG(); last unless kill 0, -$pid; select undef, undef, undef, 0.2; }
  kill "KILL", -$pid;
  exit 124;
};
$pid = fork;
if (!defined $pid) { print STDERR "fork: $!\n"; exit 127; }
if (!$pid) {
  $SIG{$_} = "DEFAULT" for grep { ref $SIG{$_} } (keys %num), "ALRM";
  setpgrp(0, 0) or do { print STDERR "setpgrp: $!\n"; POSIX::_exit(127); };
  POSIX::sigprocmask(POSIX::SIG_SETMASK(), $old);
  exec { $cmd[0] } @cmd;
  print STDERR "exec $cmd[0]: $!\n";
  POSIX::_exit(127);
}
setpgrp $pid, $pid;
alarm $limit;
POSIX::sigprocmask(POSIX::SIG_SETMASK(), $old);
waitpid $pid, 0;
my $st = $?;
alarm 0;
kill "KILL", -$pid;
exit 128 + $num{$got} if $got;
exit($st & 127 ? 128 + ($st & 127) : $st >> 8);'
run_node() {  # $1 = time limit in seconds, then node's arguments; exits 124 past the limit, 127 when node cannot start, 128+n on a signal
  local limit="$1"; shift
  (( HELPER_LIMIT_S == 0 || HELPER_LIMIT_S >= limit )) || limit="$HELPER_LIMIT_S"
  PERL_BADLANG=0 perl -e "$RUN_NODE_PL" "$limit" node "$@" </dev/null
}

# ---------------------------------------------------------------------------
# CI setup: git identity + the working branch (in-place, no worktree)
# ---------------------------------------------------------------------------
UNION_ATTRIBUTE='.claude/agent-memory/** merge=union'
setup_ci() {
  git config user.name  >/dev/null 2>&1 || git config user.name  "anvil-loop[bot]"
  git config user.email >/dev/null 2>&1 || git config user.email "anvil-loop@users.noreply.github.com"
  # Reviewer memory is appended to by every step, so the loop's own merges union it rather than stop on it.
  local attrs; attrs="$(git rev-parse --git-path info/attributes)"
  mkdir -p "$(dirname "$attrs")"
  grep -qxF -- "$UNION_ATTRIBUTE" "$attrs" 2>/dev/null || printf '%s\n' "$UNION_ATTRIBUTE" >> "$attrs"
  local memory_line
  memory_line="$(memory_union_line)" || memory_line=""
  if [[ -n "$memory_line" ]]; then
    grep -qxF -- "$memory_line" "$attrs" 2>/dev/null || printf '%s\n' "$memory_line" >> "$attrs"
    log "Union:     $memory_line (memory.dir at $(git rev-parse --short "$PIN_SHA"))"
  fi
  if git show-ref --verify --quiet "refs/heads/$BRANCH"; then
    log "Switching to existing branch $BRANCH"
    git checkout -q "$BRANCH"
  elif remote_branch_exists; then
    git fetch -q origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" || die "cannot fetch $BRANCH from origin"
    log "Continuing branch $BRANCH from origin ($(git rev-parse --short "refs/remotes/origin/$BRANCH"))"
    git checkout -q -B "$BRANCH" "refs/remotes/origin/$BRANCH"
  else
    log "Creating branch $BRANCH off $(git rev-parse --short HEAD)"
    git checkout -q -b "$BRANCH"
  fi
}

memory_union_line() {  # prints the pinned memory-union.mjs line, or nothing when the pin is untrusted, lacks it, or it fails
  local bin="$JIG_PIN/bin/memory-union.mjs" line rc=0
  if [[ "$PIN_FROM" != base && "$PIN_FROM" != env ]]; then
    log "Union:     no memory directory (jig/bin pinned from the dispatch commit, which a worker branch can change)" >&2
    return 0
  fi
  if [[ ! -f "$bin" ]]; then
    log "Union:     no memory directory (the pinned jig/bin has no memory-union.mjs)" >&2
    return 0
  fi
  line="$(run_node 300 "$bin" --ref "$PIN_SHA" --root "$WORK_DIR")" || rc=$?
  if (( rc != 0 )) || [[ ! "$line" =~ ^[^[:space:]]+/\*\*\ merge=union$ ]]; then
    [[ -z "$line" && "$rc" == 0 ]] || log "Union:     no memory directory (memory-union.mjs exit $rc)" >&2
    return 0
  fi
  printf '%s\n' "$line"
}

remote_branch_exists() {  # 0 when origin has $BRANCH, 1 when it does not; dies when origin cannot be asked
  local rc=0
  git ls-remote --exit-code origin "refs/heads/$BRANCH" >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) return 0 ;;
    2) return 1 ;;
  esac
  [[ "$DO_PUSH" == 1 ]] || { log "  (origin unreachable, exit $rc — --no-push run, starting $BRANCH locally)"; return 1; }
  die "cannot ask origin whether $BRANCH exists (git ls-remote exit $rc)"
}

merge_base_branch() {  # $1 = step number; BLOCKs the step on a conflict
  local n="$1" ref="refs/remotes/origin/$MERGE_BASE" conflicts attr_tree
  if [[ -z "$MERGE_BASE" ]]; then
    log "  merge: no base branch to merge (detached, with no ci.baseBranch) — not merging"
    return 0
  fi
  git fetch -q origin "+refs/heads/$MERGE_BASE:$ref" >>"$LOG_DIR/merge.log" 2>&1 \
    || log "  ⚠ could not fetch origin/$MERGE_BASE (see $LOG_DIR/merge.log) — merging the last fetched copy"
  if ! git rev-parse -q --verify "$ref" >/dev/null; then
    log "  ⚠ no origin/$MERGE_BASE to merge — continuing on $(git rev-parse --short HEAD)"
    return 0
  fi
  if git merge-base --is-ancestor "$ref" HEAD; then
    log "  merge: already contains origin/$MERGE_BASE"
    return 0
  fi
  if [[ -n "$(git diff --name-only "HEAD...$ref" -- .github/workflows 2>/dev/null)" ]]; then
    log "  ⚠ origin/$MERGE_BASE changed .github/workflows/ — not merging it (this loop's token cannot push workflow files); merge it into $BRANCH by hand"
    echo "::warning::$BRANCH was not merged with origin/$MERGE_BASE before step $n: the base changed .github/workflows/, which this loop's token cannot push"
    return 0
  fi
  attr_tree="$(git --no-replace-objects rev-parse -q --verify "$ref^{commit}")" || attr_tree="$(git hash-object -t tree /dev/null)"
  if git --no-replace-objects --attr-source="$attr_tree" -c core.attributesFile=/dev/null -c merge.default=text merge --no-edit -q "$ref" >>"$LOG_DIR/merge.log" 2>&1; then
    log "  merged origin/$MERGE_BASE → $(git rev-parse --short HEAD)"
    return 0
  fi
  conflicts="$(git -c core.quotePath=false diff --name-only --diff-filter=U | paste -sd ',' - | sed 's/,/, /g')"
  git merge --abort >/dev/null 2>&1 || true
  block_step "$n" "merging origin/$MERGE_BASE conflicts in: ${conflicts:-(no conflicted path listed; see $LOG_DIR/merge.log)}" \
    "Step $n: merging origin/$MERGE_BASE failed — resolve it on $BRANCH by hand, then resume."
}

# jig/bin as committed on origin/<ci.baseBranch> (so a graph worker never trusts a guard an anvil/*
# branch changed), else at the dispatch commit (no ci.baseBranch, or that base lacks one of
# PIN_REQUIRES yet); extracted from git objects, with no filter, before every use and checked against the
# content recorded before the first session, so a session that rewrites the copy or the object store is undone or stopped.
# ANVIL_JIG_PIN_SHA (a graph worker's run-wide jig_sha) overrides both, so every leg of a run is judged by
# the same commit however far origin/<ci.baseBranch> has moved since the run started.
PIN_REQUIRES=( fragments.mjs step-gate.mjs preflight.mjs guardrail.mjs dod-stop-gate.mjs review-artifact.mjs )
PIN_MANIFEST=""
pin_jig() {
  local base_ref="refs/remotes/origin/$PIN_BASE" from="the dispatch commit" f
  PIN_SHA="$(git rev-parse HEAD)"; PIN_FROM="dispatch"
  if [[ -n "$PIN_BASE" ]]; then
    git fetch -q origin "+refs/heads/$PIN_BASE:$base_ref" >/dev/null 2>&1 || true
    local has=1
    for f in "${PIN_REQUIRES[@]}"; do git cat-file -e "$base_ref:jig/bin/$f" 2>/dev/null || has=0; done
    if (( has )); then
      PIN_SHA="$(git rev-parse "$base_ref")"; from="origin/$PIN_BASE"; PIN_FROM="base"
    fi
  fi
  if [[ -n "${ANVIL_JIG_PIN_SHA:-}" ]]; then
    [[ "$ANVIL_JIG_PIN_SHA" =~ ^[0-9a-f]{40}$ ]] || die "ANVIL_JIG_PIN_SHA must be a 40-hex commit id (got: $ANVIL_JIG_PIN_SHA)"
    for f in "${PIN_REQUIRES[@]}"; do
      git cat-file -e "$ANVIL_JIG_PIN_SHA:jig/bin/$f" 2>/dev/null || die "ANVIL_JIG_PIN_SHA $ANVIL_JIG_PIN_SHA carries no jig/bin/$f (or is not in this checkout)"
    done
    PIN_SHA="$ANVIL_JIG_PIN_SHA"; from="ANVIL_JIG_PIN_SHA"; PIN_FROM="env"
  fi
  log "Pinned:    jig/bin from $from ($(git rev-parse --short "$PIN_SHA"))"
  JIG_PIN="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/jig-pinned.XXXXXX")" || die "cannot create a directory to pin jig/bin in"
  JIG_PIN="$(cd "$JIG_PIN" && pwd -P)"
  FRAGMENTS_JS="$JIG_PIN/bin/fragments.mjs"
  STEP_GATE_JS="$JIG_PIN/bin/step-gate.mjs"
  PLAN_BEFORE_UNTRACKED="$JIG_PIN/plan-at-session-start.md"
  repin_jig
}

repin_jig() {
  local mode type oid path f
  rm -rf "${JIG_PIN:?}/bin"
  while IFS=$' \t' read -r -d '' mode type oid path; do
    [[ "$type" == blob ]] || continue
    mkdir -p "$JIG_PIN/$(dirname "${path#jig/}")"
    git cat-file blob "$oid" > "$JIG_PIN/${path#jig/}" || hold_and_die "cannot extract $path at $PIN_SHA"
  done < <(git ls-tree --full-tree -r -z "$PIN_SHA" -- jig/bin)
  for f in "${PIN_REQUIRES[@]}"; do
    [[ -f "$JIG_PIN/bin/$f" ]] || hold_and_die "no jig/bin/$f committed at $PIN_SHA"
  done
  local manifest
  manifest="$(cd "$JIG_PIN" && find bin -type f | LC_ALL=C sort | while IFS= read -r f; do printf '%s %s\n' "$f" "$(git hash-object --no-filters -- "$f")"; done)"
  [[ -n "$manifest" ]] || hold_and_die "cannot hash the pinned jig/bin"
  if [[ -z "$PIN_MANIFEST" ]]; then PIN_MANIFEST="$manifest"
  elif [[ "$manifest" != "$PIN_MANIFEST" ]]; then hold_and_die "jig/bin at $PIN_SHA no longer matches what was pinned before the first session: this clone's git objects were changed"
  fi
}

# A worker never changes these plan chapters. After a session both the plan on disk and the plan
# committed at HEAD are compared with its text at <sha>; on a refusal, or when the guard cannot run,
# the plan is put back as it was at <sha> in its own commit, and the commit is checked, so neither a
# preserve push nor a resume carries the edit forward. A restore that does not land holds every push.
# Returns 0 unchanged, 1 refused (GUARD_CHANGED or GUARD_HIDDEN), 2 guard error (GUARD_ERROR).
guard_plan() {  # $1 = pre-session sha
  local sha="$1" before="$JIG_PIN/plan-before.md" head_copy="$JIG_PIN/plan-at-head.md" out rc=0 target hidden what tip
  GUARD_CHANGED=""; GUARD_ERROR=""; GUARD_HIDDEN=""
  [[ "$sha" != "${PLAN_BASE_AT:-}" || -z "${PLAN_BASE_OID:-}" ]] || git cat-file -e "$sha:$PLAN_REL" 2>/dev/null \
    || hold_and_die "$PLAN_REL at $sha no longer resolves: this clone's git objects were changed"
  if git cat-file -e "$sha:$PLAN_REL" 2>/dev/null; then
    git show "$sha:$PLAN_REL" > "$before" || hold_and_die "cannot read $PLAN_REL at $sha"
    [[ "$sha" != "${PLAN_BASE_AT:-}" || "$(git hash-object --no-filters -- "$before")" == "$PLAN_BASE_OID" ]] \
      || hold_and_die "$PLAN_REL at $sha no longer matches what it held when the step started: this clone's git objects were changed"
  else
    cp "$PLAN_BEFORE_UNTRACKED" "$before" || hold_and_die "cannot read the plan snapshot $PLAN_BEFORE_UNTRACKED"
    [[ "$(git hash-object --no-filters -- "$before")" == "$PLAN_SNAPSHOT_OID" ]] || hold_and_die "the plan snapshot $PLAN_BEFORE_UNTRACKED changed during the session"
  fi
  [[ -s "$before" ]] || hold_and_die "the pre-session copy of $PLAN_REL is empty"
  repin_jig
  tip="$(git rev-parse -q --verify HEAD)" || tip=""
  if [[ -z "$tip" ]]; then
    rc=2; out="HEAD does not resolve"
  elif ! hidden="$(plan_index_bits)"; then
    rc=2; out="cannot read the index entry of $PLAN_REL"
  elif [[ -n "$hidden" ]]; then
    GUARD_HIDDEN="$hidden"
  else
    for target in "$PLAN_REL" HEAD; do
      if [[ "$target" == HEAD ]]; then
        git cat-file -e "$sha:$PLAN_REL" 2>/dev/null || git cat-file -e "$tip:$PLAN_REL" 2>/dev/null || break
        if ! git show "$tip:$PLAN_REL" > "$head_copy" 2>/dev/null; then
          rc=2; out="$PLAN_REL is missing from HEAD"; break
        fi
        target="$head_copy"
      fi
      rc=0
      out="$(run_node 300 "$FRAGMENTS_JS" guard --plan "$target" --before "$before" --shared --root "$WORK_DIR" 2>&1)" || rc=$?
      [[ "$rc" == 0 && "$out" == "CHAPTERS_OK" ]] || break
    done
    if [[ "$rc" == 0 && "$out" == "CHAPTERS_OK" ]]; then
      GUARDED_TIP="$tip"; GUARDED_SHA="$sha"
      return 0
    fi
  fi
  if [[ -n "$GUARD_HIDDEN" ]]; then
    what="marked it $GUARD_HIDDEN"
  elif [[ "$rc" == 1 && "$out" == "CHAPTERS_CHANGED: "* ]]; then
    GUARD_CHANGED="${out#CHAPTERS_CHANGED: }"; what="edited $GUARD_CHANGED"
  else
    GUARD_ERROR="exit $rc: ${out:0:200}"; what="edited it (the guard could not run)"
  fi
  git update-index --no-skip-worktree -- "$PLAN_REL" >/dev/null 2>&1 || true
  git update-index --no-assume-unchanged -- "$PLAN_REL" >/dev/null 2>&1 || true
  { mkdir -p "$(dirname "$PLAN_ABS")" && rm -rf "$PLAN_ABS" && cp "$before" "$PLAN_ABS"; } 2>/dev/null \
    || hold_and_die "could not write $PLAN_REL back after a refused session"
  git add -- "$PLAN_REL" >/dev/null 2>&1 || true
  if git cat-file -e "HEAD:$PLAN_REL" 2>/dev/null && git show "HEAD:$PLAN_REL" | cmp -s - "$before"; then
    :
  else
    git commit -q --no-verify \
      -m "anvil: restore $PLAN_REL — a session $what" -- "$PLAN_REL" >/dev/null 2>&1 || true
  fi
  tip="$(git rev-parse -q --verify HEAD)" || tip=""
  [[ -n "$tip" ]] && git show "$tip:$PLAN_REL" 2>/dev/null | cmp -s - "$before" \
    || hold_and_die "the commit restoring $PLAN_REL did not land"
  [[ -z "$(plan_index_bits || echo unreadable)" ]] || hold_and_die "the index entry of $PLAN_REL still hides it from git add after the restore"
  GUARDED_TIP="$tip"; GUARDED_SHA="$sha"
  if [[ -n "$GUARD_CHANGED" || -n "$GUARD_HIDDEN" ]]; then return 1; fi
  return 2
}

plan_index_bits() {
  local entry
  entry="$(git --literal-pathspecs ls-files -v -- "$PLAN_REL")" || return 1
  case "${entry:0:1}" in
    S|s) echo skip-worktree ;;
    [[:lower:]]) echo assume-unchanged ;;
  esac
}

hold_and_die() {  # a branch whose guarded plan could not be put back is never pushed
  HOLD_PUSH="$1"
  settle_local_branch || true
  die "$1 — $BRANCH is NOT pushed; inspect it on the runner"
}

guard_session() {  # $1 = pre-session sha, $2 = who ("the session", "the step commit") -> 0 or 1 (GUARD_SAID set)
  local grc=0 head_ref moved=""
  head_ref="$(git symbolic-ref -q HEAD || echo "a detached HEAD")"
  if [[ "$head_ref" != "refs/heads/$BRANCH" ]]; then
    moved="$head_ref"
    git checkout -q -f "$BRANCH" >/dev/null 2>&1 || hold_and_die "$2 left $moved checked out and $BRANCH cannot be checked out again"
  fi
  guard_plan "$1" || grc=$?
  SESSION_GUARD_SHA=""
  case "$grc" in
    0) [[ -z "$moved" ]] && return 0
       GUARD_SAID="$2 left $moved checked out instead of $BRANCH (the loop checked $BRANCH out again; work outside it is not kept)" ;;
    1) GUARD_SAID="$2 edited plan chapters a worker never edits ($GUARD_CHANGED)"
       [[ -z "$GUARD_HIDDEN" ]] || GUARD_SAID="$2 marked $PLAN_REL $GUARD_HIDDEN in the index, which hides it from git add" ;;
    *) GUARD_SAID="the plan guard could not run after $2 ($GUARD_ERROR); $PLAN_REL was restored" ;;
  esac
  return 1
}

session_env() {  # $1 = step number -> sets SESSION_ENV
  SESSION_ENV=( JIG_HEADLESS=1 )
  [[ -n "$SUBAGENT_MODEL" ]] && SESSION_ENV+=( "CLAUDE_CODE_SUBAGENT_MODEL=$SUBAGENT_MODEL" )
  [[ -n "$AUTO_COMPACT" ]] && SESSION_ENV+=( "CLAUDE_CODE_AUTO_COMPACT_WINDOW=$AUTO_COMPACT" )
  SESSION_ENV+=( "JIG_STEP=$1" "JIG_PLAN=$PLAN_REL" "JIG_HOOK_ROOT=$JIG_PIN" )
}

# ---------------------------------------------------------------------------
# Runner (in-place — no worktree cd)
# ---------------------------------------------------------------------------
RESUME_SID=""
run_claude() {  # $1=prompt $2=log-basename [extra claude args...] -> sets RESULT RC IS_ERROR SUBTYPE SID REASON LAST_OUT ANSWERED
  local prompt="$1" base="$2"; shift 2
  local out="$LOG_DIR/$base.json" err="$LOG_DIR/$base.err"
  local args=( -p "$prompt" --output-format json --dangerously-skip-permissions
               --model "$SESSION_MODEL" )
  [[ -n "$SESSION_EFFORT" ]] && args+=( --effort "$SESSION_EFFORT" )
  [[ -n "$FALLBACK" && "$FALLBACK" != "$SESSION_MODEL" ]] && args+=( --fallback-model "$FALLBACK" )
  [[ -n "$BUDGET"   ]] && args+=( --max-budget-usd "$BUDGET" )
  args+=( "$@" )
  repin_jig

  set +e
  ( cd "$WORK_DIR" && exec env -u JIG_STEP -u JIG_PLAN -u JIG_HOOK_ROOT "${SESSION_ENV[@]}" perl -e 'setpgrp(0, 0) or die "setpgrp: $!\n"; exec { $ARGV[0] } @ARGV or die "exec $ARGV[0]: $!\n"' claude "${args[@]}" ) >"$out" 2>"$err" </dev/null &
  CLAUDE_PGID=$!
  wait "$CLAUDE_PGID"
  RC=$?
  stop_claude
  CLAUDE_PGID=""
  set -e

  if ! RESULT="$(jq -r '.result // empty' "$out" 2>/dev/null)"; then RESULT=""; fi
  IS_ERROR="$(jq -r 'if .is_error == true then "true" else "false" end' "$out" 2>/dev/null || echo true)"
  SUBTYPE="$(jq -r '.subtype // "unknown"' "$out" 2>/dev/null || echo unknown)"
  SID="$(jq -r '.session_id // empty' "$out" 2>/dev/null || true)"
  LAST_OUT="$out"
  ANSWERED=0
  jq -e '.total_cost_usd | type == "number" and . > 0' "$out" >/dev/null 2>&1 && ANSWERED=1
  REASON="$RESULT"
  if [[ -n "$SESSIONS_LOG" ]]; then
    if jq -e 'type == "object"' "$out" >/dev/null 2>&1; then
      jq -c --arg kind "$SESSION_KIND" --argjson rc "$RC" '{ kind: $kind, rc: $rc, session_id: (.session_id // null),
        subtype: (.subtype // null), is_error: (.is_error // null), num_turns: (.num_turns // null),
        duration_ms: (.duration_ms // null), duration_api_ms: (.duration_api_ms // null),
        total_cost_usd: (.total_cost_usd // null), modelUsage: (.modelUsage // {}),
        api_error: (.api_error // null), api_error_status: (.api_error_status // null),
        terminal_reason: (.terminal_reason // null) }' "$out" >> "$SESSIONS_LOG" 2>/dev/null || true
    else
      jq -cn --arg kind "$SESSION_KIND" --argjson rc "$RC" '{ kind: $kind, rc: $rc, unreadable: true }' >> "$SESSIONS_LOG" 2>/dev/null || true
    fi
  fi
  [[ -n "$REASON" ]] || { [[ -s "$err" ]] && REASON="$(tr '\n' ' ' < "$err" | tail -c 400)"; }
  digest_session "$base"
  local cost
  cost="$(jq -r '.total_cost_usd // empty' "$out" 2>/dev/null || true)"
  [[ -n "$cost" ]] && log "  cost: \$$cost   session: ${SID:-?}"
}

digest_session() {  # $1 = log basename; writes $LOG_DIR/<base>.digest.json from the session's transcript; never fails
  local base="$1" bin="$JIG_PIN/bin/session-digest.mjs" f transcript="" msg
  rm -f "$LOG_DIR/$base.digest.json"
  git cat-file -e "$PIN_SHA:jig/bin/session-digest.mjs" 2>/dev/null || return 0
  if [[ -z "$SID" ]]; then
    log "  ⚠ no digest for $base: the session reported no session id"
    return 0
  fi
  if [[ ! "$SID" =~ ^[A-Za-z0-9_-]{1,128}$ ]]; then
    log "  ⚠ no digest for $base: the session id $(printf '%q' "${SID:0:140}") is not a plain id"
    return 0
  fi
  for f in "${CLAUDE_CONFIG_DIR:-${HOME:-}/.claude}"/projects/*/"$SID".jsonl; do
    if [[ -f "$f" && ! -L "$f" ]] && [[ -z "$transcript" || "$f" -nt "$transcript" ]]; then transcript="$f"; fi
  done
  if [[ -z "$transcript" ]]; then
    log "  ⚠ no digest for $base: no transcript for session $SID"
    return 0
  fi
  repin_jig
  if ! msg="$(run_node 300 "$bin" "$transcript" --out "$LOG_DIR/$base.digest.json" 2>&1)"; then
    log "  ⚠ no digest for $base: $(tr '\n' ' ' <<< "$msg" | cut -c1-200)"
  fi
  return 0
}

is_transient() {  # $1=rc $2=is_error $3=reason -> 0 (retry) / 1 (no)
  local rc="$1" iserr="$2" reason="$3"
  [[ "$rc" -ne 0 || "$iserr" == "true" ]] || return 1
  [[ -z "$reason" ]] && return 0
  shopt -s nocasematch
  local yes=1
  if [[ "$reason" =~ (connection[[:space:]]*(closed|error|reset)|econnreset|socket[[:space:]]*hang|premature[[:space:]]*close|overloaded|rate[[:space:]]*limit|too[[:space:]]*many[[:space:]]*requests|429|529|internal[[:space:]]*server|service[[:space:]]*unavailable|bad[[:space:]]*gateway|gateway[[:space:]]*time|502|503|504|tim(e|ed)[[:space:]]*out|etimedout|network[[:space:]]*error|stream[[:space:]]*(error|closed)|fetch[[:space:]]*failed|terminated) ]]; then
    yes=0
  fi
  shopt -u nocasematch
  return $yes
}

# A usage limit on the last result: 0 with LIMIT_KIND, LIMIT_RESET_AT and LIMIT_WAIT (seconds, or empty when the
# reset is unknown) set, 1 when the result is not one. Read by the pinned usage-limit.mjs; a pin without it, or a
# run of it that fails, still knows the limit by its api_error, with the reset unknown.
limit_hit() {
  local bin="$JIG_PIN/bin/usage-limit.mjs" json="" now when
  LIMIT_KIND=""; LIMIT_RESET_AT=""; LIMIT_WAIT=""
  jq -e 'type == "object"' "$LAST_OUT" >/dev/null 2>&1 || return 1
  now="$(limit_now)"
  when="$(date -u -d "@$now" +%FT%TZ 2>/dev/null || date -u -r "$now" +%FT%TZ)"
  repin_jig
  if [[ -f "$bin" ]]; then
    json="$(run_node 60 "$bin" --result "$LAST_OUT" --now "$when" --format=json 2>>"$LOG_DIR/usage-limit.err")" || json=""
    jq -e 'type == "object" and (.limited | type) == "boolean"' <<< "$json" >/dev/null 2>&1 || json=""
  fi
  if [[ -n "$json" ]]; then
    jq -e '.limited' <<< "$json" >/dev/null || return 1
    LIMIT_KIND="$(jq -r '.kind // "unknown"' <<< "$json")"
    LIMIT_RESET_AT="$(jq -r '.reset_at // empty' <<< "$json")"
    LIMIT_WAIT="$(jq -r '.wait_s // empty' <<< "$json")"
    [[ "$LIMIT_KIND" =~ ^(session|weekly|unknown)$ ]] || LIMIT_KIND=unknown
    [[ "$LIMIT_RESET_AT" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || LIMIT_RESET_AT=""
    [[ "$LIMIT_WAIT" =~ ^[1-9][0-9]{0,8}$ && -n "$LIMIT_RESET_AT" ]] || { LIMIT_WAIT=""; LIMIT_RESET_AT=""; }
    return 0
  fi
  jq -e '.api_error == "usage_limit_reached"' "$LAST_OUT" >/dev/null 2>&1 || return 1
  LIMIT_KIND=unknown
  log "  ⚠ usage limit: the pinned jig/bin cannot read its reset (see $LOG_DIR/usage-limit.err) — the reset is unknown"
  return 0
}

# 0 when the limit just hit can be waited out in this job; else 1 with LIMIT_WHY.
LIMIT_MAX_WAITS=2
LIMIT_MAX_WAIT_S=10800
LIMIT_PAD_S=120
LIMIT_MARGIN_S=1800
limit_fits() {
  LIMIT_WHY=""
  if [[ -z "$LIMIT_WAIT" ]]; then
    LIMIT_WHY="its message names no reset time the loop reads"
  elif (( LIMIT_WAIT > LIMIT_MAX_WAIT_S )); then
    LIMIT_WHY="its reset is ${LIMIT_WAIT}s away, more than ${LIMIT_MAX_WAIT_S}s"
  elif (( LIMIT_WAITS >= LIMIT_MAX_WAITS )); then
    LIMIT_WHY="the step already waited out $LIMIT_WAITS usage limits"
  elif (( $(limit_now) + LIMIT_WAIT + LIMIT_PAD_S + LIMIT_MARGIN_S >= DEADLINE_EPOCH )); then
    LIMIT_WHY="its reset plus a $(( LIMIT_MARGIN_S / 60 ))-minute margin falls after the job's deadline"
  fi
  [[ -z "$LIMIT_WHY" ]]
}

# A sleep the signal traps interrupt: bash runs a trap as soon as `wait` returns, and the traps kill the sleep.
LIMIT_SLEEP_PID=""
limit_sleep() {  # $1 = seconds
  sleep "$1" &
  LIMIT_SLEEP_PID=$!
  wait "$LIMIT_SLEEP_PID" || true
  LIMIT_SLEEP_PID=""
}
stop_limit_sleep() {
  [[ -n "$LIMIT_SLEEP_PID" ]] || return 0
  kill -TERM "$LIMIT_SLEEP_PID" 2>/dev/null || true
  LIMIT_SLEEP_PID=""
}

# RESUME_SID, when set, is resumed by the first attempt instead of starting a new session. A usage limit that
# fits the job is waited out and resumed without using a retry (limit_fits); one that does not returns 3.
run_resilient() {  # $1=logbase $2=init prompt $3=continue prompt $4=terminal-sentinel ERE [$5=ERE used instead when a code fence is left open]
  local base="$1" init="$2" cont="$3" done_re="$4" open_fence_re="${5:-}"
  local attempt=0 logbase="$base" kind="$SESSION_KIND" next=first call_prompt="" call_resume=""
  while :; do
    case "$next" in
      first)
        SESSION_KIND="$kind"; call_prompt="$init"; call_resume="$RESUME_SID" ;;
      retry)
        if [[ -n "$SID" ]]; then
          log "  ↻ resuming session $SID to finish where it dropped"
          call_prompt="$cont"; call_resume="$SID"
        else
          log "  ↻ no session id captured — retrying from scratch"
          call_prompt="$init"; call_resume=""
        fi ;;
    esac
    run_claude "$call_prompt" "$logbase" ${call_resume:+--resume "$call_resume"}

    if [[ "$IS_ERROR" != "true" && -n "$SID" && ( "$RC" -eq 143 || "$RC" -eq 129 ) ]]; then
      log "  session exited on signal (rc=$RC) after writing its result — judging the result"
      RC=0
    fi
    if [[ "$RC" -eq 0 && "$IS_ERROR" != "true" ]]; then
      local re="$done_re" fences
      if [[ -n "$open_fence_re" ]]; then
        fences="$(grep -cE '^[[:space:]]*(```|~~~)' <<< "$RESULT" || true)"
        (( fences % 2 == 0 )) || re="$open_fence_re"
      fi
      if [[ "$RESULT" =~ $re ]]; then return 0; fi
      log "  no terminal sentinel in output — treating as incomplete"
    elif limit_hit; then
      if ! limit_fits; then
        log "  ✖ ${LIMIT_KIND} usage limit${LIMIT_RESET_AT:+ (resets $LIMIT_RESET_AT)}: not waiting, as $LIMIT_WHY"
        return 3
      fi
      LIMIT_WAITS=$(( LIMIT_WAITS + 1 ))
      local nap=$(( LIMIT_WAIT + LIMIT_PAD_S ))
      LIMIT_WAIT_S=$(( LIMIT_WAIT_S + nap ))
      log "  ⏸ ${LIMIT_KIND} usage limit, resets $LIMIT_RESET_AT: waiting ${nap}s (wait $LIMIT_WAITS/$LIMIT_MAX_WAITS)"
      limit_sleep "${LIMIT_SLEEP_S:-$nap}"
      if [[ -n "$call_resume" ]]; then
        # A resumed call's total_cost_usd includes the session's earlier spend, so it cannot tell whether this
        # call was answered: its own prompt is sent again, so a grade round's findings are never lost.
        call_prompt="$(limit_again_prompt "$call_prompt")"
        log "  ↻ resuming session $call_resume again after the usage limit, with the same request"
      elif [[ "$ANSWERED" == 1 && -n "$SID" ]]; then
        call_resume="$SID"; call_prompt="$(limit_resume_prompt "$STEP")"
        log "  ↻ resuming session $call_resume after the usage limit"
      else
        log "  ↻ the limited session never got an answer — running its prompt again"
      fi
      SESSION_KIND=limit-resume; logbase="${base}.l${LIMIT_WAITS}"; next=limit
      continue
    elif ! is_transient "$RC" "$IS_ERROR" "$REASON"; then
      return 2
    fi

    (( attempt >= RETRIES )) && return 1
    attempt=$(( attempt + 1 ))
    SESSION_KIND=retry; next=retry
    local delay=$(( RETRY_DELAY_S * attempt ))
    log "  transient/incomplete (rc=$RC is_error=$IS_ERROR): ${REASON:0:100}"
    log "  retry $attempt/$RETRIES in ${delay}s"
    logbase="${base}.r${attempt}"
    sleep "$delay"
  done
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
if [[ "$DRY_RUN" == 1 ]]; then
  log "DRY RUN — would create or use branch '$BRANCH', run step $STEP only, then $([[ $DO_PUSH == 1 ]] && echo 'push it' || echo 'skip push'); no review, no live-gate, no PR, heading left unstamped."
  log "Self-exec: running from $ANVIL_SELF_COPY"
  for lib in "${LIBS_SOURCED[@]}"; do log "Sourced:   $lib"; done
  if [[ -n "$MERGE_BASE" ]]; then
    log "Merge:     before the step, git fetch origin $MERGE_BASE && git merge --no-edit origin/$MERGE_BASE (a conflict aborts the merge and blocks the step)"
  else
    log "Merge:     none (no base branch to merge)"
  fi
  session_env "$STEP"
  log "Session:   ${SESSION_ENV[*]}"
  log "Pinned:    jig/bin from origin/${PIN_BASE:-<none>} (or the dispatch commit) → ${RUNNER_TEMP:-${TMPDIR:-/tmp}}/jig-pinned.XXXXXX/bin (the plan guard and the termination check run from there)"
  log "Done when: the session prints ANVIL_STEP_<n>_DONE and the pinned step-gate.mjs passes (static DoD green, the done-gate's record, a reviewer verdict traced to a subagent transcript); one grade round, then BLOCKED"
  log "Limits:    a usage limit is waited out when its reset is known, within ${LIMIT_MAX_WAIT_S}s and ${LIMIT_MARGIN_S}s before the job's deadline ($(date -u -d "@$DEADLINE_EPOCH" +%FT%TZ 2>/dev/null || date -u -r "$DEADLINE_EPOCH" +%FT%TZ)), at most $LIMIT_MAX_WAITS times; else the step ends limited"
  log "Metrics:   one row for the step → $LOG_DIR/metrics.jsonl"
  echo "Prompt for step $STEP:"; echo; step_prompt "$STEP"
  exit 0
fi

pin_jig
setup_ci
if grep -Eq "^### Step ${STEP} .*✅ DONE" "$PLAN_ABS"; then
  die "Step $STEP is already ✅ DONE in $PLAN_REL on $BRANCH — this step is already done on the branch"
fi

# ---------------------------------------------------------------------------
# Safety net: if the step dies, its commits are on $BRANCH but not yet pushed, and
# on an ephemeral CI runner that work is then lost. preserve_branch() pushes
# $BRANCH so a second run of the step continues it from origin. It fires on a
# clean non-zero exit (a `die`: hard failure / blocker / no completion — e.g. a
# Claude session/usage cap) AND on SIGINT/SIGTERM/SIGHUP/SIGQUIT (the job's
# timeout, a manual cancel, or a runner-host disconnect; SIGKILL is unblockable
# and can't be covered). Both handlers run under `set +e` and guard their log so
# a teardown-time EPIPE can't abort the handler before it preserves, and
# on_signal disarms the EXIT backstop only AFTER preserving. No-op on success
# (the step's push sets PUSHED=1), on --no-push (DO_PUSH=0), and when this run
# added no commits (tip($BRANCH) == START_SHA) so it never leaves an empty branch
# on origin. Every path re-exits with the original/128+signal status so the
# workflow still registers the failure.
# ---------------------------------------------------------------------------
PUSHED=0
HOLD_PUSH=""
SESSION_GUARD_SHA=""
GUARDED_TIP=""; GUARDED_SHA=""; PLAN_BASE_AT=""
START_SHA="$(git rev-parse HEAD 2>/dev/null || true)"
record_bundle_tip() {  # $1 = the tip the bundle must carry, recorded even when the branch could not be moved to it
  [[ "$DO_PUSH" != 1 && -n "${GITHUB_OUTPUT:-}" && -n "${1:-}" ]] || return 0
  printf 'tip=%s\n' "$1" >> "$GITHUB_OUTPUT"
  return 0
}
settle_local_branch() {
  [[ "$DO_PUSH" != 1 ]] || return 0
  local to="${GUARDED_TIP:-}" why="the last tip a guard approved" cur
  if [[ -n "${HOLD_PUSH:-}" ]]; then to="$START_SHA"; why="the step's start, since the step is held"; fi
  [[ -n "$to" ]] || return 0
  cur="$(git rev-parse -q --verify "refs/heads/$BRANCH" 2>/dev/null || true)"
  if [[ "$cur" != "$to" ]]; then
    if [[ "$(git symbolic-ref -q HEAD 2>/dev/null || true)" == "refs/heads/$BRANCH" ]] && git reset -q --keep "$to" >/dev/null 2>&1; then
      :
    elif ! git update-ref "refs/heads/$BRANCH" "$to" >/dev/null 2>&1; then
      log "  ✖ could not set '$BRANCH' back from ${cur:-nothing} to $to"
      record_bundle_tip "$to"
      return 1
    fi
    log "  ✖ '$BRANCH' set back from ${cur:-nothing} to $to, $why, so what is bundled from it carries nothing unguarded"
  fi
  record_bundle_tip "$to"
}
preserve_branch() {  # $1 = exit/signal code (for the log line only)
  local rc="$1"
  if [[ "$PUSHED" == 1 ]]; then return 0; fi
  if [[ -n "${HOLD_PUSH:-}" ]]; then log "  ✖ not pushing '$BRANCH': $HOLD_PUSH"; settle_local_branch; return 0; fi
  local br_sha; br_sha="$(git rev-parse -q --verify "refs/heads/$BRANCH" 2>/dev/null || true)"
  if [[ -z "$br_sha" || "$br_sha" == "$START_SHA" ]]; then
    [[ "$DO_PUSH" != 1 ]] || log "  (exit rc=$rc — no new commits on '$BRANCH' to preserve)"
    return 0
  fi
  local guard_at="${SESSION_GUARD_SHA:-}" who="an interrupted session"
  if [[ -z "$guard_at" && "$br_sha" != "$GUARDED_TIP" ]]; then
    guard_at="${GUARDED_SHA:-$PLAN_BASE_AT}"; who="a commit made after the last guard"
  fi
  if [[ -n "$guard_at" ]]; then
    guard_session "$guard_at" "$who" \
      || log "  ✖ $GUARD_SAID — restored before preserving"
    if [[ -n "${HOLD_PUSH:-}" ]]; then log "  ✖ not pushing '$BRANCH': $HOLD_PUSH"; settle_local_branch; return 0; fi
  fi
  if [[ "$DO_PUSH" != 1 ]]; then settle_local_branch; return 0; fi
  log "⚠️  Step $STEP exited early (rc=$rc) — pushing '$BRANCH' to preserve its work…"
  if git push -u origin "${GUARDED_TIP:-$BRANCH}:refs/heads/$BRANCH" >>"$LOG_DIR/preserve-push.log" 2>&1; then
    PUSHED=1
    log "  ✔ Preserved on origin/$BRANCH. Resume: run --step $STEP again; it continues $BRANCH from origin."
  else
    log "  ✖ Could not push '$BRANCH' (see $LOG_DIR/preserve-push.log) — the step's work may be lost."
  fi
}
CLAUDE_PGID=""
stop_claude() {
  [[ -n "$CLAUDE_PGID" ]] || return 0
  kill -TERM -- "-$CLAUDE_PGID" 2>/dev/null || return 0
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 -- "-$CLAUDE_PGID" 2>/dev/null || return 0; sleep 1; done
  kill -KILL -- "-$CLAUDE_PGID" 2>/dev/null || true
}
preserve_work_on_exit() {
  local rc=$?                        # capture FIRST — `set +e` below would reset $?
  set +e                            # a preservation handler must never abort on an internal non-zero
  trap '' INT TERM HUP QUIT PIPE    # ignore signals while preserving; PIPE so a closed-stdout SIGPIPE can't kill us mid-log
  stop_claude
  stop_limit_sleep
  if [[ "$rc" -ne 0 ]]; then flush_metrics failed; preserve_branch "$rc"; fi
  rm -rf "$JIG_PIN"
  exit "$rc"
}
on_signal() {  # $1 = signal number; preserve, then re-raise as 128+n
  set +e                             # never abort mid-handler on a non-zero return
  trap '' INT TERM HUP QUIT PIPE     # ignore further signals mid-push. PIPE is load-bearing: a runner that closed stdout's read end would otherwise SIGPIPE-kill the shell (default disposition) on the next log, BEFORE we preserve — set +e/|| true can't catch a signal-death, only an ignored-PIPE EPIPE return
  log "▲ received signal $1 — preserving work before termination" || true
  stop_claude
  stop_limit_sleep
  flush_metrics interrupted
  preserve_branch "$((128 + $1))"
  trap - EXIT                        # disarm EXIT only AFTER preserving (defense-in-depth for a non-signal abort)
  rm -rf "$JIG_PIN"
  exit "$((128 + $1))"
}
trap preserve_work_on_exit EXIT
trap 'on_signal 2'  INT
trap 'on_signal 15' TERM
trap 'on_signal 1'  HUP
trap 'on_signal 3'  QUIT

DOD_DIR="$WORK_DIR/.anvil-runs/$(basename "$FRAGMENT_ROOT")/dod"
nl=$'\n'; ws=$' \t\r'

after_step_session() {  # $1 = step, $2 = run_resilient's rc, $3 = pre-step sha; returns only when the session printed DONE
  local n="$1" rr="$2" sha="$3" blocked_re blocked_reason
  if ! guard_session "$sha" "the session"; then
    block_step "$n" "$GUARD_SAID" "Step $n: $GUARD_SAID.${GUARD_CHANGED:+ A worker writes fragments to $(step_fragment_dir "$PLAN_REL" "$n")/ instead.}"
  fi
  if (( rr == 3 )); then
    end_limited "$n"
  fi
  if (( rr == 2 )); then
    FAILURE_CLASS=hard; FAILURE_REASON="$REASON"
    die "Step $n: hard (non-transient) failure — ${REASON:0:160}. See $LOG_DIR/step-$n*.json"
  fi
  if (( rr == 1 )); then
    FAILURE_CLASS=transient; FAILURE_REASON="$REASON"
    die "Step $n: no clean completion after $RETRIES retries — ${REASON:0:160}."
  fi
  if [[ "$RESULT" == *"ANVIL_STEP_${n}_BLOCKED"* ]]; then
    blocked_re="ANVIL_STEP_${n}_BLOCKED[^"$'\n'"]*"
    blocked_reason=""
    [[ "$RESULT" =~ $blocked_re ]] && blocked_reason="$(sed -E 's/^ANVIL_STEP_[0-9]+_BLOCKED[*`[:space:]]*:?[[:space:]]*//' <<< "${BASH_REMATCH[0]}")"
    block_step "$n" "${blocked_reason:-(no reason given)}" "Step $n reported a blocker (see above / $LOG_DIR/step-$n*.json)."
  fi
  return 0
}

end_limited() {  # $1 = step; records the limit as the step's termination and ends it as a hard failure does
  local n="$1"
  STEP_OUTCOME=limited; FAILURE_CLASS=limit; FAILURE_REASON="$REASON"
  mkdir -p "$DOD_DIR" && jq -n --arg reset "$LIMIT_RESET_AT" --arg limit "${LIMIT_KIND:-unknown}" --arg at "$(date -u +%FT%TZ)" \
    '{ termination: { decision: "limited", reset_at: (if $reset == "" then null else $reset end), limit: $limit, at: $at } }' \
    > "$DOD_DIR/step-$n.json" || log "  ⚠ could not write the limited record $DOD_DIR/step-$n.json"
  die "Step $n: stopped at a ${LIMIT_KIND:-unknown} usage limit${LIMIT_RESET_AT:+ that resets $LIMIT_RESET_AT}, as $LIMIT_WHY — ${REASON:0:160}"
}

step_gate() {  # $1 = step -> 0 when the step may end, 1 with GATE_PROBLEMS ("- <problem>" lines) when not, 2 when it cannot run
  local n="$1" out rc=0 sessions since=()
  repin_jig
  sessions="$(jq -r 'select(.session_id | type == "string") | .session_id' "$SESSIONS_LOG" 2>/dev/null | sort -u | paste -sd ',' -)" || sessions=""
  grep -q -- '"--since"' "$STEP_GATE_JS" 2>/dev/null && since=( --since "$step_sha" )
  out="$(run_node "$GATE_LIMIT_S" "$STEP_GATE_JS" --plan "$PLAN_REL" --step "$n" --root "$WORK_DIR" ${sessions:+--sessions "$sessions"} ${since[@]+"${since[@]}"} 2>"$LOG_DIR/step-$n.gate.err")" || rc=$?
  GATE_PROBLEMS=""
  if [[ "$rc" == 0 ]] && jq -e '.ok == true and .problems == []' <<< "$out" >/dev/null 2>&1; then
    log "  ✔ termination check: $(jq -r '"DoD " + (.dod.verdict // .dod.note // "?") + "; reviews: " + ([.reviews[] | .agent + " " + .state] | join(", "))' <<< "$out" 2>/dev/null)"
    return 0
  fi
  if [[ "$rc" == 1 ]]; then
    GATE_PROBLEMS="$(jq -r '.problems[] | "- " + (tostring | gsub("[\r\n]+"; " "))' <<< "$out" 2>/dev/null || true)"
  fi
  if [[ -z "$GATE_PROBLEMS" ]]; then
    GATE_PROBLEMS="- the termination check could not run (exit $rc): $(tr '\n' ' ' < "$LOG_DIR/step-$n.gate.err" | cut -c1-300)"
    return 2
  fi
  return 1
}

n="$STEP"
log "▶ Step $n/$TOTAL — starting"
metrics_start "step:$n" "$LOG_DIR/step-$n.sessions.jsonl"
merge_base_branch "$n"
step_sha="$(git rev-parse HEAD)"
cp "$PLAN_ABS" "$PLAN_BEFORE_UNTRACKED"
PLAN_SNAPSHOT_OID="$(git hash-object --no-filters -- "$PLAN_BEFORE_UNTRACKED")"
gate_lines="$(grep -cE "^[[:space:]]*[-*][[:space:]]+\[[^]]?\][[:space:]]+(value|spec|regression|presence):.* · step ${n}[[:space:]]*\$" "$PLAN_BEFORE_UNTRACKED" || true)"
GATE_LIMIT_S=$(( (DOD_STEP_TIMEOUT_S + 2) * ${gate_lines:-0} + 600 ))
PLAN_BASE_OID=""
if git cat-file -e "$step_sha:$PLAN_REL" 2>/dev/null; then
  PLAN_BASE_OID="$(git show "$step_sha:$PLAN_REL" | git hash-object --no-filters --stdin)" || die "cannot read $PLAN_REL at $step_sha"
fi
PLAN_BASE_AT="$step_sha"
session_env "$n"
SESSION_MODEL="$STEP_MODEL"; SESSION_EFFORT="$STEP_EFFORT"
rr=0
SESSION_GUARD_SHA="$step_sha"
step_done_re="((^|$nl)[$ws*\`#_-]*ANVIL_STEP_${n}_DONE[$ws*\`_.!-]*[[:space:]]*\$)"
step_blocked_re="(^|$nl)[$ws*\`>#_-]*ANVIL_STEP_${n}_BLOCKED"
rm -f "$DOD_DIR/step-$n.json"
SESSION_KIND=initial; RESUME_SID=""
run_resilient "step-$n" "$(step_prompt "$n")" "$(continue_step_prompt "$n")" \
  "$step_done_re|($step_blocked_re)" "$step_blocked_re" || rr=$?
after_step_session "$n" "$rr" "$step_sha"

while :; do
  gate_rc=0
  step_gate "$n" || gate_rc=$?
  (( gate_rc != 0 )) || break
  gate_first="$(head -n 1 <<< "$GATE_PROBLEMS")"; gate_first="${gate_first#- }"
  if (( gate_rc == 2 )); then
    block_step "$n" "${gate_first:0:300}" "Step $n: the pinned termination check could not run (see $LOG_DIR/step-$n.gate.err)."
  fi
  if (( GRADE_ROUNDS >= 1 )); then
    block_step "$n" "still not done after its grade round: ${gate_first:0:300}" \
      "Step $n printed DONE twice, but the termination check did not pass (see $DOD_DIR/step-$n.json)."
  fi
  GRADE_ROUNDS=1
  log "  ✖ Step $n printed DONE, but the termination check did not pass:"
  while IFS= read -r line; do log "      $line"; done <<< "$GATE_PROBLEMS"
  log "  ↻ grade round: resuming ${SID:+session $SID }once with those findings"
  rm -f "$DOD_DIR/step-$n.json"
  rr=0
  SESSION_GUARD_SHA="$step_sha"
  SESSION_KIND=grade; RESUME_SID="$SID"
  run_resilient "step-$n.grade" "$(grade_round_prompt "$n" "$GATE_PROBLEMS")" "$(continue_step_prompt "$n")" \
    "$step_done_re|($step_blocked_re)" "$step_blocked_re" || rr=$?
  RESUME_SID=""
  after_step_session "$n" "$rr" "$step_sha"
done

if [[ -n "$(plan_index_bits || echo unreadable)" ]]; then
  guard_session "$step_sha" "the step gate" || die "Step $n: $GUARD_SAID."
fi
git add -A >/dev/null 2>&1 || true
git commit -q --no-verify -m "anvil: step $n complete" >/dev/null 2>&1 || true
guard_session "$step_sha" "the step commit" || die "Step $n: $GUARD_SAID."
commit_status="$(git status --porcelain --untracked-files=no)" || die "Step $n: git status failed after the step commit."
[[ -z "$commit_status" ]] || die "Step $n: the step commit did not land (tracked changes remain; see git status on $BRANCH)."
settle_local_branch || die "Step $n: could not set $BRANCH to the tip its last guard approved."
flush_metrics done
if [[ "$DO_PUSH" == 1 ]]; then
  git push -q -u origin "${GUARDED_TIP:-$BRANCH}:refs/heads/$BRANCH" >>"$LOG_DIR/step-push.log" 2>&1 \
    || die "Step $n: pushing $BRANCH failed — see $LOG_DIR/step-push.log"
  PUSHED=1
fi
log "✔ Step $n complete on $BRANCH (single-step: fragments unfolded, heading unstamped)"
log "Done. Branch '$BRANCH' — single step $n$([[ $DO_PUSH == 1 ]] && echo ', pushed' || echo ', not pushed (--no-push)')."
exit 0
