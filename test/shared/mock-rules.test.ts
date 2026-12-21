import assert from "node:assert/strict";
import test from "node:test";
import type { LogEntry, MockRule } from "../../src/shared/contracts";
import {
  DEFAULT_MOCK_RESPONSE_ALTERNATIVE_ID,
  MAX_MOCK_REQUEST_PARAMS_BYTES,
  MAX_MOCK_RESPONSE_ALTERNATIVES,
  MAX_MOCK_TOTAL_BODY_BYTES,
  canCreateMockRuleFromLogEntry,
  compactMockRequestParams,
  createMockRuleDraftFromLogEntry,
  createMockRuleFromLogEntry,
  formatMockRequestParams,
  getActiveMockResponseAlternative,
  getMockRuleHeaders,
  getMockRuleResponseAlternatives,
  getMockRuleResponseBody,
  hydrateMockRuleReqxmlInputs,
  isSameMockRuleTarget,
  mergeMockRulesForEnvironment,
  mockRuleMatches,
  normalizeMockRequestParams,
  normalizeMockRuleResponse,
  reqxmlMatchFromRequestParams,
  setActiveMockRuleResponseAlternative,
  syncMockRuleReqxmlMatch,
  updateActiveMockRuleResponseBody,
  upsertQuickMockRule,
  withMockRuleResponseAlternatives,
} from "../../src/shared/mock-rules";
import { getAppConfigValidationError, getMockTestRequestValidationError, getMockRulesValidationError } from "../../src/shared/validation";
import { createDefaultConfig } from "../../src/core/config/model";

function rule(overrides: Partial<MockRule> = {}): MockRule {
  return {
    id: "mock-1",
    name: "用户信息",
    enabled: true,
    method: "GET",
    match: "/api/user",
    matchType: "exact",
    status: 200,
    delayMs: 0,
    headers: { "content-type": "application/json" },
    body: "{}",
    ...overrides,
  };
}

test("mock rules match method and pathname while ignoring query strings and honoring priority", () => {
  const rules = [
    rule({ id: "first", method: "POST", match: "/api", matchType: "prefix", body: "first" }),
    rule({ id: "second", method: "*", match: "/api", matchType: "prefix", body: "second" }),
  ];
  assert.equal(mockRuleMatches(rules[0]!, "POST", "/api/orders"), true);
  assert.equal(mockRuleMatches(rules[0]!, "GET", "/api/orders"), false);
  assert.equal(mockRuleMatches(rules[1]!, "GET", "/api/orders"), true);
  assert.equal(mockRuleMatches(rules[1]!, "GET", "/apix"), true);
  assert.equal(mockRuleMatches(rule({ match: "/api/user" }), "GET", "/api/user/extra"), false);
  assert.equal(mockRuleMatches(rule({ match: "/api/user", matchType: "prefix" }), "GET", "/api/user/extra"), true);
});

test("disabled rules and reserved Local Forwarder routes never match", () => {
  assert.equal(mockRuleMatches(rule({ enabled: false }), "GET", "/api/user"), false);
  for (const path of ["/reqlocal", "/login", "/reqsse", "/reqsavefile"]) {
    assert.equal(mockRuleMatches(rule({ match: path }), "GET", path), false);
  }
});

test("reqxml rules match action and serviceId from query or form parameters", () => {
  const reqxmlRule = rule({ method: "POST", match: "/reqxml", reqxmlAction: "187", reqxmlServiceId: "esb.customer.detail" });
  assert.equal(mockRuleMatches(reqxmlRule, "POST", "/reqxml", { Action: "187", SERVICEID: "esb.customer.detail" }), true);
  assert.equal(mockRuleMatches(reqxmlRule, "POST", "/reqxml", { action: "188", serviceId: "esb.customer.detail" }), false);
  assert.equal(mockRuleMatches(reqxmlRule, "POST", "/reqxml", { action: "187", serviceId: "esb.other" }), false);
  assert.equal(mockRuleMatches(reqxmlRule, "POST", "/reqxml"), false);
  assert.equal(mockRuleMatches(rule({ match: "/reqxml", reqxmlAction: "187" }), "GET", "/api/user", { action: "187" }), false);
});

test("mock response headers filter transport-owned fields and add a safe JSON default", () => {
  assert.deepEqual(getMockRuleHeaders({
    body: "{\"ok\":true}",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "content-length": "999",
      connection: "close",
      "x-local-forwarder-mock": "spoofed",
      "x-trace": "demo",
    },
  }), {
    "content-type": "application/json; charset=utf-8",
    "x-trace": "demo",
  });
  assert.equal(getMockRuleHeaders({ body: "plain", headers: {} })["content-type"], "text/plain; charset=utf-8");
});

test("legacy mock rules project a default response alternative", () => {
  const legacy = rule({ body: "legacy-response" });
  assert.deepEqual(getMockRuleResponseAlternatives(legacy), [{
    id: DEFAULT_MOCK_RESPONSE_ALTERNATIVE_ID,
    name: "当前应答",
    body: "legacy-response",
  }]);
  assert.equal(getActiveMockResponseAlternative(legacy).body, "legacy-response");
  assert.equal(getMockRuleResponseBody(legacy), "legacy-response");
  assert.equal(normalizeMockRuleResponse(legacy), legacy);
});

test("switches active response alternatives and keeps the legacy body mirror synchronized", () => {
  const configured = rule({
    body: "{\"variant\":\"one\"}",
    headers: {},
    responseAlternatives: [
      { id: "one", name: "版本一", body: "{\"variant\":\"one\"}" },
      { id: "two", name: "版本二", body: "plain-two" },
    ],
    activeResponseAlternativeId: "two",
  });

  assert.equal(getMockRuleResponseBody(configured), "plain-two");
  assert.equal(getMockRuleHeaders(configured)["content-type"], "text/plain; charset=utf-8");

  const switched = setActiveMockRuleResponseAlternative(configured, "one");
  assert.equal(switched.activeResponseAlternativeId, "one");
  assert.equal(switched.body, "{\"variant\":\"one\"}");
  assert.equal(getMockRuleHeaders(switched)["content-type"], "application/json; charset=utf-8");
  assert.equal(setActiveMockRuleResponseAlternative(configured, "missing"), configured);

  const edited = updateActiveMockRuleResponseBody(switched, "{\"variant\":\"edited\"}");
  assert.equal(edited.body, "{\"variant\":\"edited\"}");
  assert.equal(edited.responseAlternatives?.[0]?.body, "{\"variant\":\"edited\"}");
  assert.equal(edited.responseAlternatives?.[1]?.body, "plain-two");

  const normalized = normalizeMockRuleResponse({ ...configured, activeResponseAlternativeId: "missing", body: "stale" });
  assert.equal(normalized.activeResponseAlternativeId, "one");
  assert.equal(normalized.body, "{\"variant\":\"one\"}");
});

test("applies a response alternative set without sharing caller-owned objects", () => {
  const alternatives = [
    { id: "a", name: "A", body: "body-a" },
    { id: "b", name: "B", body: "body-b" },
  ];
  const applied = withMockRuleResponseAlternatives(rule({ body: "legacy" }), alternatives, "b");

  assert.equal(applied.activeResponseAlternativeId, "b");
  assert.equal(applied.body, "body-b");
  assert.deepEqual(applied.responseAlternatives, alternatives);
  assert.notEqual(applied.responseAlternatives, alternatives);
  assert.notEqual(applied.responseAlternatives?.[0], alternatives[0]);

  applied.responseAlternatives![0]!.body = "changed";
  assert.equal(alternatives[0]?.body, "body-a");
});

test("quick mock merges the same request into one rule and activates a new response alternative", () => {
  const existing = rule({ id: "existing", name: "用户信息", enabled: false, body: "{\"source\":\"manual\"}" });
  const incoming = rule({ id: "activity", name: "GET /api/user", body: "{\"source\":\"activity\"}" });

  const result = upsertQuickMockRule([existing], incoming, { alternativeId: "activity-response", alternativeName: "活动应答 · 10:00:00" });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.mode, "alternative-added");
  assert.equal(result.rules.length, 1);
  assert.equal(result.rule.id, "existing");
  assert.equal(result.rule.name, "用户信息");
  assert.equal(result.rule.enabled, true);
  assert.deepEqual(result.rule.responseAlternatives?.map((alternative) => alternative.name), ["当前应答", "活动应答 · 10:00:00"]);
  assert.equal(result.rule.activeResponseAlternativeId, "activity-response");
  assert.equal(result.rule.body, "{\"source\":\"activity\"}");
  assert.equal(result.rule.responseAlternatives?.[0]?.body, "{\"source\":\"manual\"}");
  assert.equal(result.rules[0], result.rule);
});

test("quick mock reuses an equivalent JSON response alternative without adding a duplicate", () => {
  const existing = rule({
    body: "{\"source\":\"activity\"}",
    responseAlternatives: [
      { id: "manual", name: "手工应答", body: "{\"source\":\"manual\"}" },
      { id: "activity", name: "活动应答 · 09:00:00", body: "{\"source\":\"activity\"}" },
    ],
    activeResponseAlternativeId: "manual",
  });
  const incoming = rule({ id: "activity-again", body: "{\n  \"source\": \"activity\"\n}" });

  const result = upsertQuickMockRule([existing], incoming, { alternativeName: "活动应答 · 10:00:00" });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.mode, "alternative-selected");
  assert.equal(result.rule.responseAlternatives?.length, 2);
  assert.equal(result.rule.activeResponseAlternativeId, "activity");
  assert.equal(result.rule.body, "{\"source\":\"activity\"}");
});

test("quick mock merges reqxml by action and serviceId instead of request timestamp fields", () => {
  const existing = rule({
    id: "reqxml-187",
    method: "POST",
    match: "/reqxml",
    reqxmlAction: "187",
    reqxmlServiceId: "esb.customer.detail",
    body: "{\"customer\":\"old\"}",
  });
  const sameRequest = rule({
    id: "activity-187",
    method: "POST",
    match: "/reqxml",
    reqxmlAction: "187",
    reqxmlServiceId: "esb.customer.detail",
    requestParams: "action=187\nserviceId=esb.customer.detail\nreqno=1766370000000",
    body: "{\"customer\":\"new\"}",
  });
  const differentAction = { ...sameRequest, id: "activity-188", reqxmlAction: "188", body: "{\"customer\":\"other\"}" };

  assert.equal(isSameMockRuleTarget(existing, sameRequest), true);
  assert.equal(isSameMockRuleTarget(existing, differentAction), false);
  const merged = upsertQuickMockRule([existing], sameRequest, { alternativeId: "response-187", alternativeName: "活动应答 · 10:10:00" });
  assert.equal(merged.ok, true);
  if (merged.ok) assert.equal(merged.rules.length, 1);

  const created = upsertQuickMockRule([existing], differentAction, { alternativeId: "response-188", alternativeName: "活动应答 · 10:11:00" });
  assert.equal(created.ok, true);
  if (created.ok) {
    assert.equal(created.mode, "created");
    assert.deepEqual(created.rules.map((entry) => entry.id), ["activity-188", "reqxml-187"]);
  }
});

test("mock request parameters keep only request data and can be formatted by parameter", () => {
  const raw = "POST /reqxml\n\nintactToServer=%24IntactToServer&action=49055&serviceId=esb.wwygt.cxyw.jyqxsdxpp";
  const normalized = "intactToServer=%24IntactToServer&action=49055&serviceId=esb.wwygt.cxyw.jyqxsdxpp";
  const formatted = "intactToServer=%24IntactToServer\naction=49055\nserviceId=esb.wwygt.cxyw.jyqxsdxpp";
  assert.equal(normalizeMockRequestParams(raw), normalized);
  assert.equal(formatMockRequestParams(raw), formatted);
  assert.equal(compactMockRequestParams(formatted), normalized);
  assert.equal(normalizeMockRequestParams("GET /reqxml?action=187"), "action=187");
  assert.equal(normalizeMockRequestParams("action=187&serviceId=esb.demo"), "action=187&serviceId=esb.demo");
});

test("extracts reqxml identity from request parameters and keeps it synchronized", () => {
  assert.deepEqual(reqxmlMatchFromRequestParams("POST /reqxml?action=187&serviceId=esb.customer.detail"), {
    reqxmlAction: "187",
    reqxmlServiceId: "esb.customer.detail",
  });
  assert.deepEqual(reqxmlMatchFromRequestParams("action=187\nserviceId=esb.customer.detail"), {
    reqxmlAction: "187",
    reqxmlServiceId: "esb.customer.detail",
  });
  assert.deepEqual(reqxmlMatchFromRequestParams("ACTION=188&SERVICEID=esb.demo"), {
    reqxmlAction: "188",
    reqxmlServiceId: "esb.demo",
  });
  assert.deepEqual(reqxmlMatchFromRequestParams("USER_TOKEN=demo"), {});

  const hydrated = hydrateMockRuleReqxmlInputs(rule({ match: "/reqxml", reqxmlAction: "187", reqxmlServiceId: "esb.demo" }));
  assert.equal(hydrated.requestParams, "action=187&serviceId=esb.demo");
  assert.equal(hydrated.reqxmlAction, "187");
  assert.equal(hydrated.reqxmlServiceId, "esb.demo");

  const synchronized = syncMockRuleReqxmlMatch(rule({
    match: "/reqxml",
    reqxmlAction: "187",
    reqxmlServiceId: "esb.demo",
    requestParams: "action=188&serviceId=esb.changed",
  }));
  assert.equal(synchronized.reqxmlAction, "188");
  assert.equal(synchronized.reqxmlServiceId, "esb.changed");

  const cleared = syncMockRuleReqxmlMatch(rule({
    match: "/reqxml",
    reqxmlAction: "187",
    reqxmlServiceId: "esb.demo",
    requestParams: "USER_TOKEN=demo",
  }));
  assert.equal(cleared.reqxmlAction, undefined);
  assert.equal(cleared.reqxmlServiceId, undefined);
});

test("merges source mock rules by id and preserves target-only rules", () => {
  const source = [
    rule({
      id: "A",
      body: "source-a",
      headers: { "x-source": "a" },
      responseAlternatives: [{ id: "source-variant", name: "源应答", body: "source-a" }],
      activeResponseAlternativeId: "source-variant",
    }),
    rule({ id: "B", body: "source-b" }),
    rule({ id: "C", body: "source-c" }),
  ];
  const target = [
    rule({ id: "B", body: "target-b", enabled: false }),
    rule({
      id: "X",
      body: "target-x",
      responseAlternatives: [{ id: "target-variant", name: "目标应答", body: "target-x" }],
      activeResponseAlternativeId: "target-variant",
    }),
  ];

  const merged = mergeMockRulesForEnvironment(source, target);

  assert.deepEqual(merged.map((entry) => entry.id), ["A", "B", "C", "X"]);
  assert.equal(merged[1]?.body, "source-b");
  assert.equal(merged[1]?.enabled, true);
  assert.equal(merged[3]?.body, "target-x");
  assert.notEqual(merged[0], source[0]);
  assert.notEqual(merged[0]?.headers, source[0]?.headers);
  assert.notEqual(merged[0]?.responseAlternatives, source[0]?.responseAlternatives);
  assert.notEqual(merged[0]?.responseAlternatives?.[0], source[0]?.responseAlternatives?.[0]);
  assert.notEqual(merged[3], target[1]);
  assert.notEqual(merged[3]?.responseAlternatives?.[0], target[1]?.responseAlternatives?.[0]);

  merged[0]!.headers["x-source"] = "changed";
  merged[0]!.responseAlternatives![0]!.body = "changed";
  merged[3]!.body = "changed";
  assert.equal(source[0]?.headers["x-source"], "a");
  assert.equal(source[0]?.responseAlternatives?.[0]?.body, "source-a");
  assert.equal(target[1]?.responseAlternatives?.[0]?.body, "target-x");
  assert.equal(target[1]?.body, "target-x");
});

test("merges empty rule sets without sharing arrays or objects", () => {
  const targetOnly = [rule({ id: "target" })];
  const sourceOnly = [rule({ id: "source" })];
  const copiedTarget = mergeMockRulesForEnvironment([], targetOnly);
  const copiedSource = mergeMockRulesForEnvironment(sourceOnly, []);

  assert.deepEqual(copiedTarget, targetOnly);
  assert.notEqual(copiedTarget, targetOnly);
  assert.notEqual(copiedTarget[0], targetOnly[0]);
  assert.deepEqual(copiedSource, sourceOnly);
  assert.notEqual(copiedSource, sourceOnly);
  assert.notEqual(copiedSource[0], sourceOnly[0]);
});

test("creates a reusable mock rule from a request log response", () => {
  const entry: LogEntry = {
    timestamp: new Date().toISOString(),
    level: "info",
    message: "POST /api/login?from=app",
    requestPath: "/api/login",
    requestParams: "POST /api/login?from=app\n\nUSERCODE=demo",
    statusCode: 201,
    responseData: "{\"ErrorNo\":\"0\"}",
  };
  assert.deepEqual(createMockRuleFromLogEntry(entry, "from-log"), {
    id: "from-log",
    name: "POST /api/login",
    enabled: true,
    method: "POST",
    match: "/api/login",
    matchType: "exact",
    requestParams: "from=app\nUSERCODE=demo",
    status: 201,
    delayMs: 0,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: "{\"ErrorNo\":\"0\"}",
  });
  assert.equal(createMockRuleFromLogEntry({ ...entry, responseData: undefined }, "missing-body"), undefined);
  assert.equal(createMockRuleFromLogEntry({ ...entry, requestPath: "/reqlocal" }, "reserved"), undefined);
  assert.equal(createMockRuleDraftFromLogEntry({ ...entry, responseData: undefined }, "empty-response")?.body, "");
  assert.equal(createMockRuleDraftFromLogEntry({ ...entry, requestParams: undefined }, "generated-request")?.requestParams, undefined);
  assert.equal(canCreateMockRuleFromLogEntry({ ...entry, requestPath: undefined, requestParams: undefined }), true);
  assert.equal(canCreateMockRuleFromLogEntry({ timestamp: entry.timestamp, level: "warn", message: "代理实例已停止" }), false);

  const reqxmlDraft = createMockRuleDraftFromLogEntry({
    timestamp: entry.timestamp,
    level: "info",
    message: "POST /reqxml",
    requestPath: "/reqxml",
    requestParams: "POST /reqxml\n\nintactToServer=%24IntactToServer&action=187&USER_TOKEN=demo",
    responseData: "{\"ErrorNo\":\"0\"}",
  }, "reqxml-action");
  assert.equal(reqxmlDraft?.match, "/reqxml");
  assert.equal(reqxmlDraft?.reqxmlAction, "187");
  assert.equal(reqxmlDraft?.name, "POST /reqxml · action=187");
  assert.equal(reqxmlDraft?.requestParams, "intactToServer=%24IntactToServer\naction=187\nUSER_TOKEN=demo");

  const reqxmlServiceDraft = createMockRuleDraftFromLogEntry({
    ...entry,
    message: "POST /reqxml",
    requestPath: "/reqxml",
    requestParams: "POST /reqxml\n\naction=49055&serviceId=esb.wwygt.zhcx.cxkhxx",
  }, "reqxml-service");
  assert.equal(reqxmlServiceDraft?.reqxmlAction, "49055");
  assert.equal(reqxmlServiceDraft?.reqxmlServiceId, "esb.wwygt.zhcx.cxkhxx");
  assert.equal(reqxmlServiceDraft?.name, "POST /reqxml · action=49055 · serviceId=esb.wwygt.zhcx.cxkhxx");
});

test("configuration validation accepts optional mockRules and rejects unsafe definitions", () => {
  const config = createDefaultConfig();
  assert.deepEqual(config.mockRules, []);
  assert.equal(getAppConfigValidationError({ ...config, mockRules: [rule()] }), undefined);
  assert.equal(getMockRulesValidationError([rule({ status: 99 })]), "mockRules[0].status");
  assert.equal(getMockRulesValidationError([rule({ delayMs: 30_001 })]), "mockRules[0].delayMs");
  assert.equal(getMockRulesValidationError([rule({ match: "/api?token=1" })]), "mockRules[0].match");
  assert.equal(getMockRulesValidationError([rule({ match: "/reqlocal" })]), "mockRules[0].match");
  assert.equal(getMockRulesValidationError([rule({ method: "POST", match: "/reqxml", reqxmlAction: "187" })]), undefined);
  assert.equal(getMockRulesValidationError([rule({ match: "/api/user", reqxmlAction: "187" })]), "mockRules[0].match");
  assert.equal(getMockRulesValidationError([rule({ match: "/reqxml", reqxmlAction: " " })]), "mockRules[0].reqxmlAction");
  assert.equal(getMockRulesValidationError([rule({ requestParams: "x".repeat(MAX_MOCK_REQUEST_PARAMS_BYTES + 1) })]), "mockRules[0].requestParams");
  assert.equal(getMockRulesValidationError([rule({ headers: { connection: "close" } })]), "mockRules[0].headers.connection");
  assert.equal(getMockRulesValidationError([rule(), rule()]), "mockRules[1].id");
  assert.equal(getMockRulesValidationError([rule({ body: "x".repeat(256 * 1024 + 1) })]), "mockRules[0].body");
  const alternatives = [
    { id: "success", name: "成功", body: "{\"ErrorNo\":\"0\"}" },
    { id: "failure", name: "失败", body: "{\"ErrorNo\":\"1\"}" },
  ];
  assert.equal(getMockRulesValidationError([rule({ responseAlternatives: alternatives, activeResponseAlternativeId: "failure" })]), undefined);
  assert.equal(getMockRulesValidationError([rule({ responseAlternatives: [], activeResponseAlternativeId: "success" })]), "mockRules[0].responseAlternatives");
  assert.equal(getMockRulesValidationError([rule({ responseAlternatives: alternatives, activeResponseAlternativeId: "missing" })]), "mockRules[0].activeResponseAlternativeId");
  assert.equal(getMockRulesValidationError([rule({ activeResponseAlternativeId: "success" })]), "mockRules[0].activeResponseAlternativeId");
  assert.equal(getMockRulesValidationError([rule({ responseAlternatives: [alternatives[0]!, { ...alternatives[1]!, id: "success" }] })]), "mockRules[0].responseAlternatives[1].id");
  assert.equal(getMockRulesValidationError([rule({ responseAlternatives: [{ ...alternatives[0]!, name: " " }] })]), "mockRules[0].responseAlternatives[0].name");
  assert.equal(getMockRulesValidationError([rule({ responseAlternatives: [alternatives[0]!, { ...alternatives[1]!, name: "成功" }] })]), "mockRules[0].responseAlternatives[1].name");
  assert.equal(getMockRulesValidationError([rule({ responseAlternatives: Array.from({ length: MAX_MOCK_RESPONSE_ALTERNATIVES + 1 }, (_, index) => ({ id: `response-${index}`, name: `应答 ${index}`, body: "{}" })) })]), "mockRules[0].responseAlternatives");
  const largeBody = "x".repeat(Math.floor(MAX_MOCK_TOTAL_BODY_BYTES / 2));
  assert.equal(getMockRulesValidationError([rule({ responseAlternatives: [
    { id: "one", name: "一", body: largeBody },
    { id: "two", name: "二", body: largeBody },
    { id: "three", name: "三", body: largeBody },
  ] })]), "mockRules");
  assert.equal(getMockTestRequestValidationError({ method: "GET", path: "/api/user" }), undefined);
  assert.equal(getMockTestRequestValidationError({ method: "*", path: "/api/user" }), "mockTest.method");
  assert.equal(getMockTestRequestValidationError({ method: "GET", path: "api/user" }), "mockTest.path");
});
