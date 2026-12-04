// idea-relation-modal.ts — 关系确认面板（想法网络首版）。
//
// 候选来自索引层（正文编号 / wikilink / 措辞推断），展示出处原文；研究员
// 可以修改类型、填写确认理由后确认，或忽略（写入 related_dismissed 防止
// 重复骚扰）。歧义与未解析的候选只展示、不可确认——先解决指向问题。

import { App, Modal, Notice } from 'obsidian';
import { sectionHeader, button as uiButton, pill, input as uiInput } from './components/ui';
import { RELATIONS, RELATION_LABELS, type RelationType, type CandidateEdge } from './idea-relations';

export interface RelationReviewCallbacks {
    /** 确认一条候选：relation 是研究员最终选定的类型，note 是确认理由（必填）。 */
    onConfirm: (cand: CandidateEdge, relation: RelationType, note: string) => Promise<void>;
    /** 忽略一条候选：写入 related_dismissed，之后不再作为候选出现。 */
    onDismiss: (cand: CandidateEdge) => Promise<void>;
}

export class RelationReviewModal extends Modal {
    private sourceLabel: string;
    private candidates: CandidateEdge[];
    private cb: RelationReviewCallbacks;
    private zh: boolean;

    constructor(app: App, opts: { sourceLabel: string; candidates: CandidateEdge[]; zh: boolean } & RelationReviewCallbacks) {
        super(app);
        this.sourceLabel = opts.sourceLabel;
        this.candidates = opts.candidates;
        this.zh = opts.zh;
        this.cb = { onConfirm: opts.onConfirm, onDismiss: opts.onDismiss };
    }

    onOpen(): void {
        this.modalEl.addClass('scholarium-dashboard'); // bring --sch-* vars into modal scope
        this.renderList();
    }
    onClose(): void { this.contentEl.empty(); }

    private renderList(): void {
        const zh = this.zh;
        const c = this.contentEl;
        c.empty();
        sectionHeader(c, {
            eyebrow: zh ? '关系确认' : 'Relation review',
            title: zh ? `${this.sourceLabel} 的候选关系` : `Candidates for ${this.sourceLabel}`,
            level: 2,
        });
        if (!this.candidates.length) {
            c.createDiv({
                text: zh
                    ? '没有待确认的候选关系。已确认与已忽略的都不会重复出现。'
                    : 'No pending candidates. Confirmed and dismissed pairs never reappear.',
            });
            return;
        }
        const hint = c.createDiv({
            text: zh
                ? '关系类型只是建议——请按自己的判断修改；确认理由必填，出处原文会自动随关系保存。'
                : 'Suggested types are guesses; adjust them. A reason is required and the evidence quote is stored with the relation.',
        });
        hint.setCssStyles({ color: 'var(--sch-mute)', fontSize: '12px', margin: '4px 0 12px' });

        for (const cand of this.candidates) this.renderCandidate(c, cand);
    }

    private renderCandidate(parent: HTMLElement, cand: CandidateEdge): void {
        const zh = this.zh;
        const card = parent.createDiv();
        card.setCssStyles({
            border: '1px solid var(--sch-line, rgba(0,0,0,.08))',
            borderRadius: '12px',
            padding: '12px 14px',
            marginBottom: '10px',
        });

        const head = card.createDiv();
        head.setCssStyles({ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' });
        pill(head, cand.displayId, 'sky');
        pill(head, cand.origin === 'wikilink' ? (zh ? 'wikilink' : 'wikilink') : (zh ? '正文提及' : 'mention'), 'mute');

        if (cand.status === 'ambiguous') {
            card.createDiv({
                text: zh
                    ? `⚠ ${cand.displayId} 在库里有 ${cand.targetKeys?.length ?? 0} 个同号目标，无法自动确认。请先解决编号歧义。`
                    : `⚠ ${cand.displayId} resolves to ${cand.targetKeys?.length ?? 0} objects. Resolve the ambiguity first.`,
            }).setCssStyles({ color: 'var(--sch-coral-fg, #b34724)', fontSize: '12.5px' });
            return;
        }
        if (cand.status === 'unresolved') {
            card.createDiv({
                text: zh
                    ? `${cand.displayId} 不在当前库范围内（或缺合法 uid），暂不能建立关系。出处：${cand.evidence}`
                    : `${cand.displayId} is outside the scanned scope (or lacks a valid uid). Evidence: ${cand.evidence}`,
            }).setCssStyles({ color: 'var(--sch-mute)', fontSize: '12.5px' });
            return;
        }

        // 出处原文：确认时随关系一起保存，之后随时能回看"为什么连在一起"。
        const quote = card.createDiv({ text: cand.evidence });
        quote.setCssStyles({
            fontSize: '12.5px', color: 'var(--sch-mute)',
            borderLeft: '3px solid var(--sch-iris-fg, #6c6ce5)',
            paddingLeft: '10px', margin: '6px 0 10px',
            whiteSpace: 'pre-wrap', wordBreak: 'break-word',
        });

        const row = card.createDiv();
        row.setCssStyles({ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '8px' });

        const typeWrap = row.createDiv();
        typeWrap.createDiv({ text: zh ? '关系类型' : 'Relation' }).setCssStyles({ fontSize: '11px', color: 'var(--sch-mute)' });
        const select = typeWrap.createEl('select') as HTMLSelectElement;
        select.setCssStyles({ height: '30px', borderRadius: '8px', padding: '0 8px' });
        for (const r of RELATIONS) {
            const opt = select.createEl('option', { text: `${RELATION_LABELS[r]}（${r}）`, value: r });
            if (r === cand.relation) opt.selected = true;
        }

        const noteWrap = row.createDiv();
        noteWrap.setCssStyles({ flex: '1', minWidth: '220px' });
        noteWrap.createDiv({ text: zh ? '确认理由（必填）' : 'Reason (required)' }).setCssStyles({ fontSize: '11px', color: 'var(--sch-mute)' });
        const { input: noteIn } = uiInput(noteWrap, {
            value: '',
            placeholder: zh ? '为什么把这两者连起来？' : 'Why are these two connected?',
        });

        const btnRow = card.createDiv();
        btnRow.setCssStyles({ display: 'flex', gap: '8px', justifyContent: 'flex-end' });
        uiButton(btnRow, {
            text: zh ? '忽略' : 'Dismiss', variant: 'ghost',
            onClick: () => void this.run(async () => {
                await this.cb.onDismiss(cand);
                this.remove(cand);
                new Notice(zh ? `已忽略 ${cand.displayId}，不再提示` : `Dismissed ${cand.displayId}`);
            }),
        });
        uiButton(btnRow, {
            text: zh ? '确认关系' : 'Confirm', iconName: 'check', variant: 'primary',
            onClick: () => void this.run(async () => {
                const relation = (select.value || 'relates') as RelationType;
                const note = noteIn.value.trim();
                if (!note) {
                    new Notice(zh ? '请填写确认理由——没有为什么的关系不入库。' : 'A reason is required.');
                    noteIn.focus();
                    return;
                }
                await this.cb.onConfirm(cand, relation, note);
                this.remove(cand);
                new Notice(zh ? `已确认：→ ${cand.displayId}（${RELATION_LABELS[relation]}）` : `Confirmed → ${cand.displayId}`);
            }),
        });
    }

    private remove(cand: CandidateEdge): void {
        this.candidates = this.candidates.filter((x) => x !== cand);
        this.renderList();
    }

    private async run(action: () => Promise<void>): Promise<void> {
        try {
            await action();
        } catch (e) {
            new Notice((this.zh ? '写入失败：' : 'Write failed: ') + (e as Error).message);
        }
    }
}
