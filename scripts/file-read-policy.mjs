import { tokenize } from "./subprocess-policy.mjs";

const FS_SPECIFIERS = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);
const FORBIDDEN_FS_READ_EXPORTS = new Set([
  "readFileSync",
  "readFile",
  "openSync",
  "createReadStream",
]);
const FORBIDDEN_FS_IMPORT_ONLY_EXPORTS = new Set(["open"]);

/**
 * Runtime modules allowed to call specific low-level fs read primitives directly:
 * - `runtime-primitives.ts` is the canonical owner of `openRegularFileReadOnly`,
 *   `readBoundedRegularFile`, `atomicWriteFile`, and `withFileLock`.
 * - `cli.ts` uses `readFileSync` solely to copy and compare the plugin's own host bundle.
 */
const ALLOWED_EXPORTS_BY_FILE = new Map([
  ["runtime-primitives.ts", new Set([...FORBIDDEN_FS_READ_EXPORTS, ...FORBIDDEN_FS_IMPORT_ONLY_EXPORTS])],
  ["cli.ts", new Set(["readFileSync"])],
]);

function isForbiddenFsExport(name, allowed) {
  return (FORBIDDEN_FS_READ_EXPORTS.has(name) || FORBIDDEN_FS_IMPORT_ONLY_EXPORTS.has(name)) && !allowed.has(name);
}

function readStringLiteral(token, nextToken) {
  if (!token) return null;
  if (token.kind === "string") return token.value;
  if (token.kind === "template" && !(nextToken?.kind === "punct" && nextToken.value === "${")) {
    return token.value;
  }
  return null;
}

function isPropertyAccess(tokens, index) {
  const prev = tokens[index - 1];
  return prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
}

function isObjectPropertyKey(tokens, index) {
  const next = tokens[index + 1];
  return next?.kind === "punct" && next.value === ":";
}

function isTypeDecl(tokens, index) {
  const prev = tokens[index - 1];
  return prev?.kind === "ident" && (prev.value === "interface" || prev.value === "type");
}

function findMatchingCloseParen(tokens, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind !== "punct") continue;
    if (tok.value === "(") depth += 1;
    else if (tok.value === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isMethodDefinition(tokens, identIndex, openParenIndex) {
  const closeParen = findMatchingCloseParen(tokens, openParenIndex);
  if (closeParen < 0) return false;
  const afterClose = tokens[closeParen + 1];
  if (afterClose?.kind === "punct" && afterClose.value === "{") return true;
  if (afterClose?.kind === "punct" && afterClose.value === ":") {
    const prev = tokens[identIndex - 1];
    if (
      prev?.kind === "punct" &&
      (prev.value === "{" || prev.value === "," || prev.value === ";" || prev.value === "}")
    ) {
      return true;
    }
    if (prev?.kind === "ident" && (prev.value === "async" || prev.value === "public" || prev.value === "private" || prev.value === "protected" || prev.value === "static")) {
      return true;
    }
  }
  return false;
}

/**
 * Enforces the runtime regular-file read seam across root `.ts`/`.tsx` modules:
 * raw `readFileSync`, `readFile`, `openSync`, and `createReadStream` belong in
 * `runtime-primitives.ts` (with a narrow `readFileSync` allowlist for `cli.ts`).
 */
export function findFileReadPolicyViolations(file, source) {
  const allowed = ALLOWED_EXPORTS_BY_FILE.get(file) ?? new Set();
  if (allowed.size === FORBIDDEN_FS_READ_EXPORTS.size + FORBIDDEN_FS_IMPORT_ONLY_EXPORTS.size) return [];

  const tokens = tokenize(source);
  const violations = [];
  const fsNamespaces = new Set();
  const forbiddenAliases = new Map();

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.kind !== "ident") continue;

    // Static imports from node:fs or node:fs/promises
    if (t.value === "import") {
      // Dynamic import("node:fs") or import("node:fs/promises")
      if (tokens[i + 1]?.kind === "punct" && tokens[i + 1].value === "(") {
        const spec = readStringLiteral(tokens[i + 2], tokens[i + 3]);
        if (spec && FS_SPECIFIERS.has(spec)) {
          violations.push(`${file}:${t.line} dynamically imports "${spec}"; use runtime-primitives.ts for file reads`);
        }
        continue;
      }

      // Skip `import type ...`
      if (tokens[i + 1]?.kind === "ident" && tokens[i + 1].value === "type") continue;

      let j = i + 1;
      const specIdx = (() => {
        let k = j;
        while (k < tokens.length) {
          if (tokens[k].kind === "ident" && tokens[k].value === "from" && tokens[k + 1]?.kind === "string") {
            return k + 1;
          }
          if (tokens[k].kind === "punct" && tokens[k].value === ";") return -1;
          k += 1;
        }
        return -1;
      })();
      if (specIdx < 0) continue;
      const spec = readStringLiteral(tokens[specIdx], tokens[specIdx + 1]);
      if (!spec || !FS_SPECIFIERS.has(spec)) {
        i = specIdx;
        continue;
      }

      // Parse default, namespace, and named bindings before `from`
      const fromIdx = specIdx - 1;
      while (j < fromIdx) {
        const cur = tokens[j];
        if (cur.kind === "punct" && cur.value === "*") {
          if (tokens[j + 1]?.kind === "ident" && tokens[j + 1].value === "as" && tokens[j + 2]?.kind === "ident") {
            fsNamespaces.add(tokens[j + 2].value);
            j += 3;
            continue;
          }
        }
        if (cur.kind === "punct" && cur.value === "{") {
          j += 1;
          while (j < fromIdx && !(tokens[j].kind === "punct" && tokens[j].value === "}")) {
            if (tokens[j].kind === "ident" && tokens[j].value === "type" && tokens[j + 1]?.kind === "ident") {
              j += 2;
              if (tokens[j]?.kind === "ident" && tokens[j].value === "as") j += 2;
              continue;
            }
            if (tokens[j].kind === "ident") {
              const exported = tokens[j].value;
              const exportLine = tokens[j].line;
              let local = exported;
              if (tokens[j + 1]?.kind === "ident" && tokens[j + 1].value === "as" && tokens[j + 2]?.kind === "ident") {
                local = tokens[j + 2].value;
                j += 3;
              } else {
                j += 1;
              }
              if (isForbiddenFsExport(exported, allowed)) {
                forbiddenAliases.set(local, exported);
                violations.push(
                  `${file}:${exportLine} imports raw "${exported}" from "${spec}"; use openRegularFileReadOnly or readBoundedRegularFile from runtime-primitives.ts`,
                );
              }
              continue;
            }
            j += 1;
          }
        } else if (cur.kind === "ident" && cur.value !== "as") {
          // Default import `import fs from "node:fs"`
          fsNamespaces.add(cur.value);
        }
        j += 1;
      }
      i = specIdx;
      continue;
    }

    // require("node:fs") / require("node:fs/promises")
    if (t.value === "require" && tokens[i + 1]?.kind === "punct" && tokens[i + 1].value === "(") {
      const spec = readStringLiteral(tokens[i + 2], tokens[i + 3]);
      if (spec && FS_SPECIFIERS.has(spec)) {
        violations.push(`${file}:${t.line} uses require("${spec}"); use runtime-primitives.ts for file reads`);
      }
      continue;
    }

    // Namespace member access: `fs.readFileSync(...)`, `fs?.openSync(...)`, `fs.promises.open(...)`, `fs["readFileSync"]`
    if (fsNamespaces.has(t.value) && !isPropertyAccess(tokens, i)) {
      let memberIdx = i + 1;
      const stepMember = () => {
        if (tokens[memberIdx]?.kind === "punct" && (tokens[memberIdx].value === "." || tokens[memberIdx].value === "?.")) {
          const tok = tokens[memberIdx + 1];
          if (tok?.kind === "ident") {
            memberIdx += 2;
            return { name: tok.value, line: tok.line };
          }
          return null;
        }
        if (tokens[memberIdx]?.kind === "punct" && tokens[memberIdx].value === "[") {
          const key = readStringLiteral(tokens[memberIdx + 1], tokens[memberIdx + 2]);
          if (key && tokens[memberIdx + 2]?.kind === "punct" && tokens[memberIdx + 2].value === "]") {
            const line = tokens[memberIdx + 1].line;
            memberIdx += 3;
            return { name: key, line };
          }
        }
        return null;
      };
      let member = stepMember();
      if (member?.name === "promises") member = stepMember();
      if (member && isForbiddenFsExport(member.name, allowed)) {
        violations.push(
          `${file}:${member.line} accesses raw "${t.value}.${member.name}"; use openRegularFileReadOnly or readBoundedRegularFile from runtime-primitives.ts`,
        );
      }
      continue;
    }

    // Direct or aliased call to a forbidden fs read helper
    const mappedExport = forbiddenAliases.get(t.value) ?? (FORBIDDEN_FS_READ_EXPORTS.has(t.value) ? t.value : null);
    if (!mappedExport || allowed.has(mappedExport)) continue;
    if (isPropertyAccess(tokens, i) || isObjectPropertyKey(tokens, i) || isTypeDecl(tokens, i)) {
      continue;
    }
    const prev = tokens[i - 1];
    if (prev?.kind === "ident" && prev.value === "function") continue;
    const next = tokens[i + 1];
    const openParenIdx =
      next?.kind === "punct" && next.value === "("
        ? i + 1
        : next?.kind === "punct" && next.value === "?." && tokens[i + 2]?.kind === "punct" && tokens[i + 2].value === "("
          ? i + 2
          : -1;
    if (openParenIdx < 0) continue;
    if (openParenIdx === i + 1 && isMethodDefinition(tokens, i, openParenIdx)) continue;
    violations.push(
      `${file}:${t.line} calls raw "${mappedExport}"; use openRegularFileReadOnly or readBoundedRegularFile from runtime-primitives.ts`,
    );
  }

  return violations;
}
