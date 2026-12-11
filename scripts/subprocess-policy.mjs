const CHILD_PROCESS_SPECIFIERS = new Set(["child_process", "node:child_process"]);
const SDK_PROCESS_SPECIFIER = "@get-bb/plugin-sdk/process";
const FORBIDDEN_SHELL_EXPORTS = new Set(["exec", "execSync"]);
const TRACKED_CHILD_PROCESS_EXPORTS = new Set([
  "spawn",
  "spawnSync",
  "execFile",
  "execFileSync",
  "fork",
]);
const TRACKED_SDK_PROCESS_EXPORTS = new Set([
  "experimental_execHostFile",
  "experimental_spawnHostProcess",
  "experimental_forkHostProcess",
  "spawnHostProcess",
  "forkHostProcess",
]);
const DEFAULT_TRACKED_CALLEES = new Set([
  "spawn",
  "spawnSync",
  "execFile",
  "execFileSync",
  "experimental_execHostFile",
]);
const SHELL_FLAG_RE = /^(?:-[a-z]*c|\/c|-command|-encodedcommand)$/i;

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

const REGEX_PREV_PUNCT = new Set([
  "(",
  "[",
  "{",
  "}",
  ";",
  ",",
  ":",
  "?",
  "=",
  "!",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "=>",
  "${",
  "&&",
  "||",
  "??",
  "==",
  "!=",
  "===",
  "!==",
  "<=",
  ">=",
]);

function canStartRegex(prev) {
  if (!prev) return true;
  if (prev.kind === "punct") return REGEX_PREV_PUNCT.has(prev.value);
  if (prev.kind === "ident") return REGEX_PREV_KEYWORDS.has(prev.value);
  return false;
}

function isIdentStart(ch) {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function decodeQuotedString(raw) {
  let out = "";
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length - 1) {
      i += 1;
      const next = raw[i];
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else out += next;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Tokenizes JS/TS source while discarding comments, preserving string/template/regex
 * boundaries, and scanning inside template `${...}` interpolations.
 */
export function tokenize(source) {
  const tokens = [];
  const templateBraceDepths = [];
  let i = 0;
  let line = 1;
  const len = source.length;

  function scanTemplateChunk() {
    const startLine = line;
    let text = "";
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        if (i + 1 < len) {
          if (source[i + 1] === "\n") line += 1;
          text += source[i + 1];
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      if (ch === "`") {
        i += 1;
        tokens.push({ kind: "template", value: text, line: startLine });
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        tokens.push({ kind: "template", value: text, line: startLine });
        tokens.push({ kind: "punct", value: "${", line });
        i += 2;
        templateBraceDepths.push(0);
        return;
      }
      if (ch === "\n") line += 1;
      text += ch;
      i += 1;
    }
    tokens.push({ kind: "template", value: text, line: startLine });
  }

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      const startLine = line;
      i += 1;
      while (i < len && source[i] !== quote) {
        if (source[i] === "\\") {
          if (source[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (source[i] === "\n") line += 1;
        i += 1;
      }
      if (i < len) i += 1;
      const raw = source.slice(start, i);
      tokens.push({ kind: "string", value: decodeQuotedString(raw), raw, line: startLine });
      continue;
    }

    if (ch === "`") {
      i += 1;
      scanTemplateChunk();
      continue;
    }

    // Regex literals cannot span unescaped newlines; checking for a same-line closing `/`
    // avoids misreading JSX slashes in .tsx files.
    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len && source[j] !== "\n") {
        const rc = source[j];
        if (rc === "\\") {
          j += 2;
          continue;
        }
        if (rc === "[") {
          inClass = true;
        } else if (rc === "]") {
          inClass = false;
        } else if (rc === "/" && !inClass) {
          closed = true;
          j += 1;
          while (j < len && isIdentPart(source[j])) j += 1;
          break;
        }
        j += 1;
      }
      if (closed) {
        tokens.push({ kind: "regex", value: source.slice(i, j), line });
        i = j;
        continue;
      }
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source[i])) i += 1;
      tokens.push({ kind: "ident", value: source.slice(start, i), line });
      continue;
    }

    if (ch >= "0" && ch <= "9") {
      const start = i;
      i += 1;
      while (i < len && /[\w.]/.test(source[i])) i += 1;
      tokens.push({ kind: "number", value: source.slice(start, i), line });
      continue;
    }

    if (ch === "{" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] += 1;
      tokens.push({ kind: "punct", value: "{", line });
      i += 1;
      continue;
    }
    if (ch === "}" && templateBraceDepths.length > 0) {
      const depth = templateBraceDepths[templateBraceDepths.length - 1];
      if (depth === 0) {
        templateBraceDepths.pop();
        tokens.push({ kind: "punct", value: "}", line });
        i += 1;
        scanTemplateChunk();
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1] = depth - 1;
      tokens.push({ kind: "punct", value: "}", line });
      i += 1;
      continue;
    }

    const three = source.slice(i, i + 3);
    if (three === "..." || three === "===" || three === "!==") {
      tokens.push({ kind: "punct", value: three, line });
      i += 3;
      continue;
    }
    const two = source.slice(i, i + 2);
    if (
      two === "=>" ||
      two === "?." ||
      two === "??" ||
      two === "&&" ||
      two === "||" ||
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "++" ||
      two === "--"
    ) {
      tokens.push({ kind: "punct", value: two, line });
      i += 2;
      continue;
    }

    tokens.push({ kind: "punct", value: ch, line });
    i += 1;
  }

  return tokens;
}

function findMatchingClose(tokens, openIndex, openVal, closeVal) {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.kind === "punct" && (t.value === openVal || (openVal === "{" && t.value === "${"))) {
      depth += 1;
    } else if (t.kind === "punct" && t.value === closeVal) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevel(tokens, start, end) {
  const parts = [];
  let current = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = start; i < end; i += 1) {
    const t = tokens[i];
    if (t.kind === "punct") {
      if (t.value === "(") paren += 1;
      else if (t.value === ")") paren -= 1;
      else if (t.value === "[") bracket += 1;
      else if (t.value === "]") bracket -= 1;
      else if (t.value === "{" || t.value === "${") brace += 1;
      else if (t.value === "}") brace -= 1;
      else if (t.value === "," && paren === 0 && bracket === 0 && brace === 0) {
        parts.push(current);
        current = [];
        continue;
      }
    }
    current.push(t);
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function isObjectPropertyKey(tokens, idx) {
  const next = tokens[idx + 1];
  if (!next || next.kind !== "punct" || next.value !== ":") return false;
  const prev = tokens[idx - 1];
  if (!prev) return false;
  return prev.kind === "punct" && (prev.value === "{" || prev.value === ",");
}

function inspectOptionsObject(optionsTokens) {
  if (
    optionsTokens.length < 2 ||
    optionsTokens[0].kind !== "punct" ||
    optionsTokens[0].value !== "{" ||
    optionsTokens[optionsTokens.length - 1].kind !== "punct" ||
    optionsTokens[optionsTokens.length - 1].value !== "}"
  ) {
    return { isLiteral: false, windowsHideTrue: false, reason: "options argument is not an inline object literal with windowsHide: true" };
  }

  const entries = splitTopLevel(optionsTokens, 1, optionsTokens.length - 1);
  let windowsHideTrue = false;
  let shadowedBySpread = false;
  let nonFalseShell = false;

  for (const entry of entries) {
    if (entry.length === 0) continue;
    if (entry[0].kind === "punct" && entry[0].value === "...") {
      if (windowsHideTrue) shadowedBySpread = true;
      continue;
    }
    const key = entry[0];
    const isShellKey =
      (key.kind === "ident" && key.value === "shell") ||
      (key.kind === "string" && key.value === "shell");
    if (isShellKey) {
      const isLiteralFalse =
        entry.length === 3 &&
        entry[1].kind === "punct" &&
        entry[1].value === ":" &&
        entry[2].kind === "ident" &&
        entry[2].value === "false";
      const isLiteralTrue =
        entry.length === 3 &&
        entry[1].kind === "punct" &&
        entry[1].value === ":" &&
        entry[2].kind === "ident" &&
        entry[2].value === "true";
      // Literal `shell: true` is already reported by the file-wide object property check.
      if (!isLiteralFalse && !isLiteralTrue) nonFalseShell = true;
      continue;
    }
    const isWindowsHideKey =
      (key.kind === "ident" && key.value === "windowsHide") ||
      (key.kind === "string" && key.value === "windowsHide");
    if (!isWindowsHideKey) continue;

    if (entry.length === 3 && entry[1].kind === "punct" && entry[1].value === ":" && entry[2].kind === "ident" && entry[2].value === "true") {
      windowsHideTrue = true;
      shadowedBySpread = false;
    } else {
      windowsHideTrue = false;
      shadowedBySpread = false;
    }
  }

  if (nonFalseShell) {
    return { isLiteral: true, windowsHideTrue, nonFalseShell: true, reason: "sets non-false shell option in subprocess options" };
  }
  if (shadowedBySpread) {
    return { isLiteral: true, windowsHideTrue: false, nonFalseShell: false, reason: "windowsHide: true is followed by an object spread that can override it" };
  }
  if (!windowsHideTrue) {
    return { isLiteral: true, windowsHideTrue: false, nonFalseShell: false, reason: "missing top-level windowsHide: true in subprocess options" };
  }
  return { isLiteral: true, windowsHideTrue: true, nonFalseShell: false, reason: null };
}

function findShellFlagInArgs(argTokens) {
  if (!argTokens || argTokens.length < 2) return null;
  if (argTokens[0].kind !== "punct" || argTokens[0].value !== "[") return null;
  const closeIdx = findMatchingClose(argTokens, 0, "[", "]");
  if (closeIdx < 0) return null;
  const elements = splitTopLevel(argTokens, 1, closeIdx);
  for (const el of elements) {
    if (el.length === 1 && (el[0].kind === "string" || el[0].kind === "template")) {
      if (SHELL_FLAG_RE.test(el[0].value)) return el[0].value;
    }
  }
  return null;
}

/**
 * Checks a runtime TypeScript/TSX source file against subprocess safety invariants:
 * - No shell-enabled execution (`exec`/`execSync`, `shell: true`, or shell `-c`/`/c` flags).
 * - Explicit top-level `windowsHide: true` on every subprocess call so Windows never flashes a console window.
 */
export function findSubprocessPolicyViolations(file, source) {
  const tokens = tokenize(source);
  const violations = [];
  const trackedDirect = new Set(DEFAULT_TRACKED_CALLEES);
  const forbiddenDirect = new Set(FORBIDDEN_SHELL_EXPORTS);
  const childProcessNamespaces = new Set();

  // Pass 1: collect imports and simple local aliases of tracked subprocess helpers.
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    // Ban dynamic import("node:child_process") or require("node:child_process") in runtime code.
    if (
      t.kind === "ident" &&
      (t.value === "import" || t.value === "require") &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1].value === "(" &&
      tokens[i + 2]?.kind === "string" &&
      CHILD_PROCESS_SPECIFIERS.has(tokens[i + 2].value)
    ) {
      violations.push(`${file}:${t.line} dynamically loads "${tokens[i + 2].value}"; use static imports checked by subprocess policy`);
      continue;
    }

    if (t.kind === "ident" && t.value === "import") {
      if (tokens[i + 1]?.kind === "ident" && tokens[i + 1].value === "type") continue;
      let j = i + 1;
      let fromIdx = -1;
      while (j < tokens.length && !(tokens[j].kind === "punct" && tokens[j].value === ";")) {
        if (tokens[j].kind === "ident" && tokens[j].value === "from" && tokens[j + 1]?.kind === "string") {
          fromIdx = j;
          break;
        }
        j += 1;
      }
      if (fromIdx < 0) continue;
      const specifier = tokens[fromIdx + 1].value;
      const isChildProcess = CHILD_PROCESS_SPECIFIERS.has(specifier);
      const isSdkProcess = specifier === SDK_PROCESS_SPECIFIER;
      if (!isChildProcess && !isSdkProcess) {
        i = fromIdx + 1;
        continue;
      }

      let k = i + 1;
      while (k < fromIdx) {
        const ct = tokens[k];
        if (ct.kind === "punct" && ct.value === "*" && tokens[k + 1]?.kind === "ident" && tokens[k + 1].value === "as" && tokens[k + 2]?.kind === "ident") {
          if (isChildProcess) childProcessNamespaces.add(tokens[k + 2].value);
          k += 3;
          continue;
        }
        if (ct.kind === "ident" && (tokens[k + 1]?.value === "," || k + 1 === fromIdx)) {
          if (isChildProcess) childProcessNamespaces.add(ct.value);
          k += 1;
          continue;
        }
        if (ct.kind === "punct" && ct.value === "{") {
          const closeBrace = findMatchingClose(tokens, k, "{", "}");
          if (closeBrace < 0 || closeBrace > fromIdx) break;
          const entries = splitTopLevel(tokens, k + 1, closeBrace);
          for (const entry of entries) {
            if (entry.length === 0) continue;
            if (entry[0].kind === "ident" && entry[0].value === "type") continue;
            const imported = entry[0]?.kind === "ident" ? entry[0].value : null;
            if (!imported) continue;
            const local =
              entry.length >= 3 && entry[1].kind === "ident" && entry[1].value === "as" && entry[2].kind === "ident"
                ? entry[2].value
                : imported;
            if (isChildProcess && FORBIDDEN_SHELL_EXPORTS.has(imported)) {
              forbiddenDirect.add(local);
              violations.push(`${file}:${t.line} imports shell-enabled "${imported}" from "${specifier}"`);
            } else if (isChildProcess && TRACKED_CHILD_PROCESS_EXPORTS.has(imported)) {
              trackedDirect.add(local);
            } else if (isSdkProcess && TRACKED_SDK_PROCESS_EXPORTS.has(imported)) {
              trackedDirect.add(local);
            }
          }
          k = closeBrace + 1;
          continue;
        }
        k += 1;
      }
      i = fromIdx + 1;
      continue;
    }

    // Track local variable aliases like `const run = options.execFile ?? experimental_execHostFile;`
    if (
      t.kind === "ident" &&
      (t.value === "const" || t.value === "let" || t.value === "var") &&
      tokens[i + 1]?.kind === "ident"
    ) {
      const alias = tokens[i + 1].value;
      let eqIdx = i + 2;
      if (tokens[eqIdx]?.kind === "punct" && tokens[eqIdx].value === ":") {
        let angle = 0;
        let paren = 0;
        let bracket = 0;
        let brace = 0;
        eqIdx += 1;
        while (eqIdx < tokens.length) {
          const tt = tokens[eqIdx];
          if (tt.kind === "punct") {
            if (tt.value === "<") angle += 1;
            else if (tt.value === ">") angle = Math.max(0, angle - 1);
            else if (tt.value === "(") paren += 1;
            else if (tt.value === ")") paren -= 1;
            else if (tt.value === "[") bracket += 1;
            else if (tt.value === "]") bracket -= 1;
            else if (tt.value === "{" || tt.value === "${") brace += 1;
            else if (tt.value === "}") brace -= 1;
            else if (tt.value === "=" && angle === 0 && paren === 0 && bracket === 0 && brace === 0) break;
            else if (tt.value === ";" && angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
              eqIdx = -1;
              break;
            }
          }
          eqIdx += 1;
        }
      }
      if (eqIdx < 0 || tokens[eqIdx]?.kind !== "punct" || tokens[eqIdx].value !== "=") continue;
      let j = eqIdx + 1;
      let paren = 0;
      let bracket = 0;
      let brace = 0;
      while (j < tokens.length) {
        const st = tokens[j];
        if (st.kind === "punct") {
          if (st.value === "(") paren += 1;
          else if (st.value === ")") paren -= 1;
          else if (st.value === "[") bracket += 1;
          else if (st.value === "]") bracket -= 1;
          else if (st.value === "{" || st.value === "${") brace += 1;
          else if (st.value === "}") brace -= 1;
          else if (st.value === ";" && paren === 0 && bracket === 0 && brace === 0) break;
        }
        if (bracket === 0 && brace === 0 && st.kind === "ident") {
          const prevTok = tokens[j - 1];
          const nextTok = tokens[j + 1];
          const isPromisifyArg =
            paren === 1 &&
            prevTok?.kind === "punct" &&
            prevTok.value === "(" &&
            tokens[j - 2]?.kind === "ident" &&
            tokens[j - 2].value === "promisify";
          const isValueRef =
            (paren === 0 || isPromisifyArg) &&
            !(prevTok?.kind === "punct" && (prevTok.value === "." || prevTok.value === "?.")) &&
            !(prevTok?.kind === "ident" && prevTok.value === "typeof") &&
            !(nextTok?.kind === "punct" && (nextTok.value === "(" || nextTok.value === "?."));
          if (isValueRef) {
            if (trackedDirect.has(st.value)) trackedDirect.add(alias);
            if (forbiddenDirect.has(st.value)) forbiddenDirect.add(alias);
          }
        }
        if (j > eqIdx + 1 && st.line > tokens[j - 1].line && paren === 0 && bracket === 0 && brace === 0) {
          const prevVal = tokens[j - 1].value;
          if (prevVal !== "??" && prevVal !== "||" && prevVal !== "&&" && prevVal !== "?" && prevVal !== ":" && prevVal !== "=") {
            break;
          }
        }
        j += 1;
      }
    }
  }

  // Pass 2: enforce shell bans and windowsHide: true on every call site.
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];

    // Skip TypeScript interface blocks so method signatures are not mistaken for calls.
    if (
      t.kind === "ident" &&
      t.value === "interface" &&
      tokens[i + 1]?.kind === "ident" &&
      !(tokens[i - 1]?.kind === "punct" && (tokens[i - 1].value === "." || tokens[i - 1].value === "?."))
    ) {
      let j = i + 2;
      while (j < tokens.length && !(tokens[j].kind === "punct" && tokens[j].value === "{")) j += 1;
      if (j < tokens.length) {
        const closeBrace = findMatchingClose(tokens, j, "{", "}");
        if (closeBrace >= 0) {
          i = closeBrace;
          continue;
        }
      }
    }

    // Check `shell: true` or `"shell": true` object property anywhere in runtime code.
    if (
      ((t.kind === "ident" && t.value === "shell") || (t.kind === "string" && t.value === "shell")) &&
      isObjectPropertyKey(tokens, i) &&
      tokens[i + 2]?.kind === "ident" &&
      tokens[i + 2].value === "true"
    ) {
      violations.push(`${file}:${t.line} uses shell-enabled subprocess syntax (shell: true)`);
      continue;
    }

    if (t.kind !== "ident") continue;

    // Namespace call: `<ns>.<member>(...)`
    if (
      childProcessNamespaces.has(t.value) &&
      tokens[i + 1]?.kind === "punct" &&
      (tokens[i + 1].value === "." || tokens[i + 1].value === "?.") &&
      tokens[i + 2]?.kind === "ident" &&
      tokens[i + 3]?.kind === "punct" &&
      tokens[i + 3].value === "("
    ) {
      const member = tokens[i + 2].value;
      const openParen = i + 3;
      const closeParen = findMatchingClose(tokens, openParen, "(", ")");
      if (closeParen < 0) continue;

      if (FORBIDDEN_SHELL_EXPORTS.has(member)) {
        violations.push(`${file}:${t.line} uses shell-enabled subprocess syntax (${t.value}.${member})`);
        continue;
      }
      if (TRACKED_CHILD_PROCESS_EXPORTS.has(member)) {
        checkTrackedCall(file, `${t.value}.${member}`, t.line, tokens, openParen, closeParen, violations);
      }
      continue;
    }

    // Direct call: `<callee>(...)` or `<callee>?.(...)`
    const isOptionalCall =
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1].value === "?." &&
      tokens[i + 2]?.kind === "punct" &&
      tokens[i + 2].value === "(";
    const isDirectCall = tokens[i + 1]?.kind === "punct" && tokens[i + 1].value === "(";
    if (!isDirectCall && !isOptionalCall) continue;

    const prev = tokens[i - 1];
    const isMemberCall = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
    const isDeclaration = prev?.kind === "ident" && (prev.value === "function" || prev.value === "class" || prev.value === "get" || prev.value === "set");
    if (isMemberCall || isDeclaration) continue;

    const openParen = isOptionalCall ? i + 2 : i + 1;
    const closeParen = findMatchingClose(tokens, openParen, "(", ")");
    if (closeParen < 0) continue;

    // Skip method definitions like `execFile(...) { ... }`
    const afterClose = tokens[closeParen + 1];
    if (afterClose?.kind === "punct" && afterClose.value === "{") continue;

    if (forbiddenDirect.has(t.value)) {
      violations.push(`${file}:${t.line} uses shell-enabled subprocess syntax (${t.value})`);
      continue;
    }

    if (trackedDirect.has(t.value)) {
      checkTrackedCall(file, t.value, t.line, tokens, openParen, closeParen, violations);
    }
  }

  return violations;
}

function checkTrackedCall(file, callee, line, tokens, openParen, closeParen, violations) {
  const args = splitTopLevel(tokens, openParen + 1, closeParen);
  if (args.length === 0) return;

  const shellFlag = findShellFlagInArgs(args[1]);
  if (shellFlag) {
    violations.push(`${file}:${line} ${callee} uses shell command flag "${shellFlag}"`);
  }

  let optionsTokens = null;
  if (args.length >= 3) {
    optionsTokens = args[1]?.[0]?.kind === "punct" && args[1][0].value === "{" ? args[1] : args[2];
  } else if (args.length === 2 && args[1]?.[0]?.kind === "punct" && args[1][0].value === "{") {
    optionsTokens = args[1];
  }

  if (!optionsTokens) {
    violations.push(`${file}:${line} ${callee} is missing subprocess options with windowsHide: true`);
    return;
  }

  const check = inspectOptionsObject(optionsTokens);
  if (check.nonFalseShell || !check.windowsHideTrue) {
    violations.push(`${file}:${line} ${callee} ${check.reason}`);
  }
}
