import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { JIG } from "./paths";

const BIN = join(JIG, "bin");
const HOOKS = new Set(["dod-stop-gate.mjs", "guardrail.mjs", "review-artifact.mjs"]);
const tmp = mkdtempSync(join(tmpdir(), "jig-entry-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const linked = join(tmp, "bin");
symlinkSync(BIN, linked, "dir");
const source = (f: string) => readFileSync(join(BIN, f), "utf8");
const bins = Object.values(JSON.parse(readFileSync(join(JIG, "package.json"), "utf8")).bin as Record<string, string>).map(p => basename(p)).sort();

describe("jig/bin entry points", () => {
  it("are exactly the package's bins, the hooks among them", () => {
    expect(bins).toEqual(readdirSync(BIN).filter(f => f.endsWith(".mjs")).sort());
    for (const hook of HOOKS) expect(bins).toContain(hook);
  });

  it.each(bins)("%s compares its own URL with the realpath of the invoked script", f => {
    expect(source(f)).toMatch(/^\s*return (?:fs|nodeFs)\.realpathSync\(process\.argv\[1\]\);$/m);
    expect(source(f)).toMatch(/^if \(process\.argv\[1\] && import\.meta\.url === pathToFileURL\(invokedPath\(\)\)\.href/m);
  });

  it.each(bins.filter(f => !HOOKS.has(f)))("%s runs main when invoked through a symlinked directory", f => {
    const res = spawnSync(process.execPath, [join(linked, f), "--no-such-flag-xyz"], { cwd: tmp, encoding: "utf8", input: "", timeout: 4_000, env: { ...process.env, NODE_ENV: "test" } });
    expect(res.signal, `${f} was killed`).toBeNull();
    expect(res.status, `${f}: ${res.stdout}${res.stderr}`).not.toBe(0);
    expect(res.stderr, f).toMatch(new RegExp(`^${f.replace(/\.mjs$/, "")}: `));
  });
});
