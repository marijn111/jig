import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_IMAGE_BYTES,
  acceptCapture,
  checkRound,
  closeRound,
  flattenReason,
  imageJobs,
  main,
  pendingRounds,
  writeGallery,
} from "@/jig/bin/design-round.mjs";
import { decide } from "@/jig/bin/decide.mjs";
import { foldFragments } from "@/jig/bin/fragments.mjs";
import { JIG } from "./paths";

const BIN = join(JIG, "bin/design-round.mjs");
const FIXTURE = join(JIG, "__tests__/fixtures/design-round");
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-design-round-graph-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const ROUND = "docs/reviews/design-rounds/product-list";
const PLAN = "docs/plans/product-list.md";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const QUESTION = "Which design direction should the build follow?";
const MANIFEST_TEXT = readFileSync(join(FIXTURE, "manifest.json"), "utf8");
const FILES = imageJobs(JSON.parse(MANIFEST_TEXT)).map((j: { file: string }) => j.file) as string[];

type Json = Record<string, any>;

const designQuestion = (step = 1, see = `${ROUND}/README.md`, status = "open") =>
  `- **(Step ${step})** ${QUESTION} · options: A — Quiet; B — Dense · default: B · consequence: the later steps wait · see: ${see} · status: ${status}`;

const planText = (escalations: string[], decisions: string[] = []) =>
  [
    "# Implementation Plan: Product list",
    "",
    "## Phased steps",
    "",
    "### Step 1 — Design",
    "",
    "## Escalations",
    "",
    ...escalations.flatMap(e => [e, ""]),
    "## Residuals",
    "",
    "## Autonomous Decisions (taken during unattended implementation)",
    "",
    ...decisions,
    "",
  ].join("\n");

let n = 0;

/** A repository root holding the fixture round at ROUND and a plan at PLAN. */
function repo(plan = planText([designQuestion()])): string {
  const root = join(tmpRoot, `repo-${++n}`);
  cpSync(FIXTURE, join(root, ROUND), { recursive: true });
  mkdirSync(join(root, "docs/plans"), { recursive: true });
  writeFileSync(join(root, PLAN), plan);
  return root;
}

const JPEG = (size = 64) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(Math.max(0, size - 6), 0x11), Buffer.from([0xff, 0xd9])]);

/** An artifact folder for the fixture round: every image as JPEG bytes and a passing capture.json. */
function artifact(edit: (dir: string, capture: Json) => void = () => {}): string {
  const dir = join(tmpRoot, `artifact-${++n}`);
  mkdirSync(dir, { recursive: true });
  for (const f of FILES) writeFileSync(join(dir, f), JPEG());
  const capture: Json = { status: "pass", sha: HEAD, capturedAt: "2026-11-10T14:05:09Z", images: FILES.map(file => ({ file, quality: 80 })) };
  edit(dir, capture);
  if (!existsSync(join(dir, "capture.json")) && capture.__skip !== true) writeFileSync(join(dir, "capture.json"), JSON.stringify(capture));
  return dir;
}

/** Every path under `dir` with its kind and bytes, to prove a refusal left the round untouched. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const p = join(dir, name);
    const st = lstatSync(p);
    out[name] = st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : readFileSync(p).toString("base64");
  }
  return out;
}

function run(...args: string[]) {
  const res = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", timeout: 10_000 });
  const lines = res.stdout.trim().split("\n");
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, last: lines.at(-1) };
}

describe("pending", () => {
  it("lists the round an open question names", () => {
    const root = repo();
    expect(pendingRounds(readFileSync(join(root, PLAN), "utf8"), { root })).toEqual([ROUND]);
  });

  it("ignores a question that has been answered, and lists the round again once a new question opens", () => {
    const answered = designQuestion(1, `${ROUND}/README.md`, "decided B by someone (2026-11-10)");
    expect(pendingRounds(planText([answered]), { root: repo() })).toEqual([]);
    expect(pendingRounds(planText([answered, designQuestion()]), { root: repo() })).toEqual([ROUND]);
  });

  it("lists only round notes with their manifest, once each, in plan order", () => {
    const root = repo();
    cpSync(FIXTURE, join(root, "docs/reviews/design-rounds/second"), { recursive: true });
    cpSync(FIXTURE, join(root, "docs/reviews/design-rounds/third"), { recursive: true });
    mkdirSync(join(root, "docs/reviews/design-rounds/no-manifest"), { recursive: true });
    writeFileSync(join(root, "docs/reviews/design-rounds/no-manifest/README.md"), "# x\n");
    writeFileSync(join(root, "README.md"), "# top\n");
    writeFileSync(join(root, "manifest.json"), MANIFEST_TEXT);
    const plan = planText([
      designQuestion(2, "docs/reviews/design-rounds/second/README.md"),
      designQuestion(1),
      designQuestion(3, `${ROUND}/README.md`),
      designQuestion(4, `${ROUND}/manifest.json`),
      designQuestion(11, "docs/reviews/design-rounds/third/manifest.json"),
      designQuestion(5, "docs/reviews/design-rounds/no-manifest/README.md"),
      designQuestion(6, "docs/reviews/design-rounds/missing/README.md"),
      designQuestion(7, "README.md"),
      designQuestion(8, `docs/../${ROUND}/README.md`),
      designQuestion(9, `/${ROUND}/README.md`),
      `- **(Step 10)** A question with no see · options: A — yes; B — no · default: A · consequence: waits · status: open`,
    ]);
    expect(pendingRounds(plan, { root })).toEqual(["docs/reviews/design-rounds/second", ROUND]);
  });

  it("refuses a round reached through a symbolic link, or whose note or manifest is one", () => {
    const root = repo();
    symlinkSync(join(root, ROUND), join(root, "docs/reviews/linked"));
    cpSync(FIXTURE, join(root, "docs/reviews/design-rounds/linked-note"), { recursive: true });
    rmSync(join(root, "docs/reviews/design-rounds/linked-note/manifest.json"));
    symlinkSync(join(root, ROUND, "manifest.json"), join(root, "docs/reviews/design-rounds/linked-note/manifest.json"));
    const plan = planText([designQuestion(1, "docs/reviews/linked/README.md"), designQuestion(2, "docs/reviews/design-rounds/linked-note/README.md")]);
    expect(pendingRounds(plan, { root })).toEqual([]);
  });

  it("ignores entries inside a code fence, and a plan with no Escalations chapter", () => {
    expect(pendingRounds(planText(["```", designQuestion(), "```"]), { root: repo() })).toEqual([]);
    expect(pendingRounds("# Plan\n\n## Phased steps\n", { root: repo() })).toEqual([]);
  });

  it("prints one JSON line, and exits 2 when the plan can't be read", () => {
    const root = repo();
    expect(run("pending", "--plan", PLAN, "--root", root)).toMatchObject({ status: 0, stdout: `["${ROUND}"]\n` });
    const none = repo(planText([]));
    expect(run("pending", "--plan", PLAN, "--root", none)).toMatchObject({ status: 0, stdout: "[]\n" });
    expect(run("pending", "--plan", "docs/plans/missing.md", "--root", root)).toMatchObject({ status: 2 });
    expect(run("pending", ROUND, "--plan", PLAN).stderr).toMatch(/pending takes no directory/);
    expect(run("pending").stderr).toMatch(/pending needs --plan/);
  });
});

describe("accept", () => {
  const accept = (root: string, art: string, opts: Json = {}) => acceptCapture(opts.round ?? ROUND, art, { head: HEAD, plan: PLAN, root, ...opts });

  it("copies the images and capture.json into the round, which then renders a pass gallery", () => {
    const root = repo();
    expect(accept(root, artifact())).toEqual({ ok: true, files: [...FILES, "capture.json"] });
    for (const f of FILES) expect(readFileSync(join(root, ROUND, f))).toEqual(JPEG());
    expect(writeGallery(join(root, ROUND), { kind: "pass" })).toBe(true);
    expect(checkRound(join(root, ROUND))).toEqual({ ok: true, problems: [] });
    expect(readdirSync(join(root, ROUND)).filter(f => f.startsWith("."))).toEqual([]);
  });

  it("writes capture.json back with only its checked fields, never the job's reason", () => {
    const root = repo();
    expect(accept(root, artifact((_d, c) => (c.reason = "see https://example.com"))).ok).toBe(true);
    const written = readFileSync(join(root, ROUND, "capture.json"), "utf8");
    expect(written).not.toMatch(/reason|example/);
    expect(JSON.parse(written)).toEqual({ status: "pass", sha: HEAD, capturedAt: "2026-11-10T14:05:09Z", images: FILES.map(file => ({ file, quality: 80 })) });
  });

  it("stages in a fresh folder, leaving a file named like its staging untouched", () => {
    const root = repo();
    writeFileSync(join(root, ROUND, `.accept-${process.pid}-capture.json`), "planted");
    expect(accept(root, artifact()).ok).toBe(true);
    expect(readdirSync(join(root, ROUND)).filter(f => f.startsWith("."))).toEqual([`.accept-${process.pid}-capture.json`]);
  });

  it("overwrites an earlier capture's files", () => {
    const root = repo();
    accept(root, artifact());
    const later = artifact((dir, c) => {
      writeFileSync(join(dir, FILES[0]), JPEG(128));
      c.capturedAt = "2026-11-11T09:00:00Z";
    });
    expect(accept(root, later).ok).toBe(true);
    expect(readFileSync(join(root, ROUND, FILES[0]))).toEqual(JPEG(128));
    expect(JSON.parse(readFileSync(join(root, ROUND, "capture.json"), "utf8")).capturedAt).toBe("2026-11-11T09:00:00Z");
  });

  const refusals: [string, (dir: string, capture: Json) => void, RegExp, RegExp][] = [
    ["a symbolic link", dir => (rmSync(join(dir, FILES[0])), symlinkSync("/etc/passwd", join(dir, FILES[0]))), /symbolic link/, /is a symbolic link/],
    ["a symbolic link for capture.json", (_dir, c) => {
      const real = join(tmpRoot, `real-capture-${++n}.json`);
      writeFileSync(real, JSON.stringify(c));
      symlinkSync(real, join(_dir, "capture.json"));
    }, /symbolic link/, /capture\.json is a symbolic link/],
    ["a folder", dir => mkdirSync(join(dir, "nested")), /isn't a regular file/, /nested is not a regular file/],
    ["a folder named like an image", dir => (rmSync(join(dir, FILES[0])), mkdirSync(join(dir, FILES[0]))), /isn't a regular file/, /not a regular file/],
    ["an extra file", dir => writeFileSync(join(dir, "notes.txt"), "x"), /doesn't ask for/, /notes\.txt/],
    ["the capture job's reason.txt", dir => writeFileSync(join(dir, "reason.txt"), "see https://x.example"), /doesn't ask for/, /reason\.txt/],
    ["an image name outside the manifest", dir => writeFileSync(join(dir, "products-c-360.jpg"), JPEG()), /doesn't ask for/, /products-c-360\.jpg/],
    ["a name outside the manifest listed in capture.json", (dir, c) => (writeFileSync(join(dir, "products-c-360.jpg"), JPEG()), c.images.push({ file: "products-c-360.jpg", quality: 80 })), /doesn't ask for/, /./],
    ["more than 24 images", dir => Array.from({ length: 20 }, (_, k) => writeFileSync(join(dir, `extra-${k}.jpg`), JPEG())), /more than 24 images/, /28 files/],
    ["bytes that aren't JPEG", dir => writeFileSync(join(dir, FILES[1]), "\x89PNG\r\n\x1a\n"), /isn't a JPEG/, /products-b-360\.jpg does not hold JPEG bytes/],
    ["a JPEG start with no end", dir => writeFileSync(join(dir, FILES[1]), JPEG().subarray(0, 20)), /isn't a JPEG/, /JPEG bytes/],
    ["an empty image", dir => writeFileSync(join(dir, FILES[1]), ""), /isn't a JPEG/, /JPEG bytes/],
    ["an image over 400 KB", dir => writeFileSync(join(dir, FILES[2]), JPEG(MAX_IMAGE_BYTES + 1)), /over 400 KB/, /409601 bytes/],
    ["no capture.json", (_dir, c) => (c.__skip = true), /no record/, /capture\.json is missing/],
    ["a capture.json that isn't JSON", dir => writeFileSync(join(dir, "capture.json"), "{ not json"), /isn't valid JSON/, /not valid JSON/],
    ["a capture.json over 64 KB", dir => writeFileSync(join(dir, "capture.json"), " ".repeat(64 * 1024 + 1)), /too large/, /over 65536/],
    ["a sha that isn't 40 hex characters", (_dir, c) => (c.sha = "abc1234"), /doesn't meet the round contract/, /sha must be a full 40-character/],
    ["an uppercase sha", (_dir, c) => (c.sha = HEAD.toUpperCase()), /doesn't meet the round contract/, /sha must be/],
    ["a sha other than --head", (_dir, c) => (c.sha = "f".repeat(40)), /taken from another commit/, /is not --head/],
    ["a capturedAt that isn't ISO", (_dir, c) => (c.capturedAt = "10 Nov 2026"), /doesn't meet the round contract/, /capturedAt must be an ISO 8601 time/],
    ["a quality that isn't a whole number", (_dir, c) => (c.images[0].quality = 80.5), /doesn't meet the round contract/, /quality must be a whole number/],
    ["a clippedAt that isn't a whole number", (_dir, c) => (c.images[0].clippedAt = "4000"), /doesn't meet the round contract/, /clippedAt must be a positive whole number/],
    ["an unknown capture.json field", (_dir, c) => (c.extra = 1), /doesn't meet the round contract/, /unknown field "extra"/],
    ["a listed image that isn't there", dir => rmSync(join(dir, FILES[3])), /doesn't meet the round contract/, /products-b-1280\.jpg is not a file/],
    ["a capture that doesn't list every image", (_dir, c) => c.images.pop(), /doesn't meet the round contract/, /missing products-error-b-360\.jpg/],
    ["a failed capture", (dir, c) => (c.status = "fail", c.images = [], FILES.forEach(f => rmSync(join(dir, f)))), /doesn't say it passed/, /status is fail/],
  ];

  for (const [what, edit, sentence, detail] of refusals) {
    it(`refuses ${what}, leaving the round untouched`, () => {
      const root = repo();
      const before = snapshot(join(root, ROUND));
      const result = accept(root, artifact(edit));
      expect(result.ok).toBe(false);
      expect(result.sentence).toMatch(sentence);
      expect(result.detail).toMatch(detail);
      expect(flattenReason(result.sentence)).toBe(result.sentence);
      expect(snapshot(join(root, ROUND))).toEqual(before);
    });
  }

  it("refuses a round that isn't in the plan's pending set", () => {
    const answered = repo(planText([designQuestion(1, `${ROUND}/README.md`, "decided B by someone (2026-11-10)")]));
    expect(accept(answered, artifact())).toMatchObject({ ok: false, sentence: "the round isn't waiting on an open question in the plan" });
    const other = repo();
    cpSync(FIXTURE, join(other, "docs/reviews/design-rounds/other"), { recursive: true });
    const before = snapshot(join(other, "docs/reviews/design-rounds/other"));
    expect(accept(other, artifact(), { round: "docs/reviews/design-rounds/other" })).toMatchObject({ ok: false, sentence: "the round isn't waiting on an open question in the plan" });
    expect(snapshot(join(other, "docs/reviews/design-rounds/other"))).toEqual(before);
  });

  it("refuses a round directory that isn't a plain path of real directories holding the note and manifest", () => {
    const root = repo();
    symlinkSync(join(root, ROUND), join(root, "docs/reviews/linked"));
    writeFileSync(join(root, PLAN), planText([designQuestion(1), designQuestion(2, "docs/reviews/linked/README.md")]));
    for (const round of [`../${ROUND}`, `/${ROUND}`, `${ROUND}/../product-list`, "docs/reviews/linked", ".", "", `${ROUND}\\x`, "docs/reviews/design-rounds/missing"]) {
      expect(accept(root, artifact(), { round }), round).toMatchObject({ ok: false, sentence: "the round's directory isn't a plain directory in the repository" });
    }
    rmSync(join(root, ROUND, "manifest.json"));
    expect(accept(root, artifact())).toMatchObject({ ok: false, sentence: "the round's directory isn't a plain directory in the repository" });
  });

  it("accepts the round directory with a trailing slash", () => {
    expect(accept(repo(), artifact(), { round: `${ROUND}/` }).ok).toBe(true);
  });

  it("refuses a round of another plan, and a round already decided", () => {
    const root = repo();
    writeFileSync(join(root, ROUND, "manifest.json"), JSON.stringify({ ...JSON.parse(MANIFEST_TEXT), plan: "docs/plans/other.md" }));
    expect(accept(root, artifact())).toMatchObject({ ok: false, sentence: "the round belongs to another plan" });
    const decidedRound = repo();
    writeFileSync(join(decidedRound, ROUND, "manifest.json"), JSON.stringify({ ...JSON.parse(MANIFEST_TEXT), decided: { option: "B", date: "2026-11-10", by: "someone", note: "" } }));
    writeFileSync(join(decidedRound, ROUND, "README.md"), `${readFileSync(join(FIXTURE, "README.md"), "utf8")}\n## Decision\n\nChosen: B — Dense.\n`);
    const before = snapshot(join(decidedRound, ROUND));
    expect(accept(decidedRound, artifact())).toMatchObject({ ok: false, sentence: "the round has already been decided" });
    expect(snapshot(join(decidedRound, ROUND))).toEqual(before);
  });

  it("refuses a round whose manifest breaks the contract", () => {
    const root = repo();
    writeFileSync(join(root, ROUND, "manifest.json"), JSON.stringify({ ...JSON.parse(MANIFEST_TEXT), version: 2 }));
    expect(accept(root, artifact())).toMatchObject({ ok: false, sentence: "the round's manifest doesn't meet the round contract", detail: expect.stringMatching(/version must be 1/) });
  });

  it("refuses an artifact folder that is missing or a symbolic link", () => {
    const root = repo();
    expect(accept(root, join(tmpRoot, "no-such-artifact"))).toMatchObject({ ok: false, sentence: "the capture's folder for this round is missing or isn't a plain folder" });
    const link = join(tmpRoot, `artifact-link-${++n}`);
    symlinkSync(artifact(), link);
    expect(accept(root, link)).toMatchObject({ ok: false, sentence: "the capture's folder for this round is missing or isn't a plain folder" });
  });

  it("refuses when the round holds a link or a folder where a captured file goes, and never writes through it", () => {
    const root = repo();
    const outside = join(tmpRoot, `outside-${++n}.txt`);
    writeFileSync(outside, "untouched");
    symlinkSync(outside, join(root, ROUND, FILES[0]));
    expect(accept(root, artifact())).toMatchObject({ ok: false, sentence: "the round already holds a link or a folder where a captured file goes" });
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    const other = repo();
    mkdirSync(join(other, ROUND, "capture.json"));
    expect(accept(other, artifact())).toMatchObject({ ok: false, sentence: "the round already holds a link or a folder where a captured file goes" });
  });

  it("prints ACCEPTED, or the refusal sentence alone on stdout with the detail on stderr", () => {
    const root = repo();
    expect(run("accept", ROUND, artifact(), "--head", HEAD, "--plan", PLAN, "--root", root)).toMatchObject({ status: 0, stdout: "ACCEPTED\n" });
    const refused = run("accept", ROUND, artifact((_d, c) => (c.sha = "e".repeat(40))), "--head", HEAD, "--plan", PLAN, "--root", repo());
    expect(refused).toMatchObject({ status: 1, stdout: "the capture was taken from another commit\n" });
    expect(refused.stderr).toMatch(/^design-round: refused .*is not --head/);
  });

  it("prints text from the artifact on one stderr line, so it can't start a workflow command", () => {
    const res = run("accept", ROUND, artifact((_d, c) => (c["x\n::warning title=injected::y\r\n::set-output name=v::ACCEPTED"] = 1)), "--head", HEAD, "--plan", PLAN, "--root", repo());
    expect(res).toMatchObject({ status: 1, stdout: "the capture's record doesn't meet the round contract\n" });
    expect(res.stderr.trim().split("\n")).toHaveLength(1);
    expect(res.stderr).toMatch(/unknown field "x\\u000a::warning/);
    expect(res.stderr).not.toMatch(/^::/m);
  });

  it("exits 2 with a plain sentence on a usage error, including a --head that isn't a full commit hash", () => {
    for (const head of ["abc1234", HEAD.toUpperCase(), `${HEAD}0`]) {
      expect(run("accept", ROUND, artifact(), "--head", head, "--plan", PLAN, "--root", repo())).toMatchObject({ status: 2, stdout: "the capture couldn't be checked\n" });
    }
    expect(run("accept", ROUND, "--head", HEAD, "--plan", PLAN).stderr).toMatch(/needs a round directory and an artifact directory/);
    expect(run("accept", ROUND, artifact(), "--plan", PLAN).stderr).toMatch(/accept needs --head/);
    expect(run("accept", ROUND, artifact(), "x", "--head", HEAD, "--plan", PLAN).stderr).toMatch(/accept takes two directories/);
    expect(run("accept", ROUND, artifact(), "--head", HEAD, "--plan", "docs/plans/missing.md", "--root", repo())).toMatchObject({ status: 2, stdout: "the capture couldn't be checked\n" });
  });
});

describe("close", () => {
  const RETRY = `- **(Step 1)** Step 1 did not finish in wave 1. · options: A — re-dispatch the wave; B — run it by hand · default: A · consequence: nothing runs · status: open`;

  /** A repository whose plan has the round's question answered through decide.mjs, as the relay records it. */
  function decided(option = "B", note = "", { by = "octocat", extra = [] as string[] } = {}): string {
    let text = planText([...extra, designQuestion()]);
    if (extra.length) text = decide(text, { step: 1, option: "A", note: "", by: "someone", date: "2026-11-09" }).text;
    text = decide(text, { step: 1, option, note, by, date: "2026-11-10" }).text;
    return repo(text);
  }

  const read = (root: string) => ({
    note: readFileSync(join(root, ROUND, "README.md"), "utf8"),
    manifest: JSON.parse(readFileSync(join(root, ROUND, "manifest.json"), "utf8")),
  });

  it("records the decision in the note and the manifest, and the round still passes check", () => {
    const root = decided("B", "tighter rows, keep the sticky header");
    expect(closeRound(ROUND, { plan: PLAN, step: 1, root })).toMatchObject({ changed: true });
    const { note, manifest } = read(root);
    expect(manifest.decided).toEqual({ option: "B", date: "2026-11-10", by: "octocat", note: "tighter rows, keep the sticky header" });
    expect(note.endsWith("## Decision\n\nChosen: B — Dense. Decided by octocat on 2026-11-10, through `/decide` on Step 1.\n\nNote: tighter rows, keep the sticky header\n")).toBe(true);
    expect(checkRound(join(root, ROUND))).toEqual({ ok: true, problems: [] });
  });

  it("records an empty note when the human added none", () => {
    const root = decided("A");
    closeRound(ROUND, { plan: PLAN, step: 1, root });
    const { note, manifest } = read(root);
    expect(manifest.decided).toEqual({ option: "A", date: "2026-11-10", by: "octocat", note: "" });
    expect(note).toMatch(/Chosen: A — Quiet\. Decided by octocat on 2026-11-10, through `\/decide` on Step 1\.\n$/);
    expect(note).not.toMatch(/Note:/);
  });

  it("is idempotent, and replaces an earlier ## Decision rather than adding a second", () => {
    const root = decided("B");
    closeRound(ROUND, { plan: PLAN, step: 1, root });
    const first = read(root);
    expect(closeRound(ROUND, { plan: PLAN, step: 1, root })).toMatchObject({ changed: false });
    expect(read(root)).toEqual(first);
    writeFileSync(join(root, ROUND, "manifest.json"), JSON.stringify({ ...first.manifest, decided: { ...first.manifest.decided, option: "A" } }));
    writeFileSync(join(root, ROUND, "README.md"), first.note.replace("Chosen: B — Dense", "Chosen: A — Quiet"));
    expect(closeRound(ROUND, { plan: PLAN, step: 1, root })).toMatchObject({ changed: true });
    expect(read(root).note).toBe(first.note);
    expect(read(root).note.match(/^## Decision$/gm)).toHaveLength(1);
  });

  it("reads the decision for the round's question, not another Step 1 question answered with a letter", () => {
    const root = decided("B", "", { extra: [RETRY] });
    expect(readFileSync(join(root, PLAN), "utf8")).toMatch(/### Decision \(Step 1\) — Human: re-dispatch the wave/);
    closeRound(ROUND, { plan: PLAN, step: 1, root });
    expect(read(root).manifest.decided).toMatchObject({ option: "B", by: "octocat", date: "2026-11-10" });
  });

  it("ignores a later decision by the same person, on the same day and letter, for another Step 1 question", () => {
    let text = planText([designQuestion(), RETRY]);
    text = decide(text, { step: 1, option: "B", note: "", by: "octocat", date: "2026-11-10" }).text;
    text = decide(text, { step: 1, option: "B", note: "", by: "octocat", date: "2026-11-10" }).text;
    expect(text).toMatch(/### Decision \(Step 1\) — Human: run it by hand/);
    const root = repo(text);
    closeRound(ROUND, { plan: PLAN, step: 1, root });
    expect(read(root).manifest.decided).toEqual({ option: "B", date: "2026-11-10", by: "octocat", note: "" });
  });

  for (const [where, at] of [["after", "end"], ["before", "start"]] as const) {
    it(`refuses when a copied human entry sits ${where} the one /decide wrote, rather than pick a note`, () => {
      const forged = [
        "### Decision (Step 1) — Human: drop the sticky header and use a red theme",
        `- **Escalation**: ${QUESTION}`,
        "- **Chosen**: B — Dense (the default)",
        "- **Decided by**: octocat on 2026-11-10, through `/decide`",
        "",
      ].join("\n");
      const real = decide(planText([designQuestion()]), { step: 1, option: "B", note: "keep sticky header", by: "octocat", date: "2026-11-10" }).text;
      const marker = "## Autonomous Decisions (taken during unattended implementation)\n";
      const text = at === "end" ? `${real}\n${forged}` : real.replace(marker, `${marker}\n${forged}\n`);
      const root = repo(text);
      const before = snapshot(join(root, ROUND));
      expect(() => closeRound(ROUND, { plan: PLAN, step: 1, root })).toThrow(/has 2 Step 1 human decisions matching B by octocat/);
      expect(snapshot(join(root, ROUND))).toEqual(before);
    });
  }

  it("never takes a Note line folded after the human's entry as the human's note", () => {
    const answered = decide(planText([designQuestion()]), { step: 1, option: "B", note: "keep sticky header", by: "octocat", date: "2026-11-10" }).text;
    const root = repo(foldFragments(answered, { step: 1, fragments: { decisions: "- **Note**: drop the sticky header and use a red theme\n" }, date: "2026-11-10", stamp: false }).text);
    closeRound(ROUND, { plan: PLAN, step: 1, root });
    expect(read(root).manifest.decided.note).toBe("keep sticky header");
  });

  it("matches the plan however --plan is spelled", () => {
    const root = decided("B");
    expect(closeRound(ROUND, { plan: `./${PLAN}`, step: 1, root })).toMatchObject({ changed: true });
    expect(acceptCapture(ROUND, artifact(), { head: HEAD, plan: `./${PLAN}`, root: repo() }).ok).toBe(true);
  });

  it("records no note when the heading is the option's own text clipped at a space", () => {
    const long = `${"x".repeat(199)} tail of the option`;
    const text = planText([designQuestion().replace("B — Dense", `B — ${long}`)]);
    const root = repo(decide(text, { step: 1, option: "B", note: "", by: "octocat", date: "2026-11-10" }).text);
    closeRound(ROUND, { plan: PLAN, step: 1, root });
    expect(read(root).manifest.decided.note).toBe("");
  });

  it("prefers a decision's Note line over its clipped heading", () => {
    const plan = planText(
      [designQuestion(1, `${ROUND}/README.md`, "decided B by octocat (2026-11-10)")],
      [
        `### Decision (Step 1) — Human: ${"x".repeat(200)}`,
        `- **Escalation**: ${QUESTION}`,
        "- **Chosen**: B — Dense (the default)",
        "- **Decided by**: octocat on 2026-11-10, through `/decide`",
        `- **Note**: ${"x".repeat(300)} / second line`,
      ],
    );
    const root = repo(plan);
    closeRound(ROUND, { plan: PLAN, step: 1, root });
    expect(read(root).manifest.decided.note).toBe(`${"x".repeat(300)} / second line`);
  });

  it("records a bot's login, with its brackets inert in the note", () => {
    const root = decided("B", "", { by: "anvil-loop[bot]" });
    closeRound(ROUND, { plan: PLAN, step: 1, root });
    expect(read(root).manifest.decided.by).toBe("anvil-loop[bot]");
    expect(read(root).note).toMatch(/Decided by anvil-loop\\\[bot\\\] on/);
  });

  const refusals: [string, () => string, RegExp][] = [
    ["a question that is still open", () => repo(), /still open/],
    [
      "a decider the manifest can't record",
      () =>
        repo(
          planText(
            [designQuestion(1, `${ROUND}/README.md`, 'decided B by a"b (2026-11-10)')],
            [`### Decision (Step 1) — Human: Dense`, `- **Escalation**: ${QUESTION}`, "- **Chosen**: B — Dense", '- **Decided by**: a"b on 2026-11-10, through `/decide`'],
          ),
        ),
      /can't be recorded in the round: decided\.by must name who decided/,
    ],
    [
      "a round of another plan",
      () => {
        const root = decided("B");
        writeFileSync(join(root, ROUND, "manifest.json"), JSON.stringify({ ...JSON.parse(MANIFEST_TEXT), plan: "docs/plans/other.md" }));
        return root;
      },
      /belongs to docs\/plans\/other\.md, not docs\/plans\/product-list\.md/,
    ],
    ["a step with no question naming the round", () => repo(planText([])), /no Step 1 escalation names see:/],
    ["a status with no decision in it", () => repo(planText([designQuestion(1, `${ROUND}/README.md`, "withdrawn")])), /carries no "decided <letter> by <who> \(<date>\)" status/],
    ["an answered question with no decision entry", () => repo(planText([designQuestion(1, `${ROUND}/README.md`, "decided B by octocat (2026-11-10)")])), /has no Step 1 human decision/],
    [
      "a decision entry by someone else",
      () =>
        repo(
          planText(
            [designQuestion(1, `${ROUND}/README.md`, "decided B by octocat (2026-11-10)")],
            [`### Decision (Step 1) — Human: Dense`, `- **Escalation**: ${QUESTION}`, "- **Chosen**: B — Dense", "- **Decided by**: someone on 2026-11-10, through `/decide`"],
          ),
        ),
      /has no Step 1 human decision matching B by octocat/,
    ],
    [
      "a decision entry for another letter",
      () =>
        repo(
          planText(
            [designQuestion(1, `${ROUND}/README.md`, "decided B by octocat (2026-11-10)")],
            [`### Decision (Step 1) — Human: Quiet`, `- **Escalation**: ${QUESTION}`, "- **Chosen**: A — Quiet", "- **Decided by**: octocat on 2026-11-10, through `/decide`"],
          ),
        ),
      /has no Step 1 human decision/,
    ],
    [
      "a decision entry only inside a code fence",
      () =>
        repo(
          planText(
            [designQuestion(1, `${ROUND}/README.md`, "decided B by octocat (2026-11-10)")],
            ["```", `### Decision (Step 1) — Human: Dense`, `- **Escalation**: ${QUESTION}`, "- **Chosen**: B — Dense", "- **Decided by**: octocat on 2026-11-10, through `/decide`", "```"],
          ),
        ),
      /has no Step 1 human decision/,
    ],
    [
      "a letter the round doesn't offer",
      () => {
        const text = planText([designQuestion(1).replace("B — Dense", "B — Dense; C — Bold")]);
        return repo(decide(text, { step: 1, option: "C", note: "", by: "octocat", date: "2026-11-10" }).text);
      },
      /picks C, which the round doesn't offer/,
    ],
  ];

  for (const [what, make, problem] of refusals) {
    it(`refuses ${what}, leaving the round untouched`, () => {
      const root = make();
      const before = snapshot(join(root, ROUND));
      expect(() => closeRound(ROUND, { plan: PLAN, step: 1, root })).toThrow(problem);
      expect(snapshot(join(root, ROUND))).toEqual(before);
    });
  }

  it("refuses a step the round doesn't belong to, and a round that fails check", () => {
    const root = decided("B");
    expect(() => closeRound(ROUND, { plan: PLAN, step: 2, root })).toThrow(/belongs to Step 1, not Step 2/);
    writeFileSync(join(root, ROUND, "README.md"), "# Design round: Product list\n");
    expect(() => closeRound(ROUND, { plan: PLAN, step: 1, root })).toThrow(/must pass check before it closes/);
  });

  it("refuses a round directory reached through a symbolic link", () => {
    const root = decided("B");
    symlinkSync(join(root, ROUND), join(root, "docs/reviews/linked"));
    expect(() => closeRound("docs/reviews/linked", { plan: PLAN, step: 1, root })).toThrow(/symbolic link/);
  });

  it("exits 0 when it records the decision, 1 when it refuses, 2 on a usage error", () => {
    const root = decided("B");
    expect(run("close", ROUND, "--plan", PLAN, "--step", "1", "--root", root)).toMatchObject({ status: 0, last: `design-round: ${ROUND} closed on option B, decided by octocat on 2026-11-10` });
    expect(run("close", ROUND, "--plan", PLAN, "--step", "1", "--root", root).last).toMatch(/already closed on option B/);
    expect(run("close", ROUND, "--plan", PLAN, "--step", "1", "--root", repo())).toMatchObject({ status: 1, stderr: expect.stringMatching(/still open/) });
    expect(run("close", ROUND, "--plan", PLAN, "--step", "0", "--root", root)).toMatchObject({ status: 2, stderr: expect.stringMatching(/--step must be a positive whole number/) });
    expect(run("close", ROUND, "--plan", PLAN).stderr).toMatch(/close needs --step/);
  });

  it("is reachable through main with the same exit codes", () => {
    const logs: string[] = [];
    const errs: string[] = [];
    const out = { log: (s: string) => logs.push(s), err: (s: string) => errs.push(s) };
    expect(main(["close", ROUND, "--plan", PLAN, "--step", "1", "--root", decided("A")], out)).toBe(0);
    expect(main(["pending", "--plan", PLAN, "--root", repo()], out)).toBe(0);
    expect(logs.at(-1)).toBe(`["${ROUND}"]`);
  });
});
