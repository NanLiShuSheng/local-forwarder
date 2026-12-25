import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTestIdCardCustomerParams,
  buildTestIdCardCustomerRequest,
  calculateTestIdCardAge,
  formatTestIdCardDate,
  getTestIdCardFundAccount,
  getTestIdCardValidityRule,
  isTestIdCardLoginRequest,
  normalizeTestIdCardDateInput,
  parseTestIdCardDate,
  parseTestIdCardCustomerInfo,
  readTestIdCardPreference,
  suggestTestIdCardValidFrom,
  suggestTestIdCardValidityValue,
  suggestTestIdCardValidTo,
  writeTestIdCardPreference,
  type TestIdCardPreferenceStorage,
} from "../../src/shared/test-id-card";
import { parseManualRequestParams } from "../../src/shared/manual-request";
import { extractManualLoginValues } from "../../src/core/request/manual-request";
import { getManualRequestConfigValidationError } from "../../src/shared/validation";

const LOGIN_PARAMS = [
  "intactToServer=(%24IntactToServer)",
  "TFrom=android",
  "tztsNo=context-token",
  "action=100",
  "MobileCode=encrypted-mobile",
  "khh=request-customer",
].join("\n");

const LOGIN_RESPONSE = JSON.stringify({ ERRORNO: "1", Token: "login-token", UserCode: "response-customer" });

test("detects action=100 case-insensitively for the test identity option", () => {
  assert.equal(isTestIdCardLoginRequest("Action=100\naccount=demo"), true);
  assert.equal(isTestIdCardLoginRequest("ACTION = 100\naccount=demo"), true);
  assert.equal(isTestIdCardLoginRequest("Action=104"), false);
  assert.equal(isTestIdCardLoginRequest("Action=49055"), false);
  assert.equal(isTestIdCardLoginRequest("not-a-valid-line"), false);
});

test("reads FundAccount from the current action100 response for the test identity header", () => {
  const jsonValues = extractManualLoginValues("action=100", JSON.stringify({ ErrorNo: "1", FundAccount: 109220495 }));
  assert.equal(jsonValues?.FUNDACCOUNT, "109220495");
  assert.equal(getTestIdCardFundAccount(jsonValues), "109220495");

  const nativeResponse = "Action = 100\nErrorNo = 1\nfundAccount = 880005597770";
  assert.equal(getTestIdCardFundAccount(extractManualLoginValues("action=100", nativeResponse)), "880005597770");

  const emptyValues = extractManualLoginValues("action=100", JSON.stringify({ ErrorNo: "1", FundAccount: "  " }));
  assert.equal(getTestIdCardFundAccount(emptyValues), undefined);
  assert.equal(getTestIdCardFundAccount(extractManualLoginValues("action=100", JSON.stringify({ ErrorNo: "1" }))), undefined);
  assert.equal(getTestIdCardFundAccount(undefined), undefined);
});

test("builds the 49055 customer-info request from the current login context", () => {
  const params = buildTestIdCardCustomerParams(LOGIN_PARAMS, LOGIN_RESPONSE, undefined, 1_700_000_000_000);
  assert.deepEqual({ ...params }, {
    intactToServer: "(%24IntactToServer)",
    Tfrom: "android",
    reqno: "1700000000000",
    tztsNo: "context-token",
    action: "49055",
    khh: "response-customer",
    serviceId: "esb.wwygt.zhcx.cxkhxx",
    ReqLinkType: "1",
    Token: "login-token",
    mobilecode: "encrypted-mobile",
  });
});

test("formats the 49055 request one parameter per line so lowercase action survives TZT parsing", () => {
  const paramsText = buildTestIdCardCustomerRequest(LOGIN_PARAMS, LOGIN_RESPONSE, undefined, 1_700_000_000_000);
  assert.equal(paramsText.includes("action=49055&"), false);
  assert.deepEqual(Object.fromEntries(Object.entries(parseManualRequestParams(paramsText))), {
    intactToServer: "(%24IntactToServer)",
    Tfrom: "android",
    reqno: "1700000000000",
    tztsNo: "context-token",
    action: "49055",
    khh: "response-customer",
    serviceId: "esb.wwygt.zhcx.cxkhxx",
    ReqLinkType: "1",
    Token: "login-token",
    mobilecode: "encrypted-mobile",
  });
});

test("builds customer info with response login values and does not invent tztsNo", () => {
  const params = buildTestIdCardCustomerParams(
    "action=100\nMobileCode=encrypted-mobile\nkhh=request-customer",
    JSON.stringify({ Token: "token-demo", UserCode: "customer-demo" }),
    { ERRORNO: "1" },
    42,
  );
  assert.equal(params.Tfrom, "iphone");
  assert.equal(params.khh, "customer-demo");
  assert.equal(params.Token, "token-demo");
  assert.equal(Object.hasOwn(params, "USER_TOKEN"), false);
  assert.equal(Object.hasOwn(params, "tztsNo"), false);
});

test("matches the app cxkhxx parameter set and removes login-only credentials", () => {
  const params = buildTestIdCardCustomerParams(
    [
      "Action=100",
      "account=demo-account",
      "password=demo-password",
      "compassword=demo-trade-password",
      "AccountType=zjaccount",
      "TFrom=newandroid",
      "IntactToServer=(%24IntactToServer)",
      "iPhoneKey=1700000000000",
      "CFrom=zxzq.android",
      "imei=demo-imei",
      "ReqNum=demo-imei=0=0=1=0=1700000000000",
      "clientversion=5.0",
      "mobilekind=android 13",
      "lipadd=192.168.1.10",
      "MobileCode=encrypted-mobile",
      "gridIndex=1",
    ].join("\n"),
    LOGIN_RESPONSE,
    undefined,
    1_700_000_000_100,
  );
  assert.deepEqual(Object.keys(params).sort(), [
    "ReqLinkType",
    "Tfrom",
    "Token",
    "action",
    "intactToServer",
    "khh",
    "mobilecode",
    "reqno",
    "serviceId",
  ]);
  assert.equal(params.action, "49055");
  assert.equal(params.Tfrom, "newandroid");
  assert.equal(params.intactToServer, "(%24IntactToServer)");
  for (const key of ["account", "password", "compassword", "AccountType"]) {
    assert.equal(Object.hasOwn(params, key), false);
  }
});

test("rejects customer-info request construction when login context is incomplete", () => {
  assert.throws(() => buildTestIdCardCustomerParams("action=100\nMobileCode=demo", JSON.stringify({ Token: "token-demo" })), /客户号/);
  assert.throws(() => buildTestIdCardCustomerParams("action=100\nMobileCode=demo\nkhh=demo", JSON.stringify({ ErrorNo: "1" })), /TOKEN/);
  assert.throws(() => buildTestIdCardCustomerParams("action=100\nkhh=demo", LOGIN_RESPONSE), /MobileCode/);
});

test("parses nested RESULT records and maps identity-card fields", () => {
  const customer = {
    khmc: "测试用户",
    zjbh: "11010119900101001X",
    zjdz: "测试省测试市测试路 1 号",
    zjfzjg: "测试市公安局",
    zjqsrq: "20150101",
    zjjzrq: "30001231",
    xb: "1",
    mzdm: "01",
    csrq: "19900101",
    khh: "CUSTOMER-001",
  };
  const body = JSON.stringify({ ERRORNO: "1", RESULT: JSON.stringify({ code: 1, records: [customer] }) });
  assert.deepEqual(parseTestIdCardCustomerInfo(body), {
    name: "测试用户",
    idNumber: "11010119900101001X",
    address: "测试省测试市测试路 1 号",
    issuingAuthority: "测试市公安局",
    birthDate: "19900101",
    validFrom: "20150101",
    validTo: "长期",
    sex: "男",
    ethnicity: "汉",
    customerNumber: "CUSTOMER-001",
  });
});

test("parses the native TZT key-value response and derives missing birth and sex from a full ID", () => {
  const customer = {
    khjc: "测试用户",
    zjbh: "11010119900101002X",
    zjdz: "测试省测试市测试路 1 号",
    zjfzjg: "测试市公安局",
    zjqsrq: "20150101",
    zjzrq: "20450101",
    mzdm: "1",
  };
  const body = `Action = 49055\nErrorNo = 1\nRESULT = ${JSON.stringify({ records: [customer] })}`;
  const info = parseTestIdCardCustomerInfo(body);
  assert.equal(info.name, "测试用户");
  assert.equal(info.birthDate, "19900101");
  assert.equal(info.sex, "女");
  assert.equal(info.validTo, "20450101");
});

test("defaults ethnicity to Han when cxkhxx mzdm is missing, empty, or unknown", () => {
  const baseCustomer = {
    khmc: "测试用户",
    zjbh: "11010119900101002X",
  };
  const missingBody = JSON.stringify({ records: [baseCustomer] });
  const emptyBody = JSON.stringify({ records: [{ ...baseCustomer, mzdm: "   " }] });
  const unknownBody = JSON.stringify({ records: [{ ...baseCustomer, mzdm: "57" }] });

  assert.equal(parseTestIdCardCustomerInfo(missingBody).ethnicity, "汉");
  assert.equal(parseTestIdCardCustomerInfo(emptyBody).ethnicity, "汉");
  assert.equal(parseTestIdCardCustomerInfo(unknownBody).ethnicity, "汉");
});

/**
 * GT_MZDM 字典中的 1–56 需转换为身份证卡面使用的民族简称，去掉“族”字；
 * 99 保留“其他”，通过完整遍历防止后续调整映射时遗漏或错位。
 */
test("translates all GT_MZDM ethnicity codes to ID-card short names", () => {
  const expectedEthnicities: Record<string, string> = {
    "1": "汉", "2": "蒙古", "3": "回", "4": "藏", "5": "维吾尔", "6": "苗", "7": "彝", "8": "壮",
    "9": "布依", "10": "朝鲜", "11": "满", "12": "侗", "13": "瑶", "14": "白", "15": "土家",
    "16": "哈尼", "17": "哈萨克", "18": "傣", "19": "黎", "20": "傈僳", "21": "佤", "22": "畲",
    "23": "高山", "24": "拉祜", "25": "水", "26": "东乡", "27": "纳西", "28": "景颇", "29": "柯尔克孜",
    "30": "土", "31": "达斡尔", "32": "仫佬", "33": "羌", "34": "布朗", "35": "撒拉", "36": "毛南",
    "37": "仡佬", "38": "锡伯", "39": "阿昌", "40": "普米", "41": "塔吉克", "42": "怒", "43": "乌孜别克",
    "44": "俄罗斯", "45": "鄂温克", "46": "德昂", "47": "保安", "48": "裕固", "49": "京", "50": "塔塔尔",
    "51": "独龙", "52": "鄂伦春", "53": "赫哲", "54": "门巴", "55": "珞巴", "56": "基诺", "99": "其他",
  };

  for (const [mzdm, expected] of Object.entries(expectedEthnicities)) {
    const body = JSON.stringify({ records: [{ khmc: "测试用户", zjbh: "11010119900101002X", mzdm }] });
    assert.equal(parseTestIdCardCustomerInfo(body).ethnicity, expected, `mzdm=${mzdm}`);
  }
});

/**
 * 覆盖身份证编辑器对有效期截止日的归一化：业务编码 30001231（含分隔符形式）
 * 应展示为“长期”，普通日期和不允许长期的其他日期字段保持原输入。
 */
test("normalizes edited valid-to input 30001231 as long-term", () => {
  assert.equal(normalizeTestIdCardDateInput("30001231", true), "长期");
  assert.equal(normalizeTestIdCardDateInput("3000.12.31", true), "长期");
  assert.equal(normalizeTestIdCardDateInput("20450101", true), "20450101");
  assert.equal(normalizeTestIdCardDateInput("长", true), "长");
  assert.equal(normalizeTestIdCardDateInput("30001231"), "30001231");
});

/**
 * 日期解析用于默认值推导、反向建议和日历定位，因此必须识别真实日历日期；
 * 但编辑框仍允许输入任意测试值并重新生成，不因解析失败被阻断。
 */
test("parses calendar dates and rejects impossible dates for default calculations", () => {
  assert.deepEqual(parseTestIdCardDate("20240229"), { year: 2024, month: 2, day: 29 });
  assert.deepEqual(parseTestIdCardDate("2024-02-29"), { year: 2024, month: 2, day: 29 });
  assert.equal(formatTestIdCardDate({ year: 2026, month: 2, day: 3 }), "20260203");
  assert.equal(parseTestIdCardDate("20230229"), undefined);
  assert.equal(parseTestIdCardDate("20241301"), undefined);
  assert.equal(parseTestIdCardDate("202401"), undefined);
});

/**
 * 办证年龄必须按有效期起当天是否已过生日计算整周岁，年龄分段边界直接决定默认有效年限。
 */
test("calculates issuing age in full years at the issuance date", () => {
  assert.equal(calculateTestIdCardAge("20100615", "20260614"), 15);
  assert.equal(calculateTestIdCardAge("20100615", "20260615"), 16);
  assert.equal(calculateTestIdCardAge("20001231", "20260101"), 25);
  assert.equal(calculateTestIdCardAge("20100615", "20100614"), undefined);
  assert.equal(calculateTestIdCardAge("20100230", "20260615"), undefined);
});

/**
 * 覆盖未满 16 周岁 5 年、16–25 周岁 10 年、26–45 周岁 20 年、超过 45 周岁默认长期有效，
 * 并确认闰日加年后会收敛到目标年份 2 月 28 日而不会溢出到 3 月。
 */
test("derives validity end date from age bracket and calendar-safe year addition", () => {
  const under16 = getTestIdCardValidityRule("20100615", "20250615");
  assert.equal(under16?.age, 15);
  assert.equal(under16?.years, 5);
  assert.equal(under16?.longTerm, false);
  assert.equal(under16?.validTo, "20300615");

  const age16 = getTestIdCardValidityRule("20100615", "20260615");
  assert.equal(age16?.age, 16);
  assert.equal(age16?.years, 10);
  assert.equal(age16?.validTo, "20360615");

  const age25 = getTestIdCardValidityRule("20000101", "20251231");
  assert.equal(age25?.age, 25);
  assert.equal(age25?.years, 10);
  assert.equal(age25?.validTo, "20351231");

  const age26 = getTestIdCardValidityRule("20000101", "20260101");
  assert.equal(age26?.age, 26);
  assert.equal(age26?.years, 20);
  assert.equal(age26?.validTo, "20460101");

  const age45 = getTestIdCardValidityRule("19800101", "20250101");
  assert.equal(age45?.age, 45);
  assert.equal(age45?.years, 20);
  assert.equal(age45?.validTo, "20450101");

  const age46 = getTestIdCardValidityRule("19800101", "20260101");
  assert.equal(age46?.age, 46);
  assert.equal(age46?.years, null);
  assert.equal(age46?.longTerm, true);
  assert.equal(age46?.validTo, "长期");
  assert.equal(suggestTestIdCardValidTo("19800101", "20260101"), "长期");

  const leapDay = getTestIdCardValidityRule("20120229", "20280229");
  assert.equal(leapDay?.age, 16);
  assert.equal(leapDay?.validTo, "20380228");
});

/**
 * 修改有效期起或有效期止后，另一个字段都应能基于反向日历计算得到默认值；
 * 长期有效在尚未满 46 周岁时默认到 46 周岁生日，已满 46 周岁时默认当天。
 */
test("suggests the counterpart validity value when either field changes", () => {
  assert.equal(suggestTestIdCardValidFrom("20100615", "20300615"), "20250615");
  assert.equal(suggestTestIdCardValidFrom("20000101", "20351231"), "20251231");
  assert.equal(suggestTestIdCardValidFrom("19800101", "20450101"), "20250101");
  assert.equal(suggestTestIdCardValidFrom("19800101", "20460101"), undefined);
  assert.equal(suggestTestIdCardValidFrom("19800101", "长期", "20251231"), "20260101");
  assert.equal(suggestTestIdCardValidFrom("19800101", "长期", "20260101"), "20260101");

  assert.deepEqual(suggestTestIdCardValidityValue("validFrom", "20100615", "20250615", ""), {
    field: "validTo",
    value: "20300615",
  });
  assert.deepEqual(suggestTestIdCardValidityValue("validTo", "20100615", "", "20300615"), {
    field: "validFrom",
    value: "20250615",
  });
});

/**
 * 年龄规则只用于给另一个有效期字段提供默认值，不应以任何校验结果阻断错误测试期限。
 * 即使用户已经填写了不符合年龄档位的有效期止，仍可继续计算默认值并允许重新生成。
 */
test("provides age-based validity defaults without blocking mismatched test periods", () => {
  assert.equal(suggestTestIdCardValidTo("20100615", "20250615"), "20300615");
  assert.equal(suggestTestIdCardValidTo("20000101", "20251231"), "20351231");
  assert.equal(suggestTestIdCardValidTo("19800101", "20260101"), "长期");
  assert.deepEqual(suggestTestIdCardValidityValue("validFrom", "20000101", "20251231", "20400101"), {
    field: "validTo",
    value: "20351231",
  });
});

test("reports a customer-info query failure without exposing unrelated response fields", () => {
  assert.throws(
    () => parseTestIdCardCustomerInfo(JSON.stringify({ ERRORNO: "0", ERRORMESSAGE: "服务未找到" })),
    /客户信息查询失败：服务未找到/,
  );
});

test("remembers the manual test identity choice and defaults to disabled", () => {
  const values = new Map<string, string>();
  const storage: TestIdCardPreferenceStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
  };
  assert.equal(readTestIdCardPreference(storage), false);
  writeTestIdCardPreference(storage, true);
  assert.equal(readTestIdCardPreference(storage), true);
  writeTestIdCardPreference(storage, false);
  assert.equal(readTestIdCardPreference(storage), false);
});

test("allows the per-send test identity flag in manual request validation", () => {
  assert.equal(getManualRequestConfigValidationError({
    host: "127.0.0.1",
    port: 8080,
    paramsText: "action=100",
    transport: "http",
    generateTestIdCard: true,
  }), undefined);
  assert.equal(getManualRequestConfigValidationError({
    host: "127.0.0.1",
    port: 8080,
    paramsText: "action=100",
    generateTestIdCard: "yes",
  }), "request.generateTestIdCard");
});
