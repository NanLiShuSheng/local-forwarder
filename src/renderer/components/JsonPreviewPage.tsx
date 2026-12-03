import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { flattenJsonValue, jsonPreviewType, parseJsonPreviewText, parsePipeDelimitedArray, type JsonPreviewRow, type JsonPreviewValue, type PipeDelimitedArrayPreview } from "../../shared/json-preview";
import { trackUsage } from "../usage-tracking";

type JsonPreviewView = "tree" | "table" | "raw";

/** 表格视图最多挂载 500 行，防止超大 JSON 创建过多 DOM 节点。 */
const JSON_PREVIEW_RENDER_LIMIT = 500;
/** 编辑器连续输入时的解析防抖窗口（毫秒），平衡输入响应与解析开销。 */
const JSON_INPUT_DEBOUNCE_MS = 120;

const defaultJsonText = `{
  "duration": "7ms",
  "note": "查询成功",
  "code": 1,
  "records": [
    {
      "qqfylx": "",
      "cblx": "3",
      "xyhtfylx": "",
      "khkzxz": "",
      "zhlb": "1",
      "khlb": "0",
      "zzjzh": "100997415",
      "khh": "5937371",
      "khfz": "110",
      "zhzt": "0",
      "khfl": "1",
      "wtfs": "1;4;6;53;80;96",
      "zjzh": "100997415",
      "khrq": "20260803",
      "zhmc": "重置密码",
      "fylxc": "999988379999898299999999553699999999999999999999999999999999980088812999999999999"
    }
  ],
  "count": 1,
  "upstreamCode": "1",
  "upstreamNote": "查询成功",
  "upstreamDuration": "5ms",
  "clzt": 8,
  "timeout": false
}`;
const defaultParseResult = parseJsonPreviewText(defaultJsonText);

function isContainer(value: JsonPreviewValue): value is JsonPreviewValue[] | { [key: string]: JsonPreviewValue } {
  return Array.isArray(value) || (typeof value === "object" && value !== null);
}

function childEntries(value: JsonPreviewValue): Array<{ key: string; path: string; value: JsonPreviewValue }> {
  if (Array.isArray(value)) return value.map((child, index) => ({ key: `[${index}]`, path: `[${index}]`, value: child }));
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).map(([key, child]) => ({ key, path: /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`, value: child }));
  }
  return [];
}

function valueText(value: JsonPreviewValue): string {
  if (typeof value === "string") return value;
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.length} 项]`;
  if (typeof value === "object") return `{${Object.keys(value).length} 个字段}`;
  return String(value);
}

function valueClass(value: JsonPreviewValue): string {
  return jsonPreviewType(value);
}

function displayValue(value: JsonPreviewValue, maxLength = 160): string {
  const text = typeof value === "string" ? value : valueText(value);
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/** 返回默认展开路径：根节点和第一层容器，避免首次渲染深度展开整棵大树。 */
export function defaultExpandedPaths(value: JsonPreviewValue): Set<string> {
  const paths = new Set<string>(["$"]);
  if (!isContainer(value)) return paths;
  for (const child of childEntries(value)) {
    if (isContainer(child.value)) paths.add(`$${child.path}`);
  }
  return paths;
}

/** 收集所有容器路径；仅在用户主动“全部展开”时执行完整递归。 */
function allContainerPaths(value: JsonPreviewValue): Set<string> {
  const paths = new Set<string>(["$"]);
  /** 深度优先记录每个容器子节点的完整路径。 */
  const visit = (node: JsonPreviewValue, parentPath: string) => {
    for (const child of childEntries(node)) {
      const childPath = `${parentPath}${child.path}`;
      if (!isContainer(child.value)) continue;
      paths.add(childPath);
      visit(child.value, childPath);
    }
  };
  visit(value, "$");
  return paths;
}

export function createJsonPrefillGuard() {
  let lastPrefillText: string | undefined;
  let hasApplied = false;
  return (prefillText: string | undefined, updateInput: (text: string) => void, onPrefillApplied?: () => void) => {
    if (prefillText === undefined) {
      lastPrefillText = undefined;
      hasApplied = false;
      return;
    }
    if (hasApplied && lastPrefillText === prefillText) return;
    updateInput(prefillText);
    lastPrefillText = prefillText;
    hasApplied = true;
    onPrefillApplied?.();
  };
}

/** JSON 搜索结果：匹配节点用于过滤展示，容器路径用于自动展开命中分支。 */
export interface JsonSearchPaths {
  /** 需要展开的根节点及命中容器路径。 */
  expandedPaths: Set<string>;
  /** 命中节点及其祖先链路径，供树形和表格视图保留上下文。 */
  matchingPaths: Set<string>;
}

/**
 * 单次深度遍历完成 JSON 搜索，收集命中节点和需要展开的容器。
 * 空搜索返回空集合；搜索词会去除首尾空白并忽略大小写。
 */
export function searchJsonPaths(value: JsonPreviewValue, search: string): JsonSearchPaths {
  const expandedPaths = new Set<string>();
  const matchingPaths = new Set<string>();
  const needle = search.trim().toLocaleLowerCase();
  if (needle === "") return { expandedPaths, matchingPaths };

  /** 深度优先返回当前节点是否命中，命中时同步记录自身和祖先链。 */
  const visit = (node: JsonPreviewValue, path: string, key: string): boolean => {
    const selfMatches = `${key} ${path} ${valueText(node)}`.toLocaleLowerCase().includes(needle);
    let descendantMatches = false;
    for (const child of childEntries(node)) {
      if (visit(child.value, `${path}${child.path}`, child.key)) descendantMatches = true;
    }
    const matches = selfMatches || descendantMatches;
    if (matches) {
      matchingPaths.add(path);
      if (isContainer(node)) expandedPaths.add(path);
    }
    return matches;
  };

  visit(value, "$", "$");
  return { expandedPaths, matchingPaths };
}

/**
 * 根据展开状态和可选搜索命中裁剪表格行。
 * 输入 `rows` 必须是由 `flattenJsonValue` 生成的先序遍历序列；通过祖先栈判断当前行是否被收起节点隐藏。
 */
function visibleTableRows(rows: JsonPreviewRow[], expandedPaths: Set<string>, matchingPaths?: Set<string>): JsonPreviewRow[] {
  const visible: JsonPreviewRow[] = [];
  const ancestors: Array<{ expanded: boolean }> = [];
  for (const row of rows) {
    while (ancestors.length > row.depth) ancestors.pop();
    const expandable = row.type === "object" || row.type === "array";
    const hiddenByAncestor = ancestors.some((ancestor) => !ancestor.expanded);
    if (!hiddenByAncestor && (matchingPaths === undefined || matchingPaths.has(row.path))) visible.push(row);
    if (expandable) ancestors.push({ expanded: expandedPaths.has(row.path) });
  }
  return visible;
}

function ValueLabel({ value }: { value: JsonPreviewValue }) {
  const fullText = typeof value === "string" ? JSON.stringify(value) : valueText(value);
  return <span className={`json-preview-value json-preview-value-${valueClass(value)}`} title={fullText}>{displayValue(value)}</span>;
}

function DelimitedArrayTable({ preview }: { preview: PipeDelimitedArrayPreview }) {
  return <div className="json-preview-delimited-table-wrap" role="region" aria-label="按竖线拆分的数组数据">
    <table className="json-preview-delimited-table">
      <thead><tr><th scope="col">索引</th>{preview.headers.map((_, index) => <th scope="col" key={index}>{index}</th>)}</tr></thead>
      <tbody>
        <tr><th scope="row">字段名</th>{preview.headers.map((header, index) => <td key={index} className={header === "" ? "json-preview-delimited-empty" : undefined}>{header}</td>)}</tr>
        {preview.rows.length === 0 ? <tr><th scope="row">数据</th><td className="json-preview-delimited-empty" colSpan={preview.headers.length} /> </tr> : preview.rows.map((row, rowIndex) => <tr key={rowIndex}><th scope="row">数据 {rowIndex + 1}</th>{row.map((cell, cellIndex) => <td key={cellIndex} className={cell === "" ? "json-preview-delimited-empty" : undefined}>{cell}</td>)}</tr>)}
      </tbody>
    </table>
  </div>;
}

interface TreeNodeProps {
  keyLabel: string;
  path: string;
  value: JsonPreviewValue;
  depth: number;
  expandedPaths: Set<string>;
  visiblePaths?: Set<string>;
  selectedPath: string;
  onSelect: (path: string) => void;
  onToggle: (path: string) => void;
}

function TreeNode({ keyLabel, path, value, depth, expandedPaths, visiblePaths, selectedPath, onSelect, onToggle }: TreeNodeProps) {
  if (visiblePaths !== undefined && !visiblePaths.has(path)) return null;
  const container = isContainer(value);
  const expanded = expandedPaths.has(path);
  const entries = container ? childEntries(value) : [];
  const delimitedArray = parsePipeDelimitedArray(value);
  return <>
    <div className={`json-preview-tree-row ${selectedPath === path ? "selected" : ""}`} style={{ paddingLeft: `${depth * 18 + 8}px` }} onClick={() => onSelect(path)}>
      {container ? <button className="json-preview-tree-toggle" type="button" aria-label={expanded ? "收起节点" : "展开节点"} onClick={(event) => { event.stopPropagation(); onToggle(path); }}>{expanded ? "⌄" : "›"}</button> : <span className="json-preview-tree-toggle empty">·</span>}
      <span className="json-preview-tree-key">{keyLabel}</span><span className="json-preview-tree-colon">: </span><ValueLabel value={value} />
      {container && <span className="json-preview-count">{Array.isArray(value) ? `${value.length} 项` : `${Object.keys(value).length} 字段`}</span>}
    </div>
    {container && expanded && (delimitedArray ? <DelimitedArrayTable preview={delimitedArray} /> : entries.map((child) => <TreeNode key={child.path} keyLabel={child.key} path={`${path}${child.path}`} value={child.value} depth={depth + 1} expandedPaths={expandedPaths} visiblePaths={visiblePaths} selectedPath={selectedPath} onSelect={onSelect} onToggle={onToggle} />))}
  </>;
}

function typeLabel(type: JsonPreviewRow["type"]): string {
  return type === "object" ? "对象" : type === "array" ? "数组" : type === "string" ? "字符串" : type === "number" ? "数字" : type === "boolean" ? "布尔值" : "空值";
}

function jsonStats(value: JsonPreviewValue) {
  let fields = 0;
  let arrays = 0;
  const visit = (node: JsonPreviewValue) => {
    for (const child of childEntries(node)) {
      fields += 1;
      if (Array.isArray(child.value)) arrays += 1;
      visit(child.value);
    }
  };
  visit(value);
  return { rootType: jsonPreviewType(value), fields, arrays };
}

interface JsonPreviewCanvasColors {
  background: string;
  codeBackground: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  subtleBorder: string;
  bright: string;
  text: string;
  muted: string;
  info: string;
  success: string;
  warning: string;
  danger: string;
  selectionRowBackground: string;
  selectionRowText: string;
  selectionRowAccent: string;
  selectionTabText: string;
  selectionTabUnderline: string;
}

interface JsonPreviewCanvasOptions {
  preview: HTMLElement;
  activeView: JsonPreviewView;
  value: JsonPreviewValue;
  formatted: string;
  visibleRows: JsonPreviewRow[];
  selectedPath: string;
  search: string;
  stats: ReturnType<typeof jsonStats>;
}

interface JsonPreviewCanvasResult {
  canvas: HTMLCanvasElement;
  scaled: boolean;
}

const exportSansFont = '14px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const exportBoldFont = '700 16px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const exportMonoFont = '13px ui-monospace, SFMono-Regular, Menlo, monospace';
const exportSmallFont = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const exportLineHeight = 20;
const exportMaxCanvasEdge = 16000;

function cssToken(style: CSSStyleDeclaration, name: string, fallback: string): string {
  return style.getPropertyValue(name).trim() || fallback;
}

function exportColors(preview: HTMLElement): JsonPreviewCanvasColors {
  const style = getComputedStyle(preview);
  return {
    background: cssToken(style, "--panel-background", style.backgroundColor || "#ffffff"),
    codeBackground: cssToken(style, "--code-background", "#f6f8fa"),
    surface: cssToken(style, "--surface-background", "#f6f8fa"),
    surfaceAlt: cssToken(style, "--surface-alt-background", "#eff2f5"),
    border: cssToken(style, "--border-default", "#d0d7de"),
    subtleBorder: cssToken(style, "--border-subtle", "#d8dee4"),
    bright: cssToken(style, "--text-bright", "#1f2328"),
    text: cssToken(style, "--text-secondary", "#424a53"),
    muted: cssToken(style, "--text-muted", "#59636e"),
    info: cssToken(style, "--info", "#2563eb"),
    success: cssToken(style, "--text-success", "#1a7f37"),
    warning: cssToken(style, "--warning", "#946300"),
    danger: cssToken(style, "--danger-text", "#a40e26"),
    selectionRowBackground: cssToken(style, "--selection-row-background", "#e9f8f2"),
    selectionRowText: cssToken(style, "--selection-row-text", "#18232f"),
    selectionRowAccent: cssToken(style, "--selection-row-accent", "#0f9f76"),
    selectionTabText: cssToken(style, "--selection-tab-text", "#087f5c"),
    selectionTabUnderline: cssToken(style, "--selection-tab-underline", "#0f9f76"),
  };
}

function wrapCanvasText(context: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  if (maxWidth <= 0) return [text];
  return text.split(/\r?\n/).flatMap((segment) => {
    if (segment === "") return [""];
    const lines: string[] = [];
    let line = "";
    for (const character of Array.from(segment)) {
      const next = `${line}${character}`;
      if (line !== "" && context.measureText(next).width > maxWidth) {
        lines.push(line);
        line = character;
      } else {
        line = next;
      }
    }
    lines.push(line);
    return lines;
  });
}

function canvasValueColor(type: JsonPreviewRow["type"], colors: JsonPreviewCanvasColors): string {
  if (type === "string") return colors.info;
  if (type === "number") return colors.warning;
  if (type === "boolean") return colors.danger;
  if (type === "object" || type === "array") return colors.text;
  return colors.muted;
}

function drawCanvasText(context: CanvasRenderingContext2D, lines: string[], x: number, top: number, color: string, font: string): void {
  context.font = font;
  context.fillStyle = color;
  lines.forEach((line, index) => context.fillText(line, x, top + index * exportLineHeight));
}

function createJsonPreviewCanvas(options: JsonPreviewCanvasOptions): JsonPreviewCanvasResult {
  const { preview, activeView, value, formatted, visibleRows, selectedPath, search, stats } = options;
  const colors = exportColors(preview);
  const width = Math.max(720, Math.min(1600, Math.ceil(preview.getBoundingClientRect().width || preview.clientWidth || 1200)));
  const padding = 24;
  const contentWidth = width - padding * 2;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = 1;
  const measureContext = canvas.getContext("2d");
  if (measureContext === null) throw new Error("无法创建图片画布");

  const tableColumnWidths = [contentWidth * 0.38, contentWidth * 0.47, contentWidth * 0.15];
  const tableLayouts = visibleRows.map((row) => {
    const keyIndentation = row.depth * 18;
    measureContext.font = exportMonoFont;
    const keyLines = wrapCanvasText(measureContext, row.key, tableColumnWidths[0] - keyIndentation - 12);
    measureContext.font = exportSansFont;
    const valueLines = wrapCanvasText(measureContext, displayValue(row.value), tableColumnWidths[1] - 12);
    measureContext.font = exportSmallFont;
    const typeLines = wrapCanvasText(measureContext, typeLabel(row.type), tableColumnWidths[2] - 12);
    return { row, keyLines, keyIndentation, valueLines, typeLines, height: Math.max(keyLines.length, valueLines.length, typeLines.length) * exportLineHeight + 12 };
  });
  measureContext.font = exportMonoFont;
  const rawLines = formatted.split(/\r?\n/).flatMap((line) => wrapCanvasText(measureContext, line, contentWidth - 20));
  const treeLayouts = visibleRows.map((row) => {
    const indent = row.depth * 18 + 10;
    measureContext.font = exportMonoFont;
    const labelLines = wrapCanvasText(measureContext, `${row.key}: ${displayValue(row.value)}`, contentWidth - indent - 10);
    return { row, labelLines, height: Math.max(1, labelLines.length) * exportLineHeight + 8 };
  });

  const headerHeight = 62;
  const tabsHeight = 38;
  const summaryHeight = 64;
  const toolbarHeight = activeView === "raw" ? 0 : 40;
  const dataTop = padding + headerHeight + tabsHeight + summaryHeight + toolbarHeight + 22;
  const dataHeight = activeView === "raw"
    ? Math.max(120, rawLines.length * exportLineHeight + 20)
    : activeView === "table"
      ? Math.max(120, 34 + tableLayouts.reduce((total, layout) => total + layout.height, 0))
      : Math.max(120, treeLayouts.reduce((total, layout) => total + layout.height, 0) + 12);
  const totalHeight = dataTop + dataHeight + 48;
  const scale = Math.min(1, exportMaxCanvasEdge / width, exportMaxCanvasEdge / totalHeight);
  canvas.width = Math.max(1, Math.floor(width * scale));
  canvas.height = Math.max(1, Math.floor(totalHeight * scale));
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("无法创建图片画布");
  context.scale(scale, scale);
  context.textBaseline = "top";
  context.fillStyle = colors.background;
  context.fillRect(0, 0, width, totalHeight);
  context.strokeStyle = colors.border;
  context.strokeRect(0.5, 0.5, width - 1, totalHeight - 1);

  context.font = exportBoldFont;
  context.fillStyle = colors.bright;
  context.fillText("数据预览", padding, padding);
  context.font = exportSmallFont;
  context.fillStyle = colors.success;
  context.fillText("● 有效 JSON", padding, padding + 26);

  const tabLabels: Array<[JsonPreviewView, string]> = [["tree", "树形视图"], ["table", "表格视图"], ["raw", "原始 JSON"]];
  tabLabels.forEach(([view, label], index) => {
    const x = padding + index * 92;
    if (view === activeView) {
      context.fillStyle = colors.surfaceAlt;
      context.fillRect(x, padding + headerHeight, 82, 28);
    }
    context.font = exportSmallFont;
    context.fillStyle = view === activeView ? colors.selectionTabText : colors.muted;
    context.fillText(label, x + 10, padding + headerHeight + 7);
    if (view === activeView) {
      context.fillStyle = colors.selectionTabUnderline;
      context.fillRect(x, padding + headerHeight + 26, 82, 2);
    }
  });

  const summary = [["根节点", stats.rootType], ["字段数", String(stats.fields)], ["数组", String(stats.arrays)], ["解析状态", "<1ms"]];
  const summaryGap = 8;
  const summaryWidth = (contentWidth - summaryGap * (summary.length - 1)) / summary.length;
  const summaryTop = padding + headerHeight + tabsHeight;
  summary.forEach(([label, text], index) => {
    const x = padding + index * (summaryWidth + summaryGap);
    context.fillStyle = colors.surfaceAlt;
    context.fillRect(x, summaryTop, summaryWidth, summaryHeight);
    context.strokeStyle = colors.subtleBorder;
    context.strokeRect(x + 0.5, summaryTop + 0.5, summaryWidth - 1, summaryHeight - 1);
    context.font = exportSmallFont;
    context.fillStyle = colors.muted;
    context.fillText(label, x + 10, summaryTop + 10);
    context.font = `700 ${exportSmallFont.slice(0, -2)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    context.fillStyle = index === 3 ? colors.success : colors.bright;
    context.fillText(text, x + 10, summaryTop + 32);
  });

  if (activeView !== "raw") {
    const toolbarTop = summaryTop + summaryHeight + 12;
    context.strokeStyle = colors.border;
    context.strokeRect(padding + 0.5, toolbarTop + 0.5, 230, 28);
    context.font = exportSmallFont;
    context.fillStyle = colors.muted;
    context.fillText(search === "" ? "过滤字段或值" : `过滤：${search}`, padding + 10, toolbarTop + 7);
  }

  context.fillStyle = colors.codeBackground;
  context.fillRect(padding, dataTop, contentWidth, dataHeight);
  context.strokeStyle = colors.subtleBorder;
  context.strokeRect(padding + 0.5, dataTop + 0.5, contentWidth - 1, dataHeight - 1);

  if (activeView === "raw") {
    drawCanvasText(context, rawLines, padding + 10, dataTop + 12, colors.text, exportMonoFont);
  } else if (activeView === "table") {
    const headerLabels = ["字段 / 索引", "值", "类型"];
    let x = padding;
    context.fillStyle = colors.surfaceAlt;
    context.fillRect(padding, dataTop, contentWidth, 34);
    headerLabels.forEach((label, index) => {
      context.font = exportSmallFont;
      context.fillStyle = colors.muted;
      context.fillText(label, x + 10, dataTop + 9);
      x += tableColumnWidths[index];
    });
    let rowTop = dataTop + 34;
    tableLayouts.forEach((layout) => {
      const selected = layout.row.path === selectedPath;
      if (selected) {
        context.fillStyle = colors.selectionRowBackground;
        context.fillRect(padding, rowTop, contentWidth, layout.height);
        context.fillStyle = colors.selectionRowAccent;
        context.fillRect(padding, rowTop, 3, layout.height);
      }
      drawCanvasText(context, layout.keyLines, padding + layout.keyIndentation + 10, rowTop + 6, selected ? colors.selectionRowText : colors.info, exportMonoFont);
      drawCanvasText(context, layout.valueLines, padding + tableColumnWidths[0] + 10, rowTop + 6, selected ? colors.selectionRowText : canvasValueColor(layout.row.type, colors), exportSansFont);
      drawCanvasText(context, layout.typeLines, padding + tableColumnWidths[0] + tableColumnWidths[1] + 10, rowTop + 6, selected ? colors.selectionRowText : colors.muted, exportSmallFont);
      context.strokeStyle = colors.subtleBorder;
      context.beginPath();
      context.moveTo(padding, rowTop + layout.height - 0.5);
      context.lineTo(padding + contentWidth, rowTop + layout.height - 0.5);
      context.stroke();
      rowTop += layout.height;
    });
  } else {
    let rowTop = dataTop + 8;
    treeLayouts.forEach((layout) => {
      const x = padding + layout.row.depth * 18 + 10;
      const selected = layout.row.path === selectedPath;
      if (selected) {
        context.fillStyle = colors.selectionRowBackground;
        context.fillRect(padding, rowTop - 2, contentWidth, layout.height);
        context.fillStyle = colors.selectionRowAccent;
        context.fillRect(padding, rowTop - 2, 3, layout.height);
      }
      context.font = exportMonoFont;
      context.fillStyle = selected ? colors.selectionRowText : canvasValueColor(layout.row.type, colors);
      context.fillText(`${layout.row.type === "object" || layout.row.type === "array" ? "⌄" : "·"} `, x - 10, rowTop);
      drawCanvasText(context, layout.labelLines, x + 8, rowTop, selected ? colors.selectionRowText : canvasValueColor(layout.row.type, colors), exportMonoFont);
      rowTop += layout.height;
    });
  }

  context.font = exportSmallFont;
  context.fillStyle = colors.muted;
  context.fillText(activeView === "table" ? "ⓘ 点击对象或数组行可展开子字段" : "ⓘ 长字符串默认截断，数组和对象会显示节点数量", padding, dataTop + dataHeight + 18);
  return { canvas, scaled: scale < 1 };
}

/** JSON 可视化页面：支持树形、表格、原文、搜索、预填和图片导出。 */
export function JsonPreviewPage({ prefillText, onPrefillApplied }: { prefillText?: string; onPrefillApplied?: () => void } = {}) {
  const [inputText, setInputText] = useState(defaultJsonText);
  const [parseResult, setParseResult] = useState(() => defaultParseResult);
  const [activeView, setActiveView] = useState<JsonPreviewView>("tree");
  const [search, setSearch] = useState("");
  const [selectedPath, setSelectedPath] = useState("$");
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => defaultParseResult.ok ? defaultExpandedPaths(defaultParseResult.value) : new Set(["$"]));
  const [tableExpandedPaths, setTableExpandedPaths] = useState<Set<string>>(() => new Set(["$"]));
  const [notice, setNotice] = useState("");
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLElement>(null);
  const parseTimerRef = useRef<number | undefined>(undefined);
  const prefillGuardRef = useRef<ReturnType<typeof createJsonPrefillGuard> | null>(null);
  if (prefillGuardRef.current === null) prefillGuardRef.current = createJsonPrefillGuard();

  // 输入框即时更新，昂贵的递归搜索使用延迟值，避免大 JSON 输入时阻塞按键反馈。
  const deferredSearch = useDeferredValue(search);
  // 搜索只在有内容时执行；结果同时驱动树形路径过滤和表格行裁剪。
  const searchState = useMemo(() => parseResult.ok && deferredSearch.trim() !== "" ? searchJsonPaths(parseResult.value, deferredSearch) : undefined, [deferredSearch, parseResult]);
  // 搜索展开是临时叠加状态，不污染用户手动维护的展开集合。
  const effectiveExpandedPaths = useMemo(() => {
    if (searchState === undefined) return expandedPaths;
    return new Set([...expandedPaths, ...searchState.expandedPaths]);
  }, [expandedPaths, searchState]);
  // 表格视图同样叠加搜索展开路径，确保命中的深层行在表格中可见。
  const effectiveTableExpandedPaths = useMemo(() => {
    if (searchState === undefined) return tableExpandedPaths;
    return new Set([...tableExpandedPaths, ...searchState.expandedPaths]);
  }, [searchState, tableExpandedPaths]);
  // 只有表格视图需要先扁平化整棵树，其他视图不承担这份成本。
  const rows = useMemo(() => parseResult.ok && activeView === "table" ? flattenJsonValue(parseResult.value) : [], [activeView, parseResult]);
  // 统计信息只随解析结果变化，并与视图切换解耦。
  const stats = useMemo(() => parseResult.ok ? jsonStats(parseResult.value) : undefined, [parseResult]);
  // 基于展开状态和搜索命中裁剪可见行，供表格渲染与图片导出复用。
  const tableRows = useMemo(
    () => visibleTableRows(rows, effectiveTableExpandedPaths, searchState?.matchingPaths),
    [effectiveTableExpandedPaths, rows, searchState],
  );
  // DOM 只接收有界行数，完整结果仅用于展示“共 N 行”的提示。
  const tableVisibleRows = useMemo(() => tableRows.slice(0, JSON_PREVIEW_RENDER_LIMIT), [tableRows]);
  const tableRowsTruncated = tableRows.length > JSON_PREVIEW_RENDER_LIMIT;
  const parseError = parseResult.ok ? "" : parseResult.error;

  /** 更新输入文本；编辑器连续输入可延迟 120 ms 解析，预填、导入和清空则立即生效。 */
  const updateInput = (value: string, defer = false) => {
    setInputText(value);
    // 解析会重建展开集合和派生状态，因此防抖回调只处理最后一次输入值。
    const applyInput = () => {
      const next = parseJsonPreviewText(value);
      setParseResult(next);
      setSelectedPath("$");
      const nextExpandedPaths = next.ok ? defaultExpandedPaths(next.value) : new Set(["$"]);
      setExpandedPaths(nextExpandedPaths);
      setTableExpandedPaths(new Set(["$"]));
    };
    // 立即执行路径必须取消尚未触发的旧解析，防止旧文本稍后覆盖新内容。
    if (parseTimerRef.current !== undefined) window.clearTimeout(parseTimerRef.current);
    if (!defer) {
      parseTimerRef.current = undefined;
      applyInput();
      return;
    }
    parseTimerRef.current = window.setTimeout(() => {
      parseTimerRef.current = undefined;
      applyInput();
    }, JSON_INPUT_DEBOUNCE_MS);
  };

  /** 只更新搜索框原始值；昂贵搜索由 useDeferredValue 延后执行。 */
  const updateSearch = (value: string) => {
    setSearch(value);
  };

  useEffect(() => {
    prefillGuardRef.current?.(prefillText, updateInput, onPrefillApplied);
  }, [prefillText, onPrefillApplied]);

  // 页面卸载时清除防抖计时器，避免延迟回调更新已卸载组件。
  useEffect(() => () => {
    if (parseTimerRef.current !== undefined) window.clearTimeout(parseTimerRef.current);
  }, []);

  const importFile = async (file: File | undefined) => {
    if (file === undefined) return;
    try {
      updateInput(await file.text());
      setNotice(`已导入：${file.name}`);
      trackUsage("json_import", "success");
    } catch {
      trackUsage("json_import", "failure");
      setNotice("文件读取失败");
    }
    window.setTimeout(() => setNotice(""), 1800);
  };

  const togglePath = (path: string) => {
    setExpandedPaths((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const toggleTablePath = (path: string) => {
    setTableExpandedPaths((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const copyText = async (text: string, successMessage: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(successMessage);
      trackUsage("json_copy", "success");
    } catch {
      trackUsage("json_copy", "failure");
      setNotice("复制失败，请检查剪贴板权限");
    }
    window.setTimeout(() => setNotice(""), 1800);
  };

  const copyFormatted = () => {
    if (parseResult.ok) void copyText(parseResult.formatted, "格式化 JSON 已复制");
  };

  const formatInput = () => {
    if (!parseResult.ok) return trackUsage("json_format", "failure");
    setInputText(parseResult.formatted);
    trackUsage("json_format", "success");
  };

  const clearInput = () => {
    updateInput("");
    trackUsage("json_clear", "success");
  };

  const exportPreviewImage = async () => {
    const preview = previewRef.current;
    if (preview === null || !parseResult.ok || isExporting) return;
    setIsExporting(true);
    try {
      const rootRow: JsonPreviewRow = {
        path: "$",
        key: "$",
        value: parseResult.value,
        type: jsonPreviewType(parseResult.value),
        depth: 0,
      };
      const rootExpanded = effectiveExpandedPaths.has("$");
      // 导出复用当前可见路径和搜索命中集合，确保图片内容与屏幕预览一致。
      const visibleRows = activeView === "tree"
        ? [rootRow, ...(rootExpanded ? visibleTableRows(flattenJsonValue(parseResult.value), effectiveExpandedPaths, searchState?.matchingPaths) : [])]
        : activeView === "table" ? tableVisibleRows : [];
      const { canvas, scaled } = createJsonPreviewCanvas({
        preview,
        activeView,
        value: parseResult.value,
        formatted: parseResult.formatted,
        visibleRows,
        selectedPath,
        search,
        stats: stats ?? jsonStats(parseResult.value),
      });
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (blob === null || blob.type !== "image/png") throw new Error("图片格式无效");
      const objectUrl = URL.createObjectURL(blob);
      try {
        const link = document.createElement("a");
        link.download = `json-preview-${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
        link.href = objectUrl;
        link.click();
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      }
      setNotice(scaled ? "数据预览图片已导出（数据较长，已自动缩放）" : "数据预览图片已导出");
      trackUsage("json_export_image", "success");
    } catch {
      trackUsage("json_export_image", "failure");
      setNotice("图片导出失败，请减少数据量后重试");
    } finally {
      setIsExporting(false);
      window.setTimeout(() => setNotice(""), 2200);
    }
  };

  const expandAll = () => {
    if (!parseResult.ok) return;
    // “全部展开”是显式用户操作，允许一次性遍历整个 JSON 树。
    const allPaths = allContainerPaths(parseResult.value);
    setExpandedPaths(allPaths);
    setTableExpandedPaths(allPaths);
  };

  const collapseAll = () => {
    const rootPath = new Set(["$"]);
    setExpandedPaths(rootPath);
    setTableExpandedPaths(rootPath);
  };

  return <section className="json-preview-panel">
    <div className="json-preview-workspace">
      <section className={`json-preview-input-shell ${isEditorOpen ? "open" : ""}`}>
        <div className="json-preview-input-bar">
          <div className="json-preview-input-summary"><h3>输入 JSON</h3><div className={`json-preview-status ${parseResult.ok ? "valid" : "invalid"}`}><span className="status-dot" />{parseResult.ok ? "已解析" : "JSON 解析失败"}</div><span className="json-preview-input-meta">{inputText.length.toLocaleString("zh-CN")} 字符 · {isEditorOpen ? "正在编辑" : "当前内容已收起"}</span></div>
          <button className="secondary-button" type="button" onClick={() => setIsEditorOpen((current) => !current)}>{isEditorOpen ? "收起编辑器" : "重新编辑"}</button>
        </div>
        {isEditorOpen && <div className="json-preview-input-editor">
          <div className="json-preview-card-actions"><input ref={fileInputRef} className="json-preview-file-input" type="file" accept=".json,.txt,application/json,text/plain" aria-label="导入 JSON 文件" onChange={(event) => { void importFile(event.currentTarget.files?.[0]); event.currentTarget.value = ""; }} /><button className="secondary-button" type="button" onClick={() => fileInputRef.current?.click()}>导入文件</button><button className="secondary-button" type="button" disabled={!parseResult.ok} onClick={formatInput}>格式化</button><button className="primary-button" type="button" disabled={!parseResult.ok} onClick={copyFormatted}>复制格式化 JSON</button><button className="secondary-button" type="button" onClick={clearInput}>清空</button></div>
          <textarea className="json-preview-input" aria-label="输入 JSON" value={inputText} onChange={(event) => updateInput(event.target.value, true)} spellCheck={false} />
          <div className="json-preview-input-footer"><span>支持粘贴带反斜杠的响应字符串</span><span>{inputText.length.toLocaleString("zh-CN")} 字符</span></div>
        </div>}
      </section>
      <section ref={previewRef} className="json-preview-card json-preview-output-card">
        <div className="json-preview-output-heading"><div className="json-preview-output-title"><h3>数据预览</h3>{parseResult.ok ? <span className="json-preview-valid-label">● 有效 JSON</span> : <span className="json-preview-error-label">● {parseError}</span>}</div><button className="secondary-button" type="button" data-json-preview-export-control="true" disabled={!parseResult.ok || isExporting} onClick={() => void exportPreviewImage()}>{isExporting ? "导出中…" : "导出图片"}</button></div>
        <div className="json-preview-tabs" role="tablist" aria-label="JSON 预览视图">
          {([["tree", "树形视图"], ["table", "表格视图"], ["raw", "原始 JSON"]] as const).map(([view, label]) => <button key={view} className={activeView === view ? "active" : ""} type="button" role="tab" aria-selected={activeView === view} onClick={() => setActiveView(view)}>{label}</button>)}
        </div>
        {parseResult.ok && stats ? <div className="json-preview-summary"><div><span>根节点</span><strong>{stats.rootType}</strong></div><div><span>字段数</span><strong>{stats.fields}</strong></div><div><span>数组</span><strong>{stats.arrays}</strong></div><div><span>解析状态</span><strong className="good">&lt;1ms</strong></div></div> : <div className="json-preview-error-box"><strong>无法展示数据</strong><span>{parseError}</span></div>}
        {parseResult.ok && activeView !== "raw" && <div className="json-preview-toolbar"><input aria-label="过滤字段或值" value={search} onChange={(event) => updateSearch(event.target.value)} placeholder="⌕ 过滤字段或值" /><div><button className="small-button" type="button" onClick={expandAll}>全部展开</button><button className="small-button" type="button" onClick={collapseAll}>全部收起</button></div></div>}
        {parseResult.ok && activeView === "tree" && <div className="json-preview-tree" role="tree"><TreeNode keyLabel="$" path="$" value={parseResult.value} depth={0} expandedPaths={effectiveExpandedPaths} visiblePaths={searchState?.matchingPaths} selectedPath={selectedPath} onSelect={setSelectedPath} onToggle={togglePath} /></div>}
        {parseResult.ok && activeView === "table" && <div className="json-preview-table-wrap"><table className="json-preview-table"><thead><tr><th>字段 / 索引</th><th>值</th><th>类型</th></tr></thead><tbody>{tableVisibleRows.map((row) => { const expandable = row.type === "object" || row.type === "array"; const expanded = effectiveTableExpandedPaths.has(row.path); return <tr key={row.path} className={selectedPath === row.path ? "selected" : ""} aria-expanded={expandable ? expanded : undefined} onClick={() => { setSelectedPath(row.path); if (expandable) toggleTablePath(row.path); }}><td><div className="json-preview-table-path" style={{ paddingLeft: `${row.depth * 18}px` }}>{expandable ? <button className="json-preview-table-toggle" type="button" aria-label={expanded ? "收起对象" : "展开对象"} onClick={(event) => { event.stopPropagation(); toggleTablePath(row.path); }}>{expanded ? "⌄" : "›"}</button> : <span className="json-preview-table-toggle empty">·</span>}<span title={row.path}>{row.key}</span></div></td><td title={typeof row.value === "string" ? row.value : undefined}>{displayValue(row.value)}</td><td>{typeLabel(row.type)}</td></tr>; })}</tbody></table>{tableRowsTruncated && <p className="json-preview-tip" role="status"><span>ⓘ</span>仅渲染前 {JSON_PREVIEW_RENDER_LIMIT} 行（共 {tableRows.length} 行），可使用过滤缩小结果范围。</p>}</div>}
        {parseResult.ok && activeView === "raw" && <pre className="json-preview-raw">{parseResult.formatted}</pre>}
        {parseResult.ok && <p className="json-preview-tip"><span>ⓘ</span>{activeView === "table" ? "点击对象或数组行可展开子字段；点击字段可查看当前节点。" : activeView === "tree" ? "点击字段可查看当前节点；长字符串默认截断，悬停可查看完整值。数组和对象会显示节点数量。" : "可在此查看格式化 JSON 原文。"}</p>}
      </section>
    </div>
    {notice && <div className="json-preview-notice" role="status">{notice}</div>}
  </section>;
}
