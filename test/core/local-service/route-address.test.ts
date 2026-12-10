import assert from "node:assert/strict";
import test from "node:test";
import { parseLocalServiceRouteAddress } from "../../../src/core/local-service/route-address";

test("parses bare and protocol-qualified local service routes", () => {
  assert.deepEqual(parseLocalServiceRouteAddress("123.103.83.98:7777"), {
    route: { host: "123.103.83.98", port: 7777, transport: "tcp" },
  });
  assert.deepEqual(parseLocalServiceRouteAddress("tcp://127.0.0.1:9000"), {
    route: { host: "127.0.0.1", port: 9000, transport: "tcp" },
  });
  assert.deepEqual(parseLocalServiceRouteAddress("http://example.test:8080/"), {
    route: { host: "example.test", port: 8080, transport: "http" },
  });
  assert.deepEqual(parseLocalServiceRouteAddress("tcp://[::1]:7777"), {
    route: { host: "::1", port: 7777, transport: "tcp" },
  });
});

test("rejects incomplete or ambiguous local service routes", () => {
  assert.match(parseLocalServiceRouteAddress("").error ?? "", /不能为空/);
  assert.match(parseLocalServiceRouteAddress("127.0.0.1").error ?? "", /端口/);
  assert.match(parseLocalServiceRouteAddress("127.0.0.1:0").error ?? "", /端口/);
  assert.match(parseLocalServiceRouteAddress("https://example.test:443").error ?? "", /协议/);
  assert.match(parseLocalServiceRouteAddress("tcp://example.test:7777/path").error ?? "", /路径/);
  assert.match(parseLocalServiceRouteAddress("tcp://user:pass@example.test:7777").error ?? "", /用户名/);
});
