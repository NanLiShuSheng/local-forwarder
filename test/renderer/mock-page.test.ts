import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createDefaultConfig } from "../../src/core/config/model";
import type { CopyMockRulesResult, LogEntry, MockRule, ProxyInstanceSummary } from "../../src/shared/contracts";
import { ActivityDetailDialog } from "../../src/renderer/components/ActivityDetailDialog";
import { MockPage, createBlankMockRule, findMockBodyMatches, mockRuleListLabel, mockTestBodyForRule } from "../../src/renderer/components/MockPage";
import { QuickMockDialog, createEmptyQuickMockDraft, createQuickMockDraft, getQuickMockDraftError } from "../../src/renderer/components/QuickMockDialog";
import { ActivityPage } from "../../src/renderer/components/WorkspacePages";
import { ToastProvider } from "../../src/renderer/components/ToastProvider";
import { workspaceGroups } from "../../src/renderer/workspace-navigation";
import { formatMockBodyForEditing } from "../../src/shared/mock-rules";

const stopped = { state: "stopped" as const, requestCount: 0, tcpConnections: 0 };
const environment = (id: string, name: string, port: number): ProxyInstanceSummary => ({
  id,
  name,
  selected: false,
  bindHost: "127.0.0.1",
  port,
  target: "10.0.0.1:7779",
  loginCacheCount: 0,
  status: stopped,
});
const rule: MockRule = {
  id: "mock-login",
  name: "登录成功",
  enabled: true,
  method: "POST",
  match: "/api/login",
  matchType: "exact",
  status: 200,
  delayMs: 120,
  headers: { "content-type": "application/json; charset=utf-8" },
  body: "{\"ErrorNo\":\"0\"}",
};
const reqxmlRule: MockRule = {
  id: "mock-reqxml-187",
  name: "客户详情",
  enabled: true,
  method: "POST",
  match: "/reqxml",
  matchType: "exact",
  reqxmlAction: "187",
  reqxmlServiceId: "esb.customer.detail",
  status: 200,
  delayMs: 0,
  headers: { "content-type": "application/json; charset=utf-8" },
  body: "{\"customer\":\"mocked\"}",
};

function renderMockPage(mockRules: MockRule[] = [], logs: LogEntry[] = [], targets: ProxyInstanceSummary[] = [environment("second", "测试环境", 18081)]): string {
  return renderToStaticMarkup(createElement(ToastProvider, null, createElement(MockPage, {
    config: { ...createDefaultConfig(), mockRules },
    status: stopped,
    instanceId: "first",
    instanceName: "本地环境",
    instances: [environment("first", "本地环境", 18080), ...targets],
    logs,
    onSaveConfig: async () => true,
    onCopyMockRules: async (): Promise<CopyMockRulesResult> => ({ ok: true, copiedRuleCount: mockRules.length, copiedInstanceIds: ["second"] }),
    onTestMock: async () => ({ ok: true }),
    onFillJson: () => undefined,
    onNavigate: () => undefined,
    onFocusLog: () => undefined,
  })));
}

test("mock workspace renders an empty state and the complete rule editor", () => {
  const empty = renderMockPage();
  assert.match(empty, /Mock 数据/);
  assert.match(empty, /还没有 Mock 规则/);
  assert.match(empty, /从活动日志创建/);
  assert.match(empty, /新增 Mock/);
  assert.match(empty, /清空 Mock 数据/);
  assert.match(empty, />复制到环境<\/button>/);
  assert.match(empty, /title="当前没有可复制的 Mock 规则"[\s\S]*?>复制到环境<\/button>/);
  assert.doesNotMatch(empty, /新增 reqxml|新增规则/);
  assert.doesNotMatch(empty, /新增 Mock 数据/);

  const populated = renderMockPage([rule]);
  assert.match(populated, />复制到环境<\/button>/);
  assert.doesNotMatch(populated, /disabled=""[^>]*>复制到环境/);
  assert.match(populated, /登录成功/);
  assert.match(populated, /\/api\/login/);
  assert.match(populated, /规则测试/);
  assert.match(populated, /响应体/);
  assert.match(populated, /请求入参/);
  assert.match(populated, /aria-label="搜索响应体"/);
  assert.match(populated, /placeholder="搜索字段值"/);
  assert.match(populated, /aria-label="上一个响应体匹配"/);
  assert.match(populated, /aria-label="下一个响应体匹配"/);
  assert.match(populated, /aria-label="Mock 请求入参"/);
  assert.match(populated, /\{\n  &quot;ErrorNo&quot;: &quot;0&quot;\n\}/);
  assert.match(populated, />格式化<\/button>/);
  assert.match(populated, /最近命中/);
  assert.match(populated, /保存规则/);
  assert.match(populated, /120/);
  assert.match(populated, /lf-mock-editor-actions[\s\S]*?>删除<\/button><button class="lf-btn primary small"[^>]*>保存规则<\/button>/);
  assert.doesNotMatch(populated, /lf-mock-savebar|规则已启用|规则已停用|>停用<\/button>/);

  const reqxml = renderMockPage([reqxmlRule]);
  assert.match(reqxml, /reqxml 从请求入参自动提取功能号和 serviceId/);
  assert.match(reqxml, /<strong><span class="lf-mock-rule-action">187<\/span>\/detail<\/strong>/);
  assert.match(reqxml, /<code>POST \/reqxml<\/code>/);
  assert.match(reqxml, /action=187/);
  assert.match(reqxml, /serviceId=esb\.customer\.detail/);
  assert.doesNotMatch(reqxml, /aria-label="reqxml action"/);
  assert.doesNotMatch(reqxml, /aria-label="reqxml serviceId"/);
  assert.doesNotMatch(reqxml, /lf-mock-submatch-grid/);
});

test("finds response body field values case-insensitively and cycles through every match", () => {
  const body = '{"customerNo":"5940043","CustomerName":"张三","nested":{"customerNo":"5940043"}}';
  assert.deepEqual(findMockBodyMatches(body, "customerno").map((match) => body.slice(match.start, match.end)), [
    "customerNo",
    "customerNo",
  ]);
  assert.deepEqual(findMockBodyMatches(body, "customername").map((match) => body.slice(match.start, match.end)), ["CustomerName"]);
  assert.deepEqual(findMockBodyMatches(body, "5940043").map((match) => match.start), [15, 68]);
  assert.deepEqual(findMockBodyMatches(body, "   "), []);
});

test("searching does not move the editor cursor when response body content changes", async () => {
  const source = await readFile("src/renderer/components/MockPage.tsx", "utf8");
  assert.doesNotMatch(source, /useEffect\(\(\) => \{[\s\S]*?setSelectionRange\(activeBodyMatch\.start, activeBodyMatch\.end\)[\s\S]*?\}, \[activeBodyMatch, bodyDraft, bodySearch\]\)/);
  assert.match(source, /const updateBodySearch = \(value: string\) => \{[\s\S]*?findMockBodyMatches\(bodyDraft, value\)\[0\][\s\S]*?selectBodyMatchInEditor\(firstMatch\)/);
  assert.match(source, /onChange=\{\(event\) => updateBodySearch\(event\.target\.value\)\}/);
});

test("auto-formats compact JSON response bodies for editing while preserving non-JSON text", () => {
  assert.equal(formatMockBodyForEditing('{"ErrorNo":"0","data":{"id":1}}'), [
    "{",
    '  "ErrorNo": "0",',
    '  "data": {',
    '    "id": 1',
    "  }",
    "}",
  ].join("\n"));
  const formatted = '{\n  "ErrorNo": "0"\n}';
  assert.equal(formatMockBodyForEditing(formatted), formatted);
  assert.equal(formatMockBodyForEditing("ERRORNO=0"), "ERRORNO=0");
  assert.equal(formatMockBodyForEditing("[1,2,3]"), "[\n  1,\n  2,\n  3\n]");
});

test("mock rule list labels reqxml rules by action and the last serviceId segment", () => {
  assert.deepEqual(mockRuleListLabel(reqxmlRule), { title: "187/detail", subtitle: "POST /reqxml", action: "187" });
  assert.deepEqual(mockRuleListLabel({ ...reqxmlRule, reqxmlAction: "49055", reqxmlServiceId: "esb.wwygt.zhcx.cxkhxx" }), { title: "49055/cxkhxx", subtitle: "POST /reqxml", action: "49055" });
  assert.deepEqual(mockRuleListLabel({ ...reqxmlRule, reqxmlServiceId: undefined }), { title: "187", subtitle: "POST /reqxml", action: "187" });
  assert.deepEqual(mockRuleListLabel(rule), { title: "登录成功", subtitle: "/api/login" });
});

test("mock rule list highlights the reqxml function number with a distinct color", async () => {
  const [source, styles] = await Promise.all([
    readFile("src/renderer/components/MockPage.tsx", "utf8"),
    readFile("src/renderer/styles.css", "utf8"),
  ]);
  assert.match(source, /className="lf-mock-rule-action"/);
  assert.match(styles, /\.lf-mock-rule-action\s*\{[^}]*color:\s*var\(--info\)/);
});

test("blank mock rules are disabled until explicitly enabled", () => {
  const blank = createBlankMockRule("new-rule");
  assert.equal(blank.enabled, false);
  assert.equal(blank.method, "POST");
  assert.equal(blank.match, "/reqxml");
  assert.equal(blank.status, 200);
  assert.match(blank.body, /"ACTION"/);
});

test("new mock rules open a confirmation dialog before being added and can be cleared", async () => {
  const source = await readFile("src/renderer/components/MockPage.tsx", "utf8");
  assert.doesNotMatch(source, /latestReqxmlEntry|addReqxmlRule|onQuickMock/);
  assert.match(source, /const addMockRule = \(\) => setNewMockRule\(createBlankMockRule\(newRuleId\(\)\)\)/);
  assert.match(source, /const saveNewMockRule = async \(rule: MockRule\): Promise<boolean> => \{[\s\S]*?saveRules\(nextRules[\s\S]*?if \(!saved\) return false;[\s\S]*?setRules\(nextRules\)[\s\S]*?setNewMockRule\(undefined\)/);
  assert.match(source, /<QuickMockDialog[^>]*initialRule=\{newMockRule\}/);
  assert.match(source, /const clearMockRules = async \(\) => \{[\s\S]*?window\.confirm[\s\S]*?setRules\(nextRules\)[\s\S]*?saveRules\(nextRules, "已清空 Mock 数据"\)/);
  assert.match(source, /onFillJson\(testResult\.body/);
  assert.match(source, />JSON 可视化<\/button>/);
  assert.doesNotMatch(source, /testResult\.hitMock \? "MOCK"/);
});

test("the new mock dialog waits for confirmation and defaults to POST /reqxml", () => {
  const draft = createEmptyQuickMockDraft("new-mock");
  assert.equal(draft.method, "POST");
  assert.equal(draft.match, "/reqxml");
  const markup = renderToStaticMarkup(createElement(QuickMockDialog, {
    initialRule: draft,
    onClose: () => undefined,
    onSave: async () => true,
  }));
  assert.match(markup, /新增 Mock 数据/);
  assert.match(markup, /确认后才会加入规则列表/);
  assert.match(markup, /取消不会创建规则/);
  assert.match(markup, />确认新增<\/button>/);
  assert.doesNotMatch(markup, /保存并打开工作台/);
});

test("rule testing uses the editable request input and falls back to reqxml identifiers", () => {
  assert.equal(mockTestBodyForRule({ match: "/reqxml", requestParams: "POST /reqxml\n\naction=187&serviceId=esb.demo" }), "action=187&serviceId=esb.demo");
  assert.equal(mockTestBodyForRule({ match: "/reqxml", requestParams: "action=187\nserviceId=esb.demo" }), "action=187&serviceId=esb.demo");
  assert.equal(mockTestBodyForRule({ match: "/reqxml", requestParams: "action=188&USER_TOKEN=demo" }), "action=188&USER_TOKEN=demo");
  assert.equal(mockTestBodyForRule({ match: "/reqxml", reqxmlAction: "187", reqxmlServiceId: "esb.demo" }), "action=187&serviceId=esb.demo");
  assert.equal(mockTestBodyForRule({ match: "/api/user" }), "");
});

test("mock navigation and activity row actions are wired into the workspace", async () => {
  const appSource = await readFile("src/renderer/App.tsx", "utf8");
  assert.deepEqual(workspaceGroups.run.items.map((item) => item.route), ["workbench", "debug", "activity", "json", "mock", "local-service"]);
  assert.match(appSource, /<PagePane active=\{route === "mock"\}>/);
  assert.match(appSource, /<MockPage key=\{selectedInstance\?\.id/);
  assert.match(appSource, /onTestMock=\{\(request\) => window\.forwarder\.testMock\(request\)\}/);
  assert.match(appSource, /<MockPage[\s\S]*?onFillJson=\{fillJsonPreview\}/);
  assert.match(appSource, /<QuickMockDialog/);
  assert.match(appSource, /<ActivityPage[^>]*onFillJson=\{fillJsonPreview\}[^>]*onQuickMock=\{setQuickMockEntry\}/);
  assert.match(appSource, /<ActivityDetailDialog[\s\S]*?onQuickMock=\{\(entry\) => \{ setActivityDetailEntry\(undefined\); setQuickMockEntry\(entry\); \}\}/);
  assert.match(appSource, /const saveQuickMock = async \(rule: MockRule, openWorkspace: boolean\)/);

  const entry: LogEntry = {
    timestamp: new Date().toISOString(),
    level: "info",
    message: "GET /api/orders",
    requestPath: "/api/orders",
    statusCode: 200,
    responseData: "[]",
  };
  const activity = renderToStaticMarkup(createElement(ActivityPage, {
    logs: [entry],
    onClear: async () => true,
    onInspect: () => undefined,
    onFillJson: () => undefined,
    onQuickMock: () => undefined,
  }));
  assert.match(activity, /快速 Mock/);
  assert.match(activity, /JSON 可视化/);

  const detail = renderToStaticMarkup(createElement(ActivityDetailDialog, {
    entry,
    onClose: () => undefined,
    onFillJson: () => undefined,
    onQuickMock: () => undefined,
  }));
  assert.match(detail, /快速 Mock/);
  assert.match(appSource, /<ActivityDetailDialog/);
});

test("mock page saves dirty rules before copying and exposes the environment dialog", async () => {
  const [appSource, mockSource, usageSource] = await Promise.all([
    readFile("src/renderer/App.tsx", "utf8"),
    readFile("src/renderer/components/MockPage.tsx", "utf8"),
    readFile("test/renderer/usage-tracking.test.ts", "utf8"),
  ]);

  assert.match(appSource, /instanceId=\{selectedInstance\?\.id \?\? ""\}/);
  assert.match(appSource, /instances=\{instances\}/);
  assert.match(appSource, /onCopyMockRules=\{\(sourceInstanceId, targetInstanceIds\) => window\.forwarder\.copyMockRules\(sourceInstanceId, targetInstanceIds\)\}/);
  assert.match(mockSource, /const copyRulesToEnvironments = async \(targetIds: string\[\]\): Promise<CopyMockRulesResult>/);
  assert.match(mockSource, /if \(dirtyRef\.current && !await saveDraft\(\)\)/);
  assert.match(mockSource, /onCopyMockRules\(instanceId, targetIds\)/);
  assert.match(mockSource, /trackUsage\("mock_copy", "success"\)/);
  assert.match(mockSource, /trackUsage\("mock_copy", "failure"\)/);
  assert.match(mockSource, /trackUsage\("mock_copy", "canceled"\)/);
  assert.match(mockSource, /<CopyMockDialog/);
  assert.match(usageSource, /"mock_copy"/);
});

test("recent mock hits are clickable and navigate to a focused activity record", async () => {
  const hit: LogEntry = {
    timestamp: "2026-11-30T06:00:00.000Z",
    level: "info",
    message: "POST /api/login",
    requestPath: "/api/login",
    statusCode: 200,
    durationMs: 15,
    mockRuleId: rule.id,
    mockRuleName: rule.name,
  };
  const markup = renderMockPage([rule], [hit]);
  assert.match(markup, /<button[^>]*class="lf-mock-hit-row"[^>]*title="在活动中定位这条记录"/);
  assert.match(markup, /aria-label="在活动中定位 [^"]*\/api\/login"/);
  assert.match(markup, /class="lf-mock-hit-tail"><b>200<\/b><span aria-hidden="true">›<\/span>/);

  const [appSource, mockSource] = await Promise.all([
    readFile("src/renderer/App.tsx", "utf8"),
    readFile("src/renderer/components/MockPage.tsx", "utf8"),
  ]);
  assert.match(mockSource, /onClick=\{\(\) => onFocusLog\(entry\)\}/);
  assert.match(appSource, /const focusActivityLog = useCallback\(\(entry: LogEntry\) => \{[\s\S]*?setActivityFocus[\s\S]*?navigate\("activity"\)/);
  assert.match(appSource, /<ActivityPage logs=\{logs\}[\s\S]*?focusRequest=\{activityFocus\}/);
  assert.match(appSource, /onFocusLog=\{focusActivityLog\}/);
});

test("quick mock dialog backfills request parameters and response for direct editing", () => {
  const entry: LogEntry = {
    timestamp: new Date().toISOString(),
    level: "info",
    message: "POST /api/login?from=app",
    requestPath: "/api/login",
    requestParams: "POST /api/login?from=app\n\nUSERCODE=demo",
    statusCode: 201,
    responseData: "{\"ErrorNo\":\"0\"}",
  };
  const draft = createQuickMockDraft(entry, "quick-login");
  assert.equal(draft.method, "POST");
  assert.equal(draft.match, "/api/login");
  assert.equal(draft.status, 201);
  assert.equal(draft.requestParams, "from=app\nUSERCODE=demo");
  assert.equal(draft.body, "{\"ErrorNo\":\"0\"}");
  assert.equal(getQuickMockDraftError(draft), undefined);
  assert.match(getQuickMockDraftError({ ...draft, match: "/reqlocal" }) ?? "", /内置接口/);
  assert.match(getQuickMockDraftError({ ...draft, status: 700 }) ?? "", /状态码/);

  const markup = renderToStaticMarkup(createElement(QuickMockDialog, {
    entry,
    onClose: () => undefined,
    onSave: async () => true,
  }));
  assert.match(markup, /快速创建 Mock/);
  assert.match(markup, /请求参数/);
  assert.match(markup, /USERCODE=demo/);
  assert.match(markup, /应答数据/);
  assert.match(markup, /ErrorNo/);
  assert.match(markup, /保存 Mock/);
  assert.match(markup, /保存并打开工作台/);
});

test("quick mock extracts reqxml identity from request parameters for targeted matching", () => {
  const entry: LogEntry = {
    timestamp: new Date().toISOString(),
    level: "info",
    message: "POST /reqxml",
    requestPath: "/reqxml",
    requestParams: "POST /reqxml\n\nintactToServer=(%24IntactToServer)&Tfrom=iphone&action=187&serviceId=esb.customer.detail&USER_TOKEN=demo",
    statusCode: 200,
    responseData: "{\"customer\":\"mocked\"}",
  };
  const draft = createQuickMockDraft(entry, "quick-reqxml");
  assert.equal(draft.match, "/reqxml");
  assert.equal(draft.reqxmlAction, "187");
  assert.equal(draft.reqxmlServiceId, "esb.customer.detail");
  assert.equal(draft.name, "POST /reqxml · action=187 · serviceId=esb.customer.detail");
  assert.equal(getQuickMockDraftError(draft), undefined);

  const markup = renderToStaticMarkup(createElement(QuickMockDialog, {
    entry,
    onClose: () => undefined,
    onSave: async () => true,
  }));
  assert.match(markup, /reqxml 从请求参数自动提取功能号和 serviceId/);
  assert.match(markup, /action=187/);
  assert.match(markup, /serviceId=esb\.customer\.detail/);
  assert.doesNotMatch(markup, /aria-label="reqxml action"/);
  assert.doesNotMatch(markup, /aria-label="reqxml serviceId"/);
  assert.doesNotMatch(markup, /lf-quick-mock-reqxml-grid/);
});
