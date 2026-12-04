'use strict';

/**
 * Validate model-returned `paper_conclusions` strictly against the current
 * round's bounded evidence packet (never falling back to the full index).
 *
 * Returns:
 * - verified: citations whose evidence_uid is in the packet and whose sample_id & locator match
 * - needsReview: citations in the packet with matching sample_id but mismatched locator (jump target strictly from index)
 * - rejected: citations outside the packet or with mismatched sample_id (never admitted as paper_conclusions)
 */
function validateQaCitations(rawConclusions, packetEvidences) {
    const packetMap = new Map();
    for (const ev of Array.isArray(packetEvidences) ? packetEvidences : []) {
        if (ev && ev.evidence_uid) packetMap.set(String(ev.evidence_uid), ev);
    }

    const verified = [];
    const needsReview = [];
    const rejected = [];

    for (const item of Array.isArray(rawConclusions) ? rawConclusions : []) {
        if (!item || typeof item !== 'object') continue;
        const uid = String(item.evidence_uid || '').trim();
        const claim = String(item.claim || '').trim();
        const modelSample = String(item.sample_id || '').trim();
        const modelLocator = String(item.locator || '').trim();

        const packetEv = uid ? packetMap.get(uid) : undefined;
        if (!packetEv) {
            rejected.push({
                claim,
                evidence_uid: uid,
                model_sample_id: modelSample,
                model_locator: modelLocator,
                reason: '不在本轮证据包',
            });
            continue;
        }

        const expectedSample = String(packetEv.sample_id || '').trim();
        if (modelSample && expectedSample && modelSample !== expectedSample) {
            rejected.push({
                claim,
                evidence_uid: uid,
                model_sample_id: modelSample,
                model_locator: modelLocator,
                expected_sample_id: expectedSample,
                reason: `样品编号不一致（模型返回 ${modelSample}，证据包为 ${expectedSample}）`,
            });
            continue;
        }

        const expectedLocator = String(packetEv.locator || '').trim();
        if (modelLocator && expectedLocator && modelLocator !== expectedLocator) {
            needsReview.push({
                claim,
                evidence_uid: uid,
                sample_id: expectedSample,
                locator: expectedLocator,
                model_locator: modelLocator,
                source_path: String(packetEv.source_path || ''),
                quote: String(packetEv.quote || ''),
                reason: `位置不一致（模型返回 ${modelLocator}，索引为 ${expectedLocator}）`,
            });
            continue;
        }

        verified.push({
            claim,
            evidence_uid: uid,
            sample_id: expectedSample,
            locator: expectedLocator,
            source_path: String(packetEv.source_path || ''),
            quote: String(packetEv.quote || ''),
        });
    }

    return { verified, needsReview, rejected };
}

module.exports = { validateQaCitations };
