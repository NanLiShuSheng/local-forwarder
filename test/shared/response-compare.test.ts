import assert from "node:assert/strict";
import test from "node:test";
import { compareJsonResponses, compareResponseHeaders, parseResponseCompareAddress } from "../../src/shared/response-compare";

test("parses manual comparison addresses and infers the transport", () => {
  assert.deepEqual(parseResponseCompareAddress("123.103.83.82:6064"), {
    address: "tcp://123.103.83.82:6064",
    host: "123.103.83.82",
    port: 6064,
    transport: "tzt",
  });
  assert.deepEqual(parseResponseCompareAddress("http://10.0.0.2:7002/reqxml"), {
    address: "http://10.0.0.2:7002",
    host: "10.0.0.2",
    port: 7002,
    transport: "http",
  });
  assert.equal(parseResponseCompareAddress("http://example.com").port, 80);
});

test("rejects comparison addresses without a usable host, port, or supported transport", () => {
  assert.throws(() => parseResponseCompareAddress("10.0.0.1"), /端口/);
  assert.throws(() => parseResponseCompareAddress("https://10.0.0.1:443"), /HTTP/);
  assert.throws(() => parseResponseCompareAddress("http://10.0.0.1:7001/another-path"), /reqxml/);
});

test("compares nested JSON values and reports added, removed, changed, and type changes", () => {
  const result = compareJsonResponses(
    JSON.stringify({ ERRORNO: "0", data: { mobile: "13800000000", customer: { id: 1 }, enabled: true } }),
    JSON.stringify({ ERRORNO: "500", data: { mobile: 13800000000, enabled: "true", riskTips: [] } }),
  );

  assert.equal(result.canCompare, true);
  assert.deepEqual(result.counts, { added: 1, removed: 1, changed: 1, typeChanged: 2, total: 5 });
  assert.deepEqual(result.fields.map((field) => [field.path, field.kind]), [
    ["ERRORNO", "changed"],
    ["data.customer", "removed"],
    ["data.enabled", "type-changed"],
    ["data.mobile", "type-changed"],
    ["data.riskTips", "added"],
  ]);
});

test("treats arrays as one comparable field and keeps stable paths", () => {
  const result = compareJsonResponses(
    JSON.stringify({ rows: [{ id: 1 }], total: 1 }),
    JSON.stringify({ rows: [{ id: 2 }], total: 1 }),
  );

  assert.equal(result.canCompare, true);
  assert.deepEqual(result.fields.map((field) => [field.path, field.kind]), [["rows", "changed"]]);
});

test("returns an explicit error when either response is not valid JSON", () => {
  const invalidA = compareJsonResponses("ERRORNO=0", JSON.stringify({ ERRORNO: "0" }));
  assert.equal(invalidA.canCompare, false);
  assert.match(invalidA.parseErrorA ?? "", /JSON/);

  const invalidBoth = compareJsonResponses("<html>error</html>", "ERRORNO=0");
  assert.equal(invalidBoth.canCompare, false);
  assert.match(invalidBoth.parseErrorB ?? "", /JSON/);
});

test("compares response headers case-insensitively", () => {
  assert.deepEqual(compareResponseHeaders(
    { "Content-Type": "application/json", "x-trace-id": "test-1", "cache-control": "no-store" },
    { "content-type": "application/json", "X-Trace-Id": "prod-1", "x-upstream-version": "2.6.0" },
  ), [
    { name: "cache-control", kind: "removed", a: "no-store" },
    { name: "x-trace-id", kind: "changed", a: "test-1", b: "prod-1" },
    { name: "x-upstream-version", kind: "added", b: "2.6.0" },
  ]);
});

test("ignores connection-level response headers that change on every request", () => {
  assert.deepEqual(compareResponseHeaders(
    { date: "Mon, 30 Nov 2026 06:00:00 GMT", connection: "keep-alive", "content-type": "application/json" },
    { date: "Mon, 30 Nov 2026 06:00:01 GMT", connection: "close", "content-type": "application/json" },
  ), []);
});
