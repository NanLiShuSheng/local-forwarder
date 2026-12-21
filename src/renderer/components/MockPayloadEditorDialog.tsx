import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  compactMockRequestParams,
  formatMockRequestParams,
  isJsonText,
  reqxmlMatchFromRequestParams,
} from "../../shared/mock-rules";
import { WorkspaceIcon } from "./WorkspaceChrome";

export type MockPayloadEditorKind = "request" | "response";

export interface MockPayloadEditorDialogProps {
  kind: MockPayloadEditorKind;
  title: string;
  subtitle: string;
  value: string;
  maxBytes: number;
  reqxmlMatch?: boolean;
  hideHeader?: boolean;
  topBar?: ReactNode;
  footerStatus?: ReactNode;
  onDraftChange?: (value: string) => void;
  onClose: () => void;
  onApply: (value: string) => boolean | void | Promise<boolean | void>;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 统计请求入参中的参数个数，JSON 请求体按顶层字段或数组项计数。 */
function requestParamCount(value: string): number {
  const compact = compactMockRequestParams(value);
  if (compact === "") return 0;
  if (isJsonText(compact)) {
    try {
      const parsed: unknown = JSON.parse(compact);
      if (Array.isArray(parsed)) return parsed.length;
      if (typeof parsed === "object" && parsed !== null) return Object.keys(parsed).length;
      return 1;
    } catch {
      return 1;
    }
  }
  return compact.split(/[&\n]+/).map((part) => part.trim()).filter((part) => part !== "").length;
}

export function MockPayloadEditorDialog({ kind, title, subtitle, value, maxBytes, reqxmlMatch = false, hideHeader = false, topBar, footerStatus, onDraftChange, onClose, onApply }: MockPayloadEditorDialogProps) {
  const [draft, setDraft] = useState(value);
  const [formatError, setFormatError] = useState<string>();
  const [applying, setApplying] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const onCloseRef = useRef(onClose);
  const onDraftChangeRef = useRef(onDraftChange);
  const applyRef = useRef<() => void>(() => undefined);
  const bytes = utf8ByteLength(draft);
  const tooLarge = bytes > maxBytes;
  const draftIsJson = isJsonText(draft);
  const requestIdentity = useMemo(
    () => kind === "request" && reqxmlMatch ? reqxmlMatchFromRequestParams(draft) : {},
    [draft, kind, reqxmlMatch],
  );
  const statusText = kind === "request"
    ? draft.trim() === "" ? "空入参" : draftIsJson ? "JSON 请求体" : `${requestParamCount(draft)} 个参数`
    : draft.trim() === "" ? "空应答" : draftIsJson ? "JSON 应答" : "纯文本应答";
  const formatLabel = kind === "request" ? "格式化参数" : "格式化 JSON";

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    onDraftChangeRef.current = onDraftChange;
  }, [onDraftChange]);

  useEffect(() => {
    onDraftChangeRef.current?.(draft);
  }, [draft]);

  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    textareaRef.current?.focus();
    textareaRef.current?.setSelectionRange(draft.length, draft.length);
    return () => previousFocusRef.current?.focus();
  }, []);

  const applyChanges = async () => {
    if (tooLarge || applying) return;
    setApplying(true);
    try {
      await onApply(draft);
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

  const formatDraft = () => {
    setFormatError(undefined);
    if (kind === "request") {
      setDraft(formatMockRequestParams(draft));
      return;
    }
    if (!draftIsJson) {
      setFormatError("当前应答不是合法 JSON，无法格式化。");
      return;
    }
    try {
      setDraft(JSON.stringify(JSON.parse(draft), null, 2));
    } catch (error) {
      setFormatError(error instanceof Error ? error.message : "JSON 格式化失败。");
    }
  };

  return <div className="lf-quick-mock-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section
      className={`lf-quick-mock-dialog lf-mock-payload-dialog${hideHeader ? " lf-mock-response-editor-dialog" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby={hideHeader ? undefined : "lf-mock-payload-editor-title"}
      aria-label={hideHeader ? "编辑 Mock 应答及应答备选" : undefined}
    >
      {!hideHeader && <header className="lf-quick-mock-head">
        <span className="lf-quick-mock-icon"><WorkspaceIcon name="mock" /></span>
        <div className="lf-quick-mock-heading">
          <p>{kind === "request" ? "Mock 请求入参" : "Mock 应答数据"}</p>
          <h2 id="lf-mock-payload-editor-title">{kind === "request" ? "编辑请求入参" : "编辑应答数据"}</h2>
          <p>{title} · {subtitle} · 应用后立即保存并生效</p>
        </div>
        <button ref={closeButtonRef} className="lf-quick-mock-close" type="button" aria-label="关闭 Mock 数据编辑器" onClick={onClose}>×</button>
      </header>}
      {topBar}

      <div className="lf-quick-mock-content lf-mock-payload-dialog-content">
        <div className="lf-mock-payload-editor-toolbar">
          <div className="lf-mock-payload-editor-status"><WorkspaceIcon name="mock" className="lf-icon" /><span>输入内容</span><b>{statusText}</b></div>
          <div className="lf-mock-payload-editor-actions"><span className={tooLarge ? "over" : ""}>{formatBytes(bytes)} / {formatBytes(maxBytes)}</span><button className="lf-btn small" type="button" disabled={kind === "response" && !draftIsJson} onClick={formatDraft}>{formatLabel}</button></div>
        </div>

        <textarea
          ref={textareaRef}
          className="lf-mock-payload-textarea"
          aria-label={kind === "request" ? "Mock 请求入参" : "Mock 应答数据"}
          placeholder={kind === "request" ? (reqxmlMatch ? "例如 action=187&serviceId=esb.customer.detail&USER_TOKEN=demo" : "请求体（可选）") : "应答原文，支持 JSON 或纯文本"}
          value={draft}
          spellCheck={false}
          onChange={(event) => { setDraft(event.target.value); setFormatError(undefined); }}
        />

        {kind === "request" && reqxmlMatch && <div className="lf-mock-payload-identity">
          <span>reqxml 匹配身份</span>
          <code>action={requestIdentity.reqxmlAction ?? "未设置"}</code>
          <code>serviceId={requestIdentity.reqxmlServiceId ?? "未设置"}</code>
          <small>未设置的身份字段不参与匹配</small>
        </div>}

        <p className="lf-mock-payload-editor-hint">{kind === "request"
          ? "每行一个参数或使用 & 连接；action / serviceId 会自动提取并用于匹配。"
          : "纯文本会按原文返回；粘贴合法 JSON 并应用后，下次打开可使用树形编辑。"}</p>
        {(tooLarge || formatError !== undefined) && <p className="lf-quick-mock-error" role="alert">{tooLarge ? `内容超过 ${formatBytes(maxBytes)}，请精简后再应用。` : formatError}</p>}
      </div>

      <footer className="lf-quick-mock-foot">
        {footerStatus ?? <span>{applying ? "正在保存并实时生效…" : "Esc 关闭 · ⌘/Ctrl + Enter 应用并保存"}</span>}
        <div className="lf-quick-mock-actions">
          <button className="lf-btn" type="button" onClick={onClose}>取消</button>
          <button className="lf-btn primary" type="button" disabled={tooLarge || applying} onClick={() => void applyChanges()}>{applying ? "保存中…" : "应用修改"}</button>
        </div>
      </footer>
    </section>
  </div>;
}
