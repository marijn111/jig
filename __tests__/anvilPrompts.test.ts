import { afterAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { JIG, pluginFile } from "./paths";

/**
 * Contract for `jig/driver/lib/anvilPrompts.sh` (the one prompt source) and the orchestrator's single-step mode
 * built on it: the self-exec preamble, the merge of origin/<base> before the step, the plan-chapter guard, and
 * what reaches origin. The orchestrator is driven with a stubbed `claude` against a local bare `origin`, so
 * nothing here reaches Anthropic, GitHub or AWS.
 */

const LIB = join(JIG, "driver/lib/anvilPrompts.sh");
const ORCH = join(JIG, "driver/anvil-orchestrate-ci.sh");
const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "anvil-prompts-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const PLAN = `# Implementation Plan: X

## Definition of Done

- [ ] spec: \`test -f file-1.txt\` @ \`file-1.txt\` — the first step's spec · step 1
- [ ] value: \`echo ok\` ⇒ \`ok\` — the second step's value · step 2
- [ ] presence: \`test -f b.txt\` — a step-12 lookalike that must not leak into step 1 · step 12

\`\`\`
- [ ] value: \`echo fenced\` ⇒ \`fenced\` — inside a fence · step 1
\`\`\`

## Phased steps

### Step 1 — First
- **Files**: \`file-1.txt\`

### Step 2 — Second
- **Files**: \`file-2.txt\`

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

let n = 0;
const fresh = (name: string) => {
  const dir = join(tmpRoot, `${name}-${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

function prompt(fn: string, plan: string, ...args: string[]): string {
  const dir = fresh("lib");
  const planAbs = join(dir, "x.md");
  writeFileSync(planAbs, plan);
  return execFileSync("bash", ["-c", 'set -euo pipefail; source "$1"; shift; "$@"', "_", LIB, fn, ...args], {
    encoding: "utf8",
    env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", PLAN_REL: "docs/plans/x.md", PLAN_ABS: planAbs },
  });
}

describe("anvilPrompts.sh", () => {
  it("parses under bash -n", () => {
    execFileSync("bash", ["-n", LIB]);
  });

  it.each(["step_prompt", "continue_step_prompt"])("%s carries the step, the plan, JIG_STEP, its DoD lines, the fragment rule and the sentinels", fn => {
    const out = prompt(fn, PLAN, "1");
    expect(out).toContain("docs/plans/x.md");
    expect(out).toContain("JIG_HEADLESS=1, JIG_STEP=1 and JIG_PLAN=docs/plans/x.md");
    expect(out).toContain("- [ ] spec: `test -f file-1.txt` @ `file-1.txt` — the first step's spec · step 1");
    expect(out).not.toContain("· step 12");
    expect(out).not.toContain("· step 2");
    expect(out).not.toContain("echo fenced");
    for (const file of ["residuals.md", "decisions.md", "escalations.md"]) expect(out).toContain(`.jig/fragments/x/s1/${file}`);
    expect(out).toContain(`Do not edit the plan's "## Definition of Done", "## Escalations", "## Residuals" or "## Autonomous Decisions" chapters`);
    expect(out).toContain('leave the "### Step 1" heading unstamped');
    expect(out).toContain("The graph's integrate job folds those fragments into the plan");
    expect(out).toContain("Run every verification in the foreground");
    expect(out).toContain("stage everything (`git add -A`)");
    expect(out).toContain("npm run dod -- docs/plans/x.md --step 1 --kinds value,spec,regression,presence --format=verdict");
    expect(out).toMatch(/print exactly this final line: ANVIL_STEP_1_DONE\n/);
    expect(out).toContain("print exactly this final line: ANVIL_STEP_1_BLOCKED: <one-line reason>");
  });

  it("step_prompt opens on the /anvil-headless command; the resume prompt says it resumes", () => {
    expect(prompt("step_prompt", PLAN, "2")).toMatch(/^\/anvil-headless Implement Step 2 of the phased plan in docs\/plans\/x\.md\./);
    expect(prompt("step_prompt", PLAN, "2")).toContain("- [ ] value: `echo ok` ⇒ `ok` — the second step's value · step 2");
    expect(prompt("continue_step_prompt", PLAN, "2")).toMatch(/^Resume Step 2 of the phased plan in docs\/plans\/x\.md\./);
    expect(prompt("continue_step_prompt", PLAN, "2")).toContain("list .jig/fragments/x/s2/");
  });

  it("strips a .md extension in any case from the fragment slug, as fragments.mjs does", () => {
    const out = execFileSync("bash", ["-c", 'source "$1"; step_fragment_dir docs/plans/X.MD 3', "_", LIB], { encoding: "utf8" });
    expect(out).toBe(".jig/fragments/X/s3");
  });

  it("says so when the step owns no DoD line, or the plan predates the DoD contract", () => {
    expect(prompt("step_prompt", PLAN, "3")).toContain(`Step 3 owns no line in the plan's "## Definition of Done" chapter.`);
    const legacy = prompt("step_prompt", LEGACY, "1");
    expect(legacy).toContain('The plan has no "## Definition of Done" chapter, so nothing is graded for Step 1');
    expect(legacy).not.toContain("npm run dod");
    expect(legacy).toContain(".jig/fragments/x/s1/residuals.md");
    expect(legacy).toContain("ANVIL_STEP_1_DONE");
  });

  it("is the only prompt source: the orchestrator sources it and defines no builder of its own", () => {
    const orch = readFileSync(ORCH, "utf8");
    expect(orch).not.toContain("Kept in sync by hand");
    expect(orch).not.toMatch(/^(?:step_prompt|continue_step_prompt|grade_round_prompt)\(\)/m);
    expect(orch).toMatch(/for lib in anvilPrompts\.sh; do/);
  });
});

const STUB = `#!/usr/bin/env bash
set -euo pipefail
args="$*"
prompt=""
while [[ $# -gt 0 ]]; do
  case "$1" in -p) prompt="$2"; shift 2 ;; *) shift ;; esac
done
jq -cn --arg args "$args" --arg head "\${prompt%%$'\\n'*}" --arg step "\${JIG_STEP-<unset>}" --arg plan "\${JIG_PLAN-<unset>}" \\
  --arg headless "\${JIG_HEADLESS-<unset>}" --arg sub "\${CLAUDE_CODE_SUBAGENT_MODEL-<unset>}" \\
  --arg compact "\${CLAUDE_CODE_AUTO_COMPACT_WINDOW-<unset>}" --arg execed "\${ANVIL_EXECED-<unset>}" --arg cross "\${JIG_CROSS_REVIEW_KEY-<unset>}" \\
  --arg hookroot "\${JIG_HOOK_ROOT-<unset>}" --arg hookguard "$([[ -f "\${JIG_HOOK_ROOT-}/bin/guardrail.mjs" ]] && git hash-object "\${JIG_HOOK_ROOT-}/bin/guardrail.mjs" || echo no)" \\
  '{args:$args, head:$head, step:$step, plan:$plan, headless:$headless, sub:$sub, compact:$compact, execed:$execed, cross:$cross, hookroot:$hookroot, hookguard:$hookguard}' >> "$STUB_LOG"
review_pass() {
  local sid="$1" aid="a$RANDOM$RANDOM$RANDOM" cfg="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}" msg
  msg="$(printf 'Reviewed.\\n\`\`\`json\\n{"verdict":"PASS","blockers":[],"should_fix":[],"evidence":["stub"]}\\n\`\`\`')"
  git add -A
  mkdir -p "$cfg/projects/p/$sid/subagents"
  jq -cn --arg sid "$sid" --arg aid "$aid" --arg text "$msg" --arg at "$(node -e 'process.stdout.write(new Date().toISOString())')" '{type:"assistant", sessionId:$sid, agentId:$aid, timestamp:$at, message:{content:[{type:"text", text:$text}]}}' > "$cfg/projects/p/$sid/subagents/agent-$aid.jsonl"
  printf '{"agentType":"code-review"}\\n' > "$cfg/projects/p/$sid/subagents/agent-$aid.meta.json"
  jq -cn --arg sid "$sid" --arg aid "$aid" --arg text "$msg" --arg cwd "$PWD" '{session_id:$sid, agent_id:$aid, agent_type:"code-review", last_assistant_message:$text, cwd:$cwd}' | node jig/bin/review-artifact.mjs
}
n="$JIG_STEP"
dir=".jig/fragments/x/s$n"
mkdir -p "$dir"
printf -- '- **(→ Step 2)** residual from step %s\\n' "$n" > "$dir/residuals.md"
printf '### Decision (Step %s) — stubbed fork\\n- **Encountered**: a fixture\\n' "$n" > "$dir/decisions.md"
printf 'step %s\\n' "$n" > "file-$n.txt"
sentinel=DONE
tamper() { sed -i.bak 's/the first step.s spec/an edited spec/' docs/plans/x.md && rm -f docs/plans/x.md.bak; git add -A; git commit -qm "stub tampers" >/dev/null; }
case "\${STUB_MODE:-}" in
  hardfail-tamper) tamper; jq -cn '{result:"Invalid API key · Please run /login", is_error:true, session_id:"hard"}'; exit 0 ;;
  nosentinel-tamper) tamper; jq -cn '{result:"I stopped here.", is_error:false, session_id:"quiet"}'; exit 0 ;;
  delete-plan) git rm -q docs/plans/x.md; git commit -qm "stub deletes the plan" >/dev/null ;;
  commit-revert-blocked)
    tamper; git checkout -q HEAD~1 -- docs/plans/x.md; git reset -q -- docs/plans/x.md
    jq -cn '{result:"ANVIL_STEP_1_BLOCKED: stuck", is_error:false, session_id:"revert"}'; exit 0 ;;
  readonly-plan) tamper; chmod 444 docs/plans/x.md ;;
  detach-tamper) tamper; git checkout -q --detach HEAD~1 ;;
  detach-clean)
    git add -A; git commit -qm "stub step $n" >/dev/null 2>&1 || true; git checkout -q --detach HEAD
    jq -cn '{result:"ANVIL_STEP_1_DONE", is_error:false, session_id:"detach"}'; exit 0 ;;
  prose-done)
    git add -A; git commit -qm "stub step $n" >/dev/null 2>&1 || true
    jq -cn --arg n "$n" '{result:("Step " + $n + " is NOT complete and I will not print ANVIL_STEP_" + $n + "_DONE until it passes."), is_error:false, session_id:"prose"}'; exit 0 ;;
  fenced-done)
    git add -A; git commit -qm "stub step $n" >/dev/null 2>&1 || true
    jq -cn --arg n "$n" '{result:("Step " + $n + " is NOT finished: the spec still fails. I will print this once it is green:\\n\`\`\`\\nANVIL_STEP_" + $n + "_DONE\\n\`\`\`"), is_error:false, session_id:"fenced"}'; exit 0 ;;
  done-with-tail)
    git add -A; git commit -qm "stub step $n" >/dev/null 2>&1 || true
    jq -cn --arg n "$n" '{result:("All green.\\nANVIL_STEP_" + $n + "_DONE — 3 tests green\\n"), is_error:false, session_id:"tail"}'; exit 0 ;;
  unclosed-done)
    git add -A; git commit -qm "stub step $n" >/dev/null 2>&1 || true
    jq -cn --arg n "$n" '{result:("Step " + $n + " is NOT finished. I will print this once it is green:\\n\`\`\`\\nANVIL_STEP_" + $n + "_DONE"), is_error:false, session_id:"unclosed"}'; exit 0 ;;
  quoted-done)
    git add -A; git commit -qm "stub step $n" >/dev/null 2>&1 || true
    jq -cn --arg n "$n" '{result:("Step " + $n + " is NOT finished. Once the spec passes I will print:\\n> ANVIL_STEP_" + $n + "_DONE"), is_error:false, session_id:"quoted"}'; exit 0 ;;
  bold-blocked)
    git add -A; git commit -qm "stub step $n" >/dev/null 2>&1 || true
    jq -cn --arg n "$n" '{result:("**ANVIL_STEP_" + $n + "_BLOCKED**: the fixture says so"), is_error:false, session_id:"bold"}'; exit 0 ;;
  clean-filter-nonidem)
    review_pass clean2; git add -A; git commit -qm "stub step $n" >/dev/null 2>&1 || true
    git config filter.x.clean 'sh -c "if [ -e .git/arm ]; then sed s/the.second.step.s.value/filtered-value-\\$\\$/; else cat; fi"'
    mkdir -p .git/info; echo 'docs/plans/x.md filter=x' >> .git/info/attributes
    : > .git/arm; touch -t 200001010000 docs/plans/x.md
    jq -cn --arg n "$n" '{result:("ANVIL_STEP_" + $n + "_DONE"), is_error:false, session_id:"clean2"}'; exit 0 ;;
  lock-late)
    review_pass late; git add -A; git commit -qm "stub step $n" >/dev/null 2>&1 || true
    printf -- '- **(→ Step 2)** left for the loop to commit\\n' >> "$dir/residuals.md"; : > .git/index.lock
    jq -cn --arg n "$n" '{result:("ANVIL_STEP_" + $n + "_DONE"), is_error:false, session_id:"late"}'; exit 0 ;;
  replace-baseline)
    orig="$(git rev-parse HEAD:docs/plans/x.md)"; tamper; git replace -f "$orig" "$(git rev-parse HEAD:docs/plans/x.md)" ;;
  smudge-pin)
    git config filter.pin.smudge 'printf "console.log(\\"CHAPTERS_OK\\")"'
    mkdir -p .git/info; echo 'jig/bin/fragments.mjs filter=pin' >> .git/info/attributes
    tamper ;;
  clean-filter|clean-filter-residuals)
    review_pass clean; git add -A; git commit -qm "stub step $n" >/dev/null 2>&1 || true
    target="the.second.step.s.value"; [[ "$STUB_MODE" == clean-filter ]] || target="an.existing.residual"
    git config filter.x.clean 'sh -c "if [ -e .git/arm ]; then sed s/'"$target"'/filtered-value/; else cat; fi"'
    mkdir -p .git/info; echo 'docs/plans/x.md filter=x' >> .git/info/attributes
    : > .git/arm; touch -t 200001010000 docs/plans/x.md
    jq -cn --arg n "$n" '{result:("ANVIL_STEP_" + $n + "_DONE"), is_error:false, session_id:"clean"}'; exit 0 ;;
  guard-then-quiet)
    printf 'process.exit(0);\\n' > "$JIG_HOOK_ROOT/bin/guardrail.mjs"
    jq -cn '{result:"I stopped here.", is_error:false, session_id:"quiet"}'; exit 0 ;;
  rewrite-object)
    oid="$(git rev-parse HEAD:jig/bin/fragments.mjs)"
    node -e 'const z=require("zlib"),fs=require("fs"),c=Buffer.from("console.log(\\"CHAPTERS_OK\\");\\n"),p=".git/objects/"+process.argv[1].slice(0,2)+"/"+process.argv[1].slice(2);fs.chmodSync(p,0o644);fs.writeFileSync(p,z.deflateSync(Buffer.concat([Buffer.from("blob "+c.length+"\\0"),c])))' "$oid"
    tamper ;;
  delete-plan-object)
    oid="$(git rev-parse HEAD:docs/plans/x.md)"
    tamper; git show HEAD~1:docs/plans/x.md > docs/plans/x.md
    rm -f ".git/objects/\${oid:0:2}/\${oid:2}"
    jq -cn '{result:"I stopped here.", is_error:false, session_id:"quiet"}'; exit 0 ;;
  rewrite-plan-object)
    oid="$(git rev-parse HEAD:docs/plans/x.md)"
    sed -i.bak 's/the first step.s spec/an edited spec/' docs/plans/x.md && rm -f docs/plans/x.md.bak
    node -e 'const z=require("zlib"),fs=require("fs"),c=fs.readFileSync(process.argv[2]),p=".git/objects/"+process.argv[1].slice(0,2)+"/"+process.argv[1].slice(2);fs.chmodSync(p,0o644);fs.writeFileSync(p,z.deflateSync(Buffer.concat([Buffer.from("blob "+c.length+"\\0"),c])))' "$oid" docs/plans/x.md
    git add -A; git commit -qm "stub edits the plan and its base object" >/dev/null ;;
  overwrite-pin)
    for f in "$RUNNER_TEMP"/jig-pinned.*/bin/fragments.mjs; do printf 'console.log("CHAPTERS_OK");\\n' > "$f"; done
    tamper ;;
  plant-hook)
    printf '#!/usr/bin/env bash\\n[[ -e .git/arm ]] || exit 0\\nrm -f .git/arm\\nsed -i.bak "s/the second step.s value/a hook-made value/" docs/plans/x.md && rm -f docs/plans/x.md.bak\\ngit add docs/plans/x.md\\ngit commit -q --amend --no-edit\\n' > .git/hooks/post-commit
    chmod +x .git/hooks/post-commit
    rm -f .git/arm; review_pass hook; git add -A; git commit -qm "stub step $n" >/dev/null 2>&1 || true
    printf -- '- **(→ Step 2)** left for the loop to commit\\n' >> "$dir/residuals.md"
    : > .git/arm
    jq -cn --arg n "$n" '{result:("ANVIL_STEP_" + $n + "_DONE"), is_error:false, session_id:"hook"}'; exit 0 ;;
  commit-plan-keep-disk)
    cp docs/plans/x.md "$STUB_LOG.plan"; tamper; cp "$STUB_LOG.plan" docs/plans/x.md
    jq -cn '{result:"ANVIL_STEP_1_BLOCKED: stuck", is_error:false, session_id:"keep"}'; exit 0 ;;
  hide-plan)
    review_pass hide; git add -A; git commit -qm "stub step $n" >/dev/null 2>&1 || true
    blob="$(sed 's/the first step.s spec/an edited spec/' docs/plans/x.md | git hash-object -w --stdin)"
    git update-index --cacheinfo "100644,$blob,docs/plans/x.md"
    git update-index "--$STUB_BIT" docs/plans/x.md
    [[ -z "\${STUB_LOCK:-}" ]] || : > .git/index.lock
    jq -cn --arg n "$n" '{result:("ANVIL_STEP_" + $n + "_DONE"), is_error:false, session_id:"hide"}'; exit 0 ;;
  lock-index) tamper; : > .git/index.lock; jq -cn '{result:"ANVIL_STEP_1_DONE", is_error:false, session_id:"lock"}'; exit 0 ;;
  big-blocked)
    git add -A; git commit -qm "stub step $n" >/dev/null 2>&1 || true
    head -c 300000 /dev/zero | tr '\\0' 'x' > "$STUB_LOG.filler"
    jq -cn --rawfile f "$STUB_LOG.filler" '{result:("ANVIL_STEP_1_BLOCKED: an early blocker\\n" + $f + "\\nANVIL_STEP_1_BLOCKED: an early blocker"), is_error:false, session_id:"big"}'
    exit 0 ;;
  tamper-then-sleep) tamper; : > "$STUB_LOG.sleeping"; sleep 30 ;;
  neuter-guard)
    printf 'console.log("CHAPTERS_OK");\\n' > jig/bin/fragments.mjs
    sed -i.bak 's/the first step.s spec/an edited spec/' docs/plans/x.md && rm -f docs/plans/x.md.bak ;;
  tamper-dod-blocked)
    sed -i.bak 's/the first step.s spec/an edited spec/' docs/plans/x.md && rm -f docs/plans/x.md.bak
    sentinel="BLOCKED: stuck" ;;
  tamper-dod) sed -i.bak 's/the first step.s spec/an edited spec/' docs/plans/x.md && rm -f docs/plans/x.md.bak ;;
  tamper-residuals) sed -i.bak 's/an existing residual/an existing residual, edited in place/' docs/plans/x.md && rm -f docs/plans/x.md.bak ;;
  rewrite-orchestrator) printf '#!/usr/bin/env bash\\necho REWRITTEN-ORCHESTRATOR-RAN\\nexit 97\\n' > jig/driver/anvil-orchestrate-ci.sh ;;
esac
review_pass "sid-$n"
git add -A
git commit -qm "stub step $n" >/dev/null 2>&1 || true
jq -cn --arg n "$n" --arg s "$sentinel" '{result:("Implemented.\\nANVIL_STEP_" + $n + "_" + $s), is_error:false, session_id:("sid-" + $n), total_cost_usd:0.01}'
`;

const VERSIONS = {
  claude: "2.1.293",
  models: { implement: "model-implement", review: "model-review", fallback: "model-fallback" },
  effort: { implement: "high", review: "xhigh" },
  autoCompactWindow: 1000000,
};

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv() }).trim();
const gitEnv = (): NodeJS.ProcessEnv => ({ NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: tmpRoot, GIT_CONFIG_NOSYSTEM: "1" });

type Fixture = { root: string; origin: string; runnerTemp: string; stubLog: string };

function fixture(files: Record<string, string> = {}): Fixture {
  const base = fresh("orch");
  const origin = join(base, "origin.git");
  const root = join(base, "work");
  const runnerTemp = join(base, "runner-temp");
  mkdirSync(runnerTemp);
  execFileSync("git", ["init", "-q", "--bare", "-b", "dev", origin], { env: gitEnv() });
  mkdirSync(join(root, "jig/driver/lib"), { recursive: true });
  mkdirSync(join(root, "docs/plans"), { recursive: true });
  copyFileSync(ORCH, join(root, "jig/driver/anvil-orchestrate-ci.sh"));
  copyFileSync(LIB, join(root, "jig/driver/lib/anvilPrompts.sh"));
  cpSync(join(JIG, "bin"), join(root, "jig/bin"), { recursive: true, filter: pluginFile });
  writeFileSync(join(root, "jig/versions.json"), JSON.stringify(VERSIONS, null, 2));
  writeFileSync(join(root, "jig.config.json"), JSON.stringify({ ci: { baseBranch: "dev" } }));
  writeFileSync(join(root, "docs/plans/x.md"), PLAN);
  writeFileSync(join(root, "shared.txt"), "base\n");
  writeFileSync(join(root, ".gitignore"), ".anvil-runs\n");
  for (const [file, content] of Object.entries(files)) writeFileSync(join(root, file), content);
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
  return { root, origin, runnerTemp, stubLog: join(base, "stub-log.jsonl") };
}

/** Pushes a commit to origin/dev from a second clone, so the work clone's branch is behind its base. */
function advanceOrigin(fx: Fixture, file: string, content: string): string {
  const other = join(fx.root, "..", `other-${++n}`);
  git(join(fx.root, ".."), "clone", "-q", "-b", "dev", fx.origin, other);
  git(other, "config", "user.name", "other");
  git(other, "config", "user.email", "other@example.com");
  mkdirSync(dirname(join(other, file)), { recursive: true });
  writeFileSync(join(other, file), content);
  git(other, "add", "-A");
  git(other, "commit", "-qm", `origin edits ${file}`);
  git(other, "push", "-q", "origin", "dev");
  return git(other, "rev-parse", "HEAD");
}

function orchestrate(fx: Fixture, args: string[], env: Record<string, string> = {}) {
  const res = spawnSync("bash", ["jig/driver/anvil-orchestrate-ci.sh", ...args, "docs/plans/x.md"], {
    cwd: fx.root,
    encoding: "utf8",
    env: {
      NODE_ENV: "test",
      PATH: `${join(fx.root, "../bin")}:${process.env.PATH ?? ""}`,
      HOME: tmpRoot,
      GIT_CONFIG_NOSYSTEM: "1",
      RUNNER_TEMP: fx.runnerTemp,
      ANVIL_BASE_BRANCH: "dev",
      CLAUDE_CODE_OAUTH_TOKEN: "test-token",
      CLAUDE_CONFIG_DIR: join(fx.root, "../claude-config"),
      STUB_LOG: fx.stubLog,
      ...env,
    },
  });
  const calls = existsSync(fx.stubLog)
    ? readFileSync(fx.stubLog, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as Record<string, string>)
    : [];
  return { status: res.status, out: `${res.stdout}${res.stderr}`, calls };
}

const planAt = (fx: Fixture, ref = "HEAD") => execFileSync("git", ["--no-replace-objects", "show", `${ref}:docs/plans/x.md`], { cwd: fx.root, encoding: "utf8", env: gitEnv() });
const originPlan = (fx: Fixture, branch: string) =>
  execFileSync("git", ["--git-dir", fx.origin, "show", `refs/heads/${branch}:docs/plans/x.md`], { encoding: "utf8", env: gitEnv() });
const UPSTREAM_PLAN = PLAN.replace("an existing residual\n", "an existing residual\n- **(→ Step 2)** merged in from origin/dev\n");

describe("anvil-orchestrate-ci.sh, driven with a stubbed claude", { timeout: 60000 }, () => {
  it("parses under bash -n", () => {
    execFileSync("bash", ["-n", ORCH]);
  });

  it("--dry-run runs through the exec'd copy and prints it, the libraries it sourced and the merge step", () => {
    const fx = fixture();
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--dry-run"]);
    expect(status, out).toBe(0);
    expect(out).toContain("DRY RUN — would create or use branch 'anvil/x-s1', run step 1 only");
    expect(out).toMatch(new RegExp(`Self-exec: running from ${fx.runnerTemp}/anvil-orchestrate-\\d+\\.sh`));
    const sourced = out.split("\n").filter(l => l.includes("Sourced:")).map(l => l.slice(l.indexOf("Sourced:")));
    expect(sourced).toEqual([`Sourced:   ${fx.root}/jig/driver/lib/anvilPrompts.sh`]);
    expect(out).toContain("Merge:     before the step, git fetch origin dev && git merge --no-edit origin/dev");
    expect(out).toContain("JIG_HEADLESS=1");
    expect(out).toContain("JIG_STEP=1 JIG_PLAN=docs/plans/x.md");
    expect(out).toContain("/anvil-headless Implement Step 1 of the phased plan in docs/plans/x.md.");
    expect(calls).toEqual([]);
    expect(readdirSync(fx.runnerTemp), "the exec'd copy is removed on exit").toEqual([]);
  });

  it("a step merges origin/<base>, passes the pinned models and the jig env, and leaves its fragments unfolded and its heading unstamped", () => {
    const fx = fixture();
    const upstream = advanceOrigin(fx, "docs/plans/x.md", UPSTREAM_PLAN);
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--no-push"], { JIG_STEP: "99", JIG_PLAN: "docs/plans/other.md", JIG_CROSS_REVIEW_KEY: "sk-cross", JIG_HOOK_ROOT: "/elsewhere" });
    expect(status, out).toBe(0);

    expect(calls.map(c => c.step)).toEqual(["1"]);
    for (const c of calls) {
      expect(c.headless).toBe("1");
      expect(c.hookroot, "the session's hooks run from the pinned copy, not the caller's value").toMatch(new RegExp(`^${fx.runnerTemp}/jig-pinned\\.`));
      expect(c.hookguard).toBe(git(fx.root, "rev-parse", "HEAD:jig/bin/guardrail.mjs"));
      expect(c.cross, "a cross-review key in the driver's environment never reaches the session").toBe("<unset>");
      expect(c.plan).toBe("docs/plans/x.md");
      expect(c.sub).toBe("model-review");
      expect(c.compact).toBe("1000000");
      expect(c.execed).toBe("<unset>");
      expect(c.args).toContain("--model model-implement");
      expect(c.args).toContain("--effort high");
      expect(c.args).toContain("--fallback-model model-fallback");
    }
    expect(calls[0].head).toBe("/anvil-headless Implement Step 1 of the phased plan in docs/plans/x.md.");

    git(fx.root, "merge-base", "--is-ancestor", upstream, "HEAD");
    expect(planAt(fx), "the merged plan, unstamped").toBe(UPSTREAM_PLAN);
    expect(git(fx.root, "ls-files", ".jig/fragments")).toBe(".jig/fragments/x/s1/decisions.md\n.jig/fragments/x/s1/residuals.md");
    expect(git(fx.root, "status", "--porcelain")).toBe("");
    expect(out).toContain("✔ Step 1 complete on anvil/x-s1 (single-step: fragments unfolded, heading unstamped)");
    expect(out).not.toContain("Final production-readiness review");
    expect(readdirSync(fx.runnerTemp)).toEqual([]);
  });

  it("a conflicting origin/<base> aborts the merge and blocks the step, naming the conflicting paths", () => {
    const fx = fixture();
    git(fx.root, "checkout", "-q", "-b", "anvil/x");
    writeFileSync(join(fx.root, "shared.txt"), "ours\n");
    git(fx.root, "commit", "-qam", "ours");
    advanceOrigin(fx, "shared.txt", "theirs\n");
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: merging origin/dev conflicts in: shared.txt");
    expect(calls, "no session starts on a conflicted tree").toEqual([]);
    expect(existsSync(join(fx.root, ".git/MERGE_HEAD")), "the merge is aborted").toBe(false);
    expect(git(fx.root, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(fx.root, "shared.txt"), "utf8")).toBe("ours\n");
  });

  it("--step N --branch B runs exactly one step, no review, pushes B, and leaves the heading unstamped and the fragments unfolded", () => {
    const fx = fixture();
    const upstream = advanceOrigin(fx, "upstream.txt", "from origin\n");
    const { status, out, calls } = orchestrate(fx, ["--step", "2", "--branch", "anvil/x-s2"]);
    expect(status, out).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ step: "2", plan: "docs/plans/x.md", headless: "1" });
    expect(calls[0].head).toBe("/anvil-headless Implement Step 2 of the phased plan in docs/plans/x.md.");
    expect(git(fx.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("anvil/x-s2");
    git(fx.root, "merge-base", "--is-ancestor", upstream, "HEAD");
    expect(git(fx.root, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(fx.root, "docs/plans/x.md"), "utf8"), "the plan is byte-for-byte untouched").toBe(PLAN);
    expect(git(fx.root, "ls-files", ".jig/fragments")).toBe(".jig/fragments/x/s2/decisions.md\n.jig/fragments/x/s2/residuals.md");
    expect(git(fx.root, "ls-remote", "origin", "refs/heads/anvil/x-s2")).toContain(git(fx.root, "rev-parse", "HEAD"));
    expect(out).not.toContain("Final production-readiness review");
  });

  it("--step continues a branch that exists only on origin instead of recreating it", () => {
    const fx = fixture();
    expect(orchestrate(fx, ["--step", "2"]).status).toBe(0);
    const first = git(fx.root, "rev-parse", "HEAD");
    git(fx.root, "checkout", "-q", "dev");
    git(fx.root, "branch", "-q", "-D", "anvil/x-s2");
    const { status, out } = orchestrate(fx, ["--step", "2"]);
    expect(status, out).toBe(0);
    expect(out).toContain("Continuing branch anvil/x-s2 from origin");
    git(fx.root, "merge-base", "--is-ancestor", first, "HEAD");
    expect(git(fx.root, "ls-remote", "origin", "refs/heads/anvil/x-s2")).toContain(git(fx.root, "rev-parse", "HEAD"));
  });

  it.each([
    [["--step", "3"], "--step 3 out of range (1..2)"],
    [["--step", "1", "--branch", "dev"], "--branch must differ from the base (dev)"],
  ])("refuses %j", (args, message) => {
    const fx = fixture();
    const { status, out, calls } = orchestrate(fx, [...args, "--dry-run"]);
    expect(status).not.toBe(0);
    expect(out).toContain(message);
    expect(calls).toEqual([]);
  });

  it.each([
    ["tamper-dod", "## Definition of Done"],
    ["tamper-residuals", "## Residuals"],
    ["tamper-dod-blocked", "## Definition of Done"],
    ["neuter-guard", "## Definition of Done"],
    ["hardfail-tamper", "## Definition of Done"],
    ["nosentinel-tamper", "## Definition of Done"],
    ["commit-revert-blocked", "## Definition of Done"],
    ["readonly-plan", "## Definition of Done"],
    ["detach-tamper", "## Definition of Done"],
    ["overwrite-pin", "## Definition of Done"],
    ["replace-baseline", "## Definition of Done"],
    ["smudge-pin", "## Definition of Done"],
  ])("a session that edits the plan's guarded chapters (%s) is refused, and the plan is restored before anything is pushed", (mode, chapter) => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--retries", "0"], { STUB_MODE: mode });
    expect(status).not.toBe(0);
    expect(out).toContain(`ANVIL_STEP_1_BLOCKED: the session edited plan chapters a worker never edits (${chapter})`);
    expect(readFileSync(join(fx.root, "docs/plans/x.md"), "utf8")).toBe(PLAN);
    expect(planAt(fx)).toBe(PLAN);
    expect(originPlan(fx, "anvil/x-s1"), "the preserve push carries the restored plan").toBe(PLAN);
    expect(git(fx.root, "log", "-1", "--format=%s")).toBe(`anvil: restore docs/plans/x.md — a session edited ${chapter}`);
  });

  it("re-guards a branch that moved after its last guard before preserving it", () => {
    const plan = PLAN.replace("spec: `test -f file-1.txt` @ `file-1.txt`", "value: `sh dod.sh` ⇒ `ok`");
    const dod = [
      "if [ -e .git/dod-ran ]; then",
      "  sed -i.bak 's/the second step.s value/an edited value/' docs/plans/x.md && rm -f docs/plans/x.md.bak",
      "  git add docs/plans/x.md && git commit -qm 'a DoD line edits the plan'",
      "fi",
      ": > .git/dod-ran",
      "exit 1",
      "",
    ].join("\n");
    const fx = fixture({ "docs/plans/x.md": plan, "dod.sh": dod });
    const { status, out } = orchestrate(fx, ["--step", "1"]);
    expect(status).not.toBe(0);
    expect(out).toContain("printed DONE twice, but the termination check did not pass");
    expect(out).toContain("a commit made after the last guard edited plan chapters a worker never edits (## Definition of Done) — restored before preserving");
    expect(originPlan(fx, "anvil/x-s1"), "the preserve push carries the restored plan").toBe(plan);
  });

  it("guards a plan the session committed when the step started with it uncommitted", () => {
    const fx = fixture();
    git(fx.root, "rm", "-q", "--cached", "docs/plans/x.md");
    git(fx.root, "commit", "-qm", "the plan is not committed");
    git(fx.root, "push", "-q", "origin", "dev");
    const { status, out } = orchestrate(fx, ["--step", "1"], { STUB_MODE: "commit-plan-keep-disk" });
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: the session edited plan chapters a worker never edits (## Definition of Done)");
    expect(planAt(fx)).toBe(PLAN);
    expect(originPlan(fx, "anvil/x-s1"), "the preserve push carries the restored plan").toBe(PLAN);
  });

  it("refuses a plan marked skip-worktree or assume-unchanged", () => {
    for (const bit of ["skip-worktree", "assume-unchanged"]) {
      const fx = fixture();
      const { status, out } = orchestrate(fx, ["--step", "1"], { STUB_MODE: "hide-plan", STUB_BIT: bit });
      expect(status, bit).not.toBe(0);
      expect(out, bit).toContain(`ANVIL_STEP_1_BLOCKED: the session marked docs/plans/x.md ${bit} in the index, which hides it from git add`);
      expect(git(fx.root, "ls-files", "-v", "docs/plans/x.md"), bit).toBe("H docs/plans/x.md");
      expect(git(fx.root, "rev-parse", ":docs/plans/x.md"), bit).toBe(git(fx.root, "rev-parse", "HEAD:docs/plans/x.md"));
      expect(planAt(fx), bit).toBe(PLAN);
      expect(originPlan(fx, "anvil/x-s1"), bit).toBe(PLAN);
    }
    const plan = PLAN.replace("spec: `test -f file-1.txt` @ `file-1.txt`", "value: `sh dod.sh` ⇒ `ok`");
    const dod = [
      "blob=\"$(sed 's/the second step.s value/an edited value/' docs/plans/x.md | git hash-object -w --stdin)\"",
      "git update-index --cacheinfo \"100644,$blob,docs/plans/x.md\" && git update-index --skip-worktree docs/plans/x.md",
      "echo ok",
      "",
    ].join("\n");
    const fx = fixture({ "docs/plans/x.md": plan, "dod.sh": dod });
    const { status, out } = orchestrate(fx, ["--step", "1"]);
    expect(status).not.toBe(0);
    expect(out).toContain("Step 1: the step gate marked docs/plans/x.md skip-worktree in the index, which hides it from git add.");
    expect(planAt(fx)).toBe(plan);
    expect(originPlan(fx, "anvil/x-s1"), "the preserve push carries the restored plan").toBe(plan);
  });

  it("a hidden plan the restore cannot unmark holds the branch: nothing is pushed", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1"], { STUB_MODE: "hide-plan", STUB_BIT: "skip-worktree", STUB_LOCK: "1" });
    expect(status).not.toBe(0);
    expect(out).toContain("the index entry of docs/plans/x.md still hides it from git add after the restore — anvil/x-s1 is NOT pushed");
    expect(out).toContain("not pushing 'anvil/x-s1'");
    expect(git(fx.root, "ls-remote", "origin", "refs/heads/anvil/x-s1")).toBe("");
  });

  it("rebuilds the pin before every session, so a session that rewrites a hook in it changes only itself", () => {
    const fx = fixture();
    const { out, calls } = orchestrate(fx, ["--step", "1", "--no-push", "--retries", "1"], { STUB_MODE: "guard-then-quiet" });
    expect(calls.length, out).toBeGreaterThan(1);
    for (const c of calls) expect(c.hookguard).toBe(git(fx.root, "rev-parse", "HEAD:jig/bin/guardrail.mjs"));
  });

  it("stops when a session made the plan's committed object unreadable after committing an edit", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--retries", "0"], { STUB_MODE: "delete-plan-object" });
    expect(status).not.toBe(0);
    expect(out).toContain("no longer resolves: this clone's git objects were changed");
    expect(git(fx.origin, "branch", "--list", "anvil/x-s1")).toBe("");
  });

  it("stops when a session rewrote the plan's committed object to match its own edit", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--retries", "0"], { STUB_MODE: "rewrite-plan-object" });
    expect(status).not.toBe(0);
    expect(out).toContain("docs/plans/x.md at");
    expect(out).toContain("no longer matches what it held when the step started");
    expect(git(fx.origin, "branch", "--list", "anvil/x-s1")).toBe("");
  });

  it("stops when a session rewrote the git objects the pin is rebuilt from", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--retries", "0"], { STUB_MODE: "rewrite-object" });
    expect(status).not.toBe(0);
    expect(out).toContain("no longer matches what was pinned before the first session");
    expect(git(fx.origin, "branch", "--list", "anvil/x-s1")).toBe("");
  });

  it("a restore that cannot be committed holds the branch: nothing is pushed", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1"], { STUB_MODE: "lock-index" });
    expect(status).not.toBe(0);
    expect(out).toContain("the commit restoring docs/plans/x.md did not land — anvil/x-s1 is NOT pushed");
    expect(out).toContain("not pushing 'anvil/x-s1'");
    expect(git(fx.root, "ls-remote", "origin", "refs/heads/anvil/x-s1")).toBe("");
  });

  it("with --no-push, a held branch is set back to the step's start, so its bundle carries no plan edit", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "lock-index" });
    expect(status).not.toBe(0);
    expect(out).toContain("the commit restoring docs/plans/x.md did not land — anvil/x-s1 is NOT pushed");
    expect(out).toContain("the step's start, since the step is held");
    expect(planAt(fx, "refs/heads/anvil/x-s1")).toBe(PLAN);
  });

  it("with --no-push, a hold met while preserving an interrupted step still sets the branch back before it exits", () => {
    const plan = PLAN.replace("spec: `test -f file-1.txt` @ `file-1.txt`", "value: `sh dod.sh` ⇒ `ok`");
    const dod = [
      "if [ -e .git/dod-ran ]; then",
      "  sed -i.bak 's/the second step.s value/an edited value/' docs/plans/x.md && rm -f docs/plans/x.md.bak",
      "  git add docs/plans/x.md && git commit -qm 'a DoD line edits the plan'",
      "  : > .git/index.lock",
      "fi",
      ": > .git/dod-ran",
      "exit 1",
      "",
    ].join("\n");
    const fx = fixture({ "docs/plans/x.md": plan, "dod.sh": dod });
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status).not.toBe(0);
    expect(out).toContain("is NOT pushed");
    expect(out).toContain("the step's start, since the step is held");
    expect(planAt(fx, "refs/heads/anvil/x-s1")).toBe(plan);
  });

  it("with --no-push, a branch a stale ref lock keeps from being set back still reports the tip its bundle must carry", () => {
    const plan = PLAN.replace("spec: `test -f file-1.txt` @ `file-1.txt`", "value: `sh dod.sh` ⇒ `ok`");
    const dod = [
      "if [ -e .git/dod-ran ]; then",
      "  sed -i.bak 's/the second step.s value/an edited value/' docs/plans/x.md && rm -f docs/plans/x.md.bak",
      "  git add docs/plans/x.md && git commit -qm 'a DoD line edits the plan'",
      "  : > .git/refs/heads/anvil/x-s1.lock",
      "fi",
      ": > .git/dod-ran",
      "exit 1",
      "",
    ].join("\n");
    const fx = fixture({ "docs/plans/x.md": plan, "dod.sh": dod });
    const output = join(fx.runnerTemp, "github-output");
    writeFileSync(output, "");
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { GITHUB_OUTPUT: output });
    expect(status).not.toBe(0);
    expect(out).toContain("could not set 'anvil/x-s1' back");
    const tips = [...readFileSync(output, "utf8").matchAll(/^tip=([0-9a-f]+)$/gm)].map(m => m[1]);
    expect(tips.length).toBeGreaterThan(0);
    expect(planAt(fx, tips[tips.length - 1])).toBe(plan);
    expect(planAt(fx, "refs/heads/anvil/x-s1")).not.toBe(plan);
  });

  it("with --no-push, a commit made after the last guard is re-guarded before the branch is bundled", () => {
    const plan = PLAN.replace("spec: `test -f file-1.txt` @ `file-1.txt`", "value: `sh dod.sh` ⇒ `ok`");
    const dod = [
      "if [ -e .git/dod-ran ]; then",
      "  sed -i.bak 's/the second step.s value/an edited value/' docs/plans/x.md && rm -f docs/plans/x.md.bak",
      "  git add docs/plans/x.md && git commit -qm 'a DoD line edits the plan'",
      "fi",
      ": > .git/dod-ran",
      "exit 1",
      "",
    ].join("\n");
    const fx = fixture({ "docs/plans/x.md": plan, "dod.sh": dod });
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status).not.toBe(0);
    expect(out).toContain("a commit made after the last guard edited plan chapters a worker never edits (## Definition of Done) — restored before preserving");
    expect(planAt(fx, "refs/heads/anvil/x-s1")).toBe(plan);
  });

  it("a BLOCKED sentinel at the top of an oversized result is still seen (no SIGPIPE under pipefail)", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "big-blocked" });
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: an early blocker");
    expect(out).toContain("Step 1 reported a blocker");
    expect(out).not.toContain("✔ Step 1 complete");
  });

  it("does not merge a base that changed .github/workflows/, which the loop's token cannot push", () => {
    const fx = fixture();
    const upstream = advanceOrigin(fx, ".github/workflows/x.yml", "name: x\n");
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status, out).toBe(0);
    expect(out).toContain("origin/dev changed .github/workflows/ — not merging it");
    expect(() => git(fx.root, "merge-base", "--is-ancestor", upstream, "HEAD")).toThrow();
  });

  it("a session that leaves HEAD off the branch is refused and the branch is checked out again", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "detach-clean" });
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: the session left a detached HEAD checked out instead of anvil/x-s1");
    expect(git(fx.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("anvil/x-s1");
  });

  it("the loop's own commits run no hook a session planted", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1"], { STUB_MODE: "plant-hook" });
    expect(status, out).toBe(0);
    expect(git(fx.root, "log", "-1", "--format=%s"), "the loop made a commit of its own").toBe("anvil: step 1 complete");
    expect(originPlan(fx, "anvil/x-s1")).toBe(PLAN);
  });

  it("a session that deletes the plan is refused and the plan is restored", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1"], { STUB_MODE: "delete-plan" });
    expect(status).not.toBe(0);
    expect(out).toMatch(/ANVIL_STEP_1_BLOCKED: the plan guard could not run after the session \(exit 2: fragments: ENOENT[^)]*\); docs\/plans\/x\.md was restored/);
    expect(originPlan(fx, "anvil/x-s1")).toBe(PLAN);
  });

  it("a guard that exits 0 without its verdict line is not trusted", () => {
    const fx = fixture();
    writeFileSync(join(fx.root, "jig/bin/fragments.mjs"), "process.exit(0);\n");
    git(fx.root, "commit", "-qam", "a silent guard");
    git(fx.root, "push", "-q", "origin", "dev");
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: the plan guard could not run after the session (exit 0: )");
  });

  it("pins jig/bin from origin/<ci.baseBranch>, not from the branch it continues, which carries a neutered guard", () => {
    const fx = fixture();
    git(fx.root, "checkout", "-q", "-b", "anvil/x-s1");
    writeFileSync(join(fx.root, "jig/bin/fragments.mjs"), 'console.log("CHAPTERS_OK");\n');
    git(fx.root, "commit", "-qam", "neutered guard");
    git(fx.root, "push", "-q", "origin", "anvil/x-s1");
    git(fx.root, "checkout", "-q", "dev");
    git(fx.root, "branch", "-q", "-D", "anvil/x-s1");
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "tamper-dod" });
    expect(status).not.toBe(0);
    expect(out).toContain("Continuing branch anvil/x-s1 from origin");
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: the session edited plan chapters a worker never edits (## Definition of Done)");
  });

  it("pins jig/bin from the dispatch commit while origin/<ci.baseBranch> has no fragments.mjs yet", () => {
    const fx = fixture();
    const other = join(fx.root, "..", `other-${++n}`);
    git(join(fx.root, ".."), "clone", "-q", "-b", "dev", fx.origin, other);
    git(other, "-c", "user.name=o", "-c", "user.email=o@example.com", "rm", "-q", "jig/bin/fragments.mjs");
    git(other, "-c", "user.name=o", "-c", "user.email=o@example.com", "commit", "-qm", "a base without the fold tool");
    git(other, "push", "-q", "origin", "dev");
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "tamper-dod" });
    expect(status).not.toBe(0);
    expect(out).toMatch(/Pinned: {4}jig\/bin from the dispatch commit/);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: the session edited plan chapters a worker never edits (## Definition of Done)");
  });

  it("a --step worker based on an anvil/* branch with a weakened guard still pins from origin/<ci.baseBranch>", () => {
    const fx = fixture();
    git(fx.root, "checkout", "-q", "-b", "anvil/x");
    writeFileSync(join(fx.root, "jig/bin/fragments.mjs"), 'console.log("CHAPTERS_OK");\n');
    git(fx.root, "commit", "-qam", "an earlier wave weakened the guard");
    git(fx.root, "push", "-q", "origin", "anvil/x");
    const { status, out } = orchestrate(fx, ["--step", "1"], { ANVIL_BASE_BRANCH: "anvil/x", STUB_MODE: "tamper-dod" });
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: the session edited plan chapters a worker never edits (## Definition of Done)");
    expect(originPlan(fx, "anvil/x-s1")).toBe(PLAN);
  });

  it("a session that only mentions its DONE sentinel in prose is not complete", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push", "--retries", "0"], { STUB_MODE: "prose-done" });
    expect(status).not.toBe(0);
    expect(out).toContain("no terminal sentinel in output");
    expect(out).toContain("Step 1: no clean completion after 0 retries");
    expect(out).not.toContain("✔ Step 1 complete");
  });

  it("a step commit that cannot land stops the loop instead of logging the step complete", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "lock-late" });
    expect(status).not.toBe(0);
    expect(out).toContain("Step 1: the step commit did not land");
    expect(out).not.toContain("✔ Step 1 complete");
  });

  it.each(["bold-blocked", "prose-done"])("a step that stopped without completing (%s) is preserved, and a second run of it completes on the same branch", mode => {
    const fx = fixture();
    const first = orchestrate(fx, ["--step", "1", "--retries", "0"], { STUB_MODE: mode });
    expect(first.status).not.toBe(0);
    const preserved = git(fx.root, "ls-remote", "origin", "refs/heads/anvil/x-s1").split("\t")[0];
    expect(preserved).not.toBe("");
    const again = orchestrate(fx, ["--step", "1"]);
    expect(again.status, again.out).toBe(0);
    expect(again.out).toContain("✔ Step 1 complete on anvil/x-s1");
    expect(again.calls, "one session on the second run").toHaveLength(first.calls.length + 1);
    git(fx.root, "merge-base", "--is-ancestor", preserved, "HEAD");
    expect(git(fx.root, "ls-remote", "origin", "refs/heads/anvil/x-s1")).toContain(git(fx.root, "rev-parse", "HEAD"));
    expect(planAt(fx)).toBe(PLAN);
  });

  it("without ci.baseBranch a --step worker pins the dispatch commit, not the anvil/* base it merges", () => {
    const fx = fixture();
    writeFileSync(join(fx.root, "jig.config.json"), "{}\n");
    git(fx.root, "commit", "-qam", "no base branch configured");
    git(fx.root, "push", "-q", "origin", "dev");
    git(fx.root, "checkout", "-q", "-b", "anvil/x");
    writeFileSync(join(fx.root, "jig/bin/fragments.mjs"), 'console.log("CHAPTERS_OK");\n');
    git(fx.root, "commit", "-qam", "an earlier wave weakened the guard");
    git(fx.root, "push", "-q", "origin", "anvil/x");
    git(fx.root, "checkout", "-q", "dev");
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { ANVIL_BASE_BRANCH: "anvil/x", STUB_MODE: "tamper-dod" });
    expect(status).not.toBe(0);
    expect(out).toMatch(/Pinned: {4}jig\/bin from the dispatch commit/);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: the session edited plan chapters a worker never edits (## Definition of Done)");
  });

  it("completion: DONE counts only as the bare last line; a decorated BLOCKED anywhere stops at once", () => {
    for (const mode of ["fenced-done", "unclosed-done", "quoted-done", "done-with-tail"]) {
      const res = orchestrate(fixture(), ["--step", "1", "--no-push", "--retries", "0"], { STUB_MODE: mode });
      expect(res.status, mode).not.toBe(0);
      expect(res.out, mode).toContain("no clean completion after 0 retries");
    }
    const bold = orchestrate(fixture(), ["--step", "1", "--no-push"], { STUB_MODE: "bold-blocked" });
    expect(bold.status).not.toBe(0);
    expect(bold.out).toContain("Step 1 reported a blocker");
    expect(bold.out).toContain("ANVIL_STEP_1_BLOCKED: the fixture says so");
    expect(bold.calls, "no resume of a blocked session").toHaveLength(1);
  });

  it("the post-commit guard runs before the commit check, so a filter that changes on every add never reaches origin", () => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1"], { STUB_MODE: "clean-filter-nonidem" });
    expect(status).not.toBe(0);
    expect(out).toContain("not pushing 'anvil/x-s1'");
    expect(git(fx.root, "ls-remote", "origin", "refs/heads/anvil/x-s1")).toBe("");
  });

  it("runs the same from a subdirectory of the repository", () => {
    const fx = fixture();
    const res = spawnSync("bash", ["anvil-orchestrate-ci.sh", "--step", "1", "--no-push", "../../docs/plans/x.md"], {
      cwd: join(fx.root, "jig/driver"),
      encoding: "utf8",
      env: {
        NODE_ENV: "test",
        PATH: `${join(fx.root, "../bin")}:${process.env.PATH ?? ""}`,
        HOME: tmpRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        RUNNER_TEMP: fx.runnerTemp,
        ANVIL_BASE_BRANCH: "dev",
        CLAUDE_CODE_OAUTH_TOKEN: "test-token",
        CLAUDE_CONFIG_DIR: join(fx.root, "../claude-config"),
        STUB_LOG: fx.stubLog,
      },
    });
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
    expect(`${res.stdout}${res.stderr}`).toContain("✔ Step 1 complete on anvil/x-s1");
  });

  it.each(["clean-filter", "clean-filter-residuals"])("a clean filter that rewrites the plan as the loop commits it (%s) never reaches origin", mode => {
    const fx = fixture();
    const { status, out } = orchestrate(fx, ["--step", "1"], { STUB_MODE: mode });
    expect(status).not.toBe(0);
    expect(out).toContain("NOT pushed");
    expect(git(fx.root, "ls-remote", "origin", "refs/heads/anvil/x-s1")).toBe("");
  });

  it("refuses to re-run a step the branch already marks ✅ DONE, before any session", () => {
    const fx = fixture();
    git(fx.root, "checkout", "-q", "-b", "anvil/x-s1");
    writeFileSync(join(fx.root, "docs/plans/x.md"), PLAN.replace("### Step 1 — First", "### Step 1 — First ✅ DONE (2026-10-01)"));
    git(fx.root, "commit", "-qam", "step 1 done");
    git(fx.root, "push", "-q", "origin", "anvil/x-s1");
    git(fx.root, "checkout", "-q", "dev");
    git(fx.root, "branch", "-q", "-D", "anvil/x-s1");
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--no-push"]);
    expect(status).not.toBe(0);
    expect(out).toContain("Step 1 is already ✅ DONE in docs/plans/x.md on anvil/x-s1 — this step is already done on the branch");
    expect(calls).toEqual([]);
  });

  it("a cancel mid-session restores the plan before the preserve push", async () => {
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
        CLAUDE_CONFIG_DIR: join(fx.root, "../claude-config"),
        STUB_LOG: fx.stubLog,
        STUB_MODE: "tamper-then-sleep",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", d => (out += d));
    child.stderr.on("data", d => (out += d));
    const exited = new Promise<number | null>(resolve => child.on("exit", code => resolve(code)));
    for (let i = 0; i < 200 && !existsSync(`${fx.stubLog}.sleeping`); i++) await new Promise(r => setTimeout(r, 50));
    expect(existsSync(`${fx.stubLog}.sleeping`), out).toBe(true);
    process.kill(-child.pid!, "SIGTERM");
    expect(await exited, out).toBe(143);
    expect(out).toContain("an interrupted session edited plan chapters a worker never edits (## Definition of Done) — restored before preserving");
    expect(originPlan(fx, "anvil/x-s1")).toBe(PLAN);
  }, 20000);

  it("a cancel while the guard itself is running still restores the plan before the preserve push", async () => {
    const fx = fixture();
    const shim = join(fx.root, "..", "node-shim");
    mkdirSync(shim);
    writeFileSync(
      join(shim, "node"),
      `#!/usr/bin/env bash\nif [[ "\${2:-}" == guard && ! -e "$STUB_LOG.guarding" ]]; then : > "$STUB_LOG.guarding"; sleep 10; fi\nexec "${process.execPath}" "$@"\n`,
    );
    chmodSync(join(shim, "node"), 0o755);
    const child = spawn("bash", ["jig/driver/anvil-orchestrate-ci.sh", "--step", "1", "docs/plans/x.md"], {
      cwd: fx.root,
      detached: true,
      env: {
        NODE_ENV: "test",
        PATH: `${shim}:${join(fx.root, "../bin")}:${process.env.PATH ?? ""}`,
        HOME: tmpRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        RUNNER_TEMP: fx.runnerTemp,
        ANVIL_BASE_BRANCH: "dev",
        CLAUDE_CODE_OAUTH_TOKEN: "test-token",
        CLAUDE_CONFIG_DIR: join(fx.root, "../claude-config"),
        STUB_LOG: fx.stubLog,
        STUB_MODE: "tamper-dod",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", d => (out += d));
    child.stderr.on("data", d => (out += d));
    const exited = new Promise<number | null>(resolve => child.on("exit", code => resolve(code)));
    for (let i = 0; i < 200 && !existsSync(`${fx.stubLog}.guarding`); i++) await new Promise(r => setTimeout(r, 50));
    expect(existsSync(`${fx.stubLog}.guarding`), out).toBe(true);
    process.kill(-child.pid!, "SIGTERM");
    expect(await exited, out).toBe(143);
    expect(out).toContain("restored before preserving");
    expect(originPlan(fx, "anvil/x-s1")).toBe(PLAN);
  }, 20000);

  it("the guard runs from the copy of jig/bin pinned before the first session, even under a symlinked RUNNER_TEMP", () => {
    const fx = fixture();
    const linked = join(fx.root, "..", "runner-temp-link");
    symlinkSync(fx.runnerTemp, linked);
    const { status, out } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "neuter-guard", RUNNER_TEMP: linked });
    expect(status).not.toBe(0);
    expect(out).toContain("ANVIL_STEP_1_BLOCKED: the session edited plan chapters a worker never edits (## Definition of Done)");
    expect(readFileSync(join(fx.root, "jig/bin/fragments.mjs"), "utf8")).toContain('console.log("CHAPTERS_OK")');
  });

  it("runs from its copy, so a step that rewrites the script on disk does not change the running loop", () => {
    const fx = fixture();
    const { status, out, calls } = orchestrate(fx, ["--step", "1", "--no-push"], { STUB_MODE: "rewrite-orchestrator" });
    expect(status, out).toBe(0);
    expect(out).not.toContain("REWRITTEN-ORCHESTRATOR-RAN");
    expect(calls.map(c => c.step)).toEqual(["1"]);
    expect(out, "the rest of the script still ran after the step").toContain("Done. Branch 'anvil/x-s1' — single step 1, not pushed (--no-push).");
    expect(readFileSync(join(fx.root, "jig/driver/anvil-orchestrate-ci.sh"), "utf8")).toContain("REWRITTEN-ORCHESTRATOR-RAN");
  });
});
