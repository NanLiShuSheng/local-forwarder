import { useEffect, useMemo, useRef, useState } from "react";
import type { LogEntry } from "../../shared/contracts";
import { parseLogRequestLabel, parseLogRequestParams, type LogKeyValue } from "../../shared/log-details";
import { canCreateMockRuleFromLogEntry } from "../../shared/mock-rules";
import { WorkspaceIcon } from "./WorkspaceChrome";

export interface ActivityDetailDialogProps {
  entry?: LogEntry;
  entries?: readonly LogEntry[];
  onClose: () => void;
  onNavigate?: (entry: LogEntry) => void;
  onFillJson: (text: string) => void;
  onQuickMock?: (entry: LogEntry) => void;
}

export interface ActivityDetailNavigation {
  previous?: LogEntry;
  next?: LogEntry;
  index: number;
  total: number;
}

type PayloadView = "source" | "parsed";

function isSameDetailEntry(left: LogEntry, right: LogEntry): boolean {
  return left === right || (
    left.timestamp === right.timestamp &&
    left.level === right.level &&
    left.message === right.message &&
    left.requestPath === right.requestPath &&
    left.statusCode === right.statusCode &&
    left.durationMs === right.durationMs &&
    left.mockRuleId === right.mockRuleId
  );
}

export function resolveActivityDetailNavigation(entries: readonly LogEntry[] | undefined, entry: LogEntry): ActivityDetailNavigation {
  const ordered = entries === undefined || entries.length === 0 ? [entry] : entries;
  const index = ordered.findIndex((candidate) => isSameDetailEntry(candidate, entry));
  if (index < 0) return { index: 0, total: ordered.length };
  return {
    previous: index > 0 ? ordered[index - 1] : undefined,
    next: index < ordered.length - 1 ? ordered[index + 1] : undefined,
    index,
    total: ordered.length,
  };
}

function lastParamValue(entries: readonly LogKeyValue[], key: string): string | undefined {
  const normalized = key.toLocaleLowerCase();
  let found: string | undefined;
  for (const entry of entries) {
    if (entry.key.toLocaleLowerCase() === normalized) found = entry.value;
  }
  return found;
}

function formatJsonOrText(text: string): string {
  if (text.trim() === "") return "";
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

async function writeClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {}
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

function KeyValueRows({ entries }: { entries: readonly LogKeyValue[] }) {
  if (entries.length === 0) return <p className="lf-activity-detail-empty-value">无</p>;
  return <div className="lf-activity-detail-key-values">{entries.map((entry, index) => <div className="lf-activity-detail-key-value" key={`${entry.key}-${index}`}><span>{entry.key}</span><b>:</b><strong>{entry.value}</strong></div>)}</div>;
}

function ParsedRequestDetails({ raw }: { raw: string }) {
  const parsed = parseLogRequestParams(raw);
  return <div className="lf-activity-detail-parsed">
    <div><h4>method</h4><p>{parsed.method || "无"}</p></div>
    <div><h4>path</h4><p>{parsed.path || "无"}</p></div>
    <div><h4>query</h4><KeyValueRows entries={parsed.query} /></div>
    <div><h4>body</h4><KeyValueRows entries={parsed.body} /></div>
    <div><h4>rawBody</h4><pre>{parsed.rawBody ?? "无"}</pre></div>
  </div>;
}

export function ActivityDetailDialog({ entry, entries, onClose, onNavigate, onFillJson, onQuickMock }: ActivityDetailDialogProps) {
  const [requestView, setRequestView] = useState<PayloadView>("source");
  const [responseView, setResponseView] = useState<PayloadView>("source");
  const [maximized, setMaximized] = useState(false);
  const [copied, setCopied] = useState<string>();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCloseRef.current();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      previousFocusRef.current?.focus();
    };
  }, []);

  useEffect(() => {
    setRequestView("source");
    setResponseView("source");
    setCopied(undefined);
  }, [entry]);

  const parsedRequest = useMemo(() => parseLogRequestParams(entry?.requestParams ?? entry?.message ?? ""), [entry]);
  const requestLabel = useMemo(() => entry === undefined ? null : parseLogRequestLabel(entry.message, entry.requestParams), [entry]);
  if (entry === undefined) return null;
  const navigation = resolveActivityDetailNavigation(entries, entry);

  const requestEntries = [...parsedRequest.query, ...parsedRequest.body];
  const action = requestLabel?.action ?? lastParamValue(requestEntries, "action") ?? "—";
  const serviceId = requestLabel?.serviceId ?? lastParamValue(requestEntries, "serviceId") ?? "—";
  const requestText = entry.requestParams !== undefined && entry.requestParams.trim() !== "" ? entry.requestParams : entry.message;
  const responseText = entry.responseData ?? "";
  const formattedResponse = formatJsonOrText(responseText);
  const title = requestLabel === null
    ? entry.requestPath ?? (parsedRequest.method === "" ? entry.message : parsedRequest.path)
    : `/${requestLabel.path}/${requestLabel.action}${requestLabel.serviceId === undefined ? "" : `/${requestLabel.serviceId}`}`;
  const time = new Date(entry.timestamp).toLocaleString("zh-CN", { hour12: false });
  const statusClass = entry.statusCode !== undefined && entry.statusCode >= 400 ? "error" : "success";
  const requestBytes = new TextEncoder().encode(requestText).length;
  const responseBytes = new TextEncoder().encode(responseText).length;

  const copy = async (target: string, text: string) => {
    try {
      await writeClipboard(text);
      setCopied(target);
      window.setTimeout(() => setCopied((current) => current === target ? undefined : current), 1600);
    } catch {
      setCopied(undefined);
    }
  };

  return <div className="lf-activity-detail-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className={`lf-activity-detail-dialog ${maximized ? "maximized" : ""}`} role="dialog" aria-modal="true" aria-labelledby="lf-activity-detail-title">
      <header className="lf-activity-detail-head">
        <div className="lf-activity-detail-head-row">
          <div className="lf-activity-detail-icon"><WorkspaceIcon name="activity" /></div>
          <div className="lf-activity-detail-heading">
            <div className="lf-activity-detail-kicker"><span>请求详情</span>{parsedRequest.method !== "" && <span className="lf-activity-detail-method">{parsedRequest.method}</span>}{action !== "—" && <span className="lf-activity-detail-action">Action {action}</span>}</div>
            <h2 id="lf-activity-detail-title" title={title}>{title}</h2>
            <p><span>{time}</span><span>·</span><span>{entry.protocol?.toUpperCase() ?? "本地请求"}</span>{entry.requestType !== undefined && <><span>·</span><span>{entry.requestType.toUpperCase()}</span></>}</p>
          </div>
          <div className="lf-activity-detail-head-actions">
            <span className={`lf-activity-detail-status ${statusClass}`}><span className="lf-status-dot running" />{entry.statusCode === undefined ? "无状态码" : `${entry.statusCode} ${entry.statusCode < 400 ? "OK" : "ERROR"}`}</span>
            <span className="lf-activity-detail-duration">{entry.durationMs === undefined ? "—" : `${entry.durationMs} ms`}</span>
            <button className="lf-btn" type="button" onClick={() => setMaximized((current) => !current)}>{maximized ? "退出全屏" : "全屏"}</button>
            <button className="lf-btn primary" type="button" onClick={() => void copy("all", `请求参数\n${requestText}\n\n应答数据\n${responseText}`)}>{copied === "all" ? "已复制" : "复制全部"}</button>
            <button ref={closeButtonRef} className="lf-activity-detail-close" type="button" aria-label="关闭请求详情" onClick={onClose}>×</button>
          </div>
        </div>
        <div className="lf-activity-detail-facts">
          <span><i>Action</i><b>{action}</b></span>
          <span><i>serviceId</i><b>{serviceId}</b></span>
          <span><i>状态</i><b>{entry.statusCode ?? "—"}</b></span>
          <span><i>耗时</i><b>{entry.durationMs === undefined ? "—" : `${entry.durationMs} ms`}</b></span>
        </div>
      </header>

      <div className="lf-activity-detail-body">
        <section className="lf-activity-detail-panel">
          <header className="lf-activity-detail-panel-head">
            <div><strong>请求参数</strong><span>{requestBytes.toLocaleString("zh-CN")} B</span></div>
            <div className="lf-activity-detail-panel-actions"><div className="lf-tabs" role="tablist" aria-label="请求参数视图"><button type="button" role="tab" aria-selected={requestView === "source"} className={requestView === "source" ? "active" : ""} onClick={() => setRequestView("source")}>源码</button><button type="button" role="tab" aria-selected={requestView === "parsed"} className={requestView === "parsed" ? "active" : ""} onClick={() => setRequestView("parsed")}>解析结果</button></div><button className="lf-text-button" type="button" onClick={() => void copy("request", requestText)}>{copied === "request" ? "已复制" : "复制"}</button></div>
          </header>
          <div className="lf-activity-detail-code">
            {requestView === "source" ? <pre>{requestText || "无请求参数"}</pre> : <ParsedRequestDetails raw={requestText} />}
          </div>
        </section>

        <section className="lf-activity-detail-panel">
          <header className="lf-activity-detail-panel-head">
            <div><strong>应答数据</strong><span>{responseBytes.toLocaleString("zh-CN")} B</span></div>
            <div className="lf-activity-detail-panel-actions"><div className="lf-tabs" role="tablist" aria-label="应答数据视图"><button type="button" role="tab" aria-selected={responseView === "source"} className={responseView === "source" ? "active" : ""} onClick={() => setResponseView("source")}>原始应答</button><button type="button" role="tab" aria-selected={responseView === "parsed"} className={responseView === "parsed" ? "active" : ""} onClick={() => setResponseView("parsed")}>格式化</button></div><button className="lf-text-button" type="button" onClick={() => void copy("response", responseText)}>{copied === "response" ? "已复制" : "复制"}</button></div>
          </header>
          <div className="lf-activity-detail-code">
            <pre>{responseText === "" ? "无应答数据" : responseView === "source" ? responseText : formattedResponse}</pre>
          </div>
        </section>
      </div>

      <footer className="lf-activity-detail-foot">{onNavigate !== undefined && navigation.total > 1 && <div className="lf-activity-detail-nav"><button className="lf-text-button" type="button" disabled={navigation.previous === undefined} onClick={() => { if (navigation.previous !== undefined) onNavigate(navigation.previous); }}>← 上一条</button><span className="lf-mono">{navigation.index + 1} / {navigation.total}</span><button className="lf-text-button" type="button" disabled={navigation.next === undefined} onClick={() => { if (navigation.next !== undefined) onNavigate(navigation.next); }}>下一条 →</button></div>}<span>Esc 关闭</span><span>·</span><span>内容可独立滚动与选择</span><span className="lf-activity-detail-foot-spacer" /><span className="lf-mono">{entry.mockRuleName === undefined ? `日志 ${entry.level.toUpperCase()}` : `命中 ${entry.mockRuleName}`}</span>{responseText !== "" && <button className="lf-text-button" type="button" onClick={() => { onClose(); onFillJson(responseText); }}>JSON 可视化 ↗</button>}{onQuickMock !== undefined && canCreateMockRuleFromLogEntry(entry) && <button className="lf-text-button" type="button" onClick={() => { onClose(); onQuickMock(entry); }}>快速 Mock ↗</button>}</footer>
    </section>
  </div>;
}
