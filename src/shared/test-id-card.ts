import type { TestIdCardInfo } from "./contracts";
import { parseLocalCacheText } from "./local-cache";
import { formatManualRequestParams, parseManualRequestParams } from "./manual-request";

export const TEST_ID_CARD_CUSTOMER_SERVICE_ID = "esb.wwygt.zhcx.cxkhxx";
/** 当前 App 的 /reqxml 统一走 49055 转发，由 serviceId 区分具体服务。 */
export const TEST_ID_CARD_CUSTOMER_ACTION = "49055";
export const TEST_ID_CARD_PREFERENCE_KEY = "local-forwarder.request.generate-test-id-card";
/** 客户信息接口用 30001231 表示身份证有效期截止日为长期。 */
const TEST_ID_CARD_LONG_TERM_DATE = "30001231";
/** 测试证件编辑框与预览图统一使用的中文长期有效文案。 */
const TEST_ID_CARD_LONG_TERM_TEXT = "长期";
/** 有效年限默认值按办证当日周岁计算，横跨 16、26、46 三个年龄边界。 */
const TEST_ID_CARD_VALIDITY_YEAR_OPTIONS = [5, 10, 20] as const;
/** 超过 45 周岁时默认建议长期有效；46 周岁生日用于反推默认有效期起。 */
const TEST_ID_CARD_LONG_TERM_MIN_AGE = 46;
/** 公历每月天数表；二月会根据闰年规则在 28 与 29 之间切换。 */
const TEST_ID_CARD_MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
/** 紧凑日期格式固定为 8 位数字，例如 20240229。 */
const TEST_ID_CARD_COMPACT_DATE_PATTERN = /^(\d{4})(\d{2})(\d{2})$/;
/** 分隔日期允许 -、/、.，并要求前后使用同一种分隔符以拒绝歧义输入。 */
const TEST_ID_CARD_SEPARATED_DATE_PATTERN = /^(\d{4})([-./])(\d{1,2})\2(\d{1,2})$/;

/** 身份证日期选择器与有效期规则共用的完整日历日期。 */
export interface TestIdCardDateParts {
  year: number;
  month: number;
  day: number;
}

/** 有效期字段标识：validFrom 表示有效期起，validTo 表示有效期止。 */
export type TestIdCardValidityField = "validFrom" | "validTo";

/** 按办证年龄推导出的默认有效期规则；长期有效时 years 为 null 且 validTo 为“长期”。 */
export interface TestIdCardValidityRule {
  age: number;
  years: 5 | 10 | 20 | null;
  longTerm: boolean;
  validTo: string;
}

/** 修改一个有效期字段后，对另一个字段给出的默认值建议。 */
export interface TestIdCardValiditySuggestion {
  field: TestIdCardValidityField;
  value: string;
}

export interface TestIdCardPreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

type UnknownRecord = Record<string, unknown>;

/** GT_MZDM 柜台民族代码字典，99 表示其他；代码未命中时按业务约定回退为汉族。 */
const ETHNICITY_NAMES: Record<number, string> = {
  1: "汉族", 2: "蒙古族", 3: "回族", 4: "藏族", 5: "维吾尔族", 6: "苗族", 7: "彝族", 8: "壮族", 9: "布依族", 10: "朝鲜族",
  11: "满族", 12: "侗族", 13: "瑶族", 14: "白族", 15: "土家族", 16: "哈尼族", 17: "哈萨克族", 18: "傣族", 19: "黎族", 20: "傈僳族",
  21: "佤族", 22: "畲族", 23: "高山族", 24: "拉祜族", 25: "水族", 26: "东乡族", 27: "纳西族", 28: "景颇族", 29: "柯尔克孜族", 30: "土族",
  31: "达斡尔族", 32: "仫佬族", 33: "羌族", 34: "布朗族", 35: "撒拉族", 36: "毛南族", 37: "仡佬族", 38: "锡伯族", 39: "阿昌族", 40: "普米族",
  41: "塔吉克族", 42: "怒族", 43: "乌孜别克族", 44: "俄罗斯族", 45: "鄂温克族", 46: "德昂族", 47: "保安族", 48: "裕固族", 49: "京族", 50: "塔塔尔族",
  51: "独龙族", 52: "鄂伦春族", 53: "赫哲族", 54: "门巴族", 55: "珞巴族", 56: "基诺族", 99: "其他",
};
/** cxkhxx 的 mzdm 为空或不在 GT_MZDM 字典中时统一回退到汉族字典项。 */
const DEFAULT_TEST_ID_CARD_ETHNICITY = "汉族";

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
 * 从本次 action100 登录应答归一后的字段中读取 FundAccount，供测试证件预览页右上角展示。
 * 键名不区分大小写；空值或空白值视为应答未提供，返回 undefined 从而不渲染该信息。
 *
 * @param loginValues action100 登录成功后提取出的应答字段表。
 * @returns 去空白后的资金账号；未提供或为空时返回 undefined。
 */
export function getTestIdCardFundAccount(loginValues: Record<string, string> | undefined): string | undefined {
  if (loginValues === undefined) return undefined;
  for (const [key, value] of Object.entries(loginValues)) {
    if (key.toLocaleLowerCase() !== "fundaccount") continue;
    const fundAccount = value.trim();
    return fundAccount === "" ? undefined : fundAccount;
  }
  return undefined;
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

/**
 * 规范化测试证件编辑框中的日期文本，保证输入过程中可继续编辑，并统一长期有效展示。
 *
 * @param value 输入框当前文本，可能包含数字、点号等分隔符或“长期”。
 * @param allowLongTerm 是否允许长期有效：有效期截止日传 true，出生日期与有效期起传 false。
 * @returns 允许长期且输入 30001231（含 3000.12.31 等分隔形式）时返回“长期”；其余返回最多 8 位数字。
 */
export function normalizeTestIdCardDateInput(value: string, allowLongTerm = false): string {
  const text = value.trim();
  // 截止日期输入完整“长期”后统一为固定文案，避免再次被数字过滤逻辑清空。
  if (allowLongTerm && text.includes(TEST_ID_CARD_LONG_TERM_TEXT)) return TEST_ID_CARD_LONG_TERM_TEXT;
  // 用户逐字输入“长”时保留可继续编辑的前缀，否则受控输入框会吞掉尚未输完的内容。
  if (allowLongTerm && text !== "" && TEST_ID_CARD_LONG_TERM_TEXT.startsWith(text)) return text;
  const digits = text.replace(/\D/g, "").slice(0, 8);
  // 公安客户信息中 30001231 表示长期有效；手动修改后与接口解析保持同一展示规则，避免预览拆成 3000.12.31。
  if (allowLongTerm && digits === TEST_ID_CARD_LONG_TERM_DATE) return TEST_ID_CARD_LONG_TERM_TEXT;
  return digits;
}

/**
 * 判断指定年份是否为公历闰年，供日期解析和月底收敛共用。
 *
 * @param year 四位公历年份。
 * @returns 能被 4 整除且不被 100 整除，或能被 400 整除时为 true；否则为 false。
 */
function isTestIdCardLeapYear(year: number): boolean {
  // 世纪年只有能被 400 整除才是闰年，例如 2000 年是闰年而 2100 年不是。
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/**
 * 返回指定公历月份的真实天数，避免 2 月 30 日等非法日期进入有效期计算。
 *
 * @param year 四位公历年份，用于判断二月是否为闰月。
 * @param month 月份，合法范围为 1–12。
 * @returns 该月天数；月份越界时返回 0。
 */
function daysInTestIdCardMonth(year: number, month: number): number {
  // 越界月份不参与日历计算，直接返回 0 由调用方拒绝该日期。
  if (month < 1 || month > 12) return 0;
  // 二月按公历闰年规则在 28、29 天之间切换，其余月份直接读取固定天数表。
  if (month === 2) return isTestIdCardLeapYear(year) ? 29 : 28;
  return TEST_ID_CARD_MONTH_DAYS[month - 1] ?? 0;
}

/**
 * 解析身份证编辑中使用的日期，支持 YYYYMMDD 及使用 -、/、. 分隔的常见写法。
 *
 * @param value 用户输入或内部保存的日期文本。
 * @returns 真实存在的日历日期；格式或日期非法时返回 undefined。
 */
export function parseTestIdCardDate(value: string): TestIdCardDateParts | undefined {
  const text = value.trim();
  const compactMatch = TEST_ID_CARD_COMPACT_DATE_PATTERN.exec(text);
  const separatedMatch = compactMatch === null ? TEST_ID_CARD_SEPARATED_DATE_PATTERN.exec(text) : null;
  const match = compactMatch ?? separatedMatch;
  // 既不是 8 位数字也不是统一分隔格式时无法确定日期，交由调用方按未完成或错误处理。
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(compactMatch === null ? match[3] : match[2]);
  const day = Number(compactMatch === null ? match[4] : match[3]);
  // 公历没有 0 年且身份证业务只使用四位年份，超界年份视为非法日期。
  if (year < 1 || year > 9999) return undefined;
  const maxDay = daysInTestIdCardMonth(year, month);
  // 月份越界或日期超过当月实际天数时返回 undefined，避免无效日期参与默认值推导和日历定位。
  if (maxDay === 0 || day < 1 || day > maxDay) return undefined;
  return { year, month, day };
}

/**
 * 将日历日期格式化为紧凑 YYYYMMDD 文本，供有效期默认值推导和日期选择器共用。
 *
 * @param date 已解析的年月日对象；调用方应保证其来自真实日历日期。
 * @returns 左侧补零后的 8 位日期文本。
 */
export function formatTestIdCardDate(date: TestIdCardDateParts): string {
  return `${String(date.year).padStart(4, "0")}${String(date.month).padStart(2, "0")}${String(date.day).padStart(2, "0")}`;
}

/**
 * 在公历日期上增减整年；2 月 29 日落到非闰年时收敛到 2 月 28 日。
 *
 * @param date 原始日历日期。
 * @param years 增加的年数，可为负数以反向推导有效期起。
 * @returns 目标年份的同月同日；目标日期非法时返回 undefined。
 */
function addYearsToTestIdCardDate(date: TestIdCardDateParts, years: number): TestIdCardDateParts | undefined {
  const year = date.year + years;
  // 加减年份后仍需落在四位数公历年份内，否则无法生成有效的 YYYYMMDD。
  if (year < 1 || year > 9999) return undefined;
  const maxDay = daysInTestIdCardMonth(year, date.month);
  // 闰日加年可能落到平年，按有效期末尾习惯收敛到当月最后一天而不是溢出到 3 月。
  const day = Math.min(date.day, maxDay);
  return { year, month: date.month, day };
}

/**
 * 计算指定日期当天的整周岁，用于判断办证年龄所属的有效年限档位。
 *
 * @param birthDate 出生日期，支持紧凑或分隔日期文本。
 * @param issuingDate 办证日期，通常为有效期起。
 * @returns 办证日期早于出生日期或任一日期非法时返回 undefined；否则返回整周岁。
 */
export function calculateTestIdCardAge(birthDate: string, issuingDate: string): number | undefined {
  const birth = parseTestIdCardDate(birthDate);
  const issuing = parseTestIdCardDate(issuingDate);
  // 任一日期非法时无法可靠计算年龄，默认值推导直接返回 undefined。
  if (birth === undefined || issuing === undefined) return undefined;
  const birthKey = birth.year * 10_000 + birth.month * 100 + birth.day;
  const issuingKey = issuing.year * 10_000 + issuing.month * 100 + issuing.day;
  // 办证日期早于出生日期时无法按年龄给出合理默认值，直接返回 undefined。
  if (issuingKey < birthKey) return undefined;
  let age = issuing.year - birth.year;
  // 当年尚未到生日时年龄减一，确保 16、26、46 岁边界按生日当天生效。
  if (issuing.month < birth.month || (issuing.month === birth.month && issuing.day < birth.day)) age -= 1;
  return age;
}

/**
 * 按办证年龄推导有效年限和默认有效期止：未满 16 周岁 5 年、16–25 周岁 10 年、
 * 26–45 周岁 20 年、超过 45 周岁默认长期有效。
 *
 * @param birthDate 出生日期。
 * @param validFrom 有效期起，也就是办证日期。
 * @returns 年龄、有效年限、是否长期及默认有效期止；日期不完整或非法时返回 undefined。
 */
export function getTestIdCardValidityRule(birthDate: string, validFrom: string): TestIdCardValidityRule | undefined {
  const birth = parseTestIdCardDate(birthDate);
  const start = parseTestIdCardDate(validFrom);
  // 出生日期或有效期起不是真实日期时不能套用年龄规则。
  if (birth === undefined || start === undefined) return undefined;
  const age = calculateTestIdCardAge(birthDate, validFrom);
  // 有效期起早于出生日期或无法算出整周岁时，不做年限推断。
  if (age === undefined) return undefined;
  let years: TestIdCardValidityRule["years"];
  // 未满 16 周岁（含 15 岁及以下）默认按 5 年期限给出建议。
  if (age < 16) {
    years = 5;
  // 16–25 周岁默认按 10 年期限给出建议。
  } else if (age <= 25) {
    years = 10;
  // 26–45 周岁默认按 20 年期限给出建议。
  } else if (age <= 45) {
    years = 20;
  // 超过 45 周岁（即 46 岁起）默认建议长期有效，但最终期限由用户自行选择。
  } else {
    return { age, years: null, longTerm: true, validTo: TEST_ID_CARD_LONG_TERM_TEXT };
  }
  const end = addYearsToTestIdCardDate(start, years);
  // 目标年份超出四位数范围时无法生成有效结束日期，返回 undefined 避免输出异常文本。
  if (end === undefined) return undefined;
  return { age, years, longTerm: false, validTo: formatTestIdCardDate(end) };
}

/**
 * 根据出生日期和有效期起推导默认有效期止，供修改有效期起后自动建议截止日期。
 *
 * @param birthDate 出生日期。
 * @param validFrom 有效期起。
 * @returns 按办证年龄得到的默认有效期止；规则不完整时返回 undefined。
 */
export function suggestTestIdCardValidTo(birthDate: string, validFrom: string): string | undefined {
  return getTestIdCardValidityRule(birthDate, validFrom)?.validTo;
}

/**
 * 根据出生日期和有效期止反推默认有效期起，供修改有效期止后自动建议起始日期。
 * 长期有效且未提供有效 fallback 时，默认从 46 周岁生日开始。
 *
 * @param birthDate 出生日期。
 * @param validTo 有效期止，可为日期、30001231 或“长期”。
 * @param fallbackValidFrom 当前已有有效期起；长期有效时取它和 46 周岁生日的较晚值。
 * @returns 与有效期止及年龄档位匹配的默认有效期起；无法匹配时返回 undefined。
 */
export function suggestTestIdCardValidFrom(
  birthDate: string,
  validTo: string,
  fallbackValidFrom?: string,
): string | undefined {
  const birth = parseTestIdCardDate(birthDate);
  // 出生日期非法时既无法反推有限年限，也无法计算 46 周岁长期有效起点。
  if (birth === undefined) return undefined;
  const normalizedValidTo = normalizeTestIdCardDateInput(validTo, true);
  // 有效期止为长期时，最早可选日期是出生日期加 46 年，且不能早于当前已填写的有效期起。
  if (normalizedValidTo === TEST_ID_CARD_LONG_TERM_TEXT) {
    const earliest = addYearsToTestIdCardDate(birth, TEST_ID_CARD_LONG_TERM_MIN_AGE);
    // 出生年份加 46 年后超出四位数年份，无法给出合法的默认有效期起。
    if (earliest === undefined) return undefined;
    const fallback = fallbackValidFrom === undefined ? undefined : parseTestIdCardDate(fallbackValidFrom);
    const earliestKey = earliest.year * 10_000 + earliest.month * 100 + earliest.day;
    const fallbackKey = fallback === undefined ? -1 : fallback.year * 10_000 + fallback.month * 100 + fallback.day;
    // 已有有效期起晚于 46 周岁生日时保留用户输入，否则回落到 46 周岁生日。
    return fallback !== undefined && fallbackKey >= earliestKey ? formatTestIdCardDate(fallback) : formatTestIdCardDate(earliest);
  }
  const target = parseTestIdCardDate(normalizedValidTo);
  // 有效期止不是有效日期（含未输入完整）时不能反推起期。
  if (target === undefined) return undefined;
  // 依次尝试 5、10、20 年档位，只有反推后的有效期起能再次正向得到同一截止日时才算命中。
  for (const years of TEST_ID_CARD_VALIDITY_YEAR_OPTIONS) {
    const candidate = addYearsToTestIdCardDate(target, -years);
    // 反推年份越界时跳过该档位，继续检查其他合法年限。
    if (candidate === undefined) continue;
    const candidateText = formatTestIdCardDate(candidate);
    const rule = getTestIdCardValidityRule(birthDate, candidateText);
    // 年龄档位必须与假设年限一致，避免把 25 周岁的 10 年期限误算成其他档位。
    if (rule !== undefined && rule.years === years && rule.validTo === formatTestIdCardDate(target)) return candidateText;
  }
  return undefined;
}

/**
 * 根据用户刚修改的有效期字段，给出另一个字段的默认选择值。
 *
 * @param field 刚修改的字段：validFrom 表示有效期起，validTo 表示有效期止。
 * @param birthDate 当前出生日期。
 * @param validFrom 当前有效期起。
 * @param validTo 当前有效期止。
 * @returns 需要对端字段写入的建议值；无法计算时返回 undefined。
 */
export function suggestTestIdCardValidityValue(
  field: TestIdCardValidityField,
  birthDate: string,
  validFrom: string,
  validTo: string,
): TestIdCardValiditySuggestion | undefined {
  // 用户刚修改有效期起时，默认值落在有效期止。
  if (field === "validFrom") {
    const suggested = suggestTestIdCardValidTo(birthDate, validFrom);
    return suggested === undefined ? undefined : { field: "validTo", value: suggested };
  }
  // 用户刚修改有效期止时，默认值落在有效期起，并允许长期有效沿用已有起期作为下限参考。
  const suggested = suggestTestIdCardValidFrom(birthDate, validTo, validFrom);
  return suggested === undefined ? undefined : { field: "validFrom", value: suggested };
}

/**
 * 规范化客户信息接口返回的日期字段。
 *
 * @param value 接口返回的日期文本，可能包含分隔符或“长期”。
 * @param longTerm 是否允许长期有效：仅有效期截止日传 true。
 * @returns 合法 8 位日期返回 YYYYMMDD；长期编码返回“长期”；其余保留原文本供卡片兜底展示。
 */
function normalizeCompactDate(value: string | undefined, longTerm = false): string {
  const text = value?.trim() ?? "";
  if (text === "") return "";
  if (text.includes(TEST_ID_CARD_LONG_TERM_TEXT)) return TEST_ID_CARD_LONG_TERM_TEXT;
  const digits = text.replace(/\D/g, "");
  if (digits.length !== 8) return text;
  if (longTerm && digits === TEST_ID_CARD_LONG_TERM_DATE) return TEST_ID_CARD_LONG_TERM_TEXT;
  const year = digits.slice(0, 4);
  const month = digits.slice(4, 6);
  const day = digits.slice(6, 8);
  if (Number(year) < 1900 || Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > 31) return text;
  return digits;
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

/**
 * 将 GT_MZDM 字典中的民族全称转换为身份证卡面显示的简称。
 *
 * @param ethnicity 字典中的民族全称，例如“汉族”“蒙古族”。
 * @returns 去掉末尾“族”字后的卡面名称；像“其他”这类本身不是“族”结尾的值保持不变。
 */
function toIdCardEthnicityName(ethnicity: string): string {
  return ethnicity.endsWith("族") ? ethnicity.slice(0, -1) : ethnicity;
}

function ethnicityFromCode(code: string | undefined): string {
  const normalized = code?.trim() ?? "";
  // cxkhxx 未返回民族或返回空白值时按汉族字典项兜底，避免预览中的民族字段为空。
  const ethnicity = normalized === ""
    ? DEFAULT_TEST_ID_CARD_ETHNICITY
    // 99 已映射为“其他”；字典外编码同样回退到汉族字典项。
    : ETHNICITY_NAMES[Number(normalized)] ?? DEFAULT_TEST_ID_CARD_ETHNICITY;
  // 身份证卡面按业务习惯显示民族简称，例如“汉族”只显示“汉”。
  return toIdCardEthnicityName(ethnicity);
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
