/* Instant in-memory data profiling, auditable scientific processing,
 * multi-file / multi-panel SVG rendering, and layout + scientific verification
 * for Scholarium Studio v2.
 */

export interface StudioDataset {
  id: string;
  path: string;
  name: string;
  encoding: string;
  delimiter: string;
  skippedLines: number;
  metadata: Record<string, string>;
  headers: string[];
  numericColumns: string[];
  rows: Record<string, number | null>[];
  domain: "HPLC / UV-Vis" | "XRD" | "Spectroscopy" | "Electrochemistry" | "General";
  hasGenericHeaders: boolean;
  workbook?: {
    sheet: string;
    sheet_index: number;
    header_row: number;
    formula_mode: "cached";
    formula_cells: number;
    missing_formula_cache: number;
    sha256: string;
  };
}

export type ProcessingOp =
  | { type: "normalize"; mode: "minmax" | "max" }
  | { type: "smooth"; window: number }
  | { type: "baseline" }
  | { type: "stack_offset"; offset: number };

export interface StudioAnnotation {
  id: string;
  type: "hline" | "vline";
  value: number;
  label: string;
}

export interface StudioBand {
  id: string;
  axis: "x" | "y";
  min: number;
  max: number;
  label: string;
}

export interface StudioSeriesSpec {
  id: string;
  datasetId: string;
  xColumn: string;
  yColumn: string;
  label: string;
  color?: string;
  ops: ProcessingOp[];
  compareRaw?: boolean;
}

export interface StudioPanelSpec {
  id: string;
  label: string; // e.g., "a", "b", "c", "d"
  title: string;
  xLabel: string;
  yLabel: string;
  kind: "line" | "scatter" | "bar";
  xRange: [number, number] | null;
  yRange: [number, number] | null;
  showPeaks: boolean;
  annotations: StudioAnnotation[];
  bands: StudioBand[];
  series: StudioSeriesSpec[];
}

export type JournalPresetId = "default" | "nature_1col" | "nature_2col" | "acs_1col" | "acs_2col";
export type StudioThemeId = "publication" | "soft" | "dark";

export interface StudioSpec {
  layout: "1x1" | "1x2" | "2x1" | "2x2";
  journalPreset: JournalPresetId;
  theme: StudioThemeId;
  figSize: [number, number];
  lineWidth: number;
  markers: "auto" | "all" | "none";
  markerSize: number;
  showGrid: boolean;
  legend: "bottom" | "right" | "none";
  spines: { top: boolean; right: boolean; left: boolean; bottom: boolean };
  borderWidth: number;
  titleSize: number;
  labelSize: number;
  tickSize: number;
  legendSize: number;
  tickCount: number;
  panels: StudioPanelSpec[];
}

export interface LayoutIssue {
  code: string;
  severity: "warn" | "info";
  message: string;
}

export interface LayoutCheckResult {
  preset: JournalPresetId;
  presetLabel: string;
  targetWidthMm: number | null;
  scaleToPt: number;
  effectivePt: { title: number; label: number; tick: number };
  status: "pass" | "warn";
  issues: LayoutIssue[];
}

export interface CurveVerification {
  panel: string;
  curve: string;
  pointCount: number;
  searchRange: [number, number];
  rangeSource: "x_range" | "full_data";
  dataBasis: "raw" | "processed";
  processingSteps: string[];
  peak: { x: number; y: number };
  min: { x: number; y: number };
  meanY: number;
  integral: number;
}

export interface ScientificCheckResult {
  hasProcessedCurves: boolean;
  curves: CurveVerification[];
  overlays: Array<{
    panel: string;
    kind: "annotation" | "band";
    description: string;
    origin: "user_specified";
  }>;
  claims: Array<{
    panel: string;
    text: string;
    status: "verified_raw" | "verified_processed" | "user_specified" | "unverified";
    binding: string;
  }>;
}

export const JOURNAL_PRESETS: Record<
  JournalPresetId,
  { label: string; widthMm: number | null; maxHeightMm: number | null; minTickPt: number; minLabelPt: number }
> = {
  default: { label: "默认画布 (1200×760)", widthMm: null, maxHeightMm: null, minTickPt: 5.0, minLabelPt: 6.0 },
  nature_1col: { label: "Nature 单栏 (89 mm)", widthMm: 89, maxHeightMm: 247, minTickPt: 5.0, minLabelPt: 6.0 },
  nature_2col: { label: "Nature 双栏 (183 mm)", widthMm: 183, maxHeightMm: 247, minTickPt: 5.0, minLabelPt: 6.0 },
  acs_1col: { label: "ACS 单栏 (84 mm)", widthMm: 84, maxHeightMm: 240, minTickPt: 5.0, minLabelPt: 6.0 },
  acs_2col: { label: "ACS 双栏 (178 mm)", widthMm: 178, maxHeightMm: 240, minTickPt: 5.0, minLabelPt: 6.0 },
};

const THEMES: Record<
  StudioThemeId,
  { bg: string; ink: string; muted: string; grid: string; axis: string; palette: string[] }
> = {
  publication: {
    bg: "#ffffff",
    ink: "#172033",
    muted: "#526171",
    grid: "#dbe3ec",
    axis: "#475569",
    palette: ["#2563eb", "#d9485f", "#008c72", "#7856c8", "#c57300", "#007c91"],
  },
  soft: {
    bg: "#f8fafc",
    ink: "#1e293b",
    muted: "#64748b",
    grid: "#d9e2ec",
    axis: "#64748b",
    palette: ["#3b82f6", "#ec4899", "#14b8a6", "#8b5cf6", "#f59e0b", "#06b6d4"],
  },
  dark: {
    bg: "#101827",
    ink: "#f1f5f9",
    muted: "#cbd5e1",
    grid: "#334155",
    axis: "#94a3b8",
    palette: ["#60a5fa", "#fb7185", "#2dd4bf", "#a78bfa", "#fbbf24", "#22d3ee"],
  },
};

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseNumeric(raw: unknown): number | null {
  let text = String(raw ?? "").trim().replace(/,/g, "");
  if (text.endsWith("%")) text = text.slice(0, -1);
  if (!text) return null;
  const num = Number(text);
  return Number.isFinite(num) ? num : null;
}

function splitDelimitedLine(line: string, delimiter: string): string[] {
  if (delimiter === "whitespace") return line.trim().split(/[ \t]+/).filter(Boolean);
  const out: string[] = [];
  let value = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        value += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (ch === delimiter && !quoted) {
      out.push(value.trim());
      value = "";
    } else {
      value += ch;
    }
  }
  out.push(value.trim());
  return out;
}

function tryDelimiterBlock(sample: string[]): string | null {
  if (sample.length < 2) return null;
  const candidates: Array<{ delim: string; cols: number }> = [];
  for (const delim of ["\t", ",", ";"]) {
    const counts = new Set(sample.map((l) => l.split(delim).length));
    const firstCount = [...counts][0];
    if (counts.size === 1 && firstCount !== undefined && firstCount >= 2) {
      candidates.push({ delim, cols: firstCount });
    }
  }
  candidates.sort((a, b) => b.cols - a.cols);
  if (candidates[0]) return candidates[0].delim;
  const wsCounts = new Set(sample.map((l) => l.trim().split(/[ \t]+/).length));
  const firstWs = [...wsCounts][0];
  if (wsCounts.size === 1 && firstWs !== undefined && firstWs >= 2) return "whitespace";
  return null;
}

export function parseDelimitedDataset(
  text: string,
  path: string,
  encoding = "UTF-8",
): StudioDataset {
  const cleanText = String(text || "").replace(/^\uFEFF/, "");
  const lines = cleanText.split(/\r?\n/);
  const ext = path.split(".").pop()?.toLowerCase() || "txt";
  let skipped = 0;
  while (skipped < lines.length) {
    const t = (lines[skipped] ?? "").trim();
    if (t && !["#", "%", "!", "//"].some((p) => t.startsWith(p))) break;
    skipped++;
  }

  let delimiter = ext === "tsv" ? "\t" : ",";
  if (ext === "txt" || ext === "dat") {
    const topSample = lines.slice(skipped).filter((l) => l.trim()).slice(0, 20);
    const direct = tryDelimiterBlock(topSample);
    if (direct) {
      delimiter = direct;
    } else {
      let found: string | null = null;
      const maxScan = Math.min(lines.length - 2, skipped + 120);
      for (let idx = skipped + 1; idx < maxScan; idx++) {
        if (!(lines[idx] ?? "").trim()) continue;
        const win = lines.slice(idx).filter((l) => l.trim()).slice(0, 15);
        if (win.length < 5) continue;
        const sep = tryDelimiterBlock(win);
        if (!sep) continue;
        const allNumeric = win.slice(1).every((rowLine) => {
          const cells = splitDelimitedLine(rowLine, sep);
          return cells.filter((c) => parseNumeric(c) !== null).length >= 2;
        });
        if (allNumeric) {
          found = sep;
          skipped = idx;
          break;
        }
      }
      if (!found) {
        throw new Error("无法识别该 TXT/DAT 文件的列分隔符，请检查格式或另存为 CSV/TSV");
      }
      delimiter = found;
    }
  }

  // Extract key-value metadata from skipped lines (e.g. Chromeleon headers)
  const metadata: Record<string, string> = {};
  for (let i = 0; i < skipped; i++) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;
    const parts = line.split("\t");
    const k = (parts[0] ?? "").trim();
    const v = parts.slice(1).join(" ").trim();
    if (k && v) {
      metadata[k] = v;
    }
  }

  const bodyLines = lines.slice(skipped).filter((l) => l.trim());
  const headerLine = bodyLines[0];
  if (!headerLine || bodyLines.length < 2) throw new Error("数据文件至少需要表头行和一行数据");

  const headers = splitDelimitedLine(headerLine, delimiter).filter(Boolean);
  if (headers.length < 2) throw new Error("至少需要两列数据才能绘图");
  return buildStudioDataset(path, headers, bodyLines.slice(1).map((line) => splitDelimitedLine(line, delimiter)), encoding, delimiter, skipped, metadata);
}

export function buildStudioDataset(path: string, headers: string[], cellsByRow: string[][], encoding = "XLSX", delimiter = "", skipped = 0, metadata: Record<string, string> = {}): StudioDataset {
  const rows: Record<string, number | null>[] = [];
  const numericCounts: Record<string, number> = Object.create(null);
  headers.forEach((h) => {
    numericCounts[h] = 0;
  });

  for (const cells of cellsByRow) {
    const firstNonEmpty = cells.map((c) => String(c ?? "").trim()).find(Boolean) || "";
    if (/^(total|sum|合计|总计)\s*[:：]?$/i.test(firstNonEmpty)) continue;
    const row: Record<string, number | null> = Object.create(null);
    let hasAny = false;
    headers.forEach((h, colIdx) => {
      const num = parseNumeric(cells[colIdx]);
      row[h] = num;
      if (num !== null) {
        numericCounts[h] = (numericCounts[h] ?? 0) + 1;
        hasAny = true;
      }
    });
    if (hasAny) rows.push(row);
  }

  const minNumRows = rows.length <= 1 ? 1 : Math.max(2, Math.floor(rows.length * 0.5));
  const numericColumns = headers.filter((h) => (numericCounts[h] ?? 0) >= minNumRows);
  const joined = `${headers.join(" ")} ${Object.values(metadata).join(" ")} ${path}`.toLowerCase();
  let domain: StudioDataset["domain"] = "General";
  if (/mau|chromatogram|retention|time\s*\(min\)|hplc|uv_vis|uv-vis|absorbance/.test(joined)) {
    domain = "HPLC / UV-Vis";
  } else if (/2theta|2θ|xrd|diffraction|counts/.test(joined)) {
    domain = "XRD";
  } else if (/raman|ftir|wavenumber|cm-1|wavelength|nm|xps|binding energy/.test(joined)) {
    domain = "Spectroscopy";
  } else if (/potential|current|cv|lsv|eis|impedance|mv|ma/.test(joined)) {
    domain = "Electrochemistry";
  }

  const hasGenericHeaders = headers.some((h) => /^(x|y|col(umn)?\s*\d+|f\d+)$/i.test(h.trim()));
  const name = path.split("/").pop() || path;

  return {
    id: path,
    path,
    name,
    encoding,
    delimiter,
    skippedLines: skipped,
    metadata,
    headers,
    numericColumns,
    rows,
    domain,
    hasGenericHeaders,
  };
}

export function applyProcessingOps(
  rawPoints: Array<[number, number]>,
  ops: ProcessingOp[],
): { points: Array<[number, number]>; steps: string[] } {
  let pts = rawPoints.map(([x, y]): [number, number] => [x, y]);
  const steps: string[] = [];
  if (!pts.length) return { points: pts, steps };

  for (const op of ops) {
    if (op.type === "baseline" && pts.length >= 2) {
      const p0 = pts[0]!;
      const p1 = pts[pts.length - 1]!;
      const [x0, y0] = p0;
      const [x1, y1] = p1;
      const dx = x1 - x0 || 1;
      pts = pts.map(([x, y]) => {
        const base = y0 + ((y1 - y0) * (x - x0)) / dx;
        return [x, y - base];
      });
      steps.push("线性基线扣减");
    } else if (op.type === "smooth") {
      const win = Math.max(3, Math.min(21, (op.window | 0) || 5));
      const half = Math.floor(win / 2);
      pts = pts.map(([x], idx) => {
        let sum = 0;
        let cnt = 0;
        for (let k = Math.max(0, idx - half); k <= Math.min(pts.length - 1, idx + half); k++) {
          sum += pts[k]![1];
          cnt++;
        }
        return [x, sum / (cnt || 1)];
      });
      steps.push(`移动平均平滑 (w=${win})`);
    } else if (op.type === "normalize") {
      const ys = pts.map((p) => p[1]);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      if (op.mode === "max") {
        const denom = Math.abs(maxY) > 1e-12 ? maxY : 1;
        pts = pts.map(([x, y]) => [x, y / denom]);
        steps.push("最大值归一化 (/max)");
      } else {
        const span = maxY - minY > 1e-12 ? maxY - minY : 1;
        pts = pts.map(([x, y]) => [x, (y - minY) / span]);
        steps.push("最小-最大归一化 [0,1]");
      }
    } else if (op.type === "stack_offset") {
      const off = Number(op.offset) || 0;
      if (off !== 0) {
        pts = pts.map(([x, y]) => [x, y + off]);
        steps.push(`纵向堆叠 (+${off.toFixed(2)})`);
      }
    }
  }
  return { points: pts, steps };
}

function niceTicks(lo: number, hi: number, count: number): number[] {
  const out: number[] = [];
  const n = Math.max(2, count);
  for (let i = 0; i < n; i++) {
    out.push(lo + ((hi - lo) * i) / (n - 1));
  }
  return out;
}

function formatTick(v: number): string {
  if (Math.abs(v) < 1e-10) return "0";
  if (Math.abs(v) >= 10000 || (Math.abs(v) > 0 && Math.abs(v) < 0.01)) return v.toExponential(2);
  return Number(v.toPrecision(4)).toString();
}

export function createDefaultStudioSpec(dataset: StudioDataset): StudioSpec {
  let xCol = dataset.headers[0] || "";
  if (/^(no\.?|index|序号)$/i.test(xCol.trim())) {
    const physX = dataset.numericColumns.find((c) => /time|wavelength|wavenumber|2theta|2θ|energy|potential/i.test(c));
    if (physX) xCol = physX;
  }
  const nonAuxiliary = dataset.numericColumns.filter(
    (c) => c !== xCol && !/^(step\s*\(s\)|index|point|no\.?)$/i.test(c.trim()),
  );
  const yCols = (nonAuxiliary.length ? nonAuxiliary : dataset.numericColumns.filter((c) => c !== xCol)).slice(0, 3);
  const effectiveYs = yCols.length ? yCols : dataset.headers.slice(1, 2);
  const wvl = dataset.metadata["Signal Info"] ? ` (${dataset.metadata["Signal Info"]})` : "";
  const series: StudioSeriesSpec[] = effectiveYs.map((yCol, idx) => ({
    id: `${dataset.id}::${yCol}::${idx}`,
    datasetId: dataset.id,
    xColumn: xCol,
    yColumn: yCol,
    label: dataset.name.replace(/\.(txt|csv|tsv|dat)$/i, "") + (effectiveYs.length > 1 ? ` · ${yCol}` : ""),
    ops: [],
  }));

  return {
    layout: "1x1",
    journalPreset: "default",
    theme: "publication",
    figSize: [1000, 620],
    lineWidth: 2.2,
    markers: "auto",
    markerSize: 3.2,
    showGrid: true,
    legend: "bottom",
    spines: { top: false, right: false, left: true, bottom: true },
    borderWidth: 1.4,
    titleSize: 18,
    labelSize: 14,
    tickSize: 12,
    legendSize: 11,
    tickCount: 6,
    panels: [
      {
        id: "panel-a",
        label: "a",
        title: `${dataset.name.replace(/\.(txt|csv|tsv|dat)$/i, "")}${wvl}`,
        xLabel: xCol,
        yLabel: effectiveYs.length === 1 ? (effectiveYs[0] ?? "Signal") : "Signal",
        kind: "line",
        xRange: null,
        yRange: null,
        showPeaks: true,
        annotations: [],
        bands: [],
        series,
      },
    ],
  };
}

export function renderStudioSvg(
  spec: StudioSpec,
  datasets: Map<string, StudioDataset>,
): {
  svg: string;
  layoutCheck: LayoutCheckResult;
  scientificCheck: ScientificCheckResult;
} {
  const theme = THEMES[spec.theme] || THEMES.publication;
  const [totalW, totalH] = spec.figSize;
  const cols = spec.layout === "1x2" || spec.layout === "2x2" ? 2 : 1;
  const rows = spec.layout === "2x1" || spec.layout === "2x2" ? 2 : 1;
  const activePanels = spec.panels.slice(0, cols * rows);
  const cellW = totalW / cols;
  const cellH = totalH / rows;

  const pieces: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" font-family="Arial, Microsoft YaHei, sans-serif">`,
    `<rect width="${totalW}" height="${totalH}" fill="${theme.bg}"/>`,
  ];

  const curves: CurveVerification[] = [];
  const overlays: ScientificCheckResult["overlays"] = [];
  const claims: ScientificCheckResult["claims"] = [];
  let hasProcessedCurves = false;
  let maxLegendItems = 0;

  activePanels.forEach((panel, pIdx) => {
    const colIdx = pIdx % cols;
    const rowIdx = Math.floor(pIdx / cols);
    const ox = colIdx * cellW;
    const oy = rowIdx * cellH;
    const padL = 74;
    const padR = spec.legend === "right" ? 130 : 28;
    const padT = panel.title ? 46 : 24;
    const legendRows = spec.legend === "bottom" && panel.series.length > 0 ? Math.ceil(panel.series.length / 3) : 0;
    maxLegendItems = Math.max(maxLegendItems, panel.series.length);
    const padB = 52 + legendRows * 20;
    const pw = Math.max(80, cellW - padL - padR);
    const ph = Math.max(80, cellH - padT - padB);
    const clipId = `clip-${pIdx}`;

    pieces.push(`<defs><clipPath id="${clipId}"><rect x="${ox + padL}" y="${oy + padT}" width="${pw}" height="${ph}"/></clipPath></defs>`);

    // Panel label (a, b, c, d) for multi-panel figures
    if (activePanels.length > 1) {
      pieces.push(
        `<text fill="${theme.ink}" x="${ox + 16}" y="${oy + 24}" font-size="${spec.titleSize}" font-weight="700">${esc(panel.label)}</text>`,
      );
    }
    if (panel.title) {
      pieces.push(
        `<text fill="${theme.ink}" x="${ox + padL + pw / 2}" y="${oy + 26}" font-size="${spec.titleSize}" font-weight="700" text-anchor="middle">${esc(panel.title)}</text>`,
      );
    }

    // Gather series points
    const renderedSeries: Array<{
      spec: StudioSeriesSpec;
      color: string;
      pts: Array<[number, number]>;
      rawPts?: Array<[number, number]>;
      steps: string[];
    }> = [];

    panel.series.forEach((sSpec, sIdx) => {
      const ds = datasets.get(sSpec.datasetId);
      if (!ds) return;
      let rawPts: Array<[number, number]> = [];
      ds.rows.forEach((r, rIdx) => {
        const xv = r[sSpec.xColumn];
        const yv = r[sSpec.yColumn];
        if (yv !== null && yv !== undefined) {
          rawPts.push([xv !== null && xv !== undefined ? xv : rIdx + 1, yv]);
        }
      });
      if (panel.xRange) {
        const [xr0, xr1] = panel.xRange;
        rawPts = rawPts.filter(([x]) => x >= xr0 && x <= xr1);
      }
      if (rawPts.length < 2) return;
      const processed = applyProcessingOps(rawPts, sSpec.ops);
      if (processed.steps.length > 0) hasProcessedCurves = true;

      // Downsample visually for ultra-dense spectra (>2500 pts) while preserving extrema
      let drawPts = processed.points;
      if (drawPts.length > 2500) {
        const step = Math.ceil(drawPts.length / 2000);
        const sampled: Array<[number, number]> = [];
        for (let i = 0; i < drawPts.length; i += step) sampled.push(drawPts[i]!);
        const lastDraw = drawPts[drawPts.length - 1]!;
        if (sampled[sampled.length - 1] !== lastDraw) sampled.push(lastDraw);
        drawPts = sampled;
      }

      const color = sSpec.color || theme.palette[sIdx % theme.palette.length] || "#2563eb";
      renderedSeries.push({
        spec: sSpec,
        color,
        pts: drawPts,
        rawPts: sSpec.compareRaw && processed.steps.length > 0 ? rawPts : undefined,
        steps: processed.steps,
      });

      // Exact stats on full un-downsampled points
      const exactPts = processed.points;
      let peak: [number, number] = exactPts[0]!;
      let minPt: [number, number] = exactPts[0]!;
      let sumY = 0;
      let area = 0;
      for (let i = 0; i < exactPts.length; i++) {
        const [x, y] = exactPts[i]!;
        if (y > peak[1]) peak = [x, y];
        if (y < minPt[1]) minPt = [x, y];
        sumY += y;
        if (i > 0) {
          const [px, py] = exactPts[i - 1]!;
          area += ((x - px) * (y + py)) / 2;
        }
      }
      curves.push({
        panel: panel.label,
        curve: sSpec.label,
        pointCount: exactPts.length,
        searchRange: [exactPts[0]![0], exactPts[exactPts.length - 1]![0]],
        rangeSource: panel.xRange ? "x_range" : "full_data",
        dataBasis: processed.steps.length > 0 ? "processed" : "raw",
        processingSteps: processed.steps,
        peak: { x: Number(peak[0].toPrecision(6)), y: Number(peak[1].toPrecision(6)) },
        min: { x: Number(minPt[0].toPrecision(6)), y: Number(minPt[1].toPrecision(6)) },
        meanY: Number((sumY / exactPts.length).toPrecision(5)),
        integral: Number(area.toPrecision(6)),
      });
    });

    const allX = renderedSeries.flatMap((s) => s.pts.map((p) => p[0]));
    const allY = renderedSeries.flatMap((s) => s.pts.map((p) => p[1]));
    let xmin = panel.xRange ? panel.xRange[0] : allX.length ? Math.min(...allX) : 0;
    let xmax = panel.xRange ? panel.xRange[1] : allX.length ? Math.max(...allX) : 1;
    if (xmin === xmax) {
      xmin -= 1;
      xmax += 1;
    }
    let ymin = panel.yRange ? panel.yRange[0] : allY.length ? Math.min(...allY) : 0;
    let ymax = panel.yRange ? panel.yRange[1] : allY.length ? Math.max(...allY) : 1;
    if (!panel.yRange && allY.length) {
      const pad = (ymax - ymin || 1) * 0.08;
      ymin -= pad * 0.4;
      ymax += pad;
    }
    if (ymin === ymax) {
      ymin -= 1;
      ymax += 1;
    }

    const sx = (x: number) => ox + padL + ((x - xmin) / (xmax - xmin)) * pw;
    const sy = (y: number) => oy + padT + ph - ((y - ymin) / (ymax - ymin)) * ph;

    // Grid & ticks (inline stroke/fill so sanitizeHTMLToDom never strips them)
    const yTicks = niceTicks(ymin, ymax, spec.tickCount);
    const xTicks = niceTicks(xmin, xmax, spec.tickCount);
    yTicks.forEach((v) => {
      const y = sy(v);
      if (spec.showGrid) {
        pieces.push(`<line stroke="${theme.grid}" stroke-width="1" x1="${ox + padL}" x2="${ox + padL + pw}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}"/>`);
      }
      pieces.push(
        `<text fill="${theme.muted}" x="${ox + padL - 8}" y="${(y + spec.tickSize * 0.35).toFixed(1)}" font-size="${spec.tickSize}" text-anchor="end">${formatTick(v)}</text>`,
      );
    });
    xTicks.forEach((v) => {
      const x = sx(v);
      if (spec.showGrid) {
        pieces.push(`<line stroke="${theme.grid}" stroke-width="1" x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${oy + padT}" y2="${oy + padT + ph}"/>`);
      }
      pieces.push(
        `<text fill="${theme.muted}" x="${x.toFixed(1)}" y="${(oy + padT + ph + spec.tickSize + 6).toFixed(1)}" font-size="${spec.tickSize}" text-anchor="middle">${formatTick(v)}</text>`,
      );
    });

    // Spines (inline stroke & stroke-width so all 4 borders render cleanly)
    const spineAttr = `stroke="${theme.axis}" stroke-width="${spec.borderWidth}" stroke-linecap="square"`;
    if (spec.spines.left) pieces.push(`<line ${spineAttr} x1="${ox + padL}" x2="${ox + padL}" y1="${oy + padT}" y2="${oy + padT + ph}"/>`);
    if (spec.spines.bottom) pieces.push(`<line ${spineAttr} x1="${ox + padL}" x2="${ox + padL + pw}" y1="${oy + padT + ph}" y2="${oy + padT + ph}"/>`);
    if (spec.spines.top) pieces.push(`<line ${spineAttr} x1="${ox + padL}" x2="${ox + padL + pw}" y1="${oy + padT}" y2="${oy + padT}"/>`);
    if (spec.spines.right) pieces.push(`<line ${spineAttr} x1="${ox + padL + pw}" x2="${ox + padL + pw}" y1="${oy + padT}" y2="${oy + padT + ph}"/>`);

    // Axis labels
    pieces.push(
      `<text fill="${theme.ink}" x="${ox + padL + pw / 2}" y="${oy + padT + ph + spec.tickSize + 26}" font-size="${spec.labelSize}" text-anchor="middle">${esc(panel.xLabel)}</text>`,
    );
    const yLabelX = ox + 20;
    const yLabelY = oy + padT + ph / 2;
    pieces.push(
      `<text fill="${theme.ink}" x="${yLabelX}" y="${yLabelY}" font-size="${spec.labelSize}" text-anchor="middle" transform="rotate(-90 ${yLabelX} ${yLabelY})">${esc(panel.yLabel)}</text>`,
    );

    // Clipped bands, annotations, series
    pieces.push(`<g clip-path="url(#${clipId})">`);
    panel.bands.forEach((b) => {
      overlays.push({ panel: panel.label, kind: "band", description: `${b.axis} [${b.min}–${b.max}] ${b.label}`, origin: "user_specified" });
      if (b.axis === "x") {
        const bx1 = sx(b.min);
        const bx2 = sx(b.max);
        pieces.push(`<rect x="${Math.min(bx1, bx2).toFixed(1)}" y="${oy + padT}" width="${Math.abs(bx2 - bx1).toFixed(1)}" height="${ph}" fill="${theme.palette[0]}" opacity="0.11"/>`);
      } else {
        const by1 = sy(b.max);
        const by2 = sy(b.min);
        pieces.push(`<rect x="${ox + padL}" y="${Math.min(by1, by2).toFixed(1)}" width="${pw}" height="${Math.abs(by2 - by1).toFixed(1)}" fill="${theme.palette[0]}" opacity="0.11"/>`);
      }
    });

    panel.annotations.forEach((a) => {
      overlays.push({ panel: panel.label, kind: "annotation", description: `${a.type} @ ${a.value} ${a.label}`, origin: "user_specified" });
      if (a.type === "vline") {
        const ax = sx(a.value);
        pieces.push(`<line x1="${ax.toFixed(1)}" x2="${ax.toFixed(1)}" y1="${oy + padT}" y2="${oy + padT + ph}" stroke="${theme.muted}" stroke-width="1.2" stroke-dasharray="6 4"/>`);
        if (a.label) pieces.push(`<text fill="${theme.muted}" x="${(ax + 5).toFixed(1)}" y="${oy + padT + 14}" font-size="${Math.max(9, spec.tickSize - 1)}">${esc(a.label)}</text>`);
      } else {
        const ay = sy(a.value);
        pieces.push(`<line x1="${ox + padL}" x2="${ox + padL + pw}" y1="${ay.toFixed(1)}" y2="${ay.toFixed(1)}" stroke="${theme.muted}" stroke-width="1.2" stroke-dasharray="6 4"/>`);
        if (a.label) pieces.push(`<text fill="${theme.muted}" x="${ox + padL + pw - 6}" y="${(ay - 5).toFixed(1)}" font-size="${Math.max(9, spec.tickSize - 1)}" text-anchor="end">${esc(a.label)}</text>`);
      }
    });

    renderedSeries.forEach((s) => {
      if (s.rawPts) {
        const rawCoords = s.rawPts.filter((_, i) => i % Math.max(1, Math.ceil(s.rawPts!.length / 800)) === 0).map(([x, y]) => `${sx(x).toFixed(1)},${sy(y).toFixed(1)}`).join(" ");
        pieces.push(`<polyline fill="none" stroke="${s.color}" stroke-width="1.1" stroke-dasharray="3 3" opacity="0.45" points="${rawCoords}"/>`);
      }
      if (panel.kind === "line") {
        const coords = s.pts.map(([x, y]) => `${sx(x).toFixed(1)},${sy(y).toFixed(1)}`).join(" ");
        pieces.push(`<polyline fill="none" stroke="${s.color}" stroke-width="${spec.lineWidth}" stroke-linecap="round" stroke-linejoin="round" points="${coords}"/>`);
      } else if (panel.kind === "bar") {
        const bw = Math.max(3, pw / Math.max(s.pts.length, 1) / (renderedSeries.length + 1));
        const baseY = sy(ymin < 0 && ymax > 0 ? 0 : ymin);
        s.pts.forEach(([x, y]) => {
          const py = sy(y);
          pieces.push(`<rect x="${(sx(x) - bw / 2).toFixed(1)}" y="${Math.min(py, baseY).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.abs(baseY - py).toFixed(1)}" fill="${s.color}" opacity="0.82"/>`);
        });
      }
      const showDots = spec.markers === "all" || (spec.markers === "auto" && s.pts.length <= 80) || panel.kind === "scatter";
      if (showDots && panel.kind !== "bar") {
        s.pts.forEach(([x, y]) => {
          pieces.push(`<circle cx="${sx(x).toFixed(1)}" cy="${sy(y).toFixed(1)}" r="${spec.markerSize}" fill="${s.color}"/>`);
        });
      }
      if (panel.showPeaks && s.pts.length) {
        const pk = s.pts.reduce((best, cur) => (cur[1] > best[1] ? cur : best), s.pts[0]!);
        pieces.push(`<circle cx="${sx(pk[0]).toFixed(1)}" cy="${sy(pk[1]).toFixed(1)}" r="4.5" fill="${theme.bg}" stroke="${s.color}" stroke-width="2"/>`);
      }
    });
    pieces.push("</g>");

    // Legend
    const legFont = spec.legendSize || Math.max(10, spec.tickSize - 1);
    if (spec.legend !== "none" && renderedSeries.length > 0) {
      if (spec.legend === "right") {
        renderedSeries.forEach((s, idx) => {
          const ly = oy + padT + 14 + idx * (legFont + 8);
          const lx = ox + padL + pw + 12;
          pieces.push(`<rect x="${lx}" y="${ly - 9}" width="10" height="10" rx="2" fill="${s.color}"/>`);
          pieces.push(`<text fill="${theme.ink}" x="${lx + 15}" y="${ly}" font-size="${legFont}">${esc(s.spec.label.slice(0, 18))}</text>`);
        });
      } else {
        const legY = oy + padT + ph + spec.tickSize + 36;
        const perRow = 3;
        const colW = pw / Math.min(perRow, renderedSeries.length);
        renderedSeries.forEach((s, idx) => {
          const r = Math.floor(idx / perRow);
          const c = idx % perRow;
          const lx = ox + padL + c * colW;
          const ly = legY + r * (legFont + 7);
          pieces.push(`<rect x="${lx.toFixed(1)}" y="${ly}" width="10" height="10" rx="2" fill="${s.color}"/>`);
          pieces.push(`<text fill="${theme.ink}" x="${(lx + 15).toFixed(1)}" y="${ly + 9}" font-size="${legFont}">${esc(s.spec.label.slice(0, 24))}</text>`);
        });
      }
    }

    // Bind numeric claims in title
    const numRegex = /(?<![A-Za-z0-9_.-])(-?\d+(?:\.\d+)?)\s*(nm|min|s|mAU|AU|eV|°|deg|cm-1|%)?/g;
    let m: RegExpExecArray | null;
    while ((m = numRegex.exec(panel.title)) !== null) {
      const val = Number(m[1]);
      if (!Number.isFinite(val)) continue;
      const textMatch = `${m[1]}${m[2] ? " " + m[2] : ""}`;
      const matchedOverlay = panel.annotations.find((a) => Math.abs(a.value - val) <= Math.max(1e-6, Math.abs(val) * 0.005))
        || panel.bands.find((b) => val >= b.min && val <= b.max);
      if (matchedOverlay) {
        claims.push({ panel: panel.label, text: textMatch, status: "user_specified", binding: `用户指定标注 (${matchedOverlay.label || textMatch})` });
        continue;
      }
      const matchedCurve = curves.find((c) => c.panel === panel.label && (Math.abs(c.peak.x - val) <= Math.max(1e-6, Math.abs(val) * 0.005) || Math.abs(c.peak.y - val) <= Math.max(1e-6, Math.abs(val) * 0.005)));
      if (matchedCurve) {
        claims.push({
          panel: panel.label,
          text: textMatch,
          status: matchedCurve.dataBasis === "raw" ? "verified_raw" : "verified_processed",
          binding: `曲线「${matchedCurve.curve}」峰值 (${matchedCurve.dataBasis})`,
        });
      } else {
        claims.push({ panel: panel.label, text: textMatch, status: "unverified", binding: "未绑定到已绘制曲线或参考线" });
      }
    }
  });

  pieces.push("</svg>");

  // Layout check
  const preset = JOURNAL_PRESETS[spec.journalPreset] || JOURNAL_PRESETS.default;
  const scaleToPt = preset.widthMm ? ((preset.widthMm / 25.4) * 72) / totalW : 0.75;
  const effTitle = Number((spec.titleSize * scaleToPt).toFixed(2));
  const effLabel = Number((spec.labelSize * scaleToPt).toFixed(2));
  const effTick = Number((spec.tickSize * scaleToPt).toFixed(2));
  const issues: LayoutIssue[] = [];
  if (preset.widthMm) {
    if (effTick < preset.minTickPt) {
      issues.push({ code: "TICK_FONT_SMALL", severity: "warn", message: `缩至 ${preset.widthMm} mm 后刻度仅 ${effTick} pt（建议 ≥ ${preset.minTickPt} pt）` });
    }
    if (effLabel < preset.minLabelPt) {
      issues.push({ code: "LABEL_FONT_SMALL", severity: "warn", message: `缩至 ${preset.widthMm} mm 后轴标签仅 ${effLabel} pt（建议 ≥ ${preset.minLabelPt} pt）` });
    }
    const scaledH = (totalH / totalW) * preset.widthMm;
    if (preset.maxHeightMm && scaledH > preset.maxHeightMm) {
      issues.push({ code: "HEIGHT_EXCEEDS_MAX", severity: "warn", message: `缩放后高度 ${scaledH.toFixed(1)} mm 超出上限 ${preset.maxHeightMm} mm` });
    }
  }
  if (maxLegendItems > 6) {
    issues.push({ code: "LEGEND_CROWDED", severity: "warn", message: `图例项达 ${maxLegendItems} 条，建议精简或拆分多面板` });
  }

  return {
    svg: pieces.join("\n"),
    layoutCheck: {
      preset: spec.journalPreset,
      presetLabel: preset.label,
      targetWidthMm: preset.widthMm,
      scaleToPt: Number(scaleToPt.toFixed(4)),
      effectivePt: { title: effTitle, label: effLabel, tick: effTick },
      status: issues.length ? "warn" : "pass",
      issues,
    },
    scientificCheck: {
      hasProcessedCurves,
      curves,
      overlays,
      claims,
    },
  };
}
