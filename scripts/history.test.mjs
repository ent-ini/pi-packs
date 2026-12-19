import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdtemp, rm, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("regenerating both catalogs cannot silently replace a published version", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-packs-history-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  for (const dir of ["scripts", "skills", "tools", "registry.json"]) {
    await cp(join(import.meta.dirname, "..", dir), join(cwd, dir), { recursive: true });
  }
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  const check = () => spawnSync(process.execPath, ["scripts/validate.mjs"], { cwd, encoding: "utf8" });
  assert.equal(check().status, 0);
  await appendFile(join(cwd, "skills/example-hello/SKILL.md"), "\nChanged without a bump\n");
  execFileSync(process.execPath, ["scripts/build-registry.mjs"], { cwd });
  const result = check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /version-immutable/);
});
