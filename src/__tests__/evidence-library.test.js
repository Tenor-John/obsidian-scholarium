'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildPdfCatalog, pdfPageFromLocator, searchEvidence } = require('../evidence-library');

test('Vault catalog opens independently of the indexed corpus and keeps same-name PDFs separate', () => {
    const files = [
        { path: 'Papers/a.pdf', name: 'a.pdf', extension: 'pdf' },
        { path: 'Other/a.pdf', name: 'a.pdf', extension: 'PDF' },
        { path: 'Other/external.pdf', name: 'external.pdf', extension: 'pdf' },
        { path: 'Papers/clip.md', name: 'clip.md', extension: 'md' },
    ];
    const evidence = [
        { source_path: 'Papers\\a.pdf', locator: '[p3]' },
        { source_path: 'Other/a.pdf', locator: '[p7]' },
        { source_path: 'Missing/a.pdf', locator: '[p1]' },
    ];
    const catalog = buildPdfCatalog(files, evidence, { p: { title: 'Study', doi: '10.1/a', runs: { r: { source_path: 'Papers/a.pdf' } } } });
    assert.equal(catalog.length, 3);
    assert.deepEqual(catalog.map((row) => [row.path, row.evidence.map((ev) => pdfPageFromLocator(ev.locator))]), [
        ['Other/a.pdf', [7]], ['Other/external.pdf', []], ['Papers/a.pdf', [3]],
    ]);
    assert.deepEqual([...catalog[2].titles], ['Study', '10.1/a']);
    assert.equal(buildPdfCatalog(files, [], {}).length, 3);
});

test('PDF page targeting requires one unambiguous positive page', () => {
    assert.equal(pdfPageFromLocator('[p12][Results]'), 12);
    for (const locator of ['', '[p0]', '[p3]–[p5]', '[pWebClip-3]', '[p9007199254740993]']) {
        assert.equal(pdfPageFromLocator(locator), null);
    }
});

test('QA uses the question and batch, and does not fall back to unrelated demo data', () => {
    const data = {
        papers: { au: { title: 'Au@CeO2' }, ni: { title: 'NiFe electrocatalysts', doi: '10.1234/nife' } },
        samples: { s1: { label: 'Au@CeO2', architecture_type: 'core-shell' }, s2: { label: 'NiFe' } },
        evidences: [
            { evidence_uid: 'a', paper_key: 'au', sample_key: 's1', run_id: 'old', claim: 'Visible light' },
            { evidence_uid: 'b', paper_key: 'ni', sample_key: 's2', run_id: 'new', claim: '电催化活性提升' },
            { evidence_uid: 'c', paper_key: 'ni', sample_key: 's2', run_id: 'old', claim: '电催化活性提升' },
        ],
    };
    assert.deepEqual(searchEvidence(data, 'NiFe 的电催化活性如何？', 'new').map((e) => e.evidence_uid), ['b']);
    assert.deepEqual(searchEvidence(data, '10.1234/nife').map((e) => e.evidence_uid), ['b', 'c']);
    assert.deepEqual(searchEvidence(data, 'Au@CeO2', 'new'), []);
    assert.deepEqual(searchEvidence(data, 'What about zebrafish?'), []);
});
