import { useMemo, useState } from "react";
import type { LogEntry } from "../../shared/contracts";
import { parseLogRequestLabel, parseLogRequestParams } from "../../shared/log-details";
import type { LogKeyValue } from "../../shared/log-details";
import { ALL_LOG_TYPES, getLogTypeOptions, matchesLogType } from "../../shared/log-types";
import { canCreateMockRuleFromLogEntry } from "../../shared/mock-rules";
import { logLevelLabels } from "../labels";
import {
  getLogTypeStorage,
  persistLogRequestView,
  readLogRequestView,
  readLogType,
  writeLogType,
} from "../log-type-preference";
import type { LogRequestView } from "../log-type-preference";
import type { LogTypeStorage } from "../log-type-preference";
import { H5Select } from "./H5Select";

const LOG_LEVEL_OPTIONS = [
  { value: "all", label: "全部级别" },
  { value: "info", label: logLevelLabels.info },
  { value: "warn", label: logLevelLabels.warn },
  { value: "error", label: logLevelLabels.error },
] as const;

export function createLogClearHandler(
  onClear: () => Promise<boolean>,
  callbacks: { onCleared: () => void; onBusyChange: (isBusy: boolean) => void },
): () => Promise<boolean> {
  let isBusy = false;
  return async () => {
    if (isBusy) return false;
    isBusy = true;
    callbacks.onBusyChange(true);
    try {
      if (await onClear()) {
        callbacks.onCleared();
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      isBusy = false;
      callbacks.onBusyChange(false);
    }
  };
}

function LogKeyValueRows({ entries }: { entries: LogKeyValue[] }) {
  if (entries.length === 0) return <p className="log-detail-empty-value">无</p>;
  return <div className="log-detail-key-values">{entries.map((entry, index) => <div className="log-detail-key-value" key={`${entry.key}-${index}`}><span className="log-detail-key">{entry.key}</span><span className="log-detail-separator">:</span><span className="log-detail-value">{entry.value}</span></div>)}</div>;
}

function ParsedRequestDetails({ raw }: { raw: string }) {
  const parsed = parseLogRequestParams(raw);
  return <div className="log-detail-parsed">
    <div className="log-detail-section"><h4 className="log-detail-section-title">method</h4><p className="log-detail-scalar">{parsed.method || "无"}</p></div>
    <div className="log-detail-section"><h4 className="log-detail-section-title">path</h4><p className="log-detail-scalar">{parsed.path || "无"}</p></div>
    <div className="log-detail-section"><h4 className="log-detail-section-title">query</h4><LogKeyValueRows entries={parsed.query} /></div>
    <div className="log-detail-section"><h4 className="log-detail-section-title">body</h4><LogKeyValueRows entries={parsed.body} /></div>
    <div className="log-detail-section"><h4 className="log-detail-section-title">rawBody</h4><pre className="log-detail-body">{parsed.rawBody ?? "无"}</pre></div>
  </div>;
}

export function isSameLogEntry(entry: LogEntry, selected?: LogEntry): boolean {
  return selected !== undefined && (
    entry === selected || (
      entry.timestamp === selected.timestamp &&
      entry.level === selected.level &&
      entry.message === selected.message
    )
  );
}

const REQUEST_METHOD_PREFIX = /^[A-Z][A-Z0-9-]*\s+(?=\/|https?:\/\/)/;

function stripRequestMethod(message: string): string {
  return message.replace(REQUEST_METHOD_PREFIX, "");
}

export function LogRowLabel({ message, requestParams, hideMethod = false }: { message: string; requestParams?: string; hideMethod?: boolean }) {
  const label = parseLogRequestLabel(message, requestParams);
  if (label === null) return <>{hideMethod ? stripRequestMethod(message) : message}</>;
  return <>{`${label.path}/`}<span className="log-request-action">{label.action}</span>{label.serviceId === undefined ? null : `/${label.serviceId}`}</>;
}

export function resolveLogTypeSelection(selectedType: string, options: readonly string[]): string {
  return selectedType === ALL_LOG_TYPES || options.includes(selectedType) ? selectedType : ALL_LOG_TYPES;
}

export function persistLogTypeSelection(
  nextType: string,
  storage: LogTypeStorage | undefined,
  setLogType: (nextType: string) => void,
): void {
  setLogType(nextType);
  writeLogType(storage, nextType);
}

export function filterLogEntries(logs: LogEntry[], selectedType: string, level: string, query: string): LogEntry[] {
  const normalizedQuery = query.toLowerCase();
  return logs.filter((entry) => {
    const searchable = [entry.message, entry.requestParams ?? "", entry.responseData ?? ""].join("\n").toLowerCase();
    return matchesLogType(entry, selectedType)
      && (level === "all" || entry.level === level)
      && searchable.includes(normalizedQuery);
  }).slice(-200).reverse();
}

export function LogPanel({
  logs,
  onClear,
  onFillJson,
  selected,
  onSelect,
  onQuickMock,
}: {
  logs: LogEntry[];
  onClear: () => Promise<boolean>;
  onFillJson: (text: string) => void;
  selected?: LogEntry;
  onSelect: (entry: LogEntry | undefined) => void;
  onQuickMock?: (entry: LogEntry) => void;
}) {
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState("all");
  const logTypeStorage = useMemo(() => getLogTypeStorage(), []);
  const [logType, setLogType] = useState(() => readLogType(logTypeStorage));
  const [requestView, setRequestViewState] = useState<LogRequestView>(() => readLogRequestView(logTypeStorage));
  const setRequestView = (nextView: LogRequestView) => persistLogRequestView(nextView, logTypeStorage, setRequestViewState);
  const [isClearing, setIsClearing] = useState(false);
  const logTypeOptions = useMemo(() => getLogTypeOptions(logs), [logs]);
  const logTypeSelectOptions = useMemo(() => [
    { value: ALL_LOG_TYPES, label: "全部" },
    ...logTypeOptions.map((option) => ({ value: option, label: option })),
  ], [logTypeOptions]);
  const selectedLogType = resolveLogTypeSelection(logType, logTypeOptions);
  const visible = useMemo(() => filterLogEntries(logs, selectedLogType, level, query), [logs, selectedLogType, level, query]);
  const clearLogs = useMemo(() => createLogClearHandler(onClear, {
    onCleared: () => onSelect(undefined),
    onBusyChange: setIsClearing,
  }), [onClear, onSelect]);
  return <section className="panel log-panel"><div className="log-toolbar"><span className="log-count">{visible.length} 条记录</span><div className="log-toolbar-actions"><div className="filters"><H5Select className="h5-select-log-type" ariaLabel="日志类型" value={selectedLogType} options={logTypeSelectOptions} onChange={(nextType) => persistLogTypeSelection(nextType, logTypeStorage, setLogType)} /><H5Select className="h5-select-log-level" ariaLabel="日志级别" value={level} options={LOG_LEVEL_OPTIONS} onChange={setLevel} /><input aria-label="筛选日志" placeholder="筛选" value={query} onChange={(event) => setQuery(event.target.value)} /></div><button type="button" className="secondary-button log-clear-button" disabled={logs.length === 0 || isClearing} onClick={() => void clearLogs()}>清空日志</button></div></div><div className="log-workspace"><div className="log-list">{visible.length === 0 ? <p className="empty">暂无日志。</p> : visible.map((entry, index) => <button className={`log-row${isSameLogEntry(entry, selected) ? " selected" : ""}`} aria-current={isSameLogEntry(entry, selected) ? "true" : undefined} type="button" key={`${entry.timestamp}-${index}`} onClick={() => onSelect(entry)}><time>{new Date(entry.timestamp).toLocaleTimeString(undefined, { hour12: false })}</time><span className={`log-level ${entry.level}`}>{logLevelLabels[entry.level]}</span><span className="log-message"><LogRowLabel message={entry.message} requestParams={entry.requestParams} /></span></button>)}</div><section className="log-detail" aria-label="日志详情">{selected ? <><div className="log-detail-heading"><strong>日志详情</strong><div className="log-detail-heading-actions">{onQuickMock !== undefined && canCreateMockRuleFromLogEntry(selected) && <button type="button" className="secondary-button log-detail-response-button" onClick={() => onQuickMock(selected)}>快速 Mock</button>}<button type="button" className="log-detail-close" aria-label="关闭日志详情" onClick={() => onSelect(undefined)}>×</button></div></div><dl className="log-detail-list"><div className="log-detail-section"><div className="log-detail-section-heading"><dt className="log-detail-section-title">请求参数</dt><div className="log-detail-tabs" role="tablist" aria-label="请求参数视图"><button type="button" role="tab" aria-selected={requestView === "source"} className={requestView === "source" ? "active" : ""} onClick={() => setRequestView("source")}>源码</button><button type="button" role="tab" aria-selected={requestView === "parsed"} className={requestView === "parsed" ? "active" : ""} onClick={() => setRequestView("parsed")}>解析结果</button></div></div><dd>{requestView === "source" ? <pre className="log-detail-body">{selected.requestParams ?? "无"}</pre> : <ParsedRequestDetails raw={selected.requestParams ?? ""} />}</dd></div><div className="log-detail-section"><div className="log-detail-section-heading"><dt className="log-detail-section-title">应答数据</dt>{typeof selected.responseData === "string" && selected.responseData.length > 0 && <button type="button" className="secondary-button log-detail-response-button" onClick={() => onFillJson(selected.responseData!)}>回填到 JSON 可视化</button>}</div><dd><pre className="log-detail-body">{selected.responseData ?? "无"}</pre></dd></div></dl></> : <p className="log-detail-empty">选择一条日志查看详情。</p>}</section></div></section>;
}
