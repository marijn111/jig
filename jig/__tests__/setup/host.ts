import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sync } from "@/jig/bin/sync-jig.mjs";
import { JIG } from "../paths";

const FIXTURE = join(JIG, "__tests__/host");

/** Builds a rendered test host from the fixture and points `JIG_TEST_HOST` at it, unless the run already names one. */
export default function setup() {
  if (process.env.JIG_TEST_HOST) return;
  const host = mkdtempSync(join(realpathSync(tmpdir()), "jig-test-host-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=jig", "-c", "user.email=jig@example.com", "-c", "commit.gpgsign=false", ...args], {
      cwd: host,
      env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined },
      stdio: "pipe",
    });
  const remove = () => rmSync(host, { recursive: true, force: true });
  try {
    cpSync(FIXTURE, host, { recursive: true });
    symlinkSync(JIG, join(host, "jig"), "dir");
    git("init", "-q");
    sync(host);
    git("add", "-A");
    git("commit", "-qm", "test host");
  } catch (err) {
    remove();
    throw err;
  }
  process.env.JIG_TEST_HOST = host;
  return () => {
    delete process.env.JIG_TEST_HOST;
    remove();
  };
}
