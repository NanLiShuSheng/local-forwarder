import { useEffect, useMemo, useState } from "react";
import type { CopyMockRulesResult, ProxyInstanceSummary, RuntimeState } from "../../shared/contracts";
import { WorkspaceIcon } from "./WorkspaceChrome";

export interface CopyMockDialogProps {
  sourceName: string;
  ruleCount: number;
  instances: readonly ProxyInstanceSummary[];
  onClose: (copied?: boolean) => void;
  onCopy: (targetInstanceIds: string[]) => Promise<CopyMockRulesResult>;
}

const stateLabels: Record<RuntimeState, string> = {
  stopped: "已停止",
  starting: "启动中",
  running: "运行中",
  stopping: "停止中",
  error: "异常",
};

export function formatCopyMockResult(result: CopyMockRulesResult): string {
  const copied = result.copiedInstanceIds?.length ?? 0;
  const failures = result.failedInstances ?? [];
  if (failures.length === 0) return result.error ?? "复制失败，请稍后重试。";
  const details = failures.map((failure) => `${failure.name}：${failure.error}`).join("；");
  return copied > 0 ? `已复制到 ${copied} 个环境；${details}` : `复制失败：${details}`;
}

export function CopyMockDialog({ sourceName, ruleCount, instances, onClose, onCopy }: CopyMockDialogProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const allSelected = instances.length > 0 && instances.every((instance) => selectedSet.has(instance.id));

  useEffect(() => {
    setSelectedIds((current) => current.filter((id) => instances.some((instance) => instance.id === id)));
  }, [instances]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [busy, onClose]);

  const toggleInstance = (id: string) => {
    setSelectedIds((current) => current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]);
  };

  const toggleAll = () => setSelectedIds(allSelected ? [] : instances.map((instance) => instance.id));

  const copy = async () => {
    if (busy || selectedIds.length === 0) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await onCopy(selectedIds);
      if (result.ok) {
        onClose(true);
        return;
      }
      setError(formatCopyMockResult(result));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "复制失败，请稍后重试。");
    } finally {
      setBusy(false);
    }
  };

  return <div className="lf-quick-mock-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(false); }}>
    <section className="lf-quick-mock-dialog lf-copy-mock-dialog" role="dialog" aria-modal="true" aria-labelledby="copy-mock-title" aria-describedby="copy-mock-description" aria-busy={busy}>
      <header className="lf-quick-mock-head">
        <span className="lf-quick-mock-icon"><WorkspaceIcon name="mock" /></span>
        <div className="lf-quick-mock-heading">
          <p>Runtime · Copy Mock</p>
          <h2 id="copy-mock-title">复制 Mock 数据到其他环境</h2>
          <p id="copy-mock-description">将 {sourceName} 的 {ruleCount} 条规则复制到目标环境；相同 ID 更新，目标独有规则保留。</p>
        </div>
        <button className="lf-quick-mock-close" type="button" aria-label="关闭复制 Mock" disabled={busy} onClick={() => onClose(false)}>×</button>
      </header>

      <div className="lf-quick-mock-content lf-copy-mock-content">
        <div className="lf-copy-mock-toolbar"><span>选择目标环境</span><button className="lf-text-button" type="button" disabled={busy || instances.length === 0} onClick={toggleAll}>{allSelected ? "取消全选" : "全选"}</button></div>
        <div className="lf-copy-mock-list">
          {instances.length === 0 ? <p className="lf-copy-mock-empty">没有其他环境。请先新增一个代理环境。</p> : instances.map((instance) => <label className={`lf-copy-mock-option${selectedSet.has(instance.id) ? " selected" : ""}`} key={instance.id}>
            <input type="checkbox" checked={selectedSet.has(instance.id)} disabled={busy} aria-label={`复制到 ${instance.name}`} onChange={() => toggleInstance(instance.id)} />
            <span className="lf-copy-mock-copy"><strong>{instance.name}</strong><code>{instance.bindHost}:{instance.port}</code></span>
            <span className={`lf-copy-mock-status ${instance.status.state}`}>{stateLabels[instance.status.state]}</span>
          </label>)}
        </div>
        {error !== undefined && <p className="lf-quick-mock-error" role="alert">{error}</p>}
      </div>

      <footer className="lf-quick-mock-foot">
        <span>已选择 {selectedIds.length} 个环境；复制不会修改当前环境。</span>
        <div className="lf-quick-mock-actions">
          <button className="lf-btn" type="button" disabled={busy} onClick={() => onClose(false)}>取消</button>
          <button className="lf-btn primary" type="button" disabled={busy || selectedIds.length === 0} onClick={() => void copy()}>{busy ? "复制中…" : `复制到 ${selectedIds.length} 个环境`}</button>
        </div>
      </footer>
    </section>
  </div>;
}
