import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { localMockTestHost, runLocalMockTest } from "../../electron/mock-test";

test("local mock test requests use the configured origin and report mock hits", async () => {
  const server = http.createServer((request, response) => {
    response.writeHead(201, { "content-type": "application/json", "x-local-forwarder-mock": "1" });
    response.end(JSON.stringify({ method: request.method, url: request.url }));
  });
  await new Promise<void>((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const result = await runLocalMockTest({
      bindHost: "0.0.0.0",
      port: address.port,
      timeoutMs: 1_000,
      request: { method: "POST", path: "/api/login?from=test", body: "{\"account\":\"demo\"}" },
    });
    assert.equal(result.ok, true);
    assert.equal(result.hitMock, true);
    assert.equal(result.statusCode, 201);
    assert.match(result.body ?? "", /"method":"POST"/);
    assert.match(result.body ?? "", /"url":"\/api\/login\?from=test"/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("mock test host maps wildcard listeners to loopback", () => {
  assert.equal(localMockTestHost("0.0.0.0"), "127.0.0.1");
  assert.equal(localMockTestHost("::"), "127.0.0.1");
  assert.equal(localMockTestHost("[::1]"), "::1");
  assert.equal(localMockTestHost("127.0.0.1"), "127.0.0.1");
});
