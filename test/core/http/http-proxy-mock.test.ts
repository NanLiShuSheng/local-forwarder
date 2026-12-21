import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { HttpProxy } from "../../../src/core/http/http-proxy";
import type { LogEntry, MockRule } from "../../../src/shared/contracts";

function mockRule(overrides: Partial<MockRule> = {}): MockRule {
  return {
    id: "mock-user",
    name: "用户信息",
    enabled: true,
    method: "GET",
    match: "/api/user",
    matchType: "exact",
    status: 200,
    delayMs: 0,
    headers: { "content-type": "application/json; charset=utf-8", "x-mock-source": "local" },
    body: "{\"name\":\"demo\"}",
    ...overrides,
  };
}

function request(port: number, path: string, method = "GET", body?: string): Promise<{ statusCode?: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path,
      method,
      headers: { "x-requested-with": "XMLHttpRequest", ...(body === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }) },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.once("end", () => resolve({ statusCode: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    req.once("error", reject);
    req.end(body);
  });
}

test("returns the first matching mock response with query-independent path matching", async () => {
  const proxy = new HttpProxy({
    bindHost: "127.0.0.1",
    port: 0,
    rules: [],
    mockRules: [
      mockRule({ id: "first", status: 201, body: "first" }),
      mockRule({ id: "second", body: "second" }),
    ],
    timeoutMs: 500,
  });
  try {
    const address = await proxy.start();
    const response = await request(address.port, "/api/user?tab=account");
    assert.equal(response.statusCode, 201);
    assert.equal(response.body.toString("utf8"), "first");
    assert.equal(response.headers["x-mock-source"], "local");
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["x-local-forwarder-mock"], "1");
    assert.equal(Number(response.headers["content-length"]), Buffer.byteLength("first"));
  } finally {
    await proxy.stop();
  }
});

test("serves the active response alternative and switches it without restarting", async () => {
  const alternatives = [
    { id: "one", name: "版本一", body: "{\"variant\":\"one\"}" },
    { id: "two", name: "版本二", body: "plain-two" },
  ];
  const configured = mockRule({
    headers: {},
    body: "{\"variant\":\"one\"}",
    responseAlternatives: alternatives,
    activeResponseAlternativeId: "one",
  });
  const proxy = new HttpProxy({ bindHost: "127.0.0.1", port: 0, rules: [], mockRules: [configured], timeoutMs: 500 });
  try {
    const address = await proxy.start();
    alternatives[0]!.body = "caller-mutated";
    const first = await request(address.port, "/api/user");
    assert.equal(first.body.toString("utf8"), "{\"variant\":\"one\"}");
    assert.equal(first.headers["content-type"], "application/json; charset=utf-8");

    proxy.setMockRules([{ ...configured, activeResponseAlternativeId: "two", body: "plain-two" }]);
    const second = await request(address.port, "/api/user");
    assert.equal(second.statusCode, 200);
    assert.equal(second.body.toString("utf8"), "plain-two");
    assert.equal(second.headers["content-type"], "text/plain; charset=utf-8");
  } finally {
    await proxy.stop();
  }
});

test("matches reqxml mocks by action and serviceId without matching other actions", async () => {
  const proxy = new HttpProxy({
    bindHost: "127.0.0.1",
    port: 0,
    rules: [],
    mockRules: [mockRule({
      id: "reqxml-187",
      name: "客户详情",
      method: "POST",
      match: "/reqxml",
      reqxmlAction: "187",
      body: "{\"customer\":\"mocked\"}",
    })],
    timeoutMs: 500,
  });
  try {
    const address = await proxy.start();
    const fromQuery = await request(address.port, "/reqxml?action=187&serviceId=esb.customer.detail", "POST");
    assert.equal(fromQuery.statusCode, 200);
    assert.equal(fromQuery.body.toString("utf8"), "{\"customer\":\"mocked\"}");
    assert.equal(fromQuery.headers["x-local-forwarder-mock"], "1");

    const fromBody = await request(address.port, "/reqxml", "POST", "intactToServer=(%24IntactToServer)&Tfrom=iphone&reqno=1796008983492&tztsNo=9095a77924d3c5892493b83cba265f9e&action=187&ReqLinkType=1&newIndex=1&USER_TOKEN=16FED282-49D7-4664-B70C-DDF744E6B765&mobilecode=KPcBb6zBB9UDTXwyqdk7cPf%2FEbYjebGZ62RVUW685jzkjeaeCD8IVSEucF%2F6qEwTq40y94dxVDavEjaQPROmcS8D2VjxaU00xtM6VuDIgGxHzEmjl%2Bt0HvP2JFJI7hLQ9lmqJ7jgiESAFK4nT2J8F3SSxLwRLy5LNbd29dpDBPk%3D");
    assert.equal(fromBody.statusCode, 200);
    assert.equal(fromBody.body.toString("utf8"), "{\"customer\":\"mocked\"}");

    const otherAction = await request(address.port, "/reqxml", "POST", "action=188&serviceId=esb.customer.detail");
    assert.equal(otherAction.statusCode, 502);
    assert.equal(otherAction.headers["x-local-forwarder-mock"], undefined);
  } finally {
    await proxy.stop();
  }
});

test("supports methods, prefix matching, delay, disabled rules, and HEAD without a body", async () => {
  const logs: LogEntry[] = [];
  const proxy = new HttpProxy({
    bindHost: "127.0.0.1",
    port: 0,
    rules: [],
    mockRules: [
      mockRule({ id: "disabled", enabled: false, match: "/disabled" }),
      mockRule({ id: "post", name: "创建订单", method: "POST", match: "/api/orders", matchType: "prefix", delayMs: 25, body: "{\"created\":true}" }),
      mockRule({ id: "head", method: "*", match: "/head", body: "head-body" }),
    ],
    timeoutMs: 500,
    onLog: (entry) => logs.push(entry),
  });
  try {
    const address = await proxy.start();
    const started = Date.now();
    const post = await request(address.port, "/api/orders/create?source=h5", "POST", "{\"sku\":1}");
    assert.ok(Date.now() - started >= 20);
    assert.equal(post.statusCode, 200);
    assert.equal(post.body.toString("utf8"), "{\"created\":true}");
    assert.equal(logs[0]?.mockRuleId, "post");
    assert.equal(logs[0]?.mockRuleName, "创建订单");

    const head = await request(address.port, "/head", "HEAD");
    assert.equal(head.statusCode, 200);
    assert.equal(head.body.length, 0);
    assert.equal(Number(head.headers["content-length"]), Buffer.byteLength("head-body"));

    const disabled = await request(address.port, "/disabled");
    assert.equal(disabled.statusCode, 404);
  } finally {
    await proxy.stop();
  }
});

test("allows mock rules to be replaced without restarting the listener", async () => {
  const proxy = new HttpProxy({ bindHost: "127.0.0.1", port: 0, rules: [], mockRules: [mockRule()], timeoutMs: 500 });
  try {
    const address = await proxy.start();
    assert.equal((await request(address.port, "/api/user")).statusCode, 200);
    proxy.setMockRules([]);
    assert.equal((await request(address.port, "/api/user")).statusCode, 404);
    proxy.setMockRules([mockRule({ id: "replacement", status: 202, body: "new" })]);
    const replaced = await request(address.port, "/api/user");
    assert.equal(replaced.statusCode, 202);
    assert.equal(replaced.body.toString("utf8"), "new");
  } finally {
    await proxy.stop();
  }
});

test("built-in local endpoints take precedence over wildcard mocks", async () => {
  const proxy = new HttpProxy({
    bindHost: "127.0.0.1",
    port: 0,
    rules: [],
    mockRules: [mockRule({ id: "wildcard", method: "*", match: "/reqlocal", matchType: "prefix", body: "should-not-win" })],
    localValues: { TOKEN: "real-token" },
    timeoutMs: 500,
  });
  try {
    const address = await proxy.start();
    const response = await request(address.port, "/reqlocal?TOKEN=1");
    assert.equal(response.statusCode, 200);
    assert.deepEqual(JSON.parse(response.body.toString("utf8")), { TOKEN: "real-token" });
  } finally {
    await proxy.stop();
  }
});
