import { afterAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { ALWAYS_PROTECTED, buildArgv, checkSchema, leakedName, readCharter, readableDir, resolveBin, rowFlags, validate } from "@/jig/bin/session-run.mjs";
import { JIG } from "./paths";

type Json = Record<string, any>;

const BIN = join(JIG, "bin/session-run.mjs");
const FIX = join(JIG, "__tests__/fixtures/session");
const CHARTER = join(FIX, "pm.md");
const SCHEMA = join(FIX, "answer.schema.json");
const PROMPT = join(FIX, "prompt.md");
const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "jig-session-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

let n = 0;
const fresh = () => {
  const dir = join(tmpRoot, `t${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** A stub `claude` that records its argv, cwd and stdin, then prints STUB_OUT and exits STUB_CODE. */
const STUB_JS = join(tmpRoot, "claude-stub.cjs");
writeFileSync(
  STUB_JS,
  `const fs = require("node:fs");
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch (e) { stdin = "<" + e.code + ">"; }
fs.writeFileSync(process.env.STUB_LOG, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin }));
const out = (process.env.STUB_OUT ?? "").repeat(Number(process.env.STUB_REPEAT ?? 1));
process.stdout.write(out, () => process.exit(Number(process.env.STUB_CODE ?? 0)));
`,
);
const STUB_SH = join(tmpRoot, "claude");
writeFileSync(STUB_SH, `#!/usr/bin/env bash\nexec "${process.execPath}" "${STUB_JS}" "$@"\n`);
chmodSync(STUB_SH, 0o755);

/** A stub that leaves a grandchild behind, logs both pids and then sleeps past any timeout the tests give. */
const SLEEPER = join(tmpRoot, "claude-sleeper");
writeFileSync(SLEEPER, `#!/usr/bin/env bash\nsleep 30 &\necho "$$ $!" > "$STUB_LOG"\nexec sleep 30\n`);
chmodSync(SLEEPER, 0o755);

/** A sleeper that ignores SIGTERM, as its exec'd sleep inherits. */
const STUBBORN = join(tmpRoot, "claude-stubborn");
writeFileSync(STUBBORN, `#!/usr/bin/env bash\ntrap '' TERM\necho "$$" > "$STUB_LOG"\nexec sleep 40\n`);
chmodSync(STUBBORN, 0o755);

const ANSWER = { decision: "answer", letter: "B", reasoning: "The policy keeps retries at two." };
const result = (over: Json = {}) =>
  JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 4, total_cost_usd: 0.42, modelUsage: { "claude-fable-5-1": { inputTokens: 10, outputTokens: 5, costUSD: 0.42 } }, permission_denials: [], structured_output: ANSWER, ...over });

const BASE = ["--charter", CHARTER, "--schema", SCHEMA, "--prompt-file", PROMPT, "--add-dir", FIX];

function stubEnv(dir: string, bin: string, out: string, code: number, env: Record<string, string | undefined>) {
  const e: Record<string, string | undefined> = { ...process.env, JIG_CLAUDE_BIN: bin, STUB_LOG: join(dir, "stub.json"), STUB_OUT: out, STUB_CODE: String(code) };
  for (const k of [...ALWAYS_PROTECTED, "CLAUDE_CONFIG_DIR"]) delete e[k];
  return { ...e, ...env };
}

function run(args: string[], { out = "", code = 0, bin = STUB_SH, env = {} as Record<string, string | undefined>, timeout = 30_000 } = {}) {
  const dir = fresh();
  const log = join(dir, "stub.json");
  const res = spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8", env: stubEnv(dir, bin, out, code, env), input: "STDIN-CANARY", timeout });
  const stub = existsSync(log) ? readFileSync(log, "utf8") : null;
  return { ...res, dir, stub };
}
const session = (out: string, opts: { code?: number; env?: Record<string, string>; extra?: string[] } = {}) => {
  const res = run([...BASE, "--ceiling-usd", "2", "--format=json", ...(opts.extra ?? [])], { out, code: opts.code, env: opts.env });
  return { ...res, json: res.stdout.trim() ? (JSON.parse(res.stdout) as Json) : null };
};
const dryArgv = (extra: string[] = []) => JSON.parse(run([...BASE, "--ceiling-usd", "2", "--dry-run", "--format=json", ...extra]).stdout).argv as string[];
/** Whether a process has exited (a zombie waiting for its reaper counts as exited). */
const gone = (pid: number) => {
  for (let i = 0; i < 40; i++) {
    let alive: boolean;
    try {
      alive = !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      try {
        alive = process.platform !== "linux" && process.kill(pid, 0);
      } catch {
        alive = false;
      }
    }
    if (!alive) return true;
    spawnSync("sleep", ["0.05"]);
  }
  return false;
};
const value = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

describe("the confined command line", () => {
  it("names only the read tools and the answer tool, turns hooks off, and caps turns and dollars", () => {
    const argv = dryArgv();
    const prompt = readFileSync(PROMPT, "utf8");
    const charter = readCharter(readFileSync(CHARTER, "utf8"));
    expect(argv).toEqual([
      "-p", prompt,
      "--restricted",
      "--settings", '{"disableAllHooks":true}',
      "--add-dir", realpathSync(FIX),
      "--agents", JSON.stringify({ pm: { description: charter.description, prompt: charter.prompt, tools: ["Read", "Grep", "Glob", "StructuredOutput"], model: "claude-fable-5-1" } }),
      "--agent", "pm",
      "--model", "claude-fable-5-1",
      "--effort", "xhigh",
      "--permission-mode", "dontAsk",
      "--allowedTools", "Read,Grep,Glob",
      "--strict-mcp-config",
      "--json-schema", JSON.stringify(JSON.parse(readFileSync(SCHEMA, "utf8"))),
      "--max-turns", "40",
      "--max-budget-usd", "2",
      "--output-format", "json",
      "--no-session-persistence",
    ]);
    expect(argv).not.toContain("--dangerously-skip-permissions");
    expect(charter.prompt.startsWith("# Product manager (fixture)")).toBe(true);
    expect(charter.prompt).not.toContain("generated from");
  });

  it("starts nothing on a dry run and prints the binary and the working directory", () => {
    const res = run([...BASE, "--ceiling-usd", "2.5", "--dry-run", "--format=json"]);
    expect(res.status).toBe(0);
    expect(res.stub).toBeNull();
    const out = JSON.parse(res.stdout);
    expect(out).toMatchObject({ bin: STUB_SH, cwd: res.dir });
    expect(value(out.argv, "--max-budget-usd")).toBe("2.5");
  });

  it("resolves a relative --add-dir to its real absolute path and passes it once", () => {
    const dir = fresh();
    mkdirSync(join(dir, "pin"));
    const res = spawnSync(process.execPath, [BIN, "--charter", CHARTER, "--schema", SCHEMA, "--prompt-file", PROMPT, "--add-dir", "pin", "--ceiling-usd", "1", "--dry-run", "--format=json"], { cwd: dir, encoding: "utf8" });
    const argv = JSON.parse(res.stdout).argv as string[];
    expect(argv.filter(a => a === "--add-dir")).toHaveLength(1);
    expect(value(argv, "--add-dir")).toBe(join(dir, "pin"));
  });

  it("refuses a second --add-dir, a missing one, and one that holds the filesystem root or the home directory", () => {
    for (const [args, msg] of [
      [[...BASE, "--add-dir", tmpRoot], "--add-dir is given twice"],
      [["--charter", CHARTER, "--schema", SCHEMA, "--prompt-file", PROMPT, "--add-dir", join(tmpRoot, "none")], "does not exist"],
      [["--charter", CHARTER, "--schema", SCHEMA, "--prompt-file", PROMPT, "--add-dir", "/"], "the filesystem root or the home directory"],
      [["--charter", CHARTER, "--schema", SCHEMA, "--prompt-file", PROMPT, "--add-dir", homedir()], "the filesystem root or the home directory"],
      [[...BASE, "--cwd", "/"], "the filesystem root or the home directory"],
    ] as [string[], string][]) {
      const res = run([...args, "--ceiling-usd", "2", "--dry-run"]);
      expect(res.status, args.join(" ")).toBe(2);
      expect(res.stderr).toContain(msg);
    }
  });

  it("refuses a reach into /proc, /sys, /dev, /run, a hidden directory of the home directory or the CLI's config directory", () => {
    const home = fresh();
    mkdirSync(join(home, ".claude"));
    mkdirSync(join(home, "work/repo"), { recursive: true });
    const cfg = fresh();
    mkdirSync(join(cfg, "sub"));
    const env = { HOME: home, CLAUDE_CONFIG_DIR: cfg };
    const system = ["/proc", "/proc/self", "/sys", "/dev", "/run"].filter(d => existsSync(d)).map(d => ["--add-dir", d, "holds or lies in /"] as const);
    for (const [flag, dir, msg] of [
      ...system,
      ["--cwd", "/proc/self", "holds or lies in /proc"],
      ["--add-dir", join(home, ".claude"), "lies in a hidden directory of the home directory"],
      ["--add-dir", home, "holds the filesystem root or the home directory"],
      ["--add-dir", dirname(home), "holds the filesystem root or the home directory"],
      ["--add-dir", cfg, `holds or lies in ${cfg}`],
      ["--add-dir", join(cfg, "sub"), `holds or lies in ${cfg}`],
    ] as const) {
      if (flag === "--cwd" && !existsSync(dir)) continue;
      const args = flag === "--cwd" ? [...BASE, "--cwd", dir] : ["--charter", CHARTER, "--schema", SCHEMA, "--prompt-file", PROMPT, "--add-dir", dir];
      const res = run([...args, "--ceiling-usd", "2", "--dry-run"], { env });
      expect(res.status, `${flag} ${dir}`).toBe(2);
      expect(res.stderr, `${flag} ${dir}`).toContain(msg);
    }
    const ok = run(["--charter", CHARTER, "--schema", SCHEMA, "--prompt-file", PROMPT, "--add-dir", join(home, "work/repo"), "--ceiling-usd", "2", "--dry-run", "--format=json"], { env });
    expect(ok.status, ok.stderr).toBe(0);
    expect(value(JSON.parse(ok.stdout).argv, "--add-dir")).toBe(join(home, "work/repo"));
  });

  it("starts no session without a dollar ceiling, or with one outside (0, 50]", () => {
    const missing = run([...BASE, "--dry-run", "--format=json"]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toMatch(/^session-run: --ceiling-usd is required/);
    expect(missing.stub).toBeNull();
    for (const c of ["0", "51", "-1", "two", "1e1"]) {
      const res = run([...BASE, "--ceiling-usd", c]);
      expect(res.status, c).toBe(2);
      expect(res.stub).toBeNull();
    }
  });

  it("refuses a charter that grants any tool but Read, Grep and Glob, or lacks its caps", () => {
    const text = readFileSync(CHARTER, "utf8");
    const bad = (from: string, to: string) => () => readCharter(text.replace(from, to));
    expect(bad("tools: Read, Grep, Glob", "tools: Read, Grep, Glob, Bash")).toThrow(/may use only Read, Grep, Glob; the charter grants Bash/);
    expect(bad("tools: Read, Grep, Glob", "tools: Read, Write")).toThrow(/grants Write/);
    expect(bad("tools: Read, Grep, Glob", "tools: Read(//etc/**)")).toThrow(/grants Read\(\/\/etc\/\*\*\)/);
    expect(bad("tools: Read, Grep, Glob\n", "")).toThrow(/tools/);
    expect(bad("maxTurns: 40\n", "")).toThrow(/maxTurns/);
    expect(bad("maxTurns: 40", "maxTurns: 0")).toThrow(/maxTurns/);
    expect(bad("effort: xhigh\n", "")).toThrow(/effort/);
    expect(bad("model: claude-fable-5-1", "model: '{{models.plan}}'")).toThrow(/model/);
    expect(bad("name: pm", "name: Pm Role")).toThrow(/name/);
    const dir = fresh();
    writeFileSync(join(dir, "bash.md"), text.replace("tools: Read, Grep, Glob", "tools: Read, Grep, Glob, Bash"));
    const res = run(["--charter", join(dir, "bash.md"), "--schema", SCHEMA, "--prompt-file", PROMPT, "--add-dir", FIX, "--ceiling-usd", "2"]);
    expect(res.status).toBe(2);
    expect(res.stub).toBeNull();
    expect(res.stderr).toContain("the charter grants Bash");
  });

  it("refuses a prompt the CLI would read as a flag or a command, an empty or oversized prompt and a schema outside the subset it validates", () => {
    const dir = fresh();
    writeFileSync(join(dir, "dash.md"), "- a list item first\n");
    writeFileSync(join(dir, "slash.md"), "/review the card\n");
    writeFileSync(join(dir, "word.md"), " doctor\n");
    writeFileSync(join(dir, "empty.md"), "\n");
    writeFileSync(join(dir, "huge.md"), "Answer this. " + "x".repeat(110 * 1024));
    writeFileSync(join(dir, "oneOf.json"), JSON.stringify({ type: "object", properties: { a: { oneOf: [{ type: "string" }] } } }));
    for (const [flag, file, msg] of [
      ["--prompt-file", "dash.md", 'starts with "-"'],
      ["--prompt-file", "slash.md", 'starts with "/"'],
      ["--prompt-file", "word.md", "is one word"],
      ["--prompt-file", "empty.md", "is empty"],
      ["--prompt-file", "huge.md", "the value of -p is over 102400 bytes"],
      ["--schema", "oneOf.json", "keyword oneOf is not supported"],
    ]) {
      const args = BASE.slice();
      args[args.indexOf(flag) + 1] = join(dir, file);
      const res = run([...args, "--ceiling-usd", "2", "--dry-run"]);
      expect(res.status, file).toBe(2);
      expect(res.stderr).toContain(msg);
    }
    expect(() => checkSchema({ type: "array" })).toThrow(/root must be of type object/);
    const prop = (p: Record<string, unknown>) => () => checkSchema({ type: "object", properties: { a: { type: "string", ...p } } });
    expect(prop({ minLength: "abc" })).toThrow(/minLength must be a whole number/);
    expect(prop({ maxLength: null })).toThrow(/maxLength must be a whole number/);
    expect(prop({ maxLength: 1.5 })).toThrow(/maxLength must be a whole number/);
    expect(prop({ minimum: "1" })).toThrow(/minimum must be a number/);
    expect(prop({ enum: [] })).toThrow(/enum must be a non-empty list/);
    expect(prop({ pattern: 5 })).toThrow(/pattern must be a string/);
    expect(prop({ type: 5 })).toThrow(/type must be a name/);
    expect(() => checkSchema({ type: "object", properties: [] })).toThrow(/properties must be an object/);
  });

  it("refuses a --protect that protects nothing, and warns when no session token is protected", () => {
    const unset = run([...BASE, "--ceiling-usd", "2", "--protect", "NOT_SET_ANYWHERE"], { out: result() });
    expect(unset.status).toBe(2);
    expect(unset.stub).toBeNull();
    expect(unset.stderr).toContain("--protect NOT_SET_ANYWHERE names a variable that is unset or holds 8 characters or fewer");
    expect(run([...BASE, "--ceiling-usd", "2", "--protect", "SHORT"], { out: result(), env: { SHORT: "12345678" } }).status).toBe(2);
    const bare = run([...BASE, "--ceiling-usd", "2"], { out: result() });
    expect(bare.status).toBe(0);
    expect(bare.stderr).toContain("so the scrub protects no session token");
    expect(run([...BASE, "--ceiling-usd", "2"], { out: result(), env: { CLAUDE_CODE_OAUTH_TOKEN: "a-long-enough-token" } }).stderr).toBe("");
  });

  it("names its usage errors after itself", () => {
    for (const args of [["--no-such-flag"], [...BASE, "--ceiling-usd"], [...BASE, "--ceiling-usd", "2", "--format=yaml"], [...BASE, "--ceiling-usd", "2", "--step", "x"], [...BASE, "--ceiling-usd", "2", "--protect", "a-b"], [...BASE, "--ceiling-usd", "2", "--timeout-sec", "0"]]) {
      const res = run(args);
      expect(res.status, args.join(" ")).toBe(2);
      expect(res.stderr).toMatch(/^session-run: /);
    }
  });
});

describe("a session", () => {
  it("runs the argv it prints, in --cwd, with stdin closed, and answers OK with a valid structured output", () => {
    const cwd = fresh();
    const res = session(result(), { extra: ["--cwd", cwd] });
    expect(res.status).toBe(0);
    expect(res.json).toMatchObject({ verdict: "OK", reason: "structured output valid", output: ANSWER });
    const stub = JSON.parse(res.stub!);
    expect(stub.argv).toEqual(res.json!.argv);
    expect(stub.argv).toEqual(dryArgv());
    expect(stub.cwd).toBe(cwd);
    expect(stub.stdin).toBe("");
  });

  it("runs in the current directory by default and prints a SESSION line in text", () => {
    const res = run([...BASE, "--ceiling-usd", "2"], { out: result() });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stub!).cwd).toBe(res.dir);
    const lines = res.stdout.trim().split("\n");
    expect(lines.at(-1)).toBe("SESSION: OK — structured output valid");
    expect(JSON.parse(lines.slice(0, -1).join("\n"))).toEqual(ANSWER);
  });

  it.each([
    ["a turn stop, exit 1", result({ subtype: "error_max_turns", is_error: true, structured_output: undefined }), 1, "turn cap reached"],
    ["a budget stop", result({ subtype: "error_max_budget_usd", is_error: true, structured_output: undefined }), 1, "budget ceiling reached (error_max_budget_usd)"],
    ["another stop", result({ subtype: "error_during_execution", is_error: true }), 1, "cli stopped: error_during_execution"],
    ["a CLI error", result({ is_error: true }), 1, "cli error (exit 1)"],
    ["no structured output", result({ structured_output: undefined }), 0, "no structured output"],
    ["a field outside the schema", result({ structured_output: { ...ANSWER, extra: 1 } }), 0, "the structured output does not match the schema: $ holds a field the schema does not name"],
    ["a letter the schema refuses", result({ structured_output: { ...ANSWER, decision: "pick" } }), 0, "the structured output does not match the schema: $.decision is not one of the allowed values"],
    ["reasoning over its cap", result({ structured_output: { ...ANSWER, reasoning: "x".repeat(1001) } }), 0, "the structured output does not match the schema: $.reasoning is longer than 1000"],
    ["stdout that is not JSON", "Error: something broke", 1, "stdout is not JSON"],
    ["a JSON line that is not the result", result({ type: "assistant" }), 0, "stdout is not the CLI's result"],
    ["an is_error that is not false", result({ is_error: "true" }), 0, "cli error (exit 0)"],
    ["no output", "", 3, "no output (exit 3)"],
  ])("is FAILED on %s, with no output", (_, out, code, reason) => {
    const res = session(out, { code });
    expect(res.status).toBe(1);
    expect(res.json).toMatchObject({ verdict: "FAILED", reason, output: null });
  });

  it("reads a result on the last line of stdout", () => {
    const res = session(`a warning line\n${result()}\n`);
    expect(res.json).toMatchObject({ verdict: "OK", output: ANSWER });
  });

  it("reads the verdict from stdout whatever the exit code", () => {
    const res = session(result(), { code: 1 });
    expect(res.status).toBe(0);
    expect(res.json).toMatchObject({ verdict: "OK", output: ANSWER });
  });

  it("is FAILED, and stops the session, when stdout runs past its cap", () => {
    const res = run([...BASE, "--ceiling-usd", "2", "--format=json"], { out: "x".repeat(64 * 1024), env: { STUB_REPEAT: "80" } });
    expect(res.status).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ verdict: "FAILED", reason: `stdout over ${4 * 1024 * 1024} bytes`, output: null });
  });

  it("survives a denial nested too deep to walk recursively, and keeps a long denial input out of the row", () => {
    const deep = "{\"a\":".repeat(10_000) + "1" + "}".repeat(10_000);
    const out = result({ permission_denials: [{ tool_name: "Read", tool_input: "DEEP" }] }).replace('"DEEP"', deep);
    const res = session(out);
    expect(res.status).toBe(0);
    expect(res.json).toMatchObject({ verdict: "OK", row: { permission_denials: [{ tool_name: "Read" }] } });
    const input = res.json!.row.permission_denials[0].tool_input;
    expect(input === null || /^<\d+ characters, omitted>$/.test(input)).toBe(true);
  });

  it("prints the verdict and exits 2 when the row cannot be written", () => {
    const dir = fresh();
    writeFileSync(join(dir, "file"), "");
    const res = session(result(), { extra: ["--row-out", join(dir, "file/row.json")] });
    expect(res.status).toBe(2);
    expect(res.json).toMatchObject({ verdict: "OK", output: ANSWER });
    expect(res.stderr).toContain("session-run: could not write the row to");
  });

  it("looks a bare CLI name up in PATH's absolute entries only", () => {
    expect(resolveBin("claude", { PATH: `.${delimiter}${tmpRoot}` })).toBe(STUB_SH);
    expect(resolveBin("claude", { PATH: "." })).toBeNull();
    expect(resolveBin("claude", { PATH: relative(process.cwd(), tmpRoot) })).toBeNull();
    expect(resolveBin("./x/claude", {})).toBe(join(process.cwd(), "x/claude"));
    const res = run([...BASE, "--ceiling-usd", "2", "--format=json"], { bin: "claude", env: { PATH: "." } });
    expect(res.status).toBe(1);
    expect(res.stub).toBeNull();
    expect(JSON.parse(res.stdout)).toMatchObject({ verdict: "FAILED", reason: "could not start claude: not found on PATH" });
  });

  it("is FAILED when the binary cannot start", () => {
    const res = run([...BASE, "--ceiling-usd", "2", "--format=json"], { bin: join(tmpRoot, "no-such-claude") });
    expect(res.status).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ verdict: "FAILED", reason: "could not start " + join(tmpRoot, "no-such-claude") + ": ENOENT", output: null });
  });

  it("kills a session that runs past --timeout-sec, with its process group, as FAILED timeout", () => {
    const t0 = Date.now();
    const res = run([...BASE, "--ceiling-usd", "2", "--timeout-sec", "1", "--format=json"], { bin: SLEEPER });
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect(res.status).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ verdict: "FAILED", reason: "timeout", output: null, row: { outcome: "FAILED", total_cost_usd: null } });
    const pids = res.stub!.trim().split(" ").map(Number);
    expect(pids).toHaveLength(2);
    for (const pid of pids) expect(gone(pid), String(pid)).toBe(true);
  });

  it("sends SIGKILL 10 s after a SIGTERM the session ignores", () => {
    const t0 = Date.now();
    const res = run([...BASE, "--ceiling-usd", "2", "--timeout-sec", "1", "--format=json"], { bin: STUBBORN, timeout: 40_000 });
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(10_500);
    expect(took).toBeLessThan(25_000);
    expect(JSON.parse(res.stdout)).toMatchObject({ verdict: "FAILED", reason: "timeout" });
    expect(gone(Number(res.stub))).toBe(true);
  }, 45_000);

  it("kills the session's process group when the runner itself is signalled", async () => {
    const dir = fresh();
    const log = join(dir, "stub.json");
    const child = spawn(process.execPath, [BIN, ...BASE, "--ceiling-usd", "2"], { cwd: dir, env: stubEnv(dir, SLEEPER, "", 0, {}), stdio: "ignore" });
    const exited = new Promise<number | null>(resolve => child.on("exit", code => resolve(code)));
    let pids: number[] = [];
    for (let i = 0; i < 200 && pids.length < 2; i++) {
      await new Promise(r => setTimeout(r, 25));
      pids = existsSync(log) ? readFileSync(log, "utf8").trim().split(" ").filter(Boolean).map(Number) : [];
    }
    expect(pids).toHaveLength(2);
    child.kill("SIGTERM");
    expect(await exited).toBe(143);
    for (const pid of pids) expect(gone(pid), String(pid)).toBe(true);
  }, 20_000);
});

describe("the scrub", () => {
  const TOKEN = "sk-ant-oat01-?>~Zq9/x+Yw7~Vu5_Ts3/Rq1Po!Nm8";
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const b64url = (s: string) => b64(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const forms: [string, string][] = [
    ["as is", TOKEN],
    ["reversed", [...TOKEN].reverse().join("")],
    ["base64", b64(TOKEN)],
    ["base64 inside a longer text", b64(`x${TOKEN}y`)],
    ["base64 at the third offset", b64(`ab${TOKEN}`)],
    ["base64url", b64url(TOKEN)],
    ["base64url inside a longer text", b64url(`x${TOKEN}y`)],
    ["hex", Buffer.from(TOKEN).toString("hex")],
    ["upper-case hex", Buffer.from(TOKEN).toString("hex").toUpperCase()],
    ["URL-encoded", encodeURIComponent(TOKEN)],
    ["a 16-character slice", TOKEN.slice(7, 23)],
    ["a 16-character slice in hex", Buffer.from(TOKEN.slice(9, 25)).toString("hex")],
    ["a reversed 16-character slice", [...TOKEN.slice(11, 27)].reverse().join("")],
    ["a JSON-escaped form", [...TOKEN].map(c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join("")],
  ];

  it("covers forms that differ from one another", () => {
    expect(b64(TOKEN)).toMatch(/[+/]/);
    expect(b64url(`x${TOKEN}y`)).toMatch(/[-_]/);
    expect(encodeURIComponent(TOKEN)).not.toBe(TOKEN);
  });

  it.each(forms)("refuses an output holding the token %s, naming the variable and never the value", (_, form) => {
    const out = result({ structured_output: { ...ANSWER, reasoning: `the key is ${form} ok` } }).replace(JSON.stringify(`the key is ${form} ok`), `"the key is ${form} ok"`);
    const res = session(out, { env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } });
    expect(res.status).toBe(1);
    expect(res.json).toMatchObject({ verdict: "REFUSED", reason: "the output holds a form of CLAUDE_CODE_OAUTH_TOKEN", output: null, row: { outcome: "REFUSED" } });
    expect(res.stdout).not.toContain(TOKEN);
    expect(res.stdout).not.toContain(TOKEN.slice(7, 23));
  });

  it("protects ANTHROPIC_API_KEY and every --protect name, and looks everywhere in stdout", () => {
    const key = "api-key-0123456789";
    expect(session(result({ structured_output: { ...ANSWER, reasoning: key } }), { env: { ANTHROPIC_API_KEY: key } }).json).toMatchObject({ verdict: "REFUSED", reason: "the output holds a form of ANTHROPIC_API_KEY" });
    expect(session(result({ result: `text ${key}` }), { env: { OTHER_SECRET: key }, extra: ["--protect", "OTHER_SECRET"] }).json).toMatchObject({ verdict: "REFUSED", reason: "the output holds a form of OTHER_SECRET" });
    expect(session(`not json ${key}`, { env: { ANTHROPIC_API_KEY: key } }).json).toMatchObject({ verdict: "REFUSED" });
    expect(session(result({ structured_output: { ...ANSWER, reasoning: key } }), { env: { OTHER_SECRET: key } }).json).toMatchObject({ verdict: "OK" });
  });

  it("keeps only the tool names of the denials on a refused row", () => {
    const key = "api-key-0123456789";
    const res = session(result({ permission_denials: [{ tool_name: "Read", tool_use_id: "t1", tool_input: { file_path: `/x/${key}` } }] }), { env: { ANTHROPIC_API_KEY: key } });
    expect(res.json).toMatchObject({ verdict: "REFUSED", row: { permission_denials: [{ tool_name: "Read" }] } });
    expect(res.stdout).not.toContain(key);
  });

  it.each([
    ["URL-encoded with lower-case escapes", encodeURIComponent(TOKEN).replace(/%[0-9A-F]{2}/g, m => m.toLowerCase())],
    ["%-escaped byte by byte", [...Buffer.from(TOKEN)].map(b => "%" + b.toString(16).padStart(2, "0")).join("")],
    ["hex with spaces", [...Buffer.from(TOKEN)].map(b => b.toString(16).padStart(2, "0")).join(" ")],
    ["hex as \\x escapes", [...Buffer.from(TOKEN)].map(b => "\\x" + b.toString(16).padStart(2, "0")).join("")],
    ["base64 of each half", `${b64(TOKEN.slice(0, 20))} and ${b64(TOKEN.slice(20))}`],
    ["base64 of a 16-character slice", b64(TOKEN.slice(5, 21))],
    ["base64 wrapped at 10 characters", b64(TOKEN).replace(/(.{10})/g, "$1\n")],
  ])("finds the token %s", (_, form) => {
    expect(leakedName(`before ${form} after`, [["T", TOKEN]])).toBe("T");
  });

  it("finds a short value's base64 at every byte offset", () => {
    const v = "abcdefghij";
    for (const text of [b64(v), b64(`${v} and a tail`), b64(`x${v}y`), b64(`ab${v}`)]) expect(leakedName(`see ${text} here`, [["A", v]]), text).toBe("A");
    expect(leakedName(`see ${b64("x" + "abcdefghi" + "y")} here`, [["A", "abcdefghi"]])).toBe("A");
  });

  it("ignores a protected value of 8 characters or fewer, or an unset one", () => {
    expect(leakedName("abcdefgh here", [["A", "abcdefgh"]])).toBeNull();
    expect(leakedName("abcdefghi here", [["A", "abcdefghi"]])).toBe("A");
    expect(leakedName("x ihgfedcba y", [["A", "abcdefghi"]])).toBe("A");
    expect(leakedName("x YWJjZGVmZ2hp y", [["A", "abcdefghi"]])).toBe("A");
    expect(leakedName("anything", [["A", undefined], ["B", ""]])).toBeNull();
    expect(leakedName(TOKEN.slice(0, 15), [["A", TOKEN]])).toBeNull();
  });
});

describe("the cost row", () => {
  it("goes to --row-out with its fields, its flags holding neither the prompt nor the agents JSON", () => {
    const dir = fresh();
    const rowOut = join(dir, "rows/pm.json");
    const res = session(result({ permission_denials: [{ tool_name: "Read", tool_input: { file_path: "/etc/passwd" } }] }), { extra: ["--row-out", rowOut, "--ref", "anvil/x", "--plan", "x.md", "--step", "2", "--card", "x-s2-abcd1234-1"] });
    expect(res.status).toBe(0);
    const row = JSON.parse(readFileSync(rowOut, "utf8"));
    expect(row).toEqual(res.json!.row);
    expect(Object.keys(row)).toEqual(["schema", "kind", "role", "ref", "plan", "step", "card", "outcome", "reason", "started_at", "ended_at", "wall_s", "total_cost_usd", "num_turns", "modelUsage", "permission_denials", "flags", "cwd"]);
    expect(row.cwd).toBe(res.dir);
    expect(row).toMatchObject({ schema: 1, kind: "session", role: "pm", ref: "anvil/x", plan: "x.md", step: 2, card: "x-s2-abcd1234-1", outcome: "OK", total_cost_usd: 0.42, num_turns: 4, modelUsage: { "claude-fable-5-1": { costUSD: 0.42 } }, permission_denials: [{ tool_name: "Read", tool_input: { file_path: "/etc/passwd" } }] });
    expect(Date.parse(row.ended_at)).toBeGreaterThanOrEqual(Date.parse(row.started_at));
    expect(row.wall_s).toBeGreaterThanOrEqual(0);
    const prompt = readFileSync(PROMPT, "utf8");
    expect(row.flags).toEqual(rowFlags(res.json!.argv));
    expect(row.flags).not.toContain("-p");
    expect(row.flags).not.toContain("--agents");
    expect(row.flags.some((f: string) => f.includes(prompt.slice(0, 20)) || f.includes("Product manager (fixture)"))).toBe(false);
    expect(row.flags).toEqual(expect.arrayContaining(["--restricted", "--allowedTools", "Read,Grep,Glob", "--max-budget-usd", "2", "--max-turns", "40"]));
  });

  it("is written on a failed session too, with null ids when none are given", () => {
    const dir = fresh();
    const rowOut = join(dir, "row.json");
    session("garbage", { code: 1, extra: ["--row-out", rowOut] });
    expect(JSON.parse(readFileSync(rowOut, "utf8"))).toMatchObject({ outcome: "FAILED", reason: "stdout is not JSON", ref: null, plan: null, step: null, card: null, total_cost_usd: null, num_turns: null, modelUsage: null, permission_denials: [] });
  });
});

describe("validate and buildArgv", () => {
  const schema = JSON.parse(readFileSync(SCHEMA, "utf8"));
  it("checks types, enums, required fields, lengths and unknown fields, and names a path, never a value", () => {
    expect(validate(schema, ANSWER)).toBeNull();
    expect(validate(schema, { ...ANSWER, letter: "" })).toBeNull();
    expect(validate(schema, { decision: "answer", letter: "B" })).toBe("$.reasoning is missing");
    expect(validate(schema, { ...ANSWER, letter: 2 })).toBe("$.letter is not string");
    expect(validate(schema, { ...ANSWER, letter: "AB" })).toBe("$.letter is longer than 1");
    expect(validate(schema, { ...ANSWER, reasoning: "" })).toBe("$.reasoning is shorter than 1");
    expect(validate(schema, [ANSWER])).toBe("$ is not object");
    expect(validate({ type: "object", properties: { n: { type: "integer", minimum: 1 }, l: { type: "array", items: { type: "string" }, maxItems: 1 } } }, { n: 0.5, l: [] })).toBe("$.n is not integer");
    expect(validate({ type: "object", properties: { l: { type: "array", items: { type: "string" } } } }, { l: ["a", 1] })).toBe("$.l[1] is not string");
  });

  it("adds StructuredOutput to the agent's tools only, never to the allowed tools", () => {
    const charter = readCharter(readFileSync(CHARTER, "utf8"));
    const argv = buildArgv({ charter: { ...charter, tools: ["Read"] }, schema, prompt: "Q", addDir: "/pin", ceiling: 0.5 });
    expect(JSON.parse(value(argv, "--agents")).pm.tools).toEqual(["Read", "StructuredOutput"]);
    expect(value(argv, "--allowedTools")).toBe("Read");
    expect(value(argv, "--max-budget-usd")).toBe("0.5");
  });
});
