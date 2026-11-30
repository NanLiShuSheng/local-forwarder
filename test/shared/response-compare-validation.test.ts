import assert from "node:assert/strict";
import test from "node:test";
import { isValidResponseCompareRequest } from "../../src/shared/validation";

test("accepts a response comparison payload made of two manual addresses", () => {
  assert.equal(isValidResponseCompareRequest({
    aAddress: "http://10.0.0.1:7001",
    bAddress: "10.0.0.2:6064",
    paramsText: "Action=49055",
  }), true);
});

test("rejects the old environment-id response comparison payload", () => {
  assert.equal(isValidResponseCompareRequest({
    aInstanceId: "test",
    bInstanceId: "prod",
    paramsText: "Action=49055",
  }), false);
});
