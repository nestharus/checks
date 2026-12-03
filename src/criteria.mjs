import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

export function readCriteria(check, repoDir) {
  return readFileSync(check.criteriaPath ?? path.join(repoDir, check.path), "utf8");
}

// A check-set digest prevents an old aggregate from narrowing a newly added
// or changed check past PR lines it never reviewed. The criteria file is read
// the same way the runner locates it, and sorting makes matrix order irrelevant.
export function checkSetDigest(checks, repoDir = ".") {
  const entries = checks
    .map(check => ({
      slug: check.slug,
      intelligence: check.intelligence,
      model: check.model,
      files: check.files ?? null,
      criteria: readCriteria(check, repoDir),
    }))
    .sort((a, b) =>
      a.slug < b.slug ? -1
      : a.slug > b.slug ? 1
      : 0,
    );
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}
