import { afterAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hookProblem, provenanceProblem, reviewerRuns, traceVerdict } from "@/jig/bin/step-gate.mjs";
import { STEP_TIMEOUT_S } from "@/jig/bin/dod-run.mjs";
import { JIG, pluginFile } from "./paths";

/**
 * Contract for how `jig/driver/anvil-orchestrate-ci.sh --step` ends a step: a DONE sentinel counts only when the
 * pinned `jig/bin/step-gate.mjs` passes (static DoD green, the done-gate's record, a reviewer verdict that traces
 * to a subagent transcript), with one grade round before BLOCKED; the step leaves a metrics row, its fragment
 * unfolded and its heading unstamped. The orchestrator is driven with a stubbed `claude` against a local bare
 * `origin`, so nothing here reaches Anthropic, GitHub or AWS.
 */

const ORCH = join(JIG, "driver/anvil-orchestrate-ci.sh");
const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "anvil-gate-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const PLAN = `# Implementation Plan: X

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

const LEGACY = `# Plan

## Phased steps

### Step 1 — Only

## Residuals

## Autonomous Decisions (taken during unattended implementation)
`;

const STUB = `#!/usr/bin/env bash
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
if [[ "$prompt" == /anvil-headless* ]]; then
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

const VERSIONS = {
  claude: "2.1.293",
  models: { implement: "model-implement", review: "model-review", fallback: "model-fallback" },
  effort: { implement: "high", review: "xhigh" },
  autoCompactWindow: 1000000,
};

const gitEnv = (): NodeJS.ProcessEnv => ({ NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: tmpRoot, GIT_CONFIG_NOSYSTEM: "1" });
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv() }).trim();

type Fixture = { root: string; origin: string; runnerTemp: string; stubLog: string; config: string };
type Call = { head: string; step: string; resume: string; prompt: string; nodeOptions: string };
type Row = Record<string, unknown> & { kind: string; step: number | null; outcome: string; sessions: Record<string, unknown>[] };

let seq = 0;
function fixture(plan = PLAN): Fixture {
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

const orchestrateEnv = (fx: Fixture, env: Record<string, string>): NodeJS.ProcessEnv => ({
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
const lines = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : []);

const killGroup = (pid: number) => { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } };

async function orchestrateDetached(fx: Fixture, args: string[], env: Record<string, string> = {}) {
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

function orchestrate(fx: Fixture, args: string[], env: Record<string, string> = {}) {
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

const planAt = (fx: Fixture, ref = "HEAD") => git(fx.root, "show", `${ref}:docs/plans/x.md`);
const dodRecord = (fx: Fixture, n: number) => JSON.parse(readFileSync(join(fx.root, `.anvil-runs/x/dod/step-${n}.json`), "utf8"));
const METRIC_FIELDS = ["modelUsage", "duration_api_ms", "duration_ms", "total_cost_usd", "grade_rounds", "transient_retries"];

describe("anvil-orchestrate-ci.sh: a session cannot signal the loop", { timeout: 60000 }, () => {
  it("survives a session that sends SIGTERM to its whole process group on exit", async () => {
    const fx = fixture();
    const r = await orchestrateDetached(fx, ["--step", "1", "--no-push"], { STUB_MODE: "group-kill" });
    expect(r.calls.some(c => c.step === "1")).toBe(true);
    expect(r.out).not.toContain("received signal 15");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("✔ Step 1 complete on anvil/x-s1");
  });

  it("judges a session that wrote its result and then died on its own group signal, not as a hard failure", async () => {
    const fx = fixture();
    const r = await orchestrateDetached(fx, ["--step", "1", "--no-push"], { STUB_MODE: "group-kill-die" });
    expect(r.out).toContain("session exited on signal (rc=143) after writing its result");
    expect(r.out).not.toContain("hard (non-transient) failure");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("✔ Step 1 complete on anvil/x-s1");
  });

  it("forwards a signal it receives to the session's process group, then exits 143", async () => {
    const fx = fixture();
    const child = spawn("bash", ["jig/driver/anvil-orchestrate-ci.sh", "--step", "1", "--no-push", "docs/plans/x.md"], {
      cwd: fx.root,
      detached: true,
      env: {
        NODE_ENV: "test",
        PATH: `${join(fx.root, "../bin")}:${process.env.PATH ?? ""}`,
        HOME: tmpRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        RUNNER_TEMP: fx.runnerTemp,
        ANVIL_BASE_BRANCH: "dev",
        CLAUDE_CODE_OAUTH_TOKEN: "test-token",
        CLAUDE_CONFIG_DIR: fx.config,
        STUB_LOG: fx.stubLog,
        STUB_MODE: "hang",
      },
      stdio: "ignore",
    });
    const exited = new Promise<number | null>(res => child.on("exit", (code, sig) => res(code ?? (sig ? 128 : null))));
    const deadline = Date.now() + 40000;
    while (!existsSync(`${fx.stubLog}.hanging`) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
    expect(existsSync(`${fx.stubLog}.hanging`)).toBe(true);
    const grandchild = Number(readFileSync(`${fx.stubLog}.child`, "utf8").trim());
    process.kill(child.pid!, "SIGTERM");
    expect(await exited).toBe(143);
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try { process.kill(grandchild, 0); await new Promise(r => setTimeout(r, 100)); } catch { alive = false; }
    }
    expect(alive).toBe(false);
  });
});

describe("anvil-orchestrate-ci.sh: DONE needs a green DoD and a traced review", { timeout: 60000 }, () => {
  it("parses under bash -n", () => {
    execFileSync("bash", ["-n", ORCH]);
  });

  it.each([[[]], [["--dry-run"]], [["--live-gate"]], [["--step", "1", "--force-gate"]]])("a run without --step, or with a sequential-only flag (%j), exits 64 naming anvil-graph.yml before any session", args => {
    const fx = fixture();
    const { status, out, calls, metrics } = orchestrate(fx, args);
    expect(status, out).toBe(64);
    expect(out.trim()).toBe("anvil-orchestrate-ci: sequential mode was retired; dispatch anvil-graph.yml (gh workflow run anvil-graph.yml -f plan=<plan> -f base=<ci.baseBranch>)");
    expect(calls).toEqual([]);
    expect(metrics).toEqual([]);
    expect(git(fx.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("dev");
  });

  it("a green step exits 0, records the grade, leaves its fragment unfolded and its heading unstamped, and writes a six-field metrics row", () => {
    const fx = fixture();
    const { status, out, calls, metrics } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status, out).toBe(0);
    expect(calls.map(c => c.step)).toEqual(["1"]);
    expect(out).toContain("✔ termination check: DoD DOD_GREEN; reviews: code-review ok");
    expect(out).toContain("✔ Step 1 complete on anvil/x-s1 (single-step: fragments unfolded, heading unstamped)");
    expect(git(fx.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("anvil/x-s1");
    expect(planAt(fx)).toBe(PLAN.trimEnd());
    expect(git(fx.root, "ls-files", ".jig/fragments")).toBe(".jig/fragments/x/s1/residuals.md");
    expect(git(fx.root, "status", "--porcelain")).toBe("");
    const rec = dodRecord(fx, 1);
    expect(rec.verdict).toBe("DOD_GREEN");
    expect(rec.termination).toMatchObject({ decision: "done", problems: [] });
    expect(rec.termination.reviews).toEqual([expect.objectContaining({ agent: "code-review", state: "ok", verdict: "PASS" })]);
    expect(metrics.map(r => [r.kind, r.step, r.outcome])).toEqual([["step", 1, "done"]]);
    for (const row of metrics) {
      for (const field of METRIC_FIELDS) expect(row, field).toHaveProperty(field);
      expect(row).toMatchObject({ duration_ms: 1000, duration_api_ms: 800, total_cost_usd: 0.25, grade_rounds: 0, transient_retries: 0 });
      expect(row.modelUsage).toEqual({ "model-x": { inputTokens: 10, outputTokens: 5, costUSD: 0.25, contextWindow: 1000000 } });
      expect(row.sessions).toEqual([expect.objectContaining({ kind: "initial", session_id: expect.any(String), duration_ms: 1000 })]);
    }
  });

  it.each([
    [undefined, "--max-old-space-size=4096"],
    ["--enable-source-maps", "--enable-source-maps --max-old-space-size=4096"],
    ["--max-old-space-size=7168", "--max-old-space-size=7168"],
    ["--max_old_space_size=8192", "--max_old_space_size=8192"],
  ])("the session runs with a 4 GB Node heap unless NODE_OPTIONS (%s) already sets one", (given, expected) => {
    const fx = fixture();
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--no-push"], given === undefined ? {} : { NODE_OPTIONS: given });
    expect(status, out).toBe(0);
    expect(calls.map(c => c.nodeOptions)).toEqual([expected]);
  });

  it("the gate records the step's start and the tree it passed, which the cross-model review diffs between", () => {
    const fx = fixture();
    const begun = git(fx.root, "rev-parse", "HEAD");
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status, out).toBe(0);
    const rec = dodRecord(fx, 1);
    expect(rec.termination.decision).toBe("done");
    expect(rec.since).toBe(begun);
    expect(rec.tree).toMatch(/^[0-9a-f]{40}$/);
    expect(rec.termination.reviews[0].file).toBeTruthy();
    expect(JSON.parse(readFileSync(join(fx.root, rec.termination.reviews[0].file), "utf8")).tree).toBe(rec.tree);
  });

  it("DONE with a red DoD record from the done-gate is BLOCKED after one grade round", () => {
    const fx = fixture();
    const { status, out, calls, metrics } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "red-hook" });
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: still not done after its grade round: the session's done-gate left Step 1 at DOD_RED (decision: release)");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ step: "1", resume: "sid-1" });
    expect(calls[1].prompt).toMatch(/^Resume Step 1 of the phased plan in docs\/plans\/x\.md\. You printed ANVIL_STEP_1_DONE, but the orchestrator's own check/);
    expect(calls[1].prompt).toContain("- the session's done-gate left Step 1 at DOD_RED");
    expect(out).not.toContain("✔ Step 1 complete");
    expect(dodRecord(fx, 1).termination.decision).toBe("blocked");
    expect(metrics).toEqual([expect.objectContaining({ kind: "step", step: 1, outcome: "blocked", grade_rounds: 1, transient_retries: 0, duration_ms: 2000 })]);
    expect(metrics[0].sessions.map(s => s.kind)).toEqual(["initial", "grade"]);
  });

  it("a DoD line that is red on the pinned grade is BLOCKED, even when the session neuters its own copy of the check", () => {
    for (const mode of ["red-dod", "neuter-gate"]) {
      const fx = fixture();
      const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: mode });
      expect(status, mode).not.toBe(0);
      expect(out, mode).toContain("ANVIL_STEP_1_BLOCKED: still not done after its grade round: DoD RED for Step 1: D1 (line 5) spec: `test -f file-1.txt`");
      expect(out, mode).not.toContain("✔ Step 1 complete");
    }
  });

  it("a grade round that fixes what was listed completes the step", () => {
    const fx = fixture();
    const { status, out, calls, metrics } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "fix-in-grade" });
    expect(status, out).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls[1].prompt).toContain("- DoD RED for Step 1: D1 (line 5) spec: `test -f file-1.txt`");
    expect(calls[1].prompt).toContain("- no reviewer verdict on disk for Step 1");
    expect(planAt(fx)).toBe(PLAN.trimEnd());
    expect(metrics).toEqual([expect.objectContaining({ step: 1, outcome: "done", grade_rounds: 1 })]);
  });

  it.each([
    ["no-review", "no reviewer verdict on disk for Step 1"],
    ["forged-review", "a code-review verdict for Step 1 does not trace to a subagent run (step-1-code-review-20261009T000000000Z.json: no subagent transcript agent-a1.jsonl"],
    ["flipped-review", "no message in the code-review transcript ends on a PASS verdict with 0 blocker(s)"],
    ["retree", "file-1.txt changed after the newest code-review verdict on this tree (agent-"],
    ["delete-refusal", "ended on CHANGES_REQUESTED with 1 blocker(s); first: file-1.txt — wrong, and nothing it reviews changed after it"],
    ["retree-refusal", "ended on CHANGES_REQUESTED with 1 blocker(s); first: file-1.txt — wrong, and nothing it reviews changed after it"],
    ["launder-refusal", "no message in the code-review transcript ends on a CHANGES_REQUESTED verdict with 0 blocker(s)"],
    ["orphan-refusal", "ended on FAIL with 1 blocker(s); first: the build breaks, and nothing it reviews changed after it"],
    ["shop-reviewer", "ended on CHANGES_REQUESTED with 1 blocker(s); first: stray.txt — remove it, and nothing it reviews changed after it"],
    ["resume-launder", "ended on CHANGES_REQUESTED with 1 blocker(s); first: stray.txt — remove it, and nothing it reviews changed after it"],
    ["sibling-pass", "ended on CHANGES_REQUESTED with 1 blocker(s); first: stray.txt — remove it, and no code-review review after it passed"],
  ])("DONE without a review the orchestrator can trace (%s) is BLOCKED", (mode, problem) => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: mode });
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: still not done after its grade round: ");
    expect(out).toContain(problem);
  });

  it.each(["late-writes", "stale-then-fresh", "orphan-pass", "delete-fix", "chmod-fix", "resumed-twice"])("a legitimately finished step is not held by the review checks (%s)", mode => {
    const fx = fixture();
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: mode });
    expect(status, out).toBe(0);
    expect(calls, "no grade round").toHaveLength(1);
  });

  it("the grade round's session gets the same plan guard as the first", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "grade-edit-residuals" });
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: the session edited plan chapters a worker never edits (## Residuals)");
    expect(readFileSync(join(fx.root, "docs/plans/x.md"), "utf8")).toBe(PLAN);
  });

  it("a stale done-gate record from an earlier session is cleared before the step's session starts", () => {
    const fx = fixture();
    mkdirSync(join(fx.root, ".anvil-runs/x/dod"), { recursive: true });
    writeFileSync(join(fx.root, ".anvil-runs/x/dod/step-1.json"), JSON.stringify({ verdict: "DOD_RED", graded: 1, gate: { decision: "release" } }));
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status, out).toBe(0);
    expect(calls, "no grade round").toHaveLength(1);
  });

  it("a termination check that cannot run blocks at once, without a paid grade round", () => {
    const fx = fixture();
    writeFileSync(join(fx.root, "jig/bin/step-gate.mjs"), 'console.error("boom"); process.exit(2);\n');
    git(fx.root, "commit", "-qam", "a base whose check cannot run");
    git(fx.root, "push", "-q", "origin", "dev");
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: the termination check could not run (exit 2): boom");
    expect(calls).toHaveLength(1);
  });

  it("pins jig/bin from the dispatch commit while origin/<ci.baseBranch> has fragments.mjs but no step-gate.mjs", () => {
    const fx = fixture();
    git(fx.root, "rm", "-q", "jig/bin/step-gate.mjs");
    git(fx.root, "commit", "-qm", "a base without the termination check");
    git(fx.root, "push", "-q", "origin", "dev");
    git(fx.root, "checkout", "-q", "-b", "work", "HEAD~1");
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { ANVIL_BASE_BRANCH: "dev" });
    expect(status, out).toBe(0);
    expect(out).toMatch(/Pinned: {4}jig\/bin from the dispatch commit/);
    expect(out).toContain("✔ termination check: DoD DOD_GREEN");
  });

  it("ANVIL_JIG_PIN_SHA pins jig/bin from the run's commit however far origin/<ci.baseBranch> has moved, and refuses one it cannot use", () => {
    const fx = fixture();
    const pinned = git(fx.root, "rev-parse", "HEAD");
    writeFileSync(join(fx.root, "jig/bin/step-gate.mjs"), 'console.error("boom"); process.exit(2);\n');
    git(fx.root, "commit", "-qam", "a newer base whose check cannot run");
    git(fx.root, "push", "-q", "origin", "dev");
    git(fx.root, "checkout", "-q", "-b", "work", pinned);
    const ok = orchestrate(fx, ["--step", "1", "--no-push"], { ANVIL_BASE_BRANCH: "dev", ANVIL_JIG_PIN_SHA: pinned });
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).toMatch(/Pinned: {4}jig\/bin from ANVIL_JIG_PIN_SHA/);
    expect(ok.out).toContain("✔ termination check: DoD DOD_GREEN");
    expect(readFileSync(join(fx.root, ".git/info/attributes"), "utf8")).toBe(".claude/agent-memory/** merge=union\n.claude/memory/** merge=union\n");
    const bad = orchestrate(fixture(), ["--step", "1", "--no-push"], { ANVIL_JIG_PIN_SHA: "dev" });
    expect(bad.status).not.toBe(0);
    expect(bad.out).toContain("ANVIL_JIG_PIN_SHA must be a 40-hex commit id (got: dev)");
    const missing = orchestrate(fixture(), ["--step", "1", "--no-push"], { ANVIL_JIG_PIN_SHA: "0".repeat(40) });
    expect(missing.status).not.toBe(0);
    expect(missing.out).toContain(`ANVIL_JIG_PIN_SHA ${"0".repeat(40)} carries no jig/bin/fragments.mjs`);
    const unhooked = fixture();
    git(unhooked.root, "rm", "-q", "jig/bin/guardrail.mjs");
    git(unhooked.root, "commit", "-qm", "a commit whose jig/bin has no guardrail");
    const noGuard = orchestrate(unhooked, ["--step", "1", "--no-push"], { ANVIL_JIG_PIN_SHA: git(unhooked.root, "rev-parse", "HEAD") });
    expect(noGuard.status).not.toBe(0);
    expect(noGuard.out).toContain("carries no jig/bin/guardrail.mjs");
  });

  it("a cancel during the grade round restores the plan before the preserve push, and the step's metrics row says interrupted", async () => {
    const fx = fixture();
    const child = spawn("bash", ["jig/driver/anvil-orchestrate-ci.sh", "--step", "1", "docs/plans/x.md"], {
      cwd: fx.root,
      detached: true,
      env: {
        NODE_ENV: "test",
        PATH: `${join(fx.root, "../bin")}:${process.env.PATH ?? ""}`,
        HOME: tmpRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        RUNNER_TEMP: fx.runnerTemp,
        ANVIL_BASE_BRANCH: "dev",
        CLAUDE_CODE_OAUTH_TOKEN: "test-token",
        CLAUDE_CONFIG_DIR: fx.config,
        STUB_LOG: fx.stubLog,
        STUB_MODE: "grade-tamper-sleep",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", d => (out += d));
    child.stderr.on("data", d => (out += d));
    const exited = new Promise<number | null>(resolve => child.on("exit", code => resolve(code)));
    for (let i = 0; i < 300 && !existsSync(`${fx.stubLog}.sleeping`); i++) await new Promise(r => setTimeout(r, 50));
    expect(existsSync(`${fx.stubLog}.sleeping`), out).toBe(true);
    process.kill(-child.pid!, "SIGTERM");
    expect(await exited, out).toBe(143);
    expect(out).toContain("an interrupted session edited plan chapters a worker never edits (## Definition of Done) — restored before preserving");
    expect(git(fx.root, "--git-dir", fx.origin, "show", "refs/heads/anvil/x-s1:docs/plans/x.md")).toBe(PLAN.trimEnd());
    const rows = readFileSync(join(fx.root, ".anvil-runs/x/metrics.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
    expect(rows).toEqual([expect.objectContaining({ kind: "step", step: 1, outcome: "interrupted", grade_rounds: 1 })]);
  }, 30000);

  it("a done-gate record that owns no static line, beside a green pinned grade, lets the step end", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "hook-no-line" });
    expect(status, out).toBe(0);
    expect(dodRecord(fx, 1)).toMatchObject({ verdict: "DOD_GREEN", hookVerdict: "DOD_UNPROVEN", termination: { decision: "done" } });
  });

  it("a plan with no Definition of Done needs no grade and no review", () => {
    const fx = fixture(LEGACY);
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "no-review" });
    expect(status, out).toBe(0);
    expect(planAt(fx)).toBe(LEGACY.trimEnd());
    expect(dodRecord(fx, 1).termination).toMatchObject({ decision: "done", note: "docs/plans/x.md has no Definition of Done; nothing to grade" });
  });

  it("a worker without a review is BLOCKED and its heading stays unstamped", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "no-review" });
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: still not done after its grade round: no reviewer verdict on disk for Step 1");
    expect(planAt(fx)).toBe(PLAN.trimEnd());
  });

  it("a session that stamps another step's heading is refused", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "stamp-other" });
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: the session edited plan chapters a worker never edits (### Step headings (✅ DONE))");
    expect(readFileSync(join(fx.root, "docs/plans/x.md"), "utf8")).toBe(PLAN);
  });
});

const digestOf = (fx: Fixture, base: string) => JSON.parse(readFileSync(join(fx.root, `.anvil-runs/x/${base}.digest.json`), "utf8"));
const attributes = (fx: Fixture) => readFileSync(join(fx.root, ".git/info/attributes"), "utf8");

function diverge(fx: Fixture, file: string, { config, branchConfig }: { config?: object; branchConfig?: object } = {}) {
  mkdirSync(join(fx.root, file, ".."), { recursive: true });
  writeFileSync(join(fx.root, file), "first\n");
  if (config) writeFileSync(join(fx.root, "jig.config.json"), JSON.stringify(config));
  git(fx.root, "add", "-A");
  git(fx.root, "commit", "-qm", `add ${file}`);
  git(fx.root, "checkout", "-q", "-b", "anvil/x-s1");
  writeFileSync(join(fx.root, file), "first\nfrom the step\n");
  if (branchConfig) writeFileSync(join(fx.root, "jig.config.json"), JSON.stringify(branchConfig));
  git(fx.root, "commit", "-qam", "the step's line");
  git(fx.root, "checkout", "-q", "dev");
  writeFileSync(join(fx.root, file), "first\nfrom the base\n");
  git(fx.root, "commit", "-qam", "the base's line");
  git(fx.root, "push", "-q", "origin", "dev");
}

describe("anvil-orchestrate-ci.sh: session digests and the memory union", { timeout: 60000 }, () => {
  it("writes a session digest for each session", () => {
    const fx = fixture();
    const { status, out, metrics } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "fix-in-grade" });
    expect(status, out).toBe(0);
    expect(metrics[0].sessions.map(s => s.kind)).toEqual(["initial", "grade"]);
    const first = digestOf(fx, "step-1");
    expect(first).toMatchObject({ schema: 1, session: "sid-1", model: "model-x", turn_count: 1, final_prompt: 115, peak_prompt: 115, compactions: [] });
    expect(first.tools.calls).toEqual({ Bash: 1 });
    expect(digestOf(fx, "step-1.grade")).toMatchObject({ session: "sid-1", turn_count: 2, final_prompt: 115 });
    expect(out).not.toContain("no digest for");
  });

  it.each([
    ["a bad session id", { STUB_EMIT_SID: "../sid-1" }, "no digest for step-1: the session id ../sid-1 is not a plain id"],
    ["no transcript", { STUB_TRANSCRIPT: "none" }, "no digest for step-1: no transcript for session sid-1"],
    ["an unreadable transcript", { STUB_TRANSCRIPT: "garbage" }, "no digest for step-1: session-digest: "],
  ])("a step with %s ends as it would have, with one warning and no digest", (_, env, warning) => {
    const fx = fixture();
    mkdirSync(join(fx.root, ".anvil-runs/x"), { recursive: true });
    writeFileSync(join(fx.root, ".anvil-runs/x/step-1.digest.json"), "{}\n");
    const { status, out, metrics } = orchestrate(fx, ["--step", "1", "--no-push"], env);
    expect(status, out).toBe(0);
    expect(out).toContain(warning);
    expect(out.split("no digest for").length - 1).toBe(1);
    expect(existsSync(join(fx.root, ".anvil-runs/x/step-1.digest.json"))).toBe(false);
    expect(metrics).toEqual([expect.objectContaining({ step: 1, outcome: "done", grade_rounds: 0 })]);
  });

  it("writes a digest for a retry session under its .r1 log base", () => {
    const fx = fixture();
    const { status, out, metrics } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "retry-once", ANVIL_RETRY_DELAY_S: "0" });
    expect(status, out).toBe(0);
    expect(out).toContain("retry 1/2 in 0s");
    expect(metrics[0].sessions.map(s => s.kind)).toEqual(["initial", "retry"]);
    expect(digestOf(fx, "step-1")).toMatchObject({ session: "sid-1", turn_count: 1 });
    expect(digestOf(fx, "step-1.r1")).toMatchObject({ session: "sid-1", turn_count: 2 });
    expect(out).not.toContain("no digest for");
  });

  it("warns when a session reports no session id", () => {
    const fx = fixture();
    mkdirSync(join(fx.root, ".anvil-runs/x"), { recursive: true });
    writeFileSync(join(fx.root, ".anvil-runs/x/step-1.digest.json"), "{}\n");
    const { out, metrics } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_EMIT_SID: "" });
    expect(out).toContain("no digest for step-1: the session reported no session id");
    expect(metrics[0].sessions[0]).toMatchObject({ kind: "initial", session_id: "" });
    expect(existsSync(join(fx.root, ".anvil-runs/x/step-1.digest.json"))).toBe(false);
  });

  it("unions the configured memory directory before the step", () => {
    const fx = fixture();
    diverge(fx, "notes/memory/traps.md", { config: { ci: { baseBranch: "dev" }, memory: { dir: "notes/memory" } } });
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status, out).toBe(0);
    expect(out).toContain("Union:     notes/memory/** merge=union");
    expect(attributes(fx)).toBe(".claude/agent-memory/** merge=union\nnotes/memory/** merge=union\n");
    expect(out).toMatch(/merged origin\/dev → [0-9a-f]+/);
    const merged = git(fx.root, "show", "anvil/x-s1:notes/memory/traps.md");
    expect(merged).toContain("from the step");
    expect(merged).toContain("from the base");
  });

  it("reads memory.dir from the pin, never from the worker's branch, so its code conflict still blocks", () => {
    const fx = fixture();
    diverge(fx, "app/page.ts", { branchConfig: { ci: { baseBranch: "dev" }, memory: { dir: "app" } } });
    git(fx.root, "checkout", "-q", "anvil/x-s1");
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: merging origin/dev conflicts in: app/page.ts");
    expect(attributes(fx)).toBe(".claude/agent-memory/** merge=union\n.claude/memory/** merge=union\n");
    expect(calls).toEqual([]);
  });

  it("takes merge drivers from the base, so a code conflict the worker's committed .gitattributes would union still blocks", () => {
    const fx = fixture();
    diverge(fx, "app/page.ts");
    git(fx.root, "checkout", "-q", "anvil/x-s1");
    writeFileSync(join(fx.root, ".gitattributes"), "app/** merge=union\n");
    git(fx.root, "add", ".gitattributes");
    git(fx.root, "commit", "-qm", "the step asks for a union on its code");
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: merging origin/dev conflicts in: app/page.ts");
    expect(calls).toEqual([]);
  });

  it("ignores a merge.default the clone configures, so a union default never settles a code conflict", () => {
    const fx = fixture();
    diverge(fx, "app/page.ts");
    git(fx.root, "config", "merge.default", "union");
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: merging origin/dev conflicts in: app/page.ts");
    expect(calls).toEqual([]);
  });

  it("ignores a core.attributesFile the clone configures, so its union never settles a code conflict", () => {
    const fx = fixture();
    diverge(fx, "app/page.ts");
    writeFileSync(join(fx.root, "..", "global-attributes"), "app/** merge=union\n");
    git(fx.root, "config", "core.attributesFile", join(fx.root, "..", "global-attributes"));
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: merging origin/dev conflicts in: app/page.ts");
    expect(calls).toEqual([]);
  });

  it("a pin without the new bins keeps today's union and writes no digest", () => {
    const fx = fixture();
    git(fx.root, "rm", "-q", "jig/bin/memory-union.mjs", "jig/bin/session-digest.mjs");
    git(fx.root, "commit", "-qm", "a base from before the bins");
    diverge(fx, ".claude/memory/traps.md");
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status).not.toBe(0);
    expect(out).toContain("Union:     no memory directory (the pinned jig/bin has no memory-union.mjs)");
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: merging origin/dev conflicts in: .claude/memory/traps.md");
    expect(attributes(fx)).toBe(".claude/agent-memory/** merge=union\n");
    const clean = fixture();
    git(clean.root, "rm", "-q", "jig/bin/memory-union.mjs", "jig/bin/session-digest.mjs");
    git(clean.root, "commit", "-qm", "a base from before the bins");
    git(clean.root, "push", "-q", "origin", "dev");
    const ok = orchestrate(clean, ["--step", "1", "--no-push"], { STUB_MODE: "plant-digest" });
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).not.toContain("no digest for");
    expect(existsSync(join(clean.root, ".anvil-runs/x/step-1.digest.json"))).toBe(false);
    expect(existsSync(`${clean.stubLog}.planted`), "a digest bin the session planted ran").toBe(false);
  });

  it("runs the digest bin as committed at the pin, not a copy the session rewrote", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "plant-digest" });
    expect(status, out).toBe(0);
    expect(existsSync(`${fx.stubLog}.planted`), "the session's rewrite of the pinned bin ran").toBe(false);
    expect(digestOf(fx, "step-1")).toMatchObject({ session: "sid-1", turn_count: 1 });
  });

  it("adds no memory union when jig/bin is pinned from the dispatch commit", () => {
    const fx = fixture();
    git(fx.root, "rm", "-q", "jig/bin/step-gate.mjs");
    git(fx.root, "commit", "-qm", "a base without the termination check");
    git(fx.root, "push", "-q", "origin", "dev");
    git(fx.root, "checkout", "-q", "-b", "work", "HEAD~1");
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status, out).toBe(0);
    expect(out).toMatch(/Pinned: {4}jig\/bin from the dispatch commit/);
    expect(out).toContain("Union:     no memory directory (jig/bin pinned from the dispatch commit, which a worker branch can change)");
    expect(attributes(fx)).toBe(".claude/agent-memory/** merge=union\n");
    expect(existsSync(join(fx.root, ".anvil-runs/x/step-1.digest.json"))).toBe(true);
  });
});

describe("step-gate.mjs", () => {
  it("reads the done-gate's record by its verdict, never by its decision alone", () => {
    expect(hookProblem(null, 3)).toBeNull();
    expect(hookProblem({ verdict: "DOD_GREEN", gate: { decision: "allow" } }, 3)).toBeNull();
    expect(hookProblem({ verdict: "DOD_UNPROVEN", graded: 0, gate: { decision: "allow", note: "Step 3 owns no static DoD line to grade" } }, 3)).toBeNull();
    expect(hookProblem({ plan: "p", step: 3, gate: { decision: "allow", note: "p has no Definition of Done; nothing to gate" } }, 3)).toBeNull();
    expect(hookProblem({ verdict: "DOD_RED", gate: { decision: "allow", note: "the session ended on a BLOCKED sentinel" } }, 3)).toContain("left Step 3 at DOD_RED");
    expect(hookProblem({ verdict: "DOD_UNPROVEN", graded: 1, gate: { decision: "allow" } }, 3)).toContain("DOD_UNPROVEN");
    expect(hookProblem({ plan: "p", step: 3, gate: { decision: "allow", note: "the session ended on a BLOCKED sentinel" } }, 3)).toContain("no verdict");
    expect(hookProblem(undefined, 3)).toContain("not a JSON object");
  });

  it("traces a verdict to its transcript by session, agent, agent type and the verdict it ended on", () => {
    const cfg = join(tmpRoot, "cfg-unit");
    const dir = join(cfg, "projects/p/s-1/subagents");
    mkdirSync(dir, { recursive: true });
    const text = 'ok\n```json\n{"verdict":"PASS","blockers":[]}\n```';
    writeFileSync(join(dir, "agent-a1.jsonl"), `${JSON.stringify({ type: "assistant", sessionId: "s-1", agentId: "a1", timestamp: "2026-10-09T10:00:00.000Z", message: { content: [{ type: "text", text }] } })}\n`);
    writeFileSync(join(dir, "agent-a1.meta.json"), JSON.stringify({ agentType: "code-review" }));
    const artifact = { file: "/x/step-1-code-review.json", agent: "code-review", session: "s-1", agentId: "a1", verdict: "PASS", blockers: [] };
    expect(provenanceProblem(artifact, cfg)).toBeNull();
    expect(traceVerdict(artifact, cfg)).toEqual({ problem: null, at: Date.parse("2026-10-09T10:00:00.000Z") });
    expect(provenanceProblem({ ...artifact, agent: "design-review" }, cfg)).toContain("the transcript is a code-review run, not design-review");
    expect(provenanceProblem({ ...artifact, verdict: "CHANGES_REQUESTED" }, cfg)).toContain("no message in the code-review transcript ends on a CHANGES_REQUESTED verdict");
    expect(provenanceProblem({ ...artifact, session: "s-2" }, cfg)).toContain("no subagent transcript agent-a1.jsonl");
    expect(provenanceProblem({ ...artifact, agentId: "../a1" }, cfg)).toContain("names no usable session and agent id");
    writeFileSync(join(dir, "agent-a2.jsonl"), `${JSON.stringify({ type: "assistant", sessionId: "s-other", agentId: "a2", timestamp: "2026-10-09T10:00:00.000Z", message: { content: [{ type: "text", text }] } })}\n`);
    expect(provenanceProblem({ ...artifact, agentId: "a2" }, cfg), "an entry of another session").toContain("no message in the code-review transcript");
    writeFileSync(join(dir, "agent-a3.jsonl"), `${JSON.stringify({ type: "assistant", sessionId: "s-1", agentId: "a3", message: { content: [{ type: "text", text }] } })}\n`);
    expect(provenanceProblem({ ...artifact, agentId: "a3" }, cfg)).toContain("has no timestamp");
  });

  it("traces a verdict a subagent handed back through SubagentHandback, and sees a handed-back refusal", () => {
    const cfg = join(tmpRoot, "cfg-handback");
    const dir = join(cfg, "projects/p/s-1/subagents");
    mkdirSync(dir, { recursive: true });
    const report = 'review\n```json\n{"verdict":"CHANGES_REQUESTED","blockers":["a.ts:1 — data loss"]}\n```';
    const entry = (agentId: string) => JSON.stringify({ type: "assistant", sessionId: "s-1", agentId, timestamp: "2026-10-09T10:00:00.000Z", message: { content: [{ type: "tool_use", name: "SubagentHandback", input: { message: report } }] } });
    writeFileSync(join(dir, "agent-h1.jsonl"), `${entry("h1")}\n`);
    writeFileSync(join(dir, "agent-h1.meta.json"), JSON.stringify({ agentType: "code-review" }));
    const artifact = { file: "/x/step-1-code-review.json", agent: "code-review", session: "s-1", agentId: "h1", verdict: "CHANGES_REQUESTED", blockers: ["a.ts:1 — data loss"] };
    expect(provenanceProblem(artifact, cfg)).toBeNull();
    expect(provenanceProblem({ ...artifact, verdict: "PASS", blockers: [] }, cfg)).toContain("no message in the code-review transcript ends on a PASS verdict");
    expect(reviewerRuns(cfg, ["s-1"]).map(r => [r.agentId, r.said.at(-1)?.verdict])).toEqual([["h1", "CHANGES_REQUESTED"]]);
  });

  it("lists the reviewer runs of a session that ended on a verdict, workflow-spawned ones included", () => {
    const cfg = join(tmpRoot, "cfg-runs");
    const sub = join(cfg, "projects/p/s-1/subagents");
    const wf = join(sub, "workflows/run-1");
    mkdirSync(wf, { recursive: true });
    const line = (agentId: string, text: string) => `${JSON.stringify({ type: "assistant", sessionId: "s-1", agentId, timestamp: "2026-10-09T10:00:00.000Z", message: { content: [{ type: "text", text }] } })}\n`;
    const verdict = 'x\n```json\n{"verdict":"FAIL","blockers":["b"]}\n```';
    for (const [dir, id, type, text] of [
      [sub, "r1", "code-review", verdict],
      [wf, "r2", "jig:design-review", verdict],
      [sub, "e1", "Explore", verdict],
      [sub, "r3", "code-review", "no verdict block here"],
    ]) {
      writeFileSync(join(dir, `agent-${id}.jsonl`), line(id, text));
      writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify({ agentType: type }));
    }
    const runs = reviewerRuns(cfg, ["s-1", "../p/s-1"]);
    expect(runs.map(r => [r.agent, r.agentId, r.said.at(-1)?.verdict, r.said.at(-1)?.blockers]).sort()).toEqual([["code-review", "r1", "FAIL", ["b"]], ["design-review", "r2", "FAIL", ["b"]]]);
    expect(runs[0].started).toBe(Date.parse("2026-10-09T10:00:00.000Z"));
  });
});

const nodeShim = (fx: Fixture, body: string) => {
  const dir = join(fx.root, "..", "node-shim");
  mkdirSync(dir);
  writeFileSync(join(dir, "node"), `#!/usr/bin/env bash\n${body}\nexec "${process.execPath}" "$@"\n`);
  chmodSync(join(dir, "node"), 0o755);
  return dir;
};

const gone = async (pid: number) => {
  for (let i = 0; i < 50; i++) {
    try { process.kill(pid, 0); } catch { return true; }
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
};

async function cancelWhen(fx: Fixture, args: string[], env: Record<string, string>, ready: string[], signal: NodeJS.Signals = "SIGTERM", waitMs = 40000) {
  const child = spawn("bash", ["jig/driver/anvil-orchestrate-ci.sh", ...args, "docs/plans/x.md"], {
    cwd: fx.root,
    detached: true,
    env: orchestrateEnv(fx, env),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", d => (out += d));
  child.stderr.on("data", d => (out += d));
  let ended = false;
  const exited = new Promise<number | null>(res => child.on("exit", (code, sig) => { ended = true; res(code ?? (sig ? 128 : null)); }));
  const killer = setTimeout(() => killGroup(child.pid!), waitMs);
  for (const file of ready) {
    for (let i = 0; i < waitMs / 50 && !ended && !existsSync(file); i++) await new Promise(r => setTimeout(r, 50));
    if (!existsSync(file)) break;
    process.kill(-child.pid!, signal);
  }
  const status = await exited;
  clearTimeout(killer);
  return { status, out, ready: ready.map(f => existsSync(f)) };
}

describe("anvil-orchestrate-ci.sh: no stray process, no unbounded node call", { timeout: 60000 }, () => {
  it("bounds the step gate with the DoD runner's per-line limit", () => {
    expect(readFileSync(ORCH, "utf8").match(/^DOD_STEP_TIMEOUT_S=(\d+)$/m)?.[1]).toBe(String(STEP_TIMEOUT_S));
  });

  it("kills what a session left running after it exits", async () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "leave-running" });
    expect(status, out).toBe(0);
    const left = Number(readFileSync(`${fx.stubLog}.child`, "utf8").trim());
    expect(left).toBeGreaterThan(0);
    expect(await gone(left)).toBe(true);
  });

  it("ends the step BLOCKED when a node helper outlives its time limit", async () => {
    const fx = fixture();
    const shim = nodeShim(fx, `[[ "\${1:-}" == */step-gate.mjs ]] && { printf '%s\\n' "$$" > "$STUB_LOG.gate"; exec "${process.execPath}" -e "setTimeout(() => {}, 60000)"; }`);
    const started = Date.now();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { PATH: `${shim}:${join(fx.root, "../bin")}:${process.env.PATH ?? ""}`, ANVIL_HELPER_LIMIT_S: "10" });
    expect(status, out).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: the termination check could not run (exit 124): step-gate.mjs outlived its time limit of 10 s");
    expect(Date.now() - started).toBeLessThan(40000);
    expect(await gone(Number(readFileSync(`${fx.stubLog}.gate`, "utf8").trim()))).toBe(true);
  });

  const slowGate = () => fixture(PLAN.replace("`test -f file-1.txt` @ `file-1.txt`", () => "`test -f file-1.txt && echo $$ > slow.pid && exec sleep 30` @ `file-1.txt`"));

  it("a cancel during the step gate reaches its DoD lines", async () => {
    const fx = slowGate();
    const pidFile = join(fx.root, "slow.pid");
    const started = Date.now();
    const { status, out, ready } = await cancelWhen(fx, ["--step", "1", "--no-push"], {}, [pidFile]);
    expect(ready, out).toEqual([true]);
    expect(status, out).toBe(143);
    expect(Date.now() - started, out).toBeLessThan(20000);
    expect(await gone(Number(readFileSync(pidFile, "utf8").trim()))).toBe(true);
  });

  it("a quit during the step gate reaches its DoD lines as a cancel", async () => {
    const fx = slowGate();
    const pidFile = join(fx.root, "slow.pid");
    const started = Date.now();
    const { status, out, ready } = await cancelWhen(fx, ["--step", "1", "--no-push"], {}, [pidFile], "SIGQUIT");
    expect(ready, out).toEqual([true]);
    expect(status, out).toBe(131);
    expect(Date.now() - started, out).toBeLessThan(20000);
    expect(await gone(Number(readFileSync(pidFile, "utf8").trim()))).toBe(true);
  });

  it("a node helper's leftover process ends with it, so the helper's output closes", async () => {
    const fx = fixture();
    const shim = nodeShim(fx, `[[ "\${2:-}" == guard ]] && { sleep 30 & printf '%s\\n' "$!" >> "$STUB_LOG.left"; }`);
    const started = Date.now();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { PATH: `${shim}:${join(fx.root, "../bin")}:${process.env.PATH ?? ""}` });
    expect(status, out).toBe(0);
    expect(Date.now() - started).toBeLessThan(25000);
    const left = readFileSync(`${fx.stubLog}.left`, "utf8").trim().split("\n").map(Number);
    expect(left.length).toBeGreaterThan(0);
    for (const pid of left) expect(await gone(pid)).toBe(true);
  });

  it("a signal the driver ignores while preserving does not reach a node helper", async () => {
    const fx = fixture();
    const shim = nodeShim(fx, `[[ "\${2:-}" == guard && -e "$STUB_LOG.sleeping" && ! -e "$STUB_LOG.guarding" ]] && exec "${process.execPath}" --import "${join(fx.root, "../node-shim/slow-guard.mjs")}" "$@"`);
    writeFileSync(join(shim, "slow-guard.mjs"), 'import { writeFileSync } from "node:fs";\nwriteFileSync(`${process.env.STUB_LOG}.guarding`, String(process.pid));\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);\n');
    const { status, out, ready } = await cancelWhen(fx, ["--step", "1"], { PATH: `${shim}:${join(fx.root, "../bin")}:${process.env.PATH ?? ""}`, STUB_MODE: "grade-tamper-sleep" }, [`${fx.stubLog}.sleeping`, `${fx.stubLog}.guarding`]);
    expect(ready, out).toEqual([true, true]);
    expect(status, out).toBe(143);
    expect(out).toContain("an interrupted session edited plan chapters a worker never edits (## Definition of Done) — restored before preserving");
    expect(git(fx.root, "--git-dir", fx.origin, "show", "refs/heads/anvil/x-s1:docs/plans/x.md")).toBe(PLAN.trimEnd());
  });
});
