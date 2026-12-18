import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  checkCapture,
  checkManifest,
  checkNote,
  checkRound,
  flattenReason,
  imageJobs,
  indexRounds,
  main,
  renderGallery,
  writeGallery,
} from "@/jig/bin/design-round.mjs";
import { JIG } from "./paths";

const BIN = join(JIG, "bin/design-round.mjs");
const FIXTURE = join(JIG, "__tests__/fixtures/design-round");
const tmpRoot = mkdtempSync(join(tmpdir(), "jig-design-round-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const NOTE_TEXT = readFileSync(join(FIXTURE, "README.md"), "utf8");
const MANIFEST_TEXT = readFileSync(join(FIXTURE, "manifest.json"), "utf8");
const SHA = "abc1234def5678901234567890abcdef12345678";
const OPEN = "Run the dev server and open /design-lab/product-list to click through the options.";

type Json = Record<string, any>;
const manifest = (): Json => JSON.parse(MANIFEST_TEXT);
let n = 0;

function round(files: Record<string, string | null> = {}): string {
  const dir = join(tmpRoot, `round-${++n}`);
  cpSync(FIXTURE, dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    if (body === null) rmSync(join(dir, rel), { force: true });
    else writeFileSync(join(dir, rel), body);
  }
  return dir;
}

function run(...args: string[]) {
  const res = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", timeout: 10_000 });
  const lines = res.stdout.trim().split("\n");
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, last: lines.at(-1) };
}

const note = (from: string, to: string) => {
  expect(NOTE_TEXT, `the fixture note holds ${JSON.stringify(from)}`).toContain(from);
  return NOTE_TEXT.replace(from, to);
};

function passed(dir: string, images: Json[] = imageJobs(manifest()).map((j: Json) => ({ file: j.file, quality: 80 })), extra: Json = {}) {
  for (const img of images) writeFileSync(join(dir, img.file), "\xff\xd8\xff jpeg");
  writeFileSync(join(dir, "capture.json"), JSON.stringify({ status: "pass", sha: SHA, capturedAt: "2026-11-03T14:05:09Z", images, ...extra }));
}

describe("the manifest contract", () => {
  it("accepts the fixture round's manifest, and gives its images in gallery order", () => {
    expect(checkManifest(manifest())).toEqual([]);
    expect(imageJobs(manifest()).map((j: Json) => j.file)).toEqual([
      "products-a-360.jpg", "products-b-360.jpg", "products-a-1280.jpg", "products-b-1280.jpg",
      "products-empty-a-360.jpg", "products-empty-b-360.jpg", "products-error-a-360.jpg", "products-error-b-360.jpg",
    ]);
  });

  it("refuses what isn't a manifest object", () => {
    for (const bad of [null, [], "x", 1]) expect(checkManifest(bad)).toEqual(["the manifest is not a JSON object"]);
  });

  const refusals: [string, (m: Json) => void, RegExp][] = [
    ["a version other than 1", m => (m.version = 2), /version must be 1/],
    ["an absolute plan path", m => (m.plan = "/docs/plans/x.md"), /plan must be/],
    ["a plan path that climbs out", m => (m.plan = "docs/../../x.md"), /plan must be/],
    ["a plan that is no markdown file", m => (m.plan = "docs/plans/x.txt"), /plan must be/],
    ["a step of zero", m => (m.step = 0), /step must be a positive whole number/],
    ["a step given as text", m => (m.step = "1"), /step must be a positive whole number/],
    ["a title with markup", m => (m.title = "Product <b>list</b>"), /title must be one line of plain text/],
    ["a title over two lines", m => (m.title = "Product\nlist"), /title must be one line/],
    ["no open text", m => delete m.open, /open must be one line/],
    ["open over two lines", m => (m.open = "Run it.\nOpen it."), /open must be one line/],
    ["open with a placeholder", m => (m.open = "Open /design-lab/<slug> locally."), /open still holds the placeholder <slug>/],
    ["open with an unfilled issue", m => (m.open = "See #{N} first."), /open still holds the placeholder #\{N\}/],
    ["open in three sentences", m => (m.open = "Run it. Open it. Look."), /at most two sentences/],
    ["one option", m => (m.options = m.options.slice(0, 1)), /two or three options/],
    ["four options", m => m.options.push({ letter: "C", name: "Three" }, { letter: "D", name: "Four" }), /two or three options/],
    ["letters out of order", m => (m.options[1].letter = "C"), /option 2 must have the letter B/],
    ["an option with no name", m => (m.options[0].name = " "), /option 1 needs a name/],
    ["an option with an unknown field", m => (m.options[0].colour = "red"), /option 1 has an unknown field "colour"/],
    ["an unknown top-level field", m => (m.varients = {}), /the manifest has an unknown field "varients"/],
    ["a width the gallery doesn't lay out", m => (m.widths = [360, 768]), /widths must be ascending values from 360, 1280/],
    ["widths out of order", m => (m.widths = [1280, 360]), /widths must be ascending/],
    ["no widths", m => (m.widths = []), /widths must list at least one/],
    ["no surfaces", m => (m.surfaces = []), /at least one surface/],
    ["a surface id that isn't kebab-case", m => (m.surfaces[0].id = "Products"), /needs a lowercase kebab-case id/],
    ["a surface listed twice", m => (m.surfaces[2].id = "products-empty"), /"products-empty" appears twice/],
    ["a surface with no title", m => delete m.surfaces[0].title, /needs a title/],
    ["a nav that isn't one route segment", m => (m.surfaces[0].nav = "brand/products"), /nav that is not one lowercase route segment/],
    ["an async that isn't a boolean", m => (m.surfaces[0].async = "yes"), /async that is not true or false/],
    ["a surface width the round doesn't capture", m => ((m.widths = [360]), (m.surfaces[0].widths = [1280])), /"products" widths must be ascending values from 360/],
    ["a surface with no variants", m => delete m.surfaces[0].variants, /needs a variants object/],
    ["a surface missing an option's path", m => delete m.surfaces[0].variants.B, /"products" has no path for option B/],
    ["a path for an option the round lacks", m => (m.surfaces[0].variants.C = "/design-lab/x/c"), /path for option C, which the manifest doesn't offer/],
    ["a relative path", m => (m.surfaces[0].variants.A = "design-lab/x/a"), /option A path must be an absolute route/],
    ["a path that climbs", m => (m.surfaces[0].variants.A = "/design-lab/../x"), /option A path must be an absolute route/],
    ["a path with a query", m => (m.surfaces[0].variants.A = "/design-lab/x?y=1"), /option A path must be an absolute route/],
    ["a decided that isn't an object", m => (m.decided = "B"), /decided must be an object/],
    ["a decided option the round lacks", m => (m.decided = { option: "C", date: "2026-11-03", by: "someone", note: "" }), /decided.option must be one of/],
    ["a decided with a bad date and no note", m => (m.decided = { option: "B", date: "3 Nov", by: "someone" }), /decided.date must be YYYY-MM-DD/],
  ];
  it.each(refusals)("refuses %s", (_what, edit, problem) => {
    const m = manifest();
    edit(m);
    expect(checkManifest(m).join("\n")).toMatch(problem);
  });

  it("accepts a decided record", () => {
    expect(checkManifest({ ...manifest(), decided: { option: "B", date: "2026-11-03", by: "someone", note: "tighter rows" } })).toEqual([]);
  });

  it("requires an async surface's empty and error states", () => {
    const m = manifest();
    m.surfaces = m.surfaces.filter((s: Json) => s.id !== "products-error");
    expect(checkManifest(m)).toEqual(['async surface "products" needs a "products-error" surface']);
    m.surfaces = m.surfaces.filter((s: Json) => s.id !== "products-empty");
    expect(checkManifest(m)).toEqual(['async surface "products" needs a "products-empty" surface', 'async surface "products" needs a "products-error" surface']);
    delete m.surfaces[0].async;
    expect(checkManifest(m)).toEqual([]);
  });

  it("allows 24 images and refuses a 25th or more", () => {
    const surface = (id: string, widths?: number[]) => ({ id, title: id, ...(widths ? { widths } : {}), variants: { A: `/l/${id}/a`, B: `/l/${id}/b`, C: `/l/${id}/c` } });
    const m: Json = { ...manifest(), options: [{ letter: "A", name: "One" }, { letter: "B", name: "Two" }, { letter: "C", name: "Three" }] };
    m.surfaces = ["s1", "s2", "s3", "s4"].map(id => surface(id));
    expect(checkManifest(m)).toEqual([]);
    m.surfaces.push(surface("s5", [360]));
    expect(checkManifest(m)).toEqual(["the round asks for 27 images, and the most is 24 (options × widths, per surface)"]);
  });
});

describe("the note contract", () => {
  const problems = (text: string, m: Json = manifest()) => checkNote(text, m).join("\n");

  it("accepts the fixture note, with or without frontmatter", () => {
    expect(checkNote(NOTE_TEXT, manifest())).toEqual([]);
    expect(checkNote(`---\ncharter: archive\nlast-verified: unverified\n---\n\n${NOTE_TEXT}`, manifest())).toEqual([]);
  });

  it("refuses unclosed frontmatter and an unclosed fence", () => {
    expect(problems(`---\ncharter: archive\n\n${NOTE_TEXT}`)).toMatch(/frontmatter is never closed/);
    expect(problems(`${NOTE_TEXT}\n\`\`\`\n`)).toMatch(/code fence is never closed/);
  });

  it("requires the title the manifest gives", () => {
    expect(problems(note("# Design round: Product list", "# Product list"))).toMatch(/must open with `# Design round: <title>`/);
    expect(problems(note("# Design round: Product list", "# Design round: Products"))).toMatch(/must read "# Design round: Product list"/);
  });

  it("requires the sections in order, with ## Decision optional and last", () => {
    expect(problems(note("## Brief", "## Summary"))).toMatch(/the sections must be ## Recommendation, ## Gallery, ## Options, ## Brief, ## How to answer, then an optional ## Decision/);
    const swapped = NOTE_TEXT.replace("## Recommendation", "## TMP").replace("## Options", "## Recommendation").replace("## TMP", "## Options");
    expect(problems(swapped)).toMatch(/found: ## Options, ## Gallery, ## Recommendation/);
    expect(problems(`${NOTE_TEXT}\n## Notes\n\nmore\n`)).toMatch(/the sections must be/);
    expect(problems(note("## How to answer", "## Decision\n\nB.\n\n## How to answer"))).toMatch(/the sections must be/);
  });

  it("reads a heading inside a code fence as text, and closes a fence only on a bare fence line", () => {
    expect(checkNote(note("## Brief\n", "## Brief\n\n```\n## Not a section\n### X — Nope\n```\n"), manifest())).toEqual([]);
    expect(checkNote(note("## Brief\n", "## Brief\n\n````md\n```js\n## Not a section\n````\n"), manifest())).toEqual([]);
    expect(checkNote(note("## Brief\n", "## Brief\n\n```\n```js\n## Not a section\n"), manifest()).join("\n")).toMatch(/code fence is never closed/);
  });

  it("reports a value that can't be read as text instead of throwing", () => {
    const m = manifest();
    m.options[0].letter = { toString: 0 };
    expect(checkManifest(m)).toEqual(["the manifest holds a value that can't be read as text"]);
    expect(checkNote(NOTE_TEXT, m)).toEqual(["the note or its manifest holds a value that can't be read as text"]);
  });

  it("keeps ## Decision and the manifest's decided together", () => {
    const decided = { ...manifest(), decided: { option: "B", date: "2026-11-03", by: "someone", note: "" } };
    const withDecision = `${NOTE_TEXT}\n## Decision\n\nB — Dense, decided on 3 Nov 2026.\n`;
    expect(checkNote(withDecision, decided)).toEqual([]);
    expect(problems(withDecision)).toMatch(/the note has ## Decision, but the manifest has no decided/);
    expect(problems(NOTE_TEXT, decided)).toMatch(/the manifest is decided, but the note has no ## Decision/);
    expect(problems(`${NOTE_TEXT}\n## Decision\n\n`, decided)).toMatch(/## Decision is empty/);
  });

  it("requires a recommendation that is one of the options, and the axis", () => {
    expect(problems(note("Recommended: B — ", "We like B — "))).toMatch(/needs a line `Recommended: <letter> — <why>`/);
    expect(problems(note("Recommended: B", "Recommended: C"))).toMatch(/the recommendation C is not one of the options \(A, B\)/);
    expect(problems(note("Options vary on: density", "Density."))).toMatch(/needs a line `Options vary on: <axis>`/);
  });

  it("requires one gallery block, inside ## Gallery and not empty", () => {
    expect(problems(note("<!-- design-round:gallery -->\n", ""))).toMatch(/exactly one <!-- design-round:gallery --> line/);
    expect(problems(`${NOTE_TEXT}\n<!-- /design-round:gallery -->\n`)).toMatch(/exactly one/);
    expect(problems(note("Screenshots are added by CI after this step merges.", ""))).toMatch(/the gallery block is empty/);
    const moved = note("<!-- design-round:gallery -->\n\nScreenshots are added by CI after this step merges.\n\n<!-- /design-round:gallery -->\n", "TBD\n").replace("## Brief\n", "## Brief\n\n<!-- design-round:gallery -->\nx\n<!-- /design-round:gallery -->\n");
    expect(problems(moved)).toMatch(/must sit inside ## Gallery/);
  });

  it("requires the options the manifest lists, letter and name, each with its idea, Uses, New and one trade-off", () => {
    expect(problems(note("### B — Dense", "### C — Dense"))).toMatch(/## Options must hold ### A — Quiet, ### B — Dense, as in the manifest \(found: ### A — Quiet, ### C — Dense\)/);
    expect(problems(note("### B — Dense", "### B — Packed"))).toMatch(/found: ### A — Quiet, ### B — Packed/);
    expect(problems(note("One card per product, with room around the price and its status.\n", ""))).toMatch(/option A needs a paragraph saying its idea/);
    expect(problems(note("- **New**: none\n", ""))).toMatch(/option A needs exactly one `- \*\*New\*\*:` line/);
    expect(problems(note("- **Uses**: `EmptyState`, `ErrorDisplay`, `StatusPill`\n- **New**: a compact", "- **New**: a compact"))).toMatch(/option B needs exactly one `- \*\*Uses\*\*:` line/);
    expect(problems(note("- **Trade-off**: easy", "- **Trade-off**: twice\n- **Trade-off**: easy"))).toMatch(/option A needs exactly one `- \*\*Trade-off\*\*:` line/);
  });

  it("requires a brief", () => {
    expect(problems(note("Show a brand's products with each one's price status, including the empty list and a load failure.\n", ""))).toMatch(/## Brief is empty/);
  });

  it("refuses a placeholder, a missing or bare issue link and a wrong /decide in How to answer", () => {
    expect(problems(note("[#42](https://github.com/example-org/example-app/issues/42)", "[#<issue>](<repo URL>/issues/<issue>)"))).toMatch(/## How to answer still holds the placeholder <issue>/);
    expect(problems(note("[#42](https://github.com/example-org/example-app/issues/42)", "#{N}"))).toMatch(/still holds the placeholder #\{N\}/);
    expect(problems(note("`/decide 1 B`", "`/decide <step> <default>`"))).toMatch(/still holds the placeholder <step>/);
    expect(problems(note("[#42](https://github.com/example-org/example-app/issues/42)", "#42"))).toMatch(/must link the plan's issue in full/);
    expect(problems(note("issues/42)", "issues/43)"))).toMatch(/must link the plan's issue in full/);
    expect(problems(note("`/decide 1 B`", "`/decide 1 A`"))).toMatch(/must offer `\/decide 1 B`, the step and the recommendation/);
    expect(problems(NOTE_TEXT, { ...manifest(), step: 2 })).toMatch(/must offer `\/decide 2 B`/);
  });
});

describe("check", () => {
  it("passes the reference round, the DoD's own command", () => {
    const res = run("check", relative(process.cwd(), FIXTURE));
    expect(res).toMatchObject({ status: 0, last: "ROUND_OK", stderr: "" });
    expect(checkRound(FIXTURE)).toEqual({ ok: true, problems: [] });
  });

  it("names each problem on stderr and ends ROUND_INVALID with exit 1", () => {
    const dir = round({ "manifest.json": null });
    const res = run("check", dir);
    expect(res.status).toBe(1);
    expect(res.last).toBe("ROUND_INVALID");
    expect(res.stderr).toContain(`design-round: ${dir}: manifest.json is missing\n`);
    const bad = round({ "manifest.json": "{ nope" });
    expect(checkRound(bad).problems).toContain("manifest.json is not valid JSON");
    const noNote = round({ "README.md": null });
    expect(checkRound(noNote).problems).toEqual(["README.md is missing or not a regular file"]);
    const placeholder = round({ "manifest.json": MANIFEST_TEXT.replace(OPEN, "Open <lab URL>.") });
    expect(checkRound(placeholder).problems).toEqual(["manifest.json: open still holds the placeholder <lab URL>"]);
  });

  it("refuses a manifest or note that is a symbolic link", () => {
    const dir = round({ "README.md": null });
    symlinkSync(join(FIXTURE, "README.md"), join(dir, "README.md"));
    expect(checkRound(dir).problems).toEqual(["README.md is missing or not a regular file"]);
    const linked = round({ "manifest.json": null });
    symlinkSync(join(FIXTURE, "manifest.json"), join(linked, "manifest.json"));
    expect(checkRound(linked).problems).toEqual(["manifest.json is not a regular file"]);
  });

  it("ends ROUND_INVALID on a hostile manifest, and the gallery and index report it", () => {
    const hostile = MANIFEST_TEXT.replace('"letter": "A"', '"letter": { "toString": 0 }');
    const dir = round({ "manifest.json": hostile });
    const res = run("check", dir);
    expect(res).toMatchObject({ status: 1, last: "ROUND_INVALID" });
    expect(res.stderr).toContain("manifest.json: the manifest holds a value that can't be read as text");
    expect(run("gallery", dir, "--status", "off").status).toBe(1);
    const rounds = join(tmpRoot, `hostile-${++n}`);
    cpSync(dir, join(rounds, "hostile"), { recursive: true });
    expect(indexRounds(rounds).rounds.map(r => r?.problem)).toEqual(["manifest.json: the manifest holds a value that can't be read as text"]);
  });

  it("refuses a capture.json with an unknown field or an image listed twice", () => {
    const capture = (extra: Json) => ({ status: "fail", sha: SHA, capturedAt: "2026-11-03T14:05:09Z", images: [], ...extra });
    expect(checkCapture(capture({ url: "x" }), manifest())).toEqual(['it has an unknown field "url"']);
    const twice = [{ file: "products-a-360.jpg", quality: 80 }, { file: "products-a-360.jpg", quality: 65, extra: 1 }];
    expect(checkCapture(capture({ images: twice }), manifest())).toEqual(['image 2 has an unknown field "extra"', "products-a-360.jpg is listed twice"]);
  });

  it("checks a capture.json that is present", () => {
    const dir = round();
    passed(dir);
    expect(checkRound(dir)).toEqual({ ok: true, problems: [] });
    rmSync(join(dir, "products-a-360.jpg"));
    writeFileSync(join(dir, "capture.json"), JSON.stringify({ status: "pass", sha: "abc1234", capturedAt: "yesterday", images: [{ file: "products-a-360.jpg", quality: 80.5 }, { file: "../x.jpg", quality: 80 }] }));
    expect(checkRound(dir).problems).toEqual([
      "capture.json: sha must be a full 40-character commit hash",
      "capture.json: capturedAt must be an ISO 8601 time",
      "capture.json: products-a-360.jpg is not a file in the round",
      "capture.json: image 1 quality must be a whole number from 1 to 100",
      "capture.json: image 2 is not one the manifest asks for",
      ...imageJobs(manifest()).map((j: Json) => j.file).filter((f: string) => f !== "products-a-360.jpg").map((f: string) => `capture.json: a passed capture is missing ${f}`),
    ]);
  });

  it("exits 2 with ROUND_INVALID for a directory that doesn't exist, and on a usage error", () => {
    const res = run("check", join(tmpRoot, "nowhere"));
    expect(res).toMatchObject({ status: 2, last: "ROUND_INVALID" });
    expect(res.stderr).toMatch(/^design-round: .*nowhere is not a directory/);
    expect(run("check")).toMatchObject({ status: 2, last: "ROUND_INVALID" });
    expect(run("check", "a", "b")).toMatchObject({ status: 2, last: "ROUND_INVALID", stderr: expect.stringMatching(/^design-round: one directory at a time/) });
    expect(run().stderr).toMatch(/^design-round: a command is required/);
  });
});

describe("gallery", () => {
  const read = (dir: string) => readFileSync(join(dir, "README.md"), "utf8");
  const gallery = (dir: string, status: string) => {
    const lines: string[] = [];
    const errs: string[] = [];
    const code = main(["gallery", dir, "--status", status], { log: (s: string) => lines.push(s), err: (s: string) => errs.push(s) });
    return { code, out: lines.join("\n"), err: errs.join("\n") };
  };
  const block = (text: string) => text.slice(text.indexOf("<!-- design-round:gallery -->"), text.indexOf("<!-- /design-round:gallery -->") + "<!-- /design-round:gallery -->".length);
  const outside = (text: string) => text.replace(block(text), "BLOCK");

  it("writes the pending line, and the fixture already holds it", () => {
    const dir = round();
    expect(gallery(dir, "pending")).toMatchObject({ code: 0, out: expect.stringContaining("already in") });
    expect(read(dir)).toBe(NOTE_TEXT);
  });

  it("writes the off line with the manifest's open text", () => {
    const dir = round();
    expect(gallery(dir, "off").code).toBe(0);
    expect(block(read(dir))).toBe(`<!-- design-round:gallery -->\n\nThis project takes no screenshots. ${OPEN}\n\n<!-- /design-round:gallery -->`);
    expect(outside(read(dir))).toBe(outside(NOTE_TEXT));
  });

  it("writes the fail line with the flattened reason, and ends the open text with one stop", () => {
    const dir = round({ "manifest.json": MANIFEST_TEXT.replace(OPEN, "Run the dev server and open /design-lab/product-list") });
    expect(gallery(dir, "fail:the capture job didn't report back").code).toBe(0);
    expect(block(read(dir))).toContain("\nScreenshots failed: the capture job didn't report back. Run the dev server and open /design-lab/product-list.\n");
  });

  it("never shows the capture job's reason.txt, only the reason it is given", () => {
    const dir = round({ "reason.txt": "see https://evil.example/x and @someone" });
    writeFileSync(join(dir, "capture.json"), JSON.stringify({ status: "fail", reason: "visit www.evil.example", sha: SHA, capturedAt: "2026-11-03T14:05:09Z", images: [] }));
    expect(gallery(dir, "fail:the capture job failed").code).toBe(0);
    const text = read(dir);
    expect(block(text)).toContain(`Screenshots failed: the capture job failed. ${OPEN}`);
    expect(text).not.toMatch(/evil|someone/);
  });

  it("renders the stamp, the 360 px row, the 1280 px stack, alt text and clip marks for a passed capture", () => {
    const dir = round();
    const images = imageJobs(manifest()).map((j: Json) => ({ file: j.file, quality: 80, ...(j.file === "products-b-1280.jpg" ? { clippedAt: 4096 } : j.file === "products-error-a-360.jpg" ? { clippedAt: 2000 } : {}) }));
    passed(dir, images);
    expect(gallery(dir, "pass").code).toBe(0);
    const img = (file: string, alt: string) => `<a href="${file}"><img src="${file}" alt="${alt}" width="300"></a>`;
    expect(block(read(dir))).toBe(
      [
        "<!-- design-round:gallery -->",
        "",
        "Captured 3 Nov 2026, 14:05 UTC from abc1234.",
        "",
        "### Products",
        "",
        `${img("products-a-360.jpg", "Products, option A (Quiet), 360 px")} ${img("products-b-360.jpg", "Products, option B (Dense), 360 px")}`,
        "",
        "[![Products, option A (Quiet), 1280 px](products-a-1280.jpg)](products-a-1280.jpg)",
        "",
        "[![Products, option B (Dense), 1280 px](products-b-1280.jpg)](products-b-1280.jpg) (clipped at 4096 px)",
        "",
        "### Products, empty",
        "",
        `${img("products-empty-a-360.jpg", "Products, empty, option A (Quiet), 360 px")} ${img("products-empty-b-360.jpg", "Products, empty, option B (Dense), 360 px")}`,
        "",
        "### Products, error",
        "",
        `${img("products-error-a-360.jpg", "Products, error, option A (Quiet), 360 px")} (clipped at 2000 px) ${img("products-error-b-360.jpg", "Products, error, option B (Dense), 360 px")}`,
        "",
        "<!-- /design-round:gallery -->",
      ].join("\n"),
    );
    expect(outside(read(dir))).toBe(outside(NOTE_TEXT));
    expect(checkRound(dir)).toEqual({ ok: true, problems: [] });
  });

  it("stamps the capture time in UTC from any offset", () => {
    const dir = round();
    passed(dir, undefined, { capturedAt: "2026-11-04T00:30:00+02:00" });
    gallery(dir, "pass");
    expect(read(dir)).toContain("\nCaptured 3 Nov 2026, 22:30 UTC from abc1234.\n");
  });

  it("escapes an ampersand in the alt attribute", () => {
    const m = manifest();
    m.surfaces[0].title = "Prices & status";
    expect(renderGallery(m, { kind: "pass" }, { sha: SHA, capturedAt: "2026-11-03T14:05:09Z", images: [] }).join("\n")).toContain('alt="Prices &amp; status, option A (Quiet), 360 px"');
  });

  it("is idempotent for every status, and returns to the pending note byte for byte", () => {
    const dir = round();
    passed(dir);
    for (const status of ["pass", "fail:the capture job failed", "off", "pending"]) {
      expect(writeGallery(dir, { pass: { kind: "pass" }, off: { kind: "off" }, pending: { kind: "pending" } }[status] ?? { kind: "fail", reason: "the capture job failed" })).toBe(true);
      const once = read(dir);
      expect(gallery(dir, status)).toMatchObject({ code: 0, out: expect.stringContaining("already in") });
      expect(read(dir)).toBe(once);
    }
    expect(read(dir)).toBe(NOTE_TEXT);
  });

  it("refuses a pass without a passed capture, leaving the note untouched (exit 1)", () => {
    const cases: [string, (dir: string) => void, RegExp][] = [
      ["no capture.json", () => {}, /capture.json is missing/],
      ["a failed capture", dir => passed(dir, undefined, { status: "fail" }), /does not record a passed capture/],
      ["a missing image file", dir => (passed(dir), rmSync(join(dir, "products-b-1280.jpg"))), /products-b-1280.jpg is not a file in the round/],
      ["an image left out of the list", dir => passed(dir, imageJobs(manifest()).slice(1).map((j: Json) => ({ file: j.file, quality: 80 }))), /a passed capture is missing products-a-360.jpg/],
      ["an image that is a symbolic link", dir => (passed(dir), rmSync(join(dir, "products-a-360.jpg")), symlinkSync("/etc/hostname", join(dir, "products-a-360.jpg"))), /products-a-360.jpg is not a file in the round/],
    ];
    for (const [what, setup, problem] of cases) {
      const dir = round();
      setup(dir);
      const res = gallery(dir, "pass");
      expect(res.code, what).toBe(1);
      expect(res.err, what).toMatch(problem);
      expect(read(dir), what).toBe(NOTE_TEXT);
    }
  });

  it("refuses a note without one gallery block, and an invalid manifest (exit 1)", () => {
    const noBlock = round({ "README.md": note("<!-- /design-round:gallery -->", "") });
    expect(gallery(noBlock, "pending")).toMatchObject({ code: 1, err: expect.stringContaining("needs one <!-- design-round:gallery --> line before one") });
    const twice = round({ "README.md": `${NOTE_TEXT}\n<!-- design-round:gallery -->\n<!-- /design-round:gallery -->\n` });
    expect(gallery(twice, "pending").code).toBe(1);
    const invalid = round({ "manifest.json": MANIFEST_TEXT.replace('"version": 1', '"version": 2') });
    expect(gallery(invalid, "off")).toMatchObject({ code: 1, err: expect.stringContaining("version must be 1") });
  });

  it("refuses an unknown status as a usage error (exit 2)", () => {
    for (const status of ["fail", "passed", ""]) expect(run("gallery", round(), "--status", status).status).toBe(2);
    expect(run("gallery", round()).stderr).toMatch(/^design-round: gallery needs --status/);
    expect(run("gallery", join(tmpRoot, "nowhere"), "--status", "off").status).toBe(2);
  });
});

describe("reason flattening", () => {
  const cases: [string, string][] = [
    ["the capture job failed", "the capture job failed"],
    ["the capture job didn't run", "the capture job didn't run"],
    ["the capture job didn’t run", "the capture job didn't run"],
    ["line one\nline two\r\nthree", "line one line two three"],
    ["see https://evil.example/x", "see https evil example x"],
    ["visit www.evil.example now", "visit www evil example now"],
    ["(www.evil.example)", "www evil example"],
    ["ｗｗｗ．evil．example", "www evil example"],
    ["https&colon;//evil.example", "https colon evil example"],
    ["_https://x.y_", "https x y"],
    ["[click](https://x.y) <img src=x onerror=alert(1)>", "click https x y img src x onerror alert 1"],
    ["ping @maintainer about #42 and GH-1", "ping maintainer about 42 and GH-1"],
    ["**bold** `code` ~~gone~~ | table |", "bold code gone table"],
    ["mail someone@example.com", "mail someone example com"],
    ["- a list item", "a list item"],
    ["", "the capture job failed"],
    ["<<<>>>", "the capture job failed"],
  ];
  it.each(cases)("flattens %j", (input, output) => {
    expect(flattenReason(input)).toBe(output);
  });

  it("keeps at most 200 characters, and nothing outside letters, digits, spaces and , ' -", () => {
    const long = flattenReason(`${"a ".repeat(150)}https://x.y`);
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long).toBe("a ".repeat(100).trimEnd());
    const all = flattenReason(Array.from({ length: 0x250 }, (_, k) => String.fromCharCode(k)).join(""));
    expect(all).toMatch(/^[A-Za-z0-9 ,'-]{1,200}$/);
  });

  it("never lets the fail line's own period turn a trailing www into a link", () => {
    const reasons = ["extra file www", "see www", "WWW", "Www", "www", "a,www", "a-www", "a'www", "visit https://evil.example/www", "www-", "www,", "www'", "www www", "x www. www", `${"a ".repeat(98)}b www`, `${"b".repeat(197)} www more`];
    for (const reason of reasons) {
      const line = renderGallery(manifest(), { kind: "fail", reason }, null).find((l: string) => l.startsWith("Screenshots failed: "));
      expect(line, reason).not.toMatch(/(?:^|[^A-Za-z0-9])www\./i);
    }
    expect(flattenReason("extra file www")).toBe("extra file");
    expect(flattenReason("www")).toBe("the capture job failed");
    expect(flattenReason("awww")).toBe("awww");
    expect(flattenReason("www site down")).toBe("www site down");
  });
});

describe("index", () => {
  const base = () => {
    const dir = join(tmpRoot, `rounds-${++n}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const add = (rounds: string, name: string, files: Record<string, string>) => {
    mkdirSync(join(rounds, name), { recursive: true });
    for (const [rel, body] of Object.entries(files)) writeFileSync(join(rounds, name, rel), body);
  };
  const problemRow = (dir: string, problem: string) => ({ dir, title: null, plan: null, step: null, options: [], surfaces: [], decided: null, problem });

  it("gives no rounds for a directory that doesn't exist, and writes that file", () => {
    expect(indexRounds(join(tmpRoot, "absent"))).toEqual({ rounds: [] });
    const out = join(tmpRoot, `out-${++n}`, "rounds.json");
    expect(run("index", join(tmpRoot, "absent"), "--out", out).status).toBe(0);
    expect(readFileSync(out, "utf8")).toBe('{\n  "rounds": []\n}\n');
  });

  it("skips a canvas-only record and lists every other directory, sorted, with a problem row where the manifest is missing or bad", () => {
    const rounds = base();
    add(rounds, "design-system-v0", { "canvas.md": "# Canvas\n", "canvas.html": "<html></html>" });
    add(rounds, "product-list", { "README.md": NOTE_TEXT, "manifest.json": MANIFEST_TEXT });
    add(rounds, "decided", { "README.md": NOTE_TEXT, "manifest.json": JSON.stringify({ ...manifest(), decided: { option: "B", date: "2026-11-03", by: "someone", note: "" } }) });
    add(rounds, "canvas-and-note", { "canvas.md": "# Canvas\n", "README.md": NOTE_TEXT });
    add(rounds, "deleted-manifest", { "README.md": NOTE_TEXT });
    add(rounds, "empty", {});
    add(rounds, "broken-json", { "README.md": NOTE_TEXT, "manifest.json": "{" });
    add(rounds, "invalid", { "README.md": NOTE_TEXT, "manifest.json": JSON.stringify({ ...manifest(), options: [] }) });
    add(rounds, "no-note", { "manifest.json": MANIFEST_TEXT });
    add(rounds, ".hidden", { "manifest.json": "{" });
    writeFileSync(join(rounds, "README.md"), "# Rounds\n");
    symlinkSync(join(rounds, "product-list"), join(rounds, "linked"));

    const index = indexRounds(rounds, { base: tmpRoot });
    const rel = rounds.slice(tmpRoot.length + 1);
    const row = (name: string, decided: Json | null) => ({
      dir: `${rel}/${name}`,
      title: "Product list",
      plan: "docs/plans/product-list.md",
      step: 1,
      options: [{ letter: "A", name: "Quiet" }, { letter: "B", name: "Dense" }],
      surfaces: manifest().surfaces.map((s: Json) => ({ id: s.id, title: s.title, nav: "products", variants: s.variants })),
      decided,
      problem: null,
    });
    expect(index).toEqual({
      rounds: [
        problemRow(`${rel}/broken-json`, "manifest.json is not valid JSON"),
        problemRow(`${rel}/canvas-and-note`, "has no manifest.json"),
        row("decided", { option: "B", date: "2026-11-03", by: "someone", note: "" }),
        problemRow(`${rel}/deleted-manifest`, "has no manifest.json"),
        problemRow(`${rel}/empty`, "has no manifest.json"),
        problemRow(`${rel}/invalid`, "manifest.json: options must list two or three options, and 6 more: run check on it"),
        problemRow(`${rel}/linked`, "is a symbolic link, not a round directory"),
        problemRow(`${rel}/no-note`, "has no README.md"),
        row("product-list", null),
      ],
    });
  });

  it("writes the same file for the same rounds, from the command line, relative to the working directory", () => {
    const rounds = base();
    add(rounds, "product-list", { "README.md": NOTE_TEXT, "manifest.json": MANIFEST_TEXT });
    const out = join(rounds, "..", `index-${++n}.json`);
    const res = spawnSync(process.execPath, [BIN, "index", rounds.slice(tmpRoot.length + 1), "--out", out], { cwd: tmpRoot, encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    const first = readFileSync(out, "utf8");
    expect(JSON.parse(first).rounds.map((r: Json) => r.dir)).toEqual([`${rounds.slice(tmpRoot.length + 1)}/product-list`]);
    spawnSync(process.execPath, [BIN, "index", `./${rounds.slice(tmpRoot.length + 1)}/`, "--out", out], { cwd: tmpRoot, encoding: "utf8" });
    expect(readFileSync(out, "utf8")).toBe(first);
  });

  it("refuses a rounds path that is a file, and a missing --out", () => {
    const file = join(tmpRoot, `file-${++n}`);
    writeFileSync(file, "x");
    expect(run("index", file, "--out", join(tmpRoot, "x.json")).status).toBe(2);
    expect(existsSync(join(tmpRoot, "x.json"))).toBe(false);
    expect(run("index", tmpRoot).stderr).toMatch(/^design-round: index needs --out/);
    expect(run("index", tmpRoot, "--out").stderr).toMatch(/^design-round: --out needs a value/);
  });
});
