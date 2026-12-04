// idea-relations.ts — 想法网络（idea-relations-1，首版）的 Obsidian 侧薄封装。
//
// 存储约定与 tools/idea-relations.js 完全同源（详见该文件头注释），核心纪律：
//   1. 已确认关系以 Markdown 为准，写在发起笔记 frontmatter 的 `related:` 里，
//      YAML 块列表 + 单行 JSON 对象项（`- {"target_uid": ...}`）。这是 Bridge
//      解析器与 Obsidian parseYaml 双方都能完整往返的唯一写法。
//   2. 持久引用一律用 uid（UUIDv7）；display_id（EXP-014）只是显示层。
//   3. 反向关系由索引生成，绝不双写；重复确认同一 (target_uid, relation) 只保存一次。
//   4. 候选与确认状态分开：候选只存在于索引层，「忽略」写入 related_dismissed。

import { App, TFile, parseYaml } from 'obsidian';

export const RELATIONS = [
    'applies_to', 'supports', 'contradicts', 'depends_on',
    'derives_from', 'refines', 'relates',
] as const;
export type RelationType = typeof RELATIONS[number];

export const RELATION_LABELS: Record<RelationType, string> = {
    applies_to: '应用于',
    supports: '支撑',
    contradicts: '反驳',
    depends_on: '依赖',
    derives_from: '衍生自',
    refines: '细化',
    relates: '关联',
};

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

/** 实体编号（显示层）。覆盖 schema 全部前缀，兼容 EXP-007-B 这类分支号。 */
export const DISPLAY_ID_RE = /\b(PRJ|Q|HYP|PAPER|EVD|EXP|IDEA|DEC|LES)-(\d{3,})(?:-([A-Z]))?\b/g;
const WIKILINK_RE = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;

const KNOWN_TYPES = new Set([
    'project', 'question', 'hypothesis', 'paper', 'evidence',
    'experiment', 'idea', 'decision', 'lesson',
]);

export interface ConfirmedRelation {
    target_uid: string;
    relation: RelationType;
    note: string;
    evidence: string;
    confirmed_by: 'user';
    confirmed_at: string;
}

export interface DismissedRelation {
    target_uid: string;
    relation: RelationType | '';
    dismissed_at: string;
}

/* ------------------------------------------------------------------ */
/* 关系记录：规范化、去重、序列化                                        */
/* ------------------------------------------------------------------ */

function isRelation(value: unknown): value is RelationType {
    return typeof value === 'string' && (RELATIONS as readonly string[]).includes(value);
}

export function normalizeRelation(raw: unknown): ConfirmedRelation | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    const targetUid = String(r.target_uid || '').trim();
    if (!UUID_V7.test(targetUid)) return null;
    const relation = isRelation(r.relation) ? r.relation : 'relates';
    return {
        target_uid: targetUid,
        relation,
        note: String(r.note || '').trim(),
        evidence: String(r.evidence || '').trim(),
        confirmed_by: 'user', // 关系只能由人确认
        confirmed_at: ISO.test(String(r.confirmed_at || '')) ? String(r.confirmed_at) : '',
    };
}

export function parseRelated(fm: Record<string, unknown>): { confirmed: ConfirmedRelation[]; dismissed: DismissedRelation[] } {
    const confirmed: ConfirmedRelation[] = [];
    for (const raw of Array.isArray(fm.related) ? fm.related : []) {
        const rel = normalizeRelation(raw);
        if (rel) confirmed.push(rel);
    }
    const dismissed: DismissedRelation[] = [];
    for (const raw of Array.isArray(fm.related_dismissed) ? fm.related_dismissed : []) {
        if (!raw || typeof raw !== 'object') continue;
        const d = raw as Record<string, unknown>;
        const targetUid = String(d.target_uid || '').trim();
        if (!UUID_V7.test(targetUid)) continue;
        dismissed.push({
            target_uid: targetUid,
            relation: isRelation(d.relation) ? d.relation : '',
            dismissed_at: ISO.test(String(d.dismissed_at || '')) ? String(d.dismissed_at) : '',
        });
    }
    return { confirmed, dismissed };
}

/**
 * 写入一条已确认关系（幂等）。同一 (target_uid, relation) 重复确认只保存
 * 一次；同一 target 的更具体类型优先于 relates。返回新的 related 数组。
 */
export function upsertRelation(related: ConfirmedRelation[], rel: ConfirmedRelation): ConfirmedRelation[] {
    const next = Array.isArray(related) ? related.slice() : [];
    const idx = next.findIndex((r) => r.target_uid === rel.target_uid && r.relation === rel.relation);
    if (idx >= 0) {
        const merged = { ...next[idx]! };
        if (rel.note && !merged.note) merged.note = rel.note;
        if (rel.evidence && !merged.evidence) merged.evidence = rel.evidence;
        if (rel.confirmed_at) merged.confirmed_at = rel.confirmed_at;
        next[idx] = merged;
        return next;
    }
    const sameTarget = next.findIndex((r) => r.target_uid === rel.target_uid);
    if (sameTarget >= 0 && next[sameTarget]!.relation === 'relates' && rel.relation !== 'relates') {
        next[sameTarget] = rel; // 兜底类型升级
        return next;
    }
    next.push(rel);
    return next;
}

export function dismissRelation(dismissed: DismissedRelation[], entry: DismissedRelation): DismissedRelation[] {
    const next = Array.isArray(dismissed) ? dismissed.slice() : [];
    if (!next.some((d) => d.target_uid === entry.target_uid && d.relation === entry.relation)) next.push(entry);
    return next;
}

/**
 * 把关系数组写成 YAML 块列表 + 单行 JSON 对象项（唯一的双向兼容写法）。
 * 与 tools/idea-relations.js 的 emitRelatedLines 逐字节一致。
 */
export function emitRelatedLines(key: string, relations: ReadonlyArray<unknown>): string[] {
    if (!relations.length) return [key + ': []'];
    return [key + ':', ...relations.map((r) => '  - ' + JSON.stringify(r))];
}

/* ------------------------------------------------------------------ */
/* frontmatter 读写（Bridge 兼容约定）                                   */
/* ------------------------------------------------------------------ */

function splitFrontmatterText(text: string): { fm: string; body: string } {
    const hit = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
    return hit ? { fm: hit[1]!, body: text.slice(hit[0].length) } : { fm: '', body: text };
}

/** 与 tools/schema-objects.js 的 emit() 相同的序列化规则。 */
function emitFmValue(key: string, value: unknown, indent = ''): string {
    if (Array.isArray(value)) {
        if (!value.length) return indent + key + ': []';
        return [indent + key + ':', ...value.map((v) =>
            indent + '  - ' + (v && typeof v === 'object' ? JSON.stringify(v) : JSON.stringify(String(v))),
        )].join('\n');
    }
    if (value && typeof value === 'object') {
        return [indent + key + ':', ...Object.entries(value as Record<string, unknown>).map(([k, v]) => emitFmValue(k, v, indent + '  '))].join('\n');
    }
    if (typeof value === 'boolean' || typeof value === 'number') return indent + key + ': ' + value;
    return indent + key + ': ' + JSON.stringify(String(value));
}

const FM_HEAD_KEYS = ['uid', 'display_id', 'schema_version', 'type', 'created_at', 'updated_at'];

/** 以 Bridge 兼容约定重写整份 frontmatter（related 必为单行 JSON 对象项）。 */
function serializeFrontmatter(fm: Record<string, unknown>, body: string): string {
    const keys = [
        ...FM_HEAD_KEYS.filter((k) => fm[k] !== undefined),
        ...Object.keys(fm).filter((k) => !FM_HEAD_KEYS.includes(k)),
    ];
    const lines = keys.map((k) => emitFmValue(k, fm[k]));
    return '---\n' + lines.join('\n') + '\n---\n' + body;
}

/* ------------------------------------------------------------------ */
/* 写入：带"未被修改"内容守卫的单文件关系写入                             */
/* ------------------------------------------------------------------ */

export interface RelationWrite {
    target_uid: string;
    relation: RelationType;
    note?: string;
    evidence?: string;
    dismiss?: boolean;
}

/**
 * 向发起笔记写入一条已确认关系（或一条忽略记录）。
 * opts.expectedContent 是调用方刚渲染过的文件内容：写入时若磁盘内容已变
 * （Obsidian 里手动编辑、或另一条保存路径写入），宁可报错也不覆盖。
 */
export async function writeRelationToNote(app: App, file: TFile, rel: RelationWrite, opts: { expectedContent?: string } = {}): Promise<void> {
    let failure: Error | null = null;
    await app.vault.process(file, (content) => {
        failure = null;
        if (opts.expectedContent !== undefined && content !== opts.expectedContent) {
            failure = new Error('笔记在确认期间被修改，未写入关系：' + file.path);
            return content;
        }
        const { fm: fmText, body } = splitFrontmatterText(content);
        const object = (parseYaml(fmText) || {}) as Record<string, unknown>;
        if (!object.type) {
            failure = new Error('目标文件没有 frontmatter：' + file.path);
            return content;
        }
        const now = new Date().toISOString();
        if (rel.dismiss) {
            const { dismissed } = parseRelated(object);
            object.related_dismissed = dismissRelation(dismissed, {
                target_uid: rel.target_uid,
                relation: rel.relation,
                dismissed_at: now,
            });
        } else {
            const full = normalizeRelation({ ...rel, confirmed_at: now });
            if (!full) { failure = new Error('关系缺少合法 target_uid'); return content; }
            if (!full.note) { failure = new Error('确认理由（note）必填——没有为什么的关系不入库'); return content; }
            if (!full.evidence) { failure = new Error('出处（evidence）必填——确认时必须留下依据原文'); return content; }
            const { confirmed } = parseRelated(object);
            object.related = upsertRelation(confirmed, full);
        }
        object.updated_at = now;
        return serializeFrontmatter(object, body);
    });
    if (failure) throw failure;
}

/* ------------------------------------------------------------------ */
/* 索引：双目录扫描 + 显式关系 + 候选 + 断链（Obsidian vault API 版）     */
/* ------------------------------------------------------------------ */

export interface IdeaIndexNode {
    key: string;            // uid（合法 UUIDv7）或 vault 相对路径（legacy）
    uid: string | null;
    displayId: string;
    type: string;
    title: string;
    path: string;
    legacy: boolean;
    body: string;
}

export interface ConfirmedEdge extends ConfirmedRelation { source: string; target: string | null }
export interface CandidateEdge {
    source: string;
    displayId: string;
    relation: RelationType;
    evidence: string;
    origin: 'mention' | 'wikilink';
    status: 'ready' | 'ambiguous' | 'unresolved';
    targetKey?: string;
    targetUid?: string;
    targetKeys?: string[];
}
export interface UntypedEdge {
    source: string; displayId: string; targetKey: string | null;
    ambiguous: boolean; raw: string; kind: 'relatedExp';
}
export interface BrokenEdge extends ConfirmedRelation { source: string; target: null; sourcePath: string }

export interface IdeaIndex {
    generated_at: string;
    nodes: IdeaIndexNode[];
    edges: {
        confirmed: ConfirmedEdge[];
        candidates: CandidateEdge[];
        untyped: UntypedEdge[];
        broken: BrokenEdge[];
    };
    warnings: string[];
    stats: Record<string, number>;
}

/** 从文件名或 frontmatter 提取显示编号（分支后缀 EXP-014-R 同样接受）。 */
function displayIdOf(object: Record<string, unknown>, basename: string): string {
    const fromFm = String(object.display_id || object.id || '');
    if (/^(PRJ|Q|HYP|PAPER|EVD|EXP|IDEA|DEC|LES)-\d+(?:-[A-Z])?$/i.test(fromFm)) return fromFm.toUpperCase();
    const m = /\b(IDEA|EXP|HYP|Q|PAPER|DEC|PRJ|EVD|LES)-\d{3,}(?:-[A-Z])?\b/i.exec(basename);
    return m ? m[0].toUpperCase() : basename;
}

/** 旧列表字段的宽容读取：块列表 / flow 数组字符串 / 单字符串。 */
function asStringList(value: unknown): string[] {
    if (Array.isArray(value)) return value.map(String);
    const text = String(value || '').trim();
    if (!text) return [];
    if (text.startsWith('[') && text.endsWith(']')) {
        try {
            const parsed: unknown = JSON.parse(text);
            if (Array.isArray(parsed)) return parsed.map(String);
        } catch { /* fall through */ }
    }
    return [text];
}

/** 措辞推断只用于候选展示；确认时人可改类型。 */
export function guessRelation(context: string): RelationType {
    if (/支撑|提供.{0,16}(基础|依据|框架)|判别基础|判别框架|证据链/.test(context)) return 'supports';
    if (/应用于|用于|供\s*\S+\s*(使用|参考)|设计提供/.test(context)) return 'applies_to';
    if (/反驳|矛盾|对立|不一致/.test(context)) return 'contradicts';
    if (/衍生|来源于|来自/.test(context)) return 'derives_from';
    if (/细化|展开|具体化/.test(context)) return 'refines';
    if (/依赖|取决于|需要/.test(context)) return 'depends_on';
    return 'relates';
}

/**
 * 构建想法网络索引。扫描范围 = Research/ 对象树 + 想法库旧目录
 * （legacyDir，与 IdeaLibrary.legacyFolderPath() 一致），两边共享同一
 * 入口，旧想法不会被漏掉。旧笔记缺合法 uid 时以路径为键、legacy 标记
 * 出现；第一次确认关系时再补稳定身份。
 */
export async function buildVaultIdeaIndex(app: App, legacyDir: string): Promise<IdeaIndex> {
    const warnings: string[] = [];
    const nodes = new Map<string, IdeaIndexNode>();
    const byUid = new Map<string, string>();
    const byDisplay = new Map<string, string[]>();
    const rawObjects: Array<{ path: string; object: Record<string, unknown>; legacy: boolean }> = [];

    const legacyPrefix = legacyDir.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
    const files = app.vault.getMarkdownFiles().filter((f) =>
        f.path.startsWith('Research/') || f.path.startsWith(legacyPrefix));

    for (const file of files) {
        const legacy = file.path.startsWith(legacyPrefix);
        let content: string;
        try { content = await app.vault.cachedRead(file); } catch { continue; }
        const { fm, body } = splitFrontmatterText(content);
        const object = (parseYaml(fm) || {}) as Record<string, unknown>;
        if (!object.type) continue;
        if (!legacy && !KNOWN_TYPES.has(String(object.type))) continue;
        rawObjects.push({ path: file.path, object, legacy });

        const uid = String(object.uid || '');
        const hasUid = UUID_V7.test(uid);
        const key = hasUid ? uid : file.path;
        const displayId = displayIdOf(object, file.basename);
        const node: IdeaIndexNode = {
            key,
            uid: hasUid ? uid : null,
            displayId,
            type: object.type === 'research-idea' ? 'idea' : String(object.type),
            title: String(object.title || file.basename),
            path: file.path,
            legacy: !hasUid || legacy,
            body,
        };
        nodes.set(key, node);
        if (hasUid) byUid.set(uid, key);
        if (!byDisplay.has(displayId)) byDisplay.set(displayId, []);
        byDisplay.get(displayId)!.push(key);
    }
    for (const [displayId, keys] of byDisplay) {
        if (keys.length > 1) {
            warnings.push(`display_id ${displayId} 有 ${keys.length} 个目标（${keys.join(', ')}），候选关系标记为歧义`);
        }
    }

    /* 已确认关系：从 related 出。断链在此标出，原始关系保留供修正。 */
    const confirmed: ConfirmedEdge[] = [];
    const broken: BrokenEdge[] = [];
    for (const { path: relPath, object } of rawObjects) {
        const sourceUid = String(object.uid || '');
        const sourceKey = UUID_V7.test(sourceUid) ? sourceUid : relPath;
        for (const rel of parseRelated(object).confirmed) {
            const targetKey = byUid.get(rel.target_uid) || null;
            const edge: ConfirmedEdge = { source: sourceKey, target: targetKey, ...rel };
            if (!targetKey) {
                broken.push({ ...edge, target: null, sourcePath: relPath });
                warnings.push(`${displayIdOf(object, relPath)} 的关系指向不存在的 uid ${rel.target_uid}（断链，原始关系已保留）`);
            }
            confirmed.push(edge);
        }
    }
    const dismissedPairs = new Set<string>();
    for (const { object } of rawObjects) {
        for (const d of parseRelated(object).dismissed) {
            dismissedPairs.add(String(object.uid || '') + '|' + d.target_uid + '|' + (d.relation || ''));
        }
    }
    const confirmedPairs = new Set(confirmed.map((e) => e.source + '|' + e.target_uid + '|' + e.relation));
    const confirmedTargets = new Set(confirmed.map((e) => e.source + '|' + e.target_uid));

    /* 候选：正文编号 + wikilink。同一来源对同一目标只保留一条候选，多处
       提及中优先措辞最具体的（relates 最弱）。 */
    const candidates: CandidateEdge[] = [];
    const ideaNodes = [...nodes.values()].filter((n) => n.type === 'idea');
    for (const node of ideaNodes) {
        const perTarget = new Map<string, { relation: RelationType; evidence: string; origin: 'mention' | 'wikilink' }>();
        const consider = (displayId: string, relation: RelationType, evidence: string, origin: 'mention' | 'wikilink') => {
            if (displayId === node.displayId) return;
            const cur = perTarget.get(displayId);
            if (!cur || (cur.relation === 'relates' && relation !== 'relates')) {
                perTarget.set(displayId, { relation, evidence, origin });
            }
        };
        for (const line of node.body.split(/\r?\n/)) {
            if (!line.trim()) continue;
            DISPLAY_ID_RE.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = DISPLAY_ID_RE.exec(line)) !== null) {
                const displayId = m[1]!.toUpperCase() + '-' + m[2] + (m[3] ? '-' + m[3] : '');
                consider(displayId, guessRelation(line), line.trim().slice(0, 160), 'mention');
            }
            WIKILINK_RE.lastIndex = 0;
            while ((m = WIKILINK_RE.exec(line)) !== null) {
                const idm = DISPLAY_ID_RE.exec(m[1]!);
                DISPLAY_ID_RE.lastIndex = 0;
                if (idm) {
                    const displayId = idm[1]!.toUpperCase() + '-' + idm[2] + (idm[3] ? '-' + idm[3] : '');
                    consider(displayId, guessRelation(line), line.trim().slice(0, 160), 'wikilink');
                }
            }
        }
        for (const [displayId, cand] of perTarget) {
            const targets = byDisplay.get(displayId) || [];
            if (targets.length > 1) {
                candidates.push({ source: node.key, displayId, ...cand, status: 'ambiguous', targetKeys: targets });
                continue;
            }
            const targetKey = targets[0];
            const targetUid = targetKey ? nodes.get(targetKey)!.uid : null;
            if (!targetUid) {
                candidates.push({ source: node.key, displayId, ...cand, status: 'unresolved' });
                continue;
            }
            if (dismissedPairs.has(node.key + '|' + targetUid + '|' + cand.relation)
                || dismissedPairs.has(node.key + '|' + targetUid + '|')) continue;
            if (confirmedPairs.has(node.key + '|' + targetUid + '|' + cand.relation)
                || confirmedTargets.has(node.key + '|' + targetUid)) continue;
            candidates.push({ source: node.key, displayId, targetKey, targetUid, ...cand, status: 'ready' });
        }
    }

    /* 普通反链：旧 relatedExp（未分型字符串）让没整理的旧笔记也能参与浏览。
       旧记录常把多个目标写在一个字符串里，逐条取出全部编号。 */
    const untyped: UntypedEdge[] = [];
    for (const { path: relPath, object } of rawObjects) {
        const sourceUid = String(object.uid || '');
        const sourceKey = UUID_V7.test(sourceUid) ? sourceUid : relPath;
        const seen = new Set<string>();
        for (const raw of asStringList(object.relatedExp)) {
            DISPLAY_ID_RE.lastIndex = 0;
            let idm: RegExpExecArray | null;
            while ((idm = DISPLAY_ID_RE.exec(raw)) !== null) {
                const displayId = idm[1]!.toUpperCase() + '-' + idm[2] + (idm[3] ? '-' + idm[3] : '');
                if (seen.has(displayId)) continue;
                seen.add(displayId);
                const targets = byDisplay.get(displayId) || [];
                untyped.push({
                    source: sourceKey, displayId, targetKey: targets[0] || null,
                    ambiguous: targets.length > 1, raw, kind: 'relatedExp',
                });
            }
        }
    }

    return {
        generated_at: new Date().toISOString(),
        nodes: [...nodes.values()],
        edges: { confirmed, candidates, untyped, broken },
        warnings,
        stats: {
            nodes: nodes.size,
            ideas: ideaNodes.length,
            confirmed: confirmed.length,
            candidates: candidates.length,
            untyped: untyped.length,
            broken: broken.length,
            legacy: [...nodes.values()].filter((n) => n.legacy).length,
        },
    };
}

/* ------------------------------------------------------------------ */
/* 局部邻居：反向关系由索引生成                                          */
/* ------------------------------------------------------------------ */

export interface NeighborEdge {
    direction: 'out' | 'in';
    relation: RelationType;
    label: string;
    displayId: string;
    title: string;
    key: string | null;
    note: string;
    evidence: string;
    status: string;
    origin: string;
    ambiguous: boolean;
}

export interface NeighborView {
    node: IdeaIndexNode;
    confirmedOut: NeighborEdge[];
    confirmedIn: NeighborEdge[];
    candidates: NeighborEdge[];
    untyped: NeighborEdge[];
    broken: NeighborEdge[];
}

export function neighbors(index: IdeaIndex, key: string): NeighborView | null {
    const byKey = new Map(index.nodes.map((n) => [n.key, n]));
    const node = byKey.get(key);
    if (!node) return null;
    const decorate = (e: { target?: string | null; targetKey?: string | null; source: string; relation?: string; displayId?: string; note?: string; evidence?: string; status?: string; origin?: string; kind?: string; ambiguous?: boolean }, direction: 'out' | 'in'): NeighborEdge => {
        const otherKey = direction === 'out' ? (e.target || e.targetKey || null) : e.source;
        const other = otherKey ? byKey.get(otherKey) || null : null;
        const relation = (isRelation(e.relation) ? e.relation : 'relates') as RelationType;
        return {
            direction,
            relation,
            label: RELATION_LABELS[relation],
            displayId: other ? other.displayId : (e.displayId || '?'),
            title: other ? other.title : '',
            key: otherKey,
            note: e.note || '',
            evidence: e.evidence || '',
            status: e.status || (otherKey ? 'ok' : 'broken'),
            origin: e.origin || e.kind || '',
            ambiguous: Boolean(e.ambiguous),
        };
    };
    return {
        node,
        confirmedOut: index.edges.confirmed.filter((e) => e.source === key).map((e) => decorate(e, 'out')),
        confirmedIn: index.edges.confirmed.filter((e) => e.target === key).map((e) => decorate(e, 'in')),
        candidates: index.edges.candidates.filter((e) => e.source === key || e.targetKey === key)
            .map((e) => decorate(e, e.source === key ? 'out' : 'in')),
        untyped: index.edges.untyped.filter((e) => e.source === key || e.targetKey === key)
            .map((e) => decorate(e, e.source === key ? 'out' : 'in')),
        broken: index.edges.broken.filter((e) => e.source === key).map((e) => decorate(e, 'out')),
    };
}
