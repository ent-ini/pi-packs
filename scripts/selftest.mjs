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

const skillManifest = (overrides = {}) => ({
  schema: 1,
  id: "hello",
  version: "0.1.0",
  kind: "skill",
  title: "Hello",
  summary: "Greets the employee by name, as a minimal package example.",
  category: "example",
  provides: { skills: ["."] },
  env: [{ key: "HELLO_NAME", filled_by: "employee", required: true, note: "Спросить у сотрудника, не секрет." }],
  requires: { apt: [], runtime: "none" },
  setup: "SETUP.md",
  checks: [],
  license: "MIT",
  ...overrides,
});

const toolManifest = (overrides = {}) => ({
  schema: 1,
  id: "echo",
  version: "0.1.0",
  kind: "tool",
  title: "Echo",
  summary: "Minimal tool package: one extension that echoes the text it is given.",
  category: "example",
  provides: { extensions: ["index.ts"], tools: ["example_echo"] },
  env: [],
  visibility: { default: "deferred" },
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
  await mkdir(join(root, "skills"), { recursive: true });
  await mkdir(join(root, "tools"), { recursive: true });
  return fn(root);
}

async function makeSkill(root, id = "hello", { overrides = {}, setup = SETUP, files = {}, omitSetup = false } = {}) {
  const dir = join(root, "skills", id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "manifest.json"), `${JSON.stringify(skillManifest({ id, ...overrides }), null, 2)}\n`);
  if (!omitSetup) await writeFile(join(dir, "SETUP.md"), setup);
  await writeFile(join(dir, "SKILL.md"), "# Hello\n\nA skill that greets the employee.\n");
  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, path);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content);
  }
  return dir;
}

async function makeTool(root, id = "echo", { overrides = {}, files = {} } = {}) {
  const dir = join(root, "tools", id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "manifest.json"), `${JSON.stringify(toolManifest({ id, ...overrides }), null, 2)}\n`);
  await writeFile(join(dir, "SETUP.md"), SETUP);
  await writeFile(join(dir, "index.ts"), "export default function () {}\n");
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

await test("a well-formed skill package is accepted", async () => {
  await withRepo(async (root) => {
    await makeSkill(root);
    const { manifest: parsed, digest, files } = await readPackage(root, "skill", "hello");
    assert.equal(parsed.id, "hello");
    assert.equal(parsed.kind, "skill");
    assert.equal(parsed.path, "skills/hello");
    assert.match(digest, /^sha256:[a-f0-9]{64}$/);
    assert.ok(files.length >= 3);
  });
});

await test("a well-formed tool package is accepted", async () => {
  await withRepo(async (root) => {
    await makeTool(root);
    const { manifest: parsed } = await readPackage(root, "tool", "echo");
    assert.equal(parsed.kind, "tool");
    assert.equal(parsed.path, "tools/echo");
    assert.deepEqual(parsed.provides.extensions, ["index.ts"]);
  });
});

await test("the digest is stable and changes with any byte", async () => {
  await withRepo(async (root) => {
    const dir = await makeSkill(root);
    const first = packageDigest(await collectPackageFiles(dir));
    const second = packageDigest(await collectPackageFiles(dir));
    assert.equal(first, second);
    await writeFile(join(dir, "SKILL.md"), "# Hello\n\nChanged.\n");
    assert.notEqual(packageDigest(await collectPackageFiles(dir)), first);
  });
});

await test("scan is deterministic and covers both folders", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "zulu", { overrides: { id: "zulu" } });
    await makeSkill(root, "alpha", { overrides: { id: "alpha" } });
    await makeTool(root, "echo");
    const first = JSON.stringify(await scanPackages(root));
    const second = JSON.stringify(await scanPackages(root));
    assert.equal(first, second);
    const { catalogs, registry, problems } = await scanPackages(root);
    assert.deepEqual(problems, []);
    assert.deepEqual(catalogs.skill.packages.map((entry) => entry.id), ["alpha", "zulu"]);
    assert.deepEqual(catalogs.tool.packages.map((entry) => entry.id), ["echo"]);
    assert.deepEqual(registry.catalogs, ["skills/catalog.json", "tools/catalog.json"]);
  });
});

await test("the same id cannot live in both folders", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "echo", { overrides: { id: "echo" } });
    await makeTool(root, "echo");
    const { problems } = await scanPackages(root);
    assert.ok(problems.some((problem) => problem.code === "duplicate-id"));
  });
});

await test("kind and folder must agree", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { overrides: { kind: "tool" } });
    await expectCode("kind-folder-mismatch", () => readPackage(root, "skill", "hello"));
  });
});

await test("a skill package cannot ship code", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { overrides: { provides: { skills: ["."], extensions: ["index.ts"] } }, files: { "index.ts": "export default 1;\n" } });
    await expectCode("skill-ships-code", () => readPackage(root, "skill", "hello"));
  });
});

await test("a tool package must ship an extension", async () => {
  await withRepo(async (root) => {
    await makeTool(root, "echo", { overrides: { provides: { skills: [] } } });
    await expectCode("empty-package", () => readPackage(root, "tool", "echo"));
  });
});

await test("a tool package must list its tool names", async () => {
  await withRepo(async (root) => {
    await makeTool(root, "echo", { overrides: { provides: { extensions: ["index.ts"] } } });
    await expectCode("missing-tool-names", () => readPackage(root, "tool", "echo"));
  });
});

await test("a tool name must be a safe identifier", async () => {
  await withRepo(async (root) => {
    await makeTool(root, "echo", { overrides: { provides: { extensions: ["index.ts"], tools: ["Echo Tool"] } } });
    await expectCode("invalid-tool-name", () => readPackage(root, "tool", "echo"));
  });
});

await test("a skill package cannot declare tools", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { overrides: { provides: { skills: ["."], tools: ["hello_echo"] } } });
    await expectCode("tools-on-skill", () => readPackage(root, "skill", "hello"));
  });
});

await test("a symbolic link is refused", async () => {
  await withRepo(async (root) => {
    const dir = await makeSkill(root);
    await symlink("/etc/passwd", join(dir, "leak.txt"));
    await expectCode("symlink-not-allowed", () => collectPackageFiles(dir));
  });
});

await test("a secret-looking file is refused", async () => {
  await withRepo(async (root) => {
    const dir = await makeSkill(root, "hello", { files: { ".env": "TOKEN=1\n" } });
    await expectCode("secret-file", () => collectPackageFiles(dir));
  });
});

await test("live credential content is refused", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { files: { "NOTES.md": "token: github_pat_11ABCDEFG0123456789_abcdefghijklmnop\n" } });
    await expectCode("secret-content", () => collectPackageFiles(join(root, "skills", "hello")));
  });
});

await test("id must match the directory name", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { overrides: { id: "other" } });
    await expectCode("id-mismatch", () => readPackage(root, "skill", "hello"));
  });
});

await test("an unknown manifest key is refused", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { overrides: { requiresApt: ["chromium"] } });
    await expectCode("unknown-manifest-key", () => readPackage(root, "skill", "hello"));
  });
});

await test("an employee-filled variable cannot carry a default", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { overrides: { env: [{ key: "HELLO_NAME", filled_by: "employee", default: "Artem" }] } });
    await expectCode("employee-value-with-default", () => readPackage(root, "skill", "hello"));
  });
});

await test("a variable is filled by the admin or by the employee, not both", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { overrides: { env: [{ key: "HELLO_NAME", filled_by: "admin", secret: true }] } });
    await expectCode("secret-filled-by-admin", () => readPackage(root, "skill", "hello"));
  });
});

await test("a required employee variable must say where to get it", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { overrides: { env: [{ key: "HELLO_NAME", filled_by: "employee", required: true }] } });
    await expectCode("required-employee-note", () => readPackage(root, "skill", "hello"));
  });
});

await test("an admin default is allowed and reaches the catalog", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", {
      overrides: { env: [{ key: "HELLO_NAME", filled_by: "employee", required: true, note: "Спросить у сотрудника." }, { key: "HELLO_MODE", filled_by: "admin", default: "polite", kind: "string" }] },
    });
    const { registryEntry } = await import("./lib/packs.mjs");
    const entry = registryEntry(await readPackage(root, "skill", "hello"));
    assert.deepEqual(entry.env.employee, [{ key: "HELLO_NAME", required: true, secret: false }]);
    assert.deepEqual(entry.env.admin, [{ key: "HELLO_MODE", required: false, default: "polite" }]);
  });
});

await test("duplicate variable names are refused", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { overrides: { env: [{ key: "HELLO_NAME" }, { key: "HELLO_NAME" }] } });
    await expectCode("duplicate-env-name", () => readPackage(root, "skill", "hello"));
  });
});

await test("two packages may share one .env without roles or a secret default", async () => {
  await withRepo(async (root) => {
    const env = {file:"shared.env",variables:[
      {key:"HOST",default:"https://example.org",description:"Address"},
      {key:"TOKEN",required:true,secret:true,description:"Personal access"},
    ]};
    await makeSkill(root,"hello",{overrides:{env}});
    await makeTool(root,"echo",{overrides:{env}});
    const {catalogs,problems} = await scanPackages(root);
    assert.deepEqual(problems,[]);
    for (const kind of ["skill","tool"]) {
      const field = catalogs[kind].packages[0].env;
      assert.equal(field.file,"shared.env");
      assert.equal(field.variables[1].secret,true);
      assert.equal(field.variables[1].default,undefined);
      assert.ok(!("filled_by" in field.variables[0]));
    }
  });
});

await test("reject unsafe template filenames, extra lines and published secrets", async () => {
  await withRepo(async root=>{
    const manifest = {file:"shared.env",variables:[{key:"API_KEY",secret:true}]};
    for (const file of ["../victim.env","/etc/test.env","a/b.env",".env","x.env\\x","x.env\n","x.sh"]) {
      await makeSkill(root,"hello",{overrides:{env:{...manifest,file}}});
      await expectCode("invalid-env-file",()=>readPackage(root,"skill","hello"));
    }
    for (const variable of [{secret:true,default:"abc"}, {description:"a\nKEY=2"}, {default:"a\rKEY=2"}]) {
      await makeSkill(root,"hello",{overrides:{env:{...manifest,variables:[{key:"API_KEY",...variable}]}}});
      await expectCode("invalid-env-template",()=>readPackage(root,"skill","hello"));
    }
  });
});

await test("visibility is refused on a skill package", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { overrides: { visibility: { default: "deferred" } } });
    await expectCode("visibility-on-skill", () => readPackage(root, "skill", "hello"));
  });
});

await test("codemode is a supported tool exposure", async () => {
  await withRepo(async (root) => {
    await makeTool(root, "echo", { overrides: { visibility: { default: "codemode" } } });
    assert.equal((await readPackage(root, "tool", "echo")).manifest.visibility.default, "codemode");
  });
});

await test("visibility accepts only known values", async () => {
  await withRepo(async (root) => {
    await makeTool(root, "echo", { overrides: { visibility: { default: "sometimes" } } });
    await expectCode("invalid-visibility", () => readPackage(root, "tool", "echo"));
  });
});

await test("SETUP.md must carry every section", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { setup: SETUP.split("## How to verify")[0] });
    await expectCode("setup-missing-section", () => readPackage(root, "skill", "hello"));
  });
});

await test("SETUP.md is mandatory", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { omitSetup: true });
    await expectCode("missing-setup", () => readPackage(root, "skill", "hello"));
  });
});

await test("a declared skill must exist at its path", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { overrides: { provides: { skills: ["skills/nope"] } } });
    await expectCode("missing-skill-file", () => readPackage(root, "skill", "hello"));
  });
});

await test("a declared extension must exist and be a .ts file", async () => {
  await withRepo(async (root) => {
    await makeTool(root, "echo", { overrides: { provides: { extensions: ["index.js"] } }, files: { "index.js": "export default 1;\n" } });
    await expectCode("invalid-extension", () => readPackage(root, "tool", "echo"));
  });
});

await test("apt requirements must use recipe ids and runtime \"apt\"", async () => {
  await withRepo(async (root) => {
    await makeTool(root, "echo", { overrides: { requires: { apt: ["chromium-browser"], runtime: "none" } } });
    await expectCode("apt-needs-runtime", () => readPackage(root, "tool", "echo"));
  });
});

await test("check arguments refuse shell syntax", async () => {
  await withRepo(async (root) => {
    await makeSkill(root, "hello", { overrides: { checks: [{ why: "Jira answers", argv: ["jira; rm -rf /"] }] } });
    await expectCode("invalid-check-argv", () => readPackage(root, "skill", "hello"));
  });
});

for (const root of roots) await rm(root, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);