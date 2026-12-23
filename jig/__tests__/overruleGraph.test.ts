import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderWorkflow } from "@/jig/bin/sync-jig.mjs";
import { type Value, runs } from "./helpers/gateEval";
import { JIG, hostConfig } from "./paths";

/**
 * Contract for the graph's side of the factory: with a `factory` section, the report job dispatches
 * `factory-decide.yml` after it posts a blocked report, and publish, just before it would dispatch a wave, reads the
 * issue's `jig-overruled` label, and on it dispatches nothing, comments, then removes the label. Without the section
 * the template renders as before.
 */

type Step = { name?: string; id?: string; run?: string; if?: string; env?: Record<string, string> };
type Job = { permissions?: Record<string, string>; steps: Step[] };
type Workflow = { jobs: Record<string, Job> };

const yaml = createRequire(import.meta.url)("js-yaml") as { load(text: string): unknown };
const TEMPLATE = readFileSync(join(JIG, "ci/anvil-graph.yml"), "utf8");
const VERSIONS = JSON.parse(readFileSync(join(JIG, "versions.json"), "utf8"));
const config = hostConfig();
const FACTORY = {
  policy: "docs/factory/policy.md",
  log: "docs/factory/decisions",
  neverDelegate: [{ class: "money", paths: [], keywords: ["invoice"] }],
  delegable: { kinds: ["infra"], questionPaths: ["^docs/"] },
  uiPaths: [],
  budget: { sessionCeilingUsd: 2.5 },
};
const render = (cfg: unknown) => renderWorkflow(TEMPLATE, { config: cfg, versions: VERSIONS }, "jig/ci/anvil-graph.yml");
const withText = render({ ...config, factory: FACTORY });
const withoutText = render(config);
const withFactory = yaml.load(withText) as Workflow;
const without = yaml.load(withoutText) as Workflow;

const OVERRULE = "Stop before a dispatch when a person overruled an agent's answer";
const RETRY = "Dispatch this wave again (a worker's runner died)";
const NEXT = "Dispatch the next wave";
const REPORT = "Report (a pull request, or one question on the tracking issue)";
const GATE = "${{ needs.integrate.outputs.verdict == 'RETRY' || (needs.integrate.outputs.verdict == 'INTEGRATED' && steps.publish.outputs.graded == 'clean' && fromJSON(inputs.wave) < fromJSON(needs.plan.outputs.waves)) }}";
const DISPATCH = 'gh workflow run factory-decide.yml -f issue="$issue"';
const VIEW = 'gh api repos/o/r/issues/14/labels?per_page=100 --jq any(.[]; (.name | ascii_downcase) == "jig-overruled")';

const step = (wf: Workflow, job: string, name: string) => {
  const found = wf.jobs[job].steps.find(s => s.name === name);
  if (!found) throw new Error(`${job} has no step named ${name}`);
  return found;
};
const overrule = step(withFactory, "publish", OVERRULE);

const tmpRoot = mkdtempSync(join(tmpdir(), "jig-overrule-graph-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));
let n = 0;

type Stubs = { report?: string; reportExit?: number; labels?: string; answer?: string; viewExit?: number; commentExit?: number; editExit?: number };

/**
 * Runs the overrule step under `bash -e` with a `node` and a `gh` that log their arguments, `gh api` answering `labels`
 * through the step's own `--jq`; returns the output, the calls, the comment, the step output and that output as the comment found it.
 */
function readLabel({ report = '{"kind":"pr","issue":14}', reportExit = 0, labels = '[{"name":"bug"},{"name":"jig-overruled"}]', answer, viewExit = 0, commentExit = 0, editExit = 0 }: Stubs, env: Record<string, string> = {}) {
  const dir = join(tmpRoot, `run${++n}`);
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(dir, "report.out"), report);
  writeFileSync(join(dir, "labels.json"), labels);
  writeFileSync(join(bin, "node"), `#!/bin/bash\nprintf 'node %s\\n' "$*" >> "${dir}/calls"\ncat "${dir}/report.out"\nexit ${reportExit}\n`, { mode: 0o755 });
  writeFileSync(
    join(bin, "gh"),
    [
      "#!/bin/bash",
      `printf 'gh %s\\n' "$*" >> "${dir}/calls"`,
      'case "$1 $2" in',
      `  "api "*) [[ "$3 $4" == "--jq "* ]] || exit 8; ${answer === undefined ? `jq -r "$4" "${dir}/labels.json"` : `printf '%s\\n' '${answer}'`}; exit ${viewExit} ;;`,
      `  "issue comment") printf '%s' "$5" > "${dir}/comment"; cp "$GITHUB_OUTPUT" "${dir}/output-at-comment"; exit ${commentExit} ;;`,
      `  "issue edit") exit ${editExit} ;;`,
      "esac",
      "exit 9",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "output"), "");
  const res = spawnSync("bash", ["-e", "-c", overrule.run ?? ""], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, "output"), GH_TOKEN: "t", GITHUB_REPOSITORY: "o/r", PLAN: "docs/plans/x.md", BASE: "main", WAVE: "2", VERDICT: "INTEGRATED", ...env },
  });
  const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [];
  const comment = existsSync(join(dir, "comment")) ? readFileSync(join(dir, "comment"), "utf8") : null;
  const atComment = existsSync(join(dir, "output-at-comment")) ? readFileSync(join(dir, "output-at-comment"), "utf8") : null;
  const out = res.stdout + res.stderr;
  return { status: res.status, out, calls, comment, atComment, output: readFileSync(join(dir, "output"), "utf8") };
}

const gh = (calls: string[]) => calls.filter(c => c.startsWith("gh "));

/** The contexts publish's gates read, for integrate answering `verdict` at wave `wave` of 3. */
const context = ({ verdict, wave, graded = "", overruled = "" }: { verdict: string; wave: number; graded?: string; overruled?: string }): Record<string, Value> => ({
  "inputs.wave": String(wave),
  "needs.plan.outputs.waves": "3",
  "needs.integrate.outputs.verdict": verdict,
  "steps.publish.outputs.graded": graded,
  "steps.overrule.outputs.overruled": overruled,
});

describe("the graph with a factory section", () => {
  it("renders the dispatch, the publish permission and the overrule step only with the section", () => {
    expect(withFactory.jobs.publish.permissions).toEqual({ contents: "write", actions: "write", issues: "write" });
    expect(without.jobs.publish.permissions).toEqual({ contents: "write", actions: "write" });
    expect(step(withFactory, "report", REPORT).run).toContain(DISPATCH);
    expect(withoutText).not.toContain("factory-decide");
    expect(withoutText).not.toContain(OVERRULE);
    expect(without.jobs.publish.steps.map(s => s.id).filter(Boolean)).toEqual(["app", "publish", "retry"]);
    expect(withFactory.jobs.publish.steps.map(s => s.id).filter(Boolean)).toEqual(["app", "publish", "overrule", "retry"]);
    expect(withoutText).toBe(render({ ...config, factory: null }));
  });

  it("dispatches factory-decide.yml for the issue after posting the blocked report and before failing, and only warns when it cannot", () => {
    const run = step(withFactory, "report", REPORT).run ?? "";
    const blocked = run.slice(run.indexOf('if [[ "$kind" == blocked ]]; then'));
    const block = blocked.slice(0, blocked.indexOf("\nfi\n") + 4);
    expect(block.indexOf("post needs-decision")).toBeGreaterThan(0);
    expect(block.indexOf(DISPATCH)).toBeGreaterThan(block.indexOf("post needs-decision"));
    expect(block.indexOf("exit 1")).toBeGreaterThan(block.indexOf(DISPATCH));
    expect(run.split(DISPATCH)).toHaveLength(2);
    expect(step(withFactory, "report", REPORT).env?.GH_TOKEN).toBe("${{ github.token }}");
    for (const ghExit of [0, 1]) {
      const dir = join(tmpRoot, `report${++n}`);
      mkdirSync(join(dir, "bin"), { recursive: true });
      writeFileSync(join(dir, "bin/gh"), `#!/bin/bash\nprintf '%s\\n' "$@" > "${dir}/gh-args"\nexit ${ghExit}\n`, { mode: 0o755 });
      const res = spawnSync("bash", ["-e", "-c", `post() { echo "posted $1"; }\nkind=blocked\nissue=14\n${block}`], { encoding: "utf8", env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` } });
      expect(res.status, `gh exit ${ghExit}`).toBe(1);
      expect(res.stdout).toContain("posted needs-decision");
      expect(res.stdout).toContain("::error::the run is blocked on one decision, posted on #14");
      expect(readFileSync(join(dir, "gh-args"), "utf8").trim().split("\n")).toEqual(["workflow", "run", "factory-decide.yml", "-f", "issue=14"]);
      expect(res.stdout.includes("::warning::could not dispatch factory-decide.yml for #14"), `gh exit ${ghExit}`).toBe(ghExit !== 0);
    }
  });

  it("reads the label only when publish is about to dispatch, after the push and before both dispatches", () => {
    expect(overrule.id).toBe("overrule");
    expect(overrule.if).toBe(GATE);
    expect(overrule.env).toEqual({ GH_TOKEN: "${{ github.token }}", PLAN: "${{ inputs.plan }}", BASE: "${{ inputs.base }}", WAVE: "${{ inputs.wave }}", VERDICT: "${{ needs.integrate.outputs.verdict }}" });
    const names = withFactory.jobs.publish.steps.map(s => s.name);
    expect(names.indexOf(OVERRULE)).toBe(names.indexOf("Push the integration branch") + 1);
    expect(names.indexOf(OVERRULE)).toBeLessThan(names.indexOf(RETRY));
    expect(names.indexOf(OVERRULE)).toBeLessThan(names.indexOf(NEXT));
    const cases: [Record<string, Value>, boolean][] = [
      [context({ verdict: "RETRY", wave: 2 }), true],
      [context({ verdict: "INTEGRATED", wave: 1, graded: "clean" }), true],
      [context({ verdict: "INTEGRATED", wave: 3, graded: "clean" }), false],
      [context({ verdict: "INTEGRATED", wave: 1, graded: "escalated" }), false],
      [context({ verdict: "ESCALATED", wave: 1, graded: "escalated" }), false],
    ];
    expect(cases.map(([ctx]) => runs(overrule.if, ctx))).toEqual(cases.map(([, want]) => want));
    for (const name of [RETRY, NEXT]) {
      expect(step(withFactory, "publish", name).if).toBe(step(without, "publish", name).if);
      expect(step(withFactory, "publish", name).if).toMatch(/ && steps\.overrule\.outputs\.overruled != 'true' \}\}$/);
    }
    expect(runs(step(withFactory, "publish", RETRY).if, context({ verdict: "RETRY", wave: 2, overruled: "true" }))).toBe(false);
    expect(runs(step(withFactory, "publish", NEXT).if, context({ verdict: "INTEGRATED", wave: 1, graded: "clean", overruled: "true" }))).toBe(false);
    expect(runs(step(withFactory, "publish", NEXT).if, context({ verdict: "INTEGRATED", wave: 1, graded: "clean", overruled: "false" }))).toBe(true);
  });

  it("reads the issue through the pinned report.mjs from the trusted base, and runs no code of the run branch", () => {
    const run = overrule.run ?? "";
    expect(run).toContain('node "$RUNNER_TEMP/pin/jig/bin/report.mjs" --plan "$PLAN" --trusted-ref "refs/remotes/origin/$BASE" --format=json');
    expect(run).not.toMatch(/\b(?:npm|npx|bash \S+\.sh)\b|\bnode (?!"\$RUNNER_TEMP\/pin\/jig\/bin\/)/);
    expect(run).not.toContain("${{");
    const { status, calls } = readLabel({ labels: '[{"name":"bug"}]' });
    expect(status).toBe(0);
    expect(calls[0]).toMatch(/^node \S+\/pin\/jig\/bin\/report\.mjs --plan docs\/plans\/x\.md --trusted-ref refs\/remotes\/origin\/main --format=json$/);
    expect(gh(calls)).toEqual([VIEW]);
  });

  it("with no label, lets the dispatch run and touches nothing", () => {
    for (const labels of ['[{"name":"bug"}]', "[]", '[{"name":"jig-overruled-x"},{"name":"not-jig-overruled"}]']) {
      const r = readLabel({ labels });
      expect(r.status, labels).toBe(0);
      expect(r.output, labels).toBe("overruled=false\n");
      expect(r.comment, labels).toBeNull();
      expect(gh(r.calls), labels).toEqual([VIEW]);
    }
  });

  it("reads the label in any case, as GitHub matches label names", () => {
    const r = readLabel({ labels: '[{"name":"Jig-Overruled"}]' });
    expect(r.status).toBe(0);
    expect(r.output).toBe("overruled=true\n");
    expect(r.comment).toContain("stopped before wave 3");
  });

  it("with no issue, lets the dispatch run with a notice and reads no label", () => {
    const r = readLabel({ report: '{"kind":"pr","issue":null}' });
    expect(r.status).toBe(0);
    expect(r.output).toBe("overruled=false\n");
    expect(r.out).toContain("::notice::the plan names no **Issue**");
    expect(gh(r.calls)).toEqual([]);
  });

  it("with the label, writes overruled first, comments the wave it stopped before, then removes the label", () => {
    const next = readLabel({}, { WAVE: "2", VERDICT: "INTEGRATED" });
    expect(next.status).toBe(0);
    expect(next.output).toBe("overruled=true\n");
    expect(gh(next.calls)).toEqual([
      VIEW,
      `gh issue comment 14 --body ${next.comment}`,
      "gh issue edit 14 --remove-label jig-overruled",
    ]);
    expect(next.atComment).toBe("overruled=true\n");
    expect(next.comment).toContain("stopped before wave 3 by an overrule");
    expect(next.comment).toContain("Re-running this run's publish job dispatches that wave too");
    expect(next.comment).toContain("remove `jig-overruled` before you resume the run by hand");
    const retry = readLabel({}, { WAVE: "2", VERDICT: "RETRY" });
    expect(retry.status).toBe(0);
    expect(retry.output).toBe("overruled=true\n");
    expect(retry.comment).toContain("stopped before wave 2 by an overrule");
    expect(readLabel({}, { WAVE: "08", VERDICT: "RETRY" }).comment).toContain("stopped before wave 8 ");
  });

  it("exits 1 with the label kept when the comment fails, so publish fails and the report job reports the stop", () => {
    const r = readLabel({ commentExit: 1 });
    expect(r.status).toBe(1);
    expect(r.output).toBe("overruled=true\n");
    expect(r.out).toContain("::error::could not comment on #14");
    expect(gh(r.calls).some(c => c.startsWith("gh issue edit"))).toBe(false);
  });

  it("only warns when the label cannot be removed after the comment, and ends 0", () => {
    const r = readLabel({ editExit: 1 });
    expect(r.status).toBe(0);
    expect(r.output).toBe("overruled=true\n");
    expect(r.comment).toContain("stopped before wave 3");
    expect(r.out).toContain("::warning::could not remove jig-overruled from #14");
  });

  it("fails closed, with the labels untouched, when the label read or report.mjs fails", () => {
    const failures: [string, Stubs, string][] = [
      ["a failed label read", { viewExit: 1 }, "could not read the labels of #14 (gh exit 1)"],
      ["an answer that is neither true nor false", { answer: "" }, "could not read the labels of #14"],
      ["a label list that is not a list", { labels: '"x"' }, "could not read the labels of #14,"],
      ["report.mjs exiting 1", { reportExit: 1 }, "report.mjs could not read the plan's issue (exit 1)"],
      ["report.mjs printing no JSON", { report: "" }, "report.mjs printed no JSON"],
      ["report.mjs printing something else", { report: "not json" }, "report.mjs printed no JSON"],
      ["an issue that is not a number", { report: '{"issue":"14; x"}' }, "report.mjs named an issue that is not a number"],
    ];
    for (const [what, stubs, message, env] of [...failures, ["a wave input that is not a number", {}, "the wave input is not a number", { WAVE: "2\n::warning::x" }]] as [string, Stubs, string, Record<string, string>?][]) {
      const r = readLabel(stubs, env);
      expect(r.status, what).toBe(1);
      expect(r.output, what).toBe("overruled=true\n");
      expect(r.out, what).toContain(`::error::${message}`);
      expect(r.comment, what).toBeNull();
      expect(gh(r.calls).filter(c => !c.startsWith("gh api ")), what).toEqual([]);
    }
  });
});
