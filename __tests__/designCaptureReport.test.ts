import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flattenReason, imageJobs } from "@/jig/bin/design-round.mjs";
import { renderWorkflow } from "@/jig/bin/sync-jig.mjs";
import { JIG, hostConfig, loadWorkflow } from "./paths";

const yaml = createRequire(import.meta.url)("js-yaml") as { load(text: string): unknown };
type Step = { name?: string; run?: string; if?: string; env?: Record<string, string>; uses?: string; with?: Record<string, unknown>; "continue-on-error"?: boolean; "timeout-minutes"?: number };
type Job = { needs?: string[]; if?: string; permissions?: Record<string, string>; outputs?: Record<string, string>; steps: Step[] };
const wf = loadWorkflow<{ jobs: Record<string, Job> }>("anvil-graph.yml");
const STEP = "Put the capture's screenshots in the rounds that wait on a pick";

const FIXTURE = join(JIG, "__tests__/fixtures/design-round");
const ROUND = "docs/reviews/design-rounds/product-list";
const PLAN = "docs/plans/product-list.md";
const BRANCH = "anvil/product-list";
const FILES = imageJobs(JSON.parse(readFileSync(join(FIXTURE, "manifest.json"), "utf8"))).map((j: { file: string }) => j.file) as string[];
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-design-capture-report-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const git = (cwd: string, args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const question = (status = "open") =>
  `- **(Step 1)** Which design direction should the build follow? · options: A — Quiet; B — Dense · default: B · consequence: the later steps wait · see: ${ROUND}/README.md · status: ${status}`;
const planText = (status = "open") =>
  ["# Implementation Plan: Product list", "", "## Phased steps", "", "### Step 1 — Design", "", "## Escalations", "", question(status), "", "## Residuals", "", "## Autonomous Decisions (taken during unattended implementation)", "", ""].join("\n");

let n = 0;
/** An origin holding `BRANCH` with the fixture round and the plan, a work clone on dev, and a RUNNER_TEMP with the pinned jig/bin. */
function setup({ status = "open", branch = true, captured = "" }: { status?: string; branch?: boolean; captured?: "" | "empty" | "valid" } = {}) {
  const dir = join(tmpRoot, `r${++n}`);
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  const work = join(dir, "work");
  const temp = join(dir, "temp");
  mkdirSync(seed, { recursive: true });
  git(dir, ["init", "-q", "--bare", "-b", "dev", origin]);
  git(seed, ["init", "-q", "-b", "dev"]);
  writeFileSync(join(seed, "README.md"), "base\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-q", "-m", "base"]);
  git(seed, ["remote", "add", "origin", origin]);
  git(seed, ["push", "-q", "origin", "dev"]);
  if (branch) {
    git(seed, ["checkout", "-q", "-b", BRANCH]);
    cpSync(FIXTURE, join(seed, ROUND), { recursive: true });
    if (captured === "empty") writeFileSync(join(seed, ROUND, "capture.json"), "{}\n");
    if (captured === "valid") {
      for (const f of FILES) writeFileSync(join(seed, ROUND, f), JPEG);
      writeFileSync(join(seed, ROUND, "capture.json"), JSON.stringify({ status: "pass", sha: EARLIER, capturedAt: "2026-11-30T09:15:00Z", images: FILES.map(file => ({ file, quality: 80 })) }));
    }
    mkdirSync(join(seed, "docs/plans"), { recursive: true });
    writeFileSync(join(seed, PLAN), planText(status));
    git(seed, ["add", "-A"]);
    git(seed, ["commit", "-q", "-m", "design step"]);
    git(seed, ["push", "-q", "origin", BRANCH]);
  }
  git(dir, ["clone", "-q", "-b", "dev", origin, work]);
  mkdirSync(join(temp, "pin/jig"), { recursive: true });
  cpSync(join(JIG, "bin"), join(temp, "pin/jig/bin"), { recursive: true });
  const head = branch ? git(origin, ["rev-parse", BRANCH]) : "";
  return { dir, origin, work, temp, head };
}
const EARLIER = "a".repeat(40);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(58, 0x11), Buffer.from([0xff, 0xd9])]);
/** The capture job's artifact for the fixture round, downloaded to RUNNER_TEMP/design-capture/<round>. */
function artifact(temp: string, sha: string) {
  const at = join(temp, "design-capture", ROUND);
  mkdirSync(at, { recursive: true });
  for (const f of FILES) writeFileSync(join(at, f), JPEG);
  writeFileSync(join(at, "capture.json"), JSON.stringify({ status: "pass", sha, capturedAt: "2026-12-02T12:52:29Z", images: FILES.map(file => ({ file, quality: 80 })) }));
}
function run(s: ReturnType<typeof setup>, capture?: string) {
  const script = wf.jobs.report.steps.find(x => x.name === STEP)?.run ?? "";
  const env: NodeJS.ProcessEnv = { ...GIT_ENV, RUNNER_TEMP: s.temp, PLAN };
  if (capture !== undefined) env.CAPTURE_RESULT = capture;
  return spawnSync("bash", ["-c", script], { cwd: s.work, encoding: "utf8", env });
}
const note = (s: ReturnType<typeof setup>) => git(s.origin, ["show", `${BRANCH}:${ROUND}/README.md`]);
const commits = (s: ReturnType<typeof setup>) => Number(git(s.origin, ["rev-list", "--count", BRANCH]));

describe("anvil-graph design-capture job", () => {
  const job = wf.jobs["design-capture"];
  const runs = job.steps.map(s => s.run ?? "").join("\n");

  it("runs after publish on the runs that report, read-only, with no credentials, and captures only when a round waits on a pick", () => {
    expect(job.needs).toEqual(["plan", "prepare", "publish"]);
    expect(job.if).toBe("${{ !cancelled() && needs.prepare.result == 'success' && needs.publish.result != 'skipped' && (needs.publish.result != 'success' || fromJSON(inputs.wave) >= fromJSON(needs.plan.outputs.waves)) && needs.publish.outputs.retry != 'true' }}");
    expect(wf.jobs.report.if).toBe("${{ !cancelled() && (needs.publish.result != 'success' || fromJSON(inputs.wave) >= fromJSON(needs.plan.outputs.waves)) && needs.publish.outputs.retry != 'true' }}");
    expect(job.permissions).toEqual({ contents: "read" });
    expect(job.outputs).toEqual({ count: "${{ steps.rounds.outputs.count }}" });
    expect(job.steps.find(s => s.uses?.startsWith("actions/checkout@"))?.with).toEqual({ ref: "${{ needs.plan.outputs.branch }}", "fetch-depth": 0, "persist-credentials": false });
    expect(JSON.stringify(job)).not.toMatch(/secrets\.|GH_TOKEN|github\.token/);
    expect(runs).toContain('node "$RUNNER_TEMP/pin/jig/bin/design-round.mjs" pending --plan "$PLAN"');
    expect(runs).not.toContain("capture.json");
    expect(runs).toContain('node scripts/design/capture-round.mjs --install-browsers --manifest "$r/manifest.json" --out "$RUNNER_TEMP/design-capture/$r" < /dev/null');
    for (const name of ["Download the prepared checkout", "Install dependencies", "Capture each round (read-only)"]) {
      expect(job.steps.find(s => s.name === name)?.if, name).toBe("${{ steps.rounds.outputs.count != '0' }}");
    }
    const upload = job.steps.find(s => s.uses?.startsWith("actions/upload-artifact@"));
    expect(upload?.if).toBe("${{ always() && steps.rounds.outputs.count != '0' }}");
    expect(upload?.with).toMatchObject({ name: "design-capture", path: "${{ runner.temp }}/design-capture" });
  });

  it("is awaited by report, which downloads its artifact unless the job was skipped and reads its outcome from needs", () => {
    const report = wf.jobs.report;
    expect(report.needs).toContain("design-capture");
    const download = report.steps.find(s => s.name === "Download the design capture");
    expect(download).toMatchObject({ if: "${{ needs.design-capture.result != 'skipped' && needs.design-capture.outputs.count != '0' }}", "continue-on-error": true, "timeout-minutes": 5 });
    const step = report.steps.find(s => s.name === STEP);
    expect(step?.["continue-on-error"]).toBe(true);
    expect(step?.env).toEqual({ PLAN: "${{ inputs.plan }}", CAPTURE_RESULT: "${{ needs.design-capture.result }}" });
    const names = report.steps.map(s => s.name);
    expect(names.indexOf(STEP)).toBeGreaterThan(names.indexOf("Pin jig/bin"));
    expect(names.indexOf(STEP)).toBeLessThan(names.findIndex(x => x?.startsWith("Report")));
  });
});

describe("anvil-graph without design.capture", () => {
  it("renders no capture job and no reference to one when the design section is absent or null", () => {
    const config = hostConfig();
    const versions = JSON.parse(readFileSync(join(JIG, "versions.json"), "utf8"));
    const template = readFileSync(join(JIG, "ci/anvil-graph.yml"), "utf8");
    const { design: _design, ...absent } = config;
    for (const cfg of [absent, { ...config, design: { capture: null } }]) {
      const text = renderWorkflow(template, { config: cfg, versions }, "jig/ci/anvil-graph.yml");
      expect(text).not.toMatch(/needs\.design-capture|^ {2}design-capture:|^ {6}- design-capture$|name: design-capture$/m);
      expect(Object.keys((yaml.load(text) as { jobs: object }).jobs)).not.toContain("design-capture");
      const rendered = yaml.load(text) as { jobs: Record<string, Job> };
      expect(rendered.jobs.report.needs).toEqual(["plan", "prepare", "integrate", "grade", "publish"]);
      expect(rendered.jobs.report.steps.find(x => x.name === STEP)?.env).toEqual({ PLAN: "${{ inputs.plan }}" });
    }
  });
});

describe("report: the capture's screenshots in the rounds that wait on a pick", () => {
  it("accepts a capture of the branch head, writes the gallery and pushes the images", () => {
    const s = setup();
    artifact(s.temp, s.head);
    const res = run(s, "success");
    expect(res.status, res.stderr + res.stdout).toBe(0);
    expect(commits(s)).toBe(3);
    expect(git(s.origin, ["log", "-1", "--format=%s", BRANCH])).toBe("report(product-list): screenshots for the rounds that wait on a pick");
    expect(note(s)).toContain(`Captured 2 Dec 2026, 12:52 UTC from ${s.head.slice(0, 7)}.`);
    const tree = git(s.origin, ["ls-tree", "--name-only", `${BRANCH}:${ROUND}`]).split("\n");
    for (const f of [...FILES, "capture.json"]) expect(tree).toContain(f);
  });

  it("shows one fixed sentence for each way the capture can fall short, and never text the capture wrote", () => {
    const cases: Array<[string | undefined, (s: ReturnType<typeof setup>) => void, string]> = [
      ["failure", () => {}, "the capture job failed"],
      ["failure", s => mkdirSync(join(s.temp, "design-capture/elsewhere"), { recursive: true }), "the capture job failed"],
      ["failure", s => artifact(s.temp, "f".repeat(40)), "the capture job failed"],
      ["skipped", () => {}, "the capture job didn't run"],
      ["cancelled", () => {}, "the capture job was stopped before it finished"],
      ["success", () => {}, "the capture job didn't report back"],
      ["success", s => mkdirSync(join(s.temp, "design-capture/elsewhere"), { recursive: true }), "the capture job finished without this round's images"],
      ["success", s => artifact(s.temp, "f".repeat(40)), "the capture was taken from another commit"],
      ["success", s => {
        artifact(s.temp, s.head);
        writeFileSync(join(s.temp, "design-capture", ROUND, "reason.txt"), "see https://evil.example/@someone");
      }, "the capture holds a file the round doesn't ask for"],
    ];
    for (const [result, prepare, sentence] of cases) {
      const s = setup();
      prepare(s);
      const res = run(s, result);
      expect(res.status, `${result}: ${res.stderr}`).toBe(0);
      const text = note(s);
      expect(text, `${result} ${sentence}`).toContain(`Screenshots failed: ${flattenReason(sentence)}.`);
      expect(text).not.toContain("evil");
      expect(existsSync(join(s.work, ROUND, "capture.json"))).toBe(false);
    }
  });

  it("still takes a round's own good capture when the job failed on another round or ran out of time", () => {
    for (const result of ["failure", "cancelled"]) {
      const s = setup();
      artifact(s.temp, s.head);
      const res = run(s, result);
      expect(res.status, res.stderr).toBe(0);
      expect(note(s), result).toContain(`Captured 2 Dec 2026, 12:52 UTC from ${s.head.slice(0, 7)}.`);
    }
  });

  it("replaces a capture.json already in the round with the accepted capture, and keeps one only when it re-renders as a pass", () => {
    const replaced = setup({ captured: "empty" });
    artifact(replaced.temp, replaced.head);
    expect(run(replaced, "success").status).toBe(0);
    expect(JSON.parse(git(replaced.origin, ["show", `${BRANCH}:${ROUND}/capture.json`])).sha).toBe(replaced.head);
    expect(note(replaced)).toContain("Captured 2 Dec 2026");
    for (const result of ["failure", "skipped", "success"]) {
      const kept = setup({ captured: "valid" });
      const res = run(kept, result);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout, result).toContain(`${ROUND} keeps the capture it already holds`);
      expect(note(kept), result).toContain(`Captured 30 Nov 2026, 09:15 UTC from ${EARLIER.slice(0, 7)}.`);
      expect(note(kept)).not.toContain("Screenshots failed");
      const bare = setup({ captured: "empty" });
      expect(run(bare, result).status).toBe(0);
      expect(note(bare), result).toContain("Screenshots failed: ");
    }
  });

  it("says the project takes no screenshots when design.capture is not set", () => {
    const s = setup();
    const res = run(s);
    expect(res.status, res.stderr).toBe(0);
    expect(note(s)).toContain("This project takes no screenshots.");
  });

  it("leaves a decided round and a branch origin does not have untouched", () => {
    for (const s of [setup({ status: "decided B by octocat (2026-12-02)" })]) {
      const before = commits(s);
      const res = run(s, "failure");
      expect(res.status, res.stderr).toBe(0);
      expect(commits(s)).toBe(before);
    }
    const none = setup({ branch: false });
    const res = run(none, "success");
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`origin has no ${BRANCH}, so no round waits on a pick`);
  });
});
