import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { decodeTztBody, type TztBodyDirection } from "../../../src/core/local-service/tzt-payload";

const BASE_KEY = Buffer.from("30123986980765266589765895232064", "ascii");

function rc4Rotated(key: Buffer, data: Buffer): Buffer {
  const state = new Uint8Array(256);
  for (let index = 0; index < 256; index += 1) state[index] = (index + 1) & 0xff;
  let j = 0;
  for (let index = 0; index < 256; index += 1) {
    j = (j + state[index] + key[index % key.length]) & 0xff;
    [state[index], state[j]] = [state[j], state[index]];
  }
  const output = Buffer.alloc(data.length);
  let i = 0;
  j = 0;
  for (let index = 0; index < data.length; index += 1) {
    i = (i + 1) & 0xff;
    j = (j + state[i]) & 0xff;
    [state[i], state[j]] = [state[j], state[i]];
    output[index] = data[index] ^ state[(state[i] + state[j]) & 0xff];
  }
  return output;
}

function encodeKeyValues(values: Record<string, string>): Buffer {
  const chunks: Buffer[] = [];
  for (const [key, value] of Object.entries(values)) {
    const keyBytes = Buffer.from(key, "utf8");
    const valueBytes = Buffer.from(value, "utf8");
    const keyLength = Buffer.alloc(2);
    keyLength.writeUInt16LE(keyBytes.length);
    const valueLength = Buffer.alloc(4);
    valueLength.writeUInt32LE(valueBytes.length);
    chunks.push(keyLength, keyBytes, valueLength, valueBytes);
  }
  return Buffer.concat(chunks);
}

function encodeTztBody(values: Record<string, string>, direction: TztBodyDirection, compress = false): Buffer {
  const plaintext = compress ? deflateSync(encodeKeyValues(values)) : encodeKeyValues(values);
  const random = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
  const key = Buffer.from(BASE_KEY);
  if (direction === "request") {
    key[1] = random[0];
    key[2] = random[1];
    key[4] = random[2];
    key[7] = random[3];
  } else {
    key[0] = random[0];
    key[2] = random[1];
    key[3] = random[2];
    key[6] = random[3];
  }
  return Buffer.concat([random, Buffer.from([0, 0, 0]), rc4Rotated(key, plaintext), Buffer.from([0, 0, 0])]);
}

test("decodes the captured request body with the rotated RC4 state", () => {
  const body = Buffer.from(
    "e3bb4ba13a4f248ad15f8cc295e1e94b5982daf8684d404aabedf7e74ba9f1d858b472ea43291c7ec85a29f6b96a1721edf4860e5cc99aefe0d457473d8f824bb44443c64e43c4fc4b938159e21f34ab958f2488280274cd13245ddb7f2a8c6b824ac189418e8a57195e8e09f183a6cece03c119968038f1",
    "hex",
  );
  const decoded = decodeTztBody(body, "request");
  assert.deepEqual(decoded?.values, {
    tfrom: "iphone",
    ReqTag: "4614626688=1=2=0.2.4507053312=818488010224.523",
    encrypttype: "1",
    tztSDKType: "0",
  });
  assert.equal(decoded?.reqNo, "1");
  assert.equal(decoded?.action, undefined);
});

test("decodes response bodies with response key positions and inflates zlib payloads", () => {
  const values = {
    Action: "3010",
    Reqno: "6",
    ErrorNo: "0",
    Grid: "/a.js.d|1|\r\n/b.js.d|2|",
    ErrorMessage: "请求成功",
  };
  const plain = decodeTztBody(encodeTztBody(values, "response"), "response");
  assert.deepEqual(plain?.values, values);
  assert.equal(plain?.action, "3010");
  assert.equal(plain?.reqNo, "6");
  assert.equal(plain?.errorNo, "0");

  const compressed = decodeTztBody(encodeTztBody(values, "response", true), "response");
  assert.deepEqual(compressed?.values, values);
  assert.equal(compressed?.reqNo, "6");
});

test("rejects bodies that do not contain a complete key-value sequence", () => {
  assert.equal(decodeTztBody(Buffer.alloc(0), "request"), undefined);
  assert.equal(decodeTztBody(Buffer.from("encrypted-response", "utf8"), "response"), undefined);
  assert.equal(decodeTztBody(Buffer.from("00112233445566778899", "hex"), "request"), undefined);
});

test("normalizes a full ReqTag returned in the Reqno field to the short request number", () => {
  const body = encodeTztBody({
    Action: "3010",
    Reqno: "4774395456=6=2=0.2.4507053312=818488010513.985",
    ErrorNo: "0",
  }, "response");
  const decoded = decodeTztBody(body, "response");
  assert.equal(decoded?.reqNo, "6");
  assert.equal(decoded?.values.Reqno, "4774395456=6=2=0.2.4507053312=818488010513.985");
});
