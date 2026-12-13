#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scanPackages, serializeRegistry } from "./lib/packs.mjs";

/**
 * `npm run registry:build` — rebuild `registry.json` from `packages/`.
 *
 * The index carries pointers only: id, version, kind, path, digest, the recipe
 * ids the package needs and the setting keys it expects. The manager verifies
 * the digest of the downloaded tree itself; the index is a convenience and a
 * consistency check, never a trust anchor.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const scanned = await scanPackages(join(root, "packages"));

if (scanned.problems.length) {
  for (const error of scanned.problems) console.error(`error[${error.code}] ${error.where}: ${error.message}`);
  console.error(`\nRefusing to write the index: ${scanned.problems.length} invalid package(s).`);
  process.exit(1);
}

await writeFile(join(root, "registry.json"), serializeRegistry(scanned.registry));
const count = scanned.registry.packages.length;
console.log(`registry.json written — ${count} package${count === 1 ? "" : "s"}`);