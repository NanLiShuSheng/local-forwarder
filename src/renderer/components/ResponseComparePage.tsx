import { useMemo, useState, type ReactNode } from "react";
import type { ResponseCompareRequest, ResponseCompareResult, ResponseCompareSide, ResponseCompareTarget } from "../../shared/contracts";
import { parseManualRequestParams } from "../../shared/manual-request";
import {
  compareJsonResponses,
  compareResponseHeaders,
  parseResponseCompareAddress,
  type HeaderDiff,
  type JsonComparison,
  type JsonDiffKind,
  type JsonFieldDiff,
} from "../../shared/response-compare";
import { useToast } from "./ToastProvider";
import { WorkspaceIcon } from "./WorkspaceChrome";
import { trackUsage } from "../usage-tracking";

interface ResponseComparePageProps {
  initialParamsText: string;
  onCompare: (request: ResponseCompareRequest) => Promise<ResponseCompareResult>;
  onFillJson: (text: string) => void;
}

type DiffFilter = "all" | "added" | "removed" | "changed";

const defaultAddressA = "123.103.83.82:6064";
const defaultAddressB = "123.103.83.82:6061";

const filterLabels: Record<DiffFilter, string> = {
  all: "全部",
  added: "新增",
  removed: "缺失",
  changed: "变化",
};

const kindLabels: Record<JsonDiffKind, string> = {
  added: "新增",
  removed: "缺失",
  changed: "值变化",
  "type-changed": "类型变化",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatSigned(value: number, suffix: string): string {
  if (value === 0) return `0 ${suffix}`;
  return `${value > 0 ? "+" : ""}${value.toLocaleString("zh-CN")} ${suffix}`;
}

function statusLabel(side: ResponseCompareSide | undefined): string {
  if (side === undefined) return "—";
  if (!side.ok) return "请求失败";
  return side.statusCode === undefined ? "已响应" : String(side.statusCode);
}

function valuePresent(field: JsonFieldDiff, side: "a" | "b"): boolean {
  return Object.prototype.hasOwnProperty.call(field, side);
}

function compactValue(value: unknown, present: boolean): string {
  if (!present) return "— 不存在";
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.length} 项]`;
  if (typeof value === "object") return `{ ${Object.keys(value as Record<string, unknown>).length} 个字段 }`;
  return String(value);
}

function detailedValue(value: unknown, present: boolean): string {
  if (!present) return "字段不存在";
  if (typeof value === "string") return JSON.stringify(value);
  return JSON.stringify(value, null, 2) ?? String(value);
}

function typeLabel(field: JsonFieldDiff, side: "a" | "b"): string {
  const type = side === "a" ? field.typeA : field.typeB;
  return type ?? (valuePresent(field, side) ? "unknown" : "undefined");
}

interface AddressInspection {
  target?: ResponseCompareTarget;
  error?: string;
}

function inspectAddress(value: string): AddressInspection {
  if (value.trim() === "") return {};
  try {
    return { target: parseResponseCompareAddress(value) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "发送地址无效" };
  }
}

function AddressField({ side, value, onChange }: { side: "A" | "B"; value: string; onChange: (value: string) => void }) {
  const inspection = useMemo(() => inspectAddress(value), [value]);
  return <label className="lf-compare-address-field">
    <span className={`lf-compare-address-letter ${side.toLowerCase()}`}>{side}</span>
    <span className="lf-compare-address-body">
      <span className="lf-compare-address-label">
        <span>发送地址 {side}</span>
        {inspection.target !== undefined && <span className={`lf-compare-protocol ${inspection.target.transport}`}>{inspection.target.transport === "http" ? "HTTP /reqxml" : "TZT TCP"}</span>}
      </span>
      <input
        aria-label={`发送地址 ${side}`}
        className="lf-compare-address-input"
        value={value}
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        placeholder={side === "A" ? "http://10.0.0.1:7001 或 10.0.0.1:6064" : "http://10.0.0.2:7002 或 10.0.0.2:6064"}
      />
      <small className={inspection.error === undefined ? "" : "invalid"}>{inspection.error ?? inspection.target?.address ?? "支持 host:port、tcp://host:port 或 http://host:port"}</small>
    </span>
  </label>;
}

export function CompareResponsePanels({ sideA, sideB, onFillJson }: { sideA: ResponseCompareSide; sideB: ResponseCompareSide; onFillJson: (text: string) => void }) {
  return <section className="lf-panel lf-compare-responses-panel">
    <div className="lf-compare-panel-head">
      <div><h3>两侧应答</h3><span>无论两侧数据是否一致，都会完整显示 A / B 应答</span></div>
      <span className="lf-compare-response-totals">A {sideA.body.length.toLocaleString("zh-CN")} 字符 · B {sideB.body.length.toLocaleString("zh-CN")} 字符</span>
    </div>
    <div className="lf-compare-raw-grid">
      {([["A", sideA], ["B", sideB]] as const).map(([label, side]) => <article key={label}>
        <header>
          <span className={`lf-compare-side-badge ${label.toLowerCase()}`}>{label}</span>
          <strong>{label} 应答</strong>
          <code title={side.target.address}>{side.target.address}</code>
          <span className="lf-compare-response-meta">{statusLabel(side)} · {side.durationMs ?? 0} ms</span>
          <button className="lf-text-button" type="button" disabled={side.body === ""} onClick={() => onFillJson(side.body)}>JSON 可视化</button>
        </header>
        <pre>{side.body || side.error || "无响应体"}</pre>
      </article>)}
    </div>
  </section>;
}

function SummaryCard({ label, children, tone }: { label: string; children: ReactNode; tone?: "good" | "warn" | "bad" | "neutral" }) {
  return <div className={`lf-compare-summary-card ${tone ?? "neutral"}`}><span>{label}</span><div>{children}</div></div>;
}

function DiffBadge({ kind }: { kind: JsonDiffKind | HeaderDiff["kind"] }) {
  return <span className={`lf-compare-diff-badge ${kind}`}>{kind === "added" ? "+ 新增" : kind === "removed" ? "− 缺失" : kind === "type-changed" ? "↔ 类型变化" : "~ 值变化"}</span>;
}

function FieldDetail({ field, onCopy }: { field: JsonFieldDiff | undefined; onCopy: (path: string) => void }) {
  if (field === undefined) return <div className="lf-compare-detail-empty">选择一条字段差异查看 A / B 明细。</div>;
  return <div className="lf-compare-field-detail">
    <div className="lf-compare-path-line"><DiffBadge kind={field.kind} /><code>{field.path}</code><button className="lf-text-button" type="button" onClick={() => onCopy(field.path)}>复制路径</button></div>
    <div className="lf-compare-type-line"><span>JSON PATH</span><span>{typeLabel(field, "a")} → {typeLabel(field, "b")}</span></div>
    <div className="lf-compare-value-grid">
      <article className="a"><header><b>A</b><span>{typeLabel(field, "a")}</span></header><pre>{detailedValue(field.a, valuePresent(field, "a"))}</pre></article>
      <article className="b"><header><b>B</b><span>{typeLabel(field, "b")}</span></header><pre>{detailedValue(field.b, valuePresent(field, "b"))}</pre></article>
    </div>
  </div>;
}

function HeaderDiffList({ diffs }: { diffs: HeaderDiff[] }) {
  if (diffs.length === 0) return <div className="lf-compare-detail-empty">两个地址的响应头一致。</div>;
  return <div className="lf-compare-header-diffs">{diffs.map((diff) => <div key={diff.name}><code>{diff.name}</code><span className="a">{diff.a ?? "—"}</span><span className="b">{diff.b ?? "—"}</span><DiffBadge kind={diff.kind} /></div>)}</div>;
}

export function ResponseComparePage({ initialParamsText, onCompare, onFillJson }: ResponseComparePageProps) {
  const { notify, notifyError } = useToast();
  const [aAddress, setAAddress] = useState(defaultAddressA);
  const [bAddress, setBAddress] = useState(defaultAddressB);
  const [paramsText, setParamsText] = useState(initialParamsText);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ResponseCompareResult>();
  const [filter, setFilter] = useState<DiffFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedPath, setSelectedPath] = useState<string>();

  const sideA = result?.a;
  const sideB = result?.b;
  const jsonComparison = useMemo<JsonComparison | undefined>(
    () => sideA?.body === undefined || sideB?.body === undefined ? undefined : compareJsonResponses(sideA.body, sideB.body),
    [sideA?.body, sideB?.body],
  );
  const headerDiffs = useMemo(() => sideA === undefined || sideB === undefined ? [] : compareResponseHeaders(sideA.headers, sideB.headers), [sideA, sideB]);
  const fields = jsonComparison?.fields ?? [];

  const visibleFields = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return fields.filter((field) => {
      const matchesFilter = filter === "all"
        || (filter === "changed" ? field.kind === "changed" || field.kind === "type-changed" : field.kind === filter);
      return matchesFilter && (normalized === "" || field.path.toLocaleLowerCase().includes(normalized));
    });
  }, [fields, filter, query]);
  const activeField = visibleFields.find((field) => field.path === selectedPath) ?? visibleFields[0];

  const durationDelta = (sideB?.durationMs ?? 0) - (sideA?.durationMs ?? 0);
  const sizeDelta = (sideB?.bodyBytes ?? 0) - (sideA?.bodyBytes ?? 0);
  const statusEqual = sideA?.ok === true && sideB?.ok === true && sideA.statusCode === sideB.statusCode;
  const paramCount = useMemo(() => {
    try {
      return Object.keys(parseManualRequestParams(paramsText)).length;
    } catch {
      return 0;
    }
  }, [paramsText]);

  const formatParams = () => {
    try {
      const parsed = parseManualRequestParams(paramsText);
      setParamsText(Object.entries(parsed).map(([key, value]) => `${key}=${value}`).join("\n"));
      notify({ kind: "success", message: "请求参数已格式化" });
    } catch (error) {
      notifyError(error, "请求参数格式无效");
    }
  };

  const startCompare = async () => {
    if (running) return;
    let aTarget: ResponseCompareTarget;
    let bTarget: ResponseCompareTarget;
    try {
      aTarget = parseResponseCompareAddress(aAddress);
    } catch (error) {
      trackUsage("compare_run", "failure");
      notifyError(`地址 A：${error instanceof Error ? error.message : "发送地址无效"}`, "无法开始对比");
      return;
    }
    try {
      bTarget = parseResponseCompareAddress(bAddress);
    } catch (error) {
      trackUsage("compare_run", "failure");
      notifyError(`地址 B：${error instanceof Error ? error.message : "发送地址无效"}`, "无法开始对比");
      return;
    }
    try {
      parseManualRequestParams(paramsText);
    } catch (error) {
      trackUsage("compare_run", "failure");
      notifyError(error, "请求参数格式无效");
      return;
    }
    setRunning(true);
    setResult(undefined);
    setSelectedPath(undefined);
    try {
      const next = await onCompare({ aAddress: aTarget.address, bAddress: bTarget.address, paramsText });
      setResult(next);
      trackUsage("compare_run", next.ok ? "success" : "failure");
      if (!next.ok) notifyError(next.error ?? "响应对比失败", "响应对比失败");
    } catch (error) {
      trackUsage("compare_run", "failure");
      notifyError(error, "响应对比失败");
    } finally {
      setRunning(false);
    }
  };

  const exportReport = () => {
    if (result === undefined || !result.ok) return;
    const report = {
      generatedAt: new Date().toISOString(),
      request: result.request,
      a: result.a,
      b: result.b,
      durationMs: result.durationMs,
      jsonComparison,
      headerDiffs,
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `response-compare-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    trackUsage("compare_export", "success");
  };

  const copyPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
      notify({ kind: "success", message: "字段路径已复制" });
    } catch (error) {
      notifyError(error, "复制失败");
    }
  };

  return <section className="lf-response-compare">
    <div className="lf-panel lf-compare-request-card">
      <div className="lf-compare-request-head">
        <div>
          <p className="eyebrow">TOOLS · RESPONSE COMPARE</p>
          <h2>多环境响应对比</h2>
          <p>手动输入两个发送地址，同一份请求参数会并发发送，不写入活动日志。</p>
        </div>
        <div className="lf-compare-head-actions">
          <button className="lf-btn" type="button" disabled={result === undefined || !result.ok} onClick={exportReport}>导出报告</button>
          <button className="lf-btn primary" type="button" disabled={running || aAddress.trim() === "" || bAddress.trim() === ""} onClick={() => void startCompare()}><WorkspaceIcon name="play" className="lf-icon lf-icon-sm" />{running ? "对比中…" : "开始对比"}</button>
        </div>
      </div>

      <div className="lf-compare-address-row">
        <AddressField side="A" value={aAddress} onChange={setAAddress} />
        <button className="lf-compare-swap" type="button" aria-label="交换发送地址" disabled={aAddress === "" && bAddress === ""} onClick={() => { setAAddress(bAddress); setBAddress(aAddress); }}>⇄</button>
        <AddressField side="B" value={bAddress} onChange={setBAddress} />
      </div>

      <div className="lf-compare-request-meta">
        <span className="lf-mock-method post">POST</span><code>/reqxml</code><span>{paramCount} 个参数</span><span>{formatBytes(new TextEncoder().encode(paramsText).length)}</span>
        <button className="lf-text-button" type="button" onClick={formatParams}>格式化</button>
      </div>
      <textarea aria-label="对比请求参数" className="lf-compare-request-input" value={paramsText} spellCheck={false} onChange={(event) => setParamsText(event.target.value)} placeholder="Action=49055&#10;serviceId=esb.wwygt.zhcx.cxkhxx" />
      <div className="lf-compare-request-foot">
        <span><b>A</b>{aAddress.trim() || "等待输入发送地址"}</span>
        <span><b>B</b>{bAddress.trim() || "等待输入发送地址"}</span>
      </div>
    </div>

    {result === undefined ? <div className="lf-panel lf-compare-empty">
      <span className="lf-compare-empty-icon"><WorkspaceIcon name="compare" /></span>
      <strong>输入两个发送地址，开始定位响应差异</strong>
      <p>两侧应答会先完整显示，再对比接口状态、响应耗时、JSON 字段和响应头。即使数据完全一致，也能查看两侧原始应答。</p>
    </div> : !result.ok ? <div className="lf-panel lf-compare-error"><WorkspaceIcon name="history" /><div><strong>无法完成响应对比</strong><span>{result.error}</span></div></div> : <>
      <CompareResponsePanels sideA={result.a!} sideB={result.b!} onFillJson={onFillJson} />

      <div className="lf-compare-comparison-heading"><div><h3>数据对比</h3><span>两侧应答已保留，以下为状态、耗时、字段与响应头差异。</span></div><small>总耗时 {result.durationMs ?? 0} ms</small></div>

      <div className="lf-compare-summary">
        <SummaryCard label="接口状态" tone={statusEqual ? "good" : "bad"}><strong className={sideA?.ok ? "good" : "bad"}>{statusLabel(sideA)}</strong><em>vs</em><strong className={sideB?.ok ? "good" : "bad"}>{statusLabel(sideB)}</strong><b className={statusEqual ? "good" : "bad"}>{statusEqual ? "一致" : "不同"}</b></SummaryCard>
        <SummaryCard label="响应耗时" tone={Math.abs(durationDelta) > 200 ? "warn" : "neutral"}><span>{sideA?.durationMs ?? "—"} ms</span><em>vs</em><span>{sideB?.durationMs ?? "—"} ms</span><b className={durationDelta > 0 ? "warn" : "good"}>{formatSigned(durationDelta, "ms")}</b></SummaryCard>
        <SummaryCard label="应答大小"><span>{sideA === undefined ? "—" : formatBytes(sideA.bodyBytes)}</span><em>vs</em><span>{sideB === undefined ? "—" : formatBytes(sideB.bodyBytes)}</span><b>{formatSigned(sizeDelta, "B")}</b></SummaryCard>
        <SummaryCard label="JSON 差异" tone={jsonComparison?.counts.total ? "bad" : "good"}><strong className="diff-total">{jsonComparison?.canCompare ? jsonComparison.counts.total : "—"}<small> 个字段</small></strong><div className="lf-compare-legend"><span className="added">+{jsonComparison?.counts.added ?? 0} 新增</span><span className="removed">−{jsonComparison?.counts.removed ?? 0} 缺失</span><span className="changed">~{jsonComparison?.counts.changed ?? 0} 变化</span><span className="type">↔{jsonComparison?.counts.typeChanged ?? 0} 类型</span></div></SummaryCard>
      </div>

      <div className="lf-compare-results-grid">
        <section className="lf-panel lf-compare-diffs-panel">
          <div className="lf-compare-panel-head"><div><h3>字段差异</h3><span>{jsonComparison?.counts.total ?? 0} 项</span></div><label><WorkspaceIcon name="search" className="lf-icon lf-icon-sm" /><input aria-label="搜索字段路径" placeholder="搜索字段路径" value={query} onChange={(event) => setQuery(event.target.value)} /></label></div>
          <div className="lf-compare-filter-row" role="tablist" aria-label="字段差异筛选">
            {(Object.keys(filterLabels) as DiffFilter[]).map((value) => <button className={filter === value ? "active" : ""} type="button" role="tab" aria-selected={filter === value} key={value} onClick={() => setFilter(value)}>{filterLabels[value]} <b>{value === "all" ? fields.length : value === "added" ? jsonComparison?.counts.added ?? 0 : value === "removed" ? jsonComparison?.counts.removed ?? 0 : (jsonComparison?.counts.changed ?? 0) + (jsonComparison?.counts.typeChanged ?? 0)}</b></button>)}
          </div>
          <div className="lf-compare-diff-columns"><span>字段路径</span><span>A · {sideA?.target.address ?? "地址 A"}</span><span>B · {sideB?.target.address ?? "地址 B"}</span><span>变化</span></div>
          <div className="lf-compare-diff-list">
            {jsonComparison?.canCompare === false ? <div className="lf-compare-diff-empty"><strong>应答无法按 JSON 字段比较</strong><span>{jsonComparison.parseErrorA ?? jsonComparison.parseErrorB}</span><p>两侧完整应答已在上方保留，仍可查看状态码、耗时和响应头差异。</p></div> : visibleFields.length === 0 ? <div className="lf-compare-diff-empty"><strong>{fields.length === 0 ? "应答字段一致" : "没有匹配的差异"}</strong><span>{fields.length === 0 ? "两个地址返回的 JSON 结构、类型和值一致。" : "调整筛选条件或搜索关键词。"}</span></div> : visibleFields.map((field) => <button className={`lf-compare-diff-row ${activeField?.path === field.path ? "selected" : ""}`} type="button" key={`${field.kind}-${field.path}`} onClick={() => setSelectedPath(field.path)}><code>{field.path}</code><span className="a">{compactValue(field.a, valuePresent(field, "a"))}</span><span className="b">{compactValue(field.b, valuePresent(field, "b"))}</span><DiffBadge kind={field.kind} /></button>)}
          </div>
        </section>

        <aside className="lf-compare-detail-panel">
          <section className="lf-panel">
            <div className="lf-compare-panel-head"><div><h3>字段详情</h3><span>{activeField === undefined ? "未选择字段" : kindLabels[activeField.kind]}</span></div></div>
            <FieldDetail field={activeField} onCopy={(path) => void copyPath(path)} />
          </section>
          <section className="lf-panel">
            <div className="lf-compare-panel-head"><div><h3>响应头差异</h3><span>{headerDiffs.length} 项</span></div></div>
            <HeaderDiffList diffs={headerDiffs} />
          </section>
        </aside>
      </div>
    </>}
  </section>;
}
