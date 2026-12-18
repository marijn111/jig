import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERDICT_EXIT, checkContract, contractId, judgeRun, main } from "@/jig/bin/live-contract.mjs";
import { JIG } from "./paths";

const KIT = join(JIG, "live/kit.sh");
const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "jig-live-")));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
let n = 0;

/** Runs `script` under `set -euo pipefail` with the kit sourced, as a project's verify.live would. */
function kit(script: string, cwd = tmpRoot) {
  const res = spawnSync("bash", ["-c", `set -euo pipefail\nsource '${KIT}'\n${script}`], { cwd, encoding: "utf8" });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

function repo() {
  const root = join(tmpRoot, `r${++n}`);
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@t");
  git(root, "config", "user.name", "t");
  writeFileSync(join(root, "a.txt"), "one\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  return root;
}

describe("jig/live/kit.sh", { timeout: 60_000 }, () => {
  it("maps each verdict to its exit code, and reads the verdict off the last line, UNVERIFIED when there is none", () => {
    for (const [verdict, code] of Object.entries(VERDICT_EXIT)) expect(kit(`jig_live_verdict_code '${verdict}'`).stdout.trim(), verdict).toBe(String(code));
    expect(kit("jig_live_verdict_code SOMETHING").stdout.trim()).toBe("1");
    expect(kit("jig_live_parse_verdict 'LIVE_VERIFY: PASS(hotswap) — a redeploy'").stdout.trim()).toBe("PASS(hotswap)");
    expect(kit("jig_live_parse_verdict 'deployed fine'").stdout.trim()).toBe("UNVERIFIED");
    expect(kit("jig_live_parse_verdict ''").stdout.trim()).toBe("UNVERIFIED");
    expect(kit("jig_live_parse_verdict 'LIVE_VERIFY:  — no verdict token'").stdout.trim()).toBe("UNVERIFIED");
  });

  it("finishes with the verdict line and the verdict's exit code, which a failing EXIT trap cannot change", () => {
    for (const [verdict, code] of Object.entries(VERDICT_EXIT)) {
      const r = kit(`jig_live_finish '${verdict}' 'the reason'`);
      expect([r.status, r.stdout], verdict).toEqual([code, `LIVE_VERIFY: ${verdict} — the reason\n`]);
      expect(kit(`trap false EXIT\njig_live_finish '${verdict}' 'r'`).status, `${verdict} with a failing trap`).toBe(code);
    }
  });

  it("parses the contract's arguments and refuses anything else with exit 64", () => {
    const show = 'echo "$JIG_LIVE_RAW_ID|$JIG_LIVE_SERVE|$JIG_LIVE_PROFILE|$JIG_LIVE_EVIDENCE_OUT|$JIG_LIVE_TEARDOWN"';
    expect(kit(`jig_live_parse_args --identifier ci12 --serve dev --profile full --evidence-dir /tmp/e\n${show}`).stdout.trim()).toBe("ci12|dev|full|/tmp/e|0");
    expect(kit(`jig_live_parse_args --teardown --identifier ci12\n${show}`).stdout.trim()).toBe("ci12|build|||1");
    for (const bad of ["--serve build", "--identifier", "--identifier ci1 --serve prod", "--identifier ci1 --deploy"]) {
      expect(kit(`jig_live_parse_args ${bad}\necho reached`), bad).toMatchObject({ status: 64, stdout: "" });
    }
  });

  it("accepts only throwaway identifiers, lowercased to [a-z0-9], and shortens a long one with a checksum", () => {
    expect(kit("jig_live_identifier anvil-Fix_Vend").stdout.trim()).toBe("anvilfixvend");
    expect(kit("jig_live_identifier ci1234").stdout.trim()).toBe("ci1234");
    for (const bad of ["devlaptop", "prod", "cix", ""]) expect(kit(`jig_live_identifier '${bad}'`).status, bad).toBe(1);
    const a = kit("jig_live_identifier anvil-checkout-redesign 15").stdout.trim();
    const b = kit("jig_live_identifier anvil-checkout-recovery 15").stdout.trim();
    expect(a).toMatch(/^anvilcheck\d{5}$/);
    expect(a.length).toBe(15);
    expect(a).not.toBe(b);
    expect(kit("jig_live_identifier ci1 10").stdout.trim(), "a short one is left whole").toBe("ci1");
    for (const cap of ["6", "9", "08", "x", "-1"]) expect(kit(`jig_live_identifier anvilfoobarbaz '${cap}'`).status, `cap ${cap}`).toBe(1);
    expect(kit("jig_live_identifier anvilfoobarbaz 010").stdout.trim(), "a leading zero is decimal").toMatch(/^anvil\d{5}$/);
  });

  it("names the served commit, with a hash of the diff when tracked files differ", () => {
    const root = repo();
    const sha = git(root, "rev-parse", "HEAD");
    expect(kit(`jig_live_served_head '${root}'`).stdout.trim()).toBe(sha);
    writeFileSync(join(root, "a.txt"), "two\n");
    expect(kit(`jig_live_served_head '${root}'`).stdout.trim()).toMatch(new RegExp(`^${sha}\\+dirty-[0-9a-f]{12}$`));
    writeFileSync(join(root, "untracked.txt"), "x\n");
    git(root, "checkout", "--", "a.txt");
    expect(kit(`jig_live_served_head '${root}'`).stdout.trim(), "an untracked file is not served").toBe(sha);
  });

  it("opens a <UTC stamp> evidence directory with the head file, and copies it to --evidence-dir once", () => {
    const root = repo();
    const evidence = join(root, ".verify/live/evidence");
    const dir = kit(`jig_live_new_evidence '${evidence}' '${root}'`).stdout.trim();
    expect(dir).toMatch(/\/\d{8}T\d{6}Z$/);
    expect(readFileSync(join(dir, "head"), "utf8").trim()).toBe(git(root, "rev-parse", "HEAD"));
    writeFileSync(join(dir, "results-a.json"), "{}");
    const out = join(root, "out");
    expect(kit(`jig_live_publish_evidence '${dir}' '${out}'`).status).toBe(0);
    expect(readdirSync(out)).toEqual([dir.split("/").pop()]);
    expect(existsSync(join(out, dir.split("/").pop()!, "results-a.json"))).toBe(true);
    writeFileSync(join(dir, "results-b.json"), "{}");
    expect(kit(`jig_live_publish_evidence '${dir}' '${out}'`).status).toBe(0);
    expect(readdirSync(join(out, dir.split("/").pop()!)).sort(), "a second copy replaces the first instead of nesting in it").toEqual(["head", "results-a.json", "results-b.json"]);
    expect(kit(`jig_live_publish_evidence '${dir}' '${evidence}'`).status, "the evidence root itself is left alone").toBe(0);
    const pair = kit(`a="$(jig_live_new_evidence '${evidence}' '${root}')"; b="$(jig_live_new_evidence '${evidence}' '${root}')"; echo "$a"; echo "$b"`).stdout.trim().split("\n");
    expect(pair[0], "two runs in the same second get two directories").not.toBe(pair[1]);
    expect(kit(`jig_live_publish_evidence '${dir}' ''`).status, "no --evidence-dir copies nothing").toBe(0);
    expect(kit("dir=\"$(jig_live_new_evidence /dev/null/evidence .)\" || echo refused").stdout.trim(), "an evidence root it cannot create").toBe("refused");
    mkdirSync(join(root, "not-a-stamp"));
    expect(kit(`jig_live_publish_evidence '${join(root, "not-a-stamp")}' '${out}'`).status).toBe(1);
  });
});

describe("live-contract", { timeout: 60_000 }, () => {
  const head = "a".repeat(40);
  const REPORT = JSON.stringify({ suites: [{ title: "home.spec.ts", specs: [] }], stats: { expected: 1, unexpected: 0 } });
  function evidence(files: Record<string, string>) {
    const dir = join(tmpRoot, `e${++n}`);
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), body);
    }
    return dir;
  }
  const passing = () => evidence({ "20261101T120000Z/head": `${head}\n`, "20261101T120000Z/results-e2e.json": REPORT });

  it("keeps a conforming run, whatever its verdict", () => {
    expect(judgeRun({ stdout: "deploying\nLIVE_VERIFY: PASS — all green\n", code: 0, evidenceDir: passing(), servedHead: head })).toEqual({ verdict: "PASS", problems: [] });
    expect(judgeRun({ stdout: "LIVE_VERIFY: FAIL — 2 tests failed\n", code: 1 })).toEqual({ verdict: "FAIL", problems: [] });
    expect(judgeRun({ stdout: "LIVE_VERIFY: BLOCKED — no quota\n", code: 2 })).toEqual({ verdict: "BLOCKED", problems: [] });
    expect(judgeRun({ stdout: "LIVE_VERIFY: PASS — early\nLIVE_VERIFY: UNVERIFIED — lost the server\n", code: 3 })).toEqual({ verdict: "UNVERIFIED", problems: [] });
  });

  it("breaks on a missing or malformed line, an unknown verdict, a mismatched exit, a kill, or a pass without its evidence", () => {
    const problems = (run: Parameters<typeof judgeRun>[0]) => judgeRun(run).problems.join("\n");
    expect(problems({ stdout: "done\n", code: 0 })).toContain("no `LIVE_VERIFY: <verdict> — <reason>` line");
    expect(problems({ stdout: "LIVE_VERIFY: PASS - ascii dash\n", code: 0 })).toContain("is not `LIVE_VERIFY: <verdict> — <reason>`");
    expect(problems({ stdout: "LIVE_VERIFY: OK — fine\n", code: 0 })).toContain("OK is not a verdict");
    expect(problems({ stdout: "LIVE_VERIFY: FAIL — x\n", code: 0 })).toContain("it exited 0 for FAIL, which exits 1");
    expect(problems({ stdout: "LIVE_VERIFY: FAIL — x\n", code: null })).toContain("killed or ran past its timeout");
    expect(problems({ stdout: "LIVE_VERIFY: PASS — x\n", code: 0, evidenceDir: evidence({}) })).toContain("it copied 0");
    expect(problems({ stdout: "LIVE_VERIFY: PASS — x\n", code: 0, evidenceDir: evidence({ "20261101T120000Z/head": head }) })).toContain("holds no results-*.json");
    expect(problems({ stdout: "LIVE_VERIFY: PASS — x\n", code: 0, evidenceDir: evidence({ "20261101T120000Z/results-a.json": REPORT }) })).toContain("has no head file");
    expect(problems({ stdout: "LIVE_VERIFY: PASS — x\n", code: 0, evidenceDir: evidence({ "20261101T120000Z/results-a.json": REPORT, "20261101T120000Z/head": "main" }) })).toContain("is not <sha> or <sha>+dirty-<hash>");
    expect(problems({ stdout: "LIVE_VERIFY: PASS — x\n", code: 0, evidenceDir: passing(), servedHead: "b".repeat(40) })).toContain(`names ${head}, but the checkout serves`);
    for (const [body, why] of [["{}", "no `suites` array"], ["", "does not parse as JSON"], ["not json", "does not parse as JSON"]]) {
      expect(problems({ stdout: "LIVE_VERIFY: PASS — x\n", code: 0, evidenceDir: evidence({ "20261101T120000Z/head": head, "20261101T120000Z/results-a.json": body }) }), body).toContain(why);
    }
    expect(problems({ stdout: "LIVE_VERIFY: PASS — fine\nLIVE_VERIFY:FAIL — glued\n", code: 1 }), "the gate reads any line starting LIVE_VERIFY:").toContain("is not `LIVE_VERIFY: <verdict> — <reason>`");
  });

  function stub(body: string) {
    const root = repo();
    writeFileSync(join(root, "live.sh"), `#!/usr/bin/env bash\nset -euo pipefail\nsource '${KIT}'\njig_live_parse_args "$@"\n${body}\n`);
    chmodSync(join(root, "live.sh"), 0o755);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "live");
    return root;
  }
  const RECIPE = `ID="$(jig_live_identifier "$JIG_LIVE_RAW_ID")"
if [[ "$JIG_LIVE_TEARDOWN" == 1 ]]; then echo "torn down $ID" >&2; exit 0; fi
dir="$(jig_live_new_evidence "$PWD/.verify/live/evidence" "$PWD")"
echo '${REPORT}' > "$dir/results-e2e.json"
jig_live_publish_evidence "$dir" "$JIG_LIVE_EVIDENCE_OUT"
jig_live_finish PASS "1 spec passed on $ID ($JIG_LIVE_PROFILE)"`;

  it("runs a kit-built script as the live-gate does, with an identifier of its own, and keeps it", async () => {
    const root = stub(RECIPE);
    const r = await checkContract({ root, command: "bash live.sh", profile: "smoke", timeoutS: 60, id: "ci0ktest01" });
    expect(r).toEqual({ ok: true, id: "ci0ktest01", verdict: "PASS", reason: "1 spec passed on ci0ktest01 (smoke)", problems: [], stderrTail: [] });
    expect(contractId()).toMatch(/^ci0k[0-9a-f]{6}$/);
    expect(contractId()).not.toBe(contractId());
  });

  it("breaks a script whose teardown fails or whose head names another commit, and shows its stderr", async () => {
    const failingTeardown = stub(RECIPE.replace("exit 0; fi", "exit 3; fi"));
    expect((await checkContract({ root: failingTeardown, command: "bash live.sh", profile: "p", timeoutS: 60, id: "ci0kx" })).problems.join("\n")).toContain("--teardown --identifier ci0kx` exited 3");
    const wrongHead = stub(RECIPE.replace(`echo '${REPORT}'`, `echo ${"c".repeat(40)} > "$dir/head"\necho '${REPORT}'`));
    const r = await checkContract({ root: wrongHead, command: "bash live.sh", profile: "p", timeoutS: 60 });
    expect(r.problems.join("\n")).toContain("but the checkout serves");
    const noisy = stub('echo "the deploy tool crashed" >&2\nexit 9');
    expect((await checkContract({ root: noisy, command: "bash live.sh", profile: "p", timeoutS: 60 })).stderrTail).toContain("the deploy tool crashed");
  });

  it("kills the whole run at the timeout, then tears down only once it is gone", async () => {
    const root = stub(`if [[ "$JIG_LIVE_TEARDOWN" == 1 ]]; then
  if [[ -e "$PWD/child.pid" ]] && kill -0 "$(cat "$PWD/child.pid")" 2>/dev/null; then echo alive > "$PWD/teardown.saw"; else echo gone > "$PWD/teardown.saw"; fi
  exit 0
fi
sleep 120 &
echo $! > "$PWD/child.pid"
wait`);
    const started = Date.now();
    const r = await checkContract({ root, command: "bash live.sh", profile: "p", timeoutS: 2 });
    expect(Date.now() - started, "the 120 s run was cut short").toBeLessThan(60_000);
    expect(r.problems.join("\n")).toContain("killed or ran past its timeout");
    expect(readFileSync(join(root, "teardown.saw"), "utf8").trim(), "the deploy's own children died before the teardown").toBe("gone");
  });

  it("tears down only once nothing of the run is left, a straggler that ignores SIGTERM included", async () => {
    const root = stub(`if [[ "$JIG_LIVE_TEARDOWN" == 1 ]]; then
  if kill -0 "$(cat "$PWD/straggler.pid")" 2>/dev/null; then echo alive > "$PWD/teardown.saw"; else echo gone > "$PWD/teardown.saw"; fi
  exit 0
fi
( trap '' TERM; exec sleep 40 ) </dev/null >/dev/null 2>&1 &
echo $! > "$PWD/straggler.pid"
jig_live_finish FAIL "left a straggler behind"`);
    const r = await checkContract({ root, command: "bash live.sh", profile: "p", timeoutS: 60 });
    expect(r).toMatchObject({ ok: true, verdict: "FAIL" });
    expect(readFileSync(join(root, "teardown.saw"), "utf8").trim()).toBe("gone");
  });

  it("takes the command and profile from jig.config.json and prints a verdict", async () => {
    const root = stub(RECIPE);
    writeFileSync(join(root, "jig.config.json"), JSON.stringify({ verify: { live: "bash live.sh", liveProfile: "full" } }));
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
    expect(await main(["--root", root, "--format=verdict", "--timeout", "60"], io)).toBe(0);
    expect(out).toEqual(["CONTRACT_OK"]);
    expect(await main(["--root", root, "--command", "echo nothing", "--profile", "p", "--format=verdict", "--timeout", "60"], io)).toBe(1);
    expect(out.at(-1)).toBe("CONTRACT_BROKEN");
    expect(await main(["--root", root, "--command", "bash -c 'case \"$*\" in *--teardown*) exit 0 ;; esac; echo \"LIVE_VERIFY: FAIL — red\"; exit 1' x", "--profile", "p", "--timeout", "60"], io)).toBe(0);
    expect(out.at(-1)).toContain("evidence not checked, it is not a pass");
    expect(await main(["--root", join(tmpRoot, "nowhere"), "--format=verdict"], io)).toBe(2);
    expect(await main(["--bogus"], io)).toBe(2);
  });
});
