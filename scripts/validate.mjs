#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FOLDERS, PackError, catalogPath, folderOf, scanPackages, serializeCatalog, serializeRoot } from "./lib/packs.mjs";

/**
 * `npm run registry:check` — validate `skills/` and `tools/` and make sure every
 * committed catalog matches the tree.
 *
 * Three independent things are checked:
 *
 *   - every package is valid on its own;
 *   - a version that is already in a committed catalog did not change its
 *     digest. That is the immutability rule: to change a package, bump the
 *     version, otherwise the catalog loses its meaning as a pin;
 *   - `skills/catalog.json`, `tools/catalog.json` and the root `registry.json`
 *     are exactly what the tree produces.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];

function report(error) {
  if (error instanceof PackError) errors.push({ code: error.code, where: error.where, message: error.message });
  else errors.push({ code: "internal", where: "scripts", message: error.message });
}

const readJson = async (path) => {
  try {
    return JSON.parse(await readFile(join(root, path), "utf8"));
  } catch {
    errors.push({ code: "catalog-missing", where: path, message: `${path} is missing or unreadable. Run \`npm run registry:build\`.` });
    return null;
  }
};

// A regenerated catalog in this checkout is not proof of immutability.
function history() {
  const base = process.env.REGISTRY_BASE || "HEAD";
  if (base === "HEAD" && !existsSync(join(root, ".git"))) return [];
  if (/^0{40}$/.test(base)) return [];
  if (base !== "HEAD" && !/^[0-9a-f]{40}$/.test(base)) throw new Error("Invalid registry base");
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });
  if (git("rev-parse", "--is-shallow-repository").trim() !== "false") throw new Error("Fetch full registry history before checking published versions");
  const paths = Object.values(FOLDERS).map(catalogPath);
  const objects = git("rev-list", "--objects", "--first-parent", base, "--", ...paths);
  const published = [];
  for (const line of objects.split("\n")) {
    const [sha, path] = line.split(" ");
    if (paths.includes(path)) published.push(...JSON.parse(git("cat-file", "blob", sha)).packages);
  }
  return published;
}

let scanned;
try {
  scanned = await scanPackages(root);
} catch (error) {
  report(error);
}

if (scanned) {
  for (const problem of scanned.problems) report(problem);

  const published = new Map(history().map((entry) => [`${entry.id}@${entry.version}`, entry]));
  for (const kind of Object.values(FOLDERS)) {
    const previous = await readJson(catalogPath(kind));
    if (!previous) continue;
    if (previous.kind !== kind) {
      errors.push({ code: "catalog-kind", where: catalogPath(kind), message: `Catalog declares kind "${previous.kind}".` });
    }
    for (const entry of previous.packages ?? []) {
      const key = `${entry.id}@${entry.version}`;
      if (!published.has(key)) published.set(key, entry);
    }
  }

  for (const kind of Object.values(FOLDERS)) {
    for (const entry of scanned.catalogs[kind].packages) {
      const known = published.get(`${entry.id}@${entry.version}`);
      if (known && known.digest !== entry.digest) {
        errors.push({
          code: "version-immutable",
          where: `${entry.path}/manifest.json`,
          message: `${entry.id}@${entry.version} is already published with a different digest. Bump the version instead of editing it.`,
        });
      }
    }

    const path = catalogPath(kind);
    const actual = await readFile(join(root, path), "utf8").catch(() => null);
    if (actual !== null && actual !== serializeCatalog(scanned.catalogs[kind])) {
      errors.push({ code: "catalog-stale", where: path, message: `${path} does not match ${folderOf(kind)}/. Run \`npm run registry:build\`.` });
    }
  }

  const rootActual = await readFile(join(root, "registry.json"), "utf8").catch(() => null);
  if (rootActual !== null && rootActual !== serializeRoot(scanned.registry)) {
    errors.push({ code: "catalog-stale", where: "registry.json", message: "registry.json does not match skills/ and tools/. Run `npm run registry:build`." });
  }

  if (!errors.length) {
    for (const kind of Object.values(FOLDERS)) {
      const entries = scanned.catalogs[kind].packages;
      console.log(`${catalogPath(kind)} ok — ${entries.length} package${entries.length === 1 ? "" : "s"}`);
      for (const entry of entries) {
        console.log(`  ${entry.id}@${entry.version}  ${entry.digest.slice(0, 19)}…  ${entry.requiresApt.length ? `apt: ${entry.requiresApt.join(", ")}` : "no system deps"}`);
      }
    }
    console.log("registry.json ok — points at both catalogs");
  }
}

if (errors.length) {
  for (const error of errors) console.error(`error[${error.code}] ${error.where}: ${error.message}`);
  console.error(`\n${errors.length} problem${errors.length === 1 ? "" : "s"} found.`);
  process.exit(1);
}