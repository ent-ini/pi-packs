import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Validation and indexing for the pi-packs registry.
 *
 * The repository keeps two folders, and the folder decides what a package is:
 *
 *   skills/<id>/    text only: SKILL.md, prompts, instructions, SETUP.md
 *   tools/<id>/     executable code: a .ts extension, optionally with skills
 *
 * A tool package may carry skills (a browser tool ships both the extension and
 * the skill that explains when to use it); a skill package may not carry code.
 * That is the whole split: it is a review boundary, not a packaging one.
 *
 * This module answers one question — "is this tree a valid registry?" — and
 * never installs anything. The rules:
 *
 *   1. `manifest.json` is the source of truth and is validated strictly:
 *      unknown keys are refused, so a typo cannot be silently ignored.
 *   2. `id` equals the directory name, `kind` equals the folder; `version` is
 *      semver and immutable — a published version may never change its digest.
 *   3. Every path declared in `provides` exists inside the package and stays
 *      inside it; `.` is the package root (a skill package keeps SKILL.md there).
 *   4. Symbolic links, `node_modules`, `.git` and secret-looking files are
 *      refused, not skipped: the repository is public, so a mistake has to fail
 *      the build rather than be quietly dropped.
 *   5. The digest covers every file of the package by path and content, so it
 *      changes with any byte and stays stable otherwise.
 */

export const REGISTRY_SCHEMA = 1;
export const MANIFEST_SCHEMA = 1;

/** Top-level folders and the kind they mean. The folder is the authority. */
export const FOLDERS = Object.freeze({ skills: "skill", tools: "tool" });

/** Hard limits. */
export const LIMITS = Object.freeze({
  maxPackages: 500,
  maxFiles: 200,
  maxFileBytes: 1_048_576,
  maxPackageBytes: 8_388_608,
  maxDepth: 8,
  maxTitleLength: 80,
  maxSummaryLength: 280,
  maxEnv: 32,
  maxChecks: 16,
});

export const PACKAGE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const CATEGORY = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
export const ENV_FILE = /^[a-z0-9][a-z0-9_-]{0,63}\.env$/;
export const KINDS = Object.freeze(["skill", "tool"]);
export const RUNTIMES = Object.freeze(["none", "user", "apt"]);
export const ENV_KINDS = Object.freeze(["string", "url", "bool", "path"]);

/** A check argument: no shell syntax, no globbing, no quoting. */
const CHECK_TOKEN = /^[A-Za-z0-9/_-][A-Za-z0-9._:+@%/-]*$/;

/** A tool name the model calls: lowercase, underscores, no shell shapes. */
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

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
  "env", "visibility", "requires", "setup", "checks", "deprecated", "license",
]);

/** How the model reaches the tools of a package. */
export const VISIBILITIES = Object.freeze(["direct", "deferred", "codemode"]);

/** Who fills a variable: the administrator's defaults or the employee's file. */
export const FILLED_BY = Object.freeze(["admin", "employee"]);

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

/** The folder a kind lives in. */
export const folderOf = (kind) => {
  const folder = Object.keys(FOLDERS).find((name) => FOLDERS[name] === kind);
  if (!folder) fail("invalid-kind", "manifest.json", `Unknown kind "${kind}".`);
  return folder;
};

/** Package-relative paths are posix, relative and traversal-free. `.` is the root. */
export function isSafeRelativePath(value, { allowRoot = false } = {}) {
  if (allowRoot && value === ".") return true;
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
  if (raw === undefined) return { skills: [], extensions: [], tools: [], commands: [] };
  if (!isObject(raw)) fail("invalid-provides", where, "`provides` must be an object.");
  const unknown = Object.keys(raw).filter((key) => !["skills", "extensions", "tools", "commands"].includes(key));
  if (unknown.length) fail("unknown-provides-key", where, `Unknown provides key: ${unknown.join(", ")}.`);
  const skills = stringArray(raw.skills ?? [], "invalid-provides", where, { max: 16 });
  const extensions = stringArray(raw.extensions ?? [], "invalid-provides", where, { max: 16 });
  const tools = stringArray(raw.tools ?? [], "invalid-provides", where, { max: 32 });
  const commands = stringArray(raw.commands ?? [], "invalid-provides", where, { max: 32 });

  for (const entry of skills) {
    if (!isSafeRelativePath(entry, { allowRoot: true })) fail("unsafe-provides-path", where, `"${entry}" must be a relative path inside the package.`);
    const manifest = entry === "." ? "SKILL.md" : `${entry}/SKILL.md`;
    if (!filePaths.has(manifest)) fail("missing-skill-file", where, `Skill "${entry}" has no ${manifest}.`);
  }
  for (const entry of extensions) {
    if (!isSafeRelativePath(entry)) fail("unsafe-provides-path", where, `"${entry}" must be a relative path inside the package.`);
    if (!filePaths.has(entry)) fail("missing-extension-file", where, `Extension "${entry}" does not exist.`);
    if (!entry.endsWith(".ts")) fail("invalid-extension", where, `Extension "${entry}" must be a .ts file.`);
  }
  for (const entry of tools) {
    if (!TOOL_NAME.test(entry)) fail("invalid-tool-name", where, `Invalid tool name "${entry}": use lowercase letters, digits and underscores.`);
  }
  if (new Set(tools).size !== tools.length) fail("duplicate-tool-name", where, "`provides.tools` contains duplicates.");
  for (const entry of commands) {
    if (!/^\/?[a-z0-9][a-z0-9-]{0,31}$/.test(entry)) fail("invalid-command", where, `Invalid command name "${entry}".`);
  }
  return { skills, extensions, tools, commands };
}

/**
 * `env` is the single answer to "what does this package read?".
 *
 * Legacy array manifests only. Every key used to say who filled it:
 *
 *   - `admin`    — a non-secret default the administrator sets in the panel
 *                  (an endpoint, a flag, a limit). It may carry a default.
 *   - `employee` — the employee's own value, written into
 *                  `workspace/.secrets/<id>.env`. It never has a default:
 *                  a default we invented is a lie about the employee's account.
 *
 * `secret: true` marks a value that must not be shown in the panel; it only
 * makes sense for employee keys, because admin values are visible by definition.
 */
function validateLegacyEnv(raw, where) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) fail("invalid-env", where, "`env` must be an array.");
  if (raw.length > LIMITS.maxEnv) fail("too-many-env", where, `Max ${LIMITS.maxEnv} variables.`);
  const seen = new Set();
  return raw.map((item, index) => {
    const at = `${where} env[${index}]`;
    if (!isObject(item)) fail("invalid-env", at, "Expected an object.");
    const unknown = Object.keys(item).filter((key) => !["key", "filled_by", "required", "secret", "kind", "default", "note"].includes(key));
    if (unknown.length) fail("unknown-env-key", at, `Unknown variable key: ${unknown.join(", ")}.`);
    if (typeof item.key !== "string" || !ENV_NAME.test(item.key)) fail("invalid-env-name", at, "`key` must be an environment variable name.");
    if (seen.has(item.key)) fail("duplicate-env-name", at, `Duplicate variable "${item.key}".`);
    seen.add(item.key);

    const filledBy = item.filled_by ?? "employee";
    if (!FILLED_BY.includes(filledBy)) fail("invalid-filled-by", at, `\`filled_by\` must be one of ${FILLED_BY.join(", ")}.`);
    if (item.required !== undefined && typeof item.required !== "boolean") fail("invalid-env-required", at, "`required` must be a boolean.");
    if (item.secret !== undefined && typeof item.secret !== "boolean") fail("invalid-env-secret", at, "`secret` must be a boolean.");
    const kind = item.kind ?? "string";
    if (!ENV_KINDS.includes(kind)) fail("invalid-env-kind", at, `Unknown kind "${kind}".`);
    const value = item.default ?? "";
    if (typeof value !== "string") fail("invalid-env-default", at, "`default` must be a string.");
    if (item.note !== undefined && (typeof item.note !== "string" || item.note.length > 300)) fail("invalid-env-note", at, "`note` must be a string of at most 300 characters.");
    if (kind === "bool" && !["", "true", "false"].includes(value)) fail("invalid-env-default", at, "A bool default must be \"true\" or \"false\".");
    if (item.secret === true && filledBy === "admin") {
      fail("secret-filled-by-admin", at, "A secret is the employee's: mark it `filled_by: \"employee\"` or drop `secret`.");
    }
    if (filledBy === "employee" && value !== "") {
      fail("employee-value-with-default", at, "An employee-filled variable cannot have a default: the value is theirs, not ours.");
    }
    // Preserve the published format for legacy entries.
    if (filledBy === "employee" && item.required === true && !(item.note ?? "").trim()) {
      fail("required-employee-note", at, "A required employee variable needs a `note`: where the employee gets the value.");
    }
    return {
      key: item.key,
      filledBy,
      required: item.required === true,
      secret: item.secret === true,
      kind,
      default: value,
      note: item.note ?? "",
    };
  });
}

/**
 * Visibility is a recommendation, not a right: the package says whether its
 * tools are worth a place in every request (`direct`) or only worth finding
 * through tool_search (`deferred`). The administrator may override it per
 * assignment, because context space is paid per employee, not per package.
 * Skills have no exposure — they are text in the prompt — so the field is
 * refused on a skill package instead of being silently ignored.
 */
function validateVisibility(raw, kind, where) {
  if (raw === undefined) return { default: "direct" };
  if (kind !== "tool") fail("visibility-on-skill", where, "`visibility` applies to tool packages only.");
  if (!isObject(raw)) fail("invalid-visibility", where, "`visibility` must be an object.");
  const unknown = Object.keys(raw).filter((key) => !["default"].includes(key));
  if (unknown.length) fail("unknown-visibility-key", where, `Unknown visibility key: ${unknown.join(", ")}.`);
  if (!VISIBILITIES.includes(raw.default)) fail("invalid-visibility", where, `\`visibility.default\` must be one of ${VISIBILITIES.join(", ")}.`);
  return { default: raw.default };
}

// A template is public data. It never contains an employee's current values.
export function validateTemplate(raw, where = "env") {
  if (!isObject(raw) || Object.keys(raw).some(k => !["file", "variables"].includes(k))
      || typeof raw.file !== "string" || !ENV_FILE.test(raw.file)) {
    fail("invalid-env-file", where, "Expected a single lowercase filename ending in .env.");
  }
  if (!Array.isArray(raw.variables) || !raw.variables.length || raw.variables.length > LIMITS.maxEnv) {
    fail("invalid-env-template", where, "Expected 1–32 variables.");
  }
  const seen = new Set();
  const line = (s,max) => typeof s === "string" && s.length <= max && !/[\x00-\x1f\x7f\u2028\u2029]/.test(s);
  const variables = raw.variables.map(item => {
    if (!isObject(item) || Object.keys(item).some(k => !["key","description","default","required","secret","kind"].includes(k))
        || !line(item.key,96) || !ENV_NAME.test(item.key)
        || ("description" in item && !line(item.description,300))
        || ("default" in item && (!line(item.default,1024) || (item.secret && item.default !== "")))
        || ("secret" in item && typeof item.secret !== "boolean")
        || ("required" in item && typeof item.required !== "boolean")
        || ("kind" in item && !ENV_KINDS.includes(item.kind))
        || (item.kind === "bool" && !["","true","false"].includes(item.default ?? ""))) {
      fail("invalid-env-template", where, "Invalid variable metadata or secret default.");
    }
    if (seen.has(item.key)) fail("duplicate-env-name",where,"Duplicate template key.");
    seen.add(item.key);
    return {
      key:item.key, kind:item.kind ?? "string", required:item.required === true, secret:item.secret === true,
      description:item.description ?? "", ...(item.secret ? {} : {default:item.default ?? ""}),
    };
  });
  return {file:raw.file,variables};
}

// Keep published v1 arrays byte-compatible. Only the new shape is used for
// newly authored templates; legacy roles do not become filesystem permissions.
export function packageTemplate(manifest) {
  if (!Array.isArray(manifest.env)) return manifest.env;
  if (!manifest.env.length) return null;
  return validateTemplate({file:manifest.id + ".env",variables:manifest.env.map(v=>({
    key:v.key,description:v.note,kind:v.kind,required:v.required,secret:v.secret,default:v.default,
  }))});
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
 * Validate a manifest against its folder and file list.
 * Returns the normalized manifest used by the index.
 */
export function validateManifest(raw, { id, kind, filePaths, setupText }) {
  const folder = folderOf(kind);
  const where = `${folder}/${id}/manifest.json`;
  if (!isObject(raw)) fail("invalid-manifest", where, "manifest.json must be a JSON object.");
  const unknown = Object.keys(raw).filter((key) => !MANIFEST_KEYS.has(key));
  if (unknown.length) fail("unknown-manifest-key", where, `Unknown key: ${unknown.join(", ")}.`);
  if (raw.schema !== MANIFEST_SCHEMA) fail("unsupported-schema", where, `Expected schema ${MANIFEST_SCHEMA}.`);
  if (raw.id !== id) fail("id-mismatch", where, `Manifest id "${raw.id}" must equal the directory name "${id}".`);
  if (raw.kind !== kind) {
    fail("kind-folder-mismatch", where, `Manifest kind "${raw.kind}" must be "${kind}": a package lives in ${folderOf(raw.kind) ?? "the folder of its kind"}/.`);
  }
  if (typeof raw.version !== "string" || !SEMVER.test(raw.version)) fail("invalid-version", where, "`version` must be semver.");
  if (typeof raw.title !== "string" || raw.title.length === 0 || raw.title.length > LIMITS.maxTitleLength) fail("invalid-title", where, "`title` must be a non-empty string.");
  if (typeof raw.summary !== "string" || raw.summary.length < 10 || raw.summary.length > LIMITS.maxSummaryLength) fail("invalid-summary", where, `\`summary\` must be 10..${LIMITS.maxSummaryLength} characters.`);
  if (raw.category !== undefined && (typeof raw.category !== "string" || !CATEGORY.test(raw.category))) fail("invalid-category", where, "`category` must be a short lowercase slug.");
  if (raw.deprecated !== undefined && typeof raw.deprecated !== "boolean") fail("invalid-deprecated", where, "`deprecated` must be a boolean.");
  if (raw.license !== undefined && (typeof raw.license !== "string" || raw.license.length > 64)) fail("invalid-license", where, "`license` must be a short string.");
  if (raw.setup !== "SETUP.md") fail("invalid-setup-reference", where, "`setup` must be \"SETUP.md\".");

  const provides = validateProvides(raw.provides, where, filePaths);

  if (kind === "skill") {
    if (provides.skills.length === 0) fail("empty-package", where, "A skill package must provide a skill.");
    if (provides.extensions.length > 0) fail("skill-ships-code", where, "A skill package cannot ship executable code: put it in tools/.");
    if (provides.tools.length > 0) fail("tools-on-skill", where, "A skill package cannot declare tools: they live in tools/.");
  }
  if (kind === "tool") {
    if (provides.extensions.length === 0) fail("empty-package", where, "A tool package must provide at least one extension.");
    // The worker checks registered tool names against these declarations.
    if (provides.tools.length === 0) fail("missing-tool-names", where, "A tool package must list the tool names it registers in `provides.tools`.");
  }

  const env = raw.env === undefined || Array.isArray(raw.env)
    ? validateLegacyEnv(raw.env, where) : validateTemplate(raw.env, where);
  const visibility = validateVisibility(raw.visibility, kind, where);
  const checks = validateChecks(raw.checks, where);
  const requires = validateRequires(raw.requires, where);

  validateSetup(setupText, where);

  return {
    schema: MANIFEST_SCHEMA,
    id,
    version: raw.version,
    kind,
    title: raw.title,
    summary: raw.summary,
    category: raw.category ?? "other",
    provides,
    env,
    visibility,
    requires,
    checks,
    deprecated: raw.deprecated === true,
    license: raw.license ?? null,
    path: `${folder}/${id}`,
  };
}

/** Read and validate one package directory. Returns `{ manifest, digest, files }`. */
export async function readPackage(rootDir, kind, id) {
  const folder = folderOf(kind);
  if (!PACKAGE_ID.test(id)) fail("invalid-id", `${folder}/${id}`, "A package directory name must match [a-z0-9-].");
  const dir = join(rootDir, folder, id);
  const files = await collectPackageFiles(dir);
  const filePaths = new Set(files.map((file) => file.path));
  if (!filePaths.has("manifest.json")) fail("missing-manifest", `${folder}/${id}`, "manifest.json is missing.");
  if (!filePaths.has("SETUP.md")) fail("missing-setup", `${folder}/${id}`, "SETUP.md is missing.");
  let raw;
  try {
    raw = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  } catch (error) {
    fail("invalid-manifest", `${folder}/${id}/manifest.json`, `manifest.json is not valid JSON: ${error.message}`);
  }
  const setupText = await readFile(join(dir, "SETUP.md"), "utf8");
  const manifest = validateManifest(raw, { id, kind, filePaths, setupText });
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
    tools: manifest.provides.tools,
    requiresApt: manifest.requires.apt,
    runtime: manifest.requires.runtime,
    env: !Array.isArray(manifest.env) ? manifest.env : {
      admin: manifest.env.filter((item) => item.filledBy === "admin").map((item) => ({ key: item.key, required: item.required, default: item.default })),
      employee: manifest.env.filter((item) => item.filledBy === "employee").map((item) => ({ key: item.key, required: item.required, secret: item.secret })),
    },
    visibility: manifest.visibility.default,
    setup: true,
    deprecated: manifest.deprecated,
  };
}

/**
 * Scan `skills/` and `tools/` and build one catalog per folder, plus a root
 * document that points at them.
 *
 * Splitting the index by folder is not cosmetic: with more than 50 packages a
 * single file becomes a merge conflict magnet, and a tool catalog is the only
 * thing a review of executable code has to read. Deterministic: the same tree
 * always produces the same bytes.
 */
export async function scanPackages(rootDir) {
  const catalogs = {};
  const problems = [];
  const seen = new Map();
  const sharedKeys = new Map();
  let total = 0;

  for (const [folder, kind] of Object.entries(FOLDERS)) {
    const packages = [];
    let ids;
    try {
      const entries = await readdir(join(rootDir, folder), { withFileTypes: true });
      ids = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort();
    } catch (error) {
      if (error.code === "ENOENT") ids = [];
      else throw error;
    }
    for (const id of ids) {
      if (seen.has(id)) {
        problems.push(new PackError(`The id is already used by ${seen.get(id)}.`, "duplicate-id", `${folder}/${id}`));
        continue;
      }
      seen.set(id, `${folder}/${id}`);
      total += 1;
      if (total > LIMITS.maxPackages) {
        problems.push(new PackError(`More than ${LIMITS.maxPackages} packages.`, "too-many-packages", folder));
        break;
      }
      try {
        const pack = await readPackage(rootDir, kind, id);
        const env = packageTemplate(pack.manifest);
        for (const variable of env?.variables ?? []) {
          const key = env.file + ":" + variable.key;
          if (sharedKeys.has(key) && sharedKeys.get(key) !== variable.secret) {
            fail("shared-env-conflict", pack.manifest.path, "A shared key cannot be both secret and public.");
          }
          sharedKeys.set(key,variable.secret);
        }
        packages.push(registryEntry(pack));
      } catch (error) {
        if (!(error instanceof PackError)) throw error;
        problems.push(error);
      }
    }
    packages.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    catalogs[kind] = { schema: REGISTRY_SCHEMA, kind, packages };
  }

  return {
    catalogs,
    registry: { schema: REGISTRY_SCHEMA, catalogs: Object.values(FOLDERS).map((kind) => `${folderOf(kind)}/catalog.json`) },
    problems,
  };
}

/** The path of a folder's catalog file. */
export const catalogPath = (kind) => `${folderOf(kind)}/catalog.json`;

/** Serialize a catalog exactly the way the file is stored. */
export const serializeCatalog = (catalog) => `${JSON.stringify(catalog, null, 2)}\n`;

/** Serialize the root document exactly the way the file is stored. */
export const serializeRoot = (registry) => `${JSON.stringify(registry, null, 2)}\n`;
