import type { TestIdCardInfo } from "./contracts";
import { parseLocalCacheText } from "./local-cache";
import { formatManualRequestParams, parseManualRequestParams } from "./manual-request";

export const TEST_ID_CARD_CUSTOMER_SERVICE_ID = "esb.wwygt.zhcx.cxkhxx";
/** 当前 App 的 /reqxml 统一走 49055 转发，由 serviceId 区分具体服务。 */
export const TEST_ID_CARD_CUSTOMER_ACTION = "49055";
export const TEST_ID_CARD_PREFERENCE_KEY = "local-forwarder.request.generate-test-id-card";

export interface TestIdCardPreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

type UnknownRecord = Record<string, unknown>;

const ETHNICITY_NAMES: Record<number, string> = {
  1: "汉", 2: "蒙古", 3: "回", 4: "藏", 5: "维吾尔", 6: "苗", 7: "彝", 8: "壮", 9: "布依", 10: "朝鲜",
  11: "满", 12: "侗", 13: "瑶", 14: "白", 15: "土家", 16: "哈尼", 17: "哈萨克", 18: "傣", 19: "黎", 20: "傈僳",
  21: "佤", 22: "畲", 23: "高山", 24: "拉祜", 25: "水", 26: "东乡", 27: "纳西", 28: "景颇", 29: "柯尔克孜", 30: "土",
  31: "达斡尔", 32: "仫佬", 33: "羌", 34: "布朗", 35: "撒拉", 36: "毛南", 37: "仡佬", 38: "锡伯", 39: "阿昌", 40: "普米",
  41: "塔吉克", 42: "怒", 43: "乌孜别克", 44: "俄罗斯", 45: "鄂温克", 46: "德昂", 47: "保安", 48: "裕固", 49: "京", 50: "塔塔尔",
  51: "独龙", 52: "鄂伦春", 53: "赫哲", 54: "门巴", 55: "珞巴", 56: "基诺",
};

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textValue(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function recordValue(record: UnknownRecord, name: string): unknown {
  const normalized = name.toLocaleLowerCase();
  for (const [key, value] of Object.entries(record)) {
    if (key.toLocaleLowerCase() === normalized) return value;
  }
  return undefined;
}

function recordText(record: UnknownRecord, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = textValue(recordValue(record, name));
    if (value !== undefined && value !== "") return value;
  }
  return undefined;
}

function normalizedParams(paramsText: string): Record<string, string> {
  try {
    return Object.fromEntries(Object.entries(parseManualRequestParams(paramsText)).map(([key, value]) => [key.toLocaleLowerCase(), value]));
  } catch {
    return {};
  }
}

function scalarResponseValues(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const values: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    const text = textValue(entry);
    if (text !== undefined) values[key.toLocaleUpperCase()] = text;
  }
  return values;
}

function loginResponseValues(body: string): Record<string, string> {
  const trimmed = body.trim().replace(/^\uFEFF/, "");
  if (trimmed !== "") {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return scalarResponseValues(parsed);
    } catch {
      // TZT responses use the readable key=value format handled below.
    }
  }
  try {
    return parseLocalCacheText(body);
  } catch {
    return {};
  }
}

function upperCaseValues(values: Record<string, string> | undefined): Record<string, string> {
  if (values === undefined) return {};
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key.toLocaleUpperCase(), value]));
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (value !== undefined && value.trim() !== "") return value.trim();
  }
  return undefined;
}

export function getManualRequestAction(paramsText: string): string | undefined {
  const params = normalizedParams(paramsText);
  return params.action;
}

export function isTestIdCardLoginRequest(paramsText: string): boolean {
  return getManualRequestAction(paramsText) === "100";
}

/**
 * 构造客户信息查询请求，字段和命名与 App 实际发出的 cxkhxx 请求保持一致：
 * intactToServer、Tfrom、reqno、tztsNo、action、khh、serviceId、ReqLinkType、
 * Token、mobilecode。登录请求里的账号、密码和设备上下文不再透传。
 */
export function buildTestIdCardCustomerParams(
  loginParamsText: string,
  loginResponseBody: string,
  loginValues?: Record<string, string>,
  now = Date.now(),
): Record<string, string> {
  const loginParams = parseManualRequestParams(loginParamsText);
  const request = Object.fromEntries(Object.entries(loginParams).map(([key, value]) => [key.toLocaleLowerCase(), value]));
  const response = { ...loginResponseValues(loginResponseBody), ...upperCaseValues(loginValues) };
  const requestValue = (...names: string[]): string | undefined => {
    for (const name of names) {
      const value = request[name.toLocaleLowerCase()];
      if (value !== undefined && value.trim() !== "") return value.trim();
    }
    return undefined;
  };
  const responseValue = (...names: string[]): string | undefined => firstNonEmpty(...names.map((name) => response[name.toLocaleUpperCase()]));

  const intactToServer = firstNonEmpty(requestValue("intactToServer"), responseValue("intactToServer"));
  const tfrom = firstNonEmpty(requestValue("tfrom"), responseValue("tfrom"), "iphone") ?? "iphone";
  const tztsNo = firstNonEmpty(requestValue("tztsNo"), responseValue("tztsNo"));
  const customerNumber = firstNonEmpty(responseValue("USERCODE", "KHH"), requestValue("khh", "usercode"));
  const token = firstNonEmpty(responseValue("USER_TOKEN", "TOKEN"), requestValue("usertoken", "token"));
  const mobileCode = firstNonEmpty(requestValue("mobilecode"), responseValue("mobilecode"));

  if (customerNumber === undefined) throw new Error("登录应答缺少客户号，无法查询客户信息");
  if (token === undefined) throw new Error("登录应答缺少 TOKEN，无法查询客户信息");
  if (mobileCode === undefined) throw new Error("登录请求缺少 MobileCode，无法查询客户信息");

  const params: Record<string, string> = Object.create(null) as Record<string, string>;
  if (intactToServer !== undefined) params.intactToServer = intactToServer;
  params.Tfrom = tfrom;
  params.reqno = String(now);
  if (tztsNo !== undefined) params.tztsNo = tztsNo;
  params.action = TEST_ID_CARD_CUSTOMER_ACTION;
  params.khh = customerNumber;
  params.serviceId = TEST_ID_CARD_CUSTOMER_SERVICE_ID;
  params.ReqLinkType = "1";
  params.Token = token;
  params.mobilecode = mobileCode;
  return params;
}

export function buildTestIdCardCustomerRequest(
  loginParamsText: string,
  loginResponseBody: string,
  loginValues?: Record<string, string>,
  now = Date.now(),
): string {
  return formatManualRequestParams(buildTestIdCardCustomerParams(loginParamsText, loginResponseBody, loginValues, now));
}

function parseResponseRoot(body: string): unknown {
  const trimmed = body.trim().replace(/^\uFEFF/, "");
  if (trimmed === "") throw new Error("客户信息查询应答为空");
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      // Fall through to the native key=value format.
    }
  }
  try {
    return parseLocalCacheText(body);
  } catch {
    throw new Error("无法解析客户信息查询应答");
  }
}

function hasCustomerFields(record: UnknownRecord): boolean {
  return recordText(record, "zjbh") !== undefined && recordText(record, "khmc", "khjc") !== undefined;
}

const CUSTOMER_CONTAINER_KEYS = ["RESULT", "result", "records", "RECORDS", "data", "DATA", "info", "INFO", "body", "BODY", "response", "RESPONSE"];

function findCustomerRecord(value: unknown, depth = 0, budget = { visited: 0 }, parsedStrings = new Set<string>()): UnknownRecord | undefined {
  if (depth > 8 || budget.visited >= 300) return undefined;
  budget.visited += 1;

  if (typeof value === "string") {
    const trimmed = value.trim().replace(/^\uFEFF/, "");
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
    if (parsedStrings.has(trimmed)) return undefined;
    parsedStrings.add(trimmed);
    try {
      return findCustomerRecord(JSON.parse(trimmed) as unknown, depth + 1, budget, parsedStrings);
    } catch {
      return undefined;
    }
  }

  if (Array.isArray(value)) {
    for (const entry of value.slice(0, 32)) {
      const found = findCustomerRecord(entry, depth + 1, budget, parsedStrings);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  if (!isRecord(value)) return undefined;
  if (hasCustomerFields(value)) return value;

  for (const key of CUSTOMER_CONTAINER_KEYS) {
    const nested = recordValue(value, key);
    if (nested === undefined) continue;
    const found = findCustomerRecord(nested, depth + 1, budget, parsedStrings);
    if (found !== undefined) return found;
  }

  for (const nested of Object.values(value)) {
    if (typeof nested !== "object" && typeof nested !== "string") continue;
    const found = findCustomerRecord(nested, depth + 1, budget, parsedStrings);
    if (found !== undefined) return found;
  }
  return undefined;
}

function payloadMessage(value: unknown, depth = 0): string | undefined {
  if (depth > 4) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
      return payloadMessage(JSON.parse(trimmed) as unknown, depth + 1);
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(value)) {
    for (const entry of value.slice(0, 8)) {
      const message = payloadMessage(entry, depth + 1);
      if (message !== undefined) return message;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const direct = recordText(value, "ERRORMESSAGE", "ERRORMSG", "note", "NOTE", "message", "MESSAGE", "error", "ERROR");
  if (direct !== undefined) return direct;
  for (const key of CUSTOMER_CONTAINER_KEYS) {
    const message = payloadMessage(recordValue(value, key), depth + 1);
    if (message !== undefined) return message;
  }
  return undefined;
}

function normalizeCompactDate(value: string | undefined, longTerm = false): string {
  const text = value?.trim() ?? "";
  if (text === "") return "";
  if (text.includes("长期")) return "长期";
  const digits = text.replace(/\D/g, "");
  if (digits.length !== 8) return text;
  if (longTerm && digits === "30001231") return "长期";
  const year = digits.slice(0, 4);
  const month = digits.slice(4, 6);
  const day = digits.slice(6, 8);
  if (Number(year) < 1900 || Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > 31) return text;
  return `${year}.${month}.${day}`;
}

function birthDateFromId(idNumber: string | undefined): string {
  const text = idNumber?.trim() ?? "";
  if (!/^\d{17}[\dXx]$/.test(text)) return "";
  return normalizeCompactDate(text.slice(6, 14));
}

function sexFromCode(code: string | undefined, idNumber: string | undefined): "男" | "女" | "" {
  const normalized = code?.trim();
  if (normalized === "男" || normalized === "女") return normalized;
  if (normalized === "1") return "男";
  if (normalized === "2") return "女";
  const text = idNumber?.trim() ?? "";
  if (!/^\d{17}[\dXx]$/.test(text)) return "";
  return Number(text[16]) % 2 === 1 ? "男" : "女";
}

function ethnicityFromCode(code: string | undefined): string {
  const normalized = code?.trim() ?? "";
  if (normalized === "") return "";
  return ETHNICITY_NAMES[Number(normalized)] ?? "";
}

export function parseTestIdCardCustomerInfo(body: string): TestIdCardInfo {
  const root = parseResponseRoot(body);
  const record = findCustomerRecord(root);
  if (record === undefined) {
    const message = payloadMessage(root);
    throw new Error(message === undefined ? "客户信息应答中未找到客户记录" : `客户信息查询失败：${message}`);
  }

  const name = recordText(record, "khmc", "khjc") ?? "";
  const idNumber = (recordText(record, "zjbh") ?? "").toLocaleUpperCase();
  if (name === "") throw new Error("客户信息缺少姓名");
  if (idNumber === "") throw new Error("客户信息缺少身份证号");

  const birthDate = normalizeCompactDate(recordText(record, "csrq")) || birthDateFromId(idNumber);
  const validToRaw = recordText(record, "zjjzrq", "zjzrq");

  return {
    name,
    idNumber,
    address: recordText(record, "zjdz", "dz") ?? "",
    issuingAuthority: recordText(record, "zjfzjg") ?? "",
    birthDate,
    validFrom: normalizeCompactDate(recordText(record, "zjqsrq")),
    validTo: normalizeCompactDate(validToRaw, true),
    sex: sexFromCode(recordText(record, "xb"), idNumber),
    ethnicity: ethnicityFromCode(recordText(record, "mzdm")),
    customerNumber: recordText(record, "khh") ?? "",
  };
}

export function readTestIdCardPreference(storage: TestIdCardPreferenceStorage | undefined): boolean {
  try {
    return storage?.getItem(TEST_ID_CARD_PREFERENCE_KEY) === "true";
  } catch {
    return false;
  }
}

export function writeTestIdCardPreference(storage: TestIdCardPreferenceStorage | undefined, enabled: boolean): void {
  try {
    storage?.setItem(TEST_ID_CARD_PREFERENCE_KEY, String(enabled));
  } catch {
    // Preference persistence is optional in restricted renderer contexts.
  }
}
