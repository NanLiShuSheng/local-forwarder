import { useMemo, useRef, useState } from "react";
import type { MockResponseAlternative, MockRule } from "../../shared/contracts";
import {
  MAX_MOCK_RESPONSE_ALTERNATIVES,
  MAX_MOCK_RESPONSE_ALTERNATIVE_NAME_LENGTH,
  MAX_MOCK_RESPONSE_BODY_BYTES,
  getActiveMockResponseAlternative,
  getMockRuleResponseAlternatives,
  isJsonText,
} from "../../shared/mock-rules";
import { MockJsonTreeEditorDialog } from "./MockJsonTreeEditorDialog";
import { MockPayloadEditorDialog } from "./MockPayloadEditorDialog";
import { WorkspaceIcon } from "./WorkspaceChrome";

export interface MockResponseEditorDialogProps {
  rule: MockRule;
  onClose: () => void;
  onApply: (alternatives: MockResponseAlternative[], activeAlternativeId: string) => boolean | void | Promise<boolean | void>;
}

interface AlternativesBarProps {
  alternatives: readonly MockResponseAlternative[];
  bodies: Readonly<Record<string, string>>;
  editingId: string;
  activeId: string;
  error?: string;
  onSelect: (id: string) => void;
  onAdd: () => void;
  onRename: (id: string, name: string) => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onSetActive: () => void;
}

type ResponseEditorKind = "json" | "text";

function newAlternativeId(): string {
  return `response-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function alternativeMeta(body: string): string {
  const bytes = new TextEncoder().encode(body).length;
  if (body.trim() === "") return `空应答 · ${formatBytes(bytes)}`;
  return `${isJsonText(body) ? "JSON" : "纯文本"} · ${formatBytes(bytes)}`;
}

function nextAlternativeName(alternatives: readonly MockResponseAlternative[]): string {
  const names = new Set(alternatives.map((alternative) => alternative.name.trim()));
  let index = 1;
  while (names.has(`应答备选 ${index}`)) index += 1;
  return `应答备选 ${index}`;
}

function duplicateAlternativeName(sourceName: string, alternatives: readonly MockResponseAlternative[]): string {
  const names = new Set(alternatives.map((alternative) => alternative.name.trim()));
  const base = (sourceName.trim() || "应答").slice(0, MAX_MOCK_RESPONSE_ALTERNATIVE_NAME_LENGTH);
  let candidate = `${base} 副本`;
  let index = 2;
  while (names.has(candidate)) {
    const suffix = ` 副本 ${index++}`;
    candidate = `${base.slice(0, Math.max(0, MAX_MOCK_RESPONSE_ALTERNATIVE_NAME_LENGTH - suffix.length))}${suffix}`;
  }
  return candidate;
}

function AlternativesBar({
  alternatives,
  bodies,
  editingId,
  activeId,
  error,
  onSelect,
  onAdd,
  onRename,
  onDuplicate,
  onDelete,
  onSetActive,
}: AlternativesBarProps) {
  const [renamingId, setRenamingId] = useState<string>();
  const [renameText, setRenameText] = useState("");
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const beginRename = (alternative: MockResponseAlternative) => {
    setRenamingId(alternative.id);
    setRenameText(alternative.name);
    window.requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
  };

  const commitRename = () => {
    if (renamingId === undefined) return;
    onRename(renamingId, renameText);
    setRenamingId(undefined);
  };

  const cancelRename = () => {
    setRenamingId(undefined);
    setRenameText("");
  };

  const editingAlternative = alternatives.find((alternative) => alternative.id === editingId);
  const editingActive = editingId === activeId;

  return <div className="lf-mock-response-alt-bar">
    <div className="lf-mock-response-alt-label">
      <strong>应答备选</strong>
      <span>{alternatives.length} 个 · 均在本弹窗完成</span>
    </div>
    <div className="lf-mock-response-alt-strip">
      <div className="lf-mock-response-alt-tabs" role="tablist" aria-label="应答备选">
        {alternatives.map((alternative) => {
          const current = alternative.id === activeId;
          const selected = alternative.id === editingId;
          const body = bodies[alternative.id] ?? alternative.body;
          const renaming = renamingId === alternative.id;
          return <div
            className={`lf-mock-response-alt-tab${selected ? " selected" : ""}${current ? " current" : ""}`}
            key={alternative.id}
            role="tab"
            aria-selected={selected}
            tabIndex={0}
            title="点击切换正在编辑的应答，双击名称可重命名"
            onClick={() => {
              if (renaming) return;
              if (!selected) onSelect(alternative.id);
            }}
            onDoubleClick={(event) => {
              event.stopPropagation();
              beginRename(alternative);
            }}
            onKeyDown={(event) => {
              if (renaming) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                if (!selected) onSelect(alternative.id);
              }
            }}
          >
            <span className="lf-mock-response-alt-dot" />
            <span className="lf-mock-response-alt-copy">
              <span className="lf-mock-response-alt-name">
                {renaming ? <input
                  ref={renameInputRef}
                  className="lf-mock-response-alt-rename"
                  aria-label={`重命名应答备选 ${alternative.name}`}
                  maxLength={MAX_MOCK_RESPONSE_ALTERNATIVE_NAME_LENGTH}
                  value={renameText}
                  onChange={(event) => setRenameText(event.target.value)}
                  onClick={(event) => event.stopPropagation()}
                  onDoubleClick={(event) => event.stopPropagation()}
                  onBlur={commitRename}
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.key === "Enter") {
                      event.preventDefault();
                      commitRename();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      cancelRename();
                    }
                  }}
                /> : <>
                  <strong>{alternative.name.trim() || "未命名应答"}</strong>
                  {current && <span className="lf-mock-response-alt-current">当前</span>}
                  {selected && <button
                    className="lf-mock-response-alt-edit"
                    type="button"
                    aria-label={`重命名 ${alternative.name || "当前应答"}`}
                    title="重命名"
                    onClick={(event) => {
                      event.stopPropagation();
                      beginRename(alternative);
                    }}
                  ><WorkspaceIcon name="edit" /></button>}
                </>}
              </span>
              <span className="lf-mock-response-alt-meta">{alternativeMeta(body)}{selected ? " · 正在编辑" : ""}</span>
            </span>
          </div>;
        })}
      </div>
      <button
        className="lf-mock-response-alt-add"
        type="button"
        disabled={alternatives.length >= MAX_MOCK_RESPONSE_ALTERNATIVES}
        onClick={onAdd}
      >＋ 新增</button>
    </div>
    <div className="lf-mock-response-alt-actions">
      <button className="lf-btn small" type="button" disabled={alternatives.length >= MAX_MOCK_RESPONSE_ALTERNATIVES} onClick={onDuplicate}>复制</button>
      <button className="lf-btn small danger" type="button" disabled={alternatives.length <= 1} onClick={onDelete}>删除</button>
      <button
        className="lf-btn small lf-mock-response-alt-setcurrent"
        type="button"
        disabled={editingActive || editingAlternative === undefined}
        onClick={onSetActive}
      ><WorkspaceIcon name="check" className="lf-icon lf-icon-sm" />{editingActive ? "当前应答" : "设为当前应答"}</button>
    </div>
    {error !== undefined && <p className="lf-mock-response-alt-error" role="alert">{error}</p>}
  </div>;
}

export function MockResponseEditorDialog({ rule, onClose, onApply }: MockResponseEditorDialogProps) {
  const initialAlternatives = useMemo(
    () => getMockRuleResponseAlternatives(rule).map((alternative) => ({ ...alternative })),
    [rule],
  );
  const initialActiveId = useMemo(() => getActiveMockResponseAlternative(rule).id, [rule]);
  const [alternatives, setAlternatives] = useState<MockResponseAlternative[]>(initialAlternatives);
  const [bodies, setBodies] = useState<Record<string, string>>(() => Object.fromEntries(initialAlternatives.map((alternative) => [alternative.id, alternative.body])));
  const [seedBodies, setSeedBodies] = useState<Record<string, string>>(() => Object.fromEntries(initialAlternatives.map((alternative) => [alternative.id, alternative.body])));
  const [editorKinds, setEditorKinds] = useState<Record<string, ResponseEditorKind>>(() => Object.fromEntries(initialAlternatives.map((alternative) => [alternative.id, isJsonText(alternative.body) ? "json" : "text"])));
  const [activeId, setActiveId] = useState(initialActiveId);
  const [editingId, setEditingId] = useState(initialActiveId);
  const [error, setError] = useState<string>();
  const [applying, setApplying] = useState(false);

  const editingAlternative = alternatives.find((alternative) => alternative.id === editingId) ?? alternatives[0]!;
  const editingBody = bodies[editingAlternative.id] ?? editingAlternative.body;
  const editingName = editingAlternative.name.trim() || "未命名应答";
  const activeAlternative = alternatives.find((alternative) => alternative.id === activeId) ?? alternatives[0]!;
  const activeName = activeAlternative.name.trim() || "未命名应答";
  const editingIsJson = (editorKinds[editingAlternative.id] ?? (isJsonText(seedBodies[editingAlternative.id] ?? editingBody) ? "json" : "text")) === "json";

  const selectAlternative = (id: string) => {
    setError(undefined);
    const body = bodies[id] ?? alternatives.find((alternative) => alternative.id === id)?.body ?? "";
    setSeedBodies((current) => ({ ...current, [id]: body }));
    setEditingId(id);
  };

  const addAlternative = () => {
    if (alternatives.length >= MAX_MOCK_RESPONSE_ALTERNATIVES) {
      setError(`最多支持 ${MAX_MOCK_RESPONSE_ALTERNATIVES} 个应答备选。`);
      return;
    }
    const next: MockResponseAlternative = {
      id: newAlternativeId(),
      name: nextAlternativeName(alternatives),
      body: "",
    };
    setAlternatives((current) => [...current, next]);
    setBodies((current) => ({ ...current, [next.id]: "" }));
    setSeedBodies((current) => ({ ...current, [next.id]: "" }));
    setEditorKinds((current) => ({ ...current, [next.id]: "text" }));
    setEditingId(next.id);
    setError(undefined);
  };

  const duplicateAlternative = () => {
    if (alternatives.length >= MAX_MOCK_RESPONSE_ALTERNATIVES) {
      setError(`最多支持 ${MAX_MOCK_RESPONSE_ALTERNATIVES} 个应答备选。`);
      return;
    }
    const copy: MockResponseAlternative = {
      id: newAlternativeId(),
      name: duplicateAlternativeName(editingAlternative.name, alternatives),
      body: editingBody,
    };
    setAlternatives((current) => [...current, copy]);
    setBodies((current) => ({ ...current, [copy.id]: copy.body }));
    setSeedBodies((current) => ({ ...current, [copy.id]: copy.body }));
    setEditorKinds((current) => ({ ...current, [copy.id]: current[editingAlternative.id] ?? (isJsonText(copy.body) ? "json" : "text") }));
    setEditingId(copy.id);
    setError(undefined);
  };

  const deleteAlternative = () => {
    if (alternatives.length <= 1) return;
    if (!window.confirm(`确定删除应答备选“${editingName}”吗？`)) return;
    const index = alternatives.findIndex((alternative) => alternative.id === editingAlternative.id);
    const next = alternatives.filter((alternative) => alternative.id !== editingAlternative.id);
    const nextEditing = next[Math.min(index, next.length - 1)]!;
    setAlternatives(next);
    setBodies((current) => {
      const copy = { ...current };
      delete copy[editingAlternative.id];
      return copy;
    });
    setSeedBodies((current) => {
      const copy = { ...current };
      delete copy[editingAlternative.id];
      return copy;
    });
    setEditorKinds((current) => {
      const copy = { ...current };
      delete copy[editingAlternative.id];
      return copy;
    });
    if (activeId === editingAlternative.id) setActiveId(nextEditing.id);
    setEditingId(nextEditing.id);
    setError(undefined);
  };

  const renameAlternative = (id: string, name: string) => {
    setAlternatives((current) => current.map((alternative) => alternative.id === id ? { ...alternative, name } : alternative));
    setError(undefined);
  };

  const updateDraftBody = (body: string) => {
    setBodies((current) => current[editingAlternative.id] === body ? current : { ...current, [editingAlternative.id]: body });
  };

  const applyAll = async (overrideBody?: string): Promise<boolean | void> => {
    if (applying) return false;
    const nextBodies = overrideBody === undefined ? bodies : { ...bodies, [editingAlternative.id]: overrideBody };
    const normalized = alternatives.map((alternative) => ({
      ...alternative,
      name: alternative.name.trim(),
      body: nextBodies[alternative.id] ?? alternative.body,
    }));
    if (normalized.some((alternative) => alternative.name === "")) {
      setError("备选名称不能为空。");
      return false;
    }
    if (new Set(normalized.map((alternative) => alternative.name)).size !== normalized.length) {
      setError("备选名称不能重复。");
      return false;
    }
    const active = normalized.find((alternative) => alternative.id === activeId) ?? normalized[0]!;
    setApplying(true);
    try {
      return await onApply(normalized, active.id);
    } finally {
      setApplying(false);
    }
  };

  const applyBody = async (body: string): Promise<boolean | void> => {
    setBodies((current) => ({ ...current, [editingAlternative.id]: body }));
    return applyAll(body);
  };

  const topBar = <AlternativesBar
    alternatives={alternatives}
    bodies={bodies}
    editingId={editingAlternative.id}
    activeId={activeAlternative.id}
    error={error}
    onSelect={selectAlternative}
    onAdd={addAlternative}
    onRename={renameAlternative}
    onDuplicate={duplicateAlternative}
    onDelete={deleteAlternative}
    onSetActive={() => { setActiveId(editingAlternative.id); setError(undefined); }}
  />;

  const footerStatus = <span className="lf-mock-response-editor-foot-status">
    <span>正在编辑“{editingName}”</span>
    <code>当前应答：{activeName}</code>
    <em>{applying ? "正在保存并实时生效…" : "应用后立即保存并生效"}</em>
    <small>Esc 关闭 · ⌘/Ctrl + Enter 应用并保存</small>
  </span>;

  if (editingIsJson) {
    return <MockJsonTreeEditorDialog
      key={`${editingAlternative.id}:json`}
      title={rule.name}
      subtitle={`${rule.method} ${rule.match}`}
      body={seedBodies[editingAlternative.id] ?? editingBody}
      hideHeader
      topBar={topBar}
      footerStatus={footerStatus}
      onDraftChange={updateDraftBody}
      onClose={onClose}
      onApply={applyBody}
    />;
  }

  return <MockPayloadEditorDialog
    key={`${editingAlternative.id}:text`}
    kind="response"
    title={rule.name}
    subtitle={`${rule.method} ${rule.match}`}
    value={seedBodies[editingAlternative.id] ?? editingBody}
    maxBytes={MAX_MOCK_RESPONSE_BODY_BYTES}
    hideHeader
    topBar={topBar}
    footerStatus={footerStatus}
    onDraftChange={updateDraftBody}
    onClose={onClose}
    onApply={applyBody}
  />;
}
