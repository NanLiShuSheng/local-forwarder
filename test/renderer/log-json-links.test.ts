import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ActivityDetailDialog, resolveActivityDetailNavigation } from "../../src/renderer/components/ActivityDetailDialog";
import { LogPanel } from "../../src/renderer/components/LogPanel";
import { ActivityPage, activityVisibleCountForTarget, isSameActivityLogEntry } from "../../src/renderer/components/WorkspacePages";
import { WorkspaceDock } from "../../src/renderer/components/WorkspaceChrome";
import type { LogEntry } from "../../src/shared/contracts";

const responseLog: LogEntry = {
  timestamp: "2026-11-23T10:00:00.000Z",
  level: "info",
  message: "POST /reqxml",
  direction: "outbound",
  protocol: "http",
  statusCode: 200,
  durationMs: 18,
  requestType: "http",
  requestPath: "/reqxml",
  requestParams: "POST /reqxml\n\nAction=49055&serviceId=esb.wwygt.zhcx.cxzjzhxx",
  responseData: '{"ERRORNO":"0"}',
};

function renderActivity(entry: LogEntry): string {
  return renderToStaticMarkup(createElement(ActivityPage, {
    logs: [entry],
    onClear: async () => true,
    onInspect: () => undefined,
    onFillJson: () => undefined,
    onQuickMock: () => undefined,
  }));
}

function renderActivityDetail(entry: LogEntry, onQuickMock?: (entry: LogEntry) => void): string {
  return renderToStaticMarkup(createElement(ActivityDetailDialog, {
    entry,
    onClose: () => undefined,
    onFillJson: () => undefined,
    ...(onQuickMock === undefined ? {} : { onQuickMock }),
  }));
}

test("activity details and rows keep response actions without the old view action", () => {
  const activity = renderActivity(responseLog);
  assert.match(activity, /<h1>日志<\/h1>/);
  assert.doesNotMatch(activity, /<h1>活动<\/h1>/);
  assert.match(activity, /JSON 可视化/);
  assert.match(activity, /快速 Mock/);
  assert.doesNotMatch(activity, />查看<\/button>/);

  const detail = renderActivityDetail(responseLog);
  assert.match(detail, /请求参数/);
  assert.match(detail, /应答数据/);
  assert.match(detail, /复制全部/);
  assert.match(detail, /全屏/);
  assert.match(detail, /JSON 可视化/);

  const panel = renderToStaticMarkup(createElement(LogPanel, {
    logs: [responseLog],
    selected: responseLog,
    onSelect: () => undefined,
    onClear: async () => true,
    onFillJson: () => undefined,
  }));
  assert.match(panel, /JSON 可视化/);

  const dock = renderToStaticMarkup(createElement(WorkspaceDock, {
    logs: [responseLog],
    selected: responseLog,
    tab: "request",
    onTabChange: () => undefined,
    onSelectLog: () => undefined,
    onClear: () => undefined,
    onClose: () => undefined,
    onFillJson: () => undefined,
    onInspect: () => undefined,
  }));
  assert.match(dock, /JSON 可视化/);
  assert.match(dock, /查看详情/);
});

test("activity detail navigation moves through the ordered log list", () => {
  const newer = { ...responseLog, timestamp: "2026-11-23T10:00:02.000Z", message: "POST /reqxml newer" };
  const older = { ...responseLog, timestamp: "2026-11-23T10:00:00.000Z", message: "POST /reqxml older" };
  const ordered = [newer, responseLog, older];

  const middle = resolveActivityDetailNavigation(ordered, responseLog);
  assert.equal(middle.index, 1);
  assert.equal(middle.total, 3);
  assert.equal(middle.previous, newer);
  assert.equal(middle.next, older);
  assert.equal(resolveActivityDetailNavigation(ordered, newer).previous, undefined);
  assert.equal(resolveActivityDetailNavigation(ordered, older).next, undefined);

  const markup = renderToStaticMarkup(createElement(ActivityDetailDialog, {
    entry: responseLog,
    entries: ordered,
    onClose: () => undefined,
    onNavigate: () => undefined,
    onFillJson: () => undefined,
  }));
  assert.match(markup, /上一条/);
  assert.match(markup, /2 \/ 3/);
  assert.match(markup, /下一条/);
});

test("log surfaces hide the JSON action when no response body exists", () => {
  const entry = { ...responseLog, responseData: "" };
  assert.doesNotMatch(renderActivity(entry), /JSON 可视化/);
  assert.doesNotMatch(renderActivityDetail(entry), /JSON 可视化/);
  assert.match(renderActivityDetail(entry), /无应答数据/);
});

test("log surfaces label reqxml rows with the action and service id like the legacy client", () => {
  const expected = /reqxml\/<span class="log-request-action">49055<\/span>\/esb\.wwygt\.zhcx\.cxzjzhxx/;
  assert.match(renderActivity(responseLog), expected);
  assert.match(renderActivity(responseLog), /快速 Mock/);
  assert.match(renderActivityDetail(responseLog, () => undefined), /快速 Mock/);
  assert.match(renderActivityDetail(responseLog), /Action 49055/);
  assert.match(renderActivityDetail(responseLog), /esb\.wwygt\.zhcx\.cxzjzhxx/);

  const dock = renderToStaticMarkup(createElement(WorkspaceDock, {
    logs: [responseLog],
    selected: responseLog,
    tab: "request",
    onTabChange: () => undefined,
    onSelectLog: () => undefined,
    onClear: () => undefined,
    onClose: () => undefined,
    onFillJson: () => undefined,
  }));
  assert.match(dock, expected);
  assert.doesNotMatch(renderActivity(responseLog), /HTTP \/reqxml/);
});

test("activity rows are fully clickable, keep JSON and mock actions, and highlight mock hits", async () => {
  const requestLog: LogEntry = {
    ...responseLog,
    message: "GET /api/orders?from=app",
    requestPath: "/api/orders",
    requestParams: "GET /api/orders?from=app",
  };
  const activity = renderActivity(requestLog);
  assert.doesNotMatch(activity, /<th>环境<\/th>/);
  assert.match(activity, /<th>事件<\/th>/);
  assert.match(activity, /<th>状态<\/th>/);
  assert.match(activity, /class="lf-activity-event-text"[^>]*>\/api\/orders\?from=app</);
  assert.doesNotMatch(activity, />GET \/api\/orders/);
  assert.match(activity, /class="lf-cell-mono lf-act-status" title="HTTP 200">200</);
  assert.doesNotMatch(activity, /含应答数据/);
  assert.match(activity, /<th>操作<\/th>/);
  assert.match(activity, /JSON 可视化/);
  assert.match(activity, /快速 Mock/);
  assert.doesNotMatch(activity, />查看<\/button>/);
  assert.match(activity, /class="lf-act-actions"/);
  assert.match(activity, /<tr[^>]*class="lf-activity-row"[^>]*tabindex="0"[^>]*title="点击查看详情"/);

  const mockActivity = renderActivity({ ...responseLog, mockRuleId: "mock-login", mockRuleName: "登录成功" });
  assert.match(mockActivity, /class="lf-status-badge mock" title="命中 登录成功">MOCK</);
  assert.doesNotMatch(mockActivity, /lf-mock-badge/);
  assert.equal((mockActivity.match(/>MOCK</g) ?? []).length, 1);

  const styles = await readFile("src/renderer/styles.css", "utf8");
  assert.match(styles, /\.lf-activity-table\s*\{[^}]*min-width:\s*860px[^}]*table-layout:\s*fixed/);
  assert.match(styles, /\.lf-activity-table \.lf-act-col-status\s*\{[^}]*width:\s*72px/);
  assert.match(styles, /\.lf-activity-table \.lf-act-col-actions\s*\{[^}]*width:\s*178px/);
  assert.match(styles, /\.lf-activity-table tbody tr\.lf-activity-row\s*\{[^}]*cursor:\s*pointer/);
  assert.match(styles, /\.lf-activity-table td\.lf-act-actions \.lf-row-actions\s*\{[^}]*justify-content:\s*flex-end/);
  assert.match(styles, /\.lf-activity-detail-overlay\s*\{[^}]*position:\s*fixed[^}]*z-index:\s*110/);
  assert.match(styles, /\.lf-activity-detail-dialog\s*\{[^}]*width:\s*min\(1560px,\s*100%\)[^}]*height:\s*min\(930px,\s*100%\)/);
  assert.match(styles, /\.lf-activity-detail-body\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\) minmax\(0,\s*1fr\)/);
  assert.match(styles, /\.lf-activity-detail-code > pre\s*\{[^}]*white-space:\s*pre-wrap[^}]*overflow-wrap:\s*anywhere/);
  assert.match(styles, /\.lf-status-badge\.mock\s*\{[^}]*color:\s*var\(--lf-purple\)/);
  assert.doesNotMatch(styles, /\.lf-mock-badge\s*\{/);
});

test("activity focus requests highlight and reveal the matching record", async () => {
  const target: LogEntry = {
    ...responseLog,
    message: "POST /api/orders",
    requestPath: "/api/orders",
    durationMs: 21,
    mockRuleId: "mock-orders",
    mockRuleName: "订单 Mock",
  };
  assert.equal(isSameActivityLogEntry({ ...target }, target), true);
  assert.equal(isSameActivityLogEntry({ ...target, requestPath: "/api/other" }, target), false);

  const markup = renderToStaticMarkup(createElement(ActivityPage, {
    logs: [responseLog, target],
    onClear: async () => true,
    onInspect: () => undefined,
    onFillJson: () => undefined,
    onQuickMock: () => undefined,
    focusRequest: { entry: target, nonce: 1 },
  }));
  assert.match(markup, /<tr[^>]*class="lf-activity-row lf-activity-focused"[^>]*tabindex="-1"[^>]*aria-current="true"/);
  assert.equal((markup.match(/lf-activity-focused/g) ?? []).length, 1);

  const source = await readFile("src/renderer/components/WorkspacePages.tsx", "utf8");
  assert.match(source, /setQuery\(""\);[\s\S]*?setKind\("all"\)/);
  assert.match(source, /focusedRowRef\.current[\s\S]*?scrollIntoView\(\{ block: "center", behavior: "auto" \}\)/);
  assert.match(source, /row\.focus\(\{ preventScroll: true \}\)/);
});

/** 验证 240 条匹配日志只渲染首屏 200 行，并显示继续加载的“显示更多”入口。 */
test("activity renders a bounded first page instead of every matching log", () => {
  const logs = Array.from({ length: 240 }, (_, index): LogEntry => ({
    ...responseLog,
    timestamp: `2026-11-23T10:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
    message: `GET /api/item-${index}`,
    requestPath: `/api/item-${index}`,
  }));
  const markup = renderToStaticMarkup(createElement(ActivityPage, {
    logs,
    onClear: async () => true,
    onInspect: () => undefined,
    onFillJson: () => undefined,
    onQuickMock: () => undefined,
  }));

  assert.equal((markup.match(/lf-act-time/g) ?? []).length, 200);
  assert.match(markup, /显示更多/);
});

/** 验证聚焦最新日志保持 200 条首屏，而聚焦更早日志时扩展到足以包含目标的 240 条。 */
test("activity focus expands the first page when the target is older than it", () => {
  const logs = Array.from({ length: 240 }, (_, index): LogEntry => ({
    ...responseLog,
    timestamp: `2026-11-23T10:00:${String(index % 60).padStart(2, "0")}.000Z`,
    message: `GET /api/item-${index}`,
    requestPath: `/api/item-${index}`,
  }));

  assert.equal(activityVisibleCountForTarget(logs, logs.at(-1)), 200);
  assert.equal(activityVisibleCountForTarget(logs, logs[0]), 240);
});

test("App routes activity details through the shared JSON prefill and closes the detail dialog", async () => {
  const source = await readFile("src/renderer/App.tsx", "utf8");
  assert.match(source, /<ActivityPage logs=\{logs\} active=\{route === "activity"\} onClear=\{clearLogs\} onInspect=\{inspectLog\} onFillJson=\{fillJsonPreview\} onQuickMock=\{setQuickMockEntry\} \/>/);
  assert.match(source, /const inspectLog = \(entry: LogEntry, entries\?: readonly LogEntry\[\]\) => \{\s*setActivityDetailEntry\(entry\);\s*setActivityDetailEntries\(entries \?\? logs\.slice\(\)\.reverse\(\)\);\s*\};/);
  assert.match(source, /<ActivityDetailDialog[^\n]*entry=\{activityDetailEntry\}[^\n]*entries=\{activityDetailEntries\}[^\n]*onClose=\{\(\) => setActivityDetailEntry\(undefined\)\}[^\n]*onNavigate=\{setActivityDetailEntry\}[^\n]*onFillJson=\{\(text\) => \{ setActivityDetailEntry\(undefined\); fillJsonPreview\(text\); \}\}/);
  assert.match(source, /<ActivityDetailDialog[^\n]*onQuickMock=\{\(entry\) => \{ setActivityDetailEntry\(undefined\); setQuickMockEntry\(entry\); \}\}/);
  assert.match(source, /<WorkspaceDock logs=\{logs\}[\s\S]*?onFillJson=\{fillJsonPreview\} onInspect=\{inspectLog\}/);
  assert.match(source, /const fillJsonPreview = \(text: string\) => \{[\s\S]*?setJsonPrefill\(responseTextToJsonPreview\(text\)\);[\s\S]*?setDockOpen\(false\);[\s\S]*?navigate\("json"\);/);
});
