import type { LogEntry, MockResponseAlternative, MockRule, MockRuleMatchType, MockRuleMethod } from "./contracts";
import { parseLogRequestParams } from "./log-details";

export const MAX_MOCK_RULES = 100;
export const MAX_MOCK_RESPONSE_BODY_BYTES = 256 * 1024;
export const MAX_MOCK_TOTAL_BODY_BYTES = 512 * 1024;
export const MAX_MOCK_RESPONSE_ALTERNATIVES = 20;
export const MAX_MOCK_RESPONSE_ALTERNATIVE_NAME_LENGTH = 80;
export const MAX_MOCK_REQUEST_PARAMS_BYTES = 16 * 1024;
export const MAX_MOCK_TOTAL_REQUEST_PARAMS_BYTES = 128 * 1024;
export const MAX_MOCK_DELAY_MS = 30_000;
export const MAX_MOCK_HEADERS = 32;
export const MAX_MOCK_HEADER_NAME_LENGTH = 128;
export const MAX_MOCK_HEADER_VALUE_LENGTH = 8 * 1024;
export const MAX_MOCK_MATCH_LENGTH = 2_048;
export const MAX_MOCK_REQXML_MATCH_LENGTH = 256;
export const MOCK_METHODS: readonly MockRuleMethod[] = ["*", "GET", "POST", "PUT", "PATCH", "DELETE"];

const MOCK_METHOD_SET = new Set<string>(MOCK_METHODS);
const RESERVED_MOCK_PATHS = new Set([
  "/reqlocal",
  "/reqsavemap",
  "/reqreadmap",
  "/reqsavefile",
  "/reqreadfile",
  "/reqsse",
  "/login",
  "/loadbalance.dll",
]);
const RESERVED_MOCK_HEADERS = new Set([
  "connection",
  "content-length",
  "date",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-local-forwarder-mock",
]);
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MOCK_REQUEST_LINE_PATTERN = /^[A-Z][A-Z0-9-]*\s+\S+(?:\s+HTTP\/\d(?:\.\d)?)?$/;
export const DEFAULT_MOCK_RESPONSE_ALTERNATIVE_ID = "default-response";
export const DEFAULT_MOCK_RESPONSE_ALTERNATIVE_NAME = "当前应答";

type MockResponseRuleShape = Pick<MockRule, "body"> & Partial<Pick<MockRule, "responseAlternatives" | "activeResponseAlternativeId">>;

export function isMockRuleMethod(value: unknown): value is MockRuleMethod {
  return typeof value === "string" && MOCK_METHOD_SET.has(value);
}

export function isMockRuleMatchType(value: unknown): value is MockRuleMatchType {
  return value === "exact" || value === "prefix";
}

export function isReservedMockPath(pathname: string): boolean {
  return RESERVED_MOCK_PATHS.has(pathname.toLowerCase());
}

export function isReqxmlMockPath(pathname: string): boolean {
  return pathname.toLowerCase() === "/reqxml";
}

export function mockRuleNameForRequest(method: string, path: string, reqxmlAction?: string, reqxmlServiceId?: string): string {
  const base = `${method.toUpperCase()} ${path}`;
  if (!isReqxmlMockPath(path)) return base;
  const identity = [
    reqxmlAction === undefined || reqxmlAction.trim() === "" ? undefined : `action=${reqxmlAction.trim()}`,
    reqxmlServiceId === undefined || reqxmlServiceId.trim() === "" ? undefined : `serviceId=${reqxmlServiceId.trim()}`,
  ].filter((part): part is string => part !== undefined);
  return identity.length === 0 ? base : `${base} · ${identity.join(" · ")}`;
}

export function isReservedMockHeader(name: string): boolean {
  return RESERVED_MOCK_HEADERS.has(name.trim().toLowerCase());
}

export function isValidMockHeaderName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_MOCK_HEADER_NAME_LENGTH && HEADER_NAME_PATTERN.test(name);
}

export function isJsonText(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function formatMockBodyForEditing(text: string): string {
  if (text.trim() === "" || text.includes("\n")) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** 返回可展示的应答备选；旧规则没有备选时投影为一条默认应答。 */
export function getMockRuleResponseAlternatives(rule: Pick<MockRule, "body" | "responseAlternatives">): MockResponseAlternative[] {
  const alternatives = rule.responseAlternatives;
  if (alternatives !== undefined && alternatives.length > 0) return alternatives;
  return [{ id: DEFAULT_MOCK_RESPONSE_ALTERNATIVE_ID, name: DEFAULT_MOCK_RESPONSE_ALTERNATIVE_NAME, body: rule.body }];
}

/** 读取当前应答；活动 ID 失效时回退到第一条备选，保证旧数据可继续工作。 */
export function getActiveMockResponseAlternative(rule: MockResponseRuleShape): MockResponseAlternative {
  const alternatives = getMockRuleResponseAlternatives(rule);
  return alternatives.find((alternative) => alternative.id === rule.activeResponseAlternativeId) ?? alternatives[0]!;
}

export function getMockRuleResponseBody(rule: MockResponseRuleShape): string {
  return getActiveMockResponseAlternative(rule).body;
}

/** 统一活动备选与 body，避免持久化数据和本地服务器返回内容不一致。 */
export function normalizeMockRuleResponse(rule: MockRule): MockRule {
  if (rule.responseAlternatives === undefined || rule.responseAlternatives.length === 0) return rule;
  const responseAlternatives = rule.responseAlternatives.map((alternative) => ({ ...alternative }));
  const active = getActiveMockResponseAlternative({ ...rule, responseAlternatives });
  return { ...rule, responseAlternatives, activeResponseAlternativeId: active.id, body: active.body };
}

/** 编辑当前备选正文时同步更新活动正文镜像。 */
export function updateActiveMockRuleResponseBody(rule: MockRule, body: string): MockRule {
  if (rule.responseAlternatives === undefined || rule.responseAlternatives.length === 0) return { ...rule, body };
  const active = getActiveMockResponseAlternative(rule);
  return {
    ...rule,
    body,
    activeResponseAlternativeId: active.id,
    responseAlternatives: rule.responseAlternatives.map((alternative) => alternative.id === active.id ? { ...alternative, body } : { ...alternative }),
  };
}

export function setActiveMockRuleResponseAlternative(rule: MockRule, alternativeId: string): MockRule {
  if (rule.responseAlternatives === undefined || rule.responseAlternatives.length === 0) return rule;
  const active = rule.responseAlternatives.find((alternative) => alternative.id === alternativeId);
  if (active === undefined) return rule;
  return { ...rule, activeResponseAlternativeId: active.id, body: active.body };
}

/** 写入整套备选，并把当前备选正文同步到 body 供旧逻辑和本地服务器读取。 */
export function withMockRuleResponseAlternatives(
  rule: MockRule,
  alternatives: readonly MockResponseAlternative[],
  activeAlternativeId?: string,
): MockRule {
  if (alternatives.length === 0) return rule;
  const responseAlternatives = alternatives.map((alternative) => ({ ...alternative }));
  const active = responseAlternatives.find((alternative) => alternative.id === activeAlternativeId) ?? responseAlternatives[0]!;
  return { ...rule, responseAlternatives, activeResponseAlternativeId: active.id, body: active.body };
}

export type QuickMockRuleUpsertMode = "created" | "alternative-added" | "alternative-selected";

export type QuickMockRuleUpsertResult =
  | {
      ok: true;
      rules: MockRule[];
      rule: MockRule;
      mode: QuickMockRuleUpsertMode;
      alternativeId?: string;
      alternativeName?: string;
    }
  | { ok: false; error: string };

export interface QuickMockRuleUpsertOptions {
  alternativeId?: string;
  alternativeName?: string;
}

type MockRuleTarget = Pick<MockRule, "method" | "match" | "matchType" | "reqxmlAction" | "reqxmlServiceId" | "requestParams">;

function normalizedOptionalText(value: string | undefined): string {
  return value?.trim() ?? "";
}

/** 合并快速 Mock 时按运行时实际匹配键判断，避免生成永远命中不到的第二条规则。 */
export function isSameMockRuleTarget(left: MockRuleTarget, right: MockRuleTarget): boolean {
  if ((left.matchType ?? "exact") !== "exact" || (right.matchType ?? "exact") !== "exact") return false;
  if (left.method !== right.method || left.match !== right.match) return false;
  if (!isReqxmlMockPath(left.match)) return true;
  const leftParams = reqxmlMatchFromRequestParams(left.requestParams);
  const rightParams = reqxmlMatchFromRequestParams(right.requestParams);
  const leftAction = normalizedOptionalText(left.reqxmlAction) || leftParams.reqxmlAction || "";
  const rightAction = normalizedOptionalText(right.reqxmlAction) || rightParams.reqxmlAction || "";
  const leftServiceId = normalizedOptionalText(left.reqxmlServiceId) || leftParams.reqxmlServiceId || "";
  const rightServiceId = normalizedOptionalText(right.reqxmlServiceId) || rightParams.reqxmlServiceId || "";
  return leftAction === rightAction && leftServiceId === rightServiceId;
}

function mockResponseBodiesEqual(left: string, right: string): boolean {
  if (left === right) return true;
  try {
    return JSON.stringify(JSON.parse(left)) === JSON.stringify(JSON.parse(right));
  } catch {
    return false;
  }
}

function uniqueMockAlternativeName(alternatives: readonly MockResponseAlternative[], preferred: string | undefined): string {
  const base = (preferred?.trim() || "活动快速 Mock").slice(0, MAX_MOCK_RESPONSE_ALTERNATIVE_NAME_LENGTH);
  const names = new Set(alternatives.map((alternative) => alternative.name.trim()));
  if (!names.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const suffix = ` (${index})`;
    const candidate = `${base.slice(0, MAX_MOCK_RESPONSE_ALTERNATIVE_NAME_LENGTH - suffix.length)}${suffix}`;
    if (!names.has(candidate)) return candidate;
  }
}

function newQuickMockAlternativeId(): string {
  return `quick-mock-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`}`;
}

/**
 * 把活动快速 Mock 合并进当前规则集合。
 *
 * 同一运行时请求只保留一条规则；不同应答正文追加为备选并立即激活，正文相同则复用已有备选。
 */
export function upsertQuickMockRule(
  rules: readonly MockRule[],
  incoming: MockRule,
  options: QuickMockRuleUpsertOptions = {},
): QuickMockRuleUpsertResult {
  const existingIndex = rules.findIndex((rule) => isSameMockRuleTarget(rule, incoming));
  if (existingIndex < 0) {
    return { ok: true, rules: [incoming, ...rules], rule: incoming, mode: "created" };
  }

  const existing = rules[existingIndex]!;
  const alternatives = getMockRuleResponseAlternatives(existing).map((alternative) => ({ ...alternative }));
  const duplicate = alternatives.find((alternative) => mockResponseBodiesEqual(alternative.body, incoming.body));
  if (duplicate !== undefined) {
    const updated = setActiveMockRuleResponseAlternative({ ...existing, enabled: true }, duplicate.id);
    const nextRules = rules.map((rule, index) => index === existingIndex ? updated : rule);
    return { ok: true, rules: nextRules, rule: updated, mode: "alternative-selected", alternativeId: duplicate.id, alternativeName: duplicate.name };
  }

  if (alternatives.length >= MAX_MOCK_RESPONSE_ALTERNATIVES) {
    return { ok: false, error: `同一请求最多支持 ${MAX_MOCK_RESPONSE_ALTERNATIVES} 个应答备选，请先在 Mock 工作台整理后再试。` };
  }

  const ids = new Set(alternatives.map((alternative) => alternative.id));
  let alternativeId = options.alternativeId ?? newQuickMockAlternativeId();
  while (ids.has(alternativeId)) alternativeId = newQuickMockAlternativeId();
  const alternativeName = uniqueMockAlternativeName(alternatives, options.alternativeName);
  const updated = withMockRuleResponseAlternatives(
    { ...existing, enabled: true },
    [...alternatives, { id: alternativeId, name: alternativeName, body: incoming.body }],
    alternativeId,
  );
  const nextRules = rules.map((rule, index) => index === existingIndex ? updated : rule);
  return { ok: true, rules: nextRules, rule: updated, mode: "alternative-added", alternativeId, alternativeName };
}

export function normalizeMockRequestParams(value: string | undefined): string {
  const source = value?.trim() ?? "";
  if (source === "") return "";
  const lines = source.split(/\r?\n/);
  const requestLine = lines[0]?.trim() ?? "";
  if (!MOCK_REQUEST_LINE_PATTERN.test(requestLine)) return source;
  const target = requestLine.split(/\s+/)[1] ?? "";
  const query = target.includes("?") ? target.slice(target.indexOf("?") + 1).replace(/#.*$/, "") : "";
  const body = lines.slice(1).join("\n").replace(/^(?:[ \t]*\r?\n)+/, "").trim();
  if (query === "") return body;
  if (body === "") return query;
  return `${query}&${body}`;
}

export function compactMockRequestParams(value: string | undefined): string {
  const normalized = normalizeMockRequestParams(value);
  if (normalized === "" || isJsonText(normalized)) return normalized;
  const parts = normalized.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
  return parts.length > 1 && parts.every((line) => line.includes("=")) ? parts.join("&") : normalized;
}

export function formatMockRequestParams(value: string | undefined): string {
  const normalized = normalizeMockRequestParams(value);
  if (normalized === "" || isJsonText(normalized)) return normalized;
  const parts = normalized.split(/[&\r\n]+/).map((line) => line.trim()).filter((line) => line !== "");
  return parts.length > 1 && parts.every((line) => line.includes("=")) ? parts.join("\n") : normalized;
}

export interface ReqxmlMatchFromRequestParams {
  reqxmlAction?: string;
  reqxmlServiceId?: string;
}

function lastRequestParamValue(entries: readonly { key: string; value: string }[], name: string): string | undefined {
  const normalizedName = name.toLowerCase();
  let found: string | undefined;
  for (const entry of entries) {
    if (entry.key.toLowerCase() === normalizedName) found = entry.value;
  }
  const trimmed = found?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

export function reqxmlMatchFromRequestParams(requestParams: string | undefined): ReqxmlMatchFromRequestParams {
  const normalized = compactMockRequestParams(requestParams);
  if (normalized === "") return {};
  const parsed = parseLogRequestParams(`POST /reqxml\n\n${normalized}`);
  const entries = [...parsed.query, ...parsed.body];
  const reqxmlAction = lastRequestParamValue(entries, "action");
  const reqxmlServiceId = lastRequestParamValue(entries, "serviceId");
  return {
    ...(reqxmlAction === undefined ? {} : { reqxmlAction }),
    ...(reqxmlServiceId === undefined ? {} : { reqxmlServiceId }),
  };
}

export function syncMockRuleReqxmlMatch(rule: MockRule): MockRule {
  const next = { ...rule };
  delete next.reqxmlAction;
  delete next.reqxmlServiceId;
  if (!isReqxmlMockPath(next.match)) return next;
  return { ...next, ...reqxmlMatchFromRequestParams(next.requestParams) };
}

export function hydrateMockRuleReqxmlInputs(rule: MockRule): MockRule {
  if (!isReqxmlMockPath(rule.match)) return syncMockRuleReqxmlMatch(rule);

  const existing = reqxmlMatchFromRequestParams(rule.requestParams);
  const missing: Array<[string, string]> = [];
  if (existing.reqxmlAction === undefined && rule.reqxmlAction !== undefined && rule.reqxmlAction.trim() !== "") {
    missing.push(["action", rule.reqxmlAction.trim()]);
  }
  if (existing.reqxmlServiceId === undefined && rule.reqxmlServiceId !== undefined && rule.reqxmlServiceId.trim() !== "") {
    missing.push(["serviceId", rule.reqxmlServiceId.trim()]);
  }
  if (missing.length === 0) return syncMockRuleReqxmlMatch(rule);

  const base = compactMockRequestParams(rule.requestParams);
  const addition = new URLSearchParams(missing).toString();
  const requestParams = base === "" ? addition : `${base}&${addition}`;
  return syncMockRuleReqxmlMatch({ ...rule, requestParams });
}

function cloneMockRule(rule: MockRule): MockRule {
  return {
    ...rule,
    headers: { ...rule.headers },
    ...(rule.responseAlternatives === undefined ? {} : { responseAlternatives: rule.responseAlternatives.map((alternative) => ({ ...alternative })) }),
  };
}

export function mergeMockRulesForEnvironment(
  sourceRules: readonly MockRule[],
  targetRules: readonly MockRule[],
): MockRule[] {
  const source = sourceRules.map(cloneMockRule);
  const sourceIds = new Set(source.map((rule) => rule.id));
  const targetOnly = targetRules.filter((rule) => !sourceIds.has(rule.id)).map(cloneMockRule);
  return [...source, ...targetOnly];
}

export function getMockRuleHeaders(rule: Pick<MockRule, "headers" | "body"> & Partial<Pick<MockRule, "responseAlternatives" | "activeResponseAlternativeId">>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(rule.headers)) {
    if (!isValidMockHeaderName(name) || isReservedMockHeader(name) || /[\r\n]/.test(value)) continue;
    headers[name.toLowerCase()] = value;
  }
  if (headers["content-type"] === undefined) {
    headers["content-type"] = isJsonText(getMockRuleResponseBody(rule)) ? "application/json; charset=utf-8" : "text/plain; charset=utf-8";
  }
  return headers;
}

function requestParamValue(params: Record<string, string> | undefined, name: string): string | undefined {
  const normalizedName = name.toUpperCase();
  for (const [key, value] of Object.entries(params ?? {})) {
    if (key.toUpperCase() === normalizedName) return value.trim();
  }
  return undefined;
}

export function mockRuleMatches(rule: Pick<MockRule, "enabled" | "method" | "match" | "matchType" | "reqxmlAction" | "reqxmlServiceId">, method: string, pathname: string, params?: Record<string, string>): boolean {
  if (!rule.enabled) return false;
  if (rule.method !== "*" && rule.method !== method.toUpperCase()) return false;
  if (isReservedMockPath(pathname)) return false;
  if (rule.reqxmlAction !== undefined || rule.reqxmlServiceId !== undefined) {
    if (!isReqxmlMockPath(pathname)) return false;
    if (rule.reqxmlAction !== undefined && requestParamValue(params, "ACTION") !== rule.reqxmlAction.trim()) return false;
    if (rule.reqxmlServiceId !== undefined && requestParamValue(params, "SERVICEID") !== rule.reqxmlServiceId.trim()) return false;
    return isReqxmlMockPath(rule.match);
  }
  return rule.matchType === "prefix" ? pathname.startsWith(rule.match) : pathname === rule.match;
}

function mockMethodFromRequestLine(value: string | undefined): MockRuleMethod {
  const method = value?.trim().split(/\s+/, 1)[0]?.toUpperCase();
  return method === "GET" || method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE" ? method : "GET";
}

function mockPathFromValue(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  try {
    const path = new URL(value.trim(), "http://local-forwarder.invalid").pathname;
    return path === "" || isReservedMockPath(path) ? undefined : path;
  } catch {
    return undefined;
  }
}

function truncateUtf8(value: string, maximumBytes: number): string {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(value);
  if (bytes.length <= maximumBytes) return value;
  return new TextDecoder().decode(bytes.subarray(0, maximumBytes));
}

function hasHttpRequestLine(value: string): boolean {
  const requestLine = value.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const match = /^[A-Z][A-Z0-9-]*\s+(\S+)$/.exec(requestLine);
  return match !== null && /^(?:\/|https?:\/\/)/i.test(match[1]!);
}

function requestSourceForLog(entry: LogEntry): string {
  return entry.requestParams !== undefined && entry.requestParams.trim() !== "" ? entry.requestParams : entry.message;
}

export function mockRequestMethodForLog(entry: LogEntry): MockRuleMethod {
  return mockMethodFromRequestLine(requestSourceForLog(entry));
}

export function mockRequestPathForLog(entry: LogEntry): string | undefined {
  if (entry.requestPath !== undefined && entry.requestPath !== "") {
    return mockPathFromValue(entry.requestPath);
  }
  const requestSource = entry.requestParams !== undefined && entry.requestParams.trim() !== "" ? entry.requestParams : entry.message;
  if (!hasHttpRequestLine(requestSource)) return undefined;
  const parsed = parseLogRequestParams(requestSource);
  return mockPathFromValue(parsed.path);
}

export function createMockRuleDraftFromLogEntry(entry: LogEntry, id: string): MockRule | undefined {
  const path = mockRequestPathForLog(entry);
  if (path === undefined) return undefined;
  const method = mockRequestMethodForLog(entry);
  const body = truncateUtf8(entry.responseData ?? "", MAX_MOCK_RESPONSE_BODY_BYTES);
  let requestParams = truncateUtf8(formatMockRequestParams(entry.requestParams), MAX_MOCK_REQUEST_PARAMS_BYTES);
  const reqxmlIdentity = isReqxmlMockPath(path)
    ? reqxmlMatchFromRequestParams(requestParams === "" ? requestSourceForLog(entry) : requestParams)
    : {};
  if (requestParams === "" && (reqxmlIdentity.reqxmlAction !== undefined || reqxmlIdentity.reqxmlServiceId !== undefined)) {
    requestParams = new URLSearchParams({
      ...(reqxmlIdentity.reqxmlAction === undefined ? {} : { action: reqxmlIdentity.reqxmlAction }),
      ...(reqxmlIdentity.reqxmlServiceId === undefined ? {} : { serviceId: reqxmlIdentity.reqxmlServiceId }),
    }).toString();
  }
  const ruleName = mockRuleNameForRequest(method, path, reqxmlIdentity.reqxmlAction, reqxmlIdentity.reqxmlServiceId);
  return syncMockRuleReqxmlMatch({
    id,
    name: ruleName,
    enabled: true,
    method,
    match: path,
    matchType: "exact",
    ...(requestParams === "" ? {} : { requestParams }),
    status: entry.statusCode !== undefined && entry.statusCode >= 100 && entry.statusCode <= 599 ? entry.statusCode : 200,
    delayMs: 0,
    headers: { "content-type": isJsonText(body) ? "application/json; charset=utf-8" : "text/plain; charset=utf-8" },
    body,
  });
}

export function createMockRuleFromLogEntry(entry: LogEntry, id: string): MockRule | undefined {
  if (entry.responseData === undefined || entry.responseData === "") return undefined;
  return createMockRuleDraftFromLogEntry(entry, id);
}

export function canCreateMockRuleFromLogEntry(entry: LogEntry): boolean {
  return mockRequestPathForLog(entry) !== undefined;
}
