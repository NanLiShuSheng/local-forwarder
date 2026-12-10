import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_PSWCODE_CONFIG, loadPswCodeConfig } from "../../../src/core/local-service/pswcode-config";
import { renderCaptchaPng } from "../../../src/core/local-service/pswcode-image";
import { PswCodeService } from "../../../src/core/local-service/pswcode-service";
import { createPswCodeToken, formatLocalTimestamp, parsePswCodeToken, validatePswCodeToken } from "../../../src/core/local-service/pswcode-token";

test("creates and validates a time-limited captcha token", () => {
  const now = new Date(2026, 11, 8, 17, 30, 45);
  const token = createPswCodeToken("1234", "1234", now);
  const parsed = parsePswCodeToken(token);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.answer, "1234");
  assert.equal(parsed.display, "1234");
  assert.equal(formatLocalTimestamp(now), "20261208173045");
  assert.equal(parsed.timestamp?.getTime(), now.getTime());
  assert.equal(validatePswCodeToken(token, "1234", 300, now).ok, true);
  assert.equal(validatePswCodeToken(token, "9999", 300, now).error, "验证码错误");
  assert.equal(validatePswCodeToken(token, "1234", 300, new Date(now.getTime() + 301_000)).error, "验证码已过期");
  assert.equal(validatePswCodeToken(token, "1234", 300, new Date(now.getTime() - 2_000)).error, "验证码令牌时间无效");
  assert.equal(parsePswCodeToken("not base64!").ok, false);
});

test("generates a PNG captcha and verifies its token", () => {
  const service = new PswCodeService();
  service.configure({ ...DEFAULT_PSWCODE_CONFIG, codeType: 1, codeLength: 4, debug: true, addLine: 2 });
  const generated = service.generateResponse();
  assert.equal(generated.ErrorNo, "0");
  assert.match(String(generated.YybCode), /^data:image\/png;base64,/);
  assert.equal(typeof generated.CodeToken, "string");
  assert.equal(generated.CheckKEY, generated.CodeToken);

  const parsed = parsePswCodeToken(String(generated.CodeToken));
  assert.equal(parsed.ok, true);
  assert.equal(service.verifyResponse({ CheckCode: parsed.answer!, CodeToken: String(generated.CodeToken) }).ErrorNo, "0");
  const wrong = parsed.answer === "0000" ? "1111" : "0000";
  assert.equal(service.verifyResponse({ CheckCode: wrong, CodeToken: String(generated.CodeToken) }).ErrorNo, "-1");
  assert.equal(service.verifyResponse({ CodeToken: String(generated.CodeToken) }).ErrorNo, "-1");
  assert.equal(service.verifyResponse({ CheckCode: parsed.answer! }).ErrorNo, "-1");
});

test("renders a readable PNG container without an image dependency", () => {
  const png = renderCaptchaPng("12+3=?", 2);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(png.readUInt32BE(16) > 0);
  assert.ok(png.readUInt32BE(20) > 0);
  assert.notEqual(png.indexOf(Buffer.from("IEND", "ascii")), -1);
});

test("loads PSWCode.ini and reports invalid values", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-pswcode-"));
  const iniPath = path.join(directory, "PSWCode.ini");
  try {
    await writeFile(iniPath, "[system]\nAction=41092\nCodeType=2\nCodeLen=6\nAddLine=0\nIncludeBase64Head=0\nDebug=1\nTokenTime=120\n", "utf8");
    const config = await loadPswCodeConfig(iniPath);
    assert.equal(config.error, undefined);
    assert.equal(config.generateAction, "41092");
    assert.equal(config.verifyAction, "41093");
    assert.equal(config.codeType, 2);
    assert.equal(config.codeLength, 6);
    assert.equal(config.addLine, 0);
    assert.equal(config.includeBase64Head, false);
    assert.equal(config.debug, true);
    assert.equal(config.tokenTimeSeconds, 120);

    await writeFile(iniPath, "[system]\nAction=not-a-number\n", "utf8");
    assert.match((await loadPswCodeConfig(iniPath)).error ?? "", /Action/);
    assert.match((await loadPswCodeConfig("")).error ?? "", /未配置/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
