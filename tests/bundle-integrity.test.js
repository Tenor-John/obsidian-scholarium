"use strict";
/**
 * Guards against the failure modes that a 36k-line hand-patched bundle is
 * prone to. These caught a real bug: a helper named `xr` silently overrode an
 * existing sRGB function of the same name, breaking theme contrast. `node
 * --check` cannot see that class of error.
 */
const { source, describe, it, assert } = require("./harness");
const { execFileSync } = require("child_process");
const path = require("path");
const ts = require("typescript");

describe("bundle integrity", () => {
  it("parses as valid JavaScript", () => {
    execFileSync(process.execPath, ["--check", path.join(__dirname, "..", "main.js")]);
  });

  it("has no duplicate top-level function declarations", () => {
    const seen = new Map();
    for (const m of source().matchAll(/^function\s+([A-Za-z_$][\w$]*)\s*\(/gm))
      seen.set(m[1], (seen.get(m[1]) || 0) + 1);
    const dup = [...seen].filter(([, n]) => n > 1).map(([n]) => n);
    assert.deepEq(dup, [], "duplicate declarations silently shadow each other");
  });

  it("has no duplicate top-level var declarations", () => {
    const seen = new Map();
    for (const m of source().matchAll(/^var\s+([A-Za-z_$][\w$]*)\s*=/gm))
      seen.set(m[1], (seen.get(m[1]) || 0) + 1);
    const dup = [...seen].filter(([, n]) => n > 1).map(([n]) => n);
    assert.deepEq(dup, [], "duplicate var declarations");
  });

  it("keeps every class method name unique within each class body", () => {
    const tree = ts.createSourceFile("main.js", source(), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    const dups = [];
    function inspect(node) {
      if (ts.isClassLike(node)) {
        const names = new Set();
        for (const member of node.members) {
          if (!ts.isMethodDeclaration(member) && !ts.isConstructorDeclaration(member)) continue;
          const name = ts.isConstructorDeclaration(member) ? "constructor"
            : ts.isComputedPropertyName(member.name) ? undefined : member.name.text;
          if (name === undefined) continue;
          const isStatic = member.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword);
          const key = isStatic ? `static ${name}` : name;
          if (names.has(key)) dups.push(`${node.name?.text || "(anonymous)" }.${key}`);
          names.add(key);
        }
      }
      ts.forEachChild(node, inspect);
    }
    inspect(tree);
    assert.deepEq(dups, [], "a duplicated method silently wins last");
  });

  it("declares the identifiers the newer features rely on", () => {
    for (const name of [
      "scholariumDeepSummarize",
      "schProfileList",
      "ScholariumDeepPrompt",
    ])
      assert.match(source(), new RegExp("(function|var)\\s+" + name + "\\b"), name);
  });
});
