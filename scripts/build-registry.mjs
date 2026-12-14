#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FOLDERS, catalogPath, scanPackages, serializeCatalog, serializeRoot } from "./lib/packs.mjs";

/**
 * `npm run registry:build` — rebuild the catalogs from the tree.
 *
 * Each folder gets its own catalog (`skills/catalog.json`, `tools/catalog.json`),
 * and `registry.json` is a thin root document that points at both. Catalogs carry
 * pointers only: id, version, kind, path, digest, the recipe ids the package
 * needs and the setting keys it expects. The manager verifies the digest of the
 * downloaded tree itself; catalogs are a convenience and a consistency check,
 * never a trust anchor.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const scanned = await scanPackages(root);

if (scanned.problems.length) {
  for (const error of scanned.problems) console.error(`error[${error.code}] ${error.where}: ${error.message}`);
  console.error(`\nRefusing to write the catalogs: ${scanned.problems.length} invalid package(s).`);
  process.exit(1);
}

for (const kind of Object.values(FOLDERS)) {
  const path = catalogPath(kind);
  await writeFile(join(root, path), serializeCatalog(scanned.catalogs[kind]));
  const count = scanned.catalogs[kind].packages.length;
  console.log(`${path} written — ${count} package${count === 1 ? "" : "s"}`);
}

await writeFile(join(root, "registry.json"), serializeRoot(scanned.registry));
console.log("registry.json written — points at both catalogs");