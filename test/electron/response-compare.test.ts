import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { runResponseComparison } from "../../electron/response-compare";

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      const address = server.address();
      if (address === null || typeof address === "string") return reject(new Error("server did not expose an address"));
      resolve(address.port);
    });
  });
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

test("sends the same reqxml parameters to both manually entered addresses and captures response metadata", async () => {
  const bodies: string[] = [];
  const environmentA = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    bodies.push(Buffer.concat(chunks).toString("utf8"));
    response.writeHead(200, { "content-type": "application/json", "x-environment": "test" });
    response.end('{"ERRORNO":"0"}');
  });
  const environmentB = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    bodies.push(Buffer.concat(chunks).toString("utf8"));
    response.writeHead(500, { "content-type": "application/json", "x-environment": "prod" });
    response.end('{"ERRORNO":"500"}');
  });
  const [portA, portB] = await Promise.all([listen(environmentA), listen(environmentB)]);

  try {
    const result = await runResponseComparison({
      aAddress: `http://127.0.0.1:${portA}`,
      bAddress: `http://127.0.0.1:${portB}`,
      timeoutMs: 1000,
      paramsText: "Action=49055\nserviceId=esb.demo",
    });

    assert.equal(result.ok, true);
    assert.equal(result.a?.target.address, `http://127.0.0.1:${portA}`);
    assert.equal(result.a?.target.transport, "http");
    assert.equal(result.b?.target.address, `http://127.0.0.1:${portB}`);
    assert.equal(result.a?.statusCode, 200);
    assert.equal(result.b?.statusCode, 500);
    assert.equal(result.a?.headers["x-environment"], "test");
    assert.equal(result.b?.headers["x-environment"], "prod");
    assert.equal(result.a?.body, '{"ERRORNO":"0"}');
    assert.equal(result.a?.bodyBytes, 15);
    assert.deepEqual(bodies.sort(), ["Action=49055&serviceId=esb.demo", "Action=49055&serviceId=esb.demo"]);
    assert.equal(typeof result.durationMs, "number");
  } finally {
    await Promise.all([close(environmentA), close(environmentB)]);
  }
});

test("keeps one address result when the other request fails", async () => {
  const environmentA = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"ERRORNO":"0"}');
  });
  const portA = await listen(environmentA);
  const unavailable = http.createServer();
  const unavailablePort = await listen(unavailable);
  await close(unavailable);

  try {
    const result = await runResponseComparison({
      aAddress: `http://127.0.0.1:${portA}`,
      bAddress: `http://127.0.0.1:${unavailablePort}`,
      timeoutMs: 1000,
      paramsText: "Action=49055",
    });

    assert.equal(result.ok, true);
    assert.equal(result.a?.ok, true);
    assert.equal(result.b?.ok, false);
    assert.ok((result.b?.error ?? "").length > 0);
  } finally {
    await close(environmentA);
  }
});
