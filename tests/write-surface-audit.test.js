"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { describe, it } = require("./harness");
const { scanProductionWrites } = require("../tools/write-surface-audit");

// Updating this digest is a review action, not a mechanical test repair. Run
// `node tools/write-surface-audit.js`, identify every changed site in the
// write-path matrix, then replace the digest and counts together. The review
// authorizing this candidate fingerprint is:
// docs/audits/release-3.0.8.md
const APPROVED = Object.freeze({
  "digest": "b9974222edae5825d2b870c0391c4bed9bc0566af69a75467c1d4f33006cfc3a",
  "count": 629,
  "by_surface": {
    "agent-ui-state": 40,
    "bridge-runtime": 95,
    "skill-runtime": 46,
    "generated-main": 162,
    "gated-build-source": 134,
    "domain-and-maintenance-tools": 135,
    "native-weaver-vendor": 15,
    "build-tooling": 2
  }
});

describe("production persistence-surface inventory", () => {
  const root = path.resolve(__dirname, "..");
  const audit = scanProductionWrites(root);

  it("has no persistence primitive outside a classified production surface", () => {
    assert.deepEqual(audit.unknown, []);
  });

  it("matches the reviewed write-surface fingerprint", () => {
    assert.equal(audit.digest, APPROVED.digest);
    assert.equal(audit.count, APPROVED.count);
    assert.deepEqual(audit.by_surface, APPROVED.by_surface);
  });
});
