#!/usr/bin/env node
/**
 * Architecture & Formal-Verification Ratchets Checker
 *
 * Uses:
 * 1. TypeScript Compiler API AST over packages/{core,ui,web,desktop}/src
 *    - 0 explicit `any`
 *    - 0 `eval(...)`, `Function(...)`, `dangerouslySetInnerHTML`, `innerHTML`
 * 2. Full Lean 4 lexer over formal/lean/** (excluding .lake)
 *    - Handles nested block comments, line comments, raw strings r#*"..."#*,
 *      char literals ('"', '\xNN', '\''), escapes, and recursive s!"...{...}..."
 *      WITHOUT blanking interpolated code!
 *    - Bans: sorry, axiom, native_decide, sorryAx, ofReduceBool, trustCompiler
 * 3. Repository hygiene & formal toolchain integrity
 *    - 0 hardcoded user home directory paths
 *    - Lean table export --check (zero drift from canonical-tables.ts)
 *    - Lean AxiomAudit verification (0 forbidden axioms/opaques)
 *    - TLA+ v1.7.4 JAR + SHA256 pin verification
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const EXCLUDED_DIRS = new Set([
  "node_modules",
  "dist",
  ".lake",
  "__pycache__",
  "states",
  "target",
  ".git",
  ".turbo",
  "coverage",
]);

const BANNED_LEAN_TOKENS = new Set([
  "sorry",
  "admit",
  "axiom",
  "opaque",
  "unsafe",
  "implemented_by",
  "extern",
  "example",
  "native_decide",
  "sorryAx",
  "ofReduceBool",
  "trustCompiler",
]);

const EXPECTED_TLA_SHA256 =
  "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

const HARDCODED_HOME_RE = new RegExp(`(?:/${"home"}/|/Users/)[A-Za-z0-9._-]+`);

/**
 * Walk a directory tree skipping excluded directories.
 */
function walkFiles(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, results);
    } else if (entry.isFile() && predicate(full)) {
      results.push(full);
    }
  }
  return results;
}

const DYNAMIC_EXEC_NAMES = new Set(["eval", "Function"]);
const UNSAFE_HTML_NAMES = new Set([
  "innerHTML",
  "outerHTML",
  "insertAdjacentHTML",
  "dangerouslySetInnerHTML",
]);

function extractStaticString(expr) {
  if (!expr) return null;
  let current = expr;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) {
    return current.text;
  }
  if (
    ts.isBinaryExpression(current) &&
    current.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const left = extractStaticString(current.left);
    const right = extractStaticString(current.right);
    if (left !== null && right !== null) {
      return left + right;
    }
  }
  return null;
}

function isInsideTypeOnlyNode(node) {
  let cur = node.parent;
  while (cur) {
    if (
      ts.isTypeNode(cur) ||
      ts.isInterfaceDeclaration(cur) ||
      ts.isTypeAliasDeclaration(cur) ||
      ts.isPropertySignature(cur) ||
      ts.isMethodSignature(cur)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function extractPropertyNameText(nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode)) return nameNode.text;
  if (ts.isStringLiteral(nameNode) || ts.isNoSubstitutionTemplateLiteral(nameNode)) {
    return nameNode.text;
  }
  if (ts.isComputedPropertyName(nameNode)) {
    return extractStaticString(nameNode.expression);
  }
  return null;
}

/**
 * Inspect TypeScript / TSX source via the official TypeScript Compiler API AST.
 * Returns an array of structured violation messages.
 */
export function analyzeTypeScriptAst(sourceText, filePath) {
  const isTsx = filePath.endsWith(".tsx");
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    isTsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );

  const violations = [];

  function report(node, rule, detail) {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile)
    );
    violations.push({
      file: filePath,
      line: line + 1,
      column: character + 1,
      rule,
      detail,
    });
  }

  function visit(node) {
    // 1. Explicit `any` keyword anywhere in TS/TSX AST
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      report(node, "no-explicit-any", "Explicit `any` type annotation is forbidden");
    }

    // 2. Any non-type identifier reference to `eval` or `Function`
    //    Catches: eval(...), Function(...), new Function(...), (0, eval)(...), (eval)(...),
    //    const e = eval, const F = Function, etc.
    if (ts.isIdentifier(node) && DYNAMIC_EXEC_NAMES.has(node.text)) {
      const parent = node.parent;
      const handledByParent =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isShorthandPropertyAssignment(parent) && parent.name === node) ||
        (ts.isJsxAttribute(parent) && parent.name === node) ||
        (ts.isBindingElement(parent) && (parent.propertyName === node || parent.name === node));

      if (!handledByParent && !isInsideTypeOnlyNode(node)) {
        report(
          node,
          "no-dynamic-code-exec",
          `Reference to \`${node.text}\` is forbidden`
        );
      }
    }

    // 3. Property accesses: .eval, .Function, .innerHTML, .outerHTML, .insertAdjacentHTML,
    //    .dangerouslySetInnerHTML, document.write / document.writeln
    if (ts.isPropertyAccessExpression(node)) {
      const prop = node.name.text;
      if (DYNAMIC_EXEC_NAMES.has(prop)) {
        report(node, "no-dynamic-code-exec", `Property access \`.${prop}\` is forbidden`);
      } else if (UNSAFE_HTML_NAMES.has(prop)) {
        report(node, "no-unsafe-html", `Property access \`.${prop}\` is forbidden`);
      } else if (
        (prop === "write" || prop === "writeln") &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "document"
      ) {
        report(node, "no-unsafe-html", `\`document.${prop}\` is forbidden`);
      }
    }

    // 4. Bracket / computed element accesses: obj["eval"], globalThis["Function"],
    //    el[`innerHTML`], el["outerHTML"], el["insertAdjacentHTML"], document["write"]
    if (ts.isElementAccessExpression(node)) {
      const key = extractStaticString(node.argumentExpression);
      if (key !== null) {
        if (DYNAMIC_EXEC_NAMES.has(key)) {
          report(node, "no-dynamic-code-exec", `Element access \`[${JSON.stringify(key)}]\` is forbidden`);
        } else if (UNSAFE_HTML_NAMES.has(key)) {
          report(node, "no-unsafe-html", `Element access \`[${JSON.stringify(key)}]\` is forbidden`);
        } else if (
          (key === "write" || key === "writeln") &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === "document"
        ) {
          report(node, "no-unsafe-html", `\`document[${JSON.stringify(key)}]\` is forbidden`);
        }
      }
    }

    // 5. `dangerouslySetInnerHTML` in JSX attributes, property assignments (including computed),
    //    and shorthand object properties (`{ dangerouslySetInnerHTML }`)
    if (ts.isJsxAttribute(node) && node.name.getText(sourceFile) === "dangerouslySetInnerHTML") {
      report(node, "no-unsafe-html", "`dangerouslySetInnerHTML` is forbidden");
    }
    if (ts.isPropertyAssignment(node)) {
      const propName = extractPropertyNameText(node.name);
      if (propName === "dangerouslySetInnerHTML") {
        report(node, "no-unsafe-html", "`dangerouslySetInnerHTML` property is forbidden");
      }
    }
    if (ts.isShorthandPropertyAssignment(node)) {
      const propName = node.name.text;
      if (propName === "dangerouslySetInnerHTML") {
        report(node, "no-unsafe-html", "Shorthand `dangerouslySetInnerHTML` property is forbidden");
      } else if (DYNAMIC_EXEC_NAMES.has(propName)) {
        report(node, "no-dynamic-code-exec", `Shorthand \`${propName}\` property is forbidden`);
      }
    }

    // 6. Destructuring bindings: `const { eval: e } = globalThis`, `const { dangerouslySetInnerHTML } = p`
    if (ts.isBindingElement(node)) {
      const key = node.propertyName
        ? extractPropertyNameText(node.propertyName)
        : ts.isIdentifier(node.name)
        ? node.name.text
        : null;
      if (key !== null) {
        if (DYNAMIC_EXEC_NAMES.has(key)) {
          report(node, "no-dynamic-code-exec", `Destructuring \`${key}\` is forbidden`);
        } else if (UNSAFE_HTML_NAMES.has(key)) {
          report(node, "no-unsafe-html", `Destructuring \`${key}\` is forbidden`);
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return violations;
}

/**
 * Check if a character is valid at the start of a Lean 4 identifier.
 */
function isLeanIdentStart(ch) {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_"
  );
}

/**
 * Check if a character can continue a Lean 4 identifier.
 */
function isLeanIdentContinue(ch) {
  return (
    isLeanIdentStart(ch) ||
    (ch >= "0" && ch <= "9") ||
    ch === "'" ||
    ch === "?" ||
    ch === "!"
  );
}

/**
 * Full Lean 4 lexical scanner returning every code-level identifier token
 * with 1-based line numbers.
 *
 * Correctly handles:
 * - Nested block comments `/- ... /- ... -/ ... -/`
 * - Line comments `-- ...`
 * - Raw string literals `r#"..."#`, `r##"..."##`, `r"..."`
 * - Standard string literals `"..."` with `\"`, `\\`, `\xNN`, `\uNNNN`
 * - Recursive interpolated strings `s!"...{expr}..."` WITHOUT blanking `{expr}`!
 * - Char literals `'a'`, `'"'`, `'\''`, `'\x41'`, `'\u0041'`
 */
export function tokenizeLeanIdentifiers(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;

  function advance(count = 1) {
    for (let k = 0; k < count && i < len; k++) {
      if (source[i] === "\n") line++;
      i++;
    }
  }

  function skipBlockComment() {
    // Assumes source[i..i+1] === "/-"
    advance(2);
    let depth = 1;
    while (i < len && depth > 0) {
      if (source[i] === "/" && source[i + 1] === "-") {
        depth++;
        advance(2);
      } else if (source[i] === "-" && source[i + 1] === "/") {
        depth--;
        advance(2);
      } else {
        advance(1);
      }
    }
  }

  function skipLineComment() {
    while (i < len && source[i] !== "\n") {
      advance(1);
    }
  }

  function skipRawString() {
    // Assumes source[i] === 'r' followed by k >= 0 '#' and then '"'
    advance(1); // skip 'r'
    let hashes = 0;
    while (i < len && source[i] === "#") {
      hashes++;
      advance(1);
    }
    if (source[i] !== '"') return;
    advance(1); // skip opening '"'
    const closing = '"' + "#".repeat(hashes);
    while (i < len) {
      if (source.startsWith(closing, i)) {
        advance(closing.length);
        return;
      }
      advance(1);
    }
  }

  function skipPlainString() {
    // Assumes source[i] === '"'
    advance(1);
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        advance(2);
        continue;
      }
      if (ch === '"') {
        advance(1);
        return;
      }
      advance(1);
    }
  }

  function scanInterpolatedStringFromQuote() {
    // Assumes source[i] === '"'
    advance(1);
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        // Handles \", \\, \{, \xNN, \uNNNN
        advance(2);
        continue;
      }
      if (ch === '"') {
        advance(1);
        return;
      }
      if (ch === "{") {
        // Real Lean code inside interpolation — scan recursively until matching '}'!
        advance(1);
        scanCodeUntilClosingBrace();
        continue;
      }
      advance(1);
    }
  }

  /**
   * Peek past whitespace, line comments, and nested block comments starting at `pos`
   * to see if the next non-trivia token is `"`. Returns the index of `"` or -1.
   */
  function peekQuoteAfterTrivia(pos) {
    let j = pos;
    while (j < len) {
      const c = source[j];
      if (c === " " || c === "\t" || c === "\r" || c === "\n") {
        j++;
        continue;
      }
      if (c === "-" && source[j + 1] === "-") {
        while (j < len && source[j] !== "\n") j++;
        continue;
      }
      if (c === "/" && source[j + 1] === "-") {
        j += 2;
        let depth = 1;
        while (j < len && depth > 0) {
          if (source[j] === "/" && source[j + 1] === "-") {
            depth++;
            j += 2;
          } else if (source[j] === "-" && source[j + 1] === "/") {
            depth--;
            j += 2;
          } else {
            j++;
          }
        }
        continue;
      }
      return c === '"' ? j : -1;
    }
    return -1;
  }

  function trySkipCharLiteral() {
    // Assumes source[i] === "'"
    if (i + 2 >= len) return false;
    if (source[i + 1] === "\\") {
      // Escaped char literal: '\n', '\'', '\"', '\xNN', '\uNNNN'
      let j = i + 2;
      if (j >= len) return false;
      if (source[j] === "x") {
        j += 3; // \xNN
      } else if (source[j] === "u") {
        j += 5; // \uNNNN
      } else {
        j += 1;
      }
      if (j < len && source[j] === "'") {
        advance(j - i + 1);
        return true;
      }
      return false;
    }
    // Single-character literal like 'a' or '"'
    if (source[i + 1] !== "\n" && source[i + 1] !== "'" && source[i + 2] === "'") {
      advance(3);
      return true;
    }
    return false;
  }

  function isRawStringStart() {
    if (source[i] !== "r") return false;
    // Must not be part of a longer identifier (caller checks ident boundary)
    let j = i + 1;
    while (j < len && source[j] === "#") j++;
    return j < len && source[j] === '"';
  }

  function scanCodeUntilClosingBrace() {
    let braceDepth = 1;
    while (i < len && braceDepth > 0) {
      const ch = source[i];

      if (ch === "{") {
        braceDepth++;
        advance(1);
        continue;
      }
      if (ch === "}") {
        braceDepth--;
        advance(1);
        continue;
      }

      if (scanOneCodeUnit()) {
        continue;
      }
      advance(1);
    }
  }

  function scanOneCodeUnit() {
    const ch = source[i];

    // Block comment (nested)
    if (ch === "/" && source[i + 1] === "-") {
      skipBlockComment();
      return true;
    }

    // Line comment
    if (ch === "-" && source[i + 1] === "-") {
      skipLineComment();
      return true;
    }

    // French-quoted Lean 4 escaped identifier «...»
    if (ch === "«") {
      const startLine = line;
      advance(1);
      const start = i;
      while (i < len && source[i] !== "»") {
        advance(1);
      }
      const ident = source.slice(start, i);
      if (source[i] === "»") advance(1);
      if (ident.length > 0) {
        tokens.push({ ident, line: startLine });
      }
      return true;
    }

    // Raw string r#*"..."#*
    if (isRawStringStart()) {
      skipRawString();
      return true;
    }

    // Plain string literal "..."
    if (ch === '"') {
      skipPlainString();
      return true;
    }

    // Character literal '...'
    if (ch === "'" && trySkipCharLiteral()) {
      return true;
    }

    // Identifier token (also detects interpolated strings `<ident>! "..."` with optional whitespace/comments!)
    if (isLeanIdentStart(ch)) {
      const start = i;
      const startLine = line;
      advance(1);
      while (i < len && isLeanIdentContinue(source[i])) {
        advance(1);
      }
      const ident = source.slice(start, i);
      if (ident.endsWith("!")) {
        const quoteIdx = peekQuoteAfterTrivia(i);
        if (quoteIdx !== -1) {
          advance(quoteIdx - i);
          scanInterpolatedStringFromQuote();
          return true;
        }
      }
      tokens.push({ ident, line: startLine });
      return true;
    }

    return false;
  }

  while (i < len) {
    if (!scanOneCodeUnit()) {
      advance(1);
    }
  }

  return tokens;
}

/**
 * Audit a single Lean 4 source string for banned axiom/escape-hatch tokens.
 */
export function checkLeanSource(source, filePath) {
  const violations = [];
  const tokens = tokenizeLeanIdentifiers(source);

  for (const tok of tokens) {
    if (BANNED_LEAN_TOKENS.has(tok.ident)) {
      violations.push({
        file: filePath,
        line: tok.line,
        column: 1,
        rule: "lean-no-escape-hatch",
        detail: `Forbidden Lean token \`${tok.ident}\` found in code`,
      });
    }
  }

  return violations;
}

/**
 * Scan text for hardcoded user home directory paths.
 */
export function checkHardcodedHomePaths(source, filePath) {
  const violations = [];
  const lines = source.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const match = lines[idx].match(HARDCODED_HOME_RE);
    if (match) {
      violations.push({
        file: filePath,
        line: idx + 1,
        column: (match.index ?? 0) + 1,
        rule: "no-hardcoded-home-path",
        detail: `Hardcoded home path "${match[0]}" is forbidden`,
      });
    }
  }
  return violations;
}

function runAllChecks() {
  const violations = [];
  const skipExternal = process.argv.includes("--skip-external");

  // 1. TypeScript AST checks over packages/{core,ui,web,desktop}/src
  const tsRoots = [
    path.join(REPO_ROOT, "packages/core/src"),
    path.join(REPO_ROOT, "packages/ui/src"),
    path.join(REPO_ROOT, "packages/web/src"),
    path.join(REPO_ROOT, "packages/desktop/src"),
  ];

  let tsFileCount = 0;
  for (const root of tsRoots) {
    const files = walkFiles(root, (f) => f.endsWith(".ts") || f.endsWith(".tsx"));
    for (const file of files) {
      tsFileCount++;
      const text = fs.readFileSync(file, "utf8");
      const rel = path.relative(REPO_ROOT, file);
      violations.push(...analyzeTypeScriptAst(text, rel));
      violations.push(...checkHardcodedHomePaths(text, rel));
    }
  }

  // 2. Hardcoded home path check across scripts/, formal/, .github/
  const hygieneDirs = [
    path.join(REPO_ROOT, "scripts"),
    path.join(REPO_ROOT, "formal"),
    path.join(REPO_ROOT, ".github"),
  ];
  for (const dir of hygieneDirs) {
    const files = walkFiles(dir, (f) =>
      /\.(mjs|js|ts|py|lean|tla|cfg|yml|yaml)$/.test(f)
    );
    for (const file of files) {
      const rel = path.relative(REPO_ROOT, file);
      // Allow self-test fixtures explicitly testing home-path detection
      if (rel === "scripts/check_architecture_ratchets.test.mjs") continue;
      const text = fs.readFileSync(file, "utf8");
      violations.push(...checkHardcodedHomePaths(text, rel));
    }
  }

  // 3. Lean 4 lexical scan across formal/lean/**
  const leanFiles = walkFiles(path.join(REPO_ROOT, "formal/lean"), (f) =>
    f.endsWith(".lean")
  );
  for (const file of leanFiles) {
    const rel = path.relative(REPO_ROOT, file);
    const text = fs.readFileSync(file, "utf8");
    violations.push(...checkLeanSource(text, rel));
  }

  // 4. Verify TLA+ v1.7.4 SHA256 pin in scripts/run_tla.py and .github/workflows/ci.yml
  const runTlaPath = path.join(REPO_ROOT, "scripts/run_tla.py");
  if (!fs.existsSync(runTlaPath)) {
    violations.push({
      file: "scripts/run_tla.py",
      line: 1,
      column: 1,
      rule: "tla-pin",
      detail: "Missing scripts/run_tla.py",
    });
  } else {
    const runTlaText = fs.readFileSync(runTlaPath, "utf8");
    if (
      !runTlaText.includes("tla2tools-v1.7.4.jar") ||
      !runTlaText.includes(EXPECTED_TLA_SHA256)
    ) {
      violations.push({
        file: "scripts/run_tla.py",
        line: 1,
        column: 1,
        rule: "tla-pin",
        detail: "scripts/run_tla.py must pin tla2tools-v1.7.4.jar and its exact SHA256",
      });
    }
  }

  const ciPath = path.join(REPO_ROOT, ".github/workflows/ci.yml");
  if (fs.existsSync(ciPath)) {
    const ciText = fs.readFileSync(ciPath, "utf8");
    if (!ciText.includes("v1.7.4") || !ciText.includes(EXPECTED_TLA_SHA256)) {
      violations.push({
        file: ".github/workflows/ci.yml",
        line: 1,
        column: 1,
        rule: "tla-pin",
        detail: ".github/workflows/ci.yml must pin TLA+ v1.7.4 and its exact SHA256",
      });
    }
  }

  // 5. External formal verification gates: Lean export --check & AxiomAudit
  if (!skipExternal) {
    try {
      execFileSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts/export_state_tables.mjs"), "--check"],
        { cwd: REPO_ROOT, stdio: "pipe" }
      );
    } catch (err) {
      violations.push({
        file: "formal/lean/FlatpackTables/Generated.lean",
        line: 1,
        column: 1,
        rule: "lean-table-drift",
        detail: `Lean table export --check failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    try {
      execFileSync("lake", ["env", "lean", "AxiomAudit.lean"], {
        cwd: path.join(REPO_ROOT, "formal/lean"),
        stdio: "pipe",
      });
    } catch (err) {
      violations.push({
        file: "formal/lean/AxiomAudit.lean",
        line: 1,
        column: 1,
        rule: "lean-axiom-audit",
        detail: `Lean AxiomAudit failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (violations.length > 0) {
    console.error(`Architecture ratchets FAILED (${violations.length} violation(s)):`);
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line}:${v.column} [${v.rule}] ${v.detail}`);
    }
    process.exit(1);
  }

  console.log(
    `Architecture ratchets PASSED: ${tsFileCount} TS/TSX files (AST), ${leanFiles.length} Lean files (lexer), 0 hardcoded home paths, TLA+ v1.7.4 pin OK` +
      (skipExternal ? " (external gates skipped)." : ", Lean export --check & AxiomAudit OK.")
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  runAllChecks();
}
