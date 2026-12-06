"use strict";

/* Round-trip the current build through a Windows-style Git checkout. */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = path.join(__dirname, "..");
function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function git(args) {
  return execFileSync("git", args, { stdio: "pipe" });
}

test("[L1] core.autocrlf=true checkout preserves current candidate and embedded-runtime bytes", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "scholarium-autocrlf-"));
  const source = path.join(parent, "candidate-source");
  const clone = path.join(parent, "checkout");
  try {
    for (const name of [
      ".gitattributes", "main.js", "manifest.json", "styles.css",
      "tools/runtime-bootstrap.js",
    ]) {
      const target = path.join(source, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(root, name), target);
    }
    git(["-C", source, "init", "--quiet"]);
    git(["-C", source, "config", "user.name", "Scholarium Test Fixture"]);
    git(["-C", source, "config", "user.email", "scholarium-fixture@example.invalid"]);
    git(["-C", source, "add", "--all"]);
    git(["-C", source, "commit", "--quiet", "-m", "Temporary candidate fixture"]);
    git(["-c", "core.autocrlf=true", "clone", "--quiet", "--no-hardlinks", source, clone]);

    for (const name of ["main.js", "manifest.json", "styles.css"]) {
      const file = path.join(clone, name);
      assert.equal(sha256(file), sha256(path.join(root, name)), `${name} differs from the current candidate`);
    }
    assert.equal(fs.existsSync(path.join(clone, "ketcher.js")), false);
    assert.equal(fs.existsSync(path.join(clone, "ketcher.css")), false);
    const main = fs.readFileSync(path.join(clone, "main.js"), "utf8");
    assert.match(main, new RegExp(`source_sha256=${sha256(path.join(clone, "tools", "runtime-bootstrap.js"))}`));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
