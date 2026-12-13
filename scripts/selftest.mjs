#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PackError, packageDigest, collectPackageFiles, readPackage, scanPackages } from "./lib/packs.mjs";

/**
 * `npm test` — the validator's own tests.
 *
 * Every case builds a throwaway package in a temp directory and asserts either
 * that it is accepted or that it is refused with a specific code. The point is
 * that a bad package fails loudly: this repository publishes executable content
 * that ends up in employee containers.
 */

const SETUP = `# Setup — hello

Instructions for the agent. The employee never edits this file.

## What to collect

One value: how the employee wants to be greeted.

## Where to get it

Ask the employee directly, in one sentence. It is not a secret.

## Where to put it

\`workspace/.secrets/hello.env\`, key \`HELLO_NAME\`.

## How to verify

The agent reads the file and greets the employee by name.

## When to delete this file

After the greeting works and the value is in the secrets file.
`;

const manifest = (overrides = {}) => ({
  schema: 1,
  id: "hello",
  version: "0.1.0",
  kind: "skill",
  title: "Hello",
  summary: "Greets the employee by name, as a minimal package example.",
  category: "example",
  provides: { skills: ["skills/hello"] },
  settings: [{ key: "HELLO_NAME", required: true, kind: "string" }],
  env: ["HELLO_NAME"],
  requires: { apt: [], runtime: "none" },
  setup: "SETUP.md",
  checks: [],
  license: "MIT",
  ...overrides,
});

let failures = 0;
let passed = 0;
const roots = [];

async function withRepo(fn) {
  const root = await mkdtemp(join(tmpdir(), "pi-packs-test-"));
  roots.push(root);
  const packagesDir = join(root, "packages");
  await mkdir(packagesDir, { recursive: true });
  return fn(packagesDir);
}

async function makePackage(packagesDir, id = "hello", { overrides = {}, setup = SETUP, files = {}, omitSetup = false } = {}) {
  const dir = join(packagesDir, id);
  await mkdir(join(dir, "skills", "hello"), { recursive: true });
  await writeFile(join(dir, "manifest.json"), `${JSON.stringify(manifest({ id, ...overrides }), null, 2)}\n`);
  if (!omitSetup) await writeFile(join(dir, "SETUP.md"), setup);
  await writeFile(join(dir, "skills", "hello", "SKILL.md"), "# Hello\n\nA skill that greets the employee.\n");
  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, path);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content);
  }
  return dir;
}

async function expectCode(code, fn) {
  try {
    await fn();
  } catch (error) {
    if (!(error instanceof PackError)) throw error;
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`);
    return;
  }
  assert.fail(`expected a refusal with code ${code}, but nothing was refused`);
}

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${name}\n     ${error.message}`);
  }
}

await test("a well-formed package is accepted", async () => {
  await withRepo(async (packagesDir) => {
    await makePackage(packagesDir);
    const { manifest: parsed, digest, files } = await readPackage(packagesDir, "hello");
    assert.equal(parsed.id, "hello");
    assert.match(digest, /^sha256:[a-f0-9]{64}$/);
    assert.ok(files.length >= 3);
  });
});

await test("the digest is stable and changes with any byte", async () => {
  await withRepo(async (packagesDir) => {
    const dir = await makePackage(packagesDir);
    const first = packageDigest(await collectPackageFiles(dir));
    const second = packageDigest(await collectPackageFiles(dir));
    assert.equal(first, second);
    await writeFile(join(dir, "skills", "hello", "SKILL.md"), "# Hello\n\nChanged.\n");
    assert.notEqual(packageDigest(await collectPackageFiles(dir)), first);
  });
});

await test("scan is deterministic and sorted by id", async () => {
  await withRepo(async (packagesDir) => {
    await makePackage(packagesDir, "zulu", { overrides: { id: "zulu" } });
    await makePackage(packagesDir, "alpha", { overrides: { id: "alpha" } });
    const first = JSON.stringify(await scanPackages(packagesDir));
    const second = JSON.stringify(await scanPackages(packagesDir));
    assert.equal(first, second);
    const { registry } = await scanPackages(packagesDir);
    assert.deepEqual(registry.packages.map((entry) => entry.id), ["alpha", "zulu"]);
  });
});

await test("a symbolic link is refused", async () => {
  await withRepo(async (packagesDir) => {
    const dir = await makePackage(packagesDir);
    await symlink("/etc/passwd", join(dir, "leak.txt"));
    await expectCode("symlink-not-allowed", () => collectPackageFiles(dir));
  });
});

await test("a secret-looking file is refused", async () => {
  await withRepo(async (packagesDir) => {
    const dir = await makePackage(packagesDir, "hello", { files: { ".env": "TOKEN=1\n" } });
    await expectCode("secret-file", () => collectPackageFiles(dir));
  });
});

await test("live credential content is refused", async () => {
  await withRepo(async (packagesDir) => {
    await makePackage(packagesDir, "hello", {
      files: { "skills/hello/NOTES.md": "token: github_pat_11ABCDEFG0123456789_abcdefghijklmnop\n" },
    });
    await expectCode("secret-content", () => collectPackageFiles(join(packagesDir, "hello")));
  });
});

await test("id must match the directory name", async () => {
  await withRepo(async (packagesDir) => {
    await makePackage(packagesDir, "hello", { overrides: { id: "other" } });
    await expectCode("id-mismatch", () => readPackage(packagesDir, "hello"));
  });
});

await test("an unknown manifest key is refused", async () => {
  await withRepo(async (packagesDir) => {
    await makePackage(packagesDir, "hello", { overrides: { requiresApt: ["chromium"] } });
    await expectCode("unknown-manifest-key", () => readPackage(packagesDir, "hello"));
  });
});

await test("a required setting cannot carry a default", async () => {
  await withRepo(async (packagesDir) => {
    await makePackage(packagesDir, "hello", { overrides: { settings: [{ key: "HELLO_NAME", required: true, default: "Artem" }] } });
    await expectCode("required-with-default", () => readPackage(packagesDir, "hello"));
  });
});

await test("a setting must also be listed in env", async () => {
  await withRepo(async (packagesDir) => {
    await makePackage(packagesDir, "hello", { overrides: { env: [] } });
    await expectCode("env-missing-setting", () => readPackage(packagesDir, "hello"));
  });
});

await test("SETUP.md must carry every section", async () => {
  await withRepo(async (packagesDir) => {
    await makePackage(packagesDir, "hello", { setup: SETUP.split("## How to verify")[0] });
    await expectCode("setup-missing-section", () => readPackage(packagesDir, "hello"));
  });
});

await test("SETUP.md is mandatory", async () => {
  await withRepo(async (packagesDir) => {
    await makePackage(packagesDir, "hello", { omitSetup: true });
    await expectCode("missing-setup", () => readPackage(packagesDir, "hello"));
  });
});

await test("a declared skill must exist", async () => {
  await withRepo(async (packagesDir) => {
    await makePackage(packagesDir, "hello", { overrides: { provides: { skills: ["skills/nope"] } } });
    await expectCode("missing-skill-file", () => readPackage(packagesDir, "hello"));
  });
});

await test("a declared extension must exist and be a .ts file", async () => {
  await withRepo(async (packagesDir) => {
    await makePackage(packagesDir, "hello", { overrides: { kind: "tool", provides: { extensions: ["index.js"] } }, files: { "index.js": "export default 1;\n" } });
    await expectCode("invalid-extension", () => readPackage(packagesDir, "hello"));
  });
});

await test("an empty package is refused", async () => {
  await withRepo(async (packagesDir) => {
    await makePackage(packagesDir, "hello", { overrides: { provides: {} } });
    await expectCode("empty-package", () => readPackage(packagesDir, "hello"));
  });
});

await test("apt requirements must use recipe ids and runtime \"apt\"", async () => {
  await withRepo(async (packagesDir) => {
    await makePackage(packagesDir, "hello", { overrides: { requires: { apt: ["chromium-browser"], runtime: "none" } } });
    await expectCode("apt-needs-runtime", () => readPackage(packagesDir, "hello"));
  });
});

await test("check arguments refuse shell syntax", async () => {
  await withRepo(async (packagesDir) => {
    await makePackage(packagesDir, "hello", { overrides: { checks: [{ why: "Jira answers", argv: ["jira; rm -rf /"] }] } });
    await expectCode("invalid-check-argv", () => readPackage(packagesDir, "hello"));
  });
});

for (const root of roots) await rm(root, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);