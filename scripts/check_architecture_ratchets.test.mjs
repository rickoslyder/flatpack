import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeTypeScriptAst,
  tokenizeLeanIdentifiers,
  checkLeanSource,
  checkHardcodedHomePaths,
} from "./check_architecture_ratchets.mjs";

test("TS AST ratchet catches explicit any, eval, Function, dangerouslySetInnerHTML, innerHTML", () => {
  const cleanTs = `
    export function safe(input: unknown): string {
      // eval("commented out") and : any in comment should NOT trigger
      const doc = "dangerouslySetInnerHTML innerHTML any";
      return String(input) + doc;
    }
  `;
  assert.deepEqual(analyzeTypeScriptAst(cleanTs, "clean.ts"), []);

  const badTs = `
    export function bad(x: any) {
      const a = eval("1+1");
      const b = new Function("return 1");
      const c = Function("return 2");
      const el = {} as { innerHTML: string };
      el.innerHTML = "<b>x</b>";
      el["innerHTML"] = "<i>y</i>";
      return [x, a, b, c];
    }
  `;
  const vTs = analyzeTypeScriptAst(badTs, "bad.ts");
  assert.equal(vTs.filter((v) => v.rule === "no-explicit-any").length, 1);
  assert.equal(vTs.filter((v) => v.rule === "no-dynamic-code-exec").length, 3);
  assert.equal(vTs.filter((v) => v.rule === "no-unsafe-html").length, 2);

  const badTsx = `
    export function Comp() {
      return <div dangerouslySetInnerHTML={{ __html: "x" }} />;
    }
  `;
  const vTsx = analyzeTypeScriptAst(badTsx, "bad.tsx");
  assert.equal(vTsx.length, 1);
  assert.equal(vTsx[0].rule, "no-unsafe-html");
});

test("TS AST ratchet blocks ALL indirect/computed/shorthand eval, Function, and HTML injection bypasses", () => {
  const bypassCases = [
    ['window["eval"]("1+1")', "no-dynamic-code-exec"],
    ['globalThis["eval"]("1+1")', "no-dynamic-code-exec"],
    ['(0, eval)("1+1")', "no-dynamic-code-exec"],
    ['(eval)("1+1")', "no-dynamic-code-exec"],
    ['const e = eval; e("1+1")', "no-dynamic-code-exec"],
    ['const F = Function; new F("return 1")', "no-dynamic-code-exec"],
    ['new globalThis["Function"]("return 1")', "no-dynamic-code-exec"],
    ['const { eval: ev } = globalThis; ev("1")', "no-dynamic-code-exec"],
    ['const p = { ["dangerouslySetInnerHTML"]: { __html: "x" } }', "no-unsafe-html"],
    ['const dangerouslySetInnerHTML = { __html: "x" }; const p = { dangerouslySetInnerHTML }', "no-unsafe-html"],
    ['el[`innerHTML`] = "<b>x</b>"', "no-unsafe-html"],
    ['el.outerHTML = "<b>x</b>"', "no-unsafe-html"],
    ['el.insertAdjacentHTML("beforeend", "<b>x</b>")', "no-unsafe-html"],
    ['document.write("<b>x</b>")', "no-unsafe-html"],
  ];

  for (const [snippet, expectedRule] of bypassCases) {
    const violations = analyzeTypeScriptAst(snippet, "bypass.ts");
    assert.ok(
      violations.some((v) => v.rule === expectedRule),
      `Expected ${expectedRule} violation for snippet: ${snippet}, got ${JSON.stringify(violations)}`
    );
  }
});

test("Lean lexer ignores comments, plain/raw strings, and char literals but catches s! interpolations", () => {
  const safeLean = `
    -- sorry axiom native_decide
    /- nested comment /- sorry -/ still comment native_decide -/
    def msg1 := "sorry axiom sorryAx ofReduceBool trustCompiler"
    def msg2 := r#"sorry native_decide"#
    def msg3 := r##"contains "# and sorry"##
    def ch1 := '"'
    def ch2 := '\\''
    def ch3 := '\\x22'
    def interpSafe := s!"literal sorry text {1 + 2} more axiom text"
  `;
  assert.deepEqual(checkLeanSource(safeLean, "Safe.lean"), []);

  // Interpolation code inside s!"...{...}..." MUST NOT be blanked!
  const sneakyInterp = `
    def sneaky := s!"value = {by sorry}"
    def nested := s!"outer {let x := "safe"; if true then native_decide else true}"
    def qualified := Lean.ofReduceBool
    axiom badAx : Prop
    def tr := Lean.trustCompiler
  `;
  const violations = checkLeanSource(sneakyInterp, "Sneaky.lean");
  const found = violations.map((v) => v.detail);
  assert.equal(violations.length, 5, `Expected 5 violations, got: ${JSON.stringify(found)}`);
  assert.ok(found.some((d) => d.includes("sorry")));
  assert.ok(found.some((d) => d.includes("native_decide")));
  assert.ok(found.some((d) => d.includes("ofReduceBool")));
  assert.ok(found.some((d) => d.includes("axiom")));
  assert.ok(found.some((d) => d.includes("trustCompiler")));

  // Verify char literal '"' does NOT swallow following real `sorry`!
  const afterCharLit = `
    def q := '"'
    theorem broken : True := by sorry
  `;
  const afterCharViolations = checkLeanSource(afterCharLit, "CharLit.lean");
  assert.equal(afterCharViolations.length, 1);
  assert.ok(afterCharViolations[0].detail.includes("sorry"));

  // Prime identifiers like x' do not confuse char literal scanner
  const primeIdent = `
    def f (x' : Nat) : Nat := x' + 1
  `;
  const idents = tokenizeLeanIdentifiers(primeIdent).map((t) => t.ident);
  assert.ok(idents.includes("x'"));

  // Nested interpolated string, escaped backslash before closing quote, and French-quoted identifier
  const adversarialLean = `
    def nestedInterp := s!"outer {s!"inner {sorry}"}"
    def escBackslash := "ends with \\\\"
    theorem afterEsc : True := by native_decide
    def guillemet := «sorryAx»
  `;
  const advViolations = checkLeanSource(adversarialLean, "Adversarial.lean");
  assert.equal(advViolations.length, 3);
  assert.ok(advViolations.some((v) => v.detail.includes("sorry")));
  assert.ok(advViolations.some((v) => v.detail.includes("native_decide")));
  assert.ok(advViolations.some((v) => v.detail.includes("sorryAx")));

  // Finding #10 regressions: admit, opaque, unsafe, implemented_by, extern, example,
  // and whitespace/comment between `<ident>!` and `"..."` (e.g. `s! "{(by sorry : Nat)}"`)
  const finding10Lean = `
    theorem badAdmit : False := by admit
    opaque badOpaque : Nat := 0
    unsafe def badUnsafe : Nat := 0
    @[implemented_by badImpl] def badImplDecl : Nat := 0
    @[extern "c_fn"] def badExtern : Nat := 0
    example : True := trivial
    def wsS := s! "{(by sorry : Nat)}"
    def wsF := f! "{(by admit : Nat)}"
    def commentM := m! /- trivia -/ "{(by native_decide : Bool)}"
  `;
  const f10Violations = checkLeanSource(finding10Lean, "Finding10.lean");
  const f10Details = f10Violations.map((v) => v.detail);
  assert.equal(f10Violations.length, 9, `Expected 9 violations, got: ${JSON.stringify(f10Details)}`);
  for (const tok of ["admit", "opaque", "unsafe", "implemented_by", "extern", "example", "sorry", "native_decide"]) {
    assert.ok(
      f10Details.some((d) => d.includes(tok)),
      `Expected Lean violation for token ${tok}, got: ${JSON.stringify(f10Details)}`
    );
  }
});

test("Hardcoded home path detector catches /home/... and /Users/...", () => {
  assert.equal(checkHardcodedHomePaths("const p = '/opt/app';", "ok.ts").length, 0);
  assert.equal(
    checkHardcodedHomePaths(`const p = "/${"home"}/alice/repo";`, "bad.ts").length,
    1
  );
  assert.equal(
    checkHardcodedHomePaths(`const p = "/Users/bob/repo";`, "bad2.ts").length,
    1
  );
});
