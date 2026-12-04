import * as De from "obsidian";
import { schMaterialsRoot } from "./folders";
import { schMaterialRunPlotAgent } from "./material-bridge";
import {
  parseDelimitedDataset,
  buildStudioDataset,
  createDefaultStudioSpec,
  renderStudioSvg,
  JOURNAL_PRESETS,
  type StudioDataset,
  type StudioSpec,
  type JournalPresetId,
  type StudioThemeId,
  type ProcessingOp,
  type LayoutCheckResult,
  type ScientificCheckResult,
} from "./plot-studio-engine";

type WorkbookSelection = { sheet_index?: number; header_row?: number };
type WorkbookRead = {
  workbook: { sheets: Array<{ index: number; name: string; state: string }> };
  source: { sha256: string };
  selection: Omit<NonNullable<StudioDataset["workbook"]>, "sha256">;
  table: { headers: string[]; rows: string[][] };
};

export interface StudioHostDeps {
  readDelimitedText: (plugin: any, file: any) => Promise<{ text: string; encoding: string }>;
  readWorkbook: (path: string, selection: WorkbookSelection) => Promise<WorkbookRead>;
  appendAudit: (plugin: any, path: string, entry: any) => Promise<any>;
  isPlotData: (item: { path?: string }) => boolean;
  sanitizeHTMLToDom?: (html: string) => DocumentFragment;
  listPlotVersions?: (plugin: any, sourcePath: string) => Promise<Array<{ file: string; manifest: any }>>;
}

const ICONS = {
  chart: '<svg viewBox="0 0 24 24"><path d="M3 3v18h18"/><path d="M7 16l4-8 4 4 5-9"/></svg>',
  send: '<svg viewBox="0 0 24 24"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/></svg>',
  spark: '<svg viewBox="0 0 24 24"><path d="M12 2a4 4 0 0 1 4 4c0 1.95-1.4 3.58-3.25 3.93L12 22"/><path d="M12 2a4 4 0 0 0-4 4c0 1.95 1.4 3.58 3.25 3.93"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>',
};

function slugify(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "").slice(0, 60) || "figure";
}

export async function openPlotStudioV2(
  plugin: any,
  item: { path: string; name?: string },
  _existingVersion: any,
  mount: { contentEl: HTMLElement; onClose?: () => void } | null,
  deps: StudioHostDeps,
) {
  const file = plugin.app.vault.getAbstractFileByPath(item.path);
  if (!(file instanceof De.TFile)) {
    new De.Notice("找不到素材库中的原始数据文件");
    return;
  }

  const modal: any = mount
    ? {
        contentEl: mount.contentEl,
        modalEl: null,
        onOpen: null as (() => Promise<void>) | null,
        onClose: null as (() => void) | null,
        open() {
          Promise.resolve(this.onOpen?.()).catch((err) => console.error("[StudioV2] 打开失败", err));
        },
        close() {
          this.onClose?.();
          mount.onClose?.();
        },
      }
    : new De.Modal(plugin.app);

  modal.onOpen = async () => {
    const root: HTMLElement = modal.contentEl;
    root.empty();
    root.addClass("sch-material-plot-modal", "plt-modal", "plt-studio-v2");
    if (mount) root.addClass("plt-workbench");
    modal.modalEl?.addClass("plt-modal-el");

    // ── State ──
    const datasets = new Map<string, StudioDataset>();
    const rawTexts = new Map<string, string>();
    const sheetLists = new Map<string, WorkbookRead["workbook"]["sheets"]>();
    const workbookCache = new Map<string, WorkbookRead>();
    const readDataset = async (source: De.TFile, selection: WorkbookSelection = {}) => {
      if (!/\.(xlsx|xls)$/i.test(source.path)) {
        const decoded = await deps.readDelimitedText(plugin, source);
        return { ds: parseDelimitedDataset(decoded.text, source.path, decoded.encoding), text: decoded.text };
      }
      const key = JSON.stringify([source.path, source.stat.mtime, source.stat.size, selection.sheet_index, selection.header_row]);
      let table = workbookCache.get(key);
      if (!table) {
        table = await deps.readWorkbook(source.path, selection);
        workbookCache.set(key, table);
        if (workbookCache.size > 8) workbookCache.delete(workbookCache.keys().next().value!);
      }
      sheetLists.set(source.path, table.workbook.sheets.filter((sheet) => sheet.state === "visible"));
      const ds = buildStudioDataset(source.path, table.table.headers, table.table.rows);
      ds.workbook = { ...table.selection, sha256: table.source.sha256 };
      const text = [table.table.headers, ...table.table.rows.slice(0, 75)].map((row) => row.join("\t")).join("\n");
      return { ds, text };
    };
    const setDataset = ({ ds, text }: Awaited<ReturnType<typeof readDataset>>) => {
      datasets.set(ds.id, ds);
      rawTexts.set(ds.id, text);
    };
    let spec: StudioSpec | null = null;
    const undoStack: StudioSpec[] = [];
    const redoStack: StudioSpec[] = [];
    const cloneSpec = (s: StudioSpec): StudioSpec => JSON.parse(JSON.stringify(s));
    let activePanelIdx = 0;
    let lastRender: { svg: string; layoutCheck: LayoutCheckResult; scientificCheck: ScientificCheckResult } | null = null;
    let fieldsConfirmed = false;
    let activeVerifyTab: "layout" | "science" | "data" = "layout";
    const history: Array<{ role: string; content: string }> = [];

    // ── Header ──
    const header = root.createDiv({ cls: "plt-header" });
    const hLeft = header.createDiv({ cls: "plt-header-left" });
    const hIcon = hLeft.createDiv({ cls: "plt-header-icon" });
    hIcon.replaceChildren(De.sanitizeHTMLToDom(ICONS.chart));
    hLeft.createEl("span", { text: "科研绘图工作台", cls: "plt-title" });
    const hStatus = hLeft.createDiv({ cls: "plt-header-status" });
    hStatus.createEl("span", { cls: "plt-status-dot" });
    hStatus.createEl("span", { text: "全感知 Agent 就绪" });

    const fileBar = hLeft.createDiv({ cls: "plt-studio-filebar" });
    const addFileBtn = header.createEl("button", { cls: "plt-header-btn", text: "+ 添加对比文件" });
    const closeBtn = header.createEl("button", { cls: "plt-close", attr: { "aria-label": "关闭工作台" } });
    closeBtn.replaceChildren(De.sanitizeHTMLToDom(ICONS.close));
    closeBtn.onclick = () => modal.close();

    // ── Two-Pane Body: Paper Stage (left/center) + Agent Chat (right) ──
    const body = root.createDiv({ cls: "plt-studio-body" });
    const stage = body.createDiv({ cls: "plt-studio-stage" });

    // Top Studio Toolbar
    const toolbar = stage.createDiv({ cls: "plt-studio-toolbar" });
    const tbLeft = toolbar.createDiv({ cls: "plt-studio-tb-group" });
    const layoutSel = tbLeft.createEl("select", { cls: "plt-input plt-studio-select" });
    const layoutPairs: Array<[string, string]> = [
      ["1x1", "单图 (1×1)"],
      ["1x2", "左右双图 (1×2)"],
      ["2x1", "上下双图 (2×1)"],
      ["2x2", "四面板 (2×2)"],
    ];
    layoutPairs.forEach(([v, t]) => layoutSel.createEl("option", { text: t, attr: { value: v } }));

    const presetSel = tbLeft.createEl("select", { cls: "plt-input plt-studio-select" });
    (Object.keys(JOURNAL_PRESETS) as JournalPresetId[]).forEach((k) => {
      presetSel.createEl("option", { text: JOURNAL_PRESETS[k].label, attr: { value: k } });
    });

    const versionSel = tbLeft.createEl("select", { cls: "plt-input plt-studio-select plt-hidden" });

    const tbRight = toolbar.createDiv({ cls: "plt-studio-tb-group plt-studio-tb-right" });
    const undoBtn = tbRight.createEl("button", { cls: "plt-btn plt-btn-ghost plt-btn-sm", text: "↶ 撤回" });
    const redoBtn = tbRight.createEl("button", { cls: "plt-btn plt-btn-ghost plt-btn-sm", text: "↷ 重做" });
    undoBtn.disabled = true;
    redoBtn.disabled = true;
    const layoutPill = tbRight.createSpan({ cls: "plt-ruler-chip", text: "版式: -" });
    const sciPill = tbRight.createSpan({ cls: "plt-ruler-chip", text: "溯源: raw" });
    const tweakBtn = tbRight.createEl("button", { cls: "plt-btn plt-btn-ghost plt-btn-sm", text: "⚙ 微调样式" });
    const exportSvgBtn = tbRight.createEl("button", { cls: "plt-btn plt-btn-ghost plt-btn-sm", text: "导出 SVG" });
    const exportPngBtn = tbRight.createEl("button", { cls: "plt-btn plt-btn-ghost plt-btn-sm", text: "导出 PNG" });
    const saveReportBtn = tbRight.createEl("button", { cls: "plt-btn plt-btn-primary plt-btn-sm", text: "保存至素材库" });

    // Paper Canvas
    const paperWrap = stage.createDiv({ cls: "plt-studio-paper-wrap" });
    const paperCard = paperWrap.createDiv({ cls: "plt-studio-paper" });

    // Bottom Verification & Data Strip
    const verifyBox = stage.createDiv({ cls: "plt-studio-verify" });
    const vTabs = verifyBox.createDiv({ cls: "plt-studio-vtabs" });
    const vTabLayout = vTabs.createEl("button", { cls: "plt-vtab plt-active", text: "版式与可读性检查" });
    const vTabSci = vTabs.createEl("button", { cls: "plt-vtab", text: "科学核验与计算依据" });
    const vTabData = vTabs.createEl("button", { cls: "plt-vtab", text: "数据源预览 (只读)" });
    const vBody = verifyBox.createDiv({ cls: "plt-studio-vbody" });

    // Draggable vertical divider (Canvas <-> Right Sidebar)
    const vSplit = body.createDiv({ cls: "plt-studio-vsplit", attr: { title: "拖动调整画布与右侧栏宽度；双击恢复" } });

    // Right Sidebar: Top Quick-Tweak + Horizontal Divider + Bottom Agent Chat
    const rightPane = body.createDiv({ cls: "plt-studio-right" });
    const popover = rightPane.createDiv({ cls: "plt-studio-popover plt-studio-tweak-pane" });
    popover.addEventListener("keydown", (e) => e.stopPropagation());
    popover.addEventListener("keyup", (e) => e.stopPropagation());
    popover.addEventListener("mousedown", (e) => e.stopPropagation());

    const hSplit = rightPane.createDiv({ cls: "plt-studio-hsplit", attr: { title: "拖动调整微调区与对话区高度；双击恢复" } });

    const chat = rightPane.createDiv({ cls: "plt-chat plt-studio-chat" });

    // Wire draggable splitters
    vSplit.addEventListener("mousedown", (e: MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = rightPane.getBoundingClientRect().width || 390;
      const onMove = (ev: MouseEvent) => {
        const nextW = Math.min(720, Math.max(280, Math.round(startW + (startX - ev.clientX))));
        rightPane.setCssStyles({ width: `${nextW}px`, flexBasis: `${nextW}px` });
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
    vSplit.addEventListener("dblclick", () => rightPane.setCssStyles({ width: "390px", flexBasis: "390px" }));

    hSplit.addEventListener("mousedown", (e: MouseEvent) => {
      e.preventDefault();
      const startY = e.clientY;
      const startH = popover.getBoundingClientRect().height || 260;
      const maxH = Math.max(220, (rightPane.getBoundingClientRect().height || 640) - 160);
      const onMove = (ev: MouseEvent) => {
        const nextH = Math.min(maxH, Math.max(110, Math.round(startH + (ev.clientY - startY))));
        popover.setCssStyles({ height: `${nextH}px`, flexBasis: `${nextH}px` });
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
    hSplit.addEventListener("dblclick", () => popover.setCssStyles({ height: "260px", flexBasis: "260px" }));
    const chatHead = chat.createDiv({ cls: "plt-chat-head" });
    const chatTitle = chatHead.createDiv({ cls: "plt-chat-title" });
    const chatBadge = chatTitle.createDiv({ cls: "plt-agent-badge" });
    chatBadge.replaceChildren(De.sanitizeHTMLToDom(ICONS.spark));
    chatTitle.createEl("span", { text: "全感知绘图 Agent" });

    const messages = chat.createDiv({ cls: "plt-messages" });
    const quickBar = chat.createDiv({ cls: "plt-studio-quickbar" });
    const inputArea = chat.createDiv({ cls: "plt-input-area" });
    const inputRow = inputArea.createDiv({ cls: "plt-input-row" });
    const chatInput = inputRow.createEl("input", {
      cls: "plt-chat-input",
      attr: { type: "text", placeholder: "输入绘图或处理指令，例如：归一化并瀑布堆叠，Nature 单栏…" },
    });
    const sendBtn = inputRow.createEl("button", { cls: "plt-send-btn", attr: { "aria-label": "发送" } });
    sendBtn.replaceChildren(De.sanitizeHTMLToDom(ICONS.send));

    // ── Chat helpers ──
    const scrollChat = () => {
      messages.scrollTop = messages.scrollHeight;
    };
    const addAgentMsg = (html: string) => {
      const m = messages.createDiv({ cls: "plt-msg-agent" });
      const av = m.createDiv({ cls: "plt-avatar" });
      av.replaceChildren(De.sanitizeHTMLToDom(ICONS.spark));
      const mBody = m.createDiv({ cls: "plt-msg-body" });
      const t = mBody.createDiv({ cls: "plt-msg-text" });
      t.replaceChildren(De.sanitizeHTMLToDom(html));
      scrollChat();
    };
    const addUserMsg = (text: string) => {
      const m = messages.createDiv({ cls: "plt-msg-user" });
      m.createDiv({ cls: "plt-user-bubble", text });
      scrollChat();
    };
    const addThinkingMsg = (text: string) => {
      const m = messages.createDiv({ cls: "plt-msg-agent" });
      const av = m.createDiv({ cls: "plt-avatar" });
      av.replaceChildren(De.sanitizeHTMLToDom(ICONS.spark));
      const mBody = m.createDiv({ cls: "plt-msg-body" });
      const tk = mBody.createDiv({ cls: "plt-thinking" });
      const dots = tk.createDiv({ cls: "plt-dots" });
      dots.createEl("span");
      dots.createEl("span");
      dots.createEl("span");
      tk.appendChild(document.createTextNode(text));
      scrollChat();
      return m;
    };

    // ── Render Verification Strip ──
    const paintVerify = () => {
      vBody.empty();
      if (!lastRender) return;
      if (activeVerifyTab === "layout") {
        const lc = lastRender.layoutCheck;
        vBody.createDiv({
          cls: "plt-verify-meta",
          text: `${lc.presetLabel} · 印刷缩放后字号：标题 ${lc.effectivePt.title} pt / 轴标签 ${lc.effectivePt.label} pt / 刻度 ${lc.effectivePt.tick} pt`,
        });
        if (!lc.issues.length) {
          vBody.createDiv({ cls: "plt-verify-ok-note", text: "✓ 当前字号、图例布局与页面高度均满足出版可读性要求。" });
        } else {
          const ul = vBody.createEl("ul", { cls: "plt-verify-list" });
          lc.issues.forEach((i) => ul.createEl("li", { text: `⚠ ${i.message}` }));
        }
      } else if (activeVerifyTab === "science") {
        const sc = lastRender.scientificCheck;
        vBody.createDiv({
          cls: "plt-verify-meta",
          text: sc.hasProcessedCurves
            ? "⚠ 包含已处理曲线（已在下方逐条记录处理步骤，原始数据保持只读）"
            : "✓ 全部曲线基于原始未平滑数据 (raw) 计算",
        });
        const ul = vBody.createEl("ul", { cls: "plt-verify-list" });
        for (const ds of datasets.values()) {
          const wk = ds.workbook;
          if (wk) ul.createEl("li", { text: `${ds.name} · 工作表 ${wk.sheet} · 表头第 ${wk.header_row} 行 · 公式取缓存值${wk.missing_formula_cache ? ` · ${wk.missing_formula_cache} 个公式无缓存（按空值处理）` : ""}` });
        }
        sc.curves.forEach((c) => {
          const proc = c.processingSteps.length ? `已处理: ${c.processingSteps.join(" → ")}` : "raw 原始数据";
          ul.createEl("li", {
            text: `[图 ${c.panel}] ${c.curve} (${c.pointCount} 点, ${proc}) · 主峰 x=${c.peak.x}, y=${c.peak.y} · 积分=${c.integral}`,
          });
        });
        sc.overlays.forEach((ov) => {
          ul.createEl("li", { text: `[图 ${ov.panel}] ${ov.description} · 来源: 用户指定 (user_specified)` });
        });
        sc.claims.forEach((cl) => {
          ul.createEl("li", { text: `[图 ${cl.panel}] 标题数值「${cl.text}」: ${cl.binding}` });
        });
      } else {
        const firstPath = Array.from(rawTexts.keys())[0];
        const txt = firstPath ? rawTexts.get(firstPath) || "" : "";
        const lines = txt.split(/\r?\n/);
        vBody.createEl("pre", {
          cls: "plt-studio-datapre",
          text: lines.slice(0, 60).join("\n") + (lines.length > 60 ? `\n… 其余 ${lines.length - 60} 行未显示` : ""),
        });
      }
    };

    [
      [vTabLayout, "layout"],
      [vTabSci, "science"],
      [vTabData, "data"],
    ].forEach(([btn, tab]: any) => {
      btn.onclick = () => {
        activeVerifyTab = tab;
        [vTabLayout, vTabSci, vTabData].forEach((b) => b.removeClass("plt-active"));
        btn.addClass("plt-active");
        paintVerify();
      };
    });

    // ── Instant Render & Undo/Redo ──
    const updateUndoButtons = () => {
      undoBtn.disabled = undoStack.length === 0;
      redoBtn.disabled = redoStack.length === 0;
    };
    const pushUndo = () => {
      if (!spec) return;
      undoStack.push(cloneSpec(spec));
      if (undoStack.length > 40) undoStack.shift();
      redoStack.length = 0;
      updateUndoButtons();
    };
    const refreshCanvas = () => {
      if (!spec) return;
      layoutSel.value = spec.layout;
      presetSel.value = spec.journalPreset;
      const defOpt = presetSel.querySelector('option[value="default"]');
      if (defOpt) defOpt.textContent = `默认画布 (${spec.figSize[0]}×${spec.figSize[1]})`;
      paperCard.removeClass("plt-preview-col-1", "plt-preview-col-2");
      if (spec.journalPreset === "nature_1col" || spec.journalPreset === "acs_1col") paperCard.addClass("plt-preview-col-1");
      else if (spec.journalPreset === "nature_2col" || spec.journalPreset === "acs_2col") paperCard.addClass("plt-preview-col-2");

      lastRender = renderStudioSvg(spec, datasets);
      paperCard.replaceChildren(De.sanitizeHTMLToDom(lastRender.svg));

      const lc = lastRender.layoutCheck;
      layoutPill.setText(lc.status === "pass" ? "版式: ✓ 通过" : `版式: ⚠ ${lc.issues.length} 项`);
      layoutPill.toggleClass("plt-ruler-ok", lc.status === "pass");
      layoutPill.toggleClass("plt-ruler-warn", lc.status !== "pass");

      const sc = lastRender.scientificCheck;
      sciPill.setText(sc.hasProcessedCurves ? "溯源: 已处理 (双轨)" : "溯源: raw 原始");
      sciPill.toggleClass("plt-ruler-warn", sc.hasProcessedCurves);
      sciPill.toggleClass("plt-ruler-ok", !sc.hasProcessedCurves);

      paintVerify();
      updateUndoButtons();
    };
    const doUndo = () => {
      const prev = undoStack.pop();
      if (!prev || !spec) return;
      redoStack.push(cloneSpec(spec));
      spec = prev;
      refreshCanvas();
      if (!popover.hasClass("plt-hidden")) paintPopover();
    };
    const doRedo = () => {
      const next = redoStack.pop();
      if (!next || !spec) return;
      undoStack.push(cloneSpec(spec));
      spec = next;
      refreshCanvas();
      if (!popover.hasClass("plt-hidden")) paintPopover();
    };
    undoBtn.onclick = doUndo;
    redoBtn.onclick = doRedo;

    // ── File Chips ──
    const paintFileBar = () => {
      fileBar.empty();
      datasets.forEach((ds) => {
        const chip = fileBar.createSpan({ cls: "plt-studio-filechip", text: `${ds.name} (${ds.domain})` });
        chip.setAttr("title", `${ds.path}\n${ds.rows.length} 行 · ${ds.headers.length} 列`);
      });
    };

    // ── Floating Quick-Tweak Popover ──
    const paintPopover = () => {
      const curSpec = spec;
      if (!curSpec) return;
      popover.empty();
      const pHead = popover.createDiv({ cls: "plt-pop-head" });
      pHead.createSpan({ text: "快速微调（即时刷新 · 固定于画布下方）", cls: "plt-pop-title" });
      const pClose = pHead.createEl("button", { cls: "plt-btn plt-btn-ghost plt-btn-sm", text: "收起 ✕" });
      pClose.onclick = () => popover.addClass("plt-hidden");
      const popGrid = popover.createDiv({ cls: "plt-pop-grid" });
      const bindCommit = (el: HTMLInputElement, fn: () => void) => {
        el.onchange = fn;
        el.addEventListener("keydown", (e: KeyboardEvent) => {
          e.stopPropagation();
          if (e.key === "Enter") {
            e.preventDefault();
            fn();
          }
        });
      };

      const panel = curSpec.panels[activePanelIdx] ?? curSpec.panels[0];
      if (!panel) return;
      const firstSeries = panel.series[0];
      const ds = firstSeries ? datasets.get(firstSeries.datasetId) : Array.from(datasets.values())[0];

      // Section 1: Field confirmation
      if (ds && (firstSeries || ds.workbook)) {
        const fSec = popGrid.createDiv({ cls: "plt-pop-sec" });
        fSec.createDiv({ cls: "plt-pop-label", text: `字段映射${ds.hasGenericHeaders ? "（⚠ 通用列名请确认）" : ""}` });
        if (ds.workbook) {
          const wk = ds.workbook;
          const wRow = fSec.createDiv({ cls: "plt-pop-row" });
          const sheet = wRow.createEl("select", { cls: "plt-input", attr: { "aria-label": "工作表", title: "工作表" } });
          (sheetLists.get(ds.path) || []).forEach((entry) => sheet.createEl("option", { text: `工作表：${entry.name}`, attr: { value: String(entry.index) } }));
          sheet.value = String(wk.sheet_index);
          const headerRow = wRow.createEl("input", { cls: "plt-input", attr: { type: "number", min: "1", step: "1", "aria-label": "表头行", title: "表头行（从 1 开始）" } });
          headerRow.value = String(wk.header_row);
          const applyHeader = wRow.createEl("button", { cls: "plt-btn plt-btn-ghost plt-btn-sm", text: "应用表头行" });
          const feedback = fSec.createDiv({ cls: "plt-pop-label" });
          if (ds.numericColumns.length < 2) feedback.setText("当前工作表没有足够的数字列，请切换工作表或确认表头行。");
          const selectTable = async (header?: number) => {
            const source = plugin.app.vault.getAbstractFileByPath(ds.path);
            if (!(source instanceof De.TFile) || !spec) return;
            if (header !== undefined && (!Number.isInteger(header) || header < 1)) { feedback.setText("表头行应为正整数。"); return; }
            const index = Number(sheet.value);
            sheet.disabled = headerRow.disabled = applyHeader.disabled = true;
            feedback.setText("正在读取工作表…");
            const startingSpec = spec;
            try {
              const next = await readDataset(source, { sheet_index: index, header_row: header });
              if (spec !== startingSpec || datasets.get(ds.id) !== ds) return;
              if (next.ds.numericColumns.length < 2) throw new Error("这一表头下至少需要两列数字数据。");
              if (!panel.series.length) {
                const defaults = createDefaultStudioSpec(next.ds).panels[0]!;
                panel.series = defaults.series;
                panel.xLabel = defaults.xLabel;
                panel.yLabel = defaults.yLabel;
              }
              for (const p of spec.panels) {
                for (const series of p.series.filter((entry) => entry.datasetId === ds.id)) {
                  const cols = next.ds.numericColumns;
                  const previousX = series.xColumn, previousY = series.yColumn;
                  if (!cols.includes(series.xColumn)) series.xColumn = cols[0]!;
                  if (!cols.includes(series.yColumn) || series.yColumn === series.xColumn) series.yColumn = cols.find((col) => col !== series.xColumn)!;
                  if (p.xLabel === previousX) p.xLabel = series.xColumn;
                  if (p.yLabel === previousY) p.yLabel = series.yColumn;
                }
              }
              setDataset(next);
              fieldsConfirmed = false;
              undoStack.length = redoStack.length = 0;
              updateUndoButtons();
              paintFileBar();
              refreshCanvas();
              paintPopover();
            } catch (error: any) {
              sheet.value = String(wk.sheet_index);
              headerRow.value = String(wk.header_row);
              feedback.setText(`读取失败：${error?.message || error}`);
            } finally { sheet.disabled = headerRow.disabled = applyHeader.disabled = false; }
          };
          sheet.onchange = () => void selectTable();
          applyHeader.onclick = () => void selectTable(Number(headerRow.value));
        }
        if (firstSeries) {
          const fRow = fSec.createDiv({ cls: "plt-pop-row" });
          const xSel = fRow.createEl("select", { cls: "plt-input" });
          ds.headers.forEach((h) => xSel.createEl("option", { text: `X: ${h}`, attr: { value: h } }));
          xSel.value = firstSeries.xColumn;
          const ySel = fRow.createEl("select", { cls: "plt-input" });
          ds.headers.forEach((h) => ySel.createEl("option", { text: `Y: ${h}`, attr: { value: h } }));
          ySel.value = firstSeries.yColumn;
          const okBtn = fRow.createEl("button", { cls: "plt-btn plt-btn-ghost plt-btn-sm", text: fieldsConfirmed ? "✓ 已确认" : "确认" });
          xSel.onchange = () => {
            pushUndo();
            panel.series.filter((series) => series.datasetId === ds.id).forEach((series) => (series.xColumn = xSel.value));
            panel.xLabel = xSel.value;
            refreshCanvas();
          };
          ySel.onchange = () => {
            pushUndo();
            firstSeries.yColumn = ySel.value;
            panel.yLabel = ySel.value;
            refreshCanvas();
          };
          okBtn.onclick = () => {
            fieldsConfirmed = true;
            okBtn.setText("✓ 已确认");
          };
        }
      }

      // Section 2: Style & Typography
      const sSec = popGrid.createDiv({ cls: "plt-pop-sec" });
      sSec.createDiv({ cls: "plt-pop-label", text: "图型 · 主题 · 图例 · 标题与字号 (标题 / 轴 / 刻度 / 图例)" });
      const sRowTitle = sSec.createDiv({ cls: "plt-pop-row" });
      const titleInp = sRowTitle.createEl("input", { cls: "plt-input", attr: { type: "text", placeholder: "图表标题" } });
      titleInp.value = panel.title;
      bindCommit(titleInp, () => {
        pushUndo();
        panel.title = titleInp.value.trim();
        refreshCanvas();
      });
      const titleSzInp = sRowTitle.createEl("input", { cls: "plt-input plt-mono plt-pop-num", attr: { type: "text", inputmode: "numeric", title: "标题字号 (10-36)", placeholder: "标题px" } });
      titleSzInp.value = String(curSpec.titleSize);
      bindCommit(titleSzInp, () => {
        pushUndo();
        curSpec.titleSize = Math.min(36, Math.max(10, Number(titleSzInp.value) || 18));
        refreshCanvas();
      });

      const sRow1 = sSec.createDiv({ cls: "plt-pop-row" });
      const kindSel = sRow1.createEl("select", { cls: "plt-input" });
      ([
        ["line", "折线图"],
        ["scatter", "散点图"],
        ["bar", "柱状图"],
      ] as Array<[string, string]>).forEach(([v, t]) => kindSel.createEl("option", { text: t, attr: { value: v } }));
      kindSel.value = panel.kind;
      kindSel.onchange = () => {
        pushUndo();
        panel.kind = kindSel.value as any;
        refreshCanvas();
      };

      const themeSel = sRow1.createEl("select", { cls: "plt-input" });
      ([
        ["publication", "科研出版"],
        ["soft", "柔和展示"],
        ["dark", "深色演示"],
      ] as Array<[string, string]>).forEach(([v, t]) => themeSel.createEl("option", { text: t, attr: { value: v } }));
      themeSel.value = curSpec.theme;
      themeSel.onchange = () => {
        pushUndo();
        curSpec.theme = themeSel.value as StudioThemeId;
        refreshCanvas();
      };

      const legSel = sRow1.createEl("select", { cls: "plt-input" });
      ([
        ["bottom", "图例: 底部"],
        ["right", "图例: 右侧"],
        ["none", "图例: 隐藏"],
      ] as Array<[string, string]>).forEach(([v, t]) => legSel.createEl("option", { text: t, attr: { value: v } }));
      legSel.value = curSpec.legend;
      legSel.onchange = () => {
        pushUndo();
        curSpec.legend = legSel.value as any;
        refreshCanvas();
      };

      const sRow2 = sSec.createDiv({ cls: "plt-pop-row plt-pop-wrap" });
      const lwInp = sRow2.createEl("input", { cls: "plt-input plt-mono plt-pop-num", attr: { type: "text", inputmode: "decimal", title: "线宽 (1-6)", placeholder: "线宽" } });
      lwInp.value = String(curSpec.lineWidth);
      bindCommit(lwInp, () => {
        pushUndo();
        curSpec.lineWidth = Math.min(6, Math.max(0.5, Number(lwInp.value) || 2.2));
        refreshCanvas();
      });
      const lblSzInp = sRow2.createEl("input", { cls: "plt-input plt-mono plt-pop-num", attr: { type: "text", inputmode: "numeric", title: "轴标题字号 (8-28)", placeholder: "轴字号" } });
      lblSzInp.value = String(curSpec.labelSize);
      bindCommit(lblSzInp, () => {
        pushUndo();
        curSpec.labelSize = Math.min(28, Math.max(8, Number(lblSzInp.value) || 14));
        refreshCanvas();
      });
      const tickSzInp = sRow2.createEl("input", { cls: "plt-input plt-mono plt-pop-num", attr: { type: "text", inputmode: "numeric", title: "刻度字号 (6-24)", placeholder: "刻度px" } });
      tickSzInp.value = String(curSpec.tickSize);
      bindCommit(tickSzInp, () => {
        pushUndo();
        curSpec.tickSize = Math.min(24, Math.max(6, Number(tickSzInp.value) || 12));
        refreshCanvas();
      });
      const legSzInp = sRow2.createEl("input", { cls: "plt-input plt-mono plt-pop-num", attr: { type: "text", inputmode: "numeric", title: "图例字号 (8-24)", placeholder: "图例px" } });
      legSzInp.value = String(curSpec.legendSize ?? 11);
      bindCommit(legSzInp, () => {
        pushUndo();
        curSpec.legendSize = Math.min(24, Math.max(8, Number(legSzInp.value) || 11));
        refreshCanvas();
      });
      const gridBtn = sRow2.createEl("button", { cls: "plt-btn plt-btn-ghost plt-btn-sm", text: curSpec.showGrid ? "网格: 开" : "网格: 关" });
      gridBtn.onclick = () => {
        pushUndo();
        curSpec.showGrid = !curSpec.showGrid;
        gridBtn.setText(curSpec.showGrid ? "网格: 开" : "网格: 关");
        refreshCanvas();
      };
      const boxBtn = sRow2.createEl("button", { cls: "plt-btn plt-btn-ghost plt-btn-sm", text: curSpec.spines.top ? "全框: 开" : "全框: 关" });
      boxBtn.onclick = () => {
        pushUndo();
        const next = !curSpec.spines.top;
        curSpec.spines = { top: next, right: next, left: true, bottom: true };
        boxBtn.setText(next ? "全框: 开" : "全框: 关");
        refreshCanvas();
        paintPopover();
      };

      // Section 2b: Border width, 4-side spines & canvas size
      const bSec = popGrid.createDiv({ cls: "plt-pop-sec" });
      bSec.createDiv({ cls: "plt-pop-label", text: "边框粗细 · 四边显示 · 画布尺寸 (px)" });
      const bRow1 = bSec.createDiv({ cls: "plt-pop-row plt-pop-wrap" });
      const bwInp = bRow1.createEl("input", { cls: "plt-input plt-mono plt-pop-num", attr: { type: "text", inputmode: "decimal", title: "边框粗细 (pt)", placeholder: "框粗" } });
      bwInp.value = String(curSpec.borderWidth);
      bindCommit(bwInp, () => {
        pushUndo();
        curSpec.borderWidth = Math.min(4, Math.max(0.5, Number(bwInp.value) || 1.4));
        refreshCanvas();
      });
      (["top", "bottom", "left", "right"] as Array<keyof typeof curSpec.spines>).forEach((side) => {
        const lbl = { top: "上", bottom: "下", left: "左", right: "右" }[side];
        const sb = bRow1.createEl("button", {
          cls: `plt-btn plt-btn-sm ${curSpec.spines[side] ? "plt-btn-primary" : "plt-btn-ghost"}`,
          text: lbl,
          attr: { title: `切换${lbl}边框` },
        });
        sb.onclick = () => {
          pushUndo();
          curSpec.spines[side] = !curSpec.spines[side];
          refreshCanvas();
          paintPopover();
        };
      });
      const bRow2 = bSec.createDiv({ cls: "plt-pop-row" });
      const fwInp = bRow2.createEl("input", { cls: "plt-input plt-mono", attr: { type: "text", inputmode: "numeric", title: "画布宽度 (px)", placeholder: "宽" } });
      fwInp.value = String(curSpec.figSize[0]);
      const fhInp = bRow2.createEl("input", { cls: "plt-input plt-mono", attr: { type: "text", inputmode: "numeric", title: "画布高度 (px)", placeholder: "高" } });
      fhInp.value = String(curSpec.figSize[1]);
      const onFigSize = () => {
        pushUndo();
        const w = Math.min(2400, Math.max(300, Math.round(Number(fwInp.value) || 1000)));
        const h = Math.min(1800, Math.max(250, Math.round(Number(fhInp.value) || 620)));
        curSpec.figSize = [w, h];
        refreshCanvas();
      };
      bindCommit(fwInp, onFigSize);
      bindCommit(fhInp, onFigSize);

      // Section 2c: Axis labels, ranges & ticks
      const aSec = popGrid.createDiv({ cls: "plt-pop-sec" });
      aSec.createDiv({ cls: "plt-pop-label", text: "坐标轴标签 · 范围 · 刻度数" });
      const aRow1 = aSec.createDiv({ cls: "plt-pop-row" });
      const xlInp = aRow1.createEl("input", { cls: "plt-input", attr: { type: "text", placeholder: "X 轴标签" } });
      xlInp.value = panel.xLabel;
      bindCommit(xlInp, () => {
        pushUndo();
        panel.xLabel = xlInp.value.trim();
        refreshCanvas();
      });
      const ylInp = aRow1.createEl("input", { cls: "plt-input", attr: { type: "text", placeholder: "Y 轴标签" } });
      ylInp.value = panel.yLabel;
      bindCommit(ylInp, () => {
        pushUndo();
        panel.yLabel = ylInp.value.trim();
        refreshCanvas();
      });
      const tcInp = aRow1.createEl("input", { cls: "plt-input plt-mono plt-pop-num", attr: { type: "text", inputmode: "numeric", title: "刻度数量", placeholder: "刻度" } });
      tcInp.value = String(curSpec.tickCount);
      bindCommit(tcInp, () => {
        pushUndo();
        curSpec.tickCount = Math.min(15, Math.max(2, Math.round(Number(tcInp.value) || 6)));
        refreshCanvas();
      });
      const aRow2 = aSec.createDiv({ cls: "plt-pop-row" });
      const xMinInp = aRow2.createEl("input", { cls: "plt-input plt-mono", attr: { type: "text", inputmode: "decimal", placeholder: "X 最小" } });
      const xMaxInp = aRow2.createEl("input", { cls: "plt-input plt-mono", attr: { type: "text", inputmode: "decimal", placeholder: "X 最大" } });
      xMinInp.value = panel.xRange ? String(panel.xRange[0]) : "";
      xMaxInp.value = panel.xRange ? String(panel.xRange[1]) : "";
      const onXRange = () => {
        pushUndo();
        const lo = Number(xMinInp.value), hi = Number(xMaxInp.value);
        panel.xRange = xMinInp.value.trim() !== "" && xMaxInp.value.trim() !== "" && Number.isFinite(lo) && Number.isFinite(hi) && lo < hi ? [lo, hi] : null;
        refreshCanvas();
      };
      bindCommit(xMinInp, onXRange);
      bindCommit(xMaxInp, onXRange);
      const yMinInp = aRow2.createEl("input", { cls: "plt-input plt-mono", attr: { type: "text", inputmode: "decimal", placeholder: "Y 最小" } });
      const yMaxInp = aRow2.createEl("input", { cls: "plt-input plt-mono", attr: { type: "text", inputmode: "decimal", placeholder: "Y 最大" } });
      yMinInp.value = panel.yRange ? String(panel.yRange[0]) : "";
      yMaxInp.value = panel.yRange ? String(panel.yRange[1]) : "";
      const onYRange = () => {
        pushUndo();
        const lo = Number(yMinInp.value), hi = Number(yMaxInp.value);
        panel.yRange = yMinInp.value.trim() !== "" && yMaxInp.value.trim() !== "" && Number.isFinite(lo) && Number.isFinite(hi) && lo < hi ? [lo, hi] : null;
        refreshCanvas();
      };
      bindCommit(yMinInp, onYRange);
      bindCommit(yMaxInp, onYRange);

      // Section 3: Processing quick toggles
      const pSec = popGrid.createDiv({ cls: "plt-pop-sec plt-pop-span" });
      pSec.createDiv({ cls: "plt-pop-label", text: "谱图处理（双轨溯源，不改原文件）" });
      const pRow = pSec.createDiv({ cls: "plt-pop-row plt-pop-wrap" });
      const hasOp = (t: ProcessingOp["type"]) => panel.series.some((s) => s.ops.some((o) => o.type === t));

      const mkProcBtn = (label: string, active: boolean, onClick: () => void) => {
        const b = pRow.createEl("button", { cls: `plt-btn plt-btn-sm ${active ? "plt-btn-primary" : "plt-btn-ghost"}`, text: label });
        b.onclick = () => {
          pushUndo();
          onClick();
          refreshCanvas();
          paintPopover();
        };
      };

      mkProcBtn("归一化 [0,1]", hasOp("normalize"), () => {
        const on = hasOp("normalize");
        panel.series.forEach((s) => {
          s.ops = s.ops.filter((o) => o.type !== "normalize");
          if (!on) s.ops.push({ type: "normalize", mode: "minmax" });
        });
      });
      mkProcBtn("平滑去噪", hasOp("smooth"), () => {
        const on = hasOp("smooth");
        panel.series.forEach((s) => {
          s.ops = s.ops.filter((o) => o.type !== "smooth");
          if (!on) s.ops.unshift({ type: "smooth", window: 7 });
        });
      });
      mkProcBtn("线性基线扣减", hasOp("baseline"), () => {
        const on = hasOp("baseline");
        panel.series.forEach((s) => {
          s.ops = s.ops.filter((o) => o.type !== "baseline");
          if (!on) s.ops.unshift({ type: "baseline" });
        });
      });
      mkProcBtn("瀑布堆叠", hasOp("stack_offset"), () => {
        const on = hasOp("stack_offset");
        panel.series.forEach((s, idx) => {
          s.ops = s.ops.filter((o) => o.type !== "stack_offset");
          if (!on) s.ops.push({ type: "stack_offset", offset: idx * 1.15 });
        });
      });
      mkProcBtn("对比原始曲线", panel.series.some((s) => s.compareRaw), () => {
        const on = panel.series.some((s) => s.compareRaw);
        panel.series.forEach((s) => (s.compareRaw = !on));
      });
      mkProcBtn("标出主峰", panel.showPeaks, () => {
        panel.showPeaks = !panel.showPeaks;
      });
    };

    tweakBtn.onclick = () => {
      const nextHidden = !popover.hasClass("plt-hidden");
      popover.toggleClass("plt-hidden", nextHidden);
      hSplit.toggleClass("plt-hidden", nextHidden);
      popover.setCssStyles({ display: nextHidden ? "none" : "" });
      hSplit.setCssStyles({ display: nextHidden ? "none" : "" });
      if (!nextHidden) paintPopover();
    };

    layoutSel.onchange = () => {
      const curSpec = spec;
      if (!curSpec) return;
      pushUndo();
      curSpec.layout = layoutSel.value as any;
      const needed = curSpec.layout === "1x1" ? 1 : curSpec.layout === "2x2" ? 4 : 2;
      const labels = ["a", "b", "c", "d"];
      while (curSpec.panels.length < needed) {
        const idx = curSpec.panels.length;
        const first = curSpec.panels[0];
        const lbl = labels[idx] ?? String(idx + 1);
        if (!first) break;
        curSpec.panels.push({
          ...first,
          id: `panel-${lbl}`,
          label: lbl,
          title: `Panel ${lbl}`,
          series: first.series.map((s) => ({ ...s, id: `${s.id}-${lbl}`, ops: [...s.ops] })),
          annotations: [],
          bands: [],
        });
      }
      refreshCanvas();
    };

    presetSel.onchange = () => {
      if (!spec) return;
      pushUndo();
      spec.journalPreset = presetSel.value as JournalPresetId;
      refreshCanvas();
    };

    // ── Add comparison file modal ──
    addFileBtn.onclick = () => {
      const allFiles = plugin.app.vault
        .getFiles()
        .filter((f: any) => deps.isPlotData({ path: f.path }))
        .sort((a: any, b: any) => a.path.localeCompare(b.path));
      if (!allFiles.length) {
        new De.Notice("库中没有其他可绘制的 CSV/TSV/TXT/DAT 文件");
        return;
      }
      const pickModal = new De.Modal(plugin.app);
      pickModal.onOpen = () => {
        const el = pickModal.contentEl;
        el.empty();
        el.createEl("h3", { text: "添加对比数据文件" });
        const sel = el.createEl("select", { cls: "plt-input" });
        allFiles.forEach((f: any) => sel.createEl("option", { text: f.path, attr: { value: f.path } }));
        const modeSel = el.createEl("select", { cls: "plt-input" });
        modeSel.createEl("option", { text: "叠加到当前图 (Panel a)", attr: { value: "overlay" } });
        modeSel.createEl("option", { text: "放入新面板 (自动拆分为左右双图)", attr: { value: "panel" } });
        const row = el.createDiv({ cls: "plt-pop-row" });
        const cancel = row.createEl("button", { cls: "plt-btn plt-btn-ghost", text: "取消" });
        const add = row.createEl("button", { cls: "plt-btn plt-btn-primary", text: "添加" });
        cancel.onclick = () => pickModal.close();
        add.onclick = async () => {
          const targetPath = sel.value;
          const targetFile = plugin.app.vault.getAbstractFileByPath(targetPath);
          if (!(targetFile instanceof De.TFile) || !spec) return;
          try {
            if (datasets.has(targetPath)) throw new Error("此文件已在画布中，使用字段映射切换工作表。");
            const loaded = await readDataset(targetFile);
            const { ds } = loaded;
            setDataset(loaded);
            paintFileBar();
            const xCol = ds.headers[0] || "";
            const yCol = ds.numericColumns.find((c) => c !== xCol) || ds.headers[1] || "";
            const newSeries = {
              id: `${ds.id}::${yCol}::${Date.now()}`,
              datasetId: ds.id,
              xColumn: xCol,
              yColumn: yCol,
              label: ds.name.replace(/\.(txt|csv|tsv|dat)$/i, ""),
              ops: [] as ProcessingOp[],
            };
            if (modeSel.value === "panel") {
              spec.layout = "1x2";
              if (spec.panels.length < 2) {
                spec.panels.push({
                  id: "panel-b",
                  label: "b",
                  title: ds.name.replace(/\.(txt|csv|tsv|dat)$/i, ""),
                  xLabel: xCol,
                  yLabel: yCol,
                  kind: "line",
                  xRange: null,
                  yRange: null,
                  showPeaks: true,
                  annotations: [],
                  bands: [],
                  series: [newSeries],
                });
              } else {
                spec.panels[1]?.series.push(newSeries);
              }
            } else {
              spec.panels[0]?.series.push(newSeries);
            }
            refreshCanvas();
            addAgentMsg(`已加载对比文件 <code>${ds.name}</code>（${ds.rows.length} 行），并更新画布。`);
            pickModal.close();
          } catch (err: any) {
            new De.Notice(`读取失败：${err?.message || err}`);
          }
        };
      };
      pickModal.open();
    };

    // ── Export SVG / PNG / Save to Materials ──
    const exportBasePath = () => {
      const rootFolder = schMaterialsRoot(plugin);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23);
      return `${rootFolder}/_analysis/${slugify(item.path.split("/").pop() || "plot")}-${stamp}`;
    };

    exportSvgBtn.onclick = async () => {
      if (!lastRender) return;
      const folder = exportBasePath();
      await plugin.app.vault.adapter.mkdir(folder).catch(() => {});
      const outPath = `${folder}/figure.svg`;
      await plugin.app.vault.adapter.write(outPath, lastRender.svg);
      new De.Notice(`已导出 SVG：${outPath}`);
      try {
        plugin.app.showInFolder(outPath);
      } catch (_) {}
    };

    exportPngBtn.onclick = async () => {
      if (!lastRender || !spec) return;
      try {
        const [w, h] = spec.figSize;
        const scale = 2;
        const canvasEl = document.createElement("canvas");
        canvasEl.width = w * scale;
        canvasEl.height = h * scale;
        const ctx = canvasEl.getContext("2d");
        if (!ctx) throw new Error("无法创建画布上下文");
        const blob = new Blob([lastRender.svg], { type: "image/svg+xml;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const img = new Image();
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error("SVG 转 PNG 失败"));
          img.src = url;
        });
        ctx.drawImage(img, 0, 0, canvasEl.width, canvasEl.height);
        URL.revokeObjectURL(url);
        const pngBlob = await new Promise<Blob | null>((res) => canvasEl.toBlob(res, "image/png"));
        if (!pngBlob) throw new Error("PNG 编码失败");
        const buf = await pngBlob.arrayBuffer();
        const folder = exportBasePath();
        await plugin.app.vault.adapter.mkdir(folder).catch(() => {});
        const outPath = `${folder}/figure.png`;
        await plugin.app.vault.adapter.writeBinary(outPath, buf);
        new De.Notice(`已导出高清 PNG (2x)：${outPath}`);
        try {
          plugin.app.showInFolder(outPath);
        } catch (_) {}
      } catch (err: any) {
        new De.Notice(`导出 PNG 失败：${err?.message || err}`);
      }
    };

    const ensureVaultFolder = async (folderPath: string) => {
      const parts = folderPath.split("/").filter(Boolean);
      let acc = "";
      for (const seg of parts) {
        acc = acc ? `${acc}/${seg}` : seg;
        if (!plugin.app.vault.getAbstractFileByPath(acc)) {
          await plugin.app.vault.createFolder(acc).catch(() => {});
        }
      }
      await plugin.app.vault.adapter.mkdir(folderPath).catch(() => {});
    };

    const writeVaultText = async (targetPath: string, content: string) => {
      const existing = plugin.app.vault.getAbstractFileByPath(targetPath);
      if (existing instanceof De.TFile) {
        await plugin.app.vault.modify(existing, content);
      } else {
        try {
          await plugin.app.vault.create(targetPath, content);
        } catch (_) {
          await plugin.app.vault.adapter.write(targetPath, content);
        }
      }
    };

    saveReportBtn.onclick = async () => {
      if (!lastRender || !spec) return;
      const rendered = lastRender;
      const savedSpec = cloneSpec(spec);
      const savedDatasets = Array.from(datasets.values());
      const rootFolder = schMaterialsRoot(plugin);
      const isComposite = savedDatasets.length > 1 || savedSpec.layout !== "1x1";
      const folder = exportBasePath();
      await ensureVaultFolder(folder);
      const svgPath = `${folder}/plot.svg`;
      const reportPath = `${folder}/plot-report.md`;
      const manifestPath = `${folder}/plot-manifest.json`;
      await writeVaultText(svgPath, rendered.svg);

      let standalonePath = "";
      if (isComposite) {
        const compDir = `${rootFolder}/组图`;
        await ensureVaultFolder(compDir);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const titleSlug = slugify(savedSpec.panels[0]?.title || "composite-figure");
        standalonePath = `${compDir}/${titleSlug}-${stamp}.svg`;
        await writeVaultText(standalonePath, rendered.svg);
        await plugin.updateData((state: any) => {
          state.materialLibrary ||= { items: [] };
          state.materialLibrary.items ||= [];
          if (!state.materialLibrary.items.some((entry: any) => entry?.path === standalonePath)) {
            state.materialLibrary.items.unshift({
              id: `composite:${standalonePath}`,
              name: standalonePath.split("/").pop() || "组图.svg",
              displayName: savedSpec.panels[0]?.title || "多面板组图",
              path: standalonePath,
              category: "组图",
              addedAt: new Date().toISOString(),
            });
          }
        });
      }

      const manifest = {
        skill: "sch-data-plot-v2",
        created_at: new Date().toISOString(),
        is_composite: isComposite,
        source: { path: isComposite ? "" : item.path, ...(isComposite ? {} : savedDatasets.find((d) => d.path === item.path)?.workbook) },
        sources: savedDatasets.map((d) => ({
          path: d.path,
          encoding: d.encoding,
          skipped_lines: d.skippedLines,
          rows: d.rows.length,
          ...d.workbook,
        })),
        plot: {
          title: savedSpec.panels[0]?.title || item.name || item.path.split("/").pop() || "科研图表",
          layout: savedSpec.layout,
          journal_preset: savedSpec.journalPreset,
          layout_check: rendered.layoutCheck,
          scientific_check: rendered.scientificCheck,
        },
        studio_spec: savedSpec,
        outputs: isComposite && standalonePath ? [standalonePath, svgPath, reportPath, manifestPath] : [svgPath, reportPath, manifestPath],
      };
      const curvesMd = rendered.scientificCheck.curves
        .map(
          (c) =>
            `- [Panel ${c.panel}] **${c.curve}** (${c.pointCount} pts, \`${c.dataBasis}\`${c.processingSteps.length ? `: ${c.processingSteps.join(", ")}` : ""}): Peak=(${c.peak.x}, ${c.peak.y}), Integral=${c.integral}`,
        )
        .join("\n");
      const workbookMd = savedDatasets.filter((d) => d.workbook).map((d) => {
        const w = d.workbook!;
        return `- ${d.path} · ${w.sheet} · 表头第 ${w.header_row} 行 · formula_mode: cached · 无缓存公式 ${w.missing_formula_cache} 个 · SHA-256 ${w.sha256}\n`;
      }).join("");
      const report = `# ${savedSpec.panels[0]?.title || "科研图表"}\n\n- Source: \`${isComposite ? savedDatasets.map((d) => d.path).join(", ") : item.path}\`\n- Preset: \`${savedSpec.journalPreset}\`\n- Layout Check: \`${rendered.layoutCheck.status}\`\n\n## Scientific Provenance\n${workbookMd}${curvesMd}\n\n![[plot.svg]]\n`;
      await writeVaultText(reportPath, report);
      await writeVaultText(manifestPath, JSON.stringify(manifest, null, 2));
      if (!isComposite) await refreshVersionList(manifestPath);
      await deps.appendAudit(plugin, item.path, {
        actor: "用户",
        action: isComposite ? "保存组图至素材库" : "导出图表与核验报告",
        detail: `${savedSpec.layout} · ${savedSpec.journalPreset}`,
        status: "done",
      });
      new De.Notice(
        isComposite
          ? `已将组图单独保存至 ${standalonePath}`
          : `已保存图表并关联到 ${item.path.split("/").pop()}`,
      );
    };

    // ── Smart Compound Agent Handler ──
    const applyCommand = async (rawText: string) => {
      const curSpec = spec;
      if (!curSpec) return;
      const text = rawText.trim();
      if (!text) return;
      addUserMsg(text);
      history.push({ role: "user", content: text });

      const applied: string[] = [];
      const panel = curSpec.panels[activePanelIdx] ?? curSpec.panels[0];
      if (!panel) return;
      const beforeSnapshot = cloneSpec(curSpec);

      // 1) Local fast compound parsing (0ms)
      if (/重置处理|原始数据|取消处理/.test(text)) {
        panel.series.forEach((s) => {
          s.ops = [];
          s.compareRaw = false;
        });
        applied.push("已恢复原始数据 (raw)");
      } else {
        if (/归一化/.test(text)) {
          const mode = /最大值/.test(text) ? "max" : "minmax";
          panel.series.forEach((s) => {
            s.ops = s.ops.filter((o) => o.type !== "normalize");
            s.ops.push({ type: "normalize", mode });
          });
          applied.push(mode === "max" ? "最大值归一化" : "最小-最大归一化 [0,1]");
        }
        if (/平滑|去噪/.test(text)) {
          panel.series.forEach((s) => {
            s.ops = s.ops.filter((o) => o.type !== "smooth");
            s.ops.unshift({ type: "smooth", window: 7 });
          });
          applied.push("移动平均平滑 (w=7)");
        }
        if (/基线/.test(text)) {
          panel.series.forEach((s) => {
            s.ops = s.ops.filter((o) => o.type !== "baseline");
            s.ops.unshift({ type: "baseline" });
          });
          applied.push("线性基线扣减");
        }
        if (/瀑布|堆叠|错开/.test(text)) {
          panel.series.forEach((s, idx) => {
            s.ops = s.ops.filter((o) => o.type !== "stack_offset");
            s.ops.push({ type: "stack_offset", offset: idx * 1.15 });
          });
          applied.push("纵向瀑布堆叠");
        }
        if (/对比原始/.test(text)) {
          panel.series.forEach((s) => (s.compareRaw = true));
          applied.push("叠加原始虚线对比");
        }
      }

      if (/nature\s*单栏|89\s*mm/i.test(text)) {
        curSpec.journalPreset = "nature_1col";
        applied.push("Nature 单栏 (89 mm)");
      } else if (/nature\s*双栏|183\s*mm/i.test(text)) {
        curSpec.journalPreset = "nature_2col";
        applied.push("Nature 双栏 (183 mm)");
      } else if (/acs\s*单栏|84\s*mm/i.test(text)) {
        curSpec.journalPreset = "acs_1col";
        applied.push("ACS 单栏 (84 mm)");
      } else if (/acs\s*双栏|178\s*mm/i.test(text)) {
        curSpec.journalPreset = "acs_2col";
        applied.push("ACS 双栏 (178 mm)");
      }

      if (/左右双图|双面板/.test(text)) {
        layoutSel.value = "1x2";
        layoutSel.onchange?.(new Event("change"));
        applied.push("切换为左右双图 (1×2)");
      } else if (/单图/.test(text)) {
        curSpec.layout = "1x1";
        applied.push("切换为单图 (1×1)");
      }

      if (/散点/.test(text)) {
        panel.kind = "scatter";
        applied.push("散点图");
      } else if (/柱状/.test(text)) {
        panel.kind = "bar";
        applied.push("柱状图");
      } else if (/折线/.test(text)) {
        panel.kind = "line";
        applied.push("折线图");
      }

      if (/标出?主?峰|峰值/.test(text)) {
        panel.showPeaks = !/隐藏|取消|去掉/.test(text);
        applied.push(panel.showPeaks ? "显示峰值标记" : "隐藏峰值标记");
      }
      if (/图例放?右/.test(text)) {
        curSpec.legend = "right";
        applied.push("图例放右侧");
      } else if (/图例放?底|图例放?下/.test(text)) {
        curSpec.legend = "bottom";
        applied.push("图例放底部");
      } else if (/隐藏图例|去掉图例/.test(text)) {
        curSpec.legend = "none";
        applied.push("隐藏图例");
      }
      if (/完整边框|四边边框/.test(text)) {
        curSpec.spines = { top: true, right: true, left: true, bottom: true };
        applied.push("开启四边完整边框");
      }
      if (/隐藏网格|去掉网格|无网格/.test(text)) {
        curSpec.showGrid = false;
        applied.push("关闭网格");
      } else if (/显示网格|加网格/.test(text)) {
        curSpec.showGrid = true;
        applied.push("开启网格");
      }
      const titleMatch = text.match(/标题(?:改为|设为|为|：|:)\s*([^\n，,；;]+)/);
      if (titleMatch?.[1]) {
        panel.title = titleMatch[1].trim().slice(0, 120);
        applied.push(`标题 → ${panel.title}`);
      }
      const lwMatch = text.match(/线宽(?:改为|设为|为)?\s*(\d+(?:\.\d+)?)/);
      if (lwMatch) {
        curSpec.lineWidth = Math.min(6, Math.max(1, Number(lwMatch[1])));
        applied.push(`线宽 → ${curSpec.lineWidth}`);
      }
      const xrMatch = text.match(/x\s*(?:范围|区间)(?:设为|改为)?\s*(-?\d+(?:\.\d+)?)\s*(?:到|[-~—])\s*(-?\d+(?:\.\d+)?)/i);
      if (xrMatch) {
        const lo = Number(xrMatch[1]);
        const hi = Number(xrMatch[2]);
        if (lo < hi) {
          panel.xRange = [lo, hi];
          applied.push(`X 区间 → [${lo}, ${hi}]`);
        }
      }
      const vlineMatch = text.match(/在\s*(-?\d+(?:\.\d+)?)\s*加?(?:垂直)?参考线/);
      if (vlineMatch) {
        const v = Number(vlineMatch[1]);
        panel.annotations.push({ id: `ann-${Date.now()}`, type: "vline", value: v, label: `Ref ${v}` });
        applied.push(`参考线 @ ${v}`);
      }
      const sizeMatch = text.match(/(?:尺寸|大小|画布)[^\d]{0,12}(\d{3,4})\s*[,，×xX*\s]\s*(\d{3,4})/);
      if (sizeMatch?.[1] && sizeMatch?.[2]) {
        const w = Math.min(2400, Math.max(300, Math.round(Number(sizeMatch[1]))));
        const h = Math.min(1800, Math.max(250, Math.round(Number(sizeMatch[2]))));
        curSpec.figSize = [w, h];
        applied.push(`画布尺寸 ${w}×${h}`);
      }

      if (applied.length > 0) {
        undoStack.push(beforeSnapshot);
        if (undoStack.length > 40) undoStack.shift();
        redoStack.length = 0;
        refreshCanvas();
        const reply = `已即时更新画布：<strong>${applied.join("、")}</strong>。可在下方核验栏查看最新字号与数据溯源。`;
        addAgentMsg(reply);
        history.push({ role: "assistant", content: reply.replace(/<[^>]+>/g, "") });
        return;
      }

      // 2) Complex / exploratory query -> Full-context read-only Agent
      const thinking = addThinkingMsg("正在结合数据特征与核验状态思考…");
      try {
        const dsSummary = Array.from(datasets.values())
          .map((d) => `${d.name} (${d.domain}, ${d.rows.length}行, 列: ${d.headers.join(", ")})`)
          .join("; ");
        const curRender = lastRender as { layoutCheck: LayoutCheckResult; scientificCheck: ScientificCheckResult } | null;
        const curveSummary = (curRender?.scientificCheck.curves || [])
          .map((c) => `${c.curve}: peak=(${c.peak.x}, ${c.peak.y}), range=[${c.searchRange[0]}, ${c.searchRange[1]}], basis=${c.dataBasis}`)
          .join("; ");
        const recentHistory = history
          .slice(-6)
          .map((h) => `${h.role === "user" ? "用户" : "助手"}: ${h.content.slice(0, 300)}`)
          .join("\n");
        const prompt = [
          "你是 Scholarium 全感知科研绘图助手。请结合数据画像和对话历史响应用户。",
          "重要规则：只要用户要求修改图表（或确认执行之前的修改建议，例如说“进行修改/确认/执行/按你说的改”），你必须在回复末尾附带一个 ```json ... ``` 代码块，仅包含需要修改的字段！",
          "支持字段：title, x_label, y_label, plot_kind('line'|'scatter'|'bar'), fig_size([width,height]), x_range([min,max]|null), y_range([min,max]|null), tick_count(2-15), tick_size(6-24), label_size(8-28), title_size(10-36), line_width(0.5-6), border_width(0.5-4), spines({top,right,left,bottom}), legend('bottom'|'right'|'none'), show_grid(bool), show_peaks(bool), journal_preset('default'|'nature_1col'|'nature_2col'|'acs_1col'|'acs_2col'), theme('publication'|'soft'|'dark'), annotations([{type:'vline'|'hline',value,label}]), bands([{axis:'x'|'y',min,max,label}]).",
          `已加载数据：${dsSummary}`,
          `当前曲线统计：${curveSummary}`,
          `当前画布：layout=${curSpec.layout}, preset=${curSpec.journalPreset}, title=${panel.title}, x_label=${panel.xLabel}, y_label=${panel.yLabel}, tick_count=${curSpec.tickCount}, tick_size=${curSpec.tickSize}, label_size=${curSpec.labelSize}`,
          `版式检查：${curRender?.layoutCheck.presetLabel || "默认"}，状态 ${curRender?.layoutCheck.status || "-"}`,
          recentHistory ? `最近对话：\n${recentHistory}` : "",
          `用户最新输入：${text}`,
        ].filter(Boolean).join("\n");
        const replyText = String((await schMaterialRunPlotAgent(plugin, prompt)) || "");
        thinking.remove();

        // Parse & execute any JSON patch returned by the Agent
        let parsedPatch: any = null;
        const fenced = replyText.match(/```json\s*([\s\S]*?)```/i) || replyText.match(/(\{[\s\S]*"(?:title|fig_size|x_range|y_range|tick_count|spines|y_label|x_label|journal_preset|tick_size|label_size|show_grid|legend|line_width|annotations|bands|plot_kind|theme)"[\s\S]*\})/);
        if (fenced?.[1]) {
          try {
            parsedPatch = JSON.parse(fenced[1].trim());
          } catch (_) {}
        }
        const appliedFromAgent: string[] = [];
        if (parsedPatch && typeof parsedPatch === "object") {
          const p = parsedPatch.chart_style && typeof parsedPatch.chart_style === "object"
            ? { ...parsedPatch, ...parsedPatch.chart_style }
            : parsedPatch;
          const snap = cloneSpec(curSpec);
          if (typeof p.title === "string" && p.title.trim()) { panel.title = p.title.trim().slice(0, 120); appliedFromAgent.push(`标题`); }
          if (typeof p.x_label === "string") { panel.xLabel = p.x_label.trim().slice(0, 60); appliedFromAgent.push(`X 轴标签`); }
          if (typeof p.y_label === "string") { panel.yLabel = p.y_label.trim().slice(0, 60); appliedFromAgent.push(`Y 轴标签`); }
          if (["line", "scatter", "bar"].includes(String(p.plot_kind || "").toLowerCase())) { panel.kind = String(p.plot_kind).toLowerCase() as any; appliedFromAgent.push(`图型`); }
          if (Array.isArray(p.fig_size) && p.fig_size.length === 2) {
            const w = Math.min(2400, Math.max(300, Math.round(Number(p.fig_size[0]))));
            const h = Math.min(1800, Math.max(250, Math.round(Number(p.fig_size[1]))));
            if (Number.isFinite(w) && Number.isFinite(h)) {
              curSpec.figSize = [w, h];
              appliedFromAgent.push(`画布尺寸 ${w}×${h}`);
            }
          }
          if (p.x_range === null) { panel.xRange = null; appliedFromAgent.push(`重置 X 范围`); }
          else if (Array.isArray(p.x_range) && p.x_range.length === 2 && Number(p.x_range[0]) < Number(p.x_range[1])) {
            panel.xRange = [Number(p.x_range[0]), Number(p.x_range[1])];
            appliedFromAgent.push(`X 范围 [${panel.xRange[0]}, ${panel.xRange[1]}]`);
          }
          if (p.y_range === null) { panel.yRange = null; appliedFromAgent.push(`重置 Y 范围`); }
          else if (Array.isArray(p.y_range) && p.y_range.length === 2 && Number(p.y_range[0]) < Number(p.y_range[1])) {
            panel.yRange = [Number(p.y_range[0]), Number(p.y_range[1])];
            appliedFromAgent.push(`Y 范围 [${panel.yRange[0]}, ${panel.yRange[1]}]`);
          }
          if (Number.isFinite(Number(p.tick_count))) { curSpec.tickCount = Math.min(15, Math.max(2, Math.round(Number(p.tick_count)))); appliedFromAgent.push(`刻度数 ${curSpec.tickCount}`); }
          if (Number.isFinite(Number(p.tick_size))) { curSpec.tickSize = Math.min(24, Math.max(6, Number(p.tick_size))); appliedFromAgent.push(`刻度字号 ${curSpec.tickSize}`); }
          if (Number.isFinite(Number(p.label_size))) { curSpec.labelSize = Math.min(28, Math.max(8, Number(p.label_size))); appliedFromAgent.push(`轴标签字号 ${curSpec.labelSize}`); }
          if (Number.isFinite(Number(p.title_size))) { curSpec.titleSize = Math.min(36, Math.max(10, Number(p.title_size))); appliedFromAgent.push(`标题字号 ${curSpec.titleSize}`); }
          if (Number.isFinite(Number(p.legend_size))) { curSpec.legendSize = Math.min(24, Math.max(8, Number(p.legend_size))); appliedFromAgent.push(`图例字号 ${curSpec.legendSize}`); }
          if (Number.isFinite(Number(p.line_width))) { curSpec.lineWidth = Math.min(6, Math.max(0.5, Number(p.line_width))); appliedFromAgent.push(`线宽 ${curSpec.lineWidth}`); }
          if (Number.isFinite(Number(p.border_width))) { curSpec.borderWidth = Math.min(4, Math.max(0.5, Number(p.border_width))); appliedFromAgent.push(`边框粗细 ${curSpec.borderWidth}`); }
          if (p.spines && typeof p.spines === "object") {
            curSpec.spines = {
              top: typeof p.spines.top === "boolean" ? p.spines.top : curSpec.spines.top,
              right: typeof p.spines.right === "boolean" ? p.spines.right : curSpec.spines.right,
              left: typeof p.spines.left === "boolean" ? p.spines.left : curSpec.spines.left,
              bottom: typeof p.spines.bottom === "boolean" ? p.spines.bottom : curSpec.spines.bottom,
            };
            appliedFromAgent.push(`边框`);
          }
          if (["bottom", "right", "none"].includes(String(p.legend || "").toLowerCase())) { curSpec.legend = String(p.legend).toLowerCase() as any; appliedFromAgent.push(`图例`); }
          if (typeof p.show_grid === "boolean") { curSpec.showGrid = p.show_grid; appliedFromAgent.push(`网格`); }
          if (typeof p.show_peaks === "boolean") { panel.showPeaks = p.show_peaks; appliedFromAgent.push(`峰值标记`); }
          if (["default", "nature_1col", "nature_2col", "acs_1col", "acs_2col"].includes(String(p.journal_preset || "").toLowerCase())) {
            curSpec.journalPreset = String(p.journal_preset).toLowerCase() as JournalPresetId;
            appliedFromAgent.push(`栏宽 ${curSpec.journalPreset}`);
          }
          if (["publication", "soft", "dark"].includes(String(p.theme || "").toLowerCase())) {
            curSpec.theme = String(p.theme).toLowerCase() as StudioThemeId;
            appliedFromAgent.push(`主题`);
          }
          if (Array.isArray(p.annotations)) {
            panel.annotations = p.annotations
              .filter((a: any) => a && (a.type === "vline" || a.type === "hline") && Number.isFinite(Number(a.value)))
              .slice(0, 8)
              .map((a: any, idx: number) => ({ id: `ann-${Date.now()}-${idx}`, type: a.type, value: Number(a.value), label: String(a.label || "") }));
            appliedFromAgent.push(`参考线 (${panel.annotations.length})`);
          }
          if (Array.isArray(p.bands)) {
            panel.bands = p.bands
              .filter((b: any) => b && Number.isFinite(Number(b.min)) && Number.isFinite(Number(b.max)) && Number(b.min) < Number(b.max))
              .slice(0, 6)
              .map((b: any, idx: number) => ({ id: `band-${Date.now()}-${idx}`, axis: b.axis === "y" ? "y" : "x", min: Number(b.min), max: Number(b.max), label: String(b.label || "") }));
            appliedFromAgent.push(`区间 (${panel.bands.length})`);
          }
            if (appliedFromAgent.length > 0) {
            undoStack.push(snap);
            if (undoStack.length > 40) undoStack.shift();
            redoStack.length = 0;
            refreshCanvas();
            if (!popover.hasClass("plt-hidden")) paintPopover();
          }
        }
        const displayReply = replyText.replace(/```json[\s\S]*?```/gi, "").trim();
        const statusLine = appliedFromAgent.length
          ? `<br/><strong>✓ 已直接应用到画布：</strong>${appliedFromAgent.join("、")}（可点上方「↶ 撤回」还原）`
          : "";
        addAgentMsg((displayReply || "已完成修改。") + statusLine);
        history.push({ role: "assistant", content: replyText });
      } catch (err: any) {
        thinking.remove();
        addAgentMsg(`Agent 响应失败：${err?.message || err}`);
      }
    };

    sendBtn.onclick = () => {
      const val = chatInput.value;
      chatInput.value = "";
      applyCommand(val);
    };
    chatInput.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendBtn.click();
      }
    });

    // Quick action chips
    [
      "归一化 [0,1]",
      "瀑布堆叠",
      "平滑去噪",
      "对比原始曲线",
      "Nature 单栏 89mm",
      "左右双图",
      "完整边框",
      "重置处理",
    ].forEach((cmd) => {
      const chip = quickBar.createEl("button", { cls: "plt-quick-chip", text: cmd });
      chip.onclick = () => applyCommand(cmd);
    });

    // ── Legacy v1 + Studio v2 version loader ──
    let loadedVersions: Array<{ file: string; manifest: any }> = [];
    const studioSpecFromLegacyManifest = (manifest: any, primaryDs: StudioDataset): StudioSpec => {
      const plot = manifest?.plot || {};
      const st = plot.chart_style || {};
      const xCol = typeof plot.x_column === "string" && primaryDs.headers.includes(plot.x_column) ? plot.x_column : (primaryDs.headers[0] || "");
      const yCols: string[] = Array.isArray(plot.y_columns) && plot.y_columns.length
        ? plot.y_columns.map(String)
        : [primaryDs.numericColumns.find((c) => c !== xCol) || primaryDs.headers[1] || ""].filter(Boolean);
      const colors = st.series_colors && typeof st.series_colors === "object" ? st.series_colors : {};
      return {
        layout: "1x1",
        journalPreset: (["default", "nature_1col", "nature_2col", "acs_1col", "acs_2col"].includes(String(st.journal_preset)) ? st.journal_preset : "default") as JournalPresetId,
        theme: (["publication", "soft", "dark"].includes(String(st.theme)) ? st.theme : "publication") as StudioThemeId,
        figSize: Array.isArray(st.fig_size) && st.fig_size.length === 2 ? [Number(st.fig_size[0]) || 1000, Number(st.fig_size[1]) || 620] : [1000, 620],
        lineWidth: Number(st.line_width) || 2.2,
        markers: (["auto", "all", "none"].includes(String(st.markers)) ? st.markers : "auto") as any,
        markerSize: Number(st.marker_size) || 3.2,
        showGrid: st.show_grid !== false,
        legend: (["bottom", "right", "none"].includes(String(st.legend)) ? st.legend : "bottom") as any,
        spines: {
          top: !!st.spines?.top,
          right: !!st.spines?.right,
          left: st.spines?.left !== false,
          bottom: st.spines?.bottom !== false,
        },
        borderWidth: Number(st.border_width) || 1.4,
        titleSize: Number(st.title_size) || 18,
        labelSize: Number(st.label_size) || 14,
        tickSize: Number(st.tick_size) || 12,
        legendSize: Number(st.legend_size) || 11,
        tickCount: Number(st.tick_count) || 6,
        panels: [
          {
            id: "panel-a",
            label: "a",
            title: String(plot.title || primaryDs.name),
            xLabel: String(st.x_label || xCol),
            yLabel: String(st.y_label || (yCols.length === 1 ? yCols[0] : "Signal")),
            kind: (["line", "scatter", "bar"].includes(String(plot.kind)) ? plot.kind : "line") as any,
            xRange: Array.isArray(st.x_range) && st.x_range.length === 2 ? [Number(st.x_range[0]), Number(st.x_range[1])] : null,
            yRange: Array.isArray(st.y_range) && st.y_range.length === 2 ? [Number(st.y_range[0]), Number(st.y_range[1])] : null,
            showPeaks: st.show_peaks === true,
            annotations: Array.isArray(st.annotations) ? st.annotations.map((a: any, i: number) => ({ id: a.id || `ann-${i}`, type: a.type, value: Number(a.value), label: String(a.label || "") })) : [],
            bands: Array.isArray(st.bands) ? st.bands.map((b: any, i: number) => ({ id: b.id || `band-${i}`, axis: b.axis === "y" ? "y" : "x", min: Number(b.min), max: Number(b.max), label: String(b.label || "") })) : [],
            series: yCols.map((yCol, idx) => ({
              id: `${primaryDs.id}::${yCol}::${idx}`,
              datasetId: primaryDs.id,
              xColumn: xCol,
              yColumn: yCol,
              label: yCol,
              color: typeof colors[yCol] === "string" ? colors[yCol] : undefined,
              ops: [],
            })),
          },
        ],
      };
    };

    const loadVersionEntry = async (entry: { file?: string; manifest?: any }, primaryDs: StudioDataset) => {
      const m = entry?.manifest;
      if (!m) return false;
      const loaded = await Promise.all((m.sources?.length ? m.sources : [m.source]).map(async (src: any) => {
        if (!src?.path) return null;
        const existing = datasets.get(src.path);
        if (existing && !existing.workbook) return null;
        const sourceFile = plugin.app.vault.getAbstractFileByPath(src.path);
        if (!(sourceFile instanceof De.TFile)) throw new Error(`找不到图表源文件：${src.path}`);
        const loaded = await readDataset(sourceFile, { sheet_index: src.sheet_index, header_row: src.header_row });
        if (src.sheet && loaded.ds.workbook?.sheet !== src.sheet) throw new Error(`保存时使用的工作表「${src.sheet}」已改名或重新排序，请重新选择工作表。`);
        if (src.sha256 && loaded.ds.workbook && loaded.ds.workbook.sha256 !== src.sha256) {
          new De.Notice(`${loaded.ds.name} 已发生变化，预览使用当前记录的数据。`);
        }
        return loaded;
      }));
      for (const entry of loaded) if (entry) setDataset(entry);
      if (m.studio_spec) {
        spec = cloneSpec(m.studio_spec);
        return true;
      }
      if (m.plot) {
        spec = studioSpecFromLegacyManifest(m, datasets.get(primaryDs.id) ?? primaryDs);
        return true;
      }
      return false;
    };

    const refreshVersionList = async (selectFilePath?: string) => {
      if (!deps.listPlotVersions) return;
      loadedVersions = await deps.listPlotVersions(plugin, item.path).catch(() => []);
      versionSel.empty();
      if (!loadedVersions.length) {
        versionSel.addClass("plt-hidden");
        return;
      }
      versionSel.removeClass("plt-hidden");
      loadedVersions.forEach((v, idx) => {
        const stamp = String(v.manifest?.created_at || "").replace("T", " ").slice(0, 19);
        const ttl = String(v.manifest?.plot?.title || v.manifest?.plot?.kind || "历史版本").slice(0, 24);
        versionSel.createEl("option", { text: `${stamp || `v${idx + 1}`} · ${ttl}`, attr: { value: String(idx) } });
      });
      if (selectFilePath) {
        const matchIdx = loadedVersions.findIndex((v) => v.file === selectFilePath);
        if (matchIdx >= 0) versionSel.value = String(matchIdx);
      }
    };

    versionSel.onchange = async () => {
      const idx = Number(versionSel.value);
      const entry = loadedVersions[idx];
      const primaryDs = datasets.get(item.path);
      if (!entry || !primaryDs) return;
      try {
        if (await loadVersionEntry(entry, primaryDs)) {
          undoStack.length = redoStack.length = 0;
          updateUndoButtons();
          paintFileBar();
          refreshCanvas();
          if (!popover.hasClass("plt-hidden")) paintPopover();
        }
      } catch (error: any) { new De.Notice(`无法打开图表版本：${error?.message || error}`); }
    };

    // ── Initial load ──
    try {
      const savedSource = _existingVersion?.manifest?.sources?.find((src: any) => src.path === item.path) ?? _existingVersion?.manifest?.source;
      const loaded = await readDataset(file, { sheet_index: savedSource?.sheet_index, header_row: savedSource?.header_row });
      const { ds } = loaded;
      setDataset(loaded);
      spec = createDefaultStudioSpec(ds);

      await refreshVersionList(_existingVersion?.file);
      let restoredFrom: { file?: string; manifest?: any } | null = _existingVersion?.manifest ? _existingVersion : null;
      if (!restoredFrom && loadedVersions.length) {
        restoredFrom = loadedVersions[0] ?? null;
      }
      let didRestore = false;
      if (restoredFrom) {
        try { didRestore = await loadVersionEntry(restoredFrom, ds); }
        catch (error: any) { new De.Notice(`无法恢复已保存的图表版本：${error?.message || error}`); }
      }

      paintFileBar();
      refreshCanvas();
      paintPopover();

      const curRender = lastRender as { scientificCheck: ScientificCheckResult } | null;
      const pk = curRender?.scientificCheck.curves[0]?.peak;
      const wvlNote = ds.metadata["Signal Info"] ? ` · 检测信号 <code>${ds.metadata["Signal Info"]}</code>` : "";
      const skipNote = ds.skippedLines ? `（已自动跳过 ${ds.skippedLines} 行仪器元数据）` : "";
      const restoreNote = didRestore ? "<br/><strong>✓ 已自动载入已保存的成图配置</strong>（可在顶部下拉框切换历史版本）。" : "";
      addAgentMsg(
        `已识别为 <strong>${ds.domain}</strong> 数据 <code>${ds.name}</code>${skipNote}：共 <strong>${ds.rows.length}</strong> 行，主峰位于 <strong>x=${pk?.x ?? "-"}, y=${pk?.y ?? "-"}</strong>${wvlNote}。${restoreNote}<br/>你可以点击左上角「+ 添加对比文件」叠加多条曲线，或直接对我说：<em>“归一化并瀑布堆叠，设为 Nature 单栏”</em>。`,
      );
    } catch (err: any) {
      popover.addClass("plt-hidden");
      hSplit.addClass("plt-hidden");
      popover.setCssStyles({ display: "none" });
      hSplit.setCssStyles({ display: "none" });
      addAgentMsg(`读取数据失败：${err?.message || err}`);
    }
  };

  modal.onClose = () => {
    modal.contentEl.empty();
  };
  modal.open();
}
