import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import type { AppConfig, ForwardingAddressHistory, LogEntry, ProxyInstanceSummary, RuntimeState, RuntimeStatus, UpdateState } from "../../shared/contracts";
import { parseDirectoryInput } from "../../shared/directory-path";
import { canCreateMockRuleFromLogEntry } from "../../shared/mock-rules";
import { formatShortcut } from "../shortcut-labels";
import { trackUsage } from "../usage-tracking";
import type { WorkspaceRoute } from "../workspace-navigation";
import { addressForTarget, appendForwardingAddressHistory, draftsForTargets, forwardingAddressHistoryForTarget, targetFromDraft, type AddressDraft } from "./ConfigPages";
import { ForwardingAddressSelect, type ForwardingAddressSelectHandle } from "./ForwardingAddressSelect";
import { useToast } from "./ToastProvider";
import { WorkspaceIcon, instanceStatusLabel } from "./WorkspaceChrome";
import { LogRowLabel } from "./LogPanel";

export interface BuildTask {
  id: string;
  kind: "encrypt" | "decrypt";
  mode?: "full" | "incremental" | "restore";
  status: "running" | "success" | "error" | "canceled";
  inputDir: string;
  outputDir: string;
  startedAt: number;
  finishedAt?: number;
  totalFiles?: number;
  processedFiles?: number;
  failedFiles?: number;
  error?: string;
}

export function WorkspacePageHeader({ eyebrow, title, description, leading, badge, actions }: { eyebrow: string; title: ReactNode; description: string; leading?: ReactNode; badge?: ReactNode; actions?: ReactNode }) {
  return <header className="lf-page-head">
    <div>
      <p className="lf-page-eyebrow">{eyebrow}</p>
      <div className="lf-page-title-line">{leading}<h1>{title}</h1>{badge}</div>
      <p className="lf-page-sub">{description}</p>
    </div>
    {actions !== undefined && <div className="lf-page-actions">{actions}</div>}
  </header>;
}

function toneForState(state: RuntimeState): string {
  if (state === "running") return "running";
  if (state === "starting" || state === "stopping") return "warning";
  if (state === "error") return "error";
  return "stopped";
}

export interface WorkbenchProxyAction {
  label: string;
  icon: "play" | "stop" | "refresh";
  busy: boolean;
  active: boolean;
}

export function proxyToggleActionForState(state: RuntimeState): WorkbenchProxyAction {
  if (state === "starting") return { label: "启动中…", icon: "refresh", busy: true, active: false };
  if (state === "stopping") return { label: "停止中…", icon: "refresh", busy: true, active: true };
  if (state === "running") return { label: "停止代理", icon: "stop", busy: false, active: true };
  return { label: "启动代理", icon: "play", busy: false, active: false };
}

/** 按日志级别、失败状态码和成功文案归类最近活动的图标语义。 */
export function activityTone(entry: LogEntry): "success" | "error" | "warn" | "info" {
  if (entry.level === "error" || (entry.statusCode !== undefined && entry.statusCode >= 400)) return "error";
  if (entry.level === "warn") return "warn";
  if (/登录成功|保存成功|连接成功|已完成/.test(entry.message)) return "success";
  return "info";
}

function shortPath(value: string | undefined): string {
  if (value === undefined || value.trim() === "") return "—";
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.split("/").slice(-1)[0] || normalized;
}

function formatClock(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleTimeString("zh-CN", { hour12: false });
}

function formatDateTime(value: number): string {
  return new Date(value).toLocaleString("zh-CN", { hour12: false });
}

function logDetail(entry: LogEntry): string {
  const parts: string[] = [];
  if (entry.statusCode !== undefined) parts.push(String(entry.statusCode));
  if (entry.requestParams !== undefined) parts.push(entry.requestParams.split(/\r?\n/)[0] ?? "请求参数");
  if (hasResponseData(entry)) parts.push("含应答数据");
  if (parts.length === 0) parts.push(entry.message);
  return parts.join(" · ");
}

function hasResponseData(entry: LogEntry): boolean {
  return typeof entry.responseData === "string" && entry.responseData.length > 0;
}

function levelClass(level: LogEntry["level"]): string {
  if (level === "error") return "error";
  if (level === "warn") return "warn";
  if (level === "debug") return "idle";
  return "info";
}

function isMockLog(entry: LogEntry): boolean {
  return entry.mockRuleId !== undefined || entry.mockRuleName !== undefined;
}

/** 工作台页面属性；`active` 决定是否执行日志汇总等仅首屏可见时才需要的工作。 */
export interface WorkbenchPageProps {
  instances: ProxyInstanceSummary[];
  selectedInstance?: ProxyInstanceSummary;
  status: RuntimeStatus;
  config: AppConfig;
  loginCache: Record<string, string>;
  logs: LogEntry[];
  /** 页面当前是否可见；隐藏时跳过日志扫描，默认 true 方便独立渲染测试。 */
  active?: boolean;
  onNavigate: (route: WorkspaceRoute) => void;
  onToggleInstance: (instance: ProxyInstanceSummary) => void;
  onCreate: () => void;
  onDelete: (id: string) => void;
  onChange: (config: AppConfig) => Promise<boolean>;
  onChooseProjectDirectory: () => Promise<boolean>;
  onRename: (id: string, name: string) => Promise<boolean>;
}

/** 展示当前代理的配置入口和运行概览。 */
export function WorkbenchPage({ instances, selectedInstance, status, config, loginCache, logs, active = true, onNavigate, onToggleInstance, onCreate, onDelete, onChange, onChooseProjectDirectory, onRename }: WorkbenchPageProps) {
  const { notifyError } = useToast();
  const [nameDraft, setNameDraft] = useState(selectedInstance?.name ?? "");
  const [projectPathDraft, setProjectPathDraft] = useState(config.projectPath ?? "");
  const [bindHostDraft, setBindHostDraft] = useState(config.server.bindHost);
  const [portDraft, setPortDraft] = useState(String(config.server.port));
  const [timeoutDraft, setTimeoutDraft] = useState(String(config.server.timeoutMs));
  const [addressDrafts, setAddressDrafts] = useState<AddressDraft[]>(() => draftsForTargets(config.tcpTargets));
  const [statsCollapsed, setStatsCollapsed] = useState(false);
  const [openAddressIndex, setOpenAddressIndex] = useState<number>();
  const firstAddressSelectRef = useRef<ForwardingAddressSelectHandle>(null);
  const selectedStatus = selectedInstance?.status ?? status;
  const proxyAction = selectedInstance === undefined ? undefined : proxyToggleActionForState(selectedInstance.status.state);
  const errors = instances.filter((instance) => instance.status.state === "error").length;
  const logSummary = useMemo(() => {
    // 页面隐藏在 KeepAlive 容器中时无需继续扫描日志，直接返回空汇总。
    if (!active) return { recentLogs: [] as LogEntry[], errorLogCount: 0, errorRate: 0, recentRequestCount: 0 };
    const cutoff = Date.now() - 5 * 60_000;
    let requestCount = 0;
    let errorLogCount = 0;
    let recentRequestCount = 0;
    // 一次遍历同时计算请求数、错误数和最近五分钟吞吐，避免多次 filter 扫描大日志数组。
    for (const entry of logs) {
      const request = entry.requestPath !== undefined || entry.requestParams !== undefined;
      if (!request) continue;
      requestCount += 1;
      if (entry.level === "error" || (entry.statusCode !== undefined && entry.statusCode >= 400)) errorLogCount += 1;
      const timestamp = Date.parse(entry.timestamp);
      if (Number.isFinite(timestamp) && timestamp >= cutoff) recentRequestCount += 1;
    }
    return {
      recentLogs: logs.slice(-6).reverse(),
      errorLogCount,
      errorRate: requestCount === 0 ? 0 : (errorLogCount / requestCount) * 100,
      recentRequestCount,
    };
  }, [active, logs]);

  useEffect(() => {
    setAddressDrafts(draftsForTargets(config.tcpTargets));
    // 配置源更新后关闭旧的历史地址浮层，避免展示与最新转发目标不一致的选项。
    setOpenAddressIndex(undefined);
  }, [config.tcpTargets]);

  useEffect(() => {
    setNameDraft(selectedInstance?.name ?? "");
    setProjectPathDraft(config.projectPath ?? "");
    setBindHostDraft(config.server.bindHost);
    setPortDraft(String(config.server.port));
    setTimeoutDraft(String(config.server.timeoutMs));
  }, [selectedInstance?.id, selectedInstance?.name, config.projectPath, config.server.bindHost, config.server.port, config.server.timeoutMs]);

  const commitName = async () => {
    if (!selectedInstance) return;
    const draft = nameDraft.trim();
    if (draft === "" || draft === selectedInstance.name) {
      setNameDraft(selectedInstance.name);
      return;
    }
    const saved = await onRename(selectedInstance.id, draft);
    if (!saved) setNameDraft(selectedInstance.name);
  };

  const saveProjectDirectory = async () => {
    try {
      const projectPath = parseDirectoryInput(projectPathDraft);
      if (projectPath === (config.projectPath ?? "")) return;
      const saved = await onChange({ ...config, projectPath });
      if (!saved) {
        setProjectPathDraft(config.projectPath ?? "");
        return;
      }
      setProjectPathDraft(projectPath);
    } catch (cause) {
      setProjectPathDraft(config.projectPath ?? "");
      notifyError(cause, "项目目录路径无效");
    }
  };

  const saveServerPatch = async (patch: Partial<AppConfig["server"]>) => {
    const saved = await onChange({ ...config, server: { ...config.server, ...patch } });
    if (saved) return;
    setBindHostDraft(config.server.bindHost);
    setPortDraft(String(config.server.port));
    setTimeoutDraft(String(config.server.timeoutMs));
  };

  const saveAddresses = async (drafts: AddressDraft[]) => {
    try {
      const firstEmpty = drafts.findIndex((draft) => draft.address.trim() === "");
      const laterFilled = firstEmpty >= 0 && drafts.slice(firstEmpty + 1).some((draft) => draft.address.trim() !== "");
      if (laterFilled) throw new Error("请按 hq、jy、zx 顺序填写地址");
      const populated = drafts.filter((draft) => draft.address.trim() !== "");
      const currentAddresses = config.tcpTargets.map(addressForTarget);
      const nextAddresses = populated.map((draft) => draft.address.trim());
      if (currentAddresses.length === nextAddresses.length && currentAddresses.every((address, index) => address === nextAddresses[index])) return;
      const tcpTargets = populated.map((draft, index) => targetFromDraft(draft, index));
      let forwardingAddressHistory: ForwardingAddressHistory = {
        hq: forwardingAddressHistoryForTarget(config.forwardingAddressHistory, "hq"),
        jy: forwardingAddressHistoryForTarget(config.forwardingAddressHistory, "jy"),
        zx: forwardingAddressHistoryForTarget(config.forwardingAddressHistory, "zx"),
      };
      currentAddresses.forEach((address, index) => {
        const key = (["hq", "jy", "zx"] as const)[index];
        if (key !== undefined) forwardingAddressHistory = { ...forwardingAddressHistory, [key]: appendForwardingAddressHistory(forwardingAddressHistory[key], address) };
      });
      nextAddresses.forEach((address, index) => {
        const key = (["hq", "jy", "zx"] as const)[index];
        if (key !== undefined) forwardingAddressHistory = { ...forwardingAddressHistory, [key]: appendForwardingAddressHistory(forwardingAddressHistory[key], address) };
      });
      await onChange({ ...config, tcpTargets, forwardingAddressHistory });
    } catch (cause) {
      setAddressDrafts(draftsForTargets(config.tcpTargets));
      notifyError(cause, "地址配置无效");
    }
  };

  const updateAddress = (index: number, address: string) => {
    setAddressDrafts((current) => current.map((draft, draftIndex) => draftIndex === index ? { ...draft, address } : draft));
  };

  /** 选择一条历史地址后生成完整的新草稿数组，立即保存并关闭对应下拉层。 */
  const selectAddress = (index: number, address: string) => {
    const nextDrafts = addressDrafts.map((draft, draftIndex) => draftIndex === index ? { ...draft, address } : draft);
    setAddressDrafts(nextDrafts);
    setOpenAddressIndex(undefined);
    // 使用 nextDrafts 而非旧闭包中的 addressDrafts，确保点击选项后保存的正是本次选中值。
    void saveAddresses(nextDrafts);
  };

  // 顶部“历史地址”按钮聚焦首个项目自带选择器并直接展开历史浮层，不调用浏览器原生 picker。
  const openAddressHistory = () => {
    firstAddressSelectRef.current?.focusAndOpen();
  };

  return <section className="lf-view-body">
      <WorkspacePageHeader
        eyebrow="Runtime · Workspace"
        title={selectedInstance ? <>
          <input
            className="lf-page-title-input"
            aria-label="编辑代理名称"
            value={nameDraft}
            spellCheck={false}
            style={{ width: `${Math.max(116, Math.min(420, Array.from(nameDraft).reduce((width, character) => width + (character.charCodeAt(0) > 255 ? 22 : 13), 20)))}px` }}
            onChange={(event) => setNameDraft(event.target.value)}
            onBlur={() => { void commitName(); }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.blur();
              } else if (event.key === "Escape") {
                setNameDraft(selectedInstance.name);
                event.currentTarget.blur();
              }
            }}
          />
        </> : "工作台"}
        leading={selectedInstance ? <span className={`lf-status-dot ${toneForState(selectedStatus.state)}`} role="status" title={`当前状态：${instanceStatusLabel(selectedStatus.state)}`} aria-label={`当前状态：${instanceStatusLabel(selectedStatus.state)}`} /> : undefined}
        description="失焦自动保存，运行中修改会自动重启当前代理。"
        actions={<>
          <button className="lf-btn" type="button" disabled={selectedInstance === undefined || selectedInstance.name.trim() === ""} onClick={() => {
            if (selectedInstance === undefined) return;
            if (window.confirm(`确定删除代理“${selectedInstance.name}”吗？`)) onDelete(selectedInstance.id);
          }}><WorkspaceIcon name="trash" className="lf-icon lf-icon-sm" />删除代理</button>
          <button className="lf-btn" type="button" onClick={onCreate}><WorkspaceIcon name="database" className="lf-icon lf-icon-sm" />新增代理</button>
          <button
            className={`lf-btn ${proxyAction?.active ? "danger" : "primary"}`}
            type="button"
            disabled={selectedInstance === undefined || selectedInstance.name.trim() === "" || proxyAction?.busy}
            title={selectedInstance === undefined ? "请先选择代理" : `${proxyAction?.label ?? "启动代理"}：${selectedInstance.name}`}
            onClick={() => { if (selectedInstance !== undefined) onToggleInstance(selectedInstance); }}
          ><WorkspaceIcon name={proxyAction?.icon ?? "play"} className={`lf-icon lf-icon-sm lf-env-toggle-icon${proxyAction?.busy ? " spin" : ""}`} />{proxyAction?.label ?? "启动代理"}</button>
        </>}
      />

      <section className="lf-panel lf-workbench-project-panel" aria-label="项目目录配置">
        <div className="lf-panel-head lf-workbench-project-head">
          <div>
            <h3>项目目录</h3>
            <span>当前代理的项目根目录</span>
          </div>
          <div className="lf-workbench-project-meta">
            <span className="lf-faint lf-small">运行中修改会自动重启</span>
          </div>
        </div>
        <div className="lf-workbench-project-body">
          <div className="lf-workbench-project-input-shell">
            <WorkspaceIcon name="folder" className="lf-icon lf-icon-sm" />
            <input
              id="lf-workbench-project-path"
              className="lf-workbench-project-input"
              aria-label="项目目录"
              value={projectPathDraft}
              title={config.projectPath}
              placeholder="粘贴项目目录路径，或点击右侧选择"
              spellCheck={false}
              onChange={(event) => setProjectPathDraft(event.target.value)}
              onBlur={() => { void saveProjectDirectory(); }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void saveProjectDirectory();
                } else if (event.key === "Escape") {
                  setProjectPathDraft(config.projectPath ?? "");
                  event.currentTarget.blur();
                }
              }}
            />
          </div>
          <button
            className="lf-btn primary lf-workbench-project-select"
            type="button"
            title="选择项目目录；运行中修改会自动重启当前代理"
            onClick={() => { void onChooseProjectDirectory(); }}
          >选择项目目录</button>
        </div>
      </section>

      <section className="lf-panel lf-address-panel" aria-label="转发地址配置">
        <div className="lf-panel-head">
          <div>
            <h3>转发地址</h3>
            <span>/reqxml · {config.tcpTargets.length} 个转发目标</span>
          </div>
          <div className="lf-panel-head-actions">
            <button className="lf-workbench-head-action" type="button" onClick={openAddressHistory}>
              <WorkspaceIcon name="history" className="lf-icon lf-icon-sm" />历史地址
            </button>
          </div>
        </div>
        <div className="lf-address-list">
          {addressDrafts.slice(0, 3).map((draft, index) => {
            const key = (["hq", "jy", "zx"] as const)[index];
            return <div className="lf-address-row" key={draft.id}>
              <span className="lf-address-key">{key}</span>
              <ForwardingAddressSelect
                ref={index === 0 ? firstAddressSelectRef : undefined}
                className="lf-address-input"
                ariaLabel={`${key} 转发地址`}
                value={draft.address}
                placeholder={index === 0 ? "tcp://10.20.18.91:9101" : index === 1 ? "tcp://10.20.18.91:9102" : "tcp://10.20.18.91:9103"}
                options={forwardingAddressHistoryForTarget(config.forwardingAddressHistory, key)}
                open={openAddressIndex === index}
                onOpen={() => setOpenAddressIndex(index)}
                onClose={() => setOpenAddressIndex((current) => current === index ? undefined : current)}
                onChange={(address) => updateAddress(index, address)}
                onSelect={(address) => selectAddress(index, address)}
                onBlur={() => void saveAddresses(addressDrafts)}
              />
            </div>;
          })}
        </div>
      </section>

      <section className="lf-panel lf-workbench-config" aria-label="监听配置">
        <div className="lf-panel-head">
          <div>
            <h3>监听配置</h3>
            <span>仅作用于当前代理</span>
          </div>
          <span className="lf-faint lf-small">修改后失焦保存，运行中自动重启</span>
        </div>
        <div className="lf-workbench-listener-body">
          <label className="lf-workbench-listener-field">
            <span className="lf-workbench-listener-label">监听主机 <small>HOST</small></span>
            <input className="lf-workbench-listener-input" aria-label="监听主机" value={bindHostDraft} onChange={(event) => setBindHostDraft(event.target.value)} onBlur={() => { void saveServerPatch({ bindHost: bindHostDraft }); }} />
            <small className="lf-workbench-listener-hint">本机访问地址</small>
          </label>
          <label className="lf-workbench-listener-field">
            <span className="lf-workbench-listener-label">监听端口 <small>PORT</small></span>
            <input className="lf-workbench-listener-input" aria-label="监听端口" type="number" value={portDraft} onChange={(event) => setPortDraft(event.target.value)} onBlur={() => { void saveServerPatch({ port: Number(portDraft) }); }} />
            <small className="lf-workbench-listener-hint">范围 1 – 65535</small>
          </label>
          <label className="lf-workbench-listener-field">
            <span className="lf-workbench-listener-label">超时时间 <small>MS</small></span>
            <input className="lf-workbench-listener-input" aria-label="超时时间" type="number" value={timeoutDraft} onChange={(event) => setTimeoutDraft(event.target.value)} onBlur={() => { void saveServerPatch({ timeoutMs: Number(timeoutDraft) }); }} />
            <small className="lf-workbench-listener-hint">当前 {config.server.timeoutMs / 1000} 秒</small>
          </label>
        </div>
      </section>

      <section className={`lf-panel lf-workbench-stats${statsCollapsed ? " collapsed" : ""}`} aria-label="次要运行概览">
        <div className="lf-workbench-stats-title">
          <WorkspaceIcon name="activity" className="lf-icon" />
          <span>运行概览</span>
          <small>次要信息</small>
        </div>
        <div className="lf-workbench-stats-values">
          <span className="lf-workbench-stat"><span>请求总量</span><strong>{selectedStatus.requestCount.toLocaleString("zh-CN")}</strong></span>
          <span className="lf-workbench-stat"><span>当前吞吐</span><strong>{logSummary.recentRequestCount} req/5m</strong></span>
          <span className="lf-workbench-stat"><span>TCP 连接</span><strong>{selectedStatus.tcpConnections}</strong></span>
          <span className="lf-workbench-stat"><span>错误率</span><strong className={errors > 0 || logSummary.errorLogCount > 0 ? "warn" : undefined}>{logSummary.errorRate.toFixed(2)}%</strong></span>
        </div>
        <button className="lf-workbench-stats-toggle" type="button" aria-expanded={!statsCollapsed} onClick={() => setStatsCollapsed((current) => !current)}>{statsCollapsed ? "展开" : "收起"}</button>
      </section>

      <section className="lf-panel lf-workbench-activity-panel" aria-label="最近活动">
        <div className="lf-panel-head">
          <div>
            <h3>最近活动</h3>
            <span>实时事件流</span>
          </div>
          <button className="lf-text-button" type="button" onClick={() => onNavigate("activity")}>查看全部 →</button>
        </div>
        <div className="lf-activity-list">
          {logSummary.recentLogs.length === 0 ? <p className="lf-panel-empty">暂无活动记录。</p> : logSummary.recentLogs.map((entry, index) => {
            const tone = activityTone(entry);
            const icon = tone === "success" ? "check" : tone === "error" ? "close" : tone === "warn" ? "warning" : (entry.requestPath !== undefined || entry.requestParams !== undefined) ? "send" : "activity";
            return <button className="lf-activity-item" type="button" key={`${entry.timestamp}-${index}`} onClick={() => onNavigate("activity")}>
              <span className={`lf-activity-icon ${tone}`}><WorkspaceIcon name={icon} className="lf-icon lf-icon-sm" /></span>
              <span className="lf-activity-copy"><strong><LogRowLabel message={entry.message} requestParams={entry.requestParams} /></strong><small>{logDetail(entry)}</small></span>
              <time>{formatClock(entry.timestamp)}</time>
            </button>;
          })}
        </div>
      </section>
  </section>;
}

/** 活动页属性；日志数据与筛选状态均由上层或组件本地维护。 */
export interface ActivityPageProps {
  logs: LogEntry[];
  /** 页面当前是否可见；隐藏时跳过反向过滤等昂贵计算，默认 true 便于测试。 */
  active?: boolean;
  onClear: () => Promise<boolean>;
  onInspect: (entry: LogEntry, entries: readonly LogEntry[]) => void;
  onFillJson: (text: string) => void;
  onQuickMock?: (entry: LogEntry) => void;
  focusRequest?: { entry: LogEntry; nonce: number };
}

/** 活动页单次最多渲染 200 条；更多结果由“显示更多”按页追加。 */
const ACTIVITY_PAGE_SIZE = 200;

export function isSameActivityLogEntry(entry: LogEntry, target: LogEntry): boolean {
  return entry === target || (
    entry.timestamp === target.timestamp &&
    entry.level === target.level &&
    entry.message === target.message &&
    entry.requestPath === target.requestPath &&
    entry.statusCode === target.statusCode &&
    entry.durationMs === target.durationMs &&
    entry.mockRuleId === target.mockRuleId
  );
}

/**
 * 计算聚焦日志需要展开到的可见条数。
 * 从最新记录向前计数到目标，至少保留首屏 200 条；目标不存在时只返回首屏大小。
 */
export function activityVisibleCountForTarget(logs: readonly LogEntry[], target: LogEntry | undefined): number {
  if (target === undefined) return ACTIVITY_PAGE_SIZE;
  let visibleRows = 0;
  for (let index = logs.length - 1; index >= 0; index -= 1) {
    visibleRows += 1;
    if (isSameActivityLogEntry(logs[index]!, target)) return Math.max(ACTIVITY_PAGE_SIZE, visibleRows);
  }
  return ACTIVITY_PAGE_SIZE;
}

/** 展示按时间倒序排列的活动流，并支持筛选、分页、聚焦定位与日志操作。 */
export function ActivityPage({ logs, active = true, onClear, onInspect, onFillJson, onQuickMock, focusRequest }: ActivityPageProps) {
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"all" | "request" | "cache" | "error">("all");
  const [visibleCount, setVisibleCount] = useState(ACTIVITY_PAGE_SIZE);
  const focusedRowRef = useRef<HTMLTableRowElement | null>(null);
  const focusEntry = focusRequest?.entry;
  const focusNonce = focusRequest?.nonce;
  const matching = useMemo(() => {
    // 页面隐藏时不执行查询匹配，避免后台标签页持续消耗渲染线程。
    if (!active) return [] as LogEntry[];
    const normalized = query.trim().toLocaleLowerCase();
    // 先反转再单次过滤，使最新日志优先展示且筛选成本保持 O(n)。
    return logs.slice().reverse().filter((entry) => {
      const matchesKind = kind === "all" || (kind === "request" ? entry.requestPath !== undefined || entry.message.includes("请求") : kind === "cache" ? /缓存|写入|保存|同步/.test(entry.message) : entry.level === "error" || entry.level === "warn");
      if (!matchesKind) return false;
      if (normalized === "") return true;
      return `${entry.message} ${entry.requestPath ?? ""} ${entry.requestParams ?? ""} ${entry.responseData ?? ""}`.toLocaleLowerCase().includes(normalized);
    });
  }, [active, kind, logs, query]);
  // 当前页只取过滤结果的前 visibleCount 条，避免一次挂载全部匹配行。
  const filtered = useMemo(() => matching.slice(0, visibleCount), [matching, visibleCount]);

  // 筛选条件变化后回到首屏，防止沿用旧条件下的大页码导致空白或渲染过量。
  useEffect(() => { setVisibleCount(ACTIVITY_PAGE_SIZE); }, [kind, query]);

  useEffect(() => {
    if (focusEntry === undefined || focusNonce === undefined) return;
    // 聚焦旧日志时临时扩大可见范围，并清除会隐藏目标行的过滤条件。
    setVisibleCount(activityVisibleCountForTarget(logs, focusEntry));
    setQuery("");
    setKind("all");
    let frame = 0;
    let attempts = 0;
    // 行需要先完成一次渲染才能取得 ref；有限重试避免组件异常时无限占用动画帧。
    const reveal = () => {
      const row = focusedRowRef.current;
      if (row === null) {
        if (attempts < 10) {
          attempts += 1;
          frame = window.requestAnimationFrame(reveal);
        }
        return;
      }
      row.scrollIntoView({ block: "center", behavior: "auto" });
      row.focus({ preventScroll: true });
    };
    frame = window.requestAnimationFrame(reveal);
    return () => window.cancelAnimationFrame(frame);
  }, [focusEntry, focusNonce]);

  const exportLogs = () => {
    const blob = new Blob([JSON.stringify(matching, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `local-forwarder-activity-${Date.now()}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    trackUsage("logs_export", "success");
  };

  const clearLogs = async () => {
    if (!window.confirm("确定清空全部日志吗？")) {
      trackUsage("logs_clear", "canceled");
      return;
    }
    await onClear();
  };
  return <section className="lf-view-body">
    <WorkspacePageHeader eyebrow="Runtime · Logs" title="日志" badge={<span className="lf-scope-pill"><span className="lf-status-dot running" /><strong>实时</strong></span>} description="代理生命周期、请求结果、缓存写入和错误统一记录到日志中。点击任意记录查看完整入参与应答。" actions={<><button className="lf-btn" type="button" onClick={exportLogs} disabled={filtered.length === 0}>导出</button><button className="lf-btn danger" type="button" onClick={() => void clearLogs()} disabled={logs.length === 0}>清空</button></>} />
    <section className="lf-panel lf-simple-table-panel">
      <div className="lf-simple-toolbar"><label className="lf-search-control"><WorkspaceIcon name="search" className="lf-icon" /><input className="lf-search-input" type="search" placeholder="搜索路径、Action 或消息" value={query} onChange={(event) => setQuery(event.target.value)} /></label><div className="lf-filter-chips">{([['all', '全部'], ['request', '请求'], ['cache', '缓存'], ['error', '错误']] as const).map(([value, label]) => <button className={`lf-chip ${kind === value ? "active" : ""}`} type="button" key={value} onClick={() => setKind(value)}>{label}</button>)}</div><div className="lf-toolbar-spacer" /><span className="lf-faint lf-small">最近 {matching.length} 条</span></div>
      <div className="lf-table-wrap"><table className="lf-data-table lf-activity-table"><colgroup><col className="lf-act-col-time" /><col className="lf-act-col-level" /><col className="lf-act-col-event" /><col className="lf-act-col-status" /><col className="lf-act-col-duration" /><col className="lf-act-col-actions" /></colgroup><thead><tr><th>时间</th><th>级别</th><th>事件</th><th>状态</th><th>耗时</th><th>操作</th></tr></thead><tbody>
        {filtered.length === 0 ? <tr><td colSpan={6}><div className="lf-table-empty">暂无日志记录。</div></td></tr> : filtered.map((entry, index) => {
          const mock = isMockLog(entry);
          const status = entry.statusCode === undefined ? "—" : String(entry.statusCode);
          const focused = focusEntry !== undefined && isSameActivityLogEntry(entry, focusEntry);
          const openDetails = () => onInspect(entry, filtered);
          const handleKeyDown = (event: ReactKeyboardEvent<HTMLTableRowElement>) => {
            // 操作按钮自行处理键盘事件，避免回车触发整行详情。
            if (event.target !== event.currentTarget) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              openDetails();
            }
          };
          return <tr key={`${entry.timestamp}-${index}`} ref={focused ? focusedRowRef : undefined} className={`lf-activity-row${focused ? " lf-activity-focused" : ""}`} tabIndex={focused ? -1 : 0} aria-current={focused ? "true" : undefined} title="点击查看详情" onClick={openDetails} onKeyDown={handleKeyDown}><td className="lf-cell-mono lf-act-time">{formatClock(entry.timestamp)}</td><td className="lf-act-level"><span className={`lf-status-badge ${mock ? "mock" : levelClass(entry.level)}`} title={mock ? entry.mockRuleName === undefined ? "命中 Mock" : `命中 ${entry.mockRuleName}` : undefined}>{mock ? "MOCK" : entry.level.toUpperCase()}</span></td><td className="lf-act-event"><div className="lf-activity-event"><span className="lf-activity-event-text" title={entry.message}><LogRowLabel message={entry.message} requestParams={entry.requestParams} hideMethod /></span></div></td><td className="lf-cell-mono lf-act-status" title={entry.statusCode === undefined ? "无状态码" : `HTTP ${entry.statusCode}`}>{status}</td><td className="lf-cell-mono lf-act-duration">{entry.durationMs === undefined ? "—" : `${entry.durationMs} ms`}</td><td className="lf-act-actions" onClick={(event) => event.stopPropagation()}><div className="lf-row-actions">{hasResponseData(entry) && <button className="lf-text-button" type="button" onClick={() => onFillJson(entry.responseData!)}>JSON 可视化</button>}{canCreateMockRuleFromLogEntry(entry) && onQuickMock !== undefined && <button className="lf-text-button" type="button" onClick={() => onQuickMock(entry)}>快速 Mock</button>}{!hasResponseData(entry) && !(canCreateMockRuleFromLogEntry(entry) && onQuickMock !== undefined) && <span className="lf-faint">—</span>}</div></td></tr>;
        })}
        {matching.length > filtered.length && <tr><td colSpan={6}><button className="lf-text-button" type="button" onClick={() => setVisibleCount((current) => current + ACTIVITY_PAGE_SIZE)}>显示更多（剩余 {matching.length - filtered.length} 条）</button></td></tr>}
      </tbody></table></div>
    </section>
  </section>;
}

type BuildTaskFilter = "all" | "running" | "success" | "failed";

export function BuildJobsPage({ tasks, onOpenBuild, onBackfillTask, onNotify }: { tasks: BuildTask[]; onOpenBuild: () => void; onBackfillTask: (task: BuildTask) => void; onNotify?: (message: string) => void }) {
  const [filter, setFilter] = useState<BuildTaskFilter>("all");
  const filteredTasks = useMemo(() => tasks.filter((task) => {
    if (filter === "running") return task.status === "running";
    if (filter === "success") return task.status === "success";
    if (filter === "failed") return task.status === "error" || task.status === "canceled";
    return true;
  }), [filter, tasks]);
  const counts = useMemo(() => ({
    all: tasks.length,
    running: tasks.filter((task) => task.status === "running").length,
    success: tasks.filter((task) => task.status === "success").length,
    failed: tasks.filter((task) => task.status === "error" || task.status === "canceled").length,
  }), [tasks]);
  const exportTasks = () => {
    const blob = new Blob([JSON.stringify(tasks, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `local-forwarder-build-jobs-${new Date().toISOString().slice(0, 10)}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    onNotify?.("任务记录已导出");
  };
  return <section className="lf-view-body">
    <WorkspacePageHeader eyebrow="Build · Jobs" title="任务记录" badge={<span className="lf-count-pill">{tasks.length} 条</span>} description="最近 20 条构建任务保存在本机；切换环境不会丢失，逐文件日志仅保留在本次运行中。" actions={<><button className="lf-btn" type="button" disabled={tasks.length === 0} onClick={exportTasks}>导出记录</button><button className="lf-btn primary" type="button" onClick={onOpenBuild}>新建任务</button></>} />
    <section className="lf-panel lf-simple-table-panel">
      <div className="lf-simple-toolbar"><div className="lf-filter-chips">{([['all', `全部 ${counts.all}`], ['running', `运行中 ${counts.running}`], ['success', `已完成 ${counts.success}`], ['failed', `失败 ${counts.failed}`]] as const).map(([value, label]) => <button className={`lf-chip ${filter === value ? "active" : ""}`} type="button" key={value} onClick={() => setFilter(value)}>{label}</button>)}</div><div className="lf-toolbar-spacer" /><span className="lf-faint lf-small">全局任务中心</span></div>
      <div className="lf-table-wrap"><table className="lf-data-table"><thead><tr><th>任务</th><th>方向</th><th>模式</th><th>文件</th><th>状态</th><th>开始时间</th><th>耗时</th><th>操作</th></tr></thead><tbody>
        {filteredTasks.length === 0 ? <tr><td colSpan={8}><div className="lf-table-empty">{tasks.length === 0 ? "还没有构建任务。前往资源构建开始加密或解密。" : "当前筛选条件下没有任务。"}</div></td></tr> : filteredTasks.map((task) => {
          const percent = task.totalFiles !== undefined && task.totalFiles > 0 ? Math.min(100, Math.round(((task.processedFiles ?? 0) / task.totalFiles) * 100)) : undefined;
          const statusLabel = task.status === "success" ? "已完成" : task.status === "running" ? `运行中${percent === undefined ? "" : ` ${percent}%`}` : task.status === "canceled" ? "已取消" : "失败";
          return <tr className={task.status === "running" ? "selected" : ""} key={task.id}><td className="lf-cell-mono lf-cell-ellipsis" title={`${task.inputDir} → ${task.outputDir}`}>{shortPath(task.inputDir)} → {task.kind === "encrypt" ? ".d" : shortPath(task.outputDir)}</td><td>{task.kind === "encrypt" ? "加密" : "解密"}</td><td>{task.mode === "incremental" ? "增量" : task.mode === "restore" ? "还原" : "全量"}</td><td className="lf-cell-mono">{task.processedFiles ?? "—"} / {task.totalFiles ?? "—"}</td><td><span className={`lf-status-badge ${task.status === "success" ? "success" : task.status === "running" ? "running" : task.status === "canceled" ? "warn" : "error"}`}>{statusLabel}</span></td><td className="lf-cell-mono">{formatDateTime(task.startedAt)}</td><td className="lf-cell-mono">{task.finishedAt === undefined ? "—" : `${Math.max(1, Math.round((task.finishedAt - task.startedAt) / 1000))} 秒`}</td><td className="lf-cell-action"><button className="lf-text-button" type="button" aria-label={`回填${task.kind === "encrypt" ? "加密" : "解密"}任务目录`} onClick={() => onBackfillTask(task)}>回填目录</button></td></tr>;
        })}
      </tbody></table></div>
    </section>
  </section>;
}

export function UpdateSettingsPage({ appVersion, updateState, onCheck, onDownload, onInstall, onCancel }: { appVersion: string; updateState: UpdateState; onCheck: () => void; onDownload: () => void; onInstall: () => void; onCancel: () => void }) {
  const stateCopy = updateState.state === "checking" ? "正在检查更新" : updateState.state === "available" ? `发现新版本 ${updateState.update?.version ?? ""}` : updateState.state === "downloading" ? `正在下载 ${Math.round(updateState.progress?.percent ?? 0)}%` : updateState.state === "downloaded" ? "更新已下载，关闭应用后自动安装" : updateState.state === "not-available" ? "当前已是最新版本" : updateState.state === "error" ? updateState.error ?? "检查更新失败" : "尚未检查更新";
  return <section className="lf-view-body">
    <WorkspacePageHeader eyebrow="Settings · Update" title="更新" description="版本更新、下载进度和安装状态集中在设置里，不在工作台抢占视线。" />
    <section className="lf-panel lf-version-card"><div className="lf-version-icon"><WorkspaceIcon name="update" /></div><div className="lf-version-copy"><strong>Local Forwarder {appVersion || updateState.currentVersion || "—"}</strong><span>{stateCopy}</span></div>{updateState.state === "available" ? <button className="lf-btn primary" type="button" onClick={onDownload}>下载更新</button> : updateState.state === "downloading" ? <button className="lf-btn danger" type="button" onClick={onCancel}>停止下载</button> : updateState.state === "downloaded" ? <button className="lf-btn primary" type="button" onClick={onInstall}>安装更新</button> : <button className="lf-btn primary" type="button" disabled={updateState.state === "checking"} onClick={onCheck}>{updateState.state === "checking" ? "正在检查" : "检查更新"}</button>}</section>
    <section className="lf-panel lf-settings-panel"><h3>更新通道</h3><p>正式版本从发布渠道获取。Windows 下载完成后，关闭应用会自动安装更新；安装前会先停止正在运行的代理。</p><div className="lf-settings-row"><span>自动检查更新</span><span className="lf-status-badge success">已启用</span></div><div className="lf-settings-row"><span>下载完成后关闭应用自动安装</span><span className="lf-status-badge success">已启用</span></div></section>
  </section>;
}

export function AdvancedSettingsPage({ config, version, onExportConfig, onNotify }: { config: AppConfig; version: string; onExportConfig: () => void; onNotify: (message: string) => void }) {
  return <section className="lf-view-body">
    <WorkspacePageHeader eyebrow="Settings · Advanced" title="高级" description="数据目录、配置导出和快捷键等低频操作收在这里。" />
    <section className="lf-panel lf-settings-panel"><h3>数据与配置</h3><p>配置文件、日志和缓存保存在本机；导出前不会上传。</p><div className="lf-settings-row"><span>应用数据目录 <code>~/Library/Application Support/Local Forwarder</code></span><button className="lf-btn small" type="button" onClick={() => onNotify("请在系统文件管理器中打开应用数据目录")}>提示</button></div><div className="lf-settings-row"><span>导出全部配置</span><button className="lf-btn small" type="button" onClick={onExportConfig}>导出</button></div><div className="lf-settings-row"><span>当前配置来源</span><code className="lf-mono">{config.projectPath ?? "默认配置"}</code></div></section>
    <section className="lf-panel lf-settings-panel"><h3>快捷键</h3><p>命令面板与一级分类的常用入口。</p><div className="lf-settings-row"><span>搜索与命令</span><kbd>{formatShortcut("K")}</kbd></div><div className="lf-settings-row"><span>切换环境</span><kbd>{formatShortcut("P")}</kbd></div><div className="lf-settings-row"><span>切换外观</span><kbd>{formatShortcut("L")}</kbd></div><div className="lf-settings-row"><span>打开日志控制台</span><kbd>{formatShortcut("J")}</kbd></div><div className="lf-settings-row"><span>运行</span><kbd>{formatShortcut("1")}</kbd></div><div className="lf-settings-row"><span>缓存</span><kbd>{formatShortcut("2")}</kbd></div><div className="lf-settings-row"><span>构建</span><kbd>{formatShortcut("3")}</kbd></div><div className="lf-settings-row"><span>工具</span><kbd>{formatShortcut("4")}</kbd></div><div className="lf-settings-row"><span>设置</span><kbd>{formatShortcut("5")}</kbd></div><div className="lf-settings-row"><span>恢复默认快捷键</span><button className="lf-btn small" type="button" onClick={() => onNotify("快捷键已恢复默认")}>恢复</button></div></section>
    <section className="lf-panel lf-settings-panel"><h3>关于</h3><p>Local Forwarder {version || "—"} · Electron 本地转发工作区</p><div className="lf-settings-row"><span>配置版本</span><code className="lf-mono">AppConfig v1</code></div></section>
  </section>;
}
