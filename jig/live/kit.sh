# shellcheck shell=bash
# The live contract's helpers, for a project's `verify.live` script to source. Bash 3.2 safe, no side effects
# until called, safe under `set -euo pipefail`.
#
# The contract (jig/ci/live-gate.yml calls it, jig/bin/dod-run.mjs reads its evidence):
#   <verify.live> --identifier <id> [--serve build|dev] [--profile <p>] [--evidence-dir <dir>]
#   <verify.live> --teardown --identifier <id>
# The last stdout line starting `LIVE_VERIFY: ` is `LIVE_VERIFY: <verdict> — <reason>`, and the exit code is the
# verdict's: PASS and PASS(hotswap) 0, FAIL 1, BLOCKED 2, UNVERIFIED 3. A run's evidence is one
# `<verify.liveEvidence>/<YYYYMMDDTHHMMSSZ>/` directory holding Playwright `results-*.json` and a `head` file
# naming the served commit; --evidence-dir gets a copy of it. `node jig/bin/live-contract.mjs` checks a script.

JIG_LIVE_STAMP_RE='^[0-9]{8}T[0-9]{6}Z$'

jig_live_verdict_code() {
  case "${1:-}" in
    PASS | 'PASS(hotswap)') printf '0\n' ;;
    BLOCKED) printf '2\n' ;;
    UNVERIFIED) printf '3\n' ;;
    *) printf '1\n' ;;
  esac
}

jig_live_parse_verdict() {
  local line="${1:-}" rest verdict
  case "$line" in
    "LIVE_VERIFY: "*) rest="${line#LIVE_VERIFY: }" ;;
    *)
      printf 'UNVERIFIED\n'
      return 0
      ;;
  esac
  verdict="${rest%% — *}"
  [[ -n "$verdict" ]] || verdict="UNVERIFIED"
  printf '%s\n' "$verdict"
}

jig_live_finish() {
  local code
  code="$(jig_live_verdict_code "$1")"
  printf 'LIVE_VERIFY: %s — %s\n' "$1" "${2:-no reason given}"
  set +e
  exit "$code"
}

jig_live_usage() {
  printf 'usage: %s --identifier <id> [--serve build|dev] [--profile <p>] [--evidence-dir <dir>]\n       %s --teardown --identifier <id>\n' "$0" "$0" >&2
}

jig_live_parse_args() {
  JIG_LIVE_RAW_ID="" JIG_LIVE_SERVE=build JIG_LIVE_PROFILE="" JIG_LIVE_EVIDENCE_OUT="" JIG_LIVE_TEARDOWN=0
  local have_id=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --identifier | --serve | --profile | --evidence-dir)
        [[ $# -ge 2 ]] || { jig_live_usage; return 64; }
        case "$1" in
          --identifier) JIG_LIVE_RAW_ID="$2" have_id=1 ;;
          --serve) JIG_LIVE_SERVE="$2" ;;
          --profile) JIG_LIVE_PROFILE="$2" ;;
          --evidence-dir) JIG_LIVE_EVIDENCE_OUT="$2" ;;
        esac
        shift 2
        ;;
      --teardown) JIG_LIVE_TEARDOWN=1 && shift ;;
      *) jig_live_usage; return 64 ;;
    esac
  done
  [[ "$have_id" == 1 ]] || { jig_live_usage; return 64; }
  case "$JIG_LIVE_SERVE" in build | dev) ;; *) printf 'jig-live: --serve must be build or dev\n' >&2; return 64 ;; esac
}

jig_live_identifier() {
  local raw="${1:-}" max="${2:-0}" id sum
  if [[ ! "$max" =~ ^[0-9]+$ ]] || { max=$((10#$max)); [[ "$max" -ne 0 && "$max" -lt 10 ]]; }; then
    printf 'jig-live: a length cap must be 0 (none) or at least 10, to keep the prefix and a checksum; got "%s"\n' "${2:-}" >&2
    return 1
  fi
  id="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9')"
  if [[ "$max" -gt 0 && "${#id}" -gt "$max" ]]; then
    sum="$(printf '%s' "$id" | cksum | cut -d' ' -f1)"
    id="${id:0:$((max - 5))}$(printf '%05d' "$((sum % 100000))")"
  fi
  if [[ ! "$id" =~ ^(anvil|ci[0-9]) ]]; then
    printf 'jig-live: refusing identifier "%s": only anvil… and ci<digit>… identifiers are throwaway\n' "$raw" >&2
    return 1
  fi
  printf '%s\n' "$id"
}

jig_live_served_head() {
  local root="${1:-.}" head diff
  head="$(git -C "$root" rev-parse --verify -q HEAD 2>/dev/null)" || return 0
  if [[ -n "$(git -C "$root" status --porcelain --untracked-files=no 2>/dev/null)" ]]; then
    diff="$(git -C "$root" diff HEAD --binary | git -C "$root" hash-object --stdin)" || diff=unknown
    head="$head+dirty-${diff:0:12}"
  fi
  printf '%s\n' "$head"
}

jig_live_new_evidence() {
  local evidence="$1" root="${2:-.}" dir head
  mkdir -p "$evidence" || return 1
  dir="$evidence/$(date -u +%Y%m%dT%H%M%SZ)"
  until mkdir "$dir" 2>/dev/null; do
    [[ -e "$dir" ]] || { printf 'jig-live: cannot create an evidence directory under %s\n' "$evidence" >&2; return 1; }
    sleep 1
    dir="$evidence/$(date -u +%Y%m%dT%H%M%SZ)"
  done
  head="$(jig_live_served_head "$root")"
  if [[ -n "$head" ]]; then printf '%s\n' "$head" > "$dir/head"; else printf 'jig-live: %s is not a git checkout, so the evidence names no served commit and dod-run cannot grade it\n' "$root" >&2; fi
  printf '%s\n' "$dir"
}

jig_live_publish_evidence() {
  local dir="$1" out="${2:-}" stamp
  [[ -n "$out" && -d "$dir" ]] || return 0
  stamp="${dir##*/}"
  [[ "$stamp" =~ $JIG_LIVE_STAMP_RE ]] || { printf 'jig-live: %s is not a <UTC stamp> evidence directory\n' "$dir" >&2; return 1; }
  mkdir -p "$out"
  [[ "$(CDPATH='' cd -- "$out" && pwd -P)" != "$(CDPATH='' cd -- "$dir/.." && pwd -P)" ]] || return 0
  rm -rf "${out:?}/$stamp"
  cp -R "$dir" "$out/$stamp"
}
