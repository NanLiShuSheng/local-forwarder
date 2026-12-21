import type { AppConfig, LocalServiceTestRequest, ManualRequestConfig, MockTestRequest, ProxyWorkspace, ResponseCompareRequest } from "./contracts";
import {
  MAX_MOCK_DELAY_MS,
  MAX_MOCK_HEADERS,
  MAX_MOCK_HEADER_VALUE_LENGTH,
  MAX_MOCK_MATCH_LENGTH,
  MAX_MOCK_REQXML_MATCH_LENGTH,
  MAX_MOCK_REQUEST_PARAMS_BYTES,
  MAX_MOCK_RESPONSE_ALTERNATIVES,
  MAX_MOCK_RESPONSE_ALTERNATIVE_NAME_LENGTH,
  MAX_MOCK_RESPONSE_BODY_BYTES,
  MAX_MOCK_RULES,
  MAX_MOCK_TOTAL_BODY_BYTES,
  MAX_MOCK_TOTAL_REQUEST_PARAMS_BYTES,
  isMockRuleMatchType,
  isMockRuleMethod,
  isReqxmlMockPath,
  isValidMockHeaderName,
  isReservedMockPath,
  isReservedMockHeader,
} from "./mock-rules";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

const MAX_RESPONSE_COMPARE_PARAMS_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_COMPARE_ADDRESS_LENGTH = 2048;

function hasOnlyKeys(
  value: Record<string, unknown>,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): boolean {
  const allowedKeys = new Set([...requiredKeys, ...optionalKeys]);
  const keys = Object.keys(value);
  return (
    requiredKeys.every((key) => Object.prototype.hasOwnProperty.call(value, key)) &&
    keys.every((key) => allowedKeys.has(key))
  );
}

function isLegacyData(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ["files", "extra"]) &&
    isRecord(value.files) &&
    isRecord(value.extra)
  );
}

export function getManualRequestConfigValidationError(value: unknown): string | undefined {
  if (!isRecord(value)) return "request";
  if (!hasOnlyKeys(value, ["host", "port", "paramsText"], ["transport", "generateTestIdCard"])) return "request";
  if (typeof value.host !== "string" || value.host.trim().length === 0) return "request.host";
  if (typeof value.port !== "number" || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) return "request.port";
  if (typeof value.paramsText !== "string") return "request.paramsText";
  if (value.transport !== undefined && value.transport !== "tzt" && value.transport !== "http") return "request.transport";
  if (value.generateTestIdCard !== undefined && typeof value.generateTestIdCard !== "boolean") return "request.generateTestIdCard";
  return undefined;
}

export function isValidManualRequestConfig(value: unknown): value is ManualRequestConfig {
  return getManualRequestConfigValidationError(value) === undefined;
}

export function getResponseCompareRequestValidationError(value: unknown): string | undefined {
  if (!isRecord(value)) return "responseCompare";
  if (!hasOnlyKeys(value, ["aAddress", "bAddress", "paramsText"])) return "responseCompare";
  for (const field of ["aAddress", "bAddress"] as const) {
    const address = value[field];
    if (typeof address !== "string" || address.trim() === "" || address.length > MAX_RESPONSE_COMPARE_ADDRESS_LENGTH) return `responseCompare.${field}`;
  }
  if (typeof value.paramsText !== "string" || utf8ByteLength(value.paramsText) > MAX_RESPONSE_COMPARE_PARAMS_BYTES) return "responseCompare.paramsText";
  return undefined;
}

export function isValidResponseCompareRequest(value: unknown): value is ResponseCompareRequest {
  return getResponseCompareRequestValidationError(value) === undefined;
}

function getStringToolConfigValidationError(value: unknown): string | undefined {
  if (!isRecord(value)) return "stringTool";
  if (!hasOnlyKeys(value, ["inputText", "outputText", "operation", "findText", "replaceText"])) return "stringTool";
  for (const field of ["inputText", "outputText", "findText", "replaceText"] as const) {
    if (typeof value[field] !== "string") return `stringTool.${field}`;
  }
  if (!["replace", "remove", "uppercase", "lowercase", "url-encode", "url-decode", "json-format"].includes(value.operation as string)) return "stringTool.operation";
  return undefined;
}

export function getMockTestRequestValidationError(value: unknown): string | undefined {
  if (!isRecord(value)) return "mockTest";
  if (!hasOnlyKeys(value, ["method", "path"], ["body"])) return "mockTest";
  if (value.method !== "GET" && value.method !== "POST" && value.method !== "PUT" && value.method !== "PATCH" && value.method !== "DELETE") return "mockTest.method";
  if (typeof value.path !== "string" || !value.path.startsWith("/") || value.path.length > MAX_MOCK_MATCH_LENGTH || /[\r\n?#]/.test(value.path)) return "mockTest.path";
  if (value.body !== undefined && (typeof value.body !== "string" || utf8ByteLength(value.body) > MAX_MOCK_RESPONSE_BODY_BYTES)) return "mockTest.body";
  return undefined;
}

export function isValidMockTestRequest(value: unknown): value is MockTestRequest {
  return getMockTestRequestValidationError(value) === undefined;
}

export function getMockRulesValidationError(value: unknown): string | undefined {
  if (!Array.isArray(value)) return "mockRules";
  if (value.length > MAX_MOCK_RULES) return "mockRules";
  const ids = new Set<string>();
  let totalBodyBytes = 0;
  let totalRequestParamsBytes = 0;
  for (const [index, rule] of value.entries()) {
    const prefix = `mockRules[${index}]`;
    if (!isRecord(rule)) return prefix;
    if (!hasOnlyKeys(
      rule,
      ["id", "name", "enabled", "method", "match", "status", "delayMs", "headers", "body"],
      ["matchType", "reqxmlAction", "reqxmlServiceId", "requestParams", "responseAlternatives", "activeResponseAlternativeId"],
    )) return prefix;
    if (typeof rule.id !== "string" || rule.id.length === 0 || rule.id.length > 128 || ids.has(rule.id)) return `${prefix}.id`;
    ids.add(rule.id);
    if (typeof rule.name !== "string" || rule.name.trim().length === 0 || rule.name.length > 200) return `${prefix}.name`;
    if (typeof rule.enabled !== "boolean") return `${prefix}.enabled`;
    if (!isMockRuleMethod(rule.method)) return `${prefix}.method`;
    if (typeof rule.match !== "string" || !rule.match.startsWith("/") || rule.match.length > MAX_MOCK_MATCH_LENGTH || /[\r\n?#]/.test(rule.match) || isReservedMockPath(rule.match)) return `${prefix}.match`;
    if (rule.matchType !== undefined && !isMockRuleMatchType(rule.matchType)) return `${prefix}.matchType`;
    const reqxmlAction = rule.reqxmlAction;
    const reqxmlServiceId = rule.reqxmlServiceId;
    if (reqxmlAction !== undefined && (typeof reqxmlAction !== "string" || reqxmlAction.trim() === "" || reqxmlAction.length > MAX_MOCK_REQXML_MATCH_LENGTH || /[\u0000-\u001f\u007f]/.test(reqxmlAction))) return `${prefix}.reqxmlAction`;
    if (reqxmlServiceId !== undefined && (typeof reqxmlServiceId !== "string" || reqxmlServiceId.trim() === "" || reqxmlServiceId.length > MAX_MOCK_REQXML_MATCH_LENGTH || /[\u0000-\u001f\u007f]/.test(reqxmlServiceId))) return `${prefix}.reqxmlServiceId`;
    if ((reqxmlAction !== undefined || reqxmlServiceId !== undefined) && !isReqxmlMockPath(rule.match)) return `${prefix}.match`;
    if (rule.requestParams !== undefined) {
      if (typeof rule.requestParams !== "string" || utf8ByteLength(rule.requestParams) > MAX_MOCK_REQUEST_PARAMS_BYTES) return `${prefix}.requestParams`;
      totalRequestParamsBytes += utf8ByteLength(rule.requestParams);
      if (totalRequestParamsBytes > MAX_MOCK_TOTAL_REQUEST_PARAMS_BYTES) return "mockRules";
    }
    const responseAlternatives = rule.responseAlternatives;
    let hasResponseAlternatives = false;
    if (responseAlternatives !== undefined) {
      if (!Array.isArray(responseAlternatives) || responseAlternatives.length === 0 || responseAlternatives.length > MAX_MOCK_RESPONSE_ALTERNATIVES) return `${prefix}.responseAlternatives`;
      hasResponseAlternatives = true;
      const alternativeIds = new Set<string>();
      const alternativeNames = new Set<string>();
      for (const [alternativeIndex, alternative] of responseAlternatives.entries()) {
        const alternativePrefix = `${prefix}.responseAlternatives[${alternativeIndex}]`;
        if (!isRecord(alternative) || !hasOnlyKeys(alternative, ["id", "name", "body"])) return alternativePrefix;
        if (typeof alternative.id !== "string" || alternative.id.length === 0 || alternative.id.length > 128 || alternativeIds.has(alternative.id)) return `${alternativePrefix}.id`;
        alternativeIds.add(alternative.id);
        if (typeof alternative.name !== "string" || alternative.name.trim().length === 0 || alternative.name.length > MAX_MOCK_RESPONSE_ALTERNATIVE_NAME_LENGTH || /[\u0000-\u001f\u007f]/.test(alternative.name)) return `${alternativePrefix}.name`;
        const alternativeName = alternative.name.trim();
        if (alternativeNames.has(alternativeName)) return `${alternativePrefix}.name`;
        alternativeNames.add(alternativeName);
        if (typeof alternative.body !== "string") return `${alternativePrefix}.body`;
        const alternativeBodyBytes = utf8ByteLength(alternative.body);
        if (alternativeBodyBytes > MAX_MOCK_RESPONSE_BODY_BYTES) return `${alternativePrefix}.body`;
        totalBodyBytes += alternativeBodyBytes;
        if (totalBodyBytes > MAX_MOCK_TOTAL_BODY_BYTES) return "mockRules";
      }
      const activeId = rule.activeResponseAlternativeId;
      if (activeId !== undefined && (typeof activeId !== "string" || !alternativeIds.has(activeId))) return `${prefix}.activeResponseAlternativeId`;
    } else if (rule.activeResponseAlternativeId !== undefined) {
      return `${prefix}.activeResponseAlternativeId`;
    }
    if (typeof rule.status !== "number" || !Number.isInteger(rule.status) || rule.status < 100 || rule.status > 599) return `${prefix}.status`;
    if (typeof rule.delayMs !== "number" || !Number.isInteger(rule.delayMs) || rule.delayMs < 0 || rule.delayMs > MAX_MOCK_DELAY_MS) return `${prefix}.delayMs`;
    if (!isRecord(rule.headers)) return `${prefix}.headers`;
    const headerEntries = Object.entries(rule.headers);
    if (headerEntries.length > MAX_MOCK_HEADERS) return `${prefix}.headers`;
    for (const [name, headerValue] of headerEntries) {
      if (!isValidMockHeaderName(name) || isReservedMockHeader(name)) return `${prefix}.headers.${name}`;
      if (typeof headerValue !== "string" || headerValue.length > MAX_MOCK_HEADER_VALUE_LENGTH || /[\r\n]/.test(headerValue)) return `${prefix}.headers.${name}`;
    }
    if (typeof rule.body !== "string") return `${prefix}.body`;
    const bodyBytes = utf8ByteLength(rule.body);
    if (bodyBytes > MAX_MOCK_RESPONSE_BODY_BYTES) return `${prefix}.body`;
    if (!hasResponseAlternatives) {
      totalBodyBytes += bodyBytes;
      if (totalBodyBytes > MAX_MOCK_TOTAL_BODY_BYTES) return "mockRules";
    }
  }
  return undefined;
}

function invalidHttpTargetField(target: string, field: string): string | undefined {
  if (target.length === 0) return field;
  if (!/^https?:\/\//i.test(target)) return undefined;
  try {
    new URL(target);
  } catch {
    return `${field}.port`;
  }
  const authority = /^https?:\/\/([^/?#]*)/i.exec(target)?.[1];
  const hostPort = authority?.slice(authority.lastIndexOf("@") + 1);
  let explicitPort: string | undefined;
  if (hostPort?.startsWith("[")) {
    const closingBracket = hostPort.indexOf("]");
    if (closingBracket >= 0 && hostPort[closingBracket + 1] === ":") {
      explicitPort = hostPort.slice(closingBracket + 2);
    }
  } else {
    const colon = hostPort?.lastIndexOf(":") ?? -1;
    if (colon >= 0) explicitPort = hostPort?.slice(colon + 1);
  }
  if (explicitPort !== undefined && (!/^\d+$/.test(explicitPort) || Number(explicitPort) < 1 || Number(explicitPort) > 65535)) {
    return `${field}.port`;
  }
  return undefined;
}

export function getAppConfigValidationError(value: unknown): string | undefined {
  if (!isRecord(value)) return "root";
  if (!hasOnlyKeys(value, [
    "server",
    "httpRules",
    "tcpTargets",
    "localValues",
    "mapValues",
    "accounts",
    "cache",
  ], ["legacy", "projectPath", "localText", "request", "stringTool", "localService", "forwardingAddressHistory", "mockRules"])) return "root";

  const server = value.server;
  if (!isRecord(server)) return "server";
  if (!hasOnlyKeys(server, ["bindHost", "port", "timeoutMs", "loggingEnabled"])) return "server";
  if (typeof server.bindHost !== "string" || server.bindHost.length === 0) return "server.bindHost";
  if (typeof server.port !== "number" || !Number.isInteger(server.port) || server.port < 1 || server.port > 65535) return "server.port";
  if (typeof server.timeoutMs !== "number" || !Number.isInteger(server.timeoutMs) || server.timeoutMs < 0) return "server.timeoutMs";
  if (typeof server.loggingEnabled !== "boolean") return "server.loggingEnabled";

  if (!Array.isArray(value.httpRules)) return "httpRules";
  const matches = new Set<string>();
  for (const [index, rule] of value.httpRules.entries()) {
    const prefix = `httpRules[${index}]`;
    if (!isRecord(rule)) return prefix;
    if (!hasOnlyKeys(rule, ["id", "name", "match", "target", "enabled"], ["rewrite"])) return prefix;
    if (typeof rule.id !== "string" || rule.id.length === 0) return `${prefix}.id`;
    if (typeof rule.name !== "string" || rule.name.length === 0) return `${prefix}.name`;
    if (typeof rule.match !== "string" || rule.match.length === 0) return `${prefix}.match`;
    if (matches.has(rule.match)) return `${prefix}.match`;
    matches.add(rule.match);
    if (typeof rule.target !== "string") return `${prefix}.target`;
    const targetError = invalidHttpTargetField(rule.target, `${prefix}.target`);
    if (targetError !== undefined) return targetError;
    if (rule.rewrite !== undefined && typeof rule.rewrite !== "string") return `${prefix}.rewrite`;
    if (typeof rule.enabled !== "boolean") return `${prefix}.enabled`;
  }

  if (!Array.isArray(value.tcpTargets)) return "tcpTargets";
  for (const [index, target] of value.tcpTargets.entries()) {
    const prefix = `tcpTargets[${index}]`;
    if (!isRecord(target)) return prefix;
    if (!hasOnlyKeys(target, ["id", "name", "host", "port", "enabled"], ["protocol", "basePath", "transport"])) return prefix;
    if (typeof target.id !== "string" || target.id.length === 0) return `${prefix}.id`;
    if (typeof target.name !== "string" || target.name.length === 0) return `${prefix}.name`;
    if (typeof target.host !== "string" || target.host.length === 0) return `${prefix}.host`;
    if (typeof target.port !== "number" || !Number.isInteger(target.port) || target.port < 1 || target.port > 65535) return `${prefix}.port`;
    if (target.protocol !== undefined && target.protocol !== "http" && target.protocol !== "https") return `${prefix}.protocol`;
    if (target.basePath !== undefined && (typeof target.basePath !== "string" || !target.basePath.startsWith("/"))) return `${prefix}.basePath`;
    if (target.transport !== undefined && target.transport !== "tcp" && target.transport !== "http") return `${prefix}.transport`;
    if (typeof target.enabled !== "boolean") return `${prefix}.enabled`;
  }

  if (value.forwardingAddressHistory !== undefined) {
    if (Array.isArray(value.forwardingAddressHistory)) {
      if (value.forwardingAddressHistory.length > 10) return "forwardingAddressHistory";
      for (const [index, address] of value.forwardingAddressHistory.entries()) {
        if (typeof address !== "string" || address.trim().length === 0) return `forwardingAddressHistory[${index}]`;
      }
    } else {
      const history = value.forwardingAddressHistory;
      if (!isRecord(history) || !hasOnlyKeys(history, ["hq", "jy", "zx"])) return "forwardingAddressHistory";
      for (const key of ["hq", "jy", "zx"] as const) {
        const addresses = history[key];
        if (!Array.isArray(addresses) || addresses.length > 10) return `forwardingAddressHistory.${key}`;
        for (const [index, address] of addresses.entries()) {
          if (typeof address !== "string" || address.trim().length === 0) return `forwardingAddressHistory.${key}[${index}]`;
        }
      }
    }
  }

  if (value.projectPath !== undefined && typeof value.projectPath !== "string") return "projectPath";
  if (value.localText !== undefined && typeof value.localText !== "string") return "localText";
  if (value.request !== undefined) {
    const requestField = getManualRequestConfigValidationError(value.request);
    if (requestField !== undefined) return requestField;
  }
  if (value.stringTool !== undefined) {
    const stringToolField = getStringToolConfigValidationError(value.stringTool);
    if (stringToolField !== undefined) return stringToolField;
  }
  if (value.mockRules !== undefined) {
    const mockRulesField = getMockRulesValidationError(value.mockRules);
    if (mockRulesField !== undefined) return mockRulesField;
  }
  if (value.localService !== undefined) {
    const localServiceField = getLocalServiceConfigValidationError(value.localService);
    if (localServiceField !== undefined) return localServiceField;
  }

  if (!isRecord(value.localValues)) return "localValues";
  for (const [key, entry] of Object.entries(value.localValues)) {
    if (typeof entry !== "string") return `localValues.${key}`;
  }
  if (!isRecord(value.mapValues)) return "mapValues";
  for (const [key, entry] of Object.entries(value.mapValues)) {
    if (typeof entry !== "string") return `mapValues.${key}`;
  }
  if (!isRecord(value.accounts)) return "accounts";
  for (const [account, fields] of Object.entries(value.accounts)) {
    if (!isRecord(fields)) return `accounts.${account}`;
    for (const [key, entry] of Object.entries(fields)) {
      if (typeof entry !== "string") return `accounts.${account}.${key}`;
    }
  }

  const cache = value.cache;
  if (!isRecord(cache)) return "cache";
  if (!hasOnlyKeys(cache, ["rootDir", "downloadTarget", "decryptEnabled", "autoDownload"])) return "cache";
  if (typeof cache.rootDir !== "string") return "cache.rootDir";
  if (typeof cache.downloadTarget !== "string") return "cache.downloadTarget";
  if (typeof cache.decryptEnabled !== "boolean") return "cache.decryptEnabled";
  if (typeof cache.autoDownload !== "boolean") return "cache.autoDownload";
  if (value.legacy !== undefined && !isLegacyData(value.legacy)) return "legacy";
  return undefined;
}

export function isValidAppConfig(value: unknown): value is AppConfig {
  return getAppConfigValidationError(value) === undefined;
}

/** 校验本地服务配置；目录和路由允许为空，实际错误在运行时状态中展示。 */
export function getLocalServiceConfigValidationError(value: unknown): string | undefined {
  if (!isRecord(value)) return "localService";
  if (!hasOnlyKeys(value, ["enabled", "encryptionDirectory", "routeAddress"])) return "localService";
  if (typeof value.enabled !== "boolean") return "localService.enabled";
  for (const field of ["encryptionDirectory", "routeAddress"] as const) {
    if (typeof value[field] !== "string" || value[field].length > 4096) return `localService.${field}`;
  }
  return undefined;
}

/** 校验本地服务测试请求，避免渲染进程传入任意大对象或非法 Action。 */
export function getLocalServiceTestRequestValidationError(value: unknown): string | undefined {
  if (!isRecord(value)) return "localServiceTest";
  if (!hasOnlyKeys(value, ["action", "params"])) return "localServiceTest";
  if (typeof value.action !== "string" || !/^\d{1,12}$/.test(value.action)) return "localServiceTest.action";
  if (!isRecord(value.params)) return "localServiceTest.params";
  const entries = Object.entries(value.params);
  if (entries.length > 256) return "localServiceTest.params";
  let totalBytes = 0;
  for (const [key, entry] of entries) {
    if (key.length === 0 || key.length > 128 || typeof entry !== "string") return `localServiceTest.params.${key}`;
    totalBytes += utf8ByteLength(key) + utf8ByteLength(entry);
    if (totalBytes > 2 * 1024 * 1024) return "localServiceTest.params";
  }
  return undefined;
}

export function isValidLocalServiceTestRequest(value: unknown): value is LocalServiceTestRequest {
  return getLocalServiceTestRequestValidationError(value) === undefined;
}

export function isValidProxyWorkspace(value: unknown): value is ProxyWorkspace {
  if (!isRecord(value) || !hasOnlyKeys(value, ["version", "selectedInstanceId", "instances"], ["sharedValues"])) return false;
  if (value.version !== 1 || typeof value.selectedInstanceId !== "string" || !Array.isArray(value.instances) || value.instances.length === 0) return false;
  if (value.sharedValues !== undefined) {
    if (!isRecord(value.sharedValues)) return false;
    for (const entry of Object.values(value.sharedValues)) if (typeof entry !== "string") return false;
  }
  const ids = new Set<string>();
  for (const instance of value.instances) {
    if (!isRecord(instance) || !hasOnlyKeys(instance, ["id", "name", "config"], ["loginCache"])) return false;
    if (typeof instance.id !== "string" || instance.id.length === 0 || ids.has(instance.id)) return false;
    if (typeof instance.name !== "string" || instance.name.trim().length === 0 || !isValidAppConfig(instance.config)) return false;
    if (instance.loginCache !== undefined) {
      if (!isRecord(instance.loginCache)) return false;
      for (const entry of Object.values(instance.loginCache)) if (typeof entry !== "string") return false;
    }
    ids.add(instance.id);
  }
  return ids.has(value.selectedInstanceId);
}
