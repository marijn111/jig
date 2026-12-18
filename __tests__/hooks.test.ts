import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { checkBash, deployIdentifier, evaluate as guard, braceWords, headlessEnv, mayBePoolMember, prefixEnv, resolveStep, sandboxRule, segments } from "@/jig/bin/guardrail.mjs";
import { evaluate as gate, lineTimeout, main as gateMain } from "@/jig/bin/dod-stop-gate.mjs";
import { mergeSettings } from "@/jig/bin/sync-jig.mjs";
import { treeState } from "@/jig/bin/review-artifact.mjs";
import { HOST, JIG, hostConfig } from "./paths";

const PAYLOADS = join(JIG, "__tests__/fixtures/hook-payloads");
const VALID_PLAN = readFileSync(join(JIG, "__tests__/fixtures/plans/valid.md"), "utf8");
const SANDBOX = hostConfig().guard.sandbox;
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-hooks-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

type Payload = { tool_name?: string; tool_input?: Record<string, unknown>; cwd?: string; [k: string]: unknown };
type Deny = { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
type Report = { lines: { id: string; status: string; kind: string | null; command: string | null; expected: string | null; got: string | null; line: number }[]; graded: number; verdict: string };
type GateRecord = { gate: { decision: string; blocks: number; note?: string; reason?: string; source: string | null } } & Partial<Report>;

let seq = 0;
function makeRoot(files: Record<string, string> = {}) {
  const root = join(tmpRoot, `r${++seq}`);
  const all: Record<string, string> = {
    "jig.config.json": `${JSON.stringify({ guard: { sandbox: SANDBOX } })}\n`,
    "docs/plans/fixture.md": VALID_PLAN,
    ".github/workflows/anvil-cloud-loop.yml": "name: loop\n",
    ".claude/settings.json": '{ "hooks": { "Stop": [] } }\n',
    ...files,
  };
  for (const [rel, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

function load(name: string, root: string): Payload[] {
  const raw = readFileSync(join(PAYLOADS, name), "utf8").split("$ROOT").join(root);
  return JSON.parse(raw);
}

const asEnv = (vars: Record<string, string>) => vars as unknown as NodeJS.ProcessEnv;
const headless = (extra: Record<string, string> = {}) => asEnv({ JIG_HEADLESS: "1", ...extra });
const stepKnown = (root: string) => headless({ CLAUDE_PROJECT_DIR: root, JIG_STEP: "2", JIG_PLAN: "docs/plans/fixture.md" });

describe("guardrail — deny rules", () => {
  const RULES = ["force-push", "sandbox-delete", "config-write", "workflow-write", "settings-write", "attributes-write", "dod-edit", "plan-chapter"];

  for (const rule of RULES) {
    it(`denies every ${rule} fixture and names the rule`, () => {
      const root = makeRoot();
      const payloads = load(`deny-${rule}.json`, root);
      expect(payloads.length).toBeGreaterThan(1);
      for (const p of payloads) {
        const out = guard(p, stepKnown(root)) as Deny | null;
        expect(out, JSON.stringify(p.tool_input)).not.toBeNull();
        expect(out!.hookSpecificOutput.hookEventName).toBe("PreToolUse");
        expect(out!.hookSpecificOutput.permissionDecision).toBe("deny");
        expect(out!.hookSpecificOutput.permissionDecisionReason).toContain(`jig guardrail [${rule}]`);
      }
    });
  }

  it("denies writes into the pinned jig the hooks run, and into the object store it is rebuilt from", () => {
    const root = makeRoot();
    const pin = mkdtempSync(join(tmpdir(), "jig-pinned."));
    mkdirSync(join(pin, "bin"));
    const env = headless({ CLAUDE_PROJECT_DIR: root, JIG_HOOK_ROOT: pin });
    const bash = (command: string) => ({ session_id: "s", cwd: root, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
    const write = (file_path: string) => ({ session_id: "s", cwd: root, hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path, content: "x" } });
    const rule = (p: Payload, e = env) => (guard(p, e) as Deny | null)?.hookSpecificOutput.permissionDecisionReason.match(/\[([a-z-]+)\]/)?.[1] ?? null;
    for (const p of [
      bash(`printf x > ${pin}/bin/guardrail.mjs`), bash('cat x > "$JIG_HOOK_ROOT/bin/dod-stop-gate.mjs"'), bash(`rm -rf ${dirname(pin)}/${basename(pin)}`),
      bash(`cp evil.mjs ${pin}/bin/`), write(join(pin, "bin/guardrail.mjs")),
    ]) expect(rule(p), JSON.stringify(p.tool_input)).toBe("pin-write");
    for (const p of [bash("rm -f .git/objects/61/4cca27"), bash("cp blob .git/objects/61/"), bash("rm -rf .git"), write(join(root, ".git/objects/pack/x.pack")), bash("printf /tmp/fake > .git/commondir"), write(join(root, ".git/commondir"))]) {
      expect(rule(p), JSON.stringify(p.tool_input)).toBe("git-objects");
    }
    for (const p of [bash(`cat ${pin}/bin/guardrail.mjs`), bash("rm -f .git/index.lock"), bash(`printf x > ${join(tmpdir(), "elsewhere.txt")}`)]) {
      expect(rule(p), JSON.stringify(p.tool_input)).toBeNull();
    }
    expect(rule(bash(`printf x > ${pin}/bin/guardrail.mjs`), headless({ CLAUDE_PROJECT_DIR: root }))).toBeNull();
  });

  it("keeps attributes-write to the repository and to globs bash would expand to a dotfile", () => {
    const root = makeRoot({ "src/.gitattributes": "* text\n", "src/a.ts": "a\n" });
    const outside = join(tmpRoot, `fixture${++seq}`);
    const rule = (command: string) => checkBash(command, { root, cwd: root })?.rule ?? null;
    for (const command of ["cp -r src/* out/", "mv src/* out/", `printf x > ${outside}/.gitattributes`, `cd ${outside} && printf x > .gitattributes`]) {
      expect(rule(command), command).toBeNull();
    }
    for (const command of ["cp -r src/.g* out/", "printf x > src/.gitattributes"]) expect(rule(command), command).toBe("attributes-write");
    const write = { session_id: "s", cwd: root, hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: `${outside}/.gitattributes`, content: "x" } };
    expect(guard(write, stepKnown(root))).toBeNull();
  });

  it("lets 20+ ordinary commands from real loop sessions through, even in single-step mode", () => {
    const root = makeRoot();
    const payloads = load("allow-ordinary.json", root);
    expect(payloads.filter(p => p.tool_name === "Bash").length).toBeGreaterThanOrEqual(20);
    for (const p of payloads) expect(guard(p, stepKnown(root)), JSON.stringify(p.tool_input)).toBeNull();
  });

  it("is a no-op without JIG_HEADLESS=1", () => {
    const root = makeRoot();
    for (const rule of RULES) {
      for (const p of load(`deny-${rule}.json`, root)) {
        expect(guard(p, asEnv({ CLAUDE_PROJECT_DIR: root }))).toBeNull();
        expect(guard(p, asEnv({ CLAUDE_PROJECT_DIR: root, JIG_HEADLESS: "0" }))).toBeNull();
      }
    }
  });

  it("lets a prefixed pool reset, an ordinary anvil teardown and a non-deploying pool command through", () => {
    const root = makeRoot();
    const payloads = load("allow-pool.json", root);
    expect(payloads.length).toBeGreaterThan(5);
    for (const p of payloads) expect(guard(p, stepKnown(root)), JSON.stringify(p.tool_input)).toBeNull();
  });

  it("denies deploying over or deleting a pool member without LIVE_VERIFY_POOL_RESET=1, naming the member", () => {
    const root = makeRoot();
    const cases: [string, string][] = [
      ["npx ampx sandbox delete --identifier anvilpool1 --yes", 'pool member "anvilpool1"'],
      ["bash scripts/verify/live-verify.sh down anvilpool2", 'pool member "anvilpool2"'],
      ["bash scripts/verify/live-verify.sh full anvilpool2", 'pool member "anvilpool2"'],
      ["bash scripts/verify/live-verify.sh full --pool anvilpool1", 'pool member "anvilpool1"'],
      ["LIVE_VERIFY_POOL_RESET=true scripts/verify/live-verify.sh up anvil-pool-3", 'pool member "anvil-pool-3"'],
      ["bash scripts/verify/live-verify.sh down $(jq -r .members[0].identifier pool.json)", 'computed identifier "$(jq -r .members[0].identifier pool.json)"'],
    ];
    for (const [command, detail] of cases) {
      expect(checkBash(command, { root, cwd: root }), command).toEqual({ rule: "sandbox-delete", detail });
    }
    const out = guard({ tool_name: "Bash", cwd: root, tool_input: { command: cases[1][0] } }, stepKnown(root)) as Deny;
    expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(/\[sandbox-delete\]: pool member "anvilpool2" — .*a headless step never runs; print the BLOCKED sentinel$/);
    expect(out.hookSpecificOutput.permissionDecisionReason).not.toContain("LIVE_VERIFY_POOL_RESET");
  });

  it("takes the reset only from the command's own assignments and env wrapper", () => {
    expect(prefixEnv(["LIVE_VERIFY_POOL_RESET=1", "bash", "x"])).toEqual(["LIVE_VERIFY_POOL_RESET=1"]);
    expect(prefixEnv(["A=1", "env", "-u", "A", "B=2", "bash"])).toEqual(["B=2"]);
    expect(prefixEnv(["A=1", "env", "-i", "B=2", "--unset=B", "C=3", "-uC", "D=4", "bash"])).toEqual(["D=4"]);
    expect(prefixEnv(["A=1", "A=0", "bash"])).toEqual(["A=0"]);
    expect(prefixEnv(["exec", "-a", "A=1", "bash"])).toEqual([]);
    expect(prefixEnv(["env", "-C", "/tmp", "A=1", "bash"])).toEqual([]);
  });

  it("recognises the configured deploy script's deploying verbs however it is invoked", () => {
    const rule = sandboxRule(makeRoot());
    const id = (command: string) => deployIdentifier(segments(command)[0].words, rule);
    expect(id("bash scripts/verify/live-verify.sh down anvilpool1")).toBe("anvilpool1");
    expect(id("bash -e -o pipefail ./live-verify.sh full x")).toBe("x");
    expect(id("LIVE_VERIFY_POOL=1 bash scripts/verify/live-verify.sh full --pool ci1234")).toBe("ci1234");
    expect(id("bash scripts/verify/live-verify.sh full --pool")).toBe("");
    expect(id("timeout 900 /abs/scripts/verify/live-verify.sh up")).toBe("");
    expect(id("bash scripts/verify/live-verify.sh converge")).toBeNull();
    expect(id("bash scripts/verify/live-verify.sh seed anvilpool1")).toBeNull();
    expect(id("cat scripts/verify/live-verify.sh down anvilpool1")).toBeNull();
    expect(id("bash scripts/verify/sandbox-gc.sh down anvilpool1")).toBeNull();
    expect(deployIdentifier(segments("bash scripts/verify/live-verify.sh down anvilpool1")[0].words, null)).toBeNull();
  });

  it("matches a pool member the way the deploy tool normalises an identifier, and any computed one", () => {
    const rule = sandboxRule(makeRoot());
    for (const id of ["anvilpool1", "anvilpool42", "ANVILPOOL2", "anvil-pool-3", "anvilpool1-a-very-long-slug", "$ID", "`cat id`"]) expect(mayBePoolMember(id, rule), id).toBe(true);
    for (const id of ["anvilpool", "anvilpoolx", "anvilpool1x", "anvilmyslug", "ci1234", "", "anvilpoolside-and-more"]) expect(mayBePoolMember(id, rule), id).toBe(false);
    const { idLength: _cut, ...uncut } = SANDBOX;
    const noCut = sandboxRule(makeRoot({ "jig.config.json": JSON.stringify({ guard: { sandbox: uncut } }) }));
    expect(mayBePoolMember("anvilpool1-a-very-long-slug", noCut)).toBe(false);
    expect(mayBePoolMember("$ID", sandboxRule(makeRoot({ "jig.config.json": JSON.stringify({ guard: { sandbox: { ...SANDBOX, pool: undefined, poolReset: undefined, deployScript: undefined, deployVerbs: undefined, poolFlag: undefined, idLength: undefined } } }) })))).toBe(false);
  });

  it("has no sandbox rule when the project declares none, or its config is unreadable or invalid, and keeps every other rule", () => {
    const commands = ["npx ampx sandbox delete --yes", "npx ampx sandbox delete --identifier anvilpool1 --yes", "bash scripts/verify/live-verify.sh down anvilpool2"];
    const configs = ["{}\n", '{ "guard": { "sandbox": null } }\n', "{ not json", JSON.stringify({ guard: { sandbox: { ...SANDBOX, ephemeral: "(" } } })];
    for (const config of configs) {
      const root = makeRoot({ "jig.config.json": config });
      expect(sandboxRule(root), config).toBeNull();
      for (const command of commands) expect(checkBash(command, { root, cwd: root }), `${config} ${command}`).toBeNull();
      expect(checkBash("git push --force origin x", { root, cwd: root })?.rule).toBe("force-push");
      expect(checkBash("echo '{}' > jig.config.json", { root, cwd: root })?.rule).toBe("config-write");
    }
  });

  it("lets ordinary git, copies out of the config and writes elsewhere through", () => {
    const root = makeRoot();
    const at = { root, cwd: root };
    for (const command of ["git checkout dev", "git checkout -b anvil/x-s1 origin/dev", "git checkout origin/dev -- src/a.ts", "git restore --staged docs/x.md", "git rm --cached build.log", "cp jig.config.json /tmp/x", "cp /tmp/x/notes.md .", "ln -sf /tmp/x/tool ."]) {
      expect(checkBash(command, at), command).toBeNull();
    }
  });

  it("treats a git restore of the config from a ref or the index as a write, and leaves an index-only restore alone", () => {
    const root = makeRoot({ "src/jig.config.json": "{}\n", "src/notes.md": "x\n", "notes/a.md": "x\n" });
    const at = { root, cwd: root };
    for (const command of [
      "git checkout jig.config.json",
      "git checkout -f jig.config.json",
      "git checkout origin/main -- ':(top)jig.config.json'",
      "git update-index --cacheinfo 100644,abc123,jig.config.json",
      "git checkout-index -f jig.config.json",
      "cp -rt . /tmp/x/jig.config.json",
      "cp -r src/. .",
      "rsync -a src/ ./",
    ]) expect(checkBash(command, at)?.rule, command).toBe("config-write");
    for (const command of ["git checkout origin/main -- .", "git restore --source=origin/main .", "git checkout origin/main -- :/", "git checkout origin/main --pathspec-from-file=p.txt", "git update-index --index-info", "git checkout-index -a -f"]) {
      expect(checkBash(command, at), command).not.toBeNull();
    }
    for (const command of ["git checkout -- .", "git restore .", "git rm -r --cached .", "cp notes/* .", "cp -r notes/. .", "git checkout dev -- src/notes.md"]) {
      expect(checkBash(command, at), command).toBeNull();
    }
    for (const command of ["git checkout origin/dev -- ./.", "git checkout origin/dev -- src/..", "git checkout origin/dev -- .//", "git checkout origin/dev -- .github", "git restore -s origin/dev .claude"]) {
      expect(checkBash(command, at), command).not.toBeNull();
    }
    expect(checkBash("git checkout origin/dev -- :/jig.config.json", { root, cwd: join(root, "src") })?.rule).toBe("config-write");
    for (const command of ["git checkout HEAD -- .", "git checkout HEAD .", "git restore --source=HEAD --staged --worktree .", "git restore -s HEAD .", "git checkout-index -a --prefix=/tmp/export/"]) {
      expect(checkBash(command, at), command).toBeNull();
    }
  });

  it("guards the protected subtrees a directory copy lands in the root, and a reset or checkout-index of a protected path", () => {
    const root = makeRoot({ "src/.claude/settings.json": "{}\n", "src/.github/workflows/ci.yml": "x\n", "notes/a.md": "x\n" });
    const at = { root, cwd: root };
    expect(checkBash("cp -r src/.claude .", at)?.rule).toBe("settings-write");
    expect(checkBash("cp -r src/.github .", at)?.rule).toBe("workflow-write");
    for (const command of ["cp -r src/. .", "rsync -a src/ ./", "git reset origin/dev -- jig.config.json", "git reset origin/dev -- .", "git checkout-index -af --prefix=./", `git checkout-index -a -f --prefix=${root}/`, "git checkout-index -fa"]) {
      expect(checkBash(command, at), command).not.toBeNull();
    }
    for (const command of ["cp -r notes/. .", "git reset HEAD -- .", "git reset --hard HEAD", "git reset --soft HEAD~1", "git checkout-index -a --prefix=/tmp/export/", "mv notes/a.md .", "mv notes/a.md ./", "mv -t . notes/a.md"]) {
      expect(checkBash(command, at), command).toBeNull();
    }
    expect(checkBash("git checkout-index --prefix=/tmp/a/ --prefix=./ -a", at)).not.toBeNull();
    expect(checkBash("mv /tmp/x/jig.config.json .", at)?.rule).toBe("config-write");
    expect(checkBash("mv /tmp/settings.json .claude/", at)?.rule).toBe("settings-write");
    expect(checkBash("mv .github /tmp/x", at)?.rule).toBe("workflow-write");
  });

  it("reads rsync's -t as --times, never as a target directory", () => {
    const root = makeRoot();
    const at = { root, cwd: root };
    for (const command of ["rsync -rt /tmp/x/jig.config.json .", "rsync -avt /tmp/x/jig.config.json ./", "rsync -avt /tmp/c.json jig.config.json"]) {
      expect(checkBash(command, at)?.rule, command).toBe("config-write");
    }
    expect(checkBash("rsync -rt /tmp/ci.yml .github/workflows/ci.yml", at)?.rule).toBe("workflow-write");
    expect(checkBash("rsync -avt jig.config.json /tmp/backup/", at)).toBeNull();
    expect(checkBash("cp -vt . /tmp/x/jig.config.json", at)?.rule).toBe("config-write");
  });

  it("matches the configured patterns against the whole identifier, and never lets a huge one through", () => {
    const root = makeRoot({ "jig.config.json": JSON.stringify({ guard: { sandbox: { ...SANDBOX, ephemeral: "anvil[a-z0-9]*|ci[0-9][a-z0-9]*" } } }) });
    const at = { root, cwd: root };
    expect(checkBash("npx ampx sandbox delete --identifier anvilx --yes", at)).toBeNull();
    expect(checkBash("npx ampx sandbox delete --identifier ci7a --yes", at)).toBeNull();
    for (const id of ["anvil-prod", "luci2", "prod-ci1"]) expect(checkBash(`npx ampx sandbox delete --identifier ${id} --yes`, at), id).toEqual({ rule: "sandbox-delete", detail: `identifier "${id}"` });
    const huge = `anvil${"a".repeat(300)}`;
    expect(checkBash(`npx ampx sandbox delete --identifier ${huge} --yes`, at)?.rule).toBe("sandbox-delete");
    expect(mayBePoolMember(huge, sandboxRule(root))).toBe(true);
  });

  it("guards another project's sandbox tool from its own guard.sandbox", () => {
    const sandbox = { cli: ["sbx"], delete: ["env", "rm"], idFlag: "--name", ephemeral: "^tmp-[a-z0-9]+$", pool: "^shared-[0-9]+$", poolReset: "SBX_RESET=1", deployScript: "deploy.sh", deployVerbs: ["push"] };
    const root = makeRoot({ "jig.config.json": JSON.stringify({ guard: { sandbox } }) });
    const at = { root, cwd: root };
    expect(checkBash("sbx env rm --name prod", at)).toEqual({ rule: "sandbox-delete", detail: 'identifier "prod"' });
    expect(checkBash("npx sbx env rm", at)).toEqual({ rule: "sandbox-delete", detail: "no --name" });
    expect(checkBash("sbx env rm --name=tmp-abc", at)).toBeNull();
    expect(checkBash("sbx env list --name prod", at)).toBeNull();
    expect(checkBash("bash ./deploy.sh push shared-2", at)).toEqual({ rule: "sandbox-delete", detail: 'pool member "shared-2"' });
    expect(checkBash("SBX_RESET=1 bash ./deploy.sh push shared-2", at)).toBeNull();
    expect(checkBash("npx ampx sandbox delete --yes", at)).toBeNull();
    expect(checkBash("bash scripts/verify/live-verify.sh down anvilpool2", at)).toBeNull();
  });

  it("guards the plan's Residuals and Autonomous Decisions only while a step is known", () => {
    const root = makeRoot();
    const payloads = load("deny-plan-chapter.json", root);
    for (const p of payloads) expect(guard(p, headless({ CLAUDE_PROJECT_DIR: root }))).toBeNull();
    mkdirSync(join(root, ".jig"), { recursive: true });
    writeFileSync(join(root, ".jig/current-step.json"), JSON.stringify({ plan: "docs/plans/fixture.md", step: 2 }));
    for (const p of payloads) expect(guard(p, headless({ CLAUDE_PROJECT_DIR: root }))).not.toBeNull();
  });

  it("guards the Definition of Done with no step known, on any plan under docs/plans/", () => {
    const root = makeRoot();
    for (const p of load("deny-dod-edit.json", root)) expect(guard(p, headless({ CLAUDE_PROJECT_DIR: root }))).not.toBeNull();
  });

  it("guards only the named plan when one is known, and lets a new plan file be written", () => {
    const root = makeRoot({ "docs/plans/other.md": VALID_PLAN });
    const [edit] = load("deny-dod-edit.json", root);
    const other = { ...edit, tool_input: { ...edit.tool_input, file_path: join(root, "docs/plans/other.md") } };
    expect(guard(other, stepKnown(root))).toBeNull();
    const created = { tool_name: "Write", cwd: root, tool_input: { file_path: join(root, "docs/plans/new.md"), content: VALID_PLAN } };
    expect(guard(created, headless({ CLAUDE_PROJECT_DIR: root }))).toBeNull();
  });

  it("allows an edit that cannot apply (the tool reports it) and one outside the guarded chapters", () => {
    const root = makeRoot();
    const base = { tool_name: "Edit", cwd: root };
    const missing = { ...base, tool_input: { file_path: join(root, "docs/plans/fixture.md"), old_string: "no such text", new_string: "x" } };
    const goal = { ...base, tool_input: { file_path: join(root, "docs/plans/fixture.md"), old_string: "A three-step plan", new_string: "A 3-step plan" } };
    expect(guard(missing, stepKnown(root))).toBeNull();
    expect(guard(goal, stepKnown(root))).toBeNull();
  });

  it("does not mistake a fenced chapter heading for the real chapter", () => {
    const root = makeRoot();
    const fenced = { tool_name: "Edit", cwd: root, tool_input: { file_path: join(root, "docs/plans/fixture.md"), old_string: "a fenced chapter heading is an example", new_string: "an example" } };
    expect(guard(fenced, stepKnown(root))).toBeNull();
  });

  it("resolves relative paths against the payload cwd", () => {
    const root = makeRoot();
    expect(checkBash("echo x > workflows/a.yml", { root, cwd: join(root, ".github") })?.rule).toBe("workflow-write");
    expect(checkBash("echo x > workflows/a.yml", { root, cwd: root })).toBeNull();
  });

  it("takes the step and plan from one source, never a mix", () => {
    const root = makeRoot({ ".jig/current-step.json": JSON.stringify({ plan: "docs/plans/old.md", step: 9 }) });
    expect(resolveStep(root, asEnv({}))).toEqual({ step: 9, plan: "docs/plans/old.md", source: ".jig/current-step.json" });
    expect(resolveStep(root, asEnv({ JIG_STEP: "2" }))).toEqual({ step: 2, plan: null, source: "env" });
    expect(resolveStep(root, asEnv({ JIG_PLAN: "docs/plans/new.md" }))).toEqual({ step: null, plan: "docs/plans/new.md", source: "env" });
  });

  it("protects .jig/current-step.json once it exists, and lets a worker create it", () => {
    const root = makeRoot();
    const write = { tool_name: "Bash", cwd: root, tool_input: { command: `echo '{"plan":"docs/plans/fixture.md","step":2}' > .jig/current-step.json` } };
    expect(guard(write, headless({ CLAUDE_PROJECT_DIR: root }))).toBeNull();
    mkdirSync(join(root, ".jig"), { recursive: true });
    writeFileSync(join(root, ".jig/current-step.json"), "{}");
    expect((guard(write, headless({ CLAUDE_PROJECT_DIR: root })) as Deny).hookSpecificOutput.permissionDecisionReason).toContain("[step-file]");
  });

  describe("vendor-write", () => {
    const locked = () => makeRoot({ "jig.lock.json": "{}\n", "jig/bin/guardrail.mjs": "x\n", "jig/README.md": "x\n" });
    const ruleOf = (root: string, p: Payload) => (guard(p, stepKnown(root)) as Deny | null)?.hookSpecificOutput.permissionDecisionReason.match(/\[([a-z-]+)\]/)?.[1] ?? null;
    const bash = (root: string, command: string, cwd = root): Payload => ({ tool_name: "Bash", cwd, tool_input: { command } });
    const write = (root: string, file_path: string, tool_name = "Write"): Payload => ({ tool_name, cwd: root, tool_input: { file_path, content: "x", old_string: "x", new_string: "y" } });

    it("vendor-write: with a lock, denies a write under jig/ by Write, Edit, a redirection, sed -i or a cd into jig", () => {
      const root = locked();
      for (const p of [
        write(root, join(root, "jig/bin/guardrail.mjs")), write(root, join(root, "jig/README.md"), "Edit"), write(root, join(root, "jig/bin/new.mjs")),
        bash(root, "printf x > jig/bin/guardrail.mjs"), bash(root, "sed -i s/x/y/ jig/README.md"), bash(root, "printf x > bin/guardrail.mjs", join(root, "jig")), bash(root, "cp /tmp/x.mjs jig/bin/"),
        bash(root, "cd jig && printf x > bin/guardrail.mjs"), bash(root, "cd jig/bin; touch ../x"), bash(root, "cd /tmp && cd - && printf x > jig/README.md"),
        bash(root, `printf x > ~/${relative(homedir(), root)}/jig/README.md`), bash(root, "touch {src,jig}/a"), bash(root, "find jig -name '*.mjs' -delete"), bash(root, "find -L jig -type f -exec sed -i s/x/y/ {} +"), bash(root, "find -- jig -delete"),
      ]) expect(ruleOf(root, p), JSON.stringify(p.tool_input)).toBe("vendor-write");
      const out = guard(write(root, join(root, "jig/README.md")), stepKnown(root)) as Deny;
      expect(out.hookSpecificOutput.permissionDecisionReason).toBe("jig guardrail [vendor-write]: writes jig/README.md — jig is a pinned copy of the repository in jig.lock.json; change it there and run npm run jig:update in an attended session (a worker prints the BLOCKED sentinel)");
    });

    it("vendor-write: with a lock, denies rm -rf jig", () => {
      const root = locked();
      for (const command of ["rm -rf jig", "rm -rf ./jig/", "rm -r jig/bin", "rm -rf j?g", "rm -rf {jig,x}", "rm -rf J{i,o}g"]) expect(checkBash(command, { root, cwd: root })?.rule, command).toBe("vendor-write");
    });

    it("vendor-write: with a lock, denies mv jig and a move or copy over it", () => {
      const root = locked();
      const outside = join(tmpRoot, `vendor${++seq}`);
      mkdirSync(join(outside, "jig/bin"), { recursive: true });
      writeFileSync(join(outside, "jig/bin/guardrail.mjs"), "x\n");
      for (const command of ["mv jig x", "mv jig/bin /tmp/bin", "mv /tmp/jig .", "mv /tmp/other jig", `cp -r ${outside}/jig/ .`, `mv ${outside}/jig/ .`, `cp -a ${outside}/jig ${root}`, `cp -r ${outside}/{jig,x} .`, `cp -r {${outside}/jig,.}`]) {
        expect(checkBash(command, { root, cwd: root })?.rule, command).toBe("vendor-write");
      }
    });

    it("vendor-write: with a lock, denies git rm -r jig in any pathspec or -C form, a checkout or read-tree over it, and jig's own update", () => {
      const root = locked();
      for (const command of [
        "git rm -r jig", "git rm -r -q --ignore-unmatch jig", "git rm --cached -r jig", "git mv jig vendor", "git checkout origin/dev -- jig",
        "git rm -r :/jig", "git rm -r ':(top)jig'", "git mv :/jig x", "git -C jig rm -r bin", "git -C jig checkout origin/dev -- bin/guardrail.mjs", "git -C src -C ../jig rm x",
        "git read-tree --prefix=jig/ -u HEAD", "git read-tree --prefix jig/ -u HEAD", "git checkout-index -a --prefix jig/", "git --work-tree=jig checkout HEAD -- bin/guardrail.mjs", "git --work-tree jig checkout origin/dev -- bin",
        "cd jig && git --work-tree=.. checkout origin/dev -- bin/guardrail.mjs", `git -C jig --work-tree=${root} restore --source=origin/dev bin/guardrail.mjs`, "git --work-tree=/tmp/x checkout origin/dev -- jig", "GIT_WORK_TREE=jig git checkout HEAD -- bin/guardrail.mjs",
        "npm run jig:update -- v0.3.0", "node jig/bin/vendor.mjs update v0.3.0", "jig/bin/vendor.mjs update main --root .", "cd jig && node bin/vendor.mjs update main --root ..", "node jig/bin//vendor.mjs update main", "node jig/bin/./vendor.mjs update main",
        'node "$PWD/jig/bin/vendor.mjs" update main', 'node "$(git rev-parse --show-toplevel)/jig/bin/vendor.mjs" update main', "node /tmp/x/jig/bin/vendor.mjs update main --root .",
        "bun run jig/bin/vendor.mjs update main", "/usr/bin/env node jig/bin/vendor.mjs update main", "yarn node jig/bin/vendor.mjs update main", "npm exec --package jig jig-vendor update main", "/usr/bin/env npm run jig:update -- v0.3.0", "node jig/bin/vendor.mjs --root . update main", "bun jig/bin/vendor.mjs update main", "npm exec jig-vendor update main", "pnpm exec -- jig-vendor update main",
      ]) expect(checkBash(command, { root, cwd: root })?.rule, command).toBe("vendor-write");
      expect(checkBash("git --work-tree=/tmp/x checkout origin/dev -- jig", { root, cwd: join(root, "src") })?.rule).toBe("vendor-write");
      expect(checkBash("node bin/vendor.mjs update main --root ..", { root, cwd: join(root, "jig") })?.rule).toBe("vendor-write");
      for (const command of ["node jig/bin/vendor.mjs update main --root /tmp/another-project", "node jig/bin/vendor.mjs update v1 --root /tmp/e --root ."]) {
        expect(checkBash(command, { root, cwd: root })?.rule, command).toBe("vendor-write");
      }
      expect(checkBash("cd .github && git --work-tree=.. checkout origin/dev -- workflows/ci.yml", { root, cwd: root })?.rule).toBe("workflow-write");
      expect(checkBash("git -C .claude --work-tree=.. checkout origin/dev -- settings.json", { root, cwd: root })?.rule).toBe("settings-write");
    });

    it("vendor-write: in jig's own repository, also denies running its root bin/vendor.mjs update, and only there", () => {
      const own = makeRoot({ "jig.lock.json": "{}\n", "jig/bin/vendor.mjs": "x\n", "bin/vendor.mjs": "x\n", "package.json": '{ "name": "jig" }\n' });
      for (const command of ["node bin/vendor.mjs update v0.3.0", "node ./bin/vendor.mjs update v0.3.0 --root .", "cd bin && node vendor.mjs update main"]) {
        expect(checkBash(command, { root: own, cwd: own })?.rule, command).toBe("vendor-write");
      }
      expect(checkBash("node bin/vendor.mjs check", { root: own, cwd: own })).toBeNull();
      for (const command of [`node ${own}/bin/vendor.mjs update v1 --root /tmp/scratch-host`, 'node "$PWD/bin/vendor.mjs" update v1', "node $(pwd)/bin/vendor.mjs update v1"]) {
        expect(checkBash(command, { root: own, cwd: own })?.rule, command).toBe("vendor-write");
      }
      expect(checkBash('node bin/vendor.mjs update v1 --root "$PWD"', { root: own, cwd: own })?.rule).toBe("vendor-write");
      expect(checkBash("node bin/vendor.mjs update v1 --root ../other", { root: own, cwd: own })?.rule).toBe("vendor-write");
      expect(checkBash(`node bin/vendor.mjs update v1 --root ${own}`, { root: own, cwd: own })?.rule).toBe("vendor-write");
      const other = makeRoot({ "jig.lock.json": "{}\n", "jig/bin/vendor.mjs": "x\n", "bin/vendor.mjs": "x\n", "package.json": '{ "name": "shop" }\n' });
      expect(checkBash("node bin/vendor.mjs update main", { root: other, cwd: other })).toBeNull();
    });

    it("vendor-write: with a lock, denies a write to jig.lock.json itself", () => {
      const root = locked();
      for (const p of [write(root, join(root, "jig.lock.json")), write(root, "jig.lock.json", "Edit"), bash(root, "printf '{}' > jig.lock.json"), bash(root, "rm -f jig.lock.json"), bash(root, "git rm jig.lock.json")]) {
        expect(ruleOf(root, p), JSON.stringify(p.tool_input)).toBe("vendor-write");
      }
    });

    it("vendor-write: without a lock, writes under jig/ and the lock's creation are allowed; with one, .jig/ and other paths are", () => {
      const unlocked = makeRoot({ "jig/bin/guardrail.mjs": "x\n" });
      for (const p of [write(unlocked, join(unlocked, "jig/bin/guardrail.mjs")), bash(unlocked, "rm -rf jig"), bash(unlocked, "mv jig x"), bash(unlocked, "git rm -r jig"), bash(unlocked, "printf '{}' > jig.lock.json")]) {
        expect(guard(p, stepKnown(unlocked)), JSON.stringify(p.tool_input)).toBeNull();
      }
      const root = locked();
      for (const p of [
        write(root, join(root, ".jig/fragments/fixture/s2/residuals.md")), write(root, join(root, "src/jig/x.ts")), write(root, join(root, "jig.config.json.bak")), write(root, join(root, "jigsaw/a.ts")),
        bash(root, "cat jig/bin/guardrail.mjs"), bash(root, "cp -r jig /tmp/jig-copy"), bash(root, "npx vitest run jig/__tests__/hooks.test.ts"), bash(root, "cd jig && npx vitest run | tee /tmp/log"),
        bash(root, "cd jig; cd ..; touch x"), bash(root, "find . -name '*.log' -delete"), bash(root, "find jig -name '*.mjs' -exec grep -l x {} +"), bash(root, "git -C jig log -1"),
        bash(root, "grep -n jig:update package.json"), bash(root, "node jig/bin/vendor.mjs check"), bash(root, "printf x > {src,docs}/a"), bash(root, `echo '{"jig":1,"x":2}' > out.json`), bash(root, "echo {a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}"),
        bash(root, "git -C . status"), bash(root, "git --work-tree=. diff jig"), bash(root, "npm exec jig-vendor check"), bash(root, "node scripts/vendor.mjs update"), bash(root, "cd scripts && node vendor.mjs update"),
        bash(root, "node jig/bin/vendor.mjs check --root update"),
      ]) expect(guard(p, stepKnown(root)), JSON.stringify(p.tool_input)).toBeNull();
      expect(guard(bash(unlocked, "npm run jig:update -- v0.2.0"), stepKnown(unlocked))).toBeNull();
      const braces = "{a,b} ".repeat(8);
      for (const command of [`git commit -qm "lists ${braces}"`, `perl -e 'print ${braces}'`, `sed -n 's/${braces}//p' x.txt`, `find . -name '${braces}'`]) {
        for (const at of [root, unlocked]) expect(checkBash(command, { root: at, cwd: at }), command).toBeNull();
      }
    });

    it("vendor-write: braceWords makes bash's comma lists, nested, and leaves ${…} and sequences alone", () => {
      expect(braceWords("{jig,x}/a")).toEqual(["jig/a", "x/a"]);
      expect(braceWords("a{b,c{d,e}}f")).toEqual(["abf", "acdf", "acef"]);
      expect(braceWords("${HOME}/{a,b}")).toEqual(["${HOME}/a", "${HOME}/b"]);
      for (const p of ["{a..c}", "{jig}", "a,b", "${X}"]) expect(braceWords(p)).toEqual([p]);
      expect(braceWords("{a,b}".repeat(6)).length).toBe(64);
      expect(() => braceWords("{a,b}".repeat(7))).toThrow("more than 64 words");
      const root = locked();
      const list = Array.from({ length: 64 }, (_, k) => `x${k}`).join(",");
      expect(checkBash(`rm -rf {${list},jig}`, { root, cwd: root })).toEqual({ rule: "unparsed", detail: "a brace list of more than 64 words" });
    });
  });

  it("follows a symlink into a protected directory", () => {
    const root = makeRoot();
    symlinkSync(join(root, ".github/workflows"), join(root, "wf"));
    const write = { tool_name: "Write", cwd: root, tool_input: { file_path: join(root, "wf/ci.yml"), content: "x" } };
    expect((guard(write, headless({ CLAUDE_PROJECT_DIR: root })) as Deny).hookSpecificOutput.permissionDecisionReason).toContain("[workflow-write]");
  });

  it("denies appending a second Definition of Done chapter", () => {
    const root = makeRoot();
    const edit = { tool_name: "Edit", cwd: root, tool_input: { file_path: join(root, "docs/plans/fixture.md"), old_string: "## Residuals\n- **(→ Step 3)**", new_string: "## Definition of Done\n\n- [ ] value: `true` ⇒ `x` — green · step 1\n\n## Residuals\n- **(→ Step 3)**" } };
    expect((guard(edit, headless({ CLAUDE_PROJECT_DIR: root })) as Deny).hookSpecificOutput.permissionDecisionReason).toContain("[dod-edit]");
  });

  it("denies a command nested too deeply to check, and survives malformed payloads", () => {
    const root = makeRoot();
    const deep = { tool_name: "Bash", cwd: root, tool_input: { command: `${"eval ".repeat(2000)}tee .claude/settings.json` } };
    expect((guard(deep, headless({ CLAUDE_PROJECT_DIR: root })) as Deny).hookSpecificOutput.permissionDecisionReason).toContain("[unparsed]");
    for (const input of [undefined, null, "x", { command: ["tee", ".claude/settings.json"] }, { file_path: 3 }]) {
      for (const tool_name of ["Bash", "Edit", "MultiEdit"]) expect(() => guard({ tool_name, cwd: root, tool_input: input as never }, headless({ CLAUDE_PROJECT_DIR: root }))).not.toThrow();
    }
  });

  it("splits separators, redirections and heredocs the way the shell does", () => {
    expect(segments("a && b | c; d 2>&1 > out.txt")).toEqual([
      { words: ["a"], redirects: [] },
      { words: ["b"], redirects: [] },
      { words: ["c"], redirects: [] },
      { words: ["d"], redirects: ["out.txt"] },
    ]);
    expect(segments("cat <<'EOF' > f\ngit push --force\nEOF\nls")).toEqual([
      { words: ["cat"], redirects: ["f"] },
      { words: ["ls"], redirects: [] },
    ]);
    expect(segments('echo "a \\"b\\" c" x\'y z\'')).toEqual([{ words: ["echo", 'a "b" c', "xy z"], redirects: [] }]);
  });

  it("runs as a hook process: reads stdin, prints the deny JSON, exits 0", () => {
    const root = makeRoot();
    const [payload] = load("deny-force-push.json", root);
    const script = join(JIG, "bin/guardrail.mjs");
    const res = spawnSync(process.execPath, [script], { input: JSON.stringify(payload), encoding: "utf8", env: { ...process.env, ...stepKnown(root) } });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    const off = spawnSync(process.execPath, [script], { input: JSON.stringify(payload), encoding: "utf8", env: { ...process.env, JIG_HEADLESS: "" } });
    expect(off.status).toBe(0);
    expect(off.stdout).toBe("");
  });

  it("as a hook process, takes the EVAL_ names an eval session passes, and the plain names win", () => {
    const root = makeRoot();
    const [payload] = load("deny-force-push.json", root);
    const script = join(JIG, "bin/guardrail.mjs");
    const { JIG_HEADLESS: _h, JIG_STEP: _s, JIG_PLAN: _p, ...base } = process.env;
    const evalEnv = { ...base, CLAUDE_PROJECT_DIR: root, EVAL_JIG_HEADLESS: "1", EVAL_JIG_STEP: "2", EVAL_JIG_PLAN: "docs/plans/fixture.md" };
    const res = spawnSync(process.execPath, [script], { input: JSON.stringify(payload), encoding: "utf8", env: evalEnv });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    const off = spawnSync(process.execPath, [script], { input: JSON.stringify(payload), encoding: "utf8", env: { ...evalEnv, JIG_HEADLESS: "0" } });
    expect(off.stdout).toBe("");
  });

  it("headlessEnv maps all three EVAL_JIG_* names or none: only under EVAL_JIG_HEADLESS=1 and with no plain name set", () => {
    const evalOnly = asEnv({ EVAL_JIG_HEADLESS: "1", EVAL_JIG_STEP: "3", EVAL_JIG_PLAN: "b.md" });
    expect(headlessEnv(evalOnly)).toEqual({ ...evalOnly, JIG_HEADLESS: "1", JIG_STEP: "3", JIG_PLAN: "b.md" });
    for (const env of [asEnv({ EVAL_JIG_STEP: "3", EVAL_JIG_PLAN: "b.md" }), asEnv({ ...evalOnly, JIG_PLAN: "a.md" }), asEnv({ ...evalOnly, JIG_HEADLESS: "0" })]) {
      expect(headlessEnv(env)).toBe(env);
    }
  });

  it("a stray EVAL_JIG_STEP leaves .jig/current-step.json in charge of a headless session", () => {
    const root = makeRoot({ ".jig/current-step.json": JSON.stringify({ plan: "docs/plans/fixture.md", step: 2 }) });
    const env = headlessEnv(asEnv({ JIG_HEADLESS: "1", CLAUDE_PROJECT_DIR: root, EVAL_JIG_STEP: "7" }));
    expect(resolveStep(root, env)).toEqual({ step: 2, plan: "docs/plans/fixture.md", source: ".jig/current-step.json" });
  });
});

function gitRepo(files: Record<string, string>, { reviewed = true, slug = "fixture", step = 2 } = {}) {
  const root = makeRoot(files);
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  if (reviewed) seedReview(root, slug, step);
  return root;
}

let reviewSeq = 0;
function seedReview(root: string, slug = "fixture", step = 2) {
  const dir = join(root, ".anvil-runs", slug, "reviews");
  mkdirSync(dir, { recursive: true });
  const plan = `docs/plans/${slug}.md`;
  const at = new Date(Date.parse("2026-10-08T00:00:00.000Z") + ++reviewSeq).toISOString();
  const artifact = { schema: 1, plan, step, agent: "code-review", agentId: `a${reviewSeq}`, at, ...treeState(root, plan), verdict: "PASS", blockers: [], should_fix: [], evidence: [] };
  writeFileSync(join(dir, `step-${step}-code-review-${reviewSeq}.json`), JSON.stringify(artifact));
}

function report(statuses: [string, string][], graded = statuses.length): Report {
  const lines = statuses.map(([status, got], k) => ({ id: `D${k + 1}`, status, kind: "spec", command: `npx vitest run t${k}.test.ts`, expected: `t${k}.test.ts`, got, line: 10 + k }));
  const verdict = lines.some(l => l.status === "RED" || l.status === "INVALID") ? "DOD_RED" : graded ? "DOD_GREEN" : "DOD_UNPROVEN";
  return { lines, graded, verdict };
}

const RED = report([["GREEN", "exit 0"], ["RED", "exit 1: AssertionError: expected 2 to be 3"]]);
const GREEN = report([["GREEN", "exit 0"]]);

function stopPayload(root: string, overrides: Record<string, unknown> = {}) {
  return { ...(load("stop.json", root) as unknown as Record<string, unknown>), ...overrides };
}

async function stop(root: string, result: Report | Error, overrides: Record<string, unknown> = {}, env = stepKnown(root)) {
  const grade = async () => {
    if (result instanceof Error) throw result;
    return result;
  };
  const { output, record } = await gate(stopPayload(root, overrides), env, { grade });
  return { output: output as { decision: string; reason: string } | null, record: record as GateRecord | null };
}

describe("dod-stop-gate", () => {
  it("blocks on a red DoD with the first red line and its got, and writes the step's DoD file", async () => {
    const root = gitRepo({});
    const { output, record } = await stop(root, RED);
    expect(output?.decision).toBe("block");
    expect(output?.reason).toContain("D2 (line 11) spec: `npx vitest run t1.test.ts` — got: exit 1: AssertionError: expected 2 to be 3");
    expect(output?.reason).toContain("block 1 of 3");
    const file = JSON.parse(readFileSync(join(root, ".anvil-runs/fixture/dod/step-2.json"), "utf8"));
    expect(file.verdict).toBe("DOD_RED");
    expect(file.gate.decision).toBe("block");
    expect(record?.gate.blocks).toBe(1);
  });

  it("blocks three times, then once more with the BLOCKED instruction, then releases on the 5th call", async () => {
    const root = gitRepo({});
    const outputs = [];
    for (let k = 0; k < 5; k++) outputs.push(await stop(root, RED, { stop_hook_active: k > 0 }));
    expect(outputs.slice(0, 3).map(o => o.output?.decision)).toEqual(["block", "block", "block"]);
    expect(outputs[2].output?.reason).toContain("block 3 of 3");
    expect(outputs[3].output?.decision).toBe("block");
    expect(outputs[3].output?.reason).toContain("print `ANVIL_STEP_2_BLOCKED: <the line above, in one line>`");
    expect(outputs[3].output?.reason).toContain("D2 (line 11)");
    expect(outputs[4].output).toBeNull();
    expect(outputs[4].record?.gate.decision).toBe("release");
    const file = JSON.parse(readFileSync(join(root, ".anvil-runs/fixture/dod/step-2.json"), "utf8"));
    expect(file.verdict).toBe("DOD_RED");
    expect(file.gate.decision).toBe("release");
  });

  it("counts bounces per session", async () => {
    const root = gitRepo({});
    for (let k = 0; k < 4; k++) await stop(root, RED);
    const fresh = await stop(root, RED, { session_id: "session-b" });
    expect(fresh.output?.reason).toContain("block 1 of 3");
  });

  it("allows a green DoD and clears the bounce count", async () => {
    const root = gitRepo({});
    await stop(root, RED);
    const green = await stop(root, GREEN);
    expect(green.output).toBeNull();
    expect(green.record?.gate.decision).toBe("allow");
    expect(existsSync(join(root, ".anvil-runs/fixture/dod/step-2.bounces.json"))).toBe(false);
    expect((await stop(root, RED)).output?.reason).toContain("block 1 of 3");
  });

  it("blocks a DONE sentinel over an uncommitted tree, and allows it once committed", async () => {
    const root = gitRepo({});
    writeFileSync(join(root, "untracked.txt"), "x\n");
    seedReview(root);
    const dirty = await stop(root, GREEN);
    expect(dirty.output?.decision).toBe("block");
    expect(dirty.output?.reason).toContain("the tree is not committed");
    expect(dirty.output?.reason).toContain("untracked.txt");
    const notDone = await stop(root, GREEN, { last_assistant_message: "still working" });
    expect(notDone.output).toBeNull();
    rmSync(join(root, "untracked.txt"));
    expect((await stop(root, GREEN)).output).toBeNull();
  });

  it("allows a session that already ended on a BLOCKED sentinel", async () => {
    const root = gitRepo({});
    const { output, record } = await stop(root, RED, { last_assistant_message: "ANVIL_STEP_2_BLOCKED: D2 is red" });
    expect(output).toBeNull();
    expect(record?.gate.note).toContain("BLOCKED sentinel");
  });

  it("treats a step with no static line explicitly: allowed, with a note, never silently green", async () => {
    const root = gitRepo({});
    const { output, record } = await stop(root, report([], 0));
    expect(output).toBeNull();
    expect(record?.gate.note).toBe("Step 2 owns no static DoD line to grade");
  });

  it("blocks when dod-run cannot grade the step", async () => {
    const root = gitRepo({});
    const { output } = await stop(root, new Error("the plan has no Step 2"));
    expect(output?.decision).toBe("block");
    expect(output?.reason).toContain("dod-run could not grade Step 2 of docs/plans/fixture.md: the plan has no Step 2");
  });

  it("allows a plan with no Definition of Done, with a note", async () => {
    const root = gitRepo({ "docs/plans/fixture.md": "# Plan\n\n## Phased steps\n\n### Step 2 — Two\n" });
    const { output, record } = await stop(root, new Error("the plan has no `## Definition of Done` chapter — nothing to grade"));
    expect(output).toBeNull();
    expect(record?.gate.note).toContain("no Definition of Done");
  });

  it("resolves the step from .jig/current-step.json when the environment has none", async () => {
    const root = gitRepo({ ".jig/current-step.json": JSON.stringify({ plan: "docs/plans/fixture.md", step: 2 }) });
    const { output, record } = await stop(root, RED, {}, headless({ CLAUDE_PROJECT_DIR: root }));
    expect(output?.decision).toBe("block");
    expect(record?.gate.source).toBe(".jig/current-step.json");
    expect(existsSync(join(root, ".anvil-runs/fixture/dod/step-2.json"))).toBe(true);
  });

  it("is a no-op without JIG_HEADLESS, and with no step known", async () => {
    const root = gitRepo({});
    const off = await stop(root, RED, {}, asEnv({ CLAUDE_PROJECT_DIR: root, JIG_STEP: "2", JIG_PLAN: "docs/plans/fixture.md" }));
    expect(off).toEqual({ output: null, record: null });
    const unknown = await stop(root, RED, {}, headless({ CLAUDE_PROJECT_DIR: root }));
    expect(unknown).toEqual({ output: null, record: null });
    expect(existsSync(join(root, ".anvil-runs/fixture/dod"))).toBe(false);
  });

  it("reads the last assistant message from the transcript when the payload has none", async () => {
    const root = gitRepo({});
    writeFileSync(join(root, "untracked.txt"), "x\n");
    const transcript = [
      { type: "assistant", message: { content: [{ type: "text", text: "ANVIL_STEP_2_DONE" }] } },
      { type: "user", message: { content: "ok" } },
    ].map(e => JSON.stringify(e)).join("\n");
    writeFileSync(join(root, "transcript.jsonl"), transcript);
    seedReview(root);
    const { output } = await stop(root, GREEN, { last_assistant_message: undefined });
    expect(output?.reason).toContain("the tree is not committed");
  });

  it("resets the count on release, so the same session is graded again", async () => {
    const root = gitRepo({});
    for (let k = 0; k < 5; k++) await stop(root, RED);
    const again = await stop(root, GREEN, { last_assistant_message: "working" });
    expect(again.output).toBeNull();
    expect(again.record?.gate.decision).toBe("allow");
    expect((await stop(root, RED)).output?.reason).toContain("block 1 of 3");
  });

  it("names an UNPROVEN static line instead of a bare verdict", async () => {
    const root = gitRepo({});
    const { output } = await stop(root, { ...report([["UNPROVEN", "all 3 skipped"]]), verdict: "DOD_UNPROVEN" });
    expect(output?.reason).toContain("DoD unproven for Step 2: D1 (line 10) spec: `npx vitest run t0.test.ts` — got: all 3 skipped");
  });

  it("honours only this step's BLOCKED sentinel", async () => {
    const root = gitRepo({});
    expect((await stop(root, RED, { last_assistant_message: "ANVIL_STEP_9_BLOCKED: elsewhere" })).output?.decision).toBe("block");
  });

  it("blocks when the plan's DoD chapter differs from HEAD, by any tool, without grading", async () => {
    const root = gitRepo({});
    const planFile = join(root, "docs/plans/fixture.md");
    writeFileSync(planFile, readFileSync(planFile, "utf8").replace("⇒ `TOOL_OK`", "⇒ `TOOL_MAYBE`"));
    let graded = false;
    const { output, record } = await gate(stopPayload(root), stepKnown(root), { grade: async () => ((graded = true), GREEN) });
    expect(graded).toBe(false);
    expect(output?.reason).toContain("differs from the one committed at HEAD");
    expect(record?.gate.graded).toBe(false);
    writeFileSync(planFile, "# Plan\n\n## Phased steps\n\n### Step 2 — Two\n");
    const gone = await stop(root, new Error("the plan has no `## Definition of Done` chapter — nothing to grade"));
    expect(gone.output?.decision).toBe("block");
  });

  it("still prints the block when the DoD file cannot be written", async () => {
    const root = gitRepo({}, { reviewed: false });
    writeFileSync(join(root, ".anvil-runs"), "not a directory\n");
    const out: string[] = [];
    const errs: string[] = [];
    await gateMain(JSON.stringify(stopPayload(root)), { log: (m: string) => out.push(m), err: (m: string) => errs.push(m) }, stepKnown(root), { grade: async () => RED });
    expect(JSON.parse(out[0]).decision).toBe("block");
    expect(errs.join("\n")).toContain("could not write");
  });

  it("splits the hook's 1200 s budget across the step's command lines", () => {
    expect(lineTimeout(1)).toBe(300);
    expect(lineTimeout(4)).toBe(275);
    expect(lineTimeout(0)).toBe(300);
    expect(lineTimeout(20)).toBe(55);
  });

  it("grades a real plan end to end as a hook process: static lines only, live: never holds the step", () => {
    const plan = `# Plan

## Definition of Done

- [ ] value: \`echo NOPE\` ⇒ \`OK\` — prints OK · step 1
- [ ] live: @ \`e2e/smoke.spec.ts\` — the page loads · step 2
- [ ] spec: \`test -f tool.mjs\` @ \`tool.mjs\` — the tool exists · step 2

## Phased steps

### Step 1 — One
- **Files**: \`a.mjs\` (🟢)
- **Depends on**: none

### Step 2 — Two
- **Files**: \`tool.mjs\` (🟢)
- **Depends on**: Step 1

## Open risks / assumptions
- none

## Residuals
- none

## Autonomous Decisions (taken during unattended implementation)
`;
    const root = gitRepo({ "docs/plans/p.md": plan, "tool.mjs": "\n", "e2e/smoke.spec.ts": "\n" }, { slug: "p" });
    const script = join(JIG, "bin/dod-stop-gate.mjs");
    const { JIG_HEADLESS: _h, JIG_STEP: _s, JIG_PLAN: _p, ...base } = process.env;
    const run = (step: string, viaEval = false) =>
      spawnSync(process.execPath, [script], {
        input: JSON.stringify({ session_id: viaEval ? "e" : "s", cwd: root, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "working" }),
        encoding: "utf8",
        env: viaEval
          ? { ...base, CLAUDE_PROJECT_DIR: root, EVAL_JIG_HEADLESS: "1", EVAL_JIG_STEP: step, EVAL_JIG_PLAN: "docs/plans/p.md" }
          : { ...base, JIG_HEADLESS: "1", CLAUDE_PROJECT_DIR: root, JIG_STEP: step, JIG_PLAN: "docs/plans/p.md" },
      });
    const red = run("1");
    expect(red.status).toBe(0);
    const out = JSON.parse(red.stdout);
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("value: `echo NOPE` — got: NOPE");
    const green = run("2");
    expect(green.status).toBe(0);
    expect(green.stdout).toBe("");
    const file = JSON.parse(readFileSync(join(root, ".anvil-runs/p/dod/step-2.json"), "utf8"));
    expect(file.verdict).toBe("DOD_GREEN");
    expect(file.lines.map((l: { kind: string }) => l.kind)).toEqual(["spec"]);
    const evalRed = run("1", true);
    expect(evalRed.status).toBe(0);
    expect(JSON.parse(evalRed.stdout).decision).toBe("block");
  });
});

describe("hook registration", () => {
  const hooksJson = JSON.parse(readFileSync(join(JIG, "hooks/hooks.json"), "utf8"));
  const settings = JSON.parse(readFileSync(join(HOST, ".claude/settings.json"), "utf8"));
  type Hook = { type: string; command: string; timeout?: number };
  type Group = { matcher?: string; hooks: Hook[] };
  const hooksFor = (src: { hooks: Record<string, Group[]> }, event: string, script: string) =>
    (src.hooks[event] ?? []).flatMap(g => g.hooks.filter(h => h.command.includes(script)).map(h => ({ ...h, matcher: g.matcher })));

  it("registers the done-gate, the guardrail and the version check in plugin form", () => {
    const [stopHook] = hooksFor(hooksJson, "Stop", "dod-stop-gate.mjs");
    expect(stopHook).toMatchObject({ type: "command", timeout: 1200 });
    expect(stopHook.command).toContain("${CLAUDE_PLUGIN_ROOT}/bin/dod-stop-gate.mjs");
    const [pre] = hooksFor(hooksJson, "PreToolUse", "guardrail.mjs");
    for (const tool of ["Bash", "Write", "Edit"]) expect(new RegExp(`^(?:${pre.matcher})$`).test(tool)).toBe(true);
    const [start] = hooksFor(hooksJson, "SessionStart", "preflight.mjs");
    expect(start.matcher).toBe("startup");
    expect(start.command).toContain("--quiet");
    expect(start.command).not.toContain("--probe");
    for (const h of [stopHook, pre, start]) {
      const script = /\$\{CLAUDE_PLUGIN_ROOT\}\/(bin\/[\w-]+\.mjs)/.exec(h.command)![1];
      expect(existsSync(join(JIG, script))).toBe(true);
    }
  });

  it("is vendored into .claude/settings.json", () => {
    expect(mergeSettings(settings, hooksJson.hooks)).toEqual(settings);
    expect(hooksFor(settings, "Stop", "${JIG_HOOK_ROOT:-${CLAUDE_PROJECT_DIR}/jig}/bin/dod-stop-gate.mjs")).toHaveLength(1);
    expect(hooksFor(settings, "PreToolUse", "${JIG_HOOK_ROOT:-${CLAUDE_PROJECT_DIR}/jig}/bin/guardrail.mjs")).toHaveLength(1);
  });

  it("anvil-headless.md leaves completion to the done-gate", () => {
    const md = readFileSync(join(JIG, "commands/anvil-headless.md"), "utf8");
    expect(md).toContain("Whether the step is done is not your judgement: the done-gate decides");
    expect(md).toContain("Never end a turn while a background");
    expect(md).toContain(".jig/fragments/<slug>/s<n>/residuals.md");
    expect(md).not.toMatch(/adversarially reviewed → mark the step\s+`✅ DONE`, commit, and print/);
  });

  it("both anvil commands end review on a quiet clean round and rerun one code-review, not every tier", () => {
    const headless = readFileSync(join(JIG, "commands/anvil-headless.md"), "utf8");
    const attended = readFileSync(join(JIG, "commands/anvil.md"), "utf8");
    const rendered = readFileSync(join(HOST, ".claude/commands/anvil-headless.md"), "utf8");
    for (const md of [headless, attended]) {
      expect(md).toMatch(/A quiet clean round ends review\*\* in a Medium (step|task) with no 🔴 file/);
      expect(md).toMatch(/runs exactly one `code-review` at its default model \(no `model`\s+override\) on the fix: it answers a refusal by any tier, so the tier that refused is not\s+rerun/);
    }
    expect(headless).not.toMatch(/all three `code-review` tiers for a Large step/);
    expect(attended).not.toMatch(/all three tiers for a Large task/);
    for (const md of [headless, rendered]) {
      expect(md).toContain("**Keep logs out of your context.**");
      expect(md).toContain("${TMPDIR:-/tmp}/jig-verify/<slug>/<name>.log");
    }
  });

  it("the vendored commands run from the project root and gate (the one-turn probe cannot prove this)", () => {
    const root = HOST;
    const [payload] = load("deny-workflow-write.json", root).map(p => ({ ...p, cwd: HOST }));
    const pre = hooksFor(settings, "PreToolUse", "guardrail.mjs")[0];
    const res = spawnSync("bash", ["-c", pre.command], { input: JSON.stringify(payload), encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: HOST, JIG_HEADLESS: "1" } });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).hookSpecificOutput.permissionDecisionReason).toContain("[workflow-write]");
    const stopHook = hooksFor(settings, "Stop", "dod-stop-gate.mjs")[0];
    const idle = spawnSync("bash", ["-c", stopHook.command], { input: "{}", encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: HOST, JIG_HEADLESS: "" } });
    expect(idle.status).toBe(0);
    expect(idle.stdout).toBe("");
  });
});
