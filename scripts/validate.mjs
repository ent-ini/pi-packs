#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PackError, scanPackages, serializeRegistry } from "./lib/packs.mjs";

/**
 * `npm run registry:check` — validate `packages/` and make sure the committed
 * `registry.json` matches it.
 *
 * Two independent things are checked:
 *
 *   - every package is valid on its own;
 *   - a version that is already in the committed index did not change its
 *     digest. That is the immutability rule: to change a package, bump the
 *     version, otherwise the index loses its meaning as a pin.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const packagesDir = join(root, "packages");
const registryPath = join(root, "registry.json");

const errors = [];

function report(error) {
  if (error instanceof PackError) errors.push({ code: error.code, where: error.where, message: error.message });
  else errors.push({ code: "internal", where: "scripts", message: error.message });
}

let scanned;
try {
  scanned = await scanPackages(packagesDir);
} catch (error) {
  report(error);
}

if (scanned) {
  for (const problem of scanned.problems) report(problem);

  let previous = { packages: [] };
  try {
    previous = JSON.parse(await readFile(registryPath, "utf8"));
  } catch {
    errors.push({ code: "registry-missing", where: "registry.json", message: "registry.json is missing or unreadable. Run `npm run registry:build`." });
  }

  const published = new Map((previous.packages ?? []).map((entry) => [`${entry.id}@${entry.version}`, entry.digest]));
  for (const entry of scanned.registry.packages) {
    const known = published.get(`${entry.id}@${entry.version}`);
    if (known && known !== entry.digest) {
      errors.push({
        code: "version-immutable",
        where: `${entry.path}/manifest.json`,
        message: `${entry.id}@${entry.version} is already published with a different digest. Bump the version instead of editing it.`,
      });
    }
  }

  const expected = serializeRegistry(scanned.registry);
  const actual = await readFile(registryPath, "utf8").catch(() => null);
  if (actual !== null && actual !== expected) {
    errors.push({ code: "registry-stale", where: "registry.json", message: "registry.json does not match packages/. Run `npm run registry:build`." });
  }

  if (!errors.length) {
    const count = scanned.registry.packages.length;
    console.log(`registry:check ok — ${count} package${count === 1 ? "" : "s"}, registry.json is up to date`);
    for (const entry of scanned.registry.packages) {
      console.log(`  ${entry.id}@${entry.version}  ${entry.kind}  ${entry.digest.slice(0, 19)}…  ${entry.requiresApt.length ? `apt: ${entry.requiresApt.join(", ")}` : "no system deps"}`);
    }
  }
}

if (errors.length) {
  for (const error of errors) console.error(`error[${error.code}] ${error.where}: ${error.message}`);
  console.error(`\n${errors.length} problem${errors.length === 1 ? "" : "s"} found.`);
  process.exit(1);
}