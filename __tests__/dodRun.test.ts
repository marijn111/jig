import { afterAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectLines, findEvidence, gradeLive, gradePlan, looselyDone, main, renderMarkdown } from "@/jig/bin/dod-run.mjs";
import { HOST, JIG } from "./paths";

const DOD_RUN = join(JIG, "bin/dod-run.mjs");
const EVIDENCE = join(JIG, "__tests__/fixtures/evidence");
const tmpRoot = mkdtempSync(join(tmpdir(), "dod-run-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

type Line = { id: string; kind: string | null; status: string; command: string | null; expected: string | null; got: string | null; durationMs: number; evidence: string | null; line: number; step: number | null };
type Report = { plan: string | null; step: number | null; lines: Line[]; counts: Record<string, number>; graded: number; verdict: string };

const STEPS = `## Phased steps

### Step 1 — Skeleton ✅ DONE (2026-10-08)
- **Files**: \`tool/cli.mjs\` (🟢)
- **Depends on**: none

### Step 2 — Parser
- **Files**: \`tool/parse.mjs\` (🟢)
- **Depends on**: Step 1
- **Attended follow-up**: A1

## Attended follow-up (human)

### A1 — Read the output
- **Verifies**: Step 2

## Open risks / assumptions
- none

## Residuals
- none

## Autonomous Decisions (taken during unattended implementation)
`;

const EVERY_KIND = [
  "- [ ] presence: `test -f tool/cli.mjs` — the tool exists · step 1",
  "- [ ] value: `bash tool/cli.sh` ⇒ `TOOL_OK` — the tool prints its verdict · step 1",
  "- [ ] spec: `bash tool/check.sh tool/parse.test.sh` @ `tool/parse.test.sh` — parsing is pinned · step 2",
  "- [ ] regression: `bash tool/check.sh` — the suite stays green · step 2",
  "- [ ] live: @ `e2e/smoke.spec.ts` — the login page still loads · step 2",
  "- [ ] human: A1 — a person reads the output once",
];

let seq = 0;
function makeRepo(dodLines: string[], { steps = STEPS }: { steps?: string } = {}) {
  const root = join(tmpRoot, `repo-${++seq}`);
  mkdirSync(join(root, "tool"), { recursive: true });
  writeFileSync(join(root, "jig.config.json"), "{}\n");
  writeFileSync(join(root, "tool/cli.mjs"), "\n");
  writeFileSync(join(root, "tool/cli.sh"), "echo 'npm noise on the first line'\necho TOOL_OK\n");
  writeFileSync(join(root, "tool/check.sh"), "echo checked \"$@\"\n");
  writeFileSync(join(root, "tool/parse.test.sh"), "\n");
  const plan = `# Plan\n\n## Definition of Done\n\n${dodLines.join("\n")}\n\n${steps}`;
  writeFileSync(join(root, "plan.md"), plan);
  return { root, plan };
}

function grade(dodLines: string[], opts: Record<string, unknown> = {}) {
  const { root, plan } = makeRepo(dodLines);
  return gradePlan(plan, { root, evidenceDir: EVIDENCE, ...opts }) as Promise<Report>;
}

function cli(args: string[], cwd: string) {
  const res = spawnSync(process.execPath, [DOD_RUN, ...args], { cwd, encoding: "utf8" });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

const HAS_SETSID = spawnSync("bash", ["-c", "command -v setsid"]).status === 0;
const statuses = (r: Report) => r.lines.map(l => `${l.kind}:${l.status}`);

describe("dod-run grading", () => {
  it("grades --done-from's done steps too, and refuses it without --done-only", () => {
    const { root } = makeRepo(["- [ ] value: `bash tool/cli.sh` ⇒ `TOOL_OK` — the tool prints its verdict · step 2"]);
    writeFileSync(join(root, "other.md"), `# Plan\n\n## Definition of Done\n\n${STEPS.replace("### Step 2 — Parser", "### Step 2 — Parser ✅ DONE (2026-10-08)")}`);
    const alone = cli(["plan.md", "--done-only", "--kinds", "value", "--format=verdict"], root);
    expect(alone.stdout.trim()).toBe("DOD_UNPROVEN");
    const joined = cli(["plan.md", "--done-only", "--done-from", "other.md", "--kinds", "value", "--format=verdict"], root);
    expect(joined.status).toBe(0);
    expect(joined.stdout.trim()).toBe("DOD_GREEN");
    writeFileSync(join(root, "loose.md"), STEPS.replace("### Step 2 — Parser", "### Step 2 - Parser ✅ DONE (2026-10-08)"));
    expect(cli(["plan.md", "--done-only", "--done-from", "loose.md", "--kinds", "value", "--format=verdict"], root).stdout.trim()).toBe("DOD_GREEN");
    expect(cli(["plan.md", "--done-from", "other.md"], root).status).toBe(2);
    writeFileSync(join(root, "own.md"), `# Plan\n\n## Definition of Done\n\n- [ ] value: \`echo NOPE\` ⇒ \`TOOL_OK\` — red · step 2\n\n${STEPS.replace("### Step 2 — Parser", "### Step 2 - Parser ✅ DONE (2026-10-08)")}`);
    expect(cli(["own.md", "--done-only", "--format=verdict"], root).stdout.trim()).toBe("DOD_RED");
    expect(cli(["plan.md", "--done-only", "--done-from", "nope.md", "--format=verdict"], root).stdout.trim()).toBe("DOD_ERROR");
  });

  it("grades a fixture plan with one line of each kind against fixture evidence", async () => {
    const r = await grade(EVERY_KIND);
    expect(statuses(r)).toEqual(["presence:INFO", "value:GREEN", "spec:GREEN", "regression:GREEN", "live:GREEN", "human:ATTENDED"]);
    expect(r.verdict).toBe("DOD_GREEN");
    expect(r.graded).toBe(4);
    expect(r.counts).toMatchObject({ GREEN: 4, INFO: 1, ATTENDED: 1, RED: 0 });
    const value = r.lines[1];
    expect(Object.keys(value)).toEqual(expect.arrayContaining(["id", "kind", "status", "command", "expected", "got", "durationMs", "evidence"]));
    expect(value).toMatchObject({ id: "D2", command: "bash tool/cli.sh", expected: "TOOL_OK", got: "TOOL_OK", step: 1 });
    expect(value.evidence).toMatch(/^exit 0\nstdout: npm noise/);
    expect(r.lines[4]).toMatchObject({ command: null, expected: "e2e/smoke.spec.ts", got: "2 passed" });
    expect(r.lines[4].evidence).toMatch(/20261008T120000Z\/results-unauthenticated\.json$/);
    expect(r.lines[5]).toMatchObject({ command: null, expected: "A1", step: null });
  });

  it("compares the last non-empty stdout line with colour codes stripped", async () => {
    const r = await grade(["- [ ] value: `printf '\\033[32mTOOL_OK\\033[0m\\n\\n'` ⇒ `TOOL_OK` — coloured verdict · step 1"]);
    expect(r.lines[0]).toMatchObject({ status: "GREEN", got: "TOOL_OK" });
  });

  it("prints the first 120 chars of got on a value: mismatch", async () => {
    const long = "y".repeat(200);
    const r = await grade([`- [ ] value: \`echo ${long}\` ⇒ \`TOOL_OK\` — prints the verdict · step 1`]);
    expect(r.lines[0].status).toBe("RED");
    expect(r.lines[0].got).toBe("y".repeat(120));
    expect(r.verdict).toBe("DOD_RED");
  });

  it("reports a whole-tree verb on a value: or spec: line as INVALID without running it", async () => {
    const ran: string[] = [];
    const run = async (command: string) => {
      ran.push(command);
      return { code: 0, signal: null, stdout: "ok\n", stderr: "", timedOut: false, error: null, durationMs: 1 };
    };
    const r = await grade(
      [
        "- [ ] value: `npm run build && echo BUILT` ⇒ `BUILT` — it builds · step 1",
        "- [ ] spec: `npx vitest run` @ `tool/parse.test.sh` — everything passes · step 2",
        "- [ ] regression: `npx vitest run` — whole-tree is fine for a regression · step 2",
      ],
      { run },
    );
    expect(statuses(r)).toEqual(["value:INVALID", "spec:INVALID", "regression:GREEN"]);
    expect(r.lines[0].got).toMatch(/whole-tree verb `npm run build`/);
    expect(ran).toEqual(["npx vitest run"]);
    expect(r.verdict).toBe("DOD_RED");
  });

  it("reports a DoD item off the grammar as INVALID instead of skipping it", async () => {
    const r = await grade([...EVERY_KIND.slice(1, 2), "- [ ] value: `echo hi` — no literal · step 1", "- [ ] check: `true` — unknown kind · step 2"]);
    expect(statuses(r)).toEqual(["value:GREEN", "value:INVALID", "null:INVALID"]);
    expect(r.lines[1].got).toMatch(/needs `⇒`/);
    expect(r.verdict).toBe("DOD_RED");
  });

  it("requires a spec: path to exist as well as the command to pass", async () => {
    const r = await grade(["- [ ] spec: `true tool/missing.test.sh` @ `tool/missing.test.sh` — pinned · step 2"]);
    expect(r.lines[0]).toMatchObject({ status: "RED", got: "missing tool/missing.test.sh" });
  });

  it("fails a spec: or regression: line on a non-zero exit, and runs under pipefail", async () => {
    const r = await grade([
      "- [ ] spec: `bash tool/parse.test.sh && echo boom >&2 && exit 4` @ `tool/parse.test.sh` — pinned · step 2",
      "- [ ] regression: `false | cat` — pipefail sees the first command · step 2",
      "- [ ] regression: `echo DIFFERENT` ⇒ `SAME` — a regression literal is compared · step 2",
      "- [ ] regression: `echo SAME` ⇒ `SAME` — and can pass · step 2",
    ]);
    expect(statuses(r)).toEqual(["spec:RED", "regression:RED", "regression:RED", "regression:GREEN"]);
    expect(r.lines[0].got).toBe("exit 4: boom");
    expect(r.lines[1].got).toBe("exit 1");
    expect(r.lines[2].got).toBe("DIFFERENT");
  });

  it("records presence: lines as INFO whatever they return, and never counts them toward done", async () => {
    const r = await grade(["- [ ] presence: `test -f tool/nope.md` — absent · step 1"]);
    expect(r.lines[0]).toMatchObject({ status: "INFO", got: "exit 1" });
    expect(r.graded).toBe(0);
    expect(r.verdict).toBe("DOD_UNPROVEN");
  });

  it("kills a line at the timeout, children included", async () => {
    const marker = join(tmpRoot, `late-${Date.now()}`);
    const started = Date.now();
    const r = await grade([`- [ ] regression: \`(sleep 3; touch ${marker}) & sleep 30\` — hangs · step 1`], { timeoutS: 1 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.lines[0]).toMatchObject({ status: "RED", got: "timed out after 1 s" });
    await new Promise(res => setTimeout(res, 3500));
    expect(spawnSync("test", ["-e", marker]).status).toBe(1);
  }, 20_000);
});

describe("dod-run process handling", () => {
  it("resolves once bash exits, even when a background child still holds the output pipe", async () => {
    const started = Date.now();
    const r = await grade(["- [ ] value: `sleep 30 & echo TOOL_OK` ⇒ `TOOL_OK` — a stray child · step 1"], { timeoutS: 20 });
    expect(r.lines[0]).toMatchObject({ status: "GREEN", got: "TOOL_OK" });
    expect(Date.now() - started).toBeLessThan(8_000);
  }, 20_000);

  it.skipIf(!HAS_SETSID)("does not wait for a child that left the process group", async () => {
    const started = Date.now();
    const r = await grade(["- [ ] value: `setsid sleep 6 & sleep 0.3; echo TOOL_OK` ⇒ `TOOL_OK` — an escaped child · step 1"], { timeoutS: 20 });
    expect(r.lines[0].status).toBe("GREEN");
    expect(Date.now() - started).toBeLessThan(5_500);
  }, 20_000);

  it.skipIf(!HAS_SETSID)("does not report a timeout for a command that exited before it", async () => {
    const r = await grade(["- [ ] value: `setsid sleep 4 & sleep 0.3; echo TOOL_OK` ⇒ `TOOL_OK` — exits inside the grace · step 1"], { timeoutS: 1 });
    expect(r.lines[0]).toMatchObject({ status: "GREEN", got: "TOOL_OK" });
  }, 20_000);

  it("shows stderr as got when a value: command crashes without printing", async () => {
    const r = await grade(["- [ ] value: `echo boom >&2; exit 3` ⇒ `TOOL_OK` — crashes · step 1"]);
    expect(r.lines[0]).toMatchObject({ status: "RED", got: "exit 3: boom" });
  });

  it("splits progress output on a bare carriage return", async () => {
    const r = await grade(["- [ ] value: `printf '50%%\\rTOOL_OK\\n'` ⇒ `TOOL_OK` — a progress bar · step 1"]);
    expect(r.lines[0]).toMatchObject({ status: "GREEN" });
  });

  it("kills the running command's process group when dod-run is terminated", async () => {
    const tag = `${20 + (Date.now() % 1000) / 1000}`;
    const { root } = makeRepo([`- [ ] regression: \`sleep ${tag}\` — long · step 1`]);
    const child = spawn(process.execPath, [DOD_RUN, "plan.md", "--format=verdict"], { cwd: root, stdio: "ignore" });
    for (let i = 0; i < 50 && spawnSync("pgrep", ["-f", `sleep ${tag}`]).status !== 0; i++) await new Promise(res => setTimeout(res, 100));
    expect(spawnSync("pgrep", ["-f", `sleep ${tag}`]).status).toBe(0);
    const code = await new Promise(res => {
      child.on("exit", (c, sig) => res(c ?? sig));
      child.kill("SIGTERM");
    });
    expect(code).toBe(143);
    await new Promise(res => setTimeout(res, 200));
    expect(spawnSync("pgrep", ["-f", `sleep ${tag}`]).status).toBe(1);
  }, 20_000);
});

describe("dod-run live: evidence", () => {
  const live = (p: string) => ({ kind: "live", path: p, why: "x", step: 1, line: 1 });

  it("reads the newest stamp directory, never an older run", () => {
    const evidence = findEvidence(EVIDENCE);
    expect(evidence?.dir).toBe(join(EVIDENCE, "20261008T120000Z"));
    expect(evidence?.files.map(f => f.slice(evidence.dir.length + 1))).toEqual(["results-authenticated.json", "results-unauthenticated.json"]);
  });

  it("is UNPROVEN when the newest run wrote no results, even if an older run did", () => {
    const evidence = findEvidence(join(EVIDENCE, "interrupted"));
    expect(evidence?.files).toEqual([]);
    expect(gradeLive(live("e2e/smoke.spec.ts"), evidence, { root: HOST })).toMatchObject({ status: "UNPROVEN", got: "the newest live-gate run wrote no results" });
  });

  it("is UNPROVEN when the evidence directory is missing", () => {
    expect(findEvidence(join(tmpRoot, "no-such-dir"))).toBeNull();
    expect(gradeLive(live("e2e/smoke.spec.ts"), null, { root: HOST })).toMatchObject({ status: "UNPROVEN", got: "no live-gate evidence" });
  });

  it("skips a dangling results-*.json symlink instead of failing the run", () => {
    const dir = join(tmpRoot, "dangling");
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(dir, "gone.json"), join(dir, "results-gone.json"));
    expect(findEvidence(dir)).toBeNull();
  });

  it("accepts results-*.json directly in the evidence directory", () => {
    expect(findEvidence(join(EVIDENCE, "20261008T120000Z"))?.files).toHaveLength(2);
  });

  describe("the commit the evidence was served from", () => {
    const stamped = (head: string) => {
      const dir = join(tmpRoot, `stamped-${head.length}-${head.slice(0, 4)}`, "20261008T120000Z");
      mkdirSync(dir, { recursive: true });
      for (const f of ["results-authenticated.json", "results-unauthenticated.json"]) copyFileSync(join(EVIDENCE, "20261008T120000Z", f), join(dir, f));
      writeFileSync(join(dir, "head"), `${head}\n`);
      return join(dir, "..");
    };
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const other = "fedcba9876543210fedcba9876543210fedcba98";

    it("reads the head file beside the newest results", () => {
      expect(findEvidence(stamped(sha))?.head).toBe(sha);
      expect(findEvidence(EVIDENCE)?.head).toBeNull();
    });

    it("grades evidence served from the graded commit", () => {
      expect(gradeLive(live("e2e/smoke.spec.ts"), findEvidence(stamped(sha)), { root: HOST, head: sha })).toMatchObject({ status: "GREEN", got: "2 passed" });
    });

    it.each([
      ["another commit", other, `the live-gate evidence is for ${other.slice(0, 12)}, not ${sha.slice(0, 12)}`],
      ["a modified tree", `${sha}+dirty-abcdef012345`, `the live-gate evidence is for ${sha.slice(0, 12)}+dirty-abcdef012345, not ${sha.slice(0, 12)}`],
    ])("is UNPROVEN for evidence served from %s", (_label, served, got) => {
      expect(gradeLive(live("e2e/auth-errors.spec.ts"), findEvidence(stamped(served)), { root: HOST, head: sha })).toMatchObject({ status: "UNPROVEN", got });
    });

    it("is UNPROVEN for stamped evidence when the graded tree has no commit", () => {
      expect(gradeLive(live("e2e/smoke.spec.ts"), findEvidence(stamped(sha)), { root: HOST, head: null })).toMatchObject({ status: "UNPROVEN", got: `the live-gate evidence is for ${sha.slice(0, 12)}, not this tree` });
    });

    it("binds evidence to the graded checkout's commit, and to its modified state", async () => {
      const { root, plan } = makeRepo([EVERY_KIND[4]]);
      const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).stdout.trim();
      git("init", "-q", "-b", "main");
      git("add", "-A");
      git("commit", "-qm", "base");
      const head = git("rev-parse", "HEAD");
      const live = async (evidenceDir: string) => statuses((await gradePlan(plan, { root, evidenceDir })) as Report);
      const unstamped = (await gradePlan(plan, { root, evidenceDir: EVIDENCE })) as Report;
      expect(unstamped.lines[0]).toMatchObject({ status: "UNPROVEN", got: "the live-gate evidence names no commit (no head file)" });
      expect(await live(stamped(head))).toEqual(["live:GREEN"]);
      writeFileSync(join(root, "tool/cli.sh"), "echo edited\n");
      expect(await live(stamped(head))).toEqual(["live:UNPROVEN"]);
      const diff = spawnSync("git", ["diff", "HEAD", "--binary"], { cwd: root }).stdout;
      const hash = spawnSync("git", ["hash-object", "--stdin"], { cwd: root, input: diff, encoding: "utf8" }).stdout.trim().slice(0, 12);
      expect(await live(stamped(`${head}+dirty-${hash}`))).toEqual(["live:GREEN"]);
      writeFileSync(join(root, "tool/cli.sh"), "echo edited differently\n");
      expect(await live(stamped(`${head}+dirty-${hash}`))).toEqual(["live:UNPROVEN"]);
    });

    it("reports the evidence's commit in the JSON", async () => {
      const r = (await grade(EVERY_KIND, { kinds: ["live"], evidenceDir: stamped(other) })) as Report & { evidenceHead: string | null };
      expect(r.evidenceHead).toBe(other);
      expect(statuses(r)).toEqual(["live:UNPROVEN"]);
    });
  });

  it.each([
    ["e2e/smoke.spec.ts", "GREEN", "2 passed"],
    ["e2e/authenticated/dashboard.spec.ts", "GREEN", "1 passed"],
    ["e2e/auth-errors.spec.ts", "RED", "1 of 1 failed: wrong password shows an error"],
    ["e2e/authenticated/index-sets.spec.ts", "UNPROVEN", "all 1 skipped"],
    ["e2e/authenticated/smoke.spec.ts", "UNPROVEN", "e2e/authenticated/smoke.spec.ts did not run"],
    ["e2e/authenticated/brand-products.spec.ts", "UNPROVEN", "e2e/authenticated/brand-products.spec.ts did not run"],
  ])("%s grades %s", (spec, status, got) => {
    expect(gradeLive(live(spec), findEvidence(EVIDENCE), { root: HOST })).toMatchObject({ status, got });
  });
});

describe("dod-run selection", () => {
  it("--step N grades only that step's lines", async () => {
    const r = await grade(EVERY_KIND, { step: 1 });
    expect(r.lines.map(l => l.id)).toEqual(["D1", "D2"]);
    expect(r.step).toBe(1);
    expect(r.verdict).toBe("DOD_GREEN");
  });

  it("--step N refuses a step the plan does not have", async () => {
    await expect(grade(EVERY_KIND, { step: 9 })).rejects.toThrow(/no Step 9/);
  });

  it("--done-only grades done steps plus presence: and human: lines, and lists the rest as PENDING", async () => {
    const r = await grade([...EVERY_KIND, "- [ ] presence: `test -f tool/parse.mjs` — not built yet · step 2"], { doneOnly: true });
    expect(statuses(r)).toEqual(["presence:INFO", "value:GREEN", "spec:PENDING", "regression:PENDING", "live:PENDING", "human:ATTENDED", "presence:INFO"]);
    expect(r.verdict).toBe("DOD_GREEN");
  });

  it("--kinds filters by kind, but never hides an item whose kind cannot be read", async () => {
    const r = await grade(EVERY_KIND, { kinds: ["live", "human"] });
    expect(statuses(r)).toEqual(["live:GREEN", "human:ATTENDED"]);
    const typo = await grade([...EVERY_KIND.slice(4, 5), "- [ ] lve: @ `e2e/smoke.spec.ts` — typo · step 2"], { kinds: ["live"] });
    expect(statuses(typo)).toEqual(["live:GREEN", "null:INVALID"]);
    expect(typo.verdict).toBe("DOD_RED");
  });

  it("--done-only still reports a contract error on a pending step", async () => {
    const r = await grade([...EVERY_KIND.slice(1, 2), "- [ ] spec: `npx vitest run` @ `tool/parse.test.sh` — whole tree · step 2"], { doneOnly: true });
    expect(statuses(r)).toEqual(["value:GREEN", "spec:INVALID"]);
  });

  it("is UNPROVEN when a live: line has no evidence, and when nothing in the selection is gradable", async () => {
    expect((await grade(EVERY_KIND, { evidenceDir: join(tmpRoot, "none") })).verdict).toBe("DOD_UNPROVEN");
    expect((await grade(EVERY_KIND, { kinds: ["human"] })).verdict).toBe("DOD_UNPROVEN");
  });

  it("refuses a plan with no Definition of Done chapter", async () => {
    await expect(gradePlan(`# Plan\n\n${STEPS}`, { root: tmpRoot })).rejects.toThrow(/no `## Definition of Done`/);
  });

  it("refuses a plan whose only Definition of Done heading is inside a code fence", async () => {
    const fenced = `# Plan\n\n\`\`\`markdown\n## Definition of Done\n\n${EVERY_KIND[1]}\n\`\`\`\n\n${STEPS}`;
    const { root } = makeRepo([]);
    writeFileSync(join(root, "plan.md"), fenced);
    expect(() => collectLines(fenced, { root })).toThrow("the plan's only `## Definition of Done` heading is inside a code fence");
    const r = cli(["plan.md", "--format=verdict"], root);
    expect(r).toMatchObject({ status: 2, stdout: "DOD_ERROR\n" });
    expect(r.stderr).toContain("the plan's only `## Definition of Done` heading is inside a code fence");
    expect(r.stderr).not.toContain("has no `## Definition of Done` chapter");

    const unclosed = `# Plan\n\n\`\`\`\n## Definition of Done\n\n${EVERY_KIND[1]}\n\n${STEPS}`;
    expect(() => collectLines(unclosed, { root })).toThrow(/inside a code fence/);
    const both = `# Plan\n\n\`\`\`markdown\n## Definition of Done\n\`\`\`\n\n## Definition of Done\n\n${EVERY_KIND[1]}\n\n${STEPS}`;
    expect(collectLines(both, { root }).hasDod).toBe(true);
    expect((await gradePlan(both, { root })).verdict).toBe("DOD_GREEN");
  });

  it("reads every spelling of a DONE stamp", async () => {
    const headings = [
      "### Step 1 — Skeleton ✅ DONE (2026-10-08)",
      "### Step 2 — Parser ✅DONE",
      "### Step 3 — Output ✅ **DONE**",
      "### Step 4 — Flags ✅**DONE** (2026-10-09)",
      "### Step 5 - Docs ✅ DONE (2026-10-10)",
      "### Step 6 — Pending",
      "### Step 7 — Pending ✅ done",
      "```\n### Step 8 — Example ✅ DONE (2026-10-11)\n```",
    ];
    expect(looselyDone(headings.join("\n\n"))).toEqual([1, 2, 3, 4, 5, 8]);

    const { root } = makeRepo([]);
    const red = ["- [ ] value: `echo NOPE` ⇒ `TOOL_OK` — prints the verdict · step 2"];
    for (const stamp of ["✅DONE", "✅ **DONE**"]) {
      const plan = `# Plan\n\n## Definition of Done\n\n${red[0]}\n\n${STEPS.replace("### Step 2 — Parser", `### Step 2 — Parser ${stamp}`)}`;
      const r = (await gradePlan(plan, { root, doneOnly: true })) as Report;
      expect(statuses(r)).toEqual(["value:RED"]);
    }
  });
});

describe("dod-run output", () => {
  it("renders the markdown table the PR body embeds, pipes escaped", async () => {
    const r = await grade([...EVERY_KIND.slice(0, 2), "- [ ] regression: `echo a | cat` — piped · step 1", EVERY_KIND[4]]);
    const md = renderMarkdown(r);
    expect(md).toMatch(/^\*\*Definition of Done: DOD_GREEN\*\*\n\n\| # \| Step \| Kind \| Status \| Check \| Expected \| Got \|/);
    expect(md).toContain("| D2 | 1 | value | ✅ GREEN | `bash tool/cli.sh` | `TOOL_OK` | `TOOL_OK` |");
    expect(md).toContain("`echo a \\| cat`");
    expect(md).toMatch(/\n3 GREEN · 1 INFO, live evidence `\/.*\/20261008T120000Z`$/);
    expect(renderMarkdown({ ...r, lines: [{ ...r.lines[0], command: "echo `date`" }] })).toContain("| `` echo `date` `` |");
    expect(renderMarkdown({ ...r, lines: [{ ...r.lines[0], command: "a `` b" }] })).toContain("| ``` a `` b ``` |");
  });

  it("exits 0 green, 1 red, 3 unproven and 2 on a usage error", () => {
    const green = makeRepo(EVERY_KIND.slice(0, 4));
    const ok = cli(["plan.md", "--format=verdict"], green.root);
    expect(ok).toMatchObject({ status: 0, stdout: "DOD_GREEN\n" });

    const red = makeRepo(["- [ ] value: `echo NOPE` ⇒ `TOOL_OK` — prints the verdict · step 1"]);
    const bad = cli(["plan.md", "--format=verdict"], red.root);
    expect(bad).toMatchObject({ status: 1, stdout: "DOD_RED\n" });
    expect(bad.stderr).toMatch(/plan\.md:5: \[RED\] value: echo NOPE — got: NOPE/);

    const unproven = makeRepo(EVERY_KIND.slice(4, 5));
    expect(cli(["plan.md", "--format=verdict", "--evidence-dir", join(tmpRoot, "none")], unproven.root)).toMatchObject({ status: 3, stdout: "DOD_UNPROVEN\n" });

    expect(cli(["plan.md", "--step", "1", "--done-only"], green.root).status).toBe(2);
    expect(cli(["plan.md", "--kinds", "value,bogus"], green.root).status).toBe(2);
    expect(cli(["plan.md", "--done-only=yes"], green.root).status).toBe(2);
    expect(cli(["missing.md", "--format=verdict"], green.root)).toMatchObject({ status: 2, stdout: "DOD_ERROR\n" });
  });

  it("emits JSON with the plan, step and verdict, and evidence-dir from the default location", async () => {
    const { root } = makeRepo(EVERY_KIND.slice(0, 2));
    const logs: string[] = [];
    const code = await main([join(root, "plan.md"), "--root", root, "--step", "1", "--format=json"], { log: (s: string) => logs.push(s), err: () => {} });
    const report = JSON.parse(logs.join("\n"));
    expect(code).toBe(0);
    expect(report).toMatchObject({ plan: join(root, "plan.md"), step: 1, verdict: "DOD_GREEN", evidenceDir: null });
  });
});
