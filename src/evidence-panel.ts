import { App, MarkdownView, Notice, TFile } from 'obsidian';
import type ChemELNPlugin from './main';
import { PROVIDER_CONFIG } from './settings';
import { requestUrlWithTimeout } from './utils/network';
// @ts-ignore CommonJS helper shared with Node unit tests
import { validateQaCitations } from './qa-citation-validator';
import { buildPdfCatalog, pdfPageFromLocator, searchEvidence } from './evidence-library';
import { rebuildEvidenceIndex } from './evidence-index-runtime';

export interface JumpCheck {
    file_exists: boolean;
    file_type: string;
    anchor_kind: string;
    anchor_valid: boolean;
    anchor_detail: string;
}

export interface EvidenceItem {
    evidence_uid: string;
    run_id: string;
    paper_key: string;
    source_path: string;
    sample_key: string | null;
    sample_id: string | null;
    binding_level: 'sample' | 'paper_unbound';
    kind: string;
    constraint_id: string;
    claim: string;
    quote: string;
    locator: string;
    conditions?: Record<string, string[]>;
    units?: string[];
    normalization_basis?: string;
    jump_check: JumpCheck;
}

export interface SampleEntry {
    sample_key: string;
    run_id: string;
    paper_key: string;
    source_path: string;
    sample_id: string;
    label: string;
    aliases: string[];
    is_target_sample: boolean;
    architecture_type: string;
    run_verdict_status: string;
    run_structure_status: string;
    evidence_uids: string[];
}

export interface PaperRunEntry {
    run_id: string;
    acquisition_status: string;
    mapping_method?: string;
    source_path: string;
    extract_status: string;
    validate_status: string;
    status: string;
    structure_status: string;
    target_sample_id: string;
    reason: string;
    sample_keys: string[];
}

export interface PaperEntry {
    paper_key: string;
    identity_kind: string;
    doi: string;
    title: string;
    year: number | null;
    journal: string;
    whitelist_tier: string;
    runs: Record<string, PaperRunEntry>;
}

export interface EvidenceIndexData {
    schema_version: string;
    generated_at: string;
    run_ids: string[];
    stats: {
        total_papers: number;
        total_samples: number;
        total_evidences: number;
        total_runs: number;
        unmapped_source_paths: number;
    };
    search_scopes: Record<string, {
        run_id: string;
        topic: string;
        query?: string;
        search_audits?: Array<{ executor_completed?: boolean; query?: string; retrieval_provider?: string; result_count?: number }>;
        deduped_count: number;
        downloaded_pdfs: number;
        downloaded_fulltexts: number;
        extract_status?: string;
        validate_status: string;
    }>;
    papers: Record<string, PaperEntry>;
    samples: Record<string, SampleEntry>;
    evidences: EvidenceItem[];
}

const INDEX_REL_PATH = 'literature/evidence-index.json';

function normForSearch(text: string): string {
    return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function findQuoteLine(content: string, quote: string): number | null {
    const qClean = normForSearch(quote);
    if (qClean.length < 10) return null;
    const prefix = qClean.slice(0, 40);
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        if (normForSearch(lines[i] ?? '').includes(prefix)) return i;
    }
    const shortPrefix = qClean.slice(0, 22);
    for (let i = 0; i < lines.length; i++) {
        if (normForSearch(lines[i] ?? '').includes(shortPrefix)) return i;
    }
    return null;
}

export async function openEvidenceInObsidian(
    app: App,
    sourcePath: string,
    locator: string,
    quote: string,
): Promise<void> {
    const cleanPath = sourcePath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanPath) {
        new Notice('该证据没有关联本地文件路径');
        return;
    }
    const abstract = app.vault.getAbstractFileByPath(cleanPath);
    if (!(abstract instanceof TFile)) {
        new Notice(`未在 Vault 中找到文件：${cleanPath}`);
        return;
    }
    try {
        if (abstract.extension.toLowerCase() === 'pdf') {
            const pageNum = pdfPageFromLocator(locator);
            const leaf = app.workspace.getLeaf('tab');
            if (pageNum !== null) {
                await leaf.openFile(abstract, { eState: { subpath: `#page=${pageNum}` } });
                new Notice(`已打开 PDF，请求定位到第 ${pageNum} 页`);
            } else {
                await leaf.openFile(abstract);
                new Notice('已整文件打开 PDF（缺少有效 [pN] 页码锚点，未定位到具体页）');
            }
            return;
        }

        const leaf = app.workspace.getLeaf('tab');
        await leaf.openFile(abstract);
        const text = await app.vault.cachedRead(abstract);
        const lineIdx = findQuoteLine(text, quote);
        if (lineIdx !== null && leaf.view instanceof MarkdownView) {
            const editor = leaf.view.editor;
            const lineText = editor.getLine(lineIdx) ?? '';
            editor.setSelection({ line: lineIdx, ch: 0 }, { line: lineIdx, ch: Math.min(lineText.length, 120) });
            editor.scrollIntoView({ from: { line: lineIdx, ch: 0 }, to: { line: lineIdx + 2, ch: 0 } }, true);
            new Notice(`已定位到第 ${lineIdx + 1} 行引文段落`);
        } else {
            new Notice('已整文件兜底打开（未找到精确前缀锚点）');
        }
    } catch (error) {
        new Notice(`无法打开原文：${error instanceof Error ? error.message : String(error)}`);
    }
}

export class ReadOnlyEvidencePanel {
    private index: EvidenceIndexData | null = null;
    private mode: 'q1' | 'q2' | 'q3' | 'q4' | 'qa' | 'pdf' = 'q1';
    private q1Keyword = '';
    private q1RunFilter = 'all';
    private q2Keyword = '';
    private q2Filter: 'changed' | 'multi' | 'all' = 'changed';
    private q3RunFilter = 'all';
    private q3ArchFilter = 'all';
    private readonly resultLimits = { q1: 25, unbound: 25, q2: 25, q3: 25 };
    private q4Terms = '';
    private qaQuestion = '';
    private qaScopeTerms = '';
    private qaRunFilter = 'all';
    private pdfKeyword = '';
    private rebuilding = false;
    private indexError = '';
    private qaRunning = false;
    private qaError = '';
    private qaPacketSummary: {
        evidences: EvidenceItem[];
        q4States: Array<{ runId: string; topic: string; state: string; auditHit: boolean; planHit: boolean; heuristicCount: number }>;
        heuristicCandidates: EvidenceItem[];
        packetChars: number;
    } | null = null;
    private qaResult: {
        paper_conclusions: Array<{ claim: string; evidence_uid: string; sample_id: string; locator: string; source_path: string; quote: string }>;
        needs_review_citations: Array<{ claim: string; evidence_uid: string; sample_id: string; locator: string; model_locator: string; source_path: string; quote: string; reason: string }>;
        rejected_citations: Array<{ claim: string; evidence_uid: string; model_sample_id: string; model_locator: string; reason: string }>;
        model_inferences: string[];
        retrieval_and_evidence_gaps: string[];
        usage: { provider: string; model: string; prompt_tokens: number; completion_tokens: number; total_tokens: number; elapsed_ms: number };
    } | null = null;
    private lastRenderContainer: HTMLElement | null = null;

    constructor(private readonly app: App, private readonly plugin?: ChemELNPlugin) {}

    async loadIndex(force = false): Promise<EvidenceIndexData | null> {
        if (this.index && !force) return this.index;
        this.indexError = '';
        try {
            const exists = await this.app.vault.adapter.exists(INDEX_REL_PATH);
            if (!exists) {
                this.index = null;
                this.indexError = `尚无证据索引。点击「重建索引」可导入本 Vault 的 Pipeline 批次。`;
                return null;
            }
            const raw = await this.app.vault.adapter.read(INDEX_REL_PATH);
            const parsed = JSON.parse(raw) as EvidenceIndexData;
            if (parsed?.schema_version !== 'evidence-index/1.0' || !parsed.stats ||
                !Array.isArray(parsed.run_ids) || !Array.isArray(parsed.evidences) ||
                !parsed.search_scopes || !parsed.papers || !parsed.samples) {
                throw new Error('索引格式不受支持');
            }
            this.index = parsed;
            for (const key of ['q1RunFilter', 'q3RunFilter', 'qaRunFilter'] as const) {
                if (!parsed.run_ids.includes(this[key])) this[key] = 'all';
            }
            return this.index;
        } catch (err) {
            console.warn('[EvidencePanel] Failed to load evidence-index.json:', err);
            this.index = null;
            this.indexError = '无法读取证据索引。可尝试重建索引。';
            return null;
        }
    }

    async render(container: HTMLElement): Promise<void> {
        this.lastRenderContainer = container;
        container.empty();
        container.setCssStyles({
            flex: '1 1 auto',
            width: '100%',
            maxWidth: 'none',
            minWidth: '0',
            boxSizing: 'border-box',
            padding: '16px 20px',
            overflowY: 'auto',
            height: '100%',
        });

        const header = container.createDiv();
        header.setCssStyles({ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', gap: '12px', flexWrap: 'wrap' });

        const titleWrap = header.createDiv();
        titleWrap.createEl('h2', { text: '跨批次证据查询' }).setCssStyles({ margin: '0 0 4px 0', fontSize: '18px' });
        const sub = titleWrap.createDiv();
        sub.setCssStyles({ fontSize: '12.5px', color: 'var(--text-muted)' });

        const btnRow = header.createDiv();
        btnRow.setCssStyles({ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' });

        for (const [mKey, mLabel] of [
            ['q1', 'Q1 · 样品隔离'],
            ['q2', 'Q2 · 跨批次历史'],
            ['q3', 'Q3 · 构型与可比性'],
            ['q4', 'Q4 · 检索范围与空白'],
            ['qa', 'QA · 先查后综合'],
            ['pdf', 'Vault PDF'],
        ] as const) {
            const btn = btnRow.createEl('button', { text: mLabel, cls: `scholarium-btn${this.mode === mKey ? ' primary' : ''}` });
            btn.onclick = () => { this.mode = mKey; void this.render(container); };
        }

        const reloadBtn = btnRow.createEl('button', { text: '重新读取', cls: 'scholarium-btn' });
        reloadBtn.disabled = this.rebuilding || this.qaRunning;
        reloadBtn.onclick = async () => {
            this.qaResult = null;
            this.qaPacketSummary = null;
            const loaded = await this.loadIndex(true);
            if (this.lastRenderContainer) void this.render(this.lastRenderContainer);
            if (loaded) new Notice('已重新读取证据索引');
        };
        const plugin = this.plugin;
        if (plugin) {
            const rebuild = btnRow.createEl('button', { text: this.rebuilding ? '正在重建…' : '重建索引', cls: 'scholarium-btn' });
            rebuild.disabled = this.rebuilding || this.qaRunning;
            rebuild.onclick = async () => {
                if (this.rebuilding || this.qaRunning) return;
                this.rebuilding = true;
                void this.render(container);
                try {
                    const skipped = await rebuildEvidenceIndex(this.app, plugin);
                    this.qaResult = null;
                    this.qaPacketSummary = null;
                    const loaded = await this.loadIndex(true);
                    if (loaded) new Notice(`已更新本 Vault 的证据索引：${loaded.run_ids.length} 批${skipped ? `，${skipped} 个无法读取或无法确认归属的记录已跳过` : ''}`);
                    else new Notice(this.indexError);
                } catch (err) {
                    new Notice(`重建失败：${err instanceof Error ? err.message : String(err)}`);
                } finally {
                    this.rebuilding = false;
                    if (this.lastRenderContainer) void this.render(this.lastRenderContainer);
                }
            };
        }

        const data = await this.loadIndex();
        sub.setText(data
            ? `${data.stats.total_papers} 篇论文 · ${data.stats.total_samples} 条样品 · ${data.stats.total_evidences} 条证据 · ${data.run_ids.length} 批运行`
            : this.indexError);
        if (this.mode === 'pdf') {
            this.renderPdfLibrary(container, data);
            return;
        }
        if (!data) return;

        if (this.mode === 'q1') {
            this.renderQ1(container, data);
        } else if (this.mode === 'q2') {
            this.renderQ2(container, data);
        } else if (this.mode === 'q3') {
            this.renderQ3(container, data);
        } else if (this.mode === 'q4') {
            this.renderQ4(container, data);
        } else {
            this.renderQA(container, data);
        }
    }

    private renderPdfLibrary(container: HTMLElement, data: EvidenceIndexData | null): void {
        const files = buildPdfCatalog(this.app.vault.getFiles(), data?.evidences ?? [], data?.papers ?? {});
        const search = container.createEl('input', { type: 'search', placeholder: '搜索 PDF 文件名、路径、已索引标题或 DOI' });
        search.value = this.pdfKeyword;
        const summary = container.createDiv();
        const list = container.createDiv();
        let displayed = 40;
        const renderList = () => {
            list.empty();
            const needle = this.pdfKeyword.trim().toLowerCase();
            const matches = files.filter((file) => !needle ||
                [file.path, ...file.titles].some((term) => term.toLowerCase().includes(needle)));
            summary.setText(`Vault 有 ${files.length} 份 PDF · 命中 ${matches.length} 份 · ${files.filter((file) => file.evidence.length > 0).length} 份已关联证据`);
            for (const file of matches.slice(0, displayed)) {
                const row = list.createDiv();
                row.setCssStyles({ padding: '8px 0', borderBottom: '1px solid var(--background-modifier-border)' });
                row.createEl('strong', { text: file.name });
                row.createDiv({ text: file.path }).setCssStyles({ color: 'var(--text-muted)', fontSize: '12px' });
                row.createEl('button', { text: '打开 PDF', cls: 'scholarium-btn' }).onclick = () => {
                    void openEvidenceInObsidian(this.app, file.path, '', '');
                };
                if (!file.evidence.length) row.createSpan({ text: ' 尚无已索引 PDF 引文' });
                const pages = new Map<number, EvidenceItem>();
                for (const ev of file.evidence as EvidenceItem[]) {
                    const page = pdfPageFromLocator(ev.locator);
                    if (page !== null && !pages.has(page)) pages.set(page, ev);
                }
                for (const [page, ev] of pages) {
                    row.createEl('button', { text: `证据第 ${page} 页`, cls: 'scholarium-btn' }).onclick = () => {
                        void openEvidenceInObsidian(this.app, file.path, ev.locator, ev.quote);
                    };
                }
                if (file.evidence.length && !pages.size) row.createSpan({ text: ' 已关联证据，暂无明确页码' });
            }
            if (matches.length > displayed) {
                list.createEl('button', { text: '加载更多 PDF', cls: 'scholarium-btn' }).onclick = () => {
                    displayed += 40;
                    renderList();
                };
            }
        };
        search.oninput = () => { this.pdfKeyword = search.value; displayed = 40; renderList(); };
        renderList();
    }

    private renderMore(container: HTMLElement, key: keyof ReadOnlyEvidencePanel['resultLimits'], total: number): void {
        const shown = this.resultLimits[key];
        if (total <= shown) return;
        const more = container.createEl('button', { text: `加载更多（已显示 ${shown}/${total}）`, cls: 'scholarium-btn' });
        more.onclick = () => {
            this.resultLimits[key] += 25;
            if (this.lastRenderContainer) void this.render(this.lastRenderContainer);
        };
    }

    private renderQ1(container: HTMLElement, data: EvidenceIndexData): void {
        const controls = container.createDiv();
        controls.setCssStyles({ display: 'flex', gap: '8px', marginBottom: '12px', flexWrap: 'wrap', alignItems: 'center' });

        const input = controls.createEl('input', { type: 'text', placeholder: '输入样品/材料/结论关键词（如 Au@CeO2、HER、TEM）' });
        input.value = this.q1Keyword;
        input.setCssStyles({ flex: '1', minWidth: '220px', padding: '6px 10px' });

        const select = controls.createEl('select');
        select.setCssStyles({ padding: '6px 10px' });
        select.createEl('option', { text: '全部批次', value: 'all' });
        for (const rid of data.run_ids) {
            const topic = data.search_scopes[rid]?.topic || rid.slice(0, 8);
            const opt = select.createEl('option', { text: `${rid.slice(0, 8)} · ${topic.slice(0, 24)}`, value: rid });
            if (this.q1RunFilter === rid) opt.selected = true;
        }

        const runBtn = controls.createEl('button', { text: '查询 Q1', cls: 'scholarium-btn primary' });
        const trigger = () => {
            this.q1Keyword = input.value;
            this.resultLimits.q1 = this.resultLimits.unbound = 25;
            this.q1RunFilter = select.value;
            if (this.lastRenderContainer) void this.render(this.lastRenderContainer);
        };
        runBtn.onclick = trigger;
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') trigger(); });
        select.onchange = trigger;

        const evByUid = new Map(data.evidences.map((e) => [e.evidence_uid, e]));
        const kw = this.q1Keyword.trim().toLowerCase();
        const matchedSamples: Array<{ sample: SampleEntry; paper: PaperEntry | undefined; evs: EvidenceItem[] }> = [];

        for (const sample of Object.values(data.samples)) {
            if (this.q1RunFilter !== 'all' && sample.run_id !== this.q1RunFilter) continue;
            const evs = sample.evidence_uids.map((uid) => evByUid.get(uid)).filter((x): x is EvidenceItem => Boolean(x));
            if (kw) {
                const hay = [sample.label, ...sample.aliases, ...evs.map((e) => `${e.claim} ${e.quote}`)].join(' ').toLowerCase();
                if (!hay.includes(kw)) continue;
            }
            matchedSamples.push({ sample, paper: data.papers[sample.paper_key], evs });
        }

        const unboundEvs = data.evidences.filter((e) => {
            if (this.q1RunFilter !== 'all' && e.run_id !== this.q1RunFilter) return false;
            if (e.binding_level !== 'paper_unbound') return false;
            return !kw || `${e.claim} ${e.quote}`.toLowerCase().includes(kw);
        });

        const scopedEvs = data.evidences.filter((e) => this.q1RunFilter === 'all' || e.run_id === this.q1RunFilter);
        const boundCount = scopedEvs.filter((e) => e.binding_level === 'sample').length;

        const summary = container.createDiv();
        summary.setCssStyles({ marginBottom: '12px', fontSize: '13px', color: 'var(--text-muted)' });
        summary.setText(`命中样品：${matchedSamples.length} 条 | 证据绑定率：${boundCount}/${scopedEvs.length} | 论文层未绑定证据：${unboundEvs.length} 条`);

        for (const { sample, paper, evs } of matchedSamples.slice(0, this.resultLimits.q1)) {
            const card = container.createDiv();
            card.setCssStyles({ border: '1px solid var(--background-modifier-border)', borderRadius: '8px', padding: '12px 14px', marginBottom: '10px', background: 'var(--background-secondary)' });

            const top = card.createDiv();
            top.setCssStyles({ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', marginBottom: '6px' });
            top.createEl('strong', { text: `[${sample.sample_id}] ${sample.label}` }).setCssStyles({ fontSize: '14px' });

            const badges = top.createDiv();
            badges.setCssStyles({ display: 'flex', gap: '6px', fontSize: '11.5px' });
            const archBadge = badges.createSpan({ text: `构型: ${sample.architecture_type}` });
            archBadge.setCssStyles({ padding: '2px 6px', borderRadius: '4px', background: 'var(--background-primary)' });
            const verBadge = badges.createSpan({ text: `核验: ${sample.run_verdict_status}` });
            verBadge.setCssStyles({ padding: '2px 6px', borderRadius: '4px', background: 'var(--background-primary)' });
            badges.createSpan({ text: `批次: ${sample.run_id.slice(0, 8)}` }).setCssStyles({ padding: '2px 6px', borderRadius: '4px', background: 'var(--background-primary)' });

            const meta = card.createDiv();
            meta.setCssStyles({ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '8px' });
            meta.setText(`${paper?.title || sample.paper_key}${paper?.doi ? ` (DOI: ${paper.doi})` : ''}`);

            for (const ev of evs) {
                const row = card.createDiv();
                row.setCssStyles({ borderTop: '1px dashed var(--background-modifier-border)', paddingTop: '8px', marginTop: '8px', fontSize: '12.5px' });

                const rowTop = row.createDiv();
                rowTop.setCssStyles({ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', marginBottom: '4px' });
                rowTop.createSpan({ text: `${ev.kind} · ${ev.constraint_id || 'general'} · ${ev.locator || '无定位'}` }).setCssStyles({ fontWeight: '600' });

                const jumpLabel = ev.jump_check.file_type === 'pdf'
                    ? (ev.jump_check.anchor_valid ? '打开 PDF 页码' : '整文件打开 PDF')
                    : (ev.jump_check.anchor_valid ? '定位到原文段落' : '整文件兜底打开');
                const jumpBtn = rowTop.createEl('button', { text: jumpLabel, cls: 'scholarium-btn' });
                jumpBtn.setCssStyles({ fontSize: '11.5px', padding: '2px 8px' });
                jumpBtn.onclick = () => { void openEvidenceInObsidian(this.app, ev.source_path, ev.locator, ev.quote); };

                row.createDiv({ text: ev.claim }).setCssStyles({ marginBottom: '3px' });
                if (ev.quote) {
                    const qEl = row.createDiv({ text: `原文：“${ev.quote}”` });
                    qEl.setCssStyles({ color: 'var(--text-muted)', fontSize: '12px', fontStyle: 'italic' });
                }
            }
        }

        this.renderMore(container, 'q1', matchedSamples.length);

        if (unboundEvs.length) {
            const sec = container.createDiv();
            sec.setCssStyles({ marginTop: '14px', borderTop: '2px solid var(--background-modifier-border)', paddingTop: '10px' });
            sec.createEl('h4', { text: `论文层未绑定样品的证据（${unboundEvs.length} 条）` });
            for (const ev of unboundEvs.slice(0, this.resultLimits.unbound)) {
                const row = sec.createDiv();
                row.setCssStyles({ marginBottom: '6px', fontSize: '12.5px' });
                row.createSpan({ text: `[${ev.run_id.slice(0, 8)}] ${ev.locator}: ${ev.claim} ` });
                const btn = row.createEl('button', { text: '打开原文', cls: 'scholarium-btn' });
                btn.onclick = () => { void openEvidenceInObsidian(this.app, ev.source_path, ev.locator, ev.quote); };
            }
            this.renderMore(sec, 'unbound', unboundEvs.length);
        }
    }

    private renderQ2(container: HTMLElement, data: EvidenceIndexData): void {
        const controls = container.createDiv();
        controls.setCssStyles({ display: 'flex', gap: '8px', marginBottom: '12px', flexWrap: 'wrap', alignItems: 'center' });

        const input = controls.createEl('input', { type: 'text', placeholder: '按 DOI / 标题 / paper_key 筛选（留空显示全部）' });
        input.value = this.q2Keyword;
        input.setCssStyles({ flex: '1', minWidth: '220px', padding: '6px 10px' });

        const modeSel = controls.createEl('select');
        modeSel.setCssStyles({ padding: '6px 10px' });
        for (const [val, label] of [
            ['changed', '仅看状态变化（跨批次核验差异）'],
            ['multi', '全部多批次重叠论文'],
            ['all', '全部论文（含单批次）'],
        ] as const) {
            const opt = modeSel.createEl('option', { text: label, value: val });
            if (this.q2Filter === val) opt.selected = true;
        }

        const runBtn = controls.createEl('button', { text: '查询 Q2', cls: 'scholarium-btn primary' });
        const trigger = () => {
            this.q2Keyword = input.value;
            this.resultLimits.q2 = 25;
            this.q2Filter = modeSel.value as 'changed' | 'multi' | 'all';
            if (this.lastRenderContainer) void this.render(this.lastRenderContainer);
        };
        runBtn.onclick = trigger;
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') trigger(); });
        modeSel.onchange = trigger;

        const kw = this.q2Keyword.trim().toLowerCase();
        const rows: Array<{ paper: PaperEntry; history: PaperRunEntry[]; changed: boolean }> = [];
        const kindCounts: Record<string, number> = {};

        for (const p of Object.values(data.papers)) {
            if (kw && !p.paper_key.toLowerCase().includes(kw) && !p.title.toLowerCase().includes(kw)) continue;
            const history = data.run_ids.map((rid) => p.runs[rid]).filter((x): x is PaperRunEntry => Boolean(x));
            if (this.q2Filter !== 'all' && history.length < 2) continue;
            const changed = new Set(history.map((h) => h.structure_status)).size > 1 || new Set(history.map((h) => h.status)).size > 1;
            if (this.q2Filter === 'changed' && !changed) continue;
            kindCounts[p.identity_kind] = (kindCounts[p.identity_kind] || 0) + 1;
            rows.push({ paper: p, history, changed });
        }

        const kindText = Object.entries(kindCounts).map(([k, v]) => `${k}: ${v}`).join(' · ') || '无';
        const summary = container.createDiv();
        summary.setCssStyles({ marginBottom: '12px', fontSize: '13px', color: 'var(--text-muted)' });
        summary.setText(`命中论文：${rows.length} 篇 | 身份匹配依据：${kindText}`);

        for (const { paper, history, changed } of rows.slice(0, this.resultLimits.q2)) {
            const card = container.createDiv();
            card.setCssStyles({ border: '1px solid var(--background-modifier-border)', borderRadius: '8px', padding: '12px 14px', marginBottom: '10px', background: 'var(--background-secondary)' });

            const head = card.createDiv();
            head.setCssStyles({ display: 'flex', justifyContent: 'space-between', gap: '8px', marginBottom: '6px', flexWrap: 'wrap' });
            head.createEl('strong', { text: paper.title || paper.paper_key }).setCssStyles({ fontSize: '13.5px' });
            head.createSpan({ text: `${paper.identity_kind}${changed ? ' · 状态已变化' : ''}` }).setCssStyles({ fontSize: '11.5px', color: 'var(--text-muted)' });

            if (paper.doi) {
                card.createDiv({ text: `DOI: ${paper.doi} · ${paper.journal || '未知期刊'}` }).setCssStyles({ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '6px' });
            }

            for (const h of history) {
                const line = card.createDiv();
                line.setCssStyles({ borderTop: '1px dashed var(--background-modifier-border)', paddingTop: '6px', marginTop: '6px', fontSize: '12.5px', display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap' });
                const info = line.createDiv();
                info.setText(
                    `批次 ${h.run_id.slice(0, 8)} | 获取: ${h.acquisition_status} | 抽取: ${h.extract_status} | 核验: ${h.status} (${h.structure_status}) | 样品数: ${h.sample_keys.length}`,
                );
                if (h.source_path) {
                    const openBtn = line.createEl('button', { text: '打开全文', cls: 'scholarium-btn' });
                    openBtn.setCssStyles({ fontSize: '11.5px', padding: '2px 8px' });
                    openBtn.onclick = () => { void openEvidenceInObsidian(this.app, h.source_path, '', ''); };
                }
            }
        }
        this.renderMore(container, 'q2', rows.length);
    }

    private renderQ3(container: HTMLElement, data: EvidenceIndexData): void {
        const controls = container.createDiv();
        controls.setCssStyles({ display: 'flex', gap: '8px', marginBottom: '12px', flexWrap: 'wrap', alignItems: 'center' });

        const archSel = controls.createEl('select');
        archSel.setCssStyles({ padding: '6px 10px' });
        const scopedSamples = Object.values(data.samples).filter(
            (sample) => this.q3RunFilter === 'all' || sample.run_id === this.q3RunFilter,
        );
        const countsByArch = new Map<string, number>([['core-shell', 0], ['supported', 0], ['embedded', 0], ['unknown', 0]]);
        for (const sample of scopedSamples) {
            const arch = sample.architecture_type || 'unknown';
            countsByArch.set(arch, (countsByArch.get(arch) ?? 0) + 1);
        }
        if (!countsByArch.has(this.q3ArchFilter)) this.q3ArchFilter = 'all';
        archSel.createEl('option', { value: 'all', text: `全部构型（${scopedSamples.length}）` });
        for (const [value, count] of countsByArch) {
            archSel.createEl('option', { value, text: `${value}（${count}）` });
        }
        archSel.value = this.q3ArchFilter;

        const runSel = controls.createEl('select');
        runSel.setCssStyles({ padding: '6px 10px' });
        runSel.createEl('option', { text: '全部批次', value: 'all' });
        for (const rid of data.run_ids) {
            const opt = runSel.createEl('option', { text: `${rid.slice(0, 8)} · ${(data.search_scopes[rid]?.topic || '').slice(0, 20)}`, value: rid });
            if (this.q3RunFilter === rid) opt.selected = true;
        }

        const trigger = () => {
            this.q3ArchFilter = archSel.value;
            this.resultLimits.q3 = 25;
            this.q3RunFilter = runSel.value;
            if (this.lastRenderContainer) void this.render(this.lastRenderContainer);
        };
        archSel.onchange = trigger;
        runSel.onchange = trigger;

        const evByUid = new Map(data.evidences.map((e) => [e.evidence_uid, e]));
        const items: Array<{
            sample: SampleEntry;
            paper: PaperEntry | undefined;
            evs: EvidenceItem[];
            completeCount: number;
            status: string;
        }> = [];
        for (const sample of scopedSamples) {
            const arch = sample.architecture_type || 'unknown';
            if (this.q3ArchFilter !== 'all' && arch !== this.q3ArchFilter) continue;
            const evs = sample.evidence_uids.map((uid) => evByUid.get(uid)).filter((x): x is EvidenceItem => Boolean(x));
            let completeCount = 0;
            for (const e of evs) {
                const hasCond = Boolean(e.conditions && Object.keys(e.conditions).length > 0);
                const hasUnit = Boolean(e.units && e.units.length > 0);
                const hasNorm = Boolean(e.normalization_basis && e.normalization_basis !== 'unknown');
                if (hasCond && hasUnit && hasNorm) completeCount += 1;
            }
            const status = arch === 'unknown'
                ? '构型无法确认'
                : completeCount > 0
                    ? '检测到条件、单位和归一化信息，待配对核实'
                    : '字段缺失';
            items.push({ sample, paper: data.papers[sample.paper_key], evs, completeCount, status });
        }

        const summary = container.createDiv();
        summary.setCssStyles({ marginBottom: '12px', fontSize: '13px', color: 'var(--text-muted)' });
        summary.setText(
            `命中样品：${items.length} · 构型分布：${[...countsByArch].map(([arch, count]) => `${arch} ${count}`).join(' · ')}`,
        );

        for (const { sample, paper, evs, completeCount, status } of items.slice(0, this.resultLimits.q3)) {
            const card = container.createDiv();
            card.setCssStyles({ border: '1px solid var(--background-modifier-border)', borderRadius: '8px', padding: '12px 14px', marginBottom: '10px', background: 'var(--background-secondary)' });

            const top = card.createDiv();
            top.setCssStyles({ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', marginBottom: '6px' });
            top.createEl('strong', { text: `[${sample.sample_id}] ${sample.label}` }).setCssStyles({ fontSize: '13.5px' });
            const badges = top.createDiv();
            badges.setCssStyles({ display: 'flex', gap: '6px', fontSize: '11.5px', flexWrap: 'wrap' });
            badges.createSpan({ text: `构型: ${sample.architecture_type}` }).setCssStyles({ padding: '2px 6px', borderRadius: '4px', background: 'var(--background-primary)' });
            badges.createSpan({ text: `核验: ${sample.run_verdict_status}` }).setCssStyles({ padding: '2px 6px', borderRadius: '4px', background: 'var(--background-primary)' });
            badges.createSpan({ text: `可比性: ${status} (${completeCount}/${evs.length})` }).setCssStyles({ padding: '2px 6px', borderRadius: '4px', background: 'var(--background-primary)', fontWeight: '600' });

            card.createDiv({ text: `${paper?.title || sample.paper_key}${paper?.doi ? ` (DOI: ${paper.doi})` : ''}` })
                .setCssStyles({ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '6px' });

            for (const e of evs) {
                const condKeys = Object.entries(e.conditions || {}).map(([k, v]) => `${k}=${v.join(',')}`).join('；');
                const unitStr = (e.units || []).join('、');
                const normStr = e.normalization_basis || 'unknown';
                const row = card.createDiv();
                row.setCssStyles({ borderTop: '1px dashed var(--background-modifier-border)', paddingTop: '6px', marginTop: '6px', fontSize: '12px', display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap' });
                const left = row.createDiv();
                left.setCssStyles({ flex: '1' });
                left.createDiv({ text: `${e.locator || '[正文]'} · 条件: ${condKeys || '缺失'} | 单位: ${unitStr || '缺失'} | 基准: ${normStr}` });
                const btn = row.createEl('button', { text: '跳回原文', cls: 'scholarium-btn' });
                btn.setCssStyles({ fontSize: '11.5px', padding: '2px 8px' });
                btn.onclick = () => { void openEvidenceInObsidian(this.app, e.source_path, e.locator, e.quote); };
            }
        }
        this.renderMore(container, 'q3', items.length);
    }

    private renderQ4(container: HTMLElement, data: EvidenceIndexData): void {
        const controls = container.createDiv();
        controls.setCssStyles({ display: 'flex', gap: '8px', marginBottom: '12px', flexWrap: 'wrap', alignItems: 'center' });

        const input = controls.createEl('input', { type: 'text', placeholder: '输入目标领域词（英文逗号分隔）' });
        input.value = this.q4Terms;
        input.setCssStyles({ flex: '1', minWidth: '240px', padding: '6px 10px' });

        const runBtn = controls.createEl('button', { text: '核查 Q4 覆盖范围', cls: 'scholarium-btn primary' });
        const trigger = () => {
            this.q4Terms = input.value;
            if (this.lastRenderContainer) void this.render(this.lastRenderContainer);
        };
        runBtn.onclick = trigger;
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') trigger(); });

        const terms = this.q4Terms.split(/[,，]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
        const caveat = container.createDiv();
        caveat.setCssStyles({ marginBottom: '12px', fontSize: '12.5px', color: 'var(--text-muted)', padding: '8px 10px', borderRadius: '6px', background: 'var(--background-secondary)' });
        caveat.setText('口径说明：以下状态严格基于各批次实际执行的检索审计（searchAudits）与已核验全文，仅代表当前索引库覆盖范围，不代表整个学术领域不存在相关研究。');

        for (const rid of data.run_ids) {
            const sc = data.search_scopes[rid];
            if (!sc) continue;
            const audits = sc.search_audits || [];
            const executedQueries = audits.filter((a) => a.executor_completed === true && a.query).map((a) => String(a.query));
            const planQuery = String(sc.query || '');
            const auditHit = executedQueries.some((q) => terms.some((t) => q.toLowerCase().includes(t)));
            const planHit = terms.some((t) => planQuery.toLowerCase().includes(t));
            const effectiveCovered = auditHit;

            const hasValidation = sc.validate_status === 'ok' && Object.values(data.papers).some((p) => p.runs[rid]?.validate_status === 'ok');
            const runEvs = data.evidences.filter((e) => e.run_id === rid);
            const textHits = runEvs.filter((e) => terms.some((t) => `${e.claim} ${e.quote}`.toLowerCase().includes(t)));
            const verifiedSupport = textHits.filter((e) => {
                if (e.kind === 'contradiction') return false;
                const st = data.papers[e.paper_key]?.runs[rid]?.status;
                return st === 'structure_verified' || st === 'partially_verified';
            });

            const state = !terms.length ? '请输入领域词' : !executedQueries.length
                ? '缺少已执行的检索审计' : !effectiveCovered
                ? '检索式未覆盖'
                : !hasValidation
                    ? '尚未全文核验'
                    : verifiedSupport.length === 0
                        ? '已核验范围内未发现符合条件的证据'
                        : '存在待核候选';

            const card = container.createDiv();
            card.setCssStyles({ border: '1px solid var(--background-modifier-border)', borderRadius: '8px', padding: '12px 14px', marginBottom: '10px', background: 'var(--background-secondary)' });

            const top = card.createDiv();
            top.setCssStyles({ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', marginBottom: '6px' });
            top.createEl('strong', { text: `批次 ${rid.slice(0, 8)} · ${sc.topic || '未命名主题'}` }).setCssStyles({ fontSize: '13.5px' });
            top.createSpan({ text: state }).setCssStyles({ padding: '2px 8px', borderRadius: '4px', background: 'var(--background-primary)', fontWeight: '600', fontSize: '12px' });

            card.createDiv({
                text: `去重 ${sc.deduped_count} 篇 | PDF ${sc.downloaded_pdfs} 篇 | WebClip ${sc.downloaded_fulltexts} 篇 | 全文核验状态: ${sc.validate_status}`,
            }).setCssStyles({ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '4px' });

            card.createDiv({
                text: `检索计划命中: ${planHit ? '是' : '否'} | 执行审计命中 (${executedQueries.length} 条审计): ${auditHit ? '是' : '否'} | 证据文本关键词命中: ${textHits.length} 条 | 待核支持候选（启发式）: ${verifiedSupport.length} 条`,
            }).setCssStyles({ fontSize: '12px' });
        }
    }

    private buildQaPacket(data: EvidenceIndexData, question: string) {
        const topEvidences = searchEvidence(data, question, this.qaRunFilter) as EvidenceItem[];
        const scopeTerms = this.qaScopeTerms.split(/[,，]/).map((term) => term.trim().toLowerCase()).filter(Boolean);
        const runIds = data.run_ids.filter((rid) => this.qaRunFilter === 'all' || rid === this.qaRunFilter);
        const inRun = data.evidences.filter((e) => runIds.includes(e.run_id));
        const matchesScope = (text: string) => scopeTerms.some((term) => text.toLowerCase().includes(term));
        const q4States = (scopeTerms.length ? runIds : []).map((rid) => {
            const sc = data.search_scopes[rid];
            const audits = sc?.search_audits || [];
            const executed = audits.filter((a) => a.executor_completed === true && a.query).map((a) => String(a.query));
            const auditHit = executed.some(matchesScope);
            const planHit = matchesScope(String(sc?.query || ''));
            const hasVal = sc?.validate_status === 'ok';
            const textHits = inRun.filter((e) => e.run_id === rid && matchesScope(`${e.claim} ${e.quote}`));
            const state = !executed.length ? '缺少已执行的检索审计' : !auditHit ? '检索式未覆盖' : !hasVal ? '尚未全文核验' : textHits.length === 0 ? '已核验范围内未发现符合条件的证据' : '存在待核启发式命中';
            return {
                runId: rid.slice(0, 8),
                topic: sc?.topic || '',
                state,
                auditHit,
                planHit,
                heuristicCount: textHits.length,
            };
        });

        const heuristicCandidates = inRun
            .filter((e) => matchesScope(`${e.claim} ${e.quote}`.toLowerCase()))
            .slice(0, 8);

        const packetObj = {
            question,
            evidences: topEvidences.map((e) => {
                const s = e.sample_key ? data.samples[e.sample_key] : undefined;
                const p = data.papers[e.paper_key];
                return {
                    evidence_uid: e.evidence_uid,
                    doi: p?.doi || '',
                    paper_title: p?.title || '',
                    sample_id: e.sample_id,
                    sample_label: s?.label || '',
                    architecture_type: s?.architecture_type || 'unknown',
                    run_verdict_status: s?.run_verdict_status || 'unknown',
                    kind: e.kind,
                    locator: e.locator,
                    claim: e.claim,
                    quote: e.quote.slice(0, 320),
                    conditions: e.conditions || {},
                    units: e.units || [],
                    normalization_basis: e.normalization_basis || 'unknown',
                };
            }),
            evidence_scope_run_ids: runIds,
            q4_search_terms: scopeTerms,
            q4_search_scopes: q4States,
            q4_heuristic_candidates_unverified: heuristicCandidates.map((e) => ({
                evidence_uid: e.evidence_uid,
                locator: e.locator,
                claim: e.claim,
                quote: e.quote.slice(0, 260),
                note: '仅关键词启发式命中，必须回看 quote 内容后才能判断是否支持目标主张',
            })),
        };
        const packetChars = JSON.stringify(packetObj).length;
        return { packetObj, evidences: topEvidences, q4States, heuristicCandidates, packetChars };
    }

    private async runQaSynthesis(data: EvidenceIndexData): Promise<void> {
        const packet = this.buildQaPacket(data, this.qaQuestion);
        this.qaPacketSummary = {
            evidences: packet.evidences,
            q4States: packet.q4States,
            heuristicCandidates: packet.heuristicCandidates,
            packetChars: packet.packetChars,
        };
        this.qaError = '';
        this.qaResult = null;

        if (!packet.evidences.length && !packet.heuristicCandidates.length && !packet.q4States.length) {
            this.qaError = '未命中本轮证据。请调整问题里的材料、DOI、方法或关键词。';
            return;
        }
        if (!this.plugin) {
            this.qaError = '未注入插件实例，无法读取模型配置。';
            return;
        }
        const apiKey = this.plugin.settings.aiApiKey?.trim();
        const provider = this.plugin.settings.aiProvider;
        const model = this.plugin.settings.aiModel?.trim();
        const baseUrl = this.plugin.settings.aiCustomEndpoint?.trim() || PROVIDER_CONFIG[provider]?.baseUrl || '';
        if (!apiKey || !baseUrl || !model) {
            this.qaError = '请先在 Scholarium 插件设置中配置 AI 模型与 API Key（已完成第一阶段确定性检索，可先直接查看下方证据包）。';
            return;
        }

        const systemPrompt = `你是科研文献“先查后综合”主审。你只能基于输入 JSON 中的检索证据包作答，严禁编造文献、样品、数值或结论。
强制规则：
1. 输出必须是一个合法 JSON 对象，包含三个数组键：paper_conclusions、model_inferences、retrieval_and_evidence_gaps。
2. paper_conclusions 的每条对象格式为 {"claim":"...","evidence_uid":"必须逐字来自输入 evidences 或 heuristic_candidates 的 evidence_uid","sample_id":"...","locator":"..."}。
3. q4_heuristic_candidates_unverified 中的条目只是关键词启发式命中；你必须回看其 quote 内容，只有 quote 真实支持目标主张时才能列入 paper_conclusions，否则应指出它不是实证。
4. 跨样品（如 S2 与 S3）或不同反应条件/单位的比较，严禁直接断言优劣，必须把局限写入 retrieval_and_evidence_gaps。
5. model_inferences 只放基于多条证据的理性推断，不得混入 paper_conclusions。`;

        const t0 = Date.now();
        this.qaRunning = true;
        if (this.lastRenderContainer) void this.render(this.lastRenderContainer);

        try {
            const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
            const resp = await requestUrlWithTimeout({
                url,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${apiKey}`,
                },
                body: JSON.stringify({
                    model,
                    messages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: JSON.stringify(packet.packetObj) },
                    ],
                    temperature: 0.2,
                    response_format: { type: 'json_object' },
                }),
            }, 90000);
            const rawText = String(resp.json?.choices?.[0]?.message?.content || '').trim();
            const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(rawText);
            const parsed = JSON.parse((fenced ? fenced[1] : rawText) || '{}') as {
                paper_conclusions?: Array<{ claim: string; evidence_uid: string; sample_id?: string; locator?: string }>;
                model_inferences?: string[];
                retrieval_and_evidence_gaps?: string[];
            };
            const usage = resp.json?.usage || {};
            const grounded = validateQaCitations(
                Array.isArray(parsed.paper_conclusions) ? parsed.paper_conclusions : [],
                [...packet.evidences, ...packet.heuristicCandidates],
            );
            this.qaResult = {
                paper_conclusions: grounded.verified,
                needs_review_citations: grounded.needsReview,
                rejected_citations: grounded.rejected,
                model_inferences: Array.isArray(parsed.model_inferences) ? parsed.model_inferences.map(String) : [],
                retrieval_and_evidence_gaps: Array.isArray(parsed.retrieval_and_evidence_gaps) ? parsed.retrieval_and_evidence_gaps.map(String) : [],
                usage: {
                    provider: String(provider),
                    model,
                    prompt_tokens: Number(usage.prompt_tokens || 0),
                    completion_tokens: Number(usage.completion_tokens || 0),
                    total_tokens: Number(usage.total_tokens || 0),
                    elapsed_ms: Date.now() - t0,
                },
            };
        } catch (err) {
            this.qaError = `综合调用失败：${err instanceof Error ? err.message : String(err)}`;
        } finally {
            this.qaRunning = false;
            if (this.lastRenderContainer) void this.render(this.lastRenderContainer);
        }
    }

    private renderQA(container: HTMLElement, data: EvidenceIndexData): void {
        const box = container.createDiv();
        box.setCssStyles({ marginBottom: '12px', display: 'flex', flexDirection: 'column', gap: '8px' });

        const ta = box.createEl('textarea');
        ta.value = this.qaQuestion;
        ta.placeholder = '输入真实科研问题，可包含材料、方法、指标或 DOI';
        ta.disabled = this.qaRunning;
        ta.rows = 2;
        ta.setCssStyles({ width: '100%', padding: '8px 10px', boxSizing: 'border-box', fontSize: '13px' });
        const scope = box.createEl('input', { type: 'text', placeholder: '可选：核查检索范围的领域词，用逗号分隔' });
        scope.value = this.qaScopeTerms;
        scope.disabled = this.qaRunning;
        scope.oninput = () => { this.qaScopeTerms = scope.value; };
        const batch = box.createEl('select');
        batch.setAttribute('aria-label', '问答批次');
        batch.createEl('option', { value: 'all', text: '全部已索引批次' });
        for (const rid of data.run_ids) batch.createEl('option', { value: rid, text: `${rid.slice(0, 8)} · ${data.search_scopes[rid]?.topic || '未命名主题'}` });
        batch.value = this.qaRunFilter;
        batch.disabled = this.qaRunning;
        batch.onchange = () => {
            this.qaRunFilter = batch.value;
            this.qaResult = null;
            this.qaPacketSummary = null;
            if (this.lastRenderContainer) void this.render(this.lastRenderContainer);
        };

        const actions = box.createDiv();
        actions.setCssStyles({ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' });

        const queryOnlyBtn = actions.createEl('button', { text: '1. 仅执行确定性检索（0 LLM）', cls: 'scholarium-btn' });
        queryOnlyBtn.onclick = () => {
            this.qaResult = null;
            const p = this.buildQaPacket(data, this.qaQuestion);
            this.qaPacketSummary = {
                evidences: p.evidences,
                q4States: p.q4States,
                heuristicCandidates: p.heuristicCandidates,
                packetChars: p.packetChars,
            };
            this.qaError = '';
            if (this.lastRenderContainer) void this.render(this.lastRenderContainer);
        };

        const runBothBtn = actions.createEl('button', { text: this.qaRunning ? '正在先查后综合…' : '2. 执行「先查后综合」', cls: 'scholarium-btn primary' });
        const syncActions = () => {
            queryOnlyBtn.disabled = runBothBtn.disabled = this.qaRunning || !this.qaQuestion.trim();
        };
        const editInputs = () => {
            this.qaQuestion = ta.value;
            this.qaScopeTerms = scope.value;
            this.qaPacketSummary = null;
            this.qaResult = null;
            results.empty();
            syncActions();
        };
        ta.oninput = scope.oninput = editInputs;
        syncActions();
        runBothBtn.onclick = async () => {
            await this.runQaSynthesis(data);
            if (this.lastRenderContainer) void this.render(this.lastRenderContainer);
        };
        const results = container.createDiv();
        container = results;

        if (this.qaError) {
            const errEl = container.createDiv();
            errEl.setCssStyles({ padding: '8px 12px', marginBottom: '12px', borderRadius: '6px', background: 'var(--background-secondary)', color: 'var(--text-error)', fontSize: '12.5px' });
            errEl.setText(this.qaError);
        }

        const evByUid = new Map(data.evidences.map((e) => [e.evidence_uid, e]));

        if (this.qaResult) {
            const u = this.qaResult.usage;
            const usageBar = container.createDiv();
            usageBar.setCssStyles({ padding: '8px 12px', marginBottom: '12px', borderRadius: '6px', background: 'var(--background-secondary)', fontSize: '12px', color: 'var(--text-muted)' });
            usageBar.setText(
                `第一阶段确定性检索 0 LLM | 第二阶段综合用量：${u.provider} / ${u.model} | 输入 ${u.prompt_tokens} tok + 输出 ${u.completion_tokens} tok = 总计 ${u.total_tokens} tok | 耗时 ${u.elapsed_ms} ms（超时上限 90000 ms）| 证据包大小 ${this.qaPacketSummary?.packetChars || 0} 字符`,
            );

            const sec1 = container.createDiv();
            sec1.setCssStyles({ border: '1px solid var(--background-modifier-border)', borderRadius: '8px', padding: '12px 14px', marginBottom: '10px', background: 'var(--background-secondary)' });
            sec1.createEl('h4', { text: `一、论文原文结论（${this.qaResult.paper_conclusions.length} 条，已通过本轮证据包归属校验；引文是否支持结论需逐条复核）` }).setCssStyles({ margin: '0 0 8px 0' });
            for (const item of this.qaResult.paper_conclusions) {
                const row = sec1.createDiv();
                row.setCssStyles({ borderTop: '1px dashed var(--background-modifier-border)', paddingTop: '6px', marginTop: '6px', display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap', fontSize: '12.5px' });
                const textDiv = row.createDiv();
                textDiv.setCssStyles({ flex: '1' });
                textDiv.createDiv({ text: item.claim });
                textDiv.createDiv({ text: `引用（来自本轮证据包）：${item.sample_id || '-'} · ${item.locator || ''} (${item.evidence_uid})` }).setCssStyles({ fontSize: '11.5px', color: 'var(--text-muted)' });
                const btn = row.createEl('button', { text: '跳回原文', cls: 'scholarium-btn' });
                btn.setCssStyles({ fontSize: '11.5px', padding: '2px 8px' });
                btn.onclick = () => { void openEvidenceInObsidian(this.app, item.source_path, item.locator, item.quote); };
            }

            if (this.qaResult.needs_review_citations.length || this.qaResult.rejected_citations.length) {
                const secWarn = container.createDiv();
                secWarn.setCssStyles({ border: '1px solid var(--background-modifier-border)', borderRadius: '8px', padding: '12px 14px', marginBottom: '10px', background: 'var(--background-secondary)' });
                secWarn.createEl('h4', {
                    text: `被拦截或待复核的引用（拒绝 ${this.qaResult.rejected_citations.length} 条 · 位置待复核 ${this.qaResult.needs_review_citations.length} 条）`,
                }).setCssStyles({ margin: '0 0 8px 0' });
                for (const rej of this.qaResult.rejected_citations) {
                    secWarn.createDiv({
                        text: `✗ [已拒绝] ${rej.reason} | ${rej.evidence_uid || '无ID'} | 模型样品=${rej.model_sample_id || '-'} | ${rej.claim}`,
                    }).setCssStyles({ fontSize: '12px', color: 'var(--text-error)', marginBottom: '4px' });
                }
                for (const nr of this.qaResult.needs_review_citations) {
                    const row = secWarn.createDiv();
                    row.setCssStyles({ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', fontSize: '12px', marginBottom: '4px' });
                    row.createSpan({ text: `⚠ [待复核] ${nr.reason} | ${nr.sample_id} · 索引位置 ${nr.locator} | ${nr.claim}` });
                    const btn = row.createEl('button', { text: '按索引跳回原文', cls: 'scholarium-btn' });
                    btn.setCssStyles({ fontSize: '11.5px', padding: '2px 8px' });
                    btn.onclick = () => { void openEvidenceInObsidian(this.app, nr.source_path, nr.locator, nr.quote); };
                }
            }

            const sec2 = container.createDiv();
            sec2.setCssStyles({ border: '1px solid var(--background-modifier-border)', borderRadius: '8px', padding: '12px 14px', marginBottom: '10px', background: 'var(--background-secondary)' });
            sec2.createEl('h4', { text: `二、模型推断（${this.qaResult.model_inferences.length} 条，非原文直接陈述）` }).setCssStyles({ margin: '0 0 8px 0' });
            for (const inf of this.qaResult.model_inferences) {
                sec2.createDiv({ text: `• ${inf}` }).setCssStyles({ fontSize: '12.5px', marginBottom: '4px' });
            }

            const sec3 = container.createDiv();
            sec3.setCssStyles({ border: '1px solid var(--background-modifier-border)', borderRadius: '8px', padding: '12px 14px', marginBottom: '10px', background: 'var(--background-secondary)' });
            sec3.createEl('h4', { text: `三、检索与证据缺口（${this.qaResult.retrieval_and_evidence_gaps.length} 条）` }).setCssStyles({ margin: '0 0 8px 0' });
            for (const gap of this.qaResult.retrieval_and_evidence_gaps) {
                sec3.createDiv({ text: `• ${gap}` }).setCssStyles({ fontSize: '12.5px', marginBottom: '4px' });
            }
        }

        if (this.qaPacketSummary) {
            const pktSec = container.createDiv();
            pktSec.setCssStyles({ border: '1px solid var(--background-modifier-border)', borderRadius: '8px', padding: '12px 14px', marginTop: '10px' });
            pktSec.createEl('h4', {
                text: `底层确定性检索证据包（命中 ${this.qaPacketSummary.evidences.length} 条证据 · 待核启发式候选 ${this.qaPacketSummary.heuristicCandidates.length} 条 · ${this.qaPacketSummary.packetChars} 字符）`,
            }).setCssStyles({ margin: '0 0 8px 0', fontSize: '13px' });
            for (const sc of this.qaPacketSummary.q4States) {
                pktSec.createDiv({ text: `• 批次 ${sc.runId}: ${sc.state}（审计命中: ${sc.auditHit ? '是' : '否'}，启发式命中: ${sc.heuristicCount} 条）` })
                    .setCssStyles({ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '2px' });
            }
        }
    }
}
