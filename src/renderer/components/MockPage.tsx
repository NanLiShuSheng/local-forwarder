import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { AppConfig, CopyMockRulesResult, LogEntry, MockRule, MockRuleMethod, MockTestRequest, MockTestResponse, ProxyInstanceSummary, RuntimeStatus } from "../../shared/contracts";
import {
  MAX_MOCK_DELAY_MS,
  MAX_MOCK_REQUEST_PARAMS_BYTES,
  MAX_MOCK_RESPONSE_BODY_BYTES,
  MOCK_METHODS,
  compactMockRequestParams,
  formatMockBodyForEditing,
  formatMockRequestParams,
  hydrateMockRuleReqxmlInputs,
  isJsonText,
  isReqxmlMockPath,
  isReservedMockPath,
  mockRequestMethodForLog,
  syncMockRuleReqxmlMatch,
} from "../../shared/mock-rules";
import { getMockRulesValidationError } from "../../shared/validation";
import { mergePersistedMockRules } from "../mock-rule-sync";
import { trackUsage } from "../usage-tracking";
import type { WorkspaceRoute } from "../workspace-navigation";
import { H5Select } from "./H5Select";
import { CopyMockDialog } from "./CopyMockDialog";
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
  logs: LogEntry[];
  focusRuleId?: string;
  onFocusHandled?: () => void;
  onSaveConfig: (config: AppConfig) => Promise<boolean>;
  onCopyMockRules: (sourceInstanceId: string, targetInstanceIds: string[]) => Promise<CopyMockRulesResult>;
  onTestMock: (request: MockTestRequest) => Promise<MockTestResponse>;
  onFillJson: (text: string) => void;
  onNavigate: (route: WorkspaceRoute) => void;
  onFocusLog: (entry: LogEntry) => void;
}

const methodOptions = MOCK_METHODS;
const testableMethods = methodOptions.filter((method): method is Exclude<MockRuleMethod, "*"> => method !== "*");
const methodSelectOptions = methodOptions.map((method) => ({ value: method, label: method === "*" ? "全部方法" : method }));
const testableMethodSelectOptions = testableMethods.map((method) => ({ value: method, label: method }));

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
    const hydrated = hydrateMockRuleReqxmlInputs(rule);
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

function formatClock(timestamp: string): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? timestamp : date.toLocaleTimeString("zh-CN", { hour12: false });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export interface MockBodyMatch {
  start: number;
  end: number;
}

export function findMockBodyMatches(body: string, query: string): MockBodyMatch[] {
  const needle = query.trim();
  if (needle === "") return [];
  const haystack = body.toLocaleLowerCase();
  const normalizedNeedle = needle.toLocaleLowerCase();
  const matches: MockBodyMatch[] = [];
  let offset = 0;
  while (matches.length < 500) {
    const start = haystack.indexOf(normalizedNeedle, offset);
    if (start < 0) break;
    matches.push({ start, end: start + needle.length });
    offset = start + Math.max(1, needle.length);
  }
  return matches;
}

function scrollTextareaSelectionIntoView(editor: HTMLTextAreaElement, source: string, start: number): void {
  const beforeMatch = source.slice(0, start);
  const previousLines = beforeMatch.split("\n").length - 1;
  const lineStart = beforeMatch.lastIndexOf("\n") + 1;
  const linePrefix = beforeMatch.slice(lineStart).replace(/\t/g, "  ");
  const style = getComputedStyle(editor);
  const lineHeight = Number.parseFloat(style.lineHeight) || 20;
  const fontSize = Number.parseFloat(style.fontSize) || 12;
  let prefixWidth = linePrefix.length * fontSize * 0.6;
  const context = document.createElement("canvas").getContext("2d");
  if (context !== null) {
    context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    prefixWidth = context.measureText(linePrefix).width;
  }
  editor.scrollTop = Math.max(0, previousLines * lineHeight - editor.clientHeight / 2);
  editor.scrollLeft = Math.max(0, prefixWidth - editor.clientWidth * 0.4);
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function methodClass(method: MockRuleMethod): string {
  return `lf-mock-method ${method === "*" ? "all" : method.toLowerCase()}`;
}

function contentTypeFor(rule: MockRule): string {
  return rule.headers["content-type"] ?? rule.headers["Content-Type"] ?? (isJsonText(rule.body) ? "application/json; charset=utf-8" : "text/plain; charset=utf-8");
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

export function MockPage({ config, status, instanceId, instanceName, instances, logs, focusRuleId, onFocusHandled, onSaveConfig, onCopyMockRules, onTestMock, onFillJson, onNavigate, onFocusLog }: MockPageProps) {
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
  const [testPath, setTestPath] = useState(persistedRules[0]?.match ?? "/api/new");
  const [testMethod, setTestMethod] = useState<Exclude<MockRuleMethod, "*">>(persistedRules[0]?.method === "*" ? "GET" : persistedRules[0]?.method ?? "GET");
  const [testBody, setTestBody] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<MockTestResponse | undefined>();
  const [bodySearch, setBodySearch] = useState("");
  const [bodyMatchIndex, setBodyMatchIndex] = useState(0);
  const dirtyRef = useRef(false);
  const signatureRef = useRef(persistedSignature);
  const bodyEditorRef = useRef<HTMLTextAreaElement | null>(null);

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
  const initialEditorBody = useMemo(() => selected === undefined ? "" : formatMockBodyForEditing(selected.body), [selected?.body]);
  const [bodyDraft, setBodyDraft] = useState(initialEditorBody);
  const [bodyAutoFormatted, setBodyAutoFormatted] = useState(selected !== undefined && initialEditorBody !== selected.body);
  const bodySyncRef = useRef<{ id: string; body: string } | undefined>(selected === undefined ? undefined : { id: selected.id, body: selected.body });
  const activeCount = rules.filter((rule) => rule.enabled).length;
  const otherInstances = useMemo(() => instances.filter((instance) => instance.id !== instanceId), [instanceId, instances]);
  const visibleRules = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (normalized === "") return rules;
    return rules.filter((rule) => `${rule.name} ${rule.method} ${rule.match} ${rule.reqxmlAction ?? ""} ${rule.reqxmlServiceId ?? ""} ${rule.status}`.toLocaleLowerCase().includes(normalized));
  }, [query, rules]);
  const recentHits = useMemo(() => logs.filter((entry) => entry.mockRuleId !== undefined)
    .filter((entry) => selected === undefined || entry.mockRuleId === selected.id)
    .slice()
    .reverse()
    .slice(0, 6), [logs, selected]);
  const jsonValid = selected === undefined || bodyDraft === "" || isJsonText(bodyDraft);
  const reservedPath = selected !== undefined && isReservedMockPath(selected.match);
  const reqxmlMatch = selected !== undefined && isReqxmlMockPath(selected.match);
  const bodyMatches = useMemo(() => selected === undefined ? [] : findMockBodyMatches(bodyDraft, bodySearch), [bodyDraft, bodySearch]);
  const activeBodyMatchIndex = bodyMatches.length === 0 ? -1 : Math.min(bodyMatchIndex, bodyMatches.length - 1);
  const activeBodyMatch = bodyMatches[activeBodyMatchIndex];
  const activeBodyMatchLine = activeBodyMatch === undefined ? 0 : bodyDraft.slice(0, activeBodyMatch.start).split("\n").length;

  useEffect(() => {
    if (selected === undefined) return;
    setTestMethod(selected.method === "*" ? "GET" : selected.method);
    setTestPath(selected.match);
    setTestBody(mockTestBodyForRule(selected));
    setTestResult(undefined);
  }, [selected?.id, selected?.method, selected?.match, selected?.reqxmlAction, selected?.reqxmlServiceId]);

  useEffect(() => {
    setBodySearch("");
    setBodyMatchIndex(0);
  }, [selected?.id]);

  useEffect(() => {
    if (selected === undefined) {
      bodySyncRef.current = undefined;
      setBodyDraft("");
      setBodyAutoFormatted(false);
      return;
    }
    if (bodySyncRef.current?.id === selected.id && bodySyncRef.current.body === selected.body) return;
    bodySyncRef.current = { id: selected.id, body: selected.body };
    const nextBody = formatMockBodyForEditing(selected.body);
    setBodyDraft(nextBody);
    setBodyAutoFormatted(nextBody !== selected.body);
  }, [selected?.id, selected?.body]);

  const markDirty = () => {
    dirtyRef.current = true;
    setDirty(true);
    setTestResult(undefined);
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

  const saveDraft = async () => {
    const nextRules = selected === undefined
      ? rules
      : rules.map((rule) => rule.id === selected.id ? { ...rule, body: bodyDraft } : rule);
    const saved = await saveRules(nextRules);
    trackUsage("mock_save", saved ? "success" : "failure");
    if (!saved) return false;
    setRules(nextRules);
    if (selected !== undefined) bodySyncRef.current = { id: selected.id, body: bodyDraft };
    setBodyAutoFormatted(false);
    return true;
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

  const formatBody = () => {
    if (selected === undefined) return;
    if (bodyDraft.trim() === "") return;
    try {
      const formatted = JSON.stringify(JSON.parse(bodyDraft), null, 2);
      bodySyncRef.current = { id: selected.id, body: formatted };
      setBodyDraft(formatted);
      setBodyAutoFormatted(false);
      updateSelected({ body: formatted });
    } catch {
      notifyError("响应体不是有效 JSON", "无法格式化");
    }
  };

  const updateBodyDraft = (value: string) => {
    if (selected === undefined) return;
    bodySyncRef.current = { id: selected.id, body: value };
    setBodyDraft(value);
    setBodyAutoFormatted(false);
    updateSelected({ body: value });
  };

  const selectBodyMatchInEditor = (match: MockBodyMatch) => {
    const editor = bodyEditorRef.current;
    if (editor === null) return;
    editor.setSelectionRange(match.start, match.end);
    scrollTextareaSelectionIntoView(editor, bodyDraft, match.start);
  };

  const updateBodySearch = (value: string) => {
    setBodySearch(value);
    setBodyMatchIndex(0);
    const firstMatch = findMockBodyMatches(bodyDraft, value)[0];
    if (firstMatch !== undefined) selectBodyMatchInEditor(firstMatch);
  };

  const handleBodyEditorKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Tab") return;
    event.preventDefault();
    const editor = event.currentTarget;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    updateBodyDraft(`${bodyDraft.slice(0, start)}  ${bodyDraft.slice(end)}`);
    requestAnimationFrame(() => editor.setSelectionRange(start + 2, start + 2));
  };

  const jumpToBodyMatch = (nextIndex: number) => {
    if (selected === undefined || bodyMatches.length === 0) return;
    const normalizedIndex = (nextIndex + bodyMatches.length) % bodyMatches.length;
    const match = bodyMatches[normalizedIndex];
    const editor = bodyEditorRef.current;
    if (match === undefined || editor === null) return;
    setBodyMatchIndex(normalizedIndex);
    editor.focus();
    selectBodyMatchInEditor(match);
  };

  const testRule = async () => {
    if (selected === undefined) return;
    if ((dirty || dirtyRef.current) && !await saveDraft()) return;
    if (isReservedMockPath(testPath)) {
      trackUsage("mock_test", "failure");
      notifyError("该路径由 Local Forwarder 内置接口占用，无法作为 Mock", "测试路径无效");
      return;
    }
    setTesting(true);
    setTestResult(undefined);
    try {
      const result = await onTestMock({ method: testMethod, path: testPath, ...(testBody === "" ? {} : { body: testBody }) });
      setTestResult(result);
      trackUsage("mock_test", result.ok ? "success" : "failure");
      if (!result.ok) notifyError(result.error ?? "测试请求失败", "Mock 测试失败");
      else if (!result.hitMock) notify({ kind: "warning", message: "请求没有命中 Mock，返回的是后续转发结果" });
    } catch (error) {
      trackUsage("mock_test", "failure");
      notifyError(error, "Mock 测试失败");
    } finally {
      setTesting(false);
    }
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
            const ruleJsonValid = rule.body === "" || isJsonText(rule.body);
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
        <div className="lf-mock-panel-foot"><span className={`lf-status-dot ${status.state === "running" ? "running" : "stopped"}`} />{status.state === "running" ? `监听中 · ${config.server.bindHost}:${config.server.port}` : "代理未运行，规则可保存但不能测试"}</div>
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
            <div className="lf-mock-body-head"><div><strong>请求入参</strong><span>每行一个参数 · {formatBytes(utf8ByteLength(selected.requestParams ?? ""))}</span></div><div><span>用于保存和规则测试</span><button className="lf-text-button" type="button" disabled={(selected.requestParams ?? "").trim() === ""} onClick={() => updateSelected({ requestParams: formatMockRequestParams(selected.requestParams) })}>格式化</button></div></div>
            <textarea aria-label="Mock 请求入参" className="lf-mock-request-input" placeholder={reqxmlMatch ? "例如 action=187&usercode=10076892" : "请求体（可选）"} value={selected.requestParams ?? ""} spellCheck={false} onChange={(event) => updateSelected({ requestParams: event.target.value })} />
            <p className="lf-mock-inline-hint">{reqxmlMatch ? "action / serviceId 会自动从请求入参中提取并用于匹配；全部不填表示匹配 /reqxml。" : "请求入参用于保存和规则测试。"}</p>
            {utf8ByteLength(selected.requestParams ?? "") > MAX_MOCK_REQUEST_PARAMS_BYTES && <p className="lf-mock-inline-warning">请求参数超过 16 KB，保存会被拒绝。</p>}

            <div className="lf-mock-section-label"><span>返回响应</span><small>命中后直接返回本地数据</small></div>
            <div className="lf-mock-response-grid">
              <NumberInput label="状态码" min={100} max={599} value={selected.status} onCommit={(statusCode) => updateSelected({ status: statusCode })} />
              <NumberInput label="延迟" min={0} max={MAX_MOCK_DELAY_MS} value={selected.delayMs} suffix="ms" onCommit={(delayMs) => updateSelected({ delayMs })} />
              <label className="lf-mock-field lf-mock-content-type"><span>Content-Type</span><input className="lf-mono" value={contentTypeFor(selected)} onChange={(event) => setContentType(event.target.value)} /></label>
            </div>

            <div className="lf-mock-body-head"><div><strong>响应体</strong><span className={jsonValid ? "valid" : "invalid"}>{bodyDraft === "" ? "空响应" : jsonValid ? "JSON 有效" : "JSON 格式错误"}</span>{bodyAutoFormatted && <span className="auto">已自动美化显示</span>}</div><div><span>{formatBytes(utf8ByteLength(selected.body))}</span><button className="lf-text-button" type="button" disabled={!jsonValid} onClick={formatBody}>格式化</button></div></div>
            <div className="lf-mock-body-search">
              <WorkspaceIcon name="search" className="lf-icon lf-icon-sm" />
              <input aria-label="搜索响应体" placeholder="搜索字段值" value={bodySearch} onChange={(event) => updateBodySearch(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); jumpToBodyMatch(activeBodyMatchIndex + (event.shiftKey ? -1 : 1)); } }} />
              <span className={bodySearch.trim() !== "" && bodyMatches.length === 0 ? "empty" : ""}>{bodySearch.trim() === "" ? "查找字段值" : bodyMatches.length === 0 ? "无匹配" : `${activeBodyMatchLine} 行 · ${activeBodyMatchIndex + 1}/${bodyMatches.length}`}</span>
              <button type="button" aria-label="上一个响应体匹配" disabled={bodyMatches.length === 0} onClick={() => jumpToBodyMatch(activeBodyMatchIndex - 1)}>↑</button>
              <button type="button" aria-label="下一个响应体匹配" disabled={bodyMatches.length === 0} onClick={() => jumpToBodyMatch(activeBodyMatchIndex + 1)}>↓</button>
            </div>
            <textarea ref={bodyEditorRef} className="lf-mock-body-editor" aria-label="Mock 响应体" spellCheck={false} value={bodyDraft} onChange={(event) => updateBodyDraft(event.target.value)} onKeyDown={handleBodyEditorKeyDown} />
            {utf8ByteLength(bodyDraft) > MAX_MOCK_RESPONSE_BODY_BYTES && <p className="lf-mock-inline-warning">响应体超过 256 KB，保存会被拒绝。</p>}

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

      <aside className="lf-mock-side">
        <section className="lf-panel lf-mock-test-card">
          <div className="lf-mock-panel-head"><div><h2>规则测试</h2><span>通过本机代理真实发送</span></div><span className={`lf-status-dot ${status.state === "running" ? "running" : "stopped"}`} /></div>
          <div className="lf-mock-test-form">
            <div className="lf-mock-test-line"><H5Select className="h5-select-test-method" ariaLabel="测试方法" value={testMethod} options={testableMethodSelectOptions} onChange={setTestMethod} /><input aria-label="测试路径" className="lf-mono" value={testPath} onChange={(event) => setTestPath(event.target.value)} /></div>
            <input aria-label="测试请求体" className="lf-mono" placeholder={isReqxmlMockPath(testPath) ? "例如 action=187&serviceId=..." : "请求体（可选）"} value={testBody} onChange={(event) => setTestBody(event.target.value)} />
            <button className="lf-btn primary" type="button" disabled={selected === undefined || testing || status.state !== "running"} onClick={() => void testRule()}>{testing ? "请求中…" : "发送测试"}</button>
          </div>
          {status.state !== "running" && <p className="lf-mock-test-hint">启动当前环境的代理后即可测试。</p>}
          {testResult !== undefined && (testResult.ok ? <div className={`lf-mock-test-result ${testResult.hitMock ? "hit" : "miss"}`}><div className="lf-mock-test-result-head"><div><strong>{testResult.statusCode} {testResult.statusMessage}</strong><span>{testResult.durationMs} ms{testResult.hitMock ? "" : " · 未命中"}</span></div><button className="lf-text-button" type="button" disabled={testResult.body === undefined || testResult.body === ""} onClick={() => onFillJson(testResult.body ?? "")}>JSON 可视化</button></div><pre>{testResult.body?.slice(0, 1200) ?? "无响应体"}</pre></div> : <p className="lf-mock-inline-warning">{testResult.error}</p>)}
        </section>

        <section className="lf-panel lf-mock-hits-card">
          <div className="lf-mock-panel-head"><div><h2>最近命中</h2><span>{selected === undefined ? "全部规则" : selected.name}</span></div><button className="lf-text-button" type="button" onClick={() => onNavigate("activity")}>活动日志</button></div>
          {recentHits.length === 0 ? <div className="lf-mock-hits-empty">暂无命中记录。请求经过当前代理并命中规则后会显示在这里。</div> : <div className="lf-mock-hit-list">{recentHits.map((entry, index) => <button className="lf-mock-hit-row" type="button" key={`${entry.timestamp}-${index}`} title="在活动中定位这条记录" aria-label={`在活动中定位 ${formatClock(entry.timestamp)} ${entry.requestPath ?? entry.message}`} onClick={() => onFocusLog(entry)}><time>{formatClock(entry.timestamp)}</time><span className={methodClass(mockRequestMethodForLog(entry))}>{mockRequestMethodForLog(entry)}</span><code>{entry.requestPath}</code><span className="lf-mock-hit-tail"><b>{entry.statusCode}</b><span aria-hidden="true">›</span></span></button>)}</div>}
        </section>

        <section className="lf-mock-tip"><span className="lf-mock-tip-icon"><WorkspaceIcon name="history" /></span><div><strong>从真实响应开始</strong><p>在活动日志中选择带应答的请求，点击“保存为 Mock”即可保留状态码和响应体。</p><button type="button" onClick={() => onNavigate("activity")}>打开活动日志 →</button></div></section>
      </aside>
    </div>
    {copyDialogOpen && <CopyMockDialog sourceName={instanceName} ruleCount={rules.length} instances={otherInstances} onClose={closeCopyDialog} onCopy={copyRulesToEnvironments} />}
    {newMockRule !== undefined && <QuickMockDialog key={newMockRule.id} initialRule={newMockRule} onClose={() => setNewMockRule(undefined)} onSave={async (rule) => saveNewMockRule(rule)} />}
  </section>;
}
