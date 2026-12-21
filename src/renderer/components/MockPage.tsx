import { useEffect, useMemo, useRef, useState } from "react";
import type { AppConfig, CopyMockRulesResult, MockResponseAlternative, MockRule, MockRuleMethod, ProxyInstanceSummary, RuntimeStatus } from "../../shared/contracts";
import { countJsonTreeNode } from "../../shared/json-tree-editor";
import {
  MAX_MOCK_DELAY_MS,
  MAX_MOCK_REQUEST_PARAMS_BYTES,
  MAX_MOCK_RESPONSE_BODY_BYTES,
  MOCK_METHODS,
  compactMockRequestParams,
  formatMockBodyForEditing,
  formatMockRequestParams,
  getActiveMockResponseAlternative,
  getMockRuleResponseAlternatives,
  hydrateMockRuleReqxmlInputs,
  isJsonText,
  isReqxmlMockPath,
  isReservedMockPath,
  normalizeMockRuleResponse,
  syncMockRuleReqxmlMatch,
  withMockRuleResponseAlternatives,
} from "../../shared/mock-rules";
import { getMockRulesValidationError } from "../../shared/validation";
import { mergePersistedMockRules } from "../mock-rule-sync";
import { trackUsage } from "../usage-tracking";
import type { WorkspaceRoute } from "../workspace-navigation";
import { H5Select } from "./H5Select";
import { CopyMockDialog } from "./CopyMockDialog";
import { MockPayloadEditorDialog } from "./MockPayloadEditorDialog";
import { MockResponseEditorDialog } from "./MockResponseEditorDialog";
import { QuickMockDialog } from "./QuickMockDialog";
import { useToast } from "./ToastProvider";
import { WorkspaceIcon } from "./WorkspaceChrome";
import { WorkspacePageHeader } from "./WorkspacePages";

interface MockPageProps {
  config: AppConfig;
  status: RuntimeStatus;
  instanceId: string;
  instanceName: string;
  instances: ProxyInstanceSummary[];
  focusRuleId?: string;
  onFocusHandled?: () => void;
  onSaveConfig: (config: AppConfig) => Promise<boolean>;
  onCopyMockRules: (sourceInstanceId: string, targetInstanceIds: string[]) => Promise<CopyMockRulesResult>;
  onNavigate: (route: WorkspaceRoute) => void;
}

const methodOptions = MOCK_METHODS;
const methodSelectOptions = methodOptions.map((method) => ({ value: method, label: method === "*" ? "全部方法" : method }));

function newRuleId(): string {
  return `mock-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`}`;
}

export function createBlankMockRule(id: string): MockRule {
  return {
    id,
    name: "未命名 reqxml Mock 规则",
    enabled: false,
    method: "POST",
    match: "/reqxml",
    matchType: "exact",
    status: 200,
    delayMs: 0,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: "{\n  \"ACTION\": \"\",\n  \"ERRORNO\": \"0\"\n}",
  };
}

export function mockTestBodyForRule(rule: Pick<MockRule, "match" | "reqxmlAction" | "reqxmlServiceId" | "requestParams">): string {
  const requestParams = compactMockRequestParams(rule.requestParams);
  if (requestParams !== "") {
    return requestParams;
  }
  if (!isReqxmlMockPath(rule.match)) return "";
  return new URLSearchParams({
    ...(rule.reqxmlAction === undefined ? {} : { action: rule.reqxmlAction }),
    ...(rule.reqxmlServiceId === undefined ? {} : { serviceId: rule.reqxmlServiceId }),
  }).toString();
}

export function mockRuleListLabel(rule: Pick<MockRule, "name" | "method" | "match" | "matchType" | "reqxmlAction" | "reqxmlServiceId">): { title: string; subtitle: string; action?: string } {
  if (isReqxmlMockPath(rule.match)) {
    const action = rule.reqxmlAction?.trim();
    const serviceId = rule.reqxmlServiceId?.trim().split(".").filter((part) => part !== "").at(-1);
    const identity = action !== undefined && action !== "" && serviceId !== undefined && serviceId !== ""
      ? `${action}/${serviceId}`
      : action !== undefined && action !== "" ? action : serviceId !== undefined && serviceId !== "" ? serviceId : rule.name;
    return { title: identity, subtitle: `${rule.method} ${rule.match}`, ...(action === undefined || action === "" ? {} : { action }) };
  }
  return { title: rule.name, subtitle: `${rule.match}${rule.matchType === "prefix" ? "*" : ""}` };
}

function cloneRules(rules: readonly MockRule[]): MockRule[] {
  return rules.map((rule) => {
    const hydrated = normalizeMockRuleResponse(hydrateMockRuleReqxmlInputs(rule));
    return {
      ...hydrated,
      headers: { ...hydrated.headers },
      ...(hydrated.requestParams === undefined ? {} : { requestParams: formatMockRequestParams(hydrated.requestParams) }),
    };
  });
}

function rulesSignature(rules: readonly MockRule[] | undefined): string {
  return JSON.stringify(rules ?? []);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** 截断只读预览，避免超长 Mock 数据把页面撑开。 */
function truncateMockPayloadPreview(value: string, maximumCharacters = 520): string {
  const trimmed = value.trim();
  return trimmed.length <= maximumCharacters ? trimmed : `${trimmed.slice(0, maximumCharacters)}…`;
}

export interface MockPayloadSummary {
  preview: string;
  meta: string;
  empty: boolean;
}

/** 生成请求入参只读摘要，外层页面不再直接渲染可编辑 textarea。 */
export function summarizeMockRequestParams(value: string | undefined): MockPayloadSummary {
  const formatted = formatMockRequestParams(value);
  const compact = compactMockRequestParams(value);
  if (compact.trim() === "") return { preview: "未设置请求入参", meta: "0 个参数 · 0 B", empty: true };
  const bytes = utf8ByteLength(compact);
  if (isJsonText(compact)) {
    try {
      const parsed: unknown = JSON.parse(compact);
      const count = Array.isArray(parsed) ? parsed.length : typeof parsed === "object" && parsed !== null ? Object.keys(parsed).length : 1;
      const kind = Array.isArray(parsed) ? "数组" : typeof parsed === "object" && parsed !== null ? "对象" : "值";
      return { preview: truncateMockPayloadPreview(formatMockBodyForEditing(compact)), meta: `JSON ${kind} · ${count} 个顶层字段 · ${formatBytes(bytes)}`, empty: false };
    } catch {
      // JSON 已通过 isJsonText 校验，这里只保留异常情况下的文本摘要。
    }
  }
  const count = compact.split(/[&\n]+/).map((part) => part.trim()).filter((part) => part !== "").length;
  return { preview: truncateMockPayloadPreview(formatted), meta: `${count} 个参数 · ${formatBytes(bytes)}`, empty: false };
}

/** 生成应答数据只读摘要，JSON 显示节点量，纯文本显示行数与大小。 */
export function summarizeMockResponseBody(body: string): MockPayloadSummary {
  if (body.trim() === "") return { preview: "空应答", meta: "0 B", empty: true };
  const bytes = utf8ByteLength(body);
  if (isJsonText(body)) {
    try {
      const parsed: unknown = JSON.parse(body);
      const nodes = countJsonTreeNode(parsed as Parameters<typeof countJsonTreeNode>[0]);
      const kind = Array.isArray(parsed) ? "数组" : typeof parsed === "object" && parsed !== null ? "对象" : "值";
      return { preview: truncateMockPayloadPreview(formatMockBodyForEditing(body)), meta: `JSON ${kind} · ${nodes} 个节点 · ${formatBytes(bytes)}`, empty: false };
    } catch {
      // JSON 已通过 isJsonText 校验，这里只保留异常情况下的文本摘要。
    }
  }
  return { preview: truncateMockPayloadPreview(body), meta: `纯文本 · ${body.split(/\r?\n/).length} 行 · ${formatBytes(bytes)}`, empty: false };
}

function methodClass(method: MockRuleMethod): string {
  return `lf-mock-method ${method === "*" ? "all" : method.toLowerCase()}`;
}

function contentTypeFor(rule: MockRule): string {
  return rule.headers["content-type"] ?? rule.headers["Content-Type"] ?? (isJsonText(getActiveMockResponseAlternative(rule).body) ? "application/json; charset=utf-8" : "text/plain; charset=utf-8");
}

function NumberInput({ value, min, max, label, suffix, onCommit }: { value: number; min: number; max: number; label: string; suffix?: string; onCommit: (value: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) {
      setText(String(value));
      return;
    }
    const normalized = Math.max(min, Math.min(max, Math.round(parsed)));
    setText(String(normalized));
    onCommit(normalized);
  };
  return <label className="lf-mock-field"><span>{label}</span><div className="lf-mock-number"><input aria-label={label} inputMode="numeric" value={text} onChange={(event) => setText(event.target.value)} onBlur={commit} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} />{suffix !== undefined && <small>{suffix}</small>}</div></label>;
}

export function MockPage({ config, status, instanceId, instanceName, instances, focusRuleId, onFocusHandled, onSaveConfig, onCopyMockRules, onNavigate }: MockPageProps) {
  const { notify, notifyError } = useToast();
  const persistedRules = useMemo(() => config.mockRules ?? [], [config.mockRules]);
  const persistedSignature = useMemo(() => rulesSignature(persistedRules), [persistedRules]);
  const [rules, setRules] = useState<MockRule[]>(() => cloneRules(persistedRules));
  const [selectedId, setSelectedId] = useState<string | undefined>(() => persistedRules[0]?.id);
  const [dirty, setDirty] = useState(false);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [newMockRule, setNewMockRule] = useState<MockRule>();
  const [copyDialogOpen, setCopyDialogOpen] = useState(false);
  const [requestEditorOpen, setRequestEditorOpen] = useState(false);
  const [responseEditorOpen, setResponseEditorOpen] = useState(false);
  const dirtyRef = useRef(false);
  const signatureRef = useRef(persistedSignature);

  useEffect(() => {
    if (signatureRef.current === persistedSignature) return;
    const merged = mergePersistedMockRules(rules, persistedRules, selectedId, dirtyRef.current);
    signatureRef.current = persistedSignature;
    setRules(merged.rules);
    setSelectedId(merged.selectedId);
  }, [persistedRules, persistedSignature, rules, selectedId]);

  useEffect(() => {
    if (focusRuleId === undefined) return;
    const nextRules = cloneRules(persistedRules);
    signatureRef.current = persistedSignature;
    dirtyRef.current = false;
    setDirty(false);
    setRules(nextRules);
    setSelectedId(focusRuleId);
    onFocusHandled?.();
  }, [focusRuleId, onFocusHandled, persistedRules, persistedSignature]);

  const selected = rules.find((rule) => rule.id === selectedId) ?? rules[0];
  const selectedIndex = selected === undefined ? -1 : rules.findIndex((rule) => rule.id === selected.id);
  const activeCount = rules.filter((rule) => rule.enabled).length;
  const otherInstances = useMemo(() => instances.filter((instance) => instance.id !== instanceId), [instanceId, instances]);
  const visibleRules = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (normalized === "") return rules;
    return rules.filter((rule) => `${rule.name} ${rule.method} ${rule.match} ${rule.reqxmlAction ?? ""} ${rule.reqxmlServiceId ?? ""} ${rule.status}`.toLocaleLowerCase().includes(normalized));
  }, [query, rules]);
  const reservedPath = selected !== undefined && isReservedMockPath(selected.match);
  const reqxmlMatch = selected !== undefined && isReqxmlMockPath(selected.match);
  const requestSummary = summarizeMockRequestParams(selected?.requestParams);
  const responseAlternatives = selected === undefined ? [] : getMockRuleResponseAlternatives(selected);
  const activeResponseAlternative = selected === undefined ? undefined : getActiveMockResponseAlternative(selected);
  const activeResponseBody = activeResponseAlternative?.body ?? "";
  const responseSummary = summarizeMockResponseBody(activeResponseBody);
  const responseIsJson = isJsonText(activeResponseBody);

  useEffect(() => {
    setRequestEditorOpen(false);
    setResponseEditorOpen(false);
  }, [selected?.id]);

  const markDirty = () => {
    dirtyRef.current = true;
    setDirty(true);
  };

  const updateRule = (id: string, update: (rule: MockRule) => MockRule) => {
    setRules((current) => current.map((rule) => rule.id === id ? update(rule) : rule));
    markDirty();
  };

  const updateSelected = (patch: Partial<MockRule>) => {
    if (selected === undefined) return;
    updateRule(selected.id, (rule) => syncMockRuleReqxmlMatch({ ...rule, ...patch }));
  };

  const saveRules = async (nextRules: MockRule[], successMessage = "Mock 规则已保存"): Promise<boolean> => {
    const validationError = getMockRulesValidationError(nextRules);
    if (validationError !== undefined) {
      notifyError(`规则校验失败：${validationError}`, "Mock 规则未保存");
      return false;
    }
    setSaving(true);
    try {
      const saved = await onSaveConfig({ ...config, mockRules: nextRules });
      if (!saved) return false;
      signatureRef.current = rulesSignature(nextRules);
      dirtyRef.current = false;
      setDirty(false);
      notify({ kind: "success", message: successMessage });
      return true;
    } catch (error) {
      notifyError(error, "Mock 规则保存失败");
      return false;
    } finally {
      setSaving(false);
    }
  };

  const persistRules = async (nextRules: MockRule[], successMessage: string): Promise<boolean> => {
    const saved = await saveRules(nextRules, successMessage);
    trackUsage("mock_save", saved ? "success" : "failure");
    return saved;
  };

  const saveDraft = async () => {
    return persistRules(rules, "Mock 规则已保存");
  };

  const copyRulesToEnvironments = async (targetIds: string[]): Promise<CopyMockRulesResult> => {
    if (dirtyRef.current && !await saveDraft()) {
      trackUsage("mock_copy", "failure");
      return { ok: false, error: "当前环境 Mock 规则保存失败，未执行复制。" };
    }
    try {
      const result = await onCopyMockRules(instanceId, targetIds);
      if (result.ok) {
        trackUsage("mock_copy", "success");
        notify({ kind: "success", message: `已复制 ${result.copiedRuleCount ?? rules.length} 条规则到 ${result.copiedInstanceIds?.length ?? targetIds.length} 个环境` });
      } else {
        trackUsage("mock_copy", "failure");
      }
      return result;
    } catch (error) {
      trackUsage("mock_copy", "failure");
      return { ok: false, error: error instanceof Error ? error.message : "复制 Mock 数据失败" };
    }
  };

  const closeCopyDialog = (copied = false) => {
    if (!copied) trackUsage("mock_copy", "canceled");
    setCopyDialogOpen(false);
  };

  const addMockRule = () => setNewMockRule(createBlankMockRule(newRuleId()));

  const saveNewMockRule = async (rule: MockRule): Promise<boolean> => {
    if (dirtyRef.current && !await saveDraft()) return false;
    const nextRules = [rule, ...rules];
    const saved = await saveRules(nextRules, `已新增 Mock：${rule.name}`);
    trackUsage("mock_add", saved ? "success" : "failure");
    if (!saved) return false;
    setRules(nextRules);
    setSelectedId(rule.id);
    setNewMockRule(undefined);
    return true;
  };

  const clearMockRules = async () => {
    if (rules.length === 0) return;
    if (!window.confirm(`确定清空全部 ${rules.length} 条 Mock 规则吗？`)) {
      trackUsage("mock_clear", "canceled");
      return;
    }
    const nextRules: MockRule[] = [];
    setRules(nextRules);
    setSelectedId(undefined);
    markDirty();
    trackUsage("mock_clear", await saveRules(nextRules, "已清空 Mock 数据") ? "success" : "failure");
  };

  const deleteRule = async () => {
    if (selected === undefined) return;
    if (!window.confirm(`删除“${selected.name}”吗？`)) {
      trackUsage("mock_delete", "canceled");
      return;
    }
    const nextRules = rules.filter((rule) => rule.id !== selected.id);
    const nextSelection = nextRules[Math.min(selectedIndex, Math.max(0, nextRules.length - 1))]?.id;
    setRules(nextRules);
    setSelectedId(nextSelection);
    markDirty();
    trackUsage("mock_delete", await saveRules(nextRules, "Mock 规则已删除") ? "success" : "failure");
  };

  const toggleRule = async (rule: MockRule) => {
    const nextRules = rules.map((candidate) => candidate.id === rule.id ? { ...candidate, enabled: !candidate.enabled } : candidate);
    setRules(nextRules);
    markDirty();
    trackUsage("mock_toggle", await saveRules(nextRules, rule.enabled ? "规则已停用" : "规则已启用") ? "success" : "failure");
  };

  const moveRule = async (direction: -1 | 1) => {
    if (selected === undefined) return;
    const nextIndex = selectedIndex + direction;
    if (nextIndex < 0 || nextIndex >= rules.length) return;
    const nextRules = [...rules];
    const [moved] = nextRules.splice(selectedIndex, 1);
    if (moved === undefined) return;
    nextRules.splice(nextIndex, 0, moved);
    setRules(nextRules);
    markDirty();
    trackUsage("mock_move", await saveRules(nextRules, "规则优先级已更新") ? "success" : "failure");
  };

  const updateHeader = (index: number, name: string, value: string) => {
    if (selected === undefined) return;
    const entries = Object.entries(selected.headers);
    const current = entries[index];
    if (current === undefined) return;
    const nextHeaders: Record<string, string> = {};
    entries.forEach(([entryName, entryValue], entryIndex) => {
      const nextName = entryIndex === index ? name : entryName;
      const nextValue = entryIndex === index ? value : entryValue;
      if (nextName !== "") nextHeaders[nextName] = nextValue;
    });
    updateSelected({ headers: nextHeaders });
  };

  const removeHeader = (name: string) => {
    if (selected === undefined) return;
    const headers = { ...selected.headers };
    delete headers[name];
    updateSelected({ headers });
  };

  const addHeader = () => {
    if (selected === undefined) return;
    let name = "x-custom-header";
    let index = 1;
    while (selected.headers[name] !== undefined) name = `x-custom-header-${index++}`;
    updateSelected({ headers: { ...selected.headers, [name]: "" } });
  };

  const setContentType = (value: string) => {
    if (selected === undefined) return;
    const headers = { ...selected.headers };
    for (const key of Object.keys(headers)) if (key.toLowerCase() === "content-type") delete headers[key];
    if (value !== "") headers["content-type"] = value;
    updateSelected({ headers });
  };

  const applyRequestParams = async (value: string): Promise<boolean> => {
    if (selected === undefined) return false;
    const nextRules = rules.map((rule) => rule.id === selected.id
      ? syncMockRuleReqxmlMatch({ ...rule, requestParams: value })
      : rule);
    setRules(nextRules);
    markDirty();
    const saved = await persistRules(nextRules, "请求入参已保存并实时生效");
    if (saved) setRequestEditorOpen(false);
    return saved;
  };

  const applyResponseAlternatives = async (alternatives: MockResponseAlternative[], activeAlternativeId: string): Promise<boolean> => {
    if (selected === undefined) return false;
    const nextRules = rules.map((rule) => rule.id === selected.id
      ? withMockRuleResponseAlternatives(rule, alternatives, activeAlternativeId)
      : rule);
    setRules(nextRules);
    markDirty();
    const saved = await persistRules(nextRules, "应答及备选已保存并实时生效");
    if (saved) setResponseEditorOpen(false);
    return saved;
  };

  return <section className="lf-view-body lf-mock-view">
    <WorkspacePageHeader
      eyebrow="Runtime · Mock"
      title="Mock 数据"
      badge={<span className="lf-count-pill">{activeCount} 条启用</span>}
      description={`为当前环境 ${instanceName} 提供本地固定响应。规则按列表顺序匹配，命中后不再访问 TCP / 静态资源 / 上游服务。`}
      actions={<><button className="lf-btn" type="button" onClick={() => onNavigate("activity")}><WorkspaceIcon name="activity" className="lf-icon lf-icon-sm" />从活动创建</button><button className="lf-btn" type="button" disabled={rules.length === 0 || otherInstances.length === 0 || saving} title={rules.length === 0 ? "当前没有可复制的 Mock 规则" : otherInstances.length === 0 ? "至少需要一个其他环境" : undefined} onClick={() => setCopyDialogOpen(true)}>复制到环境</button><button className="lf-btn danger" type="button" disabled={rules.length === 0 || saving} onClick={() => void clearMockRules()}>清空 Mock 数据</button><button className="lf-btn primary" type="button" onClick={() => void addMockRule()}><WorkspaceIcon name="mock" className="lf-icon lf-icon-sm" />新增 Mock</button></>}
    />

    <div className="lf-mock-layout">
      <section className="lf-panel lf-mock-rules-panel">
        <div className="lf-mock-panel-head"><div><h2>规则</h2><span>{rules.length} 条 · 首条命中生效</span></div></div>
        <div className="lf-mock-rule-search"><WorkspaceIcon name="search" className="lf-icon" /><input aria-label="搜索 Mock 规则" placeholder="搜索名称、路径或功能号" value={query} onChange={(event) => setQuery(event.target.value)} /></div>
        <div className="lf-mock-rule-list" role="listbox" aria-label="Mock 规则">
          {visibleRules.length === 0 ? <div className="lf-mock-rule-empty"><WorkspaceIcon name="mock" /><strong>{rules.length === 0 ? "还没有 Mock 规则" : "没有匹配的规则"}</strong><span>{rules.length === 0 ? "新建一条规则，或从真实请求日志生成。" : "换一个关键词试试。"}</span></div> : visibleRules.map((rule) => {
            const order = rules.findIndex((candidate) => candidate.id === rule.id) + 1;
            const ruleResponseBody = getActiveMockResponseAlternative(rule).body;
            const ruleJsonValid = ruleResponseBody === "" || isJsonText(ruleResponseBody);
            const label = mockRuleListLabel(rule);
            return <div className={`lf-mock-rule${rule.id === selected?.id ? " selected" : ""}${rule.enabled ? "" : " disabled"}`} key={rule.id}>
              <button className="lf-mock-rule-main" type="button" role="option" aria-selected={rule.id === selected?.id} onClick={() => setSelectedId(rule.id)}>
                <span className="lf-mock-rule-order">{order}</span>
                <span className={methodClass(rule.method)}>{rule.method}</span>
                <span className="lf-mock-rule-copy"><strong>{label.action === undefined ? label.title : <><span className="lf-mock-rule-action">{label.action}</span>{label.title.slice(label.action.length)}</>}</strong><code>{label.subtitle}</code></span>
                <span className="lf-mock-rule-meta"><b className={rule.enabled ? "success" : "idle"}>{rule.status}</b>{!ruleJsonValid && <i title="响应体不是有效 JSON">!</i>}</span>
              </button>
              <button className={`lf-mock-mini-toggle${rule.enabled ? " on" : ""}`} type="button" aria-label={rule.enabled ? `停用${rule.name}` : `启用${rule.name}`} aria-pressed={rule.enabled} onClick={() => void toggleRule(rule)}><span /></button>
            </div>;
          })}
        </div>
        <div className="lf-mock-panel-foot"><span className={`lf-status-dot ${status.state === "running" ? "running" : "stopped"}`} />{status.state === "running" ? `监听中 · ${config.server.bindHost}:${config.server.port}` : "代理未运行，规则仍可保存并实时生效"}</div>
      </section>

      <section className="lf-panel lf-mock-editor">
        {selected === undefined ? <div className="lf-mock-editor-empty"><span className="lf-mock-empty-icon"><WorkspaceIcon name="mock" /></span><h2>先创建一条 Mock 规则</h2><p>适合固定登录态、分页列表、空数据、异常码和慢接口场景，不需要修改 H5 代码。</p><div><button className="lf-btn primary" type="button" onClick={() => void addMockRule()}>新增 Mock</button><button className="lf-btn" type="button" onClick={() => onNavigate("activity")}>从活动日志创建</button></div></div> : <>
          <div className="lf-mock-editor-head">
            <div className="lf-mock-editor-title"><span className="lf-mock-rule-order">{selectedIndex + 1}</span><div><input aria-label="规则名称" value={selected.name} onChange={(event) => updateSelected({ name: event.target.value })} /><span>{dirty ? "有未保存的修改" : "已保存并实时生效"}</span></div></div>
            <div className="lf-mock-editor-actions"><button className="lf-icon-button" type="button" title="上移" aria-label="上移规则" disabled={selectedIndex <= 0} onClick={() => void moveRule(-1)}>↑</button><button className="lf-icon-button" type="button" title="下移" aria-label="下移规则" disabled={selectedIndex >= rules.length - 1} onClick={() => void moveRule(1)}>↓</button><button className="lf-text-button danger-text" type="button" onClick={() => void deleteRule()}>删除</button><button className="lf-btn primary small" type="button" disabled={saving || !dirty} onClick={() => void saveDraft()}>{saving ? "保存中…" : "保存规则"}</button></div>
          </div>

          <div className="lf-mock-form">
            <div className="lf-mock-section-label"><span>匹配请求</span><small>{reqxmlMatch ? "reqxml 从请求入参自动提取功能号和 serviceId" : "仅匹配 URL 路径，不包含查询参数"}</small></div>
            <div className="lf-mock-match-grid">
              <label className="lf-mock-field"><span>方法</span><H5Select className="h5-select-wide" size="md" ariaLabel="Mock 方法" value={selected.method} options={methodSelectOptions} onChange={(method) => updateSelected({ method })} /></label>
              <label className="lf-mock-field lf-mock-path-field"><span>路径</span><input className="lf-mono" value={selected.match} onChange={(event) => updateSelected({ match: event.target.value })} placeholder="/api/login" /></label>
              <label className="lf-mock-field"><span>匹配方式</span><H5Select className="h5-select-wide" size="md" ariaLabel="Mock 匹配方式" value={selected.matchType ?? "exact"} options={[{ value: "exact", label: "完全匹配" }, { value: "prefix", label: "前缀匹配" }]} onChange={(matchType) => updateSelected({ matchType })} /></label>
            </div>
            {(reservedPath || !selected.match.startsWith("/")) && <p className="lf-mock-inline-warning">路径必须以 / 开头，且不能占用 /reqlocal、/login 等内置接口。</p>}
            <div className={`lf-mock-payload-card${requestSummary.empty ? " empty" : ""}`}>
              <div className="lf-mock-payload-card-head">
                <div className="lf-mock-payload-card-title"><span className="lf-mock-payload-kind">入参</span><div><strong>请求入参</strong><span>{requestSummary.meta}</span></div></div>
                <button className="lf-btn small" type="button" onClick={() => setRequestEditorOpen(true)}>编辑入参</button>
              </div>
              <pre className={`lf-mock-payload-preview${requestSummary.empty ? " empty" : ""}`}>{requestSummary.preview}</pre>
              <div className="lf-mock-payload-foot">{reqxmlMatch ? <>
                <span>action <code>{selected.reqxmlAction ?? "未设置"}</code></span>
                <span>serviceId <code>{selected.reqxmlServiceId ?? "未设置"}</code></span>
                <small>未设置的身份字段不参与匹配</small>
              </> : <span>请求现场只用于保存与回放，不参与路径匹配</span>}</div>
            </div>
            {utf8ByteLength(selected.requestParams ?? "") > MAX_MOCK_REQUEST_PARAMS_BYTES && <p className="lf-mock-inline-warning">请求参数超过 16 KB，保存会被拒绝。</p>}

            <div className="lf-mock-section-label"><span>返回响应</span><small>命中后直接返回本地数据</small></div>
            <div className="lf-mock-response-grid">
              <NumberInput label="状态码" min={100} max={599} value={selected.status} onCommit={(statusCode) => updateSelected({ status: statusCode })} />
              <NumberInput label="延迟" min={0} max={MAX_MOCK_DELAY_MS} value={selected.delayMs} suffix="ms" onCommit={(delayMs) => updateSelected({ delayMs })} />
              <label className="lf-mock-field lf-mock-content-type"><span>Content-Type</span><input className="lf-mono" value={contentTypeFor(selected)} onChange={(event) => setContentType(event.target.value)} /></label>
            </div>

            <div className={`lf-mock-payload-card${responseSummary.empty ? " empty" : ""}`}>
              <div className="lf-mock-payload-card-head">
                <div className="lf-mock-payload-card-title"><span className="lf-mock-payload-kind">应答</span><div><strong>应答数据</strong><span>{activeResponseAlternative?.name ?? "当前应答"}</span><span>{responseSummary.meta}</span></div></div>
                <div className="lf-mock-response-actions">
                  <button className="lf-btn small" type="button" onClick={() => setResponseEditorOpen(true)}>编辑应答</button>
                </div>
              </div>
              <pre className={`lf-mock-payload-preview${responseSummary.empty ? " empty" : ""}`}>{responseSummary.preview}</pre>
              <div className="lf-mock-payload-foot"><span>共 {responseAlternatives.length} 个应答备选 · 当前：{activeResponseAlternative?.name ?? "当前应答"}</span><small>{responseIsJson ? "JSON 应答支持树形与源码编辑" : "纯文本应答按原文编辑"}</small></div>
            </div>
            {utf8ByteLength(activeResponseBody) > MAX_MOCK_RESPONSE_BODY_BYTES && <p className="lf-mock-inline-warning">当前应答数据超过 256 KB，保存会被拒绝。</p>}

            <details className="lf-mock-headers">
              <summary><span>响应头</span><small>{Object.keys(selected.headers).length} 个自定义头</small></summary>
              <div className="lf-mock-header-list">
                {Object.entries(selected.headers).map(([name, value], index) => <div className="lf-mock-header-row" key={`${name}-${index}`}><input aria-label="响应头名称" className="lf-mono" value={name} onChange={(event) => updateHeader(index, event.target.value, value)} /><input aria-label="响应头值" className="lf-mono" value={value} onChange={(event) => updateHeader(index, name, event.target.value)} /><button className="lf-icon-button" type="button" aria-label={`删除响应头 ${name}`} onClick={() => removeHeader(name)}>×</button></div>)}
                <button className="lf-text-button" type="button" onClick={addHeader}>+ 添加响应头</button>
              </div>
            </details>
          </div>

        </>}
      </section>

    </div>
    {requestEditorOpen && selected !== undefined && <MockPayloadEditorDialog
      kind="request"
      title={selected.name}
      subtitle={`${selected.method} ${selected.match}`}
      value={selected.requestParams ?? ""}
      maxBytes={MAX_MOCK_REQUEST_PARAMS_BYTES}
      reqxmlMatch={reqxmlMatch}
      onClose={() => setRequestEditorOpen(false)}
      onApply={applyRequestParams}
    />}
    {responseEditorOpen && selected !== undefined && <MockResponseEditorDialog
      rule={selected}
      onClose={() => setResponseEditorOpen(false)}
      onApply={applyResponseAlternatives}
    />}
    {copyDialogOpen && <CopyMockDialog sourceName={instanceName} ruleCount={rules.length} instances={otherInstances} onClose={closeCopyDialog} onCopy={copyRulesToEnvironments} />}
    {newMockRule !== undefined && <QuickMockDialog key={newMockRule.id} initialRule={newMockRule} onClose={() => setNewMockRule(undefined)} onSave={async (rule) => saveNewMockRule(rule)} />}
  </section>;
}
