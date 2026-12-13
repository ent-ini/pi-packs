import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Validation and indexing for the pi-packs registry.
 *
 * A package is a directory `packages/<id>/` with a `manifest.json`, a
 * `SETUP.md` and the files it delivers. This module answers exactly one
 * question — "is this tree a valid registry?" — and never installs anything.
 *
 * The rules it enforces (see docs/FORMAT.md for the prose contract):
 *
 *   1. `manifest.json` is the source of truth and is validated strictly:
 *      unknown keys are refused, so a typo cannot be silently ignored.
 *   2. `id` equals the directory name; `version` is semver and immutable —
 *      a published version may never change its digest.
 *   3. Every path declared in `provides` exists inside the package and stays
 *      inside it: entries are relative, traversal is refused syntactically.
 *   4. Symbolic links, `node_modules`, `.git` and secret-looking files are
 *      refused, not skipped: this repository is public, so a mistake has to
 *      fail the build rather than be quietly dropped.
 *   5. The digest covers every file of the package by path and content, so it
 *      changes with any byte and stays stable otherwise.
 */

export const REGISTRY_SCHEMA = 1;
export const MANIFEST_SCHEMA = 1;

/** Hard limits. */
export const LIMITS = Object.freeze({
  maxPackages: 500,
  maxFiles: 200,
  maxFileBytes: 1_048_576,
  maxPackageBytes: 8_388_608,
  maxDepth: 8,
  maxTitleLength: 80,
  maxSummaryLength: 280,
  maxSettings: 32,
  maxChecks: 16,
});

export const PACKAGE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const CATEGORY = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
export const KINDS = Object.freeze(["skill", "tool"]);
export const RUNTIMES = Object.freeze(["none", "user", "apt"]);
export const SETTING_KINDS = Object.freeze(["string", "url", "bool", "path"]);

/** A check argument: no shell syntax, no globbing, no quoting. */
const CHECK_TOKEN = /^[A-Za-z0-9/_-][A-Za-z0-9._:+@%/-]*$/;

/** System dependencies are recipe ids of pi-web's trusted catalog, never package names. */
const APT_RECIPE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const IGNORED_DIRECTORIES = new Set(["node_modules", ".git"]);

const SECRET_FILE = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|credentials?\.(?:json|ya?ml|toml)|secrets?\.(?:json|ya?ml|toml|env)|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:pem|key|p12|pfx|jks|keystore|asc|gpg))$/i;

/** A published credential shape. `github_pat_XXXX` in prose does not match: 20+ chars required. */
const SECRET_CONTENT = [
  /\bgh[pousr]_[A-Za-z0-9]{28,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
];

/** Required second-level headings of SETUP.md, in order. */
export const SETUP_SECTIONS = Object.freeze([
  "## What to collect",
  "## Where to get it",
  "## Where to put it",
  "## How to verify",
  "## When to delete this file",
]);

const MANIFEST_KEYS = new Set([
  "schema", "id", "version", "kind", "title", "summary", "category", "provides",
  "settings", "env", "requires", "setup", "checks", "minPiWeb", "deprecated", "license",
]);

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/** A refusal with a stable machine-readable code and the file that caused it. */
export class PackError extends Error {
  constructor(message, code, where) {
    super(message);
    this.name = "PackError";
    this.code = code;
    this.where = where;
  }
}

const fail = (code, where, message) => {
  throw new PackError(message, code, where);
};

/** Package-relative paths are posix, relative and traversal-free. */
export function isSafeRelativePath(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return false;
  if (value.startsWith("/") || value.includes("\\") || value.includes("\0")) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  return value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * Collect every file of a package.
 *
 * Symbolic links are refused rather than followed, so a link can never pull a
 * host file into the registry. The walk is bounded by depth, file count, file
 * size and total size.
 */
export async function collectPackageFiles(packageDir) {
  const files = [];
  let total = 0;

  async function walk(dir, prefix, depth) {
    if (depth > LIMITS.maxDepth) fail("too-deep", prefix || ".", `Directory nesting exceeds ${LIMITS.maxDepth}.`);
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const absolute = join(dir, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stats = await lstat(absolute);
      if (stats.isSymbolicLink()) fail("symlink-not-allowed", relative, "Symbolic links are not allowed in a package.");
      if (stats.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) fail("forbidden-directory", relative, `"${entry.name}" must not be committed.`);
        await walk(absolute, relative, depth + 1);
        continue;
      }
      if (!stats.isFile()) fail("not-a-regular-file", relative, "Only regular files are allowed in a package.");
      if (SECRET_FILE.test(entry.name)) fail("secret-file", relative, "This looks like a secret file and must not be published.");
      if (stats.size > LIMITS.maxFileBytes) fail("file-too-large", relative, `File exceeds ${LIMITS.maxFileBytes} bytes.`);
      total += stats.size;
      if (total > LIMITS.maxPackageBytes) fail("package-too-large", relative, `Package exceeds ${LIMITS.maxPackageBytes} bytes.`);
      if (files.length >= LIMITS.maxFiles) fail("too-many-files", relative, `Package exceeds ${LIMITS.maxFiles} files.`);
      const content = await readFile(absolute);
      for (const pattern of SECRET_CONTENT) {
        if (pattern.test(content.toString("utf8"))) {
          fail("secret-content", relative, "This file contains something that looks like a live credential.");
        }
      }
      files.push({ path: relative, size: stats.size, digest: sha256(content) });
    }
  }

  await walk(packageDir, "", 0);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

/** The digest of a package: path and content of every file, in path order. */
export function packageDigest(files) {
  const canonical = files.map((file) => `${file.path}\n${file.digest}\n`).join("");
  return `sha256:${sha256(canonical)}`;
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const stringArray = (value, code, where, { pattern = null, max = 32 } = {}) => {
  if (!Array.isArray(value)) fail(code, where, "Expected an array of strings.");
  if (value.length > max) fail(code, where, `Too many entries (max ${max}).`);
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) fail(code, where, "Expected a non-empty string.");
    if (pattern && !pattern.test(entry)) fail(code, where, `Invalid value "${entry}".`);
  }
  return [...value];
};

function validateProvides(raw, where, filePaths) {
  if (raw === undefined) return { skills: [], extensions: [], commands: [] };
  if (!isObject(raw)) fail("invalid-provides", where, "`provides` must be an object.");
  const unknown = Object.keys(raw).filter((key) => !["skills", "extensions", "commands"].includes(key));
  if (unknown.length) fail("unknown-provides-key", where, `Unknown provides key: ${unknown.join(", ")}.`);
  const skills = stringArray(raw.skills ?? [], "invalid-provides", where, { max: 16 });
  const extensions = stringArray(raw.extensions ?? [], "invalid-provides", where, { max: 16 });
  const commands = stringArray(raw.commands ?? [], "invalid-provides", where, { max: 32 });

  for (const entry of [...skills, ...extensions]) {
    if (!isSafeRelativePath(entry)) fail("unsafe-provides-path", where, `"${entry}" must be a relative path inside the package.`);
  }
  for (const entry of skills) {
    if (!filePaths.has(`${entry}/SKILL.md`)) fail("missing-skill-file", where, `Skill "${entry}" has no ${entry}/SKILL.md.`);
  }
  for (const entry of extensions) {
    if (!filePaths.has(entry)) fail("missing-extension-file", where, `Extension "${entry}" does not exist.`);
    if (!entry.endsWith(".ts")) fail("invalid-extension", where, `Extension "${entry}" must be a .ts file.`);
  }
  for (const entry of commands) {
    if (!/^\/?[a-z0-9][a-z0-9-]{0,31}$/.test(entry)) fail("invalid-command", where, `Invalid command name "${entry}".`);
  }
  return { skills, extensions, commands };
}

function validateSettings(raw, where) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) fail("invalid-settings", where, "`settings` must be an array.");
  if (raw.length > LIMITS.maxSettings) fail("too-many-settings", where, `Max ${LIMITS.maxSettings} settings.`);
  const seen = new Set();
  return raw.map((item, index) => {
    const at = `${where} settings[${index}]`;
    if (!isObject(item)) fail("invalid-setting", at, "Expected an object.");
    const unknown = Object.keys(item).filter((key) => !["key", "default", "required", "kind", "note"].includes(key));
    if (unknown.length) fail("unknown-setting-key", at, `Unknown setting key: ${unknown.join(", ")}.`);
    if (typeof item.key !== "string" || !ENV_NAME.test(item.key)) fail("invalid-setting-key", at, "`key` must be an environment variable name.");
    if (seen.has(item.key)) fail("duplicate-setting-key", at, `Duplicate setting "${item.key}".`);
    seen.add(item.key);
    const kind = item.kind ?? "string";
    if (!SETTING_KINDS.includes(kind)) fail("invalid-setting-kind", at, `Unknown kind "${kind}".`);
    const value = item.default ?? "";
    if (typeof value !== "string") fail("invalid-setting-default", at, "`default` must be a string.");
    if (item.required !== undefined && typeof item.required !== "boolean") fail("invalid-setting-required", at, "`required` must be a boolean.");
    if (item.note !== undefined && (typeof item.note !== "string" || item.note.length > 300)) fail("invalid-setting-note", at, "`note` must be a string of at most 300 characters.");
    if (kind === "bool" && !["", "true", "false"].includes(value)) fail("invalid-setting-default", at, "A bool default must be \"true\" or \"false\".");
    if (item.required === true && value !== "") fail("required-with-default", at, "A required setting must have an empty default: the value is the employee's, not ours.");
    return { key: item.key, kind, default: value, required: item.required === true, note: item.note ?? "" };
  });
}

function validateChecks(raw, where) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) fail("invalid-checks", where, "`checks` must be an array.");
  if (raw.length > LIMITS.maxChecks) fail("too-many-checks", where, `Max ${LIMITS.maxChecks} checks.`);
  return raw.map((item, index) => {
    const at = `${where} checks[${index}]`;
    if (!isObject(item)) fail("invalid-check", at, "Expected an object.");
    const unknown = Object.keys(item).filter((key) => !["why", "argv"].includes(key));
    if (unknown.length) fail("unknown-check-key", at, `Unknown check key: ${unknown.join(", ")}.`);
    if (typeof item.why !== "string" || item.why.length < 5 || item.why.length > 200) fail("invalid-check-why", at, "`why` must be a short sentence.");
    if (!Array.isArray(item.argv) || item.argv.length === 0) fail("invalid-check-argv", at, "`argv` must be a non-empty array.");
    for (const token of item.argv) {
      if (typeof token !== "string" || !CHECK_TOKEN.test(token)) fail("invalid-check-argv", at, `Refused argument "${token}": no shell syntax.`);
    }
    return { why: item.why, argv: [...item.argv] };
  });
}

function validateRequires(raw, where) {
  if (raw === undefined) return { apt: [], runtime: "none" };
  if (!isObject(raw)) fail("invalid-requires", where, "`requires` must be an object.");
  const unknown = Object.keys(raw).filter((key) => !["apt", "runtime"].includes(key));
  if (unknown.length) fail("unknown-requires-key", where, `Unknown requires key: ${unknown.join(", ")}.`);
  const apt = stringArray(raw.apt ?? [], "invalid-apt", where, { pattern: APT_RECIPE, max: 16 });
  const runtime = raw.runtime ?? "none";
  if (!RUNTIMES.includes(runtime)) fail("invalid-runtime", where, `Unknown runtime "${runtime}".`);
  if (apt.length && runtime !== "apt") fail("apt-needs-runtime", where, "`requires.apt` needs `requires.runtime: \"apt\"`.");
  if (runtime === "apt" && apt.length === 0) fail("runtime-needs-apt", where, "`requires.runtime: \"apt\"` needs at least one recipe in `requires.apt`.");
  return { apt: [...new Set(apt)].sort(), runtime };
}

function validateSetup(text, where) {
  if (typeof text !== "string") fail("invalid-setup", where, "SETUP.md must be UTF-8 text.");
  let cursor = 0;
  for (const section of SETUP_SECTIONS) {
    const at = text.indexOf(`\n${section}`, cursor);
    if (at === -1) fail("setup-missing-section", where, `SETUP.md is missing the section "${section}".`);
    const body = text.slice(at + section.length + 1).split(/\n## /)[0].trim();
    if (body.length < 10) fail("setup-empty-section", where, `Section "${section}" is empty.`);
    cursor = at;
  }
}

/**
 * Validate a manifest against its directory and file list.
 * Returns the normalized manifest used by the index.
 */
export function validateManifest(raw, { id, filePaths, setupText }) {
  const where = `packages/${id}/manifest.json`;
  if (!isObject(raw)) fail("invalid-manifest", where, "manifest.json must be a JSON object.");
  const unknown = Object.keys(raw).filter((key) => !MANIFEST_KEYS.has(key));
  if (unknown.length) fail("unknown-manifest-key", where, `Unknown key: ${unknown.join(", ")}.`);
  if (raw.schema !== MANIFEST_SCHEMA) fail("unsupported-schema", where, `Expected schema ${MANIFEST_SCHEMA}.`);
  if (raw.id !== id) fail("id-mismatch", where, `Manifest id "${raw.id}" must equal the directory name "${id}".`);
  if (typeof raw.version !== "string" || !SEMVER.test(raw.version)) fail("invalid-version", where, "`version` must be semver.");
  if (!KINDS.includes(raw.kind)) fail("invalid-kind", where, `\`kind\` must be one of ${KINDS.join(", ")}.`);
  if (typeof raw.title !== "string" || raw.title.length === 0 || raw.title.length > LIMITS.maxTitleLength) fail("invalid-title", where, "`title` must be a non-empty string.");
  if (typeof raw.summary !== "string" || raw.summary.length < 10 || raw.summary.length > LIMITS.maxSummaryLength) fail("invalid-summary", where, `\`summary\` must be 10..${LIMITS.maxSummaryLength} characters.`);
  if (raw.category !== undefined && (typeof raw.category !== "string" || !CATEGORY.test(raw.category))) fail("invalid-category", where, "`category` must be a short lowercase slug.");
  if (raw.minPiWeb !== undefined && (typeof raw.minPiWeb !== "string" || !SEMVER.test(raw.minPiWeb))) fail("invalid-min-pi-web", where, "`minPiWeb` must be semver.");
  if (raw.deprecated !== undefined && typeof raw.deprecated !== "boolean") fail("invalid-deprecated", where, "`deprecated` must be a boolean.");
  if (raw.license !== undefined && (typeof raw.license !== "string" || raw.license.length > 64)) fail("invalid-license", where, "`license` must be a short string.");
  if (raw.setup !== "SETUP.md") fail("invalid-setup-reference", where, "`setup` must be \"SETUP.md\".");

  const provides = validateProvides(raw.provides, where, filePaths);
  if (provides.skills.length === 0 && provides.extensions.length === 0) fail("empty-package", where, "A package must provide at least one skill or extension.");

  const settings = validateSettings(raw.settings, where);
  const checks = validateChecks(raw.checks, where);
  const requires = validateRequires(raw.requires, where);

  const env = stringArray(raw.env ?? [], "invalid-env", where, { pattern: ENV_NAME, max: 64 });
  for (const setting of settings) {
    if (!env.includes(setting.key)) fail("env-missing-setting", where, `Setting "${setting.key}" must also be listed in \`env\`.`);
  }
  if (new Set(env).size !== env.length) fail("duplicate-env", where, "`env` contains duplicates.");

  validateSetup(setupText, where);

  return {
    schema: MANIFEST_SCHEMA,
    id,
    version: raw.version,
    kind: raw.kind,
    title: raw.title,
    summary: raw.summary,
    category: raw.category ?? "other",
    provides,
    settings,
    env: [...env].sort(),
    requires,
    checks,
    minPiWeb: raw.minPiWeb ?? null,
    deprecated: raw.deprecated === true,
    license: raw.license ?? null,
    path: `packages/${id}`,
  };
}

/** Read and validate one package directory. Returns `{ manifest, digest, files }`. */
export async function readPackage(packagesDir, id) {
  if (!PACKAGE_ID.test(id)) fail("invalid-id", `packages/${id}`, "A package directory name must match [a-z0-9-].");
  const dir = join(packagesDir, id);
  const files = await collectPackageFiles(dir);
  const filePaths = new Set(files.map((file) => file.path));
  if (!filePaths.has("manifest.json")) fail("missing-manifest", `packages/${id}`, "manifest.json is missing.");
  if (!filePaths.has("SETUP.md")) fail("missing-setup", `packages/${id}`, "SETUP.md is missing.");
  let raw;
  try {
    raw = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  } catch (error) {
    fail("invalid-manifest", `packages/${id}/manifest.json`, `manifest.json is not valid JSON: ${error.message}`);
  }
  const setupText = await readFile(join(dir, "SETUP.md"), "utf8");
  const manifest = validateManifest(raw, { id, filePaths, setupText });
  return { manifest, digest: packageDigest(files), files };
}

/** The registry entry the index carries. Only pointers, never content. */
export function registryEntry({ manifest, digest }) {
  return {
    id: manifest.id,
    version: manifest.version,
    kind: manifest.kind,
    title: manifest.title,
    summary: manifest.summary,
    category: manifest.category,
    path: manifest.path,
    digest,
    requiresApt: manifest.requires.apt,
    runtime: manifest.requires.runtime,
    settings: manifest.settings.map((setting) => setting.key),
    setup: true,
    deprecated: manifest.deprecated,
    minPiWeb: manifest.minPiWeb,
  };
}

/**
 * Scan `packages/` and build the registry document.
 * Deterministic: the same tree always produces the same bytes.
 */
export async function scanPackages(packagesDir) {
  const entries = await readdir(packagesDir, { withFileTypes: true });
  const ids = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort();
  if (ids.length > LIMITS.maxPackages) fail("too-many-packages", "packages", `More than ${LIMITS.maxPackages} packages.`);
  const packages = [];
  const problems = [];
  for (const id of ids) {
    try {
      packages.push(registryEntry(await readPackage(packagesDir, id)));
    } catch (error) {
      if (!(error instanceof PackError)) throw error;
      problems.push(error);
    }
  }
  return { registry: { schema: REGISTRY_SCHEMA, packages }, problems };
}

/** Serialize the registry the way the file is stored. */
export const serializeRegistry = (registry) => `${JSON.stringify(registry, null, 2)}\n`;