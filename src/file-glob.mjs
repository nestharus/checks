// Per-check file glob matching and unified-diff scoping.
//
// Supported glob syntax: `*` matches within one path segment, `**` matches
// across path separators, `?` matches one non-separator character, and
// `[abc]`/`[!abc]`/`[^abc]` match one character. Paths and patterns use `/` separators.

function tokenize(pattern) {
  if (typeof pattern !== "string" || pattern.trim() === "") {
    throw new Error("files must be a non-empty glob pattern");
  }
  if (pattern.startsWith("/") || /^[A-Za-z]:/.test(pattern) || /[\\\0]/.test(pattern)) {
    throw new Error("files glob must be repository-relative and use forward slashes");
  }
  if (pattern.split("/").includes("..")) {
    throw new Error("files glob must not escape the repository root");
  }

  const tokens = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*") {
      if (pattern[index + 1] !== "*") {
        tokens.push({ type: "star" });
      } else if (pattern[index + 2] === "/") {
        tokens.push({ type: "directories" });
        index += 2;
      } else {
        tokens.push({ type: "recursive" });
        index += 1;
      }
    } else if (character === "?") {
      tokens.push({ type: "character" });
    } else if (character === "[") {
      const prefix = pattern[index + 1];
      const negated = prefix === "!" || prefix === "^";
      const memberStart = index + (negated ? 2 : 1);
      let close = pattern.indexOf("]", memberStart);
      // A closing bracket at the start of a class is a literal member if
      // another closing bracket terminates the class.
      if (close === memberStart) {
        const nextClose = pattern.indexOf("]", close + 1);
        if (nextClose !== -1 && !/[[/]/.test(pattern.slice(close + 1, nextClose))) {
          close = nextClose;
        }
      }
      const members = pattern.slice(memberStart, close === -1 ? undefined : close);
      if (close === -1 || members.includes("[")) {
        throw new Error("files glob has an unclosed character class");
      }
      if (members === "" && prefix !== "^") {
        throw new Error("files glob has an empty character class");
      }
      if (members.includes("/")) throw new Error("files glob character classes cannot include /");
      try {
        const matcher = new RegExp(
          "[" + (negated ? "^" : "") + members.replaceAll("^", "\\^").replaceAll("]", "\\]") + "]",
        );
        tokens.push({ type: "class", matcher });
      } catch {
        throw new Error("files glob has an invalid character range");
      }
      index = close;
    } else if (character === "]") {
      throw new Error("files glob has an unmatched ]");
    } else {
      tokens.push({ type: "literal", character });
    }
  }
  return tokens;
}

export function validateFileGlob(pattern) {
  tokenize(pattern);
  return pattern;
}

export function compileFileGlob(pattern) {
  const tokens = tokenize(pattern);

  // Evaluate suffix matches from right to left. Each token examines each path
  // position once, including after a wildcard, so matching never backtracks.
  return {
    test(filePath) {
      let next = new Uint8Array(filePath.length + 1);
      let current = new Uint8Array(next.length);
      next[filePath.length] = 1;
      for (let tokenIndex = tokens.length - 1; tokenIndex >= 0; tokenIndex -= 1) {
        const { type, character, matcher } = tokens[tokenIndex];
        const wildcard = type === "star" || type === "recursive" || type === "directories";
        current[filePath.length] = wildcard ? next[filePath.length] : 0;
        let directoryMatch = false;
        for (let index = filePath.length - 1; index >= 0; index -= 1) {
          const value = filePath[index];
          switch (type) {
            case "star":
            case "recursive":
              current[index] =
                next[index] || ((type === "recursive" || value !== "/") && current[index + 1]);
              break;
            case "directories":
              directoryMatch ||= value === "/" && next[index + 1] === 1;
              current[index] = next[index] || directoryMatch;
              break;
            case "character":
            case "class":
              current[index] =
                next[index + 1] && value !== "/" && (matcher === undefined || matcher.test(value));
              break;
            default:
              current[index] = next[index + 1] && value === character;
          }
        }
        [next, current] = [current, next];
      }
      return next[0] === 1;
    },
  };
}

export function matchesFileGlob(filePath, pattern) {
  return compileFileGlob(pattern).test(filePath);
}

function decodeGitQuotedPath(value) {
  if (!value.startsWith('"')) return value;
  let decoded = "";
  for (let index = 1; index < value.length - 1; index += 1) {
    const character = value[index];
    if (character !== "\\") {
      decoded += character;
      continue;
    }
    const next = value[++index];
    if (/[0-7]/.test(next ?? "")) {
      const octal = `${next}${value[index + 1] ?? ""}${value[index + 2] ?? ""}`;
      decoded += String.fromCharCode(Number.parseInt(octal, 8));
      index += octal.length - 1;
    } else {
      decoded +=
        { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", "\\": "\\", '"': '"' }[
          next
        ] ?? next;
    }
  }
  return decoded;
}

function pathFromHeader(line, prefix, stripDiffPrefix = false) {
  const decoded = decodeGitQuotedPath(line.trimEnd().slice(prefix.length));
  if (decoded === "/dev/null") return null;
  return stripDiffPrefix && (decoded.startsWith("a/") || decoded.startsWith("b/")) ?
      decoded.slice(2)
    : decoded;
}

function pathsFromDiffHeader(line) {
  const raw = line.slice("diff --git ".length);
  if (raw.startsWith('"')) {
    let escaped = false;
    let end = 1;
    for (; end < raw.length; end += 1) {
      if (!escaped && raw[end] === '"') break;
      if (!escaped && raw[end] === "\\") escaped = true;
      else escaped = false;
    }
    const oldPath = decodeGitQuotedPath(raw.slice(0, end + 1));
    const newPath = decodeGitQuotedPath(raw.slice(end + 2));
    return [
      oldPath.startsWith("a/") ? oldPath.slice(2) : oldPath,
      newPath.startsWith("b/") ? newPath.slice(2) : newPath,
    ];
  }
  const separator = raw.indexOf(" b/");
  if (separator === -1) return [null, null];
  return [raw.slice(2, separator), raw.slice(separator + 3)];
}

export function diffSections(diff) {
  const sections = [];
  let current = null;
  let inHunk = false;
  for (const line of diff.split(/(?<=\n)/)) {
    if (line.startsWith("diff --git ")) {
      if (current !== null) sections.push(current);
      const [oldPath, newPath] = pathsFromDiffHeader(line.trimEnd());
      current = { lines: [line], oldPath, newPath };
      inHunk = false;
    } else if (current !== null) {
      current.lines.push(line);
      if (!inHunk) {
        if (line.startsWith("rename from ")) current.oldPath = pathFromHeader(line, "rename from ");
        if (line.startsWith("rename to ")) current.newPath = pathFromHeader(line, "rename to ");
        if (line.startsWith("--- ")) current.oldPath = pathFromHeader(line, "--- ", true);
        if (line.startsWith("+++ ")) current.newPath = pathFromHeader(line, "+++ ", true);
      }
      if (line.startsWith("@@")) inHunk = true;
    }
  }
  if (current !== null) sections.push(current);
  return sections;
}

export function statForSection(section, filePath) {
  let additions = 0;
  let deletions = 0;
  for (const line of section.lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  const changes = additions + deletions;
  return `${filePath} | ${changes} ${"+".repeat(additions)}${"-".repeat(deletions)}\n`;
}

export function filterDiffByGlob(diff, pattern) {
  const matcher = compileFileGlob(pattern);
  const sections = diffSections(diff).filter(section => {
    const paths = [section.oldPath, section.newPath].filter(Boolean);
    return paths.some(filePath => matcher.test(filePath));
  });
  const scopedDiff = sections.map(section => section.lines.join("")).join("");
  const stat = sections
    .map(section => statForSection(section, section.newPath ?? section.oldPath))
    .join("");
  return {
    diff: scopedDiff,
    stat,
    paths: sections.map(section => section.newPath ?? section.oldPath),
  };
}
