import http from "node:http";
import type { MockTestRequest, MockTestResponse } from "../src/shared/contracts";

const MAX_TEST_RESPONSE_BYTES = 1024 * 1024;

export interface LocalMockTestOptions {
  bindHost: string;
  port: number;
  timeoutMs: number;
  request: MockTestRequest;
}

export function localMockTestHost(bindHost: string): string {
  const normalized = bindHost.trim().toLowerCase();
  if (normalized === "0.0.0.0" || normalized === "::" || normalized === "[::]") return "127.0.0.1";
  if (normalized.startsWith("[") && normalized.endsWith("]")) return normalized.slice(1, -1);
  return normalized || "127.0.0.1";
}

function responseHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const output: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) output[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  return output;
}

export function runLocalMockTest(options: LocalMockTestOptions): Promise<MockTestResponse> {
  const started = Date.now();
  const host = localMockTestHost(options.bindHost);
  const hostHeader = host.includes(":") ? `[${host}]:${options.port}` : `${host}:${options.port}`;
  const body = options.request.body ?? "";
  const isReqxml = options.request.path.split("?", 1)[0]?.toLowerCase() === "/reqxml";
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: MockTestResponse) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const request = http.request({
      hostname: host,
      port: options.port,
      path: options.request.path,
      method: options.request.method,
      headers: {
        host: hostHeader,
        "x-requested-with": "XMLHttpRequest",
        ...(body === "" ? {} : { "content-type": isReqxml ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8", "content-length": String(Buffer.byteLength(body, "utf8")) }),
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_TEST_RESPONSE_BYTES) {
          response.destroy(new Error("响应超过 1 MiB，无法在测试面板中显示"));
          return;
        }
        chunks.push(chunk);
      });
      response.once("end", () => {
        const headers = responseHeaders(response.headers);
        finish({
          ok: true,
          statusCode: response.statusCode,
          statusMessage: response.statusMessage,
          headers,
          body: Buffer.concat(chunks).toString("utf8"),
          durationMs: Date.now() - started,
          hitMock: headers["x-local-forwarder-mock"] === "1",
        });
      });
      response.once("error", (error) => finish({ ok: false, error: error.message, durationMs: Date.now() - started }));
    });
    request.once("error", (error) => finish({ ok: false, error: error.message, durationMs: Date.now() - started }));
    request.setTimeout(options.timeoutMs, () => {
      request.destroy(new Error("测试请求超时"));
    });
    if (body !== "") request.write(body);
    request.end();
  });
}
