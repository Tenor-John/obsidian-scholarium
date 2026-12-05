import { App, Modal, Notice } from 'obsidian';
import type ChemELNPlugin from '../main';
import { createEmptyChemBlock, type ChemBlock, type ChemBlockType } from './chem-block';
import { getChemPreviewSmiles } from './chem-source';

interface ChemEditorModalOptions {
    block?: ChemBlock;
    type?: ChemBlockType;
    onSave: (block: ChemBlock) => Promise<void> | void;
}

export class ChemEditorModal extends Modal {
    private readonly block: ChemBlock;

    constructor(
        app: App,
        private plugin: ChemELNPlugin,
        private options: ChemEditorModalOptions,
    ) {
        super(app);
        this.block = options.block ?? createEmptyChemBlock(options.type ?? 'reaction');
    }

    onOpen(): void {
        this.modalEl.addClass('sch-chem-modal-wrap');
        const { contentEl } = this;
        contentEl.empty();
        this.plugin.applyThemeAttributes(contentEl);

        const shell = contentEl.createDiv({ cls: 'sch-chem-modal' });
        const header = shell.createDiv({ cls: 'sch-chem-modal-header' });
        header.createEl('h2', { text: '编辑化学结构', cls: 'sch-chem-modal-title' });
        const titleInput = header.createEl('input', {
            cls: 'sch-chem-title-input',
            attr: { type: 'text', placeholder: '标题', 'aria-label': '标题' },
        });
        titleInput.value = this.block.title;

        const initialSmiles = getChemPreviewSmiles(this.block);
        const editor = shell.createDiv({ cls: 'sch-chem-source-editor' });
        const label = editor.createEl('label', { text: 'SMILES 或反应 SMILES' });
        const textarea = label.createEl('textarea', {
            attr: { placeholder: 'CCO 或 CCO>>CC=O', rows: '4', spellcheck: 'false' },
        });
        textarea.value = initialSmiles;
        if (this.block.ket || this.block.rxn || this.block.molfile || this.block.previewSvg) {
            editor.createEl('p', {
                text: '仅修改标题会保留原有结构数据和预览。保存新的 SMILES 会替换原结构。',
                cls: 'setting-item-description',
            });
        }

        const footer = shell.createDiv({ cls: 'sch-chem-modal-footer' });
        const status = footer.createDiv({ cls: 'sch-chem-status' });
        const buttons = footer.createDiv({ cls: 'sch-chem-modal-actions' });
        buttons.createEl('button', { text: '取消', cls: 'sch-chem-btn' }).onclick = () => this.close();
        const saveButton = buttons.createEl('button', { text: '保存', cls: 'sch-chem-btn sch-chem-btn-primary' });
        saveButton.onclick = async () => {
            const smiles = textarea.value.trim();
            if (!smiles && (initialSmiles || !this.options.block)) {
                status.setText('请输入 SMILES 或反应 SMILES。');
                textarea.focus();
                return;
            }
            const next = {
                ...this.block,
                title: titleInput.value.trim() || this.block.title,
                locked: true,
                updated: new Date().toISOString(),
            };
            if (smiles !== initialSmiles.trim()) {
                const isReaction = smiles.includes('>');
                next.type = isReaction ? 'reaction' : 'molecule';
                next.format = 'ket';
                next.smiles = isReaction ? '' : smiles;
                next.reactionSmiles = isReaction ? smiles : '';
                next.ket = '';
                next.rxn = '';
                next.molfile = '';
                next.previewSvg = '';
            }

            saveButton.disabled = true;
            status.setText('正在保存…');
            try {
                await this.options.onSave(next);
                new Notice('化学结构已保存');
                this.close();
            } catch (error) {
                console.error('[Scholarium] Failed to save chemical block:', error);
                status.setText('保存失败，请重试。');
                saveButton.disabled = false;
            }
        };
    }

    onClose(): void {
        this.contentEl.empty();
    }
}