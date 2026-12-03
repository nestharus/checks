// Discovers <checks-dir>/*.md and builds the check matrix.
//
// discoverChecks() is what the CLI's `list`/`prepare`/`run` share. Run as a
// script (`node src/discover.mjs <checks-dir>`), it writes `matrix` and
// `count` to $GITHUB_OUTPUT (or stdout) with today's strict Weave policy.
// Either way a malformed check throws, so discovery fails loudly rather than
// silently running a smaller set of checks than the repo declares.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { validateFileGlob } from "./file-glob.mjs";
import {
  DEFAULT_DOC_FILES,
  SLUG_PATTERN,
  SUPPORTED_INTELLIGENCE,
  WEAVE_POLICY,
  isCheckFile,
  modelForIntelligence,
  slugFromPath,
} from "./parse.mjs";

export const DEFAULT_CHECKS_DIR = ".weave-checks";

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n?/;

// Frontmatter is a deliberately small line-oriented metadata format, not a
// general YAML parser: name, description, and intelligence are single-line
// plain scalars. Quotes, comments, collections, tags, and block scalars are
// rejected rather than being accepted with YAML semantics the parser does not
// implement. This keeps the package dependency-free without silently
// misreading valid-but-unsupported YAML.
// Keys the contract permits in a check's frontmatter. Anything else is
// rejected so a misspelled or made-up field fails discovery loudly.
const FRONTMATTER_KEYS = new Set(["name", "description", "intelligence", "files"]);

function parseFrontmatter(text) {
  const match = FRONTMATTER.exec(text);
  if (match === null) {
    throw new Error("missing frontmatter block (file must start with ---)");
  }

  const fields = new Map();
  for (const rawLine of match[1].split("\n")) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    const separator = line.indexOf(":");
    if (separator === -1) {
      throw new Error(`malformed frontmatter line: ${rawLine}`);
    }
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (key === "") {
      throw new Error(`malformed frontmatter line: ${rawLine}`);
    }
    if (!FRONTMATTER_KEYS.has(key)) {
      throw new Error(
        `unknown frontmatter key "${key}" (allowed: ${[...FRONTMATTER_KEYS].sort().join(", ")})`,
      );
    }
    if (
      (key === "files" ? /^["']/.test(value) : /^["'[{>|&*!%@`]/.test(value)) ||
      /(?:^|\s)#/.test(value)
    ) {
      throw new Error(
        `${rawLine}: frontmatter values must be unquoted single-line scalars without comments or YAML structures`,
      );
    }
    if (fields.has(key)) {
      throw new Error(`duplicate frontmatter key: ${key}`);
    }
    fields.set(key, value);
  }

  return { fields, body: text.slice(match[0].length) };
}

// Parses one check file into a matrix entry. Throws with the offending path so
// a bad check fails discovery loudly instead of being skipped.
//
// The source frontmatter has one tier field, `intelligence`. The normalized
// entry carries `model` (its rolling CLI alias) and `cluster` (the same tier,
// for Router routing) so the runner and provider boundary stay explicit.
export function parseCheckFile(text, filePath, policy = WEAVE_POLICY) {
  let parsed;
  try {
    parsed = parseFrontmatter(text);
  } catch (err) {
    throw new Error(`${filePath}: ${err.message}`);
  }

  const slug = slugFromPath(filePath);
  if (!SLUG_PATTERN.test(slug)) {
    throw new Error(
      `${filePath}: check file name "${slug}" must use only lowercase letters, digits, and hyphens`,
    );
  }

  const { fields, body } = parsed;
  for (const key of ["name", "description", "intelligence"]) {
    const value = fields.get(key);
    if (value === undefined || value === "") {
      throw new Error(`${filePath}: frontmatter is missing required key "${key}"`);
    }
  }

  const intelligence = fields.get("intelligence");
  const allowed = policy.allowedIntelligence ?? SUPPORTED_INTELLIGENCE;
  if (!SUPPORTED_INTELLIGENCE.has(intelligence) || !allowed.has(intelligence)) {
    throw new Error(
      `${filePath}: unsupported intelligence "${intelligence}" (allowed: ${[...allowed].sort().join(", ")})`,
    );
  }

  const files = fields.get("files");
  if (files !== undefined) {
    try {
      validateFileGlob(files);
    } catch (error) {
      throw new Error(`${filePath}: invalid files glob: ${error.message}`);
    }
  }

  if (body.trim() === "") {
    throw new Error(`${filePath}: check body is empty`);
  }

  return {
    slug,
    name: fields.get("name"),
    description: fields.get("description"),
    intelligence,
    ...(files === undefined ? {} : { files }),
    model: modelForIntelligence(intelligence),
    cluster: intelligence,
    path: filePath,
    body,
  };
}

// Builds the job matrix. Display names must be unique: the check-run name is
// derived from them, and two runs sharing a name would overwrite each other's
// status on the PR.
export function buildMatrix(files, policy = WEAVE_POLICY) {
  const checks = files
    .filter(file => isCheckFile(file.path, policy.docFiles ?? DEFAULT_DOC_FILES))
    .map(file => ({
      ...parseCheckFile(file.text, file.path, policy),
      ...(file.criteriaPath === undefined ? {} : { criteriaPath: file.criteriaPath }),
    }))
    .sort((a, b) =>
      a.slug < b.slug ? -1
      : a.slug > b.slug ? 1
      : 0,
    );

  const seenNames = new Map();
  const seenSlugs = new Map();
  for (const check of checks) {
    const existingName = seenNames.get(check.name);
    if (existingName !== undefined) {
      throw new Error(`duplicate check name "${check.name}" in ${existingName} and ${check.path}`);
    }
    seenNames.set(check.name, check.path);

    const existingSlug = seenSlugs.get(check.slug);
    if (existingSlug !== undefined) {
      throw new Error(`duplicate check slug "${check.slug}" in ${existingSlug} and ${check.path}`);
    }
    seenSlugs.set(check.slug, check.path);
  }

  // `body` is read from disk by the runner, not carried through the matrix --
  // GitHub caps matrix payload size and check bodies are large.
  return checks.map(({ body: _body, ...entry }) => entry);
}

function checkFiles(
  checksDir,
  { repoDir, sourceDir, policy = WEAVE_POLICY, allowMissing = false } = {},
) {
  const dir = sourceDir ?? path.resolve(repoDir, checksDir);
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    if (allowMissing && err.code === "ENOENT") return [];
    throw new Error(`failed to read ${checksDir}: ${err.message}`);
  }
  return entries
    .filter(name => isCheckFile(name, policy.docFiles))
    .sort()
    .map(name => ({
      path: path.posix.join(checksDir.split(path.sep).join("/"), name),
      text: fs.readFileSync(path.join(dir, name), "utf8"),
      ...(sourceDir === undefined ? {} : { criteriaPath: path.join(dir, name) }),
    }));
}

// Reads and validates every check in `checksDir`, resolved against `repoDir`.
// `checksDir` is recorded in each entry's `path` as given, so a repo-relative
// directory yields repo-relative paths the runner can join onto the repo root.
export function discoverChecks(checksDir, { repoDir = ".", policy = WEAVE_POLICY } = {}) {
  const matrix = buildMatrix(checkFiles(checksDir, { repoDir, policy }), policy);
  if (matrix.length === 0) {
    throw new Error(`no checks found in ${checksDir}`);
  }
  return matrix;
}

// Adds this package's starter set to the checks in the caller's directory.
// The bundled files live beside the staged action, not in the checked-out
// caller repository, so their source paths travel with the matrix for the
// runner to read later.
export function discoverChecksWithDefaults(
  checksDir,
  { repoDir = ".", policy = WEAVE_POLICY, useDefaultChecks = false, starterChecksDir } = {},
) {
  const files = checkFiles(checksDir, {
    repoDir,
    policy,
    allowMissing: useDefaultChecks,
  });
  if (useDefaultChecks) {
    if (!starterChecksDir) {
      throw new Error("use-default-checks requires the bundled starter-checks directory");
    }
    files.push(
      ...checkFiles("starter-checks", {
        repoDir,
        sourceDir: starterChecksDir,
        policy,
      }),
    );
  }

  const matrix = buildMatrix(files, policy);
  if (matrix.length === 0) {
    throw new Error(
      `no checks found in ${checksDir}${useDefaultChecks ? " or starter-checks" : ""}`,
    );
  }
  return matrix;
}

// One human-readable line per check, shared by the script below and the CLI.
export function describeEntry(entry, provider = "weave-router") {
  const model = provider === "anthropic" ? ` → ${entry.model}` : "";
  return `${entry.slug}: "${entry.name}" (intelligence ${entry.intelligence}${model})`;
}

function main() {
  const checksDir = process.argv[2] ?? DEFAULT_CHECKS_DIR;
  let matrix;
  try {
    matrix = discoverChecks(checksDir);
  } catch (err) {
    console.error(`check discovery failed: ${err.message}`);
    process.exit(1);
  }
  const provider = process.env.WEAVE_CHECKS_PROVIDER || "weave-router";
  for (const entry of matrix) {
    console.error(`discovered ${describeEntry(entry, provider)}`);
  }
  const output = [`matrix=${JSON.stringify({ check: matrix })}`, `count=${matrix.length}`].join(
    "\n",
  );
  if (process.env.GITHUB_OUTPUT === undefined) {
    console.log(output);
  } else {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${output}\n`);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
