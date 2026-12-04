'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { validateQaCitations } = require('../qa-citation-validator');

// 链接能打开，引用仍然无效：
// 本轮证据包只有 E-A (S2, [pWebClip-8][Results])；完整索引中另有 E-B (S3) 但不在本轮证据包中。
const PACKET_ONLY = [
    {
        evidence_uid: 'E-A',
        sample_id: 'S2',
        locator: '[pWebClip-8][Results]',
        source_path: 'literature/downloaded-pdfs/webclips/paper-a.md',
        quote: 'Au@CeO2 CSNSs exhibited visible-light photocatalytic H2 evolution.',
    },
];

test('QA citation grounding: rejects valid index ID E-B when absent from current round packet', () => {
    const res = validateQaCitations(
        [{ claim: 'S3 shows graphene support', evidence_uid: 'E-B', sample_id: 'S3', locator: '[pWebClip-8][Results]' }],
        PACKET_ONLY,
    );
    assert.strictEqual(res.verified.length, 0);
    assert.strictEqual(res.rejected.length, 1);
    assert.strictEqual(res.rejected[0].evidence_uid, 'E-B');
    assert.strictEqual(res.rejected[0].reason, '不在本轮证据包');
});

test('QA citation grounding: intercepts E-A when model mislabels sample_id as S3 instead of silently rewriting', () => {
    const res = validateQaCitations(
        [{ claim: 'S3 shows 20 nm shell', evidence_uid: 'E-A', sample_id: 'S3', locator: '[pWebClip-8][Results]' }],
        PACKET_ONLY,
    );
    assert.strictEqual(res.verified.length, 0);
    assert.strictEqual(res.rejected.length, 1);
    assert.match(res.rejected[0].reason, /样品编号不一致/);
    assert.strictEqual(res.rejected[0].model_sample_id, 'S3');
});

test('QA citation grounding: flags locator mismatch into needsReview while keeping index jump target', () => {
    const res = validateQaCitations(
        [{ claim: 'Au@CeO2 photocatalytic activity', evidence_uid: 'E-A', sample_id: 'S2', locator: '[p99][Conclusion]' }],
        PACKET_ONLY,
    );
    assert.strictEqual(res.verified.length, 0);
    assert.strictEqual(res.needsReview.length, 1);
    assert.strictEqual(res.needsReview[0].locator, '[pWebClip-8][Results]');
    assert.strictEqual(res.needsReview[0].source_path, 'literature/downloaded-pdfs/webclips/paper-a.md');
    assert.match(res.needsReview[0].reason, /位置不一致/);
});

test('QA citation grounding: accepts matching E-A + S2 + locator and populates fields from index', () => {
    const res = validateQaCitations(
        [{ claim: 'Au@CeO2 photocatalytic activity', evidence_uid: 'E-A', sample_id: 'S2', locator: '[pWebClip-8][Results]' }],
        PACKET_ONLY,
    );
    assert.strictEqual(res.verified.length, 1);
    assert.strictEqual(res.needsReview.length, 0);
    assert.strictEqual(res.rejected.length, 0);
    assert.strictEqual(res.verified[0].sample_id, 'S2');
    assert.strictEqual(res.verified[0].locator, '[pWebClip-8][Results]');
    assert.strictEqual(res.verified[0].source_path, 'literature/downloaded-pdfs/webclips/paper-a.md');
});

test('QA citation provenance vs semantic entailment: provenance check passes even when claim swaps photocatalysis to electrocatalysis', () => {
    // E-A quote only states visible-light photocatalytic H2 evolution, yet model claims electrocatalytic activity.
    // Provenance grounding passes because E-A/S2/locator all match; semantic entailment must be audited separately.
    const res = validateQaCitations(
        [{ claim: '该样品已证实具有电催化活性', evidence_uid: 'E-A', sample_id: 'S2', locator: '[pWebClip-8][Results]' }],
        PACKET_ONLY,
    );
    assert.strictEqual(res.verified.length, 1);
    assert.ok(!/electrocatal|电催化/i.test(res.verified[0].quote));
});
