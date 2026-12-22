import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { AppConfig, LocalServerConnection, LocalServerLanAddress, LocalServiceStatus, LogEntry } from "../../shared/contracts";
import { localServerLogToActivityEntry } from "../../shared/local-server-log";
import { canCreateMockRuleFromLogEntry } from "../../shared/mock-rules";
import { trackUsage } from "../usage-tracking";
import { ActivityDetailDialog } from "./ActivityDetailDialog";
import { LogRowLabel } from "./LogPanel";
import { WorkspacePageHeader } from "./WorkspacePages";
import { WorkspaceIcon } from "./WorkspaceChrome";
import { useToast } from "./ToastProvider";

interface LocalServicePageProps {
  config: AppConfig;
  active: boolean;
  onSave: (config: AppConfig) => Promise<boolean>;
  onFillJson: (text: string) => void;
  onQuickMock?: (entry: LogEntry) => void;
}

type LocalServiceBusy = "start" | "stop" | "directory" | "disconnect" | "clear";
type SaveState = "idle" | "saving" | "saved" | "error";
type LogFilter = "all" | "request" | "error";

const LOG_FILTERS: Array<{ value: LogFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "request", label: "请求" },
  { value: "error", label: "错误" },
];

interface LocalServerAccessUrl extends LocalServerLanAddress {
  url: string;
  scopeLabel: string;
}

function formatClock(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleTimeString("zh-CN", { hour12: false });
}

function formatDuration(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "—";
  if (value < 1000) return `${Math.max(0, Math.round(value))} ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)} s`;
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.floor((value % 60_000) / 1000);
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

function formatBytes(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "—";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function protocolLabel(protocol: LocalServerConnection["protocol"]): string {
  if (protocol === "http") return "HTTP";
  if (protocol === "tcp") return "TZT";
  return "待识别";
}

function connectionStateLabel(state: LocalServerConnection["state"]): string {
  if (state === "active") return "在线";
  if (state === "connecting") return "连接中";
  if (state === "error") return "异常";
  return "断开";
}

function hasResponseData(entry: LogEntry): boolean {
  return entry.responseData !== undefined && entry.responseData !== "";
}

function isMockLog(entry: LogEntry): boolean {
  return entry.mockRuleId !== undefined || entry.mockRuleName !== undefined;
}

function levelClass(level: LogEntry["level"]): string {
  if (level === "error") return "error";
  if (level === "warn") return "warn";
  if (level === "debug") return "idle";
  return "info";
}

function matchesLogFilter(entry: LogEntry, filter: LogFilter): boolean {
  if (filter === "all") return true;
  if (filter === "request") return entry.requestPath !== undefined || entry.message.includes("请求");
  return entry.level === "error" || entry.level === "warn";
}

export function LocalServicePage({ config, active, onSave, onFillJson, onQuickMock }: LocalServicePageProps) {
  const { notify, notifyError } = useToast();
  const [enabled, setEnabled] = useState(config.localService?.enabled ?? false);
  const [encryptionDirectory, setEncryptionDirectory] = useState(config.localService?.encryptionDirectory ?? "");
  const [routeAddress, setRouteAddress] = useState(config.localService?.routeAddress ?? "");
  const [status, setStatus] = useState<LocalServiceStatus>();
  const [busy, setBusy] = useState<LocalServiceBusy>();
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [logFilter, setLogFilter] = useState<LogFilter>("all");
  const [logQuery, setLogQuery] = useState("");
  const [detailEntry, setDetailEntry] = useState<LogEntry>();
  const configRef = useRef(config);
  const enabledRef = useRef(enabled);
  const dirtyRef = useRef(false);
  const initializedRef = useRef(false);
  const saveRevisionRef = useRef(0);

  configRef.current = config;
  enabledRef.current = enabled;

  useEffect(() => {
    if (initializedRef.current || dirtyRef.current) return;
    setEnabled(config.localService?.enabled ?? false);
    setEncryptionDirectory(config.localService?.encryptionDirectory ?? "");
    setRouteAddress(config.localService?.routeAddress ?? "");
    initializedRef.current = true;
  }, [config.localService]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const refresh = async (): Promise<void> => {
      try {
        const next = await window.forwarder.getLocalServiceStatus();
        if (!cancelled) setStatus(next);
      } catch {
        // 轮询失败时保留上一次快照，下一次轮询继续尝试。
      }
    };
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 1200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [active]);

  const server = status?.server;
  const running = server?.state === "running";
  const connections = server?.connections ?? [];
  const logs = server?.logs ?? [];
  const accessUrls = useMemo<LocalServerAccessUrl[]>(() => {
    const port = server?.port ?? 7778;
    const interfaces = server?.lanInterfaces ?? (server?.lanAddresses ?? []).map((address) => ({
      address,
      interfaceName: "",
      scope: "local" as const,
    }));
    return interfaces.map((entry) => ({
      ...entry,
      url: `http://${entry.address}:${port}/DownLoad/`,
      scopeLabel: entry.scope === "wifi" ? "WiFi 网卡" : "本地网卡",
    }));
  }, [server?.lanAddresses, server?.lanInterfaces, server?.port]);
  const activityLogs = useMemo(() => logs.slice().reverse().map(localServerLogToActivityEntry), [logs]);
  const filteredLogs = useMemo(() => {
    const needle = logQuery.trim().toLowerCase();
    return activityLogs.filter((entry) => {
      if (!matchesLogFilter(entry, logFilter)) return false;
      if (needle === "") return true;
      const searchable = [entry.message, entry.requestPath ?? "", entry.requestParams ?? "", entry.responseData ?? ""].join("\n").toLowerCase();
      return searchable.includes(needle);
    });
  }, [activityLogs, logFilter, logQuery]);

  // TZT 应答会合并回原请求；详情提前打开时同步最新应答，避免一直显示“无应答数据”。
  useEffect(() => {
    if (detailEntry === undefined) return;
    const current = activityLogs.find((entry) => entry.timestamp === detailEntry.timestamp && entry.message === detailEntry.message);
    if (current === undefined) return;
    if (current.level === detailEntry.level
      && current.statusCode === detailEntry.statusCode
      && current.durationMs === detailEntry.durationMs
      && current.requestParams === detailEntry.requestParams
      && current.responseData === detailEntry.responseData) return;
    setDetailEntry(current);
  }, [activityLogs, detailEntry]);

  const saveInputs = async (): Promise<void> => {
    const revision = ++saveRevisionRef.current;
    setSaveState("saving");
    const nextConfig: AppConfig = {
      ...configRef.current,
      localService: {
        enabled: enabledRef.current,
        encryptionDirectory: encryptionDirectory.trim(),
        routeAddress: routeAddress.trim(),
      },
    };
    try {
      const saved = await onSave(nextConfig);
      if (revision !== saveRevisionRef.current) return;
      if (!saved) {
        setSaveState("error");
        trackUsage("local_service_save", "failure");
        return;
      }
      dirtyRef.current = false;
      setSaveState("saved");
      trackUsage("local_service_save", "success");
      setStatus(await window.forwarder.getLocalServiceStatus());
    } catch (cause) {
      if (revision !== saveRevisionRef.current) return;
      setSaveState("error");
      trackUsage("local_service_save", "failure");
      notifyError(cause, "保存本地服务器配置失败");
    }
  };

  useEffect(() => {
    if (!initializedRef.current || !dirtyRef.current) return;
    const timer = window.setTimeout(() => { void saveInputs(); }, 700);
    return () => window.clearTimeout(timer);
    // saveInputs 读取最新 ref，不需要把整个 config 对象加入依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [encryptionDirectory, routeAddress]);

  const updateDirectory = (value: string): void => {
    dirtyRef.current = true;
    setSaveState("idle");
    setEncryptionDirectory(value);
  };

  const updateRouteAddress = (value: string): void => {
    dirtyRef.current = true;
    setSaveState("idle");
    setRouteAddress(value);
  };

  const toggleServer = async (): Promise<void> => {
    if (busy !== undefined) return;
    const nextEnabled = !enabledRef.current;
    setBusy(nextEnabled ? "start" : "stop");
    setEnabled(nextEnabled);
    enabledRef.current = nextEnabled;
    setSaveState("saving");
    const nextConfig: AppConfig = {
      ...configRef.current,
      localService: {
        enabled: nextEnabled,
        encryptionDirectory: encryptionDirectory.trim(),
        routeAddress: routeAddress.trim(),
      },
    };
    try {
      const saved = await onSave(nextConfig);
      if (!saved) {
        setEnabled(!nextEnabled);
        enabledRef.current = !nextEnabled;
        setSaveState("error");
        return;
      }
      dirtyRef.current = false;
      const next = nextEnabled
        ? await window.forwarder.startLocalService()
        : await window.forwarder.stopLocalService();
      setStatus(next);
      setSaveState("saved");
      if (nextEnabled) {
        const ok = next.server?.state === "running";
        trackUsage("local_service_start", ok ? "success" : "failure");
        if (ok) notify({ kind: "success", message: "本地服务器已启动，可使用局域网地址访问" });
        else {
          setEnabled(false);
          enabledRef.current = false;
          await onSave({ ...nextConfig, localService: { ...nextConfig.localService!, enabled: false } }).catch(() => undefined);
          notifyError(next.server?.error ?? "本地服务器启动失败", "本地服务器启动失败");
        }
      } else {
        trackUsage("local_service_stop", "success");
        notify({ kind: "success", message: "本地服务器已停止" });
      }
    } catch (cause) {
      setEnabled(!nextEnabled);
      enabledRef.current = !nextEnabled;
      setSaveState("error");
      trackUsage(nextEnabled ? "local_service_start" : "local_service_stop", "failure");
      notifyError(cause, nextEnabled ? "启动本地服务器失败" : "停止本地服务器失败");
    } finally {
      setBusy(undefined);
    }
  };

  const chooseDirectory = async (): Promise<void> => {
    setBusy("directory");
    try {
      const result = await window.forwarder.selectLocalServiceDirectory();
      if (result.canceled) return;
      if (!result.ok || result.path === undefined) {
        notifyError(result.error ?? "选择加密目录失败", "选择加密目录失败");
        return;
      }
      updateDirectory(result.path);
    } catch (cause) {
      notifyError(cause, "选择加密目录失败");
    } finally {
      setBusy(undefined);
    }
  };

  const disconnect = async (id: string): Promise<void> => {
    setBusy("disconnect");
    try {
      setStatus(await window.forwarder.disconnectLocalServiceConnection(id));
      notify({ kind: "success", message: "连接已断开" });
    } catch (cause) {
      notifyError(cause, "断开连接失败");
    } finally {
      setBusy(undefined);
    }
  };

  const clearLogs = async (): Promise<void> => {
    setBusy("clear");
    try {
      setStatus(await window.forwarder.clearLocalServiceLogs());
      setDetailEntry(undefined);
    } catch (cause) {
      notifyError(cause, "清空本地服务器日志失败");
    } finally {
      setBusy(undefined);
    }
  };

  const copyAddress = async (value: string, scopeLabel: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      notify({ kind: "success", message: `${scopeLabel}地址已复制` });
    } catch (cause) {
      notifyError(cause, "复制局域网地址失败");
    }
  };

  const warning = server?.error ?? status?.routeError ?? server?.warning;

  return <section className="lf-view-body local-server-view">
    <WorkspacePageHeader
      eyebrow="Runtime · Local Server"
      title="本地服务器"
      description="手机与电脑连接同一 WiFi 后，通过局域网地址访问；配置自动保存，顶部按钮统一控制服务启停。"
      actions={<button
        className={`lf-btn local-server-power-btn ${enabled ? "danger" : "primary"}`}
        type="button"
        aria-busy={busy === "start" || busy === "stop"}
        aria-label={enabled ? "关闭服务" : "打开服务"}
        title={enabled ? "关闭本地服务器" : "打开本地服务器"}
        disabled={busy !== undefined}
        onClick={() => void toggleServer()}
      >{busy === "start" ? "启动中…" : busy === "stop" ? "停止中…" : enabled ? "关闭服务" : "打开服务"}</button>}
    />

    {warning !== undefined && <div className={`local-server-banner ${server?.state === "error" ? "error" : "warning"}`}><strong>{server?.state === "error" ? "启动失败" : "注意"}</strong><span>{warning}</span></div>}

    <section className="lf-panel local-server-config-panel">
      <div className="local-server-panel-head">
        <div><h2>服务配置</h2><p>H5JY.ini / PSWCode.ini 已内置，只需要配置加密目录和路由地址。</p></div>
        <span className={`local-server-save-state ${saveState}`}>{saveState === "saving" ? "保存中…" : saveState === "saved" ? "配置已保存" : saveState === "error" ? "保存失败" : "自动保存"}</span>
      </div>
      <div className="local-server-config-grid">
        <label className="local-server-field">
          <span>加密目录</span>
          <div className="local-server-input-row">
            <input value={encryptionDirectory} onChange={(event) => updateDirectory(event.target.value)} placeholder="例如 /Users/me/hscomm32/download" spellCheck={false} />
            <button type="button" className="secondary-button" disabled={busy !== undefined} onClick={() => void chooseDirectory()}>{busy === "directory" ? "选择中…" : "选择目录"}</button>
          </div>
          <small>支持 hscomm32 根目录、download、openssl 或 module 子目录。</small>
        </label>
        <label className="local-server-field">
          <span>路由地址</span>
          <div className="local-server-input-row">
            <input value={routeAddress} onChange={(event) => updateRouteAddress(event.target.value)} placeholder="123.103.83.82:6064" spellCheck={false} />
            <span className="local-server-protocol">TCP</span>
          </div>
          <small>登录、校验密码等请求会转发到该地址；未写协议时按 TCP 处理。</small>
        </label>
      </div>
      <div className="local-server-config-note"><span className="lf-status-dot running" /><span>修改配置后会自动保存；服务运行中会自动重启，手机连接会短暂中断。</span></div>
      <div className="local-server-lan-row">
        <span>局域网地址</span>
        {accessUrls.length === 0
          ? <small>未检测到局域网 IPv4 地址；请确认电脑已连接 WiFi。</small>
          : accessUrls.map((entry) => <div className={`local-server-lan-address ${entry.scope}`} key={entry.url} title={`${entry.scopeLabel}${entry.interfaceName === "" ? "" : ` · ${entry.interfaceName}`}：${entry.url}`}>
            <span className={`local-server-lan-badge ${entry.scope}`}>{entry.scopeLabel}</span>
            <code title={entry.url}>{entry.url}</code>
            {entry.interfaceName === "" ? null : <small>{entry.interfaceName}</small>}
            <button type="button" className="lf-text-button" onClick={() => void copyAddress(entry.url, entry.scopeLabel)}>复制</button>
          </div>)}
      </div>
    </section>

    <section className="lf-panel local-server-connections-panel">
      <div className="local-server-panel-head">
        <div><h2>连接列表 <span className="local-server-count">{connections.length}</span></h2><p>连接过的设备会保留在这里；断开后状态显示为“断开”。</p></div>
        <span className="local-server-live"><i />自动刷新</span>
      </div>
      {connections.length === 0
        ? <div className="local-server-empty"><strong>暂无连接记录</strong><span>启动本地服务器后，让手机访问上面的局域网地址。</span></div>
        : <div className="local-server-table-wrap"><table className="local-server-table"><thead><tr><th>设备 IP</th><th>协议</th><th>连接时间</th><th>持续</th><th>流量</th><th>状态</th><th /></tr></thead><tbody>{connections.map((connection) => <tr key={connection.id}>
          <td><code title={`端口 ${connection.remotePort}`}>{connection.remoteAddress}</code></td>
          <td><span className={`local-server-protocol-badge ${connection.protocol}`}>{protocolLabel(connection.protocol)}</span></td>
          <td>{formatClock(connection.connectedAt)}</td>
          <td>{formatDuration(connection.durationMs)}</td>
          <td><span className="local-server-bytes">{formatBytes(connection.bytesIn)} / {formatBytes(connection.bytesOut)}</span></td>
          <td><span className={`local-server-connection-state ${connection.state}`}><i />{connectionStateLabel(connection.state)}</span></td>
          <td className="local-server-row-action">{connection.state === "active" || connection.state === "connecting" ? <button type="button" className="lf-text-button" disabled={busy !== undefined} onClick={() => void disconnect(connection.id)}>断开</button> : <span className="local-server-row-muted">—</span>}</td>
        </tr>)}</tbody></table></div>}
    </section>

    <section className="lf-panel lf-simple-table-panel local-server-logs-panel">
      <div className="local-server-panel-head">
        <div><h2>请求日志 <span className="local-server-live"><i />实时</span></h2><p>与活动页一致：一条记录同时包含请求参数和应答数据；命中 Mock 时会标记 MOCK。</p></div>
        <button type="button" className="lf-text-button" disabled={busy !== undefined || logs.length === 0} onClick={() => void clearLogs()}>清空</button>
      </div>
      <div className="lf-simple-toolbar">
        <label className="lf-search-control"><WorkspaceIcon name="search" className="lf-icon" /><input className="lf-search-input" type="search" aria-label="搜索本地服务器日志" placeholder="搜索路径、Action、IP 或消息" value={logQuery} onChange={(event) => setLogQuery(event.target.value)} /></label>
        <div className="lf-filter-chips">{LOG_FILTERS.map((filter) => <button key={filter.value} className={`lf-chip ${logFilter === filter.value ? "active" : ""}`} type="button" onClick={() => setLogFilter(filter.value)}>{filter.label}</button>)}</div>
        <div className="lf-toolbar-spacer" />
        <span className="lf-faint lf-small">最近 {filteredLogs.length} 条</span>
      </div>
      <div className="lf-table-wrap"><table className="lf-data-table lf-activity-table"><colgroup><col className="lf-act-col-time" /><col className="lf-act-col-level" /><col className="lf-act-col-event" /><col className="lf-act-col-status" /><col className="lf-act-col-duration" /><col className="lf-act-col-actions" /></colgroup><thead><tr><th>时间</th><th>级别</th><th>事件</th><th>状态</th><th>耗时</th><th>操作</th></tr></thead><tbody>
        {filteredLogs.length === 0 ? <tr><td colSpan={6}><div className="lf-table-empty">暂无日志。启动服务并让手机发起请求后，请求与应答会合并显示在这里。</div></td></tr> : filteredLogs.map((entry, index) => {
          const mock = isMockLog(entry);
          const openDetails = () => setDetailEntry(entry);
          const handleKeyDown = (event: KeyboardEvent<HTMLTableRowElement>) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              openDetails();
            }
          };
          return <tr key={`${entry.timestamp}-${index}`} className="lf-activity-row" tabIndex={0} title="点击查看详情" onClick={openDetails} onKeyDown={handleKeyDown}><td className="lf-cell-mono lf-act-time">{formatClock(entry.timestamp)}</td><td className="lf-act-level"><span className={`lf-status-badge ${mock ? "mock" : levelClass(entry.level)}`} title={mock ? entry.mockRuleName === undefined ? "命中 Mock" : `命中 ${entry.mockRuleName}` : undefined}>{mock ? "MOCK" : entry.level.toUpperCase()}</span></td><td className="lf-act-event"><div className="lf-activity-event"><span className="lf-activity-event-text" title={entry.message}><LogRowLabel message={entry.message} requestParams={entry.requestParams} hideMethod /></span></div></td><td className="lf-cell-mono lf-act-status" title={entry.statusCode === undefined ? "无状态码" : `HTTP ${entry.statusCode}`}>{entry.statusCode ?? "—"}</td><td className="lf-cell-mono lf-act-duration">{entry.durationMs === undefined ? "—" : `${entry.durationMs} ms`}</td><td className="lf-act-actions" onClick={(event) => event.stopPropagation()}><div className="lf-row-actions">{hasResponseData(entry) && <button className="lf-text-button" type="button" onClick={() => onFillJson(entry.responseData!)}>JSON 可视化</button>}{canCreateMockRuleFromLogEntry(entry) && onQuickMock !== undefined && <button className="lf-text-button" type="button" onClick={() => onQuickMock(entry)}>快速 Mock</button>}{!hasResponseData(entry) && !(canCreateMockRuleFromLogEntry(entry) && onQuickMock !== undefined) && <span className="lf-faint">—</span>}</div></td></tr>;
        })}
      </tbody></table></div>
    </section>

    {detailEntry !== undefined && <ActivityDetailDialog
      entry={detailEntry}
      entries={filteredLogs}
      onClose={() => setDetailEntry(undefined)}
      onNavigate={setDetailEntry}
      onFillJson={(text) => { setDetailEntry(undefined); onFillJson(text); }}
      onQuickMock={onQuickMock === undefined ? undefined : (entry) => { setDetailEntry(undefined); onQuickMock(entry); }}
    />}
  </section>;
}
