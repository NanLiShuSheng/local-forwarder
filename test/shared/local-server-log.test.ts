import assert from "node:assert/strict";
import test from "node:test";
import { localServerLogToActivityEntry } from "../../src/shared/local-server-log";

test("maps local server HTTP logs to activity entries with request, response and mock identity", () => {
  const entry = localServerLogToActivityEntry({
    id: "log-http",
    timestamp: "2026-12-18T08:00:00.000Z",
    level: "info",
    kind: "request",
    message: "POST /reqxml · Action=44050 → 200",
    mock: true,
    mockRuleId: "rule-1",
    mockRuleName: "本地 Mock",
    protocol: "http",
    requestPath: "/reqxml",
    requestParams: "POST /reqxml?Action=44050",
    responseData: "{\"ErrorNo\":\"0\"}",
    statusCode: 200,
    durationMs: 12,
  });

  assert.deepEqual(entry, {
    timestamp: "2026-12-18T08:00:00.000Z",
    level: "info",
    message: "POST /reqxml · Action=44050 → 200",
    protocol: "http",
    statusCode: 200,
    durationMs: 12,
    requestType: "http",
    requestPath: "/reqxml",
    requestParams: "POST /reqxml?Action=44050",
    responseData: "{\"ErrorNo\":\"0\"}",
    mockRuleId: "rule-1",
    mockRuleName: "本地 Mock",
  });
});

test("maps merged TZT logs without inventing an HTTP request type or mock identity", () => {
  const entry = localServerLogToActivityEntry({
    id: "log-tzt",
    timestamp: "2026-12-18T08:00:01.000Z",
    level: "info",
    kind: "request",
    message: "TZT 请求 · Action=49000 · Reqno=6",
    protocol: "tcp",
    requestParams: "POST /tzt\n\nAction=49000&Reqno=6",
    responseData: "{\"Action\":\"49000\",\"Reqno\":\"6\"}",
    durationMs: 8,
  });

  assert.equal(entry.requestType, undefined);
  assert.equal(entry.requestPath, undefined);
  assert.equal(entry.mockRuleId, undefined);
  assert.equal(entry.protocol, "tcp");
  assert.equal(entry.requestParams, "POST /tzt\n\nAction=49000&Reqno=6");
  assert.equal(entry.responseData, "{\"Action\":\"49000\",\"Reqno\":\"6\"}");
});
