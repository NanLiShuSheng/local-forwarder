import { useEffect, useMemo, useRef, useState } from "react";
import type { LogEntry, MockRule, MockRuleMethod } from "../../shared/contracts";
import {
  MAX_MOCK_REQUEST_PARAMS_BYTES,
  MAX_MOCK_RESPONSE_BODY_BYTES,
  MOCK_METHODS,
  createMockRuleDraftFromLogEntry,
  formatMockBodyForEditing,
  formatMockRequestParams,
  isJsonText,
  isReqxmlMockPath,
  isReservedMockPath,
  mockRuleNameForRequest,
  mockRequestMethodForLog,
} from "../../shared/mock-rules";
import { getMockRulesValidationError } from "../../shared/validation";
import { H5Select } from "./H5Select";
import { WorkspaceIcon } from "./WorkspaceChrome";

export interface QuickMockDialogProps {
  entry?: LogEntry;
  initialRule?: MockRule;
  onClose: () => void;
  onSave: (rule: MockRule, openWorkspace: boolean) => Promise<boolean>;
}

const quickMockMethods = MOCK_METHODS.filter((method): method is Exclude<MockRuleMethod, "*"> => method !== "*");
const quickMockMethodOptions = quickMockMethods.map((method) => ({ value: method, label: method }));

function newQuickMockId(): string {
  return `mock-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`}`;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function headersForBody(body: string): Record<string, string> {
  return { "content-type": isJsonText(body) ? "application/json; charset=utf-8" : "text/plain; charset=utf-8" };
}

export function createQuickMockDraft(entry: LogEntry, id = newQuickMockId()): MockRule {
  return createMockRuleDraftFromLogEntry(entry, id) ?? {
    id,
    name: `${mockRequestMethodForLog(entry)} /`,
    enabled: true,
    method: mockRequestMethodForLog(entry),
    match: "/",
    matchType: "exact",
    status: 200,
    delayMs: 0,
    headers: { "content-type": "text/plain; charset=utf-8" },
    body: entry.responseData ?? "",
  };
}

export function createEmptyQuickMockDraft(id = newQuickMockId()): MockRule {
  return {
    id,
    name: "POST /reqxml",
    enabled: true,
    method: "POST",
    match: "/reqxml",
    matchType: "exact",
    status: 200,
    delayMs: 0,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: "{\n  \"ACTION\": \"\",\n  \"ERRORNO\": \"0\"\n}",
  };
}

export function getQuickMockDraftError(rule: MockRule): string | undefined {
  if (rule.name.trim() === "") return "规则名称不能为空。";
  if (!rule.match.startsWith("/") || /[\r\n?#]/.test(rule.match)) return "匹配路径必须以 / 开头，且不能包含查询参数或换行。";
  if (isReservedMockPath(rule.match)) return "该路径由 Local Forwarder 内置接口占用，不能创建 Mock。";
  if (!Number.isInteger(rule.status) || rule.status < 100 || rule.status > 599) return "状态码必须是 100 到 599 之间的整数。";
  if (rule.requestParams !== undefined && utf8ByteLength(rule.requestParams) > MAX_MOCK_REQUEST_PARAMS_BYTES) return "请求参数超过 16 KB，请精简后再保存。";
  if (utf8ByteLength(rule.body) > MAX_MOCK_RESPONSE_BODY_BYTES) return "应答数据超过 256 KB，请精简后再保存。";
  const field = getMockRulesValidationError([rule]);
  if (field !== undefined) return `规则校验失败：${field.replace(/^mockRules\[0\]\.?/, "")}`;
  return undefined;
}

export function QuickMockDialog({ entry, initialRule, onClose, onSave }: QuickMockDialogProps) {
  const initial = useMemo(() => initialRule ?? (entry === undefined ? createEmptyQuickMockDraft() : createQuickMockDraft(entry)), [entry, initialRule]);
  const creating = entry === undefined;
  const [name, setName] = useState(initial.name);
  const [method, setMethod] = useState<MockRuleMethod>(initial.method);
  const [match, setMatch] = useState(initial.match);
  const [reqxmlAction, setReqxmlAction] = useState(initial.reqxmlAction ?? "");
  const [reqxmlServiceId, setReqxmlServiceId] = useState(initial.reqxmlServiceId ?? "");
  const [statusText, setStatusText] = useState(String(initial.status));
  const [requestParams, setRequestParams] = useState(formatMockRequestParams(initial.requestParams));
  const [body, setBody] = useState(() => formatMockBodyForEditing(initial.body));
  const [savingAction, setSavingAction] = useState<"save" | "open">();
  const [formatError, setFormatError] = useState<string>();
  const [saveError, setSaveError] = useState<string>();
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const nameTouchedRef = useRef(false);
  const busy = savingAction !== undefined;
  const status = Number(statusText);
  const reqxmlMatch = isReqxmlMockPath(match);
  const automaticName = useMemo(
    () => mockRuleNameForRequest(method, match, reqxmlMatch ? reqxmlAction : undefined, reqxmlMatch ? reqxmlServiceId : undefined),
    [match, method, reqxmlAction, reqxmlMatch, reqxmlServiceId],
  );
  const rule: MockRule = {
    id: initial.id,
    name,
    enabled: true,
    method,
    match,
    matchType: "exact",
    ...(reqxmlMatch && reqxmlAction.trim() !== "" ? { reqxmlAction: reqxmlAction.trim() } : {}),
    ...(reqxmlMatch && reqxmlServiceId.trim() !== "" ? { reqxmlServiceId: reqxmlServiceId.trim() } : {}),
    ...(requestParams.trim() === "" ? {} : { requestParams }),
    status,
    delayMs: 0,
    headers: headersForBody(body),
    body,
  };
  const validationError = getQuickMockDraftError(rule);
  const responseIsJson = body.trim() !== "" && isJsonText(body);
  const responseBytes = utf8ByteLength(body);
  const requestParamsBytes = utf8ByteLength(requestParams);

  useEffect(() => {
    if (!nameTouchedRef.current) setName(automaticName);
  }, [automaticName]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [busy, onClose]);

  const formatJson = () => {
    try {
      setBody(JSON.stringify(JSON.parse(body), null, 2));
      setFormatError(undefined);
    } catch {
      setFormatError("应答数据不是有效 JSON，无法格式化。");
    }
  };

  const save = async (openWorkspace: boolean) => {
    if (busy || validationError !== undefined) return;
    setSaveError(undefined);
    setSavingAction(openWorkspace ? "open" : "save");
    try {
      if (!await onSave(rule, openWorkspace)) setSaveError("保存失败，请检查当前环境配置后重试。");
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "保存失败，请稍后重试。");
    } finally {
      setSavingAction(undefined);
    }
  };

  return <div className="lf-quick-mock-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <section className="lf-quick-mock-dialog" role="dialog" aria-modal="true" aria-labelledby="quick-mock-title" aria-describedby="quick-mock-description" aria-busy={busy}>
      <header className="lf-quick-mock-head">
        <span className="lf-quick-mock-icon"><WorkspaceIcon name="mock" /></span>
        <div className="lf-quick-mock-heading">
          <p>{creating ? "Runtime · New Mock" : "Activity · Quick Mock"}</p>
          <h2 id="quick-mock-title">{creating ? "新增 Mock 数据" : "快速创建 Mock"}</h2>
          <p id="quick-mock-description">{creating ? "填写匹配条件、请求参数和应答数据；确认后才会加入规则列表并立即生效。" : "请求参数和真实应答已从日志回填。直接修改数据，保存后立即对当前环境生效。"}</p>
        </div>
        <button className="lf-quick-mock-close" type="button" aria-label="关闭快速 Mock" disabled={busy} onClick={onClose}>×</button>
      </header>

      <div className="lf-quick-mock-content">
        <div className="lf-quick-mock-grid">
          <section className="lf-quick-mock-section">
            <div className="lf-quick-mock-section-head"><div><h3>请求</h3><span>{reqxmlMatch ? "reqxml 按 action / serviceId 精确匹配" : "Mock 按方法 + 路径匹配"}</span></div><span className="lf-mock-method">{method}</span></div>
            <div className="lf-quick-mock-line">
              <label className="lf-mock-field"><span>方法</span><H5Select className="h5-select-wide" size="md" ariaLabel="Mock 请求方法" value={method} options={quickMockMethodOptions} onChange={setMethod} /></label>
              <label className="lf-mock-field"><span>匹配路径</span><input aria-label="Mock 匹配路径" className="lf-mono" value={match} spellCheck={false} onChange={(event) => setMatch(event.target.value)} /></label>
            </div>
            {reqxmlMatch && <div className="lf-quick-mock-reqxml-grid">
              <label className="lf-mock-field"><span>action</span><input aria-label="reqxml action" className="lf-mono" placeholder="例如 187" value={reqxmlAction} spellCheck={false} onChange={(event) => setReqxmlAction(event.target.value)} /></label>
              <label className="lf-mock-field"><span>serviceId</span><input aria-label="reqxml serviceId" className="lf-mono" placeholder="可选" value={reqxmlServiceId} spellCheck={false} onChange={(event) => setReqxmlServiceId(event.target.value)} /></label>
            </div>}
            <label className="lf-mock-field"><span>规则名称</span><input aria-label="Mock 规则名称" value={name} onChange={(event) => { nameTouchedRef.current = true; setName(event.target.value); }} /></label>
            <label className="lf-mock-field lf-quick-mock-text-field"><span>请求参数</span><textarea className="lf-quick-mock-textarea request" aria-label="Mock 请求参数" value={requestParams} spellCheck={false} onChange={(event) => setRequestParams(event.target.value)} /></label>
            <div className="lf-quick-mock-meta"><span>{formatBytes(requestParamsBytes)} / 16 KB</span><span>{reqxmlMatch ? "请求现场仅存档，action / serviceId 参与匹配" : "保留请求现场，不参与路径匹配"}</span></div>
          </section>

          <section className="lf-quick-mock-section">
            <div className="lf-quick-mock-section-head"><div><h3>应答</h3><span>保存后直接返回这段数据</span></div><span className={`lf-quick-mock-json ${responseIsJson ? "valid" : body.trim() === "" ? "empty" : "plain"}`}>{body.trim() === "" ? "空响应" : responseIsJson ? "JSON 有效" : "文本"}</span></div>
            <div className="lf-quick-mock-line response">
              <label className="lf-mock-field"><span>状态码</span><input aria-label="Mock 状态码" inputMode="numeric" className="lf-mono" value={statusText} onChange={(event) => setStatusText(event.target.value)} /></label>
              <div className="lf-quick-mock-response-summary"><span>返回给请求方</span><strong>{Number.isInteger(status) && status >= 100 && status <= 599 ? status : "—"} · {contentTypeLabel(body)}</strong></div>
            </div>
            <label className="lf-mock-field lf-quick-mock-text-field"><span>应答数据</span><textarea ref={bodyRef} className="lf-quick-mock-textarea response" aria-label="Mock 应答数据" value={body} spellCheck={false} autoFocus onChange={(event) => { setBody(event.target.value); setFormatError(undefined); }} /></label>
            <div className="lf-quick-mock-meta"><span>{formatBytes(responseBytes)} / 256 KB</span><button className="lf-text-button" type="button" disabled={!responseIsJson} onClick={formatJson}>格式化 JSON</button></div>
          </section>
        </div>
        {(validationError !== undefined || formatError !== undefined || saveError !== undefined) && <p className="lf-quick-mock-error" role="alert">{validationError ?? formatError ?? saveError}</p>}
      </div>

      <footer className="lf-quick-mock-foot">
        <span>{creating ? "取消不会创建规则；确认后才保存到当前环境。" : "将保存到当前环境的 Mock 规则，并立即生效。"}</span>
        <div className="lf-quick-mock-actions">
          <button className="lf-btn" type="button" disabled={busy} onClick={onClose}>取消</button>
          {!creating && <button className="lf-btn" type="button" disabled={busy || validationError !== undefined} onClick={() => void save(true)}>{savingAction === "open" ? "保存中…" : "保存并打开工作台"}</button>}
          <button className="lf-btn primary" type="button" disabled={busy || validationError !== undefined} onClick={() => void save(false)}>{savingAction === "save" ? (creating ? "确认中…" : "保存中…") : creating ? "确认新增" : "保存 Mock"}</button>
        </div>
      </footer>
    </section>
  </div>;
}

function contentTypeLabel(body: string): string {
  return isJsonText(body) ? "application/json" : "text/plain";
}
