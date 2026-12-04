'use strict';

function pdfPageFromLocator(locator) {
    const match = /\[p(\d+)\]/ig;
    const pages = new Set(Array.from(String(locator || '').matchAll(match), (hit) => Number(hit[1])));
    const page = pages.size === 1 ? [...pages][0] : null;
    return typeof page === 'number' && Number.isSafeInteger(page) && page > 0 ? page : null;
}

function normalizePath(path) {
    return String(path || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function buildPdfCatalog(files, evidences, papers) {
    const byPath = new Map();
    for (const file of files) {
        if (file.extension.toLowerCase() === 'pdf') {
            byPath.set(file.path, { path: file.path, name: file.name, titles: new Set(), evidence: [] });
        }
    }
    for (const paper of Object.values(papers)) {
        for (const run of Object.values(paper.runs)) {
            const pdf = byPath.get(normalizePath(run.source_path));
            if (pdf) {
                if (paper.title) pdf.titles.add(paper.title);
                if (paper.doi) pdf.titles.add(paper.doi);
            }
        }
    }
    for (const item of evidences) byPath.get(normalizePath(item.source_path))?.evidence.push(item);
    return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function searchEvidence(data, question, runId = 'all', limit = 18) {
    const normalize = (value) => String(value || '').normalize('NFKC').toLowerCase();
    const tokens = normalize(question).match(/[a-z0-9][a-z0-9@_./+−-]+|[\u3400-\u9fff]+/g) || [];
    const stop = new Set(['what', 'which', 'does', 'have', 'the', 'and', 'for', 'with', 'about', 'evidence', 'current', 'show', '有没有', '有哪些', '当前库', '请问']);
    const terms = [...new Set(tokens.flatMap((word) => {
        if (!/^[\u3400-\u9fff]+$/.test(word)) return [word.replace(/[.\/-]+$/, '')];
        return word.length <= 3 ? [word] : Array.from({ length: word.length - 2 }, (_, i) => word.slice(i, i + 3));
    }).filter((t) => t.length >= 2 && !stop.has(t)))];
    return data.evidences
        .filter((item) => runId === 'all' || item.run_id === runId)
        .map((item) => {
            const sample = item.sample_key ? data.samples[item.sample_key] : undefined;
            const paper = data.papers[item.paper_key];
            const title = normalize([sample?.label, ...(sample?.aliases || []), paper?.doi, paper?.title].join(' '));
            const text = normalize([sample?.architecture_type, item.claim, item.quote].join(' '));
            return { item, score: terms.reduce((score, term) => score + (title.includes(term) ? 3 : text.includes(term) ? 1 : 0), 0) };
        })
        .filter(({ score }) => score > 0)
        .sort((a, b) => b.score - a.score || a.item.evidence_uid.localeCompare(b.item.evidence_uid))
        .slice(0, limit)
        .map(({ item }) => item);
}

module.exports = { pdfPageFromLocator, buildPdfCatalog, searchEvidence };
