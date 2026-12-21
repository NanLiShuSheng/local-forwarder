import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createDefaultConfig } from "../../src/core/config/model";
import type { CopyMockRulesResult, LogEntry, MockRule, ProxyInstanceSummary } from "../../src/shared/contracts";
import { ActivityDetailDialog } from "../../src/renderer/components/ActivityDetailDialog";
import { MockJsonTreeEditorDialog } from "../../src/renderer/components/MockJsonTreeEditorDialog";
import { MockPayloadEditorDialog } from "../../src/renderer/components/MockPayloadEditorDialog";
import { MockResponseEditorDialog } from "../../src/renderer/components/MockResponseEditorDialog";
import { MockPage, createBlankMockRule, mockRuleListLabel, mockTestBodyForRule, summarizeMockRequestParams, summarizeMockResponseBody } from "../../src/renderer/components/MockPage";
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
const alternativeRule: MockRule = {
  ...rule,
  id: "mock-alternatives",
  name: "客户状态",
  body: "{\"items\":[]}",
  responseAlternatives: [
    { id: "customer", name: "客户信息", body: "{\"customer\":\"张三\"}" },
    { id: "empty", name: "空列表", body: "{\"items\":[]}" },
  ],
  activeResponseAlternativeId: "empty",
};

function renderMockPage(mockRules: MockRule[] = [], targets: ProxyInstanceSummary[] = [environment("second", "测试环境", 18081)]): string {
  return renderToStaticMarkup(createElement(ToastProvider, null, createElement(MockPage, {
    config: { ...createDefaultConfig(), mockRules },
    status: stopped,
    instanceId: "first",
    instanceName: "本地环境",
    instances: [environment("first", "本地环境", 18080), ...targets],
    onSaveConfig: async () => true,
    onCopyMockRules: async (): Promise<CopyMockRulesResult> => ({ ok: true, copiedRuleCount: mockRules.length, copiedInstanceIds: ["second"] }),
    onNavigate: () => undefined,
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
  assert.match(populated, /请求入参/);
  assert.match(populated, />编辑入参<\/button>/);
  assert.match(populated, /应答数据/);
  assert.match(populated, />编辑应答<\/button>/);
  assert.doesNotMatch(populated, />管理备选<\/button>/);
  assert.doesNotMatch(populated, /当前应答备选/);
  assert.match(populated, /lf-mock-payload-preview/);
  assert.match(populated, /\{\n  &quot;ErrorNo&quot;: &quot;0&quot;\n\}/);
  assert.doesNotMatch(populated, /aria-label="Mock 请求入参"/);
  assert.doesNotMatch(populated, /aria-label="Mock 响应体"/);
  assert.doesNotMatch(populated, /aria-label="搜索响应体"/);
  assert.doesNotMatch(populated, />树形编辑<\/button>/);
  assert.doesNotMatch(populated, /lf-mock-request-input|lf-mock-body-editor/);
  assert.doesNotMatch(populated, /<textarea/);
  assert.doesNotMatch(populated, /规则测试/);
  assert.doesNotMatch(populated, /最近命中/);
  assert.doesNotMatch(populated, /从真实响应开始/);
  assert.doesNotMatch(populated, /lf-mock-side/);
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

test("the JSON tree editor renders tree, inspector, source mode and apply controls", async () => {
  const body = JSON.stringify({
    code: "0000",
    data: {
      customer: { name: "张三", level: "VIP" },
      items: [{ id: 1 }, { id: 2 }],
    },
  });
  const markup = renderToStaticMarkup(createElement(MockJsonTreeEditorDialog, {
    title: "客户详情",
    subtitle: "POST /reqxml",
    body,
    onClose: () => undefined,
    onApply: () => undefined,
  }));
  assert.match(markup, /Mock 响应体 · 树形编辑/);
  assert.match(markup, /客户详情/);
  assert.match(markup, /树形编辑/);
  assert.match(markup, /源码编辑/);
  assert.match(markup, /aria-label="搜索 JSON 字段或值"/);
  assert.match(markup, /JSON 结构/);
  assert.match(markup, /aria-label="Mock 响应 JSON 结构"/);
  assert.match(markup, /节点属性/);
  assert.match(markup, /aria-label="JSON 节点类型"/);
  assert.match(markup, /替换子树/);
  assert.match(markup, /新增字段/);
  assert.match(markup, /新增数组项/);
  assert.match(markup, />应用修改<\/button>/);

  const [mockSource, dialogSource, responseEditorSource] = await Promise.all([
    readFile("src/renderer/components/MockPage.tsx", "utf8"),
    readFile("src/renderer/components/MockJsonTreeEditorDialog.tsx", "utf8"),
    readFile("src/renderer/components/MockResponseEditorDialog.tsx", "utf8"),
  ]);
  assert.match(mockSource, /<MockPayloadEditorDialog[\s\S]*?kind="request"[\s\S]*?onApply=\{applyRequestParams\}/);
  assert.doesNotMatch(mockSource, /<MockJsonTreeEditorDialog|MockResponseAlternativesDialog/);
  assert.match(mockSource, /<MockResponseEditorDialog[\s\S]*?onApply=\{applyResponseAlternatives\}/);
  assert.match(mockSource, /withMockRuleResponseAlternatives\(rule, alternatives, activeAlternativeId\)/);
  assert.match(responseEditorSource, /<MockJsonTreeEditorDialog[\s\S]*?hideHeader[\s\S]*?onDraftChange=\{updateDraftBody\}/);
  assert.match(responseEditorSource, /<MockPayloadEditorDialog[\s\S]*?hideHeader[\s\S]*?onDraftChange=\{updateDraftBody\}/);
  assert.match(dialogSource, /parseJsonTreeDocument/);
  assert.match(dialogSource, /setJsonTreeValueAtPath/);
  assert.match(dialogSource, /JSON\.stringify\(committedDraft, null, 2\)/);
});

test("mock response alternatives are managed inside the response editor", () => {
  const page = renderMockPage([alternativeRule]);
  assert.match(page, /客户状态/);
  assert.doesNotMatch(page, /当前应答备选|管理备选/);
  assert.match(page, />空列表<\/span>/);
  assert.match(page, /共 2 个应答备选 · 当前：空列表/);
  assert.match(page, /&quot;items&quot;: \[\]/);
  assert.doesNotMatch(page, /&quot;customer&quot;: &quot;张三&quot;/);

  const dialog = renderToStaticMarkup(createElement(MockResponseEditorDialog, {
    rule: alternativeRule,
    onClose: () => undefined,
    onApply: () => undefined,
  }));
  assert.match(dialog, /aria-label="编辑 Mock 应答及应答备选"/);
  assert.match(dialog, /应答备选/);
  assert.match(dialog, /2 个 · 均在本弹窗完成/);
  assert.match(dialog, /正在编辑“空列表”/);
  assert.match(dialog, /当前应答：空列表/);
  assert.match(dialog, /当前应答<\/button>/);
  assert.match(dialog, />应用修改<\/button>/);
  assert.doesNotMatch(dialog, /Mock 响应体 · 树形编辑/);
  assert.doesNotMatch(dialog, /Mock 应答数据/);
});

test("applying mock payload edits persists and hot-reloads immediately", async () => {
  const [mockSource, payloadSource, jsonSource, responseSource] = await Promise.all([
    readFile("src/renderer/components/MockPage.tsx", "utf8"),
    readFile("src/renderer/components/MockPayloadEditorDialog.tsx", "utf8"),
    readFile("src/renderer/components/MockJsonTreeEditorDialog.tsx", "utf8"),
    readFile("src/renderer/components/MockResponseEditorDialog.tsx", "utf8"),
  ]);

  assert.match(mockSource, /const persistRules = async \(nextRules: MockRule\[\], successMessage: string\): Promise<boolean>/);
  assert.match(mockSource, /const applyRequestParams = async[\s\S]*?await persistRules\(nextRules, "请求入参已保存并实时生效"\)[\s\S]*?if \(saved\) setRequestEditorOpen\(false\)/);
  assert.match(mockSource, /const applyResponseAlternatives = async[\s\S]*?withMockRuleResponseAlternatives\(rule, alternatives, activeAlternativeId\)[\s\S]*?await persistRules\(nextRules, "应答及备选已保存并实时生效"\)[\s\S]*?if \(saved\) setResponseEditorOpen\(false\)/);
  assert.doesNotMatch(mockSource, /点击“保存规则”后持久化/);

  assert.match(payloadSource, /await onApply\(draft\)/);
  assert.match(payloadSource, /正在保存并实时生效/);
  assert.doesNotMatch(payloadSource, /应用后再点击“保存规则”持久化/);
  assert.match(jsonSource, /await onApply\(formattedBody\)/);
  assert.match(jsonSource, /正在保存并实时生效/);
  assert.doesNotMatch(jsonSource, /应用后仍需点击“保存规则”才会持久化/);
  assert.match(responseSource, /return await onApply\(normalized, active\.id\)/);
  assert.match(responseSource, /应用后立即保存并生效/);
});

test("plain text response alternatives use the same embedded editor shell", () => {
  const textRule: MockRule = {
    ...alternativeRule,
    body: "OK",
    responseAlternatives: [
      { id: "json", name: "JSON 回执", body: "{\"ok\":true}" },
      { id: "plain", name: "纯文本回执", body: "OK" },
    ],
    activeResponseAlternativeId: "plain",
  };
  const dialog = renderToStaticMarkup(createElement(MockResponseEditorDialog, {
    rule: textRule,
    onClose: () => undefined,
    onApply: () => undefined,
  }));

  assert.match(dialog, /aria-label="编辑 Mock 应答及应答备选"/);
  assert.match(dialog, /2 个 · 均在本弹窗完成/);
  assert.match(dialog, /正在编辑“纯文本回执”/);
  assert.match(dialog, /当前应答：纯文本回执/);
  assert.match(dialog, /输入内容/);
  assert.match(dialog, /纯文本应答/);
  assert.match(dialog, /aria-label="Mock 应答数据"/);
  assert.match(dialog, />应用修改<\/button>/);
  assert.doesNotMatch(dialog, /Mock 应答数据 ·|Mock 响应体 · 树形编辑/);
});

test("the JSON tree editor marks stringified JSON nodes as expandable", async () => {
  const body = JSON.stringify({
    CZZJMMZH: JSON.stringify('[{"zzhbz":"1","zhzt":"0"}]'),
  });
  const markup = renderToStaticMarkup(createElement(MockJsonTreeEditorDialog, {
    title: "客户详情",
    subtitle: "POST /reqxml",
    body,
    onClose: () => undefined,
    onApply: () => undefined,
  }));
  assert.match(markup, /lf-mock-json-tree-json-badge/);
  assert.match(markup, />JSON ×2<\/span>/);

  const dialogSource = await readFile("src/renderer/components/MockJsonTreeEditorDialog.tsx", "utf8");
  assert.match(dialogSource, /parseJsonStringContainer/);
  assert.match(dialogSource, /encodeJsonStringLayers/);
  assert.match(dialogSource, /保留字符串外壳/);
});

test("mock payload summaries stay compact and never expose inline editors", () => {
  const request = summarizeMockRequestParams("action=187&serviceId=esb.customer.detail");
  assert.equal(request.empty, false);
  assert.match(request.meta, /2 个参数/);
  assert.match(request.preview, /action=187/);
  assert.match(request.preview, /serviceId=esb\.customer\.detail/);

  const response = summarizeMockResponseBody('{"ErrorNo":"0","data":{"id":1}}');
  assert.equal(response.empty, false);
  assert.match(response.meta, /JSON 对象/);
  assert.match(response.meta, /节点/);
  assert.match(response.preview, /\n  "ErrorNo"/);

  assert.equal(summarizeMockResponseBody("plain text").meta.startsWith("纯文本"), true);
  assert.equal(summarizeMockResponseBody("").empty, true);
});

test("request parameters are edited in a dialog with formatting and reqxml identity", () => {
  const markup = renderToStaticMarkup(createElement(MockPayloadEditorDialog, {
    kind: "request",
    title: "客户详情",
    subtitle: "POST /reqxml",
    value: "action=187&serviceId=esb.customer.detail&USER_TOKEN=demo",
    maxBytes: 16_384,
    reqxmlMatch: true,
    onClose: () => undefined,
    onApply: () => undefined,
  }));
  assert.match(markup, /编辑请求入参/);
  assert.match(markup, /aria-label="Mock 请求入参"/);
  assert.match(markup, />格式化参数<\/button>/);
  assert.match(markup, /action=187/);
  assert.match(markup, /serviceId=esb\.customer\.detail/);
  assert.match(markup, />应用修改<\/button>/);
  assert.match(markup, />取消<\/button>/);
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

test("mock request body derivation uses the editable request input and falls back to reqxml identifiers", () => {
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
  assert.match(appSource, /<QuickMockDialog/);
  assert.match(appSource, /<ActivityPage[^>]*onFillJson=\{fillJsonPreview\}[^>]*onQuickMock=\{setQuickMockEntry\}/);
  assert.match(appSource, /<ActivityDetailDialog[\s\S]*?onQuickMock=\{\(entry\) => \{ setActivityDetailEntry\(undefined\); setQuickMockEntry\(entry\); \}\}/);
  assert.match(appSource, /const saveQuickMock = async \(rule: MockRule, openWorkspace: boolean\)/);
  assert.match(appSource, /upsertQuickMockRule\(config\.mockRules \?\? \[\], rule,/);
  assert.doesNotMatch(appSource, /mockRules: \[rule, \.\.\.\(config\.mockRules \?\? \[\]\)\]/);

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

test("mock page hides the former rule-test and recent-hit column", async () => {
  const [markup, source, styles] = await Promise.all([
    Promise.resolve(renderMockPage([rule])),
    readFile("src/renderer/components/MockPage.tsx", "utf8"),
    readFile("src/renderer/styles.css", "utf8"),
  ]);
  assert.doesNotMatch(markup, /规则测试/);
  assert.doesNotMatch(markup, /最近命中/);
  assert.doesNotMatch(markup, /从真实响应开始/);
  assert.doesNotMatch(markup, /lf-mock-side/);
  assert.doesNotMatch(source, /onFocusLog|onTestMock|recentHits|testResult|lf-mock-side/);
  assert.ok(styles.includes("grid-template-columns: minmax(238px, 278px) minmax(0, 1fr);"));
  assert.doesNotMatch(styles, /\.lf-mock-(side|test-card|hits-card|tip)/);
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
  assert.match(markup, /同一请求已有规则时会新增应答备选并切换/);
  assert.match(markup, /同一请求已有 Mock 时会自动合并为应答备选/);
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
