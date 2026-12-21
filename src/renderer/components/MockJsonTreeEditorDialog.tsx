import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { jsonPreviewType, type JsonPreviewType, type JsonPreviewValue } from "../../shared/json-preview";
import {
  addJsonTreeArrayItem,
  addJsonTreeObjectField,
  allJsonTreeContainerPaths,
  countJsonTreeNode,
  createJsonTreeValueForType,
  defaultJsonTreeExpandedPaths,
  deleteJsonTreeNode,
  encodeJsonStringLayers,
  findNearestJsonTreeContainer,
  flattenJsonTreeRows,
  formatJsonTreePath,
  getJsonTreeValueAtPath,
  jsonTreePrimitiveEditText,
  nextAvailableJsonTreeObjectKey,
  parseJsonTreeDocument,
  parseJsonTreePrimitiveEditText,
  parseJsonStringContainer,
  renameJsonTreeObjectKey,
  searchJsonTree,
  setJsonTreeValueAtPath,
  type JsonTreeEditorRow,
  type JsonTreePath,
} from "../../shared/json-tree-editor";
import { H5Select } from "./H5Select";
import { WorkspaceIcon } from "./WorkspaceChrome";

export interface MockJsonTreeEditorDialogProps {
  title: string;
  subtitle: string;
  body: string;
  hideHeader?: boolean;
  topBar?: ReactNode;
  footerStatus?: ReactNode;
  onDraftChange?: (value: string) => void;
  onClose: () => void;
  onApply: (formattedBody: string) => boolean | void | Promise<boolean | void>;
}

type EditorMode = "tree" | "source";

const nodeTypeOptions: ReadonlyArray<{ value: JsonPreviewType; label: string }> = [
  { value: "object", label: "对象 object" },
  { value: "array", label: "数组 array" },
  { value: "string", label: "字符串 string" },
  { value: "number", label: "数字 number" },
  { value: "boolean", label: "布尔 boolean" },
  { value: "null", label: "空值 null" },
];

function isContainerType(type: JsonPreviewType | undefined): boolean {
  return type === "object" || type === "array";
}

function isExpandableRow(row: JsonTreeEditorRow): boolean {
  return isContainerType(row.type) || row.embeddedJson !== undefined;
}

function rowValueText(row: JsonTreeEditorRow): string {
  if (row.embeddedJson !== undefined) {
    return row.embeddedJson.type === "array"
      ? `[ … ] · ${row.embeddedJson.size} 项`
      : `{ … } · ${row.embeddedJson.size} 个字段`;
  }
  if (row.type === "string") {
    const value = JSON.stringify(row.value);
    return value.length > 150 ? `${value.slice(0, 147)}…"` : value;
  }
  if (row.type === "object") return `{ … } · ${row.containerSize ?? 0} 个字段`;
  if (row.type === "array") return `[ … ] · ${row.containerSize ?? 0} 项`;
  if (row.type === "null") return "null";
  return String(row.value);
}

async function copyText(text: string): Promise<void> {
  // 优先使用异步剪贴板；在受限渲染环境里回退到隐藏 textarea，保持桌面端兼容性。
  if (navigator.clipboard?.writeText !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // 继续使用本地回退方案。
    }
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    if (!document.execCommand("copy")) throw new Error("复制失败");
  } finally {
    textarea.remove();
  }
}

export function MockJsonTreeEditorDialog({ title, subtitle, body, hideHeader = false, topBar, footerStatus, onDraftChange, onClose, onApply }: MockJsonTreeEditorDialogProps) {
  const parsedDocument = useMemo(() => parseJsonTreeDocument(body), [body]);
  const initialCanonical = useMemo(() => parsedDocument.ok ? JSON.stringify(parsedDocument.value) : body, [body, parsedDocument]);
  const [mode, setMode] = useState<EditorMode>(parsedDocument.ok ? "tree" : "source");
  const [draft, setDraft] = useState<JsonPreviewValue | undefined>(() => parsedDocument.ok ? parsedDocument.value : undefined);
  const [sourceText, setSourceText] = useState(parsedDocument.ok ? parsedDocument.formatted : body);
  const [sourceError, setSourceError] = useState<string | undefined>(parsedDocument.ok ? undefined : parsedDocument.error);
  const [selectedPath, setSelectedPath] = useState<JsonTreePath>([]);
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => parsedDocument.ok ? defaultJsonTreeExpandedPaths(parsedDocument.value) : new Set(["$"]));
  const [collapsedSearchPaths, setCollapsedSearchPaths] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [keyText, setKeyText] = useState("");
  const [keyError, setKeyError] = useState<string | undefined>();
  const [valueText, setValueText] = useState("");
  const [valueError, setValueError] = useState<string | undefined>();
  const [replaceText, setReplaceText] = useState("");
  const [replaceError, setReplaceError] = useState<string | undefined>();
  const [inspectorRevision, setInspectorRevision] = useState(0);
  const [copied, setCopied] = useState<string | undefined>();
  const [applying, setApplying] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const valueInputRef = useRef<HTMLTextAreaElement | null>(null);
  const onCloseRef = useRef(onClose);
  const onDraftChangeRef = useRef(onDraftChange);
  const applyRef = useRef<() => void>(() => undefined);

  const selectedPathLabel = formatJsonTreePath(selectedPath);
  const selectedResult = draft === undefined ? undefined : getJsonTreeValueAtPath(draft, selectedPath);
  const selectedValue = selectedResult?.ok === true ? selectedResult.value : undefined;
  const selectedType = selectedValue === undefined ? undefined : jsonPreviewType(selectedValue);
  const selectedEmbedded = useMemo(() => selectedValue === undefined ? undefined : parseJsonStringContainer(selectedValue), [selectedValue]);
  const selectedKey = typeof selectedPath.at(-1) === "string" ? String(selectedPath.at(-1)) : "";
  const selectedObjectField = selectedPath.length > 0 && typeof selectedPath.at(-1) === "string";
  const searchValue = search.trim();
  const searchResult = useMemo(() => {
    if (draft === undefined || searchValue === "") return undefined;
    return searchJsonTree(draft, searchValue);
  }, [draft, searchValue]);
  const effectiveExpandedPaths = useMemo(() => {
    const next = new Set(searchResult?.expandedPaths ?? expandedPaths);
    for (const pathLabel of collapsedSearchPaths) next.delete(pathLabel);
    return next;
  }, [collapsedSearchPaths, expandedPaths, searchResult]);
  const treeView = useMemo(() => {
    if (draft === undefined) return { rows: [], truncated: false };
    return flattenJsonTreeRows(draft, effectiveExpandedPaths, searchResult?.matchingPaths, 1_600);
  }, [draft, effectiveExpandedPaths, searchResult]);
  const nodeCount = useMemo(() => draft === undefined ? 0 : countJsonTreeNode(draft), [draft]);
  const sourceParse = useMemo(() => parseJsonTreeDocument(sourceText), [sourceText]);
  const sourceNodeCount = useMemo(() => sourceParse.ok ? countJsonTreeNode(sourceParse.value) : 0, [sourceParse]);
  const displayedNodeCount = mode === "source" && sourceParse.ok ? sourceNodeCount : nodeCount;
  const sourceDisplayError = sourceError ?? (sourceParse.ok ? undefined : sourceParse.error);
  const currentCanonical = mode === "source"
    ? sourceParse.ok ? JSON.stringify(sourceParse.value) : sourceText
    : draft === undefined ? "" : JSON.stringify(draft);
  const modified = currentCanonical !== initialCanonical;
  const nearestObjectPath = draft === undefined ? undefined : findNearestJsonTreeContainer(draft, selectedPath, "object");
  const nearestArrayPath = draft === undefined ? undefined : findNearestJsonTreeContainer(draft, selectedPath, "array");
  const objectTarget = nearestObjectPath === undefined ? undefined : getJsonTreeValueAtPath(draft as JsonPreviewValue, nearestObjectPath);
  const nextFieldName = objectTarget?.ok === true && typeof objectTarget.value === "object" && objectTarget.value !== null && !Array.isArray(objectTarget.value)
    ? nextAvailableJsonTreeObjectKey(objectTarget.value)
    : undefined;

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    onDraftChangeRef.current = onDraftChange;
  }, [onDraftChange]);

  useEffect(() => {
    onDraftChangeRef.current?.(currentCanonical);
  }, [currentCanonical]);

  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();
    return () => previousFocusRef.current?.focus();
  }, []);

  useEffect(() => {
    if (selectedResult?.ok === true) return;
    setSelectedPath([]);
  }, [selectedResult?.ok, selectedPathLabel]);

  useEffect(() => {
    setKeyText(selectedKey);
    setKeyError(undefined);
    setValueText(selectedValue === undefined ? "" : jsonTreePrimitiveEditText(selectedValue));
    setValueError(undefined);
    setReplaceText(selectedValue === undefined ? "" : JSON.stringify(selectedValue, null, 2));
    setReplaceError(undefined);
  }, [selectedPathLabel, selectedType, inspectorRevision]);

  useEffect(() => {
    setCollapsedSearchPaths(new Set());
  }, [searchValue]);

  const updateDraft = (next: JsonPreviewValue) => {
    setDraft(next);
    setSourceError(undefined);
  };

  const showCopied = async (target: string, text: string) => {
    try {
      await copyText(text);
      setCopied(target);
      window.setTimeout(() => setCopied((current) => current === target ? undefined : current), 1_500);
    } catch {
      setCopied(undefined);
    }
  };

  const setSelectedValue = (nextValue: JsonPreviewValue): boolean => {
    if (draft === undefined) return false;
    const result = setJsonTreeValueAtPath(draft, selectedPath, nextValue);
    if (!result.ok) {
      setValueError(result.error);
      return false;
    }
    updateDraft(result.value);
    setValueError(undefined);
    return true;
  };

  const changeNodeType = (nextType: JsonPreviewType) => {
    if (selectedValue === undefined) return;
    const nextValue = createJsonTreeValueForType(nextType, selectedValue);
    if (!setSelectedValue(nextValue)) return;
    setValueText(jsonTreePrimitiveEditText(nextValue));
    if (isContainerType(nextType)) {
      setExpandedPaths((current) => new Set([...current, selectedPathLabel]));
      setReplaceText(JSON.stringify(nextValue, null, 2));
    }
  };

  const changePrimitiveValue = (text: string) => {
    setValueText(text);
    if (selectedType === undefined) return;
    const result = parseJsonTreePrimitiveEditText(selectedType, text);
    if (!result.ok) {
      setValueError(result.error);
      return;
    }
    setSelectedValue(result.value);
  };

  const commitKeyEdit = (baseDraft: JsonPreviewValue | undefined = draft): JsonPreviewValue | undefined => {
    if (baseDraft === undefined || !selectedObjectField) return baseDraft;
    const nextKey = keyText.trim();
    if (nextKey === selectedKey) {
      setKeyError(undefined);
      return baseDraft;
    }
    const result = renameJsonTreeObjectKey(baseDraft, selectedPath, nextKey);
    if (!result.ok) {
      setKeyError(result.error);
      return undefined;
    }
    updateDraft(result.value.root);
    setSelectedPath(result.value.selectedPath);
    setKeyError(undefined);
    setInspectorRevision((current) => current + 1);
    return result.value.root;
  };

  const deleteSelectedNode = () => {
    if (draft === undefined) return;
    if (!window.confirm(`确定删除节点 ${selectedPathLabel} 吗？`)) return;
    const result = deleteJsonTreeNode(draft, selectedPath);
    if (!result.ok) {
      setValueError(result.error);
      return;
    }
    updateDraft(result.value.root);
    setSelectedPath(result.value.selectedPath);
    setValueError(undefined);
    setReplaceError(undefined);
  };

  const addObjectField = () => {
    if (draft === undefined || nearestObjectPath === undefined || nextFieldName === undefined) return;
    const result = addJsonTreeObjectField(draft, nearestObjectPath, nextFieldName, "");
    if (!result.ok) {
      setKeyError(result.error);
      return;
    }
    updateDraft(result.value.root);
    setSelectedPath(result.value.selectedPath);
    setExpandedPaths((current) => new Set([...current, formatJsonTreePath(nearestObjectPath)]));
    setKeyError(undefined);
    setInspectorRevision((current) => current + 1);
  };

  const addArrayItem = () => {
    if (draft === undefined || nearestArrayPath === undefined) return;
    const result = addJsonTreeArrayItem(draft, nearestArrayPath, "");
    if (!result.ok) {
      setValueError(result.error);
      return;
    }
    updateDraft(result.value.root);
    setSelectedPath(result.value.selectedPath);
    setExpandedPaths((current) => new Set([...current, formatJsonTreePath(nearestArrayPath)]));
    setValueError(undefined);
    setInspectorRevision((current) => current + 1);
  };

  const replaceSelectedSubtree = () => {
    if (draft === undefined) return;
    const parsed = parseJsonTreeDocument(replaceText);
    if (!parsed.ok) {
      setReplaceError(parsed.error);
      return;
    }
    // 当前节点是字符串化 JSON 时，替换内容仍按原来的字符串层数写回，避免把字符串误改成数组或对象。
    const replacement = selectedEmbedded === undefined ? parsed.value : encodeJsonStringLayers(parsed.value, selectedEmbedded.layers);
    const result = setJsonTreeValueAtPath(draft, selectedPath, replacement);
    if (!result.ok) {
      setReplaceError(result.error);
      return;
    }
    updateDraft(result.value);
    setReplaceError(undefined);
    setValueError(undefined);
    setInspectorRevision((current) => current + 1);
    if (isContainerType(jsonPreviewType(parsed.value))) {
      setExpandedPaths((current) => new Set([...current, selectedPathLabel]));
    }
  };

  const switchMode = (nextMode: EditorMode) => {
    if (nextMode === mode) return;
    if (nextMode === "tree") {
      const parsed = parseJsonTreeDocument(sourceText);
      if (!parsed.ok) {
        setSourceError(parsed.error);
        return;
      }
      setDraft(parsed.value);
      setSourceText(parsed.formatted);
      setSourceError(undefined);
      setExpandedPaths(defaultJsonTreeExpandedPaths(parsed.value));
      setCollapsedSearchPaths(new Set());
      if (draft === undefined || !getJsonTreeValueAtPath(parsed.value, selectedPath).ok) setSelectedPath([]);
      setInspectorRevision((current) => current + 1);
      setMode("tree");
      return;
    }
    if (draft === undefined) return;
    const committedDraft = commitKeyEdit(draft);
    if (committedDraft === undefined) return;
    setSourceText(JSON.stringify(committedDraft, null, 2));
    setSourceError(undefined);
    setMode("source");
  };

  const applyChanges = async () => {
    if (applying) return;
    let formattedBody: string;
    if (mode === "source") {
      const parsed = parseJsonTreeDocument(sourceText);
      if (!parsed.ok) {
        setSourceError(parsed.error);
        return;
      }
      formattedBody = parsed.formatted;
    } else {
      if (draft === undefined || valueError !== undefined || keyError !== undefined) return;
      const committedDraft = commitKeyEdit(draft);
      if (committedDraft === undefined) return;
      formattedBody = JSON.stringify(committedDraft, null, 2);
    }
    setApplying(true);
    try {
      await onApply(formattedBody);
    } finally {
      setApplying(false);
    }
  };

  useEffect(() => {
    applyRef.current = () => { void applyChanges(); };
  });

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        applyRef.current();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const toggleExpanded = (pathLabel: string) => {
    const currentlyExpanded = effectiveExpandedPaths.has(pathLabel);
    if (searchValue !== "") {
      setCollapsedSearchPaths((current) => {
        const next = new Set(current);
        if (currentlyExpanded) next.add(pathLabel);
        else next.delete(pathLabel);
        return next;
      });
      return;
    }
    setExpandedPaths((current) => {
      const next = new Set(current);
      if (currentlyExpanded) next.delete(pathLabel);
      else next.add(pathLabel);
      return next;
    });
  };

  const expandAll = () => {
    if (draft === undefined) return;
    setExpandedPaths(allJsonTreeContainerPaths(draft));
    setCollapsedSearchPaths(new Set());
  };

  const collapseAll = () => {
    if (searchResult === undefined) {
      setExpandedPaths(new Set(["$"]));
      return;
    }
    setCollapsedSearchPaths(new Set(searchResult.expandedPaths));
  };

  const handleTreeRowKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>, row: JsonTreeEditorRow) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setSelectedPath(row.path);
      return;
    }
    if (!isExpandableRow(row)) return;
    if (event.key === "ArrowRight" && !effectiveExpandedPaths.has(row.pathLabel)) {
      event.preventDefault();
      toggleExpanded(row.pathLabel);
    }
    if (event.key === "ArrowLeft" && effectiveExpandedPaths.has(row.pathLabel)) {
      event.preventDefault();
      toggleExpanded(row.pathLabel);
    }
  };

  const applyDisabled = mode === "source"
    ? !sourceParse.ok
    : draft === undefined || valueError !== undefined || keyError !== undefined;

  return <div className="lf-mock-json-editor-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section
      className={`lf-mock-json-editor-dialog${hideHeader ? " lf-mock-response-editor-dialog" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby={hideHeader ? undefined : "lf-mock-json-editor-title"}
      aria-label={hideHeader ? "编辑 Mock 应答及应答备选" : undefined}
    >
      {!hideHeader && <header className="lf-mock-json-editor-head">
        <div className="lf-mock-json-editor-icon"><WorkspaceIcon name="mock" /></div>
        <div className="lf-mock-json-editor-heading">
          <p>Mock 响应体 · 树形编辑</p>
          <h2 id="lf-mock-json-editor-title">{title}</h2>
          <span>{subtitle} · {displayedNodeCount.toLocaleString("zh-CN")} 个节点{modified ? " · 已修改" : ""}</span>
        </div>
        <button ref={closeButtonRef} className="lf-mock-json-editor-close" type="button" aria-label="关闭树形编辑器" onClick={onClose}>×</button>
      </header>}
      {topBar}

      <div className="lf-mock-json-editor-toolbar">
        <div className="lf-mock-json-editor-modes" role="tablist" aria-label="响应体编辑模式">
          <button className={mode === "tree" ? "active" : ""} type="button" role="tab" aria-selected={mode === "tree"} onClick={() => switchMode("tree")}>树形编辑</button>
          <button className={mode === "source" ? "active" : ""} type="button" role="tab" aria-selected={mode === "source"} onClick={() => switchMode("source")}>源码编辑</button>
        </div>
        {mode === "tree" ? <>
          <label className="lf-mock-json-editor-search">
            <WorkspaceIcon name="search" className="lf-icon" />
            <input aria-label="搜索 JSON 字段或值" placeholder="搜索字段名或值，例如 customer、balance" value={search} onChange={(event) => setSearch(event.target.value)} />
            {search !== "" && <button type="button" aria-label="清空 JSON 搜索" onClick={() => setSearch("")}>×</button>}
          </label>
          <div className="lf-mock-json-editor-tools">
            <button className="lf-text-button" type="button" onClick={expandAll}>展开全部</button>
            <button className="lf-text-button" type="button" onClick={collapseAll}>收起全部</button>
          </div>
        </> : <div className="lf-mock-json-editor-source-tools">
          <span className={sourceParse.ok ? "valid" : "invalid"}>{sourceParse.ok ? "JSON 有效" : "JSON 格式错误"}</span>
          <button className="lf-text-button" type="button" disabled={!sourceParse.ok} onClick={() => { if (sourceParse.ok) setSourceText(sourceParse.formatted); }}>格式化</button>
        </div>}
      </div>

      {mode === "tree" ? <div className="lf-mock-json-editor-body">
        <section className="lf-mock-json-tree-pane">
          <div className="lf-mock-json-tree-head">
            <strong>JSON 结构</strong>
            <span>{searchValue === "" ? `${treeView.rows.length.toLocaleString("zh-CN")} 个可见节点` : `匹配 ${searchResult?.matchingPaths.size ?? 0} 个节点`}</span>
            <i>{treeView.truncated ? "节点过多，已限制显示 1600 行" : "点击节点编辑，右侧统一修改属性"}</i>
          </div>
          <div className="lf-mock-json-tree" role="tree" aria-label="Mock 响应 JSON 结构">
            {treeView.rows.length === 0 ? <div className="lf-mock-json-tree-empty">{searchValue === "" ? "暂无可显示节点" : "没有匹配的字段或值"}</div> : treeView.rows.map((row) => {
              const container = isExpandableRow(row);
              const expanded = container && effectiveExpandedPaths.has(row.pathLabel);
              return <div
                className={`lf-mock-json-tree-row${selectedPathLabel === row.pathLabel ? " selected" : ""}`}
                key={row.pathLabel}
                role="treeitem"
                aria-level={row.depth + 1}
                aria-selected={selectedPathLabel === row.pathLabel}
                {...(container ? { "aria-expanded": expanded } : {})}
                tabIndex={0}
                style={{ paddingLeft: `${10 + row.depth * 16}px` }}
                onClick={() => setSelectedPath(row.path)}
                onDoubleClick={() => {
                  setSelectedPath(row.path);
                  // 字符串化 JSON 双击优先展开内部结构，普通叶子节点继续聚焦右侧值编辑器。
                  if (row.embeddedJson !== undefined) {
                    if (!effectiveExpandedPaths.has(row.pathLabel)) toggleExpanded(row.pathLabel);
                    return;
                  }
                  if (!container) requestAnimationFrame(() => valueInputRef.current?.focus());
                }}
                onKeyDown={(event) => handleTreeRowKeyDown(event, row)}
              >
                {container ? <button className="lf-mock-json-tree-toggle" type="button" aria-label={`${expanded ? "收起" : "展开"} ${row.pathLabel}`} onClick={(event) => { event.stopPropagation(); toggleExpanded(row.pathLabel); }}>{expanded ? "▾" : "›"}</button> : <span className="lf-mock-json-tree-toggle" />}
                <span className="lf-mock-json-tree-key">{row.keyLabel}</span>
                <span className="lf-mock-json-tree-colon">:</span>
                <span className={`lf-mock-json-tree-value type-${row.type}`}>{rowValueText(row)}</span>
                {row.embeddedJson !== undefined && <span className="lf-mock-json-tree-json-badge" title="字符串化 JSON，可展开编辑内部字段">{row.embeddedJson.layers > 1 ? `JSON ×${row.embeddedJson.layers}` : "JSON"}</span>}
              </div>;
            })}
          </div>
          <div className="lf-mock-json-tree-foot"><span><kbd>Enter</kbd> 选中</span><span><kbd>→</kbd> 展开</span><span><kbd>←</kbd> 收起</span></div>
        </section>

        <aside className="lf-mock-json-inspector">
          <div className="lf-mock-json-inspector-path">
            <code title={selectedPathLabel}>{selectedPathLabel}</code>
            <button className="lf-text-button" type="button" onClick={() => void showCopied("path", selectedPathLabel)}>{copied === "path" ? "已复制" : "复制路径"}</button>
          </div>
          <div className="lf-mock-json-inspector-content">
            {selectedType === undefined ? <div className="lf-mock-json-inspector-empty">当前节点已不存在，请重新选择。</div> : <>
              <section className="lf-mock-json-node-section">
                <div className="lf-mock-json-node-title"><div><strong>节点属性</strong><span>{selectedType}{selectedEmbedded !== undefined ? " · JSON 字符串" : ""}</span></div><button className="lf-text-button" type="button" onClick={() => void showCopied("value", selectedValue === undefined ? "" : typeof selectedValue === "string" ? selectedValue : JSON.stringify(selectedValue, null, 2))}>{copied === "value" ? "已复制" : selectedType === "string" ? "复制原文" : "复制值"}</button></div>
                {selectedObjectField && <label className="lf-mock-json-field"><span>字段名</span><input aria-label="JSON 字段名" value={keyText} spellCheck={false} onChange={(event) => { setKeyText(event.target.value); setKeyError(undefined); }} onBlur={() => commitKeyEdit()} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} /></label>}
                <label className="lf-mock-json-field"><span>类型</span><H5Select className="lf-mock-json-type-select" size="md" ariaLabel="JSON 节点类型" value={selectedType} options={nodeTypeOptions} onChange={changeNodeType} /></label>
                {selectedEmbedded !== undefined && <div className="lf-mock-json-embedded-card">
                  <div className="lf-mock-json-embedded-head">
                    <span className="lf-mock-json-tree-json-badge">{selectedEmbedded.layers > 1 ? `JSON ×${selectedEmbedded.layers}` : "JSON"}</span>
                    <strong>{selectedEmbedded.type === "array" ? "数组" : "对象"} · {selectedEmbedded.size} {selectedEmbedded.type === "array" ? "项" : "个字段"}</strong>
                    <button className="lf-text-button" type="button" onClick={() => toggleExpanded(selectedPathLabel)}>{effectiveExpandedPaths.has(selectedPathLabel) ? "收起内部结构" : "展开内部结构"}</button>
                  </div>
                  <p>这是字符串化 JSON，展开后可直接编辑内部字段；保存时会保持外层字符串类型。</p>
                </div>}
                {!isContainerType(selectedType) && selectedType !== "null" && <label className="lf-mock-json-field"><span>值</span><textarea ref={valueInputRef} className="lf-mock-json-value-input" aria-label="JSON 节点值" value={valueText} spellCheck={false} onChange={(event) => changePrimitiveValue(event.target.value)} /></label>}
                {selectedEmbedded !== undefined && <p className="lf-mock-json-embedded-hint">也可以直接修改上方原文；建议展开内部结构编辑字段。</p>}
                {selectedType === "null" && <div className="lf-mock-json-null-value">当前节点固定为 <code>null</code></div>}
                {(keyError !== undefined || valueError !== undefined) && <p className="lf-mock-json-field-error" role="alert">{keyError ?? valueError}</p>}
              </section>

              <section className="lf-mock-json-node-section">
                <div className="lf-mock-json-node-title"><div><strong>替换子树</strong><span>{selectedEmbedded === undefined ? "对象、数组或任意 JSON 值" : "保留字符串外壳"}</span></div></div>
                <textarea className="lf-mock-json-subtree-input" aria-label="替换当前 JSON 子树" value={replaceText} spellCheck={false} onChange={(event) => { setReplaceText(event.target.value); setReplaceError(undefined); }} />
                <div className="lf-mock-json-subtree-actions"><span>{selectedEmbedded === undefined ? "粘贴合法 JSON 后替换当前节点" : "粘贴合法 JSON 后替换内部内容，外层仍为字符串"}</span><button className="lf-btn small" type="button" disabled={replaceText.trim() === ""} onClick={replaceSelectedSubtree}>粘贴并替换</button></div>
                {replaceError !== undefined && <p className="lf-mock-json-field-error" role="alert">{replaceError}</p>}
              </section>

              <section className="lf-mock-json-node-section">
                <div className="lf-mock-json-node-title"><div><strong>结构操作</strong><span>在当前节点附近增删</span></div></div>
                <div className="lf-mock-json-structure-actions">
                  <button className="lf-btn small" type="button" disabled={nearestObjectPath === undefined || nextFieldName === undefined} onClick={addObjectField}>+ 新增字段</button>
                  <button className="lf-btn small" type="button" disabled={nearestArrayPath === undefined} onClick={addArrayItem}>+ 新增数组项</button>
                  <button className="lf-btn small danger" type="button" disabled={selectedPath.length === 0} onClick={deleteSelectedNode}>删除节点</button>
                </div>
                <div className="lf-mock-json-target-paths">
                  <span>字段容器：<code>{nearestObjectPath === undefined ? "无" : formatJsonTreePath(nearestObjectPath)}</code></span>
                  <span>数组容器：<code>{nearestArrayPath === undefined ? "无" : formatJsonTreePath(nearestArrayPath)}</code></span>
                </div>
              </section>
            </>}
          </div>
        </aside>
      </div> : <div className="lf-mock-json-source-pane">
        <div className="lf-mock-json-source-head"><strong>JSON 源码</strong><span>{sourceText.split("\n").length.toLocaleString("zh-CN")} 行 · {sourceText.length.toLocaleString("zh-CN")} 个字符</span></div>
        <textarea className="lf-mock-json-source-editor" aria-label="JSON 源码" value={sourceText} spellCheck={false} onChange={(event) => { setSourceText(event.target.value); setSourceError(undefined); }} />
        {sourceDisplayError !== undefined && <p className="lf-mock-json-source-error" role="alert">{sourceDisplayError}</p>}
      </div>}

      <footer className="lf-mock-json-editor-foot">
        {footerStatus ?? <span>{applying ? "正在保存并实时生效…" : "Esc 关闭 · ⌘/Ctrl + Enter 应用并保存"}</span>}
        <div>
          <button className="lf-btn" type="button" onClick={onClose}>取消</button>
          <button className="lf-btn primary" type="button" disabled={applyDisabled || applying} onClick={() => void applyChanges()}>{applying ? "保存中…" : "应用修改"}</button>
        </div>
      </footer>
    </section>
  </div>;
}
