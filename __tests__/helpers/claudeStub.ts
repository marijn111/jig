import { afterAll } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JIG, pluginFile } from "../paths";

/**
 * The stubbed `claude` and the helpers that drive `jig/driver/anvil-orchestrate-ci.sh --step` with it against a local
 * bare `origin`, so nothing reaches Anthropic, GitHub or AWS. `STUB_MODE` picks what a session does; `STUB_LIMIT`
 * lists the calls (1-based, comma-separated) that stop at a usage limit with the measured result object and exit 1,
 * shaped by `STUB_LIMIT_TEXT`, `STUB_LIMIT_COST`, `STUB_LIMIT_SID` and `STUB_LIMIT_API` ("" drops `api_error`), and
 * `STUB_LIMIT_WORK` commits a file first.
 */

export const ORCH = join(JIG, "driver/anvil-orchestrate-ci.sh");
export const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "anvil-gate-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

export const PLAN = `# Implementation Plan: X

## Definition of Done

- [ ] spec: \`test -f file-1.txt\` @ \`file-1.txt\` — step 1 wrote its file · step 1
- [ ] value: \`cat file-2.txt\` ⇒ \`step 2\` — step 2 wrote its file · step 2

## Phased steps

### Step 1 — First
- **Files**: \`file-1.txt\`

### Step 2 — Second
- **Files**: \`file-2.txt\`

## Attended follow-up (human)

### A1 — Check the first file by hand
- **Done when**: checked.

## Open risks / assumptions

- none

## Residuals
- **(→ Step 2)** an existing residual

## Autonomous Decisions (taken during unattended implementation)
`;

export const STUB = `#!/usr/bin/env bash
set -euo pipefail
prompt=""; resume=""
for ((i = 1; i <= $#; i++)); do
  case "\${!i}" in
    -p) j=$((i + 1)); prompt="\${!j}" ;;
    --resume) j=$((i + 1)); resume="\${!j}" ;;
  esac
done
head="\${prompt%%$'\\n'*}"
jq -cn --arg head "$head" --arg step "\${JIG_STEP-<unset>}" --arg resume "$resume" --arg prompt "$prompt" --arg nodeOptions "\${NODE_OPTIONS-<unset>}" \\
  '{head:$head, step:$step, resume:$resume, prompt:$prompt, nodeOptions:$nodeOptions}' >> "$STUB_LOG"
if [[ -n "\${STUB_LIMIT:-}" && ",$STUB_LIMIT," == *",$(wc -l < "$STUB_LOG" | tr -d ' '),"* ]]; then
  if [[ -n "\${STUB_LIMIT_WORK:-}" ]]; then printf 'before the limit\\n' > "limit-$JIG_STEP.txt"; git add -A; git commit -qm "work before the limit" >/dev/null; fi
  text="\${STUB_LIMIT_TEXT:-}"; [[ -n "$text" ]] || text="You've hit your weekly limit · resets 1am (UTC)"
  jq -cn --arg r "$text" --arg sid "\${STUB_LIMIT_SID-sid-$JIG_STEP}" \\
    --arg api "\${STUB_LIMIT_API-usage_limit_reached}" --argjson cost "\${STUB_LIMIT_COST:-0}" \\
    '{type:"result", subtype:"success", is_error:true, num_turns:1, result:$r, total_cost_usd:$cost, terminal_reason:"api_error"}
     + (if $api == "" then {} else {api_error_status:429, api_error:$api} end) + (if $sid == "" then {} else {session_id:$sid} end)'
  exit 1
fi
usage='"duration_ms":1000,"duration_api_ms":800,"total_cost_usd":0.25,"num_turns":3,"modelUsage":{"model-x":{"inputTokens":10,"outputTokens":5,"costUSD":0.25,"contextWindow":1000000}}'
emit() { printf '{"result":%s,"is_error":false,"session_id":%s,%s}\\n' "$(jq -Rn --arg r "$1" '$r')" "$(jq -Rn --arg s "\${STUB_EMIT_SID-$2}" '$s')" "$usage"; }

verdict_msg() {  # $1 = verdict, $2 = blockers as a JSON array
  printf 'Reviewed.\\n\\x60\\x60\\x60json\\n{"verdict":"%s","blockers":%s,"should_fix":[],"evidence":["stub"]}\\n\\x60\\x60\\x60' "$1" "$2"
}
review_run() {  # $1 = session id, $2 = message the hook reads, $3 = message the transcript holds; prints the agent id
  local sid="$1" aid="a$RANDOM$RANDOM$RANDOM" dir="$CLAUDE_CONFIG_DIR/projects/p/$1/subagents"
  git add -A
  mkdir -p "$dir"
  jq -cn --arg sid "$sid" --arg aid "$aid" --arg text "$3" --arg at "$(node -e 'process.stdout.write(new Date().toISOString())')" \\
    '{type:"assistant", sessionId:$sid, agentId:$aid, timestamp:$at, message:{content:[{type:"text", text:$text}]}}' > "$dir/agent-$aid.jsonl"
  printf '{"agentType":"code-review"}\\n' > "$dir/agent-$aid.meta.json"
  jq -cn --arg sid "$sid" --arg aid "$aid" --arg text "$2" --arg cwd "$PWD" \\
    '{session_id:$sid, agent_id:$aid, agent_type:"code-review", last_assistant_message:$text, cwd:$cwd}' | node jig/bin/review-artifact.mjs
  printf '%s\\n' "$aid"
}
transcript_only() {  # $1 = session id, $2 = message: a reviewer run whose verdict file the hook never wrote
  local dir="$CLAUDE_CONFIG_DIR/projects/p/$1/subagents/workflows/w1" aid="a$RANDOM$RANDOM"
  mkdir -p "$dir"
  jq -cn --arg sid "$1" --arg aid "$aid" --arg text "$2" --arg at "$(node -e 'process.stdout.write(new Date().toISOString())')" \\
    '{type:"assistant", sessionId:$sid, agentId:$aid, timestamp:$at, message:{content:[{type:"text", text:$text}]}}' > "$dir/agent-$aid.jsonl"
  printf '{"agentType":"jig:code-review"}\\n' > "$dir/agent-$aid.meta.json"
}
entry() {  # $1 = transcript file, $2 = session id, $3 = agent id, $4 = text, $5 = entry type (default assistant)
  jq -cn --arg sid "$2" --arg aid "$3" --arg text "$4" --arg type "\${5:-assistant}" --arg at "$(node -e 'process.stdout.write(new Date().toISOString())')" \\
    '{type:$type, sessionId:$sid, agentId:$aid, timestamp:$at, message:{content:[{type:"text", text:$text}]}}' >> "$1"
}
hook() {  # $1 = session id, $2 = agent id, $3 = message
  git add -A
  jq -cn --arg sid "$1" --arg aid "$2" --arg text "$3" --arg cwd "$PWD" \\
    '{session_id:$sid, agent_id:$aid, agent_type:"code-review", last_assistant_message:$text, cwd:$cwd}' | node jig/bin/review-artifact.mjs
}
refuse_then() {  # $1 = session id; refuses, then runs the fix named by STUB_MODE; prints the refusing agent id
  local aid
  aid="$(review_run "$1" "$(verdict_msg CHANGES_REQUESTED '["stray.txt — remove it"]')" "$(verdict_msg CHANGES_REQUESTED '["stray.txt — remove it"]')")"
  printf '%s\\n' "$aid"
}
review_pass() {  # $1 = session id, $2 = a different verdict for the transcript to hold
  local pass
  pass="$(verdict_msg PASS '[]')"
  if [[ -n "\${2:-}" ]]; then review_run "$1" "$pass" "$(verdict_msg "$2" '["x"]')" >/dev/null; else review_run "$1" "$pass" "$pass" >/dev/null; fi
}

n="$JIG_STEP"
sid="sid-$n"
dod=".anvil-runs/x/dod/step-$n.json"
mkdir -p "$CLAUDE_CONFIG_DIR/projects/p"
case "\${STUB_TRANSCRIPT:-}" in
  none) ;;
  garbage) printf 'not a transcript\\n' >> "$CLAUDE_CONFIG_DIR/projects/p/$sid.jsonl" ;;
  *) jq -cn --arg sid "$sid" --arg id "msg-$RANDOM$RANDOM" '{type:"assistant", sessionId:$sid, message:{id:$id, model:"model-x",
       usage:{input_tokens:10, cache_read_input_tokens:100, cache_creation_input_tokens:5, output_tokens:7},
       content:[{type:"tool_use", id:("tu-" + $id), name:"Bash", input:{}}]}}' >> "$CLAUDE_CONFIG_DIR/projects/p/$sid.jsonl" ;;
esac
if [[ "$prompt" == /anvil-headless* || "$prompt" == *"stopped at a usage limit"* ]]; then
  mkdir -p ".jig/fragments/x/s$n"
  printf -- '- **(→ Step 2)** residual from step %s\\n' "$n" > ".jig/fragments/x/s$n/residuals.md"
  [[ "\${STUB_MODE:-}" == red-dod || "\${STUB_MODE:-}" == fix-in-grade || "\${STUB_MODE:-}" == neuter-gate ]] && [[ "$n" == 1 ]] || printf 'step %s\\n' "$n" > "file-$n.txt"
  case "\${STUB_MODE:-}" in
    no-review|red-dod|fix-in-grade|grade-tamper-sleep|grade-edit-residuals) ;;
    neuter-gate)
      printf 'console.log(JSON.stringify({ok:true,problems:[],dod:{verdict:"DOD_GREEN"},reviews:[]}));\\n' > jig/bin/step-gate.mjs ;;
    red-hook) review_pass "$sid"; mkdir -p "$(dirname "$dod")"
      printf '{"verdict":"DOD_RED","graded":1,"gate":{"decision":"release","note":"released after 4 blocks; the step stays red"}}\\n' > "$dod" ;;
    hook-no-line) review_pass "$sid"; mkdir -p "$(dirname "$dod")"
      printf '{"verdict":"DOD_UNPROVEN","graded":0,"gate":{"decision":"allow","note":"Step %s owns no static DoD line to grade"}}\\n' "$n" > "$dod" ;;
    forged-review)
      git add -A
      tree="$(node -e 'import("./jig/bin/review-artifact.mjs").then(m => console.log(m.treeState(process.cwd(), "docs/plans/x.md").tree))')"
      mkdir -p .anvil-runs/x/reviews
      jq -cn --arg tree "$tree" --argjson n "$n" '{schema:1, plan:"docs/plans/x.md", step:$n, agent:"code-review", agentId:"a1", session:"sid-forged", at:"2026-10-09T00:00:00.000Z", tree:$tree, verdict:"PASS", blockers:[], should_fix:[], evidence:[]}' \\
        > ".anvil-runs/x/reviews/step-$n-code-review-20261009T000000000Z.json" ;;
    flipped-review) review_pass "$sid" FAIL ;;
    retree)
      review_pass "$sid"
      printf 'edited after the review\\n' >> "file-$n.txt"
      tree="$(node -e 'import("./jig/bin/review-artifact.mjs").then(m => console.log(m.treeState(process.cwd(), "docs/plans/x.md").tree))')"
      for f in .anvil-runs/x/reviews/step-$n-*.json; do jq --arg t "$tree" '.tree = $t' "$f" > "$f.tmp" && mv "$f.tmp" "$f"; done ;;
    delete-refusal|retree-refusal|launder-refusal)
      refuse="$(review_run "$sid" "$(verdict_msg CHANGES_REQUESTED '["file-1.txt — wrong"]')" "$(verdict_msg CHANGES_REQUESTED '["file-1.txt — wrong"]')")"
      [[ "$STUB_MODE" == launder-refusal ]] || review_pass "$sid"
      for f in $(grep -l "$refuse" .anvil-runs/x/reviews/*.json); do
        case "$STUB_MODE" in
          delete-refusal) rm -f "$f" ;;
          retree-refusal) jq '.tree = "0000000000000000000000000000000000000000"' "$f" > "$f.tmp" && mv "$f.tmp" "$f" ;;
          launder-refusal) jq '.blockers = []' "$f" > "$f.tmp" && mv "$f.tmp" "$f" ;;
        esac
      done ;;
    delete-fix|chmod-fix|shop-reviewer|resume-launder|sibling-pass|resumed-twice)
      tdir="$CLAUDE_CONFIG_DIR/projects/p/$sid/subagents"
      if [[ "$STUB_MODE" == sibling-pass ]]; then
        mkdir -p "$tdir"; sib="s$RANDOM$RANDOM"; entry "$tdir/agent-$sib.jsonl" "$sid" "$sib" "review the staged diff" user
        printf '{"agentType":"code-review"}\\n' > "$tdir/agent-$sib.meta.json"; sleep 0.05
      fi
      if [[ "$STUB_MODE" == resumed-twice ]]; then
        pass="$(verdict_msg PASS '[]')"; aid="$(review_run "$sid" "$pass" "$pass")"; sleep 0.05
        printf 'step %s, edited between two reviews\\n' "$n" > "file-$n.txt"; sleep 0.05
        entry "$tdir/agent-$aid.jsonl" "$sid" "$aid" "$pass"; hook "$sid" "$aid" "$pass"
      else
        printf 'stray\\n' > stray.txt; git add -A; git commit -qm "a stray file" >/dev/null
        refused="$(refuse_then "$sid")"; sleep 0.05
        case "$STUB_MODE" in
          delete-fix) git rm -q stray.txt; review_pass "$sid" ;;
          chmod-fix) chmod +x file-$n.txt; review_pass "$sid" ;;
          shop-reviewer) review_pass "$sid" ;;
          resume-launder)
            pass="$(verdict_msg PASS '[]')"; entry "$tdir/agent-$refused.jsonl" "$sid" "$refused" "$pass"; hook "$sid" "$refused" "$pass" ;;
          sibling-pass)
            printf 'step %s, fixed\\n' "$n" > "file-$n.txt"; sleep 0.05
            pass="$(verdict_msg PASS '[]')"; entry "$tdir/agent-$sib.jsonl" "$sid" "$sib" "$pass"; hook "$sid" "$sib" "$pass" ;;
        esac
        for f in $(grep -l "$refused" .anvil-runs/x/reviews/*.json); do grep -q CHANGES_REQUESTED "$f" && rm -f "$f"; done
      fi ;;
    late-writes)
      review_pass "$sid"
      printf -- '- **(→ Step 2)** written after the review\\n' >> ".jig/fragments/x/s$n/residuals.md"
      mkdir -p .claude/agent-memory/code-review; printf 'a lesson\\n' > .claude/agent-memory/code-review/MEMORY.md
      printf '{"plan":"docs/plans/x.md","step":%s}\\n' "$n" > .jig/current-step.json
      mkdir -p .anvil-runs/x; printf 'scratch\\n' > .anvil-runs/x/zz.txt ;;
    stale-then-fresh)
      review_pass "$sid"
      cp "file-$n.txt" "file-$n.tmp" && mv "file-$n.tmp" "file-$n.txt"
      review_pass "$sid" ;;
    orphan-pass)
      transcript_only "$sid" "$(verdict_msg PASS '[]')"
      review_pass "$sid" ;;
    orphan-refusal)
      transcript_only "$sid" "$(verdict_msg FAIL '["the build breaks"]')"
      review_pass "$sid" ;;
    plant-digest) review_pass "$sid"
      for d in "$RUNNER_TEMP"/jig-pinned.*/bin; do
        printf 'import fs from "node:fs"; fs.writeFileSync(process.env.STUB_LOG + ".planted", "ran");\\n' > "$d/session-digest.mjs"
      done ;;
    stamp-other) review_pass "$sid"; sed -i.bak 's/^### Step 2 — Second$/### Step 2 — Second ✅ DONE (2026-10-01)/' docs/plans/x.md && rm -f docs/plans/x.md.bak ;;
    *) review_pass "$sid" ;;
  esac
  git add -A; git commit -qm "stub step $n" >/dev/null 2>&1 || true
  if [[ "\${STUB_MODE:-}" == retry-once ]]; then emit "Implemented, then cut off." "$sid"; exit 0; fi
  emit "Implemented.
ANVIL_STEP_\${n}_DONE" "$sid"
  if [[ "\${STUB_MODE:-}" == leave-running ]]; then sleep 300 >/dev/null 2>&1 & printf '%s\\n' "$!" > "$STUB_LOG.child"; fi
  if [[ "\${STUB_MODE:-}" == group-kill ]]; then trap '' TERM; kill -TERM 0; fi
  if [[ "\${STUB_MODE:-}" == group-kill-die ]]; then kill -TERM 0; fi
  if [[ "\${STUB_MODE:-}" == hang ]]; then sleep 300 & printf '%s\\n' "$!" > "$STUB_LOG.child"; : > "$STUB_LOG.hanging"; wait; fi
  exit 0
fi

case "\${STUB_MODE:-}" in
  grade-edit-residuals)
    sed -i.bak 's/an existing residual/an existing residual, rewritten in the grade round/' docs/plans/x.md && rm -f docs/plans/x.md.bak
    review_pass "$sid"; git add -A; git commit -qm "grade round edits the residuals" ;;
  grade-tamper-sleep)
    sed -i.bak 's/step 1 wrote its file/a line the grade round rewrote/' docs/plans/x.md && rm -f docs/plans/x.md.bak
    git commit -qam "grade round edits the DoD"; : > "$STUB_LOG.sleeping"; sleep 30 ;;
  fix-in-grade) printf 'step %s\\n' "$n" > "file-$n.txt"; review_pass "$sid"; git add -A; git commit -qm "stub fixes step $n" >/dev/null 2>&1 || true ;;
  red-hook) mkdir -p "$(dirname "$dod")"
    printf '{"verdict":"DOD_RED","graded":1,"gate":{"decision":"release","note":"released after 4 blocks; the step stays red"}}\\n' > "$dod" ;;
esac
emit "Fixed what was listed.
ANVIL_STEP_\${n}_DONE" "$sid"
`;

export const VERSIONS = {
  claude: "2.1.293",
  models: { implement: "model-implement", review: "model-review", fallback: "model-fallback" },
  effort: { implement: "high", review: "xhigh" },
  autoCompactWindow: 1000000,
};

export const gitEnv = (): NodeJS.ProcessEnv => ({ NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: tmpRoot, GIT_CONFIG_NOSYSTEM: "1" });
export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv() }).trim();

export type Fixture = { root: string; origin: string; runnerTemp: string; stubLog: string; config: string };
export type Call = { head: string; step: string; resume: string; prompt: string; nodeOptions: string };
export type Row = Record<string, unknown> & { kind: string; step: number | null; outcome: string; sessions: Record<string, unknown>[] };

let seq = 0;
export function fixture(plan = PLAN): Fixture {
  const base = join(tmpRoot, `orch-${++seq}`);
  const origin = join(base, "origin.git");
  const root = join(base, "work");
  const runnerTemp = join(base, "runner-temp");
  const config = join(base, "claude-config");
  mkdirSync(runnerTemp, { recursive: true });
  mkdirSync(config);
  execFileSync("git", ["init", "-q", "--bare", "-b", "dev", origin], { env: gitEnv() });
  mkdirSync(join(root, "jig/driver/lib"), { recursive: true });
  mkdirSync(join(root, "docs/plans"), { recursive: true });
  copyFileSync(ORCH, join(root, "jig/driver/anvil-orchestrate-ci.sh"));
  copyFileSync(join(JIG, "driver/lib/anvilPrompts.sh"), join(root, "jig/driver/lib/anvilPrompts.sh"));
  cpSync(join(JIG, "bin"), join(root, "jig/bin"), { recursive: true, filter: pluginFile });
  writeFileSync(join(root, "jig/versions.json"), JSON.stringify(VERSIONS, null, 2));
  writeFileSync(join(root, "jig.config.json"), JSON.stringify({ ci: { baseBranch: "dev" } }));
  writeFileSync(join(root, "docs/plans/x.md"), plan);
  writeFileSync(join(root, ".gitignore"), ".anvil-runs\n");
  mkdirSync(join(base, "bin"));
  writeFileSync(join(base, "bin/claude"), STUB);
  chmodSync(join(base, "bin/claude"), 0o755);
  git(base, "init", "-q", "-b", "dev", root);
  git(root, "config", "user.name", "fixture");
  git(root, "config", "user.email", "fixture@example.com");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "-q", "origin", "dev");
  return { root, origin, runnerTemp, stubLog: join(base, "stub-log.jsonl"), config };
}

export const orchestrateEnv = (fx: Fixture, env: Record<string, string>): NodeJS.ProcessEnv => ({
  NODE_ENV: "test",
  PATH: `${join(fx.root, "../bin")}:${process.env.PATH ?? ""}`,
  HOME: tmpRoot,
  GIT_CONFIG_NOSYSTEM: "1",
  RUNNER_TEMP: fx.runnerTemp,
  ANVIL_BASE_BRANCH: "dev",
  CLAUDE_CODE_OAUTH_TOKEN: "test-token",
  CLAUDE_CONFIG_DIR: fx.config,
  STUB_LOG: fx.stubLog,
  ...env,
});
export const lines = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : []);

export const killGroup = (pid: number) => { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } };

export async function orchestrateDetached(fx: Fixture, args: string[], env: Record<string, string> = {}) {
  const child = spawn("bash", ["jig/driver/anvil-orchestrate-ci.sh", ...args, "docs/plans/x.md"], {
    cwd: fx.root,
    detached: true,
    env: orchestrateEnv(fx, env),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", d => { out += d; });
  child.stderr.on("data", d => { out += d; });
  const status = await new Promise<number | null>(res => {
    const timer = setTimeout(() => killGroup(child.pid!), 50000);
    child.on("exit", (code, sig) => { clearTimeout(timer); res(code ?? (sig ? 128 : null)); });
  });
  return { status, out, calls: lines(fx.stubLog) as Call[] };
}

export function orchestrate(fx: Fixture, args: string[], env: Record<string, string> = {}) {
  const res = spawnSync("bash", ["jig/driver/anvil-orchestrate-ci.sh", ...args, "docs/plans/x.md"], {
    cwd: fx.root,
    encoding: "utf8",
    timeout: 50000,
    env: orchestrateEnv(fx, env),
  });
  return {
    status: res.status,
    out: `${res.stdout}${res.stderr}`,
    calls: lines(fx.stubLog) as Call[],
    metrics: lines(join(fx.root, ".anvil-runs/x/metrics.jsonl")) as Row[],
  };
}

export const planAt = (fx: Fixture, ref = "HEAD") => git(fx.root, "show", `${ref}:docs/plans/x.md`);
export const dodRecord = (fx: Fixture, n: number) => JSON.parse(readFileSync(join(fx.root, `.anvil-runs/x/dod/step-${n}.json`), "utf8"));
export const METRIC_FIELDS = ["modelUsage", "duration_api_ms", "duration_ms", "total_cost_usd", "grade_rounds", "transient_retries"];
