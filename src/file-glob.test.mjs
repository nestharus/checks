import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { filterDiffByGlob, matchesFileGlob, validateFileGlob } from "./file-glob.mjs";
import { createCheckQueue } from "./worker/queue.mjs";

const DIFF = `diff --git a/frontend/App.jsx b/frontend/App.jsx
index 1111111..2222222 100644
--- a/frontend/App.jsx
+++ b/frontend/App.jsx
@@ -1 +1 @@
-old
+new
diff --git a/backend/api.js b/backend/api.js
index 3333333..4444444 100644
--- a/backend/api.js
+++ b/backend/api.js
@@ -1 +1 @@
-old
+new
`;

describe("file globs", () => {
  it("matches segment wildcards and recursive paths", () => {
    assert.equal(matchesFileGlob("frontend/App.jsx", "frontend/**"), true);
    assert.equal(matchesFileGlob("frontend/nested/App.jsx", "frontend/**"), true);
    assert.equal(matchesFileGlob("backend/api.js", "frontend/**"), false);
    assert.equal(matchesFileGlob("frontend/App.jsx", "**/*.jsx"), true);
    assert.equal(matchesFileGlob("frontend/App.jsx", "frontend/*.jsx"), true);
    assert.equal(matchesFileGlob("frontend/nested/App.jsx", "frontend/*.jsx"), false);
    assert.equal(matchesFileGlob("frontend/App.jsx", "frontend/?.jsx"), false);
  });

  it("rejects empty, absolute, escaping, and backslash patterns", () => {
    for (const pattern of ["", "/frontend/**", "../**", "frontend\\**", "frontend/[x"]) {
      assert.throws(() => validateFileGlob(pattern), /files/);
    }
  });

  it("keeps character classes within a path segment", () => {
    assert.equal(matchesFileGlob("docs/a.md", "docs/[a-z].md"), true);
    assert.equal(matchesFileGlob("docs/z.md", "docs/[!a-c].md"), true);
    assert.equal(matchesFileGlob("docs//.md", "docs/[!a-c].md"), false);
    assert.equal(matchesFileGlob("docs/^.md", "docs/[^].md"), true);
    assert.throws(() => validateFileGlob("docs/[z-a].md"), /character range/);
    assert.throws(() => validateFileGlob("C:/docs/*.md"), /repository-relative/);
  });

  it("recognizes both character class negation prefixes", () => {
    for (const pattern of ["docs/[^a].md", "docs/[!a].md"]) {
      assert.equal(matchesFileGlob("docs/b.md", pattern), true);
      assert.equal(matchesFileGlob("docs/a.md", pattern), false);
      assert.equal(matchesFileGlob("docs/^.md", pattern), true);
      assert.equal(matchesFileGlob("docs//.md", pattern), false);
    }
    assert.equal(matchesFileGlob("docs/b.md", "docs/[^].md"), true);
  });

  it("treats non-leading carets and initial closing brackets as literal members", () => {
    assert.equal(matchesFileGlob("docs/^.md", "docs/[a^].md"), true);
    assert.equal(matchesFileGlob("docs/a.md", "docs/[a^].md"), true);
    assert.equal(matchesFileGlob("docs/b.md", "docs/[a^].md"), false);
    assert.equal(matchesFileGlob("docs/].md", "docs/[]a].md"), true);
    assert.equal(matchesFileGlob("docs/a.md", "docs/[]a].md"), true);
    assert.equal(matchesFileGlob("docs/b.md", "docs/[]a].md"), false);
    for (const pattern of ["docs/[!]].md", "docs/[^]].md"]) {
      assert.equal(matchesFileGlob("docs/].md", pattern), false);
      assert.equal(matchesFileGlob("docs/b.md", pattern), true);
    }
  });

  it("scopes queued checks using caret-negated character classes", () => {
    const diff = ["a", "b"]
      .map(
        name =>
          `diff --git a/docs/${name}.md b/docs/${name}.md\n--- a/docs/${name}.md\n+++ b/docs/${name}.md\n@@ -1 +1 @@\n-old\n+new\n`,
      )
      .join("");
    const queue = createCheckQueue({
      checks: [{ slug: "docs", files: "docs/[^a].md" }],
      diff,
      stat: "",
      fullDiff: diff,
      fullStat: "",
      concurrency: 1,
    });
    const scope = queue.checkScopes.get("docs");
    assert.match(scope.diff, /docs\/b\.md/);
    assert.doesNotMatch(scope.diff, /docs\/a\.md/);
    assert.match(scope.fullDiff, /docs\/b\.md/);
    assert.doesNotMatch(scope.fullDiff, /docs\/a\.md/);
  });

  it("limits diff and stat to matches", () => {
    const scoped = filterDiffByGlob(DIFF, "frontend/**");
    assert.match(scoped.diff, /frontend\/App\.jsx/);
    assert.doesNotMatch(scoped.diff, /backend\/api\.js/);
    assert.match(scoped.stat, /frontend\/App\.jsx/);
    assert.doesNotMatch(scoped.stat, /backend\/api\.js/);
    assert.deepEqual(scoped.paths, ["frontend/App.jsx"]);
  });

  it("matches renamed and deleted paths", () => {
    const rename = `diff --git a/backend/old.ts b/frontend/new.ts\nsimilarity index 100%\nrename from backend/old.ts\nrename to frontend/new.ts\n`;
    assert.equal(filterDiffByGlob(rename, "frontend/**").diff, rename);
    assert.equal(filterDiffByGlob(rename, "backend/**").diff, rename);

    const sameDirectoryRename = `diff --git a/a/old.ts b/a/new.ts\nsimilarity index 100%\nrename from a/old.ts\nrename to a/new.ts\n`;
    assert.equal(filterDiffByGlob(sameDirectoryRename, "a/**").diff, sameDirectoryRename);
    assert.equal(filterDiffByGlob(sameDirectoryRename, "old/**").diff, "");

    const deletion = `diff --git a/frontend/gone.ts b/frontend/gone.ts\n--- a/frontend/gone.ts\n+++ /dev/null\n`;
    assert.equal(filterDiffByGlob(deletion, "frontend/**").diff, deletion);
  });

  it("does not treat diff-header-like hunk content as file metadata", () => {
    const diff = `diff --git a/backend/source.js b/backend/source.js\n--- a/backend/source.js\n+++ b/backend/source.js\n@@ -0,0 +1 @@\n+++ b/frontend/fake.js\n`;
    assert.equal(filterDiffByGlob(diff, "frontend/**").diff, "");
    assert.equal(filterDiffByGlob(diff, "backend/**").diff, diff);
  });

  it("handles binary diffs and filenames containing spaces", () => {
    const binary = `diff --git a/frontend/brand image.png b/frontend/brand image.png\nBinary files a/frontend/brand image.png and b/frontend/brand image.png differ\n`;
    assert.equal(filterDiffByGlob(binary, "frontend/**").diff, binary);

    const quoted = `diff --git "a/frontend/brand image.png" "b/frontend/brand image.png"\nBinary files a/frontend/brand image.png and b/frontend/brand image.png differ\n`;
    assert.equal(filterDiffByGlob(quoted, "frontend/**").diff, quoted);
  });
});
