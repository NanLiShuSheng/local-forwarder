import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTestIdCardCustomerParams,
  buildTestIdCardCustomerRequest,
  isTestIdCardLoginRequest,
  parseTestIdCardCustomerInfo,
  readTestIdCardPreference,
  writeTestIdCardPreference,
  type TestIdCardPreferenceStorage,
} from "../../src/shared/test-id-card";
import { parseManualRequestParams } from "../../src/shared/manual-request";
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
    birthDate: "1990.01.01",
    validFrom: "2015.01.01",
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
  assert.equal(info.birthDate, "1990.01.01");
  assert.equal(info.sex, "女");
  assert.equal(info.validTo, "2045.01.01");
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
